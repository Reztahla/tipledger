-- A stale optimistic-lock version is a conflict the caller must resolve, not a
-- transient serialization failure. PostgREST retries SQLSTATE 40001 itself, so
-- a stale edit kept the request open instead of reaching the browser. These
-- four functions now raise PT409, which PostgREST returns at once as HTTP 409.
--
-- Each body is the latest definition unchanged apart from that errcode.

create or replace function public.save_shift(p_command jsonb)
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
  if char_length(p_command ->> 'note') > 500 then
    raise exception using errcode = '22023', message = 'note must be at most 500 characters';
  end if;

  if char_length(p_command ->> 'deductionReason') > 250 then
    raise exception using errcode = '22023', message = 'deductionReason must be at most 250 characters';
  end if;

  if v_actor_id is null then
    raise exception using errcode = '42501', message = 'authenticated user is required';
  end if;

  if pg_catalog.jsonb_typeof(p_command) <> 'object' then
    raise exception using errcode = '22023', message = 'command must be an object';
  end if;

  -- Checked before any lock is taken or the array is expanded, so an oversized
  -- command costs nothing beyond parsing. A missing or non-array value fails
  -- here too: "is distinct from" does not let a null comparison slip through.
  if pg_catalog.jsonb_typeof(p_command -> 'segments') is distinct from 'array' then
    raise exception using errcode = '22023', message = 'a shift requires one or two work segments';
  end if;
  if pg_catalog.jsonb_array_length(p_command -> 'segments') not between 1 and 2 then
    raise exception using errcode = '22023', message = 'a shift requires one or two work segments';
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
      raise exception using errcode = 'PT409', message = 'new shifts require expectedVersion 0';
    end if;

    insert into public.shifts (household_id, work_date, note, status, created_by)
    values (v_household_id, v_work_date, v_note, 'draft', v_actor_id)
    returning * into v_shift;
  else
    if v_shift.status <> 'active' then
      raise exception using errcode = '22023', message = 'only active shifts can be edited';
    end if;

    if v_expected_version <> v_shift.version then
      raise exception using errcode = 'PT409', message = 'shift version is stale';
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
      -- On the rule, voiding releases this accrual's allocations: the ledger
      -- trigger recomputes them, and the payout credit moves to other claims.
      -- On the old matching, a paid accrual stays protected, as before.
      v_before_accrual := public.ledger_transaction_snapshot(v_accrual.id);
      if not public.household_uses_allocation_rule(v_household_id) then
        select coalesce(sum(allocation.amount_cents), 0)
        into v_allocated_cents
        from public.ledger_allocations as allocation
        where allocation.accrual_transaction_id = v_accrual.id;

        if v_allocated_cents > 0 then
          raise exception using errcode = '23514', message = 'pre-start due-back cannot be changed after payouts already allocated';
        end if;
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
    -- On the rule, a lower or removed due-back releases allocations above the
    -- new amount: the ledger trigger recomputes them after this update. On the
    -- old matching, due-back can't go below what payouts already settled.
    v_before_accrual := public.ledger_transaction_snapshot(v_accrual.id);
    if not public.household_uses_allocation_rule(v_household_id) then
      select coalesce(sum(allocation.amount_cents), 0)
      into v_allocated_cents
      from public.ledger_allocations as allocation
      where allocation.accrual_transaction_id = v_accrual.id;

      if v_due_back_cents < v_allocated_cents then
        raise exception using errcode = '23514', message = 'due-back cannot be reduced below payouts already allocated';
      end if;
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

  if exists (
    select 1
    from (
      select
        sum(transaction.signed_amount_cents::numeric) over (
          order by transaction.effective_on, transaction.created_at, transaction.id
          rows between unbounded preceding and current row
        ) as running_balance_cents,
        sum(transaction.signed_amount_cents::numeric) over () as balance_cents,
        sum(case when transaction.kind = 'accrual' then transaction.signed_amount_cents::numeric else 0 end) over () as accrued_due_back_cents
      from public.ledger_transactions as transaction
      join public.households as household on household.id = transaction.household_id
      where transaction.household_id = v_household_id
        and transaction.status = 'active'
        and transaction.kind <> 'legacy_settlement'
        and transaction.effective_on >= household.ledger_started_on
    ) as balances
    where balances.running_balance_cents not between -9007199254740991 and 9007199254740991
      or balances.balance_cents not between -9007199254740991 and 9007199254740991
      or balances.accrued_due_back_cents not between 0 and 9007199254740991
  ) then
    raise exception using errcode = '22023', message = 'payout ledger amounts exceed the safe integer range';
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

