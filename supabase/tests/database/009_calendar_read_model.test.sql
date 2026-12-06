begin;

select plan(28);

select has_function('public', 'list_calendar_shifts', array['uuid', 'date', 'date', 'text[]', 'text[]', 'text', 'text'], 'the household-scoped calendar list RPC exists');
select has_function('public', 'get_calendar_shift', array['uuid'], 'the exact calendar detail RPC exists');
select ok((select prosecdef from pg_proc where oid = 'public.list_calendar_shifts(uuid, date, date, text[], text[], text, text)'::regprocedure), 'the calendar list RPC is security definer');
select ok((select proconfig @> array['search_path=""']::text[] from pg_proc where oid = 'public.list_calendar_shifts(uuid, date, date, text[], text[], text, text)'::regprocedure), 'the calendar list RPC has an empty search path');
select ok(not has_function_privilege('anon', 'public.list_calendar_shifts(uuid, date, date, text[], text[], text, text)', 'execute'), 'anonymous users cannot execute the calendar list RPC');
select ok(has_function_privilege('authenticated', 'public.list_calendar_shifts(uuid, date, date, text[], text[], text, text)', 'execute'), 'authenticated household members can execute the calendar list RPC');
select ok((select prosecdef from pg_proc where oid = 'public.get_calendar_shift(uuid)'::regprocedure), 'the calendar detail RPC is security definer');
select ok((select proconfig @> array['search_path=""']::text[] from pg_proc where oid = 'public.get_calendar_shift(uuid)'::regprocedure), 'the calendar detail RPC has an empty search path');
select ok(not has_function_privilege('anon', 'public.get_calendar_shift(uuid)', 'execute'), 'anonymous users cannot execute the calendar detail RPC');
select ok(has_function_privilege('authenticated', 'public.get_calendar_shift(uuid)', 'execute'), 'authenticated household members can execute the calendar detail RPC');
select ok(not has_function_privilege('authenticated', 'public.calendar_shift_snapshot(uuid)', 'execute'), 'the internal snapshot helper is not callable by authenticated users');
select ok(
  (select pg_get_functiondef('public.calendar_shift_snapshot(uuid)'::regprocedure) like '%public.shift_snapshot%'),
  'the calendar snapshot extends the server-authoritative financial snapshot'
);

set local role postgres;
create function pg_temp.calendar_shift_error(p_shift_id uuid)
returns jsonb
language plpgsql
as $$
begin
  perform public.get_calendar_shift(p_shift_id);
  return null;
exception when others then
  return jsonb_build_object('sqlstate', sqlstate, 'message', sqlerrm);
end;
$$;
insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
values ('00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'calendar-outsider@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb);
insert into public.households (id, name)
values ('00000000-0000-0000-0000-000000000200', 'Calendar outside household');
insert into public.household_members (id, household_id, user_id, role)
values ('00000000-0000-0000-0000-000000000201', '00000000-0000-0000-0000-000000000200', '00000000-0000-0000-0000-000000000003', 'owner');
insert into public.shifts (id, household_id, work_date, status, created_by)
values ('00000000-0000-0000-0000-000000000990', '00000000-0000-0000-0000-000000000200', '2026-08-27', 'draft', '00000000-0000-0000-0000-000000000003');
insert into public.work_segments (id, household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour)
values ('00000000-0000-0000-0000-000000000991', '00000000-0000-0000-0000-000000000200', '00000000-0000-0000-0000-000000000990', 1020, 1080, 60, 'normal', 1000);
insert into public.shift_tips (id, household_id, shift_id, due_back_cents, cash_cents)
values ('00000000-0000-0000-0000-000000000992', '00000000-0000-0000-0000-000000000200', '00000000-0000-0000-0000-000000000990', 0, 0);
update public.shifts
set status = 'active'
where id = '00000000-0000-0000-0000-000000000990';

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000000100","workDate":"2026-08-26","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000000981","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":5000,"cashCents":200,"deductionCents":0,"deductionReason":null,"note":"calendar snapshot fixture"}'::jsonb)$$,
  'a calendar fixture is saved through the authoritative mutation RPC'
);

