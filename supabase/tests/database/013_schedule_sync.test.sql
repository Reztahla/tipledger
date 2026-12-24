begin;

select plan(118);

create temp table schedule_ledger_baseline as select count(*) as n from public.ledger_transactions;

-- Shape, RLS and grants.
select has_table('public', 'schedule_sources', 'schedule_sources exists');
select has_table('public', 'planned_shifts', 'planned_shifts exists');
select ok((select relrowsecurity from pg_class where oid = 'public.schedule_sources'::regclass), 'schedule sources have RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.planned_shifts'::regclass), 'planned shifts have RLS enabled');
select policies_are('public', 'schedule_sources', array[]::text[], 'schedule sources have no client policies');
select policies_are('public', 'planned_shifts', array[]::text[], 'planned shifts have no client policies');
select ok(not has_table_privilege('authenticated', 'public.schedule_sources', 'select'), 'the browser cannot read schedule sources directly');
select ok(not has_table_privilege('anon', 'public.schedule_sources', 'select'), 'anonymous users cannot read schedule sources');
select ok(not has_table_privilege('authenticated', 'public.planned_shifts', 'select'), 'the browser cannot read planned shifts directly');
select ok(not has_table_privilege('authenticated', 'public.planned_shifts', 'insert'), 'the browser cannot insert planned shifts');
select ok(not has_table_privilege('authenticated', 'public.planned_shifts', 'update'), 'the browser cannot update planned shifts');
select ok(not has_table_privilege('authenticated', 'public.planned_shifts', 'delete'), 'the browser cannot delete planned shifts');
select ok(not has_table_privilege('anon', 'public.planned_shifts', 'select'), 'anonymous users cannot read planned shifts');
select hasnt_column('public', 'planned_shifts', 'rate_cents_per_hour', 'planned shifts carry no wage');
select hasnt_column('public', 'planned_shifts', 'due_back_cents', 'planned shifts carry no money');
select hasnt_column('public', 'planned_shifts', 'title', 'planned shifts store no event titles, which can name coworkers');

select ok(has_function_privilege('authenticated', 'public.set_schedule_feed(jsonb)', 'execute'), 'editors can save a feed link');
select ok(has_function_privilege('authenticated', 'public.remove_schedule_feed(uuid)', 'execute'), 'editors can remove a feed link');
select ok(has_function_privilege('authenticated', 'public.get_schedule_feed_status(uuid)', 'execute'), 'members can read feed status');
select ok(has_function_privilege('authenticated', 'public.list_planned_shifts(uuid, date, date)', 'execute'), 'members can list planned shifts');
select ok(not has_function_privilege('authenticated', 'public.list_schedule_sync_targets()', 'execute'), 'the browser cannot read sync targets');
select ok(not has_function_privilege('authenticated', 'public.apply_schedule_sync(uuid, integer, bigint, timestamptz, jsonb)', 'execute'), 'the browser cannot apply a sync');
select ok(not has_function_privilege('authenticated', 'public.record_schedule_sync_failure(uuid, integer, bigint, text, timestamptz)', 'execute'), 'the browser cannot record sync failures');
select ok(has_function_privilege('service_role', 'public.list_schedule_sync_targets()', 'execute'), 'the sync function can read sync targets');
select ok(has_function_privilege('service_role', 'public.apply_schedule_sync(uuid, integer, bigint, timestamptz, jsonb)', 'execute'), 'the sync function can apply a sync');
select ok(has_function_privilege('service_role', 'public.record_schedule_sync_failure(uuid, integer, bigint, text, timestamptz)', 'execute'), 'the sync function can record failures');
select ok((select bool_and(prosecdef) from pg_proc where oid in (
  'public.set_schedule_feed(jsonb)'::regprocedure,
  'public.remove_schedule_feed(uuid)'::regprocedure,
  'public.get_schedule_feed_status(uuid)'::regprocedure,
  'public.list_planned_shifts(uuid, date, date)'::regprocedure,
  'public.list_schedule_sync_targets()'::regprocedure,
  'public.apply_schedule_sync(uuid, integer, bigint, timestamptz, jsonb)'::regprocedure,
  'public.record_schedule_sync_failure(uuid, integer, bigint, text, timestamptz)'::regprocedure,
  'public.delete_schedule_feed_secret()'::regprocedure
)), 'schedule RPCs are security definer');
select ok((select bool_and(proconfig @> array['search_path=""']::text[]) from pg_proc where oid in (
  'public.set_schedule_feed(jsonb)'::regprocedure,
  'public.remove_schedule_feed(uuid)'::regprocedure,
  'public.get_schedule_feed_status(uuid)'::regprocedure,
  'public.list_planned_shifts(uuid, date, date)'::regprocedure,
  'public.list_schedule_sync_targets()'::regprocedure,
  'public.apply_schedule_sync(uuid, integer, bigint, timestamptz, jsonb)'::regprocedure,
  'public.record_schedule_sync_failure(uuid, integer, bigint, text, timestamptz)'::regprocedure,
  'public.delete_schedule_feed_secret()'::regprocedure
)), 'schedule RPCs use an empty search path');

