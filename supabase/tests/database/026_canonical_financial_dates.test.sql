begin;
select no_plan();

-- Synthetic household. Every financial table is compared before and after the
-- rejected commands, so a rejection that still wrote something fails here.
create function pg_temp.financial_state() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_table text;
  v_rows jsonb;
  v_state jsonb := '{}'::jsonb;
begin
  foreach v_table in array array[
    'households', 'wage_rates', 'shifts', 'work_segments', 'shift_tips', 'shift_deductions',
    'ledger_transactions', 'ledger_allocations', 'ledger_payout_targets',
    'ledger_allocation_rule_households', 'audit_events', 'request_idempotency'
  ] loop
    execute format('select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text), ''[]''::jsonb) from public.%I t', v_table)
      into v_rows;
    v_state := v_state || jsonb_build_object(v_table, v_rows);
  end loop;
  return v_state;
end;
$$;

create temporary table bad_date (position integer primary key, value text not null, name text not null);
grant select on bad_date to authenticated;
insert into bad_date values
  (1, 'infinity', 'infinity'),
  (2, '-infinity', '-infinity'),
  (3, 'Infinity', 'capitalised infinity'),
  (4, '10000-01-01', 'a five-digit year'),
  (5, '99999-12-31', 'a far five-digit year'),
  (6, ' 2026-09-03', 'leading whitespace'),
  (7, '2026-09-03 ', 'trailing whitespace'),
  (8, E'2026-09-03\n', 'a trailing newline'),
  (9, '2026-9-3', 'unpadded month and day'),
  (10, '20260903', 'a date without separators'),
  (11, '2026/09/03', 'slash separators'),
  (12, 'Sep 3 2026', 'a month name'),
  (13, '2026-09-03T00:00:00', 'a timestamp'),
  (14, '2026-02-30', 'a day that does not exist'),
  (15, '2025-02-29', 'a leap day in a common year'),
  (16, '2026-13-01', 'month 13'),
  (17, '0000-01-01', 'year zero'),
  (18, '1899-12-31', 'the day before the minimum'),
  (19, 'today', 'a relative date'),
  (20, 'epoch', 'epoch'),
  (21, '', 'an empty string');

-- The validator itself.
select throws_ok(
  format('select public.require_command_date(to_jsonb(%L::text), %L)', bad.value, 'workDate'),
  '22023', 'workDate must be an ISO date',
  'require_command_date rejects ' || bad.name
) from bad_date as bad order by bad.position;
select throws_ok($$select public.require_command_date('20260903'::jsonb, 'workDate')$$, '22023', 'workDate must be an ISO date', 'require_command_date rejects a number');
select throws_ok($$select public.require_command_date('null'::jsonb, 'workDate')$$, '22023', 'workDate must be an ISO date', 'require_command_date rejects JSON null');
select throws_ok($$select public.require_command_date(null, 'workDate')$$, '22023', 'workDate must be an ISO date', 'require_command_date rejects a missing value');

select is(public.require_command_date('"1900-01-01"'::jsonb, 'workDate'), date '1900-01-01', 'the minimum canonical date is accepted');
select is(public.require_command_date('"9999-12-31"'::jsonb, 'workDate'), date '9999-12-31', 'the maximum canonical date is accepted');
select is(public.require_command_date('"2024-02-29"'::jsonb, 'workDate'), date '2024-02-29', 'a leap day is accepted');
select is(public.require_command_date('"2000-02-29"'::jsonb, 'workDate'), date '2000-02-29', 'a century leap day is accepted');
select is(public.require_command_date('"2026-09-03"'::jsonb, 'workDate'), date '2026-09-03', 'an ordinary date is accepted');

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002601', 'Synthetic date fixture', '2024-01-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002601', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002601', 'normal', 1000, '2023-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002601', 'opening', '2024-01-01', 0, '00000000-0000-0000-0000-000000000002');
-- A household with no wage rates yet, for initialize_wage_rates.
insert into public.households (id, name) values ('00000000-0000-0000-0000-000000002602', 'Synthetic date fixture');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002602', '00000000-0000-0000-0000-000000000002', 'owner');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

