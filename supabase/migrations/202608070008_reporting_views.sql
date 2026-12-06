-- Home reporting is a single membership-gated server read.  The browser never
-- joins financial tables or derives report values from separately fetched data.
-- Role filters allocate a split shift's persisted whole-shift values on the
-- server. For a split, normal receives its weighted half-up allocation first
-- (wages use segment wage numerators; tips and deductions use minutes), then
-- supervisor receives the exact whole-shift remainder. This makes all money
-- metrics partition-conserving. Shift count remains an inclusion count, so a
-- split shift intentionally appears in both single-role counts.

create function public.get_home_report(
  p_household_id uuid,
  p_start_date date,
  p_end_date date,
  p_roles text[]
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_duration_minutes numeric;
  v_normal_minutes numeric;
  v_supervisor_minutes numeric;
  v_gross_wage_cents numeric;
  v_deduction_cents numeric;
  v_net_wage_cents numeric;
  v_due_back_cents numeric;
  v_cash_cents numeric;
  v_total_tip_cents numeric;
  v_gross_earnings_cents numeric;
  v_net_recorded_earnings_cents numeric;
  v_shift_count numeric;
  v_outstanding_balance_cents numeric;
  v_tips_per_hour_cents numeric;
  v_gross_per_hour_cents numeric;
  v_recent_shift jsonb;
  v_rolling_earnings jsonb;
begin
  if p_household_id is null
    or p_start_date is null
    or p_end_date is null
    or p_roles is null
    or p_start_date > p_end_date
    or cardinality(p_roles) > 2
    or exists (select 1 from unnest(p_roles) as role where role not in ('normal', 'supervisor'))
    or cardinality(p_roles) <> (select count(distinct role) from unnest(p_roles) as role) then
    raise exception using errcode = '22023', message = 'home report query is invalid';
  end if;

  if auth.uid() is null or not public.is_household_member(p_household_id) then
    raise exception using errcode = '42501', message = 'home report is unavailable';
  end if;

  with full_by_shift as (
    select
      shift.id,
      shift.work_date,
      shift.created_at,
      coalesce(sum(segment.duration_minutes::numeric) filter (where segment.role = 'normal'), 0) as normal_minutes,
      coalesce(sum(segment.duration_minutes::numeric) filter (where segment.role = 'supervisor'), 0) as supervisor_minutes,
      coalesce(sum(segment.duration_minutes::numeric * segment.rate_cents_per_hour::numeric) filter (where segment.role = 'normal'), 0) as normal_wage_numerator,
      sum(segment.duration_minutes::numeric) as full_minutes,
      sum(segment.duration_minutes::numeric * segment.rate_cents_per_hour::numeric) as full_wage_numerator,
      case when count(distinct segment.role) = 1 then min(segment.role) else 'split' end as role_kind,
      coalesce(tips.due_back_cents, 0)::numeric as full_due_back_cents,
      coalesce(tips.cash_cents, 0)::numeric as full_cash_cents,
      coalesce(deductions.deduction_cents, 0)::numeric as full_deduction_cents
    from public.shifts as shift
    inner join public.work_segments as segment
      on segment.shift_id = shift.id
      and segment.household_id = shift.household_id
    left join public.shift_tips as tips
      on tips.shift_id = shift.id
      and tips.household_id = shift.household_id
    left join lateral (
      select coalesce(sum(deduction.amount_cents), 0) as deduction_cents
      from public.shift_deductions as deduction
      where deduction.shift_id = shift.id
        and deduction.household_id = shift.household_id
    ) as deductions on true
    where shift.household_id = p_household_id
      and shift.status = 'active'
      and shift.work_date between p_start_date and p_end_date
    group by
      shift.id,
      shift.work_date,
      shift.created_at,
      tips.due_back_cents,
      tips.cash_cents,
      deductions.deduction_cents
  ), canonical_allocations as (
    select
      full_shift.*,
      floor((full_wage_numerator + 30) / 60) as full_gross_wage_cents,
      case when full_wage_numerator = 0 then 0 else floor(
        (
          floor((full_wage_numerator + 30) / 60) * normal_wage_numerator * 2
          + full_wage_numerator
        ) / (full_wage_numerator * 2)
      ) end as normal_gross_wage_cents,
      case when full_minutes = 0 then 0 else floor(
        (full_due_back_cents * normal_minutes * 2 + full_minutes)
        / (full_minutes * 2)
      ) end as normal_due_back_cents,
      case when full_minutes = 0 then 0 else floor(
        (full_cash_cents * normal_minutes * 2 + full_minutes)
        / (full_minutes * 2)
      ) end as normal_cash_cents,
      case when full_minutes = 0 then 0 else floor(
        (full_deduction_cents * normal_minutes * 2 + full_minutes)
        / (full_minutes * 2)
      ) end as normal_deduction_cents
    from full_by_shift as full_shift
  ), role_filtered_shifts as (
    select
      allocation.*,
      case
        when cardinality(p_roles) in (0, 2) then full_minutes
        when p_roles[1] = 'normal' then normal_minutes
        else supervisor_minutes
      end as selected_minutes,
      case
        when cardinality(p_roles) in (0, 2) then normal_minutes
        when p_roles[1] = 'normal' then normal_minutes
        else 0
      end as selected_normal_minutes,
      case
        when cardinality(p_roles) in (0, 2) then supervisor_minutes
        when p_roles[1] = 'supervisor' then supervisor_minutes
        else 0
      end as selected_supervisor_minutes,
      case
        when cardinality(p_roles) in (0, 2) then full_gross_wage_cents
        when p_roles[1] = 'normal' then normal_gross_wage_cents
        else full_gross_wage_cents - normal_gross_wage_cents
      end as gross_wage_cents,
      case
        when cardinality(p_roles) in (0, 2) then full_due_back_cents
        when p_roles[1] = 'normal' then normal_due_back_cents
        else full_due_back_cents - normal_due_back_cents
      end as due_back_cents,
      case
        when cardinality(p_roles) in (0, 2) then full_cash_cents
        when p_roles[1] = 'normal' then normal_cash_cents
        else full_cash_cents - normal_cash_cents
      end as cash_cents,
      case
        when cardinality(p_roles) in (0, 2) then full_deduction_cents
        when p_roles[1] = 'normal' then normal_deduction_cents
        else full_deduction_cents - normal_deduction_cents
      end as deduction_cents
    from canonical_allocations as allocation
    where cardinality(p_roles) in (0, 2)
      or (cardinality(p_roles) = 1 and p_roles[1] = 'normal' and normal_minutes > 0)
      or (cardinality(p_roles) = 1 and p_roles[1] = 'supervisor' and supervisor_minutes > 0)
  ), allocated_shifts as (
    select
      allocated.*,
      gross_wage_cents - deduction_cents as net_wage_cents,
      due_back_cents + cash_cents as total_tip_cents,
      gross_wage_cents + due_back_cents + cash_cents as gross_earnings_cents,
      gross_wage_cents - deduction_cents + due_back_cents + cash_cents as net_recorded_earnings_cents,
      full_gross_wage_cents - full_deduction_cents + full_due_back_cents + full_cash_cents as full_net_recorded_earnings_cents
    from role_filtered_shifts as allocated
  ), aggregates as (
    select
      coalesce(sum(selected_minutes), 0) as duration_minutes,
      coalesce(sum(selected_normal_minutes), 0) as normal_minutes,
      coalesce(sum(selected_supervisor_minutes), 0) as supervisor_minutes,
      coalesce(sum(gross_wage_cents), 0) as gross_wage_cents,
      coalesce(sum(deduction_cents), 0) as deduction_cents,
      coalesce(sum(net_wage_cents), 0) as net_wage_cents,
      coalesce(sum(due_back_cents), 0) as due_back_cents,
      coalesce(sum(cash_cents), 0) as cash_cents,
      coalesce(sum(total_tip_cents), 0) as total_tip_cents,
      coalesce(sum(gross_earnings_cents), 0) as gross_earnings_cents,
      coalesce(sum(net_recorded_earnings_cents), 0) as net_recorded_earnings_cents,
      count(*)::numeric as shift_count
    from allocated_shifts
  ), live_ledger as (
    select coalesce(sum(transaction.signed_amount_cents), 0)::numeric as outstanding_balance_cents
    from public.households as household
    left join public.ledger_transactions as transaction
      on transaction.household_id = household.id
      and transaction.status = 'active'
      and transaction.kind <> 'legacy_settlement'
      and household.ledger_started_on is not null
      and transaction.effective_on >= household.ledger_started_on
    where household.id = p_household_id
  ), latest_shift as (
    select jsonb_build_object(
      'id', id,
      'workDate', work_date,
      'roleKind', role_kind,
      'durationMinutes', full_minutes::bigint,
      'grossWageCents', full_gross_wage_cents::bigint,
      'totalTipCents', (full_due_back_cents + full_cash_cents)::bigint,
      'netRecordedEarningsCents', full_net_recorded_earnings_cents::bigint
    ) as value
    from allocated_shifts
    order by work_date desc, created_at desc, id desc
    limit 1
  ), daily_earnings as (
    select work_date, sum(net_recorded_earnings_cents) as net_recorded_earnings_cents
    from allocated_shifts
    group by work_date
  ), rolling_candidates as (
    select *
    from daily_earnings
    order by work_date desc
    limit 7
  ), rolling as (
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'date', work_date,
          'netRecordedEarningsCents', net_recorded_earnings_cents::bigint
        )
        order by work_date
      ),
      '[]'::jsonb
    ) as value
    from rolling_candidates
  )
  select
    aggregates.duration_minutes,
    aggregates.normal_minutes,
    aggregates.supervisor_minutes,
    aggregates.gross_wage_cents,
    aggregates.deduction_cents,
    aggregates.net_wage_cents,
    aggregates.due_back_cents,
    aggregates.cash_cents,
    aggregates.total_tip_cents,
    aggregates.gross_earnings_cents,
    aggregates.net_recorded_earnings_cents,
    aggregates.shift_count,
    live_ledger.outstanding_balance_cents,
    coalesce((select value from latest_shift), 'null'::jsonb),
    rolling.value
  into
    v_duration_minutes,
    v_normal_minutes,
    v_supervisor_minutes,
    v_gross_wage_cents,
    v_deduction_cents,
    v_net_wage_cents,
    v_due_back_cents,
    v_cash_cents,
    v_total_tip_cents,
    v_gross_earnings_cents,
    v_net_recorded_earnings_cents,
    v_shift_count,
    v_outstanding_balance_cents,
    v_recent_shift,
    v_rolling_earnings
  from aggregates
  cross join live_ledger
  cross join rolling;

  if v_duration_minutes not between 0 and 9007199254740991
    or v_normal_minutes not between 0 and 9007199254740991
    or v_supervisor_minutes not between 0 and 9007199254740991
    or v_gross_wage_cents not between -9007199254740991 and 9007199254740991
    or v_deduction_cents not between 0 and 9007199254740991
    or v_net_wage_cents not between -9007199254740991 and 9007199254740991
    or v_due_back_cents not between 0 and 9007199254740991
    or v_cash_cents not between 0 and 9007199254740991
    or v_total_tip_cents not between 0 and 9007199254740991
    or v_gross_earnings_cents not between -9007199254740991 and 9007199254740991
    or v_net_recorded_earnings_cents not between -9007199254740991 and 9007199254740991
    or v_shift_count not between 0 and 9007199254740991
    or v_outstanding_balance_cents not between -9007199254740991 and 9007199254740991 then
    raise exception using errcode = '22023', message = 'home report values exceed the safe integer range';
  end if;

  v_tips_per_hour_cents := case
    when v_duration_minutes = 0 then null
    else floor((v_total_tip_cents * 60 * 2 + v_duration_minutes) / (v_duration_minutes * 2))
  end;
  v_gross_per_hour_cents := case
    when v_duration_minutes = 0 then null
    else floor((v_gross_earnings_cents * 60 * 2 + v_duration_minutes) / (v_duration_minutes * 2))
  end;

  if coalesce(
    v_tips_per_hour_cents < 0 or v_tips_per_hour_cents > 9007199254740991,
    false
  ) or coalesce(
    v_gross_per_hour_cents < 0 or v_gross_per_hour_cents > 9007199254740991,
    false
  ) then
    raise exception using errcode = '22023', message = 'home report ratios exceed the safe integer range';
  end if;

  return jsonb_build_object(
    'durationMinutes', v_duration_minutes::bigint,
    'normalMinutes', v_normal_minutes::bigint,
    'supervisorMinutes', v_supervisor_minutes::bigint,
    'grossWageCents', v_gross_wage_cents::bigint,
    'deductionCents', v_deduction_cents::bigint,
    'netWageCents', v_net_wage_cents::bigint,
    'dueBackCents', v_due_back_cents::bigint,
    'cashCents', v_cash_cents::bigint,
    'totalTipCents', v_total_tip_cents::bigint,
    'grossEarningsCents', v_gross_earnings_cents::bigint,
    'netRecordedEarningsCents', v_net_recorded_earnings_cents::bigint,
    'shiftCount', v_shift_count::bigint,
    'tipsPerHourCents', v_tips_per_hour_cents::bigint,
    'grossPerHourCents', v_gross_per_hour_cents::bigint,
    'outstandingBalanceCents', v_outstanding_balance_cents::bigint,
    'recentShift', v_recent_shift,
    'rollingEarnings', v_rolling_earnings
  );
end;
$$;

revoke all on function public.get_home_report(uuid, date, date, text[]) from public, anon;
grant execute on function public.get_home_report(uuid, date, date, text[]) to authenticated;
