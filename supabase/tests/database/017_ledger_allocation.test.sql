begin;
select plan(53);

-- Part 1, through the RPCs, in the synthetic seed household. The editor
-- starts the ledger with a 10.00 opening balance.
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select lives_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-09-01","kind":"opening","signedAmountCents":1000,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000001701"}'::jsonb)$$,
  'the ledger starts with an opening balance'
);
select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-09-02","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000001702","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":3000,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":null}'::jsonb)$$,
  'a 30.00 due-back shift saves'
);

-- A payout larger than everything owed keeps its remainder.
select lives_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-09-03","kind":"payout","signedAmountCents":-6500,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000001703"}'::jsonb)$$,
  'a payout larger than what is owed records'
);
select is(
  (select jsonb_build_object(
     'opening', (select sum(allocation.amount_cents) from public.ledger_allocations as allocation join public.ledger_transactions as claim on claim.id = allocation.accrual_transaction_id where claim.kind = 'opening' and claim.household_id = '00000000-0000-0000-0000-000000000100'),
     'shift', (select sum(allocation.amount_cents) from public.ledger_allocations as allocation join public.ledger_transactions as claim on claim.id = allocation.accrual_transaction_id where claim.effective_on = '2026-09-02' and claim.household_id = '00000000-0000-0000-0000-000000000100'))),
  '{"opening": 1000, "shift": 3000}'::jsonb,
  'the payout settles the opening balance first, then the oldest shift'
);
select is(
  (public.get_payout_allocations('00000000-0000-0000-0000-000000000100') ->> 'unappliedCreditCents')::bigint,
  2500::bigint,
  'the remainder shows as unapplied credit'
);

-- Shifts logged after the payout take its remainder.
select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-09-05","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000001704","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":2000,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":null}'::jsonb)$$,
  'a shift logged after the payout saves'
);
select is(
  (select sum(allocation.amount_cents) from public.ledger_allocations as allocation join public.ledger_transactions as claim on claim.id = allocation.accrual_transaction_id where claim.effective_on = '2026-09-05' and claim.household_id = '00000000-0000-0000-0000-000000000100'),
  2000::numeric,
  'unapplied credit settles a shift logged after the payout'
);
select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-09-10","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000001705","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":4000,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":null}'::jsonb)$$,
  'a larger later shift saves'
);
select is(
  (select jsonb_build_object(
     'unapplied', (public.get_payout_allocations('00000000-0000-0000-0000-000000000100') ->> 'unappliedCreditCents')::bigint,
     'shiftPaid', (select sum(allocation.amount_cents) from public.ledger_allocations as allocation join public.ledger_transactions as claim on claim.id = allocation.accrual_transaction_id where claim.effective_on = '2026-09-10' and claim.household_id = '00000000-0000-0000-0000-000000000100'))),
  '{"shiftPaid": 500, "unapplied": 0}'::jsonb,
  'the last of the credit goes to the next shift, and none is left unapplied'
);

-- A payout can name a date range before its shifts exist.
select lives_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-09-12","kind":"payout","signedAmountCents":-2000,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000001706","targets":{"fromDate":"2026-09-20","toDate":"2026-09-21"}}'::jsonb)$$,
  'a payout targets dates with no shifts yet'
);
select is(
  (select sum(allocation.amount_cents) from public.ledger_allocations as allocation join public.ledger_transactions as claim on claim.id = allocation.accrual_transaction_id where claim.effective_on = '2026-09-10' and claim.household_id = '00000000-0000-0000-0000-000000000100'),
  2500::numeric,
  'until its shifts exist, a targeted payout settles the oldest claims'
);
select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-09-20","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000001707","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":1500,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":null}'::jsonb)$$,
  'the targeted shift is logged later'
);
select is(
  (select jsonb_build_object(
     'targetedShift', (select sum(allocation.amount_cents) from public.ledger_allocations as allocation join public.ledger_transactions as claim on claim.id = allocation.accrual_transaction_id join public.ledger_transactions as payout on payout.id = allocation.payout_transaction_id where claim.effective_on = '2026-09-20' and payout.effective_on = '2026-09-12'),
     'olderShift', (select sum(allocation.amount_cents) from public.ledger_allocations as allocation join public.ledger_transactions as claim on claim.id = allocation.accrual_transaction_id where claim.effective_on = '2026-09-10' and claim.household_id = '00000000-0000-0000-0000-000000000100'))),
  '{"olderShift": 1000, "targetedShift": 1500}'::jsonb,
  'once logged, the targeted shift takes its payout and the rest goes oldest first'
);

