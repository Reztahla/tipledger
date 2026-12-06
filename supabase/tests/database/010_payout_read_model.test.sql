begin;

select plan(30);

select has_function('public', 'get_payout_ledger', array['uuid'], 'the household-scoped payout ledger RPC exists');
select ok((select prosecdef from pg_proc where oid = 'public.get_payout_ledger(uuid)'::regprocedure), 'the payout ledger RPC is security definer');
select ok((select proconfig @> array['search_path=""']::text[] from pg_proc where oid = 'public.get_payout_ledger(uuid)'::regprocedure), 'the payout ledger RPC has an empty search path');
select ok(not has_function_privilege('anon', 'public.get_payout_ledger(uuid)', 'execute'), 'anonymous users cannot execute the payout ledger RPC');
select ok(has_function_privilege('authenticated', 'public.get_payout_ledger(uuid)', 'execute'), 'authenticated users can execute the payout ledger RPC');
select ok(
  to_regclass('public.ledger_transactions_one_active_opening_per_household') is not null,
  'a durable partial unique index backs the one-active-opening invariant'
);

set local role postgres;
create function pg_temp.payout_ledger_error(p_household_id uuid)
returns jsonb
language plpgsql
as $$
begin
  perform public.get_payout_ledger(p_household_id);
  return null;
exception when others then
  return jsonb_build_object('sqlstate', sqlstate, 'message', sqlerrm);
end;
$$;
insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
values ('00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'payout-outsider@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb);
insert into public.households (id, name)
values ('00000000-0000-0000-0000-000000000200', 'Payout outside household');
insert into public.household_members (id, household_id, user_id, role)
values ('00000000-0000-0000-0000-000000000201', '00000000-0000-0000-0000-000000000200', '00000000-0000-0000-0000-000000000003', 'owner');
insert into public.ledger_transactions (id, household_id, kind, effective_on, signed_amount_cents, created_by)
values ('00000000-0000-0000-0000-000000000990', '00000000-0000-0000-0000-000000000200', 'opening', '2026-08-01', 1, '00000000-0000-0000-0000-000000000003');
select throws_ok(
  $$insert into public.ledger_transactions (id, household_id, kind, effective_on, signed_amount_cents, created_by)
      values ('00000000-0000-0000-0000-000000000991', '00000000-0000-0000-0000-000000000200', 'opening', '2026-08-02', 1, '00000000-0000-0000-0000-000000000003')$$,
  '23505',
  'duplicate key value violates unique constraint "ledger_transactions_one_active_opening_per_household"',
  'the unique-index backstop rejects a concurrent-style second active opening'
);
insert into public.ledger_transactions (id, household_id, kind, effective_on, signed_amount_cents, created_by)
values ('00000000-0000-0000-0000-000000000979', '00000000-0000-0000-0000-000000000100', 'accrual', '2026-07-31', 2000, '00000000-0000-0000-0000-000000000002');
insert into public.import_runs (id, household_id, report_sha256, status, reconciliation, applied_at)
values (
  '00000000-0000-0000-0000-000000000980',
  '00000000-0000-0000-0000-000000000100',
  repeat('a', 64),
  'applied',
  '{"recordedSummaryEvidence":[{"kind":"prior_period_adjustment","comparisonStatus":"adjustment_evidence","recordedCents":-7501,"sourceFile":"Tips JanFebMar 2026.md","line":124,"text":"-75.01 for due back overage from the week previous"}]}'::jsonb,
  now()
);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select lives_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-08-01","kind":"opening","signedAmountCents":0,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000000920"}'::jsonb)$$,
  'an explicit zero opening is recorded through the authoritative ledger RPC'
);
select is(
  (select ledger_started_on from public.households where id = '00000000-0000-0000-0000-000000000100'),
  '2026-08-01'::date,
  'the authoritative opening writes the household live-ledger start date'
);
select is(
  (select status from public.ledger_transactions where id = '00000000-0000-0000-0000-000000000979'),
  'voided',
  'opening retires an unallocated active pre-start accrual'
);
select is(
  (select count(*) from public.audit_events
   where entity_type = 'ledger_transaction'
     and entity_id = '00000000-0000-0000-0000-000000000979'
     and action = 'update'
     and reason = 'accrual predates live ledger start'),
  1::bigint,
  'opening audits the retired pre-start accrual'
);
select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-01","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000000923","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":1000,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":"same-day live accrual"}'::jsonb)$$,
  'a due-back accrued on the opening day is live and FIFO-eligible'
);
select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-02","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000000921","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":5000,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":null}'::jsonb)$$,
  'a live due-back accrual is recorded through the shift RPC'
);
select lives_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-08-03","kind":"payout","signedAmountCents":-6000,"reason":"overpayment","idempotencyKey":"00000000-0000-0000-0000-000000000922"}'::jsonb)$$,
  'an overpayment is recorded through the ledger RPC'
);

