-- Synthetic local data only. Refuse to run on a database that already has
-- households, such as production, whatever applies this file.
do $$
begin
  if exists (select 1 from public.households) then
    raise exception 'seed.sql is synthetic and runs only on an empty local database';
  end if;
end
$$;

insert into auth.users (
  id,
  instance_id,
  aud,
  role,
  email,
  encrypted_password,
  email_confirmed_at,
  confirmation_token,
  recovery_token,
  email_change_token_new,
  email_change,
  email_change_token_current,
  phone_change,
  phone_change_token,
  reauthentication_token,
  raw_app_meta_data,
  raw_user_meta_data,
  created_at,
  updated_at
)
values
  (
    '00000000-0000-0000-0000-000000000001',
    '00000000-0000-0000-0000-000000000000',
    'authenticated',
    'authenticated',
    'owner@tipledger.test',
    'not-used',
    now(),
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{"display_name":"TipLedger Owner"}'::jsonb,
    now(),
    now()
  ),
  (
    '00000000-0000-0000-0000-000000000002',
    '00000000-0000-0000-0000-000000000000',
    'authenticated',
    'authenticated',
    'editor@tipledger.test',
    'not-used',
    now(),
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{"display_name":"TipLedger Editor"}'::jsonb,
    now(),
    now()
  );

-- These are local-only invited test identities. Keeping the matching identity
-- rows lets GoTrue issue the same email OTP flow that the browser uses in
-- production; no password, service-role credential, or client bypass exists.
insert into auth.identities (
  provider_id,
  user_id,
  identity_data,
  provider,
  last_sign_in_at,
  created_at,
  updated_at
)
values
  (
    '00000000-0000-0000-0000-000000000001',
    '00000000-0000-0000-0000-000000000001',
    '{"sub":"00000000-0000-0000-0000-000000000001","email":"owner@tipledger.test","email_verified":true,"phone_verified":false}'::jsonb,
    'email',
    now(),
    now(),
    now()
  ),
  (
    '00000000-0000-0000-0000-000000000002',
    '00000000-0000-0000-0000-000000000002',
    '{"sub":"00000000-0000-0000-0000-000000000002","email":"editor@tipledger.test","email_verified":true,"phone_verified":false}'::jsonb,
    'email',
    now(),
    now(),
    now()
  );

insert into public.households (id, name)
values ('00000000-0000-0000-0000-000000000100', 'TipLedger test household');

insert into public.household_members (id, household_id, user_id, role)
values
  ('00000000-0000-0000-0000-000000000101', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000001', 'owner'),
  ('00000000-0000-0000-0000-000000000102', '00000000-0000-0000-0000-000000000100', '00000000-0000-0000-0000-000000000002', 'editor');

insert into public.wage_rates (id, household_id, role, rate_cents_per_hour, effective_from)
values
  ('00000000-0000-0000-0000-000000000103', '00000000-0000-0000-0000-000000000100', 'normal', 1000, '2026-01-01'),
  ('00000000-0000-0000-0000-000000000104', '00000000-0000-0000-0000-000000000100', 'supervisor', 1200, '2026-01-01');
