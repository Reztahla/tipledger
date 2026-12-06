import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { B2Client, type B2Object } from './b2';
import { PINNED_POSTGRES_IMAGE, readBackupConfig, requireOwnedPrivateDirectory, requirePinnedPostgresImage, requirePrivateWorkingDirectory, type BackupConfig } from './config';
import { decryptBackup, sha256File, verifyCiphertextSha256 } from './crypto';
import { dailyKeyTime, MAX_CIPHERTEXT_BYTES } from './freshness';
import { RestoreInterruptedError, RestoreVerificationError, runRestoreCommand, SACRIFICIAL_SERVER_PATTERN, verifyIsolatedRestore } from './restore';
import { bindMount } from './mounts';
import { markFolderOwner, removeStaleFolders } from './stale-folders';

type RestoreCounts = Awaited<ReturnType<typeof verifyIsolatedRestore>>;
/** `input` is written to the command's stdin, which keeps it out of every process argument list. */
type DrillCommandRunner = (args: string[], options?: { shielded?: boolean; input?: string }) => Promise<string>;

const SACRIFICIAL_SERVER_PREFIX = 'tipledger_restore_server_';
const SERVER_READY_ATTEMPTS = 30;
const SERVER_READY_DELAY_MS = 500;
const UNREMOVED_SERVER = 'sacrificial database container could not be removed; remove it as the runbook describes';

/**
 * Non-login roles referenced by production ACLs and default privileges. They
 * are created inside each fresh sacrificial PostgreSQL container so
 * `pg_restore --exit-on-error` can replay grants and revokes without touching
 * any long-lived local Supabase server.
 */
const SUPABASE_COMPAT_ROLES = [
  'anon',
  'authenticated',
  'authenticator',
  'cli_login_postgres',
  'dashboard_user',
  'postgres',
  'service_role',
  'supabase_admin',
  'supabase_auth_admin',
  'supabase_etl_admin',
  'supabase_functions_admin',
  'supabase_privileged_role',
  'supabase_read_only_user',
  'supabase_realtime_admin',
  'supabase_replication_admin',
  'supabase_storage_admin',
] as const;