-- Business dates use the existing 06:00 Edmonton rollover. Alberta stays on
-- UTC-6 from 2026-11-01 08:00 UTC, whatever the database's time zone data says.
select is(public.edmonton_business_date('2026-11-05T11:59:00Z'), '2026-11-04'::date, '05:59 Edmonton belongs to the previous business day');
select is(public.edmonton_business_date('2026-11-05T12:00:00Z'), '2026-11-05'::date, '06:00 Edmonton starts a new business day');
select is(public.edmonton_business_date('2026-07-10T11:59:00Z'), '2026-07-09'::date, 'the rollover follows daylight time in summer');
select is(public.edmonton_business_date('2026-02-10T12:59:00Z'), '2026-02-09'::date, 'the rollover follows standard time before the change');
select is(public.edmonton_minute_of_day('2026-10-31T22:30:00Z'), 990, 'a daylight-time start converts to Edmonton minutes');
select is(public.edmonton_minute_of_day('2026-11-02T22:30:00Z'), 990, 'a start after the change stays on UTC-6');
select is(public.edmonton_minute_of_day('2027-01-15T22:30:00Z'), 990, 'a winter start stays on UTC-6');
select is(public.edmonton_minute_of_day('2026-11-01T07:59:00Z'), 119, 'the minute before the old fall-back reads 01:59');
select is(public.edmonton_minute_of_day('2026-11-01T08:00:00Z'), 120, 'the clocks no longer fall back at 02:00');
select is(public.edmonton_minute_of_day('2026-02-10T23:30:00Z'), 990, 'a standard-time start before the change converts to Edmonton minutes');

-- Fixtures: a foreign household with an owner and viewer.
insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
values
  ('00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'foreign-owner@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb),
  ('00000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'foreign-viewer@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb);
insert into public.households (id, name) values ('00000000-0000-0000-0000-000000000200', 'Foreign household');
insert into public.household_members (id, household_id, user_id, role)
values
  ('00000000-0000-0000-0000-000000000201', '00000000-0000-0000-0000-000000000200', '00000000-0000-0000-0000-000000000003', 'owner'),
  ('00000000-0000-0000-0000-000000000202', '00000000-0000-0000-0000-000000000200', '00000000-0000-0000-0000-000000000004', 'viewer');

-- Saving the feed link.
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select throws_ok(
  $$select public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000100","feedUrl":"https://calendar.example.com/feed.ics"}'::jsonb)$$,
  '22023', 'schedule feed link must be a 7shifts calendar link', 'a non-7shifts host is rejected'
);
select throws_ok(
  $$select public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000100","feedUrl":"http://synthetic.7shifts.com/ical/test-only"}'::jsonb)$$,
  '22023', 'schedule feed link must be a 7shifts calendar link', 'plain http is rejected'
);
select throws_ok(
  $$select public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000100","feedUrl":"https://attacker.example@synthetic.7shifts.com/ical/test-only"}'::jsonb)$$,
  '22023', 'schedule feed link must be a 7shifts calendar link', 'credentials in the link are rejected'
);
select throws_ok(
  $$select public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000100","feedUrl":"https://synthetic.7shifts.com.attacker.example/ical/test-only"}'::jsonb)$$,
  '22023', 'schedule feed link must be a 7shifts calendar link', 'a look-alike host is rejected'
);
select throws_ok(
  $$select public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000100","feedUrl":"https://synthetic.7shifts.com:8443/ical/test-only"}'::jsonb)$$,
  '22023', 'schedule feed link must be a 7shifts calendar link', 'a custom port is rejected'
);
select throws_ok(
  $$select public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000100","feedUrl":"https://synthetic.7shifts.com/ical/test-only","extra":true}'::jsonb)$$,
  '22023', 'schedule feed command is invalid', 'unknown command keys are rejected'
);
select throws_ok(
  $$select public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000200","feedUrl":"https://synthetic.7shifts.com/ical/test-only"}'::jsonb)$$,
  '42501', 'schedule feed changes require editor membership in the target household', 'a non-member cannot save a link for another household'
);