select is(
  (public.get_payout_ledger('00000000-0000-0000-0000-000000000100') ->> 'balanceCents')::bigint,
  0::bigint,
  'pre-start accruals remain zero in the live balance while same-day accruals count'
);
select is(
  (public.get_payout_ledger('00000000-0000-0000-0000-000000000100') ->> 'accruedDueBackCents')::bigint,
  6000::bigint,
  'the server snapshot includes same-day but excludes pre-start due-back accruals'
);
select is(
  public.get_payout_ledger('00000000-0000-0000-0000-000000000100') ->> 'ledgerStarted',
  'true',
  'an opening transaction starts the live ledger even when its amount is explicitly zero'
);
select is(
  public.get_payout_ledger('00000000-0000-0000-0000-000000000100') ->> 'ledgerStartedOn',
  '2026-08-01',
  'the snapshot exposes the persisted live-ledger cutoff'
);
select is(
  jsonb_array_length(public.get_payout_ledger('00000000-0000-0000-0000-000000000100') -> 'transactions'),
  4,
  'the one atomic snapshot includes opening, same-day accrual, later accrual, and payout activity'
);
select is(
  (public.get_payout_ledger('00000000-0000-0000-0000-000000000100') -> 'transactions' -> 3 -> 'allocations' -> 0 ->> 'amountCents')::bigint,
  1000::bigint,
  'FIFO applies the same-day live accrual before later due-back'
);
select is(
  (public.get_payout_ledger('00000000-0000-0000-0000-000000000100') -> 'transactions' -> 3 -> 'allocations' -> 1 ->> 'amountCents')::bigint,
  5000::bigint,
  'the payout activity then applies the next eligible accrual'
);
select is(
  (select count(*) from public.ledger_allocations where accrual_transaction_id = '00000000-0000-0000-0000-000000000979'),
  0::bigint,
  'the retired pre-start accrual receives no FIFO payout allocation'
);
select is(
  public.get_payout_ledger('00000000-0000-0000-0000-000000000100') -> 'historicalEvidence' -> 0,
  '{"line": 124, "recordedCents": -7501, "sourceFile": "Tips JanFebMar 2026.md", "text": "-75.01 for due back overage from the week previous"}'::jsonb,
  'the February -75.01 is returned only as imported reconciliation evidence'
);
select is(
  (select count(*) from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000000200'),
  0::bigint,
  'RLS does not expose a foreign household ledger row through the raw table'
);
select is(
  pg_temp.payout_ledger_error('00000000-0000-0000-0000-000000000200'),
  pg_temp.payout_ledger_error('00000000-0000-0000-0000-000000000999'),
  'a foreign household UUID and absent UUID have indistinguishable payout read errors'
);
select is(
  pg_temp.payout_ledger_error('00000000-0000-0000-0000-000000000999'),
  '{"message": "payout ledger is unavailable", "sqlstate": "42501"}'::jsonb,
  'an unavailable payout ledger has one generic authorization response'
);
select throws_ok(
  $$select public.get_payout_ledger('00000000-0000-0000-0000-000000000200')$$,
  '42501',
  'payout ledger is unavailable',
  'a household member cannot use the RPC to read another household ledger'
);

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', true);
select is(
  public.get_payout_ledger('00000000-0000-0000-0000-000000000200') ->> 'ledgerStarted',
  'false',
  'the snapshot derives ledgerStarted from households.ledger_started_on rather than an opening row count'
);
select is(
  (public.get_payout_ledger('00000000-0000-0000-0000-000000000200') ->> 'balanceCents')::bigint,
  0::bigint,
  'a transaction without a persisted start date has no live balance effect'
);
select is(
  jsonb_array_length(public.get_payout_ledger('00000000-0000-0000-0000-000000000200') -> 'transactions'),
  0,
  'a transaction without a persisted start date has no live activity effect'
);

select * from finish();
rollback;
