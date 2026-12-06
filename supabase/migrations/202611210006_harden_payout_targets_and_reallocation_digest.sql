-- Two hardenings of the payout allocation RPCs. Both replace function bodies
-- only; no table, grant or allocation changes.
--
-- 1. planDigest, which reallocate_household compares under the household lock
--    with the digest of the approved dry run, was an MD5 of the allocations
--    the rebuild would write. A change that left those rows alone, such as a
--    later payout that only adds unapplied credit, kept an old approval
--    valid although the totals shown at approval no longer held. It is now a
--    SHA-256 of the whole financial snapshot the dry run shows: the ledger
--    start, every active ledger transaction, the targets the plan uses, the
--    current and the rebuilt allocations, and every total.
-- 2. record_ledger_transaction and set_payout_targets take at most 1000
--    target shift ids and no repeats, checked before the household lock and
--    before any per-shift lookup.

create or replace function public.preview_household_reallocation(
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
  ),
  -- Everything the approval covers, in one canonical document: jsonb sorts
  -- object keys and every array below has a total order.
  snapshot as (
    select jsonb_build_object(
      'format', 'tipledger.reallocation.v2',
      'householdId', p_household_id,
      'ledgerStartedOn', v_started,
      'transactions', coalesce((
        select jsonb_agg(jsonb_build_array(
          transaction.id,
          transaction.version,
          transaction.status,
          transaction.kind,
          transaction.effective_on,
          transaction.signed_amount_cents,
          transaction.shift_id
        ) order by transaction.id)
        from public.ledger_transactions as transaction
        where transaction.household_id = p_household_id
          and transaction.status = 'active'
      ), '[]'::jsonb),
      'targets', coalesce((
        select jsonb_agg(jsonb_build_array(
          lower(entry.key),
          case
            when entry.value ? 'shiftIds' then jsonb_build_object('shiftIds', (
              select jsonb_agg(shift_ids.value order by shift_ids.value)
              from (
                select distinct lower(target.value) as value
                from pg_catalog.jsonb_array_elements_text(entry.value -> 'shiftIds') as target(value)
              ) as shift_ids))
            else jsonb_build_object(
              'fromDate', (entry.value ->> 'fromDate')::date,
              'toDate', (entry.value ->> 'toDate')::date)
          end
        ) order by lower(entry.key))
        from pg_catalog.jsonb_each(coalesce(p_targets, '{}'::jsonb)) as entry
      ), '[]'::jsonb),
      'currentAllocations', coalesce((
        select jsonb_agg(jsonb_build_array(
          allocation.id,
          allocation.payout_transaction_id,
          allocation.accrual_transaction_id,
          allocation.amount_cents
        ) order by allocation.id)
        from public.ledger_allocations as allocation
        where allocation.household_id = p_household_id
      ), '[]'::jsonb),
      'desiredAllocations', coalesce((
        select jsonb_agg(jsonb_build_array(wanted.payout_id, wanted.claim_id, wanted.amount_cents)
          order by wanted.payout_id, wanted.claim_id)
        from desired as wanted
      ), '[]'::jsonb),
      'totals', jsonb_build_object(
        'balanceCents', totals.balance_cents,
        'adjustmentsCents', totals.adjustments_cents,
        'wouldChange', totals.would_change,
        'owedBeforeCents', totals.owed_before_cents,
        'owedAfterCents', totals.owed_after_cents,
        'shiftOwedBeforeCents', totals.shift_owed_before_cents,
        'shiftOwedAfterCents', totals.shift_owed_after_cents,
        'unappliedCreditBeforeCents', totals.unapplied_before_cents,
        'unappliedCreditAfterCents', totals.unapplied_after_cents,
        'staleAllocationBeforeCents', totals.stale_before_cents
      )
    ) as body
    from totals
  )
  select jsonb_build_object(
    'ledgerStartedOn', v_started,
    'balanceCents', totals.balance_cents,
    'adjustmentsCents', totals.adjustments_cents,
    'planDigest', pg_catalog.encode(extensions.digest(pg_catalog.convert_to(snapshot.body::text, 'utf8'), 'sha256'), 'hex'),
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
  from totals
  cross join snapshot;

  return v_result;
end;
$$;

create or replace function public.record_ledger_transaction(p_command jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_id uuid := auth.uid();
  v_household_id uuid;
  v_effective_date date;
  v_kind text;
  v_signed_amount_cents bigint;
  v_reason text;
  v_idempotency_key uuid;
  v_command_hash text;
  v_existing_response jsonb;
  v_transaction public.ledger_transactions%rowtype;
  v_targets jsonb;
  v_accrual record;
  v_remaining_cents bigint;
  v_available_cents bigint;
  v_allocation_cents bigint;
  v_allocation_id uuid;
  v_allocation_ids jsonb := '[]'::jsonb;
  v_previous_writes text;
  v_balance_cents bigint;
  v_response jsonb;
  v_after_state jsonb;
  v_ledger_started_on date;
  v_pre_start_accrual public.ledger_transactions%rowtype;
  v_pre_start_allocated_cents bigint;
  v_pre_start_before jsonb;
  v_pre_start_after jsonb;
begin
  if char_length(p_command ->> 'reason') > 250 then
    raise exception using errcode = '22023', message = 'reason must be at most 250 characters';
  end if;

  if v_actor_id is null then
    raise exception using errcode = '42501', message = 'authenticated user is required';
  end if;

  if pg_catalog.jsonb_typeof(p_command) <> 'object' then
    raise exception using errcode = '22023', message = 'command must be an object';
  end if;

  v_household_id := public.require_command_uuid(p_command -> 'householdId', 'householdId');
  v_effective_date := public.require_command_date(p_command -> 'effectiveDate', 'effectiveDate');
  v_idempotency_key := public.require_command_uuid(p_command -> 'idempotencyKey', 'idempotencyKey');
  v_signed_amount_cents := public.require_command_integer(p_command -> 'signedAmountCents', 'signedAmountCents');

  if pg_catalog.jsonb_typeof(p_command -> 'kind') <> 'string' then
    raise exception using errcode = '22023', message = 'kind must be a string';
  end if;
  v_kind := p_command ->> 'kind';

  if p_command ? 'reason' and p_command -> 'reason' <> 'null'::jsonb then
    if pg_catalog.jsonb_typeof(p_command -> 'reason') <> 'string' then
      raise exception using errcode = '22023', message = 'reason must be a string or null';
    end if;
    v_reason := trim(p_command ->> 'reason');
  end if;

  if v_kind not in ('opening', 'payout', 'adjustment') then
    raise exception using errcode = '22023', message = 'kind must be opening, payout, or adjustment';
  end if;

  if v_kind = 'opening' and v_signed_amount_cents < 0 then
    raise exception using errcode = '22023', message = 'opening signedAmountCents must be non-negative';
  elsif v_kind = 'payout' and v_signed_amount_cents >= 0 then
    raise exception using errcode = '22023', message = 'payout signedAmountCents must be negative';
  elsif v_kind = 'adjustment' and v_signed_amount_cents = 0 then
    raise exception using errcode = '22023', message = 'adjustment signedAmountCents must be non-zero';
  end if;

  if v_kind = 'adjustment' and coalesce(v_reason, '') = '' then
    raise exception using errcode = '22023', message = 'adjustment reason is required';
  end if;

  -- Optional: the shifts or dates a payout is for. Without targets, a payout
  -- settles the oldest claims first.
  if p_command ? 'targets' and p_command -> 'targets' <> 'null'::jsonb then
    if v_kind <> 'payout' then
      raise exception using errcode = '22023', message = 'only a payout can have targets';
    end if;
    v_targets := p_command -> 'targets';
  end if;

  -- Bound and de-duplicate named shifts before the household lock and before
  -- any per-shift lookup.
  if pg_catalog.jsonb_typeof(v_targets) = 'object'
    and pg_catalog.jsonb_typeof(v_targets -> 'shiftIds') = 'array' then
    if pg_catalog.jsonb_array_length(v_targets -> 'shiftIds') > 1000 then
      raise exception using errcode = '22023', message = 'shiftIds must name at most 1000 shifts';
    end if;
    if exists (
      select 1
      from pg_catalog.jsonb_array_elements_text(v_targets -> 'shiftIds') as target(value)
      group by lower(target.value)
      having count(*) > 1
    ) then
      raise exception using errcode = '22023', message = 'shiftIds must not repeat a shift';
    end if;
  end if;

  if not public.is_household_editor(v_household_id) then
    raise exception using errcode = '42501', message = 'ledger commands require editor membership in the target household';
  end if;

  perform public.lock_financial_household(v_household_id);

  v_command_hash := pg_catalog.encode(extensions.digest(p_command::text, 'sha256'), 'hex');
  v_existing_response := public.begin_idempotent_command(
    v_household_id,
    v_actor_id,
    'record_ledger_transaction',
    v_idempotency_key,
    v_command_hash
  );

  if v_existing_response is not null then
    return v_existing_response;
  end if;

  select household.ledger_started_on
  into v_ledger_started_on
  from public.households as household
  where household.id = v_household_id;

  if v_kind = 'opening' then
    if v_ledger_started_on is not null then
      raise exception using errcode = '22023', message = 'live ledger has already started';
    end if;

    for v_pre_start_accrual in
      select transaction.*
      from public.ledger_transactions as transaction
      where transaction.household_id = v_household_id
        and transaction.kind = 'accrual'
        and transaction.status = 'active'
        and transaction.effective_on < v_effective_date
      order by transaction.effective_on, transaction.created_at, transaction.id
      for update
    loop
      select coalesce(sum(allocation.amount_cents), 0)
      into v_pre_start_allocated_cents
      from public.ledger_allocations as allocation
      where allocation.accrual_transaction_id = v_pre_start_accrual.id;

      if v_pre_start_allocated_cents > 0 then
        raise exception using errcode = '23514', message = 'cannot start live ledger with allocated pre-start due-back';
      end if;
    end loop;

    update public.households as household
    set ledger_started_on = v_effective_date
    where household.id = v_household_id
      and household.ledger_started_on is null
    returning household.ledger_started_on into v_ledger_started_on;

    if not found then
      raise exception using errcode = '22023', message = 'live ledger has already started';
    end if;

    for v_pre_start_accrual in
      select transaction.*
      from public.ledger_transactions as transaction
      where transaction.household_id = v_household_id
        and transaction.kind = 'accrual'
        and transaction.status = 'active'
        and transaction.effective_on < v_effective_date
      order by transaction.effective_on, transaction.created_at, transaction.id
      for update
    loop
      v_pre_start_before := public.ledger_transaction_snapshot(v_pre_start_accrual.id);
      update public.ledger_transactions as transaction
      set status = 'voided',
          voided_at = now(),
          voided_by = v_actor_id,
          void_reason = 'accrual predates live ledger start',
          version = transaction.version + 1
      where transaction.id = v_pre_start_accrual.id
      returning * into v_pre_start_accrual;

      v_pre_start_after := public.ledger_transaction_snapshot(v_pre_start_accrual.id);
      perform public.append_financial_audit_event(
        v_household_id,
        'ledger_transaction',
        v_pre_start_accrual.id,
        'update',
        v_pre_start_before,
        v_pre_start_after,
        v_actor_id,
        'accrual predates live ledger start'
      );
    end loop;

    -- A ledger that starts now has no allocations to rebuild, so it follows
    -- the allocation rule from its opening.
    insert into public.ledger_allocation_rule_households (household_id, reason)
    values (v_household_id, 'ledger started under the allocation rule')
    on conflict (household_id) do nothing;
  else
    if v_ledger_started_on is null then
      raise exception using errcode = '22023', message = 'live ledger has not started';
    end if;
    if v_effective_date < v_ledger_started_on then
      raise exception using errcode = '22023', message = 'effectiveDate must be on or after live ledger start';
    end if;
  end if;

  insert into public.ledger_transactions (
    household_id,
    kind,
    effective_on,
    signed_amount_cents,
    reason,
    created_by
  )
  values (
    v_household_id,
    v_kind,
    v_effective_date,
    v_signed_amount_cents,
    nullif(v_reason, ''),
    v_actor_id
  )
  returning * into v_transaction;

  -- On the rule, the ledger trigger has already matched this transaction.
  -- Targets are stored next, and storing them recomputes the match with them.
  -- On the old matching, targets wait for the household's move to the rule.
  if v_targets is not null then
    perform public.validate_payout_targets(v_household_id, jsonb_build_object(v_transaction.id::text, v_targets));
    if v_targets ? 'shiftIds' then
      insert into public.ledger_payout_targets (household_id, payout_transaction_id, shift_id)
      select distinct v_household_id, v_transaction.id, target.value::uuid
      from pg_catalog.jsonb_array_elements_text(v_targets -> 'shiftIds') as target(value);
    else
      insert into public.ledger_payout_targets (household_id, payout_transaction_id, from_date, to_date)
      values (v_household_id, v_transaction.id, (v_targets ->> 'fromDate')::date, (v_targets ->> 'toDate')::date);
    end if;
  end if;

  if v_kind = 'payout' and public.household_uses_allocation_rule(v_household_id) then
    select coalesce(jsonb_agg(to_jsonb(allocation.id) order by claim.effective_on, claim.created_at, claim.id), '[]'::jsonb)
    into v_allocation_ids
    from public.ledger_allocations as allocation
    inner join public.ledger_transactions as claim on claim.id = allocation.accrual_transaction_id
    where allocation.payout_transaction_id = v_transaction.id;
  elsif v_kind = 'payout' then
    -- The old matching, unchanged from 202608070002: once, now, to the oldest
    -- accruals dated on or before the payout.
    v_remaining_cents := -v_signed_amount_cents;
    v_previous_writes := current_setting('tipledger.allocation_writes', true);
    perform pg_catalog.set_config('tipledger.allocation_writes', 'on', true);

    for v_accrual in
      select
        accrual.id,
        accrual.signed_amount_cents,
        coalesce((
          select sum(allocation.amount_cents)
          from public.ledger_allocations as allocation
          where allocation.accrual_transaction_id = accrual.id
        ), 0) as allocated_cents
      from public.ledger_transactions as accrual
      where accrual.household_id = v_household_id
        and accrual.kind = 'accrual'
        and accrual.status = 'active'
        and accrual.signed_amount_cents > 0
        and accrual.effective_on >= v_ledger_started_on
        and accrual.effective_on <= v_effective_date
      order by accrual.effective_on, accrual.created_at, accrual.id
      for update of accrual
    loop
      exit when v_remaining_cents = 0;

      v_available_cents := v_accrual.signed_amount_cents - v_accrual.allocated_cents;
      if v_available_cents <= 0 then
        continue;
      end if;

      v_allocation_cents := least(v_remaining_cents, v_available_cents);
      insert into public.ledger_allocations (
        household_id,
        payout_transaction_id,
        accrual_transaction_id,
        amount_cents
      )
      values (
        v_household_id,
        v_transaction.id,
        v_accrual.id,
        v_allocation_cents
      )
      returning id into v_allocation_id;

      v_allocation_ids := v_allocation_ids || to_jsonb(v_allocation_id);
      v_remaining_cents := v_remaining_cents - v_allocation_cents;
    end loop;

    perform pg_catalog.set_config('tipledger.allocation_writes', coalesce(v_previous_writes, ''), true);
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

  select coalesce(sum(transaction.signed_amount_cents), 0)::bigint
  into v_balance_cents
  from public.ledger_transactions as transaction
  where transaction.household_id = v_household_id
    and transaction.status = 'active'
    and transaction.effective_on >= v_ledger_started_on;

  v_after_state := public.ledger_transaction_snapshot(v_transaction.id);
  v_response := jsonb_build_object(
    'transaction', v_after_state,
    'balanceCents', v_balance_cents,
    'allocationIds', v_allocation_ids
  );

  perform public.append_financial_audit_event(
    v_household_id,
    'ledger_transaction',
    v_transaction.id,
    'insert',
    null,
    v_after_state,
    v_actor_id,
    v_reason
  );
  perform public.complete_idempotent_command(
    v_household_id,
    v_actor_id,
    'record_ledger_transaction',
    v_idempotency_key,
    v_response
  );

  return v_response;
end;
$$;

create or replace function public.set_payout_targets(p_payout_id uuid, p_targets jsonb, p_reason text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_household_id uuid;
  v_before jsonb;
  v_after jsonb;
  v_reason text := coalesce(nullif(trim(p_reason), ''), 'Set payout targets');
begin
  if char_length(p_reason) > 500 then
    raise exception using errcode = '22023', message = 'reason must be at most 500 characters';
  end if;

  -- Bound and de-duplicate named shifts before the household lock and before
  -- any per-shift lookup.
  if pg_catalog.jsonb_typeof(p_targets) = 'object'
    and pg_catalog.jsonb_typeof(p_targets -> 'shiftIds') = 'array' then
    if pg_catalog.jsonb_array_length(p_targets -> 'shiftIds') > 1000 then
      raise exception using errcode = '22023', message = 'shiftIds must name at most 1000 shifts';
    end if;
    if exists (
      select 1
      from pg_catalog.jsonb_array_elements_text(p_targets -> 'shiftIds') as target(value)
      group by lower(target.value)
      having count(*) > 1
    ) then
      raise exception using errcode = '22023', message = 'shiftIds must not repeat a shift';
    end if;
  end if;

  select payout.household_id
  into v_household_id
  from public.ledger_transactions as payout
  where payout.id = p_payout_id
    and payout.kind = 'payout'
    and payout.status = 'active';

  if not found then
    raise exception using errcode = '22023', message = 'targets need an active payout';
  end if;

  perform public.lock_financial_household(v_household_id);
  if p_targets is not null and p_targets <> 'null'::jsonb then
    perform public.validate_payout_targets(v_household_id, jsonb_build_object(p_payout_id::text, p_targets));
  end if;

  v_before := public.household_payout_targets(v_household_id) -> p_payout_id::text;

  delete from public.ledger_payout_targets as target
  where target.payout_transaction_id = p_payout_id;

  if p_targets is not null and p_targets <> 'null'::jsonb then
    if p_targets ? 'shiftIds' then
      insert into public.ledger_payout_targets (household_id, payout_transaction_id, shift_id)
      select distinct v_household_id, p_payout_id, target.value::uuid
      from pg_catalog.jsonb_array_elements_text(p_targets -> 'shiftIds') as target(value);
    else
      insert into public.ledger_payout_targets (household_id, payout_transaction_id, from_date, to_date)
      values (v_household_id, p_payout_id, (p_targets ->> 'fromDate')::date, (p_targets ->> 'toDate')::date);
    end if;
  end if;

  v_after := public.household_payout_targets(v_household_id) -> p_payout_id::text;

  perform public.append_financial_audit_event(
    v_household_id,
    'ledger_payout_targets',
    p_payout_id,
    'update',
    jsonb_build_object('target', v_before),
    jsonb_build_object('target', v_after),
    auth.uid(),
    v_reason
  );

  return jsonb_build_object('payoutId', p_payout_id, 'before', v_before, 'after', v_after);
end;
$$;