select is(
  public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000100","feedUrl":"webcal://synthetic.7shifts.com/ical/test-only-token-0001"}'::jsonb) ->> 'urlHint',
  'synthetic.7shifts.com · …0001',
  'saving returns only a host and last-four hint'
);
select ok(
  position('test-only-token' in public.get_schedule_feed_status('00000000-0000-0000-0000-000000000100')::text) = 0,
  'feed status never returns the link'
);
select is(public.get_schedule_feed_status('00000000-0000-0000-0000-000000000100') ->> 'status', 'pending', 'a new link waits for its first sync');
select throws_ok(
  $$select count(*) from public.schedule_sources$$,
  '42501', 'permission denied for table schedule_sources', 'the browser cannot select schedule sources'
);

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', true);
select throws_ok(
  $$select public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000200","feedUrl":"https://synthetic.7shifts.com/ical/test-only"}'::jsonb)$$,
  '42501', 'schedule feed changes require editor membership in the target household', 'a viewer cannot save a link'
);
select throws_ok(
  $$select public.get_schedule_feed_status('00000000-0000-0000-0000-000000000100')$$,
  '42501', 'schedule feed is unavailable', 'another household cannot read feed status'
);

set local role postgres;
select is(
  (select secret.decrypted_secret from vault.decrypted_secrets as secret join public.schedule_sources as source on source.vault_secret_id = secret.id where source.household_id = '00000000-0000-0000-0000-000000000100'),
  'https://synthetic.7shifts.com/ical/test-only-token-0001',
  'the link is stored in Vault with webcal rewritten to https'
);
select ok(
  not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'schedule_sources' and column_name ilike '%url' and column_name <> 'url_hint'
  ),
  'schedule sources hold no plaintext link column'
);

-- Sync targets and applying a sync.
set local role service_role;
select is(
  public.list_schedule_sync_targets() -> 0 ->> 'feedUrl',
  'https://synthetic.7shifts.com/ical/test-only-token-0001',
  'the sync function reads the link from Vault'
);
select is(public.list_schedule_sync_targets() -> 0 ->> 'linkVersion', '1', 'a new link starts at version 1');

select is(
  public.apply_schedule_sync(
    (select id from public.schedule_sources where household_id = '00000000-0000-0000-0000-000000000100'),
    1,
    public.mark_schedule_sync_attempted((select id from public.schedule_sources where household_id = '00000000-0000-0000-0000-000000000100'), 1),
    '2026-11-01T12:00:00Z',
    $json$[
      {"uid":"evt-overnight","startsAt":"2026-11-02T22:30:00Z","endsAt":"2026-11-03T07:00:00Z","cancelled":false},
      {"uid":"evt-after-midnight","startsAt":"2026-11-04T07:30:00Z","endsAt":"2026-11-04T09:00:00Z","cancelled":false},
      {"uid":"evt-before-rollover","startsAt":"2026-11-05T11:59:00Z","endsAt":"2026-11-05T15:00:00Z","cancelled":false},
      {"uid":"evt-at-rollover","startsAt":"2026-11-05T12:00:00Z","endsAt":"2026-11-05T15:00:00Z","cancelled":false},
      {"uid":"evt-past-daylight","startsAt":"2026-10-31T22:30:00Z","endsAt":"2026-11-01T05:00:00Z","cancelled":false},
      {"uid":"evt-cancelled","startsAt":"2026-11-06T22:00:00Z","endsAt":"2026-11-07T04:00:00Z","cancelled":true},
      {"uid":"evt-no-end","startsAt":"2026-11-07T22:00:00Z","endsAt":null,"cancelled":false},
      {"uid":"evt-bad-end","startsAt":"2026-11-08T22:00:00Z","endsAt":"2026-11-09T22:00:00Z","cancelled":false}
    ]$json$::jsonb
  ),
  '{"stale": false, "upserted": 8, "vanished": 0}'::jsonb,
  'a sync upserts every event'
);

