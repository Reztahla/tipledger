import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UnsafeWorkingDirectoryError } from './config';
import { MONEY_RECONCILED_SQL, privilegesList, restoreFailureLine, RestoreInterruptedError, RestoreVerificationError, verifyIsolatedRestore, type RestoreCommandRunner } from './restore';

const ARCHIVE_LISTING = [
  ';',
  '; Archive created at 2026-10-20 02:14:36 UTC',
  ';',
  '3000; 1259 17000 TABLE public shifts postgres',
  '4802; 0 0 ACL - SCHEMA public pg_database_owner',
  '4804; 0 0 ACL auth FUNCTION email() supabase_auth_admin',
  '2805; 826 16552 DEFAULT ACL auth DEFAULT PRIVILEGES FOR TABLES supabase_auth_admin',
  '2823; 826 16451 DEFAULT ACL public DEFAULT PRIVILEGES FOR TABLES postgres',
  '2800; 826 16455 DEFAULT ACL public DEFAULT PRIVILEGES FOR TABLES supabase_admin',
  '4900; 0 0 ACL public FUNCTION list_schedule_sync_targets() postgres',
  '',
].join('\n');

// What pg_restore lists for an archive made with --no-privileges.
const OLD_ARCHIVE_LISTING = [
  '; Archive created at 2026-10-19 02:14:36 UTC',
  '3000; 1259 17000 TABLE public shifts postgres',
  '',
].join('\n');

const VERIFIED = {
  sourceDocuments: 5,
  sourceEntries: 213,
  shifts: 197,
  importRuns: 1,
  migrationVersions: ['202608070001', '202608100001'],
  unprotectedPublicTables: 0,
  exposedPublicFunctions: 0,
  schemaAccessViolations: 0,
};
// What the verification statement returns for a restore whose ledgers reconcile.
const RECONCILED = { ...VERIFIED, ledgerHouseholds: 2, moneyReconciled: true };

const RESTORE_PASSWORD = 'A'.repeat(43);
const TARGET = {
  host: '127.0.0.1',
  port: 5432,
  user: 'tipledger_restore_operator_0123456789abcdef',
  password: RESTORE_PASSWORD,
  dockerImage: `postgres:17.6-alpine@sha256:${'a'.repeat(64)}`,
  networkContainer: 'tipledger_restore_server_0123456789abcdef',
  archiveOwner: 'postgres',
};

async function archiveFixture(prefix: string): Promise<{ root: string; archivePath: string }> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const archivePath = join(root, 'production.dump');
  await writeFile(archivePath, Buffer.from('PGDMP fixture'), { mode: 0o600 });
  return { root, archivePath };
}

const isDataRestore = (args: string[]) => args.includes('pg_restore') && args.includes('--no-privileges');
const isPrivilegesRestore = (args: string[]) => args.includes('pg_restore') && args.some((arg) => arg.startsWith('--use-list='));

