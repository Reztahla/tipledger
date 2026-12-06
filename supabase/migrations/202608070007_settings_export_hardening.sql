-- Financial values cross the PostgREST/JavaScript boundary as JSON numbers.
-- Reject anything that cannot round-trip through Number exactly, rather than
-- allowing a later export or calculation to silently lose cents.
do $$
begin
  if exists (
    select 1
    from public.shift_tips as tips
    where tips.due_back_cents not between 0 and 9007199254740991
       or tips.cash_cents not between 0 and 9007199254740991
  ) then
    raise exception using errcode = '23514', message = 'unsafe existing shift tip cents must be remediated before safe integer constraints are applied';
  end if;

  if exists (
    select 1
    from public.shift_deductions as deduction
    where deduction.amount_cents not between 0 and 9007199254740991
  ) then
    raise exception using errcode = '23514', message = 'unsafe existing shift deduction cents must be remediated before safe integer constraints are applied';
  end if;

  if exists (
    select 1
    from public.work_segments as segment
    where segment.rate_cents_per_hour not between 1 and 9007199254740991
  ) then
    raise exception using errcode = '23514', message = 'unsafe existing work-segment rates must be remediated before safe integer constraints are applied';
  end if;

  if exists (
    select 1
    from public.wage_rates as rate
    where rate.rate_cents_per_hour not between 1 and 9007199254740991
  ) then
    raise exception using errcode = '23514', message = 'unsafe existing wage rates must be remediated before safe integer constraints are applied';
  end if;

  if exists (
    with segment_totals as (
      select
        shift.id,
        coalesce(sum(segment.duration_minutes::numeric * segment.rate_cents_per_hour::numeric), 0) as wage_numerator
      from public.shifts as shift
      left join public.work_segments as segment on segment.shift_id = shift.id
      group by shift.id
    ), shift_totals as (
      select
        segment_totals.id,
        floor((segment_totals.wage_numerator + 30) / 60) as gross_wage_cents,
        coalesce(tips.due_back_cents, 0)::numeric as due_back_cents,
        coalesce(tips.cash_cents, 0)::numeric as cash_cents,
        coalesce(deductions.amount_cents, 0)::numeric as deduction_cents
      from segment_totals
      left join public.shift_tips as tips on tips.shift_id = segment_totals.id
      left join lateral (
        select sum(deduction.amount_cents) as amount_cents
        from public.shift_deductions as deduction
        where deduction.shift_id = segment_totals.id
      ) as deductions on true
    )
    select 1
    from shift_totals
    where gross_wage_cents > 9007199254740991
       or due_back_cents + cash_cents > 9007199254740991
       or gross_wage_cents - deduction_cents not between -9007199254740991 and 9007199254740991
       or gross_wage_cents + due_back_cents + cash_cents > 9007199254740991
       or gross_wage_cents - deduction_cents + due_back_cents + cash_cents not between -9007199254740991 and 9007199254740991
  ) then
    raise exception using errcode = '23514', message = 'unsafe existing shift totals must be remediated before safe integer constraints are applied';
  end if;
end;
$$;

alter table public.shift_tips
  add constraint shift_tips_due_back_cents_safe check (due_back_cents between 0 and 9007199254740991),
  add constraint shift_tips_cash_cents_safe check (cash_cents between 0 and 9007199254740991);

alter table public.shift_deductions
  add constraint shift_deductions_amount_cents_safe check (amount_cents between 0 and 9007199254740991);

alter table public.work_segments
  add constraint work_segments_rate_cents_per_hour_safe check (rate_cents_per_hour between 1 and 9007199254740991);

alter table public.wage_rates
  add constraint wage_rates_rate_cents_per_hour_safe check (rate_cents_per_hour between 1 and 9007199254740991);

-- Audit history is append-only.  A cursor identifies the final visible row of
-- the previous page, so concurrent newer events never create duplicate or
-- skipped older rows.
revoke all on function public.list_audit_events(uuid, text[], text[], integer) from public, anon, authenticated;
drop function public.list_audit_events(uuid, text[], text[], integer);

create function public.list_audit_events(
  p_household_id uuid,
  p_entity_types text[],
  p_operations text[],
  p_limit integer,
  p_cursor_created_at timestamptz default null,
  p_cursor_id uuid default null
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
    or p_limit > 100
    or ((p_cursor_created_at is null) <> (p_cursor_id is null)) then
    raise exception using errcode = '22023', message = 'audit query is invalid';
  end if;

  if auth.uid() is null or not public.is_household_member(p_household_id) then
    raise exception using errcode = '42501', message = 'settings are unavailable';
  end if;

  with selected as (
    select
      audit.*,
      row_number() over (order by audit.created_at desc, audit.id desc) as page_position
    from public.audit_events as audit
    where audit.household_id = p_household_id
      and (cardinality(p_entity_types) = 0 or audit.entity_type = any(p_entity_types))
      and (cardinality(p_operations) = 0 or audit.action = any(p_operations))
      and (
        p_cursor_created_at is null
        or audit.created_at < p_cursor_created_at
        or (audit.created_at = p_cursor_created_at and audit.id < p_cursor_id)
      )
    order by audit.created_at desc, audit.id desc
    limit p_limit + 1
  ), rendered as (
    select
      selected.*,
      jsonb_build_object(
        'id', selected.id,
        'entityType', selected.entity_type,
        'entityId', selected.entity_id,
        'operation', selected.action,
        'beforeState', selected.before_state,
        'afterState', selected.after_state,
        'actor', case
          when profile.id is null then null
          else jsonb_build_object('id', profile.id, 'displayName', profile.display_name)
        end,
        'createdAt', selected.created_at,
        'reason', selected.reason
      ) as event_json
    from selected
    left join public.profiles as profile on profile.id = selected.actor_id
  )
  select jsonb_build_object(
    'events', coalesce(
      jsonb_agg(event_json order by created_at desc, id desc) filter (where page_position <= p_limit),
      '[]'::jsonb
    ),
    'nextCursor', case when count(*) > p_limit then
      (jsonb_agg(jsonb_build_object('createdAt', created_at, 'id', id) order by page_position)
        filter (where page_position = p_limit)) -> 0
      else 'null'::jsonb
    end,
    'hasMore', count(*) > p_limit
  )
  into v_result
  from rendered;

  return v_result;
end;
$$;

revoke all on function public.list_audit_events(uuid, text[], text[], integer, timestamptz, uuid) from public, anon;
grant execute on function public.list_audit_events(uuid, text[], text[], integer, timestamptz, uuid) to authenticated;
