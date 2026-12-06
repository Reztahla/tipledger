-- Three hardening changes.
--
-- 1. save_shift accepts one or two work segments. The array was unbounded, so
--    one command could make the function expand, validate and pair-compare an
--    arbitrarily long list while holding the household lock. The app only ever
--    sends one segment or a split shift of two.
-- 2. list_planned_shifts never returns a planned shift whose work date is more
--    than 35 days before today's Edmonton business date, whatever range the
--    caller asks for.
-- 3. record_schedule_sync_failure prunes planned shifts past the same 35-day
--    window. Pruning used to happen only in apply_schedule_sync, so a feed
--    that kept failing kept its old rows indefinitely.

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

create or replace function public.list_planned_shifts(p_household_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  c_history_days constant integer := 35;
  v_result jsonb;
begin
  if p_household_id is null or p_from is null or p_to is null or p_to < p_from or p_to - p_from > 120 then
    raise exception using errcode = '22023', message = 'planned shift query is invalid';
  end if;
  if auth.uid() is null or not public.is_household_member(p_household_id) then
    raise exception using errcode = '42501', message = 'planned shifts are unavailable';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', planned.id,
    'workDate', planned.work_date,
    'startMinute', planned.start_minute,
    'endMinute', planned.end_minute,
    'startsAt', planned.starts_at,
    'endsAt', planned.ends_at,
    'hasLoggedShift', public.planned_shift_is_logged(planned)
  ) order by planned.starts_at, planned.id), '[]'::jsonb)
  into v_result
  from public.planned_shifts as planned
  where planned.household_id = p_household_id
    and planned.status = 'scheduled'
    and planned.work_date between p_from and p_to
    and planned.work_date >= public.edmonton_business_date(pg_catalog.now()) - c_history_days;

  return v_result;
end;
$$;

create or replace function public.record_schedule_sync_failure(
  p_source_id uuid,
  p_link_version integer,
  p_error_code text,
  p_attempted_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_history_window constant interval := interval '35 days';
begin
  if p_source_id is null or p_link_version is null or p_attempted_at is null then
    raise exception using errcode = '22023', message = 'schedule sync failure is invalid';
  end if;
  -- An unknown code fails the column check rather than storing free text,
  -- which could otherwise carry the feed link into the database. A failure
  -- on a link that has since been replaced is not recorded.
  update public.schedule_sources
  set status = 'error',
      last_error_code = p_error_code,
      last_attempted_at = p_attempted_at
  where id = p_source_id
    and link_version = p_link_version;

  -- A failed sync still ages out history, for this source only and only when
  -- the failure belongs to its current link. The cutoff never runs ahead of
  -- the database clock, so a wrong attempt time cannot delete recent rows.
  if found then
    delete from public.planned_shifts as planned
    where planned.source_id = p_source_id
      and planned.starts_at < least(p_attempted_at, pg_catalog.now()) - c_history_window;
  end if;
end;
$$;

-- "create or replace" keeps the existing grants; these restate them so this
-- file is complete by itself.
revoke all on function public.save_shift(jsonb) from public, anon;
grant execute on function public.save_shift(jsonb) to authenticated;
revoke all on function public.list_planned_shifts(uuid, date, date) from public, anon;
grant execute on function public.list_planned_shifts(uuid, date, date) to authenticated;
revoke all on function public.record_schedule_sync_failure(uuid, integer, text, timestamptz) from public, anon, authenticated;
grant execute on function public.record_schedule_sync_failure(uuid, integer, text, timestamptz) to service_role;