-- A payout can name shifts; the named shifts come before older claims.
select lives_ok(
  $$select public.record_ledger_transaction(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'effectiveDate', '2026-09-22',
      'kind', 'payout',
      'signedAmountCents', -1200,
      'reason', '',
      'idempotencyKey', '00000000-0000-0000-0000-000000001708',
      'targets', jsonb_build_object('shiftIds', jsonb_build_array((select id::text from public.shifts where work_date = '2026-09-10' and household_id = '00000000-0000-0000-0000-000000000100')))))$$,
  'a payout targets a shift by id'
);
select is(
  (select sum(allocation.amount_cents) from public.ledger_allocations as allocation join public.ledger_transactions as payout on payout.id = allocation.payout_transaction_id join public.ledger_transactions as claim on claim.id = allocation.accrual_transaction_id where payout.effective_on = '2026-09-22' and claim.effective_on = '2026-09-10'),
  1200::numeric,
  'the shift-targeted payout settles exactly its shift'
);
select is(
  (select jsonb_build_object('payouts', public.get_payout_allocations('00000000-0000-0000-0000-000000000100') -> 'payouts' -> 2 -> 'target')),
  jsonb_build_object('payouts', jsonb_build_object('shiftIds', jsonb_build_array((select id from public.shifts where work_date = '2026-09-10' and household_id = '00000000-0000-0000-0000-000000000100')))),
  'the stored target is reported with its payout'
);

select throws_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-09-22","kind":"adjustment","signedAmountCents":100,"reason":"targets on an adjustment","idempotencyKey":"00000000-0000-0000-0000-000000001709","targets":{"fromDate":"2026-09-20","toDate":"2026-09-21"}}'::jsonb)$$,
  '22023',
  'only a payout can have targets',
  'an adjustment cannot have targets'
);
select throws_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-09-22","kind":"payout","signedAmountCents":-100,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000001710","targets":{"fromDate":"2026-09-21","toDate":"2026-09-20"}}'::jsonb)$$,
  '22023',
  'toDate must not be before fromDate',
  'a reversed date range is rejected'
);
select throws_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-09-22","kind":"payout","signedAmountCents":-100,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000001711","targets":{"shiftIds":["00000000-0000-0000-0000-00000000dead"]}}'::jsonb)$$,
  '22023',
  'shiftIds must name shifts of this household',
  'a shift outside the household cannot be targeted'
);

-- Invariants after every step above.
select is(
  (select count(*) from (
     select allocation.payout_transaction_id
     from public.ledger_allocations as allocation
     join public.ledger_transactions as payout on payout.id = allocation.payout_transaction_id
     where allocation.household_id = '00000000-0000-0000-0000-000000000100'
     group by allocation.payout_transaction_id, payout.signed_amount_cents
     having sum(allocation.amount_cents) > -payout.signed_amount_cents) as over),
  0::bigint,
  'no payout is allocated beyond its amount'
);
select is(
  (select count(*) from (
     select allocation.accrual_transaction_id
     from public.ledger_allocations as allocation
     join public.ledger_transactions as claim on claim.id = allocation.accrual_transaction_id
     where allocation.household_id = '00000000-0000-0000-0000-000000000100'
     group by allocation.accrual_transaction_id, claim.signed_amount_cents
     having sum(allocation.amount_cents) > claim.signed_amount_cents) as over),
  0::bigint,
  'no claim is allocated beyond its amount'
);
select is(
  (select
     ((select sum(claim."amountCents" - claim."paidCents") from jsonb_to_recordset(snapshot -> 'claims') as claim("amountCents" bigint, "paidCents" bigint))
     - (snapshot ->> 'unappliedCreditCents')::bigint)::bigint
   from (select public.get_payout_allocations('00000000-0000-0000-0000-000000000100') as snapshot) as allocations),
  (select sum(signed_amount_cents) from public.ledger_transactions
   where household_id = '00000000-0000-0000-0000-000000000100' and to_jsonb(ledger_transactions) ->> 'status' = 'active' and kind in ('opening', 'accrual', 'payout'))::bigint,
  'still owed minus unapplied credit equals the balance'
);

