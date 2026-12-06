begin;

select plan(35);

select lives_ok(
  $$insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
      values ('00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'outside-ledger@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb);
    insert into public.households (id, name) values ('00000000-0000-0000-0000-000000000200', 'Outside ledger household');
    insert into public.household_members (id, household_id, user_id, role)
      values ('00000000-0000-0000-0000-000000000201', '00000000-0000-0000-0000-000000000200', '00000000-0000-0000-0000-000000000003', 'owner')$$,
  'a foreign ledger editor fixture can be created'
);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', true);

select throws_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000200","effectiveDate":"2026-08-09","kind":"payout","signedAmountCents":-1,"reason":"before live ledger start","idempotencyKey":"00000000-0000-0000-0000-000000000910"}'::jsonb)$$,
  '22023',
  'live ledger has not started',
  'a payout cannot be recorded before the live ledger opening'
);
select throws_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000200","effectiveDate":"2026-08-09","kind":"adjustment","signedAmountCents":1,"reason":"before live ledger start","idempotencyKey":"00000000-0000-0000-0000-000000000911"}'::jsonb)$$,
  '22023',
  'live ledger has not started',
  'an adjustment cannot be recorded before the live ledger opening'
);
reset role;
insert into public.households (id, name)
values ('00000000-0000-0000-0000-000000000300', 'Allocated pre-start opening fixture');
insert into public.household_members (id, household_id, user_id, role)
values ('00000000-0000-0000-0000-000000000301', '00000000-0000-0000-0000-000000000300', '00000000-0000-0000-0000-000000000003', 'owner');
insert into public.ledger_transactions (id, household_id, kind, effective_on, signed_amount_cents, created_by)
values
  ('00000000-0000-0000-0000-000000000930', '00000000-0000-0000-0000-000000000300', 'accrual', '2026-08-08', 500, '00000000-0000-0000-0000-000000000003'),
  ('00000000-0000-0000-0000-000000000931', '00000000-0000-0000-0000-000000000300', 'accrual', '2026-08-09', 700, '00000000-0000-0000-0000-000000000003'),
  ('00000000-0000-0000-0000-000000000932', '00000000-0000-0000-0000-000000000300', 'payout', '2026-08-09', -100, '00000000-0000-0000-0000-000000000003');
-- Allocation rows are written only by the allocation code; a fixture says so.
select set_config('tipledger.allocation_writes', 'on', true);
insert into public.ledger_allocations (id, household_id, payout_transaction_id, accrual_transaction_id, amount_cents)
values ('00000000-0000-0000-0000-000000000933', '00000000-0000-0000-0000-000000000300', '00000000-0000-0000-0000-000000000932', '00000000-0000-0000-0000-000000000930', 100);
select set_config('tipledger.allocation_writes', '', true);
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', true);
select throws_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000300","effectiveDate":"2026-08-10","kind":"opening","signedAmountCents":0,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000000934"}'::jsonb)$$,
  '23514',
  'cannot start live ledger with allocated pre-start due-back',
  'opening rejects atomically when any pre-start accrual already has an allocation'
);
select is(
  (select ledger_started_on from public.households where id = '00000000-0000-0000-0000-000000000300'),
  null::date,
  'a rejected allocated pre-start opening leaves the household unstarted'
);
select is(
  (select count(*) from public.ledger_transactions as transaction
   where transaction.household_id = '00000000-0000-0000-0000-000000000300'
     and transaction.kind = 'accrual'
     and transaction.status = 'active'),
  2::bigint,
  'a rejected allocated pre-start opening performs no partial accrual retirement'
);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', true);
select lives_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000200","effectiveDate":"2026-08-10","kind":"opening","signedAmountCents":0,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000000912"}'::jsonb)$$,
  'an explicit zero opening starts a separate live ledger'
);
select throws_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000200","effectiveDate":"2026-08-09","kind":"payout","signedAmountCents":-1,"reason":"backdated","idempotencyKey":"00000000-0000-0000-0000-000000000913"}'::jsonb)$$,
  '22023',
  'effectiveDate must be on or after live ledger start',
  'a payout cannot be backdated before the persisted live ledger start'
);

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-08-01","kind":"opening","signedAmountCents":0,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000000914"}'::jsonb)$$,
  'the first zero opening atomically starts the primary household ledger'
);
select is(
  (select ledger_started_on from public.households where id = '00000000-0000-0000-0000-000000000100'),
  '2026-08-01'::date,
  'the first opening persists its effective date as the live ledger boundary'
);
select throws_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-08-01","kind":"opening","signedAmountCents":0,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000000915"}'::jsonb)$$,
  '22023',
  'live ledger has already started',
  'a second same-day opening is rejected atomically'
);
select throws_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-08-02","kind":"opening","signedAmountCents":1,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000000916"}'::jsonb)$$,
  '22023',
  'live ledger has already started',
  'a second opening on a distinct date is rejected atomically'
);

select lives_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-01",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000000920",
      "segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],
      "dueBackCents":3000,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":null
    }'::jsonb)$$,
  'the oldest accrual shift saves'
);
select lives_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-02",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000000921",
      "segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],
      "dueBackCents":7000,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":null
    }'::jsonb)$$,
  'the newer accrual shift saves'
);
select is(
  (select sum(signed_amount_cents) from public.ledger_transactions where kind = 'accrual'),
  10000::numeric,
  'shift due-back accruals reconcile to 10000 cents'
);

