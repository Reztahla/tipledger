begin;
select plan(42);

-- Grants and policies.
select is_empty(
  $$
    select relation.table_name || ' ' || privilege.privilege_name
    from unnest(array['household_members', 'profiles', 'source_documents', 'planned_shifts']) as relation(table_name)
    cross join unnest(array['insert', 'update', 'delete']) as privilege(privilege_name)
    where has_table_privilege('authenticated', 'public.' || relation.table_name, privilege.privilege_name)
      or (privilege.privilege_name <> 'delete'
        and has_any_column_privilege('authenticated', 'public.' || relation.table_name, privilege.privilege_name))
  $$,
  'authenticated holds no table or column write privilege on the hardened tables'
);
select is_empty(
  $$
    select relation.table_name || ' ' || privilege.privilege_name
    from unnest(array['household_members', 'profiles', 'source_documents', 'planned_shifts']) as relation(table_name)
    cross join unnest(array['select', 'insert', 'update', 'delete']) as privilege(privilege_name)
    where has_table_privilege('anon', 'public.' || relation.table_name, privilege.privilege_name)
      or (privilege.privilege_name <> 'delete'
        and has_any_column_privilege('anon', 'public.' || relation.table_name, privilege.privilege_name))
  $$,
  'anon holds no privilege on the hardened tables'
);
select ok(
  not has_table_privilege('authenticated', 'public.planned_shifts', 'select')
    and not has_any_column_privilege('authenticated', 'public.planned_shifts', 'select'),
  'authenticated cannot select planned shifts or any of their columns'
);
select ok(
  has_table_privilege('authenticated', 'public.household_members', 'select')
    and has_table_privilege('authenticated', 'public.profiles', 'select')
    and has_table_privilege('authenticated', 'public.source_documents', 'select'),
  'authenticated keeps select on memberships, profiles and source documents'
);
select ok(
  has_table_privilege('service_role', 'public.planned_shifts', 'select')
    and has_table_privilege('service_role', 'public.planned_shifts', 'insert')
    and has_table_privilege('service_role', 'public.planned_shifts', 'update')
    and has_table_privilege('service_role', 'public.planned_shifts', 'delete'),
  'service_role keeps its planned shift access'
);
select policies_are('public', 'household_members', array['household members select household members'], 'membership policies are select-only');
select policies_are('public', 'profiles', array['users select own profile'], 'profile policies are select-only');
select policies_are('public', 'source_documents', array['household members select source documents'], 'source document policies are select-only');
select policies_are('public', 'planned_shifts', array[]::text[], 'planned shifts have no client policies');
select ok(
  has_function_privilege('authenticated', 'public.list_planned_shifts(uuid, date, date)', 'execute')
    and (select prosecdef from pg_proc where oid = 'public.list_planned_shifts(uuid, date, date)'::regprocedure),
  'authenticated can execute the security-definer planned shift list'
);

