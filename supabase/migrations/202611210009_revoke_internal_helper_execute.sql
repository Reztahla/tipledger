-- EXECUTE on public functions is an allowlist. Postgres gives PUBLIC EXECUTE on
-- every new function, and a hosted Supabase project's default privileges also
-- give it to anon and authenticated by name, so "revoke ... from public, anon"
-- alone leaves an internal SECURITY DEFINER helper callable by any signed-in
-- user through PostgREST. append_financial_audit_event, shift_snapshot and
-- ledger_transaction_snapshot were revoked that way: a signed-in user could
-- forge audit events or read another household's shift and ledger snapshots.
--
-- Internal helpers, trigger functions and service-role functions: no browser
-- role may execute them. service_role's grants are left as they are.
revoke execute on function
  public.append_financial_audit_event(uuid, text, uuid, text, jsonb, jsonb, uuid, text),
  public.shift_snapshot(uuid),
  public.ledger_transaction_snapshot(uuid),
  public.calendar_shift_snapshot(uuid),
  public.wage_rate_snapshot(uuid),
  public.require_command_uuid(jsonb, text),
  public.require_command_date(jsonb, text),
  public.require_command_integer(jsonb, text, bigint, bigint),
  public.require_analytics_safe_integer(numeric),
  public.lock_financial_household(uuid),
  public.begin_idempotent_command(uuid, uuid, text, uuid, text),
  public.complete_idempotent_command(uuid, uuid, text, uuid, jsonb),
  public.initialize_wage_rates(jsonb),
  public.edmonton_local_time(timestamptz),
  public.edmonton_business_date(timestamptz),
  public.edmonton_minute_of_day(timestamptz),
  public.business_minute(integer),
  public.normalize_schedule_feed_url(text),
  public.schedule_feed_status_json(public.schedule_sources),
  public.planned_shift_is_logged(public.planned_shifts),
  public.list_schedule_sync_targets(),
  public.mark_schedule_sync_attempted(uuid, integer),
  public.record_schedule_sync_failure(uuid, integer, text, timestamptz),
  public.apply_schedule_sync(uuid, integer, timestamptz, jsonb),
  public.recompute_planned_shift_times(),
  public.compute_household_allocations(uuid, jsonb),
  public.validate_payout_targets(uuid, jsonb),
  public.preview_household_reallocation(uuid, jsonb),
  public.household_uses_allocation_rule(uuid),
  public.household_payout_targets(uuid),
  public.apply_household_allocations(uuid),
  public.reallocate_household(uuid, text, text),
  public.set_payout_targets(uuid, jsonb, text),
  public.handle_new_user(),
  public.set_updated_at(),
  public.require_segment_for_active_shift(),
  public.prevent_audit_event_mutation(),
  public.prevent_completed_idempotency_mutation(),
  public.broadcast_household_entity_change(),
  public.delete_schedule_feed_secret(),
  public.guard_ledger_allocation_writes(),
  public.reallocate_changed_households()
from public, anon, authenticated;

-- A function a later migration creates starts with no browser-role grant by
-- name. PUBLIC's built-in grant can't be removed for one schema, so each
-- migration still revokes it; the sweep below and the database test catch one
-- that doesn't.
alter default privileges for role postgres in schema public
  revoke execute on functions from anon, authenticated;

-- Sweep every routine in public, whatever created it: PUBLIC and anon keep
-- none, and authenticated keeps only the functions the browser calls and the
-- two membership checks the row-level security policies use.
do $$
declare
  v_browser_signatures constant text[] := array[
    'public.is_household_member(uuid)',
    'public.is_household_editor(uuid)',
    'public.save_shift(jsonb)',
    'public.soft_delete_shift(uuid, integer, text, uuid)',
    'public.restore_shift(uuid, integer, text, uuid)',
    'public.record_ledger_transaction(jsonb)',
    'public.void_ledger_transaction(jsonb)',
    'public.get_payout_ledger(uuid)',
    'public.get_payout_allocations(uuid)',
    'public.list_calendar_shifts(uuid, date, date, text[], text[], text, text)',
    'public.get_calendar_shift(uuid)',
    'public.get_home_report(uuid, date, date, text[])',
    'public.get_analytics_report(uuid, date, date, text[])',
    'public.get_tax_year_summary(uuid, integer)',
    'public.get_canonical_export_dataset(uuid)',
    'public.list_audit_events(uuid, text[], text[], integer, timestamptz, uuid)',
    'public.list_household_members(uuid)',
    'public.list_wage_rates(uuid)',
    'public.create_wage_rate(jsonb)',
    'public.list_planned_shifts(uuid, date, date)',
    'public.get_schedule_feed_status(uuid)',
    'public.set_schedule_feed(jsonb)',
    'public.remove_schedule_feed(uuid)'
  ];
  v_browser_functions oid[] := '{}';
  v_signature text;
  v_function oid;
  v_exposed text;
begin
  foreach v_signature in array v_browser_signatures loop
    v_function := to_regprocedure(v_signature);
    if v_function is null then
      raise exception 'browser function % does not exist', v_signature;
    end if;
    v_browser_functions := v_browser_functions || v_function;
  end loop;

  for v_function in
    select routine.oid
    from pg_catalog.pg_proc as routine
    where routine.pronamespace = 'public'::regnamespace
  loop
    execute format('revoke execute on routine %s from public, anon', v_function::regprocedure);
    if v_function = any (v_browser_functions) then
      execute format('grant execute on routine %s to authenticated', v_function::regprocedure);
    else
      execute format('revoke execute on routine %s from authenticated', v_function::regprocedure);
    end if;
  end loop;

  select string_agg(browser_role.role_name || ' ' || routine.oid::regprocedure::text, ', ')
  into v_exposed
  from pg_catalog.pg_proc as routine
  cross join (values ('anon'), ('authenticated')) as browser_role(role_name)
  where routine.pronamespace = 'public'::regnamespace
    and has_function_privilege(browser_role.role_name, routine.oid, 'execute')
    and not (browser_role.role_name = 'authenticated' and routine.oid = any (v_browser_functions));
  if v_exposed is not null then
    raise exception 'public functions still executable by a browser role: %', v_exposed;
  end if;
end;
$$;
