-- Analytics needs the full selected reporting period, not the Home dashboard's
-- intentionally compact seven-point sparkline.  This snapshot applies the same
-- conservative split-shift allocation rules as get_home_report, but returns
-- only chart-ready aggregates.  The browser never joins financial tables or
-- reconstructs reporting values from partial client data.

create or replace function public.require_analytics_safe_integer(p_value numeric)
returns bigint
language plpgsql
volatile
set search_path = ''
as $$
begin
  if p_value is null
    or p_value <> trunc(p_value)
    or p_value not between -9007199254740991 and 9007199254740991 then
    raise exception using errcode = '22023', message = 'analytics report values exceed the safe integer range';
  end if;
  return p_value::bigint;
end;
$$;

revoke all on function public.require_analytics_safe_integer(numeric) from public, anon, authenticated;

create or replace function public.get_analytics_report(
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
  v_report jsonb;
begin
  if p_household_id is null
    or p_start_date is null
    or p_end_date is null
    or p_roles is null
    or p_start_date > p_end_date
    or cardinality(p_roles) > 2
    or exists (select 1 from unnest(p_roles) as role where role not in ('normal', 'supervisor'))
    or cardinality(p_roles) <> (select count(distinct role) from unnest(p_roles) as role) then
    raise exception using errcode = '22023', message = 'analytics report query is invalid';
  end if;

  if auth.uid() is null or not public.is_household_member(p_household_id) then
    raise exception using errcode = '42501', message = 'analytics report is unavailable';
  end if;

  with full_by_shift as (
    select
      shift.id,
      shift.work_date,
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
      gross_wage_cents - deduction_cents + due_back_cents + cash_cents as net_recorded_earnings_cents,
      due_back_cents + cash_cents as total_tip_cents
    from role_filtered_shifts as allocated
  ), monthly_points as (
    select
      to_char(work_date, 'YYYY-MM') as month,
      sum(gross_wage_cents) as gross_wage_cents,
      sum(due_back_cents) as due_back_cents,
      sum(cash_cents) as cash_cents
    from allocated_shifts
    group by to_char(work_date, 'YYYY-MM')
  ), role_hours_points as (
    select 'normal'::text as role, coalesce(sum(selected_normal_minutes), 0) as minutes
    from allocated_shifts
    union all
    select 'supervisor'::text as role, coalesce(sum(selected_supervisor_minutes), 0) as minutes
    from allocated_shifts
  ), daily_earnings as (
    select work_date, sum(net_recorded_earnings_cents) as net_recorded_earnings_cents
    from allocated_shifts
    group by work_date
  ), cumulative_points as (
    select
      work_date,
      sum(net_recorded_earnings_cents) over (
        order by work_date
        rows between unbounded preceding and current row
      ) as cumulative_earnings_cents
    from daily_earnings
  ), weekday_points as (
    select
      extract(isodow from work_date)::integer as weekday,
      round(sum(net_recorded_earnings_cents) / count(*)::numeric) as average_earnings_cents,
      case
        when sum(selected_minutes) = 0 then 0
        else round(sum(total_tip_cents) * 60 / sum(selected_minutes))
      end as tips_per_hour_cents
    from allocated_shifts
    group by extract(isodow from work_date)
  ), ledger_daily as (
    select
      transaction.effective_on as date,
      sum(transaction.signed_amount_cents::numeric) as signed_amount_cents,
      coalesce(sum(transaction.signed_amount_cents::numeric) filter (where transaction.kind = 'accrual'), 0) as accrued_cents,
      coalesce(-sum(transaction.signed_amount_cents::numeric) filter (where transaction.kind = 'payout'), 0) as paid_cents,
      coalesce(-sum(transaction.signed_amount_cents::numeric) filter (
        where transaction.kind = 'adjustment' and transaction.signed_amount_cents < 0
      ), 0) as credit_cents
    from public.households as household
    inner join public.ledger_transactions as transaction
      on transaction.household_id = household.id
      and transaction.status = 'active'
      and transaction.kind <> 'legacy_settlement'
      and household.ledger_started_on is not null
      and transaction.effective_on >= household.ledger_started_on
    where household.id = p_household_id
    group by transaction.effective_on
  ), payout_points as (
    select
      date,
      accrued_cents,
      paid_cents,
      credit_cents,
      sum(signed_amount_cents) over (
        order by date
        rows between unbounded preceding and current row
      ) as balance_cents
    from ledger_daily
  ), safe_values as (
    select selected_minutes as value from allocated_shifts
    union all select gross_wage_cents from allocated_shifts
    union all select deduction_cents from allocated_shifts
    union all select due_back_cents from allocated_shifts
    union all select cash_cents from allocated_shifts
    union all select total_tip_cents from allocated_shifts
    union all select net_recorded_earnings_cents from allocated_shifts
    union all select gross_wage_cents from monthly_points
    union all select due_back_cents from monthly_points
    union all select cash_cents from monthly_points
    union all select minutes from role_hours_points
    union all select net_recorded_earnings_cents from daily_earnings
    union all select cumulative_earnings_cents from cumulative_points
    union all select average_earnings_cents from weekday_points
    union all select tips_per_hour_cents from weekday_points
    union all select signed_amount_cents from ledger_daily
    union all select accrued_cents from payout_points
    union all select paid_cents from payout_points
    union all select credit_cents from payout_points
    union all select balance_cents from payout_points
  ), preflight as (
    select count(public.require_analytics_safe_integer(value)) as checked_count
    from safe_values
  ), monthly as (
    select coalesce(jsonb_agg(
      jsonb_build_object(
        'month', month,
        'grossWageCents', gross_wage_cents::bigint,
        'dueBackCents', due_back_cents::bigint,
        'cashCents', cash_cents::bigint
      ) order by month
    ), '[]'::jsonb) as value
    from monthly_points
  ), role_hours as (
    select coalesce(jsonb_agg(
      jsonb_build_object('role', role, 'minutes', minutes::bigint)
      order by case role when 'normal' then 1 else 2 end
    ), '[]'::jsonb) as value
    from role_hours_points
  ), cumulative as (
    select coalesce(jsonb_agg(
      jsonb_build_object(
        'date', work_date,
        'netRecordedEarningsCents', cumulative_earnings_cents::bigint
      ) order by work_date
    ), '[]'::jsonb) as value
    from cumulative_points
  ), weekday_averages as (
    select coalesce(jsonb_agg(
      jsonb_build_object(
        'weekday', weekday,
        'averageEarningsCents', average_earnings_cents::bigint,
        'tipsPerHourCents', tips_per_hour_cents::bigint
      ) order by weekday
    ), '[]'::jsonb) as value
    from weekday_points
  ), payout_status as (
    select coalesce(jsonb_agg(
      jsonb_build_object(
        'date', date,
        'accruedCents', accrued_cents::bigint,
        'paidCents', paid_cents::bigint,
        'creditCents', credit_cents::bigint,
        'balanceCents', balance_cents::bigint
      ) order by date
    ), '[]'::jsonb) as value
    from payout_points
    where date between p_start_date and p_end_date
  ), contributors as (
    select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', id,
        'workDate', work_date,
        'roleKind', role_kind,
        'selectedMinutes', selected_minutes::bigint,
        'grossWageCents', gross_wage_cents::bigint,
        'deductionCents', deduction_cents::bigint,
        'dueBackCents', due_back_cents::bigint,
        'cashCents', cash_cents::bigint,
        'totalTipCents', total_tip_cents::bigint,
        'netRecordedEarningsCents', net_recorded_earnings_cents::bigint
      ) order by work_date, id
    ), '[]'::jsonb) as value
    from allocated_shifts
  )
  select jsonb_build_object(
    'summary', public.get_home_report(p_household_id, p_start_date, p_end_date, p_roles),
    'monthlyEarnings', monthly.value,
    'hoursByRole', role_hours.value,
    'cumulativeEarnings', cumulative.value,
    'bestDays', weekday_averages.value,
    'payoutStatus', payout_status.value,
    'contributingShifts', contributors.value
  )
  into v_report
  from monthly
  cross join role_hours
  cross join cumulative
  cross join weekday_averages
  cross join payout_status
  cross join contributors
  cross join preflight
  where preflight.checked_count >= 0;

  return v_report;
end;
$$;

revoke all on function public.get_analytics_report(uuid, date, date, text[]) from public, anon;
grant execute on function public.get_analytics_report(uuid, date, date, text[]) to authenticated;
