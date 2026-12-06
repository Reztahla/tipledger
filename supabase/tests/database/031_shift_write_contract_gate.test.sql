begin;
select plan(32);

-- 1. Privilege and RLS checks on shift_write_policy, set_min_shift_write_contract, lookup_completed_shift_save, and save_shift.
select ok(
  (select relrowsecurity from pg_class where oid = 'public.shift_write_policy'::regclass),
  'shift_write_policy has RLS enabled'
);
select ok(
  not has_table_privilege('anon', 'public.shift_write_policy', 'select')
    and not has_table_privilege('authenticated', 'public.shift_write_policy', 'select')
    and not has_table_privilege('authenticated', 'public.shift_write_policy', 'update')
    and not has_table_privilege('service_role', 'public.shift_write_policy', 'select')
    and not has_table_privilege('service_role', 'public.shift_write_policy', 'delete')
    and not has_table_privilege('service_role', 'public.shift_write_policy', 'truncate')
    and not has_table_privilege('service_role', 'public.shift_write_policy', 'update'),
  'anon, authenticated, and service_role have no direct table privileges on shift_write_policy'
);
select ok(
  has_function_privilege('service_role', 'public.set_min_shift_write_contract(integer)', 'execute')
    and not has_function_privilege('public', 'public.set_min_shift_write_contract(integer)', 'execute')
    and not has_function_privilege('anon', 'public.set_min_shift_write_contract(integer)', 'execute')
    and not has_function_privilege('authenticated', 'public.set_min_shift_write_contract(integer)', 'execute'),
  'set_min_shift_write_contract is executable by service_role only'
);
select ok(
  has_function_privilege('authenticated', 'public.lookup_completed_shift_save(jsonb)', 'execute')
    and not has_function_privilege('anon', 'public.lookup_completed_shift_save(jsonb)', 'execute')
    and not has_function_privilege('public', 'public.lookup_completed_shift_save(jsonb)', 'execute'),
  'lookup_completed_shift_save(jsonb) grants browser EXECUTE to authenticated and revokes public/anon'
);
select ok(
  has_function_privilege('authenticated', 'public.save_shift(jsonb)', 'execute')
    and not has_function_privilege('anon', 'public.save_shift(jsonb)', 'execute')
    and not has_function_privilege('public', 'public.save_shift(jsonb)', 'execute'),
  'save_shift(jsonb) keeps its exact signature with browser EXECUTE granted to authenticated and revoked from public/anon'
);

-- 2. Default gate is 0 (permissive before frontend cutover).
select is(
  (select min_client_contract_version from public.shift_write_policy where id = true),
  0,
  'shift_write_policy defaults to 0 before cutover'
);

-- Create a baseline shift while gate = 0 without clientContractVersion.
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);

create temporary table gate_test_shift as
select public.save_shift('{
  "householdId": "00000000-0000-0000-0000-000000000100",
  "workDate": "2026-09-10",
  "expectedVersion": 0,
  "idempotencyKey": "00000000-0000-0000-0000-000000003101",
  "segments": [{"startMinute": 1020, "endMinute": 1200, "role": "normal"}],
  "dueBackCents": 10000,
  "cashCents": 2000,
  "deductionCents": 0,
  "deductionReason": null,
  "note": "pre-gate-v1"
}'::jsonb) as payload;

select is(
  (select (payload ->> 'version')::integer from gate_test_shift),
  1,
  'gate=0 allows legacy save_shift without clientContractVersion'
);