set local role postgres;
insert into public.source_documents (id, household_id, filename, source_sha256)
values ('00000000-0000-0000-0000-000000000982', '00000000-0000-0000-0000-000000000100', 'calendar.md', repeat('c', 64));
insert into public.source_entries (id, household_id, source_document_id, line_start, line_end, original_text, parse_status, linked_entity_type, linked_entity_id, correction)
values
  ('00000000-0000-0000-0000-000000000983', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000982', 10, 10, 'empty corrections', 'applied', 'shift', (select id from public.shifts where work_date = '2026-08-26'), '{"corrections":[]}'::jsonb),
  ('00000000-0000-0000-0000-000000000984', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000982', 11, 11, 'real corrections', 'applied', 'shift', (select id from public.shifts where work_date = '2026-08-26'), '{"corrections":[{"field":"tips"}]}'::jsonb);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select is(
  (select public.get_calendar_shift(id) ->> 'provenance' from public.shifts where work_date = '2026-08-26'),
  'corrected',
  'a nonempty importer corrections array marks the shift corrected'
);
select is(
  (select public.get_calendar_shift(id) ->> 'sourceEntryId' from public.shifts where work_date = '2026-08-26'),
  '00000000-0000-0000-0000-000000000983',
  'multiple source entries select the earliest source row deterministically'
);
select is(
  (select (public.get_calendar_shift(id) ->> 'sourceEntryCount')::integer from public.shifts where work_date = '2026-08-26'),
  2,
  'multiple source entries retain their cardinality for provenance review'
);
select is(
  (select jsonb_build_object(
    'version', public.get_calendar_shift(id) -> 'version',
    'netRecordedEarningsCents', public.get_calendar_shift(id) -> 'netRecordedEarningsCents'
  ) from public.shifts where work_date = '2026-08-26'),
  '{"version": 1, "netRecordedEarningsCents": 6200}'::jsonb,
  'detail returns financial totals and version from the same authoritative snapshot shape'
);
select throws_ok(
  $$select public.shift_snapshot((select id from public.shifts where work_date = '2026-08-26'))$$,
  '42501',
  'permission denied for function shift_snapshot',
  'authenticated callers cannot bypass calendar membership checks through the private financial snapshot'
);
select is(
  (select public.get_calendar_shift(id) ->> 'payoutState' from public.shifts where work_date = '2026-08-26'),
  'outstanding',
  'an active unallocated due-back accrual is outstanding'
);
set local role postgres;
update public.households
set ledger_started_on = '2026-08-27'
where id = '00000000-0000-0000-0000-000000000100';
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select is(
  (select public.get_calendar_shift(id) ->> 'payoutState' from public.shifts where work_date = '2026-08-26'),
  'settled',
  'an inconsistent active pre-start accrual is settled by the atomic calendar snapshot cutoff'
);
select is(
  (select jsonb_array_length(public.list_calendar_shifts(
    '00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['active'], array[]::text[], 'all', 'all'
  ))),
  1,
  'active-only list filtering returns the active fixture'
);
select is(
  pg_temp.calendar_shift_error('00000000-0000-0000-0000-000000000990'),
  pg_temp.calendar_shift_error('00000000-0000-0000-0000-000000000999'),
  'a foreign existing shift and an absent UUID have indistinguishable detail errors'
);
select is(
  pg_temp.calendar_shift_error('00000000-0000-0000-0000-000000000999'),
  '{"message": "calendar shift is unavailable", "sqlstate": "42501"}'::jsonb,
  'an absent UUID returns the generic authorization response'
);
select throws_ok(
  $$select public.get_calendar_shift('00000000-0000-0000-0000-000000000990')$$,
  '42501',
  'calendar shift is unavailable',
  'a member of another household receives the generic detail response'
);
select throws_ok(
  $$select public.list_calendar_shifts('00000000-0000-0000-0000-000000000200', '2026-08-01', '2026-08-31', array['active'], array[]::text[], 'all', 'all')$$,
  '42501',
  'not permitted to read calendar shifts',
  'a member of another household cannot list its calendar shifts'
);

set local role postgres;
insert into public.source_documents (id, household_id, filename, source_sha256)
values ('00000000-0000-0000-0000-000000000985', '00000000-0000-0000-0000-000000000100', 'uncorrected.md', repeat('d', 64));
insert into public.source_entries (id, household_id, source_document_id, line_start, line_end, original_text, parse_status, linked_entity_type, linked_entity_id, correction)
values ('00000000-0000-0000-0000-000000000986', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000985', 10, 10, 'no actual corrections', 'applied', 'shift', (select id from public.shifts where work_date = '2026-08-26'), '{"corrections":[]}'::jsonb);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select is(
  (select public.get_calendar_shift(id) ->> 'provenance' from public.shifts where work_date = '2026-08-26'),
  'corrected',
  'an empty importer correction shape cannot erase a real correction from another source row'
);
select throws_ok(
  $$select public.list_calendar_shifts('00000000-0000-0000-0000-000000000100', '2026-08-31', '2026-08-01', array['active'], array[]::text[], 'all', 'all')$$,
  '22023',
  'start date must be on or before end date',
  'invalid date ranges fail safely before a read is returned'
);
select throws_ok(
  $$select public.list_calendar_shifts('00000000-0000-0000-0000-000000000100', '2026-08-01', '2026-08-31', array['invalid'], array[]::text[], 'all', 'all')$$,
  '22023',
  'calendar statuses are invalid',
  'invalid status filters fail safely before a read is returned'
);

rollback;
