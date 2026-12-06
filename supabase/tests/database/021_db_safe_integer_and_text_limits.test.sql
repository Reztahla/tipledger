begin;
select no_plan();

create function pg_temp.financial_state() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_table text;
  v_rows jsonb;
  v_state jsonb := '{}'::jsonb;
begin
  foreach v_table in array array[
    'households', 'shifts', 'work_segments', 'shift_tips', 'shift_deductions',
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

create temp table checkpoint (state jsonb);
create function pg_temp.ledger_command(p_household uuid, p_amount bigint, p_date date, p_kind text default 'adjustment')
returns jsonb language sql as $$
  select jsonb_build_object(
    'householdId', p_household, 'effectiveDate', p_date, 'kind', p_kind,
    'signedAmountCents', p_amount, 'reason', 'Synthetic correction', 'idempotencyKey', gen_random_uuid())
$$;
create function pg_temp.shift_command(p_household uuid, p_due bigint, p_date date, p_shift uuid default null)
returns jsonb language sql as $$
  select jsonb_build_object(
    'householdId', p_household, 'workDate', p_date, 'shiftId', p_shift,
    'expectedVersion', case when p_shift is null then 0 else 1 end,
    'idempotencyKey', gen_random_uuid(), 'segments',
    '[{"startMinute":1020,"endMinute":1080,"role":"normal"}]'::jsonb,
    'dueBackCents', p_due, 'cashCents', 0, 'deductionCents', 0, 'deductionReason', null, 'note', null)
$$;

reset role;

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002101', 'Synthetic integer fixture', '2026-09-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002101', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002101', 'normal', 1000, '2026-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002101', 'opening', '2026-09-01', 9007199254740991, '00000000-0000-0000-0000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002101', 1, '2026-09-03', 'adjustment'))$test$, '22023', 'payout ledger amounts exceed the safe integer range', 'record rejects positive aggregate overflow');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'record rejects positive aggregate overflow rolls back all financial state');
reset role;

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002102', 'Synthetic integer fixture', '2026-09-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002102', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002102', 'normal', 1000, '2026-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002102', 'opening', '2026-09-01', 0, '00000000-0000-0000-0000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002102', -9007199254740991, '2026-09-03', 'adjustment'))$test$, 'negative safe boundary accepted');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002102', -1, '2026-09-03', 'adjustment'))$test$, '22023', 'payout ledger amounts exceed the safe integer range', 'record rejects negative aggregate overflow');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'record rejects negative aggregate overflow rolls back all financial state');
reset role;

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002103', 'Synthetic integer fixture', '2026-09-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002103', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002103', 'normal', 1000, '2026-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002103', 'opening', '2026-09-01', 9007199254740991, '00000000-0000-0000-0000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002103', -1, '2026-09-04', 'adjustment'))$test$, 'compensating later transaction accepted');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002103', 1, '2026-09-03', 'adjustment'))$test$, '22023', 'payout ledger amounts exceed the safe integer range', 'record rejects unsafe intermediate balance despite safe final balance');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'record rejects unsafe intermediate balance despite safe final balance rolls back all financial state');
reset role;

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002104', 'Synthetic integer fixture', '2026-09-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002104', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002104', 'normal', 1000, '2026-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002104', 'opening', '2026-09-01', 9007199254740990, '00000000-0000-0000-0000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002104', 2, '2026-09-02'))$test$, '22023', 'payout ledger amounts exceed the safe integer range', 'save insert rejects aggregate overflow');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'save insert rejects aggregate overflow rolls back all financial state');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002104', 1, '2026-09-02'))$test$, 'save accepts exact positive boundary');
reset role;

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002105', 'Synthetic integer fixture', '2026-09-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002105', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002105', 'normal', 1000, '2026-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002105', 'opening', '2026-09-01', 9007199254740990, '00000000-0000-0000-0000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002105', 1, '2026-09-02'))$test$, 'initial shift reaches exact positive boundary');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002105', 2, '2026-09-02', (select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002105')))$test$, '22023', 'payout ledger amounts exceed the safe integer range', 'save edit rejects aggregate overflow');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'save edit rejects aggregate overflow rolls back all financial state');
reset role;

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002106', 'Synthetic integer fixture', '2026-09-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002106', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002106', 'normal', 1000, '2026-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002106', 'opening', '2026-09-01', 0, '00000000-0000-0000-0000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002106', 1, '2026-09-02'))$test$, 'delete fixture shift saves');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002106', -9007199254740991, '2026-09-03', 'adjustment'))$test$, 'delete fixture negative boundary remains safe');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002106', -1, '2026-09-04', 'adjustment'))$test$, 'delete fixture reaches negative boundary');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.soft_delete_shift((select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002106'), 1, 'Synthetic revision', gen_random_uuid())$test$, '22023', 'payout ledger amounts exceed the safe integer range', 'soft delete rejects negative aggregate overflow');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'soft delete rejects negative aggregate overflow rolls back all financial state');
reset role;

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002107', 'Synthetic integer fixture', '2026-09-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002107', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002107', 'normal', 1000, '2026-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002107', 'opening', '2026-09-01', 0, '00000000-0000-0000-0000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002107', 1, '2026-09-02'))$test$, 'delete boundary shift saves');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002107', -9007199254740991, '2026-09-03', 'adjustment'))$test$, 'delete boundary fixture records');
select lives_ok($test$select public.soft_delete_shift((select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002107'), 1, 'Synthetic revision', gen_random_uuid())$test$, 'soft delete accepts exact negative boundary');
select lives_ok($test$select public.restore_shift((select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002107'), 2, 'Synthetic revision', gen_random_uuid())$test$, 'restore returns to safe balance');
reset role;

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002108', 'Synthetic integer fixture', '2026-09-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002108', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002108', 'normal', 1000, '2026-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002108', 'opening', '2026-09-01', 9007199254740990, '00000000-0000-0000-0000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002108', 1, '2026-09-02'))$test$, 'restore boundary fixture saves');
select lives_ok($test$select public.soft_delete_shift((select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002108'), 1, 'Synthetic revision', gen_random_uuid())$test$, 'restore fixture deletes');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002108', 1, '2026-09-03', 'adjustment'))$test$, 'restore fixture fills remaining safe range');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.restore_shift((select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002108'), 2, 'Synthetic revision', gen_random_uuid())$test$, '22023', 'payout ledger amounts exceed the safe integer range', 'restore rejects positive aggregate overflow');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'restore rejects positive aggregate overflow rolls back all financial state');
reset role;

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002109', 'Synthetic integer fixture', '2026-09-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002109', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002109', 'normal', 1000, '2026-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002109', 'opening', '2026-09-01', 9007199254740990, '00000000-0000-0000-0000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002109', 1, '2026-09-02'))$test$, 'restore exact boundary fixture saves');
select lives_ok($test$select public.soft_delete_shift((select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002109'), 1, 'Synthetic revision', gen_random_uuid())$test$, 'restore exact boundary fixture deletes');
select lives_ok($test$select public.restore_shift((select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002109'), 2, 'Synthetic revision', gen_random_uuid())$test$, 'restore accepts exact positive boundary');
reset role;

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002110', 'Synthetic integer fixture', '2026-09-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002110', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002110', 'normal', 1000, '2026-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002110', 'opening', '2026-09-01', 9007199254740991, '00000000-0000-0000-0000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002110', -1, '2026-09-02', 'adjustment'))$test$, 'void balancing adjustment records');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002110', 1, '2026-09-03', 'adjustment'))$test$, 'void positive fixture reaches boundary');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.void_ledger_transaction(jsonb_build_object('householdId','00000000-0000-0000-0000-000000002110','transactionId',(select id from public.ledger_transactions where household_id='00000000-0000-0000-0000-000000002110' and effective_on='2026-09-02'),'expectedVersion',1,'reason','Synthetic void','idempotencyKey',gen_random_uuid()))$test$, '22023', 'payout ledger amounts exceed the safe integer range', 'void rejects positive aggregate overflow');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'void rejects positive aggregate overflow rolls back all financial state');
reset role;

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002111', 'Synthetic integer fixture', '2026-09-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002111', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002111', 'normal', 1000, '2026-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002111', 'opening', '2026-09-01', 0, '00000000-0000-0000-0000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002111', 1, '2026-09-02', 'adjustment'))$test$, 'void balancing adjustment records');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002111', -9007199254740991, '2026-09-03', 'adjustment'))$test$, 'void negative fixture approaches boundary');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002111', -1, '2026-09-04', 'adjustment'))$test$, 'void negative fixture reaches boundary');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.void_ledger_transaction(jsonb_build_object('householdId','00000000-0000-0000-0000-000000002111','transactionId',(select id from public.ledger_transactions where household_id='00000000-0000-0000-0000-000000002111' and effective_on='2026-09-02'),'expectedVersion',1,'reason','Synthetic void','idempotencyKey',gen_random_uuid()))$test$, '22023', 'payout ledger amounts exceed the safe integer range', 'void rejects negative aggregate overflow');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'void rejects negative aggregate overflow rolls back all financial state');
reset role;

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002112', 'Synthetic integer fixture', '2026-09-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002112', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002112', 'normal', 1000, '2026-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002112', 'opening', '2026-09-01', 9007199254740991, '00000000-0000-0000-0000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002112', -1, '2026-09-02', 'adjustment'))$test$, 'void boundary adjustment records');
select lives_ok($test$select public.void_ledger_transaction(jsonb_build_object('householdId','00000000-0000-0000-0000-000000002112','transactionId',(select id from public.ledger_transactions where household_id='00000000-0000-0000-0000-000000002112' and effective_on='2026-09-02'),'expectedVersion',1,'reason','Synthetic void','idempotencyKey',gen_random_uuid()))$test$, 'void accepts exact positive boundary');
reset role;

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002113', 'Synthetic integer fixture', '2026-09-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002113', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002113', 'normal', 1000, '2026-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002113', 'opening', '2026-09-01', 9007199254740991, '00000000-0000-0000-0000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002113', -1, '2026-09-02', 'adjustment'))$test$, 'intermediate void compensator records');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002113', 1, '2026-09-03', 'adjustment'))$test$, 'intermediate void spike records');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002113', -1, '2026-09-04', 'adjustment'))$test$, 'intermediate void final compensator records');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.void_ledger_transaction(jsonb_build_object('householdId','00000000-0000-0000-0000-000000002113','transactionId',(select id from public.ledger_transactions where household_id='00000000-0000-0000-0000-000000002113' and effective_on='2026-09-02'),'expectedVersion',1,'reason','Synthetic void','idempotencyKey',gen_random_uuid()))$test$, '22023', 'payout ledger amounts exceed the safe integer range', 'void rejects unsafe intermediate balance with safe final balance');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'void rejects unsafe intermediate balance with safe final balance rolls back all financial state');
reset role;

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002114', 'Synthetic integer fixture', '2026-09-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002114', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002114', 'normal', 1000, '2026-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002114', 'opening', '2026-09-01', 0, '00000000-0000-0000-0000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002114', 1, '2026-09-02'))$test$, 'text fixture shift saves');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002114', -1, '2026-09-03', 'payout'))$test$, 'text fixture payout records');
reset role;
select throws_ok($test$update public.profiles set display_name = repeat('x',251) where id='00000000-0000-0000-0000-000000000002'$test$, '23514', 'new row for relation "profiles" violates check constraint "profiles_display_name_length"', 'profiles.display_name rejects overlong direct write');
select lives_ok($test$update public.profiles set display_name = repeat('x',250) where id='00000000-0000-0000-0000-000000000002'$test$, 'profiles.display_name accepts exact limit');
select throws_ok($test$update public.households set name = repeat('x',251) where id='00000000-0000-0000-0000-000000002114'$test$, '23514', 'new row for relation "households" violates check constraint "households_name_length"', 'households.name rejects overlong direct write');
select lives_ok($test$update public.households set name = repeat('x',250) where id='00000000-0000-0000-0000-000000002114'$test$, 'households.name accepts exact limit');
select throws_ok($test$update public.shifts set note = repeat('x',501) where household_id='00000000-0000-0000-0000-000000002114'$test$, '23514', 'new row for relation "shifts" violates check constraint "shifts_note_length"', 'shifts.note rejects overlong direct write');
select lives_ok($test$update public.shifts set note = repeat('x',500) where household_id='00000000-0000-0000-0000-000000002114'$test$, 'shifts.note accepts exact limit');
select throws_ok($test$insert into public.shift_deductions (household_id,shift_id,amount_cents,reason) values ('00000000-0000-0000-0000-000000002114',(select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002114'),1,repeat('x',251))$test$, '23514', 'new row for relation "shift_deductions" violates check constraint "shift_deductions_reason_length"', 'shift_deductions.reason rejects overlong direct write');
select lives_ok($test$insert into public.shift_deductions (household_id,shift_id,amount_cents,reason) values ('00000000-0000-0000-0000-000000002114',(select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002114'),1,repeat('x',250))$test$, 'shift_deductions.reason accepts exact limit');
select throws_ok($test$update public.ledger_transactions set reason = repeat('x',251) where household_id='00000000-0000-0000-0000-000000002114'$test$, '23514', 'new row for relation "ledger_transactions" violates check constraint "ledger_transactions_reason_length"', 'ledger_transactions.reason rejects overlong direct write');
select lives_ok($test$update public.ledger_transactions set reason = repeat('x',250) where household_id='00000000-0000-0000-0000-000000002114'$test$, 'ledger_transactions.reason accepts exact limit');
select throws_ok($test$insert into public.audit_events (household_id,entity_type,entity_id,action,reason) values ('00000000-0000-0000-0000-000000002114','shift',(select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002114'),'test',repeat('x',501))$test$, '23514', 'new row for relation "audit_events" violates check constraint "audit_events_reason_length"', 'audit_events.reason rejects overlong direct write');
select lives_ok($test$insert into public.audit_events (household_id,entity_type,entity_id,action,reason) values ('00000000-0000-0000-0000-000000002114','shift',(select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002114'),'test',repeat('x',500))$test$, 'audit_events.reason accepts exact limit');
select throws_ok($test$insert into public.ledger_allocation_rule_households (household_id,reason) values ('00000000-0000-0000-0000-000000002114',repeat('x',501))$test$, '23514', 'new row for relation "ledger_allocation_rule_households" violates check constraint "ledger_allocation_rule_households_reason_length"', 'ledger_allocation_rule_households.reason rejects overlong direct write');
select lives_ok($test$insert into public.ledger_allocation_rule_households (household_id,reason) values ('00000000-0000-0000-0000-000000002114',repeat('x',500))$test$, 'ledger_allocation_rule_households.reason accepts exact limit');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002114', 1, '2026-09-05') || jsonb_build_object('note', repeat('x',501)))$test$, '22023', 'note must be at most 500 characters', 'note RPC rejects overlong text');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'note RPC rejects overlong text rolls back all financial state');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002114', 1, '2026-09-05') || jsonb_build_object('note', repeat('x',500)))$test$, 'note RPC accepts exact limit');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002114', 1, '2026-09-05') || jsonb_build_object('deductionReason', repeat('x',251), 'deductionCents', 1))$test$, '22023', 'deductionReason must be at most 250 characters', 'deductionReason RPC rejects overlong text');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'deductionReason RPC rejects overlong text rolls back all financial state');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002114', 1, '2026-09-05') || jsonb_build_object('deductionReason', repeat('x',250), 'deductionCents', 1))$test$, 'deductionReason RPC accepts exact limit');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002114',1,'2026-09-06') || jsonb_build_object('reason',repeat('x',251)))$test$, '22023', 'reason must be at most 250 characters', 'record RPC rejects overlong reason');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'record RPC rejects overlong reason rolls back all financial state');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002114',1,'2026-09-06') || jsonb_build_object('reason',repeat('x',250)))$test$, 'record RPC accepts exact reason limit');
reset role;

insert into public.households (id, name, ledger_started_on) values ('00000000-0000-0000-0000-000000002115', 'Synthetic integer fixture', '2026-09-01');
insert into public.household_members (household_id, user_id, role) values ('00000000-0000-0000-0000-000000002115', '00000000-0000-0000-0000-000000000002', 'owner');
insert into public.wage_rates (household_id, role, rate_cents_per_hour, effective_from) values ('00000000-0000-0000-0000-000000002115', 'normal', 1000, '2026-01-01');
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents, created_by) values ('00000000-0000-0000-0000-000000002115', 'opening', '2026-09-01', 0, '00000000-0000-0000-0000-000000000002');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002115', 1, '2026-09-02'))$test$, 'revision text fixture saves');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.soft_delete_shift((select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002115'), 1, repeat('x',501), gen_random_uuid())$test$, '22023', 'reason must be at most 500 characters', 'delete RPC rejects overlong reason');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'delete RPC rejects overlong reason rolls back all financial state');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.soft_delete_shift((select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002115'), 1, repeat('x',500), gen_random_uuid())$test$, 'delete RPC accepts exact reason limit');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.restore_shift((select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002115'), 2, repeat('x',501), gen_random_uuid())$test$, '22023', 'reason must be at most 500 characters', 'restore RPC rejects overlong reason');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'restore RPC rejects overlong reason rolls back all financial state');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.restore_shift((select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002115'), 2, repeat('x',500), gen_random_uuid())$test$, 'restore RPC accepts exact reason limit');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select throws_ok($test$select public.void_ledger_transaction(jsonb_build_object('householdId','00000000-0000-0000-0000-000000002114','transactionId',(select id from public.ledger_transactions where household_id='00000000-0000-0000-0000-000000002114' and effective_on='2026-09-03'),'expectedVersion',1,'reason',repeat('x',501),'idempotencyKey',gen_random_uuid()))$test$, '22023', 'reason must be at most 500 characters', 'void RPC rejects overlong audit reason');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'void RPC rejects overlong audit reason rolls back all financial state');
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok($test$select public.void_ledger_transaction(jsonb_build_object('householdId','00000000-0000-0000-0000-000000002114','transactionId',(select id from public.ledger_transactions where household_id='00000000-0000-0000-0000-000000002114' and effective_on='2026-09-03'),'expectedVersion',1,'reason',repeat('x',500),'idempotencyKey',gen_random_uuid()))$test$, 'void RPC accepts exact audit reason limit');
reset role;
select throws_ok($test$select public.append_financial_audit_event('00000000-0000-0000-0000-000000002114','shift',(select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002115'),'test',null,null,'00000000-0000-0000-0000-000000000002',repeat('x',501))$test$, '22023', 'reason must be at most 500 characters', 'append audit rejects overlong reason');
select lives_ok($test$select public.append_financial_audit_event('00000000-0000-0000-0000-000000002114','shift',(select id from public.shifts where household_id = '00000000-0000-0000-0000-000000002115'),'test',null,null,'00000000-0000-0000-0000-000000000002',repeat('x',500))$test$, 'append audit accepts exact limit');
update public.ledger_transactions set status='active', voided_at=null,voided_by=null,void_reason=null where household_id='00000000-0000-0000-0000-000000002114' and kind='payout';
select throws_ok($test$select public.set_payout_targets((select id from public.ledger_transactions where household_id='00000000-0000-0000-0000-000000002114' and kind='payout'),null,repeat('x',501))$test$, '22023', 'reason must be at most 500 characters', 'set payout targets rejects overlong reason');
select lives_ok($test$select public.set_payout_targets((select id from public.ledger_transactions where household_id='00000000-0000-0000-0000-000000002114' and kind='payout'),null,repeat('x',500))$test$, 'set payout targets accepts exact limit');
select throws_ok($test$select public.reallocate_household('00000000-0000-0000-0000-000000002115',repeat('x',501),(public.preview_household_reallocation('00000000-0000-0000-0000-000000002115', public.household_payout_targets('00000000-0000-0000-0000-000000002115')) ->> 'planDigest'))$test$, '22023', 'reason must be at most 500 characters', 'reallocate rejects overlong reason');
select lives_ok($test$select public.reallocate_household('00000000-0000-0000-0000-000000002115',repeat('x',500),(public.preview_household_reallocation('00000000-0000-0000-0000-000000002115', public.household_payout_targets('00000000-0000-0000-0000-000000002115')) ->> 'planDigest'))$test$, 'reallocate accepts exact limit');

reset role;
-- The rule's allocation trigger runs before the RPC guard. Its writes must roll back too.
insert into public.households (id, name, ledger_started_on)
values ('00000000-0000-0000-0000-000000002190', 'Synthetic allocation rollback', '2026-09-01');
insert into public.household_members (household_id,user_id,role)
values ('00000000-0000-0000-0000-000000002190','00000000-0000-0000-0000-000000000002','owner');
insert into public.ledger_allocation_rule_households (household_id,reason)
values ('00000000-0000-0000-0000-000000002190','Synthetic rule');
insert into public.ledger_transactions (household_id,kind,effective_on,signed_amount_cents)
values ('00000000-0000-0000-0000-000000002190','opening','2026-09-01',9007199254740991);
set local role authenticated;
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002190',-1,'2026-09-02','payout'))$test$, 'on-rule payout allocates against opening');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002190',1,'2026-09-03'))$test$, 'on-rule adjustment reaches boundary');
reset role;
select is((select count(*) from public.ledger_allocations where household_id='00000000-0000-0000-0000-000000002190'), 1::bigint, 'rollback fixture has an allocation to release');
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select throws_ok($test$select public.void_ledger_transaction(jsonb_build_object(
  'householdId','00000000-0000-0000-0000-000000002190',
  'transactionId',(select id from public.ledger_transactions where household_id='00000000-0000-0000-0000-000000002190' and kind='payout'),
  'expectedVersion',1,'reason','Synthetic void','idempotencyKey',gen_random_uuid()))$test$,
  '22023','payout ledger amounts exceed the safe integer range','on-rule void rejects overflow');
reset role;
select is(pg_temp.financial_state(), (select state from checkpoint), 'on-rule overflow restores released allocation, audit and idempotency state');

-- A new opening may itself be exactly the boundary.
insert into public.households (id,name) values ('00000000-0000-0000-0000-000000002191','Synthetic boundary opening');
insert into public.household_members (household_id,user_id,role)
values ('00000000-0000-0000-0000-000000002191','00000000-0000-0000-0000-000000000002','owner');
set local role authenticated;
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002191',9007199254740991,'2026-09-01','opening'))$test$, 'opening accepts exact safe boundary');
select lives_ok($test$select public.get_payout_ledger('00000000-0000-0000-0000-000000002191')$test$, 'boundary opening remains readable');
reset role;

-- Accrued totals must stay readable even when adjustments cancel the balance.
reset role;
insert into public.households(id,name,ledger_started_on) values('00000000-0000-0000-0000-000000002192','Synthetic running balance fixture','2026-09-01');
insert into public.household_members(household_id,user_id,role) values('00000000-0000-0000-0000-000000002192','00000000-0000-0000-0000-000000000002','owner');
insert into public.wage_rates(household_id,role,rate_cents_per_hour,effective_from) values('00000000-0000-0000-0000-000000002192','normal',1000,'2026-01-01');
insert into public.ledger_transactions(household_id,kind,effective_on,signed_amount_cents) values('00000000-0000-0000-0000-000000002192','opening','2026-09-01',0);
insert into public.ledger_transactions(household_id,kind,effective_on,signed_amount_cents) values('00000000-0000-0000-0000-000000002192','accrual','2026-09-02',9007199254740990);
set local role authenticated;
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002192',-9007199254740990,'2026-09-03'))$test$, 'accrued fixture balance is cancelled');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select throws_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002192',2,'2026-09-04'))$test$,'22023','payout ledger amounts exceed the safe integer range','save rejects accrued aggregate overflow despite safe running balances');
reset role;
select is(pg_temp.financial_state(),(select state from checkpoint),'save rejects accrued aggregate overflow despite safe running balances restores all state');
set local role authenticated;
select lives_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002192',1,'2026-09-04'))$test$, 'accrued aggregate at exact boundary accepted');
reset role;
insert into public.households(id,name,ledger_started_on) values('00000000-0000-0000-0000-000000002193','Synthetic running balance fixture','2026-09-01');
insert into public.household_members(household_id,user_id,role) values('00000000-0000-0000-0000-000000002193','00000000-0000-0000-0000-000000000002','owner');
insert into public.wage_rates(household_id,role,rate_cents_per_hour,effective_from) values('00000000-0000-0000-0000-000000002193','normal',1000,'2026-01-01');
insert into public.ledger_transactions(household_id,kind,effective_on,signed_amount_cents) values('00000000-0000-0000-0000-000000002193','opening','2026-09-01',9007199254740991);
set local role authenticated;
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002193',-1,'2026-09-04'))$test$, 'save running balance fixture compensates later');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select throws_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002193',1,'2026-09-03'))$test$,'22023','payout ledger amounts exceed the safe integer range','save rejects intermediate overflow with safe final balance');
reset role;
select is(pg_temp.financial_state(),(select state from checkpoint),'save rejects intermediate overflow with safe final balance restores all state');
reset role;
insert into public.households(id,name,ledger_started_on) values('00000000-0000-0000-0000-000000002194','Synthetic running balance fixture','2026-09-01');
insert into public.household_members(household_id,user_id,role) values('00000000-0000-0000-0000-000000002194','00000000-0000-0000-0000-000000000002','owner');
insert into public.wage_rates(household_id,role,rate_cents_per_hour,effective_from) values('00000000-0000-0000-0000-000000002194','normal',1000,'2026-01-01');
insert into public.ledger_transactions(household_id,kind,effective_on,signed_amount_cents) values('00000000-0000-0000-0000-000000002194','opening','2026-09-01',0);
set local role authenticated;
select lives_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002194',1,'2026-09-02'))$test$, 'delete intermediate fixture saves');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002194',-9007199254740991,'2026-09-03'))$test$, 'delete intermediate negative transaction records');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002194',-1,'2026-09-04'))$test$, 'delete intermediate reaches boundary');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002194',1,'2026-09-05'))$test$, 'delete intermediate final compensator records');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select throws_ok($test$select public.soft_delete_shift((select id from public.shifts where household_id='00000000-0000-0000-0000-000000002194'),1,'Synthetic revision',gen_random_uuid())$test$,'22023','payout ledger amounts exceed the safe integer range','delete rejects intermediate overflow with safe final balance');
reset role;
select is(pg_temp.financial_state(),(select state from checkpoint),'delete rejects intermediate overflow with safe final balance restores all state');
reset role;
insert into public.households(id,name,ledger_started_on) values('00000000-0000-0000-0000-000000002195','Synthetic running balance fixture','2026-09-01');
insert into public.household_members(household_id,user_id,role) values('00000000-0000-0000-0000-000000002195','00000000-0000-0000-0000-000000000002','owner');
insert into public.wage_rates(household_id,role,rate_cents_per_hour,effective_from) values('00000000-0000-0000-0000-000000002195','normal',1000,'2026-01-01');
insert into public.ledger_transactions(household_id,kind,effective_on,signed_amount_cents) values('00000000-0000-0000-0000-000000002195','opening','2026-09-01',9007199254740990);
set local role authenticated;
select lives_ok($test$select public.save_shift(pg_temp.shift_command('00000000-0000-0000-0000-000000002195',1,'2026-09-03'))$test$, 'restore intermediate fixture saves');
select lives_ok($test$select public.soft_delete_shift((select id from public.shifts where household_id='00000000-0000-0000-0000-000000002195'),1,'Synthetic revision',gen_random_uuid())$test$, 'restore intermediate fixture deletes');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002195',1,'2026-09-02'))$test$, 'restore intermediate fills boundary before shift');
select lives_ok($test$select public.record_ledger_transaction(pg_temp.ledger_command('00000000-0000-0000-0000-000000002195',-1,'2026-09-04'))$test$, 'restore intermediate compensates after shift');
reset role;
truncate checkpoint;
insert into checkpoint select pg_temp.financial_state();
set local role authenticated;
select throws_ok($test$select public.restore_shift((select id from public.shifts where household_id='00000000-0000-0000-0000-000000002195'),2,'Synthetic revision',gen_random_uuid())$test$,'22023','payout ledger amounts exceed the safe integer range','restore rejects intermediate overflow with safe final balance');
reset role;
select is(pg_temp.financial_state(),(select state from checkpoint),'restore rejects intermediate overflow with safe final balance restores all state');
reset role;

select * from finish();
rollback;
