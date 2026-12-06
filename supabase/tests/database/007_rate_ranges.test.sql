begin;

select plan(42);

select has_function('public', 'create_wage_rate', array['jsonb'], 'the atomic wage-rate write RPC exists');
select has_function('public', 'list_wage_rates', array['uuid'], 'the household-scoped wage-rate read RPC exists');
select has_function('public', 'list_household_members', array['uuid'], 'the household-scoped member read RPC exists');
select has_function('public', 'list_audit_events', array['uuid', 'text[]', 'text[]', 'integer', 'timestamp with time zone', 'uuid'], 'the filtered keyset audit read RPC exists');
select has_function('public', 'get_canonical_export_dataset', array['uuid'], 'the atomic canonical export RPC exists');
select ok((select prosecdef from pg_proc where oid = 'public.create_wage_rate(jsonb)'::regprocedure), 'wage-rate writes are security definer');
select ok((select proconfig @> array['search_path=""']::text[] from pg_proc where oid = 'public.create_wage_rate(jsonb)'::regprocedure), 'wage-rate writes use an empty search path');
select ok(not has_function_privilege('anon', 'public.create_wage_rate(jsonb)', 'execute'), 'anonymous callers cannot create wage rates');
select ok(has_function_privilege('authenticated', 'public.create_wage_rate(jsonb)', 'execute'), 'authenticated editors can invoke wage-rate creation');
select ok(not has_table_privilege('authenticated', 'public.wage_rates', 'insert, update, delete'), 'authenticated clients have no raw wage-rate DML');
select is(
  (select count(*) from unnest(array['insert', 'update', 'delete']) as privilege_name
   where has_table_privilege('authenticated', 'public.wage_rates', privilege_name)),
  0::bigint,
  'every raw wage-rate write privilege is revoked from authenticated clients'
);

set local role postgres;
create function pg_temp.capture_exception(p_sql text)
returns jsonb
language plpgsql
as $$
begin
  execute p_sql;
  return null;
exception when others then
  return jsonb_build_object('sqlstate', sqlstate, 'message', sqlerrm);
end;
$$;

select lives_ok(
  $$insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
      values ('00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'settings-outsider@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{"display_name":"Outside Member"}'::jsonb);
    insert into public.households (id, name) values ('00000000-0000-0000-0000-000000000200', 'Outside settings household');
    insert into public.household_members (id, household_id, user_id, role)
      values ('00000000-0000-0000-0000-000000000201', '00000000-0000-0000-0000-000000000200', '00000000-0000-0000-0000-000000000003', 'owner')$$,
  'a real foreign household fixture exists for non-oracle settings reads'
);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-10","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000000971","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":0,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":"rate history fixture"}'::jsonb)$$,
  'a historical shift snapshots the initial normal rate before a future rate change'
);
select lives_ok(
  $$select public.create_wage_rate('{"householdId":"00000000-0000-0000-0000-000000000100","role":"normal","rateCentsPerHour":1100,"effectiveFrom":"2099-01-01","effectiveTo":null,"idempotencyKey":"00000000-0000-0000-0000-000000000972"}'::jsonb)$$,
  'an editor can create a future normal rate atomically'
);
select is(
  (select jsonb_build_object(
    'oldTo', effective_to,
    'newFrom', (select effective_from from public.wage_rates where household_id = '00000000-0000-0000-0000-000000000100' and role = 'normal' and rate_cents_per_hour = 1100)
  ) from public.wage_rates where household_id = '00000000-0000-0000-0000-000000000100' and role = 'normal' and rate_cents_per_hour = 1000),
  '{"newFrom": "2099-01-01", "oldTo": "2099-01-01"}'::jsonb,
  'effective ranges are [from, to): the new date closes the old range and belongs to the new rate'
);
select is(
  (select rate_cents_per_hour from public.work_segments where shift_id = (select id from public.shifts where work_date = '2026-08-10')),
  1000::bigint,
  'historical work-segment rates remain immutable after a future rate is created'
);
select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2099-01-01","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000000973","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":0,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":"exclusive boundary fixture"}'::jsonb)$$,
  'a shift on the boundary uses the new future rate'
);
select is(
  (select rate_cents_per_hour from public.work_segments where shift_id = (select id from public.shifts where work_date = '2099-01-01')),
  1100::bigint,
  'the effective_to boundary is exclusive'
);
select throws_ok(
  $$select public.create_wage_rate('{"householdId":"00000000-0000-0000-0000-000000000100","role":"normal","rateCentsPerHour":1300,"effectiveFrom":"2098-06-01","effectiveTo":null,"idempotencyKey":"00000000-0000-0000-0000-000000000974"}'::jsonb)$$,
  '23514',
  'wage rate range overlaps existing rates',
  'a second serialized command cannot create an overlapping role range'
);
select throws_ok(
  $$insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000000100', 'normal', 1200, '2100-01-01')$$,
  '42501',
  'permission denied for table wage_rates',
  'raw financial rate insertion remains unavailable to authenticated clients'
);