-- At gate=0, lookup_completed_shift_save reconciles committed commands, but refuses to confirm a miss before cutoff/drain.
select is(
  public.lookup_completed_shift_save('{
    "householdId": "00000000-0000-0000-0000-000000000100",
    "workDate": "2026-09-10",
    "expectedVersion": 0,
    "idempotencyKey": "00000000-0000-0000-0000-000000003101",
    "segments": [{"startMinute": 1020, "endMinute": 1200, "role": "normal"}],
    "dueBackCents": 10000,
    "cashCents": 2000,
    "deductionCents": 0,
    "deductionReason": null,
    "note": "pre-gate-v1"
  }'::jsonb) -> 'shift' ->> 'id',
  (select payload ->> 'id' from gate_test_shift),
  'lookup_completed_shift_save reconciles already-committed legacy command at gate=0'
);
select throws_ok(
  $$select public.lookup_completed_shift_save('{
    "householdId": "00000000-0000-0000-0000-000000000100",
    "workDate": "2026-09-10",
    "expectedVersion": 0,
    "idempotencyKey": "00000000-0000-0000-0000-000000003199",
    "segments": [{"startMinute": 1020, "endMinute": 1200, "role": "normal"}],
    "dueBackCents": 9900,
    "cashCents": 0,
    "deductionCents": 0,
    "deductionReason": null,
    "note": "never-committed"
  }'::jsonb)$$,
  '55000',
  'shift write cutoff is not active; wait for cutover drain before retrying',
  'lookup_completed_shift_save refuses to confirm a miss before cutoff/drain (gate=0)'
);

-- 3. Enable server gate to contract version 2 explicitly under service_role.
reset role;
set local role service_role;
select is(public.set_min_shift_write_contract(2), 2, 'service_role enables min_client_contract_version = 2');

-- 4. Authorization still runs before contract check and before idempotency lookup.
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000099', true);
select throws_ok(
  $$select public.save_shift('{
    "householdId": "00000000-0000-0000-0000-000000000100",
    "workDate": "2026-09-11",
    "expectedVersion": 0,
    "idempotencyKey": "00000000-0000-0000-0000-000000003102",
    "clientContractVersion": 2,
    "segments": [{"startMinute": 1020, "endMinute": 1200, "role": "normal"}],
    "dueBackCents": 5000,
    "cashCents": 0,
    "deductionCents": 0,
    "deductionReason": null,
    "note": "unauth"
  }'::jsonb)$$,
  '42501',
  'household editor permission is required',
  'clientContractVersion=2 never bypasses household editor authorization'
);
select throws_ok(
  $$select public.lookup_completed_shift_save('{
    "householdId": "00000000-0000-0000-0000-000000000100",
    "idempotencyKey": "00000000-0000-0000-0000-000000003101"
  }'::jsonb)$$,
  '42501',
  'household editor permission is required',
  'lookup_completed_shift_save enforces household editor authorization'
);

-- 5. Already-committed legacy save (idempotencyKey 3101) STILL reconciles at gate=2 via BOTH save_shift AND lookup_completed_shift_save.
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);
select is(
  public.save_shift('{
    "householdId": "00000000-0000-0000-0000-000000000100",
    "workDate": "2026-09-10",
    "expectedVersion": 0,
    "idempotencyKey": "00000000-0000-0000-0000-000000003101",
    "segments": [{"startMinute": 1020, "endMinute": 1200, "role": "normal"}],
    "dueBackCents": 10000,
    "cashCents": 2000,
    "deductionCents": 0,
    "deductionReason": null,
    "note": "pre-gate-v1"
  }'::jsonb) ->> 'id',
  (select payload ->> 'id' from gate_test_shift),
  'committed legacy save reconciles via exact save_shift replay even after gate=2'
);
select is(
  public.lookup_completed_shift_save('{
    "householdId": "00000000-0000-0000-0000-000000000100",
    "workDate": "2026-09-10",
    "expectedVersion": 0,
    "idempotencyKey": "00000000-0000-0000-0000-000000003101",
    "segments": [{"startMinute": 1020, "endMinute": 1200, "role": "normal"}],
    "dueBackCents": 10000,
    "cashCents": 2000,
    "deductionCents": 0,
    "deductionReason": null,
    "note": "pre-gate-v1"
  }'::jsonb) -> 'shift' ->> 'id',
  (select payload ->> 'id' from gate_test_shift),
  'lookup_completed_shift_save returns exact committed shift envelope at gate=2'
);
select is(
  public.lookup_completed_shift_save('{
    "householdId": "00000000-0000-0000-0000-000000000100",
    "workDate": "2026-09-10",
    "expectedVersion": 0,
    "idempotencyKey": "00000000-0000-0000-0000-000000003199",
    "segments": [{"startMinute": 1020, "endMinute": 1200, "role": "normal"}],
    "dueBackCents": 9900,
    "cashCents": 0,
    "deductionCents": 0,
    "deductionReason": null,
    "note": "never-committed"
  }'::jsonb),
  jsonb_build_object('status', 'not_found', 'minClientContractVersion', 2),
  'lookup_completed_shift_save returns structured not_found envelope once gate=2 cutoff and drain are active'
);

