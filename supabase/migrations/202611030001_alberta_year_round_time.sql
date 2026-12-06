-- Alberta stopped changing its clocks in November 2026: from 2026-11-01 08:00
-- UTC (02:00 local) it stays on UTC-6 all year. Time zone data from before the
-- change still moves America/Edmonton back to UTC-7, and the database's copy
-- may be one of those, so instants from then on use a fixed UTC-6 offset.
-- Earlier instants keep America/Edmonton, where every version of the data
-- agrees. src/domain/edmontonTime.ts and supabase/functions/_shared/ical.ts
-- apply the same rule.
create function public.edmonton_local_time(p_instant timestamptz)
returns timestamp
language sql
immutable
set search_path = ''
as $$
  select case
    when p_instant >= timestamptz '2026-11-01 08:00:00+00'
      then p_instant at time zone interval '-06:00'
    else p_instant at time zone 'America/Edmonton'
  end;
$$;

-- Planned shifts take their business date and minutes from Edmonton local
-- time. The 7shifts sync recomputes both for every shift in the feed on each
-- run, so stored rows correct themselves on the next sync.
create or replace function public.edmonton_business_date(p_instant timestamptz)
returns date
language sql
immutable
set search_path = ''
as $$
  select (public.edmonton_local_time(p_instant) - interval '6 hours')::date;
$$;

create or replace function public.edmonton_minute_of_day(p_instant timestamptz)
returns integer
language sql
immutable
set search_path = ''
as $$
  select (
    extract(hour from public.edmonton_local_time(p_instant))::integer * 60
    + extract(minute from public.edmonton_local_time(p_instant))::integer
  );
$$;

revoke all on function public.edmonton_local_time(timestamptz) from public, anon;
grant execute on function public.edmonton_local_time(timestamptz) to authenticated, service_role;
