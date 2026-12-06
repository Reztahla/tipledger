begin;

select plan(7);

set local role postgres;

insert into public.households (id, name, ledger_started_on)
values
  ('00000000-0000-0000-0000-000000001410', 'First-year household', '2025-01-01'),
  ('00000000-0000-0000-0000-000000001420', 'No-shift household', '2025-01-01');

insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
values
  ('00000000-0000-0000-0000-000000001411', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'first-year-member@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb),
  ('00000000-0000-0000-0000-000000001421', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'no-shift-member@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb);

insert into public.household_members (id, household_id, user_id, role)
values
  ('00000000-0000-0000-0000-000000001412', '00000000-0000-0000-0000-000000001410', '00000000-0000-0000-0000-000000001411', 'owner'),
  ('00000000-0000-0000-0000-000000001422', '00000000-0000-0000-0000-000000001420', '00000000-0000-0000-0000-000000001421', 'owner');

-- The first household: an early draft and an early deleted shift, which must
-- not count, then active shifts from November 2025.
insert into public.shifts (id, household_id, work_date, status, created_by)
values
  ('00000000-0000-0000-0000-000000001431', '00000000-0000-0000-0000-000000001410', '2023-06-01', 'draft', '00000000-0000-0000-0000-000000001411'),
  ('00000000-0000-0000-0000-000000001432', '00000000-0000-0000-0000-000000001410', '2024-05-01', 'draft', '00000000-0000-0000-0000-000000001411'),
  ('00000000-0000-0000-0000-000000001433', '00000000-0000-0000-0000-000000001410', '2025-11-03', 'draft', '00000000-0000-0000-0000-000000001411'),
  ('00000000-0000-0000-0000-000000001434', '00000000-0000-0000-0000-000000001410', '2026-08-02', 'draft', '00000000-0000-0000-0000-000000001411'),
  ('00000000-0000-0000-0000-000000001435', '00000000-0000-0000-0000-000000001420', '2025-03-01', 'draft', '00000000-0000-0000-0000-000000001421');

insert into public.work_segments (id, household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour)
values
  ('00000000-0000-0000-0000-000000001441', '00000000-0000-0000-0000-000000001410', '00000000-0000-0000-0000-000000001431', 960, 1020, 60, 'normal', 1000),
  ('00000000-0000-0000-0000-000000001442', '00000000-0000-0000-0000-000000001410', '00000000-0000-0000-0000-000000001432', 960, 1020, 60, 'normal', 1000),
  ('00000000-0000-0000-0000-000000001443', '00000000-0000-0000-0000-000000001410', '00000000-0000-0000-0000-000000001433', 960, 1020, 60, 'normal', 1000),
  ('00000000-0000-0000-0000-000000001444', '00000000-0000-0000-0000-000000001410', '00000000-0000-0000-0000-000000001434', 960, 1020, 60, 'normal', 1000),
  ('00000000-0000-0000-0000-000000001445', '00000000-0000-0000-0000-000000001420', '00000000-0000-0000-0000-000000001435', 960, 1020, 60, 'normal', 1000);

insert into public.shift_tips (id, household_id, shift_id, due_back_cents, cash_cents)
values
  ('00000000-0000-0000-0000-000000001451', '00000000-0000-0000-0000-000000001410', '00000000-0000-0000-0000-000000001434', 0, 700);

update public.shifts
set status = 'active'
where id in (
  '00000000-0000-0000-0000-000000001432',
  '00000000-0000-0000-0000-000000001433',
  '00000000-0000-0000-0000-000000001434',
  '00000000-0000-0000-0000-000000001435'
);
update public.shifts
set status = 'deleted',
  deleted_at = now(),
  deleted_by = '00000000-0000-0000-0000-000000001411',
  delete_reason = 'entered by mistake'
where id in ('00000000-0000-0000-0000-000000001432', '00000000-0000-0000-0000-000000001435');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000001411', true);

select is(
  public.get_analytics_report('00000000-0000-0000-0000-000000001410', '2026-01-01', '2026-12-31', array[]::text[]) ->> 'firstActiveWorkDate',
  '2025-11-03',
  'the first active work date skips draft and deleted shifts'
);
select is(
  public.get_analytics_report('00000000-0000-0000-0000-000000001410', '2027-01-01', '2027-12-31', array['supervisor']::text[]) ->> 'firstActiveWorkDate',
  '2025-11-03',
  'the first active work date ignores the requested range and roles'
);
select is(
  public.get_analytics_report('00000000-0000-0000-0000-000000001410', '2026-01-01', '2026-12-31', array[]::text[]) -> 'monthlyEarnings' -> 0 ->> 'cashCents',
  '700',
  'the year totals still come back with it'
);

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000001421', true);

select ok(
  (public.get_analytics_report('00000000-0000-0000-0000-000000001420', '2026-01-01', '2026-12-31', array[]::text[]) -> 'firstActiveWorkDate') = 'null'::jsonb,
  'a household with no active shifts has no first active work date'
);
select throws_ok(
  $$select public.get_analytics_report('00000000-0000-0000-0000-000000001410', '2026-01-01', '2026-12-31', array[]::text[])$$,
  '42501',
  'analytics report is unavailable',
  'a member of another household cannot read the first active work date'
);

select set_config('request.jwt.claim.sub', '', true);

select throws_ok(
  $$select public.get_analytics_report('00000000-0000-0000-0000-000000001410', '2026-01-01', '2026-12-31', array[]::text[])$$,
  '42501',
  'analytics report is unavailable',
  'a request without a signed-in user cannot read it'
);
select ok(
  not has_function_privilege('anon', 'public.get_analytics_report(uuid, date, date, text[])', 'execute'),
  'anonymous users still cannot execute analytics'
);

select * from finish();
rollback;
