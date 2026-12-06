begin;

select plan(22);

select lives_ok(
  $$insert into auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
      values ('00000000-0000-0000-0000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'outside-realtime@tipledger.test', 'not-used', now(), '{"provider":"email","providers":["email"]}'::jsonb, '{}'::jsonb)$$,
  'a non-member realtime user fixture can be created'
);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select lives_ok(
  $$select public.save_shift('{
      "householdId":"00000000-0000-0000-0000-000000000100",
      "workDate":"2026-08-06",
      "expectedVersion":0,
      "idempotencyKey":"00000000-0000-0000-0000-000000000940",
      "segments":[{"startMinute":1020,"endMinute":1080,"role":"normal"}],
      "dueBackCents":1234,
      "cashCents":55,
      "deductionCents":0,
      "deductionReason":null,
      "note":"private detail"
    }'::jsonb)$$,
  'a command creates auditable financial records'
);
select ok(
  (select before_state is null and after_state is not null from public.audit_events where entity_type = 'shift' and action = 'insert'),
  'a shift audit record stores both the absent before state and the saved after state'
);
select ok(
  (select response is not null and completed_at is not null from public.request_idempotency where idempotency_key = '00000000-0000-0000-0000-000000000940'),
  'a successful command stores a completed idempotency response'
);

reset role;
select throws_ok(
  $$update public.audit_events set action = 'tampered' where entity_type = 'shift'$$,
  '42501',
  'audit events are immutable'
);
select throws_ok(
  $$delete from public.audit_events where entity_type = 'shift'$$,
  '42501',
  'audit events cannot be deleted'
);
select throws_ok(
  $$update public.request_idempotency set response = '{}'::jsonb where idempotency_key = '00000000-0000-0000-0000-000000000940'$$,
  '42501',
  'completed idempotency responses are immutable'
);
select throws_ok(
  $$delete from public.request_idempotency where idempotency_key = '00000000-0000-0000-0000-000000000940'$$,
  '42501',
  'completed idempotency records cannot be deleted'
);
select is(
  (select count(*) from pg_proc where oid in (
    'public.save_shift(jsonb)'::regprocedure,
    'public.record_ledger_transaction(jsonb)'::regprocedure,
    'public.soft_delete_shift(uuid,integer,text,uuid)'::regprocedure,
    'public.restore_shift(uuid,integer,text,uuid)'::regprocedure
  )),
  4::bigint,
  'all four financial RPCs are installed'
);
select is(
  (select count(*) from pg_proc where oid in (
    'public.save_shift(jsonb)'::regprocedure,
    'public.record_ledger_transaction(jsonb)'::regprocedure,
    'public.soft_delete_shift(uuid,integer,text,uuid)'::regprocedure,
    'public.restore_shift(uuid,integer,text,uuid)'::regprocedure
  ) and prosecdef),
  4::bigint,
  'all financial RPCs are security definer'
);
select is(
  (select count(*) from pg_proc where oid in (
    'public.save_shift(jsonb)'::regprocedure,
    'public.record_ledger_transaction(jsonb)'::regprocedure,
    'public.soft_delete_shift(uuid,integer,text,uuid)'::regprocedure,
    'public.restore_shift(uuid,integer,text,uuid)'::regprocedure
  ) and proconfig @> array['search_path=""']::text[]),
  4::bigint,
  'all financial RPCs pin an empty search path'
);
select is(
  (select count(*) from pg_proc where oid in (
    'public.save_shift(jsonb)'::regprocedure,
    'public.record_ledger_transaction(jsonb)'::regprocedure,
    'public.soft_delete_shift(uuid,integer,text,uuid)'::regprocedure,
    'public.restore_shift(uuid,integer,text,uuid)'::regprocedure
  ) and has_function_privilege('authenticated', oid, 'execute')),
  4::bigint,
  'authenticated users can execute all financial RPCs'
);
select is(
  (select count(*) from pg_proc where oid in (
    'public.save_shift(jsonb)'::regprocedure,
    'public.record_ledger_transaction(jsonb)'::regprocedure,
    'public.soft_delete_shift(uuid,integer,text,uuid)'::regprocedure,
    'public.restore_shift(uuid,integer,text,uuid)'::regprocedure
  ) and has_function_privilege('anon', oid, 'execute')),
  0::bigint,
  'anonymous users cannot execute any financial RPC'
);
select ok(
  (select relrowsecurity from pg_class where oid = 'realtime.messages'::regclass),
  'realtime messages use row-level authorization'
);
select ok(
  (
    select pg_get_expr(policy.polqual, policy.polrelid)
    from pg_policy as policy
    where policy.polname = 'authenticated household members receive private broadcasts'
      and policy.polrelid = 'realtime.messages'::regclass
  ) ~ 'realtime\.topic',
  'private broadcast authorization evaluates the requested Realtime channel topic'
);

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000002', true);
select is(
  (select count(*) from realtime.messages where topic = 'household:00000000-0000-0000-0000-000000000100'),
  2::bigint,
  'a household member receives one shift and one accrual private broadcast'
);
select is(
  (select string_agg(key, ',' order by key)
   from jsonb_object_keys((select payload from realtime.messages where topic = 'household:00000000-0000-0000-0000-000000000100' and payload ->> 'entityType' = 'shift')) as key),
  'entityType,id,version',
  'private broadcast payloads expose only entity type, id, and version'
);
select is(
  (select count(*) from realtime.messages
   where topic = 'household:00000000-0000-0000-0000-000000000100'
     and payload ?| array['dueBackCents', 'cashCents', 'signedAmountCents', 'note']),
  0::bigint,
  'private broadcasts contain no financial amount or note payload'
);
select is(
  (select payload ->> 'id' from realtime.messages
   where topic = 'household:00000000-0000-0000-0000-000000000100' and payload ->> 'entityType' = 'shift'),
  (select id::text from public.shifts where work_date = '2026-08-06'),
  'the shift broadcast identifies only the changed shift'
);
select is(
  (select (payload ->> 'version')::integer from realtime.messages
   where topic = 'household:00000000-0000-0000-0000-000000000100' and payload ->> 'entityType' = 'shift'),
  1,
  'the shift broadcast carries the persisted version'
);
select ok(
  (select bool_and(private) from realtime.messages where topic = 'household:00000000-0000-0000-0000-000000000100'),
  'all household broadcasts are private'
);

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-000000000003', true);
select is(
  (select count(*) from realtime.messages where topic = 'household:00000000-0000-0000-0000-000000000100'),
  0::bigint,
  'a non-member cannot receive another household private broadcasts'
);

select * from finish();
rollback;
