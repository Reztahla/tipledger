import { execFile } from 'node:child_process';
import { chmod, open, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { requirePinnedPostgresImage } from './config';
import { bindMount } from './mounts';

export type CommandRunner = (command: string, args: string[]) => Promise<void>;

export type PostgresDumpFailureCode =
  | 'authentication'
  | 'connection'
  | 'database-permission'
  | 'filesystem-permission'
  | 'pooler-routing'
  | 'pooler-circuit-breaker'
  | 'tls-verification'
  | 'version-mismatch'
  | 'container'
  | 'unknown';

export class PostgresDumpError extends Error {
  readonly code: PostgresDumpFailureCode;

  constructor(code: PostgresDumpFailureCode) {
    super(`pg_dump failed (${code})`);
    this.name = 'PostgresDumpError';
    this.code = code;
  }
}

const run: CommandRunner = async (command, args) => {
  await promisify(execFile)(command, args, { maxBuffer: 1024 * 1024 });
};

const ROOT_CERT_TARGET = '/run/secrets/pg-root.crt';

function pgpass(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
}

function dockerUser(): string {
  if (typeof process.getuid !== 'function' || typeof process.getgid !== 'function') {
    throw new Error('Docker backup requires a POSIX user and group');
  }
  return `${process.getuid()}:${process.getgid()}`;
}

function commandErrorText(error: unknown): string {
  if (!error || typeof error !== 'object' || !('stderr' in error)) return '';
  const stderr = (error as { stderr?: unknown }).stderr;
  if (typeof stderr === 'string') return stderr.toLowerCase();
  return Buffer.isBuffer(stderr) ? stderr.toString('utf8').toLowerCase() : '';
}

export function classifyPostgresDumpFailure(error: unknown): PostgresDumpFailureCode {
  const text = commandErrorText(error);
  if (/password authentication failed|no password supplied|authentication failed/.test(text)) return 'authentication';
  if (/tenant or user not found|invalid tenant/.test(text)) return 'pooler-routing';
  if (/circuit breaker/.test(text)) return 'pooler-circuit-breaker';
  if (/certificate verify failed|server certificate for|root certificate file|ssl error|does not support ssl|sslmode value/.test(text)) return 'tls-verification';
  if (/could not translate host name|could not connect|connection (?:refused|timed out)|network is unreachable|no route to host|server closed the connection|timeout expired|temporary failure in name resolution/.test(text)) return 'connection';
  if (/permission denied/.test(text) && /\/backup\/|\/run\/secrets\/pgpass|output file|password file/.test(text)) return 'filesystem-permission';
  if (/permission denied|must be (?:owner|superuser)|insufficient privilege/.test(text)) return 'database-permission';
  if (/server version:.*pg_dump version:/s.test(text)) return 'version-mismatch';
  if (/docker:|docker daemon|unable to find image/.test(text)) return 'container';
  return 'unknown';
}

export async function createPostgresDump(
  database: { host: string; port: number; user: string; name: string; password: string; sslRootCertPath: string },
  dockerImage: string,
  destinationPath: string,
  runner: CommandRunner = run,
): Promise<void> {
  const outputDirectory = dirname(destinationPath);
  const outputName = basename(destinationPath);
  const pinnedDockerImage = requirePinnedPostgresImage(dockerImage);
  const pgpassPath = join(outputDirectory, '.pgpass');
  const line = [database.host, String(database.port), database.name, database.user, database.password]
    .map(pgpass)
    .join(':');
  await writeFile(pgpassPath, `${line}\n`, { mode: 0o600, flag: 'wx' });
  try {
    try {
      await runner('docker', [
        'run', '--rm', '--pull=never', '--cap-drop=ALL', '--security-opt=no-new-privileges',
        '--user', dockerUser(),
        '-e', 'PGPASSFILE=/run/secrets/pgpass',
        // The server must present a certificate for this host name that chains
        // to the mounted CA. There is no weaker mode to fall back to.
        '-e', 'PGSSLMODE=verify-full',
        '-e', `PGSSLROOTCERT=${ROOT_CERT_TARGET}`,
        ...bindMount(pgpassPath, '/run/secrets/pgpass', 'readonly'),
        ...bindMount(database.sslRootCertPath, ROOT_CERT_TARGET, 'readonly'),
        ...bindMount(outputDirectory, '/backup', 'writable'),
        pinnedDockerImage,
        'pg_dump',
        `--host=${database.host}`,
        `--port=${database.port}`,
        `--username=${database.user}`,
        `--dbname=${database.name}`,
        '--format=custom',
        '--compress=6',
        '--no-owner',
        // Grants and revokes stay in the archive: without them a restore
        // leaves every function callable by any role (see backup-restore.md).
        '--schema=public',
        '--schema=auth',
        '--schema=supabase_migrations',
        `--file=/backup/${outputName}`,
      ]);
    } catch (error) {
      throw new PostgresDumpError(classifyPostgresDumpFailure(error));
    }
    const file = await open(destinationPath, 'r');
    const header = Buffer.alloc(5);
    try {
      await file.read(header, 0, header.length, 0);
    } finally {
      await file.close();
    }
    if (header.toString() !== 'PGDMP') throw new Error('pg_dump did not create a PostgreSQL custom archive');
    await chmod(destinationPath, 0o600);
  } finally {
    await rm(pgpassPath, { force: true });
  }
}
