-- Financial dates are canonical, finite calendar dates.
--
-- PostgreSQL's date type accepts 'infinity', '-infinity', years past 9999 and
-- many spellings of one day ('2026-9-3', ' 2026-09-03', 'Sep 3 2026'). A
-- non-finite or far-future date stored on a shift, ledger entry or wage rate
-- breaks every household read that orders, ranges or formats it. Commands now
-- take only a four-digit YYYY-MM-DD string naming a real day from 1900-01-01
-- to 9999-12-31, and the tables refuse anything else whatever wrote it.

create or replace function public.require_command_date(p_value jsonb, p_label text)
returns date
language plpgsql
set search_path = ''
as $$
declare
  v_text text;
  v_date date;
begin
  if p_value is null or pg_catalog.jsonb_typeof(p_value) <> 'string' then
    raise exception using errcode = '22023', message = p_label || ' must be an ISO date';
  end if;

  v_text := p_value #>> '{}';
  -- The shape is checked before the cast, so 'infinity', padded text and
  -- five-digit years never reach the date parser.
  if v_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    raise exception using errcode = '22023', message = p_label || ' must be an ISO date';
  end if;

  begin
    v_date := v_text::date;
  exception
    when data_exception then
      raise exception using errcode = '22023', message = p_label || ' must be an ISO date';
  end;

  if not pg_catalog.isfinite(v_date)
    or pg_catalog.to_char(v_date, 'YYYY-MM-DD') <> v_text
    or v_date < date '1900-01-01'
    or v_date > date '9999-12-31' then
    raise exception using errcode = '22023', message = p_label || ' must be an ISO date';
  end if;

  return v_date;
end;
$$;

-- Defense in depth: no writer, service role included, can persist a date the
-- commands would refuse.
alter table public.households
  add constraint households_ledger_started_on_canonical check (
    ledger_started_on is null
    or (isfinite(ledger_started_on) and ledger_started_on >= date '1900-01-01' and ledger_started_on <= date '9999-12-31')
  );

alter table public.wage_rates
  add constraint wage_rates_effective_from_canonical check (
    isfinite(effective_from) and effective_from >= date '1900-01-01' and effective_from <= date '9999-12-31'
  ),
  add constraint wage_rates_effective_to_canonical check (
    effective_to is null
    or (isfinite(effective_to) and effective_to >= date '1900-01-01' and effective_to <= date '9999-12-31')
  );

alter table public.shifts
  add constraint shifts_work_date_canonical check (
    isfinite(work_date) and work_date >= date '1900-01-01' and work_date <= date '9999-12-31'
  );

alter table public.ledger_transactions
  add constraint ledger_transactions_effective_on_canonical check (
    isfinite(effective_on) and effective_on >= date '1900-01-01' and effective_on <= date '9999-12-31'
  );

alter table public.ledger_payout_targets
  add constraint ledger_payout_targets_from_date_canonical check (
    from_date is null
    or (isfinite(from_date) and from_date >= date '1900-01-01' and from_date <= date '9999-12-31')
  ),
  add constraint ledger_payout_targets_to_date_canonical check (
    to_date is null
    or (isfinite(to_date) and to_date >= date '1900-01-01' and to_date <= date '9999-12-31')
  );

alter table public.planned_shifts
  add constraint planned_shifts_work_date_canonical check (
    isfinite(work_date) and work_date >= date '1900-01-01' and work_date <= date '9999-12-31'
  );
