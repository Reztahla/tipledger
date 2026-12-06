-- How payouts are matched to what is owed, computed from scratch.
--
-- The ledger balance never depended on allocations; only the per-shift view did.
-- Before this, a payout was matched once, when it was recorded, to accruals
-- dated on or before it, and any remainder was dropped. Accruals logged later
-- never received that remainder, and a payout could not name the shifts it was
-- for. These functions replace that with one rule, a pure function of the
-- household's current ledger:
--
-- * Claims are what is owed: the opening balance first, then each active shift
--   accrual from the ledger start, oldest first (effective date, then created
--   at, then id).
-- * Credits are active payouts, oldest first in the same order.
-- * First, each payout that names target shifts or a date range settles those
--   accruals, payouts in order and targets oldest first.
-- * Then every payout's remaining credit settles the remaining claims, oldest
--   credit to oldest claim, whatever their dates. A remainder carries forward
--   to accruals logged later.
--
-- Adjustments and legacy settlements stay outside allocation, as before.
-- Because the result depends only on the current rows, recomputing it is
-- idempotent and gives the same answer on every run.

-- p_targets maps a payout id to {"shiftIds": [...]} or
-- {"fromDate": "YYYY-MM-DD", "toDate": "YYYY-MM-DD"}.
create function public.compute_household_allocations(
  p_household_id uuid,
  p_targets jsonb default '{}'::jsonb
)
returns table (payout_id uuid, claim_id uuid, amount_cents bigint)
language plpgsql
stable
set search_path = ''
as $$
declare
  v_started date;
  v_claim_ids uuid[];
  v_claim_shifts uuid[];
  v_claim_dates date[];
  v_claim_left bigint[];
  v_claim_opening boolean[];
  v_credit_ids uuid[];
  v_credit_left bigint[];
  v_claim_count integer;
  v_credit_count integer;
  v_target jsonb;
  v_target_shifts uuid[];
  v_from date;
  v_to date;
  v_amount bigint;
  v_credit integer;
  v_claim integer;
begin
  select household.ledger_started_on
  into v_started
  from public.households as household
  where household.id = p_household_id;

  if v_started is null then
    return;
  end if;

  select
    coalesce(array_agg(claim.id order by claim.is_opening desc, claim.effective_on, claim.created_at, claim.id), '{}'),
    coalesce(array_agg(claim.shift_id order by claim.is_opening desc, claim.effective_on, claim.created_at, claim.id), '{}'),
    coalesce(array_agg(claim.effective_on order by claim.is_opening desc, claim.effective_on, claim.created_at, claim.id), '{}'),
    coalesce(array_agg(claim.signed_amount_cents order by claim.is_opening desc, claim.effective_on, claim.created_at, claim.id), '{}'),
    coalesce(array_agg(claim.is_opening order by claim.is_opening desc, claim.effective_on, claim.created_at, claim.id), '{}')
  into v_claim_ids, v_claim_shifts, v_claim_dates, v_claim_left, v_claim_opening
  from (
    select
      transaction.id,
      transaction.shift_id,
      transaction.effective_on,
      transaction.created_at,
      transaction.signed_amount_cents,
      transaction.kind = 'opening' as is_opening
    from public.ledger_transactions as transaction
    where transaction.household_id = p_household_id
      and transaction.status = 'active'
      and transaction.signed_amount_cents > 0
      and (
        transaction.kind = 'opening'
        or (transaction.kind = 'accrual' and transaction.effective_on >= v_started)
      )
  ) as claim;

  select
    coalesce(array_agg(credit.id order by credit.effective_on, credit.created_at, credit.id), '{}'),
    coalesce(array_agg(-credit.signed_amount_cents order by credit.effective_on, credit.created_at, credit.id), '{}')
  into v_credit_ids, v_credit_left
  from public.ledger_transactions as credit
  where credit.household_id = p_household_id
    and credit.status = 'active'
    and credit.kind = 'payout'
    and credit.signed_amount_cents < 0
    and credit.effective_on >= v_started;

  v_claim_count := coalesce(array_length(v_claim_ids, 1), 0);
  v_credit_count := coalesce(array_length(v_credit_ids, 1), 0);

  -- Targeted payouts settle their own shifts first. The opening balance is
  -- never a target.
  for v_target_credit in 1 .. v_credit_count loop
    v_target := coalesce(p_targets, '{}'::jsonb) -> v_credit_ids[v_target_credit]::text;
    continue when v_target is null or pg_catalog.jsonb_typeof(v_target) <> 'object';

    v_target_shifts := null;
    v_from := null;
    v_to := null;
    if v_target ? 'shiftIds' then
      select coalesce(array_agg(target.value::uuid), '{}')
      into v_target_shifts
      from pg_catalog.jsonb_array_elements_text(v_target -> 'shiftIds') as target(value);
    else
      v_from := (v_target ->> 'fromDate')::date;
      v_to := (v_target ->> 'toDate')::date;
    end if;

    for v_target_claim in 1 .. v_claim_count loop
      exit when v_credit_left[v_target_credit] = 0;
      continue when v_claim_opening[v_target_claim] or v_claim_left[v_target_claim] = 0;
      if v_target_shifts is not null then
        continue when v_claim_shifts[v_target_claim] is null or not (v_claim_shifts[v_target_claim] = any(v_target_shifts));
      else
        continue when v_from is null or v_to is null or v_claim_dates[v_target_claim] < v_from or v_claim_dates[v_target_claim] > v_to;
      end if;

      v_amount := least(v_credit_left[v_target_credit], v_claim_left[v_target_claim]);
      v_credit_left[v_target_credit] := v_credit_left[v_target_credit] - v_amount;
      v_claim_left[v_target_claim] := v_claim_left[v_target_claim] - v_amount;
      payout_id := v_credit_ids[v_target_credit];
      claim_id := v_claim_ids[v_target_claim];
      amount_cents := v_amount;
      return next;
    end loop;
  end loop;

  -- Remaining credit settles remaining claims, oldest to oldest, so nothing is
  -- left unapplied while anything is still owed.
  v_credit := 1;
  v_claim := 1;
  while v_credit <= v_credit_count and v_claim <= v_claim_count loop
    if v_credit_left[v_credit] = 0 then
      v_credit := v_credit + 1;
    elsif v_claim_left[v_claim] = 0 then
      v_claim := v_claim + 1;
    else
      v_amount := least(v_credit_left[v_credit], v_claim_left[v_claim]);
      v_credit_left[v_credit] := v_credit_left[v_credit] - v_amount;
      v_claim_left[v_claim] := v_claim_left[v_claim] - v_amount;
      payout_id := v_credit_ids[v_credit];
      claim_id := v_claim_ids[v_claim];
      amount_cents := v_amount;
      return next;
    end if;
  end loop;
