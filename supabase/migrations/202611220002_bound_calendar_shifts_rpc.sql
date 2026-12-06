-- Bound and paginate calendar shift reads with a set-based read model.
--
-- Previously list_calendar_shifts accepted arbitrary date spans, called the
-- per-row PL/pgSQL calendar_shift_snapshot() helper for every matching shift
-- (performing multiple child-table queries per row), and returned the entire
-- unpaginated history as one JSONB array.
--
-- 1. Introduce list_calendar_shifts_page (keyset-paginated { shifts, nextCursor,
--    hasMore }) enforcing a strict 366-day maximum span (p_end_date - p_start_date
--    <= 365), canonical finite 4-digit calendar bounds (1900-01-01..9999-12-31),
--    page limit 1..100, and a 5 s statement_timeout.
-- 2. Push status, role, payout-state, and provenance filters down before
--    LIMIT p_limit + 1, then assemble all snapshot fields in a single set-based
--    CTE query over the <= 100 selected shift IDs (eliminating N+1 snapshot calls).
-- 3. Keep list_calendar_shifts(7 args) as a bounded, array-returning compatibility
--    wrapper delegating directly to list_calendar_shifts_page(..., 100, null, null)
--    so cached PWAs and rolled-back Vercel frontends continue working safely while
--    enforcing the exact same 366-day, 100-row, 5 s, set-based bounds.
-- 4. Add composite/partial indexes to keep worst-case bounded scans fast.

create index if not exists shifts_household_work_date_id_idx
  on public.shifts (household_id, work_date desc, id desc);

create index if not exists work_segments_household_shift_idx
  on public.work_segments (household_id, shift_id);

create index if not exists shift_deductions_shift_idx
  on public.shift_deductions (shift_id);

create index if not exists source_entries_household_linked_shift_idx
  on public.source_entries (household_id, linked_entity_id, line_start, line_end, id)
  where linked_entity_type = 'shift';

create index if not exists audit_events_household_entity_shift_idx
  on public.audit_events (household_id, entity_id)
  where entity_type = 'shift';

create index if not exists ledger_transactions_household_shift_active_accrual_idx
  on public.ledger_transactions (household_id, shift_id)
  where kind = 'accrual' and status = 'active';

create index if not exists ledger_allocations_household_accrual_idx
  on public.ledger_allocations (household_id, accrual_transaction_id);