select is(
  public.list_household_members('00000000-0000-0000-0000-000000000100'),
  '[{"displayName": "TipLedger Owner", "role": "owner", "userId": "00000000-0000-0000-0000-000000000001"}, {"displayName": "TipLedger Editor", "role": "editor", "userId": "00000000-0000-0000-0000-000000000002"}]'::jsonb,
  'a member sees only the two household identities and roles without profile emails'
);
select is(
  public.list_audit_events('00000000-0000-0000-0000-000000000100', array['wage_rate'], array['insert'], 10, null, null) -> 'events' -> 0 ->> 'operation',
  'insert',
  'the audit list filters by entity and operation'
);
select is(
  public.list_audit_events('00000000-0000-0000-0000-000000000100', array['wage_rate'], array['insert'], 10, null, null) -> 'events' -> 0 -> 'beforeState',
  'null'::jsonb,
  'the audit list preserves a null before-state exactly'
);
select is(
  public.list_audit_events('00000000-0000-0000-0000-000000000100', array['wage_rate'], array['insert'], 10, null, null) -> 'events' -> 0 -> 'afterState' ->> 'rateCentsPerHour',
  '1100',
  'the audit list preserves the exact after-state JSON'
);
select is(
  public.list_audit_events('00000000-0000-0000-0000-000000000100', array['wage_rate'], array['insert'], 10, null, null) -> 'events' -> 0 -> 'actor' ->> 'displayName',
  'TipLedger Editor',
  'audit history includes the household actor identity'
);
select ok(
  (public.list_audit_events('00000000-0000-0000-0000-000000000100', array[]::text[], array[]::text[], 100, null, null) -> 'events' -> 0 ->> 'createdAt') is not null,
  'audit history includes the UTC event timestamp'
);
set local role postgres;
select lives_ok(
  $$insert into public.audit_events (id, household_id, entity_type, entity_id, action, before_state, after_state, actor_id, created_at)
    values
      ('00000000-0000-0000-0000-000000007101', '00000000-0000-0000-0000-000000000100', 'pagination_fixture', '00000000-0000-0000-0000-000000008101', 'insert', null, '{"version": 1}'::jsonb, '00000000-0000-0000-0000-000000000002', '2101-01-01T00:00:00Z'),
      ('00000000-0000-0000-0000-000000007102', '00000000-0000-0000-0000-000000000100', 'pagination_fixture', '00000000-0000-0000-0000-000000008102', 'update', '{"version": 1}'::jsonb, '{"version": 2}'::jsonb, '00000000-0000-0000-0000-000000000002', '2101-01-01T00:00:00Z'),
      ('00000000-0000-0000-0000-000000007103', '00000000-0000-0000-0000-000000000100', 'pagination_fixture', '00000000-0000-0000-0000-000000008103', 'soft_delete', '{"status": "active"}'::jsonb, '{"status": "deleted"}'::jsonb, '00000000-0000-0000-0000-000000000002', '2101-01-01T00:00:00Z'),
      ('00000000-0000-0000-0000-000000007104', '00000000-0000-0000-0000-000000000100', 'pagination_fixture', '00000000-0000-0000-0000-000000008104', 'restore', '{"status": "deleted"}'::jsonb, '{"status": "active"}'::jsonb, '00000000-0000-0000-0000-000000000002', '2101-01-01T00:00:00Z'),
      ('00000000-0000-0000-0000-000000007105', '00000000-0000-0000-0000-000000000100', 'pagination_fixture', '00000000-0000-0000-0000-000000008105', 'import', null, '{"source": "historical"}'::jsonb, '00000000-0000-0000-0000-000000000002', '2101-01-01T00:00:00Z')$$,
  'equal-timestamp audit fixtures cover every operation emitted by the application stream'
);
set local role authenticated;
select is(
  (select jsonb_agg(value ->> 'operation' order by value ->> 'operation')
   from jsonb_array_elements(public.list_audit_events('00000000-0000-0000-0000-000000000100', array['pagination_fixture'], array[]::text[], 100, null, null) -> 'events')),
  '["import", "insert", "restore", "soft_delete", "update"]'::jsonb,
  'the audit list exposes insert, update, soft-delete, restore, and import operations'
);
select is(
  (select jsonb_agg(value ->> 'id')
   from jsonb_array_elements(public.list_audit_events('00000000-0000-0000-0000-000000000100', array['pagination_fixture'], array[]::text[], 2, null, null) -> 'events')),
  '["00000000-0000-0000-0000-000000007105", "00000000-0000-0000-0000-000000007104"]'::jsonb,
  'the first keyset page orders equal timestamps by descending event id'
);
select is(
  jsonb_build_object(
    'hasMore', public.list_audit_events('00000000-0000-0000-0000-000000000100', array['pagination_fixture'], array[]::text[], 2, null, null) -> 'hasMore',
    'cursorId', public.list_audit_events('00000000-0000-0000-0000-000000000100', array['pagination_fixture'], array[]::text[], 2, null, null) -> 'nextCursor' ->> 'id'
  ),
  '{"cursorId": "00000000-0000-0000-0000-000000007104", "hasMore": true}'::jsonb,
  'limit plus one returns a continuation cursor for the last included audit event'
);
set local role postgres;
select lives_ok(
  $$insert into public.audit_events (id, household_id, entity_type, entity_id, action, after_state, actor_id, created_at)
    values ('00000000-0000-0000-0000-000000007106', '00000000-0000-0000-0000-000000000100', 'pagination_fixture', '00000000-0000-0000-0000-000000008106', 'update', '{"version": 3}'::jsonb, '00000000-0000-0000-0000-000000000002', '2101-01-02T00:00:00Z')$$,
  'a newer audit event is inserted after the first page is read'
);
set local role authenticated;
select is(
  (select jsonb_agg(value ->> 'id')
   from jsonb_array_elements(public.list_audit_events('00000000-0000-0000-0000-000000000100', array['pagination_fixture'], array[]::text[], 2, '2101-01-01T00:00:00Z', '00000000-0000-0000-0000-000000007104') -> 'events')),
  '["00000000-0000-0000-0000-000000007103", "00000000-0000-0000-0000-000000007102"]'::jsonb,
  'the second keyset page has no duplicate or gap and excludes a newer concurrent insert'
);
select is(
  jsonb_build_object(
    'ids', (select jsonb_agg(value ->> 'id')
      from jsonb_array_elements(public.list_audit_events('00000000-0000-0000-0000-000000000100', array['pagination_fixture'], array[]::text[], 2, '2101-01-01T00:00:00Z', '00000000-0000-0000-0000-000000007102') -> 'events')),
    'hasMore', public.list_audit_events('00000000-0000-0000-0000-000000000100', array['pagination_fixture'], array[]::text[], 2, '2101-01-01T00:00:00Z', '00000000-0000-0000-0000-000000007102') -> 'hasMore',
    'cursor', public.list_audit_events('00000000-0000-0000-0000-000000000100', array['pagination_fixture'], array[]::text[], 2, '2101-01-01T00:00:00Z', '00000000-0000-0000-0000-000000007102') -> 'nextCursor'
  ),
  '{"cursor": null, "hasMore": false, "ids": ["00000000-0000-0000-0000-000000007101"]}'::jsonb,
  'the final keyset page is complete and has no continuation cursor'
);
select is(
  (select jsonb_agg(value ->> 'operation')
   from jsonb_array_elements(public.list_audit_events('00000000-0000-0000-0000-000000000100', array['pagination_fixture'], array['soft_delete'], 2, null, null) -> 'events')),
  '["soft_delete"]'::jsonb,
  'operation filtering is applied before audit pagination'
);
select throws_ok(
  $$select public.list_audit_events('00000000-0000-0000-0000-000000000100', array[]::text[], array[]::text[], 10, '2101-01-01T00:00:00Z', null)$$,
  '22023',
  'audit query is invalid',
  'a partially specified keyset cursor is rejected'
);
select is(
  public.get_canonical_export_dataset('00000000-0000-0000-0000-000000000100') ? 'sourceDocuments',
  false,
  'canonical export excludes private source-document paths and provenance payloads'
);
select is(
  public.get_canonical_export_dataset('00000000-0000-0000-0000-000000000100') -> 'shifts' -> 0 ->> 'createdBy',
  '00000000-0000-0000-0000-000000000002',
  'canonical export includes server-authoritative creator and timestamp metadata'
);
select ok(
  jsonb_array_length(public.get_canonical_export_dataset('00000000-0000-0000-0000-000000000100') -> 'shifts' -> 0 -> 'segments') > 0,
  'canonical export returns shifts and their segments in one server snapshot'
);

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);
select lives_ok(
  $$select public.create_wage_rate('{"householdId":"00000000-0000-0000-0000-000000000100","role":"supervisor","rateCentsPerHour":1400,"effectiveFrom":"2100-01-01","effectiveTo":null,"idempotencyKey":"00000000-0000-0000-0000-000000000975"}'::jsonb)$$,
  'an owner can create a future supervisor rate'
);

select is(
  pg_temp.capture_exception($$select public.list_household_members('00000000-0000-0000-0000-000000000200')$$),
  pg_temp.capture_exception($$select public.list_household_members('00000000-0000-0000-0000-000000000999')$$),
  'foreign and absent household member reads have identical generic errors'
);
select is(
  pg_temp.capture_exception($$select public.list_audit_events('00000000-0000-0000-0000-000000000200', array[]::text[], array[]::text[], 10, null, null)$$),
  pg_temp.capture_exception($$select public.list_audit_events('00000000-0000-0000-0000-000000000999', array[]::text[], array[]::text[], 10, null, null)$$),
  'foreign and absent audit reads have identical generic errors'
);
select is(
  pg_temp.capture_exception($$select public.get_canonical_export_dataset('00000000-0000-0000-0000-000000000200')$$),
  pg_temp.capture_exception($$select public.get_canonical_export_dataset('00000000-0000-0000-0000-000000000999')$$),
  'foreign and absent export reads have identical generic errors'
);

select * from finish();
rollback;
