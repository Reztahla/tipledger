begin;
select plan(27);

-- Signature, security, and set-based structure checks.
select ok(
  (
    select prosecdef
      and proconfig @> array['search_path=""']::text[]
      and exists (select 1 from unnest(proconfig) as cfg where cfg like 'statement_timeout=%')
    from pg_proc
    where oid = 'public.list_calendar_shifts_page(uuid, date, date, text[], text[], text, text, integer, date, uuid)'::regprocedure
  ),
  'list_calendar_shifts_page is security definer with empty search_path and bounded statement_timeout'
);
select ok(
  (
    select pg_get_functiondef('public.list_calendar_shifts_page(uuid, date, date, text[], text[], text, text, integer, date, uuid)'::regprocedure) not like '%calendar_shift_snapshot%'
      and pg_get_functiondef('public.list_calendar_shifts_page(uuid, date, date, text[], text[], text, text, integer, date, uuid)'::regprocedure) not like '%shift_snapshot%'
  ),
  'list_calendar_shifts_page uses a set-based query rather than per-row snapshot functions'
);
select ok(
  (
    select prosecdef
      and proconfig @> array['search_path=""']::text[]
      and exists (select 1 from unnest(proconfig) as cfg where cfg like 'statement_timeout=%')
      and pg_get_functiondef(oid) like '%public.list_calendar_shifts_page%'
      and pg_get_functiondef(oid) not like '%calendar_shift_snapshot%'
      and pg_get_functiondef(oid) not like '%shift_snapshot%'
    from pg_proc
    where oid = 'public.list_calendar_shifts(uuid, date, date, text[], text[], text, text)'::regprocedure
  ),
  'rollback-safe list_calendar_shifts wrapper delegates to bounded set-based list_calendar_shifts_page'
);
select ok(
  has_function_privilege('authenticated', 'public.list_calendar_shifts_page(uuid, date, date, text[], text[], text, text, integer, date, uuid)', 'execute')
    and not has_function_privilege('anon', 'public.list_calendar_shifts_page(uuid, date, date, text[], text[], text, text, integer, date, uuid)', 'execute')
    and not has_function_privilege('public', 'public.list_calendar_shifts_page(uuid, date, date, text[], text[], text, text, integer, date, uuid)', 'execute')
    and has_function_privilege('authenticated', 'public.list_calendar_shifts(uuid, date, date, text[], text[], text, text)', 'execute')
    and not has_function_privilege('anon', 'public.list_calendar_shifts(uuid, date, date, text[], text[], text, text)', 'execute')
    and not has_function_privilege('public', 'public.list_calendar_shifts(uuid, date, date, text[], text[], text, text)', 'execute'),
  'both calendar list RPCs are executable only by authenticated users'
);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

