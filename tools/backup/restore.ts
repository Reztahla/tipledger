import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { requireOwnedPrivateDirectory, requirePinnedPostgresImage, UnsafeWorkingDirectoryError } from './config';
import { sha256File } from './crypto';
import { bindMount } from './mounts';

/** `shielded` runs the command in its own process group, out of reach of a terminal's Ctrl-C. */
export type RestoreCommandRunner = (command: string, args: string[], options?: { shielded?: boolean }) => Promise<string>;

/** A verification failure whose message holds no private details, so the CLI may print it. */
export class RestoreVerificationError extends Error {}

export const RESTORE_INTERRUPTED = 'the drill was interrupted';

/**
 * The drill stopped because of Ctrl-C, SIGTERM or the terminal closing, not
 * because the backup failed a check. It doesn't extend
 * RestoreVerificationError, so a catch of that can't take an interrupt for a
 * failure.
 */
export class RestoreInterruptedError extends Error {
  constructor() {
    super(RESTORE_INTERRUPTED);
  }
}

/**
 * The line the CLI prints when a drill doesn't verify: that it was
 * interrupted, the fixed message of a RestoreVerificationError or an unsafe
 * working directory, and nothing from any other error.
 */
export function restoreFailureLine(error: unknown): string {
  if (error instanceof RestoreInterruptedError) return 'TipLedger isolated restore drill was interrupted.';
  return error instanceof RestoreVerificationError || error instanceof UnsafeWorkingDirectoryError
    ? `TipLedger isolated restore verification failed: ${error.message}.`
    : 'TipLedger isolated restore verification failed; private details were not printed.';
}

interface RestoreCounts {
  sourceDocuments: number;
  sourceEntries: number;
  shifts: number;
  importRuns: number;
  migrationVersions: string[];
  unprotectedPublicTables: number;
  exposedPublicFunctions: number;
  schemaAccessViolations: number;
}

/** What a verified restore reports: counts and a yes, never a household id, name or amount. */
export interface RestoreVerification extends RestoreCounts {
  ledgerHouseholds: number;
  moneyReconciled: true;
}

const ACTIVE_LEDGER = "status = 'active' and kind <> 'legacy_settlement'";

/**
 * True when every restored household has exactly one active opening entry dated the day its ledger started,
 * or none when its ledger hasn't started (the app never voids an opening entry or moves the start date),
 * and every restored household with a started ledger reconciles:
 *  - its active ledger total equals opening + accruals + payouts + adjustments;
 *  - every active shift from the ledger's start with due-back has exactly one active accrual, of that amount
 *    and dated its work date, and every active accrual from that date belongs to an active shift with that
 *    due-back and work date;
 *  - every allocation joins an active, negative payout to an active, positive opening or accrual;
 *  - no accrual (or opening) or payout has more allocated than its amount;
 *  - its unapplied payout credit isn't negative.
 * It is one expression of the verification statement, so every table is read
 * in the same snapshot.
 */