-- Voiding a payout releases what it settled.
select lives_ok(
  $$select public.void_ledger_transaction(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'transactionId', (select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'payout' and effective_on = '2026-09-12'),
      'expectedVersion', 1,
      'reason', 'entered twice',
      'idempotencyKey', '00000000-0000-0000-0000-000000001712'))$$,
  'a payout can be voided'
);
select is(
  (select coalesce(sum(allocation.amount_cents), 0) from public.ledger_allocations as allocation join public.ledger_transactions as claim on claim.id = allocation.accrual_transaction_id where claim.effective_on = '2026-09-20' and claim.household_id = '00000000-0000-0000-0000-000000000100'),
  0::numeric,
  'the voided payout no longer settles its shift'
);
select throws_ok(
  $$select public.void_ledger_transaction(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'transactionId', (select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'payout' and effective_on = '2026-09-12'),
      'expectedVersion', 2,
      'reason', 'again',
      'idempotencyKey', '00000000-0000-0000-0000-000000001713'))$$,
  '22023',
  'only an active transaction can be voided',
  'a voided payout cannot be voided again'
);
select throws_ok(
  $$select public.void_ledger_transaction(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'transactionId', (select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'opening'),
      'expectedVersion', 1,
      'reason', 'not allowed',
      'idempotencyKey', '00000000-0000-0000-0000-000000001714'))$$,
  '22023',
  'only a payout or adjustment can be voided',
  'the opening balance cannot be voided'
);
select throws_ok(
  $$select public.void_ledger_transaction(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'transactionId', (select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'payout' and effective_on = '2026-09-22'),
      'expectedVersion', 9,
      'reason', 'stale',
      'idempotencyKey', '00000000-0000-0000-0000-000000001715'))$$,
  'PT409',
  'ledger transaction version is stale',
  'a stale void is rejected'
);

-- Voiding an adjustment takes it off the balance and leaves allocations as they were.
select lives_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-09-23","kind":"adjustment","signedAmountCents":735,"reason":"synthetic correction","idempotencyKey":"00000000-0000-0000-0000-000000001716"}'::jsonb)$$,
  'an adjustment records'
);
create temp table adjustment_void as
select
  (public.get_payout_ledger('00000000-0000-0000-0000-000000000100') ->> 'balanceCents')::bigint as balance_before,
  public.void_ledger_transaction(jsonb_build_object(
    'householdId', '00000000-0000-0000-0000-000000000100',
    'transactionId', (select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'adjustment' and effective_on = '2026-09-23'),
    'expectedVersion', 1,
    'reason', 'entered in error',
    'idempotencyKey', '00000000-0000-0000-0000-000000001717')) as response;
select is(
  (select jsonb_build_object(
     'balanceDrop', balance_before - (response ->> 'balanceCents')::bigint,
     'status', response -> 'transaction' ->> 'status')
   from adjustment_void),
  '{"balanceDrop": 735, "status": "voided"}'::jsonb,
  'voiding an adjustment removes it from the balance'
);

-- Only household members read allocations, and only the service role can
-- preview or rebuild them.
select throws_ok(
  $$select public.preview_household_reallocation('00000000-0000-0000-0000-000000000100')$$,
  '42501',
  null,
  'the browser cannot run the reallocation preview'
);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000beef', true);
select throws_ok(
  $$select public.get_payout_allocations('00000000-0000-0000-0000-000000000100')$$,
  '42501',
  'payout allocations are unavailable',
  'a non-member cannot read allocations'
);
reset role;
select set_config('request.jwt.claim.sub', '', true);

