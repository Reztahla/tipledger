begin;

select plan(63);

select lives_ok(
  $$insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
      values ('00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'outside-owner@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb);
    insert into public.households (id, name) values ('00000000-0000-0000-0000-000000000200', 'Outside household');
    insert into public.household_members (id, household_id, user_id, role)
      values ('00000000-0000-0000-0000-000000000201', '00000000-0000-0000-0000-000000000200', '00000000-0000-0000-0000-000000000003', 'owner')$$,
  'a foreign household owner fixture can be created'
);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select lives_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-06",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000000901",
      "segments":[{"startMinute":1020,"endMinute":1312,"role":"normal"}],
      "dueBackCents":15144,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":"normal shift"
    }'::jsonb)$$,
  'a normal shift saves atomically'
);
select is(
  (select status from public.shifts where work_date = '2026-08-06'),
  'active',
  'a saved shift is active'
);
select is(
  (select jsonb_build_object(
    'durationMinutes', (select duration_minutes from public.work_segments where shift_id = public.shifts.id),
    'rateCentsPerHour', (select rate_cents_per_hour from public.work_segments where shift_id = public.shifts.id),
    'dueBackCents', (select due_back_cents from public.shift_tips where shift_id = public.shifts.id),
    'cashCents', (select cash_cents from public.shift_tips where shift_id = public.shifts.id)
  ) from public.shifts where work_date = '2026-08-06'),
  '{"cashCents": 0, "dueBackCents": 15144, "durationMinutes": 292, "rateCentsPerHour": 1000}'::jsonb,
  'the normal shift persists integer minutes, effective rate, and tips'
);
select is(
  (select (response ->> 'grossWageCents')::bigint
   from public.request_idempotency
   where idempotency_key = '00000000-0000-0000-0000-000000000901'),
  4867::bigint,
  'the normal shift rounds its 292-minute wage once to 4867 cents'
);
select is(
  (select signed_amount_cents from public.ledger_transactions where shift_id = (select id from public.shifts where work_date = '2026-08-06')),
  15144::bigint,
  'a normal shift stores its due-back as a positive accrual'
);
select ok(
  (select before_state is null and after_state ->> 'id' = (select id::text from public.shifts where work_date = '2026-08-06')
   from public.audit_events
   where entity_type = 'shift' and action = 'insert'),
  'saving a shift records an audit event with before and after states'
);
select is(
  public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-06",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000000901",
      "segments":[{"startMinute":1020,"endMinute":1312,"role":"normal"}],
      "dueBackCents":15144,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":"normal shift"
    }'::jsonb),
  (select response from public.request_idempotency where idempotency_key = '00000000-0000-0000-0000-000000000901'),
  'a duplicate shift idempotency key returns the stored response'
);
select is(
  (select jsonb_build_object(
    'segments', (select count(*) from public.work_segments where shift_id = public.shifts.id),
    'accruals', (select count(*) from public.ledger_transactions where shift_id = public.shifts.id)
  ) from public.shifts where work_date = '2026-08-06'),
  '{"accruals": 1, "segments": 1}'::jsonb,
  'a duplicate shift command creates no additional children'
);
select throws_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-06",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000000901",
      "segments":[{"startMinute":1020,"endMinute":1312,"role":"normal"}],
      "dueBackCents":15144,
      "cashCents":1,
      "deductionCents":0,
      "deductionReason":null,
      "note":"conflicting replay"
    }'::jsonb)$$,
  '23505',
  'idempotency key was already used for a different command'
);
select is(
  (select cash_cents from public.shift_tips where shift_id = (select id from public.shifts where work_date = '2026-08-06')),
  0::bigint,
  'a conflicting replay cannot overwrite the original shift'
);

set local role postgres;
update public.wage_rates
set effective_to = '2026-01-17'
where household_id = '00000000-0000-0000-0000-000000000100'
  and role = 'supervisor'
  and effective_from = '2026-01-01';
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from, effective_to)
values
  ('00000000-0000-0000-0000-000000000100', 'supervisor', 1150, '2026-01-17', '2026-01-18'),
  ('00000000-0000-0000-0000-000000000100', 'supervisor', 1200, '2026-01-18', null);
