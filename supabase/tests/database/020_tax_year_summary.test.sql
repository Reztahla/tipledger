begin;

select plan(26);

set local role postgres;

insert into public.households (id, name, ledger_started_on)
values
  ('00000000-0000-0000-0000-000000002010', 'Tax summary household', '2025-01-01'),
  ('00000000-0000-0000-0000-000000002020', 'Empty tax household', '2025-01-01');

insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
values
  ('00000000-0000-0000-0000-000000002011', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'tax-member@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb),
  ('00000000-0000-0000-0000-000000002021', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'empty-tax-member@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb);

insert into public.household_members (id, household_id, user_id, role)
values
  ('00000000-0000-0000-0000-000000002012', '00000000-0000-0000-0000-000000002010', '00000000-0000-0000-0000-000000002011', 'owner'),
  ('00000000-0000-0000-0000-000000002022', '00000000-0000-0000-0000-000000002020', '00000000-0000-0000-0000-000000002021', 'owner');

-- Shifts for Tax summary household:
-- 2031: draft shift in 2024 (must be ignored everywhere, including firstActiveWorkDate)
-- 2032: deleted shift in 2024 (must be ignored everywhere, including firstActiveWorkDate)
-- 2033: active Dec 31, 2025 shift with due-back accrued in 2025, cash tips, and deductions
-- 2034: active Feb 15, 2026 split shift (20m normal @ 1000/hr + 20m supervisor @ 1500/hr => 833 total, 333 normal, 500 supervisor)
insert into public.shifts (id, household_id, work_date, status, created_by)
values
  ('00000000-0000-0000-0000-000000002031', '00000000-0000-0000-0000-000000002010', '2024-03-01', 'draft', '00000000-0000-0000-0000-000000002011'),
  ('00000000-0000-0000-0000-000000002032', '00000000-0000-0000-0000-000000002010', '2024-06-01', 'draft', '00000000-0000-0000-0000-000000002011'),
  ('00000000-0000-0000-0000-000000002033', '00000000-0000-0000-0000-000000002010', '2025-12-31', 'draft', '00000000-0000-0000-0000-000000002011'),
  ('00000000-0000-0000-0000-000000002034', '00000000-0000-0000-0000-000000002010', '2026-02-15', 'draft', '00000000-0000-0000-0000-000000002011');

insert into public.work_segments (id, household_id, shift_id, start_minute, end_minute, duration_minutes, role, rate_cents_per_hour)
values
  ('00000000-0000-0000-0000-000000002041', '00000000-0000-0000-0000-000000002010', '00000000-0000-0000-0000-000000002031', 960, 1020, 60, 'normal', 1000),
  ('00000000-0000-0000-0000-000000002042', '00000000-0000-0000-0000-000000002010', '00000000-0000-0000-0000-000000002032', 960, 1020, 60, 'normal', 1000),
  ('00000000-0000-0000-0000-000000002043', '00000000-0000-0000-0000-000000002010', '00000000-0000-0000-0000-000000002033', 1020, 1320, 300, 'normal', 1500),
  ('00000000-0000-0000-0000-000000002044', '00000000-0000-0000-0000-000000002010', '00000000-0000-0000-0000-000000002034', 960, 980, 20, 'normal', 1000),
  ('00000000-0000-0000-0000-000000002045', '00000000-0000-0000-0000-000000002010', '00000000-0000-0000-0000-000000002034', 980, 1000, 20, 'supervisor', 1500);

insert into public.shift_tips (id, household_id, shift_id, due_back_cents, cash_cents)
values
  ('00000000-0000-0000-0000-000000002051', '00000000-0000-0000-0000-000000002010', '00000000-0000-0000-0000-000000002033', 15000, 4500),
  ('00000000-0000-0000-0000-000000002052', '00000000-0000-0000-0000-000000002010', '00000000-0000-0000-0000-000000002034', 6000, 3200);

insert into public.shift_deductions (id, household_id, shift_id, amount_cents, reason)
values
  ('00000000-0000-0000-0000-000000002061', '00000000-0000-0000-0000-000000002010', '00000000-0000-0000-0000-000000002031', 999, 'Draft deduction'),
  ('00000000-0000-0000-0000-000000002062', '00000000-0000-0000-0000-000000002010', '00000000-0000-0000-0000-000000002033', 250, 'Meal'),
  ('00000000-0000-0000-0000-000000002063', '00000000-0000-0000-0000-000000002010', '00000000-0000-0000-0000-000000002033', 150, 'Breakage');

update public.shifts
set status = 'active'
where id in (
  '00000000-0000-0000-0000-000000002032',
  '00000000-0000-0000-0000-000000002033',
  '00000000-0000-0000-0000-000000002034'
);

update public.shifts
set status = 'deleted',
  deleted_at = now(),
  deleted_by = '00000000-0000-0000-0000-000000002011',
  delete_reason = 'duplicate test entry'
where id = '00000000-0000-0000-0000-000000002032';

-- Ledger transactions for Tax summary household:
-- 2070: legacy_settlement on 2024-12-15 (must be ignored)
-- 2071: opening balance +10000 on 2025-01-01
-- 2072: accrual +15000 on 2025-12-31 (matching shift 2033)
-- 2073: crossover payout -15000 on 2026-01-02 (paid in 2026 for Dec 31 2025 shift)
-- 2074: accrual +6000 on 2026-02-15 (matching shift 2034)
-- 2075: positive adjustment +1200 on 2026-03-01
-- 2076: negative adjustment -500 on 2026-03-10
-- 2077: voided payout -4000 on 2026-04-01 (must be ignored)
insert into public.ledger_transactions (id, household_id, shift_id, kind, effective_on, signed_amount_cents, reason, created_by, status)
values
  ('00000000-0000-0000-0000-000000002070', '00000000-0000-0000-0000-000000002010', null, 'legacy_settlement', '2024-12-15', -5000, 'Legacy', '00000000-0000-0000-0000-000000002011', 'active'),
  ('00000000-0000-0000-0000-000000002071', '00000000-0000-0000-0000-000000002010', null, 'opening', '2025-01-01', 10000, 'Opening balance', '00000000-0000-0000-0000-000000002011', 'active'),
  ('00000000-0000-0000-0000-000000002072', '00000000-0000-0000-0000-000000002010', '00000000-0000-0000-0000-000000002033', 'accrual', '2025-12-31', 15000, null, '00000000-0000-0000-0000-000000002011', 'active'),
  ('00000000-0000-0000-0000-000000002073', '00000000-0000-0000-0000-000000002010', null, 'payout', '2026-01-02', -15000, 'Biweekly tip payout', '00000000-0000-0000-0000-000000002011', 'active'),
  ('00000000-0000-0000-0000-000000002074', '00000000-0000-0000-0000-000000002010', '00000000-0000-0000-0000-000000002034', 'accrual', '2026-02-15', 6000, null, '00000000-0000-0000-0000-000000002011', 'active'),
  ('00000000-0000-0000-0000-000000002075', '00000000-0000-0000-0000-000000002010', null, 'adjustment', '2026-03-01', 1200, 'Underpaid shift correction', '00000000-0000-0000-0000-000000002011', 'active'),
  ('00000000-0000-0000-0000-000000002076', '00000000-0000-0000-0000-000000002010', null, 'adjustment', '2026-03-10', -500, 'Overpayment credit', '00000000-0000-0000-0000-000000002011', 'active'),
  ('00000000-0000-0000-0000-000000002077', '00000000-0000-0000-0000-000000002010', null, 'payout', '2026-04-01', -4000, 'Voided payout', '00000000-0000-0000-0000-000000002011', 'active');

update public.ledger_transactions
set status = 'voided',
  voided_at = now(),
  voided_by = '00000000-0000-0000-0000-000000002011',
  void_reason = 'entered twice'
where id = '00000000-0000-0000-0000-000000002077';

-- 1. Privilege checks
select ok(
  not has_function_privilege('anon', 'public.get_tax_year_summary(uuid, integer)', 'execute'),
  'anonymous users cannot execute get_tax_year_summary'
);
select ok(
  not has_function_privilege('public', 'public.get_tax_year_summary(uuid, integer)', 'execute'),
  'public role cannot execute get_tax_year_summary'
);
select ok(
  has_function_privilege('authenticated', 'public.get_tax_year_summary(uuid, integer)', 'execute'),
  'authenticated users can execute get_tax_year_summary'
);

set local role authenticated;

-- 2. Auth and validation checks
select set_config('request.jwt.claim.sub', '', true);
select throws_ok(
  $$select public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2026)$$,
  '42501',
  'tax year summary is unavailable',
  'unauthenticated requests are rejected'
);

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000002021', true);
select throws_ok(
  $$select public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2026)$$,
  '42501',
  'tax year summary is unavailable',
  'cross-household member is denied'
);

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000002011', true);
select throws_ok(
  $$select public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 0)$$,
  '22023',
  'tax year summary query is invalid',
  'year 0 is rejected'
);
select throws_ok(
  $$select public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 10000)$$,
  '22023',
  'tax year summary query is invalid',
  'year 10000 is rejected'
);

