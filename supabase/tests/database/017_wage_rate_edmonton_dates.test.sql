begin;
select plan(26);

select matches(pg_get_functiondef('public.create_wage_rate(jsonb)'::regprocedure),
  'v_effective_from <= public.edmonton_local_time\(now\(\)\)::date',
  'future wage rates use the Alberta calendar date');
select matches(pg_get_functiondef('public.initialize_wage_rates(jsonb)'::regprocedure),
  'v_effective_from > public.edmonton_local_time\(now\(\)\)::date',
  'initial wage rates use the Alberta calendar date');

-- Freeze only the clock in the real RPC bodies; the timezone helper is unchanged.
do $$
begin
  execute replace(pg_get_functiondef('public.create_wage_rate(jsonb)'::regprocedure),
    'now()', 'current_setting(''test.wage_now'')::timestamptz');
  execute replace(pg_get_functiondef('public.initialize_wage_rates(jsonb)'::regprocedure),
    'now()', 'current_setting(''test.wage_now'')::timestamptz');
end;
$$;

create function pg_temp.check_wage_dates() returns setof text
language plpgsql as $$
declare
  sample record;
  household uuid;
  command jsonb;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
  for sample in select * from (values
    ('2026-02-01T06:30:00Z', date '2026-01-31'),
    ('2026-11-01T05:59:59Z', date '2026-10-31'),
    ('2026-11-01T07:59:59Z', date '2026-11-01'),
    ('2026-11-01T08:00:00Z', date '2026-11-01'),
    ('2026-11-02T05:59:59Z', date '2026-11-01'),
    ('2026-11-02T06:00:00Z', date '2026-11-02')
  ) as samples(instant, today)
  loop
    perform set_config('test.wage_now', sample.instant, true);
    household := gen_random_uuid();
    insert into public.households (id, name) values (household, 'Synthetic wage-date household');
    insert into public.household_members (household_id, user_id, role)
    values (household, '00000000-0000-0000-0000-000000000002', 'editor');
    command := jsonb_build_object('householdId', household, 'role', 'normal',
      'rateCentsPerHour', 1000, 'effectiveTo', null, 'idempotencyKey', gen_random_uuid(),
      'effectiveFrom', sample.today);
    return next throws_ok(format('select public.create_wage_rate(%L::jsonb)', command),
      '22023', 'effectiveFrom must be in the future', sample.instant || ': ordinary rates reject today');
    command := command || jsonb_build_object('effectiveFrom', sample.today + 1);
    return next lives_ok(format('select public.create_wage_rate(%L::jsonb)', command),
      sample.instant || ': ordinary rates accept tomorrow');

    household := gen_random_uuid();
    insert into public.households (id, name) values (household, 'Synthetic initial-date household');
    insert into public.household_members (household_id, user_id, role)
    values (household, '00000000-0000-0000-0000-000000000002', 'editor');
    command := jsonb_build_object('householdId', household,
      'normalRateCentsPerHour', 1000, 'supervisorRateCentsPerHour', 1200,
      'idempotencyKey', gen_random_uuid(), 'effectiveFrom', sample.today + 1);
    return next throws_ok(format('select public.initialize_wage_rates(%L::jsonb)', command),
      '22023', 'initial effectiveFrom cannot be in the future', sample.instant || ': initial rates reject tomorrow');
    command := command || jsonb_build_object('effectiveFrom', sample.today);
    return next lives_ok(format('select public.initialize_wage_rates(%L::jsonb)', command),
      sample.instant || ': initial rates accept today');
  end loop;
end;
$$;

select * from pg_temp.check_wage_dates();
select * from finish();
rollback;