select is(
  (select string_agg(effective_from::text || '..' || coalesce(effective_to::text, 'open'), ',' order by effective_from)
   from public.wage_rates
   where household_id = '00000000-0000-0000-0000-000000000100' and role = 'supervisor'),
  '2026-01-01..2026-01-17,2026-01-17..2026-01-18,2026-01-18..open',
  'the direct edits leave three supervisor rate periods around January 17'
);
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select lives_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-01-17",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000000902",
      "segments":[
        {"startMinute":990,"endMinute":1172,"role":"normal"},
        {"startMinute":1172,"endMinute":1359,"role":"supervisor"}
      ],
      "dueBackCents":21727,
      "cashCents":2000,
      "deductionCents":0,
      "deductionReason":null,
      "note":"January 17 split shift"
    }'::jsonb)$$,
  'the January 17 split-rate shift saves'
);
select is(
  (select jsonb_build_object(
    'durationMinutes', response ->> 'durationMinutes',
    'grossWageCents', response ->> 'grossWageCents',
    'totalTipCents', response ->> 'totalTipCents',
    'grossEarningsCents', response ->> 'grossEarningsCents'
  ) from public.request_idempotency where idempotency_key = '00000000-0000-0000-0000-000000000902'),
  '{"durationMinutes": "369", "grossWageCents": "6618", "grossEarningsCents": "30345", "totalTipCents": "23727"}'::jsonb,
  'the January 17 split shift sums segment numerators then rounds once'
);
select is(
  (select string_agg(role || ':' || rate_cents_per_hour::text, ',' order by start_minute)
   from public.work_segments where shift_id = (select id from public.shifts where work_date = '2026-01-17')),
  'normal:1000,supervisor:1150',
  'the split shift snapshots each effective historical wage rate'
);

select throws_ok(
  $$select public.save_shift(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'shiftId', (select id::text from public.shifts where work_date = '2026-08-06'),
      'workDate', '2026-08-06',
      'expectedVersion', 0,
      'idempotencyKey', '00000000-0000-0000-0000-000000000903',
      'segments', jsonb_build_array(jsonb_build_object('startMinute', 1020, 'endMinute', 1312, 'role', 'normal')),
      'dueBackCents', 15144,
      'cashCents', 0,
      'deductionCents', 0,
      'deductionReason', null,
      'note', 'stale edit'
    ))$$,
  'PT409',
  'shift version is stale'
);
select throws_ok(
  $$select public.save_shift(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'workDate', '2026-08-09',
      'expectedVersion', 1,
      'idempotencyKey', '00000000-0000-0000-0000-000000000940',
      'segments', jsonb_build_array(jsonb_build_object('startMinute', 1020, 'endMinute', 1312, 'role', 'normal')),
      'dueBackCents', 15144,
      'cashCents', 0,
      'deductionCents', 0,
      'deductionReason', null,
      'note', 'stale new shift'
    ))$$,
  'PT409',
  'new shifts require expectedVersion 0'
);
select lives_ok(
  $$select public.save_shift(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'shiftId', (select id::text from public.shifts where work_date = '2026-08-06'),
      'workDate', '2026-08-06',
      'expectedVersion', 1,
      'idempotencyKey', '00000000-0000-0000-0000-000000000904',
      'segments', jsonb_build_array(jsonb_build_object('startMinute', 1020, 'endMinute', 1312, 'role', 'normal')),
      'dueBackCents', 16000,
      'cashCents', 1000,
      'deductionCents', 0,
      'deductionReason', null,
      'note', 'edited normal shift'
    ))$$,
  'a matching shift version updates atomically'
);
select is(
  (select jsonb_build_object(
    'version', version,
    'accrual', (select signed_amount_cents from public.ledger_transactions where shift_id = public.shifts.id),
    'cash', (select cash_cents from public.shift_tips where shift_id = public.shifts.id)
  ) from public.shifts where work_date = '2026-08-06'),
  '{"accrual": 16000, "cash": 1000, "version": 2}'::jsonb,
  'a successful edit increments the version and updates the shift accrual'
);

