begin;

select plan(14);

select has_function('public', 'initialize_wage_rates', array['jsonb'], 'the one-time initial wage-rate RPC exists');
select ok((select prosecdef from pg_proc where oid = 'public.initialize_wage_rates(jsonb)'::regprocedure), 'initial wage-rate setup is security definer');
select ok((select proconfig @> array['search_path=""']::text[] from pg_proc where oid = 'public.initialize_wage_rates(jsonb)'::regprocedure), 'initial wage-rate setup uses an empty search path');
select ok(not has_function_privilege('anon', 'public.initialize_wage_rates(jsonb)', 'execute'), 'anonymous callers cannot initialize wage rates');
select ok(not has_function_privilege('authenticated', 'public.initialize_wage_rates(jsonb)', 'execute'), 'the browser cannot initialize wage rates; provisioning runs it as the person');

set local role postgres;
insert into public.households (id, name)
values ('00000000-0000-0000-0000-000000000300', 'Initial-rate test household');
insert into public.household_members (id, household_id, user_id, role)
values ('00000000-0000-0000-0000-000000000301', '00000000-0000-0000-0000-000000000300', '00000000-0000-0000-0000-000000000002', 'editor');
insert into public.shifts (id, household_id, work_date, status, created_by)
values ('00000000-0000-0000-0000-000000000302', '00000000-0000-0000-0000-000000000300', '2025-07-28', 'draft', '00000000-0000-0000-0000-000000000002');
insert into public.work_segments (
  id, household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour
)
values
  ('00000000-0000-0000-0000-000000000303', '00000000-0000-0000-0000-000000000300', '00000000-0000-0000-0000-000000000302', 960, 1020, 60, 'normal', 1000),
  ('00000000-0000-0000-0000-000000000304', '00000000-0000-0000-0000-000000000300', '00000000-0000-0000-0000-000000000302', 1020, 1080, 60, 'supervisor', 1200);
update public.shifts set status = 'active' where id = '00000000-0000-0000-0000-000000000302';

-- Provisioning runs it as the database owner with the person as auth.uid().
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select lives_ok(
  $$select public.initialize_wage_rates('{"householdId":"00000000-0000-0000-0000-000000000300","normalRateCentsPerHour":1000,"supervisorRateCentsPerHour":1200,"effectiveFrom":"2025-07-28","idempotencyKey":"00000000-0000-0000-0000-000000000305"}'::jsonb)$$,
  'an editor initializes matching historical rates atomically'
);
select is(
  (select count(*) from public.wage_rates where household_id = '00000000-0000-0000-0000-000000000300'),
  2::bigint,
  'initialization creates exactly two rates'
);
select is(
  (select string_agg(role || ':' || rate_cents_per_hour, ',' order by role) from public.wage_rates where household_id = '00000000-0000-0000-0000-000000000300'),
  'normal:1000,supervisor:1200',
  'initialization records both approved role rates'
);
select is(
  (select count(*) from public.audit_events where household_id = '00000000-0000-0000-0000-000000000300' and entity_type = 'wage_rate' and action = 'insert'),
  2::bigint,
  'initialization audits both inserted rates'
);
select lives_ok(
  $$select public.initialize_wage_rates('{"householdId":"00000000-0000-0000-0000-000000000300","normalRateCentsPerHour":1000,"supervisorRateCentsPerHour":1200,"effectiveFrom":"2025-07-28","idempotencyKey":"00000000-0000-0000-0000-000000000305"}'::jsonb)$$,
  'an exact idempotent replay returns the completed response'
);
select is(
  (select count(*) from public.wage_rates where household_id = '00000000-0000-0000-0000-000000000300'),
  2::bigint,
  'an idempotent replay does not duplicate rates'
);
select throws_ok(
  $$select public.initialize_wage_rates('{"householdId":"00000000-0000-0000-0000-000000000300","normalRateCentsPerHour":1000,"supervisorRateCentsPerHour":1200,"effectiveFrom":"2025-07-28","idempotencyKey":"00000000-0000-0000-0000-000000000306"}'::jsonb)$$,
  '23514',
  'wage rates are already initialized',
  'a different command cannot initialize the household twice'
);

set local role postgres;
insert into public.households (id, name)
values
  ('00000000-0000-0000-0000-000000000310', 'Mismatched-rate test household'),
  ('00000000-0000-0000-0000-000000000320', 'Late-baseline test household');
insert into public.household_members (id, household_id, user_id, role)
values
  ('00000000-0000-0000-0000-000000000311', '00000000-0000-0000-0000-000000000310', '00000000-0000-0000-0000-000000000002', 'editor'),
  ('00000000-0000-0000-0000-000000000321', '00000000-0000-0000-0000-000000000320', '00000000-0000-0000-0000-000000000002', 'editor');
insert into public.shifts (id, household_id, work_date, status, created_by)
values
  ('00000000-0000-0000-0000-000000000312', '00000000-0000-0000-0000-000000000310', '2025-07-28', 'draft', '00000000-0000-0000-0000-000000000002'),
  ('00000000-0000-0000-0000-000000000322', '00000000-0000-0000-0000-000000000320', '2025-07-28', 'draft', '00000000-0000-0000-0000-000000000002');
insert into public.work_segments (
  id, household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour
)
values
  ('00000000-0000-0000-0000-000000000313', '00000000-0000-0000-0000-000000000310', '00000000-0000-0000-0000-000000000312', 960, 1020, 60, 'normal', 1100),
  ('00000000-0000-0000-0000-000000000323', '00000000-0000-0000-0000-000000000320', '00000000-0000-0000-0000-000000000322', 960, 1020, 60, 'normal', 1000);
update public.shifts set status = 'active' where id in (
  '00000000-0000-0000-0000-000000000312',
  '00000000-0000-0000-0000-000000000322'
);

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok(
  $$select public.initialize_wage_rates('{"householdId":"00000000-0000-0000-0000-000000000310","normalRateCentsPerHour":1000,"supervisorRateCentsPerHour":1200,"effectiveFrom":"2025-07-28","idempotencyKey":"00000000-0000-0000-0000-000000000314"}'::jsonb)$$,
  '23514',
  'initial rates do not match active historical segment rates',
  'initialization rejects a baseline that conflicts with historical snapshots'
);
select throws_ok(
  $$select public.initialize_wage_rates('{"householdId":"00000000-0000-0000-0000-000000000320","normalRateCentsPerHour":1000,"supervisorRateCentsPerHour":1200,"effectiveFrom":"2025-07-29","idempotencyKey":"00000000-0000-0000-0000-000000000324"}'::jsonb)$$,
  '23514',
  'initial effectiveFrom must cover every active historical shift',
  'initialization rejects a baseline that leaves a historical rate gap'
);

select * from finish();
rollback;
