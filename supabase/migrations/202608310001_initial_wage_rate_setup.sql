-- A newly provisioned household needs one audited baseline for both roles
-- before save_shift can snapshot wages. Ordinary create_wage_rate commands
-- remain future-only; this RPC is a one-time initialization path that also
-- proves any imported historical segment rates match the requested baseline.

create function public.initialize_wage_rates(p_command jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_id uuid := auth.uid();
  v_household_id uuid;
  v_normal_rate_cents_per_hour bigint;
  v_supervisor_rate_cents_per_hour bigint;
  v_effective_from date;
  v_idempotency_key uuid;
  v_command_hash text;
  v_existing_response jsonb;
  v_earliest_work_date date;
  v_normal_rate public.wage_rates%rowtype;
  v_supervisor_rate public.wage_rates%rowtype;
  v_normal_snapshot jsonb;
  v_supervisor_snapshot jsonb;
  v_response jsonb;
begin
  if v_actor_id is null then
    raise exception using errcode = '42501', message = 'authenticated user is required';
  end if;

  if pg_catalog.jsonb_typeof(p_command) <> 'object'
    or p_command - array[
      'householdId',
      'normalRateCentsPerHour',
      'supervisorRateCentsPerHour',
      'effectiveFrom',
      'idempotencyKey'
    ] <> '{}'::jsonb then
    raise exception using errcode = '22023', message = 'initial wage rate command is invalid';
  end if;

  v_household_id := public.require_command_uuid(p_command -> 'householdId', 'householdId');
  v_normal_rate_cents_per_hour := public.require_command_integer(
    p_command -> 'normalRateCentsPerHour',
    'normalRateCentsPerHour',
    1,
    9007199254740991
  );
  v_supervisor_rate_cents_per_hour := public.require_command_integer(
    p_command -> 'supervisorRateCentsPerHour',
    'supervisorRateCentsPerHour',
    1,
    9007199254740991
  );
  v_effective_from := public.require_command_date(p_command -> 'effectiveFrom', 'effectiveFrom');
  v_idempotency_key := public.require_command_uuid(p_command -> 'idempotencyKey', 'idempotencyKey');

  if v_effective_from > (now() at time zone 'America/Edmonton')::date then
    raise exception using errcode = '22023', message = 'initial effectiveFrom cannot be in the future';
  end if;

  if not public.is_household_editor(v_household_id) then
    raise exception using errcode = '42501', message = 'wage-rate initialization requires editor membership in the target household';
  end if;

  perform public.lock_financial_household(v_household_id);

  v_command_hash := pg_catalog.encode(extensions.digest(p_command::text, 'sha256'), 'hex');
  v_existing_response := public.begin_idempotent_command(
    v_household_id,
    v_actor_id,
    'initialize_wage_rates',
    v_idempotency_key,
    v_command_hash
  );

  if v_existing_response is not null then
    return v_existing_response;
  end if;

  if exists (
    select 1
    from public.wage_rates as rate
    where rate.household_id = v_household_id
  ) then
    raise exception using errcode = '23514', message = 'wage rates are already initialized';
  end if;

  select min(shift.work_date)
  into v_earliest_work_date
  from public.shifts as shift
  join public.work_segments as segment on segment.shift_id = shift.id
  where shift.household_id = v_household_id
    and shift.status = 'active';

  if v_earliest_work_date is not null and v_effective_from > v_earliest_work_date then
    raise exception using errcode = '23514', message = 'initial effectiveFrom must cover every active historical shift';
  end if;

  if exists (
    select 1
    from public.work_segments as segment
    join public.shifts as shift on shift.id = segment.shift_id
    where shift.household_id = v_household_id
      and shift.status = 'active'
      and (
        (segment.role = 'normal' and segment.rate_cents_per_hour <> v_normal_rate_cents_per_hour)
        or (segment.role = 'supervisor' and segment.rate_cents_per_hour <> v_supervisor_rate_cents_per_hour)
      )
  ) then
    raise exception using errcode = '23514', message = 'initial rates do not match active historical segment rates';
  end if;

  insert into public.wage_rates (
    household_id,
    role,
    rate_cents_per_hour,
    effective_from,
    effective_to
  )
  values (
    v_household_id,
    'normal',
    v_normal_rate_cents_per_hour,
    v_effective_from,
    null
  )
  returning * into v_normal_rate;

  insert into public.wage_rates (
    household_id,
    role,
    rate_cents_per_hour,
    effective_from,
    effective_to
  )
  values (
    v_household_id,
    'supervisor',
    v_supervisor_rate_cents_per_hour,
    v_effective_from,
    null
  )
  returning * into v_supervisor_rate;

  v_normal_snapshot := public.wage_rate_snapshot(v_normal_rate.id);
  v_supervisor_snapshot := public.wage_rate_snapshot(v_supervisor_rate.id);

  perform public.append_financial_audit_event(
    v_household_id,
    'wage_rate',
    v_normal_rate.id,
    'insert',
    null,
    v_normal_snapshot,
    v_actor_id,
    'initial household wage-rate setup'
  );
  perform public.append_financial_audit_event(
    v_household_id,
    'wage_rate',
    v_supervisor_rate.id,
    'insert',
    null,
    v_supervisor_snapshot,
    v_actor_id,
    'initial household wage-rate setup'
  );

  v_response := jsonb_build_object(
    'rates', jsonb_build_array(v_normal_snapshot, v_supervisor_snapshot)
  );

  perform public.complete_idempotent_command(
    v_household_id,
    v_actor_id,
    'initialize_wage_rates',
    v_idempotency_key,
    v_response
  );

  return v_response;
end;
$$;

revoke all on function public.initialize_wage_rates(jsonb) from public, anon;
grant execute on function public.initialize_wage_rates(jsonb) to authenticated;