-- The voided 09-12 payout named dates. Its target stops counting, so a full
-- rebuild still validates every remaining target.
select is(
  public.household_payout_targets('00000000-0000-0000-0000-000000000100') ? (select id::text from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'payout' and effective_on = '2026-09-12'),
  false,
  'a voided payout''s target no longer counts'
);
select lives_ok(
  $$select public.reallocate_household(
      '00000000-0000-0000-0000-000000000100',
      'rebuild after a void',
      public.preview_household_reallocation('00000000-0000-0000-0000-000000000100', public.household_payout_targets('00000000-0000-0000-0000-000000000100')) ->> 'planDigest')$$,
  'a household with a voided targeted payout can be rebuilt'
);

-- Rebuilding is idempotent and deterministic.
select is(
  public.apply_household_allocations('00000000-0000-0000-0000-000000000100'),
  '{"deleted": 0, "updated": 0, "inserted": 0}'::jsonb,
  'applying the rule again changes nothing'
);
select is(
  (select jsonb_agg(row_to_json(computed) order by computed.payout_id, computed.claim_id) from public.compute_household_allocations('00000000-0000-0000-0000-000000000100', public.household_payout_targets('00000000-0000-0000-0000-000000000100')) as computed),
  (select jsonb_agg(jsonb_build_object('payout_id', allocation.payout_transaction_id, 'claim_id', allocation.accrual_transaction_id, 'amount_cents', allocation.amount_cents) order by allocation.payout_transaction_id, allocation.accrual_transaction_id) from public.ledger_allocations as allocation where allocation.household_id = '00000000-0000-0000-0000-000000000100'),
  'stored allocations equal the computed rule'
);

-- Part 2: a ledger shaped like production's, with synthetic amounts. Two early
-- payouts left remainders the old rule dropped. Three September shifts were
-- logged after those payouts. Four later payouts were each meant for specific
-- shifts but went to the oldest open ones.
insert into public.households (id, name, ledger_started_on)
values ('00000000-0000-0000-0000-000000001790', 'Production-shaped synthetic ledger', '2026-08-20');
insert into public.ledger_transactions (id, household_id, kind, effective_on, signed_amount_cents, created_by, created_at) values
  ('00000000-0000-0000-0000-000000001800', '00000000-0000-0000-0000-000000001790', 'opening', '2026-08-20', 4275, '00000000-0000-0000-0000-000000000002', '2026-08-20T12:00Z'),
  ('00000000-0000-0000-0000-000000001801', '00000000-0000-0000-0000-000000001790', 'accrual', '2026-08-22', 8610, '00000000-0000-0000-0000-000000000002', '2026-08-22T12:00Z'),
  ('00000000-0000-0000-0000-000000001802', '00000000-0000-0000-0000-000000001790', 'accrual', '2026-08-29', 7335, '00000000-0000-0000-0000-000000000002', '2026-08-29T12:00Z'),
  ('00000000-0000-0000-0000-000000001803', '00000000-0000-0000-0000-000000001790', 'accrual', '2026-09-05', 6490, '00000000-0000-0000-0000-000000000002', '2026-09-05T12:00Z'),
  ('00000000-0000-0000-0000-000000001804', '00000000-0000-0000-0000-000000001790', 'accrual', '2026-09-12', 5120, '00000000-0000-0000-0000-000000000002', '2026-09-12T12:00Z'),
  ('00000000-0000-0000-0000-000000001880', '00000000-0000-0000-0000-000000001790', 'payout',  '2026-09-13', -29422, '00000000-0000-0000-0000-000000000002', '2026-09-13T12:00Z'),
  ('00000000-0000-0000-0000-000000001805', '00000000-0000-0000-0000-000000001790', 'accrual', '2026-09-21', 3870, '00000000-0000-0000-0000-000000000002', '2026-09-21T12:00Z'),
  ('00000000-0000-0000-0000-000000001809', '00000000-0000-0000-0000-000000001790', 'accrual', '2026-10-02', 3215, '00000000-0000-0000-0000-000000000002', '2026-10-02T12:00Z'),
  ('00000000-0000-0000-0000-000000001881', '00000000-0000-0000-0000-000000001790', 'payout',  '2026-10-03', -12990, '00000000-0000-0000-0000-000000000002', '2026-10-03T12:00Z'),
  ('00000000-0000-0000-0000-000000001806', '00000000-0000-0000-0000-000000001790', 'accrual', '2026-09-24', 2765, '00000000-0000-0000-0000-000000000002', '2026-10-05T12:00Z'),
  ('00000000-0000-0000-0000-000000001807', '00000000-0000-0000-0000-000000001790', 'accrual', '2026-09-25', 2330, '00000000-0000-0000-0000-000000000002', '2026-10-05T12:01Z'),
  ('00000000-0000-0000-0000-000000001808', '00000000-0000-0000-0000-000000001790', 'accrual', '2026-09-26', 1960, '00000000-0000-0000-0000-000000000002', '2026-10-05T12:02Z'),
  ('00000000-0000-0000-0000-000000001810', '00000000-0000-0000-0000-000000001790', 'accrual', '2026-10-12', 3985, '00000000-0000-0000-0000-000000000002', '2026-10-12T12:00Z'),
  ('00000000-0000-0000-0000-000000001811', '00000000-0000-0000-0000-000000001790', 'accrual', '2026-10-15', 2145, '00000000-0000-0000-0000-000000000002', '2026-10-15T12:00Z'),
  ('00000000-0000-0000-0000-000000001812', '00000000-0000-0000-0000-000000001790', 'accrual', '2026-10-16', 1890, '00000000-0000-0000-0000-000000000002', '2026-10-16T12:00Z'),
  ('00000000-0000-0000-0000-000000001813', '00000000-0000-0000-0000-000000001790', 'accrual', '2026-10-25', 2455, '00000000-0000-0000-0000-000000000002', '2026-10-25T12:00Z'),
  ('00000000-0000-0000-0000-000000001814', '00000000-0000-0000-0000-000000001790', 'accrual', '2026-11-02', 2820, '00000000-0000-0000-0000-000000000002', '2026-11-02T08:00Z'),
  ('00000000-0000-0000-0000-000000001882', '00000000-0000-0000-0000-000000001790', 'payout',  '2026-10-24', -4035, '00000000-0000-0000-0000-000000000002', '2026-11-02T12:00Z'),
  ('00000000-0000-0000-0000-000000001883', '00000000-0000-0000-0000-000000001790', 'payout',  '2026-11-02', -2455, '00000000-0000-0000-0000-000000000002', '2026-11-02T12:01Z'),
  ('00000000-0000-0000-0000-000000001884', '00000000-0000-0000-0000-000000001790', 'payout',  '2026-10-17', -3985, '00000000-0000-0000-0000-000000000002', '2026-11-02T12:02Z'),
  ('00000000-0000-0000-0000-000000001885', '00000000-0000-0000-0000-000000001790', 'payout',  '2026-10-31', -1385, '00000000-0000-0000-0000-000000000002', '2026-11-02T12:03Z');

