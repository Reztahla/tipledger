begin;

select plan(44);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select lives_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-11",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000000960",
      "segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],
      "dueBackCents":5000,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":"fix-round fixture"
    }'::jsonb)$$,
  'the RPC remains available to an authenticated editor'
);
select is(
  (select count(*)
   from unnest(array['shifts', 'work_segments', 'shift_tips', 'shift_deductions', 'ledger_transactions', 'ledger_allocations']) as financial_table(table_name)
   cross join unnest(array['insert', 'update', 'delete']) as financial_privilege(privilege_name)
   where has_table_privilege('authenticated', 'public.' || financial_table.table_name, financial_privilege.privilege_name)),
  0::bigint,
  'authenticated users have no direct financial INSERT, UPDATE, or DELETE privileges'
);
select throws_ok(
  $$insert into public.shifts (household_id, work_date, created_by)
      values ('00000000-0000-0000-0000-000000000100', '2026-08-12', '00000000-0000-0000-0000-000000000002')$$,
  '42501',
  'permission denied for table shifts'
);
select throws_ok(
  $$update public.shifts set note = 'raw update' where work_date = '2026-08-11'$$,
  '42501',
  'permission denied for table shifts'
);
select throws_ok(
  $$delete from public.shifts where work_date = '2026-08-11'$$,
  '42501',
  'permission denied for table shifts'
);
select throws_ok(
  $$select public.soft_delete_shift(
      (select id from public.shifts where work_date = '2026-08-11'),
      null,
      'null version must fail',
      '00000000-0000-0000-0000-000000000961'
    )$$,
  '22023',
  'expectedVersion must be positive'
);
select is(
  (select jsonb_build_object('status', status, 'version', version) from public.shifts where work_date = '2026-08-11'),
  '{"status": "active", "version": 1}'::jsonb,
  'a null delete version leaves the shift unchanged'
);
select ok(
  exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'ledger_transactions'
      and column_name = 'status'
  ),
  'ledger transactions have explicit reversible lifecycle state'
);