-- Pre-migration in-flight save_shift body cannot bypass gate=2 when inserting into request_idempotency.
reset role;
select throws_ok(
  $$insert into public.request_idempotency (household_id, actor_id, operation, idempotency_key, command_hash)
    values (
      '00000000-0000-0000-0000-000000000100',
      '00000000-0000-0000-0000-000000000001',
      'save_shift',
      '00000000-0000-0000-0000-000000003197',
      'pre-migration-bypass-hash'
    )$$,
  'PT426',
  'client build is outdated; refresh TipLedger before saving shifts',
  'request_idempotency trigger blocks pre-migration save_shift invocations without contract version GUC once gate=2'
);
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);
select throws_ok(
  $$select public.save_shift('{
    "householdId": "00000000-0000-0000-0000-000000000100",
    "workDate": "2026-09-10",
    "expectedVersion": 0,
    "idempotencyKey": "00000000-0000-0000-0000-000000003101",
    "segments": [{"startMinute": 1020, "endMinute": 1200, "role": "normal"}],
    "dueBackCents": 99999,
    "cashCents": 2000,
    "deductionCents": 0,
    "deductionReason": null,
    "note": "tampered"
  }'::jsonb)$$,
  '23505',
  'idempotency key was already used for a different command',
  'reusing a completed legacy key with different payload raises 23505'
);

-- 6. Uncommitted old-build save (omitting clientContractVersion) is rejected with PT426 before any mutation.
select throws_ok(
  $$select public.save_shift(jsonb_build_object(
    'householdId', '00000000-0000-0000-0000-000000000100',
    'shiftId', (select payload ->> 'id' from gate_test_shift),
    'workDate', '2026-09-10',
    'expectedVersion', 1,
    'idempotencyKey', '00000000-0000-0000-0000-000000003103',
    'segments', jsonb_build_array(jsonb_build_object('startMinute', 1020, 'endMinute', 1200, 'role', 'normal')),
    'dueBackCents', 25000,
    'cashCents', 2000,
    'deductionCents', 0,
    'deductionReason', null,
    'note', 'old-build-unreviewed-250'
  ))$$,
  'PT426',
  'client build is outdated; refresh TipLedger before saving shifts',
  'uncommitted old build omitting clientContractVersion is rejected with PT426'
);

reset role;
select is(
  (select version from public.shifts where id = (select (payload ->> 'id')::uuid from gate_test_shift)),
  1,
  'PT426 leaves shift version unchanged'
);
select is(
  (select due_back_cents from public.shift_tips where shift_id = (select (payload ->> 'id')::uuid from gate_test_shift)),
  10000::bigint,
  'PT426 leaves shift_tips due_back_cents unchanged'
);
select is(
  (select count(*)::integer from public.request_idempotency where idempotency_key = '00000000-0000-0000-0000-000000003103'::uuid),
  0,
  'PT426 writes no request_idempotency row'
);

-- 7. Supported build (clientContractVersion = 2) succeeds, preserves idempotency replay, and still gets PT409 on stale version.
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);

