import { X509Certificate } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, type Stats } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBackupKey } from './crypto';

/** A working directory the backup tools refuse. Its message holds no private details. */
export class UnsafeWorkingDirectoryError extends Error {}

/**
 * Resolves symlinks in the part of an absolute path that already exists. The
 * native resolver also returns the on-disk letter case, which matters on a
 * case-insensitive macOS volume.
 */
function realpathOfExisting(path: string): string {
  const missing: string[] = [];
  let existing = path;
  for (;;) {
    try {
      return join(realpathSync.native(existing), ...missing);
    } catch (error) {
      // Only a missing part is skipped. Any other error, such as EACCES,
      // leaves the path unresolved, and the caller refuses it.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(existing);
      if (parent === existing) return path;
      missing.unshift(basename(existing));
      existing = parent;
    }
  }
}

function inside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return fromRoot === '' || !(fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot));
}

/** Whether the path or a folder above it holds a `.git` folder, or the `.git` file of a worktree. */
function insideGitCheckout(path: string): boolean {
  for (let directory = path; ; directory = dirname(directory)) {
    if (existsSync(join(directory, '.git'))) return true;
    if (dirname(directory) === directory) return false;
  }
}

/**
 * The restore drill decrypts production archives in the working directory, so
 * one inside any Git checkout could put them in Git. The checkout these tools
 * run from (`npm run` starts them in its root) counts even without `.git`.
 * Returns the resolved path that was checked, for the caller to use.
 */
export function requirePrivateWorkingDirectory(value: unknown, repositoryRoot = process.cwd()): string {
  const directory = string(value, 'workingDirectory');
  const unsafe = new UnsafeWorkingDirectoryError('workingDirectory must be an absolute path outside any Git checkout');
  if (!isAbsolute(directory)) throw unsafe;
  let resolved: string;
  let root: string;
  try {
    resolved = realpathOfExisting(directory);
    root = realpathOfExisting(repositoryRoot);
  } catch {
    throw new UnsafeWorkingDirectoryError('workingDirectory could not be resolved, so it cannot be shown to be outside any Git checkout');
  }
  if (inside(root, resolved) || insideGitCheckout(resolved)) throw unsafe;
  requireOwnedPrivateDirectory(resolved, 'workingDirectory');
  return resolved;
}

/**
 * Refuses a directory another local account could swap or write into. Every
 * part of the path that exists is read with lstat, so a symlink is refused,
 * not followed: pass a path whose symlinks are already resolved. The
 * directory itself must belong to the current user with no group or other
 * write bit. Each folder above it must belong to that user or to root, and
 * may be group- or world-writable only as a root-owned sticky folder, such as
 * `/tmp`, where only an entry's owner can replace it. Parts that don't exist
 * yet are skipped; check again after creating them.
 */
export function requireOwnedPrivateDirectory(directory: string, label: string): void {
  const unsafe = new UnsafeWorkingDirectoryError(
    `${label} must be a real directory owned by the current user, not writable by group or others, under folders only that user or root can change`,
  );
  const uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(directory)) throw unsafe;
  let leaf = true;
  for (let current = directory; ; current = dirname(current)) {
    let entry: Stats | undefined;
    try {
      entry = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw unsafe;
    }
    if (entry) {
      if (!entry.isDirectory()) throw unsafe;
      const sharedWrite = (entry.mode & 0o022) !== 0;
      if (leaf) {
        if (entry.uid !== uid || sharedWrite) throw unsafe;
      } else if ((entry.uid !== uid && entry.uid !== 0)
        || (sharedWrite && !(entry.uid === 0 && (entry.mode & 0o1000) !== 0))) {
        throw unsafe;
      }
      leaf = false;
    }
    if (dirname(current) === current) return;
  }
}

/**
 * The status file is replaced by renaming a temporary file beside it, so its
 * directory must be one no other account can write to or swap. Returns the
 * path with the directory's symlinked ancestors resolved, for the caller to
 * write to.
 */
export function requirePrivateStatusPath(value: unknown): string {
  const path = string(value, 'statusPath');
  const unsafe = new UnsafeWorkingDirectoryError('statusPath must be an absolute path in a real directory, not a symlink');
  if (!isAbsolute(path)) throw unsafe;
  const directory = dirname(path);
  try {
    if (lstatSync(directory).isSymbolicLink()) throw unsafe;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw unsafe;
  }
  let resolved: string;
  try {
    resolved = realpathOfExisting(directory);
  } catch {
    throw unsafe;
  }
  requireOwnedPrivateDirectory(resolved, 'statusPath directory');
  return join(resolved, basename(path));
}

export const PINNED_POSTGRES_IMAGE = 'postgres:17.6-alpine@sha256:ef257d85f76e48da1c64832459b59fcaba1a4dac97bf5d7450c77753542eee94';

export function requirePinnedPostgresImage(value: unknown): string {
  const image = string(value, 'dockerImage');
  if (!/^(?:postgres:17\.6-alpine|public\.ecr\.aws\/supabase\/postgres:17\.6\.1\.167)@sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error('dockerImage must use an immutable PostgreSQL image digest');
  }
  return image;
}

/** The public Supabase Root 2021 CA, which signs the production database's server certificate. */
export const BUNDLED_DATABASE_ROOT_CERT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'certs', 'supabase-prod-ca-2021.crt');