select throws_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-08",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000000905",
      "segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],
      "dueBackCents":-1,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":null
    }'::jsonb)$$,
  '22023',
  'dueBackCents must be a non-negative integer'
);
select is(
  (select count(*) from public.shifts where work_date = '2026-08-08'),
  0::bigint,
  'invalid money leaves no partial shift persistence'
);
select throws_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-09",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000000906",
      "segments":[
        {"startMinute":1020,"endMinute":1100,"role":"normal"},
        {"startMinute":1080,"endMinute":1140,"role":"supervisor"}
      ],
      "dueBackCents":0,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":null
    }'::jsonb)$$,
  '22023',
  'shift segments overlap'
);
select is(
  (select count(*) from public.shifts where work_date = '2026-08-09'),
  0::bigint,
  'overlapping segments leave no partial shift persistence'
);

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', true);
select throws_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-10",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000000907",
      "segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],
      "dueBackCents":0,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":null
    }'::jsonb)$$,
  '42501',
  'household editor permission is required'
);

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok(
  $$select public.soft_delete_shift(
      (select id from public.shifts where work_date = '2026-08-06'),
      1,
      'stale delete',
      '00000000-0000-0000-0000-000000000941'
    )$$,
  'PT409',
  'shift version is stale'
);
select lives_ok(
  $$select public.soft_delete_shift(
      (select id from public.shifts where work_date = '2026-08-06'),
      2,
      'entered in error',
      '00000000-0000-0000-0000-000000000908'
    )$$,
  'an editor can soft-delete a current shift'
);
select is(
  (select jsonb_build_object('status', status, 'version', version, 'reason', delete_reason)
   from public.shifts where work_date = '2026-08-06'),
  '{"reason": "entered in error", "status": "deleted", "version": 3}'::jsonb,
  'soft deletion preserves the shift and records its reason'
);
select throws_ok(
  $$select public.restore_shift(
      (select id from public.shifts where work_date = '2026-08-06'),
      2,
      'stale restore',
      '00000000-0000-0000-0000-000000000942'
    )$$,
  'PT409',
  'shift version is stale'
);
select lives_ok(
  $$select public.restore_shift(
      (select id from public.shifts where work_date = '2026-08-06'),
      3,
      'restored after review',
      '00000000-0000-0000-0000-000000000909'
    )$$,
  'an editor can restore a soft-deleted shift'
);
select is(
  (select jsonb_build_object('status', status, 'version', version, 'deletedAt', deleted_at)
   from public.shifts where work_date = '2026-08-06'),
  '{"deletedAt": null, "status": "active", "version": 4}'::jsonb,
  'restore creates a compensating active revision'
);
select ok(
  not has_table_privilege('authenticated', 'public.shifts', 'delete'),
  'authenticated clients have no hard-delete path for shifts'
);

select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-04","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000000914","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":555,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":"pre-start restore boundary fixture"}'::jsonb)$$,
  'an unstarted pre-start shift can accrue before a later opening'
);
select lives_ok(
  $$select public.soft_delete_shift(
      (select id from public.shifts where work_date = '2026-08-04'),
      1,
      'pre-start deletion before live ledger',
      '00000000-0000-0000-0000-000000000915'
    )$$,
  'a pre-start shift can be soft-deleted before the live ledger starts'
);

