begin;
select plan(39);

-- Fixtures: five synthetic households, each with one schedule source, created
-- a minute apart. Source N belongs to household N.
insert into public.households (id, name)
select ('00000000-0000-0000-0000-00000000270' || n)::uuid, 'Rotation household ' || n
from generate_series(1, 5) as n;
insert into public.schedule_sources (id, household_id, vault_secret_id, url_hint, created_by, created_at)
select
  ('00000000-0000-0000-0000-00000000271' || n)::uuid,
  ('00000000-0000-0000-0000-00000000270' || n)::uuid,
  ('00000000-0000-0000-0000-00000000272' || n)::uuid,
  'synthetic source ' || n,
  '00000000-0000-0000-0000-000000000001',
  '2026-11-01T12:00:00Z'::timestamptz + pg_catalog.make_interval(mins => n)
from generate_series(1, 5) as n;

-- The sync order as source numbers, and one simulated run of the Edge
-- Function: it reaches the first p_budget targets, and each of them is marked
-- and then times out.
create function pg_temp.sync_order()
returns text
language sql
as $$
  select string_agg(right(target ->> 'sourceId', 1), ',' order by position)
  from pg_catalog.jsonb_array_elements(public.list_schedule_sync_targets()) with ordinality as listed(target, position);
$$;
create function pg_temp.run_slow_sync(p_budget integer)
returns text
language plpgsql
as $$
declare
  v_target jsonb;
  v_generation bigint;
  v_attempted text[] := array[]::text[];
begin
  for v_target in
    select listed.target
    from pg_catalog.jsonb_array_elements(public.list_schedule_sync_targets()) with ordinality as listed(target, position)
    order by listed.position
    limit p_budget
  loop
    v_generation := public.mark_schedule_sync_attempted((v_target ->> 'sourceId')::uuid, (v_target ->> 'linkVersion')::integer);
    perform public.record_schedule_sync_failure((v_target ->> 'sourceId')::uuid, (v_target ->> 'linkVersion')::integer, v_generation, 'fetch_failed', '2026-11-02T12:00:00Z');
    v_attempted := v_attempted || right(v_target ->> 'sourceId', 1);
  end loop;
  return array_to_string(v_attempted, ',');
end;
$$;
grant execute on function pg_temp.sync_order() to service_role;
grant execute on function pg_temp.run_slow_sync(integer) to service_role;

-- Shape and grants.
select has_column('public', 'schedule_sources', 'last_attempted_at', 'schedule sources record their last attempt');
select col_type_is('public', 'schedule_sources', 'last_attempted_at', 'timestamp with time zone', 'the last attempt is a timestamptz');
select ok(
  not has_column_privilege('authenticated', 'public.schedule_sources', 'last_attempted_at', 'update')
    and not has_column_privilege('authenticated', 'public.schedule_sources', 'last_attempted_at', 'insert')
    and not has_column_privilege('authenticated', 'public.schedule_sources', 'last_attempted_at', 'select'),
  'the browser has no privilege on last_attempted_at'
);
select ok(
  not has_column_privilege('anon', 'public.schedule_sources', 'last_attempted_at', 'update')
    and not has_column_privilege('anon', 'public.schedule_sources', 'last_attempted_at', 'insert')
    and not has_column_privilege('anon', 'public.schedule_sources', 'last_attempted_at', 'select'),
  'anonymous users have no privilege on last_attempted_at'
);
select ok(
  not has_table_privilege('authenticated', 'public.schedule_sources', 'update')
    and not has_table_privilege('anon', 'public.schedule_sources', 'update'),
  'the browser roles cannot update schedule sources'
);
select ok(not has_function_privilege('authenticated', 'public.mark_schedule_sync_attempted(uuid, integer)', 'execute'), 'the browser cannot mark a sync attempt');
select ok(not has_function_privilege('anon', 'public.mark_schedule_sync_attempted(uuid, integer)', 'execute'), 'anonymous users cannot mark a sync attempt');
select ok(not has_function_privilege('public', 'public.mark_schedule_sync_attempted(uuid, integer)', 'execute'), 'PUBLIC cannot mark a sync attempt');
select ok(has_function_privilege('service_role', 'public.mark_schedule_sync_attempted(uuid, integer)', 'execute'), 'the sync function can mark a sync attempt');
select ok(
  (select prosecdef and proconfig @> array['search_path=""']::text[] from pg_proc where oid = 'public.mark_schedule_sync_attempted(uuid, integer)'::regprocedure),
  'mark_schedule_sync_attempted is security definer with an empty search path'
);
select ok(
  not has_function_privilege('authenticated', 'public.list_schedule_sync_targets()', 'execute')
    and not has_function_privilege('authenticated', 'public.apply_schedule_sync(uuid, integer, bigint, timestamptz, jsonb)', 'execute')
    and not has_function_privilege('authenticated', 'public.record_schedule_sync_failure(uuid, integer, bigint, text, timestamptz)', 'execute')
    and has_function_privilege('authenticated', 'public.set_schedule_feed(jsonb)', 'execute')
    and not has_function_privilege('anon', 'public.set_schedule_feed(jsonb)', 'execute'),
  'the replaced functions keep their grants'
);