set local role postgres;
select is(
  (select work_date::text || ' ' || start_minute || '-' || end_minute from public.planned_shifts where external_uid = 'evt-overnight'),
  '2026-11-02 990-60',
  'an overnight shift keeps its start date and wraps its end past midnight'
);
select is(
  (select work_date::text || ' ' || start_minute from public.planned_shifts where external_uid = 'evt-after-midnight'),
  '2026-11-03 90',
  'a 01:30 start belongs to the previous business day'
);
select is((select work_date from public.planned_shifts where external_uid = 'evt-before-rollover'), '2026-11-04'::date, 'a 05:59 start belongs to the previous business day');
select is((select work_date from public.planned_shifts where external_uid = 'evt-at-rollover'), '2026-11-05'::date, 'a 06:00 start belongs to the same day');
select is(
  (select work_date::text || ' ' || start_minute || '-' || end_minute from public.planned_shifts where external_uid = 'evt-past-daylight'),
  '2026-10-31 990-1380',
  'a daylight-time shift converts with the daylight offset'
);
select is(
  (select status || ':' || cancelled_reason from public.planned_shifts where external_uid = 'evt-cancelled'),
  'cancelled:feed',
  'a feed cancellation is stored as cancelled'
);
select ok((select ends_at is null and end_minute is null from public.planned_shifts where external_uid = 'evt-no-end'), 'a missing end prefills only the start');
select ok((select ends_at is null and end_minute is null from public.planned_shifts where external_uid = 'evt-bad-end'), 'a 24-hour end is treated as unknown');
select is(
  (select status || ':' || coalesce(last_error_code, '-') || ':' || last_event_count from public.schedule_sources where household_id = '00000000-0000-0000-0000-000000000100'),
  'active:-:8',
  'a successful sync marks the source active'
);

-- A second sync where a future event and a past event drop out.
set local role service_role;
select is(
  public.apply_schedule_sync(
    (select id from public.schedule_sources where household_id = '00000000-0000-0000-0000-000000000100'),
    1,
    public.mark_schedule_sync_attempted((select id from public.schedule_sources where household_id = '00000000-0000-0000-0000-000000000100'), 1),
    '2026-11-01T18:00:00Z',
    $json$[
      {"uid":"evt-overnight","startsAt":"2026-11-02T22:00:00Z","endsAt":"2026-11-03T07:00:00Z","cancelled":false},
      {"uid":"evt-before-rollover","startsAt":"2026-11-05T11:59:00Z","endsAt":"2026-11-05T15:00:00Z","cancelled":false},
      {"uid":"evt-at-rollover","startsAt":"2026-11-05T12:00:00Z","endsAt":"2026-11-05T15:00:00Z","cancelled":false},
      {"uid":"evt-cancelled","startsAt":"2026-11-06T22:00:00Z","endsAt":"2026-11-07T04:00:00Z","cancelled":false},
      {"uid":"evt-no-end","startsAt":"2026-11-07T22:00:00Z","endsAt":null,"cancelled":false},
      {"uid":"evt-bad-end","startsAt":"2026-11-08T22:00:00Z","endsAt":null,"cancelled":false}
    ]$json$::jsonb
  ),
  '{"stale": false, "upserted": 6, "vanished": 1}'::jsonb,
  'a resync cancels only the vanished future event'
);
set local role postgres;
select is((select start_minute from public.planned_shifts where external_uid = 'evt-overnight'), 960, 'a changed start time is updated in place by UID');
select is(
  (select status || ':' || cancelled_reason from public.planned_shifts where external_uid = 'evt-after-midnight'),
  'cancelled:vanished',
  'a future event missing from the feed is marked cancelled, not deleted'
);
select is((select status from public.planned_shifts where external_uid = 'evt-past-daylight'), 'scheduled', 'a past event missing from the feed is left alone');
select is((select status from public.planned_shifts where external_uid = 'evt-cancelled'), 'scheduled', 'a reinstated event returns to scheduled');
select is((select count(*) from public.planned_shifts), 8::bigint, 'a newly vanished event remains for the next snapshot');

-- Retention and cardinality limits bound storage even when every snapshot
-- rotates its UIDs. Recent past rows exercise the path that cannot be pruned
-- as vanished future events.
insert into public.schedule_sources (id, household_id, vault_secret_id, url_hint, created_by)
values (
  '00000000-0000-0000-0000-000000000250',
  '00000000-0000-0000-0000-000000000200',
  '00000000-0000-0000-0000-000000000251',
  'synthetic churn source',
  '00000000-0000-0000-0000-000000000003'
);

