begin;

select plan(48);

select has_function(
  'public',
  'get_home_report',
  array['uuid', 'date', 'date', 'text[]'],
  'the one-call household reporting RPC exists'
);
select ok(
  (select prosecdef from pg_proc where oid = 'public.get_home_report(uuid, date, date, text[])'::regprocedure),
  'the reporting RPC is security definer'
);
select ok(
  (select proconfig @> array['search_path=""']::text[] from pg_proc where oid = 'public.get_home_report(uuid, date, date, text[])'::regprocedure),
  'the reporting RPC has an empty search path'
);
select ok(
  not has_function_privilege('anon', 'public.get_home_report(uuid, date, date, text[])', 'execute'),
  'anonymous users cannot execute the reporting RPC'
);
select ok(
  has_function_privilege('authenticated', 'public.get_home_report(uuid, date, date, text[])', 'execute'),
  'authenticated users can execute the reporting RPC'
);

set local role postgres;

create function pg_temp.report_error(
  p_household_id uuid,
  p_start_date date default '2026-08-01',
  p_end_date date default '2026-08-31',
  p_roles text[] default array[]::text[]
)
returns jsonb
language plpgsql
as $$
begin
  perform public.get_home_report(p_household_id, p_start_date, p_end_date, p_roles);
  return null;
exception when others then
  return jsonb_build_object('sqlstate', sqlstate, 'message', sqlerrm);
end;
$$;

insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
values ('00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'report-outsider@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb);
insert into public.households (id, name)
values ('00000000-0000-0000-0000-000000000200', 'Reporting outsider household');
insert into public.household_members (id, household_id, user_id, role)
values ('00000000-0000-0000-0000-000000000201', '00000000-0000-0000-0000-000000000200', '00000000-0000-0000-0000-000000000003', 'owner');

update public.households
set ledger_started_on = '2026-08-01'
where id = '00000000-0000-0000-0000-000000000100';

insert into public.shifts (id, household_id, work_date, status, created_by)
values
  ('00000000-0000-0000-0000-000000000210', '00000000-0000-0000-0000-000000000100', '2026-08-01', 'draft', '00000000-0000-0000-0000-000000000002'),
  ('00000000-0000-0000-0000-000000000211', '00000000-0000-0000-0000-000000000100', '2026-08-02', 'draft', '00000000-0000-0000-0000-000000000002'),
  ('00000000-0000-0000-0000-000000000212', '00000000-0000-0000-0000-000000000100', '2026-08-03', 'draft', '00000000-0000-0000-0000-000000000002'),
  ('00000000-0000-0000-0000-000000000213', '00000000-0000-0000-0000-000000000100', '2026-08-04', 'draft', '00000000-0000-0000-0000-000000000002');

