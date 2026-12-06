-- The payout page consumes one membership-scoped ledger snapshot. It never joins
-- ledger rows in the browser, which prevents mixed-point-in-time balances and
-- keeps balance/running-balance arithmetic on the authoritative server path.

alter table public.ledger_transactions
  add constraint ledger_transactions_signed_amount_safe_integer
  check (
    signed_amount_cents between -9007199254740991 and 9007199254740991
  );

alter table public.ledger_allocations
  add constraint ledger_allocations_amount_safe_integer
  check (
    amount_cents between 1 and 9007199254740991
  );

create function public.get_payout_ledger(p_household_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_balance_cents numeric;
  v_accrued_due_back_cents numeric;
  v_transactions jsonb;
  v_historical_evidence jsonb;
  v_ledger_started_on date;
begin
  if p_household_id is null
    or auth.uid() is null
    or not public.is_household_member(p_household_id) then
    raise exception using errcode = '42501', message = 'payout ledger is unavailable';
  end if;

  select household.ledger_started_on
  into v_ledger_started_on
  from public.households as household
  where household.id = p_household_id;

  select coalesce(sum(transaction.signed_amount_cents), 0)
  into v_balance_cents
  from public.ledger_transactions as transaction
  where transaction.household_id = p_household_id
    and transaction.status = 'active'
    and transaction.kind <> 'legacy_settlement'
    and transaction.effective_on >= v_ledger_started_on;

  select coalesce(sum(transaction.signed_amount_cents), 0)
  into v_accrued_due_back_cents
  from public.ledger_transactions as transaction
  where transaction.household_id = p_household_id
    and transaction.status = 'active'
    and transaction.kind = 'accrual'
    and transaction.effective_on >= v_ledger_started_on;

  if v_balance_cents not between -9007199254740991 and 9007199254740991
    or v_accrued_due_back_cents not between 0 and 9007199254740991 then
    raise exception using errcode = '22023', message = 'payout ledger amounts exceed the safe integer range';
  end if;

  if exists (
    select 1
    from (
      select sum(transaction.signed_amount_cents) over (
        order by transaction.effective_on, transaction.created_at, transaction.id
        rows between unbounded preceding and current row
      ) as running_balance_cents
      from public.ledger_transactions as transaction
      where transaction.household_id = p_household_id
        and transaction.status = 'active'
        and transaction.kind <> 'legacy_settlement'
        and transaction.effective_on >= v_ledger_started_on
    ) as running
    where running.running_balance_cents not between -9007199254740991 and 9007199254740991
  ) then
    raise exception using errcode = '22023', message = 'payout ledger amounts exceed the safe integer range';
  end if;

  with ordered_transactions as (
    select
      transaction.*,
      sum(transaction.signed_amount_cents) over (
        order by transaction.effective_on, transaction.created_at, transaction.id
        rows between unbounded preceding and current row
      ) as running_balance_cents
    from public.ledger_transactions as transaction
    where transaction.household_id = p_household_id
      and transaction.status = 'active'
      and transaction.kind <> 'legacy_settlement'
      and transaction.effective_on >= v_ledger_started_on
  )
  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', transaction.id,
      'householdId', transaction.household_id,
      'effectiveDate', transaction.effective_on,
      'kind', transaction.kind,
      'signedAmountCents', transaction.signed_amount_cents,
      'reason', coalesce(transaction.reason, ''),
      'createdBy', transaction.created_by,
      'createdAt', transaction.created_at,
      'runningBalanceCents', transaction.running_balance_cents::bigint,
      'allocations', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', allocation.id,
            'amountCents', allocation.amount_cents,
            'accrualTransactionId', accrual.id,
            'accrualEffectiveDate', accrual.effective_on
          )
          order by accrual.effective_on, accrual.created_at, accrual.id, allocation.id
        )
        from public.ledger_allocations as allocation
        inner join public.ledger_transactions as accrual
          on accrual.id = allocation.accrual_transaction_id
          and accrual.household_id = allocation.household_id
        where allocation.household_id = p_household_id
          and allocation.payout_transaction_id = transaction.id
      ), '[]'::jsonb)
    )
    order by transaction.effective_on, transaction.created_at, transaction.id
  ), '[]'::jsonb)
  into v_transactions
  from ordered_transactions as transaction;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'recordedCents', (evidence.value ->> 'recordedCents')::bigint,
      'sourceFile', evidence.value ->> 'sourceFile',
      'line', (evidence.value ->> 'line')::integer,
      'text', evidence.value ->> 'text'
    )
    order by run.applied_at, run.id, (evidence.value ->> 'sourceFile'), (evidence.value ->> 'line')::integer
  ), '[]'::jsonb)
  into v_historical_evidence
  from public.import_runs as run
  cross join lateral pg_catalog.jsonb_array_elements(
    case
      when pg_catalog.jsonb_typeof(run.reconciliation -> 'recordedSummaryEvidence') = 'array'
        then run.reconciliation -> 'recordedSummaryEvidence'
      else '[]'::jsonb
    end
  ) as evidence(value)
  where run.household_id = p_household_id
    and run.status = 'applied'
    and evidence.value ->> 'kind' = 'prior_period_adjustment'
    and evidence.value ->> 'comparisonStatus' = 'adjustment_evidence'
    and pg_catalog.jsonb_typeof(evidence.value -> 'recordedCents') = 'number'
    and evidence.value ->> 'recordedCents' ~ '^-?[0-9]+$'
    and (evidence.value ->> 'recordedCents')::numeric between -9007199254740991 and 9007199254740991
    and pg_catalog.jsonb_typeof(evidence.value -> 'sourceFile') = 'string'
    and length(trim(evidence.value ->> 'sourceFile')) > 0
    and pg_catalog.jsonb_typeof(evidence.value -> 'line') = 'number'
    and evidence.value ->> 'line' ~ '^[0-9]+$'
    and (evidence.value ->> 'line')::numeric between 1 and 2147483647
    and pg_catalog.jsonb_typeof(evidence.value -> 'text') = 'string'
    and length(trim(evidence.value ->> 'text')) > 0;

  return jsonb_build_object(
    'ledgerStarted', v_ledger_started_on is not null,
    'ledgerStartedOn', v_ledger_started_on,
    'accruedDueBackCents', v_accrued_due_back_cents::bigint,
    'balanceCents', v_balance_cents::bigint,
    'transactions', v_transactions,
    'historicalEvidence', v_historical_evidence
  );
end;
$$;

revoke all on function public.get_payout_ledger(uuid) from public, anon;
grant execute on function public.get_payout_ledger(uuid) to authenticated;