set local role service_role;
select is(
  public.apply_schedule_sync(
    '00000000-0000-0000-0000-000000000250',
    1,
    public.mark_schedule_sync_attempted('00000000-0000-0000-0000-000000000250', 1),
    '2026-11-20T12:00:00Z',
    (
      select jsonb_agg(jsonb_build_object(
        'uid', 'past-a-' || event_number,
        'startsAt', '2026-11-19T22:00:00Z',
        'endsAt', null,
        'cancelled', false
      ) order by event_number)
      from generate_series(1, 1000) as generated(event_number)
    )
  ) ->> 'upserted',
  '1000',
  'the first maximum-size snapshot is accepted'
);
select is(
  public.apply_schedule_sync(
    '00000000-0000-0000-0000-000000000250',
    1,
    public.mark_schedule_sync_attempted('00000000-0000-0000-0000-000000000250', 1),
    '2026-11-20T13:00:00Z',
    (
      select jsonb_agg(jsonb_build_object(
        'uid', 'past-b-' || event_number,
        'startsAt', '2026-11-19T23:00:00Z',
        'endsAt', null,
        'cancelled', false
      ) order by event_number)
      from generate_series(1, 1000) as generated(event_number)
    )
  ) ->> 'upserted',
  '1000',
  'a second disjoint maximum-size snapshot fits the retained limit'
);
select throws_ok(
  $$
    select public.apply_schedule_sync(
      '00000000-0000-0000-0000-000000000250',
      1,
      public.mark_schedule_sync_attempted('00000000-0000-0000-0000-000000000250', 1),
      '2026-11-20T14:00:00Z',
      (
        select jsonb_agg(jsonb_build_object(
          'uid', 'past-c-' || event_number,
          'startsAt', '2026-11-20T00:00:00Z',
          'endsAt', null,
          'cancelled', false
        ) order by event_number)
        from generate_series(1, 1000) as generated(event_number)
      )
    )
  $$,
  '54000',
  'schedule sync retained shift limit exceeded',
  'a third disjoint maximum-size snapshot is rejected'
);
set local role postgres;
select is(
  (select count(*) from public.planned_shifts where source_id = '00000000-0000-0000-0000-000000000250'),
  2000::bigint,
  'a rejected churn snapshot leaves the retained row count bounded'
);

delete from public.planned_shifts where source_id = '00000000-0000-0000-0000-000000000250';
insert into public.planned_shifts (
  household_id, source_id, external_uid, starts_at, work_date, start_minute
)
values (
  '00000000-0000-0000-0000-000000000200',
  '00000000-0000-0000-0000-000000000250',
  'expired',
  '2026-10-01T22:00:00Z',
  '2026-10-01',
  960
);

set local role service_role;
select is(
  public.apply_schedule_sync(
    '00000000-0000-0000-0000-000000000250',
    1,
    public.mark_schedule_sync_attempted('00000000-0000-0000-0000-000000000250', 1),
    '2026-11-20T15:00:00Z',
    '[{"uid":"future-a","startsAt":"2026-12-01T22:00:00Z","endsAt":null,"cancelled":false}]'::jsonb
  ),
  '{"stale": false, "upserted": 1, "vanished": 0}'::jsonb,
  'an ordinary future snapshot remains accepted'
);
set local role postgres;
select ok(
  not exists (select 1 from public.planned_shifts where source_id = '00000000-0000-0000-0000-000000000250' and external_uid = 'expired'),
  'scheduled history older than 35 days is pruned'
);
set local role service_role;
select is(
  public.apply_schedule_sync(
    '00000000-0000-0000-0000-000000000250',
    1,
    public.mark_schedule_sync_attempted('00000000-0000-0000-0000-000000000250', 1),
    '2026-11-20T16:00:00Z',
    '[{"uid":"future-b","startsAt":"2026-12-02T22:00:00Z","endsAt":null,"cancelled":false}]'::jsonb
  ) ->> 'vanished',
  '1',
  'a missing future event is still marked vanished for one snapshot'
);
select is(
  public.apply_schedule_sync(
    '00000000-0000-0000-0000-000000000250',
    1,
    public.mark_schedule_sync_attempted('00000000-0000-0000-0000-000000000250', 1),
    '2026-11-20T17:00:00Z',
    '[{"uid":"future-b","startsAt":"2026-12-02T23:00:00Z","endsAt":null,"cancelled":false}]'::jsonb
  ) ->> 'upserted',
  '1',
  'a stable current UID continues updating normally'
);
set local role postgres;
select is(
  (select count(*) || ':' || min(external_uid) || ':' || min(status) from public.planned_shifts where source_id = '00000000-0000-0000-0000-000000000250'),
  '1:future-b:scheduled',
  'the superseded cancellation is pruned while the current shift remains'
);
delete from public.schedule_sources where id = '00000000-0000-0000-0000-000000000250';

