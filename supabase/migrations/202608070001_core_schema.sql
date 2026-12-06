create extension if not exists btree_gist with schema extensions;

create table public.households (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) > 0),
  currency text not null default 'CAD' check (currency = 'CAD'),
  timezone text not null default 'America/Edmonton' check (timezone = 'America/Edmonton'),
  week_starts_on smallint not null default 1 check (week_starts_on between 0 and 6),
  ledger_started_on date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text not null check (length(trim(display_name)) > 0),
  email text not null unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.household_members (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null check (role in ('owner', 'editor', 'viewer')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (household_id, user_id)
);

create table public.wage_rates (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  role text not null check (role in ('normal', 'supervisor')),
  rate_cents_per_hour bigint not null check (rate_cents_per_hour > 0),
  effective_from date not null,
  effective_to date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (effective_to is null or effective_to > effective_from),
  exclude using gist (
    household_id with =,
    role with =,
    daterange(effective_from, coalesce(effective_to, 'infinity'::date), '[)') with &&
  )
);

create table public.shifts (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  work_date date not null,
  note text,
  status text not null default 'draft' check (status in ('draft', 'active', 'deleted')),
  created_by uuid not null references auth.users (id) on delete restrict,
  deleted_at timestamptz,
  deleted_by uuid references auth.users (id) on delete set null,
  delete_reason text,
  version integer not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, household_id),
  check (
    (status = 'deleted' and deleted_at is not null and deleted_by is not null and length(trim(coalesce(delete_reason, ''))) > 0)
    or (status <> 'deleted' and deleted_at is null and deleted_by is null and delete_reason is null)
  )
);

