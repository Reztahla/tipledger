begin;
select plan(27);

-- Synthetic ledger on the seed household, started directly so it stays on the
-- old matching until its rebuild is approved.
update public.households set ledger_started_on = '2026-09-01' where id = '00000000-0000-0000-0000-000000000100';
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by)
values ('00000000-0000-0000-0000-000000000100', 'opening', '2026-09-01', 1000, '00000000-0000-0000-0000-000000000002');

create temporary table target_fixture (name text primary key, value jsonb not null);
grant select on target_fixture to authenticated;
insert into target_fixture
select 'over cap', jsonb_agg(md5('target-cap-' || n)::uuid) from generate_series(1, 1001) as n;
insert into target_fixture
select 'at cap', jsonb_agg(md5('target-cap-' || n)::uuid) from generate_series(1, 1000) as n;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-09-02","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000002501","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":3000,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":null}'::jsonb)$$,
  'a shift saves'
);

-- record_ledger_transaction: at most 1000 target shifts, none repeated.
select throws_ok(
  $$select public.record_ledger_transaction(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100', 'effectiveDate', '2026-09-03', 'kind', 'payout',
      'signedAmountCents', -4000, 'reason', '', 'idempotencyKey', '00000000-0000-0000-0000-000000002502',
      'targets', jsonb_build_object('shiftIds', (select value from target_fixture where name = 'over cap'))))$$,
  '22023',
  'shiftIds must name at most 1000 shifts',
  'a payout naming 1001 shifts is rejected'
);
select throws_ok(
  $$select public.record_ledger_transaction(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-00000000dead', 'effectiveDate', '2026-09-03', 'kind', 'payout',
      'signedAmountCents', -4000, 'reason', '', 'idempotencyKey', '00000000-0000-0000-0000-000000002503',
      'targets', jsonb_build_object('shiftIds', (select value from target_fixture where name = 'over cap'))))$$,
  '22023',
  'shiftIds must name at most 1000 shifts',
  'the cap is checked before membership and the household lock'
);
select throws_ok(
  $$select public.record_ledger_transaction(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100', 'effectiveDate', '2026-09-03', 'kind', 'payout',
      'signedAmountCents', -4000, 'reason', '', 'idempotencyKey', '00000000-0000-0000-0000-000000002504',
      'targets', jsonb_build_object('shiftIds', (
        select jsonb_build_array(id, id) from public.shifts
        where household_id = '00000000-0000-0000-0000-000000000100' and work_date = '2026-09-02'))))$$,
  '22023',
  'shiftIds must not repeat a shift',
  'a payout naming a shift twice is rejected'
);
select throws_ok(
  $$select public.record_ledger_transaction(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100', 'effectiveDate', '2026-09-03', 'kind', 'payout',
      'signedAmountCents', -4000, 'reason', '', 'idempotencyKey', '00000000-0000-0000-0000-000000002505',
      'targets', '{"shiftIds": ["00000000-0000-0000-0000-00000000abcd", "00000000-0000-0000-0000-00000000ABCD"]}'::jsonb))$$,
  '22023',
  'shiftIds must not repeat a shift',
  'a repeat that differs only by case is rejected before any shift lookup'
);
select throws_ok(
  $$select public.record_ledger_transaction(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100', 'effectiveDate', '2026-09-03', 'kind', 'payout',
      'signedAmountCents', -4000, 'reason', '', 'idempotencyKey', '00000000-0000-0000-0000-000000002506',
      'targets', jsonb_build_object('shiftIds', (select value from target_fixture where name = 'at cap'))))$$,
  '22023',
  'shiftIds must name shifts of this household',
  '1000 distinct shift ids pass the cap and reach shift validation'
);
select is(
  (select count(*) from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'payout'),
  0::bigint,
  'a rejected payout records nothing'
);
select lives_ok(
  $$select public.record_ledger_transaction(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100', 'effectiveDate', '2026-09-03', 'kind', 'payout',
      'signedAmountCents', -4000, 'reason', '', 'idempotencyKey', '00000000-0000-0000-0000-000000002507',
      'targets', jsonb_build_object('shiftIds', (
        select jsonb_build_array(id) from public.shifts
        where household_id = '00000000-0000-0000-0000-000000000100' and work_date = '2026-09-02'))))$$,
  'a payout naming one shift once still records'
);
select is(
  (select jsonb_build_object('payouts', count(distinct target.payout_transaction_id), 'shifts', count(*))
   from public.ledger_payout_targets as target
   where target.household_id = '00000000-0000-0000-0000-000000000100'),
  '{"payouts": 1, "shifts": 1}'::jsonb,
  'its target is stored'
);

reset role;
select set_config('request.jwt.claim.sub', '', true);