select lives_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-08-07","kind":"opening","signedAmountCents":0,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000000910"}'::jsonb)$$,
  'an explicit opening starts the live ledger after historical shifts'
);
select is(
  (select count(*) from public.ledger_transactions as transaction
   where transaction.household_id = '00000000-0000-0000-0000-000000000100'
     and transaction.kind = 'accrual'
     and transaction.status = 'active'
     and transaction.effective_on < '2026-08-07'::date),
  0::bigint,
  'opening retires every unallocated active pre-start accrual'
);
select is(
  (select count(*) from public.audit_events as event
   where event.household_id = '00000000-0000-0000-0000-000000000100'
     and event.entity_type = 'ledger_transaction'
     and event.action = 'update'
     and event.reason = 'accrual predates live ledger start'),
  2::bigint,
  'opening audits each retired active pre-start accrual'
);
select lives_ok(
  $$select public.restore_shift(
      (select id from public.shifts where work_date = '2026-08-04'),
      2,
      'restore historical shift after ledger start',
      '00000000-0000-0000-0000-000000000916'
    )$$,
  'a pre-start deleted shift can be restored after the live ledger starts'
);
select is(
  (select jsonb_build_object(
    'shiftStatus', shift.status,
    'accrualStatus', transaction.status
  )
   from public.shifts as shift
   join public.ledger_transactions as transaction on transaction.shift_id = shift.id
   where shift.work_date = '2026-08-04'),
  '{"accrualStatus": "voided", "shiftStatus": "active"}'::jsonb,
  'restoring a pre-start shift leaves its non-live accrual voided'
);
select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-05","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000000911","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":333,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":"historical before live ledger"}'::jsonb)$$,
  'a historical pre-start shift still saves as an active shift'
);
select is(
  (select count(*) from public.ledger_transactions as transaction
   where transaction.shift_id = (select id from public.shifts where work_date = '2026-08-05')
     and transaction.kind = 'accrual'
     and transaction.status = 'active'),
  0::bigint,
  'a pre-start shift creates no active live accrual'
);
select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-07","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000000912","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":444,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":"same day as live ledger start"}'::jsonb)$$,
  'a same-day live shift saves'
);
select is(
  (select signed_amount_cents from public.ledger_transactions as transaction
   where transaction.shift_id = (select id from public.shifts where work_date = '2026-08-07')
     and transaction.kind = 'accrual'
     and transaction.status = 'active'),
  444::bigint,
  'the start day is inclusive for live due-back accruals'
);
select lives_ok(
  $$select public.soft_delete_shift(
      (select id from public.shifts where work_date = '2026-08-07'),
      1,
      'verify eligible start-day restore',
      '00000000-0000-0000-0000-000000000917'
    )$$,
  'a start-day live shift can be soft-deleted'
);
select lives_ok(
  $$select public.restore_shift(
      (select id from public.shifts where work_date = '2026-08-07'),
      2,
      'restore eligible start-day shift',
      '00000000-0000-0000-0000-000000000918'
    )$$,
  'a start-day live shift can be restored'
);
select is(
  (select status from public.ledger_transactions as transaction
   where transaction.shift_id = (select id from public.shifts where work_date = '2026-08-07')
     and transaction.kind = 'accrual'),
  'active',
  'restoring a shift on the live start date reactivates its eligible accrual'
);
select lives_ok(
  $$select public.save_shift(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'shiftId', (select id::text from public.shifts where work_date = '2026-08-06'),
      'workDate', '2026-08-06',
      'expectedVersion', 4,
      'idempotencyKey', '00000000-0000-0000-0000-000000000913',
      'segments', jsonb_build_array(jsonb_build_object('startMinute', 1020, 'endMinute', 1312, 'role', 'normal')),
      'dueBackCents', 16000,
      'cashCents', 1000,
      'deductionCents', 0,
      'deductionReason', null,
      'note', 'historical before live ledger boundary'
    ))$$,
  'editing a pre-start historical shift remains an audited reversible revision'
);
select is(
  (select status from public.ledger_transactions as transaction
   where transaction.shift_id = (select id from public.shifts where work_date = '2026-08-06')
     and transaction.kind = 'accrual'),
  'voided',
  'editing a pre-start shift voids rather than reactivates its non-live accrual'
);