-- The old rule's allocations, as production holds them: each payout matched
-- once, when entered, to the oldest accruals dated on or before it. This
-- household isn't on the rule, so the inserts above matched nothing, and the
-- fixture writes the old rows itself.
select set_config('tipledger.allocation_writes', 'on', true);
insert into public.ledger_allocations (household_id, payout_transaction_id, accrual_transaction_id, amount_cents) values
  ('00000000-0000-0000-0000-000000001790', '00000000-0000-0000-0000-000000001880', '00000000-0000-0000-0000-000000001801', 8610),
  ('00000000-0000-0000-0000-000000001790', '00000000-0000-0000-0000-000000001880', '00000000-0000-0000-0000-000000001802', 7335),
  ('00000000-0000-0000-0000-000000001790', '00000000-0000-0000-0000-000000001880', '00000000-0000-0000-0000-000000001803', 6490),
  ('00000000-0000-0000-0000-000000001790', '00000000-0000-0000-0000-000000001880', '00000000-0000-0000-0000-000000001804', 5120),
  ('00000000-0000-0000-0000-000000001790', '00000000-0000-0000-0000-000000001881', '00000000-0000-0000-0000-000000001805', 3870),
  ('00000000-0000-0000-0000-000000001790', '00000000-0000-0000-0000-000000001881', '00000000-0000-0000-0000-000000001809', 3215),
  ('00000000-0000-0000-0000-000000001790', '00000000-0000-0000-0000-000000001882', '00000000-0000-0000-0000-000000001806', 2765),
  ('00000000-0000-0000-0000-000000001790', '00000000-0000-0000-0000-000000001882', '00000000-0000-0000-0000-000000001807', 1270),
  ('00000000-0000-0000-0000-000000001790', '00000000-0000-0000-0000-000000001883', '00000000-0000-0000-0000-000000001807', 1060),
  ('00000000-0000-0000-0000-000000001790', '00000000-0000-0000-0000-000000001883', '00000000-0000-0000-0000-000000001808', 1395),
  ('00000000-0000-0000-0000-000000001790', '00000000-0000-0000-0000-000000001884', '00000000-0000-0000-0000-000000001808', 565),
  ('00000000-0000-0000-0000-000000001790', '00000000-0000-0000-0000-000000001884', '00000000-0000-0000-0000-000000001810', 3420),
  ('00000000-0000-0000-0000-000000001790', '00000000-0000-0000-0000-000000001885', '00000000-0000-0000-0000-000000001810', 565),
  ('00000000-0000-0000-0000-000000001790', '00000000-0000-0000-0000-000000001885', '00000000-0000-0000-0000-000000001811', 820);
