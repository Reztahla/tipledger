-- The one-time historical import is complete and tools/import is retired, so
-- its service-role-only RPC has no caller left. The import tables stay: the
-- calendar and payout read models still use them for shift provenance.
drop function if exists public.apply_import(uuid, text, jsonb);
