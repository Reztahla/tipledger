begin;
select plan(27);

-- Schema and least-privilege checks.
select has_column('public', 'schedule_sources', 'attempt_generation', 'schedule sources track monotonic attempt generations');
select has_column('public', 'schedule_sources', 'completed_attempt_generation', 'schedule sources track settled attempt generations');
select ok(
  not has_column_privilege('authenticated', 'public.schedule_sources', 'attempt_generation', 'select')
    and not has_column_privilege('authenticated', 'public.schedule_sources', 'attempt_generation', 'update')
    and not has_column_privilege('authenticated', 'public.schedule_sources', 'completed_attempt_generation', 'select')
    and not has_column_privilege('authenticated', 'public.schedule_sources', 'completed_attempt_generation', 'update')
    and not has_column_privilege('anon', 'public.schedule_sources', 'attempt_generation', 'select')
    and not has_column_privilege('anon', 'public.schedule_sources', 'completed_attempt_generation', 'select'),
  'browser roles have no privilege on attempt generation columns'
);
select ok(
  not exists (
    select 1 from pg_proc
    where pronamespace = 'public'::regnamespace
      and proname = 'apply_schedule_sync'
      and pronargs = 4
  ),
  'the old unguarded 4-argument apply_schedule_sync overload is removed'
);
select ok(
  not exists (
    select 1 from pg_proc
    where pronamespace = 'public'::regnamespace
      and proname = 'record_schedule_sync_failure'
      and pronargs = 4
  ),
  'the old unguarded 4-argument record_schedule_sync_failure overload is removed'
);
select ok(
  has_function_privilege('service_role', 'public.mark_schedule_sync_attempted(uuid, integer)', 'execute')
    and has_function_privilege('service_role', 'public.apply_schedule_sync(uuid, integer, bigint, timestamptz, jsonb)', 'execute')
    and has_function_privilege('service_role', 'public.record_schedule_sync_failure(uuid, integer, bigint, text, timestamptz)', 'execute')
    and not has_function_privilege('authenticated', 'public.mark_schedule_sync_attempted(uuid, integer)', 'execute')
    and not has_function_privilege('authenticated', 'public.apply_schedule_sync(uuid, integer, bigint, timestamptz, jsonb)', 'execute')
    and not has_function_privilege('authenticated', 'public.record_schedule_sync_failure(uuid, integer, bigint, text, timestamptz)', 'execute')
    and not has_function_privilege('anon', 'public.mark_schedule_sync_attempted(uuid, integer)', 'execute')
    and not has_function_privilege('public', 'public.apply_schedule_sync(uuid, integer, bigint, timestamptz, jsonb)', 'execute')
    and not has_function_privilege('public', 'public.record_schedule_sync_failure(uuid, integer, bigint, text, timestamptz)', 'execute'),
  'attempt generation RPCs remain restricted strictly to service_role'
);

-- Seed a household feed through the browser RPC.
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok(
  $$select public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000100","feedUrl":"https://synthetic.7shifts.com/ical/test-only-token-2901"}'::jsonb)$$,
  'an editor connects a feed'
);

set local role postgres;
create temporary table sync_ctx (source_id uuid, gen1 bigint, gen2 bigint, gen3 bigint, gen4 bigint) on commit drop;
insert into sync_ctx (source_id)
select id from public.schedule_sources where household_id = '00000000-0000-0000-0000-000000000100';
grant select, update on sync_ctx to service_role;

-- Case 1: Two overlapping attempts claim the same unchanged link; newer (gen2)
-- applies first, then slower older (gen1) attempts to apply stale events.
set local role service_role;
update sync_ctx set gen1 = public.mark_schedule_sync_attempted(source_id, 1);
update sync_ctx set gen2 = public.mark_schedule_sync_attempted(source_id, 1);

select is((select gen1 from sync_ctx), 1::bigint, 'first overlapping claim receives generation 1');
select is((select gen2 from sync_ctx), 2::bigint, 'second overlapping claim receives generation 2');

select is(
  public.apply_schedule_sync(
    (select source_id from sync_ctx),
    1,
    (select gen2 from sync_ctx),
    '2026-11-22T10:05:00Z',
    '[{"uid":"newer-shift","startsAt":"2026-11-25T22:00:00Z","endsAt":"2026-11-26T04:00:00Z","cancelled":false}]'::jsonb
  ),
  '{"stale": false, "upserted": 1, "vanished": 0}'::jsonb,
  'the newer claim applies its snapshot'
);

select is(
  public.apply_schedule_sync(
    (select source_id from sync_ctx),
    1,
    (select gen1 from sync_ctx),
    '2026-11-22T10:00:00Z',
    '[{"uid":"stale-shift","startsAt":"2026-11-24T22:00:00Z","endsAt":"2026-11-25T04:00:00Z","cancelled":false}]'::jsonb
  ),
  '{"stale": true}'::jsonb,
  'the slower older claim is rejected as stale without writing'
);

