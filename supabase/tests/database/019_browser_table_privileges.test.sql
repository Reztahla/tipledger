begin;
select plan(7);

-- TRUNCATE, TRIGGER, REFERENCES and MAINTAIN aren't governed by RLS, and the
-- browser never needs them.
select is_empty(
  $$
    select browser_role.role_name || ' ' || privilege.privilege_name || ' ' || relation.relname
    from pg_class as relation
    cross join unnest(array['anon', 'authenticated']) as browser_role(role_name)
    cross join unnest(array['truncate', 'trigger', 'references', 'maintain']) as privilege(privilege_name)
    where relation.relnamespace = 'public'::regnamespace
      and relation.relkind in ('r', 'p', 'v', 'm', 'f')
      and (
        has_table_privilege(browser_role.role_name, relation.oid, privilege.privilege_name)
        or (privilege.privilege_name = 'references'
          and has_any_column_privilege(browser_role.role_name, relation.oid, 'references'))
      )
  $$,
  'browser roles hold no truncate, trigger, references or maintain privilege on any public relation'
);
select ok(
  not has_table_privilege('authenticated', 'public.ledger_transactions', 'truncate')
    and not has_table_privilege('authenticated', 'public.ledger_allocations', 'truncate'),
  'authenticated users cannot truncate the ledger'
);
select ok(
  has_table_privilege('authenticated', 'public.ledger_transactions', 'select')
    and has_table_privilege('authenticated', 'public.ledger_allocations', 'select')
    and has_table_privilege('authenticated', 'public.ledger_payout_targets', 'select'),
  'authenticated users can still read the ledger and payout targets'
);
select is_empty(
  $$
    select browser_role.role_name || ' ' || privilege.privilege_name || ' ' || relation.table_name
    from unnest(array['ledger_payout_targets', 'ledger_allocation_rule_households']) as relation(table_name)
    cross join unnest(array['anon', 'authenticated']) as browser_role(role_name)
    cross join unnest(array['truncate', 'trigger', 'references', 'maintain']) as privilege(privilege_name)
    where has_table_privilege(browser_role.role_name, 'public.' || relation.table_name, privilege.privilege_name)
      or (privilege.privilege_name = 'references'
        and has_any_column_privilege(browser_role.role_name, 'public.' || relation.table_name, 'references'))
  $$,
  'browser roles hold no truncate, trigger, references or maintain privilege on allocation rule tables'
);

-- Migrations run as postgres, so a table a later migration adds gets
-- postgres's default privileges in public.
set local role postgres;
create table public.default_privileges_probe (id integer);
select is_empty(
  $$
    select browser_role.role_name || ' ' || privilege.privilege_name
    from unnest(array['anon', 'authenticated']) as browser_role(role_name)
    cross join unnest(array['truncate', 'trigger', 'references', 'maintain']) as privilege(privilege_name)
    where has_table_privilege(browser_role.role_name, 'public.default_privileges_probe', privilege.privilege_name)
  $$,
  'a new public table grants browser roles no truncate, trigger, references or maintain privilege'
);

create sequence public.default_sequence_privileges_probe;
select is_empty(
  $$
    select browser_role.role_name
    from unnest(array['anon', 'authenticated']) as browser_role(role_name)
    where has_sequence_privilege(browser_role.role_name, 'public.default_sequence_privileges_probe', 'update')
  $$,
  'a new public sequence grants neither browser role update privilege'
);
select ok(
  has_sequence_privilege('service_role', 'public.default_sequence_privileges_probe', 'update'),
  'service_role retains update privilege on new public sequences'
);

select * from finish();
rollback;