-- set_payout_targets: the same bounds.
select throws_ok(
  $$select public.set_payout_targets(
      (select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'payout'),
      jsonb_build_object('shiftIds', (select value from target_fixture where name = 'over cap')))$$,
  '22023',
  'shiftIds must name at most 1000 shifts',
  'setting 1001 target shifts is rejected'
);
select throws_ok(
  $$select public.set_payout_targets(
      '00000000-0000-0000-0000-00000000dead',
      jsonb_build_object('shiftIds', (select value from target_fixture where name = 'over cap')))$$,
  '22023',
  'shiftIds must name at most 1000 shifts',
  'the cap is checked before the payout lookup and the household lock'
);
select throws_ok(
  $$select public.set_payout_targets(
      (select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'payout'),
      jsonb_build_object('shiftIds', (
        select jsonb_build_array(id, id) from public.shifts
        where household_id = '00000000-0000-0000-0000-000000000100' and work_date = '2026-09-02')))$$,
  '22023',
  'shiftIds must not repeat a shift',
  'setting a target shift twice is rejected'
);
select throws_ok(
  $$select public.set_payout_targets(
      (select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'payout'),
      jsonb_build_object('shiftIds', (select value from target_fixture where name = 'at cap')))$$,
  '22023',
  'shiftIds must name shifts of this household',
  'setting 1000 distinct shift ids passes the cap and reaches shift validation'
);
select is(
  (select count(*) from public.audit_events where household_id = '00000000-0000-0000-0000-000000000100' and entity_type = 'ledger_payout_targets'),
  0::bigint,
  'rejected target changes are not audited'
);
select lives_ok(
  $$select public.set_payout_targets(
      (select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'payout'),
      jsonb_build_object('shiftIds', (
        select jsonb_build_array(id) from public.shifts
        where household_id = '00000000-0000-0000-0000-000000000100' and work_date = '2026-09-02')))$$,
  'setting one target shift once still works'
);
select is(
  (select count(*) from public.ledger_payout_targets where household_id = '00000000-0000-0000-0000-000000000100'),
  1::bigint,
  'the target is stored once'
);

-- The approved dry run: the 4000 payout settles the shift and the opening,
-- with nothing left over.
create temporary table approved_dry_run as
select
  public.preview_household_reallocation('00000000-0000-0000-0000-000000000100', public.household_payout_targets('00000000-0000-0000-0000-000000000100')) as preview,
  (select coalesce(string_agg(payout_id::text || ':' || claim_id::text || ':' || amount_cents::text, ',' order by payout_id, claim_id), '')
   from public.compute_household_allocations('00000000-0000-0000-0000-000000000100', public.household_payout_targets('00000000-0000-0000-0000-000000000100'))) as plan_rows;

select matches(
  (select preview ->> 'planDigest' from approved_dry_run),
  '^[0-9a-f]{64}$',
  'the plan digest is a SHA-256 hex digest'
);
select is(
  (select jsonb_build_object('owed', preview -> 'after' -> 'owedCents', 'unapplied', preview -> 'after' -> 'unappliedCreditCents') from approved_dry_run),
  '{"owed": 0, "unapplied": 0}'::jsonb,
  'the approved dry run shows nothing owed and no unapplied credit'
);
select is(
  public.preview_household_reallocation('00000000-0000-0000-0000-000000000100', public.household_payout_targets('00000000-0000-0000-0000-000000000100')) ->> 'planDigest',
  (select preview ->> 'planDigest' from approved_dry_run),
  'an unchanged ledger gives the same digest again'
);

-- A payout recorded after the approval finds nothing left to settle, so the
-- allocations the rebuild would write are the same and only unapplied credit
-- changes. The approval must still lapse.
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-09-04","kind":"payout","signedAmountCents":-500,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000002508"}'::jsonb)$$,
  'a later payout records after the approval'
);
reset role;
select set_config('request.jwt.claim.sub', '', true);

select is(
  (select coalesce(string_agg(payout_id::text || ':' || claim_id::text || ':' || amount_cents::text, ',' order by payout_id, claim_id), '')
   from public.compute_household_allocations('00000000-0000-0000-0000-000000000100', public.household_payout_targets('00000000-0000-0000-0000-000000000100'))),
  (select plan_rows from approved_dry_run),
  'the later payout leaves the allocations the rebuild would write unchanged'
);
select is(
  public.preview_household_reallocation('00000000-0000-0000-0000-000000000100', public.household_payout_targets('00000000-0000-0000-0000-000000000100')) -> 'after' -> 'unappliedCreditCents',
  '500'::jsonb,
  'the later payout is all unapplied credit'
);
select isnt(
  public.preview_household_reallocation('00000000-0000-0000-0000-000000000100', public.household_payout_targets('00000000-0000-0000-0000-000000000100')) ->> 'planDigest',
  (select preview ->> 'planDigest' from approved_dry_run),
  'the later payout changes the plan digest'
);
select throws_ok(
  $$select public.reallocate_household('00000000-0000-0000-0000-000000000100', 'synthetic rebuild', (select preview ->> 'planDigest' from approved_dry_run))$$,
  '40001',
  'the allocation plan no longer matches the approved dry run',
  'the earlier approval no longer applies'
);
select is(
  public.household_uses_allocation_rule('00000000-0000-0000-0000-000000000100'),
  false,
  'the refused rebuild leaves the household on the old matching'
);
select lives_ok(
  $$select public.reallocate_household(
      '00000000-0000-0000-0000-000000000100',
      'synthetic rebuild',
      public.preview_household_reallocation('00000000-0000-0000-0000-000000000100', public.household_payout_targets('00000000-0000-0000-0000-000000000100')) ->> 'planDigest')$$,
  'the current dry run''s digest is accepted'
);
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select is(
  (select jsonb_build_object('ruleAdopted', snapshot -> 'ruleAdopted', 'unapplied', snapshot -> 'unappliedCreditCents')
   from (select public.get_payout_allocations('00000000-0000-0000-0000-000000000100') as snapshot) as allocations),
  '{"ruleAdopted": true, "unapplied": 500}'::jsonb,
  'the rebuild moves the household to the rule with the credit unapplied'
);

select * from finish();
rollback;
