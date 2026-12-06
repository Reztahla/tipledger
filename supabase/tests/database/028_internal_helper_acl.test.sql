begin;
select plan(22);

-- The three helpers a signed-in user could reach before this migration.
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select throws_ok(
  $$select public.append_financial_audit_event(
      '00000000-0000-0000-0000-000000000100', 'shift', '00000000-0000-0000-0000-000000002801', 'insert',
      null, '{"forged":true}'::jsonb, '00000000-0000-0000-0000-000000000002', 'forged')$$,
  '42501',
  'permission denied for function append_financial_audit_event',
  'a signed-in user cannot append an audit event directly'
);
select throws_ok(
  $$select public.shift_snapshot('00000000-0000-0000-0000-000000002801')$$,
  '42501',
  'permission denied for function shift_snapshot',
  'a signed-in user cannot read a shift snapshot directly'
);
select throws_ok(
  $$select public.ledger_transaction_snapshot('00000000-0000-0000-0000-000000002801')$$,
  '42501',
  'permission denied for function ledger_transaction_snapshot',
  'a signed-in user cannot read a ledger transaction snapshot directly'
);

-- anon has no USAGE on the schema either, so grant it for this transaction
-- to show the functions themselves refuse.
set local role postgres;
grant usage on schema public to anon;
set local role anon;

select throws_ok(
  $$select public.append_financial_audit_event(
      '00000000-0000-0000-0000-000000000100', 'shift', '00000000-0000-0000-0000-000000002801', 'insert',
      null, '{"forged":true}'::jsonb, '00000000-0000-0000-0000-000000000002', 'forged')$$,
  '42501',
  'permission denied for function append_financial_audit_event',
  'an anonymous caller cannot append an audit event'
);
select throws_ok(
  $$select public.shift_snapshot('00000000-0000-0000-0000-000000002801')$$,
  '42501',
  'permission denied for function shift_snapshot',
  'an anonymous caller cannot read a shift snapshot'
);
select throws_ok(
  $$select public.ledger_transaction_snapshot('00000000-0000-0000-0000-000000002801')$$,
  '42501',
  'permission denied for function ledger_transaction_snapshot',
  'an anonymous caller cannot read a ledger transaction snapshot'
);

set local role postgres;
revoke usage on schema public from anon;

select is(
  (select count(*) from public.audit_events where reason = 'forged'),
  0::bigint,
  'no forged audit event was written'
);

-- The exact set of public functions the browser may call. A migration that
-- adds a function must either revoke it from public, anon and authenticated
-- or add it here on purpose.
select set_eq(
  $$
    select routine.oid::regprocedure::text
    from pg_proc as routine
    where routine.pronamespace = 'public'::regnamespace
      and has_function_privilege('authenticated', routine.oid, 'execute')
  $$,
  $$
    values
      ('is_household_member(uuid)'),
      ('is_household_editor(uuid)'),
      ('lookup_completed_shift_save(jsonb)'),
      ('save_shift(jsonb)'),
      ('soft_delete_shift(uuid,integer,text,uuid)'),
      ('restore_shift(uuid,integer,text,uuid)'),
      ('record_ledger_transaction(jsonb)'),
      ('void_ledger_transaction(jsonb)'),
      ('get_payout_ledger(uuid)'),
      ('get_payout_allocations(uuid)'),
      ('list_calendar_shifts(uuid,date,date,text[],text[],text,text)'),
      ('list_calendar_shifts_page(uuid,date,date,text[],text[],text,text,integer,date,uuid)'),
      ('get_calendar_shift(uuid)'),
      ('get_home_report(uuid,date,date,text[])'),
      ('get_analytics_report(uuid,date,date,text[])'),
      ('get_tax_year_summary(uuid,integer)'),
      ('get_canonical_export_dataset(uuid)'),
      ('list_audit_events(uuid,text[],text[],integer,timestamp with time zone,uuid)'),
      ('list_household_members(uuid)'),
      ('list_wage_rates(uuid)'),
      ('create_wage_rate(jsonb)'),
      ('list_planned_shifts(uuid,date,date)'),
      ('get_schedule_feed_status(uuid)'),
      ('set_schedule_feed(jsonb)'),
      ('remove_schedule_feed(uuid)')
  $$,
  'authenticated can execute exactly the browser functions'
);
select is_empty(
  $$
    select routine.oid::regprocedure::text
    from pg_proc as routine
    where routine.pronamespace = 'public'::regnamespace
      and has_function_privilege('anon', routine.oid, 'execute')
  $$,
  'anon can execute no public function'
);
select is_empty(
  $$
    select routine.oid::regprocedure::text
    from pg_proc as routine
    cross join lateral aclexplode(coalesce(routine.proacl, acldefault('f', routine.proowner))) as grant_entry
    where routine.pronamespace = 'public'::regnamespace
      and grant_entry.grantee = 0
  $$,
  'no public function is granted to PUBLIC'
);
select is_empty(
  $$
    select grant_entry.grantee::regrole::text
    from pg_default_acl as default_acl
    cross join lateral aclexplode(default_acl.defaclacl) as grant_entry
    where default_acl.defaclrole = 'postgres'::regrole
      and default_acl.defaclnamespace = 'public'::regnamespace
      and default_acl.defaclobjtype = 'f'
      and grant_entry.grantee in ('anon'::regrole, 'authenticated'::regrole)
  $$,
  'a new public function gets no anon or authenticated grant by default'
);

