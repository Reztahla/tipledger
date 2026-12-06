-- Supabase's default privileges give anon and authenticated TRUNCATE, TRIGGER,
-- REFERENCES and MAINTAIN on every table postgres creates in public. The
-- browser never needs them, PostgREST can't use them, and RLS doesn't govern
-- them: TRUNCATE empties a table whatever its policies, and MAINTAIN allows
-- LOCK TABLE in any mode. Revoke them from the existing tables, and from the
-- defaults so a later migration's tables don't get them. service_role keeps
-- its privileges.
revoke truncate, trigger, references, maintain
  on all tables in schema public
  from anon, authenticated;

alter default privileges for role postgres in schema public
  revoke truncate, trigger, references, maintain
  on tables
  from anon, authenticated;

alter default privileges for role postgres in schema public
  revoke update
  on sequences
  from anon, authenticated;