create function public.list_calendar_shifts_page(
  p_household_id uuid,
  p_start_date date,
  p_end_date date,
  p_statuses text[],
  p_roles text[],
  p_payout_state text,
  p_provenance text,
  p_limit integer default 100,
  p_cursor_work_date date default null,
  p_cursor_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set statement_timeout = '5s'
as $$
declare
  c_min_date constant date := date '1900-01-01';
  c_max_date constant date := date '9999-12-31';
  c_max_span_days constant integer := 365; -- 366 inclusive calendar days
  c_max_limit constant integer := 100;
  v_ledger_started_on date;
  v_result jsonb;
begin
  if p_household_id is null
    or p_start_date is null
    or p_end_date is null
    or p_statuses is null
    or p_roles is null then
    raise exception using errcode = '22023', message = 'calendar query is invalid';
  end if;

  if not pg_catalog.isfinite(p_start_date)
    or not pg_catalog.isfinite(p_end_date)
    or p_start_date < c_min_date
    or p_start_date > c_max_date
    or p_end_date < c_min_date
    or p_end_date > c_max_date then
    raise exception using errcode = '22023', message = 'calendar date range is invalid';
  end if;

  if p_start_date > p_end_date then
    raise exception using errcode = '22023', message = 'start date must be on or before end date';
  end if;

  if (p_end_date - p_start_date) > c_max_span_days then
    raise exception using errcode = '22023', message = 'calendar date range cannot exceed 366 days';
  end if;

  if p_limit is null or p_limit < 1 or p_limit > c_max_limit then
    raise exception using errcode = '22023', message = 'calendar page limit is invalid';
  end if;

  if (p_cursor_work_date is null) <> (p_cursor_id is null) then
    raise exception using errcode = '22023', message = 'calendar cursor is invalid';
  end if;

  if p_cursor_work_date is not null and (
    not pg_catalog.isfinite(p_cursor_work_date)
    or p_cursor_work_date < c_min_date
    or p_cursor_work_date > c_max_date
  ) then
    raise exception using errcode = '22023', message = 'calendar cursor is invalid';
  end if;

  if cardinality(p_statuses) = 0
    or exists (select 1 from unnest(p_statuses) as status where status not in ('active', 'deleted')) then
    raise exception using errcode = '22023', message = 'calendar statuses are invalid';
  end if;

  if exists (select 1 from unnest(p_roles) as role where role not in ('normal', 'supervisor')) then
    raise exception using errcode = '22023', message = 'calendar roles are invalid';
  end if;

  if p_payout_state not in ('all', 'outstanding', 'settled')
    or p_provenance not in ('all', 'manual', 'imported', 'corrected') then
    raise exception using errcode = '22023', message = 'calendar filters are invalid';
  end if;

  if auth.uid() is null or not public.is_household_member(p_household_id) then
    raise exception using errcode = '42501', message = 'not permitted to read calendar shifts';
  end if;

  select household.ledger_started_on
  into v_ledger_started_on
  from public.households as household
  where household.id = p_household_id;

  with candidate_shifts as (
    select
      shift.id,
      shift.household_id,
      shift.work_date,
      shift.version,
      shift.status,
      shift.note,
      shift.created_by,
      shift.created_at,
      shift.updated_at,
      row_number() over (order by shift.work_date desc, shift.id desc) as page_position
    from public.shifts as shift
    where shift.household_id = p_household_id
      and shift.work_date between p_start_date and p_end_date
      and shift.status = any(p_statuses)
      and (
        p_cursor_work_date is null
        or shift.work_date < p_cursor_work_date
        or (shift.work_date = p_cursor_work_date and shift.id < p_cursor_id)
      )
      and (
        cardinality(p_roles) = 0
        or exists (
          select 1
          from public.work_segments as segment
          where segment.household_id = p_household_id
            and segment.shift_id = shift.id
            and segment.role = any(p_roles)
        )
      )
      and (
        p_provenance = 'all'
        or (
          p_provenance = 'manual'
          and not exists (
            select 1
            from public.source_entries as entry
            where entry.household_id = p_household_id
              and entry.linked_entity_type = 'shift'
              and entry.linked_entity_id = shift.id
          )
        )
        or (
          p_provenance = 'corrected'
          and exists (
            select 1
            from public.source_entries as entry
            where entry.household_id = p_household_id
              and entry.linked_entity_type = 'shift'
              and entry.linked_entity_id = shift.id
              and pg_catalog.jsonb_typeof(entry.correction -> 'corrections') = 'array'
              and pg_catalog.jsonb_array_length(entry.correction -> 'corrections') > 0
          )
        )
        or (
          p_provenance = 'imported'
          and exists (
            select 1
            from public.source_entries as entry
            where entry.household_id = p_household_id
              and entry.linked_entity_type = 'shift'
              and entry.linked_entity_id = shift.id
          )
          and not exists (
            select 1
            from public.source_entries as entry
            where entry.household_id = p_household_id
              and entry.linked_entity_type = 'shift'
              and entry.linked_entity_id = shift.id
              and pg_catalog.jsonb_typeof(entry.correction -> 'corrections') = 'array'
              and pg_catalog.jsonb_array_length(entry.correction -> 'corrections') > 0
          )
        )
      )
      and (
        p_payout_state = 'all'
        or (
          p_payout_state = 'outstanding'
          and exists (
            select 1
            from public.ledger_transactions as accrual
            where accrual.household_id = p_household_id
              and accrual.shift_id = shift.id
              and accrual.kind = 'accrual'
              and accrual.status = 'active'
              and (v_ledger_started_on is null or accrual.effective_on >= v_ledger_started_on)
              and coalesce((
                select sum(allocation.amount_cents)
                from public.ledger_allocations as allocation
                where allocation.household_id = p_household_id
                  and allocation.accrual_transaction_id = accrual.id
              ), 0) < accrual.signed_amount_cents
          )
        )
        or (
          p_payout_state = 'settled'
          and not exists (
            select 1
            from public.ledger_transactions as accrual
            where accrual.household_id = p_household_id
              and accrual.shift_id = shift.id
              and accrual.kind = 'accrual'
              and accrual.status = 'active'
              and (v_ledger_started_on is null or accrual.effective_on >= v_ledger_started_on)
              and coalesce((
                select sum(allocation.amount_cents)
                from public.ledger_allocations as allocation
                where allocation.household_id = p_household_id
                  and allocation.accrual_transaction_id = accrual.id
              ), 0) < accrual.signed_amount_cents
          )
        )
      )
    order by shift.work_date desc, shift.id desc
    limit p_limit + 1
  ),
  page_shifts as (
    select *
    from candidate_shifts
    where page_position <= p_limit
  ),
  segment_agg as (
    select
      segment.shift_id,
      coalesce(sum(segment.duration_minutes), 0)::bigint as duration_minutes,
      coalesce(sum(segment.duration_minutes::numeric * segment.rate_cents_per_hour::numeric), 0) as wage_numerator,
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
      ) as segments,
      case
        when count(distinct segment.role) = 1 then min(segment.role)
        else 'split'
      end as role_kind,
      coalesce(jsonb_agg(distinct segment.role order by segment.role), '[]'::jsonb) as roles
    from public.work_segments as segment
    where segment.household_id = p_household_id
      and segment.shift_id in (select id from page_shifts)
    group by segment.shift_id
  ),
  tip_rows as (
    select
      tips.shift_id,
      tips.due_back_cents,
      tips.cash_cents
    from public.shift_tips as tips
    where tips.household_id = p_household_id
      and tips.shift_id in (select id from page_shifts)
  ),
  deduction_agg as (
    select
      deduction.shift_id,
      coalesce(sum(deduction.amount_cents), 0)::bigint as deduction_cents,
      min(deduction.reason) as deduction_reason
    from public.shift_deductions as deduction
    where deduction.household_id = p_household_id
      and deduction.shift_id in (select id from page_shifts)
    group by deduction.shift_id
  ),
  source_agg as (
    select
      entry.linked_entity_id as shift_id,
      (array_agg(entry.id order by entry.line_start, entry.line_end, entry.id))[1] as source_entry_id,
      count(*)::integer as source_entry_count,
      coalesce(bool_or(
        pg_catalog.jsonb_typeof(entry.correction -> 'corrections') = 'array'
        and pg_catalog.jsonb_array_length(entry.correction -> 'corrections') > 0
      ), false) as corrected
    from public.source_entries as entry
    where entry.household_id = p_household_id
      and entry.linked_entity_type = 'shift'
      and entry.linked_entity_id in (select id from page_shifts)
    group by entry.linked_entity_id
  ),
  audit_agg as (
    select
      event.entity_id as shift_id,
      count(*)::integer as audit_event_count
    from public.audit_events as event
    where event.household_id = p_household_id
      and event.entity_type = 'shift'
      and event.entity_id in (select id from page_shifts)
    group by event.entity_id
  ),
  page_accruals as (
    select
      accrual.id,
      accrual.shift_id,
      accrual.signed_amount_cents
    from public.ledger_transactions as accrual
    where accrual.household_id = p_household_id
      and accrual.shift_id in (select id from page_shifts)
      and accrual.kind = 'accrual'
      and accrual.status = 'active'
      and (v_ledger_started_on is null or accrual.effective_on >= v_ledger_started_on)
  ),
  accrual_allocations as (
    select
      allocation.accrual_transaction_id,
      coalesce(sum(allocation.amount_cents), 0)::bigint as allocated_cents
    from public.ledger_allocations as allocation
    where allocation.household_id = p_household_id
      and allocation.accrual_transaction_id in (select id from page_accruals)
    group by allocation.accrual_transaction_id
  ),
  outstanding_shifts as (
    select distinct accrual.shift_id
    from page_accruals as accrual
    left join accrual_allocations as allocation_total
      on allocation_total.accrual_transaction_id = accrual.id
    where coalesce(allocation_total.allocated_cents, 0) < accrual.signed_amount_cents
  ),
  rendered as (
    select
      ps.work_date,
      ps.id,
      jsonb_build_object(
        'id', ps.id,
        'householdId', ps.household_id,
        'workDate', ps.work_date,
        'version', ps.version,
        'status', ps.status,
        'note', ps.note,
        'segments', coalesce(seg.segments, '[]'::jsonb),
        'dueBackCents', coalesce(tip.due_back_cents, 0)::bigint,
        'cashCents', coalesce(tip.cash_cents, 0)::bigint,
        'deductionCents', coalesce(ded.deduction_cents, 0)::bigint,
        'deductionReason', ded.deduction_reason,
        'durationMinutes', coalesce(seg.duration_minutes, 0)::bigint,
        'grossWageCents', calc.gross_wage_cents,
        'netWageCents', calc.gross_wage_cents - coalesce(ded.deduction_cents, 0)::bigint,
        'totalTipCents', coalesce(tip.due_back_cents, 0)::bigint + coalesce(tip.cash_cents, 0)::bigint,
        'grossEarningsCents', calc.gross_wage_cents + coalesce(tip.due_back_cents, 0)::bigint + coalesce(tip.cash_cents, 0)::bigint,
        'netRecordedEarningsCents', calc.gross_wage_cents - coalesce(ded.deduction_cents, 0)::bigint + coalesce(tip.due_back_cents, 0)::bigint + coalesce(tip.cash_cents, 0)::bigint,
        'createdBy', ps.created_by,
        'createdAt', ps.created_at,
        'updatedAt', ps.updated_at,
        'sourceEntryId', src.source_entry_id,
        'sourceEntryCount', coalesce(src.source_entry_count, 0)::integer,
        'auditEventCount', coalesce(aud.audit_event_count, 0)::integer,
        'roleKind', coalesce(seg.role_kind, 'split'),
        'roles', coalesce(seg.roles, '[]'::jsonb),
        'corrected', coalesce(src.corrected, false),
        'provenance', case
          when coalesce(src.source_entry_count, 0) = 0 then 'manual'
          when coalesce(src.corrected, false) then 'corrected'
          else 'imported'
        end,
        'payoutState', case
          when out_shift.shift_id is not null then 'outstanding'
          else 'settled'
        end
      ) as snapshot
    from page_shifts as ps
    left join segment_agg as seg on seg.shift_id = ps.id
    left join tip_rows as tip on tip.shift_id = ps.id
    left join deduction_agg as ded on ded.shift_id = ps.id
    left join source_agg as src on src.shift_id = ps.id
    left join audit_agg as aud on aud.shift_id = ps.id
    left join outstanding_shifts as out_shift on out_shift.shift_id = ps.id
    cross join lateral (
      select case
        when coalesce(seg.wage_numerator, 0) >= 0 then floor((coalesce(seg.wage_numerator, 0) + 30) / 60)::bigint
        else -floor((abs(coalesce(seg.wage_numerator, 0)) + 30) / 60)::bigint
      end as gross_wage_cents
    ) as calc
  )
  select jsonb_build_object(
    'shifts', coalesce(
      (select jsonb_agg(r.snapshot order by r.work_date desc, r.id desc) from rendered as r),
      '[]'::jsonb
    ),
    'nextCursor', case
      when exists (select 1 from candidate_shifts where page_position > p_limit) then (
        select jsonb_build_object('workDate', ps.work_date, 'id', ps.id)
        from page_shifts as ps
        where ps.page_position = p_limit
      )
      else 'null'::jsonb
    end,
    'hasMore', exists (select 1 from candidate_shifts where page_position > p_limit)
  )
  into v_result;

  return v_result;
