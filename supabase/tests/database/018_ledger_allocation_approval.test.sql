begin;
select plan(26);

-- A ledger started before the allocation rule deployed stays on the old
-- matching until the release owner approves its rebuild. Here the seed
-- household's ledger is started directly, as production's was.
update public.households set ledger_started_on = '2026-09-01' where id = '00000000-0000-0000-0000-000000000100';
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by)
values ('00000000-0000-0000-0000-000000000100', 'opening', '2026-09-01', 1000, '00000000-0000-0000-0000-000000000002');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-09-02","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000001801","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":3000,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":null}'::jsonb);
    select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-09-03","kind":"payout","signedAmountCents":-6500,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000001802"}'::jsonb)$$,
  'on the old matching, a shift and a larger payout record'
);
select is(
  (select jsonb_build_object(
     'rows', count(*),
     'shift', sum(allocation.amount_cents) filter (where claim.effective_on = '2026-09-02'),
     'opening', coalesce(sum(allocation.amount_cents) filter (where claim.kind = 'opening'), 0))
   from public.ledger_allocations as allocation
   join public.ledger_transactions as claim on claim.id = allocation.accrual_transaction_id
   where allocation.household_id = '00000000-0000-0000-0000-000000000100'),
  '{"rows": 1, "shift": 3000, "opening": 0}'::jsonb,
  'the old matching settles only accruals dated on or before the payout, never the opening'
);
select is(
  (select jsonb_build_object('ruleAdopted', snapshot -> 'ruleAdopted', 'unapplied', snapshot -> 'unappliedCreditCents')
   from (select public.get_payout_allocations('00000000-0000-0000-0000-000000000100') as snapshot) as allocations),
  '{"ruleAdopted": false, "unapplied": 3500}'::jsonb,
  'the app is told the household is on the old matching'
);

select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-09-05","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000001803","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":2000,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":null}'::jsonb)$$,
  'a later shift saves'
);
select is(
  (select coalesce(sum(allocation.amount_cents), 0) from public.ledger_allocations as allocation join public.ledger_transactions as claim on claim.id = allocation.accrual_transaction_id where claim.effective_on = '2026-09-05' and claim.household_id = '00000000-0000-0000-0000-000000000100'),
  0::numeric,
  'on the old matching, earlier credit never reaches a later shift'
);
select throws_ok(
  $$select public.save_shift(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'shiftId', (select id::text from public.shifts where work_date = '2026-09-02' and household_id = '00000000-0000-0000-0000-000000000100'),
      'workDate', '2026-09-02',
      'expectedVersion', 1,
      'idempotencyKey', '00000000-0000-0000-0000-000000001804',
      'segments', '[{"startMinute":1020,"endMinute":1080,"role":"normal"}]'::jsonb,
      'dueBackCents', 1000, 'cashCents', 0, 'deductionCents', 0, 'deductionReason', null, 'note', null))$$,
  '23514',
  'due-back cannot be reduced below payouts already allocated',
  'on the old matching, a paid due-back can''t be reduced'
);
select throws_ok(
  $$select public.soft_delete_shift(
      (select id from public.shifts where work_date = '2026-09-02' and household_id = '00000000-0000-0000-0000-000000000100'),
      1, 'not allowed yet', '00000000-0000-0000-0000-000000001805')$$,
  '23514',
  'a shift with allocated payouts cannot be deleted',
  'on the old matching, a paid shift can''t be deleted'
);

-- Voiding a payout on the old matching removes what it settled, and nothing moves.
select lives_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-09-06","kind":"payout","signedAmountCents":-1500,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000001806"}'::jsonb);
    select public.void_ledger_transaction(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'transactionId', (select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'payout' and effective_on = '2026-09-06'),
      'expectedVersion', 1,
      'reason', 'entered twice',
      'idempotencyKey', '00000000-0000-0000-0000-000000001807'))$$,
  'on the old matching, a payout records and is voided'
);
select is(
  (select jsonb_build_object(
     'voidedPayoutRows', (select count(*) from public.ledger_allocations as allocation join public.ledger_transactions as payout on payout.id = allocation.payout_transaction_id where payout.effective_on = '2026-09-06' and payout.household_id = '00000000-0000-0000-0000-000000000100'),
     'later shift', (select coalesce(sum(allocation.amount_cents), 0) from public.ledger_allocations as allocation join public.ledger_transactions as claim on claim.id = allocation.accrual_transaction_id where claim.effective_on = '2026-09-05' and claim.household_id = '00000000-0000-0000-0000-000000000100'))),
  '{"later shift": 0, "voidedPayoutRows": 0}'::jsonb,
  'voiding releases what the payout settled'
);