insert into public.work_segments (id, household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour)
values
  ('00000000-0000-0000-0000-000000000310', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000210', 1020, 1080, 60, 'normal', 1000),
  ('00000000-0000-0000-0000-000000000311', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000211', 1020, 1080, 60, 'normal', 1000),
  ('00000000-0000-0000-0000-000000000312', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000211', 1080, 1140, 60, 'supervisor', 1200),
  ('00000000-0000-0000-0000-000000000313', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000212', 1020, 1140, 120, 'supervisor', 1200),
  ('00000000-0000-0000-0000-000000000314', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000213', 1020, 1080, 60, 'normal', 1000);

insert into public.shift_tips (id, household_id, shift_id, due_back_cents, cash_cents)
values
  ('00000000-0000-0000-0000-000000000410', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000210', 1000, 500),
  ('00000000-0000-0000-0000-000000000411', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000211', 1200, 600),
  ('00000000-0000-0000-0000-000000000412', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000212', 0, 1000),
  ('00000000-0000-0000-0000-000000000413', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000213', 999999, 999999);

insert into public.shift_deductions (id, household_id, shift_id, amount_cents, reason)
values
  ('00000000-0000-0000-0000-000000000510', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000210', 200, 'uniform'),
  ('00000000-0000-0000-0000-000000000511', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000211', 300, 'meal'),
  ('00000000-0000-0000-0000-000000000512', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000213', 999999, 'deleted test data');

update public.shifts set status = 'active' where id in (
  '00000000-0000-0000-0000-000000000210',
  '00000000-0000-0000-0000-000000000211',
  '00000000-0000-0000-0000-000000000212'
);
update public.shifts
set status = 'deleted', deleted_at = now(), deleted_by = '00000000-0000-0000-0000-000000000002', delete_reason = 'report exclusion fixture'
where id = '00000000-0000-0000-0000-000000000213';

insert into public.ledger_transactions (id, household_id, kind, effective_on, signed_amount_cents, created_by)
values
  ('00000000-0000-0000-0000-000000000610', '00000000-0000-0000-0000-000000000100', 'opening', '2026-08-01', 5000, '00000000-0000-0000-0000-000000000002'),
  ('00000000-0000-0000-0000-000000000611', '00000000-0000-0000-0000-000000000100', 'accrual', '2026-07-31', 9000, '00000000-0000-0000-0000-000000000002'),
  ('00000000-0000-0000-0000-000000000612', '00000000-0000-0000-0000-000000000100', 'accrual', '2026-08-02', 3000, '00000000-0000-0000-0000-000000000002'),
  ('00000000-0000-0000-0000-000000000613', '00000000-0000-0000-0000-000000000100', 'payout', '2026-08-04', -4000, '00000000-0000-0000-0000-000000000002'),
  ('00000000-0000-0000-0000-000000000614', '00000000-0000-0000-0000-000000000100', 'legacy_settlement', '2026-08-05', 7000, '00000000-0000-0000-0000-000000000002');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array[]::text[]) ->> 'grossWageCents')::bigint,
  5600::bigint,
  'the report sums persisted active gross wages exactly and excludes the deleted shift'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array[]::text[]) ->> 'netWageCents')::bigint,
  5100::bigint,
  'the report keeps deductions and net wages server authoritative'
);
select ok(
  public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array[]::text[]) ?& array['durationMinutes', 'normalMinutes', 'supervisorMinutes', 'grossWageCents', 'deductionCents', 'netWageCents', 'dueBackCents', 'cashCents', 'totalTipCents', 'grossEarningsCents', 'netRecordedEarningsCents', 'shiftCount', 'tipsPerHourCents', 'grossPerHourCents', 'outstandingBalanceCents', 'recentShift', 'rollingEarnings'],
  'the summary uses the exact documented metric names'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array[]::text[]) ->> 'durationMinutes')::bigint,
  300::bigint,
  'the report totals active shift minutes'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array[]::text[]) ->> 'normalMinutes')::bigint,
  120::bigint,
  'split shifts allocate their normal minutes to normal reporting'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array[]::text[]) ->> 'supervisorMinutes')::bigint,
  180::bigint,
  'split shifts allocate their supervisor minutes to supervisor reporting'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array[]::text[]) ->> 'totalTipCents')::bigint,
  4300::bigint,
  'due-back and cash tips are summed without browser arithmetic'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array[]::text[]) ->> 'shiftCount')::integer,
  3,
  'only active shifts in the selected date range count'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array[]::text[]) ->> 'tipsPerHourCents')::bigint,
  860::bigint,
  'tips per hour is rounded as integer cents from the total selected minutes'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array[]::text[]) ->> 'grossPerHourCents')::bigint,
  1980::bigint,
  'gross earnings per hour is rounded as integer cents from the total selected minutes'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array[]::text[]) ->> 'outstandingBalanceCents')::bigint,
  4000::bigint,
  'the report uses the live-ledger cutoff and excludes pre-live and legacy ledger entries'
);
select is(
  public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array[]::text[]) -> 'recentShift' ->> 'id',
  '00000000-0000-0000-0000-000000000212',
  'the report returns the most recent actual active shift'
);
select is(
  public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array[]::text[]) -> 'rollingEarnings',
  '[{"date":"2026-08-01","netRecordedEarningsCents":2300},{"date":"2026-08-02","netRecordedEarningsCents":3700},{"date":"2026-08-03","netRecordedEarningsCents":3400}]'::jsonb,
  'the compact rolling series contains only actual active daily values in chronological order'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['normal']) ->> 'grossWageCents')::bigint,
  2000::bigint,
  'a normal-role filter allocates the normal share of a split shift exactly on the server'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['normal']) ->> 'dueBackCents')::bigint,
  1600::bigint,
  'a normal-role filter allocates split-shift due-back tips by selected minutes'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['normal']) ->> 'supervisorMinutes')::bigint,
  0::bigint,
  'a normal-role filter does not leak supervisor minutes into the role summary'
);
select is(
  public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-09-01', '2026-09-30', array[]::text[]) ->> 'tipsPerHourCents',
  null,
  'zero-minute reports return a null tips-per-hour ratio'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-09-01', '2026-09-30', array[]::text[]) ->> 'shiftCount')::integer,
  0,
  'an empty date range has zero shifts rather than synthetic entries'
);
select is(
  public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-09-01', '2026-09-30', array[]::text[]) -> 'recentShift',
  'null'::jsonb,
  'an empty date range has no fabricated recent shift'
);
select is(
  public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-09-01', '2026-09-30', array[]::text[]) -> 'rollingEarnings',
  '[]'::jsonb,
  'an empty date range has no fabricated chart series'
);
select is(
  (select count(*) from public.shifts where household_id = '00000000-0000-0000-0000-000000000200'),
  0::bigint,
  'raw RLS does not reveal another household through the reporting test role'
);
select is(
  pg_temp.report_error('00000000-0000-0000-0000-000000000200'),
  pg_temp.report_error('00000000-0000-0000-0000-000000000999'),
  'a foreign household and an absent household have indistinguishable report errors'
);
select is(
  pg_temp.report_error('00000000-0000-0000-0000-000000000999'),
  '{"message":"home report is unavailable","sqlstate":"42501"}'::jsonb,
  'an unavailable household has one generic report error'
);
select throws_ok(
  $$select public.get_home_report('00000000-0000-0000-0000-000000000200', '2026-08-01', '2026-08-31', array[]::text[])$$,
  '42501',
  'home report is unavailable',
  'a household member cannot read another household report'
);

