-- 7shifts Calendar Sync pre-loading. Planned shifts are a read model of the
-- server's own published schedule: they carry no money, never touch the
-- ledger, and become real shifts only when she saves them through the
-- unchanged save_shift RPC.
--
-- The personal feed link is a bearer secret that 7shifts cannot revoke. It is
-- stored only in Supabase Vault; no table, view or RPC callable by the browser
-- returns it. Only the service role (the sync-schedule Edge Function) reads it.

create extension if not exists supabase_vault with schema vault;

create table public.schedule_sources (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  kind text not null default 'ical' check (kind = 'ical'),
  vault_secret_id uuid not null unique,
  url_hint text not null check (length(url_hint) between 1 and 80),
  -- Bumped whenever the link changes, so a sync that fetched the old link
  -- cannot write into the new one.
  link_version integer not null default 1 check (link_version > 0),
  status text not null default 'pending' check (status in ('pending', 'active', 'error')),
  last_attempted_at timestamptz,
  last_synced_at timestamptz,
  last_error_code text check (
    last_error_code is null
    or last_error_code in (
      'feed_link_missing',
      'fetch_failed',
      'fetch_blocked',
      'http_error',
      'redirect_rejected',
      'too_large',
      'not_icalendar',
      'too_many_events',
      'overlapping_events',
      'apply_failed'
    )
  ),
  last_event_count integer check (last_event_count is null or last_event_count >= 0),
  created_by uuid not null references auth.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (household_id),
  unique (id, household_id),
  check ((status = 'error') = (last_error_code is not null))
);

create table public.planned_shifts (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null,
  source_id uuid not null,
  external_uid text not null check (length(external_uid) between 1 and 512),
  starts_at timestamptz not null,
  ends_at timestamptz,
  work_date date not null,
  start_minute integer not null check (start_minute between 0 and 1439),
  end_minute integer check (end_minute between 0 and 1439),
  status text not null default 'scheduled' check (status in ('scheduled', 'cancelled')),
  cancelled_reason text check (cancelled_reason is null or cancelled_reason in ('feed', 'vanished')),
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (source_id, external_uid),
  foreign key (source_id, household_id) references public.schedule_sources (id, household_id) on delete cascade,
  check (ends_at is null or (ends_at > starts_at and ends_at < starts_at + interval '24 hours')),
  check ((ends_at is null) = (end_minute is null)),
  check ((status = 'cancelled') = (cancelled_reason is not null))
);

create index planned_shifts_household_work_date on public.planned_shifts (household_id, work_date);

create trigger set_schedule_sources_updated_at before update on public.schedule_sources
  for each row execute function public.set_updated_at();
create trigger set_planned_shifts_updated_at before update on public.planned_shifts
  for each row execute function public.set_updated_at();

-- The link goes with its source, including when a household is deleted and
-- the source goes by cascade.
create function public.delete_schedule_feed_secret()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from vault.secrets where id = old.vault_secret_id;
  return old;
end;
$$;

create trigger delete_schedule_feed_secret after delete on public.schedule_sources
  for each row execute function public.delete_schedule_feed_secret();

alter table public.schedule_sources enable row level security;
alter table public.planned_shifts enable row level security;

-- Source metadata is read only through get_schedule_feed_status, so the
-- browser never sees the Vault secret ID. Planned shifts are readable by
-- household members and writable only by the service-role sync.
create policy "household members select planned shifts" on public.planned_shifts
  for select to authenticated using (public.is_household_member(household_id));

revoke all on table public.schedule_sources from public, anon, authenticated;
revoke all on table public.planned_shifts from public, anon, authenticated;
grant select on table public.planned_shifts to authenticated;
grant select, insert, update, delete on table public.schedule_sources to service_role;
grant select, insert, update, delete on table public.planned_shifts to service_role;

-- The Edmonton business date for a planned start. It mirrors
-- edmontonShiftDate in src/features/analytics/range.ts: a shift starting
-- before 06:00 Edmonton time belongs to the previous day.
create function public.edmonton_business_date(p_instant timestamptz)
returns date
language sql
immutable
set search_path = ''
as $$
  select ((p_instant at time zone 'America/Edmonton') - interval '6 hours')::date;