export const MONEY_RECONCILED_SQL = `(select not exists (
        select 1 from public.households as household
        where (select count(*) <> (household.ledger_started_on is not null)::int
              or count(*) filter (where opening.effective_on = household.ledger_started_on)
                <> (household.ledger_started_on is not null)::int
            from public.ledger_transactions as opening
            where opening.household_id = household.id and opening.status = 'active' and opening.kind = 'opening')
        or household.ledger_started_on is not null and (
          (select coalesce(sum(signed_amount_cents), 0)
              is distinct from coalesce(sum(signed_amount_cents) filter (where kind = 'opening'), 0)
                + coalesce(sum(signed_amount_cents) filter (where kind = 'accrual'), 0)
                + coalesce(sum(signed_amount_cents) filter (where kind = 'payout'), 0)
                + coalesce(sum(signed_amount_cents) filter (where kind = 'adjustment'), 0)
            from public.ledger_transactions
            where household_id = household.id and ${ACTIVE_LEDGER})
          or exists (select 1 from public.ledger_allocations as allocation
            left join public.ledger_transactions as payout
              on payout.id = allocation.payout_transaction_id and payout.household_id = allocation.household_id
            left join public.ledger_transactions as claim
              on claim.id = allocation.accrual_transaction_id and claim.household_id = allocation.household_id
            where allocation.household_id = household.id and not coalesce(
              payout.status = 'active' and payout.kind = 'payout' and payout.signed_amount_cents < 0
              and claim.status = 'active' and claim.kind in ('opening', 'accrual') and claim.signed_amount_cents > 0,
              false))
          or exists (select 1 from public.shifts as shift
            join public.shift_tips as tips on tips.shift_id = shift.id
            where shift.household_id = household.id and shift.status = 'active'
              and shift.work_date >= household.ledger_started_on and tips.due_back_cents > 0
              and (select count(*) <> 1 or count(*) filter (where accrual.household_id = household.id
                    and accrual.signed_amount_cents = tips.due_back_cents
                    and accrual.effective_on = shift.work_date) <> 1
                from public.ledger_transactions as accrual
                where accrual.shift_id = shift.id and accrual.status = 'active' and accrual.kind = 'accrual'))
          or exists (select 1 from public.ledger_transactions as accrual
            where accrual.household_id = household.id and accrual.status = 'active' and accrual.kind = 'accrual'
              and accrual.effective_on >= household.ledger_started_on
              and not exists (select 1 from public.shifts as shift
                join public.shift_tips as tips on tips.shift_id = shift.id
                where shift.id = accrual.shift_id and shift.household_id = household.id
                  and shift.status = 'active' and shift.work_date = accrual.effective_on
                  and tips.due_back_cents = accrual.signed_amount_cents))
          or exists (select 1 from public.ledger_transactions as payout
            join (select payout_transaction_id, sum(amount_cents) as amount_cents
              from public.ledger_allocations group by payout_transaction_id) as applied
              on applied.payout_transaction_id = payout.id
            where payout.household_id = household.id and applied.amount_cents > -payout.signed_amount_cents)
          or exists (select 1 from public.ledger_transactions as accrual
            join (select accrual_transaction_id, sum(amount_cents) as amount_cents
              from public.ledger_allocations group by accrual_transaction_id) as paid
              on paid.accrual_transaction_id = accrual.id
            where accrual.household_id = household.id and paid.amount_cents > accrual.signed_amount_cents)
          or (select coalesce(sum(-signed_amount_cents), 0) from public.ledger_transactions
              where household_id = household.id and kind = 'payout' and ${ACTIVE_LEDGER})
            < (select coalesce(sum(allocation.amount_cents), 0) from public.ledger_allocations as allocation
              join public.ledger_transactions as payout on payout.id = allocation.payout_transaction_id
              where allocation.household_id = household.id and payout.kind = 'payout' and payout.status = 'active')
        )
      ))`;

interface RestoreOptions {
  archivePath: string;
  /**
   * SHA-256 of the archive as it was decrypted. Without it, the archive's
   * hash when the restore starts is used. Either way the archive is hashed
   * again right before every pg_restore, and a change stops the restore.
   */
  archiveSha256?: string;
  databaseName: string;
  target: {
    host: string;
    port: number;
    user: string;
    password: string;
    dockerImage: string;
    networkContainer: string;
    archiveOwner: string;
  };
  expected: RestoreCounts;
  runner?: RestoreCommandRunner;
  /**
   * Stops the drill before its next step. The drill waits for a step that is
   * already running to end, then drops its database and removes its files.
   */
  signal?: AbortSignal;
  /** Told when the database can't be dropped while another error is being reported. */
  warn?: (line: string) => void;
}

const UNDROPPED = 'disposable database could not be dropped; drop it as the runbook describes';
export const SACRIFICIAL_SERVER_PATTERN = /^tipledger_restore_server_[a-f0-9]{16}$/;

const COMMAND_OUTPUT_LIMIT = 1024 * 1024;
const execFileAsync = promisify(execFile);