-- Malformed payloads change nothing.
set local role service_role;
select throws_ok(
  $$select public.apply_schedule_sync((select id from public.schedule_sources limit 1), 1, public.mark_schedule_sync_attempted((select id from public.schedule_sources limit 1), 1), now(), '[{"uid":"a","startsAt":"2026-11-02T23:00:00Z","endsAt":null,"cancelled":false},{"uid":"a","startsAt":"2026-11-03T23:00:00Z","endsAt":null,"cancelled":false}]'::jsonb)$$,
  '22023', 'schedule sync events must have unique uids', 'duplicate UIDs are rejected'
);
select throws_ok(
  $$select public.apply_schedule_sync((select id from public.schedule_sources limit 1), 1, public.mark_schedule_sync_attempted((select id from public.schedule_sources limit 1), 1), now(), '[{"uid":"a","startsAt":"2026-11-02T23:00:00Z","endsAt":null,"cancelled":false,"wage":1000}]'::jsonb)$$,
  '22023', 'schedule sync event is invalid', 'unexpected event fields such as wages are rejected'
);
select throws_ok(
  $$select public.apply_schedule_sync((select id from public.schedule_sources limit 1), 1, public.mark_schedule_sync_attempted((select id from public.schedule_sources limit 1), 1), now(), '[{"uid":"a","startsAt":"2026-11-02T23:00:00Z","endsAt":null,"cancelled":false,"title":"Server"}]'::jsonb)$$,
  '22023', 'schedule sync event is invalid', 'event titles are rejected'
);
select throws_ok(
  $$select public.apply_schedule_sync((select id from public.schedule_sources limit 1), 1, public.mark_schedule_sync_attempted((select id from public.schedule_sources limit 1), 1), now(), '[{"uid":"a","startsAt":"2026-11-02T23:00:00Z","cancelled":false}]'::jsonb)$$,
  '22023', 'schedule sync event is invalid', 'an event without an endsAt key is rejected'
);
select throws_ok(
  $$select public.record_schedule_sync_failure((select id from public.schedule_sources limit 1), 1, public.mark_schedule_sync_attempted((select id from public.schedule_sources limit 1), 1), 'https://synthetic.7shifts.com/ical/leak', now())$$,
  '23514', null, 'a failure code cannot carry free text'
);
select lives_ok(
  $$select public.record_schedule_sync_failure((select id from public.schedule_sources limit 1), 1, public.mark_schedule_sync_attempted((select id from public.schedule_sources limit 1), 1), 'fetch_blocked', '2026-11-01T19:00:00Z')$$,
  'a known failure code is recorded'
);
select is(
  (select status || ':' || last_error_code || ':' || last_synced_at::text from public.schedule_sources limit 1),
  'error:fetch_blocked:2026-11-01 18:00:00+00',
  'a failure keeps the last successful sync time'
);

-- Reading planned shifts. A planned shift is logged only by an active shift
-- in the same household and business date whose hours overlap it. Planned
-- after the second sync (Edmonton time, business date):
--   Oct 31 16:30-23:00, Nov 2 16:00-01:00, Nov 4 05:59-09:00 (the morning of
--   Nov 5), Nov 5 06:00-09:00, Nov 6 16:00-22:00, Nov 7 and Nov 8 16:00 (no end).
set local role postgres;
-- Keep the sync's fixed dates above for the conversion assertions. For listing,
-- move the oldest planned shift to yesterday so it stays inside the lookback.
create function pg_temp.listing_date(p_fixture_date date)
returns date
language sql
stable
security definer
set search_path = ''
as $$
  select public.edmonton_business_date(pg_catalog.now()) - 1 + (p_fixture_date - date '2026-10-31');
$$;
update public.planned_shifts as planned
set work_date = pg_temp.listing_date(planned.work_date),
    starts_at = planned.starts_at + (pg_temp.listing_date(planned.work_date) - planned.work_date) * interval '24 hours',
    ends_at = planned.ends_at + (pg_temp.listing_date(planned.work_date) - planned.work_date) * interval '24 hours'
where planned.household_id = '00000000-0000-0000-0000-000000000100';

create temp table logged_fixture (shift_id uuid, household_id uuid, work_date date, status text, start_minute integer, end_minute integer) on commit drop;
insert into logged_fixture values
  -- Only an after-midnight segment of an overnight shift.
  ('00000000-0000-0000-0000-000000000330', '00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-11-02'), 'active', 15, 60),
  -- 06:30 on Nov 4 is almost a day before the planned 05:59 start on Nov 5.
  ('00000000-0000-0000-0000-000000000332', '00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-11-04'), 'active', 390, 480),
  -- Another household's shift at the same hours.
  ('00000000-0000-0000-0000-000000000334', '00000000-0000-0000-0000-000000000200', pg_temp.listing_date('2026-11-05'), 'active', 360, 540),
  -- A lunch before a planned dinner.
  ('00000000-0000-0000-0000-000000000336', '00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-11-06'), 'active', 660, 900),
  ('00000000-0000-0000-0000-000000000338', '00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-11-07'), 'draft', 960, 1320),
  ('00000000-0000-0000-0000-000000000340', '00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-11-08'), 'active', 960, 1320),
  ('00000000-0000-0000-0000-000000000342', '00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-10-31'), 'deleted', 990, 1380);
