begin;

select plan(22);

select has_function(
  'public',
  'get_analytics_report',
  array['uuid', 'date', 'date', 'text[]'],
  'the household-authorized analytics snapshot RPC exists'
);
select ok(
  (select prosecdef from pg_proc where oid = 'public.get_analytics_report(uuid, date, date, text[])'::regprocedure),
  'the analytics RPC is security definer'
);
select ok(
  (select proconfig @> array['search_path=""']::text[] from pg_proc where oid = 'public.get_analytics_report(uuid, date, date, text[])'::regprocedure),
  'the analytics RPC has an empty search path'
);
select ok(
  not has_function_privilege('anon', 'public.get_analytics_report(uuid, date, date, text[])', 'execute'),
  'anonymous users cannot execute analytics'
);
select ok(
  has_function_privilege('authenticated', 'public.get_analytics_report(uuid, date, date, text[])', 'execute'),
  'household members can execute analytics'
);

set local role postgres;

insert into public.households (id, name, ledger_started_on)
values
  ('00000000-0000-0000-0000-000000000710', 'Analytics household', '2026-07-28'),
  ('00000000-0000-0000-0000-000000000720', 'Analytics outsider household', '2026-07-28');

insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
values
  ('00000000-0000-0000-0000-000000000711', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'analytics-member@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb),
  ('00000000-0000-0000-0000-000000000721', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'analytics-outsider@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb);

insert into public.household_members (id, household_id, user_id, role)
values
  ('00000000-0000-0000-0000-000000000712', '00000000-0000-0000-0000-000000000710', '00000000-0000-0000-0000-000000000711', 'owner'),
  ('00000000-0000-0000-0000-000000000722', '00000000-0000-0000-0000-000000000720', '00000000-0000-0000-0000-000000000721', 'owner');

insert into public.shifts (id, household_id, work_date, status, created_by)
values
  ('00000000-0000-0000-0000-000000000731', '00000000-0000-0000-0000-000000000710', '2026-07-30', 'draft', '00000000-0000-0000-0000-000000000711'),
  ('00000000-0000-0000-0000-000000000732', '00000000-0000-0000-0000-000000000710', '2026-08-02', 'draft', '00000000-0000-0000-0000-000000000711'),
  ('00000000-0000-0000-0000-000000000733', '00000000-0000-0000-0000-000000000710', '2026-08-04', 'draft', '00000000-0000-0000-0000-000000000711');

insert into public.work_segments (id, household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour)
values
  ('00000000-0000-0000-0000-000000000741', '00000000-0000-0000-0000-000000000710', '00000000-0000-0000-0000-000000000731', 960, 1020, 60, 'normal', 1000),
  ('00000000-0000-0000-0000-000000000742', '00000000-0000-0000-0000-000000000710', '00000000-0000-0000-0000-000000000732', 960, 1020, 60, 'normal', 1000),
  ('00000000-0000-0000-0000-000000000743', '00000000-0000-0000-0000-000000000710', '00000000-0000-0000-0000-000000000732', 1020, 1080, 60, 'supervisor', 1200),
  ('00000000-0000-0000-0000-000000000744', '00000000-0000-0000-0000-000000000710', '00000000-0000-0000-0000-000000000733', 960, 1080, 120, 'supervisor', 1200);

insert into public.shift_tips (id, household_id, shift_id, due_back_cents, cash_cents)
values
  ('00000000-0000-0000-0000-000000000751', '00000000-0000-0000-0000-000000000710', '00000000-0000-0000-0000-000000000731', 100, 200),
  ('00000000-0000-0000-0000-000000000752', '00000000-0000-0000-0000-000000000710', '00000000-0000-0000-0000-000000000732', 200, 300),
  ('00000000-0000-0000-0000-000000000753', '00000000-0000-0000-0000-000000000710', '00000000-0000-0000-0000-000000000733', 0, 600);

insert into public.shift_deductions (id, household_id, shift_id, amount_cents, reason)
values ('00000000-0000-0000-0000-000000000761', '00000000-0000-0000-0000-000000000710', '00000000-0000-0000-0000-000000000732', 100, 'meal');

update public.shifts set status = 'active' where household_id = '00000000-0000-0000-0000-000000000710';

insert into public.ledger_transactions (id, household_id, kind, effective_on, signed_amount_cents, created_by, reason)
values
  ('00000000-0000-0000-0000-000000000771', '00000000-0000-0000-0000-000000000710', 'opening', '2026-07-28', 1000, '00000000-0000-0000-0000-000000000711', 'opening'),
  ('00000000-0000-0000-0000-000000000772', '00000000-0000-0000-0000-000000000710', 'accrual', '2026-07-30', 100, '00000000-0000-0000-0000-000000000711', 'shift accrual'),
  ('00000000-0000-0000-0000-000000000773', '00000000-0000-0000-0000-000000000710', 'accrual', '2026-08-02', 200, '00000000-0000-0000-0000-000000000711', 'shift accrual'),
  ('00000000-0000-0000-0000-000000000774', '00000000-0000-0000-0000-000000000710', 'payout', '2026-08-03', -150, '00000000-0000-0000-0000-000000000711', 'banked'),
  ('00000000-0000-0000-0000-000000000775', '00000000-0000-0000-0000-000000000710', 'adjustment', '2026-08-04', -50, '00000000-0000-0000-0000-000000000711', 'credit'),
  ('00000000-0000-0000-0000-000000000776', '00000000-0000-0000-0000-000000000710', 'legacy_settlement', '2026-08-04', -99, '00000000-0000-0000-0000-000000000711', 'legacy excluded');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000711', true);

select is(
  (public.get_analytics_report('00000000-0000-0000-0000-000000000710', '2026-07-01', '2026-08-31', array[]::text[]) -> 'summary' ->> 'netRecordedEarningsCents')::bigint,
  6900::bigint,
  'the same analytics snapshot includes the coordinated period summary'
);
select is(
  public.get_analytics_report('00000000-0000-0000-0000-000000000710', '2026-07-01', '2026-08-31', array[]::text[]) -> 'contributingShifts',
  '[{"id":"00000000-0000-0000-0000-000000000731","workDate":"2026-07-30","roleKind":"normal","selectedMinutes":60,"grossWageCents":1000,"deductionCents":0,"dueBackCents":100,"cashCents":200,"totalTipCents":300,"netRecordedEarningsCents":1300},{"id":"00000000-0000-0000-0000-000000000732","workDate":"2026-08-02","roleKind":"split","selectedMinutes":120,"grossWageCents":2200,"deductionCents":100,"dueBackCents":200,"cashCents":300,"totalTipCents":500,"netRecordedEarningsCents":2600},{"id":"00000000-0000-0000-0000-000000000733","workDate":"2026-08-04","roleKind":"supervisor","selectedMinutes":120,"grossWageCents":2400,"deductionCents":0,"dueBackCents":0,"cashCents":600,"totalTipCents":600,"netRecordedEarningsCents":3000}]'::jsonb,
  'the analytics snapshot carries deterministic canonical contributors'
);
select is(
  (
    with snapshot as (
      select public.get_analytics_report('00000000-0000-0000-0000-000000000710', '2026-07-01', '2026-08-31', array[]::text[]) as value
    )
    select jsonb_build_object(
      'selectedMinutes', coalesce(sum((contributor ->> 'selectedMinutes')::bigint), 0),
      'grossWageCents', coalesce(sum((contributor ->> 'grossWageCents')::bigint), 0),
      'deductionCents', coalesce(sum((contributor ->> 'deductionCents')::bigint), 0),
      'dueBackCents', coalesce(sum((contributor ->> 'dueBackCents')::bigint), 0),
      'cashCents', coalesce(sum((contributor ->> 'cashCents')::bigint), 0),
      'totalTipCents', coalesce(sum((contributor ->> 'totalTipCents')::bigint), 0),
      'netRecordedEarningsCents', coalesce(sum((contributor ->> 'netRecordedEarningsCents')::bigint), 0)
    )
    from snapshot, jsonb_array_elements(snapshot.value -> 'contributingShifts') as contributor
  ),
  '{"selectedMinutes":300,"grossWageCents":5600,"deductionCents":100,"dueBackCents":300,"cashCents":1100,"totalTipCents":1400,"netRecordedEarningsCents":6900}'::jsonb,
  'canonical contributor totals reconcile to the coordinated report summary'
);
select is(
  public.get_analytics_report('00000000-0000-0000-0000-000000000710', '2026-07-01', '2026-08-31', array[]::text[]) -> 'monthlyEarnings',
  '[{"month":"2026-07","grossWageCents":1000,"dueBackCents":100,"cashCents":200},{"month":"2026-08","grossWageCents":4600,"dueBackCents":200,"cashCents":900}]'::jsonb,
  'monthly series uses complete active reporting data rather than a rolling window'
);
select is(
  public.get_analytics_report('00000000-0000-0000-0000-000000000710', '2026-07-01', '2026-08-31', array[]::text[]) -> 'hoursByRole',
  '[{"role":"normal","minutes":120},{"role":"supervisor","minutes":180}]'::jsonb,
  'role hours keep exact persisted minute totals'
);
select is(
  public.get_analytics_report('00000000-0000-0000-0000-000000000710', '2026-07-01', '2026-08-31', array[]::text[]) -> 'cumulativeEarnings',
  '[{"date":"2026-07-30","netRecordedEarningsCents":1300},{"date":"2026-08-02","netRecordedEarningsCents":3900},{"date":"2026-08-04","netRecordedEarningsCents":6900}]'::jsonb,
  'cumulative earnings are ordered by plain work date and retain the running total'
);
select is(
  public.get_analytics_report('00000000-0000-0000-0000-000000000710', '2026-07-01', '2026-08-31', array[]::text[]) -> 'bestDays',
  '[{"weekday":2,"averageEarningsCents":3000,"tipsPerHourCents":300},{"weekday":4,"averageEarningsCents":1300,"tipsPerHourCents":300},{"weekday":7,"averageEarningsCents":2600,"tipsPerHourCents":250}]'::jsonb,
  'weekday values use ISO weekdays, exact averages, and aggregate tips per hour'
);
select is(
  public.get_analytics_report('00000000-0000-0000-0000-000000000710', '2026-07-30', '2026-08-04', array[]::text[]) -> 'payoutStatus',
  '[{"date":"2026-07-30","accruedCents":100,"paidCents":0,"creditCents":0,"balanceCents":1100},{"date":"2026-08-02","accruedCents":200,"paidCents":0,"creditCents":0,"balanceCents":1300},{"date":"2026-08-03","accruedCents":0,"paidCents":150,"creditCents":0,"balanceCents":1150},{"date":"2026-08-04","accruedCents":0,"paidCents":0,"creditCents":50,"balanceCents":1100}]'::jsonb,
  'payout status includes accrued due-back, payouts, credits, and a true running balance'
);
select is(
  public.get_analytics_report('00000000-0000-0000-0000-000000000710', '2026-07-01', '2026-08-31', array['normal']) -> 'monthlyEarnings',
  '[{"month":"2026-07","grossWageCents":1000,"dueBackCents":100,"cashCents":200},{"month":"2026-08","grossWageCents":1000,"dueBackCents":100,"cashCents":150}]'::jsonb,
  'the requested role gets only its conservative server-side split allocation'
);
select is(
  public.get_analytics_report('00000000-0000-0000-0000-000000000710', '2026-07-01', '2026-08-31', array['normal']) -> 'contributingShifts',
  '[{"id":"00000000-0000-0000-0000-000000000731","workDate":"2026-07-30","roleKind":"normal","selectedMinutes":60,"grossWageCents":1000,"deductionCents":0,"dueBackCents":100,"cashCents":200,"totalTipCents":300,"netRecordedEarningsCents":1300},{"id":"00000000-0000-0000-0000-000000000732","workDate":"2026-08-02","roleKind":"split","selectedMinutes":60,"grossWageCents":1000,"deductionCents":50,"dueBackCents":100,"cashCents":150,"totalTipCents":250,"netRecordedEarningsCents":1200}]'::jsonb,
  'role-filtered contributors retain the exact canonical split allocation'
);
select is(
  public.get_analytics_report('00000000-0000-0000-0000-000000000710', '2026-07-01', '2026-08-31', array['normal']) -> 'cumulativeEarnings',
  '[{"date":"2026-07-30","netRecordedEarningsCents":1300},{"date":"2026-08-02","netRecordedEarningsCents":2500}]'::jsonb,
  'role-filtered cumulative series contains no supervisor-derived earnings'
);
select is(
  public.get_analytics_report('00000000-0000-0000-0000-000000000710', '2026-09-01', '2026-09-30', array[]::text[]) - 'summary',
  '{"monthlyEarnings":[],"hoursByRole":[{"role":"normal","minutes":0},{"role":"supervisor","minutes":0}],"cumulativeEarnings":[],"bestDays":[],"payoutStatus":[],"contributingShifts":[],"firstActiveWorkDate":"2026-07-30"}'::jsonb,
  'an empty period returns zero role hours and no invented chart points'
);

set local role postgres;

insert into public.shifts (id, household_id, work_date, status, created_by)
values
  ('00000000-0000-0000-0000-000000000734', '00000000-0000-0000-0000-000000000710', '2026-08-06', 'draft', '00000000-0000-0000-0000-000000000711'),
  ('00000000-0000-0000-0000-000000000735', '00000000-0000-0000-0000-000000000710', '2026-08-07', 'draft', '00000000-0000-0000-0000-000000000711');

insert into public.work_segments (id, household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour)
values
  ('00000000-0000-0000-0000-000000000745', '00000000-0000-0000-0000-000000000710', '00000000-0000-0000-0000-000000000734', 960, 1020, 60, 'normal', 9007199254740991),
  ('00000000-0000-0000-0000-000000000746', '00000000-0000-0000-0000-000000000710', '00000000-0000-0000-0000-000000000735', 960, 1020, 60, 'normal', 9007199254740991);

update public.shifts
set status = 'active'
where id in ('00000000-0000-0000-0000-000000000734', '00000000-0000-0000-0000-000000000735');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000711', true);

select is(
  (public.get_analytics_report('00000000-0000-0000-0000-000000000710', '2026-08-06', '2026-08-06', array[]::text[]) -> 'contributingShifts' -> 0 ->> 'grossWageCents')::bigint,
  9007199254740991::bigint,
  'a safe-boundary contributor round-trips as an exact JSON integer'
);
select throws_ok(
  $$select public.get_analytics_report('00000000-0000-0000-0000-000000000710', '2026-08-06', '2026-08-07', array[]::text[])$$,
  '22023',
  'analytics report values exceed the safe integer range',
  'an unsafe aggregate is rejected before analytics JSON construction'
);

set local role postgres;
create function pg_temp.analytics_error(p_household_id uuid)
returns jsonb
language plpgsql
as $$
begin
  perform public.get_analytics_report(p_household_id, '2026-07-01', '2026-08-31', array[]::text[]);
  return null;
exception when others then
  return jsonb_build_object('sqlstate', sqlstate, 'message', sqlerrm);
end;
$$;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000721', true);
select is(
  pg_temp.analytics_error('00000000-0000-0000-0000-000000000710'),
  pg_temp.analytics_error('00000000-0000-0000-0000-000000000799'),
  'foreign and absent households have indistinguishable analytics errors'
);
select is(
  pg_temp.analytics_error('00000000-0000-0000-0000-000000000799'),
  '{"message":"analytics report is unavailable","sqlstate":"42501"}'::jsonb,
  'unauthorized analytics errors disclose no household existence'
);
select throws_ok(
  $$select public.get_analytics_report('00000000-0000-0000-0000-000000000710', '2026-08-02', '2026-08-01', array[]::text[])$$,
  '22023',
  'analytics report query is invalid',
  'the RPC rejects inverted plain-date ranges'
);

select * from finish();
rollback;
