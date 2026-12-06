-- A feed may return at most 1,000 events, but rotating every UID previously
-- left an unbounded trail of cancelled or past planned shifts. Keep one full
-- current snapshot plus one previous maximum-size snapshot, and prune rows
-- outside the 35-day history window at the transactionally locked sync
-- boundary.

delete from public.planned_shifts
where status = 'cancelled'
  or starts_at < pg_catalog.now() - interval '35 days';

with ranked as (
  select
    planned.id,
    row_number() over (
      partition by planned.source_id
      order by planned.last_seen_at desc, planned.starts_at desc, planned.id
    ) as retained_rank
  from public.planned_shifts as planned
)
delete from public.planned_shifts as planned
using ranked
where ranked.id = planned.id
  and ranked.retained_rank > 2000;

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
      last_attempted_at = p_fetched_at,
      last_synced_at = p_fetched_at,
      last_event_count = v_upserted
  where id = v_source.id;

  return jsonb_build_object('stale', false, 'upserted', v_upserted, 'vanished', v_vanished);
end;
$$;

revoke all on function public.apply_schedule_sync(uuid, integer, timestamptz, jsonb) from public, anon, authenticated;
grant execute on function public.apply_schedule_sync(uuid, integer, timestamptz, jsonb) to service_role;