-- Multi-invocation fairness: every feed times out and a run reaches only two
-- targets, so five sources need three runs.
set local role service_role;
select is(pg_temp.sync_order(), '1,2,3,4,5', 'never-attempted sources are ordered oldest first');
select is(pg_temp.run_slow_sync(2), '1,2', 'the first run reaches the two oldest sources');
select is(pg_temp.sync_order(), '3,4,5,1,2', 'attempted sources move behind the ones still waiting');
select is(pg_temp.run_slow_sync(2), '3,4', 'the second run reaches the next two sources');
select is(pg_temp.run_slow_sync(2), '5,1', 'the third run reaches the last source before repeating the first');
set local role postgres;
select is(
  (select count(*) from public.schedule_sources where last_attempted_at is null),
  0::bigint,
  'every household is attempted within three runs'
);
select is(
  (select count(*) from public.schedule_sources where status = 'error' and last_error_code = 'fetch_failed'),
  5::bigint,
  'each timed-out source recorded its failure'
);

-- Mid-batch crash or abort: the attempt is marked, then no result is recorded.
set local role service_role;
select is(pg_temp.sync_order(), '2,3,4,5,1', 'source 2 is next');
select ok(
  public.mark_schedule_sync_attempted('00000000-0000-0000-0000-000000002712', 1) >= 1,
  'marking an attempt on the current link returns a positive generation'
);
select is(pg_temp.sync_order(), '3,4,5,1,2', 'a source whose run died after the mark still rotates to the back');
set local role postgres;
select ok(
  (select last_attempted_at > (select max(last_attempted_at) from public.schedule_sources where id <> '00000000-0000-0000-0000-000000002712')
   from public.schedule_sources where id = '00000000-0000-0000-0000-000000002712'),
  'the mark alone advances last_attempted_at'
);

-- The mark is tied to the link version and validates its arguments.
set local role service_role;
select is(
  public.mark_schedule_sync_attempted('00000000-0000-0000-0000-000000002713', 2),
  null::bigint,
  'marking a replaced link reports null'
);
select is(
  public.mark_schedule_sync_attempted('00000000-0000-0000-0000-000000002799', 1),
  null::bigint,
  'marking an unknown source reports null'
);
select is(pg_temp.sync_order(), '3,4,5,1,2', 'a refused mark changes no order');
select throws_ok(
  $$select public.mark_schedule_sync_attempted(null, 1)$$,
  '22023', 'schedule sync attempt is invalid', 'a missing source is rejected'
);
select throws_ok(
  $$select public.mark_schedule_sync_attempted('00000000-0000-0000-0000-000000002713', null)$$,
  '22023', 'schedule sync attempt is invalid', 'a missing link version is rejected'
);

