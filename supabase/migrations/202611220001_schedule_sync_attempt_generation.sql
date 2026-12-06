-- Atomic per-attempt claim generations for schedule sync.
--
-- Two overlapping sync-schedule runs can list the same source at the same
-- link_version and fetch its feed with different latencies. Previously
-- mark_schedule_sync_attempted returned only a boolean and the result RPCs
-- checked only link_version, so an older slow fetch could overwrite a newer
-- sync result (or record an error over a newer active sync).
--
-- 1. schedule_sources tracks monotonic attempt_generation and
--    completed_attempt_generation counters (both hidden from browser roles).
-- 2. mark_schedule_sync_attempted atomically stamps last_attempted_at and
--    increments attempt_generation, returning the claimed generation (or null
--    when the source is absent or its link_version changed).
-- 3. apply_schedule_sync and record_schedule_sync_failure require the claimed
--    p_attempt_generation and apply only when it matches the latest claim and
--    has not already been settled, preventing both out-of-order overwrites and
--    duplicate/post-commit failure overwrites.
-- 4. Replacing a link via set_schedule_feed advances both link_version and
--    attempt_generation/completed_attempt_generation, invalidating in-flight
--    claims on both axes.

alter table public.schedule_sources
  add column if not exists attempt_generation bigint not null default 0,
  add column if not exists completed_attempt_generation bigint not null default 0;

do $$
begin
  alter table public.schedule_sources
    add constraint schedule_sources_attempt_generation_nonnegative
    check (attempt_generation >= 0);
exception
  when duplicate_object then null;
end;
$$;

do $$
begin
  alter table public.schedule_sources
    add constraint schedule_sources_completed_generation_bounds
    check (completed_attempt_generation >= 0 and completed_attempt_generation <= attempt_generation);
exception
  when duplicate_object then null;
end;
$$;

-- Keep schedule_sources closed to browser roles after adding columns.
revoke all on table public.schedule_sources from public, anon, authenticated;

