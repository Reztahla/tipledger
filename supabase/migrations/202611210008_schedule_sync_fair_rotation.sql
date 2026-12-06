-- Fair rotation for schedule sync.
--
-- list_schedule_sync_targets returned sources oldest first, and one run of the
-- sync-schedule Edge Function has 45 s for all of them. A few slow
-- feeds at the head of that fixed order used the whole budget on every run, so
-- sources created later were never reached.
--
-- 1. Targets are ordered by last_attempted_at, never-attempted sources first,
--    so each run starts with the sources that have waited longest.
-- 2. mark_schedule_sync_attempted stamps last_attempted_at from the database
--    clock before a feed is fetched, so a run that crashes or is cut off before
--    it records a result still sends that source to the back.
-- 3. apply_schedule_sync and record_schedule_sync_failure stamp
--    last_attempted_at from the database clock rather than the caller's. All
--    three use clock_timestamp(), so stamps written in one transaction still
--    order by when each was written.
-- 4. set_schedule_feed keeps last_attempted_at when a link is replaced, so a
--    household cannot move itself to the front by saving a new link. Feed
--    status still reports no attempt while the new link is pending.

alter table public.schedule_sources add column if not exists last_attempted_at timestamptz;

-- Supabase's default privileges could grant the browser roles new columns;
-- the table stays closed to them.
revoke all on table public.schedule_sources from public, anon, authenticated;

create index if not exists schedule_sources_sync_rotation
  on public.schedule_sources (last_attempted_at asc nulls first, created_at asc, id asc);

create or replace function public.schedule_feed_status_json(p_source public.schedule_sources)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'connected', true,
    'urlHint', p_source.url_hint,
    'status', p_source.status,
    'lastAttemptedAt', case when p_source.status = 'pending' then null else p_source.last_attempted_at end,
    'lastSyncedAt', p_source.last_synced_at,
    'lastErrorCode', p_source.last_error_code,
    'lastEventCount', p_source.last_event_count,
    'updatedAt', p_source.updated_at
  );
$$;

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
    -- shifts, so every row from the old one goes, past ones included. The
    -- version bump turns away a sync still running on the old link.
    -- last_attempted_at is kept: it is the source's place in the sync
    -- rotation, and clearing it would let a household jump the queue by
    -- saving a new link.
    delete from public.planned_shifts where source_id = v_source.id;
    update public.schedule_sources
    set vault_secret_id = v_secret_id,
        url_hint = v_hint,
        link_version = link_version + 1,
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

-- Service-role only: the sync-schedule Edge Function's view of what to fetch,
-- longest-waiting source first.
create or replace function public.list_schedule_sync_targets()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'sourceId', source.id,
    'linkVersion', source.link_version,
    'feedUrl', secret.decrypted_secret
  ) order by source.last_attempted_at asc nulls first, source.created_at asc, source.id asc), '[]'::jsonb)
  from public.schedule_sources as source
  left join vault.decrypted_secrets as secret on secret.id = source.vault_secret_id;
$$;

-- Service-role only: called right before a target's feed is fetched. Returns
-- false when the link has been replaced or removed since the targets were
-- listed, in which case nothing is stamped.
create function public.mark_schedule_sync_attempted(p_source_id uuid, p_link_version integer)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_source_id is null or p_link_version is null then
    raise exception using errcode = '22023', message = 'schedule sync attempt is invalid';
  end if;

  update public.schedule_sources
  set last_attempted_at = pg_catalog.clock_timestamp()
  where id = p_source_id
    and link_version = p_link_version;

  return found;
end;
$$;

create or replace function public.record_schedule_sync_failure(
  p_source_id uuid,
  p_link_version integer,
  p_error_code text,
  p_attempted_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_history_window constant interval := interval '35 days';
begin
  if p_source_id is null or p_link_version is null or p_attempted_at is null then
    raise exception using errcode = '22023', message = 'schedule sync failure is invalid';
  end if;
  -- An unknown code fails the column check rather than storing free text,
  -- which could otherwise carry the feed link into the database. A failure
  -- on a link that has since been replaced is not recorded.
  update public.schedule_sources
  set status = 'error',
      last_error_code = p_error_code,
      last_attempted_at = pg_catalog.clock_timestamp()
  where id = p_source_id
    and link_version = p_link_version;

  -- A failed sync still ages out history, for this source only and only when
  -- the failure belongs to its current link. The cutoff never runs ahead of
  -- the database clock, so a wrong attempt time cannot delete recent rows.
  if found then
    delete from public.planned_shifts as planned
    where planned.source_id = p_source_id
      and planned.starts_at < least(p_attempted_at, pg_catalog.now()) - c_history_window;
  end if;
end;
$$;

create or replace function public.apply_schedule_sync(
  p_source_id uuid,
  p_link_version integer,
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
  if p_source_id is null or p_link_version is null or p_fetched_at is null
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

  -- The link changed after this sync fetched it, so its events may belong to
  -- another calendar. Nothing is written.
  if v_source.link_version <> p_link_version then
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
      last_event_count = v_upserted
  where id = v_source.id;

  return jsonb_build_object('stale', false, 'upserted', v_upserted, 'vanished', v_vanished);
end;
$$;

-- "create or replace" keeps the existing grants; these restate them so this
-- file is complete by itself.
revoke all on function public.schedule_feed_status_json(public.schedule_sources) from public, anon, authenticated;
revoke all on function public.set_schedule_feed(jsonb) from public, anon;
grant execute on function public.set_schedule_feed(jsonb) to authenticated;
revoke all on function public.list_schedule_sync_targets() from public, anon, authenticated;
grant execute on function public.list_schedule_sync_targets() to service_role;
revoke all on function public.mark_schedule_sync_attempted(uuid, integer) from public, anon, authenticated;
grant execute on function public.mark_schedule_sync_attempted(uuid, integer) to service_role;
revoke all on function public.record_schedule_sync_failure(uuid, integer, text, timestamptz) from public, anon, authenticated;
grant execute on function public.record_schedule_sync_failure(uuid, integer, text, timestamptz) to service_role;
revoke all on function public.apply_schedule_sync(uuid, integer, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.apply_schedule_sync(uuid, integer, timestamptz, jsonb) to service_role;
