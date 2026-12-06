begin;

select plan(88);

select has_table('public', 'households', 'households exists');
select has_table('public', 'profiles', 'profiles exists');
select has_table('public', 'household_members', 'household_members exists');
select has_table('public', 'wage_rates', 'wage_rates exists');
select has_table('public', 'shifts', 'shifts exists');
select has_table('public', 'work_segments', 'work_segments exists');
select has_table('public', 'shift_tips', 'shift_tips exists');
select has_table('public', 'shift_deductions', 'shift_deductions exists');
select has_table('public', 'ledger_transactions', 'ledger_transactions exists');
select has_table('public', 'ledger_allocations', 'ledger_allocations exists');
select has_table('public', 'audit_events', 'audit_events exists');
select has_table('public', 'source_documents', 'source_documents exists');
select has_table('public', 'source_entries', 'source_entries exists');
select has_table('public', 'import_runs', 'import_runs exists');
select has_table('public', 'request_idempotency', 'request_idempotency exists');

select col_type_is('public', 'households', 'id', 'uuid', 'households use UUID identifiers');
select col_type_is('public', 'profiles', 'id', 'uuid', 'profiles use UUID identifiers');
select col_type_is('public', 'household_members', 'id', 'uuid', 'memberships use UUID identifiers');
select col_type_is('public', 'wage_rates', 'id', 'uuid', 'wage rates use UUID identifiers');
select col_type_is('public', 'shifts', 'id', 'uuid', 'shifts use UUID identifiers');
select col_type_is('public', 'work_segments', 'id', 'uuid', 'segments use UUID identifiers');
select col_type_is('public', 'shift_tips', 'id', 'uuid', 'tips use UUID identifiers');
select col_type_is('public', 'shift_deductions', 'id', 'uuid', 'deductions use UUID identifiers');
select col_type_is('public', 'ledger_transactions', 'id', 'uuid', 'ledger transactions use UUID identifiers');
select col_type_is('public', 'ledger_allocations', 'id', 'uuid', 'ledger allocations use UUID identifiers');
select col_type_is('public', 'audit_events', 'id', 'uuid', 'audit events use UUID identifiers');
select col_type_is('public', 'source_documents', 'id', 'uuid', 'source documents use UUID identifiers');
select col_type_is('public', 'source_entries', 'id', 'uuid', 'source entries use UUID identifiers');
select col_type_is('public', 'import_runs', 'id', 'uuid', 'import runs use UUID identifiers');
select col_type_is('public', 'request_idempotency', 'id', 'uuid', 'idempotency records use UUID identifiers');

select is(
  (select count(*) from information_schema.columns
   where table_schema = 'public'
     and table_name in ('households', 'profiles', 'household_members', 'wage_rates', 'shifts', 'work_segments', 'shift_tips', 'shift_deductions', 'ledger_transactions', 'ledger_allocations', 'audit_events', 'source_documents', 'source_entries', 'import_runs', 'request_idempotency')
     and column_name = 'created_at'
     and data_type = 'timestamp with time zone'),
  15::bigint,
  'every public entity has a timestamptz created_at'
);
select is(
  (select count(*) from information_schema.columns
   where table_schema = 'public'
     and table_name in ('households', 'profiles', 'household_members', 'wage_rates', 'shifts', 'work_segments', 'shift_tips', 'shift_deductions', 'ledger_transactions', 'ledger_allocations', 'audit_events', 'source_documents', 'source_entries', 'import_runs', 'request_idempotency')
     and column_name = 'updated_at'
     and data_type = 'timestamp with time zone'),
  15::bigint,
  'every public entity has a timestamptz updated_at'
);

select col_type_is('public', 'wage_rates', 'rate_cents_per_hour', 'bigint', 'wage rates use integer cents');
select col_type_is('public', 'work_segments', 'rate_cents_per_hour', 'bigint', 'segment rates use integer cents');
select col_type_is('public', 'shift_tips', 'due_back_cents', 'bigint', 'due-back tips use integer cents');
select col_type_is('public', 'shift_tips', 'cash_cents', 'bigint', 'cash tips use integer cents');
select col_type_is('public', 'shift_deductions', 'amount_cents', 'bigint', 'deductions use integer cents');
select col_type_is('public', 'ledger_transactions', 'signed_amount_cents', 'bigint', 'ledger amounts use integer cents');
select col_type_is('public', 'ledger_allocations', 'amount_cents', 'bigint', 'ledger allocations use integer cents');
select col_type_is('public', 'work_segments', 'duration_minutes', 'integer', 'duration is stored in integer minutes');