-- Fixtures: an account with no membership, a source document and one
-- planned shift for the seeded household.
insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
values ('00000000-0000-0000-0000-000000002301', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'outsider@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb);
insert into public.source_documents (id, household_id, filename)
values ('00000000-0000-0000-0000-000000002302', '00000000-0000-0000-0000-000000000100', 'synthetic.txt');
insert into public.schedule_sources (id, household_id, vault_secret_id, url_hint, created_by)
values ('00000000-0000-0000-0000-000000002303', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002304', 'synthetic source', '00000000-0000-0000-0000-000000000001');
-- Keep the planned shift inside the rolling lookback.
create function pg_temp.listing_date()
returns date
language sql
stable
security definer
set search_path = ''
as $$
  select public.edmonton_business_date(pg_catalog.now()) - 1;
$$;

insert into public.planned_shifts (id, household_id, source_id, external_uid, starts_at, work_date, start_minute)
values ('00000000-0000-0000-0000-000000002305', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002303', 'synthetic-uid', (pg_temp.listing_date() + time '23:00') at time zone 'UTC', pg_temp.listing_date(), 1020);

-- The household owner.
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000001', true);

select throws_ok(
  $$insert into public.household_members (household_id, user_id, role)
    values ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002301', 'owner')$$,
  '42501', 'permission denied for table household_members', 'an owner cannot add a household member'
);
select throws_ok(
  $$update public.household_members set role = 'viewer' where id = '00000000-0000-0000-0000-000000000102'$$,
  '42501', 'permission denied for table household_members', 'an owner cannot change a member role'
);
select throws_ok(
  $$delete from public.household_members where id = '00000000-0000-0000-0000-000000000102'$$,
  '42501', 'permission denied for table household_members', 'an owner cannot remove a household member'
);
select is(
  (select count(*) from public.household_members where household_id = '00000000-0000-0000-0000-000000000100'),
  2::bigint, 'an owner still reads the household memberships'
);

select throws_ok(
  $$update public.profiles set email = 'changed@tipledger.test' where id = '00000000-0000-0000-0000-000000000001'$$,
  '42501', 'permission denied for table profiles', 'an owner cannot change their own profile email'
);
select throws_ok(
  $$update public.profiles set email = 'changed@tipledger.test', display_name = 'Changed' where id = '00000000-0000-0000-0000-000000000001'$$,
  '42501', 'permission denied for table profiles', 'a display name change cannot carry an email change'
);
select throws_ok(
  $$update public.profiles set display_name = 'Changed' where id = '00000000-0000-0000-0000-000000000001'$$,
  '42501', 'permission denied for table profiles', 'an owner cannot update their profile directly'
);
select throws_ok(
  $$update public.profiles set id = '00000000-0000-0000-0000-000000002301' where id = '00000000-0000-0000-0000-000000000001'$$,
  '42501', 'permission denied for table profiles', 'an owner cannot re-key their profile'
);
select throws_ok(
  $$insert into public.profiles (id, display_name, email)
    values ('00000000-0000-0000-0000-000000000001', 'Forged', 'forged@tipledger.test')$$,
  '42501', 'permission denied for table profiles', 'an owner cannot insert a profile'
);
select is((select count(*) from public.profiles), 1::bigint, 'an owner still reads only their own profile');

select throws_ok(
  $$insert into public.source_documents (household_id, filename)
    values ('00000000-0000-0000-0000-000000000100', 'forged.txt')$$,
  '42501', 'permission denied for table source_documents', 'an owner cannot insert a source document'
);
select throws_ok(
  $$update public.source_documents set filename = 'renamed.txt' where id = '00000000-0000-0000-0000-000000002302'$$,
  '42501', 'permission denied for table source_documents', 'an owner cannot update a source document'
);
select is(
  (select count(*) from public.source_documents where id = '00000000-0000-0000-0000-000000002302'),
  1::bigint, 'an owner still reads the household source documents'
);

select throws_ok(
  $$select count(*) from public.planned_shifts$$,
  '42501', 'permission denied for table planned_shifts', 'an owner cannot select planned shifts directly'
);
select throws_ok(
  $$select external_uid from public.planned_shifts$$,
  '42501', 'permission denied for table planned_shifts', 'an owner cannot read a planned shift external UID'
);
select throws_ok(
  $$select id from public.planned_shifts where household_id = '00000000-0000-0000-0000-000000000100'$$,
  '42501', 'permission denied for table planned_shifts', 'an owner cannot read planned shift columns directly'
);
select is(
  jsonb_array_length(public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date() - 9, pg_temp.listing_date() + 20)),
  1, 'an owner still lists planned shifts'
);
select is(
  public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date() - 9, pg_temp.listing_date() + 20) -> 0 ->> 'id',
  '00000000-0000-0000-0000-000000002305', 'the list returns the planned shift'
);
select is(
  (select array_agg(key order by key) from jsonb_object_keys(
    public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date() - 9, pg_temp.listing_date() + 20) -> 0) as key),
  array['endMinute', 'endsAt', 'hasLoggedShift', 'id', 'startMinute', 'startsAt', 'workDate'],
  'the list returns only the curated columns'
);
select ok(
  public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date() - 9, pg_temp.listing_date() + 20)::text not like '%synthetic-uid%',
  'the list omits the external UID'
);

-- The household editor.
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);

select throws_ok(
  $$insert into public.household_members (household_id, user_id, role)
    values ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002301', 'editor')$$,
  '42501', 'permission denied for table household_members', 'an editor cannot add a household member'
);
select throws_ok(
  $$update public.household_members set role = 'owner' where id = '00000000-0000-0000-0000-000000000102'$$,
  '42501', 'permission denied for table household_members', 'an editor cannot promote themselves'
);
select throws_ok(
  $$update public.profiles set email = 'changed@tipledger.test' where id = '00000000-0000-0000-0000-000000000002'$$,
  '42501', 'permission denied for table profiles', 'an editor cannot change their own profile email'
);
select throws_ok(
  $$insert into public.source_documents (household_id, filename)
    values ('00000000-0000-0000-0000-000000000100', 'forged.txt')$$,
  '42501', 'permission denied for table source_documents', 'an editor cannot insert a source document'
);
select throws_ok(
  $$update public.source_documents set filename = 'renamed.txt' where id = '00000000-0000-0000-0000-000000002302'$$,
  '42501', 'permission denied for table source_documents', 'an editor cannot update a source document'
);
select throws_ok(
  $$select count(*) from public.planned_shifts$$,
  '42501', 'permission denied for table planned_shifts', 'an editor cannot select planned shifts directly'
);
select is(
  jsonb_array_length(public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date() - 9, pg_temp.listing_date() + 20)),
  1, 'an editor still lists planned shifts'
);

-- An account with no membership.
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000002301', true);

select throws_ok(
  $$insert into public.household_members (household_id, user_id, role)
    values ('00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000002301', 'owner')$$,
  '42501', 'permission denied for table household_members', 'an outsider cannot join a household'
);
select throws_ok(
  $$update public.profiles set email = 'owner-claimed@tipledger.test' where id = '00000000-0000-0000-0000-000000002301'$$,
  '42501', 'permission denied for table profiles', 'an outsider cannot claim an email address'
);
select throws_ok(
  $$select public.list_planned_shifts('00000000-0000-0000-0000-000000000100', pg_temp.listing_date() - 9, pg_temp.listing_date() + 20)$$,
  '42501', 'planned shifts are unavailable', 'an outsider cannot list planned shifts'
);

-- Sign-up still creates the profile, and no browser write changed anything.
reset role;
select lives_ok(
  $$insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
    values ('00000000-0000-0000-0000-000000002306', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'owner-claimed@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb)$$,
  'a new account is not blocked by a claimed profile email'
);
select is(
  (select email from public.profiles where id = '00000000-0000-0000-0000-000000002306'),
  'owner-claimed@tipledger.test', 'handle_new_user still creates the profile'
);

select * from finish();
rollback;