create temporary table gate_v2_save as
select public.save_shift(jsonb_build_object(
  'householdId', '00000000-0000-0000-0000-000000000100',
  'shiftId', (select payload ->> 'id' from gate_test_shift),
  'workDate', '2026-09-10',
  'expectedVersion', 1,
  'idempotencyKey', '00000000-0000-0000-0000-000000003104',
  'clientContractVersion', 2,
  'segments', jsonb_build_array(jsonb_build_object('startMinute', 1020, 'endMinute', 1200, 'role', 'normal')),
  'dueBackCents', 14000,
  'cashCents', 2000,
  'deductionCents', 0,
  'deductionReason', null,
  'note', 'new-build-reviewed-140'
)) as payload;

select is(
  (select (payload ->> 'version')::integer from gate_v2_save),
  2,
  'clientContractVersion=2 updates shift cleanly to version 2'
);

select is(
  (select (public.save_shift(jsonb_build_object(
    'householdId', '00000000-0000-0000-0000-000000000100',
    'shiftId', (select payload ->> 'id' from gate_test_shift),
    'workDate', '2026-09-10',
    'expectedVersion', 1,
    'idempotencyKey', '00000000-0000-0000-0000-000000003104',
    'clientContractVersion', 2,
    'segments', jsonb_build_array(jsonb_build_object('startMinute', 1020, 'endMinute', 1200, 'role', 'normal')),
    'dueBackCents', 14000,
    'cashCents', 2000,
    'deductionCents', 0,
    'deductionReason', null,
    'note', 'new-build-reviewed-140'
  )) ->> 'version')::integer),
  2,
  'replaying clientContractVersion=2 with same idempotencyKey returns cached v2 without duplicate write'
);

select throws_ok(
  $$select public.save_shift(jsonb_build_object(
    'householdId', '00000000-0000-0000-0000-000000000100',
    'shiftId', (select payload ->> 'id' from gate_test_shift),
    'workDate', '2026-09-10',
    'expectedVersion', 1,
    'idempotencyKey', '00000000-0000-0000-0000-000000003105',
    'clientContractVersion', 2,
    'segments', jsonb_build_array(jsonb_build_object('startMinute', 1020, 'endMinute', 1200, 'role', 'normal')),
    'dueBackCents', 15000,
    'cashCents', 2000,
    'deductionCents', 0,
    'deductionReason', null,
    'note', 'stale-v1-from-v2-client'
  ))$$,
  'PT409',
  'shift version is stale',
  'supported client with stale expectedVersion still gets PT409'
);

-- 8. Pre-start accrual void audit event preserves non-null before_state and after_state.
reset role;
update public.households
set ledger_started_on = '2026-09-05'
where id = '00000000-0000-0000-0000-000000000100';

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);
select public.save_shift(jsonb_build_object(
  'householdId', '00000000-0000-0000-0000-000000000100',
  'shiftId', (select payload ->> 'id' from gate_test_shift),
  'workDate', '2026-09-01',
  'expectedVersion', 2,
  'idempotencyKey', '00000000-0000-0000-0000-000000003106',
  'clientContractVersion', 2,
  'segments', jsonb_build_array(jsonb_build_object('startMinute', 1020, 'endMinute', 1200, 'role', 'normal')),
  'dueBackCents', 14000,
  'cashCents', 2000,
  'deductionCents', 0,
  'deductionReason', null,
  'note', 'moved-before-ledger-start'
)) is not null as moved_before_start;

reset role;
select ok(
  exists (
    select 1
    from public.audit_events as ev
    where ev.household_id = '00000000-0000-0000-0000-000000000100'
      and ev.entity_type = 'ledger_transaction'
      and ev.action = 'update'
      and ev.reason = 'shift predates live ledger start'
      and ev.before_state is not null
      and ev.after_state is not null
      and ev.before_state ->> 'status' = 'active'
      and ev.after_state ->> 'status' = 'voided'
  ),
  'pre-start accrual void audit event records both before_state (active) and after_state (voided)'
);