create or replace function public.soft_delete_shift(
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
  v_existing_response jsonb;
  v_before_state jsonb;
  v_after_state jsonb;
  v_before_accrual jsonb;
  v_after_accrual jsonb;
  v_allocated_cents bigint;
  v_command_hash text;
begin
  if char_length(p_reason) > 500 then
    raise exception using errcode = '22023', message = 'reason must be at most 500 characters';
  end if;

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
    raise exception using errcode = 'PT409', message = 'shift version is stale';
  end if;

  select transaction.*
  into v_accrual
  from public.ledger_transactions as transaction
  where transaction.shift_id = v_shift.id
    and transaction.kind = 'accrual'
  for update;

  -- On the rule, deleting a paid shift voids its accrual below, which
  -- releases its allocations; the ledger trigger moves that payout credit to
  -- other claims. On the old matching, a paid shift can't be deleted.
  if found and not public.household_uses_allocation_rule(v_household_id) then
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

  if exists (
    select 1
    from (
      select
        sum(transaction.signed_amount_cents::numeric) over (
          order by transaction.effective_on, transaction.created_at, transaction.id
          rows between unbounded preceding and current row
        ) as running_balance_cents,
        sum(transaction.signed_amount_cents::numeric) over () as balance_cents,
        sum(case when transaction.kind = 'accrual' then transaction.signed_amount_cents::numeric else 0 end) over () as accrued_due_back_cents
      from public.ledger_transactions as transaction
      join public.households as household on household.id = transaction.household_id
      where transaction.household_id = v_household_id
        and transaction.status = 'active'
        and transaction.kind <> 'legacy_settlement'
        and transaction.effective_on >= household.ledger_started_on
    ) as balances
    where balances.running_balance_cents not between -9007199254740991 and 9007199254740991
      or balances.balance_cents not between -9007199254740991 and 9007199254740991
      or balances.accrued_due_back_cents not between 0 and 9007199254740991
  ) then
    raise exception using errcode = '22023', message = 'payout ledger amounts exceed the safe integer range';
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

create or replace function public.restore_shift(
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
  if char_length(p_reason) > 500 then
    raise exception using errcode = '22023', message = 'reason must be at most 500 characters';
  end if;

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
    raise exception using errcode = 'PT409', message = 'shift version is stale';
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

  if exists (
    select 1
    from (
      select
        sum(transaction.signed_amount_cents::numeric) over (
          order by transaction.effective_on, transaction.created_at, transaction.id
          rows between unbounded preceding and current row
        ) as running_balance_cents,
        sum(transaction.signed_amount_cents::numeric) over () as balance_cents,
        sum(case when transaction.kind = 'accrual' then transaction.signed_amount_cents::numeric else 0 end) over () as accrued_due_back_cents
      from public.ledger_transactions as transaction
      join public.households as household on household.id = transaction.household_id
      where transaction.household_id = v_household_id
        and transaction.status = 'active'
        and transaction.kind <> 'legacy_settlement'
        and transaction.effective_on >= household.ledger_started_on
    ) as balances
    where balances.running_balance_cents not between -9007199254740991 and 9007199254740991
      or balances.balance_cents not between -9007199254740991 and 9007199254740991
      or balances.accrued_due_back_cents not between 0 and 9007199254740991
  ) then
    raise exception using errcode = '22023', message = 'payout ledger amounts exceed the safe integer range';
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

create or replace function public.void_ledger_transaction(p_command jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_id uuid := auth.uid();
  v_household_id uuid;
  v_transaction_id uuid;
  v_expected_version integer;
  v_reason text;
  v_idempotency_key uuid;
  v_command_hash text;
  v_existing_response jsonb;
  v_transaction public.ledger_transactions%rowtype;
  v_before_state jsonb;
  v_after_state jsonb;
  v_balance_cents bigint;
  v_ledger_started_on date;
  v_previous_writes text;
  v_response jsonb;
begin
  if char_length(p_command ->> 'reason') > 500 then
    raise exception using errcode = '22023', message = 'reason must be at most 500 characters';
  end if;

  if v_actor_id is null then
    raise exception using errcode = '42501', message = 'authenticated user is required';
  end if;
  if pg_catalog.jsonb_typeof(p_command) <> 'object' then
    raise exception using errcode = '22023', message = 'command must be an object';
  end if;

  v_household_id := public.require_command_uuid(p_command -> 'householdId', 'householdId');
  v_transaction_id := public.require_command_uuid(p_command -> 'transactionId', 'transactionId');
  v_idempotency_key := public.require_command_uuid(p_command -> 'idempotencyKey', 'idempotencyKey');
  v_expected_version := public.require_command_integer(p_command -> 'expectedVersion', 'expectedVersion', 1, 2147483647);
  if pg_catalog.jsonb_typeof(p_command -> 'reason') <> 'string' or length(trim(p_command ->> 'reason')) = 0 then
    raise exception using errcode = '22023', message = 'a void reason is required';
  end if;
  v_reason := trim(p_command ->> 'reason');

  if not public.is_household_editor(v_household_id) then
    raise exception using errcode = '42501', message = 'ledger commands require editor membership in the target household';
  end if;

  perform public.lock_financial_household(v_household_id);

  v_command_hash := pg_catalog.encode(extensions.digest(p_command::text, 'sha256'), 'hex');
  v_existing_response := public.begin_idempotent_command(
    v_household_id,
    v_actor_id,
    'void_ledger_transaction',
    v_idempotency_key,
    v_command_hash
  );
  if v_existing_response is not null then
    return v_existing_response;
  end if;

  select transaction.*
  into v_transaction
  from public.ledger_transactions as transaction
  where transaction.id = v_transaction_id
    and transaction.household_id = v_household_id
  for update;

  if not found then
    raise exception using errcode = '22023', message = 'ledger transaction does not exist';
  end if;
  if v_transaction.kind not in ('payout', 'adjustment') then
    raise exception using errcode = '22023', message = 'only a payout or adjustment can be voided';
  end if;
  if v_transaction.status <> 'active' then
    raise exception using errcode = '22023', message = 'only an active transaction can be voided';
  end if;
  if v_transaction.version <> v_expected_version then
    raise exception using errcode = 'PT409', message = 'ledger transaction version is stale';
  end if;

  v_before_state := public.ledger_transaction_snapshot(v_transaction.id);
  update public.ledger_transactions as transaction
  set status = 'voided',
      voided_at = now(),
      voided_by = v_actor_id,
      void_reason = v_reason,
      version = transaction.version + 1
  where transaction.id = v_transaction.id
  returning * into v_transaction;

  if v_transaction.kind = 'payout' and not public.household_uses_allocation_rule(v_household_id) then
    v_previous_writes := current_setting('tipledger.allocation_writes', true);
    perform pg_catalog.set_config('tipledger.allocation_writes', 'on', true);
    delete from public.ledger_allocations as allocation
    where allocation.household_id = v_household_id
      and allocation.payout_transaction_id = v_transaction.id;
    perform pg_catalog.set_config('tipledger.allocation_writes', coalesce(v_previous_writes, ''), true);
  end if;
  v_after_state := public.ledger_transaction_snapshot(v_transaction.id);

  select household.ledger_started_on
  into v_ledger_started_on
  from public.households as household
  where household.id = v_household_id;

  if exists (
    select 1
    from (
      select
        sum(transaction.signed_amount_cents::numeric) over (
          order by transaction.effective_on, transaction.created_at, transaction.id
          rows between unbounded preceding and current row
        ) as running_balance_cents,
        sum(transaction.signed_amount_cents::numeric) over () as balance_cents,
        sum(case when transaction.kind = 'accrual' then transaction.signed_amount_cents::numeric else 0 end) over () as accrued_due_back_cents
      from public.ledger_transactions as transaction
      join public.households as household on household.id = transaction.household_id
      where transaction.household_id = v_household_id
        and transaction.status = 'active'
        and transaction.kind <> 'legacy_settlement'
        and transaction.effective_on >= household.ledger_started_on
    ) as balances
    where balances.running_balance_cents not between -9007199254740991 and 9007199254740991
      or balances.balance_cents not between -9007199254740991 and 9007199254740991
      or balances.accrued_due_back_cents not between 0 and 9007199254740991
  ) then
    raise exception using errcode = '22023', message = 'payout ledger amounts exceed the safe integer range';
  end if;

  select coalesce(sum(transaction.signed_amount_cents), 0)::bigint
  into v_balance_cents
  from public.ledger_transactions as transaction
  where transaction.household_id = v_household_id
    and transaction.status = 'active'
    and transaction.kind <> 'legacy_settlement'
    and transaction.effective_on >= v_ledger_started_on;

  v_response := jsonb_build_object('transaction', v_after_state, 'balanceCents', v_balance_cents);

  perform public.append_financial_audit_event(
    v_household_id,
    'ledger_transaction',
    v_transaction.id,
    'update',
    v_before_state,
    v_after_state,
    v_actor_id,
    v_reason
  );
  perform public.complete_idempotent_command(
    v_household_id,
    v_actor_id,
    'void_ledger_transaction',
    v_idempotency_key,
    v_response
  );

  return v_response;
end;
$$;

revoke all on function public.save_shift(jsonb) from public, anon;
grant execute on function public.save_shift(jsonb) to authenticated;
revoke all on function public.soft_delete_shift(uuid, integer, text, uuid) from public, anon;
grant execute on function public.soft_delete_shift(uuid, integer, text, uuid) to authenticated;
revoke all on function public.restore_shift(uuid, integer, text, uuid) from public, anon;
grant execute on function public.restore_shift(uuid, integer, text, uuid) to authenticated;
revoke all on function public.void_ledger_transaction(jsonb) from public, anon;
grant execute on function public.void_ledger_transaction(jsonb) to authenticated;
