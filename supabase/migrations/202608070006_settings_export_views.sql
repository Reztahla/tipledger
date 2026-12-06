-- Settings reads and writes are deliberately RPC-only. Wage-rate ranges use
-- PostgreSQL daterange '[)' semantics: effective_from is inclusive and
-- effective_to is exclusive. The household row lock serializes rate commands,
-- while the existing exclusion constraint remains an independent backstop.

create function public.wage_rate_snapshot(p_rate_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_rate public.wage_rates%rowtype;
begin
  select rate.*
  into v_rate
  from public.wage_rates as rate
  where rate.id = p_rate_id;

  if not found then
    raise exception using errcode = '22023', message = 'wage rate does not exist';
  end if;

  return jsonb_build_object(
    'id', v_rate.id,
    'householdId', v_rate.household_id,
    'role', v_rate.role,
    'rateCentsPerHour', v_rate.rate_cents_per_hour,
    'effectiveFrom', v_rate.effective_from,
    'effectiveTo', v_rate.effective_to,
    'createdAt', v_rate.created_at
  );
end;
$$;

create function public.create_wage_rate(p_command jsonb)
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

  if v_effective_from <= (now() at time zone 'America/Edmonton')::date then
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

create function public.list_wage_rates(p_household_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  if p_household_id is null or auth.uid() is null or not public.is_household_member(p_household_id) then
    raise exception using errcode = '42501', message = 'settings are unavailable';
  end if;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', rate.id,
      'householdId', rate.household_id,
      'role', rate.role,
      'rateCentsPerHour', rate.rate_cents_per_hour,
      'effectiveFrom', rate.effective_from,
      'effectiveTo', rate.effective_to,
      'createdAt', rate.created_at
    )
    order by rate.role, rate.effective_from, rate.created_at, rate.id
  ), '[]'::jsonb)
  into v_result
  from public.wage_rates as rate
  where rate.household_id = p_household_id;

  return v_result;
end;
$$;

create function public.list_household_members(p_household_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  if p_household_id is null or auth.uid() is null or not public.is_household_member(p_household_id) then
    raise exception using errcode = '42501', message = 'settings are unavailable';
  end if;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'userId', membership.user_id,
      'displayName', profile.display_name,
      'role', membership.role
    )
    order by membership.created_at, membership.id
  ), '[]'::jsonb)
  into v_result
  from public.household_members as membership
  inner join public.profiles as profile on profile.id = membership.user_id
  where membership.household_id = p_household_id;

  return v_result;
end;
$$;

create function public.list_audit_events(
  p_household_id uuid,
  p_entity_types text[],
  p_operations text[],
  p_limit integer
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  if p_household_id is null
    or p_entity_types is null
    or p_operations is null
    or p_limit is null
    or p_limit < 1
    or p_limit > 100 then
    raise exception using errcode = '22023', message = 'audit query is invalid';
  end if;

  if auth.uid() is null or not public.is_household_member(p_household_id) then
    raise exception using errcode = '42501', message = 'settings are unavailable';
  end if;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', event.id,
      'entityType', event.entity_type,
      'entityId', event.entity_id,
      'operation', event.action,
      'beforeState', event.before_state,
      'afterState', event.after_state,
      'actor', case
        when profile.id is null then null
        else jsonb_build_object('id', profile.id, 'displayName', profile.display_name)
      end,
      'createdAt', event.created_at,
      'reason', event.reason
    )
    order by event.created_at desc, event.id desc
  ), '[]'::jsonb)
  into v_result
  from (
    select audit.*
    from public.audit_events as audit
    where audit.household_id = p_household_id
      and (cardinality(p_entity_types) = 0 or audit.entity_type = any(p_entity_types))
      and (cardinality(p_operations) = 0 or audit.action = any(p_operations))
    order by audit.created_at desc, audit.id desc
    limit p_limit
  ) as event
  left join public.profiles as profile on profile.id = event.actor_id;

  return v_result;
end;
$$;

create function public.get_canonical_export_dataset(p_household_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  if p_household_id is null or auth.uid() is null or not public.is_household_member(p_household_id) then
    raise exception using errcode = '42501', message = 'settings are unavailable';
  end if;

  -- This one SELECT is intentionally the authoritative export read boundary:
  -- all parent, segment, and ledger rows observe one statement snapshot.
  select jsonb_build_object(
    'householdId', p_household_id,
    'shifts', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', shift.id,
          'workDate', shift.work_date,
          'status', shift.status,
          'createdBy', shift.created_by,
          'createdAt', shift.created_at,
          'durationMinutes', (snapshot.value ->> 'durationMinutes')::bigint,
          'dueBackCents', (snapshot.value ->> 'dueBackCents')::bigint,
          'cashCents', (snapshot.value ->> 'cashCents')::bigint,
          'deductionCents', (snapshot.value ->> 'deductionCents')::bigint,
          'grossWageCents', (snapshot.value ->> 'grossWageCents')::bigint,
          'netRecordedEarningsCents', (snapshot.value ->> 'netRecordedEarningsCents')::bigint,
          'segments', coalesce((
            select jsonb_agg(
              jsonb_build_object(
                'id', segment.id,
                'startMinute', segment.start_minute,
                'endMinute', segment.end_minute,
                'durationMinutes', segment.duration_minutes,
                'role', segment.role,
                'rateCentsPerHour', segment.rate_cents_per_hour,
                'createdAt', segment.created_at
              )
              order by segment.start_minute, segment.end_minute, segment.created_at, segment.id
            )
            from public.work_segments as segment
            where segment.household_id = shift.household_id
              and segment.shift_id = shift.id
          ), '[]'::jsonb)
        )
        order by shift.work_date, shift.created_at, shift.id
      )
      from public.shifts as shift
      cross join lateral (select public.shift_snapshot(shift.id) as value) as snapshot
      where shift.household_id = p_household_id
    ), '[]'::jsonb),
    'ledgerTransactions', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', transaction.id,
          'effectiveDate', transaction.effective_on,
          'kind', transaction.kind,
          'signedAmountCents', transaction.signed_amount_cents,
          'status', transaction.status,
          'createdBy', transaction.created_by,
          'createdAt', transaction.created_at
        )
        order by transaction.effective_on, transaction.created_at, transaction.id
      )
      from public.ledger_transactions as transaction
      where transaction.household_id = p_household_id
        and transaction.kind in ('opening', 'payout', 'adjustment')
    ), '[]'::jsonb)
  )
  into v_result;

  return v_result;
end;
$$;

-- Raw financial rate DML is closed alongside shift and ledger DML. The RPC
-- runs with controlled privileges and records every range-boundary mutation.
revoke insert, update, delete on table public.wage_rates from authenticated;

revoke all on function public.wage_rate_snapshot(uuid) from public, anon, authenticated;
revoke all on function public.create_wage_rate(jsonb) from public, anon;
revoke all on function public.list_wage_rates(uuid) from public, anon;
revoke all on function public.list_household_members(uuid) from public, anon;
revoke all on function public.list_audit_events(uuid, text[], text[], integer) from public, anon;
revoke all on function public.get_canonical_export_dataset(uuid) from public, anon;

grant execute on function public.create_wage_rate(jsonb) to authenticated;
grant execute on function public.list_wage_rates(uuid) to authenticated;
grant execute on function public.list_household_members(uuid) to authenticated;
grant execute on function public.list_audit_events(uuid, text[], text[], integer) to authenticated;
grant execute on function public.get_canonical_export_dataset(uuid) to authenticated;