$$;

create function public.edmonton_minute_of_day(p_instant timestamptz)
returns integer
language sql
immutable
set search_path = ''
as $$
  select (
    extract(hour from (p_instant at time zone 'America/Edmonton'))::integer * 60
    + extract(minute from (p_instant at time zone 'America/Edmonton'))::integer
  );
$$;

-- Accepts only a 7shifts host over https (webcal:// is rewritten to https://),
-- with no credentials, port or whitespace. Returns null when the link is
-- unacceptable.
create function public.normalize_schedule_feed_url(p_url text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_url text := btrim(coalesce(p_url, ''));
begin
  if length(v_url) = 0 or length(v_url) > 2048 then
    return null;
  end if;
  if lower(left(v_url, 9)) = 'webcal://' then
    v_url := 'https://' || substr(v_url, 10);
  end if;
  if v_url !~* '^https://([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)*7shifts\.com/[!-~]+$' then
    return null;
  end if;
  return v_url;
end;
$$;

create function public.schedule_feed_status_json(p_source public.schedule_sources)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'connected', true,
    'urlHint', p_source.url_hint,
    'status', p_source.status,
    'lastAttemptedAt', p_source.last_attempted_at,
    'lastSyncedAt', p_source.last_synced_at,
    'lastErrorCode', p_source.last_error_code,
    'lastEventCount', p_source.last_event_count,
    'updatedAt', p_source.updated_at
  );
$$;

create function public.set_schedule_feed(p_command jsonb)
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
    delete from public.planned_shifts where source_id = v_source.id;
    update public.schedule_sources
    set vault_secret_id = v_secret_id,
        url_hint = v_hint,
        link_version = link_version + 1,
        status = 'pending',
        last_attempted_at = null,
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

create function public.remove_schedule_feed(p_household_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception using errcode = '42501', message = 'authenticated user is required';
  end if;
  if p_household_id is null or not public.is_household_editor(p_household_id) then
    raise exception using errcode = '42501', message = 'schedule feed changes require editor membership in the target household';
  end if;

  -- delete_schedule_feed_secret deletes the link from Vault.
  delete from public.schedule_sources as source
  where source.household_id = p_household_id;

  return jsonb_build_object('connected', false);
end;
$$;

create function public.get_schedule_feed_status(p_household_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_source public.schedule_sources%rowtype;
begin
  if p_household_id is null or auth.uid() is null or not public.is_household_member(p_household_id) then
    raise exception using errcode = '42501', message = 'schedule feed is unavailable';
  end if;

  select * into v_source
  from public.schedule_sources as source
  where source.household_id = p_household_id;

  if not found then
    return jsonb_build_object('connected', false);
  end if;
  return public.schedule_feed_status_json(v_source);
end;
$$;

-- Minutes from the start of a business day (06:00 Edmonton time) for a
-- clock minute on that day: a minute before 06:00 belongs after midnight.
create function public.business_minute(p_clock_minute integer)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case when p_clock_minute < 360 then p_clock_minute + 1440 else p_clock_minute end;
$$;

-- A planned shift counts as logged when an active shift on the same business
-- date has a work segment overlapping its planned hours, so a lunch and a
-- dinner on one date are tracked separately. A planned shift without an end
-- is logged when a segment covers its start.
create function public.planned_shift_is_logged(p_planned public.planned_shifts)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from public.shifts as shift
    join public.work_segments as segment
      on segment.shift_id = shift.id
     and segment.household_id = shift.household_id
    cross join lateral (
      select
        public.business_minute(p_planned.start_minute) as planned_start,
        public.business_minute(p_planned.start_minute) + coalesce(
          (extract(epoch from (p_planned.ends_at - p_planned.starts_at)) / 60)::integer,
          1
        ) as planned_end,
        public.business_minute(segment.start_minute) as segment_start,
        public.business_minute(segment.start_minute) + segment.duration_minutes as segment_end
    ) as span
    where shift.household_id = p_planned.household_id
      and shift.work_date = p_planned.work_date
      and shift.status = 'active'
      and span.segment_start < span.planned_end
      and span.planned_start < span.segment_end
  );
$$;

create function public.list_planned_shifts(p_household_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  if p_household_id is null or p_from is null or p_to is null or p_to < p_from or p_to - p_from > 120 then
    raise exception using errcode = '22023', message = 'planned shift query is invalid';
  end if;
  if auth.uid() is null or not public.is_household_member(p_household_id) then
    raise exception using errcode = '42501', message = 'planned shifts are unavailable';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', planned.id,
    'workDate', planned.work_date,
    'startMinute', planned.start_minute,
    'endMinute', planned.end_minute,
    'startsAt', planned.starts_at,
    'endsAt', planned.ends_at,
    'hasLoggedShift', public.planned_shift_is_logged(planned)
  ) order by planned.starts_at, planned.id), '[]'::jsonb)
  into v_result
  from public.planned_shifts as planned
  where planned.household_id = p_household_id
    and planned.status = 'scheduled'
    and planned.work_date between p_from and p_to;

  return v_result;