select set_config('tipledger.allocation_writes', '', true);

-- The preview names the shifts each later payout was for.
create temp table production_shape_preview as
select public.preview_household_reallocation('00000000-0000-0000-0000-000000001790', '{
  "00000000-0000-0000-0000-000000001882": {"fromDate": "2026-10-15", "toDate": "2026-10-16"},
  "00000000-0000-0000-0000-000000001883": {"fromDate": "2026-10-25", "toDate": "2026-10-25"},
  "00000000-0000-0000-0000-000000001884": {"fromDate": "2026-10-12", "toDate": "2026-10-12"}
}'::jsonb) as preview;

select is(
  (select preview -> 'before' from production_shape_preview),
  '{"owedCents": 12765, "shiftOwedCents": 8490, "unappliedCreditCents": 7772, "staleAllocationCents": 0}'::jsonb,
  'before: the old rule leaves 77.72 of payout credit unapplied, 84.90 of shifts owed and the 42.75 opening unpaid'
);
select is(
  (select jsonb_build_object('balance', preview -> 'balanceCents', 'after', preview -> 'after') from production_shape_preview),
  '{"after": {"owedCents": 4993, "shiftOwedCents": 4993, "unappliedCreditCents": 0, "staleAllocationCents": 0}, "balance": 4993}'::jsonb,
  'after: no credit is unapplied and what is owed equals the balance'
);
select is(
  (select preview -> 'invariants' from production_shape_preview),
  '{"claimsWithinAmount": true, "payoutsWithinAmount": true, "owedMinusUnappliedIsBalance": true}'::jsonb,
  'after: every invariant holds'
);
select is(
  (select jsonb_object_agg(claim ->> 'effectiveDate', (claim ->> 'owedAfterCents')::bigint)
   from production_shape_preview, jsonb_array_elements(preview -> 'claims') as claim
   where (claim ->> 'owedAfterCents')::bigint > 0),
  '{"2026-10-02": 2173, "2026-11-02": 2820}'::jsonb,
  'after: only the two newest unpaid shifts are still owed'
);
select is(
  (select count(*) from public.ledger_allocations where household_id = '00000000-0000-0000-0000-000000001790'),
  14::bigint,
  'the preview changes nothing'
);

-- Until it is approved, nothing moves the household to the rule.
select is(
  public.household_uses_allocation_rule('00000000-0000-0000-0000-000000001790'),
  false,
  'a started ledger stays on the old matching until its rebuild is approved'
);
select throws_ok(
  $$insert into public.ledger_allocations (household_id, payout_transaction_id, accrual_transaction_id, amount_cents)
    values ('00000000-0000-0000-0000-000000001790', '00000000-0000-0000-0000-000000001885', '00000000-0000-0000-0000-000000001812', 1)$$,
  '42501',
  'ledger_allocations changes only through the allocation code',
  'a write to ledger_allocations without the flag aborts'
);
select is(
  (select count(*) from pg_catalog.pg_policies where schemaname = 'public' and tablename = 'ledger_allocations' and cmd in ('INSERT', 'UPDATE', 'DELETE', 'ALL')),
  0::bigint,
  'the browser roles have no write policy on ledger_allocations'
);