create or replace function public.set_schedule_feed(p_command jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_id uuid := auth.uid();
  v_household_id uuid;
  v_feed_url text;
  v_host text;
  v_hint text;
  v_source public.schedule_sources%rowtype;
  v_secret_id uuid;
  v_current_url text;
  v_secret_exists boolean;
begin
  if v_actor_id is null then
    raise exception using errcode = '42501', message = 'authenticated user is required';
  end if;

  if pg_catalog.jsonb_typeof(p_command) <> 'object'
    or p_command - array['householdId', 'feedUrl'] <> '{}'::jsonb
    or pg_catalog.jsonb_typeof(p_command -> 'feedUrl') is distinct from 'string' then
    raise exception using errcode = '22023', message = 'schedule feed command is invalid';
  end if;

  v_household_id := public.require_command_uuid(p_command -> 'householdId', 'householdId');

  if not public.is_household_editor(v_household_id) then
    raise exception using errcode = '42501', message = 'schedule feed changes require editor membership in the target household';
  end if;

  v_feed_url := public.normalize_schedule_feed_url(p_command ->> 'feedUrl');
  if v_feed_url is null then
    raise exception using errcode = '22023', message = 'schedule feed link must be a 7shifts calendar link';
  end if;

  v_host := lower(substring(v_feed_url from '^https://([^/]+)/'));
  v_hint := left(v_host, 60) || ' · …' || right(v_feed_url, 4);

  select * into v_source
  from public.schedule_sources as source
  where source.household_id = v_household_id
  for update;

  if found then
    select secret.decrypted_secret into v_current_url
    from vault.decrypted_secrets as secret
    where secret.id = v_source.vault_secret_id;
    v_secret_exists := found;

    -- Saving the same link again keeps its planned shifts and sync state.
    if v_secret_exists and v_current_url = v_feed_url then
      return public.schedule_feed_status_json(v_source);
    end if;

    if v_secret_exists then
      perform vault.update_secret(v_source.vault_secret_id, v_feed_url);
      v_secret_id := v_source.vault_secret_id;
    else
      v_secret_id := vault.create_secret(
        v_feed_url,
        'tipledger_schedule_feed_' || v_household_id::text,
        'TipLedger 7shifts calendar feed link (write-only from the app)'
      );
    end if;
    -- A new link may be a different calendar, possibly with coworkers'
    -- shifts, so every row from the old one goes, past ones included. Bumping
    -- both link_version and attempt_generation invalidates any in-flight sync.
    -- last_attempted_at is kept so replacing a link cannot jump the rotation.
    delete from public.planned_shifts where source_id = v_source.id;
    update public.schedule_sources
    set vault_secret_id = v_secret_id,
        url_hint = v_hint,
        link_version = link_version + 1,
        attempt_generation = attempt_generation + 1,
        completed_attempt_generation = attempt_generation + 1,
        status = 'pending',
        last_synced_at = null,
        last_error_code = null,
        last_event_count = null
    where id = v_source.id
    returning * into v_source;
  else
    v_secret_id := vault.create_secret(
      v_feed_url,
      'tipledger_schedule_feed_' || v_household_id::text,
      'TipLedger 7shifts calendar feed link (write-only from the app)'
    );
    insert into public.schedule_sources (household_id, vault_secret_id, url_hint, created_by)
    values (v_household_id, v_secret_id, v_hint, v_actor_id)
    returning * into v_source;
  end if;

  return public.schedule_feed_status_json(v_source);
end;
$$;

-- Replace the unguarded boolean/link-version-only RPCs so no caller can apply
-- or record a sync result without presenting a claimed attempt generation.
revoke all on function public.mark_schedule_sync_attempted(uuid, integer) from public, anon, authenticated, service_role;
drop function public.mark_schedule_sync_attempted(uuid, integer);

revoke all on function public.record_schedule_sync_failure(uuid, integer, text, timestamptz) from public, anon, authenticated, service_role;
drop function public.record_schedule_sync_failure(uuid, integer, text, timestamptz);

revoke all on function public.apply_schedule_sync(uuid, integer, timestamptz, jsonb) from public, anon, authenticated, service_role;
drop function public.apply_schedule_sync(uuid, integer, timestamptz, jsonb);

-- Service-role only: atomically claims the next attempt generation and stamps
-- last_attempted_at before fetching a feed. Returns null when the source does
-- not exist or its link_version changed since targets were listed.
create function public.mark_schedule_sync_attempted(p_source_id uuid, p_link_version integer)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_attempt_generation bigint;
begin
  if p_source_id is null or p_link_version is null then
    raise exception using errcode = '22023', message = 'schedule sync attempt is invalid';
  end if;

  update public.schedule_sources
  set last_attempted_at = pg_catalog.clock_timestamp(),
      attempt_generation = attempt_generation + 1
  where id = p_source_id
    and link_version = p_link_version
  returning attempt_generation into v_attempt_generation;

  return v_attempt_generation;
end;
$$;

-- Service-role only: records a failure only for the latest unsettled attempt
-- generation on the current link. Returns true if recorded, false if stale.
create function public.record_schedule_sync_failure(
  p_source_id uuid,
  p_link_version integer,
  p_attempt_generation bigint,
  p_error_code text,
  p_attempted_at timestamptz
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_history_window constant interval := interval '35 days';
begin
  if p_source_id is null
    or p_link_version is null
    or p_attempt_generation is null
    or p_attempt_generation < 1
    or p_attempted_at is null then
    raise exception using errcode = '22023', message = 'schedule sync failure is invalid';
  end if;

  -- An unknown code fails the column check rather than storing free text,
  -- which could otherwise carry the feed link into the database. A failure on
  -- a replaced link, a superseded attempt, or an already-settled attempt is
  -- ignored.
  update public.schedule_sources
  set status = 'error',
      last_error_code = p_error_code,
      last_attempted_at = pg_catalog.clock_timestamp(),
      completed_attempt_generation = p_attempt_generation
  where id = p_source_id
    and link_version = p_link_version
    and attempt_generation = p_attempt_generation
    and completed_attempt_generation < p_attempt_generation;

  -- A failed sync still ages out history, for this source only and only when
  -- the failure belongs to its latest unsettled attempt on the current link.
  if found then
    delete from public.planned_shifts as planned
    where planned.source_id = p_source_id
      and planned.starts_at < least(p_attempted_at, pg_catalog.now()) - c_history_window;
    return true;
  end if;

  return false;
end;
$$;

-- Service-role only: applies parsed feed events only for the latest unsettled
-- attempt generation on the current link.
create function public.apply_schedule_sync(
  p_source_id uuid,
  p_link_version integer,
  p_attempt_generation bigint,
  p_fetched_at timestamptz,
  p_events jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_max_retained_shifts constant integer := 2000;
  c_history_window constant interval := interval '35 days';
  v_source public.schedule_sources%rowtype;
  v_event jsonb;
  v_uid text;
  v_starts_at timestamptz;
  v_ends_at timestamptz;
  v_cancelled boolean;
  v_uids text[] := array[]::text[];
  v_retained integer;
  v_new_uids integer;
  v_upserted integer := 0;
  v_vanished integer := 0;
begin
  if p_source_id is null
    or p_link_version is null
    or p_attempt_generation is null
    or p_attempt_generation < 1
    or p_fetched_at is null
    or pg_catalog.jsonb_typeof(p_events) is distinct from 'array'
    or pg_catalog.jsonb_array_length(p_events) > 1000 then
    raise exception using errcode = '22023', message = 'schedule sync payload is invalid';
  end if;

  select * into v_source
  from public.schedule_sources as source
  where source.id = p_source_id
  for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'schedule source not found';
  end if;

  -- Reject if the link changed, a newer attempt claimed this source, or this
  -- attempt was already settled. Nothing is written.
  if v_source.link_version <> p_link_version
    or v_source.attempt_generation <> p_attempt_generation
    or v_source.completed_attempt_generation >= p_attempt_generation then
    return jsonb_build_object('stale', true);
  end if;

  -- Collect and validate every UID before pruning. This lets the cleanup keep
  -- cancellations still present in the current snapshot, and any later error
  -- rolls the whole transaction back without changing retained rows.
  for v_event in select value from pg_catalog.jsonb_array_elements(p_events) loop
    if pg_catalog.jsonb_typeof(v_event) <> 'object'
      or v_event - array['uid', 'startsAt', 'endsAt', 'cancelled'] <> '{}'::jsonb
      or pg_catalog.jsonb_typeof(v_event -> 'uid') is distinct from 'string'
      or pg_catalog.jsonb_typeof(v_event -> 'startsAt') is distinct from 'string'
      or coalesce(pg_catalog.jsonb_typeof(v_event -> 'endsAt'), 'missing') not in ('string', 'null')
      or pg_catalog.jsonb_typeof(v_event -> 'cancelled') is distinct from 'boolean' then
      raise exception using errcode = '22023', message = 'schedule sync event is invalid';
    end if;

    v_uid := v_event ->> 'uid';
    if length(v_uid) not between 1 and 512 then
      raise exception using errcode = '22023', message = 'schedule sync event uid is invalid';
    end if;
    if v_uid = any(v_uids) then
      raise exception using errcode = '22023', message = 'schedule sync events must have unique uids';
    end if;
    v_uids := v_uids || v_uid;

    begin
      v_starts_at := (v_event ->> 'startsAt')::timestamptz;
      v_ends_at := (v_event ->> 'endsAt')::timestamptz;
    exception
      when invalid_datetime_format or datetime_field_overflow then
        raise exception using errcode = '22023', message = 'schedule sync event time is invalid';
    end;
  end loop;

  -- Cancelled rows absent from the new snapshot no longer affect the app, and
  -- planned history older than the supported feed window is no longer needed.
  delete from public.planned_shifts as planned
  where planned.source_id = v_source.id
    and (
      planned.starts_at < p_fetched_at - c_history_window
      or (
        planned.status = 'cancelled'
        and not (planned.external_uid = any(v_uids))
      )
    );

  select pg_catalog.count(*)::integer into v_retained
  from public.planned_shifts as planned
  where planned.source_id = v_source.id;

  select pg_catalog.count(*)::integer into v_new_uids
  from pg_catalog.unnest(v_uids) as incoming(uid)
  where not exists (
    select 1
    from public.planned_shifts as planned
    where planned.source_id = v_source.id
      and planned.external_uid = incoming.uid
  );

  if v_retained + v_new_uids > c_max_retained_shifts then
    raise exception using
      errcode = '54000',
      message = 'schedule sync retained shift limit exceeded';
  end if;

  for v_event in select value from pg_catalog.jsonb_array_elements(p_events) loop
    v_uid := v_event ->> 'uid';
    v_starts_at := (v_event ->> 'startsAt')::timestamptz;
    v_ends_at := (v_event ->> 'endsAt')::timestamptz;

    v_starts_at := date_trunc('minute', v_starts_at);
    v_ends_at := date_trunc('minute', v_ends_at);
    -- An end that is missing, not after the start, a day or more away, or on
    -- the same minute of the clock is not usable for pre-filling, so only the
    -- start is kept.
    if v_ends_at is not null and (
      v_ends_at <= v_starts_at
      or v_ends_at >= v_starts_at + interval '24 hours'
      or public.edmonton_minute_of_day(v_ends_at) = public.edmonton_minute_of_day(v_starts_at)
    ) then
      v_ends_at := null;
    end if;

    v_cancelled := (v_event ->> 'cancelled')::boolean;

    insert into public.planned_shifts (
      household_id,
      source_id,
      external_uid,
      starts_at,
      ends_at,
      work_date,
      start_minute,
      end_minute,
      status,
      cancelled_reason,
      first_seen_at,
      last_seen_at
    )
    values (
      v_source.household_id,
      v_source.id,
      v_uid,
      v_starts_at,
      v_ends_at,
      public.edmonton_business_date(v_starts_at),
      public.edmonton_minute_of_day(v_starts_at),
      case when v_ends_at is null then null else public.edmonton_minute_of_day(v_ends_at) end,
      case when v_cancelled then 'cancelled' else 'scheduled' end,
      case when v_cancelled then 'feed' else null end,
      p_fetched_at,
      p_fetched_at
    )
    on conflict (source_id, external_uid) do update
    set starts_at = excluded.starts_at,
        ends_at = excluded.ends_at,
        work_date = excluded.work_date,
        start_minute = excluded.start_minute,
        end_minute = excluded.end_minute,
        status = excluded.status,
        cancelled_reason = excluded.cancelled_reason,
        last_seen_at = excluded.last_seen_at;

    v_upserted := v_upserted + 1;
  end loop;

  -- A future shift that drops out of the feed was unpublished or reassigned.
  -- Past shifts are left alone because the feed may only cover upcoming ones.
  update public.planned_shifts as planned
  set status = 'cancelled',
      cancelled_reason = 'vanished'
  where planned.source_id = v_source.id
    and planned.status = 'scheduled'
    and planned.starts_at > p_fetched_at
    and not (planned.external_uid = any(v_uids));
  get diagnostics v_vanished = row_count;

  update public.schedule_sources
  set status = 'active',
      last_error_code = null,
      last_attempted_at = pg_catalog.clock_timestamp(),
      last_synced_at = p_fetched_at,
      last_event_count = v_upserted,
      completed_attempt_generation = p_attempt_generation
  where id = v_source.id;

  return jsonb_build_object('stale', false, 'upserted', v_upserted, 'vanished', v_vanished);
end;
$$;

revoke all on function public.set_schedule_feed(jsonb) from public, anon;
grant execute on function public.set_schedule_feed(jsonb) to authenticated;
revoke all on function public.mark_schedule_sync_attempted(uuid, integer) from public, anon, authenticated;
grant execute on function public.mark_schedule_sync_attempted(uuid, integer) to service_role;
revoke all on function public.record_schedule_sync_failure(uuid, integer, bigint, text, timestamptz) from public, anon, authenticated;
grant execute on function public.record_schedule_sync_failure(uuid, integer, bigint, text, timestamptz) to service_role;
revoke all on function public.apply_schedule_sync(uuid, integer, bigint, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.apply_schedule_sync(uuid, integer, bigint, timestamptz, jsonb) to service_role;