set local role postgres;

-- The following fixture is deliberately one cent on an even split.  Independent
-- half-up rounding gives both roles a cent, so it catches a non-conserving
-- partition.  The report contract assigns half-up ties to normal and gives
-- supervisor the exact whole-shift remainder.
insert into public.shifts (id, household_id, work_date, status, created_by)
values ('00000000-0000-0000-0000-000000000214', '00000000-0000-0000-0000-000000000100', '2026-08-05', 'draft', '00000000-0000-0000-0000-000000000002');
insert into public.work_segments (id, household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour)
values
  ('00000000-0000-0000-0000-000000000315', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000214', 600, 660, 60, 'normal', 1000),
  ('00000000-0000-0000-0000-000000000316', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000214', 660, 720, 60, 'supervisor', 1200);
insert into public.shift_tips (id, household_id, shift_id, due_back_cents, cash_cents)
values ('00000000-0000-0000-0000-000000000414', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000214', 1, 1);
insert into public.shift_deductions (id, household_id, shift_id, amount_cents, reason)
values ('00000000-0000-0000-0000-000000000513', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000214', 1, 'one-cent split fixture');
update public.shifts set status = 'active' where id = '00000000-0000-0000-0000-000000000214';

select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['normal']) ->> 'dueBackCents')::bigint,
  1::bigint,
  'an even split assigns the half-up due-back tie to normal first'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['supervisor']) ->> 'dueBackCents')::bigint,
  0::bigint,
  'supervisor receives the exact due-back remainder after the normal tie allocation'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['normal']) ->> 'dueBackCents')::bigint
    + (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['supervisor']) ->> 'dueBackCents')::bigint,
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array[]::text[]) ->> 'dueBackCents')::bigint,
  'normal plus supervisor due-back conserves a one-cent split shift'
);
select is(
  public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['normal', 'supervisor']),
  public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array[]::text[]),
  'selecting both roles returns the unfiltered whole shift exactly'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['normal']) ->> 'grossWageCents')::bigint
    + (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['supervisor']) ->> 'grossWageCents')::bigint,
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array[]::text[]) ->> 'grossWageCents')::bigint,
  'normal plus supervisor gross wages conserve the whole split shift'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['normal']) ->> 'cashCents')::bigint
    + (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['supervisor']) ->> 'cashCents')::bigint,
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array[]::text[]) ->> 'cashCents')::bigint,
  'normal plus supervisor cash conserves a one-cent split shift'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['normal']) ->> 'deductionCents')::bigint
    + (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['supervisor']) ->> 'deductionCents')::bigint,
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array[]::text[]) ->> 'deductionCents')::bigint,
  'normal plus supervisor deductions conserve a one-cent split shift'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['normal']) ->> 'totalTipCents')::bigint
    + (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['supervisor']) ->> 'totalTipCents')::bigint,
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array[]::text[]) ->> 'totalTipCents')::bigint,
  'normal plus supervisor total tips conserve the whole split shift'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['normal']) ->> 'netWageCents')::bigint
    + (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['supervisor']) ->> 'netWageCents')::bigint,
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array[]::text[]) ->> 'netWageCents')::bigint,
  'normal plus supervisor net wages conserve the whole split shift'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['normal']) ->> 'grossEarningsCents')::bigint
    + (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['supervisor']) ->> 'grossEarningsCents')::bigint,
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array[]::text[]) ->> 'grossEarningsCents')::bigint,
  'normal plus supervisor gross earnings conserve the whole split shift'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['normal']) ->> 'netRecordedEarningsCents')::bigint
    + (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['supervisor']) ->> 'netRecordedEarningsCents')::bigint,
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array[]::text[]) ->> 'netRecordedEarningsCents')::bigint,
  'normal plus supervisor net recorded earnings conserve the whole split shift'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['normal']) ->> 'durationMinutes')::bigint
    + (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['supervisor']) ->> 'durationMinutes')::bigint,
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array[]::text[]) ->> 'durationMinutes')::bigint,
  'normal plus supervisor minutes conserve the whole split shift'
);
select is(
  jsonb_build_array(
    public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array[]::text[]) -> 'shiftCount',
    public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['normal']) -> 'shiftCount',
    public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-05', '2026-08-05', array['supervisor']) -> 'shiftCount'
  ),
  '[1,1,1]'::jsonb,
  'shift count remains an inclusion count and is intentionally nonadditive across split-role filters'
);

