begin;

select plan(20);

select lives_ok(
  $$insert into public.households (id, name) values ('00000000-0000-0000-0000-000000000200', 'Foreign household')$$,
  'a second household fixture can be created'
);
select lives_ok(
  $$insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
    values
      ('00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'foreign-owner@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb),
      ('00000000-0000-0000-0000-000000000004', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'foreign-viewer@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb)$$,
  'foreign owner and viewer authentication fixtures can be created'
);
select lives_ok(
  $$insert into public.household_members (id, household_id, user_id, role)
    values
      ('00000000-0000-0000-0000-000000000201', '00000000-0000-0000-0000-000000000200', '00000000-0000-0000-0000-000000000003', 'owner'),
      ('00000000-0000-0000-0000-000000000202', '00000000-0000-0000-0000-000000000200', '00000000-0000-0000-0000-000000000004', 'viewer')$$,
  'foreign household memberships can be created'
);
select lives_ok(
  $$insert into public.shifts (id, household_id, work_date, note, created_by)
    values
      ('00000000-0000-0000-0000-000000000301', '00000000-0000-0000-0000-000000000100', '2026-08-06', 'household A shift', '00000000-0000-0000-0000-000000000001'),
      ('00000000-0000-0000-0000-000000000302', '00000000-0000-0000-0000-000000000200', '2026-08-06', 'household B shift', '00000000-0000-0000-0000-000000000003')$$,
  'separate household shift fixtures can be created'
);
select lives_ok(
  $$insert into public.source_documents (id, household_id, filename)
      values ('00000000-0000-0000-0000-000000000401', '00000000-0000-0000-0000-000000000100', 'fixture.txt');
    insert into public.source_entries (id, household_id, source_document_id, line_start, line_end, original_text, parse_status)
      values ('00000000-0000-0000-0000-000000000402', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000401', 1, 1, 'fixture entry', 'pending');
    insert into public.import_runs (id, household_id, report_sha256, status, applied_at)
      values ('00000000-0000-0000-0000-000000000403', '00000000-0000-0000-0000-000000000100', 'fixture-report', 'applied', now());
    insert into public.audit_events (id, household_id, entity_type, entity_id, action)
      values ('00000000-0000-0000-0000-000000000404', '00000000-0000-0000-0000-000000000100', 'shift', '00000000-0000-0000-0000-000000000301', 'created')$$,
  'immutable-record fixtures can be created'
);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', true);
select is((select count(*) from public.shifts where household_id = '00000000-0000-0000-0000-000000000100'), 0::bigint, 'a household B owner cannot select household A shifts');
select is((select count(*) from public.shifts where household_id = '00000000-0000-0000-0000-000000000200'), 1::bigint, 'a household B owner can select household B shifts');
select throws_ok(
  $$update public.shifts set note = 'cross-household write attempt'
    where id = '00000000-0000-0000-0000-000000000301'$$,
  '42501',
  'permission denied for table shifts'
);
select throws_ok(
  $$insert into public.shifts (id, household_id, work_date, created_by)
    values ('00000000-0000-0000-0000-000000000303', '00000000-0000-0000-0000-000000000100', '2026-08-06', '00000000-0000-0000-0000-000000000003')$$,
  '42501',
  'permission denied for table shifts'
);

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000004', true);
select is((select count(*) from public.shifts where household_id = '00000000-0000-0000-0000-000000000200'), 1::bigint, 'a viewer can select their household shift');
select throws_ok(
  $$update public.shifts set note = 'viewer write attempt'
    where id = '00000000-0000-0000-0000-000000000302'$$,
  '42501',
  'permission denied for table shifts'
);
select throws_ok(
  $$insert into public.shifts (id, household_id, work_date, created_by)
    values ('00000000-0000-0000-0000-000000000304', '00000000-0000-0000-0000-000000000200', '2026-08-06', '00000000-0000-0000-0000-000000000004')$$,
  '42501',
  'permission denied for table shifts'
);

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select is((select count(*) from public.shifts where household_id = '00000000-0000-0000-0000-000000000100'), 1::bigint, 'a seeded editor can select their household shift');
select throws_ok(
  $$update public.shifts set note = 'editor update attempt'
    where id = '00000000-0000-0000-0000-000000000301'$$,
  '42501',
  'permission denied for table shifts'
);
select throws_ok(
  $$insert into public.shifts (id, household_id, work_date, created_by)
    values ('00000000-0000-0000-0000-000000000305', '00000000-0000-0000-0000-000000000100', '2026-08-06', '00000000-0000-0000-0000-000000000002')$$,
  '42501',
  'permission denied for table shifts'
);
select throws_ok(
  $$delete from public.shifts where id = '00000000-0000-0000-0000-000000000301'$$,
  '42501',
  'permission denied for table shifts'
);
with changed as (
  update public.audit_events set action = 'tampered'
  where id = '00000000-0000-0000-0000-000000000404'
  returning id
)
select is((select count(*) from changed), 0::bigint, 'audit events have no client update policy');
with changed as (
  update public.source_entries set parse_status = 'applied'
  where id = '00000000-0000-0000-0000-000000000402'
  returning id
)
select is((select count(*) from changed), 0::bigint, 'source entries have no client update policy');
with changed as (
  update public.import_runs set status = 'failed'
  where id = '00000000-0000-0000-0000-000000000403'
  returning id
)
select is((select count(*) from changed), 0::bigint, 'applied import runs have no client update policy');

reset role;
set local role anon;
select throws_ok(
  $$select * from public.shifts$$,
  '42501',
  'permission denied for schema public'
);

select * from finish();
rollback;