end;
$$;

-- Rollback-safe compatibility wrapper for cached PWAs and earlier Vercel builds:
-- returns a JSON array bounded by the exact same 366-day, 100-row, 5 s,
-- set-based constraints as list_calendar_shifts_page.
create or replace function public.list_calendar_shifts(
  p_household_id uuid,
  p_start_date date,
  p_end_date date,
  p_statuses text[],
  p_roles text[],
  p_payout_state text,
  p_provenance text
)
returns jsonb
language sql
stable
security definer
set search_path = ''
set statement_timeout = '5s'
as $$
  select public.list_calendar_shifts_page(
    p_household_id,
    p_start_date,
    p_end_date,
    p_statuses,
    p_roles,
    p_payout_state,
    p_provenance,
    100,
    null,
    null
  ) -> 'shifts';
$$;

revoke all on function public.list_calendar_shifts_page(uuid, date, date, text[], text[], text, text, integer, date, uuid) from public, anon;
grant execute on function public.list_calendar_shifts_page(uuid, date, date, text[], text[], text, text, integer, date, uuid) to authenticated;
revoke all on function public.list_calendar_shifts(uuid, date, date, text[], text[], text, text) from public, anon;
grant execute on function public.list_calendar_shifts(uuid, date, date, text[], text[], text, text) to authenticated;
