alter table public.ledger_transactions
  drop constraint ledger_transactions_check,
  add constraint ledger_transactions_check check (
    signed_amount_cents <> 0 or kind in ('opening', 'legacy_settlement')
  );

create function public.apply_import(
  p_household_id uuid,
  p_report_sha256 text,
  p_payload jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_document jsonb;
  v_raw_entry jsonb;
  v_shift jsonb;
  v_segment jsonb;
  v_decision jsonb;
  v_warning jsonb;
  v_document_id uuid;
  v_source_entry_id uuid;
  v_shift_id uuid;
  v_import_actor_id uuid;
  v_work_date date;
  v_legacy_effective_on date;
  v_source_file text;
  v_source_key text;
  v_canonical_source_key text;
  v_parse_status text;
  v_disposition text;
  v_existing_document_filename text;
  v_heading_line integer;
  v_end_line integer;
  v_start_minute integer;
  v_end_minute integer;
  v_role text;
  v_deduction_cents bigint;
  v_document_count integer := 0;
  v_raw_entry_count integer := 0;
  v_canonical_shift_count integer := 0;
  v_rejected_entry_count integer := 0;
  v_duplicate_count bigint;
  v_blocking_warning_count bigint;
  v_actual_blocking_warning_count integer := 0;
  v_warning_count integer := 0;
  v_source_line_count bigint := 0;
  v_document_line_count bigint;
  v_warning_identity text;
  v_document_filenames text[] := array[]::text[];
  v_document_hashes text[] := array[]::text[];
  v_raw_source_keys text[] := array[]::text[];
  v_applied_source_keys text[] := array[]::text[];
  v_rejected_source_keys text[] := array[]::text[];
  v_canonical_source_keys text[] := array[]::text[];
  v_decision_discarded_source_keys text[] := array[]::text[];
  v_decision_canonical_source_keys text[] := array[]::text[];
  v_rejected_blocking_source_keys text[] := array[]::text[];
  v_unexplained_blocking_warning_keys text[] := array[]::text[];
  v_document_ids jsonb := '{}'::jsonb;
  v_source_entry_ids jsonb := '{}'::jsonb;
  v_raw_file_by_key jsonb := '{}'::jsonb;
  v_raw_status_by_key jsonb := '{}'::jsonb;
  v_raw_canonical_by_key jsonb := '{}'::jsonb;
  v_decision_canonical_by_discarded jsonb := '{}'::jsonb;
  v_response jsonb;
begin
  if p_report_sha256 is null or p_report_sha256 !~ '^[a-f0-9]{64}$' then
    raise exception using errcode = '22023', message = 'report SHA-256 must be a 64-character lowercase hexadecimal value';
  end if;
  if pg_catalog.jsonb_typeof(p_payload) <> 'object' then
    raise exception using errcode = '22023', message = 'import payload must be an object';
  end if;

  perform public.lock_financial_household(p_household_id);

  if exists (
    select 1
    from public.import_runs as run
    where run.household_id = p_household_id
      and run.report_sha256 = p_report_sha256
  ) then
    raise exception using errcode = '23505', message = 'an import with this report SHA-256 has already been applied';
  end if;

  v_blocking_warning_count := public.require_command_integer(
    p_payload -> 'blockingWarningCount',
    'blockingWarningCount',
    0,
    2147483647
  );
  if v_blocking_warning_count > 0 then
    raise exception using errcode = '22023', message = 'import payload contains blocking warnings';
  end if;
  if pg_catalog.jsonb_typeof(p_payload -> 'reportSha256') <> 'string'
    or p_payload ->> 'reportSha256' is distinct from p_report_sha256 then
    raise exception using errcode = '22023', message = 'payload report SHA-256 does not match the requested report';
  end if;
  if p_payload -> 'schemaVersion' is distinct from '1'::jsonb then
    raise exception using errcode = '22023', message = 'import payload schemaVersion must be 1';
  end if;
  if pg_catalog.jsonb_typeof(p_payload -> 'sourceDocuments') is distinct from 'array'
    or pg_catalog.jsonb_typeof(p_payload -> 'rawEntries') is distinct from 'array'
    or pg_catalog.jsonb_typeof(p_payload -> 'canonicalShifts') is distinct from 'array' then
    raise exception using errcode = '22023', message = 'import payload requires sourceDocuments, rawEntries, and canonicalShifts arrays';
  end if;
  if pg_catalog.jsonb_typeof(p_payload -> 'duplicateDecisions') is distinct from 'array'
    or pg_catalog.jsonb_typeof(p_payload -> 'warnings') is distinct from 'array' then
    raise exception using errcode = '22023', message = 'import payload requires duplicateDecisions and warnings arrays';
  end if;
  if public.require_command_integer(p_payload -> 'rawEntryCount', 'rawEntryCount', 0, 2147483647)
    <> pg_catalog.jsonb_array_length(p_payload -> 'rawEntries') then
    raise exception using errcode = '22023', message = 'rawEntryCount does not match rawEntries';
  end if;
  if public.require_command_integer(p_payload -> 'canonicalShiftCount', 'canonicalShiftCount', 0, 2147483647)
    <> pg_catalog.jsonb_array_length(p_payload -> 'canonicalShifts') then
    raise exception using errcode = '22023', message = 'canonicalShiftCount does not match canonicalShifts';
  end if;
  v_duplicate_count := public.require_command_integer(
    p_payload -> 'duplicateCount',
    'duplicateCount',
    0,
    2147483647
  );
  if p_payload ? 'sourceFileCount'
    and public.require_command_integer(p_payload -> 'sourceFileCount', 'sourceFileCount', 0, 2147483647)
      <> pg_catalog.jsonb_array_length(p_payload -> 'sourceDocuments') then
    raise exception using errcode = '22023', message = 'sourceFileCount does not match sourceDocuments';
  end if;

  select membership.user_id
  into v_import_actor_id
  from public.household_members as membership
  where membership.household_id = p_household_id
    and membership.role in ('owner', 'editor')
  order by membership.user_id
  limit 1;
  if v_import_actor_id is null then
    raise exception using errcode = '22023', message = 'household requires an owner or editor before historical import';
  end if;

  for v_document in
    select item.value
    from pg_catalog.jsonb_array_elements(p_payload -> 'sourceDocuments') as item(value)
  loop
    if pg_catalog.jsonb_typeof(v_document) <> 'object'
      or pg_catalog.jsonb_typeof(v_document -> 'fileName') <> 'string'
      or length(trim(v_document ->> 'fileName')) = 0
      or pg_catalog.jsonb_typeof(v_document -> 'sha256') <> 'string'
      or v_document ->> 'sha256' !~ '^[a-f0-9]{64}$' then
      raise exception using errcode = '22023', message = 'source document provenance is invalid';
    end if;
    v_source_file := v_document ->> 'fileName';
    if v_source_file = any(v_document_filenames) then
      raise exception using errcode = '22023', message = 'source document filenames must be unique';
    end if;
    if v_document ->> 'sha256' = any(v_document_hashes) then
      raise exception using errcode = '22023', message = 'source document SHA-256 values must be unique';
    end if;
    v_document_line_count := public.require_command_integer(
      v_document -> 'lineCount',
      'source document lineCount',
      0,
      2147483647
    );
    v_source_line_count := v_source_line_count + v_document_line_count;
    if v_source_line_count > 2147483647 then
      raise exception using errcode = '22023', message = 'source document lineCount total is outside its allowed range';
    end if;
    v_document_filenames := array_append(v_document_filenames, v_source_file);
    v_document_hashes := array_append(v_document_hashes, v_document ->> 'sha256');
    v_document_count := v_document_count + 1;
  end loop;
  if v_document_count = 0 then
    raise exception using errcode = '22023', message = 'import payload requires at least one source document';
  end if;

  for v_raw_entry in
    select item.value
    from pg_catalog.jsonb_array_elements(p_payload -> 'rawEntries') as item(value)
  loop
    if pg_catalog.jsonb_typeof(v_raw_entry) <> 'object'
      or pg_catalog.jsonb_typeof(v_raw_entry -> 'sourceKey') <> 'string'
      or pg_catalog.jsonb_typeof(v_raw_entry -> 'sourceFile') <> 'string'
      or pg_catalog.jsonb_typeof(v_raw_entry -> 'heading') <> 'string'
      or pg_catalog.jsonb_typeof(v_raw_entry -> 'body') <> 'array'
      or pg_catalog.jsonb_typeof(v_raw_entry -> 'corrections') <> 'array'
      or pg_catalog.jsonb_typeof(v_raw_entry -> 'warnings') <> 'array'
      or pg_catalog.jsonb_typeof(v_raw_entry -> 'canonicalSourceKey') <> 'string' then
      raise exception using errcode = '22023', message = 'raw source entry provenance is invalid';
    end if;
    v_source_file := v_raw_entry ->> 'sourceFile';
    if not (v_source_file = any(v_document_filenames)) then
      raise exception using errcode = '22023', message = 'raw source entry references an unknown source document';
    end if;
    v_heading_line := public.require_command_integer(
      v_raw_entry -> 'headingLine',
      'raw entry headingLine',
      1,
      2147483647
    )::integer;
    v_end_line := public.require_command_integer(
      v_raw_entry -> 'endLine',
      'raw entry endLine',
      v_heading_line,
      2147483647
    )::integer;
    v_source_key := v_raw_entry ->> 'sourceKey';
    if v_source_key <> v_source_file || ':' || v_heading_line::text then
      raise exception using errcode = '22023', message = 'raw source key does not match its provenance';
    end if;
    if v_source_key = any(v_raw_source_keys) then
      raise exception using errcode = '22023', message = 'raw source keys must be unique';
    end if;
    v_parse_status := v_raw_entry ->> 'parseStatus';
    if pg_catalog.jsonb_typeof(v_raw_entry -> 'parseStatus') <> 'string'
      or v_parse_status not in ('applied', 'rejected') then
      raise exception using errcode = '22023', message = 'raw source entry parseStatus is invalid';
    end if;
    v_canonical_source_key := v_raw_entry ->> 'canonicalSourceKey';
    if v_parse_status = 'applied' and v_canonical_source_key is distinct from v_source_key then
      raise exception using errcode = '22023', message = 'an applied raw source entry must map to its canonical source key';
    end if;
    for v_warning in
      select item.value
      from pg_catalog.jsonb_array_elements(v_raw_entry -> 'warnings') as item(value)
    loop
      if pg_catalog.jsonb_typeof(v_warning) <> 'object'
        or pg_catalog.jsonb_typeof(v_warning -> 'severity') <> 'string'
        or v_warning ->> 'severity' not in ('blocking', 'review', 'info')
        or pg_catalog.jsonb_typeof(v_warning -> 'code') <> 'string'
        or pg_catalog.jsonb_typeof(v_warning -> 'message') <> 'string'
        or pg_catalog.jsonb_typeof(v_warning -> 'sourceFile') <> 'string'
        or v_warning ->> 'sourceFile' is distinct from v_source_file then
        raise exception using errcode = '22023', message = 'raw source entry warning provenance is invalid';
      end if;
      perform public.require_command_integer(v_warning -> 'line', 'raw source entry warning line', 1, 2147483647);
      if v_warning ->> 'severity' = 'blocking' then
        v_warning_identity := v_source_key || '|' || (v_warning ->> 'code') || '|' || (v_warning ->> 'message') || '|' || (v_warning ->> 'line');
        if v_parse_status = 'applied' then
          if not (v_warning_identity = any(v_unexplained_blocking_warning_keys)) then
            v_unexplained_blocking_warning_keys := array_append(v_unexplained_blocking_warning_keys, v_warning_identity);
          end if;
        elsif not (v_source_key = any(v_rejected_blocking_source_keys)) then
          v_rejected_blocking_source_keys := array_append(v_rejected_blocking_source_keys, v_source_key);
        end if;
      end if;
    end loop;
    v_raw_source_keys := array_append(v_raw_source_keys, v_source_key);
    v_raw_file_by_key := v_raw_file_by_key || pg_catalog.jsonb_build_object(v_source_key, v_source_file);
    v_raw_status_by_key := v_raw_status_by_key || pg_catalog.jsonb_build_object(v_source_key, v_parse_status);
    v_raw_canonical_by_key := v_raw_canonical_by_key || pg_catalog.jsonb_build_object(v_source_key, v_canonical_source_key);
    if v_parse_status = 'applied' then
      v_applied_source_keys := array_append(v_applied_source_keys, v_source_key);
    else
      v_rejected_source_keys := array_append(v_rejected_source_keys, v_source_key);
      v_rejected_entry_count := v_rejected_entry_count + 1;
    end if;
    v_raw_entry_count := v_raw_entry_count + 1;
  end loop;

  for v_shift in
    select item.value
    from pg_catalog.jsonb_array_elements(p_payload -> 'canonicalShifts') as item(value)
  loop
    if pg_catalog.jsonb_typeof(v_shift) <> 'object'
      or pg_catalog.jsonb_typeof(v_shift -> 'sourceKey') <> 'string'
      or pg_catalog.jsonb_typeof(v_shift -> 'sourceFile') <> 'string'
      or pg_catalog.jsonb_typeof(v_shift -> 'segments') <> 'array'
      or pg_catalog.jsonb_array_length(v_shift -> 'segments') = 0
      or pg_catalog.jsonb_typeof(v_shift -> 'corrections') <> 'array'
      or pg_catalog.jsonb_typeof(v_shift -> 'warnings') <> 'array' then
      raise exception using errcode = '22023', message = 'canonical shift payload is invalid';
    end if;
    v_source_key := v_shift ->> 'sourceKey';
    v_source_file := v_shift ->> 'sourceFile';
    if not (v_source_file = any(v_document_filenames)) then
      raise exception using errcode = '22023', message = 'canonical shift references an unknown source document';
    end if;
    v_heading_line := public.require_command_integer(
      v_shift -> 'headingLine',
      'canonical shift headingLine',
      1,
      2147483647
    )::integer;
    if v_source_key <> v_source_file || ':' || v_heading_line::text then
      raise exception using errcode = '22023', message = 'canonical shift source key does not match its provenance';
    end if;
    if v_source_key = any(v_canonical_source_keys) then
      raise exception using errcode = '22023', message = 'canonical shift source keys must be unique';
    end if;
    v_canonical_source_keys := array_append(v_canonical_source_keys, v_source_key);
    v_work_date := public.require_command_date(v_shift -> 'workDate', 'canonical shift workDate');
    perform public.require_command_integer(v_shift -> 'dueBackCents', 'canonical shift dueBackCents', 0);
    perform public.require_command_integer(v_shift -> 'cashCents', 'canonical shift cashCents', 0);
    v_deduction_cents := public.require_command_integer(v_shift -> 'deductionCents', 'canonical shift deductionCents', 0);
    if v_deduction_cents > 0 then
      if pg_catalog.jsonb_typeof(v_shift -> 'deductionReason') <> 'string'
        or length(trim(v_shift ->> 'deductionReason')) = 0 then
        raise exception using errcode = '22023', message = 'canonical shift deductionReason is required when deductionCents is positive';
      end if;
    end if;
    if v_shift ? 'note' and v_shift -> 'note' <> 'null'::jsonb
      and pg_catalog.jsonb_typeof(v_shift -> 'note') <> 'string' then
      raise exception using errcode = '22023', message = 'canonical shift note must be a string or null';
    end if;
    for v_segment in
      select segment.value
      from pg_catalog.jsonb_array_elements(v_shift -> 'segments') as segment(value)
    loop
      if pg_catalog.jsonb_typeof(v_segment) <> 'object' then
        raise exception using errcode = '22023', message = 'canonical shift segment must be an object';
      end if;
      v_start_minute := public.require_command_integer(v_segment -> 'startMinute', 'segment startMinute', 0, 1439)::integer;
      v_end_minute := public.require_command_integer(v_segment -> 'endMinute', 'segment endMinute', 0, 1440)::integer;
      v_role := v_segment ->> 'role';
      if pg_catalog.jsonb_typeof(v_segment -> 'role') <> 'string' or v_role not in ('normal', 'supervisor') then
        raise exception using errcode = '22023', message = 'segment role must be normal or supervisor';
      end if;
      if v_start_minute = v_end_minute then
        raise exception using errcode = '22023', message = 'segment duration must be positive';
      end if;
    end loop;
    if exists (
      with input_segments as (
        select
          segment.ordinality as segment_index,
          (segment.value ->> 'startMinute')::integer as start_minute,
          (segment.value ->> 'endMinute')::integer as end_minute
        from pg_catalog.jsonb_array_elements(v_shift -> 'segments') with ordinality as segment(value, ordinality)
      ), segment_ranges as (
        select segment_index, start_minute, case when end_minute <= start_minute then 1440 else end_minute end as end_minute
        from input_segments
        union all
        select segment_index, 0, end_minute
        from input_segments
        where end_minute <= start_minute and end_minute > 0
      )
      select 1
      from segment_ranges as left_range
      join segment_ranges as right_range
        on left_range.segment_index < right_range.segment_index
       and left_range.start_minute < right_range.end_minute
       and right_range.start_minute < left_range.end_minute
    ) then
      raise exception using errcode = '22023', message = 'canonical shift segments overlap';
    end if;
    v_canonical_shift_count := v_canonical_shift_count + 1;
  end loop;

  if v_canonical_shift_count <> cardinality(v_applied_source_keys)
    or exists (
      select 1
      from pg_catalog.unnest(v_applied_source_keys) as applied(source_key)
      where not (applied.source_key = any(v_canonical_source_keys))
    )
    or exists (
      select 1
      from pg_catalog.unnest(v_canonical_source_keys) as canonical(source_key)
      where not (canonical.source_key = any(v_applied_source_keys))
    ) then
    raise exception using errcode = '22023', message = 'canonical shifts must be a bijection with applied raw source entries';
  end if;

  if v_duplicate_count <> pg_catalog.jsonb_array_length(p_payload -> 'duplicateDecisions')
    or v_duplicate_count <> v_rejected_entry_count
    or v_duplicate_count <> v_raw_entry_count - v_canonical_shift_count then
    raise exception using errcode = '22023', message = 'duplicateCount does not match duplicate decisions or rejected raw entries';
  end if;

  for v_decision in
    select item.value
    from pg_catalog.jsonb_array_elements(p_payload -> 'duplicateDecisions') as item(value)
  loop
    if pg_catalog.jsonb_typeof(v_decision) <> 'object'
      or pg_catalog.jsonb_typeof(v_decision -> 'discardedSourceKey') <> 'string'
      or pg_catalog.jsonb_typeof(v_decision -> 'canonicalSourceKey') <> 'string'
      or pg_catalog.jsonb_typeof(v_decision -> 'reason') <> 'string'
      or length(trim(v_decision ->> 'reason')) = 0
      or pg_catalog.jsonb_typeof(v_decision -> 'evidenceWarnings') <> 'array' then
      raise exception using errcode = '22023', message = 'duplicate decision payload is invalid';
    end if;
    perform public.require_command_date(v_decision -> 'workDate', 'duplicate decision workDate');
    v_source_key := v_decision ->> 'discardedSourceKey';
    v_canonical_source_key := v_decision ->> 'canonicalSourceKey';
    v_decision_discarded_source_keys := array_append(v_decision_discarded_source_keys, v_source_key);
    v_decision_canonical_source_keys := array_append(v_decision_canonical_source_keys, v_canonical_source_key);
    v_decision_canonical_by_discarded := v_decision_canonical_by_discarded || pg_catalog.jsonb_build_object(v_source_key, v_canonical_source_key);
    for v_warning in
      select item.value
      from pg_catalog.jsonb_array_elements(v_decision -> 'evidenceWarnings') as item(value)
    loop
      if pg_catalog.jsonb_typeof(v_warning) <> 'object'
        or pg_catalog.jsonb_typeof(v_warning -> 'severity') <> 'string'
        or v_warning ->> 'severity' not in ('blocking', 'review', 'info')
        or pg_catalog.jsonb_typeof(v_warning -> 'code') <> 'string'
        or pg_catalog.jsonb_typeof(v_warning -> 'message') <> 'string'
        or pg_catalog.jsonb_typeof(v_warning -> 'sourceFile') <> 'string' then
        raise exception using errcode = '22023', message = 'duplicate decision warning provenance is invalid';
      end if;
      perform public.require_command_integer(v_warning -> 'line', 'duplicate decision warning line', 1, 2147483647);
    end loop;
  end loop;

  for v_source_key in
    select rejected.source_key
    from pg_catalog.unnest(v_rejected_blocking_source_keys) as rejected(source_key)
  loop
    if not (v_source_key = any(v_decision_discarded_source_keys))
      or v_decision_canonical_by_discarded ->> v_source_key is distinct from v_raw_canonical_by_key ->> v_source_key
      or not ((v_decision_canonical_by_discarded ->> v_source_key) = any(v_canonical_source_keys)) then
      raise exception using errcode = '22023', message = 'blocking warning on rejected raw source entry requires a valid duplicate decision';
    end if;
  end loop;

  if cardinality(v_decision_discarded_source_keys) <> v_rejected_entry_count
    or exists (
      select 1
      from pg_catalog.unnest(v_rejected_source_keys) as rejected(source_key)
      where not (rejected.source_key = any(v_decision_discarded_source_keys))
    )
    or exists (
      select 1
      from pg_catalog.unnest(v_decision_discarded_source_keys) as decision(source_key)
      where not (decision.source_key = any(v_rejected_source_keys))
    )
    or exists (
      select 1
      from pg_catalog.unnest(v_decision_canonical_source_keys) as decision(source_key)
      where not (decision.source_key = any(v_canonical_source_keys))
        or not (decision.source_key = any(v_applied_source_keys))
    )
    or exists (
      select 1
      from pg_catalog.unnest(v_rejected_source_keys) as rejected(source_key)
      where v_decision_canonical_by_discarded ->> rejected.source_key is distinct from v_raw_canonical_by_key ->> rejected.source_key
    ) then
    raise exception using errcode = '22023', message = 'duplicate decisions must cover each rejected source key exactly once';
  end if;

  v_warning_count := pg_catalog.jsonb_array_length(p_payload -> 'warnings');
  for v_warning in
    select item.value
    from pg_catalog.jsonb_array_elements(p_payload -> 'warnings') as item(value)
  loop
    if pg_catalog.jsonb_typeof(v_warning) <> 'object'
      or pg_catalog.jsonb_typeof(v_warning -> 'sourceKey') <> 'string'
      or pg_catalog.jsonb_typeof(v_warning -> 'disposition') <> 'string'
      or pg_catalog.jsonb_typeof(v_warning -> 'severity') <> 'string'
      or v_warning ->> 'severity' not in ('blocking', 'review', 'info')
      or pg_catalog.jsonb_typeof(v_warning -> 'code') <> 'string'
      or pg_catalog.jsonb_typeof(v_warning -> 'message') <> 'string'
      or pg_catalog.jsonb_typeof(v_warning -> 'sourceFile') <> 'string' then
      raise exception using errcode = '22023', message = 'import warning provenance is invalid';
    end if;
    v_source_key := v_warning ->> 'sourceKey';
    v_disposition := v_warning ->> 'disposition';
    if v_disposition not in ('canonical', 'duplicate_evidence', 'unmatched')
      or not (v_source_key = any(v_raw_source_keys))
      or v_warning ->> 'sourceFile' is distinct from v_raw_file_by_key ->> v_source_key then
      raise exception using errcode = '22023', message = 'import warning provenance is invalid';
    end if;
    perform public.require_command_integer(v_warning -> 'line', 'import warning line', 1, 2147483647);
    if v_warning ->> 'severity' = 'blocking' then
      if v_raw_status_by_key ->> v_source_key = 'applied' then
        if v_disposition <> 'canonical' then
          raise exception using errcode = '22023', message = 'import warning disposition does not match raw source entry status';
        end if;
        v_warning_identity := v_source_key || '|' || (v_warning ->> 'code') || '|' || (v_warning ->> 'message') || '|' || (v_warning ->> 'line');
        if not (v_warning_identity = any(v_unexplained_blocking_warning_keys)) then
          v_unexplained_blocking_warning_keys := array_append(v_unexplained_blocking_warning_keys, v_warning_identity);
        end if;
      else
        if v_disposition <> 'duplicate_evidence'
          or not (v_source_key = any(v_decision_discarded_source_keys))
          or v_decision_canonical_by_discarded ->> v_source_key is distinct from v_raw_canonical_by_key ->> v_source_key then
          raise exception using errcode = '22023', message = 'blocking warning on rejected raw source entry requires a valid duplicate decision';
        end if;
      end if;
    end if;
  end loop;
  v_actual_blocking_warning_count := cardinality(v_unexplained_blocking_warning_keys);
  if v_blocking_warning_count <> v_actual_blocking_warning_count then
    raise exception using errcode = '22023', message = 'blockingWarningCount does not match unexplained blocking warnings';
  end if;
  if v_actual_blocking_warning_count > 0 then
    raise exception using errcode = '22023', message = 'import payload contains blocking warnings';
  end if;

  insert into public.import_runs (
    household_id,
    report_sha256,
    status,
    source_file_count,
    source_line_count,
    canonical_shift_count,
    warning_count,
    reconciliation,
    applied_at,
    applied_by
  )
  values (
    p_household_id,
    p_report_sha256,
    'applied',
    v_document_count,
    v_source_line_count::integer,
    v_canonical_shift_count,
    v_warning_count,
    p_payload,
    now(),
    null
  );

  for v_document in
    select item.value
    from pg_catalog.jsonb_array_elements(p_payload -> 'sourceDocuments') as item(value)
  loop
    v_source_file := v_document ->> 'fileName';
    select document.id, document.filename
    into v_document_id, v_existing_document_filename
    from public.source_documents as document
    where document.household_id = p_household_id
      and document.source_sha256 = v_document ->> 'sha256'
    for update;
    if found then
      if v_existing_document_filename is distinct from v_source_file then
        raise exception using errcode = '22023', message = 'source document SHA-256 already belongs to a different filename';
      end if;
    else
      insert into public.source_documents (
        household_id,
        filename,
        source_path,
        source_sha256,
        metadata
      )
      values (
        p_household_id,
        v_source_file,
        null,
        v_document ->> 'sha256',
        pg_catalog.jsonb_build_object(
          'lineCount',
          public.require_command_integer(v_document -> 'lineCount', 'source document lineCount', 0, 2147483647)
        )
      )
      returning id into v_document_id;
    end if;
    v_document_ids := v_document_ids || pg_catalog.jsonb_build_object(v_source_file, v_document_id::text);
  end loop;

  for v_raw_entry in
    select item.value
    from pg_catalog.jsonb_array_elements(p_payload -> 'rawEntries') as item(value)
  loop
    v_source_file := v_raw_entry ->> 'sourceFile';
    v_source_key := v_raw_entry ->> 'sourceKey';
    v_document_id := (v_document_ids ->> v_source_file)::uuid;
    v_heading_line := public.require_command_integer(v_raw_entry -> 'headingLine', 'raw entry headingLine', 1, 2147483647)::integer;
    v_end_line := public.require_command_integer(v_raw_entry -> 'endLine', 'raw entry endLine', v_heading_line, 2147483647)::integer;
    insert into public.source_entries (
      household_id,
      source_document_id,
      line_start,
      line_end,
      original_text,
      parse_status,
      correction
    )
    values (
      p_household_id,
      v_document_id,
      v_heading_line,
      v_end_line,
      (v_raw_entry ->> 'heading') || case
        when pg_catalog.jsonb_array_length(v_raw_entry -> 'body') = 0 then ''
        else E'\n' || array_to_string(array(select pg_catalog.jsonb_array_elements_text(v_raw_entry -> 'body')), E'\n')
      end,
      v_raw_entry ->> 'parseStatus',
      pg_catalog.jsonb_build_object(
        'corrections', v_raw_entry -> 'corrections',
        'warnings', v_raw_entry -> 'warnings',
        'canonicalSourceKey', v_raw_entry -> 'canonicalSourceKey'
      )
    )
    returning id into v_source_entry_id;
    v_source_entry_ids := v_source_entry_ids || pg_catalog.jsonb_build_object(v_source_key, v_source_entry_id::text);
  end loop;

  for v_shift in
    select item.value
    from pg_catalog.jsonb_array_elements(p_payload -> 'canonicalShifts') as item(value)
  loop
    v_source_key := v_shift ->> 'sourceKey';
    v_source_entry_id := (v_source_entry_ids ->> v_source_key)::uuid;
    v_work_date := public.require_command_date(v_shift -> 'workDate', 'canonical shift workDate');
    insert into public.shifts (household_id, work_date, note, status, created_by)
    values (p_household_id, v_work_date, v_shift ->> 'note', 'draft', v_import_actor_id)
    returning id into v_shift_id;

    for v_segment in
      select segment.value
      from pg_catalog.jsonb_array_elements(v_shift -> 'segments') as segment(value)
    loop
      v_start_minute := public.require_command_integer(v_segment -> 'startMinute', 'segment startMinute', 0, 1439)::integer;
      v_end_minute := public.require_command_integer(v_segment -> 'endMinute', 'segment endMinute', 0, 1440)::integer;
      v_role := v_segment ->> 'role';
      insert into public.work_segments (
        household_id,
        shift_id,
        start_minute,
        end_minute,
        duration_minutes,
        role,
        rate_cents_per_hour
      )
      values (
        p_household_id,
        v_shift_id,
        v_start_minute,
        v_end_minute,
        case when v_end_minute <= v_start_minute then v_end_minute + 1440 - v_start_minute else v_end_minute - v_start_minute end,
        v_role,
        case when v_role = 'supervisor' then 1200 else 1000 end
      );
    end loop;
    insert into public.shift_tips (household_id, shift_id, due_back_cents, cash_cents)
    values (
      p_household_id,
      v_shift_id,
      public.require_command_integer(v_shift -> 'dueBackCents', 'canonical shift dueBackCents', 0),
      public.require_command_integer(v_shift -> 'cashCents', 'canonical shift cashCents', 0)
    );
    v_deduction_cents := public.require_command_integer(v_shift -> 'deductionCents', 'canonical shift deductionCents', 0);
    if v_deduction_cents > 0 then
      insert into public.shift_deductions (household_id, shift_id, amount_cents, reason)
      values (p_household_id, v_shift_id, v_deduction_cents, trim(v_shift ->> 'deductionReason'));
    end if;
    update public.shifts
    set status = 'active'
    where id = v_shift_id;
    update public.source_entries as entry
    set linked_entity_type = 'shift', linked_entity_id = v_shift_id
    where entry.id = v_source_entry_id
      and entry.household_id = p_household_id
      and entry.parse_status = 'applied';
    if not found then
      raise exception using errcode = '22023', message = 'canonical shift source entry mapping is invalid';
    end if;
    perform public.append_financial_audit_event(
      p_household_id,
      'shift',
      v_shift_id,
      'import',
      null,
      public.shift_snapshot(v_shift_id),
      null,
      'historical import ' || p_report_sha256
    );
    v_legacy_effective_on := coalesce(least(v_legacy_effective_on, v_work_date), v_work_date);
  end loop;

  if v_legacy_effective_on is null then
    raise exception using errcode = '22023', message = 'import payload requires at least one canonical shift';
  end if;
  insert into public.ledger_transactions (
    household_id,
    kind,
    effective_on,
    signed_amount_cents,
    reason,
    created_by
  )
  values (
    p_household_id,
    'legacy_settlement',
    v_legacy_effective_on,
    0,
    'Zero-value historical import marker; historical due-back is legacy-settled and does not affect the live ledger.',
    null
  );

  v_response := pg_catalog.jsonb_build_object(
    'reportSha256', p_report_sha256,
    'sourceDocumentCount', v_document_count,
    'rawEntryCount', v_raw_entry_count,
    'canonicalShiftCount', v_canonical_shift_count,
    'legacySettlementCents', 0
  );
  return v_response;
end;
$$;

revoke all on function public.apply_import(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.apply_import(uuid, text, jsonb) to service_role;
