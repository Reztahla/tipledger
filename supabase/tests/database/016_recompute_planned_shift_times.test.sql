begin;
select plan(13);

-- Synthetic household and 7shifts source.
insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
values ('00000000-0000-0000-0000-000000000901', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'recompute-owner@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb);
insert into public.households (id, name) values ('00000000-0000-0000-0000-000000000900', 'Recompute household');
insert into public.schedule_sources (id, household_id, vault_secret_id, url_hint, created_by)
values ('00000000-0000-0000-0000-000000000910', '00000000-0000-0000-0000-000000000900', '00000000-0000-0000-0000-000000000911', 'synthetic', '00000000-0000-0000-0000-000000000901');

-- Stored as a database with time zone data from before the change would have
-- stored them: an hour early from 2026-11-01 08:00 UTC.
insert into public.planned_shifts (household_id, source_id, external_uid, starts_at, ends_at, work_date, start_minute, end_minute)
values
  ('00000000-0000-0000-0000-000000000900', '00000000-0000-0000-0000-000000000910', 'stale-overnight', '2026-11-02T22:30:00Z', '2026-11-03T07:00:00Z', '2026-11-02', 930, 0),
  ('00000000-0000-0000-0000-000000000900', '00000000-0000-0000-0000-000000000910', 'stale-rollover', '2026-11-05T12:30:00Z', null, '2026-11-04', 330, null),
  ('00000000-0000-0000-0000-000000000900', '00000000-0000-0000-0000-000000000910', 'already-right', '2026-11-07T22:00:00Z', null, '2026-11-07', 960, null),
  ('00000000-0000-0000-0000-000000000900', '00000000-0000-0000-0000-000000000910', 'before-change', '2026-10-31T22:30:00Z', null, '2026-10-31', 0, null),
  -- Starts before the change and ends after it: only its end was stored early.
  ('00000000-0000-0000-0000-000000000900', '00000000-0000-0000-0000-000000000910', 'spans-change', '2026-10-31T23:00:00Z', '2026-11-01T08:30:00Z', '2026-10-31', 1020, 90),
  -- Starts at the change itself.
  ('00000000-0000-0000-0000-000000000900', '00000000-0000-0000-0000-000000000910', 'at-change', '2026-11-01T08:00:00Z', '2026-11-01T09:00:00Z', '2026-10-31', 60, 120);
insert into public.planned_shifts (household_id, source_id, external_uid, starts_at, ends_at, work_date, start_minute, end_minute, status, cancelled_reason)
values ('00000000-0000-0000-0000-000000000900', '00000000-0000-0000-0000-000000000910', 'cancelled-stale', '2026-11-09T22:30:00Z', null, '2026-11-09', 930, null, 'cancelled', 'feed');

select is(public.recompute_planned_shift_times(), 4, 'only the four stale scheduled shifts are rewritten');
select is(
  (select work_date || ' ' || start_minute || '-' || end_minute from public.planned_shifts where external_uid = 'stale-overnight'),
  '2026-11-02 990-60',
  'an overnight shift after the change reads 16:30 to 01:00'
);
select is(
  (select work_date || ' ' || start_minute from public.planned_shifts where external_uid = 'stale-rollover'),
  '2026-11-05 390',
  'a 06:30 start after the change moves to its own business day'
);
select is(
  (select work_date || ' ' || start_minute from public.planned_shifts where external_uid = 'already-right'),
  '2026-11-07 960',
  'a shift that was already right is unchanged'
);
select is(
  (select start_minute from public.planned_shifts where external_uid = 'before-change'),
  0,
  'shifts before the change are left alone'
);
select is(
  (select work_date || ' ' || start_minute || '-' || end_minute from public.planned_shifts where external_uid = 'spans-change'),
  '2026-10-31 1020-150',
  'a shift that spans the change keeps its start and gets its 02:30 end'
);
select is(
  (select work_date || ' ' || start_minute || '-' || end_minute from public.planned_shifts where external_uid = 'at-change'),
  '2026-10-31 120-180',
  'a shift starting at the change reads 02:00 to 03:00 on the previous business day'
);
select is(
  (select start_minute from public.planned_shifts where external_uid = 'cancelled-stale'),
  930,
  'cancelled shifts are left as stored'
);
select is(public.recompute_planned_shift_times(), 0, 'a second run changes nothing');
select is(
  (select starts_at || ' ' || ends_at from public.planned_shifts where external_uid = 'spans-change'),
  (timestamptz '2026-10-31T23:00:00Z')::text || ' ' || (timestamptz '2026-11-01T08:30:00Z')::text,
  'the recompute leaves starts_at and ends_at as stored'
);
select ok(has_function_privilege('service_role', 'public.recompute_planned_shift_times()', 'execute'), 'the service role can run the recompute');
select ok(not has_function_privilege('authenticated', 'public.recompute_planned_shift_times()', 'execute'), 'the browser cannot run the recompute');
select ok(not has_function_privilege('anon', 'public.recompute_planned_shift_times()', 'execute'), 'anonymous users cannot run the recompute');

select * from finish();
rollback;
