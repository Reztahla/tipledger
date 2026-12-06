-- Recomputes each scheduled planned shift's work date and start and end
-- minutes from its stored starts_at and ends_at with the Edmonton rule in
-- 202611030001, for shifts that start or end from Alberta's clock change on.
-- The 7shifts sync already recomputes shifts still in the feed; this corrects
-- the ones that left the feed while the database used time zone data from
-- before the change. It writes only rows whose values differ, leaves
-- starts_at, ends_at and cancelled shifts as stored, and returns how many
-- rows it changed. The release owner approved running it on production on
-- 2026-11-03.
create function public.recompute_planned_shift_times()
returns integer
language sql
volatile
set search_path = ''
as $$
  with computed as (
    select
      planned.id,
      public.edmonton_business_date(planned.starts_at) as work_date,
      public.edmonton_minute_of_day(planned.starts_at) as start_minute,
      public.edmonton_minute_of_day(planned.ends_at) as end_minute
    from public.planned_shifts as planned
    where planned.status = 'scheduled'
      and (planned.starts_at >= timestamptz '2026-11-01 08:00:00+00'
        or planned.ends_at >= timestamptz '2026-11-01 08:00:00+00')
  ),
  changed as (
    update public.planned_shifts as planned
    set work_date = computed.work_date,
        start_minute = computed.start_minute,
        end_minute = computed.end_minute
    from computed
    where planned.id = computed.id
      and (planned.work_date, planned.start_minute, planned.end_minute)
        is distinct from (computed.work_date, computed.start_minute, computed.end_minute)
    returning 1
  )
  select count(*)::integer from changed;
$$;

revoke all on function public.recompute_planned_shift_times() from public, anon, authenticated;
grant execute on function public.recompute_planned_shift_times() to service_role;

select public.recompute_planned_shift_times();