select lives_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-13",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000000962",
      "segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],
      "dueBackCents":5000,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":"reversible accrual fixture"
    }'::jsonb)$$,
  'an unallocated due-back accrual saves'
);
select is(
  (select to_jsonb(transaction) ->> 'status'
   from public.ledger_transactions as transaction
   where transaction.shift_id = (select id from public.shifts where work_date = '2026-08-13')),
  'active',
  'a new due-back accrual starts active'
);
select lives_ok(
  $$select public.save_shift(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'shiftId', (select id::text from public.shifts where work_date = '2026-08-13'),
      'workDate', '2026-08-13',
      'expectedVersion', 1,
      'idempotencyKey', '00000000-0000-0000-0000-000000000963',
      'segments', jsonb_build_array(jsonb_build_object('startMinute', 1020, 'endMinute', 1080, 'role', 'normal')),
      'dueBackCents', 0,
      'cashCents', 0,
      'deductionCents', 0,
      'deductionReason', null,
      'note', 'zeroed due-back'
    ))$$,
  'an unallocated due-back can be edited to zero'
);
select is(
  (select to_jsonb(transaction) ->> 'status'
   from public.ledger_transactions as transaction
   where transaction.shift_id = (select id from public.shifts where work_date = '2026-08-13')),
  'voided',
  'zero due-back voids rather than deletes the linked accrual'
);
select is(
  (select id::text from public.ledger_transactions as transaction
   where transaction.shift_id = (select id from public.shifts where work_date = '2026-08-13')),
  (select entity_id::text from public.audit_events
   where entity_type = 'ledger_transaction'
     and action = 'insert'
     and entity_id in (select id from public.ledger_transactions where shift_id = (select id from public.shifts where work_date = '2026-08-13'))),
  'voiding retains the original accrual row identity'
);
select is(
  (select jsonb_build_object(
    'rowCount', count(*),
    'activeBalanceCents', coalesce(sum(signed_amount_cents) filter (where to_jsonb(transaction) ->> 'status' = 'active'), 0)
  ) from public.ledger_transactions as transaction
   where transaction.shift_id = (select id from public.shifts where work_date = '2026-08-13')),
  '{"activeBalanceCents": 0, "rowCount": 1}'::jsonb,
  'a voided accrual is retained but excluded from the active balance'
);
select is(
  (select string_agg(action, ',' order by action)
   from public.audit_events
   where entity_type = 'ledger_transaction'
     and entity_id = (select id from public.ledger_transactions where shift_id = (select id from public.shifts where work_date = '2026-08-13'))),
  'insert,update',
  'voiding accrual state is audited as an update, never deletion'
);
select lives_ok(
  $$select public.save_shift(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'shiftId', (select id::text from public.shifts where work_date = '2026-08-13'),
      'workDate', '2026-08-13',
      'expectedVersion', 2,
      'idempotencyKey', '00000000-0000-0000-0000-000000000964',
      'segments', jsonb_build_array(jsonb_build_object('startMinute', 1020, 'endMinute', 1080, 'role', 'normal')),
      'dueBackCents', 6000,
      'cashCents', 0,
      'deductionCents', 0,
      'deductionReason', null,
      'note', 'reactivated due-back'
    ))$$,
  'a later positive due-back reactivates the historical accrual'
);
select is(
  (select jsonb_build_object(
    'id', transaction.id,
    'status', to_jsonb(transaction) ->> 'status',
    'amount', transaction.signed_amount_cents
  ) from public.ledger_transactions as transaction
   where transaction.shift_id = (select id from public.shifts where work_date = '2026-08-13')),
  (select jsonb_build_object('id', entity_id, 'status', 'active', 'amount', 6000)
   from public.audit_events
   where entity_type = 'ledger_transaction'
     and action = 'insert'
     and entity_id in (select id from public.ledger_transactions where shift_id = (select id from public.shifts where work_date = '2026-08-13'))),
  'reactivation preserves identity and restores the current due-back amount'
);
select lives_ok(
  $$select public.soft_delete_shift(
      (select id from public.shifts where work_date = '2026-08-13'),
      3,
      'reversible delete',
      '00000000-0000-0000-0000-000000000965'
    )$$,
  'an unallocated shift can be soft-deleted'
);
select is(
  (select jsonb_build_object(
    'shiftStatus', (select status from public.shifts where work_date = '2026-08-13'),
    'accrualStatus', to_jsonb(transaction) ->> 'status'
  ) from public.ledger_transactions as transaction
   where transaction.shift_id = (select id from public.shifts where work_date = '2026-08-13')),
  '{"accrualStatus": "voided", "shiftStatus": "deleted"}'::jsonb,
  'soft deletion voids the linked unallocated accrual'
);
select throws_ok(
  $$select public.restore_shift(
      (select id from public.shifts where work_date = '2026-08-13'),
      null,
      'null version must fail',
      '00000000-0000-0000-0000-000000000966'
    )$$,
  '22023',
  'expectedVersion must be positive'
);
select is(
  (select jsonb_build_object('status', status, 'version', version) from public.shifts where work_date = '2026-08-13'),
  '{"status": "deleted", "version": 4}'::jsonb,
  'a null restore version leaves the deleted shift unchanged'
);
select lives_ok(
  $$select public.restore_shift(
      (select id from public.shifts where work_date = '2026-08-13'),
      4,
      'restore reversible delete',
      '00000000-0000-0000-0000-000000000967'
    )$$,
  'a no-payout soft deletion can be restored'
);
select is(
  jsonb_build_object(
    'shiftStatus', (select status from public.shifts where work_date = '2026-08-13'),
    'version', (select version from public.shifts where work_date = '2026-08-13'),
    'accrualStatus', (select to_jsonb(transaction) ->> 'status' from public.ledger_transactions as transaction where transaction.shift_id = (select id from public.shifts where work_date = '2026-08-13')),
    'activeBalanceCents', (select coalesce(sum(transaction.signed_amount_cents) filter (where to_jsonb(transaction) ->> 'status' = 'active'), 0) from public.ledger_transactions as transaction where transaction.shift_id = (select id from public.shifts where work_date = '2026-08-13'))
  ),
  '{"accrualStatus": "active", "activeBalanceCents": 6000, "shiftStatus": "active", "version": 5}'::jsonb,
  'restore reactivates the current positive accrual and balance exactly'
);
select is(
  (select count(*) from realtime.messages
   where payload ->> 'entityType' = 'ledger_transaction'
     and payload ->> 'id' = (select id::text from public.ledger_transactions where shift_id = (select id from public.shifts where work_date = '2026-08-13'))),
  5::bigint,
  'every accrual insert, void, reactivation, delete void, and restore reactivation broadcasts an update'
);

