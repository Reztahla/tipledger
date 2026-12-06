-- Realtime authorizes a private-channel join using the requested topic stored
-- in its transaction context, rather than a persisted broadcast message row.
drop policy if exists "authenticated household members receive private broadcasts" on realtime.messages;

create policy "authenticated household members receive private broadcasts"
  on realtime.messages
  for select
  to authenticated
  using (
    extension = 'broadcast'
    and (select realtime.topic()) ~* '^household:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and public.is_household_member(substring((select realtime.topic()) from 11)::uuid)
  );