create table public.work_segments (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null,
  shift_id uuid not null,
  start_minute integer not null check (start_minute between 0 and 1439),
  end_minute integer not null check (end_minute between 0 and 1440),
  duration_minutes integer not null check (duration_minutes > 0),
  role text not null check (role in ('normal', 'supervisor')),
  rate_cents_per_hour bigint not null check (rate_cents_per_hour > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (shift_id, household_id) references public.shifts (id, household_id) on delete cascade,
  check (
    duration_minutes = case
      when end_minute <= start_minute then end_minute + 1440 - start_minute
      else end_minute - start_minute
    end
  )
);

create table public.shift_tips (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null,
  shift_id uuid not null,
  due_back_cents bigint not null default 0 check (due_back_cents >= 0),
  cash_cents bigint not null default 0 check (cash_cents >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (shift_id),
  foreign key (shift_id, household_id) references public.shifts (id, household_id) on delete cascade
);

create table public.shift_deductions (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null,
  shift_id uuid not null,
  amount_cents bigint not null check (amount_cents >= 0),
  reason text not null check (length(trim(reason)) > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (shift_id, household_id) references public.shifts (id, household_id) on delete cascade
);

create table public.ledger_transactions (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  shift_id uuid,
  kind text not null check (kind in ('opening', 'accrual', 'payout', 'adjustment', 'legacy_settlement')),
  effective_on date not null,
  signed_amount_cents bigint not null check (signed_amount_cents <> 0 or kind = 'opening'),
  reason text,
  created_by uuid references auth.users (id) on delete set null,
  status text not null default 'active' check (status in ('active', 'voided')),
  voided_at timestamptz,
  voided_by uuid references auth.users (id) on delete set null,
  void_reason text,
  version integer not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, household_id),
  foreign key (shift_id, household_id) references public.shifts (id, household_id) on delete restrict,
  check (kind <> 'adjustment' or length(trim(coalesce(reason, ''))) > 0),
  check (
    (status = 'active' and voided_at is null and voided_by is null and void_reason is null)
    or (
      status = 'voided'
      and voided_at is not null
      and voided_by is not null
      and length(trim(coalesce(void_reason, ''))) > 0
    )
  )
);

create unique index ledger_transactions_one_active_opening_per_household
  on public.ledger_transactions (household_id)
  where kind = 'opening' and status = 'active';

create table public.ledger_allocations (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null,
  payout_transaction_id uuid not null,
  accrual_transaction_id uuid not null,
  amount_cents bigint not null check (amount_cents > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (payout_transaction_id, household_id) references public.ledger_transactions (id, household_id) on delete cascade,
  foreign key (accrual_transaction_id, household_id) references public.ledger_transactions (id, household_id) on delete cascade,
  check (payout_transaction_id <> accrual_transaction_id)
);

create table public.audit_events (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  entity_type text not null check (length(trim(entity_type)) > 0),
  entity_id uuid not null,
  action text not null check (length(trim(action)) > 0),
  before_state jsonb,
  after_state jsonb,
  actor_id uuid references auth.users (id) on delete set null,
  reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.source_documents (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  filename text not null check (length(trim(filename)) > 0),
  source_path text,
  source_sha256 text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, household_id),
  unique (household_id, source_sha256)
);

create table public.source_entries (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null,
  source_document_id uuid not null,
  line_start integer not null check (line_start > 0),
  line_end integer not null check (line_end >= line_start),
  original_text text not null,
  parse_status text not null check (parse_status in ('pending', 'parsed', 'applied', 'rejected')),
  linked_entity_type text,
  linked_entity_id uuid,
  correction jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (source_document_id, household_id) references public.source_documents (id, household_id) on delete cascade
);

create table public.import_runs (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  report_sha256 text not null check (length(trim(report_sha256)) > 0),
  status text not null check (status in ('staged', 'applied', 'failed')),
  source_file_count integer not null default 0 check (source_file_count >= 0),
  source_line_count integer not null default 0 check (source_line_count >= 0),
  canonical_shift_count integer not null default 0 check (canonical_shift_count >= 0),
  warning_count integer not null default 0 check (warning_count >= 0),
  reconciliation jsonb not null default '{}'::jsonb,
  applied_at timestamptz,
  applied_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (household_id, report_sha256),
  check ((status = 'applied' and applied_at is not null) or (status <> 'applied' and applied_at is null))
);

create table public.request_idempotency (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households (id) on delete cascade,
  actor_id uuid not null references auth.users (id) on delete restrict,
  operation text not null check (length(trim(operation)) > 0),
  idempotency_key uuid not null,
  response jsonb,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (household_id, actor_id, operation, idempotency_key),
  check ((response is null and completed_at is null) or (response is not null and completed_at is not null))
);

create function public.require_segment_for_active_shift()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'active' and not exists (
    select 1
    from public.work_segments as segment
    where segment.shift_id = new.id
  ) then
    raise exception using
      errcode = '23514',
      message = 'an active shift requires at least one work segment';
  end if;
  return new;
end;
$$;

create trigger require_segment_for_active_shift
  before insert or update of status on public.shifts
  for each row execute function public.require_segment_for_active_shift();

create function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger set_households_updated_at before update on public.households for each row execute function public.set_updated_at();
create trigger set_profiles_updated_at before update on public.profiles for each row execute function public.set_updated_at();
create trigger set_household_members_updated_at before update on public.household_members for each row execute function public.set_updated_at();
create trigger set_wage_rates_updated_at before update on public.wage_rates for each row execute function public.set_updated_at();
create trigger set_shifts_updated_at before update on public.shifts for each row execute function public.set_updated_at();
create trigger set_work_segments_updated_at before update on public.work_segments for each row execute function public.set_updated_at();
create trigger set_shift_tips_updated_at before update on public.shift_tips for each row execute function public.set_updated_at();
create trigger set_shift_deductions_updated_at before update on public.shift_deductions for each row execute function public.set_updated_at();
create trigger set_ledger_transactions_updated_at before update on public.ledger_transactions for each row execute function public.set_updated_at();
create trigger set_ledger_allocations_updated_at before update on public.ledger_allocations for each row execute function public.set_updated_at();
create trigger set_audit_events_updated_at before update on public.audit_events for each row execute function public.set_updated_at();
create trigger set_source_documents_updated_at before update on public.source_documents for each row execute function public.set_updated_at();
create trigger set_source_entries_updated_at before update on public.source_entries for each row execute function public.set_updated_at();
create trigger set_import_runs_updated_at before update on public.import_runs for each row execute function public.set_updated_at();
create trigger set_request_idempotency_updated_at before update on public.request_idempotency for each row execute function public.set_updated_at();

create function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, display_name, email)
  values (
    new.id,
    coalesce(nullif(trim(new.raw_user_meta_data ->> 'display_name'), ''), split_part(new.email, '@', 1), 'TipLedger member'),
    new.email
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

create function public.is_household_member(p_household_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.household_members as membership
    where membership.household_id = p_household_id
      and membership.user_id = auth.uid()
  );
$$;

create function public.is_household_editor(p_household_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.household_members as membership
    where membership.household_id = p_household_id
      and membership.user_id = auth.uid()
      and membership.role in ('owner', 'editor')
  );
$$;

alter table public.households enable row level security;
alter table public.profiles enable row level security;
alter table public.household_members enable row level security;
alter table public.wage_rates enable row level security;
alter table public.shifts enable row level security;
alter table public.work_segments enable row level security;
alter table public.shift_tips enable row level security;
alter table public.shift_deductions enable row level security;
alter table public.ledger_transactions enable row level security;
alter table public.ledger_allocations enable row level security;
alter table public.audit_events enable row level security;
alter table public.source_documents enable row level security;
alter table public.source_entries enable row level security;
alter table public.import_runs enable row level security;
alter table public.request_idempotency enable row level security;

create policy "household members select households" on public.households
  for select to authenticated using (public.is_household_member(id));
create policy "household editors update households" on public.households
  for update to authenticated using (public.is_household_editor(id)) with check (public.is_household_editor(id));

create policy "users select own profile" on public.profiles
  for select to authenticated using (id = auth.uid());
create policy "users insert own profile" on public.profiles
  for insert to authenticated with check (id = auth.uid());
create policy "users update own profile" on public.profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

create policy "household members select household members" on public.household_members
  for select to authenticated using (public.is_household_member(household_id));
create policy "household editors insert household members" on public.household_members
  for insert to authenticated with check (public.is_household_editor(household_id));
create policy "household editors update household members" on public.household_members
  for update to authenticated using (public.is_household_editor(household_id)) with check (public.is_household_editor(household_id));

create policy "household members select wage rates" on public.wage_rates
  for select to authenticated using (public.is_household_member(household_id));
create policy "household editors insert wage rates" on public.wage_rates
  for insert to authenticated with check (public.is_household_editor(household_id));
create policy "household editors update wage rates" on public.wage_rates
  for update to authenticated using (public.is_household_editor(household_id)) with check (public.is_household_editor(household_id));

create policy "household members select shifts" on public.shifts
  for select to authenticated using (public.is_household_member(household_id));
create policy "household editors insert shifts" on public.shifts
  for insert to authenticated with check (public.is_household_editor(household_id));
create policy "household editors update shifts" on public.shifts
  for update to authenticated using (public.is_household_editor(household_id)) with check (public.is_household_editor(household_id));

create policy "household members select work segments" on public.work_segments
  for select to authenticated using (public.is_household_member(household_id));
create policy "household editors insert work segments" on public.work_segments
  for insert to authenticated with check (public.is_household_editor(household_id));
create policy "household editors update work segments" on public.work_segments
  for update to authenticated using (public.is_household_editor(household_id)) with check (public.is_household_editor(household_id));

create policy "household members select shift tips" on public.shift_tips
  for select to authenticated using (public.is_household_member(household_id));
create policy "household editors insert shift tips" on public.shift_tips
  for insert to authenticated with check (public.is_household_editor(household_id));
create policy "household editors update shift tips" on public.shift_tips
  for update to authenticated using (public.is_household_editor(household_id)) with check (public.is_household_editor(household_id));

create policy "household members select shift deductions" on public.shift_deductions
  for select to authenticated using (public.is_household_member(household_id));
create policy "household editors insert shift deductions" on public.shift_deductions
  for insert to authenticated with check (public.is_household_editor(household_id));
create policy "household editors update shift deductions" on public.shift_deductions
  for update to authenticated using (public.is_household_editor(household_id)) with check (public.is_household_editor(household_id));

create policy "household members select ledger transactions" on public.ledger_transactions
  for select to authenticated using (public.is_household_member(household_id));
create policy "household editors insert ledger transactions" on public.ledger_transactions
  for insert to authenticated with check (public.is_household_editor(household_id));
create policy "household editors update ledger transactions" on public.ledger_transactions
  for update to authenticated using (public.is_household_editor(household_id)) with check (public.is_household_editor(household_id));

create policy "household members select ledger allocations" on public.ledger_allocations
  for select to authenticated using (public.is_household_member(household_id));
create policy "household editors insert ledger allocations" on public.ledger_allocations
  for insert to authenticated with check (public.is_household_editor(household_id));
create policy "household editors update ledger allocations" on public.ledger_allocations
  for update to authenticated using (public.is_household_editor(household_id)) with check (public.is_household_editor(household_id));

create policy "household members select audit events" on public.audit_events
  for select to authenticated using (public.is_household_member(household_id));

create policy "household members select source documents" on public.source_documents
  for select to authenticated using (public.is_household_member(household_id));
create policy "household editors insert source documents" on public.source_documents
  for insert to authenticated with check (public.is_household_editor(household_id));
create policy "household editors update source documents" on public.source_documents
  for update to authenticated using (public.is_household_editor(household_id)) with check (public.is_household_editor(household_id));

create policy "household members select source entries" on public.source_entries
  for select to authenticated using (public.is_household_member(household_id));

create policy "household members select import runs" on public.import_runs
  for select to authenticated using (public.is_household_member(household_id));

create policy "household members select request idempotency" on public.request_idempotency
  for select to authenticated using (public.is_household_member(household_id));

revoke all on schema public from public, anon;
revoke all on all tables in schema public from anon;
revoke all on all sequences in schema public from anon;
revoke all on all functions in schema public from public, anon;

grant usage on schema public to authenticated;
grant select, insert, update on all tables in schema public to authenticated;
revoke update on table public.households from authenticated;
grant update (name, currency, timezone, week_starts_on) on table public.households to authenticated;
grant usage, select on all sequences in schema public to authenticated;
grant execute on function public.is_household_member(uuid) to authenticated;
grant execute on function public.is_household_editor(uuid) to authenticated;