-- Canonical dates still write: a leap-day shift, a leap-day payout targeted at
-- a leap-day range, and a range re-target.
select lives_ok(
  $$select public.save_shift('{"householdId":"00000000-0000-0000-0000-000000002601","workDate":"2024-02-29","expectedVersion":0,"idempotencyKey":"00000000-0000-0000-0000-000000026001","segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],"dueBackCents":3000,"cashCents":0,"deductionCents":0,"deductionReason":null,"note":null}'::jsonb)$$,
  'a leap-day shift saves'
);
select lives_ok(
  $$select public.record_ledger_transaction('{"householdId":"00000000-0000-0000-0000-000000002601","effectiveDate":"2024-02-29","kind":"payout","signedAmountCents":-1000,"reason":"","idempotencyKey":"00000000-0000-0000-0000-000000026002","targets":{"fromDate":"2024-02-29","toDate":"2024-02-29"}}'::jsonb)$$,
  'a leap-day payout with a leap-day range target records'
);
reset role;
select set_config('request.jwt.claim.sub', '', true);
-- set_payout_targets is service-role only.
select lives_ok(
  $$select public.set_payout_targets(
      (select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000002601' and kind = 'payout'),
      '{"fromDate":"1900-01-01","toDate":"9999-12-31"}'::jsonb, 'Synthetic retarget')$$,
  'a range target spanning the minimum and maximum dates is stored'
);
select is(
  (select array[from_date, to_date] from public.ledger_payout_targets where household_id = '00000000-0000-0000-0000-000000002601'),
  array[date '1900-01-01', date '9999-12-31'],
  'the minimum and maximum dates are persisted as given'
);
select is(
  (select work_date from public.shifts where household_id = '00000000-0000-0000-0000-000000002601'),
  date '2024-02-29',
  'the leap-day shift is persisted on its date'
);

create temporary table checkpoint (state jsonb);
insert into checkpoint select pg_temp.financial_state();
create temporary table fixture_payout as
  select id from public.ledger_transactions where household_id = '00000000-0000-0000-0000-000000002601' and kind = 'payout';
grant select on fixture_payout to authenticated;

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

-- Every browser-callable command that takes a date refuses each bad value.
select throws_ok(
  format('select public.save_shift(%L::jsonb)', jsonb_build_object(
    'householdId', '00000000-0000-0000-0000-000000002601', 'workDate', bad.value, 'expectedVersion', 0,
    'idempotencyKey', gen_random_uuid(), 'segments', '[{"startMinute":1020,"endMinute":1080,"role":"normal"}]'::jsonb,
    'dueBackCents', 100, 'cashCents', 0, 'deductionCents', 0, 'deductionReason', null, 'note', null)),
  '22023', 'workDate must be an ISO date',
  'save_shift rejects workDate with ' || bad.name
) from bad_date as bad order by bad.position;

select throws_ok(
  format('select public.record_ledger_transaction(%L::jsonb)', jsonb_build_object(
    'householdId', '00000000-0000-0000-0000-000000002601', 'effectiveDate', bad.value, 'kind', 'adjustment',
    'signedAmountCents', 100, 'reason', 'Synthetic correction', 'idempotencyKey', gen_random_uuid())),
  '22023', 'effectiveDate must be an ISO date',
  'record_ledger_transaction rejects effectiveDate with ' || bad.name
) from bad_date as bad order by bad.position;

select throws_ok(
  format('select public.record_ledger_transaction(%L::jsonb)', jsonb_build_object(
    'householdId', '00000000-0000-0000-0000-000000002601', 'effectiveDate', '2024-03-01', 'kind', 'payout',
    'signedAmountCents', -100, 'reason', '', 'idempotencyKey', gen_random_uuid(),
    'targets', jsonb_build_object('fromDate', bad.value, 'toDate', '2024-03-01'))),
  '22023', 'fromDate must be an ISO date',
  'record_ledger_transaction rejects a target fromDate with ' || bad.name
) from bad_date as bad order by bad.position;

select throws_ok(
  format('select public.record_ledger_transaction(%L::jsonb)', jsonb_build_object(
    'householdId', '00000000-0000-0000-0000-000000002601', 'effectiveDate', '2024-03-01', 'kind', 'payout',
    'signedAmountCents', -100, 'reason', '', 'idempotencyKey', gen_random_uuid(),
    'targets', jsonb_build_object('fromDate', '2024-02-29', 'toDate', bad.value))),
  '22023', 'toDate must be an ISO date',
  'record_ledger_transaction rejects a target toDate with ' || bad.name
) from bad_date as bad order by bad.position;

select throws_ok(
  format('select public.create_wage_rate(%L::jsonb)', jsonb_build_object(
    'householdId', '00000000-0000-0000-0000-000000002601', 'role', 'normal', 'rateCentsPerHour', 1100,
    'effectiveFrom', bad.value, 'effectiveTo', null, 'idempotencyKey', gen_random_uuid())),
  '22023', 'effectiveFrom must be an ISO date',
  'create_wage_rate rejects effectiveFrom with ' || bad.name
) from bad_date as bad order by bad.position;

select throws_ok(
  format('select public.create_wage_rate(%L::jsonb)', jsonb_build_object(
    'householdId', '00000000-0000-0000-0000-000000002601', 'role', 'normal', 'rateCentsPerHour', 1100,
    'effectiveFrom', '2099-01-01', 'effectiveTo', bad.value, 'idempotencyKey', gen_random_uuid())),
  '22023', 'effectiveTo must be an ISO date',
  'create_wage_rate rejects effectiveTo with ' || bad.name
) from bad_date as bad order by bad.position;

-- Provisioning runs initialize_wage_rates as the database owner with the person as auth.uid().
set local role postgres;
select throws_ok(
  format('select public.initialize_wage_rates(%L::jsonb)', jsonb_build_object(
    'householdId', '00000000-0000-0000-0000-000000002602', 'normalRateCentsPerHour', 1000,
    'supervisorRateCentsPerHour', 1200, 'effectiveFrom', bad.value, 'idempotencyKey', gen_random_uuid())),
  '22023', 'effectiveFrom must be an ISO date',
  'initialize_wage_rates rejects effectiveFrom with ' || bad.name
) from bad_date as bad order by bad.position;

reset role;
select set_config('request.jwt.claim.sub', '', true);

select throws_ok(
  format('select public.set_payout_targets(%L::uuid, %L::jsonb)', (select id from fixture_payout),
    jsonb_build_object('fromDate', bad.value, 'toDate', '2024-03-01')),
  '22023', 'fromDate must be an ISO date',
  'set_payout_targets rejects fromDate with ' || bad.name
) from bad_date as bad order by bad.position;

select throws_ok(
  format('select public.set_payout_targets(%L::uuid, %L::jsonb)', (select id from fixture_payout),
    jsonb_build_object('fromDate', '2024-02-29', 'toDate', bad.value)),
  '22023', 'toDate must be an ISO date',
  'set_payout_targets rejects toDate with ' || bad.name
) from bad_date as bad order by bad.position;

select is(pg_temp.financial_state(), (select state from checkpoint), 'the rejected commands wrote nothing to any financial table');

-- The tables refuse the same dates from any writer, the table owner included.
create temporary table bad_stored_date (value date primary key, name text not null);
insert into bad_stored_date values
  ('infinity', 'infinity'),
  ('-infinity', '-infinity'),
  ('10000-01-01', 'a five-digit year'),
  ('1899-12-31', 'the day before the minimum');

select throws_ok(
  format('update public.households set ledger_started_on = %L where id = %L', bad.value, '00000000-0000-0000-0000-000000002601'),
  '23514', null, 'households.ledger_started_on refuses ' || bad.name
) from bad_stored_date as bad order by bad.value;
select throws_ok(
  format('update public.shifts set work_date = %L where household_id = %L', bad.value, '00000000-0000-0000-0000-000000002601'),
  '23514', null, 'shifts.work_date refuses ' || bad.name
) from bad_stored_date as bad order by bad.value;
select throws_ok(
  format('insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values (%L, %L, %L, 100, %L)',
    '00000000-0000-0000-0000-000000002601', 'adjustment', bad.value, '00000000-0000-0000-0000-000000000002'),
  '23514', null, 'ledger_transactions.effective_on refuses ' || bad.name
) from bad_stored_date as bad order by bad.value;
select throws_ok(
  format('insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values (%L, %L, 1200, %L)',
    '00000000-0000-0000-0000-000000002601', 'supervisor', bad.value),
  '23514', null, 'wage_rates.effective_from refuses ' || bad.name
) from bad_stored_date as bad order by bad.value;
select throws_ok(
  format('insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from, effective_to) values (%L, %L, 1200, %L, %L)',
    '00000000-0000-0000-0000-000000002601', 'supervisor', '2026-01-01', bad.value),
  '23514', null, 'wage_rates.effective_to refuses ' || bad.name
) from bad_stored_date as bad where bad.value > date '2026-01-01' order by bad.value;
select throws_ok(
  format('update public.ledger_payout_targets set from_date = %L where household_id = %L', bad.value, '00000000-0000-0000-0000-000000002601'),
  '23514', null, 'ledger_payout_targets.from_date refuses ' || bad.name
) from bad_stored_date as bad where bad.value < date '2026-01-01' order by bad.value;
select throws_ok(
  format('update public.ledger_payout_targets set to_date = %L where household_id = %L', bad.value, '00000000-0000-0000-0000-000000002601'),
  '23514', null, 'ledger_payout_targets.to_date refuses ' || bad.name
) from bad_stored_date as bad where bad.value > date '2026-01-01' order by bad.value;
select throws_ok(
  format('update public.planned_shifts set work_date = %L', bad.value),
  '23514', null, 'planned_shifts.work_date refuses ' || bad.name
) from bad_stored_date as bad
where exists (select 1 from public.planned_shifts)
order by bad.value;

select lives_ok(
  $$update public.households set ledger_started_on = '1900-01-01' where id = '00000000-0000-0000-0000-000000002602'$$,
  'households.ledger_started_on takes the minimum date'
);
select lives_ok(
  $$update public.households set ledger_started_on = '9999-12-31' where id = '00000000-0000-0000-0000-000000002602'$$,
  'households.ledger_started_on takes the maximum date'
);
select lives_ok(
  $$update public.households set ledger_started_on = null where id = '00000000-0000-0000-0000-000000002602'$$,
  'households.ledger_started_on stays optional'
);

select is(
  (select count(*)::integer from pg_catalog.pg_constraint
   where connamespace = 'public'::regnamespace and contype = 'c' and convalidated
     and conname in (
       'households_ledger_started_on_canonical', 'wage_rates_effective_from_canonical', 'wage_rates_effective_to_canonical',
       'shifts_work_date_canonical', 'ledger_transactions_effective_on_canonical',
       'ledger_payout_targets_from_date_canonical', 'ledger_payout_targets_to_date_canonical',
       'planned_shifts_work_date_canonical')),
  8,
  'every persisted financial date column has a validated canonical-date check'
);

select * from finish();
rollback;
