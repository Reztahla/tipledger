-- Read-only annual tax-filing summary for Canada Federal (CRA T1) and Alberta
-- Provincial (AB428) reconciliation. Aggregates active shifts by Edmonton work
-- date and active ledger transactions by effective_on over a single calendar
-- year (YYYY-01-01 to YYYY-12-31). Uses the exact split-shift gross wage
-- rounding rules of get_analytics_report and keeps cash tips off the ledger.

create or replace function public.get_tax_year_summary(
  p_household_id uuid,
  p_year integer
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_start_date date;
  v_end_date date;
  v_report jsonb;
begin
  if p_household_id is null
    or p_year is null
    or p_year < 1
    or p_year > 9999 then
    raise exception using errcode = '22023', message = 'tax year summary query is invalid';
  end if;

  if auth.uid() is null or not public.is_household_member(p_household_id) then
    raise exception using errcode = '42501', message = 'tax year summary is unavailable';
  end if;

  v_start_date := make_date(p_year, 1, 1);
  v_end_date := make_date(p_year, 12, 31);

  with calendar_months as (
    select
      to_char(make_date(p_year, month_num, 1), 'YYYY-MM') as month,
      month_num
    from generate_series(1, 12) as month_num
  ), full_by_shift as (
    select
      shift.id,
      shift.work_date,
      coalesce(sum(segment.duration_minutes::numeric) filter (where segment.role = 'normal'), 0) as normal_minutes,
      coalesce(sum(segment.duration_minutes::numeric) filter (where segment.role = 'supervisor'), 0) as supervisor_minutes,
      coalesce(sum(segment.duration_minutes::numeric * segment.rate_cents_per_hour::numeric) filter (where segment.role = 'normal'), 0) as normal_wage_numerator,
      sum(segment.duration_minutes::numeric) as full_minutes,
      sum(segment.duration_minutes::numeric * segment.rate_cents_per_hour::numeric) as full_wage_numerator,
      coalesce(tips.due_back_cents, 0)::numeric as due_back_accrued_cents,
      coalesce(tips.cash_cents, 0)::numeric as cash_tips_cents,
      coalesce(deductions.deduction_cents, 0)::numeric as deductions_cents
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
      and shift.work_date between v_start_date and v_end_date
    group by
      shift.id,
      shift.work_date,
      tips.due_back_cents,
      tips.cash_cents,
      deductions.deduction_cents
  ), shift_allocations as (
    select
      to_char(full_shift.work_date, 'YYYY-MM') as month,
      full_shift.normal_minutes,
      full_shift.supervisor_minutes,
      full_shift.full_minutes as total_minutes,
      floor((full_shift.full_wage_numerator + 30) / 60) as total_gross_wage_cents,
      case when full_shift.full_wage_numerator = 0 then 0 else floor(
        (
          floor((full_shift.full_wage_numerator + 30) / 60) * full_shift.normal_wage_numerator * 2
          + full_shift.full_wage_numerator
        ) / (full_shift.full_wage_numerator * 2)
      ) end as normal_gross_wage_cents,
      full_shift.cash_tips_cents,
      full_shift.due_back_accrued_cents,
      full_shift.deductions_cents
    from full_by_shift as full_shift
  ), shift_monthly as (
    select
      month,
      sum(normal_minutes) as normal_minutes,
      sum(supervisor_minutes) as supervisor_minutes,
      sum(total_minutes) as total_minutes,
      sum(normal_gross_wage_cents) as normal_gross_wage_cents,
      sum(total_gross_wage_cents - normal_gross_wage_cents) as supervisor_gross_wage_cents,
      sum(total_gross_wage_cents) as total_gross_wage_cents,
      sum(cash_tips_cents) as cash_tips_cents,
      sum(due_back_accrued_cents) as due_back_accrued_cents,
      sum(deductions_cents) as deductions_cents
    from shift_allocations
    group by month
  ), active_ledger as (
    select
      transaction.id,
      transaction.effective_on,
      transaction.kind,
      transaction.signed_amount_cents::numeric as signed_amount_cents,
      transaction.reason,
      transaction.created_at
    from public.households as household
    inner join public.ledger_transactions as transaction
      on transaction.household_id = household.id
      and transaction.status = 'active'
      and transaction.kind <> 'legacy_settlement'
      and household.ledger_started_on is not null
      and transaction.effective_on >= household.ledger_started_on
    where household.id = p_household_id
  ), ledger_monthly as (
    select
      to_char(effective_on, 'YYYY-MM') as month,
      coalesce(-sum(signed_amount_cents) filter (where kind = 'payout'), 0) as payouts_received_cents,
      coalesce(sum(signed_amount_cents) filter (where kind = 'adjustment'), 0) as adjustments_cents
    from active_ledger
    where effective_on between v_start_date and v_end_date
    group by to_char(effective_on, 'YYYY-MM')
  ), monthly_rows as (
    select
      cm.month,
      coalesce(sm.normal_minutes, 0) as normal_minutes,
      coalesce(sm.supervisor_minutes, 0) as supervisor_minutes,
      coalesce(sm.total_minutes, 0) as total_minutes,
      coalesce(sm.normal_gross_wage_cents, 0) as normal_gross_wage_cents,
      coalesce(sm.supervisor_gross_wage_cents, 0) as supervisor_gross_wage_cents,
      coalesce(sm.total_gross_wage_cents, 0) as total_gross_wage_cents,
      coalesce(sm.cash_tips_cents, 0) as cash_tips_cents,
      coalesce(sm.due_back_accrued_cents, 0) as due_back_accrued_cents,
      coalesce(sm.deductions_cents, 0) as deductions_cents,
      coalesce(lm.payouts_received_cents, 0) as payouts_received_cents,
      coalesce(lm.adjustments_cents, 0) as adjustments_cents
    from calendar_months as cm
    left join shift_monthly as sm on sm.month = cm.month
    left join ledger_monthly as lm on lm.month = cm.month
  ), annual_totals as (
    select
      coalesce(sum(normal_minutes), 0) as normal_minutes,
      coalesce(sum(supervisor_minutes), 0) as supervisor_minutes,
      coalesce(sum(total_minutes), 0) as total_minutes,
      coalesce(sum(normal_gross_wage_cents), 0) as normal_gross_wage_cents,
      coalesce(sum(supervisor_gross_wage_cents), 0) as supervisor_gross_wage_cents,
      coalesce(sum(total_gross_wage_cents), 0) as total_gross_wage_cents,
      coalesce(sum(cash_tips_cents), 0) as cash_tips_cents,
      coalesce(sum(due_back_accrued_cents), 0) as due_back_accrued_cents,
      coalesce(sum(deductions_cents), 0) as deductions_cents,
      coalesce(sum(payouts_received_cents), 0) as payouts_received_cents,
      coalesce(sum(adjustments_cents), 0) as adjustments_cents,
      (
        select coalesce(sum(al.signed_amount_cents), 0)
        from active_ledger as al
        where al.effective_on <= v_end_date
      ) as year_end_balance_cents
    from monthly_rows
  ), payout_event_rows as (
    select
      id,
      effective_on,
      kind,
      case when kind = 'payout' then -signed_amount_cents else signed_amount_cents end as amount_cents,
      reason as note,
      created_at
    from active_ledger
    where effective_on between v_start_date and v_end_date
      and kind in ('payout', 'adjustment')
  ), safe_values as (
    select normal_minutes as value from monthly_rows
    union all select supervisor_minutes from monthly_rows
    union all select total_minutes from monthly_rows
    union all select normal_gross_wage_cents from monthly_rows
    union all select supervisor_gross_wage_cents from monthly_rows
    union all select total_gross_wage_cents from monthly_rows
    union all select cash_tips_cents from monthly_rows
    union all select due_back_accrued_cents from monthly_rows
    union all select deductions_cents from monthly_rows
    union all select payouts_received_cents from monthly_rows
    union all select adjustments_cents from monthly_rows
    union all select normal_minutes from annual_totals
    union all select supervisor_minutes from annual_totals
    union all select total_minutes from annual_totals
    union all select normal_gross_wage_cents from annual_totals
    union all select supervisor_gross_wage_cents from annual_totals
    union all select total_gross_wage_cents from annual_totals
    union all select cash_tips_cents from annual_totals
    union all select due_back_accrued_cents from annual_totals
    union all select deductions_cents from annual_totals
    union all select payouts_received_cents from annual_totals
    union all select adjustments_cents from annual_totals
    union all select year_end_balance_cents from annual_totals
    union all select amount_cents from payout_event_rows
  ), preflight as (
    select count(public.require_analytics_safe_integer(value)) as checked_count
    from safe_values
  ), months_json as (
    select coalesce(jsonb_agg(
      jsonb_build_object(
        'month', month,
        'normalMinutes', normal_minutes::bigint,
        'supervisorMinutes', supervisor_minutes::bigint,
        'totalMinutes', total_minutes::bigint,
        'normalGrossWageCents', normal_gross_wage_cents::bigint,
        'supervisorGrossWageCents', supervisor_gross_wage_cents::bigint,
        'totalGrossWageCents', total_gross_wage_cents::bigint,
        'cashTipsCents', cash_tips_cents::bigint,
        'dueBackAccruedCents', due_back_accrued_cents::bigint,
        'deductionsCents', deductions_cents::bigint,
        'payoutsReceivedCents', payouts_received_cents::bigint,
        'adjustmentsCents', adjustments_cents::bigint
      ) order by month
    ), '[]'::jsonb) as value
    from monthly_rows
  ), payout_events_json as (
    select coalesce(jsonb_agg(
      jsonb_build_object(
        'effectiveOn', effective_on,
        'kind', kind,
        'amountCents', amount_cents::bigint,
        'note', note
      ) order by effective_on, created_at, id
    ), '[]'::jsonb) as value
    from payout_event_rows
  )
  select jsonb_build_object(
    'year', p_year,
    'months', months_json.value,
    'annual', jsonb_build_object(
      'normalMinutes', annual_totals.normal_minutes::bigint,
      'supervisorMinutes', annual_totals.supervisor_minutes::bigint,
      'totalMinutes', annual_totals.total_minutes::bigint,
      'normalGrossWageCents', annual_totals.normal_gross_wage_cents::bigint,
      'supervisorGrossWageCents', annual_totals.supervisor_gross_wage_cents::bigint,
      'totalGrossWageCents', annual_totals.total_gross_wage_cents::bigint,
      'cashTipsCents', annual_totals.cash_tips_cents::bigint,
      'dueBackAccruedCents', annual_totals.due_back_accrued_cents::bigint,
      'deductionsCents', annual_totals.deductions_cents::bigint,
      'payoutsReceivedCents', annual_totals.payouts_received_cents::bigint,
      'adjustmentsCents', annual_totals.adjustments_cents::bigint,
      'yearEndBalanceCents', annual_totals.year_end_balance_cents::bigint
    ),
    'payoutEvents', payout_events_json.value,
    'firstActiveWorkDate', (
      select min(shift.work_date)
      from public.shifts as shift
      where shift.household_id = p_household_id
        and shift.status = 'active'
    ),
    'firstLedgerDate', (
      select min(al.effective_on)
      from active_ledger as al
    )
  )
  into v_report
  from months_json
  cross join annual_totals
  cross join payout_events_json
  cross join preflight
  where preflight.checked_count >= 0;

  return v_report;
end;
$$;

revoke all on function public.get_tax_year_summary(uuid, integer) from public, anon;
grant execute on function public.get_tax_year_summary(uuid, integer) to authenticated;