end;
$$;

-- Service-role only: the sync-schedule Edge Function's view of what to fetch.
create function public.list_schedule_sync_targets()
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
  ) order by source.created_at), '[]'::jsonb)
  from public.schedule_sources as source
  left join vault.decrypted_secrets as secret on secret.id = source.vault_secret_id;
$$;

create function public.record_schedule_sync_failure(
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
      last_attempted_at = p_attempted_at
  where id = p_source_id
    and link_version = p_link_version;
end;
$$;

create function public.apply_schedule_sync(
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
  v_source public.schedule_sources%rowtype;
  v_event jsonb;
  v_uid text;
  v_starts_at timestamptz;
  v_ends_at timestamptz;
  v_cancelled boolean;
  v_uids text[] := array[]::text[];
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
      last_attempted_at = p_fetched_at,
      last_synced_at = p_fetched_at,
      last_event_count = v_upserted
  where id = v_source.id;

  return jsonb_build_object('stale', false, 'upserted', v_upserted, 'vanished', v_vanished);
end;
$$;

revoke all on function public.edmonton_business_date(timestamptz) from public, anon;
revoke all on function public.edmonton_minute_of_day(timestamptz) from public, anon;
revoke all on function public.normalize_schedule_feed_url(text) from public, anon, authenticated;
revoke all on function public.schedule_feed_status_json(public.schedule_sources) from public, anon, authenticated;
revoke all on function public.set_schedule_feed(jsonb) from public, anon;
revoke all on function public.remove_schedule_feed(uuid) from public, anon;
revoke all on function public.get_schedule_feed_status(uuid) from public, anon;
revoke all on function public.list_planned_shifts(uuid, date, date) from public, anon;
revoke all on function public.business_minute(integer) from public, anon, authenticated;
revoke all on function public.planned_shift_is_logged(public.planned_shifts) from public, anon, authenticated;
revoke all on function public.list_schedule_sync_targets() from public, anon, authenticated;
revoke all on function public.record_schedule_sync_failure(uuid, integer, text, timestamptz) from public, anon, authenticated;
revoke all on function public.apply_schedule_sync(uuid, integer, timestamptz, jsonb) from public, anon, authenticated;
revoke all on function public.delete_schedule_feed_secret() from public, anon, authenticated;

grant execute on function public.edmonton_business_date(timestamptz) to authenticated, service_role;
grant execute on function public.edmonton_minute_of_day(timestamptz) to authenticated, service_role;
grant execute on function public.set_schedule_feed(jsonb) to authenticated;
grant execute on function public.remove_schedule_feed(uuid) to authenticated;
grant execute on function public.get_schedule_feed_status(uuid) to authenticated;
grant execute on function public.list_planned_shifts(uuid, date, date) to authenticated;
grant execute on function public.list_schedule_sync_targets() to service_role;
grant execute on function public.record_schedule_sync_failure(uuid, integer, text, timestamptz) to service_role;
grant execute on function public.apply_schedule_sync(uuid, integer, timestamptz, jsonb) to service_role;