-- An asymmetric 1:2 split checks that residual cents flow to supervisor after
-- normal's weighted half-up allocation instead of using a second independent
-- rounding calculation.
insert into public.shifts (id, household_id, work_date, status, created_by)
values ('00000000-0000-0000-0000-000000000215', '00000000-0000-0000-0000-000000000100', '2026-08-06', 'draft', '00000000-0000-0000-0000-000000000002');
insert into public.work_segments (id, household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour)
values
  ('00000000-0000-0000-0000-000000000317', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000215', 600, 620, 20, 'normal', 100),
  ('00000000-0000-0000-0000-000000000318', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000215', 620, 660, 40, 'supervisor', 100);
insert into public.shift_tips (id, household_id, shift_id, due_back_cents, cash_cents)
values ('00000000-0000-0000-0000-000000000415', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000215', 1, 1);
insert into public.shift_deductions (id, household_id, shift_id, amount_cents, reason)
values ('00000000-0000-0000-0000-000000000514', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000215', 1, 'asymmetric split fixture');
update public.shifts set status = 'active' where id = '00000000-0000-0000-0000-000000000215';

select is(
  jsonb_build_array(
    public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-06', '2026-08-06', array['normal']) -> 'grossWageCents',
    public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-06', '2026-08-06', array['supervisor']) -> 'grossWageCents'
  ),
  '[33,67]'::jsonb,
  'asymmetric wage shares use the normal weighted allocation and supervisor residual'
);
select is(
  jsonb_build_array(
    public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-06', '2026-08-06', array['normal']) -> 'dueBackCents',
    public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-06', '2026-08-06', array['supervisor']) -> 'dueBackCents',
    public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-06', '2026-08-06', array['normal']) -> 'deductionCents',
    public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-06', '2026-08-06', array['supervisor']) -> 'deductionCents'
  ),
  '[0,1,0,1]'::jsonb,
  'asymmetric minute-weighted one-cent values use normal first and supervisor residuals'
);
select is(
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-06', '2026-08-06', array['normal']) ->> 'netRecordedEarningsCents')::bigint
    + (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-06', '2026-08-06', array['supervisor']) ->> 'netRecordedEarningsCents')::bigint,
  (public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-06', '2026-08-06', array[]::text[]) ->> 'netRecordedEarningsCents')::bigint,
  'asymmetric residual allocation conserves net recorded earnings'
);

-- The persisted due-back amount is safe in both fixtures.  The first produces
-- an unsafe hourly ratio from one minute, while the second is the maximum
-- ratio that can round-trip through JavaScript exactly.
insert into public.shifts (id, household_id, work_date, status, created_by)
values
  ('00000000-0000-0000-0000-000000000216', '00000000-0000-0000-0000-000000000100', '2026-08-07', 'draft', '00000000-0000-0000-0000-000000000002'),
  ('00000000-0000-0000-0000-000000000217', '00000000-0000-0000-0000-000000000100', '2026-08-08', 'draft', '00000000-0000-0000-0000-000000000002');
insert into public.work_segments (id, household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour)
values
  ('00000000-0000-0000-0000-000000000319', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000216', 600, 601, 1, 'normal', 1),
  ('00000000-0000-0000-0000-000000000320', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000217', 600, 601, 1, 'normal', 1);
insert into public.shift_tips (id, household_id, shift_id, due_back_cents, cash_cents)
values
  ('00000000-0000-0000-0000-000000000416', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000216', 150119987579017, 0),
  ('00000000-0000-0000-0000-000000000417', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000217', 150119987579016, 0);
update public.shifts set status = 'active' where id in ('00000000-0000-0000-0000-000000000216', '00000000-0000-0000-0000-000000000217');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select throws_ok(
  $$select public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-07', '2026-08-07', array[]::text[])$$,
  '22023',
  'home report ratios exceed the safe integer range',
  'a safe persisted total with an unsafe one-minute hourly ratio is rejected deterministically'
);
select is(
  (select count(*) from public.shifts where id = '00000000-0000-0000-0000-000000000216'),
  1::bigint,
  'a rejected read-only report leaves the source shift untouched'
);
select is(
  jsonb_build_array(
    public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-08', '2026-08-08', array[]::text[]) -> 'tipsPerHourCents',
    public.get_home_report('00000000-0000-0000-0000-000000000100', '2026-08-08', '2026-08-08', array[]::text[]) -> 'grossPerHourCents'
  ),
  '[9007199254740960,9007199254740960]'::jsonb,
  'the maximum safe one-minute ratios remain exact JSON-safe integers'
);

select * from finish();
rollback;