-- 3. 2025 summary: Dec 31 accrual, opening balance, deductions, cash excluded from ledger balance, no crossover payout yet
select is(
  jsonb_array_length(public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2025) -> 'months'),
  12,
  'returns all 12 months for 2025'
);
select is(
  public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2025) -> 'annual' ->> 'dueBackAccruedCents',
  '15000',
  '2025 due-back accrued includes Dec 31 shift'
);
select is(
  public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2025) -> 'annual' ->> 'payoutsReceivedCents',
  '0',
  '2025 payouts received excludes Jan 2 2026 crossover payout'
);
select is(
  public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2025) -> 'annual' ->> 'cashTipsCents',
  '4500',
  '2025 cash tips reflects active Dec 31 shift'
);
select is(
  public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2025) -> 'annual' ->> 'deductionsCents',
  '400',
  '2025 deductions sum active shift deductions and exclude draft deductions'
);
select is(
  public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2025) -> 'annual' ->> 'yearEndBalanceCents',
  '25000',
  '2025 year-end balance includes opening (+10000) + accrual (+15000) and excludes cash tips and legacy_settlement'
);
select is(
  jsonb_array_length(public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2025) -> 'payoutEvents'),
  0,
  '2025 has no payout or adjustment events'
);

-- 4. 2026 summary: crossover payout received in Jan, split-shift rounding, adjustments, year-end balance
select is(
  public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2026) -> 'annual' ->> 'normalMinutes',
  '20',
  '2026 normal minutes match split shift'
);
select is(
  public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2026) -> 'annual' ->> 'supervisorMinutes',
  '20',
  '2026 supervisor minutes match split shift'
);
select is(
  public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2026) -> 'annual' ->> 'normalGrossWageCents',
  '333',
  '2026 normal gross wage matches get_analytics_report split-shift rounding'
);
select is(
  public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2026) -> 'annual' ->> 'supervisorGrossWageCents',
  '500',
  '2026 supervisor gross wage receives split-shift remainder'
);
select is(
  public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2026) -> 'annual' ->> 'totalGrossWageCents',
  public.get_analytics_report('00000000-0000-0000-0000-000000002010', '2026-01-01', '2026-12-31', array[]::text[]) -> 'summary' ->> 'grossWageCents',
  '2026 total gross wage matches get_analytics_report exactly'
);
select is(
  public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2026) -> 'annual' ->> 'payoutsReceivedCents',
  '15000',
  '2026 payouts received captures Jan 2 crossover payout and ignores voided payout'
);
select is(
  public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2026) -> 'annual' ->> 'adjustmentsCents',
  '700',
  '2026 adjustments net positive (+1200) and negative (-500) adjustments'
);
select is(
  public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2026) -> 'annual' ->> 'yearEndBalanceCents',
  '16700',
  '2026 year-end balance = 25000 - 15000 + 6000 + 1200 - 500 (excluding cash tips)'
);
select is(
  jsonb_array_length(public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2026) -> 'payoutEvents'),
  3,
  '2026 payoutEvents lists 1 active payout + 2 active adjustments in chronological order'
);
select is(
  public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2026) ->> 'firstActiveWorkDate',
  '2025-12-31',
  'firstActiveWorkDate skips draft and deleted shifts'
);
select is(
  public.get_tax_year_summary('00000000-0000-0000-0000-000000002010', 2026) ->> 'firstLedgerDate',
  '2025-01-01',
  'firstLedgerDate skips legacy_settlement and returns opening balance date'
);

-- 5. Empty household returns zeros and null bounds
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000002021', true);
select is(
  jsonb_build_object(
    'months', jsonb_array_length(public.get_tax_year_summary('00000000-0000-0000-0000-000000002020', 2026) -> 'months'),
    'totalGrossWageCents', public.get_tax_year_summary('00000000-0000-0000-0000-000000002020', 2026) -> 'annual' -> 'totalGrossWageCents',
    'yearEndBalanceCents', public.get_tax_year_summary('00000000-0000-0000-0000-000000002020', 2026) -> 'annual' -> 'yearEndBalanceCents',
    'firstActiveWorkDate', public.get_tax_year_summary('00000000-0000-0000-0000-000000002020', 2026) -> 'firstActiveWorkDate',
    'firstLedgerDate', public.get_tax_year_summary('00000000-0000-0000-0000-000000002020', 2026) -> 'firstLedgerDate'
  ),
  '{"months": 12, "totalGrossWageCents": 0, "yearEndBalanceCents": 0, "firstActiveWorkDate": null, "firstLedgerDate": null}'::jsonb,
  'empty household returns 12 zeroed months, zero balance, and null date bounds'
);

select * from finish();
rollback;