select lives_ok(
  $$insert into public.households (id, name) values ('00000000-0000-0000-0000-000000000900', 'Default contract household')$$,
  'a household can use the product defaults'
);
select is((select currency from public.households where id = '00000000-0000-0000-0000-000000000900'), 'CAD', 'household currency defaults to CAD');
select is((select timezone from public.households where id = '00000000-0000-0000-0000-000000000900'), 'America/Edmonton', 'household timezone defaults to America/Edmonton');
select is((select week_starts_on from public.households where id = '00000000-0000-0000-0000-000000000900'), 1::smallint, 'household week starts on Monday');
select ok((select ledger_started_on is null from public.households where id = '00000000-0000-0000-0000-000000000900'), 'ledger start date is deliberately nullable before opening');

select is(
  (select count(*) from auth.users where id in ('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000002')),
  2::bigint,
  'seed creates two authenticated test users'
);
select is(
  (select count(*) from public.household_members where household_id = '00000000-0000-0000-0000-000000000100'),
  2::bigint,
  'seed creates the two household memberships'
);
select is(
  (select string_agg(role || ':' || rate_cents_per_hour::text, ',' order by role)
   from public.wage_rates
   where household_id = '00000000-0000-0000-0000-000000000100'),
  'normal:1000,supervisor:1200',
  'seed creates the two initial rates'
);

select lives_ok(
  $$insert into public.shifts (id, household_id, work_date, created_by)
    values ('00000000-0000-0000-0000-000000000300', '00000000-0000-0000-0000-000000000100', '2026-08-06', '00000000-0000-0000-0000-000000000001')$$,
  'a valid fixture shift can be recorded'
);
select throws_ok(
  $$insert into public.shifts (id, household_id, work_date, status, created_by)
    values ('00000000-0000-0000-0000-000000000306', '00000000-0000-0000-0000-000000000100', '2026-08-06', 'active', '00000000-0000-0000-0000-000000000001')$$,
  '23514',
  'an active shift requires at least one work segment'
);
select throws_ok(
  $$insert into public.shift_tips (id, household_id, shift_id, due_back_cents, cash_cents)
    values ('00000000-0000-0000-0000-000000000311', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000300', -1, 0)$$,
  '23514',
  'new row for relation "shift_tips" violates check constraint "shift_tips_due_back_cents_check"'
);
select throws_ok(
  $$insert into public.shift_tips (id, household_id, shift_id, due_back_cents, cash_cents)
    values ('00000000-0000-0000-0000-000000000312', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000300', 0, -1)$$,
  '23514',
  'new row for relation "shift_tips" violates check constraint "shift_tips_cash_cents_check"'
);
select throws_ok(
  $$insert into public.shift_deductions (id, household_id, shift_id, amount_cents, reason)
    values ('00000000-0000-0000-0000-000000000313', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000300', -1, 'invalid fixture')$$,
  '23514',
  'new row for relation "shift_deductions" violates check constraint "shift_deductions_amount_cents_check"'
);
select throws_ok(
  $$insert into public.work_segments (id, household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour)
    values ('00000000-0000-0000-0000-000000000314', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000300', 600, 600, 0, 'normal', 1000)$$,
  '23514',
  'new row for relation "work_segments" violates check constraint "work_segments_check"'
);
select throws_ok(
  $$insert into public.work_segments (id, household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour)
    values ('00000000-0000-0000-0000-000000000315', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000300', 600, 660, 60, 'normal', 0)$$,
  '23514',
  'new row for relation "work_segments" violates check constraint "work_segments_rate_cents_per_hour_check"'
);
select throws_ok(
  $$insert into public.ledger_transactions (id, household_id, kind, effective_on, signed_amount_cents)
    values ('00000000-0000-0000-0000-000000000316', '00000000-0000-0000-0000-000000000100', 'payout', '2026-08-06', 0)$$,
  '23514',
  'new row for relation "ledger_transactions" violates check constraint "ledger_transactions_check"'
);
select throws_ok(
  $$insert into public.shifts (id, household_id, work_date, created_by, version)
    values ('00000000-0000-0000-0000-000000000317', '00000000-0000-0000-0000-000000000100', '2026-08-06', '00000000-0000-0000-0000-000000000001', 0)$$,
  '23514',
  'new row for relation "shifts" violates check constraint "shifts_version_check"'
);
select lives_ok(
  $$insert into public.wage_rates (id, household_id, role, rate_cents_per_hour, effective_from)
    values ('00000000-0000-0000-0000-000000000318', '00000000-0000-0000-0000-000000000900', 'normal', 1000, '2026-01-01')$$,
  'a first effective range can be created'
);
select throws_ok(
  $$insert into public.wage_rates (id, household_id, role, rate_cents_per_hour, effective_from)
    values ('00000000-0000-0000-0000-000000000319', '00000000-0000-0000-0000-000000000900', 'normal', 1100, '2026-02-01')$$,
  '23P01',
  'conflicting key value violates exclusion constraint "wage_rates_household_id_role_daterange_excl"'
);

select ok((select relrowsecurity from pg_class where oid = 'public.households'::regclass), 'households have RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.profiles'::regclass), 'profiles have RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.household_members'::regclass), 'household members have RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.wage_rates'::regclass), 'wage rates have RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.shifts'::regclass), 'shifts have RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.work_segments'::regclass), 'work segments have RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.shift_tips'::regclass), 'shift tips have RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.shift_deductions'::regclass), 'shift deductions have RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.ledger_transactions'::regclass), 'ledger transactions have RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.ledger_allocations'::regclass), 'ledger allocations have RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.audit_events'::regclass), 'audit events have RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.source_documents'::regclass), 'source documents have RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.source_entries'::regclass), 'source entries have RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.import_runs'::regclass), 'import runs have RLS enabled');
select ok((select relrowsecurity from pg_class where oid = 'public.request_idempotency'::regclass), 'idempotency records have RLS enabled');