-- Input-bound validation tests.
select throws_ok(
  $$select public.list_calendar_shifts_page('00000000-0000-0000-0000-000000000100', '2024-01-01', '2025-01-01', array['active'], array[]::text[], 'all', 'all')$$,
  '22023', 'calendar date range cannot exceed 366 days',
  'list_calendar_shifts_page rejects a 367-day span'
);
select throws_ok(
  $$select public.list_calendar_shifts('00000000-0000-0000-0000-000000000100', '2024-01-01', '2025-01-01', array['active'], array[]::text[], 'all', 'all')$$,
  '22023', 'calendar date range cannot exceed 366 days',
  'rollback-safe list_calendar_shifts wrapper also rejects a 367-day span'
);
select lives_ok(
  $$select public.list_calendar_shifts_page('00000000-0000-0000-0000-000000000100', '2024-01-01', '2024-12-31', array['active'], array[]::text[], 'all', 'all')$$,
  'a 366-day leap-year span is accepted'
);
select throws_ok(
  $$select public.list_calendar_shifts_page('00000000-0000-0000-0000-000000000100', '-infinity'::date, '2026-08-31', array['active'], array[]::text[], 'all', 'all')$$,
  '22023', 'calendar date range is invalid',
  'non-finite dates are rejected'
);
select throws_ok(
  $$select public.list_calendar_shifts_page('00000000-0000-0000-0000-000000000100', '1899-12-31', '1900-01-01', array['active'], array[]::text[], 'all', 'all')$$,
  '22023', 'calendar date range is invalid',
  'pre-1900 dates are rejected'
);
select throws_ok(
  $$select public.list_calendar_shifts_page('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['active'], array[]::text[], 'all', 'all', 0)$$,
  '22023', 'calendar page limit is invalid',
  'page limit below 1 is rejected'
);
select throws_ok(
  $$select public.list_calendar_shifts_page('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['active'], array[]::text[], 'all', 'all', 101)$$,
  '22023', 'calendar page limit is invalid',
  'page limit above 100 is rejected'
);
select throws_ok(
  $$select public.list_calendar_shifts_page('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['active'], array[]::text[], 'all', 'all', null)$$,
  '22023', 'calendar page limit is invalid',
  'null page limit is rejected'
);
select throws_ok(
  $$select public.list_calendar_shifts_page('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['active'], array[]::text[], 'all', 'all', 10, '2026-08-10', null)$$,
  '22023', 'calendar cursor is invalid',
  'a cursor with only work_date is rejected'
);
select throws_ok(
  $$select public.list_calendar_shifts_page('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['active'], array[]::text[], 'all', 'all', 10, null, '00000000-0000-0000-0000-000000000100')$$,
  '22023', 'calendar cursor is invalid',
  'a cursor with only id is rejected'
);

-- Seed 5 shifts (including two on the same date, varied roles/provenance/payout/status).
select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-10","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000003001","segments":[{"startMinute":600,"endMinute":900,"role":"normal"}],"dueBackCents":5000,"cashCents":1000,"deductionCents":0,"deductionReason":null,"note":"aug10-a"}'::jsonb);
select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-10","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000003002","segments":[{"startMinute":1020,"endMinute":1320,"role":"normal"}],"dueBackCents":4000,"cashCents":500,"deductionCents":0,"deductionReason":null,"note":"aug10-b"}'::jsonb);
select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-09","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000003003","segments":[{"startMinute":960,"endMinute":1200,"role":"normal"},{"startMinute":1200,"endMinute":1380,"role":"supervisor"}],"dueBackCents":3000,"cashCents":0,"deductionCents":500,"deductionReason":"Uniform","note":"aug09-sup"}'::jsonb);
select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-08","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000003004","segments":[{"startMinute":1020,"endMinute":1260,"role":"normal"}],"dueBackCents":0,"cashCents":2000,"deductionCents":0,"deductionReason":null,"note":"aug08-settled"}'::jsonb);
select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-07","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000003005","segments":[{"startMinute":1020,"endMinute":1200,"role":"normal"}],"dueBackCents":0,"cashCents":100,"deductionCents":0,"deductionReason":null,"note":"aug07-deleted"}'::jsonb);
select public.soft_delete_shift(
  (select id from public.shifts where household_id = '00000000-0000-0000-0000-000000000100' and note = 'aug07-deleted'),
  1,
  'pagination fixture delete',
  '00000000-0000-0000-0000-000000003006'
);

set local role postgres;
insert into public.source_documents (id, household_id, filename, source_sha256)
values ('00000000-0000-0000-0000-000000003010', '00000000-0000-0000-0000-000000000100', 'bounds.md', repeat('e', 64));
insert into public.source_entries (id, household_id, source_document_id, line_start, line_end, original_text, parse_status, linked_entity_type, linked_entity_id, correction)
values
  ('00000000-0000-0000-0000-000000003011', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000003010', 1, 1, 'corrected row', 'applied', 'shift', (select id from public.shifts where note = 'aug09-sup'), '{"corrections":[{"field":"tips"}]}'::jsonb),
  ('00000000-0000-0000-0000-000000003012', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000003010', 2, 2, 'imported row', 'applied', 'shift', (select id from public.shifts where note = 'aug08-settled'), '{"corrections":[]}'::jsonb);

create temporary table page_results (page_no integer primary key, payload jsonb not null) on commit drop;
grant select, insert on page_results to authenticated;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

insert into page_results (page_no, payload)
values (
  1,
  public.list_calendar_shifts_page('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['active', 'deleted'], array[]::text[], 'all', 'all', 2)
);
insert into page_results (page_no, payload)
select
  2,
  public.list_calendar_shifts_page(
    '00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31',
    array['active', 'deleted'], array[]::text[], 'all', 'all', 2,
    (payload -> 'nextCursor' ->> 'workDate')::date,
    (payload -> 'nextCursor' ->> 'id')::uuid
  )
from page_results where page_no = 1;
insert into page_results (page_no, payload)
select
  3,
  public.list_calendar_shifts_page(
    '00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31',
    array['active', 'deleted'], array[]::text[], 'all', 'all', 2,
    (payload -> 'nextCursor' ->> 'workDate')::date,
    (payload -> 'nextCursor' ->> 'id')::uuid
  )
from page_results where page_no = 2;

select is(
  (select jsonb_array_length(payload -> 'shifts') || ':' || (payload ->> 'hasMore') || ':' || ((payload -> 'nextCursor') is not null)::text
   from page_results where page_no = 1),
  '2:true:true',
  'page 1 returns 2 shifts with hasMore=true and a cursor'
);
select is(
  (select jsonb_array_length(payload -> 'shifts') || ':' || (payload ->> 'hasMore') || ':' || ((payload -> 'nextCursor') is not null)::text
   from page_results where page_no = 2),
  '2:true:true',
  'page 2 returns the next 2 shifts with hasMore=true and a cursor'
);
select is(
  (select jsonb_array_length(payload -> 'shifts') || ':' || (payload ->> 'hasMore') || ':' || (payload -> 'nextCursor' = 'null'::jsonb)::text
   from page_results where page_no = 3),
  '1:false:true',
  'page 3 returns the final shift with hasMore=false and null cursor'
);
select is(
  (
    select array_agg((elem ->> 'id')::uuid order by pr.page_no, ord)
    from page_results as pr
    cross join lateral jsonb_array_elements(pr.payload -> 'shifts') with ordinality as items(elem, ord)
  ),
  (
    select array_agg(id order by work_date desc, id desc)
    from public.shifts
    where household_id = '00000000-0000-0000-0000-000000000100'
      and work_date between '2026-08-01' and '2026-08-31'
  ),
  'keyset pagination across 3 pages yields exact deterministic order with no duplicates or gaps'
);
select ok(
  (
    select bool_and(elem = public.get_calendar_shift((elem ->> 'id')::uuid))
    from page_results as pr
    cross join lateral jsonb_array_elements(pr.payload -> 'shifts') as elem
  ),
  'every set-based list snapshot matches get_calendar_shift(id) identically'
);

-- Filter pushdown parity checks.
select is(
  (select jsonb_array_length(public.list_calendar_shifts_page(
    '00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['active', 'deleted'], array['supervisor'], 'all', 'all'
  ) -> 'shifts')),
  1,
  'role filter pushdown returns only matching shifts'
);
select is(
  (select jsonb_array_length(public.list_calendar_shifts_page(
    '00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['active', 'deleted'], array[]::text[], 'all', 'corrected'
  ) -> 'shifts')),
  1,
  'corrected provenance filter pushdown returns only corrected shifts'
);
select is(
  (select jsonb_array_length(public.list_calendar_shifts_page(
    '00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['active', 'deleted'], array[]::text[], 'all', 'imported'
  ) -> 'shifts')),
  1,
  'imported provenance filter pushdown excludes corrected shifts'
);
select is(
  (select jsonb_array_length(public.list_calendar_shifts_page(
    '00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['active', 'deleted'], array[]::text[], 'all', 'manual'
  ) -> 'shifts')),
  3,
  'manual provenance filter pushdown returns shifts without source entries'
);
select is(
  (select jsonb_array_length(public.list_calendar_shifts_page(
    '00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['active'], array[]::text[], 'outstanding', 'all'
  ) -> 'shifts')) || ':' ||
  (select jsonb_array_length(public.list_calendar_shifts_page(
    '00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['active'], array[]::text[], 'settled', 'all'
  ) -> 'shifts')),
  '3:1',
  'payout state filter pushdown partitions active shifts accurately'
);

-- Maximum-volume bound: seed 115 more active shifts (120 total in window) via
-- draft -> child rows -> active, then verify both RPCs strictly cap at 100.
set local role postgres;
create temporary table bulk_shift_ids (id uuid primary key) on commit drop;
with inserted as (
  insert into public.shifts (household_id, work_date, status, created_by, note)
  select
    '00000000-0000-0000-0000-000000000100',
    date '2026-01-01' + n,
    'draft',
    '00000000-0000-0000-0000-000000000002',
    'bulk-' || n
  from generate_series(1, 115) as n
  returning id
)
insert into bulk_shift_ids (id)
select id from inserted;

insert into public.work_segments (household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour)
select '00000000-0000-0000-0000-000000000100', id, 1020, 1200, 180, 'normal', 1500
from bulk_shift_ids;

insert into public.shift_tips (household_id, shift_id, due_back_cents, cash_cents)
select '00000000-0000-0000-0000-000000000100', id, 0, 500
from bulk_shift_ids;

update public.shifts
set status = 'active'
where id in (select id from bulk_shift_ids);

create temporary table max_vol_pages (page_no integer primary key, payload jsonb not null) on commit drop;
grant select, insert on max_vol_pages to authenticated;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

insert into max_vol_pages (page_no, payload)
values (
  1,
  public.list_calendar_shifts_page('00000000-0000-0000-0000-000000000100', '2026-01-01', '2026-12-31', array['active', 'deleted'], array[]::text[], 'all', 'all')
);
insert into max_vol_pages (page_no, payload)
select
  2,
  public.list_calendar_shifts_page(
    '00000000-0000-0000-0000-000000000100', '2026-01-01', '2026-12-31',
    array['active', 'deleted'], array[]::text[], 'all', 'all', 100,
    (payload -> 'nextCursor' ->> 'workDate')::date,
    (payload -> 'nextCursor' ->> 'id')::uuid
  )
from max_vol_pages where page_no = 1;

select is(
  (select jsonb_array_length(payload -> 'shifts') || ':' || (payload ->> 'hasMore') from max_vol_pages where page_no = 1),
  '100:true',
  'default page strictly bounds large windows to 100 shifts'
);
select is(
  (select jsonb_array_length(payload -> 'shifts') || ':' || (payload ->> 'hasMore') from max_vol_pages where page_no = 2),
  '20:false',
  'second page returns the remaining 20 shifts cleanly'
);
select is(
  (select jsonb_typeof(res) || ':' || jsonb_array_length(res)
   from (
     select public.list_calendar_shifts(
       '00000000-0000-0000-0000-000000000100', '2026-01-01', '2026-12-31',
       array['active', 'deleted'], array[]::text[], 'all', 'all'
     ) as res
   ) as legacy),
  'array:100',
  'rollback-safe list_calendar_shifts returns a JSON array strictly bounded to 100 shifts'
);

select * from finish();
rollback;