/**
 * pg_dump checks the server certificate against this name (`verify-full`), so
 * it must be a DNS hostname: an IP address can't match the certificate.
 */
export function requireVerifiableDatabaseHost(value: unknown): string {
  const host = string(value, 'database.host');
  const labels = host.split('.');
  if (isIP(host) !== 0
    || host.length > 253
    || labels.length < 2
    || !labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
    || /^\d+$/.test(labels[labels.length - 1])) {
    throw new Error('database.host must be a DNS hostname, not an IP address, so its TLS certificate can be verified');
  }
  return host;
}

/** Refuses a CA file that is missing, unreadable, or anything but current PEM CA certificates. */
export async function requireDatabaseRootCert(value: unknown): Promise<string> {
  const path = string(value, 'database.sslRootCertPath');
  const invalid = new Error('database.sslRootCertPath must be an absolute path to a readable PEM CA certificate file');
  if (!isAbsolute(path)) throw invalid;
  try {
    if (!(await stat(path)).isFile()) throw invalid;
    const pem = await readFile(path, 'utf8');
    const block = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g;
    const certificates = pem.match(block);
    if (!certificates || pem.replace(block, '').trim() !== '') throw invalid;
    for (const certificate of certificates) {
      const parsed = new X509Certificate(certificate);
      if (!parsed.ca || Date.parse(parsed.validFrom) > Date.now() || Date.parse(parsed.validTo) < Date.now()) throw invalid;
    }
  } catch {
    throw invalid;
  }
  return path;
}

export interface BackupConfig {
  environment: 'production' | 'staging';
  /** `sslRootCertPath` is the CA file pg_dump verifies the server certificate against. */
  database: { host: string; port: number; user: string; name: string; password: string; sslRootCertPath: string };
  b2: { keyId: string; applicationKey: string; bucketName: string };
  encryptionKeyPath: string;
  encryptionKey: Buffer;
  /** As written. `backup:run` and the restore drill check it with requirePrivateWorkingDirectory before using it. */
  workingDirectory: string;
  /** As written, after requirePrivateStatusPath accepted it. The runner checks it again at each write. */
  statusPath: string;
  dockerImage: string;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} must be a non-empty string`);
  return value;
}

async function assertPrivateFile(path: string): Promise<void> {
  const value = await stat(path);
  if (!value.isFile() || (value.mode & 0o077) !== 0) throw new Error(`${path} must be a private 0600 file`);
}

export interface ReadBackupConfigOverrides {
  /** Overrides `database.sslRootCertPath` before validation (used by immutable LaunchAgent snapshots). */
  sslRootCertPath?: string;
  /**
   * When set alongside `sslRootCertPath`, applies the snapshot CA substitution only
   * while `config.json` still names this original path; if the operator rotates
   * `database.sslRootCertPath` to a different external CA later, the rotated CA is
   * validated and used instead (and rejected if it points inside any Git checkout).
   */
  sslRootCertFor?: string;
}

export async function readBackupConfig(path: string, overrides: ReadBackupConfigOverrides = {}): Promise<BackupConfig> {
  await assertPrivateFile(path);
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  const value = object(raw, 'backup config');
  if (value.environment !== 'production' && value.environment !== 'staging') throw new Error('environment must be production or staging');
  const database = object(value.database, 'database');
  const b2 = object(value.b2, 'b2');
  if (!Number.isSafeInteger(database.port) || (database.port as number) < 1 || (database.port as number) > 65535) {
    throw new Error('database.port must be an integer TCP port');
  }
  const statusPath = string(value.statusPath, 'statusPath');
  requirePrivateStatusPath(statusPath);
  const encryptionKeyPath = string(value.encryptionKeyPath, 'encryptionKeyPath');
  await assertPrivateFile(encryptionKeyPath);
  const encryptionKey = parseBackupKey((await readFile(encryptionKeyPath, 'utf8')).trim());
  const configuredCert = database.sslRootCertPath;
  const useSnapshotCert = overrides.sslRootCertPath !== undefined && (
    overrides.sslRootCertFor === undefined
    || (typeof configuredCert === 'string' && configuredCert === overrides.sslRootCertFor)
  );
  const effectiveCert = await requireDatabaseRootCert(useSnapshotCert ? overrides.sslRootCertPath : configuredCert);
  if (!useSnapshotCert && overrides.sslRootCertFor !== undefined && insideGitCheckout(realpathSync.native(effectiveCert))) {
    throw new UnsafeWorkingDirectoryError('database.sslRootCertPath must be outside any Git checkout');
  }
  return {
    environment: value.environment,
    database: {
      host: requireVerifiableDatabaseHost(database.host),
      port: database.port as number,
      user: string(database.user, 'database.user'),
      name: string(database.name, 'database.name'),
      password: string(database.password, 'database.password'),
      sslRootCertPath: effectiveCert,
    },
    b2: {
      keyId: string(b2.keyId, 'b2.keyId'),
      applicationKey: string(b2.applicationKey, 'b2.applicationKey'),
      bucketName: string(b2.bucketName, 'b2.bucketName'),
    },
    encryptionKeyPath,
    encryptionKey,
    workingDirectory: string(value.workingDirectory, 'workingDirectory'),
    statusPath,
    dockerImage: requirePinnedPostgresImage(value.dockerImage),
  };
}