end;
$$;

-- Checks a targets map against the household's active payouts and shifts,
-- and raises on anything malformed, so a mistyped dry run fails loudly.
create function public.validate_payout_targets(p_household_id uuid, p_targets jsonb)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_payout_id text;
  v_target jsonb;
  v_shift_id text;
begin
  if p_targets is null or pg_catalog.jsonb_typeof(p_targets) <> 'object' then
    raise exception using errcode = '22023', message = 'targets must be an object keyed by payout id';
  end if;

  for v_payout_id, v_target in select entry.key, entry.value from pg_catalog.jsonb_each(p_targets) as entry loop
    if v_payout_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      or not exists (
        select 1
        from public.ledger_transactions as payout
        where payout.id = v_payout_id::uuid
          and payout.household_id = p_household_id
          and payout.kind = 'payout'
          and payout.status = 'active'
      ) then
      raise exception using errcode = '22023', message = 'targets name a payout that is not an active payout of this household';
    end if;

    if pg_catalog.jsonb_typeof(v_target) <> 'object' then
      raise exception using errcode = '22023', message = 'each payout target must be an object';
    end if;

    if v_target ? 'shiftIds' then
      if (select count(*) from pg_catalog.jsonb_object_keys(v_target)) <> 1
        or pg_catalog.jsonb_typeof(v_target -> 'shiftIds') <> 'array'
        or pg_catalog.jsonb_array_length(v_target -> 'shiftIds') = 0 then
        raise exception using errcode = '22023', message = 'shiftIds must be a non-empty array on its own';
      end if;
      for v_shift_id in select target.value from pg_catalog.jsonb_array_elements_text(v_target -> 'shiftIds') as target(value) loop
        if v_shift_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          or not exists (
            select 1
            from public.shifts as shift
            where shift.id = v_shift_id::uuid
              and shift.household_id = p_household_id
          ) then
          raise exception using errcode = '22023', message = 'shiftIds must name shifts of this household';
        end if;
      end loop;
    elsif v_target ? 'fromDate' and v_target ? 'toDate' then
      if (select count(*) from pg_catalog.jsonb_object_keys(v_target)) <> 2 then
        raise exception using errcode = '22023', message = 'a date range target takes only fromDate and toDate';
      end if;
      perform public.require_command_date(v_target -> 'fromDate', 'fromDate');
      perform public.require_command_date(v_target -> 'toDate', 'toDate');
      if (v_target ->> 'toDate')::date < (v_target ->> 'fromDate')::date then
        raise exception using errcode = '22023', message = 'toDate must not be before fromDate';
      end if;
    else
      raise exception using errcode = '22023', message = 'a payout target needs shiftIds or fromDate and toDate';
    end if;
  end loop;