/** Waits for the child to exit, so cleanup never races a running Docker command. */
export async function runRestoreCommand(
  command: string,
  args: string[],
  options: { shielded?: boolean; input?: string } = {},
): Promise<string> {
  if (!options.shielded) {
    const running = execFileAsync(command, args, { maxBuffer: COMMAND_OUTPUT_LIMIT });
    if (options.input !== undefined) {
      running.child.stdin?.on('error', () => undefined);
      running.child.stdin?.end(options.input);
    }
    return (await running).stdout;
  }

  // Unlike execFile, spawn passes detached through to the operating system.
  // Keep the pipes open and wait for close even when the child exceeds the limit.
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const output: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= COMMAND_OUTPUT_LIMIT) output.push(chunk);
      else child.kill();
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input);
    child.once('error', reject);
    child.once('close', (code) => {
      if (size > COMMAND_OUTPUT_LIMIT) reject(new Error('Restore cleanup output exceeded its limit'));
      else if (code !== 0) reject(new Error('Restore cleanup command failed'));
      else resolve(Buffer.concat(output).toString('utf8'));
    });
  });
}

function pgpass(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
}

function parseCounts(value: string): RestoreCounts & { ledgerHouseholds: number; moneyReconciled: boolean } {
  const raw: unknown = JSON.parse(value.trim());
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RestoreVerificationError('restore verification returned malformed counts');
  const object = raw as Record<string, unknown>;
  for (const key of ['sourceDocuments', 'sourceEntries', 'shifts', 'importRuns']) {
    if (!Number.isSafeInteger(object[key]) || (object[key] as number) < 0) throw new RestoreVerificationError(`restore verification returned invalid ${key}`);
  }
  if (!Array.isArray(object.migrationVersions)
    || object.migrationVersions.some((version) => typeof version !== 'string' || !/^\d{12}$/.test(version))) {
    throw new RestoreVerificationError('restore verification returned invalid migrationVersions');
  }
  for (const key of ['unprotectedPublicTables', 'exposedPublicFunctions', 'schemaAccessViolations']) {
    if (!Number.isSafeInteger(object[key]) || (object[key] as number) < 0) throw new RestoreVerificationError(`restore verification returned invalid ${key}`);
  }
  if (!Number.isSafeInteger(object.ledgerHouseholds) || (object.ledgerHouseholds as number) < 0) throw new RestoreVerificationError('restore verification returned invalid ledgerHouseholds');
  if (typeof object.moneyReconciled !== 'boolean') throw new RestoreVerificationError('restore verification returned invalid moneyReconciled');
  return object as unknown as RestoreCounts & { ledgerHouseholds: number; moneyReconciled: boolean };
}

/**
 * Builds the pg_restore list of an archive's privilege entries: every grant
 * and revoke, plus the default privileges owned by the archive's application
 * owner. Provider-owned defaults, such as Supabase's own supabase_admin and
 * supabase_auth_admin entries, are deliberately left out. An archive made
 * with --no-privileges yields an empty list.
 */
export function privilegesList(listing: string, archiveOwner: string): string {
  const lines = listing.split('\n');
  if (!lines.some((line) => /^\d+;/.test(line))) throw new RestoreVerificationError('restore input lists no archive entries');
  return lines
    .filter((line) => /^\d+; \d+ \d+ ACL /.test(line)
      || (/^\d+; \d+ \d+ DEFAULT ACL /.test(line) && line.trim().split(/\s+/).at(-1) === archiveOwner))
    .join('\n');
}