-- 9. Disabling gate back to 0 explicitly under service_role restores legacy save admission.
set local role service_role;
select is(public.set_min_shift_write_contract(0), 0, 'service_role can disable gate back to 0');

reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);
select is(
  (public.save_shift('{
    "householdId": "00000000-0000-0000-0000-000000000100",
    "workDate": "2026-09-12",
    "expectedVersion": 0,
    "idempotencyKey": "00000000-0000-0000-0000-000000003107",
    "segments": [{"startMinute": 1020, "endMinute": 1200, "role": "normal"}],
    "dueBackCents": 8000,
    "cashCents": 0,
    "deductionCents": 0,
    "deductionReason": null,
    "note": "post-disable-legacy"
  }'::jsonb) ->> 'version')::integer,
  1,
  'legacy save succeeds again after service_role disables gate to 0'
);

-- 10. Missing singleton policy row fails closed for fresh writes while still reconciling exact completed replays.
reset role;
delete from public.shift_write_policy where id = true;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);
select throws_ok(
  $$select public.save_shift('{
    "householdId": "00000000-0000-0000-0000-000000000100",
    "workDate": "2026-09-13",
    "expectedVersion": 0,
    "idempotencyKey": "00000000-0000-0000-0000-000000003108",
    "segments": [{"startMinute": 1020, "endMinute": 1200, "role": "normal"}],
    "dueBackCents": 8500,
    "cashCents": 0,
    "deductionCents": 0,
    "deductionReason": null,
    "note": "missing-policy-legacy"
  }'::jsonb)$$,
  '55000',
  'shift write policy is missing',
  'missing shift_write_policy row fails closed for fresh legacy writes'
);
select throws_ok(
  $$select public.save_shift('{
    "householdId": "00000000-0000-0000-0000-000000000100",
    "workDate": "2026-09-13",
    "expectedVersion": 0,
    "idempotencyKey": "00000000-0000-0000-0000-000000003109",
    "clientContractVersion": 2,
    "segments": [{"startMinute": 1020, "endMinute": 1200, "role": "normal"}],
    "dueBackCents": 8500,
    "cashCents": 0,
    "deductionCents": 0,
    "deductionReason": null,
    "note": "missing-policy-v2"
  }'::jsonb)$$,
  '55000',
  'shift write policy is missing',
  'missing shift_write_policy row fails closed for fresh v2 writes'
);
select is(
  (public.save_shift('{
    "householdId": "00000000-0000-0000-0000-000000000100",
    "workDate": "2026-09-12",
    "expectedVersion": 0,
    "idempotencyKey": "00000000-0000-0000-0000-000000003107",
    "segments": [{"startMinute": 1020, "endMinute": 1200, "role": "normal"}],
    "dueBackCents": 8000,
    "cashCents": 0,
    "deductionCents": 0,
    "deductionReason": null,
    "note": "post-disable-legacy"
  }'::jsonb) ->> 'version')::integer,
  1,
  'exact completed replay still reconciles even if shift_write_policy row is missing'
);
select throws_ok(
  $$select public.lookup_completed_shift_save('{
    "householdId": "00000000-0000-0000-0000-000000000100",
    "workDate": "2026-09-13",
    "expectedVersion": 0,
    "idempotencyKey": "00000000-0000-0000-0000-000000003198",
    "segments": [{"startMinute": 1020, "endMinute": 1200, "role": "normal"}],
    "dueBackCents": 8500,
    "cashCents": 0,
    "deductionCents": 0,
    "deductionReason": null,
    "note": "missing-policy-lookup"
  }'::jsonb)$$,
  '55000',
  'shift write policy is missing',
  'lookup_completed_shift_save fails closed on miss when shift_write_policy row is missing'
);

reset role;
set local role service_role;
select is(public.set_min_shift_write_contract(0), 0, 'service_role admin RPC re-seeds missing policy row');

select * from finish();
rollback;
