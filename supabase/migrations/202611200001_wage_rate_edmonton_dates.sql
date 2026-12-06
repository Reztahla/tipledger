create or replace function public.create_wage_rate(p_command jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_id uuid := auth.uid();
  v_household_id uuid;
  v_role text;
  v_rate_cents_per_hour bigint;
  v_effective_from date;
  v_effective_to date;
  v_idempotency_key uuid;
  v_command_hash text;
  v_existing_response jsonb;
  v_overlap_count integer;
  v_overlapping_rate public.wage_rates%rowtype;
  v_overlapping_original_to date;
  v_replacement_rate public.wage_rates%rowtype;
  v_resumed_rate public.wage_rates%rowtype;
  v_before_state jsonb;
  v_after_state jsonb;
begin
  if v_actor_id is null then
    raise exception using errcode = '42501', message = 'authenticated user is required';
  end if;

  if pg_catalog.jsonb_typeof(p_command) <> 'object'
    or p_command - array['householdId', 'role', 'rateCentsPerHour', 'effectiveFrom', 'effectiveTo', 'idempotencyKey'] <> '{}'::jsonb then
    raise exception using errcode = '22023', message = 'wage rate command is invalid';
  end if;

  v_household_id := public.require_command_uuid(p_command -> 'householdId', 'householdId');
  v_rate_cents_per_hour := public.require_command_integer(
    p_command -> 'rateCentsPerHour',
    'rateCentsPerHour',
    1,
    9007199254740991
  );
  v_effective_from := public.require_command_date(p_command -> 'effectiveFrom', 'effectiveFrom');
  v_idempotency_key := public.require_command_uuid(p_command -> 'idempotencyKey', 'idempotencyKey');

  if pg_catalog.jsonb_typeof(p_command -> 'role') <> 'string'
    or p_command ->> 'role' not in ('normal', 'supervisor') then
    raise exception using errcode = '22023', message = 'role must be normal or supervisor';
  end if;
  v_role := p_command ->> 'role';

  if not (p_command ? 'effectiveTo') then
    raise exception using errcode = '22023', message = 'effectiveTo must be an ISO date or null';
  elsif p_command -> 'effectiveTo' = 'null'::jsonb then
    v_effective_to := null;
  else
    v_effective_to := public.require_command_date(p_command -> 'effectiveTo', 'effectiveTo');
  end if;

  if v_effective_to is not null and v_effective_to <= v_effective_from then
    raise exception using errcode = '22023', message = 'effectiveTo must be after effectiveFrom';
  end if;

  if v_effective_from <= public.edmonton_local_time(now())::date then
    raise exception using errcode = '22023', message = 'effectiveFrom must be in the future';
  end if;

  if not public.is_household_editor(v_household_id) then
    raise exception using errcode = '42501', message = 'wage-rate changes require editor membership in the target household';
  end if;

  perform public.lock_financial_household(v_household_id);

  v_command_hash := pg_catalog.encode(extensions.digest(p_command::text, 'sha256'), 'hex');
  v_existing_response := public.begin_idempotent_command(
    v_household_id,
    v_actor_id,
    'create_wage_rate',
    v_idempotency_key,
    v_command_hash
  );

  if v_existing_response is not null then
    return v_existing_response;
  end if;

  select count(*)::integer
  into v_overlap_count
  from public.wage_rates as rate
  where rate.household_id = v_household_id
    and rate.role = v_role
    and daterange(rate.effective_from, coalesce(rate.effective_to, 'infinity'::date), '[)')
      && daterange(v_effective_from, coalesce(v_effective_to, 'infinity'::date), '[)');

  if v_overlap_count > 1 then
    raise exception using errcode = '23514', message = 'wage rate range overlaps existing rates';
  end if;

  if v_overlap_count = 1 then
    select rate.*
    into v_overlapping_rate
    from public.wage_rates as rate
    where rate.household_id = v_household_id
      and rate.role = v_role
      and daterange(rate.effective_from, coalesce(rate.effective_to, 'infinity'::date), '[)')
        && daterange(v_effective_from, coalesce(v_effective_to, 'infinity'::date), '[)')
    for update;

    if v_overlapping_rate.effective_from >= v_effective_from then
      raise exception using errcode = '23514', message = 'wage rate range overlaps an existing rate';
    end if;

    v_overlapping_original_to := v_overlapping_rate.effective_to;
    v_before_state := public.wage_rate_snapshot(v_overlapping_rate.id);
    update public.wage_rates as rate
    set effective_to = v_effective_from
    where rate.id = v_overlapping_rate.id
    returning * into v_overlapping_rate;
    v_after_state := public.wage_rate_snapshot(v_overlapping_rate.id);
    perform public.append_financial_audit_event(
      v_household_id,
      'wage_rate',
      v_overlapping_rate.id,
      'update',
      v_before_state,
      v_after_state,
      v_actor_id,
      'future wage-rate boundary'
    );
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
    v_role,
    v_rate_cents_per_hour,
    v_effective_from,
    v_effective_to
  )
  returning * into v_replacement_rate;
  v_after_state := public.wage_rate_snapshot(v_replacement_rate.id);
  perform public.append_financial_audit_event(
    v_household_id,
    'wage_rate',
    v_replacement_rate.id,
    'insert',
    null,
    v_after_state,
    v_actor_id,
    null
  );

  if v_overlap_count = 1
    and v_effective_to is not null
    and (v_overlapping_original_to is null or v_effective_to < v_overlapping_original_to) then
    insert into public.wage_rates (
      household_id,
      role,
      rate_cents_per_hour,
      effective_from,
      effective_to
    )
    values (
      v_household_id,
      v_role,
      v_overlapping_rate.rate_cents_per_hour,
      v_effective_to,
      v_overlapping_original_to
    )
    returning * into v_resumed_rate;
    perform public.append_financial_audit_event(
      v_household_id,
      'wage_rate',
      v_resumed_rate.id,
      'insert',
      null,
      public.wage_rate_snapshot(v_resumed_rate.id),
      v_actor_id,
      'resumed after future wage-rate interval'
    );
  end if;

  perform public.complete_idempotent_command(
    v_household_id,
    v_actor_id,
    'create_wage_rate',
    v_idempotency_key,
    v_after_state
  );

  return v_after_state;
end;
$$;

create or replace function public.initialize_wage_rates(p_command jsonb)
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

  if v_effective_from > public.edmonton_local_time(now())::date then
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