describe('isolated restore verification', () => {
  it('restores the data, then its privileges, verifies representative counts, and always drops it', async () => {
    const { root, archivePath } = await archiveFixture('tipledger-restore-');
    const calls: string[][] = [];
    let restoredList = '';
    const runner: RestoreCommandRunner = async (_command, args) => {
      calls.push(args);
      if (args.includes('--list')) return ARCHIVE_LISTING;
      const useList = args.find((arg) => arg.startsWith('--use-list=/restore/'));
      if (useList) restoredList = await readFile(join(root, useList.slice('--use-list=/restore/'.length)), 'utf8');
      if (args.includes('psql')) return JSON.stringify(RECONCILED);
      return '';
    };

    const result = await verifyIsolatedRestore({ archivePath, databaseName: 'tipledger_restore_test', target: TARGET, expected: VERIFIED, runner });

    expect(result).toEqual(RECONCILED);
    expect(calls.some((args) => args.includes('createdb'))).toBe(true);
    const dataRestore = calls.findIndex(isDataRestore);
    const privilegesRestore = calls.findIndex(isPrivilegesRestore);
    expect(dataRestore).toBeGreaterThan(-1);
    expect(privilegesRestore).toBeGreaterThan(dataRestore);
    expect(calls[dataRestore]).toEqual(expect.arrayContaining(['--exit-on-error', '--no-owner']));
    expect(calls[privilegesRestore]).toEqual(expect.arrayContaining(['--exit-on-error', '--single-transaction', '--no-owner']));
    expect(calls[privilegesRestore]).not.toContain('--no-privileges');
    expect(calls.filter((args) => args.includes('pg_restore')).flat()).not.toContain('--clean');
    expect(restoredList.split('\n')).toEqual([
      '4802; 0 0 ACL - SCHEMA public pg_database_owner',
      '4804; 0 0 ACL auth FUNCTION email() supabase_auth_admin',
      '2823; 826 16451 DEFAULT ACL public DEFAULT PRIVILEGES FOR TABLES postgres',
      '4900; 0 0 ACL public FUNCTION list_schedule_sync_targets() postgres',
    ]);
    expect(calls.some((args) => args.includes('psql') && args.some((arg) => arg.includes('drop schema if exists public cascade')))).toBe(true);
    expect(calls.some((args) => args.includes('psql') && args.some((arg) => arg.includes('create extension if not exists btree_gist')))).toBe(true);
    expect(calls.some((args) => args.includes('psql') && args.some((arg) => arg.includes('create extension if not exists pgcrypto')))).toBe(true);
    expect(calls.some((args) => args.includes('psql') && args.some((arg) => arg.includes('create extension if not exists "uuid-ossp"')))).toBe(true);
    expect(calls.some((args) => args.includes('psql') && args.some((arg) => arg.includes('create table if not exists vault.decrypted_secrets')))).toBe(true);
    expect(calls.flat().join(' ')).toContain('schema_migrations');
    expect(calls.flat().join(' ')).toContain('relrowsecurity');
    expect(calls.flat().join(' ')).toContain("has_function_privilege('anon'");
    expect(calls.flat().join(' ')).toContain("has_schema_privilege('service_role', 'public', 'USAGE')");
    expect(calls.at(-1)).toContain('dropdb');
    expect(calls.every((args) => args.includes('--network=container:tipledger_restore_server_0123456789abcdef'))).toBe(true);
    expect(calls.flat().join(' ')).not.toContain(RESTORE_PASSWORD);
    expect((await readdir(root)).sort()).toEqual(['production.dump']);
  });

  it('rejects host-published, long-lived Supabase, or predictable restore targets before starting a client', async () => {
    const { archivePath } = await archiveFixture('tipledger-restore-target-');
    const calls: string[][] = [];
    const runner: RestoreCommandRunner = async (_command, args) => {
      calls.push(args);
      return '';
    };

    for (const target of [
      { ...TARGET, host: 'host.docker.internal', port: 54322 },
      { ...TARGET, networkContainer: 'supabase_db_tip-ledger' },
      { ...TARGET, networkContainer: 'supabase_db_other-project' },
      { ...TARGET, user: 'postgres', password: 'postgres' },
    ]) {
      await expect(verifyIsolatedRestore({
        archivePath, databaseName: 'tipledger_restore_unsafe_target', target, expected: VERIFIED, runner,
      })).rejects.toThrow('isolated sacrificial database server');
    }
    expect(calls).toEqual([]);
  });

  it('checks every started ledger in the statement that counts the rows, and reports only a count and a yes', async () => {
    const { archivePath } = await archiveFixture('tipledger-restore-money-');
    let query = '';
    const runner: RestoreCommandRunner = async (_command, args) => {
      if (args.includes('--list')) return ARCHIVE_LISTING;
      if (args.includes('--tuples-only')) query = args.at(-1) as string;
      if (args.includes('psql')) return JSON.stringify(RECONCILED);
      return '';
    };

    const result = await verifyIsolatedRestore({ archivePath, databaseName: 'tipledger_restore_money', target: TARGET, expected: VERIFIED, runner });

    expect(result).toMatchObject({ ledgerHouseholds: 2, moneyReconciled: true });
    expect(Object.keys(result).sort()).toEqual([
      'exposedPublicFunctions', 'importRuns', 'ledgerHouseholds', 'migrationVersions', 'moneyReconciled',
      'schemaAccessViolations', 'shifts', 'sourceDocuments', 'sourceEntries', 'unprotectedPublicTables',
    ]);
    // One statement reads the counts and the ledgers, so both come from one snapshot.
    expect(query.match(/\bselect json_build_object\(/g)).toHaveLength(1);
    expect(query.trim().endsWith(';')).toBe(false);
    expect(query).toContain(MONEY_RECONCILED_SQL);
    expect(MONEY_RECONCILED_SQL).toContain('household.ledger_started_on is not null');
    expect(MONEY_RECONCILED_SQL).toContain("kind <> 'legacy_settlement'");
    for (const kind of ['opening', 'accrual', 'payout', 'adjustment']) {
      expect(MONEY_RECONCILED_SQL).toContain(`filter (where kind = '${kind}')`);
    }
    // Every allocation joins an active, negative payout to an active, positive opening or accrual.
    expect(MONEY_RECONCILED_SQL).toContain("payout.status = 'active' and payout.kind = 'payout' and payout.signed_amount_cents < 0");
    expect(MONEY_RECONCILED_SQL).toContain("claim.status = 'active' and claim.kind in ('opening', 'accrual') and claim.signed_amount_cents > 0");
    // Shifts and accruals agree in both directions from the day the ledger started.
    expect(MONEY_RECONCILED_SQL).toContain("shift.status = 'active'\n              and shift.work_date >= household.ledger_started_on and tips.due_back_cents > 0");
    // Exactly one active accrual per such shift, of its amount and dated its work date: a duplicate fails.
    expect(MONEY_RECONCILED_SQL).toContain('select count(*) <> 1 or count(*) filter (where accrual.household_id = household.id');
    expect(MONEY_RECONCILED_SQL).toContain('accrual.signed_amount_cents = tips.due_back_cents\n                    and accrual.effective_on = shift.work_date) <> 1');
    expect(MONEY_RECONCILED_SQL).toContain("where accrual.shift_id = shift.id and accrual.status = 'active' and accrual.kind = 'accrual'");
    expect(MONEY_RECONCILED_SQL).toContain('accrual.effective_on >= household.ledger_started_on');
    expect(MONEY_RECONCILED_SQL).toContain("shift.status = 'active' and shift.work_date = accrual.effective_on\n                  and tips.due_back_cents = accrual.signed_amount_cents");
    expect(MONEY_RECONCILED_SQL).toContain('applied.amount_cents > -payout.signed_amount_cents');
    expect(MONEY_RECONCILED_SQL).toContain('paid.amount_cents > accrual.signed_amount_cents');
    // The check returns a boolean: no household id, name or amount is selected out of it.
    expect(MONEY_RECONCILED_SQL.startsWith('(select not exists (')).toBe(true);
  });

  // The app never voids an opening entry or moves ledger_started_on, so a started ledger has exactly one.
  const OPENING_COUNT = `(select count(*) <> (household.ledger_started_on is not null)::int
              or count(*) filter (where opening.effective_on = household.ledger_started_on)
                <> (household.ledger_started_on is not null)::int
            from public.ledger_transactions as opening
            where opening.household_id = household.id and opening.status = 'active' and opening.kind = 'opening')`;

  it('fails a started ledger whose opening balance is missing, and an unstarted one that has an opening balance', () => {
    // The opening count is compared with 1 for a started ledger and 0 for an unstarted one.
    expect(MONEY_RECONCILED_SQL).toContain("select count(*) <> (household.ledger_started_on is not null)::int");
    expect(MONEY_RECONCILED_SQL).toContain("opening.household_id = household.id and opening.status = 'active' and opening.kind = 'opening'");
    // It is checked for every household, ahead of the checks that apply only to started ledgers.
    expect(MONEY_RECONCILED_SQL).toContain(`from public.households as household
        where ${OPENING_COUNT}
        or household.ledger_started_on is not null and (`);
  });

  it('fails a ledger whose opening balance is not dated the day the ledger started', () => {
    expect(MONEY_RECONCILED_SQL).toContain(`count(*) filter (where opening.effective_on = household.ledger_started_on)
                <> (household.ledger_started_on is not null)::int`);
  });

  it('rejects a restore whose ledger money does not reconcile, without saying which household or by how much', async () => {
    const { root, archivePath } = await archiveFixture('tipledger-restore-unbalanced-');
    const calls: string[][] = [];
    const runner: RestoreCommandRunner = async (_command, args) => {
      calls.push(args);
      if (args.includes('--list')) return ARCHIVE_LISTING;
      if (args.includes('psql')) return JSON.stringify({ ...RECONCILED, moneyReconciled: false });
      return '';
    };

    const error = await verifyIsolatedRestore({
      archivePath, databaseName: 'tipledger_restore_unbalanced', target: TARGET, expected: VERIFIED, runner,
    }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(RestoreVerificationError);
    expect(restoreFailureLine(error)).toBe('TipLedger isolated restore verification failed: restored ledger money does not reconcile.');
    expect(calls.at(-1)).toEqual(expect.arrayContaining(['dropdb', 'tipledger_restore_unbalanced']));
    expect(await readdir(root)).toEqual(['production.dump']);
  });

  it('rejects a verification result that leaves out or garbles the money check', async () => {
    const { archivePath } = await archiveFixture('tipledger-restore-money-shape-');
    for (const [result, message] of [
      [VERIFIED, 'invalid ledgerHouseholds'],
      [{ ...RECONCILED, ledgerHouseholds: -1 }, 'invalid ledgerHouseholds'],
      [{ ...VERIFIED, ledgerHouseholds: 2 }, 'invalid moneyReconciled'],
      [{ ...RECONCILED, moneyReconciled: 't' }, 'invalid moneyReconciled'],
      [{ ...RECONCILED, moneyReconciled: null }, 'invalid moneyReconciled'],
    ] as const) {
      const runner: RestoreCommandRunner = async (_command, args) => {
        if (args.includes('--list')) return ARCHIVE_LISTING;
        if (args.includes('psql')) return JSON.stringify(result);
        return '';
      };
      await expect(verifyIsolatedRestore({
        archivePath, databaseName: 'tipledger_restore_money_shape', target: TARGET, expected: VERIFIED, runner,
      })).rejects.toThrow(message);
    }
  });

  it('rejects a restore missing the expected migration or RLS controls', async () => {
    const { archivePath } = await archiveFixture('tipledger-restore-controls-');
    const runner: RestoreCommandRunner = async (_command, args) => {
      if (args.includes('--list')) return ARCHIVE_LISTING;
      if (args.includes('psql')) return JSON.stringify({
        ...RECONCILED,
        migrationVersions: ['202608070001'],
        unprotectedPublicTables: 1,
      });
      return '';
    };

    await expect(verifyIsolatedRestore({
      archivePath, databaseName: 'tipledger_restore_controls', target: TARGET, expected: VERIFIED, runner,
    })).rejects.toThrow('security controls');
  });

  it('rejects a restore whose privileges leave functions open or schema access wrong', async () => {
    for (const restored of [
      { exposedPublicFunctions: 49, schemaAccessViolations: 2 },
      { exposedPublicFunctions: 0, schemaAccessViolations: 1 },
      { exposedPublicFunctions: 3, schemaAccessViolations: 0 },
    ]) {
      const { root, archivePath } = await archiveFixture('tipledger-restore-privileges-');
      const calls: string[][] = [];
      const runner: RestoreCommandRunner = async (_command, args) => {
        calls.push(args);
        if (args.includes('--list')) return ARCHIVE_LISTING;
        if (args.includes('psql')) return JSON.stringify({ ...RECONCILED, ...restored });
        return '';
      };

      const restore = verifyIsolatedRestore({
        archivePath, databaseName: 'tipledger_restore_privileges', target: TARGET, expected: VERIFIED, runner,
      });
      await expect(restore).rejects.toThrow(RestoreVerificationError);
      await expect(restore).rejects.toThrow('privileges');
      expect(calls.at(-1)).toContain('dropdb');
      expect((await readdir(root)).sort()).toEqual(['production.dump']);
    }
  });

  it('skips the privileges pass for an archive without privileges, which then fails the checks', async () => {
    const { root, archivePath } = await archiveFixture('tipledger-restore-old-archive-');
    const calls: string[][] = [];
    const runner: RestoreCommandRunner = async (_command, args) => {
      calls.push(args);
      if (args.includes('--list')) return OLD_ARCHIVE_LISTING;
      if (args.includes('psql')) return JSON.stringify({ ...RECONCILED, exposedPublicFunctions: 49, schemaAccessViolations: 2 });
      return '';
    };

    await expect(verifyIsolatedRestore({
      archivePath, databaseName: 'tipledger_restore_old_archive', target: TARGET, expected: VERIFIED, runner,
    })).rejects.toThrow('privileges');
    expect(calls.some(isDataRestore)).toBe(true);
    expect(calls.some(isPrivilegesRestore)).toBe(false);
    expect((await readdir(root)).sort()).toEqual(['production.dump']);
  });

  it('stops at the next step when interrupted, and still drops the database and removes its files', async () => {
    const { root, archivePath } = await archiveFixture('tipledger-restore-interrupted-');
    const interruption = new AbortController();
    const calls: string[][] = [];
    const runner: RestoreCommandRunner = async (_command, args) => {
      calls.push(args);
      if (args.includes('--list')) return ARCHIVE_LISTING;
      if (isDataRestore(args)) {
        interruption.abort();
        throw new Error('pg_restore: terminated by signal');
      }
      return '';
    };

    await expect(verifyIsolatedRestore({
      archivePath, databaseName: 'tipledger_restore_interrupted', target: TARGET, expected: VERIFIED, runner, signal: interruption.signal,
    })).rejects.toBeInstanceOf(RestoreInterruptedError);
    expect(calls.some(isPrivilegesRestore)).toBe(false);
    expect(calls.some((args) => args.includes('--tuples-only'))).toBe(false);
    expect(calls.at(-1)).toEqual(expect.arrayContaining(['dropdb', '--if-exists', '--force']));
    expect((await readdir(root)).sort()).toEqual(['production.dump']);
  });

  it('starts no step once interrupted', async () => {
    const { root, archivePath } = await archiveFixture('tipledger-restore-interrupted-early-');
    const interruption = new AbortController();
    interruption.abort();
    const calls: string[][] = [];
    const runner: RestoreCommandRunner = async (_command, args) => {
      calls.push(args);
      return '';
    };

    await expect(verifyIsolatedRestore({
      archivePath, databaseName: 'tipledger_restore_interrupted_early', target: TARGET, expected: VERIFIED, runner, signal: interruption.signal,
    })).rejects.toThrow('the drill was interrupted');
    expect(calls).toEqual([]);
    expect((await readdir(root)).sort()).toEqual(['production.dump']);
  });

  it('runs the cleanup drop out of reach of a terminal interrupt, and the steps within it', async () => {
    const { archivePath } = await archiveFixture('tipledger-restore-shielded-');
    const shielded: [string, boolean][] = [];
    const runner: RestoreCommandRunner = async (_command, args, options) => {
      shielded.push([args.includes('dropdb') ? 'dropdb' : 'step', options?.shielded === true]);
      if (args.includes('--list')) return ARCHIVE_LISTING;
      if (args.includes('psql')) return JSON.stringify(RECONCILED);
      return '';
    };

    await verifyIsolatedRestore({ archivePath, databaseName: 'tipledger_restore_shielded', target: TARGET, expected: VERIFIED, runner });
    expect(shielded.filter(([kind]) => kind === 'dropdb')).toEqual([['dropdb', true]]);
    expect(shielded.filter(([kind]) => kind === 'step').every(([, isShielded]) => !isShielded)).toBe(true);
  });

  it('does not report a verified restore whose database could not be dropped', async () => {
    const { root, archivePath } = await archiveFixture('tipledger-restore-undropped-');
    const runner: RestoreCommandRunner = async (_command, args) => {
      if (args.includes('--list')) return ARCHIVE_LISTING;
      if (args.includes('dropdb')) throw new Error('docker: Cannot connect to the Docker daemon');
      if (args.includes('psql')) return JSON.stringify(RECONCILED);
      return '';
    };

    const restore = verifyIsolatedRestore({ archivePath, databaseName: 'tipledger_restore_undropped', target: TARGET, expected: VERIFIED, runner });
    await expect(restore).rejects.toBeInstanceOf(RestoreVerificationError);
    expect(restoreFailureLine(await restore.catch((error: unknown) => error))).toBe(
      'TipLedger isolated restore verification failed: the restore verified, but its disposable database could not be dropped; drop it as the runbook describes.',
    );
    expect((await readdir(root)).sort()).toEqual(['production.dump']);
  });

  it('keeps a failed check and warns when the database could not be dropped either', async () => {
    const { archivePath } = await archiveFixture('tipledger-restore-undropped-failure-');
    const warnings: string[] = [];
    const runner: RestoreCommandRunner = async (_command, args) => {
      if (args.includes('--list')) return ARCHIVE_LISTING;
      if (args.includes('dropdb')) throw new Error('docker: Cannot connect to the Docker daemon');
      if (args.includes('psql')) return JSON.stringify({ ...RECONCILED, shifts: 1 });
      return '';
    };

    await expect(verifyIsolatedRestore({
      archivePath, databaseName: 'tipledger_restore_undropped_failure', target: TARGET, expected: VERIFIED, runner, warn: (line) => warnings.push(line),
    })).rejects.toThrow('representative counts do not match');
    expect(warnings).toEqual(['The disposable database could not be dropped; drop it as the runbook describes.']);
  });

  it('runs no dropdb when it stops before createdb', async () => {
    const { root, archivePath } = await archiveFixture('tipledger-restore-interrupted-listing-');
    const interruption = new AbortController();
    const calls: string[][] = [];
    const runner: RestoreCommandRunner = async (_command, args) => {
      calls.push(args);
      interruption.abort();
      return ARCHIVE_LISTING;
    };

    await expect(verifyIsolatedRestore({
      archivePath, databaseName: 'tipledger_restore_interrupted_listing', target: TARGET, expected: VERIFIED, runner, signal: interruption.signal,
    })).rejects.toBeInstanceOf(RestoreInterruptedError);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('--list');
    expect((await readdir(root)).sort()).toEqual(['production.dump']);
  });

  it('lets a running step finish when interrupted, and cleans up only after it', async () => {
    const { root, archivePath } = await archiveFixture('tipledger-restore-interrupted-step-');
    const interruption = new AbortController();
    const events: string[] = [];
    const runner: RestoreCommandRunner = async (_command, args) => {
      if (args.includes('--list')) return ARCHIVE_LISTING;
      if (args.includes('createdb')) {
        interruption.abort();
        await new Promise((resolve) => setTimeout(resolve, 20));
        events.push('createdb finished');
        return '';
      }
      events.push(args.includes('dropdb') ? 'dropdb started' : 'another step started');
      return '';
    };

    await expect(verifyIsolatedRestore({
      archivePath, databaseName: 'tipledger_restore_interrupted_step', target: TARGET, expected: VERIFIED, runner, signal: interruption.signal,
    })).rejects.toBeInstanceOf(RestoreInterruptedError);
    expect(events).toEqual(['createdb finished', 'dropdb started']);
    expect((await readdir(root)).sort()).toEqual(['production.dump']);
  });

  it('keeps a failed check when an interrupt arrives during the last step', async () => {
    const { archivePath } = await archiveFixture('tipledger-restore-interrupted-check-');
    const interruption = new AbortController();
    const runner: RestoreCommandRunner = async (_command, args) => {
      if (args.includes('--list')) return ARCHIVE_LISTING;
      if (args.includes('--tuples-only')) {
        interruption.abort();
        return JSON.stringify({ ...RECONCILED, shifts: 1 });
      }
      return '';
    };

    const restore = verifyIsolatedRestore({
      archivePath, databaseName: 'tipledger_restore_interrupted_check', target: TARGET, expected: VERIFIED, runner, signal: interruption.signal,
    });
    await expect(restore).rejects.toThrow('representative counts do not match');
    await expect(restore).rejects.not.toBeInstanceOf(RestoreInterruptedError);
  });

  it('keeps the error of a step that failed before any interrupt', async () => {
    const { archivePath } = await archiveFixture('tipledger-restore-step-failure-');
    const interruption = new AbortController();
    const runner: RestoreCommandRunner = async (_command, args) => {
      if (args.includes('--list')) return ARCHIVE_LISTING;
      if (isDataRestore(args)) throw new Error('pg_restore: error: could not execute query');
      return '';
    };

    const restore = verifyIsolatedRestore({
      archivePath, databaseName: 'tipledger_restore_step_failure', target: TARGET, expected: VERIFIED, runner, signal: interruption.signal,
    });
    await expect(restore).rejects.toThrow('pg_restore: error: could not execute query');
    await expect(restore).rejects.not.toBeInstanceOf(RestoreVerificationError);
  });

  it('reports an interrupt during the privileges pass as an interrupt', async () => {
    const { archivePath } = await archiveFixture('tipledger-restore-interrupted-privileges-');
    const interruption = new AbortController();
    const calls: string[][] = [];
    const runner: RestoreCommandRunner = async (_command, args) => {
      calls.push(args);
      if (args.includes('--list')) return ARCHIVE_LISTING;
      if (isPrivilegesRestore(args)) {
        interruption.abort();
        throw new Error('pg_restore: terminated by signal');
      }
      return '';
    };

    await expect(verifyIsolatedRestore({
      archivePath, databaseName: 'tipledger_restore_interrupted_privileges', target: TARGET, expected: VERIFIED, runner, signal: interruption.signal,
    })).rejects.toBeInstanceOf(RestoreInterruptedError);
    expect(calls.at(-1)).toEqual(expect.arrayContaining(['dropdb', '--if-exists', '--force']));
  });

  it('reports a failed privileges pass without its details and still drops the database', async () => {
    const { root, archivePath } = await archiveFixture('tipledger-restore-privileges-failure-');
    const calls: string[][] = [];
    const runner: RestoreCommandRunner = async (_command, args) => {
      calls.push(args);
      if (args.includes('--list')) return ARCHIVE_LISTING;
      if (isPrivilegesRestore(args)) throw new Error('pg_restore: error: role "private_role" does not exist');
      if (args.includes('psql')) return JSON.stringify(RECONCILED);
      return '';
    };

    const restore = verifyIsolatedRestore({
      archivePath, databaseName: 'tipledger_restore_privileges_failure', target: TARGET, expected: VERIFIED, runner,
    });
    await expect(restore).rejects.toThrow(RestoreVerificationError);
    await expect(restore).rejects.toThrow('restoring the archive privileges failed');
    await expect(restore).rejects.not.toThrow('private_role');
    expect(calls.at(-1)).toContain('dropdb');
    expect((await readdir(root)).sort()).toEqual(['production.dump']);
  });
});

describe('read-only mounts', () => {
  it('are what every step uses, never -v, which would create a missing source', async () => {
    const { archivePath } = await archiveFixture('tipledger-restore-mounts-');
    const calls: string[][] = [];
    const runner: RestoreCommandRunner = async (_command, args) => {
      calls.push(args);
      if (args.includes('--list')) return ARCHIVE_LISTING;
      if (args.includes('psql')) return JSON.stringify(RECONCILED);
      return '';
    };

    await verifyIsolatedRestore({ archivePath, databaseName: 'tipledger_restore_mounts', target: TARGET, expected: VERIFIED, runner });
    for (const args of calls) {
      expect(args).not.toContain('-v');
      expect(args.filter((arg) => arg === '--mount')).toHaveLength(2);
      expect(args.filter((arg) => arg.startsWith('type=bind,')).every((arg) => arg.endsWith(',readonly'))).toBe(true);
    }
  });
});

describe('privileges list', () => {
  it('keeps every grant and revoke and only the default privileges the restoring user owns', () => {
    expect(privilegesList(ARCHIVE_LISTING, 'postgres').split('\n')).toEqual([
      '4802; 0 0 ACL - SCHEMA public pg_database_owner',
      '4804; 0 0 ACL auth FUNCTION email() supabase_auth_admin',
      '2823; 826 16451 DEFAULT ACL public DEFAULT PRIVILEGES FOR TABLES postgres',
      '4900; 0 0 ACL public FUNCTION list_schedule_sync_targets() postgres',
    ]);
  });

  it('is empty for an archive made without privileges', () => {
    expect(privilegesList(OLD_ARCHIVE_LISTING, 'postgres')).toBe('');
  });

  it('refuses a listing with no archive entries', () => {
    expect(() => privilegesList('; Archive created at 2026-10-20\n;\n', 'postgres')).toThrow('no archive entries');
  });
});

describe('restore failure line', () => {
  it('prints the fixed message of a verification failure', () => {
    expect(restoreFailureLine(new RestoreVerificationError('restoring the archive privileges failed')))
      .toBe('TipLedger isolated restore verification failed: restoring the archive privileges failed.');
  });

  it('says an interrupted drill was interrupted, not that it failed', () => {
    expect(restoreFailureLine(new RestoreInterruptedError())).toBe('TipLedger isolated restore drill was interrupted.');
  });

  it('prints why a working directory was refused', () => {
    expect(restoreFailureLine(new UnsafeWorkingDirectoryError('workingDirectory must be an absolute path outside any Git checkout')))
      .toBe('TipLedger isolated restore verification failed: workingDirectory must be an absolute path outside any Git checkout.');
  });

  it('prints nothing from any other error', () => {
    for (const error of [
      new Error('pg_restore: error: COPY failed for table "shifts": private note'),
      new SyntaxError('Unexpected token, "private note" is not valid JSON'),
      'private note',
    ]) {
      expect(restoreFailureLine(error)).toBe('TipLedger isolated restore verification failed; private details were not printed.');
    }
  });
});

describe('restore archive substitution', () => {
  it('hashes the archive again before each pg_restore and stops when it changed', async () => {
    const original = Buffer.from('PGDMP fixture');
    const sha256 = createHash('sha256').update(original).digest('hex');
    // Swapped for another valid-looking archive of the same size, before the listing, the data pass or the privileges pass.
    for (const [swapBefore, expectedCalls] of [['createdb', ['--list', 'createdb', 'psql']], ['--list', []], ['--no-privileges', ['--list', 'createdb', 'psql', '--no-privileges']]] as const) {
      const { archivePath } = await archiveFixture('tipledger-restore-swap-');
      const ran: string[] = [];
      const swap = () => writeFile(archivePath, Buffer.from('PGDMP swapped'));
      if (swapBefore === '--list') await swap();
      const runner: RestoreCommandRunner = async (_command, args) => {
        if (args.includes('dropdb')) return '';
        const name = ['--list', 'createdb', 'psql', '--no-privileges', '--use-list'].find((part) => args.some((arg) => arg.startsWith(part))) ?? 'other';
        ran.push(name);
        if (name === swapBefore) await swap();
        if (name === '--list') return ARCHIVE_LISTING;
        if (name === 'psql') return JSON.stringify(RECONCILED);
        return '';
      };
      await expect(verifyIsolatedRestore({ archivePath, archiveSha256: sha256, databaseName: 'tipledger_restore_test', target: TARGET, expected: VERIFIED, runner }), swapBefore)
        .rejects.toThrow('restore archive changed after it was decrypted');
      expect(ran, swapBefore).toEqual(expectedCalls);
    }
  });

  it('without a recorded hash, still stops when the archive changes after the restore starts', async () => {
    const { archivePath } = await archiveFixture('tipledger-restore-swap-');
    const runner: RestoreCommandRunner = async (_command, args) => {
      if (args.includes('--list')) {
        await writeFile(archivePath, Buffer.from('PGDMP swapped'));
        return ARCHIVE_LISTING;
      }
      if (args.includes('pg_restore')) throw new Error('pg_restore must not run on a changed archive');
      return '';
    };
    await expect(verifyIsolatedRestore({ archivePath, databaseName: 'tipledger_restore_test', target: TARGET, expected: VERIFIED, runner }))
      .rejects.toThrow('restore archive changed after it was decrypted');
  });

  it('refuses a symlinked archive or one in a folder others can write, before running anything', async () => {
    const runner: RestoreCommandRunner = async () => { throw new Error('nothing may run'); };
    const linked = await archiveFixture('tipledger-restore-link-');
    const link = join(linked.root, 'link.dump');
    await symlink(linked.archivePath, link);
    await expect(verifyIsolatedRestore({ archivePath: link, databaseName: 'tipledger_restore_test', target: TARGET, expected: VERIFIED, runner }))
      .rejects.toThrow('regular file');
    const shared = await archiveFixture('tipledger-restore-shared-');
    await chmod(shared.root, 0o777);
    await expect(verifyIsolatedRestore({ archivePath: shared.archivePath, databaseName: 'tipledger_restore_test', target: TARGET, expected: VERIFIED, runner }))
      .rejects.toThrow('owned by the current user');
    await chmod(shared.root, 0o700);
  });
});
