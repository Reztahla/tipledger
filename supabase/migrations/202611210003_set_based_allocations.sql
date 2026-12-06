-- Diff desired allocations set-wise, expanding each statement's desired rows once.
create or replace function public.apply_household_allocations(p_household_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_desired jsonb;
  v_deleted integer;
  v_updated integer;
  v_inserted integer;
  v_previous_writes text;
begin
  if not public.household_uses_allocation_rule(p_household_id) then
    raise exception using
      errcode = '55000',
      message = 'this household has not moved to the allocation rule',
      hint = 'public.reallocate_household moves it, with the plan digest of an approved dry run.';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'payout_id', computed.payout_id,
    'claim_id', computed.claim_id,
    'amount_cents', computed.amount_cents
  )), '[]'::jsonb)
  into v_desired
  from (
    select allocation.payout_id, allocation.claim_id, sum(allocation.amount_cents)::bigint as amount_cents
    from public.compute_household_allocations(p_household_id, public.household_payout_targets(p_household_id)) as allocation
    group by allocation.payout_id, allocation.claim_id
  ) as computed;

  v_previous_writes := current_setting('tipledger.allocation_writes', true);
  perform pg_catalog.set_config('tipledger.allocation_writes', 'on', true);

  with wanted as materialized (
    select * from jsonb_to_recordset(v_desired) as desired(payout_id uuid, claim_id uuid, amount_cents bigint)
  ), ranked as (
    select
      allocation.id,
      allocation.payout_transaction_id,
      allocation.accrual_transaction_id,
      row_number() over (
        partition by allocation.payout_transaction_id, allocation.accrual_transaction_id
        order by allocation.created_at, allocation.id
      ) as copy_number
    from public.ledger_allocations as allocation
    where allocation.household_id = p_household_id
  ), removed as (
    select ranked.id
    from ranked
    left join wanted on wanted.payout_id = ranked.payout_transaction_id
      and wanted.claim_id = ranked.accrual_transaction_id
    where ranked.copy_number > 1 or wanted.payout_id is null
  )
  delete from public.ledger_allocations as allocation
  using removed
  where allocation.id = removed.id;
  get diagnostics v_deleted = row_count;

  update public.ledger_allocations as allocation
  set amount_cents = wanted.amount_cents
  from jsonb_to_recordset(v_desired) as wanted(payout_id uuid, claim_id uuid, amount_cents bigint)
  where allocation.household_id = p_household_id
    and allocation.payout_transaction_id = wanted.payout_id
    and allocation.accrual_transaction_id = wanted.claim_id
    and allocation.amount_cents <> wanted.amount_cents;
  get diagnostics v_updated = row_count;

  with wanted as materialized (
    select * from jsonb_to_recordset(v_desired) as desired(payout_id uuid, claim_id uuid, amount_cents bigint)
  )
  insert into public.ledger_allocations (household_id, payout_transaction_id, accrual_transaction_id, amount_cents)
  select p_household_id, wanted.payout_id, wanted.claim_id, wanted.amount_cents
  from wanted
  left join public.ledger_allocations as allocation
    on allocation.household_id = p_household_id
    and allocation.payout_transaction_id = wanted.payout_id
    and allocation.accrual_transaction_id = wanted.claim_id
  where allocation.id is null;
  get diagnostics v_inserted = row_count;

  perform pg_catalog.set_config('tipledger.allocation_writes', coalesce(v_previous_writes, ''), true);

  return jsonb_build_object('inserted', v_inserted, 'updated', v_updated, 'deleted', v_deleted);
end;
$$;

revoke all on function public.apply_household_allocations(uuid) from public, anon, authenticated;
grant execute on function public.apply_household_allocations(uuid) to service_role;