set local role postgres;
select ok(exists (
  select 1 from pg_constraint
  where conrelid = 'public.shift_tips'::regclass and conname = 'shift_tips_due_back_cents_safe'
), 'shift tips cap due-back cents at the JavaScript safe-integer boundary');
select ok(exists (
  select 1 from pg_constraint
  where conrelid = 'public.shift_tips'::regclass and conname = 'shift_tips_cash_cents_safe'
), 'shift tips cap cash cents at the JavaScript safe-integer boundary');
select ok(exists (
  select 1 from pg_constraint
  where conrelid = 'public.shift_deductions'::regclass and conname = 'shift_deductions_amount_cents_safe'
), 'shift deductions cap cents at the JavaScript safe-integer boundary');
select ok(exists (
  select 1 from pg_constraint
  where conrelid = 'public.work_segments'::regclass and conname = 'work_segments_rate_cents_per_hour_safe'
), 'persisted segment rates cap cents at the JavaScript safe-integer boundary');
select ok(exists (
  select 1 from pg_constraint
  where conrelid = 'public.wage_rates'::regclass and conname = 'wage_rates_rate_cents_per_hour_safe'
), 'persisted wage rates cap cents at the JavaScript safe-integer boundary');
select lives_ok(
  $$insert into public.shifts (id, household_id, work_date, status, created_by)
      values ('00000000-0000-0000-0000-000000009901', '00000000-0000-0000-0000-000000000100', '2026-08-19', 'draft', '00000000-0000-0000-0000-000000000002')$$,
  'a direct constraint fixture exists without granting financial client DML'
);
select throws_ok(
  $$insert into public.shift_tips (household_id, shift_id, due_back_cents, cash_cents)
      values ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000009901', 9007199254740992, 0)$$,
  '23514',
  null,
  'the database rejects unsafe direct due-back cents'
);
select throws_ok(
  $$insert into public.shift_deductions (household_id, shift_id, amount_cents, reason)
      values ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000009901', 9007199254740992, 'unsafe direct amount')$$,
  '23514',
  null,
  'the database rejects unsafe direct deduction cents'
);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-20","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000000930","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":9007199254740992,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":"unsafe due-back"}'::jsonb)$$,
  '22023',
  'dueBackCents is outside its allowed range',
  'save_shift rejects an unsafe due-back input before any write'
);
select throws_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-21","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000000931","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":0,"cashCents":9007199254740992,"deductionCents":0,"deductionReason":null,"note":"unsafe cash"}'::jsonb)$$,
  '22023',
  'cashCents is outside its allowed range',
  'save_shift rejects an unsafe cash input before any write'
);
select throws_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-22","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000000932","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":0,"cashCents":0,"deductionCents":9007199254740992,"deductionReason":"unsafe deduction","note":"unsafe deduction"}'::jsonb)$$,
  '22023',
  'deductionCents is outside its allowed range',
  'save_shift rejects an unsafe deduction input before any write'
);
select is(
  (select jsonb_build_object(
    'shifts', count(*) filter (where work_date between '2026-08-20' and '2026-08-22'),
    'auditEvents', (select count(*) from public.audit_events where after_state ->> 'workDate' between '2026-08-20' and '2026-08-22'),
    'idempotency', (select count(*) from public.request_idempotency where operation = 'save_shift' and idempotency_key::text in ('00000000-0000-0000-0000-000000000930', '00000000-0000-0000-0000-000000000931', '00000000-0000-0000-0000-000000000932'))
  ) from public.shifts),
  '{"auditEvents": 0, "idempotency": 0, "shifts": 0}'::jsonb,
  'unsafe input rejection leaves no shift, audit event, or idempotency state'
);
select throws_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-23","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000000933","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":0,"cashCents":9007199254740991,"deductionCents":0,"deductionReason":null,"note":"unsafe aggregate"}'::jsonb)$$,
  '22023',
  'shift monetary totals exceed the safe integer range',
  'save_shift rejects a safe input whose gross earnings would overflow'
);
select is(
  (select jsonb_build_object(
    'shifts', count(*) filter (where work_date = '2026-08-23'),
    'auditEvents', (select count(*) from public.audit_events where after_state ->> 'workDate' = '2026-08-23'),
    'idempotency', (select count(*) from public.request_idempotency where operation = 'save_shift' and idempotency_key = '00000000-0000-0000-0000-000000000933'::uuid),
    'accruals', (select count(*) from public.ledger_transactions as transaction join public.shifts as shift on shift.id = transaction.shift_id where shift.work_date = '2026-08-23')
  ) from public.shifts),
  '{"accruals": 0, "auditEvents": 0, "idempotency": 0, "shifts": 0}'::jsonb,
  'aggregate overflow rejection is atomic with no child, audit, or idempotency residue'
);
select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-24","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000000934","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":9007199254739991,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":"safe aggregate boundary"}'::jsonb)$$,
  'save_shift accepts the maximum safe recorded earnings boundary'
);
select is(
  (select jsonb_build_object(
    'grossEarningsCents', response ->> 'grossEarningsCents',
    'netRecordedEarningsCents', response ->> 'netRecordedEarningsCents',
    'accrual', (select signed_amount_cents::text from public.ledger_transactions where shift_id = (select id from public.shifts where work_date = '2026-08-24'))
  ) from public.request_idempotency where idempotency_key = '00000000-0000-0000-0000-000000000934'),
  '{"accrual": "9007199254739991", "grossEarningsCents": "9007199254740991", "netRecordedEarningsCents": "9007199254740991"}'::jsonb,
  'the maximum safe boundary is persisted exactly without floating-point drift'
);

select * from finish();
rollback;