select policies_are(
  'public',
  'shifts',
  array['household members select shifts', 'household editors insert shifts', 'household editors update shifts'],
  'shift policies are exact'
);
select ok(to_regprocedure('public.is_household_member(uuid)') is not null, 'member helper exists');
select ok(to_regprocedure('public.is_household_editor(uuid)') is not null, 'editor helper exists');
select ok(not has_table_privilege('anon', 'public.shifts', 'select'), 'anonymous users receive no shift select grant');
select ok(not has_schema_privilege('anon', 'public', 'usage'), 'anonymous users cannot use the public schema');
select ok(not has_function_privilege('anon', 'public.is_household_member(uuid)', 'execute'), 'anonymous users cannot execute the member helper');
select ok(not has_function_privilege('anon', 'public.is_household_editor(uuid)', 'execute'), 'anonymous users cannot execute the editor helper');
select ok((select prosecdef from pg_proc where oid = 'public.is_household_member(uuid)'::regprocedure), 'member helper is security definer');
select ok((select prosecdef from pg_proc where oid = 'public.is_household_editor(uuid)'::regprocedure), 'editor helper is security definer');
select ok((select proconfig @> array['search_path=""']::text[] from pg_proc where oid = 'public.is_household_member(uuid)'::regprocedure), 'member helper has an empty search path');
select ok((select proconfig @> array['search_path=""']::text[] from pg_proc where oid = 'public.is_household_editor(uuid)'::regprocedure), 'editor helper has an empty search path');
select ok(has_function_privilege('authenticated', 'public.is_household_member(uuid)', 'execute'), 'authenticated users can execute the member helper');
select ok(has_function_privilege('authenticated', 'public.is_household_editor(uuid)', 'execute'), 'authenticated users can execute the editor helper');
select is(
  (select count(*)
   from pg_proc as procedure
   join pg_namespace as namespace on namespace.oid = procedure.pronamespace
   where namespace.nspname = 'public'
     and has_function_privilege('anon', procedure.oid, 'execute')),
  0::bigint,
  'anonymous users cannot execute any public function'
);

select * from finish();
rollback;