select lives_ok(
  $$select public.record_ledger_transaction('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "effectiveDate":"2026-08-10",
      "kind":"opening",
      "signedAmountCents":0,
      "reason":"",
      "idempotencyKey":"00000000-0000-0000-0000-000000000975"
    }'::jsonb)$$,
  'an explicit zero opening starts the live ledger before payouts'
);
select lives_ok(
  $$select public.record_ledger_transaction('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "effectiveDate":"2026-08-14",
      "kind":"payout",
      "signedAmountCents":-8000,
      "reason":"partial payout blocks deletion",
      "idempotencyKey":"00000000-0000-0000-0000-000000000968"
    }'::jsonb)$$,
  'a partial payout allocates the restored accrual'
);
-- A paid shift's due-back can change or go: its allocations are released and
-- the payout credit moves to whatever is still owed (here, nothing).
select lives_ok(
  $$select public.save_shift(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'shiftId', (select id::text from public.shifts where work_date = '2026-08-13'),
      'workDate', '2026-08-13',
      'expectedVersion', 5,
      'idempotencyKey', '00000000-0000-0000-0000-000000000973',
      'segments', jsonb_build_array(jsonb_build_object('startMinute', 1020, 'endMinute', 1080, 'role', 'normal')),
      'dueBackCents', 0,
      'cashCents', 0,
      'deductionCents', 0,
      'deductionReason', null,
      'note', 'zeroing a paid due-back releases its allocation'
    ))$$,
  'a paid shift can have its due-back zeroed'
);
select is(
  (select jsonb_build_object(
     'shiftVersion', (select version from public.shifts where work_date = '2026-08-13'),
     'accrualStatus', (select to_jsonb(transaction) ->> 'status' from public.ledger_transactions as transaction where transaction.shift_id = (select id from public.shifts where work_date = '2026-08-13')),
     'shiftAllocatedCents', (select coalesce(sum(amount_cents), 0) from public.ledger_allocations where accrual_transaction_id = (select id from public.ledger_transactions where shift_id = (select id from public.shifts where work_date = '2026-08-13'))),
     'householdAllocatedCents', (select coalesce(sum(amount_cents), 0) from public.ledger_allocations where household_id = '00000000-0000-0000-0000-000000000100'))),
  '{"accrualStatus": "voided", "shiftVersion": 6, "shiftAllocatedCents": 0, "householdAllocatedCents": 5000}'::jsonb,
  'zeroing voids the accrual and releases its allocation; the 08-11 shift stays paid'
);
select lives_ok(
  $$select public.save_shift(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'shiftId', (select id::text from public.shifts where work_date = '2026-08-13'),
      'workDate', '2026-08-13',
      'expectedVersion', 6,
      'idempotencyKey', '00000000-0000-0000-0000-000000000969',
      'segments', jsonb_build_array(jsonb_build_object('startMinute', 1020, 'endMinute', 1080, 'role', 'normal')),
      'dueBackCents', 6000,
      'cashCents', 0,
      'deductionCents', 0,
      'deductionReason', null,
      'note', 'restored due-back'
    ))$$,
  'restoring the due-back saves'
);
select is(
  (select sum(amount_cents) from public.ledger_allocations where accrual_transaction_id = (select id from public.ledger_transactions where shift_id = (select id from public.shifts where work_date = '2026-08-13'))),
  3000::numeric,
  'the payout credit left after the 08-11 shift settles the restored due-back'
);
select lives_ok(
  $$select public.record_ledger_transaction('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "effectiveDate":"2026-08-15",
      "kind":"payout",
      "signedAmountCents":-3000,
      "reason":"payout beyond what is owed",
      "idempotencyKey":"00000000-0000-0000-0000-000000000970"
    }'::jsonb)$$,
  'a payout beyond what is owed records'
);
select lives_ok(
  $$select public.soft_delete_shift(
      (select id from public.shifts where work_date = '2026-08-13'),
      7,
      'deleting a paid shift releases its allocations',
      '00000000-0000-0000-0000-000000000971'
  )$$,
  'a paid shift can be soft-deleted'
);
select is(
  (select jsonb_build_object(
     'shiftStatus', (select status from public.shifts where work_date = '2026-08-13'),
     'accrualStatus', (select to_jsonb(transaction) ->> 'status' from public.ledger_transactions as transaction where transaction.shift_id = (select id from public.shifts where work_date = '2026-08-13')))),
  '{"accrualStatus": "voided", "shiftStatus": "deleted"}'::jsonb,
  'soft deletion voids the paid accrual'
);
select is(
  (select coalesce(sum(amount_cents), 0) from public.ledger_allocations where accrual_transaction_id = (select id from public.ledger_transactions where shift_id = (select id from public.shifts where work_date = '2026-08-13'))),
  0::numeric,
  'a deleted shift keeps no allocations'
);
select is(
  (select -sum(signed_amount_cents) from public.ledger_transactions
   where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'payout' and to_jsonb(ledger_transactions) ->> 'status' = 'active')
  - (select sum(amount_cents) from public.ledger_allocations where household_id = '00000000-0000-0000-0000-000000000100'),
  6000::numeric,
  'the payout credit the 08-11 shift does not need stays unapplied'
);

