-- The core schema granted authenticated INSERT and UPDATE on every public
-- table and left RLS to narrow it. Four tables never needed that from the
-- browser, so the privilege goes as well as the policy and a direct write
-- fails with 42501 before RLS is consulted. service_role and the
-- security-definer functions keep their access.

-- Memberships are provisioned by operator SQL only. An editor could
-- otherwise add any account to the household or change a member's role.
drop policy if exists "household editors insert household members" on public.household_members;
drop policy if exists "household editors update household members" on public.household_members;
revoke insert, update on table public.household_members from authenticated;

-- handle_new_user() creates the profile row, and nothing in the browser
-- writes one. profiles.email is unique, so a caller able to set it could
-- claim an address ahead of its invitation and make handle_new_user() fail
-- for that sign-up. No column is granted back: the client never updates
-- display_name either.
drop policy if exists "users insert own profile" on public.profiles;
drop policy if exists "users update own profile" on public.profiles;
revoke insert, update on table public.profiles from authenticated;

-- The importer that wrote source documents is retired.
drop policy if exists "household editors insert source documents" on public.source_documents;
drop policy if exists "household editors update source documents" on public.source_documents;
revoke insert, update on table public.source_documents from authenticated;

-- Browsers read planned shifts only through list_planned_shifts, which is
-- security definer, checks membership itself and leaves out external_uid.
drop policy if exists "household members select planned shifts" on public.planned_shifts;
revoke select on table public.planned_shifts from authenticated;
