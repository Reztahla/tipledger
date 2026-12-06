begin;
select plan(31);

-- Fixtures: a second household with its own schedule source, and a source for
-- the seeded household. Planned shifts are dated from the database clock,
-- because both retention rules are measured from now.
insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
values ('00000000-0000-0000-0000-000000002401', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'other-owner@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb);
insert into public.households (id, name) values ('00000000-0000-0000-0000-000000002402', 'Other household');
insert into public.household_members (household_id, user_id, role)
values ('00000000-0000-0000-0000-000000002402', '00000000-0000-0000-0000-000000002401', 'owner');
insert into public.schedule_sources (id, household_id, vault_secret_id, url_hint, created_by)
values
  ('00000000-0000-0000-0000-000000002410', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002411', 'synthetic source', '00000000-0000-0000-0000-000000000001'),
  ('00000000-0000-0000-0000-000000002420', '00000000-0000-0000-0000-000000002402', '00000000-0000-0000-0000-000000002421', 'other synthetic source', '00000000-0000-0000-0000-000000002401');

create temporary table retention_clock on commit drop as
select public.edmonton_business_date(now()) as today;
grant select on retention_clock to authenticated, service_role;

insert into public.planned_shifts (id, household_id, source_id, external_uid, starts_at, work_date, start_minute)
select
  fixture.id,
  '00000000-0000-0000-0000-000000000100',
  '00000000-0000-0000-0000-000000002410',
  fixture.uid,
  now() + pg_catalog.make_interval(days => fixture.day_offset),
  (select today from retention_clock) + fixture.day_offset,
  1020
from (values
  ('00000000-0000-0000-0000-000000002431'::uuid, 'list-36-days-ago', -36),
  ('00000000-0000-0000-0000-000000002432'::uuid, 'list-35-days-ago', -35),
  ('00000000-0000-0000-0000-000000002433'::uuid, 'list-tomorrow', 1)
) as fixture(id, uid, day_offset);

-- save_shift accepts one or two segments.
select ok(
  has_function_privilege('authenticated', 'public.save_shift(jsonb)', 'execute')
    and not has_function_privilege('anon', 'public.save_shift(jsonb)', 'execute'),
  'save_shift stays executable by authenticated only'
);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select throws_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-06",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000002451",
      "segments":[
        {"startMinute":480,"endMinute":540,"role":"normal"},
        {"startMinute":540,"endMinute":600,"role":"normal"},
        {"startMinute":600,"endMinute":660,"role":"normal"}
      ],
      "dueBackCents":1000,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":null
    }'::jsonb)$$,
  '22023', 'a shift requires one or two work segments', 'three segments are rejected'
);
select throws_ok(
  $$select public.save_shift(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'workDate', '2026-08-06',
      'expectedVersion', 0,
      'idempotencyKey', '00000000-0000-0000-0000-000000002452',
      'segments', (select jsonb_agg(jsonb_build_object('startMinute', 0, 'endMinute', 1, 'role', 'normal')) from generate_series(1, 5000)),
      'dueBackCents', 1000,
      'cashCents', 0,
      'deductionCents', 0,
      'deductionReason', null,
      'note', null
    ))$$,
  '22023', 'a shift requires one or two work segments', 'a very long segment list is rejected'
);
select throws_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-06",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000002453",
      "segments":[],
      "dueBackCents":1000,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":null
    }'::jsonb)$$,
  '22023', 'a shift requires one or two work segments', 'an empty segment list is rejected'
);
select throws_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-06",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000002454",
      "dueBackCents":1000,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":null
    }'::jsonb)$$,
  '22023', 'a shift requires one or two work segments', 'a command without segments is rejected'
);
select throws_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-06",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000002455",
      "segments":{"0":{"startMinute":480,"endMinute":540,"role":"normal"}},
      "dueBackCents":1000,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":null
    }'::jsonb)$$,
  '22023', 'a shift requires one or two work segments', 'segments that are not an array are rejected'
);
select throws_ok(
  $$select public.save_shift('{"segments":null}'::jsonb)$$,
  '22023', 'a shift requires one or two work segments', 'null segments are rejected'
);
-- The count is checked before the household is parsed, checked or locked: an
-- oversized command for a household the caller can't edit, or with no
-- household at all, gets the segment error and not a permission error.
select throws_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000002402",
      "segments":[
        {"startMinute":480,"endMinute":540,"role":"normal"},
        {"startMinute":540,"endMinute":600,"role":"normal"},
        {"startMinute":600,"endMinute":660,"role":"normal"}
      ]
    }'::jsonb)$$,
  '22023', 'a shift requires one or two work segments', 'the segment count is checked before household permission'
);
select throws_ok(
  $$select public.save_shift('{"segments":[1,2,3]}'::jsonb)$$,
  '22023', 'a shift requires one or two work segments', 'the segment count is checked before the rest of the command'
);
select is(
  (select count(*) from public.shifts where household_id = '00000000-0000-0000-0000-000000000100' and work_date = '2026-08-06'),
  0::bigint, 'a rejected command saves no shift'
);
select is(
  (select count(*) from public.request_idempotency
   where idempotency_key::text like '00000000-0000-0000-0000-00000000245%'),
  0::bigint, 'a rejected command records no idempotency key'
);

