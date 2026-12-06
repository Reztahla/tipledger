begin;
select plan(15);

select throws_ok(
  $$select public.apply_household_allocations('00000000-0000-0000-0000-000000000100')$$,
  '55000', 'this household has not moved to the allocation rule', 'unadopted household is rejected');
insert into public.ledger_allocation_rule_households (household_id, reason)
values ('00000000-0000-0000-0000-000000000100', 'synthetic empty fixture');
select is(public.apply_household_allocations('00000000-0000-0000-0000-000000000100'),
  '{"inserted":0,"updated":0,"deleted":0}'::jsonb, 'empty household has no diff');
delete from public.ledger_allocation_rule_households where household_id = '00000000-0000-0000-0000-000000000100';

update public.households set ledger_started_on = '2026-01-01' where id = '00000000-0000-0000-0000-000000000100';

insert into public.shifts (id, household_id, work_date, status, created_by)
values ('00000000-0000-0000-0000-000000002200', '00000000-0000-0000-0000-000000000100', '2026-01-02', 'draft', '00000000-0000-0000-0000-000000000002');
insert into public.work_segments (household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour)
values ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002200', 600, 660, 60, 'normal', 1000);
update public.shifts set status = 'active' where id = '00000000-0000-0000-0000-000000002200';
insert into public.ledger_transactions (id, household_id, shift_id, kind, effective_on, signed_amount_cents)
values
  ('00000000-0000-0000-0000-000000002201', '00000000-0000-0000-0000-000000000100', null, 'opening', '2026-01-01', 100),
  ('00000000-0000-0000-0000-000000002202', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002200', 'accrual', '2026-01-02', 100),
  ('00000000-0000-0000-0000-000000002203', '00000000-0000-0000-0000-000000000100', null, 'payout', '2026-01-03', -150),
  ('00000000-0000-0000-0000-000000002204', '00000000-0000-0000-0000-000000000100', null, 'payout', '2026-01-04', -50);

insert into public.ledger_allocation_rule_households (household_id, reason)
values ('00000000-0000-0000-0000-000000000100', 'synthetic diff fixture');
select set_config('tipledger.allocation_writes', 'on', true);
delete from public.ledger_allocations where household_id = '00000000-0000-0000-0000-000000000100';
insert into public.ledger_allocations (id, household_id, payout_transaction_id, accrual_transaction_id, amount_cents, created_at)
values
  ('00000000-0000-0000-0000-000000002211', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002203', '00000000-0000-0000-0000-000000002201', 1, '2026-01-01'),
  ('00000000-0000-0000-0000-000000002212', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002203', '00000000-0000-0000-0000-000000002201', 2, '2026-01-02'),
  ('00000000-0000-0000-0000-000000002213', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002204', '00000000-0000-0000-0000-000000002201', 3, '2026-01-01');
select set_config('tipledger.allocation_writes', 'off', true);

create temporary view desired as
select payout_id, claim_id, sum(amount_cents)::bigint as amount_cents
from public.compute_household_allocations('00000000-0000-0000-0000-000000000100',
  public.household_payout_targets('00000000-0000-0000-0000-000000000100'))
group by payout_id, claim_id;
create temporary view actual as
select payout_transaction_id as payout_id, accrual_transaction_id as claim_id, amount_cents
from public.ledger_allocations where household_id = '00000000-0000-0000-0000-000000000100';

select is(public.apply_household_allocations('00000000-0000-0000-0000-000000000100'),
  '{"inserted":2,"updated":1,"deleted":2}'::jsonb, 'diff counts inserts, changed amounts, stale rows and duplicate copies');
select results_eq('select * from actual order by 1,2', 'select * from desired order by 1,2', 'allocations equal grouped computation');
select ok(exists(select 1 from public.ledger_allocations where id = '00000000-0000-0000-0000-000000002211'), 'dedupe retains earliest copy');
select is(current_setting('tipledger.allocation_writes'), 'off', 'write guard is restored');
select is(public.apply_household_allocations('00000000-0000-0000-0000-000000000100'),
  '{"inserted":0,"updated":0,"deleted":0}'::jsonb, 'second apply has no diff');

insert into public.shifts (id, household_id, work_date, status, created_by)
select md5('scale-shift-' || n)::uuid, '00000000-0000-0000-0000-000000000100',
  '2026-02-01'::date + n, 'draft', '00000000-0000-0000-0000-000000000002'
from generate_series(1, 220) as n;
insert into public.work_segments (household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour)
select household_id, id, 600, 660, 60, 'normal', 1000
from public.shifts where id in (select md5('scale-shift-' || n)::uuid from generate_series(1,220) as n);
update public.shifts set status = 'active'
where id in (select md5('scale-shift-' || n)::uuid from generate_series(1,220) as n);
insert into public.ledger_transactions (household_id, shift_id, kind, effective_on, signed_amount_cents)
select household_id, id, 'accrual', work_date, 100
from public.shifts where id in (select md5('scale-shift-' || n)::uuid from generate_series(1,220) as n);
insert into public.ledger_transactions (household_id, kind, effective_on, signed_amount_cents)
select '00000000-0000-0000-0000-000000000100', 'payout', '2026-10-01'::date + n, -1000
from generate_series(1,22) as n;
select set_config('tipledger.allocation_writes', 'on', true);
delete from public.ledger_allocations where household_id = '00000000-0000-0000-0000-000000000100';
select set_config('tipledger.allocation_writes', 'off', true);
select is(public.apply_household_allocations('00000000-0000-0000-0000-000000000100'),
  '{"inserted":223,"updated":0,"deleted":0}'::jsonb, 'scale apply rebuilds all allocations');
select results_eq('select * from actual order by 1,2', 'select * from desired order by 1,2', 'scale allocations equal grouped computation');
select is(public.apply_household_allocations('00000000-0000-0000-0000-000000000100'),
  '{"inserted":0,"updated":0,"deleted":0}'::jsonb, 'scale rerun has no diff');

select ok(has_function_privilege('service_role', 'public.apply_household_allocations(uuid)', 'execute'), 'service role can execute');
select ok(not has_function_privilege('anon', 'public.apply_household_allocations(uuid)', 'execute'), 'anon cannot execute');
select ok(not has_function_privilege('authenticated', 'public.apply_household_allocations(uuid)', 'execute'), 'authenticated cannot execute');
select ok((select prosecdef from pg_proc where oid = 'public.apply_household_allocations(uuid)'::regprocedure), 'function remains security definer');
select is((select proconfig from pg_proc where oid = 'public.apply_household_allocations(uuid)'::regprocedure),
  array['search_path=""']::text[], 'function keeps empty search path');
select * from finish();
rollback;
