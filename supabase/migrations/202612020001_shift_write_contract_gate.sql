-- Global RPC-only client write-contract gate for public.save_shift(jsonb).
--
-- Scope & locking:
-- - The singleton policy row (id = true) applies globally across all households
--   sharing this database.
-- - This gate covers shift create/edit writes through public.save_shift(jsonb).
--   soft_delete_shift and restore_shift are versioned delete/restore RPCs whose
--   ledger accrual void/reactivation effects sit outside this compatibility
--   gate, as do pre-existing RLS-scoped table grants on shifts/work_segments/
--   shift_tips/shift_deductions (no shipped client path uses direct table DML).
-- - Keeps the exact public.save_shift(jsonb) signature with browser-role EXECUTE
--   granted to authenticated and revoked from public and anon (authorization via
--   auth.uid() and is_household_editor runs inside both RPCs, never treating
--   clientContractVersion as an authz control). Defaults to 0 (permissive) so
--   migrating before cutover does not break existing callers.
-- - save_shift and lookup_completed_shift_save both acquire FOR SHARE on
--   shift_write_policy then lock_financial_household on households (strict
--   lock order shift_write_policy -> households, deadlock-free). Rejected
--   legacy saves take only the policy FOR SHARE lock and reject with SQLSTATE
--   PT426 (HTTP 426) before any household lock, idempotency reservation, or
--   shift mutation. lookup_completed_shift_save reconciles committed saves at
--   any gate setting using a structured JSONB envelope (never bare NULL), and
--   returns {"status":"not_found","minClientContractVersion":<n>} ONLY after
--   cutoff (min_client_contract_version >= 2) has drained and blocked old writes.
-- - A BEFORE INSERT OR UPDATE trigger on public.request_idempotency (for
--   operation = 'save_shift') enforces the policy even against pre-migration
--   in-flight PL/pgSQL invocations of the previous save_shift definition:
--   CREATE TRIGGER drains transactions that already wrote request_idempotency,
--   and any paused pre-migration invocation that later reaches request_idempotency
--   acquires shift_write_policy FOR SHARE and aborts with PT426 once gate >= 2.

create table if not exists public.shift_write_policy (
  id boolean primary key default true check (id),
  min_client_contract_version integer not null default 0 check (min_client_contract_version >= 0),
  updated_at timestamptz not null default now()
);

alter table public.shift_write_policy enable row level security;

revoke all on table public.shift_write_policy from public, anon, authenticated, service_role;

insert into public.shift_write_policy (id, min_client_contract_version)
values (true, 0)
on conflict (id) do nothing;

create or replace function public.set_min_shift_write_contract(p_min_version integer)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_min_version is null or p_min_version < 0 then
    raise exception using errcode = '22023', message = 'min_client_contract_version must be a non-negative integer';
  end if;

  insert into public.shift_write_policy (id, min_client_contract_version, updated_at)
  values (true, p_min_version, now())
  on conflict (id) do update
    set min_client_contract_version = excluded.min_client_contract_version,
        updated_at = excluded.updated_at;

  return p_min_version;
end;
$$;

revoke all on function public.set_min_shift_write_contract(integer) from public, anon, authenticated;
grant execute on function public.set_min_shift_write_contract(integer) to service_role;

-- Enforces shift_write_policy even against pre-migration in-flight PL/pgSQL
-- invocations of save_shift that began before CREATE OR REPLACE FUNCTION.
-- Because CREATE TRIGGER acquires ShareRowExclusiveLock on request_idempotency,
-- any pre-migration save_shift that already wrote request_idempotency drains
-- before the migration commits; any still-paused pre-migration invocation that
-- reaches request_idempotency later runs this trigger, acquires
-- shift_write_policy FOR SHARE (draining cleanly with set_min_shift_write_contract),
-- and aborts with PT426 once min_client_contract_version > 0 because only the
-- updated save_shift sets the transaction-local contract version GUC.
create or replace function public.enforce_shift_write_contract_trigger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_min_client_contract_version integer;
  v_tx_contract integer;
begin
  select policy.min_client_contract_version
  into v_min_client_contract_version
  from public.shift_write_policy as policy
  where policy.id = true
  for share;

  if v_min_client_contract_version is null then
    raise exception using
      errcode = '55000',
      message = 'shift write policy is missing';
  end if;

  v_tx_contract := coalesce(nullif(pg_catalog.current_setting('app.shift_write_contract_version', true), ''), '0')::integer;
  if v_min_client_contract_version > 0 and v_tx_contract < v_min_client_contract_version then
    raise exception using
      errcode = 'PT426',
      message = 'client build is outdated; refresh TipLedger before saving shifts';
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_shift_write_contract_trigger() from public, anon, authenticated, service_role;

drop trigger if exists enforce_shift_write_contract_on_idempotency on public.request_idempotency;
create trigger enforce_shift_write_contract_on_idempotency
before insert or update on public.request_idempotency
for each row
when (new.operation = 'save_shift')
execute function public.enforce_shift_write_contract_trigger();