function runDocker(args: string[], options?: { shielded?: boolean; input?: string }): Promise<string> {
  return runRestoreCommand('docker', args, options);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

export interface DrillOptions {
  configPath: string;
  ciphertextSha256: string;
  /**
   * The exact daily key to restore. Without it the drill takes the newest
   * daily backup, which anyone who can write to the bucket can supply.
   */
  pinnedKey?: string;
  /** The exact size, in bytes, the restored backup must be listed and served with. */
  pinnedBytes?: number;
  counts: { sourceDocuments: number; sourceEntries: number; shifts: number; importRuns: number };
  signal: AbortSignal;
  /** Told the drill's private folder once it exists, and `undefined` once it is gone, so a forced exit can remove it. */
  onFolder?: (folder: string | undefined) => void;
  /** Told the sacrificial container name once it exists, and `undefined` once it is gone, so a forced exit can destroy it. */
  onServerContainer?: (container: string | undefined) => void;
  warn?: (line: string) => void;
}

export interface DrillDependencies {
  readConfig: (path: string) => Promise<BackupConfig>;
  storage: (b2: BackupConfig['b2']) => {
    list(prefix: string): Promise<B2Object[]>;
    downloadToFile(object: B2Object, destinationPath: string, options: { maxBytes: number }): Promise<{ bytes: number; sha256: string }>;
  };
  verifyCiphertextSha256: typeof verifyCiphertextSha256;
  decryptBackup: typeof decryptBackup;
  verifyIsolatedRestore: typeof verifyIsolatedRestore;
  removeStaleRestoreFolders: (workingDirectory: string) => Promise<number>;
  migrationVersions: () => Promise<string[]>;
  runDocker: DrillCommandRunner;
  sleep?: (ms: number) => Promise<void>;
  repositoryRoot?: string;
}

async function repositoryMigrationVersions(): Promise<string[]> {
  const files = await readdir(resolve('supabase/migrations'));
  return files.flatMap((file) => file.match(/^(\d{12})_.*\.sql$/)?.[1] ?? []).sort();
}

export const drillDependencies: DrillDependencies = {
  readConfig: readBackupConfig,
  storage: (b2) => new B2Client(b2),
  verifyCiphertextSha256,
  decryptBackup,
  verifyIsolatedRestore,
  removeStaleRestoreFolders: (workingDirectory) => removeStaleFolders(workingDirectory, '.restore-'),
  migrationVersions: repositoryMigrationVersions,
  runDocker,
  sleep: defaultSleep,
};

/** Refuses any host port publication on the sacrificial restore database container. */
export function assertUnpublishedServerPorts(serializedPorts: string): void {
  let value: unknown;
  try {
    value = JSON.parse(serializedPorts);
  } catch {
    throw new RestoreVerificationError('sacrificial database network bindings could not be verified');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RestoreVerificationError('sacrificial database network bindings could not be verified');
  }
  for (const bindings of Object.values(value as Record<string, unknown>)) {
    if (bindings === null) continue;
    if (!Array.isArray(bindings) || bindings.length > 0) {
      throw new RestoreVerificationError('sacrificial database must not publish host ports');
    }
  }
}

/** Verifies the sacrificial database container has no external or project network interfaces. */
export function assertIsolatedServerNetwork(serializedMode: string): void {
  let mode: unknown;
  try {
    mode = JSON.parse(serializedMode);
  } catch {
    throw new RestoreVerificationError('sacrificial database network mode could not be verified');
  }
  if (mode !== 'none') {
    throw new RestoreVerificationError('sacrificial database must use the none network mode');
  }
}

/**
 * Selects the pinned stock PostgreSQL image used for the sacrificial server.
 * The Supabase Postgres image's entrypoint runs `migrate.sh` as `supabase_admin`
 * on an empty data directory and fails before serving TCP when initialized with
 * an ephemeral operator role, so configurations pinned to the Supabase image
 * for client commands run the sacrificial server on `PINNED_POSTGRES_IMAGE`.
 */
export function sacrificialServerImage(configuredImage: string): string {
  const validated = requirePinnedPostgresImage(configuredImage);
  return /^postgres:17\.6-alpine@sha256:[a-f0-9]{64}$/.test(validated) ? validated : PINNED_POSTGRES_IMAGE;
}

export function bootstrapRolesSql(): string {
  const statements = SUPABASE_COMPAT_ROLES.map((role) => (
    `if not exists (select 1 from pg_catalog.pg_roles where rolname = '${role}') then create role ${role} nologin; end if;`
  ));
  return `do $$\nbegin\n  ${statements.join('\n  ')}\nend;\n$$;\n`;
}

type DrillPin = Pick<DrillOptions, 'ciphertextSha256' | 'pinnedKey' | 'pinnedBytes'>;

/**
 * Which backup the drill may restore: `TIPLEDGER_RESTORE_DRILL_SHA256`, used
 * when no hash was given on the command line, and the optional
 * `TIPLEDGER_RESTORE_DRILL_KEY` and `TIPLEDGER_RESTORE_DRILL_BYTES`. An empty
 * value counts as unset, as an unset workflow input arrives.
 */
export function drillPin(env: Record<string, string | undefined>, ciphertextSha256?: string): DrillPin {
  const sha256 = ciphertextSha256 || env.TIPLEDGER_RESTORE_DRILL_SHA256;
  if (!sha256) throw new RestoreVerificationError('--ciphertext-sha256 or TIPLEDGER_RESTORE_DRILL_SHA256 is required');
  const bytes = env.TIPLEDGER_RESTORE_DRILL_BYTES;
  if (bytes && !/^[1-9]\d{0,15}$/.test(bytes)) throw new RestoreVerificationError('TIPLEDGER_RESTORE_DRILL_BYTES must be a positive whole number of bytes');
  return {
    ciphertextSha256: sha256,
    pinnedKey: env.TIPLEDGER_RESTORE_DRILL_KEY || undefined,
    pinnedBytes: bytes ? Number(bytes) : undefined,
  };
}

/**
 * The one listed object the drill may download: the pinned key when there is
 * one, else the newest canonical daily backup. Anything else under the prefix
 * is ignored. Its listed size must fit the cap and match the pinned size.
 */
export function selectDrillBackup(objects: B2Object[], environment: BackupConfig['environment'], pin: Omit<DrillPin, 'ciphertextSha256'>): B2Object {
  const daily = objects.filter((object) => dailyKeyTime(object.fileName, environment) !== undefined);
  let chosen: B2Object | undefined;
  if (pin.pinnedKey !== undefined) {
    if (dailyKeyTime(pin.pinnedKey, environment) === undefined) throw new RestoreVerificationError('pinned backup key is not a daily backup key');
    const matches = daily.filter((object) => object.fileName === pin.pinnedKey);
    if (matches.length !== 1) throw new RestoreVerificationError('pinned backup was not found exactly once');
    chosen = matches[0];
  } else {
    chosen = daily.sort((left, right) => right.uploadTimestamp - left.uploadTimestamp)[0];
    if (!chosen) throw new Error('no encrypted daily backup exists');
  }
  if (!Number.isSafeInteger(chosen.contentLength) || chosen.contentLength > MAX_CIPHERTEXT_BYTES) {
    throw new RestoreVerificationError('encrypted backup is listed as larger than the size limit');
  }
  if (pin.pinnedBytes !== undefined && chosen.contentLength !== pin.pinnedBytes) {
    throw new RestoreVerificationError('encrypted backup size does not match the approved backup record');
  }
  return chosen;
}

/**
 * Streams the pinned daily backup, or else the newest, into a private folder
 * under the size limit, checks its size and hash against the trusted record,
 * decrypts it there, starts a fresh `--network=none` sacrificial PostgreSQL
 * server with ephemeral tmpfs storage, and verifies an isolated restore inside
 * that sacrificial server before destroying its container, volumes, and folder.
 */
export async function runRestoreDrill(options: DrillOptions, dependencies: DrillDependencies = drillDependencies): Promise<RestoreCounts> {
  if (!/^[a-f0-9]{64}$/i.test(options.ciphertextSha256)) {
    throw new RestoreVerificationError('expected ciphertext SHA-256 must contain 64 hexadecimal characters');
  }
  const config = await dependencies.readConfig(options.configPath);
  const workingDirectory = requirePrivateWorkingDirectory(config.workingDirectory, dependencies.repositoryRoot);
  await mkdir(workingDirectory, { recursive: true, mode: 0o700 });
  // Checked again now that every part of the path exists.
  requireOwnedPrivateDirectory(workingDirectory, 'workingDirectory');
  const stale = await dependencies.removeStaleRestoreFolders(workingDirectory);
  if (stale > 0) options.warn?.(`Removed ${stale} restore folder(s) left by an earlier drill that was killed.`);
  const folder = await mkdtemp(join(workingDirectory, '.restore-'));
  options.onFolder?.(folder);
  requireOwnedPrivateDirectory(folder, 'restore folder');
  let sacrificialServer: string | undefined;
  const sleep = dependencies.sleep ?? defaultSleep;
  const stopIfInterrupted = (): void => {
    if (options.signal.aborted) throw new RestoreInterruptedError();
  };
  let verifiedCounts: RestoreCounts | undefined;
  let caughtError: unknown;
  let hasCaughtError = false;
  try {
    // Another drill's sweep keeps a folder whose owner is still running.
    await markFolderOwner(folder);
    stopIfInterrupted();
    const storage = dependencies.storage(config.b2);
    const objects = await storage.list(`${config.environment}/daily/`);
    stopIfInterrupted();
    // Chosen and size-checked from the listing alone, before any body byte is read.
    const backup = selectDrillBackup(objects, config.environment, options);
    const encryptedPath = join(folder, 'database.dump.tlbk');
    const archivePath = join(folder, 'database.dump');
    const downloaded = await storage.downloadToFile(backup, encryptedPath, { maxBytes: MAX_CIPHERTEXT_BYTES });
    stopIfInterrupted();
    if (downloaded.bytes !== backup.contentLength || (options.pinnedBytes !== undefined && downloaded.bytes !== options.pinnedBytes)) {
      throw new RestoreVerificationError('encrypted backup size does not match the approved backup record');
    }
    // The hash taken while streaming; the file is hashed again below.
    if (downloaded.sha256 !== options.ciphertextSha256.toLowerCase()) {
      throw new RestoreVerificationError('encrypted backup ciphertext SHA-256 does not match the approved backup record');
    }
    await dependencies.verifyCiphertextSha256(encryptedPath, options.ciphertextSha256);
    stopIfInterrupted();
    await dependencies.decryptBackup(encryptedPath, archivePath, config.encryptionKey);
    // The restore hashes the archive again before each pg_restore and stops if it differs.
    const archiveSha256 = await sha256File(archivePath);
    stopIfInterrupted();

    // Start a fresh, network-isolated sacrificial PostgreSQL server container
    // instead of reusing any long-lived local Supabase database server.
    const serverContainer = `${SACRIFICIAL_SERVER_PREFIX}${randomBytes(8).toString('hex')}`;
    const role = `tipledger_restore_operator_${randomBytes(8).toString('hex')}`;
    const temporaryPassword = randomBytes(32).toString('base64url');
    if (!SACRIFICIAL_SERVER_PATTERN.test(serverContainer)
      || !/^tipledger_restore_operator_[a-f0-9]{16}$/.test(role)
      || !/^[A-Za-z0-9_-]{43}$/.test(temporaryPassword)) {
      throw new RestoreVerificationError('temporary restore credential generation failed');
    }
    const dockerImage = requirePinnedPostgresImage(config.dockerImage);
    const serverImage = sacrificialServerImage(dockerImage);
    const serverPasswordPath = join(folder, '.server.password');
    await writeFile(serverPasswordPath, `${temporaryPassword}\n`, { mode: 0o600, flag: 'wx' });

    // Set before starting the container so a partial start is still destroyed.
    sacrificialServer = serverContainer;
    options.onServerContainer?.(serverContainer);
    await dependencies.runDocker([
      'run', '--detach', '--pull=never',
      '--name', serverContainer,
      '--network=none',
      '--cap-drop=ALL',
      '--cap-add=CHOWN', '--cap-add=DAC_OVERRIDE', '--cap-add=FOWNER', '--cap-add=SETGID', '--cap-add=SETUID',
      '--security-opt=no-new-privileges',
      '--read-only',
      '--tmpfs', '/var/lib/postgresql/data:rw,noexec,nosuid,nodev,size=512m',
      '--tmpfs', '/var/run/postgresql:rw,noexec,nosuid,nodev,size=64m',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=128m',
      '-e', `POSTGRES_USER=${role}`,
      '-e', 'POSTGRES_PASSWORD_FILE=/run/secrets/pgpassword',
      '-e', 'POSTGRES_DB=postgres',
      ...bindMount(serverPasswordPath, '/run/secrets/pgpassword', 'readonly'),
      serverImage,
      '-c', 'listen_addresses=127.0.0.1',
    ]);
    stopIfInterrupted();

    const publishedPorts = await dependencies.runDocker([
      'inspect', '--format={{json .NetworkSettings.Ports}}', serverContainer,
    ]);
    assertUnpublishedServerPorts(publishedPorts);
    stopIfInterrupted();
    const networkMode = await dependencies.runDocker([
      'inspect', '--format={{json .HostConfig.NetworkMode}}', serverContainer,
    ]);
    assertIsolatedServerNetwork(networkMode);
    stopIfInterrupted();

    let serverReady = false;
    for (let attempt = 0; attempt < SERVER_READY_ATTEMPTS; attempt += 1) {
      stopIfInterrupted();
      try {
        await dependencies.runDocker([
          'run', '--rm', '--pull=never', '--cap-drop=ALL', '--security-opt=no-new-privileges',
          `--network=container:${serverContainer}`,
          dockerImage,
          'pg_isready', '--host=127.0.0.1', '--port=5432', `--username=${role}`, '--dbname=postgres', '--quiet',
        ]);
        serverReady = true;
        break;
      } catch {
        if (options.signal.aborted) throw new RestoreInterruptedError();
        if (attempt + 1 < SERVER_READY_ATTEMPTS) {
          await sleep(SERVER_READY_DELAY_MS);
        }
      }
    }
    if (!serverReady) {
      throw new RestoreVerificationError('sacrificial database server did not become ready in time');
    }
    stopIfInterrupted();

    // Bootstrap non-login compatibility roles so archive ACLs restore cleanly
    // inside the sacrificial server. The password file is mounted only for this
    // bootstrap call and removed immediately afterward.
    const pgpassPath = join(folder, '.drill.pgpass');
    await writeFile(pgpassPath, `127.0.0.1:5432:*:${role}:${temporaryPassword}\n`, { mode: 0o600, flag: 'wx' });
    try {
      await dependencies.runDocker([
        'run', '--rm', '--interactive', '--pull=never', '--cap-drop=ALL', '--security-opt=no-new-privileges',
        `--network=container:${serverContainer}`,
        '-e', 'PGPASSFILE=/run/secrets/pgpass',
        ...bindMount(pgpassPath, '/run/secrets/pgpass', 'readonly'),
        dockerImage,
        'psql', '--host=127.0.0.1', '--port=5432', `--username=${role}`,
        '--dbname=postgres', '--no-password', '--no-psqlrc', '--quiet', '--set=ON_ERROR_STOP=1',
      ], { input: bootstrapRolesSql() });
    } finally {
      await rm(pgpassPath, { force: true });
      await rm(serverPasswordPath, { force: true });
    }
    stopIfInterrupted();

    verifiedCounts = await dependencies.verifyIsolatedRestore({
      archivePath,
      archiveSha256,
      // The random part keeps two drills from sharing one database name.
      databaseName: `tipledger_restore_${Date.now()}_${randomBytes(4).toString('hex')}`,
      target: {
        host: '127.0.0.1',
        port: 5432,
        user: role,
        password: temporaryPassword,
        dockerImage: config.dockerImage,
        networkContainer: serverContainer,
        archiveOwner: 'postgres',
      },
      expected: {
        ...options.counts,
        migrationVersions: await dependencies.migrationVersions(),
        unprotectedPublicTables: 0,
        exposedPublicFunctions: 0,
        schemaAccessViolations: 0,
      },
      signal: options.signal,
      warn: options.warn,
    });
  } catch (error) {
    hasCaughtError = true;
    caughtError = error;
  } finally {
    let containerRemoved = true;
    try {
      if (sacrificialServer) {
        containerRemoved = await dependencies.runDocker(
          ['rm', '--force', '--volumes', sacrificialServer],
          { shielded: true },
        ).then(() => true, () => false);
        if (containerRemoved) options.onServerContainer?.(undefined);
      }
    } finally {
      await rm(folder, { recursive: true, force: true });
      options.onFolder?.(undefined);
    }
    if (!containerRemoved) {
      if (hasCaughtError) {
        options.warn?.(`The ${UNREMOVED_SERVER}.`);
      } else {
        hasCaughtError = true;
        caughtError = new RestoreVerificationError(`the restore verified, but the ${UNREMOVED_SERVER}`);
      }
    }
  }
  if (hasCaughtError) throw caughtError;
  return verifiedCounts as RestoreCounts;
}

/** 130 for an interrupted drill, as for a shell interrupt; 1 for a drill that failed. */
export function drillExitCode(error: unknown): number {
  return error instanceof RestoreInterruptedError ? 130 : 1;
}

/**
 * How soon after the first interrupt another signal counts as the same one.
 * One Ctrl-C or hangup often arrives more than once: from the terminal, and
 * again from npm, tsx or the shell passing it on.
 */
export const REPEATED_SIGNAL_MS = 1000;

/**
 * The first SIGINT, SIGTERM or SIGHUP (the terminal closing) stops the drill
 * once its current step ends, so it can still clean up. Another one, after
 * REPEATED_SIGNAL_MS, leaves at once.
 */
export function watchInterrupts(
  target: { on(event: 'SIGINT' | 'SIGTERM' | 'SIGHUP', listener: () => void): unknown },
  controller: AbortController,
  handlers: { stopping(): void; forced(): void },
  now: () => number = Date.now,
): void {
  let first: number | undefined;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    target.on(signal, () => {
      if (first === undefined) {
        first = now();
        controller.abort();
        handlers.stopping();
        return;
      }
      if (now() - first >= REPEATED_SIGNAL_MS) handlers.forced();
    });
  }
}