select lives_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-06",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000002461",
      "segments":[{"startMinute":1020,"endMinute":1260,"role":"normal"}],
      "dueBackCents":1000,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":null
    }'::jsonb)$$,
  'one segment still saves'
);
select lives_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-07",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000002462",
      "segments":[
        {"startMinute":660,"endMinute":840,"role":"normal"},
        {"startMinute":1020,"endMinute":1260,"role":"normal"}
      ],
      "dueBackCents":1000,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":null
    }'::jsonb)$$,
  'a split shift of two segments still saves'
);
select is(
  (select count(*) from public.work_segments as segment
   join public.shifts as shift on shift.id = segment.shift_id
   where shift.work_date = '2026-08-07'),
  2::bigint, 'both segments of the split shift are stored'
);
select throws_ok(
  $$select public.save_shift(jsonb_build_object(
      'householdId', '00000000-0000-0000-0000-000000000100',
      'shiftId', (select id from public.shifts where work_date = '2026-08-07'),
      'workDate', '2026-08-07',
      'expectedVersion', 1,
      'idempotencyKey', '00000000-0000-0000-0000-000000002463',
      'segments', '[
        {"startMinute":480,"endMinute":540,"role":"normal"},
        {"startMinute":540,"endMinute":600,"role":"normal"},
        {"startMinute":600,"endMinute":660,"role":"normal"}
      ]'::jsonb,
      'dueBackCents', 1000,
      'cashCents', 0,
      'deductionCents', 0,
      'deductionReason', null,
      'note', null
    ))$$,
  '22023', 'a shift requires one or two work segments', 'an edit to three segments is rejected'
);
select is(
  (select shift.version::text || ':' || (select count(*) from public.work_segments as segment where segment.shift_id = shift.id)
   from public.shifts as shift where shift.work_date = '2026-08-07'),
  '1:2', 'a rejected edit leaves the saved shift unchanged'
);

-- list_planned_shifts never reaches further back than 35 days.
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);

select is(
  (select array_agg(item ->> 'id' order by item ->> 'workDate')
   from jsonb_array_elements(public.list_planned_shifts(
     '00000000-0000-0000-0000-000000000100',
     (select today - 60 from retention_clock),
     (select today + 30 from retention_clock)
   )) as item),
  array['00000000-0000-0000-0000-000000002432', '00000000-0000-0000-0000-000000002433'],
  'a wide range leaves out a planned shift from 36 days ago and keeps the one from 35 days ago'
);
select is(
  public.list_planned_shifts(
    '00000000-0000-0000-0000-000000000100',
    (select today - 36 from retention_clock),
    (select today - 36 from retention_clock)
  ),
  '[]'::jsonb, 'asking for the day 36 days ago returns nothing'
);
select is(
  public.list_planned_shifts(
    '00000000-0000-0000-0000-000000000100',
    (select today - 35 from retention_clock),
    (select today - 35 from retention_clock)
  ) -> 0 ->> 'id',
  '00000000-0000-0000-0000-000000002432', 'asking for the day 35 days ago returns its planned shift'
);
select is(
  public.list_planned_shifts(
    '00000000-0000-0000-0000-000000000100',
    (select today - 120 from retention_clock),
    (select today - 36 from retention_clock)
  ),
  '[]'::jsonb, 'a range wholly before the window returns nothing'
);