-- Read-only actor-scoped reconciliation helper: returns a structured JSONB
-- envelope {"status":"found","shift":<response>} for an already-committed
-- save_shift command (exact JSONB hash match) at any gate setting. Returns
-- {"status":"not_found","minClientContractVersion":<n>} ONLY once the server
-- cutoff (min_client_contract_version >= 2) has drained in-flight old writes
-- and blocked further old writes; never returns bare SQL NULL so bodyless 404
-- or empty 200/204 responses can never be mistaken for a confirmed miss.
create or replace function public.lookup_completed_shift_save(p_command jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_id uuid := auth.uid();
  v_household_id uuid;
  v_idempotency_key uuid;
  v_min_client_contract_version integer;
  v_command_hash text;
  v_existing public.request_idempotency%rowtype;
begin
  if v_actor_id is null then
    raise exception using errcode = '42501', message = 'authenticated user is required';
  end if;

  if pg_catalog.jsonb_typeof(p_command) <> 'object' then
    raise exception using errcode = '22023', message = 'command must be an object';
  end if;

  v_household_id := public.require_command_uuid(p_command -> 'householdId', 'householdId');
  v_idempotency_key := public.require_command_uuid(p_command -> 'idempotencyKey', 'idempotencyKey');

  if not public.is_household_editor(v_household_id) then
    raise exception using errcode = '42501', message = 'household editor permission is required';
  end if;

  -- Lock order matches save_shift (shift_write_policy FOR SHARE -> households)
  -- so lookup synchronizes with set_min_shift_write_contract(2) and drains any
  -- in-flight save_shift transaction on this household before deciding a miss.
  select policy.min_client_contract_version
  into v_min_client_contract_version
  from public.shift_write_policy as policy
  where policy.id = true
  for share;

  perform public.lock_financial_household(v_household_id);

  v_command_hash := pg_catalog.encode(extensions.digest(p_command::text, 'sha256'), 'hex');

  select idempotency.*
  into v_existing
  from public.request_idempotency as idempotency
  where idempotency.household_id = v_household_id
    and idempotency.actor_id = v_actor_id
    and idempotency.operation = 'save_shift'
    and idempotency.idempotency_key = v_idempotency_key;

  if found and v_existing.completed_at is not null and v_existing.response is not null then
    if v_existing.command_hash is distinct from v_command_hash then
      raise exception using
        errcode = '23505',
        message = 'idempotency key was already used for a different command';
    end if;
    return pg_catalog.jsonb_build_object(
      'status', 'found',
      'shift', v_existing.response
    );
  end if;

  if v_min_client_contract_version is null then
    raise exception using
      errcode = '55000',
      message = 'shift write policy is missing';
  end if;

  if v_min_client_contract_version < 2 then
    raise exception using
      errcode = '55000',
      message = 'shift write cutoff is not active; wait for cutover drain before retrying';
  end if;

  return pg_catalog.jsonb_build_object(
    'status', 'not_found',
    'minClientContractVersion', v_min_client_contract_version
  );
end;
$$;

revoke all on function public.lookup_completed_shift_save(jsonb) from public, anon;
grant execute on function public.lookup_completed_shift_save(jsonb) to authenticated;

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
  v_client_contract_version integer;
  v_min_client_contract_version integer;
  v_command_hash text;
  v_existing_idempotency public.request_idempotency%rowtype;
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

  if p_command ? 'clientContractVersion' and p_command -> 'clientContractVersion' <> 'null'::jsonb then
    v_client_contract_version := public.require_command_integer(
      p_command -> 'clientContractVersion',
      'clientContractVersion',
      0,
      2147483647
    )::integer;
  else
    v_client_contract_version := 0;
  end if;

  -- Acquire FOR SHARE on shift_write_policy BEFORE checking completed
  -- request_idempotency rows so any replay arriving during cutover drains
  -- behind set_min_shift_write_contract(2) (which itself drains all admitted
  -- gate=0 save_shift transactions) and observes the committed idempotency row
  -- before evaluating PT426. Lock order: shift_write_policy -> households.
  select policy.min_client_contract_version
  into v_min_client_contract_version
  from public.shift_write_policy as policy
  where policy.id = true
  for share;

  -- Reconcile already-committed exact-match replays read-only BEFORE raising
  -- PT426 so a lost-response save committed prior to or during cutover can
  -- still be confirmed without discarding its key or duplicating the shift.
  v_command_hash := pg_catalog.encode(extensions.digest(p_command::text, 'sha256'), 'hex');
  select idempotency.*
  into v_existing_idempotency
  from public.request_idempotency as idempotency
  where idempotency.household_id = v_household_id
    and idempotency.actor_id = v_actor_id
    and idempotency.operation = 'save_shift'
    and idempotency.idempotency_key = v_idempotency_key;

  if found and v_existing_idempotency.completed_at is not null and v_existing_idempotency.response is not null then
    if v_existing_idempotency.command_hash is distinct from v_command_hash then
      raise exception using
        errcode = '23505',
        message = 'idempotency key was already used for a different command';
    end if;
    return v_existing_idempotency.response;
  end if;

  if v_min_client_contract_version is null then
    raise exception using
      errcode = '55000',
      message = 'shift write policy is missing';
  end if;

  if v_min_client_contract_version > 0
    and v_client_contract_version < v_min_client_contract_version then
    raise exception using
      errcode = 'PT426',
      message = 'client build is outdated; refresh TipLedger before saving shifts';
  end if;

  perform pg_catalog.set_config('app.shift_write_contract_version', v_client_contract_version::text, true);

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

revoke all on function public.save_shift(jsonb) from public, anon;
grant execute on function public.save_shift(jsonb) to authenticated;