export async function verifyIsolatedRestore(options: RestoreOptions): Promise<RestoreVerification> {
  if (!/^tipledger_restore_[a-z0-9_]+$/.test(options.databaseName)) throw new RestoreVerificationError('restore database name must use the tipledger_restore_ prefix');
  if (options.target.host !== '127.0.0.1'
    || options.target.port !== 5432
    || !SACRIFICIAL_SERVER_PATTERN.test(options.target.networkContainer)
    || !/^tipledger_restore_operator_[a-f0-9]{16}$/.test(options.target.user)
    || !/^[A-Za-z0-9_-]{43}$/.test(options.target.password)) {
    throw new RestoreVerificationError('restore target must use an isolated sacrificial database server and temporary credential');
  }
  const substituted = new RestoreVerificationError('restore archive changed after it was decrypted');
  // The archive's folder is mounted into the restore containers, so nobody
  // else may be able to swap it or the files in it.
  requireOwnedPrivateDirectory(dirname(options.archivePath), 'restore folder');
  const entry = await lstat(options.archivePath);
  if (!entry.isFile() || entry.uid !== process.getuid?.() || (entry.mode & 0o022) !== 0) {
    throw new RestoreVerificationError('restore archive must be a regular file only the current user can write');
  }
  const file = await open(options.archivePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  const header = Buffer.alloc(5);
  try {
    await file.read(header, 0, header.length, 0);
  } finally {
    await file.close();
  }
  if (header.toString() !== 'PGDMP') throw new RestoreVerificationError('restore input is not a PostgreSQL custom archive');
  const archiveSha256 = options.archiveSha256 ?? await sha256File(options.archivePath);
  if (!/^[a-f0-9]{64}$/.test(archiveSha256)) throw new RestoreVerificationError('restore archive SHA-256 is malformed');
  const requireUnchangedArchive = async (): Promise<void> => {
    let current: Awaited<ReturnType<typeof lstat>>;
    try {
      current = await lstat(options.archivePath);
    } catch {
      throw substituted;
    }
    if (!current.isFile() || await sha256File(options.archivePath) !== archiveSha256) throw substituted;
  };

  const runner = options.runner ?? runRestoreCommand;
  // Ctrl-C in a terminal also reaches the running step, so a step that fails
  // after the interrupt reports the interrupt. One that failed before it, and
  // every check after the last step, keeps its own error.
  const step = async (args: string[], started?: () => void): Promise<string> => {
    if (options.signal?.aborted) throw new RestoreInterruptedError();
    if (args.includes('pg_restore')) await requireUnchangedArchive();
    started?.();
    try {
      return await runner('docker', args);
    } catch (error) {
      if (options.signal?.aborted) throw new RestoreInterruptedError();
      throw error;
    }
  };
  const pinnedDockerImage = requirePinnedPostgresImage(options.target.dockerImage);
  const directory = dirname(options.archivePath);
  const pgpassPath = join(directory, '.restore.pgpass');
  const line = [options.target.host, String(options.target.port), '*', options.target.user, options.target.password]
    .map(pgpass)
    .join(':');
  await writeFile(pgpassPath, `${line}\n`, { mode: 0o600, flag: 'wx' });
  const common = [
    'run', '--rm', '--pull=never', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    `--network=container:${options.target.networkContainer}`,
    '-e', 'PGPASSFILE=/run/secrets/pgpass',
    ...bindMount(pgpassPath, '/run/secrets/pgpass', 'readonly'),
    ...bindMount(directory, '/restore', 'readonly'),
    pinnedDockerImage,
  ];
  const connection = [
    `--host=${options.target.host}`,
    `--port=${options.target.port}`,
    `--username=${options.target.user}`,
  ];
  const listPath = join(directory, '.restore.list');
  let databaseMayExist = false;
  // Drops the database if createdb ever started and removes the files.
  // Returns whether the drop, if one was needed, worked.
  const cleanUp = async (): Promise<boolean> => {
    // --if-exists covers a createdb that didn't finish, and --force ends any
    // session still open on the database. A Ctrl-C during the cleanup
    // doesn't reach the shielded drop.
    const dropped = !databaseMayExist || await runner('docker', [...common, 'dropdb', ...connection, '--if-exists', '--force', options.databaseName], { shielded: true })
      .then(() => true, () => false);
    // These files only point at the local database; the drill removes their
    // folder anyway, so failing to remove them here mustn't hide the result.
    await rm(pgpassPath, { force: true }).catch(() => undefined);
    await rm(listPath, { force: true }).catch(() => undefined);
    return dropped;
  };
  let counts: RestoreVerification;
  try {
    const listing = await step([...common, 'pg_restore', '--list', `/restore/${basename(options.archivePath)}`]);
    const privileges = privilegesList(listing, options.target.archiveOwner);
    await step([...common, 'createdb', ...connection, options.databaseName], () => {
      databaseMayExist = true;
    });
    await step([
      ...common, 'psql', ...connection,
      `--dbname=${options.databaseName}`, '--command', [
        'drop schema if exists public cascade;',
        'create schema if not exists extensions;',
        'create extension if not exists btree_gist with schema extensions;',
        'create extension if not exists pgcrypto with schema extensions;',
        'create extension if not exists "uuid-ossp" with schema extensions;',
        'create schema if not exists vault;',
        'create table if not exists vault.decrypted_secrets (id uuid, decrypted_secret text);',
        'revoke all on schema vault from public, anon, authenticated;',
      ].join(' '),
    ]);
    await step([
      ...common, 'pg_restore', ...connection,
      '--exit-on-error', '--no-owner', '--no-privileges',
      `--dbname=${options.databaseName}`,
      `/restore/${basename(options.archivePath)}`,
    ]);
    // Privileges go in a second pass, so a failure there is reported apart
    // from the data restore above. One transaction applies them all at once.
    if (privileges) {
      await writeFile(listPath, privileges, { mode: 0o600, flag: 'wx' });
      try {
        await step([
          ...common, 'pg_restore', ...connection,
          '--exit-on-error', '--single-transaction', '--no-owner',
          `--use-list=/restore/${basename(listPath)}`,
          `--dbname=${options.databaseName}`,
          `/restore/${basename(options.archivePath)}`,
        ]);
      } catch (error) {
        if (error instanceof RestoreInterruptedError || error === substituted) throw error;
        throw new RestoreVerificationError('restoring the archive privileges failed');
      }
    }
    const query = `select json_build_object(
      'sourceDocuments',(select count(*) from public.source_documents),
      'sourceEntries',(select count(*) from public.source_entries),
      'shifts',(select count(*) from public.shifts where status = 'active'),
      'importRuns',(select count(*) from public.import_runs),
      'migrationVersions',coalesce((select json_agg(version order by version) from supabase_migrations.schema_migrations),'[]'::json),
      'unprotectedPublicTables',(select count(*) from pg_catalog.pg_class c
        join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r','p') and not c.relrowsecurity),
      'exposedPublicFunctions',(select count(*) from pg_catalog.pg_proc p
        join pg_catalog.pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and pg_catalog.has_function_privilege('anon', p.oid, 'EXECUTE')),
      'schemaAccessViolations',(pg_catalog.has_schema_privilege('anon', 'public', 'USAGE')::int
        + (not pg_catalog.has_schema_privilege('authenticated', 'public', 'USAGE'))::int
        + (not pg_catalog.has_schema_privilege('service_role', 'public', 'USAGE'))::int),
      'ledgerHouseholds',(select count(*) from public.households where ledger_started_on is not null),
      'moneyReconciled',${MONEY_RECONCILED_SQL}
    )::text`;
    const output = await step([
      ...common, 'psql', ...connection,
      `--dbname=${options.databaseName}`, '--tuples-only', '--no-align', '--command', query,
    ]);
    const parsed = parseCounts(output);
    const representative = ({ sourceDocuments, sourceEntries, shifts, importRuns }: RestoreCounts) => ({ sourceDocuments, sourceEntries, shifts, importRuns });
    if (JSON.stringify(representative(parsed)) !== JSON.stringify(representative(options.expected))) {
      throw new RestoreVerificationError('restored representative counts do not match the approved backup record');
    }
    if (JSON.stringify(parsed.migrationVersions) !== JSON.stringify(options.expected.migrationVersions)
      || parsed.unprotectedPublicTables !== 0
      || options.expected.unprotectedPublicTables !== 0) {
      throw new RestoreVerificationError('restored migration or RLS security controls do not match the approved repository state');
    }
    // An archive made before backups kept privileges restores with every
    // function open to anon and no schema access for the app's roles.
    if (parsed.exposedPublicFunctions !== 0 || parsed.schemaAccessViolations !== 0
      || options.expected.exposedPublicFunctions !== 0 || options.expected.schemaAccessViolations !== 0) {
      throw new RestoreVerificationError('restored privileges leave public functions callable by anon or schema access wrong');
    }
    if (!parsed.moneyReconciled) throw new RestoreVerificationError('restored ledger money does not reconcile');
    counts = { ...parsed, moneyReconciled: true };
  } catch (error) {
    if (!(await cleanUp())) options.warn?.(`The ${UNDROPPED}.`);
    throw error;
  }
  // A restore that verified isn't reported as verified while its copy of
  // production stays on the local volume.
  if (!(await cleanUp())) throw new RestoreVerificationError(`the restore verified, but its ${UNDROPPED}`);
  return counts;
}