select lives_ok(
  $$select public.record_ledger_transaction('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "effectiveDate":"2026-08-03",
      "kind":"payout",
      "signedAmountCents":-5000,
      "reason":"partial payout",
      "idempotencyKey":"00000000-0000-0000-0000-000000000922"
    }'::jsonb)$$,
  'a partial payout records atomically'
);
select is(
  (select (response ->> 'balanceCents')::bigint from public.request_idempotency where idempotency_key = '00000000-0000-0000-0000-000000000922'),
  5000::bigint,
  'a partial payout leaves the unallocated balance in integer cents'
);
select is(
  (select amount_cents
   from public.ledger_allocations
   where payout_transaction_id = (select id from public.ledger_transactions where signed_amount_cents = -5000)
     and accrual_transaction_id = (select id from public.ledger_transactions where kind = 'accrual' and effective_on = '2026-08-01')),
  3000::bigint,
  'the partial payout allocates the oldest accrual first'
);
select is(
  (select amount_cents
   from public.ledger_allocations
   where payout_transaction_id = (select id from public.ledger_transactions where signed_amount_cents = -5000)
     and accrual_transaction_id = (select id from public.ledger_transactions where kind = 'accrual' and effective_on = '2026-08-02')),
  2000::bigint,
  'the remainder of a partial payout allocates the next accrual'
);

select lives_ok(
  $$select public.record_ledger_transaction('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "effectiveDate":"2026-08-04",
      "kind":"payout",
      "signedAmountCents":-6000,
      "reason":"overpayment creates credit",
      "idempotencyKey":"00000000-0000-0000-0000-000000000923"
    }'::jsonb)$$,
  'an overpayment records as a payout'
);
select is(
  (select (response ->> 'balanceCents')::bigint from public.request_idempotency where idempotency_key = '00000000-0000-0000-0000-000000000923'),
  (-1000)::bigint,
  'an overpayment preserves a negative one-dollar credit'
);
select is(
  (select sum(amount_cents) from public.ledger_allocations
   where payout_transaction_id = (select id from public.ledger_transactions where signed_amount_cents = -6000)),
  5000::numeric,
  'an overpayment allocates only the remaining accrual amount'
);
select is(
  (select jsonb_build_object(
    'accruals', (select sum(signed_amount_cents) from public.ledger_transactions where kind = 'accrual'),
    'payouts', (select sum(signed_amount_cents) from public.ledger_transactions where kind = 'payout'),
    'allocations', (select sum(amount_cents) from public.ledger_allocations)
  )),
  '{"accruals": 10000, "allocations": 10000, "payouts": -11000}'::jsonb,
  'allocations reconcile exactly while the unallocated payout remains credit'
);
select is(
  public.record_ledger_transaction('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "effectiveDate":"2026-08-04",
      "kind":"payout",
      "signedAmountCents":-6000,
      "reason":"overpayment creates credit",
      "idempotencyKey":"00000000-0000-0000-0000-000000000923"
    }'::jsonb),
  (select response from public.request_idempotency where idempotency_key = '00000000-0000-0000-0000-000000000923'),
  'a duplicate ledger command returns its stored result'
);
select is(
  (select count(*) from public.ledger_transactions where kind = 'payout'),
  2::bigint,
  'a duplicate payout creates no additional ledger transaction'
);
select throws_ok(
  $$select public.record_ledger_transaction('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "effectiveDate":"2026-08-05",
      "kind":"payout",
      "signedAmountCents":500,
      "reason":"wrong sign",
      "idempotencyKey":"00000000-0000-0000-0000-000000000924"
    }'::jsonb)$$,
  '22023',
  'payout signedAmountCents must be negative'
);
select throws_ok(
  $$select public.record_ledger_transaction('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "effectiveDate":"2026-08-05",
      "kind":"adjustment",
      "signedAmountCents":100,
      "reason":"",
      "idempotencyKey":"00000000-0000-0000-0000-000000000925"
    }'::jsonb)$$,
  '22023',
  'adjustment reason is required'
);
select throws_ok(
  $$select public.record_ledger_transaction('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "effectiveDate":"2026-08-05",
      "kind":"opening",
      "signedAmountCents":12.5,
      "reason":"",
      "idempotencyKey":"00000000-0000-0000-0000-000000000926"
    }'::jsonb)$$,
  '22023',
  'signedAmountCents must be an integer'
);
select is(
  (select count(*) from public.ledger_transactions where effective_on = '2026-08-05'),
  0::bigint,
  'invalid ledger commands leave no transaction behind'
);
select ok(
  (select count(*) >= 4 from public.audit_events where entity_type = 'ledger_transaction'),
  'accruals and payouts create immutable ledger audit records'
);
select ok(
  not has_column_privilege('authenticated', 'public.households', 'ledger_started_on', 'update'),
  'authenticated users cannot update the persisted live-ledger start column'
);
select throws_ok(
  $$update public.households
      set ledger_started_on = '2026-08-02'
      where id = '00000000-0000-0000-0000-000000000100'$$,
  '42501',
  'permission denied for table households',
  'an editor cannot directly move the persisted live-ledger start date'
);
select is(
  (select ledger_started_on from public.households where id = '00000000-0000-0000-0000-000000000100'),
  '2026-08-01'::date,
  'a rejected direct update leaves the live-ledger cutoff unchanged'
);
select lives_ok(
  $$update public.households
      set name = 'Primary household settings remain editable'
      where id = '00000000-0000-0000-0000-000000000100'$$,
  'an editor retains direct update permission for ordinary household settings'
);

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', true);
select throws_ok(
  $$select public.record_ledger_transaction('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "effectiveDate":"2026-08-05",
      "kind":"opening",
      "signedAmountCents":1,
      "reason":"",
      "idempotencyKey":"00000000-0000-0000-0000-000000000927"
    }'::jsonb)$$,
  '42501',
  'ledger commands require editor membership in the target household'
);

select * from finish();
rollback;