-- A recorded result rotates the source by the database clock, whatever
-- attempt time the caller sends.
select is(
  public.apply_schedule_sync('00000000-0000-0000-0000-000000002713', 1, public.mark_schedule_sync_attempted('00000000-0000-0000-0000-000000002713', 1), '2020-01-01T00:00:00Z', '[]'::jsonb) ->> 'stale',
  'false',
  'a sync with an old caller clock applies'
);
select is(pg_temp.sync_order(), '4,5,1,2,3', 'a successful sync rotates to the back despite an old caller clock');
select public.record_schedule_sync_failure('00000000-0000-0000-0000-000000002714', 1, public.mark_schedule_sync_attempted('00000000-0000-0000-0000-000000002714', 1), 'http_error', '2020-01-01T00:00:00Z');
select is(pg_temp.sync_order(), '5,1,2,3,4', 'a failed sync rotates to the back despite an old caller clock');
select public.record_schedule_sync_failure('00000000-0000-0000-0000-000000002715', 9, 1, 'http_error', '2026-11-02T12:00:00Z');
select is(pg_temp.sync_order(), '5,1,2,3,4', 'a failure for a replaced link changes no order');

-- Cross-household isolation: a signed-in editor of the seeded household.
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok(
  $$select public.mark_schedule_sync_attempted('00000000-0000-0000-0000-000000002715', 1)$$,
  '42501', 'permission denied for function mark_schedule_sync_attempted', 'the browser cannot mark another household''s attempt'
);
select throws_ok(
  $$update public.schedule_sources set last_attempted_at = null$$,
  '42501', 'permission denied for table schedule_sources', 'the browser cannot reset last_attempted_at'
);
select throws_ok(
  $$update public.schedule_sources set last_attempted_at = now() where id = '00000000-0000-0000-0000-000000002715'$$,
  '42501', 'permission denied for table schedule_sources', 'the browser cannot push another household to the back'
);

-- Reconnecting a feed keeps the household's place in the rotation.
select public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000100","feedUrl":"https://synthetic.7shifts.com/ical/test-only-token-2701"}'::jsonb);
set local role service_role;
select public.apply_schedule_sync(
  (select id from public.schedule_sources where household_id = '00000000-0000-0000-0000-000000000100'),
  1,
  public.mark_schedule_sync_attempted((select id from public.schedule_sources where household_id = '00000000-0000-0000-0000-000000000100'), 1),
  '2026-11-02T12:00:00Z',
  '[]'::jsonb
);
set local role postgres;
create temporary table reconnect_before on commit drop as
select id, last_attempted_at from public.schedule_sources where household_id = '00000000-0000-0000-0000-000000000100';

set local role authenticated;
select is(
  public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000100","feedUrl":"https://synthetic.7shifts.com/ical/test-only-token-2702"}'::jsonb) ->> 'status',
  'pending',
  'reconnecting with a new link resets the feed to pending'
);
select is(
  public.get_schedule_feed_status('00000000-0000-0000-0000-000000000100') -> 'lastAttemptedAt',
  'null'::jsonb,
  'feed status reports no attempt for the new link'
);
set local role postgres;
select is(
  (select source.last_attempted_at from public.schedule_sources as source join reconnect_before as before on before.id = source.id),
  (select last_attempted_at from reconnect_before),
  'reconnecting does not reset last_attempted_at'
);
select is(
  (select link_version from public.schedule_sources where household_id = '00000000-0000-0000-0000-000000000100'),
  2,
  'reconnecting still bumps the link version'
);
grant select on reconnect_before to service_role;
set local role service_role;
select is(
  (public.list_schedule_sync_targets() -> -1 ->> 'sourceId')::uuid,
  (select id from reconnect_before),
  'a reconnected feed stays at the back of the sync order'
);
set local role postgres;

select * from finish();
rollback;