-- record_schedule_sync_failure prunes the failing source's old planned shifts.
set local role postgres;
select ok(
  has_function_privilege('service_role', 'public.record_schedule_sync_failure(uuid, integer, bigint, text, timestamptz)', 'execute')
    and not has_function_privilege('authenticated', 'public.record_schedule_sync_failure(uuid, integer, bigint, text, timestamptz)', 'execute')
    and not has_function_privilege('anon', 'public.record_schedule_sync_failure(uuid, integer, bigint, text, timestamptz)', 'execute'),
  'only service_role can record a sync failure'
);

delete from public.planned_shifts;
insert into public.planned_shifts (household_id, source_id, external_uid, starts_at, work_date, start_minute, status, cancelled_reason)
values
  ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002410', 'expired', now() - interval '35 days 1 second', public.edmonton_business_date(now() - interval '35 days 1 second'), 1020, 'scheduled', null),
  ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002410', 'expired-cancelled', now() - interval '90 days', public.edmonton_business_date(now() - interval '90 days'), 1020, 'cancelled', 'feed'),
  ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002410', 'boundary', now() - interval '35 days', public.edmonton_business_date(now() - interval '35 days'), 1020, 'scheduled', null),
  ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002410', 'recent-cancelled', now() - interval '2 days', public.edmonton_business_date(now() - interval '2 days'), 1020, 'cancelled', 'vanished'),
  ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002410', 'upcoming', now() + interval '2 days', public.edmonton_business_date(now() + interval '2 days'), 1020, 'scheduled', null),
  ('00000000-0000-0000-0000-000000002402', '00000000-0000-0000-0000-000000002420', 'expired', now() - interval '90 days', public.edmonton_business_date(now() - interval '90 days'), 1020, 'scheduled', null);

set local role service_role;

-- A failure reported for a link that has since been replaced.
select lives_ok(
  $$select public.record_schedule_sync_failure('00000000-0000-0000-0000-000000002410', 2, 1, 'http_error', now())$$,
  'a failure for another link version is accepted'
);
select is(
  (select count(*) from public.planned_shifts) || ':' || (select status from public.schedule_sources where id = '00000000-0000-0000-0000-000000002410'),
  '6:pending', 'a failure for another link version prunes nothing and records nothing'
);
select lives_ok(
  $$select public.record_schedule_sync_failure('00000000-0000-0000-0000-000000002499', 1, 1, 'http_error', now())$$,
  'a failure for an unknown source is accepted'
);
select is((select count(*) from public.planned_shifts), 6::bigint, 'a failure for an unknown source prunes nothing');

select lives_ok(
  $$select public.record_schedule_sync_failure('00000000-0000-0000-0000-000000002410', 1, public.mark_schedule_sync_attempted('00000000-0000-0000-0000-000000002410', 1), 'http_error', now())$$,
  'a failure for the current link is recorded'
);
select is(
  (select status || ':' || last_error_code from public.schedule_sources where id = '00000000-0000-0000-0000-000000002410'),
  'error:http_error', 'the failure is stored on the source'
);
select is(
  (select array_agg(external_uid order by external_uid) from public.planned_shifts where source_id = '00000000-0000-0000-0000-000000002410'),
  array['boundary', 'recent-cancelled', 'upcoming'],
  'the failure removes only planned shifts that started more than 35 days ago'
);
select is(
  (select array_agg(external_uid) from public.planned_shifts where source_id = '00000000-0000-0000-0000-000000002420'),
  array['expired'], 'another source keeps its old planned shifts'
);

-- An attempt time ahead of the database clock can't widen the deletion.
select lives_ok(
  $$select public.record_schedule_sync_failure('00000000-0000-0000-0000-000000002410', 1, public.mark_schedule_sync_attempted('00000000-0000-0000-0000-000000002410', 1), 'fetch_failed', now() + interval '10 years')$$,
  'a failure with a future attempt time is recorded'
);
select is(
  (select array_agg(external_uid order by external_uid) from public.planned_shifts where source_id = '00000000-0000-0000-0000-000000002410'),
  array['boundary', 'recent-cancelled', 'upcoming'],
  'a future attempt time removes nothing inside the window'
);

select * from finish();
rollback;