-- The sweep's guarantee: a helper created without a revoke shows up in the
-- allowlist comparison above. Prove the comparison sees one.
create function public.acl_probe_helper() returns integer language sql security definer set search_path = '' as 'select 1';
select ok(
  has_function_privilege('authenticated', 'public.acl_probe_helper()', 'execute'),
  'a helper created without a revoke is the exposure the allowlist assertion catches'
);
drop function public.acl_probe_helper();

-- The browser functions still work and still audit through the helpers.
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select lives_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-08-01","kind":"opening","signedAmountCents":0,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000002810"}'::jsonb)$$,
  'an editor opens the ledger'
);
select lives_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-06",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000002811",
      "segments":[{"startMinute":1020,"endMinute":1320,"role":"normal"}],
      "dueBackCents":12000,
      "cashCents":0,
      "deductionCents":0,
      "deductionReason":null,
      "note":"acl check"
    }'::jsonb)$$,
  'an editor saves a shift'
);
select lives_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000000100","effectiveDate":"2026-08-07","kind":"payout","signedAmountCents":-5000,"reason":"acl check","idempotencyKey":"00000000-0000-0000-0000-000000002812"}'::jsonb)$$,
  'an editor records a payout'
);
select lives_ok(
  $$select public.soft_delete_shift(
      (select id from public.shifts where household_id = '00000000-0000-0000-0000-000000000100' and work_date = '2026-08-06'),
      1, 'acl check', '00000000-0000-0000-0000-000000002813')$$,
  'an editor deletes the shift'
);
select lives_ok(
  $$select public.restore_shift(
      (select id from public.shifts where household_id = '00000000-0000-0000-0000-000000000100' and work_date = '2026-08-06'),
      2, 'acl check', '00000000-0000-0000-0000-000000002814')$$,
  'an editor restores the shift'
);
select ok(
  (select jsonb_array_length(public.list_audit_events('00000000-0000-0000-0000-000000000100', array['shift'], array['insert'], 10, null, null) -> 'events') = 1),
  'an editor lists audit events'
);

set local role postgres;

select is(
  (select count(*) from public.audit_events
   where household_id = '00000000-0000-0000-0000-000000000100' and entity_type = 'shift' and action = 'insert'),
  1::bigint,
  'saving the shift wrote its insert audit event'
);
select ok(
  (select count(*) >= 2 from public.audit_events
   where household_id = '00000000-0000-0000-0000-000000000100' and entity_type = 'shift' and action <> 'insert'),
  'deleting and restoring the shift wrote audit events'
);
select ok(
  (select count(*) >= 2 from public.audit_events
   where household_id = '00000000-0000-0000-0000-000000000100' and entity_type = 'ledger_transaction'
     and actor_id = '00000000-0000-0000-0000-000000000002'),
  'recording ledger transactions wrote audit events'
);
select is(
  (select count(*) from public.ledger_transactions
   where household_id = '00000000-0000-0000-0000-000000000100' and kind = 'payout' and signed_amount_cents = -5000),
  1::bigint,
  'the payout is on the ledger'
);

select * from finish();
rollback;