end;
$$;

-- A read-only before-and-after view of rebuilding one household's allocations
-- with the targets given. It changes nothing. planDigest fingerprints the
-- allocations the rebuild would write: reallocate_household applies a plan
-- only when given the digest of the dry run that was approved, so it can't
-- apply anything else.
create function public.preview_household_reallocation(
  p_household_id uuid,
  p_targets jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_started date;
  v_result jsonb;
begin
  select household.ledger_started_on
  into v_started
  from public.households as household
  where household.id = p_household_id;

  if not found then
    raise exception using errcode = '22023', message = 'household does not exist';
  end if;

  perform public.validate_payout_targets(p_household_id, coalesce(p_targets, '{}'::jsonb));

  with desired as (
    select computed.payout_id, computed.claim_id, sum(computed.amount_cents)::bigint as amount_cents
    from public.compute_household_allocations(p_household_id, coalesce(p_targets, '{}'::jsonb)) as computed
    group by computed.payout_id, computed.claim_id
  ),
  current_allocations as (
    select
      allocation.payout_transaction_id as payout_id,
      allocation.accrual_transaction_id as claim_id,
      sum(allocation.amount_cents)::bigint as amount_cents
    from public.ledger_allocations as allocation
    where allocation.household_id = p_household_id
    group by allocation.payout_transaction_id, allocation.accrual_transaction_id
  ),
  payouts as (
    select
      payout.id,
      payout.effective_on,
      payout.created_at,
      -payout.signed_amount_cents as amount_cents,
      coalesce((select sum(current_allocation.amount_cents) from current_allocations as current_allocation where current_allocation.payout_id = payout.id), 0)::bigint as before_cents,
      coalesce((select sum(wanted.amount_cents) from desired as wanted where wanted.payout_id = payout.id), 0)::bigint as after_cents
    from public.ledger_transactions as payout
    where payout.household_id = p_household_id
      and payout.kind = 'payout'
      and payout.status = 'active'
      and payout.effective_on >= coalesce(v_started, payout.effective_on)
  ),
  claims as (
    select
      claim.id,
      claim.kind,
      claim.shift_id,
      claim.effective_on,
      claim.created_at,
      claim.signed_amount_cents as amount_cents,
      coalesce((select sum(current_allocation.amount_cents) from current_allocations as current_allocation where current_allocation.claim_id = claim.id), 0)::bigint as before_cents,
      coalesce((select sum(wanted.amount_cents) from desired as wanted where wanted.claim_id = claim.id), 0)::bigint as after_cents
    from public.ledger_transactions as claim
    where claim.household_id = p_household_id
      and claim.status = 'active'
      and claim.signed_amount_cents > 0
      and (claim.kind = 'opening' or (claim.kind = 'accrual' and claim.effective_on >= coalesce(v_started, claim.effective_on)))
  ),
  totals as (
    select
      (select coalesce(sum(transaction.signed_amount_cents), 0)
       from public.ledger_transactions as transaction
       where transaction.household_id = p_household_id
         and transaction.status = 'active'
         and transaction.kind <> 'legacy_settlement'
         and transaction.effective_on >= coalesce(v_started, transaction.effective_on))::bigint as balance_cents,
      (select coalesce(sum(transaction.signed_amount_cents), 0)
       from public.ledger_transactions as transaction
       where transaction.household_id = p_household_id
         and transaction.status = 'active'
         and transaction.kind = 'adjustment'
         and transaction.effective_on >= coalesce(v_started, transaction.effective_on))::bigint as adjustments_cents,
      (select coalesce(sum(payout.amount_cents - payout.before_cents), 0) from payouts as payout)::bigint as unapplied_before_cents,
      (select coalesce(sum(payout.amount_cents - payout.after_cents), 0) from payouts as payout)::bigint as unapplied_after_cents,
      (select coalesce(sum(claim.amount_cents - claim.before_cents), 0) from claims as claim)::bigint as owed_before_cents,
      (select coalesce(sum(claim.amount_cents - claim.after_cents), 0) from claims as claim)::bigint as owed_after_cents,
      (select coalesce(sum(claim.amount_cents - claim.before_cents), 0) from claims as claim where claim.kind = 'accrual')::bigint as shift_owed_before_cents,
      (select coalesce(sum(claim.amount_cents - claim.after_cents), 0) from claims as claim where claim.kind = 'accrual')::bigint as shift_owed_after_cents,
      (select pg_catalog.md5(coalesce(string_agg(
         wanted.payout_id::text || ':' || wanted.claim_id::text || ':' || wanted.amount_cents::text,
         ',' order by wanted.payout_id, wanted.claim_id), '')) from desired as wanted) as plan_digest,
      (exists (
         select wanted.payout_id, wanted.claim_id, wanted.amount_cents from desired as wanted
         except
         select current_allocation.payout_id, current_allocation.claim_id, current_allocation.amount_cents from current_allocations as current_allocation)
       or exists (
         select current_allocation.payout_id, current_allocation.claim_id, current_allocation.amount_cents from current_allocations as current_allocation
         except
         select wanted.payout_id, wanted.claim_id, wanted.amount_cents from desired as wanted)
       or exists (
         select 1 from public.ledger_allocations as allocation
         where allocation.household_id = p_household_id
         group by allocation.payout_transaction_id, allocation.accrual_transaction_id
         having count(*) > 1)) as would_change,
      (select coalesce(sum(current_allocation.amount_cents), 0)
       from current_allocations as current_allocation
       where not exists (select 1 from payouts as payout where payout.id = current_allocation.payout_id)
          or not exists (select 1 from claims as claim where claim.id = current_allocation.claim_id))::bigint as stale_before_cents
  )
  select jsonb_build_object(
    'ledgerStartedOn', v_started,
    'balanceCents', totals.balance_cents,
    'adjustmentsCents', totals.adjustments_cents,
    'planDigest', totals.plan_digest,
    'wouldChange', totals.would_change,
    'before', jsonb_build_object(
      'owedCents', totals.owed_before_cents,
      'shiftOwedCents', totals.shift_owed_before_cents,
      'unappliedCreditCents', totals.unapplied_before_cents,
      'staleAllocationCents', totals.stale_before_cents
    ),
    'after', jsonb_build_object(
      'owedCents', totals.owed_after_cents,
      'shiftOwedCents', totals.shift_owed_after_cents,
      'unappliedCreditCents', totals.unapplied_after_cents,
      'staleAllocationCents', 0
    ),
    'invariants', jsonb_build_object(
      'payoutsWithinAmount', not exists (select 1 from payouts as payout where payout.after_cents > payout.amount_cents),
      'claimsWithinAmount', not exists (select 1 from claims as claim where claim.after_cents > claim.amount_cents),
      'owedMinusUnappliedIsBalance',
        totals.owed_after_cents - totals.unapplied_after_cents = totals.balance_cents - totals.adjustments_cents
    ),
    'payouts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'transactionId', payout.id,
        'effectiveDate', payout.effective_on,
        'amountCents', payout.amount_cents,
        'appliedBeforeCents', payout.before_cents,
        'appliedAfterCents', payout.after_cents,
        'unappliedBeforeCents', payout.amount_cents - payout.before_cents,
        'unappliedAfterCents', payout.amount_cents - payout.after_cents,
        'target', coalesce(p_targets, '{}'::jsonb) -> payout.id::text
      ) order by payout.effective_on, payout.created_at, payout.id)
      from payouts as payout
    ), '[]'::jsonb),
    'claims', coalesce((
      select jsonb_agg(jsonb_build_object(
        'transactionId', claim.id,
        'kind', claim.kind,
        'shiftId', claim.shift_id,
        'effectiveDate', claim.effective_on,
        'amountCents', claim.amount_cents,
        'paidBeforeCents', claim.before_cents,
        'paidAfterCents', claim.after_cents,
        'owedBeforeCents', claim.amount_cents - claim.before_cents,
        'owedAfterCents', claim.amount_cents - claim.after_cents
      ) order by claim.kind = 'opening' desc, claim.effective_on, claim.created_at, claim.id)
      from claims as claim
    ), '[]'::jsonb)
  )
  into v_result
  from totals;

  return v_result;
end;
$$;

revoke all on function public.compute_household_allocations(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.validate_payout_targets(uuid, jsonb) from public, anon, authenticated;
revoke all on function public.preview_household_reallocation(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.compute_household_allocations(uuid, jsonb) to service_role;
grant execute on function public.validate_payout_targets(uuid, jsonb) to service_role;
grant execute on function public.preview_household_reallocation(uuid, jsonb) to service_role;