-- Store the same targets on the existing payouts. On the old matching that
-- changes no allocation, and each change is audited.
select lives_ok(
  $$select public.set_payout_targets('00000000-0000-0000-0000-000000001882', '{"fromDate": "2026-10-15", "toDate": "2026-10-16"}'::jsonb, 'meant for 10-15 and 10-16');
    select public.set_payout_targets('00000000-0000-0000-0000-000000001883', '{"fromDate": "2026-10-25", "toDate": "2026-10-25"}'::jsonb, 'meant for 10-25');
    select public.set_payout_targets('00000000-0000-0000-0000-000000001884', '{"fromDate": "2026-10-12", "toDate": "2026-10-12"}'::jsonb)$$,
  'targets can be set on existing payouts'
);
select is(
  (select jsonb_build_object('rows', count(*), 'cents', sum(amount_cents)) from public.ledger_allocations where household_id = '00000000-0000-0000-0000-000000001790'),
  '{"rows": 14, "cents": 46500}'::jsonb,
  'setting targets leaves the old allocations as they were'
);
select is(
  (select count(*) from public.audit_events where household_id = '00000000-0000-0000-0000-000000001790' and entity_type = 'ledger_payout_targets'),
  3::bigint,
  'each target change is audited'
);

-- The approved dry run's digest, computed with the proposed targets, is the
-- one the rebuild accepts now that those targets are stored.
select is(
  public.preview_household_reallocation('00000000-0000-0000-0000-000000001790', public.household_payout_targets('00000000-0000-0000-0000-000000001790')) ->> 'planDigest',
  (select preview ->> 'planDigest' from production_shape_preview),
  'the stored targets give the dry run''s plan digest'
);
select throws_ok(
  $$select public.reallocate_household('00000000-0000-0000-0000-000000001790', 'synthetic rebuild', 'not the approved digest')$$,
  '40001',
  'the allocation plan no longer matches the approved dry run',
  'a rebuild without the approved plan digest changes nothing'
);
select throws_ok(
  $$select public.apply_household_allocations('00000000-0000-0000-0000-000000001790')$$,
  '55000',
  'this household has not moved to the allocation rule',
  'allocations can''t be rebuilt outside reallocate_household'
);
select is(
  (public.reallocate_household('00000000-0000-0000-0000-000000001790', 'synthetic rebuild', (select preview ->> 'planDigest' from production_shape_preview)) -> 'changes') ->> 'inserted' is not null,
  true,
  'the approved rebuild runs'
);
select is(
  (select jsonb_build_object(
     '10-15+10-16', (select sum(amount_cents) from public.ledger_allocations where payout_transaction_id = '00000000-0000-0000-0000-000000001882' and accrual_transaction_id in ('00000000-0000-0000-0000-000000001811', '00000000-0000-0000-0000-000000001812')),
     '10-25', (select sum(amount_cents) from public.ledger_allocations where payout_transaction_id = '00000000-0000-0000-0000-000000001883' and accrual_transaction_id = '00000000-0000-0000-0000-000000001813'),
     '10-12', (select sum(amount_cents) from public.ledger_allocations where payout_transaction_id = '00000000-0000-0000-0000-000000001884' and accrual_transaction_id = '00000000-0000-0000-0000-000000001810'))),
  '{"10-12": 3985, "10-25": 2455, "10-15+10-16": 4035}'::jsonb,
  'each later payout settles exactly the shifts it was for'
);
select is(
  public.apply_household_allocations('00000000-0000-0000-0000-000000001790'),
  '{"deleted": 0, "updated": 0, "inserted": 0}'::jsonb,
  'once on the rule, applying it again changes nothing'
);
select is(
  (select jsonb_build_object(
     'onRule', public.household_uses_allocation_rule('00000000-0000-0000-0000-000000001790'),
     'audited', (select count(*) from public.audit_events where household_id = '00000000-0000-0000-0000-000000001790' and entity_type = 'ledger_allocations' and action = 'reallocate'))),
  '{"onRule": true, "audited": 1}'::jsonb,
  'the rebuild moves the household to the rule and is audited'
);

select * from finish();
rollback;
