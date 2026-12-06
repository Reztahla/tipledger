alter table public.request_idempotency
  add column command_hash text;

create function public.require_command_uuid(p_value jsonb, p_label text)
returns uuid
language plpgsql
set search_path = ''
as $$
declare
  v_uuid uuid;
begin
  if p_value is null or pg_catalog.jsonb_typeof(p_value) <> 'string' then
    raise exception using errcode = '22023', message = p_label || ' must be a UUID string';
  end if;

  begin
    v_uuid := (p_value #>> '{}')::uuid;
  exception
    when invalid_text_representation then
      raise exception using errcode = '22023', message = p_label || ' must be a UUID string';
  end;

  return v_uuid;
end;
$$;

create function public.require_command_date(p_value jsonb, p_label text)
returns date
language plpgsql
set search_path = ''
as $$
declare
  v_date date;
begin
  if p_value is null or pg_catalog.jsonb_typeof(p_value) <> 'string' then
    raise exception using errcode = '22023', message = p_label || ' must be an ISO date';
  end if;

  begin
    v_date := (p_value #>> '{}')::date;
  exception
    when invalid_datetime_format or datetime_field_overflow then
      raise exception using errcode = '22023', message = p_label || ' must be an ISO date';
  end;

  return v_date;
end;
$$;

create function public.require_command_integer(
  p_value jsonb,
  p_label text,
  p_minimum bigint default null,
  p_maximum bigint default null
)
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  v_integer bigint;
begin
  if p_value is null
    or pg_catalog.jsonb_typeof(p_value) <> 'number'
    or p_value::text !~ '^-?[0-9]+$' then
    raise exception using errcode = '22023', message = p_label || ' must be an integer';
  end if;

  begin
    v_integer := (p_value #>> '{}')::bigint;
  exception
    when numeric_value_out_of_range then
      raise exception using errcode = '22023', message = p_label || ' must be an integer';
  end;

  if p_minimum is not null and v_integer < p_minimum then
    if p_minimum = 0 then
      raise exception using errcode = '22023', message = p_label || ' must be a non-negative integer';
    end if;
    raise exception using errcode = '22023', message = p_label || ' is outside its allowed range';
  end if;

  if p_maximum is not null and v_integer > p_maximum then
    raise exception using errcode = '22023', message = p_label || ' is outside its allowed range';
  end if;

  return v_integer;
end;
$$;

create function public.lock_financial_household(p_household_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform 1
  from public.households as household
  where household.id = p_household_id
  for update;

  if not found then
    raise exception using errcode = '22023', message = 'household does not exist';
  end if;
end;
$$;

create function public.begin_idempotent_command(
  p_household_id uuid,
  p_actor_id uuid,
  p_operation text,
  p_idempotency_key uuid,
  p_command_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.request_idempotency%rowtype;
begin
  insert into public.request_idempotency (
    household_id,
    actor_id,
    operation,
    idempotency_key,
    command_hash
  )
  values (
    p_household_id,
    p_actor_id,
    p_operation,
    p_idempotency_key,
    p_command_hash
  )
  on conflict (household_id, actor_id, operation, idempotency_key) do nothing;

  if found then
    return null;
  end if;

  select idempotency.*
  into v_existing
  from public.request_idempotency as idempotency
  where idempotency.household_id = p_household_id
    and idempotency.actor_id = p_actor_id
    and idempotency.operation = p_operation
    and idempotency.idempotency_key = p_idempotency_key
  for update;

  if v_existing.command_hash is distinct from p_command_hash then
    raise exception using
      errcode = '23505',
      message = 'idempotency key was already used for a different command';
  end if;

  if v_existing.response is null then
    raise exception using
      errcode = '55P03',
      message = 'idempotency command is still in progress';
  end if;

  return v_existing.response;
end;
$$;

create function public.complete_idempotent_command(
  p_household_id uuid,
  p_actor_id uuid,
  p_operation text,
  p_idempotency_key uuid,
  p_response jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.request_idempotency as idempotency
  set response = p_response,
      completed_at = now()
  where idempotency.household_id = p_household_id
    and idempotency.actor_id = p_actor_id
    and idempotency.operation = p_operation
    and idempotency.idempotency_key = p_idempotency_key
    and idempotency.response is null;

  if not found then
    raise exception using errcode = '40001', message = 'idempotency response was already completed';
  end if;
end;
$$;

create function public.append_financial_audit_event(
  p_household_id uuid,
  p_entity_type text,
  p_entity_id uuid,
  p_action text,
  p_before_state jsonb,
  p_after_state jsonb,
  p_actor_id uuid,
  p_reason text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.audit_events (
    household_id,
    entity_type,
    entity_id,
    action,
    before_state,
    after_state,
    actor_id,
    reason
  )
  values (
    p_household_id,
    p_entity_type,
    p_entity_id,
    p_action,
    p_before_state,
    p_after_state,
    p_actor_id,
    p_reason
  );
end;
$$;

create function public.shift_snapshot(p_shift_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_shift public.shifts%rowtype;
  v_segments jsonb;
  v_duration_minutes bigint;
  v_wage_numerator numeric;
  v_gross_wage_cents bigint;
  v_due_back_cents bigint;
  v_cash_cents bigint;
  v_deduction_cents bigint;
  v_deduction_reason text;
begin
  select shift.*
  into v_shift
  from public.shifts as shift
  where shift.id = p_shift_id;

  if not found then
    raise exception using errcode = '22023', message = 'shift does not exist';
  end if;

  select
    coalesce(sum(segment.duration_minutes), 0),
    coalesce(sum(segment.duration_minutes::numeric * segment.rate_cents_per_hour::numeric), 0),
    coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', segment.id,
          'startMinute', segment.start_minute,
          'endMinute', segment.end_minute,
          'durationMinutes', segment.duration_minutes,
          'role', segment.role,
          'rateCentsPerHour', segment.rate_cents_per_hour
        )
        order by segment.start_minute, segment.end_minute, segment.id
      ),
      '[]'::jsonb
    )
  into v_duration_minutes, v_wage_numerator, v_segments
  from public.work_segments as segment
  where segment.shift_id = v_shift.id;

  v_gross_wage_cents := case
    when v_wage_numerator >= 0 then floor((v_wage_numerator + 30) / 60)::bigint
    else -floor((abs(v_wage_numerator) + 30) / 60)::bigint
  end;

  select tips.due_back_cents, tips.cash_cents
  into v_due_back_cents, v_cash_cents
  from public.shift_tips as tips
  where tips.shift_id = v_shift.id;

  v_due_back_cents := coalesce(v_due_back_cents, 0);
  v_cash_cents := coalesce(v_cash_cents, 0);

  select coalesce(sum(deduction.amount_cents), 0), min(deduction.reason)
  into v_deduction_cents, v_deduction_reason
  from public.shift_deductions as deduction
  where deduction.shift_id = v_shift.id;

  return jsonb_build_object(
    'id', v_shift.id,
    'householdId', v_shift.household_id,
    'workDate', v_shift.work_date,
    'version', v_shift.version,
    'status', v_shift.status,
    'note', v_shift.note,
    'segments', v_segments,
    'dueBackCents', v_due_back_cents,
    'cashCents', v_cash_cents,
    'deductionCents', v_deduction_cents,
    'deductionReason', v_deduction_reason,
    'durationMinutes', v_duration_minutes,
    'grossWageCents', v_gross_wage_cents,
    'netWageCents', v_gross_wage_cents - v_deduction_cents,
    'totalTipCents', v_due_back_cents + v_cash_cents,
    'grossEarningsCents', v_gross_wage_cents + v_due_back_cents + v_cash_cents,
    'netRecordedEarningsCents', v_gross_wage_cents - v_deduction_cents + v_due_back_cents + v_cash_cents,
    'createdBy', v_shift.created_by,
    'createdAt', v_shift.created_at,
    'updatedAt', v_shift.updated_at
  );
end;
$$;

create function public.ledger_transaction_snapshot(p_transaction_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_transaction public.ledger_transactions%rowtype;
begin
  select transaction.*
  into v_transaction
  from public.ledger_transactions as transaction
  where transaction.id = p_transaction_id;

  if not found then
    raise exception using errcode = '22023', message = 'ledger transaction does not exist';
  end if;

  return jsonb_build_object(
    'id', v_transaction.id,
    'householdId', v_transaction.household_id,
    'shiftId', v_transaction.shift_id,
    'effectiveDate', v_transaction.effective_on,
    'kind', v_transaction.kind,
    'signedAmountCents', v_transaction.signed_amount_cents,
    'reason', v_transaction.reason,
    'status', v_transaction.status,
    'voidedAt', v_transaction.voided_at,
    'voidedBy', v_transaction.voided_by,
    'voidReason', v_transaction.void_reason,
    'version', v_transaction.version,
    'createdBy', v_transaction.created_by,
    'createdAt', v_transaction.created_at,
    'updatedAt', v_transaction.updated_at
  );
end;
$$;

create function public.save_shift(p_command jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_id uuid := auth.uid();
  v_household_id uuid;
  v_shift_id uuid;
  v_work_date date;
  v_expected_version integer;
  v_idempotency_key uuid;
  v_command_hash text;
  v_existing_response jsonb;
  v_shift public.shifts%rowtype;
  v_segment jsonb;
  v_segment_index bigint;
  v_start_minute integer;
  v_end_minute integer;
  v_role text;
  v_rate_cents_per_hour bigint;
  v_due_back_cents bigint;
  v_cash_cents bigint;
  v_deduction_cents bigint;
  v_deduction_reason text;
  v_note text;
  v_before_state jsonb;
  v_after_state jsonb;
  v_accrual public.ledger_transactions%rowtype;
  v_before_accrual jsonb;
  v_after_accrual jsonb;
  v_allocated_cents bigint;
  v_ledger_started_on date;
  v_wage_numerator numeric;
  v_gross_wage_cents bigint;
  v_total_tip_cents numeric;
  v_net_wage_cents numeric;
  v_gross_earnings_cents numeric;
  v_net_recorded_earnings_cents numeric;
begin
  if v_actor_id is null then
    raise exception using errcode = '42501', message = 'authenticated user is required';
  end if;

  if pg_catalog.jsonb_typeof(p_command) <> 'object' then
    raise exception using errcode = '22023', message = 'command must be an object';
  end if;

  v_household_id := public.require_command_uuid(p_command -> 'householdId', 'householdId');
  v_work_date := public.require_command_date(p_command -> 'workDate', 'workDate');
  v_expected_version := public.require_command_integer(p_command -> 'expectedVersion', 'expectedVersion', 0, 2147483647)::integer;
  v_idempotency_key := public.require_command_uuid(p_command -> 'idempotencyKey', 'idempotencyKey');
  v_due_back_cents := public.require_command_integer(p_command -> 'dueBackCents', 'dueBackCents', 0, 9007199254740991);
  v_cash_cents := public.require_command_integer(p_command -> 'cashCents', 'cashCents', 0, 9007199254740991);
  v_deduction_cents := public.require_command_integer(p_command -> 'deductionCents', 'deductionCents', 0, 9007199254740991);

  if not public.is_household_editor(v_household_id) then
    raise exception using errcode = '42501', message = 'household editor permission is required';
  end if;

  perform public.lock_financial_household(v_household_id);

  select household.ledger_started_on
  into v_ledger_started_on
  from public.households as household
  where household.id = v_household_id;

  if p_command ? 'shiftId' and p_command -> 'shiftId' <> 'null'::jsonb then
    v_shift_id := public.require_command_uuid(p_command -> 'shiftId', 'shiftId');
    select shift.*
    into v_shift
    from public.shifts as shift
    where shift.id = v_shift_id
    for update;

    if not found or v_shift.household_id <> v_household_id then
      raise exception using errcode = '22023', message = 'shift does not exist in this household';
    end if;
  end if;

  if pg_catalog.jsonb_typeof(p_command -> 'segments') <> 'array' or pg_catalog.jsonb_array_length(p_command -> 'segments') = 0 then
    raise exception using errcode = '22023', message = 'a shift requires at least one work segment';
  end if;

  for v_segment, v_segment_index in
    select input.value, input.ordinality
    from pg_catalog.jsonb_array_elements(p_command -> 'segments') with ordinality as input(value, ordinality)
  loop
    if pg_catalog.jsonb_typeof(v_segment) <> 'object' then
      raise exception using errcode = '22023', message = 'each segment must be an object';
    end if;

    v_start_minute := public.require_command_integer(v_segment -> 'startMinute', 'startMinute', 0, 1439)::integer;
    v_end_minute := public.require_command_integer(v_segment -> 'endMinute', 'endMinute', 0, 1440)::integer;
    v_role := v_segment ->> 'role';

    if pg_catalog.jsonb_typeof(v_segment -> 'role') <> 'string' or v_role not in ('normal', 'supervisor') then
      raise exception using errcode = '22023', message = 'segment role must be normal or supervisor';
    end if;

    if v_start_minute = v_end_minute then
      raise exception using errcode = '22023', message = 'segment duration must be positive';
    end if;
  end loop;

  if exists (
    with input_segments as (
      select
        input.ordinality as segment_index,
        (input.value ->> 'startMinute')::integer as start_minute,
        (input.value ->> 'endMinute')::integer as end_minute
      from pg_catalog.jsonb_array_elements(p_command -> 'segments') with ordinality as input(value, ordinality)
    ),
    segment_ranges as (
      select segment_index, start_minute, case when end_minute <= start_minute then 1440 else end_minute end as end_minute
      from input_segments
      union all
      select segment_index, 0, end_minute
      from input_segments
      where end_minute <= start_minute and end_minute > 0
    )
    select 1
    from segment_ranges as left_range
    join segment_ranges as right_range
      on left_range.segment_index < right_range.segment_index
     and left_range.start_minute < right_range.end_minute
     and right_range.start_minute < left_range.end_minute
  ) then
    raise exception using errcode = '22023', message = 'shift segments overlap';
  end if;

  if v_deduction_cents > 0 then
    if pg_catalog.jsonb_typeof(p_command -> 'deductionReason') <> 'string'
      or length(trim(p_command ->> 'deductionReason')) = 0 then
      raise exception using errcode = '22023', message = 'deductionReason is required when deductionCents is positive';
    end if;
    v_deduction_reason := trim(p_command ->> 'deductionReason');
  else
    v_deduction_reason := null;
  end if;

  if p_command ? 'note' and p_command -> 'note' <> 'null'::jsonb then
    if pg_catalog.jsonb_typeof(p_command -> 'note') <> 'string' then
      raise exception using errcode = '22023', message = 'note must be a string or null';
    end if;
    v_note := p_command ->> 'note';
  end if;

  v_command_hash := pg_catalog.encode(extensions.digest(p_command::text, 'sha256'), 'hex');
  v_existing_response := public.begin_idempotent_command(
    v_household_id,
    v_actor_id,
    'save_shift',
    v_idempotency_key,
    v_command_hash
  );

  if v_existing_response is not null then
    return v_existing_response;
  end if;

  if v_shift_id is null then
    if v_expected_version <> 0 then
      raise exception using errcode = '40001', message = 'new shifts require expectedVersion 0';
    end if;

    insert into public.shifts (household_id, work_date, note, status, created_by)
    values (v_household_id, v_work_date, v_note, 'draft', v_actor_id)
    returning * into v_shift;
  else
    if v_shift.status <> 'active' then
      raise exception using errcode = '22023', message = 'only active shifts can be edited';
    end if;

    if v_expected_version <> v_shift.version then
      raise exception using errcode = '40001', message = 'shift version is stale';
    end if;

    v_before_state := public.shift_snapshot(v_shift.id);
    update public.shifts as shift
    set work_date = v_work_date,
        note = v_note,
        version = shift.version + 1
    where shift.id = v_shift.id
    returning * into v_shift;

    delete from public.work_segments as segment where segment.shift_id = v_shift.id;
    delete from public.shift_tips as tips where tips.shift_id = v_shift.id;
    delete from public.shift_deductions as deduction where deduction.shift_id = v_shift.id;
  end if;

  for v_segment in
    select input.value
    from pg_catalog.jsonb_array_elements(p_command -> 'segments') as input(value)
  loop
    v_start_minute := (v_segment ->> 'startMinute')::integer;
    v_end_minute := (v_segment ->> 'endMinute')::integer;
    v_role := v_segment ->> 'role';

    select rate.rate_cents_per_hour
    into v_rate_cents_per_hour
    from public.wage_rates as rate
    where rate.household_id = v_household_id
      and rate.role = v_role
      and rate.effective_from <= v_work_date
      and (rate.effective_to is null or rate.effective_to > v_work_date)
    order by rate.effective_from desc
    limit 1;

    if not found then
      raise exception using errcode = '23514', message = 'no effective wage rate exists for this segment';
    end if;

    insert into public.work_segments (
      household_id,
      shift_id,
      start_minute,
      end_minute,
      duration_minutes,
      role,
      rate_cents_per_hour
    )
    values (
      v_household_id,
      v_shift.id,
      v_start_minute,
      v_end_minute,
      case when v_end_minute <= v_start_minute then v_end_minute + 1440 - v_start_minute else v_end_minute - v_start_minute end,
      v_role,
      v_rate_cents_per_hour
    );
  end loop;

  -- All arithmetic that is exposed to the JavaScript client must remain
  -- exactly representable as a Number safe integer. Use numeric here so that
  -- a bad aggregate can be rejected before any bigint expression overflows.
  select coalesce(sum(segment.duration_minutes::numeric * segment.rate_cents_per_hour::numeric), 0)
  into v_wage_numerator
  from public.work_segments as segment
  where segment.shift_id = v_shift.id;

  v_gross_wage_cents := floor((v_wage_numerator + 30) / 60)::bigint;
  v_total_tip_cents := v_due_back_cents::numeric + v_cash_cents::numeric;
  v_net_wage_cents := v_gross_wage_cents::numeric - v_deduction_cents::numeric;
  v_gross_earnings_cents := v_gross_wage_cents::numeric + v_total_tip_cents;
  v_net_recorded_earnings_cents := v_net_wage_cents + v_total_tip_cents;

  if v_gross_wage_cents > 9007199254740991
    or v_total_tip_cents > 9007199254740991
    or v_net_wage_cents < -9007199254740991
    or v_net_wage_cents > 9007199254740991
    or v_gross_earnings_cents > 9007199254740991
    or v_net_recorded_earnings_cents < -9007199254740991
    or v_net_recorded_earnings_cents > 9007199254740991 then
    raise exception using errcode = '22023', message = 'shift monetary totals exceed the safe integer range';
  end if;

  insert into public.shift_tips (household_id, shift_id, due_back_cents, cash_cents)
  values (v_household_id, v_shift.id, v_due_back_cents, v_cash_cents);

  if v_deduction_cents > 0 then
    insert into public.shift_deductions (household_id, shift_id, amount_cents, reason)
    values (v_household_id, v_shift.id, v_deduction_cents, v_deduction_reason);
  end if;

  select transaction.*
  into v_accrual
  from public.ledger_transactions as transaction
  where transaction.shift_id = v_shift.id
    and transaction.kind = 'accrual'
  for update;

  if v_ledger_started_on is not null and v_work_date < v_ledger_started_on then
    if found and v_accrual.status = 'active' then
      v_before_accrual := public.ledger_transaction_snapshot(v_accrual.id);
      select coalesce(sum(allocation.amount_cents), 0)
      into v_allocated_cents
      from public.ledger_allocations as allocation
      where allocation.accrual_transaction_id = v_accrual.id;

      if v_allocated_cents > 0 then
        raise exception using errcode = '23514', message = 'pre-start due-back cannot be changed after payouts already allocated';
      end if;

      update public.ledger_transactions as transaction
      set status = 'voided',
          voided_at = now(),
          voided_by = v_actor_id,
          void_reason = 'shift predates live ledger start',
          version = transaction.version + 1
      where transaction.id = v_accrual.id
      returning * into v_accrual;

      v_after_accrual := public.ledger_transaction_snapshot(v_accrual.id);
      perform public.append_financial_audit_event(
        v_household_id,
        'ledger_transaction',
        v_accrual.id,
        'update',
        v_before_accrual,
        v_after_accrual,
        v_actor_id,
        'shift predates live ledger start'
      );
    end if;
  elsif found then
    v_before_accrual := public.ledger_transaction_snapshot(v_accrual.id);
    select coalesce(sum(allocation.amount_cents), 0)
    into v_allocated_cents
    from public.ledger_allocations as allocation
    where allocation.accrual_transaction_id = v_accrual.id;

    if v_due_back_cents < v_allocated_cents then
      raise exception using errcode = '23514', message = 'due-back cannot be reduced below payouts already allocated';
    end if;

    if v_due_back_cents = 0 then
      update public.ledger_transactions as transaction
      set status = 'voided',
          voided_at = now(),
          voided_by = v_actor_id,
          void_reason = 'shift due-back was removed',
          version = transaction.version + 1
      where transaction.id = v_accrual.id
      returning * into v_accrual;

      v_after_accrual := public.ledger_transaction_snapshot(v_accrual.id);
      perform public.append_financial_audit_event(
        v_household_id,
        'ledger_transaction',
        v_accrual.id,
        'update',
        v_before_accrual,
        v_after_accrual,
        v_actor_id,
        'shift due-back was removed'
      );
    else
      update public.ledger_transactions as transaction
      set effective_on = v_work_date,
          signed_amount_cents = v_due_back_cents,
          status = 'active',
          voided_at = null,
          voided_by = null,
          void_reason = null,
          version = transaction.version + 1
      where transaction.id = v_accrual.id
      returning * into v_accrual;

      v_after_accrual := public.ledger_transaction_snapshot(v_accrual.id);
      perform public.append_financial_audit_event(
        v_household_id,
        'ledger_transaction',
        v_accrual.id,
        'update',
        v_before_accrual,
        v_after_accrual,
        v_actor_id,
        'shift due-back changed'
      );
    end if;
  elsif v_due_back_cents > 0 then
    insert into public.ledger_transactions (
      household_id,
      shift_id,
      kind,
      effective_on,
      signed_amount_cents,
      reason,
      created_by
    )
    values (
      v_household_id,
      v_shift.id,
      'accrual',
      v_work_date,
      v_due_back_cents,
      'shift due-back accrual',
      v_actor_id
    )
    returning * into v_accrual;

    v_after_accrual := public.ledger_transaction_snapshot(v_accrual.id);
    perform public.append_financial_audit_event(
      v_household_id,
      'ledger_transaction',
      v_accrual.id,
      'insert',
      null,
      v_after_accrual,
      v_actor_id,
      'shift due-back accrual'
    );
  end if;

  if v_shift_id is null then
    update public.shifts as shift
    set status = 'active'
    where shift.id = v_shift.id
    returning * into v_shift;
  end if;

  v_after_state := public.shift_snapshot(v_shift.id);
  perform public.append_financial_audit_event(
    v_household_id,
    'shift',
    v_shift.id,
    case when v_shift_id is null then 'insert' else 'update' end,
    v_before_state,
    v_after_state,
    v_actor_id,
    null
  );
  perform public.complete_idempotent_command(
    v_household_id,
    v_actor_id,
    'save_shift',
    v_idempotency_key,
    v_after_state
  );

  return v_after_state;
end;
$$;

create function public.record_ledger_transaction(p_command jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_id uuid := auth.uid();
  v_household_id uuid;
  v_effective_date date;
  v_kind text;
  v_signed_amount_cents bigint;
  v_reason text;
  v_idempotency_key uuid;
  v_command_hash text;
  v_existing_response jsonb;
  v_transaction public.ledger_transactions%rowtype;
  v_accrual record;
  v_remaining_cents bigint;
  v_available_cents bigint;
  v_allocation_cents bigint;
  v_allocation_id uuid;
  v_allocation_ids jsonb := '[]'::jsonb;
  v_balance_cents bigint;
  v_response jsonb;
  v_after_state jsonb;
  v_ledger_started_on date;
  v_pre_start_accrual public.ledger_transactions%rowtype;
  v_pre_start_allocated_cents bigint;
  v_pre_start_before jsonb;
  v_pre_start_after jsonb;
begin
  if v_actor_id is null then
    raise exception using errcode = '42501', message = 'authenticated user is required';
  end if;

  if pg_catalog.jsonb_typeof(p_command) <> 'object' then
    raise exception using errcode = '22023', message = 'command must be an object';
  end if;

  v_household_id := public.require_command_uuid(p_command -> 'householdId', 'householdId');
  v_effective_date := public.require_command_date(p_command -> 'effectiveDate', 'effectiveDate');
  v_idempotency_key := public.require_command_uuid(p_command -> 'idempotencyKey', 'idempotencyKey');
  v_signed_amount_cents := public.require_command_integer(p_command -> 'signedAmountCents', 'signedAmountCents');

  if pg_catalog.jsonb_typeof(p_command -> 'kind') <> 'string' then
    raise exception using errcode = '22023', message = 'kind must be a string';
  end if;
  v_kind := p_command ->> 'kind';

  if p_command ? 'reason' and p_command -> 'reason' <> 'null'::jsonb then
    if pg_catalog.jsonb_typeof(p_command -> 'reason') <> 'string' then
      raise exception using errcode = '22023', message = 'reason must be a string or null';
    end if;
    v_reason := trim(p_command ->> 'reason');
  end if;

  if v_kind not in ('opening', 'payout', 'adjustment') then
    raise exception using errcode = '22023', message = 'kind must be opening, payout, or adjustment';
  end if;

  if v_kind = 'opening' and v_signed_amount_cents < 0 then
    raise exception using errcode = '22023', message = 'opening signedAmountCents must be non-negative';
  elsif v_kind = 'payout' and v_signed_amount_cents >= 0 then
    raise exception using errcode = '22023', message = 'payout signedAmountCents must be negative';
  elsif v_kind = 'adjustment' and v_signed_amount_cents = 0 then
    raise exception using errcode = '22023', message = 'adjustment signedAmountCents must be non-zero';
  end if;

  if v_kind = 'adjustment' and coalesce(v_reason, '') = '' then
    raise exception using errcode = '22023', message = 'adjustment reason is required';
  end if;

  if not public.is_household_editor(v_household_id) then
    raise exception using errcode = '42501', message = 'ledger commands require editor membership in the target household';
  end if;

  perform public.lock_financial_household(v_household_id);

  v_command_hash := pg_catalog.encode(extensions.digest(p_command::text, 'sha256'), 'hex');
  v_existing_response := public.begin_idempotent_command(
    v_household_id,
    v_actor_id,
    'record_ledger_transaction',
    v_idempotency_key,
    v_command_hash
  );

  if v_existing_response is not null then
    return v_existing_response;
  end if;

  select household.ledger_started_on
  into v_ledger_started_on
  from public.households as household
  where household.id = v_household_id;

  if v_kind = 'opening' then
    if v_ledger_started_on is not null then
      raise exception using errcode = '22023', message = 'live ledger has already started';
    end if;

    for v_pre_start_accrual in
      select transaction.*
      from public.ledger_transactions as transaction
      where transaction.household_id = v_household_id
        and transaction.kind = 'accrual'
        and transaction.status = 'active'
        and transaction.effective_on < v_effective_date
      order by transaction.effective_on, transaction.created_at, transaction.id
      for update
    loop
      select coalesce(sum(allocation.amount_cents), 0)
      into v_pre_start_allocated_cents
      from public.ledger_allocations as allocation
      where allocation.accrual_transaction_id = v_pre_start_accrual.id;

      if v_pre_start_allocated_cents > 0 then
        raise exception using errcode = '23514', message = 'cannot start live ledger with allocated pre-start due-back';
      end if;
    end loop;

    update public.households as household
    set ledger_started_on = v_effective_date
    where household.id = v_household_id
      and household.ledger_started_on is null
    returning household.ledger_started_on into v_ledger_started_on;

    if not found then
      raise exception using errcode = '22023', message = 'live ledger has already started';
    end if;

    for v_pre_start_accrual in
      select transaction.*
      from public.ledger_transactions as transaction
      where transaction.household_id = v_household_id
        and transaction.kind = 'accrual'
        and transaction.status = 'active'
        and transaction.effective_on < v_effective_date
      order by transaction.effective_on, transaction.created_at, transaction.id
      for update
    loop
      v_pre_start_before := public.ledger_transaction_snapshot(v_pre_start_accrual.id);
      update public.ledger_transactions as transaction
      set status = 'voided',
          voided_at = now(),
          voided_by = v_actor_id,
          void_reason = 'accrual predates live ledger start',
          version = transaction.version + 1
      where transaction.id = v_pre_start_accrual.id
      returning * into v_pre_start_accrual;

      v_pre_start_after := public.ledger_transaction_snapshot(v_pre_start_accrual.id);
      perform public.append_financial_audit_event(
        v_household_id,
        'ledger_transaction',
        v_pre_start_accrual.id,
        'update',
        v_pre_start_before,
        v_pre_start_after,
        v_actor_id,
        'accrual predates live ledger start'
      );
    end loop;
  else
    if v_ledger_started_on is null then
      raise exception using errcode = '22023', message = 'live ledger has not started';
    end if;
    if v_effective_date < v_ledger_started_on then
      raise exception using errcode = '22023', message = 'effectiveDate must be on or after live ledger start';
    end if;
  end if;

  insert into public.ledger_transactions (
    household_id,
    kind,
    effective_on,
    signed_amount_cents,
    reason,
    created_by
  )
  values (
    v_household_id,
    v_kind,
    v_effective_date,
    v_signed_amount_cents,
    nullif(v_reason, ''),
    v_actor_id
  )
  returning * into v_transaction;

  if v_kind = 'payout' then
    v_remaining_cents := -v_signed_amount_cents;

    for v_accrual in
      select
        accrual.id,
        accrual.signed_amount_cents,
        coalesce((
          select sum(allocation.amount_cents)
          from public.ledger_allocations as allocation
          where allocation.accrual_transaction_id = accrual.id
        ), 0) as allocated_cents
      from public.ledger_transactions as accrual
      where accrual.household_id = v_household_id
        and accrual.kind = 'accrual'
        and accrual.status = 'active'
        and accrual.signed_amount_cents > 0
        and accrual.effective_on >= v_ledger_started_on
        and accrual.effective_on <= v_effective_date
      order by accrual.effective_on, accrual.created_at, accrual.id
      for update of accrual
    loop
      exit when v_remaining_cents = 0;

      v_available_cents := v_accrual.signed_amount_cents - v_accrual.allocated_cents;
      if v_available_cents <= 0 then
        continue;
      end if;

      v_allocation_cents := least(v_remaining_cents, v_available_cents);
      insert into public.ledger_allocations (
        household_id,
        payout_transaction_id,
        accrual_transaction_id,
        amount_cents
      )
      values (
        v_household_id,
        v_transaction.id,
        v_accrual.id,
        v_allocation_cents
      )
      returning id into v_allocation_id;

      v_allocation_ids := v_allocation_ids || to_jsonb(v_allocation_id);
      v_remaining_cents := v_remaining_cents - v_allocation_cents;
    end loop;
  end if;

  select coalesce(sum(transaction.signed_amount_cents), 0)::bigint
  into v_balance_cents
  from public.ledger_transactions as transaction
  where transaction.household_id = v_household_id
    and transaction.status = 'active'
    and transaction.effective_on >= v_ledger_started_on;

  v_after_state := public.ledger_transaction_snapshot(v_transaction.id);
  v_response := jsonb_build_object(
    'transaction', v_after_state,
    'balanceCents', v_balance_cents,
    'allocationIds', v_allocation_ids
  );

  perform public.append_financial_audit_event(
    v_household_id,
    'ledger_transaction',
    v_transaction.id,
    'insert',
    null,
    v_after_state,
    v_actor_id,
    v_reason
  );
  perform public.complete_idempotent_command(
    v_household_id,
    v_actor_id,
    'record_ledger_transaction',
    v_idempotency_key,
    v_response
  );

  return v_response;
end;
$$;

create function public.soft_delete_shift(
  p_shift_id uuid,
  p_expected_version integer,
  p_reason text,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_id uuid := auth.uid();
  v_household_id uuid;
  v_shift public.shifts%rowtype;
  v_accrual public.ledger_transactions%rowtype;
  v_allocated_cents bigint;
  v_existing_response jsonb;
  v_before_state jsonb;
  v_after_state jsonb;
  v_before_accrual jsonb;
  v_after_accrual jsonb;
  v_command_hash text;
begin
  if v_actor_id is null then
    raise exception using errcode = '42501', message = 'authenticated user is required';
  end if;
  if p_expected_version is null or p_expected_version < 1 then
    raise exception using errcode = '22023', message = 'expectedVersion must be positive';
  end if;
  if p_idempotency_key is null then
    raise exception using errcode = '22023', message = 'idempotencyKey is required';
  end if;
  if length(trim(coalesce(p_reason, ''))) = 0 then
    raise exception using errcode = '22023', message = 'delete reason is required';
  end if;

  select shift.household_id
  into v_household_id
  from public.shifts as shift
  where shift.id = p_shift_id;

  if not found then
    raise exception using errcode = '22023', message = 'shift does not exist';
  end if;
  if not public.is_household_editor(v_household_id) then
    raise exception using errcode = '42501', message = 'household editor permission is required';
  end if;

  perform public.lock_financial_household(v_household_id);
  select shift.*
  into v_shift
  from public.shifts as shift
  where shift.id = p_shift_id
    and shift.household_id = v_household_id
  for update;

  if not found then
    raise exception using errcode = '22023', message = 'shift does not exist';
  end if;

  v_command_hash := pg_catalog.encode(extensions.digest(jsonb_build_object(
    'shiftId', p_shift_id,
    'expectedVersion', p_expected_version,
    'reason', p_reason,
    'idempotencyKey', p_idempotency_key
  )::text, 'sha256'), 'hex');
  v_existing_response := public.begin_idempotent_command(
    v_shift.household_id,
    v_actor_id,
    'soft_delete_shift',
    p_idempotency_key,
    v_command_hash
  );
  if v_existing_response is not null then
    return v_existing_response;
  end if;

  if v_shift.status <> 'active' then
    raise exception using errcode = '22023', message = 'only active shifts can be deleted';
  end if;
  if v_shift.version <> p_expected_version then
    raise exception using errcode = '40001', message = 'shift version is stale';
  end if;

  select transaction.*
  into v_accrual
  from public.ledger_transactions as transaction
  where transaction.shift_id = v_shift.id
    and transaction.kind = 'accrual'
  for update;

  if found then
    select coalesce(sum(allocation.amount_cents), 0)
    into v_allocated_cents
    from public.ledger_allocations as allocation
    where allocation.accrual_transaction_id = v_accrual.id;

    if v_allocated_cents > 0 then
      raise exception using errcode = '23514', message = 'a shift with allocated payouts cannot be deleted';
    end if;
  end if;

  v_before_state := public.shift_snapshot(v_shift.id);
  update public.shifts as shift
  set status = 'deleted',
      deleted_at = now(),
      deleted_by = v_actor_id,
      delete_reason = trim(p_reason),
      version = shift.version + 1
  where shift.id = v_shift.id
  returning * into v_shift;

  if found and v_accrual.status = 'active' then
    v_before_accrual := public.ledger_transaction_snapshot(v_accrual.id);
    update public.ledger_transactions as transaction
    set status = 'voided',
        voided_at = now(),
        voided_by = v_actor_id,
        void_reason = 'shift was soft-deleted',
        version = transaction.version + 1
    where transaction.id = v_accrual.id
    returning * into v_accrual;

    v_after_accrual := public.ledger_transaction_snapshot(v_accrual.id);
    perform public.append_financial_audit_event(
      v_household_id,
      'ledger_transaction',
      v_accrual.id,
      'update',
      v_before_accrual,
      v_after_accrual,
      v_actor_id,
      'shift was soft-deleted'
    );
  end if;

  v_after_state := public.shift_snapshot(v_shift.id);
  perform public.append_financial_audit_event(
    v_shift.household_id,
    'shift',
    v_shift.id,
    'soft_delete',
    v_before_state,
    v_after_state,
    v_actor_id,
    trim(p_reason)
  );
  perform public.complete_idempotent_command(
    v_shift.household_id,
    v_actor_id,
    'soft_delete_shift',
    p_idempotency_key,
    v_after_state
  );

  return v_after_state;
end;
$$;

create function public.restore_shift(
  p_shift_id uuid,
  p_expected_version integer,
  p_reason text,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_id uuid := auth.uid();
  v_household_id uuid;
  v_shift public.shifts%rowtype;
  v_accrual public.ledger_transactions%rowtype;
  v_due_back_cents bigint;
  v_existing_response jsonb;
  v_before_state jsonb;
  v_after_state jsonb;
  v_before_accrual jsonb;
  v_after_accrual jsonb;
  v_command_hash text;
  v_ledger_started_on date;
begin
  if v_actor_id is null then
    raise exception using errcode = '42501', message = 'authenticated user is required';
  end if;
  if p_expected_version is null or p_expected_version < 1 then
    raise exception using errcode = '22023', message = 'expectedVersion must be positive';
  end if;
  if p_idempotency_key is null then
    raise exception using errcode = '22023', message = 'idempotencyKey is required';
  end if;
  if length(trim(coalesce(p_reason, ''))) = 0 then
    raise exception using errcode = '22023', message = 'restore reason is required';
  end if;

  select shift.household_id
  into v_household_id
  from public.shifts as shift
  where shift.id = p_shift_id;

  if not found then
    raise exception using errcode = '22023', message = 'shift does not exist';
  end if;
  if not public.is_household_editor(v_household_id) then
    raise exception using errcode = '42501', message = 'household editor permission is required';
  end if;

  perform public.lock_financial_household(v_household_id);
  select household.ledger_started_on
  into v_ledger_started_on
  from public.households as household
  where household.id = v_household_id;

  select shift.*
  into v_shift
  from public.shifts as shift
  where shift.id = p_shift_id
    and shift.household_id = v_household_id
  for update;

  if not found then
    raise exception using errcode = '22023', message = 'shift does not exist';
  end if;

  v_command_hash := pg_catalog.encode(extensions.digest(jsonb_build_object(
    'shiftId', p_shift_id,
    'expectedVersion', p_expected_version,
    'reason', p_reason,
    'idempotencyKey', p_idempotency_key
  )::text, 'sha256'), 'hex');
  v_existing_response := public.begin_idempotent_command(
    v_shift.household_id,
    v_actor_id,
    'restore_shift',
    p_idempotency_key,
    v_command_hash
  );
  if v_existing_response is not null then
    return v_existing_response;
  end if;

  if v_shift.status <> 'deleted' then
    raise exception using errcode = '22023', message = 'only deleted shifts can be restored';
  end if;
  if v_shift.version <> p_expected_version then
    raise exception using errcode = '40001', message = 'shift version is stale';
  end if;

  select tips.due_back_cents
  into v_due_back_cents
  from public.shift_tips as tips
  where tips.shift_id = v_shift.id;

  select transaction.*
  into v_accrual
  from public.ledger_transactions as transaction
  where transaction.shift_id = v_shift.id
    and transaction.kind = 'accrual'
  for update;

  v_before_state := public.shift_snapshot(v_shift.id);
  update public.shifts as shift
  set status = 'active',
      deleted_at = null,
      deleted_by = null,
      delete_reason = null,
      version = shift.version + 1
  where shift.id = v_shift.id
  returning * into v_shift;

  if found
    and v_due_back_cents > 0
    and v_accrual.status = 'voided'
    and (v_ledger_started_on is null or v_shift.work_date >= v_ledger_started_on) then
    v_before_accrual := public.ledger_transaction_snapshot(v_accrual.id);
    update public.ledger_transactions as transaction
    set status = 'active',
        voided_at = null,
        voided_by = null,
        void_reason = null,
        version = transaction.version + 1
    where transaction.id = v_accrual.id
    returning * into v_accrual;

    v_after_accrual := public.ledger_transaction_snapshot(v_accrual.id);
    perform public.append_financial_audit_event(
      v_household_id,
      'ledger_transaction',
      v_accrual.id,
      'update',
      v_before_accrual,
      v_after_accrual,
      v_actor_id,
      'shift was restored'
    );
  end if;

  v_after_state := public.shift_snapshot(v_shift.id);
  perform public.append_financial_audit_event(
    v_shift.household_id,
    'shift',
    v_shift.id,
    'restore',
    v_before_state,
    v_after_state,
    v_actor_id,
    trim(p_reason)
  );
  perform public.complete_idempotent_command(
    v_shift.household_id,
    v_actor_id,
    'restore_shift',
    p_idempotency_key,
    v_after_state
  );

  return v_after_state;
end;
$$;

create function public.prevent_audit_event_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception using errcode = '42501', message = 'audit events cannot be deleted';
  end if;
  raise exception using errcode = '42501', message = 'audit events are immutable';
end;
$$;

create trigger a_prevent_audit_event_mutation
  before update or delete on public.audit_events
  for each row execute function public.prevent_audit_event_mutation();

create function public.prevent_completed_idempotency_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.response is not null then
    if tg_op = 'DELETE' then
      raise exception using errcode = '42501', message = 'completed idempotency records cannot be deleted';
    end if;
    raise exception using errcode = '42501', message = 'completed idempotency responses are immutable';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

create trigger a_prevent_completed_idempotency_mutation
  before update or delete on public.request_idempotency
  for each row execute function public.prevent_completed_idempotency_mutation();

create function public.broadcast_household_entity_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform realtime.send(
    jsonb_build_object(
      'entityType', tg_argv[0],
      'id', new.id,
      'version', new.version
    ),
    'entity_changed',
    'household:' || new.household_id::text,
    true
  );
  return new;
end;
$$;

create trigger broadcast_shift_entity_change
  after insert or update on public.shifts
  for each row
  when (new.status <> 'draft')
  execute function public.broadcast_household_entity_change('shift');

create trigger broadcast_ledger_transaction_entity_change
  after insert or update on public.ledger_transactions
  for each row
  execute function public.broadcast_household_entity_change('ledger_transaction');

create policy "authenticated household members receive private broadcasts"
  on realtime.messages
  for select
  to authenticated
  using (
    private
    and topic ~* '^household:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and public.is_household_member(substring(topic from 11)::uuid)
  );

revoke all on function public.require_command_uuid(jsonb, text) from public, anon;
revoke all on function public.require_command_date(jsonb, text) from public, anon;
revoke all on function public.require_command_integer(jsonb, text, bigint, bigint) from public, anon;
revoke all on function public.lock_financial_household(uuid) from public, anon;
revoke all on function public.begin_idempotent_command(uuid, uuid, text, uuid, text) from public, anon;
revoke all on function public.complete_idempotent_command(uuid, uuid, text, uuid, jsonb) from public, anon;
revoke all on function public.append_financial_audit_event(uuid, text, uuid, text, jsonb, jsonb, uuid, text) from public, anon;
revoke all on function public.shift_snapshot(uuid) from public, anon;
revoke all on function public.ledger_transaction_snapshot(uuid) from public, anon;
revoke all on function public.prevent_audit_event_mutation() from public, anon;
revoke all on function public.prevent_completed_idempotency_mutation() from public, anon;
revoke all on function public.broadcast_household_entity_change() from public, anon;
revoke all on function public.save_shift(jsonb) from public, anon;
revoke all on function public.record_ledger_transaction(jsonb) from public, anon;
revoke all on function public.soft_delete_shift(uuid, integer, text, uuid) from public, anon;
revoke all on function public.restore_shift(uuid, integer, text, uuid) from public, anon;

revoke insert, update, delete on table
  public.shifts,
  public.work_segments,
  public.shift_tips,
  public.shift_deductions,
  public.ledger_transactions,
  public.ledger_allocations
from authenticated;

grant execute on function public.save_shift(jsonb) to authenticated;
grant execute on function public.record_ledger_transaction(jsonb) to authenticated;
grant execute on function public.soft_delete_shift(uuid, integer, text, uuid) to authenticated;
grant execute on function public.restore_shift(uuid, integer, text, uuid) to authenticated;