-- Only the service role can set targets or rebuild.
select throws_ok(
  $$select public.set_payout_targets((select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'payout' and effective_on = '2026-09-03'), '{"fromDate": "2026-09-05", "toDate": "2026-09-05"}'::jsonb)$$,
  '42501',
  null,
  'the browser cannot set payout targets'
);
select throws_ok(
  $$select public.reallocate_household('00000000-0000-0000-0000-000000000100', 'not allowed', 'digest')$$,
  '42501',
  null,
  'the browser cannot rebuild allocations'
);
reset role;
select set_config('request.jwt.claim.sub', '', true);

select throws_ok(
  $$select public.reallocate_household('00000000-0000-0000-0000-000000000100', 'missing digest', null)$$,
  '22023',
  'the approved dry run''s plan digest is required',
  'a rebuild needs the approved plan digest'
);
select throws_ok(
  $$select public.set_payout_targets('00000000-0000-0000-0000-00000000dead', '{"fromDate": "2026-09-05", "toDate": "2026-09-05"}'::jsonb)$$,
  '22023',
  'targets need an active payout',
  'targets need an active payout'
);
select throws_ok(
  $$select public.set_payout_targets((select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'payout' and effective_on = '2026-09-03'), '{"fromDate": "2026-09-06", "toDate": "2026-09-05"}'::jsonb)$$,
  '22023',
  'toDate must not be before fromDate',
  'set_payout_targets validates its targets'
);

-- The approved rebuild: the 65.00 payout settles the 10.00 opening, the 30.00
-- shift and the 20.00 later shift, and 5.00 stays unapplied.
create temp table approval_preview as
select public.preview_household_reallocation('00000000-0000-0000-0000-000000000100', public.household_payout_targets('00000000-0000-0000-0000-000000000100')) as preview;
select is(
  (select jsonb_build_object('wouldChange', preview -> 'wouldChange', 'after', preview -> 'after') from approval_preview),
  '{"after": {"owedCents": 0, "shiftOwedCents": 0, "unappliedCreditCents": 500, "staleAllocationCents": 0}, "wouldChange": true}'::jsonb,
  'the dry run shows what the rebuild changes'
);
select lives_ok(
  $$select public.reallocate_household('00000000-0000-0000-0000-000000000100', 'approved rebuild', (select preview ->> 'planDigest' from approval_preview))$$,
  'the approved rebuild runs'
);
select is(
  (select jsonb_object_agg(claim.kind || ' ' || claim.effective_on, paid.cents)
   from public.ledger_transactions as claim
   join lateral (select coalesce(sum(allocation.amount_cents), 0)::bigint as cents from public.ledger_allocations as allocation where allocation.accrual_transaction_id = claim.id) as paid on true
   where claim.household_id = '00000000-0000-0000-0000-000000000100' and claim.status = 'active' and claim.kind in ('opening', 'accrual')),
  '{"accrual 2026-09-02": 3000, "accrual 2026-09-05": 2000, "opening 2026-09-01": 1000}'::jsonb,
  'after the rebuild, the opening and both shifts are settled'
);