reset role;
select lives_ok(
  $$insert into public.households (id, name) values ('00000000-0000-0000-0000-000000000200', 'Idempotency scope household');
    insert into public.household_members (id, household_id, user_id, role)
      values ('00000000-0000-0000-0000-000000000201', '00000000-0000-0000-0000-000000000200', '00000000-0000-0000-0000-000000000002', 'editor')$$,
  'a second household membership permits independent idempotency scope coverage'
);
set local role authenticated;
select lives_ok(
  $$select public.record_ledger_transaction('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "effectiveDate":"2026-08-16",
      "kind":"adjustment",
      "signedAmountCents":1,
      "reason":"idempotency scope coverage",
      "idempotencyKey":"00000000-0000-0000-0000-000000000972"
    }'::jsonb)$$,
  'an idempotency key can be used for an adjustment command in the first household'
);
select lives_ok(
  $$select public.record_ledger_transaction('{
      "householdId":"00000000-0000-0000-0000-000000000200",
      "effectiveDate":"2026-08-16",
      "kind":"opening",
      "signedAmountCents":0,
      "reason":"",
      "idempotencyKey":"00000000-0000-0000-0000-000000000972"
    }'::jsonb)$$,
  'the same idempotency key is independent in a second household'
);
select lives_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-17",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000000972",
      "segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],
      "dueBackCents":0,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":"operation scope"
    }'::jsonb)$$,
  'the same idempotency key is independent across operations'
);
select is(
  (select count(*) from public.request_idempotency where idempotency_key = '00000000-0000-0000-0000-000000000972'),
  3::bigint,
  'idempotency uniqueness is scoped by both household and operation'
);
select is(
  (select count(*) from public.request_idempotency
   where idempotency_key = '00000000-0000-0000-0000-000000000972'
     and command_hash ~ '^[0-9a-f]{64}$'),
  3::bigint,
  'financial command fingerprints use 64-hex SHA-256 hashes'
);

reset role;
select ok(
  to_regprocedure('public.lock_financial_household(uuid)') is not null,
  'all financial commands share an explicit household lock helper'
);
select lives_ok(
  $$select public.lock_financial_household('00000000-0000-0000-0000-000000000100')$$,
  'the shared financial lock helper locks an existing household'
);
select ok(
  exists (
    select 1
    from pg_locks as lock
    where lock.relation = 'public.households'::regclass
      and lock.mode = 'RowShareLock'
      and lock.granted
  ),
  'the shared helper establishes the household row-lock relation before child locks'
);

select * from finish();
rollback;