set local role postgres;
select is(
  (select array_agg(external_uid order by external_uid) from public.planned_shifts where source_id = (select source_id from sync_ctx)),
  array['newer-shift'],
  'planned shifts retain only the newer snapshot'
);
select is(
  (select status || ':' || coalesce(last_error_code, '-') || ':' || last_synced_at::text || ':' || last_event_count
   from public.schedule_sources where id = (select source_id from sync_ctx)),
  'active:-:2026-11-22 10:05:00+00:1',
  'source metadata keeps the newer sync timestamp and event count'
);

-- Case 2: The slower older claim fails after the newer claim succeeded.
set local role service_role;
select is(
  public.record_schedule_sync_failure(
    (select source_id from sync_ctx),
    1,
    (select gen1 from sync_ctx),
    'fetch_failed',
    '2026-11-22T10:00:00Z'
  ),
  false,
  'an older claim failure after a newer success is rejected as stale'
);
-- Case 3: Duplicate apply or post-commit failure with the same already-settled
-- generation (e.g., lost HTTP response after commit) is also rejected.
select is(
  public.apply_schedule_sync(
    (select source_id from sync_ctx),
    1,
    (select gen2 from sync_ctx),
    '2026-11-22T10:05:00Z',
    '[{"uid":"duplicate-shift","startsAt":"2026-11-26T22:00:00Z","endsAt":null,"cancelled":false}]'::jsonb
  ),
  '{"stale": true}'::jsonb,
  'replaying an already-settled generation is rejected as stale'
);
select is(
  public.record_schedule_sync_failure(
    (select source_id from sync_ctx),
    1,
    (select gen2 from sync_ctx),
    'apply_failed',
    '2026-11-22T10:05:00Z'
  ),
  false,
  'recording a failure for an already-committed generation cannot overwrite active status'
);

set local role postgres;
select is(
  (select status || ':' || coalesce(last_error_code, '-') from public.schedule_sources where id = (select source_id from sync_ctx)),
  'active:-',
  'source stays active with no error code after stale and duplicate failures'
);

-- Case 4: Link replacement mid-fetch advances both link_version and attempt_generation.
set local role service_role;
update sync_ctx set gen3 = public.mark_schedule_sync_attempted(source_id, 1);
select is((select gen3 from sync_ctx), 3::bigint, 'a fresh claim before link replacement receives generation 3');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select is(
  public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000100","feedUrl":"https://synthetic.7shifts.com/ical/test-only-token-2902"}'::jsonb) ->> 'status',
  'pending',
  'replacing the link mid-fetch resets the source to pending'
);

set local role postgres;
select is(
  (select link_version || ':' || attempt_generation || ':' || completed_attempt_generation
   from public.schedule_sources where id = (select source_id from sync_ctx)),
  '2:4:4',
  'replacing the link advances both link_version and attempt_generation'
);

set local role service_role;
select is(
  public.apply_schedule_sync(
    (select source_id from sync_ctx),
    1,
    (select gen3 from sync_ctx),
    '2026-11-22T10:10:00Z',
    '[{"uid":"pre-replace-shift","startsAt":"2026-11-27T22:00:00Z","endsAt":null,"cancelled":false}]'::jsonb
  ),
  '{"stale": true}'::jsonb,
  'old link_version and generation are rejected on apply'
);
select is(
  public.apply_schedule_sync(
    (select source_id from sync_ctx),
    2,
    (select gen3 from sync_ctx),
    '2026-11-22T10:10:00Z',
    '[{"uid":"pre-replace-shift","startsAt":"2026-11-27T22:00:00Z","endsAt":null,"cancelled":false}]'::jsonb
  ),
  '{"stale": true}'::jsonb,
  'even with the new link_version, the old generation is rejected'
);
select is(
  public.record_schedule_sync_failure(
    (select source_id from sync_ctx),
    1,
    (select gen3 from sync_ctx),
    'http_error',
    '2026-11-22T10:10:00Z'
  ),
  false,
  'old link_version and generation are rejected on failure'
);

-- A fresh claim on the new link works normally.
update sync_ctx set gen4 = public.mark_schedule_sync_attempted(source_id, 2);
select is((select gen4 from sync_ctx), 5::bigint, 'the next claim on the replaced link receives generation 5');
select is(
  public.apply_schedule_sync(
    (select source_id from sync_ctx),
    2,
    (select gen4 from sync_ctx),
    '2026-11-22T10:15:00Z',
    '[{"uid":"new-link-shift","startsAt":"2026-11-28T22:00:00Z","endsAt":null,"cancelled":false}]'::jsonb
  ),
  '{"stale": false, "upserted": 1, "vanished": 0}'::jsonb,
  'the fresh claim on the new link applies cleanly'
);

-- Argument validation rejects null or non-positive generations.
select throws_ok(
  $$select public.apply_schedule_sync((select source_id from sync_ctx), 2, 0, now(), '[]'::jsonb)$$,
  '22023', 'schedule sync payload is invalid', 'zero attempt generation is rejected on apply'
);
select throws_ok(
  $$select public.record_schedule_sync_failure((select source_id from sync_ctx), 2, null, 'http_error', now())$$,
  '22023', 'schedule sync failure is invalid', 'null attempt generation is rejected on failure'
);

select * from finish();
rollback;
