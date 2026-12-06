-- Calendar reads are deliberately assembled from one server-side statement.
-- Financial figures come from shift_snapshot so the client never combines parent
-- and child rows observed at different points in time.

create function public.calendar_shift_snapshot(p_shift_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_household_id uuid;
  v_source_entry_id uuid;
  v_source_entry_count integer;
  v_corrected boolean;
  v_role_kind text;
  v_roles jsonb;
  v_payout_state text;
  v_audit_event_count integer;
  v_ledger_started_on date;
begin
  select shift.household_id
  into v_household_id
  from public.shifts as shift
  where shift.id = p_shift_id;

  if not found then
    raise exception using errcode = '22023', message = 'shift does not exist';
  end if;

  select household.ledger_started_on
  into v_ledger_started_on
  from public.households as household
  where household.id = v_household_id;

  select
    (array_agg(entry.id order by entry.line_start, entry.line_end, entry.id))[1],
    count(*)::integer,
    coalesce(bool_or(
      jsonb_typeof(entry.correction -> 'corrections') = 'array'
      and jsonb_array_length(entry.correction -> 'corrections') > 0
    ), false)
  into v_source_entry_id, v_source_entry_count, v_corrected
  from public.source_entries as entry
  where entry.household_id = v_household_id
    and entry.linked_entity_type = 'shift'
    and entry.linked_entity_id = p_shift_id;

  select
    case
      when count(distinct segment.role) = 1 then min(segment.role)
      else 'split'
    end,
    coalesce(jsonb_agg(distinct segment.role order by segment.role), '[]'::jsonb)
  into v_role_kind, v_roles
  from public.work_segments as segment
  where segment.household_id = v_household_id
    and segment.shift_id = p_shift_id;

  select case when exists (
    select 1
    from public.ledger_transactions as accrual
    left join lateral (
      select coalesce(sum(allocation.amount_cents), 0) as allocated_cents
      from public.ledger_allocations as allocation
      where allocation.household_id = v_household_id
        and allocation.accrual_transaction_id = accrual.id
    ) as allocation_total on true
    where accrual.household_id = v_household_id
      and accrual.shift_id = p_shift_id
      and accrual.kind = 'accrual'
      and accrual.status = 'active'
      and (v_ledger_started_on is null or accrual.effective_on >= v_ledger_started_on)
      and allocation_total.allocated_cents < accrual.signed_amount_cents
  ) then 'outstanding' else 'settled' end
  into v_payout_state;

  select count(*)::integer
  into v_audit_event_count
  from public.audit_events as event
  where event.household_id = v_household_id
    and event.entity_type = 'shift'
    and event.entity_id = p_shift_id;

  return public.shift_snapshot(p_shift_id) || jsonb_build_object(
    'sourceEntryId', v_source_entry_id,
    'sourceEntryCount', v_source_entry_count,
    'auditEventCount', v_audit_event_count,
    'roleKind', coalesce(v_role_kind, 'split'),
    'roles', v_roles,
    'corrected', v_corrected,
    'provenance', case
      when v_source_entry_count = 0 then 'manual'
      when v_corrected then 'corrected'
      else 'imported'
    end,
    'payoutState', v_payout_state
  );
end;
$$;

create function public.list_calendar_shifts(
  p_household_id uuid,
  p_start_date date,
  p_end_date date,
  p_statuses text[],
  p_roles text[],
  p_payout_state text,
  p_provenance text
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
  if p_household_id is null or p_start_date is null or p_end_date is null or p_statuses is null or p_roles is null then
    raise exception using errcode = '22023', message = 'calendar query is invalid';
  end if;
  if p_start_date > p_end_date then
    raise exception using errcode = '22023', message = 'start date must be on or before end date';
  end if;
  if cardinality(p_statuses) = 0
    or exists (select 1 from unnest(p_statuses) as status where status not in ('active', 'deleted')) then
    raise exception using errcode = '22023', message = 'calendar statuses are invalid';
  end if;
  if exists (select 1 from unnest(p_roles) as role where role not in ('normal', 'supervisor')) then
    raise exception using errcode = '22023', message = 'calendar roles are invalid';
  end if;
  if p_payout_state not in ('all', 'outstanding', 'settled') or p_provenance not in ('all', 'manual', 'imported', 'corrected') then
    raise exception using errcode = '22023', message = 'calendar filters are invalid';
  end if;
  if auth.uid() is null or not public.is_household_member(p_household_id) then
    raise exception using errcode = '42501', message = 'not permitted to read calendar shifts';
  end if;

  with snapshots as (
    select public.calendar_shift_snapshot(shift.id) as snapshot
    from public.shifts as shift
    where shift.household_id = p_household_id
      and shift.work_date between p_start_date and p_end_date
      and shift.status = any(p_statuses)
  )
  select coalesce(jsonb_agg(snapshot order by snapshot ->> 'workDate' desc, snapshot ->> 'id' desc), '[]'::jsonb)
  into v_result
  from snapshots
  where (cardinality(p_roles) = 0 or exists (
    select 1
    from unnest(p_roles) as role
    where snapshot -> 'roles' ? role
  ))
    and (p_payout_state = 'all' or snapshot ->> 'payoutState' = p_payout_state)
    and (p_provenance = 'all' or snapshot ->> 'provenance' = p_provenance);

  return v_result;
end;
$$;

create function public.get_calendar_shift(p_shift_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_authorized_shift_id uuid;
begin
  if p_shift_id is null then
    raise exception using errcode = '22023', message = 'calendar shift id is required';
  end if;
  select shift.id
  into v_authorized_shift_id
  from public.shifts as shift
  inner join public.household_members as membership
    on membership.household_id = shift.household_id
    and membership.user_id = auth.uid()
  where shift.id = p_shift_id;
  if not found then
    raise exception using errcode = '42501', message = 'calendar shift is unavailable';
  end if;

  return public.calendar_shift_snapshot(v_authorized_shift_id);
end;
$$;

revoke all on function public.calendar_shift_snapshot(uuid) from public, anon, authenticated;
revoke all on function public.list_calendar_shifts(uuid, date, date, text[], text[], text, text) from public, anon;
revoke all on function public.get_calendar_shift(uuid) from public, anon;
grant execute on function public.list_calendar_shifts(uuid, date, date, text[], text[], text, text) to authenticated;
grant execute on function public.get_calendar_shift(uuid) to authenticated;