-- On the rule now: the app is told, and a paid shift can be reduced.
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select is(
  (select jsonb_build_object('ruleAdopted', snapshot -> 'ruleAdopted', 'unapplied', snapshot -> 'unappliedCreditCents')
   from (select public.get_payout_allocations('00000000-0000-0000-0000-000000000100') as snapshot) as allocations),
  '{"ruleAdopted": true, "unapplied": 500}'::jsonb,
  'the app is told the household is on the rule'
);
select lives_ok(
  $$select public.save_shift(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'shiftId', (select id::text from public.shifts where work_date = '2026-09-02' and household_id = '00000000-0000-0000-0000-000000000100'),
      'workDate', '2026-09-02',
      'expectedVersion', 1,
      'idempotencyKey', '00000000-0000-0000-0000-000000001808',
      'segments', '[{"startMinute":1020,"endMinute":1080,"role":"normal"}]'::jsonb,
      'dueBackCents', 1000, 'cashCents', 0, 'deductionCents', 0, 'deductionReason', null, 'note', null))$$,
  'on the rule, a paid due-back can be reduced'
);
select is(
  (select jsonb_build_object(
     'shift', (select sum(allocation.amount_cents) from public.ledger_allocations as allocation join public.ledger_transactions as claim on claim.id = allocation.accrual_transaction_id where claim.effective_on = '2026-09-02' and claim.household_id = '00000000-0000-0000-0000-000000000100'),
     'unapplied', (public.get_payout_allocations('00000000-0000-0000-0000-000000000100') -> 'unappliedCreditCents'))),
  '{"shift": 1000, "unapplied": 2500}'::jsonb,
  'the freed credit is released and the rule re-applied'
);

-- Opening allocations reach get_payout_ledger in the shape older apps parse.
select is(
  (select allocation - 'id'
   from jsonb_array_elements(public.get_payout_ledger('00000000-0000-0000-0000-000000000100') -> 'transactions') as transaction,
        jsonb_array_elements(transaction -> 'allocations') as allocation
   where transaction ->> 'effectiveDate' = '2026-09-03'
     and allocation ->> 'accrualEffectiveDate' = '2026-09-01'),
  jsonb_build_object(
    'amountCents', 1000,
    'accrualTransactionId', (select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'opening'),
    'accrualEffectiveDate', '2026-09-01'),
  'get_payout_ledger lists an allocation against the opening balance like any other'
);
reset role;
select set_config('request.jwt.claim.sub', '', true);

-- On the rule, setting targets re-applies it at once, and is audited.
select lives_ok(
  $$select public.set_payout_targets(
      (select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'payout' and effective_on = '2026-09-03'),
      '{"fromDate": "2026-09-05", "toDate": "2026-09-05"}'::jsonb,
      'meant for 09-05')$$,
  'the service role sets targets on an existing payout'
);
select is(
  (select jsonb_build_object(
     'storedIsComputed',
       (select jsonb_agg(row_to_json(computed) order by computed.payout_id, computed.claim_id) from public.compute_household_allocations('00000000-0000-0000-0000-000000000100', public.household_payout_targets('00000000-0000-0000-0000-000000000100')) as computed)
       = (select jsonb_agg(jsonb_build_object('payout_id', allocation.payout_transaction_id, 'claim_id', allocation.accrual_transaction_id, 'amount_cents', allocation.amount_cents) order by allocation.payout_transaction_id, allocation.accrual_transaction_id) from public.ledger_allocations as allocation where allocation.household_id = '00000000-0000-0000-0000-000000000100'),
     'audited', (select count(*) from public.audit_events where household_id = '00000000-0000-0000-0000-000000000100' and entity_type = 'ledger_payout_targets'))),
  '{"audited": 1, "storedIsComputed": true}'::jsonb,
  'the stored allocations follow the new target'
);
select ok(
  pg_catalog.pg_get_functiondef('public.reallocate_changed_households()'::regprocedure) ~ 'perform public\.lock_financial_household\(v_household_id\)',
  'the ledger triggers take the household lock themselves'
);

-- Neither browser role can truncate a ledger table.
select is(
  array(select ledger_table from unnest(array['public.ledger_allocations', 'public.ledger_transactions', 'public.ledger_payout_targets', 'public.ledger_allocation_rule_households']) as ledger_table
        where has_table_privilege('anon', ledger_table, 'TRUNCATE')),
  array[]::text[],
  'anon cannot truncate any ledger table'
);
select is(
  array(select ledger_table from unnest(array['public.ledger_allocations', 'public.ledger_transactions', 'public.ledger_payout_targets', 'public.ledger_allocation_rule_households']) as ledger_table
        where has_table_privilege('authenticated', ledger_table, 'TRUNCATE')),
  array[]::text[],
  'authenticated cannot truncate any ledger table'
);

select * from finish();
rollback;