insert into public.shifts (id, household_id, work_date, status, created_by)
select shift_id, household_id, work_date, 'draft',
  case when household_id = '00000000-0000-0000-0000-000000000200' then '00000000-0000-0000-0000-000000000003'::uuid else '00000000-0000-0000-0000-000000000002'::uuid end
from logged_fixture;
insert into public.work_segments (household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour)
select household_id, shift_id, start_minute, end_minute,
  case when end_minute <= start_minute then end_minute + 1440 - start_minute else end_minute - start_minute end,
  'normal', 1000
from logged_fixture;
update public.shifts as shift
set status = fixture.status,
    deleted_at = case when fixture.status = 'deleted' then now() end,
    deleted_by = case when fixture.status = 'deleted' then '00000000-0000-0000-0000-000000000002'::uuid end,
    delete_reason = case when fixture.status = 'deleted' then 'synthetic fixture' end
from logged_fixture as fixture
where shift.id = fixture.shift_id and fixture.status <> 'draft';

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);
select is(
  jsonb_array_length(public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-10-25'), pg_temp.listing_date('2026-11-30'))),
  7,
  'listing returns scheduled shifts only'
);
select is(
  (select item ->> 'hasLoggedShift' from jsonb_array_elements(public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-10-25'), pg_temp.listing_date('2026-11-30'))) as item where (item ->> 'workDate')::date = pg_temp.listing_date('2026-11-02')),
  'true',
  'an after-midnight segment logs an overnight planned shift'
);
select is(
  (select item ->> 'hasLoggedShift' from jsonb_array_elements(public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-10-25'), pg_temp.listing_date('2026-11-30'))) as item where (item ->> 'workDate')::date = pg_temp.listing_date('2026-11-04')),
  'false',
  'a segment early in the business day does not log a planned start just before the next rollover'
);
select is(
  (select item ->> 'hasLoggedShift' from jsonb_array_elements(public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-10-25'), pg_temp.listing_date('2026-11-30'))) as item where (item ->> 'workDate')::date = pg_temp.listing_date('2026-11-05')),
  'false',
  'another household''s shift does not log a planned shift'
);
select is(
  (select item ->> 'hasLoggedShift' from jsonb_array_elements(public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-10-25'), pg_temp.listing_date('2026-11-30'))) as item where (item ->> 'workDate')::date = pg_temp.listing_date('2026-11-06')),
  'false',
  'a lunch on the same date does not log a planned dinner'
);
select is(
  (select item ->> 'hasLoggedShift' from jsonb_array_elements(public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-10-25'), pg_temp.listing_date('2026-11-30'))) as item where (item ->> 'workDate')::date = pg_temp.listing_date('2026-11-07')),
  'false',
  'a draft shift does not log a planned shift'
);
select is(
  (select item ->> 'hasLoggedShift' from jsonb_array_elements(public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-10-25'), pg_temp.listing_date('2026-11-30'))) as item where (item ->> 'workDate')::date = pg_temp.listing_date('2026-11-08')),
  'true',
  'a segment covering the start logs a planned shift with no end'
);
select is(
  (select item ->> 'hasLoggedShift' from jsonb_array_elements(public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-10-25'), pg_temp.listing_date('2026-11-30'))) as item where (item ->> 'workDate')::date = pg_temp.listing_date('2026-10-31')),
  'false',
  'a deleted shift does not log a planned shift'
);
select throws_ok(
  $$select public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-11-30'), pg_temp.listing_date('2026-10-25'))$$,
  '22023', 'planned shift query is invalid', 'an inverted range is rejected'
);
select throws_ok(
  $$select count(*) from public.planned_shifts$$,
  '42501', 'permission denied for table planned_shifts', 'members cannot read planned shifts directly'
);
select throws_ok(
  $$insert into public.planned_shifts (household_id, source_id, external_uid, starts_at, work_date, start_minute)
    select household_id, id, 'browser-forged', now(), current_date, 0 from public.schedule_sources limit 1$$,
  '42501', null, 'the browser cannot forge planned shifts'
);
select throws_ok(
  $$update public.planned_shifts set status = 'cancelled', cancelled_reason = 'feed'$$,
  '42501', 'permission denied for table planned_shifts', 'the browser cannot change planned shifts'
);

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', true);
select throws_ok(
  $$select count(*) from public.planned_shifts$$,
  '42501', 'permission denied for table planned_shifts', 'another household cannot read planned shifts directly'
);
select throws_ok(
  $$select public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date('2026-10-25'), pg_temp.listing_date('2026-11-30'))$$,
  '42501', 'planned shifts are unavailable', 'another household cannot list planned shifts'
);
select throws_ok(
  $$select public.remove_schedule_feed('00000000-0000-0000-0000-000000000100')$$,
  '42501', 'schedule feed changes require editor membership in the target household', 'another household cannot remove the link'
);

-- Saving the same link again, then replacing and removing it.
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select is(
  public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000100","feedUrl":"webcal://synthetic.7shifts.com/ical/test-only-token-0001"}'::jsonb) ->> 'status',
  'error',
  'saving the same link again keeps its sync state'
);
set local role postgres;
select is(
  (select count(*) || ':' || max(source.link_version) from public.planned_shifts as planned join public.schedule_sources as source on source.id = planned.source_id),
  '8:1',
  'saving the same link again keeps its planned shifts and version'
);

-- A shift from two days ago that she hasn't logged; the feed has already dropped it.
insert into public.planned_shifts (household_id, source_id, external_uid, starts_at, work_date, start_minute)
select household_id, id, 'past-unlogged', now() - interval '2 days',
  public.edmonton_business_date(now() - interval '2 days'), public.edmonton_minute_of_day(now() - interval '2 days')
from public.schedule_sources;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select is(
  public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000100","feedUrl":"https://synthetic.7shifts.com/ical/test-only-token-0002"}'::jsonb) ->> 'status',
  'pending',
  'replacing the link resets the source to pending'
);
set local role postgres;
select is((select count(*) from public.planned_shifts where starts_at > now()), 0::bigint, 'replacing the link clears upcoming planned shifts from the old calendar');
select ok(not exists (select 1 from public.planned_shifts where external_uid = 'past-unlogged'), 'replacing the link also clears past planned shifts, which may be another calendar''s');
select is((select link_version from public.schedule_sources), 2, 'replacing the link bumps its version');

-- A sync that fetched the old link before it was replaced finishes late.
set local role service_role;
select is(
  public.apply_schedule_sync(
    (select id from public.schedule_sources),
    1,
    1,
    '2026-11-01T20:00:00Z',
    '[{"uid":"old-calendar","startsAt":"2026-11-02T23:00:00Z","endsAt":null,"cancelled":false}]'::jsonb
  ),
  '{"stale": true}'::jsonb,
  'a sync of the replaced link is turned away'
);
select lives_ok(
  $$select public.record_schedule_sync_failure((select id from public.schedule_sources), 1, 1, 'http_error', '2026-11-01T20:00:00Z')$$,
  'a failure on the replaced link is accepted without error'
);
set local role postgres;
select is(
  (select count(*) from public.planned_shifts where external_uid = 'old-calendar') || ':' || (select status from public.schedule_sources),
  '0:pending',
  'a stale sync writes no shifts and records no failure'
);
select is((select count(*) from vault.secrets where name like 'tipledger_schedule_feed_%'), 1::bigint, 'replacing the link reuses one Vault secret');
select is(
  (select secret.decrypted_secret from vault.decrypted_secrets as secret join public.schedule_sources as source on source.vault_secret_id = secret.id),
  'https://synthetic.7shifts.com/ical/test-only-token-0002',
  'the Vault secret holds the new link'
);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select is(
  public.remove_schedule_feed('00000000-0000-0000-0000-000000000100'),
  '{"connected": false}'::jsonb,
  'an editor can remove the link'
);
set local role postgres;
select is((select count(*) from public.schedule_sources), 0::bigint, 'removing the link deletes its source');
select is((select count(*) from vault.secrets where name like 'tipledger_schedule_feed_%'), 0::bigint, 'removing the link deletes its Vault secret');

-- Deleting a household deletes its link from Vault.
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', true);
select public.set_schedule_feed('{"householdId":"00000000-0000-0000-0000-000000000200","feedUrl":"https://synthetic.7shifts.com/ical/test-only-token-0003"}'::jsonb);
set local role postgres;
delete from public.households where id = '00000000-0000-0000-0000-000000000200';
select is(
  (select count(*) from vault.secrets where name = 'tipledger_schedule_feed_00000000-0000-0000-0000-000000000200'),
  0::bigint,
  'deleting a household deletes its feed link from Vault'
);
select is(
  (select count(*) from public.ledger_transactions),
  (select n from schedule_ledger_baseline),
  'schedule sync writes nothing to the ledger'
);

select * from finish();
rollback;
