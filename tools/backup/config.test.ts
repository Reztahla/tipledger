import * as fs from 'node:fs';
import { realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import {
  BUNDLED_DATABASE_ROOT_CERT_PATH, readBackupConfig, requireDatabaseRootCert, requireOwnedPrivateDirectory, requirePinnedPostgresImage, requirePrivateStatusPath,
  requirePrivateWorkingDirectory, requireVerifiableDatabaseHost, UnsafeWorkingDirectoryError,
} from './config';

describe('private backup configuration', () => {
  it('accepts the digest-pinned local Supabase PostgreSQL 17.6 image', () => {
    const image = `public.ecr.aws/supabase/postgres:17.6.1.167@sha256:${'a'.repeat(64)}`;
    expect(requirePinnedPostgresImage(image)).toBe(image);
  });

  it('accepts private files and loads the encryption key separately from storage credentials', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-config-'));
    const keyPath = join(root, 'encryption-key.hex');
    const configPath = join(root, 'config.json');
    await writeFile(keyPath, randomBytes(32).toString('hex'), { mode: 0o600 });
    await writeFile(configPath, JSON.stringify({
      environment: 'production',
      database: { host: 'db.example.test', port: 5432, user: 'postgres', name: 'postgres', password: 'private-password', sslRootCertPath: BUNDLED_DATABASE_ROOT_CERT_PATH },
      b2: { keyId: 'key-id', applicationKey: 'application-key', bucketName: 'tipledger-private-backups' },
      encryptionKeyPath: keyPath,
      workingDirectory: join(root, 'work'),
      statusPath: join(root, 'status.json'),
      dockerImage: `postgres:17.6-alpine@sha256:${'a'.repeat(64)}`,
    }), { mode: 0o600 });

    const config = await readBackupConfig(configPath);
    expect(config.encryptionKey).toHaveLength(32);
    expect(config.b2.applicationKey).toBe('application-key');
    expect(config.database.sslRootCertPath).toBe(BUNDLED_DATABASE_ROOT_CERT_PATH);
  });

  async function configWithDatabase(database: Record<string, unknown>): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-config-tls-'));
    const keyPath = join(root, 'encryption-key.hex');
    const configPath = join(root, 'config.json');
    await writeFile(keyPath, randomBytes(32).toString('hex'), { mode: 0o600 });
    await writeFile(configPath, JSON.stringify({
      environment: 'production',
      database: { host: 'db.example.test', port: 5432, user: 'postgres', name: 'postgres', password: 'private-password', sslRootCertPath: BUNDLED_DATABASE_ROOT_CERT_PATH, ...database },
      b2: { keyId: 'key-id', applicationKey: 'application-key', bucketName: 'tipledger-private-backups' },
      encryptionKeyPath: keyPath,
      workingDirectory: join(root, 'work'),
      statusPath: join(root, 'status.json'),
      dockerImage: `postgres:17.6-alpine@sha256:${'a'.repeat(64)}`,
    }), { mode: 0o600 });
    return configPath;
  }

  it('refuses a configuration without a database root CA', async () => {
    await expect(readBackupConfig(await configWithDatabase({ sslRootCertPath: undefined }))).rejects.toThrow('database.sslRootCertPath');
    await expect(readBackupConfig(await configWithDatabase({ sslRootCertPath: '' }))).rejects.toThrow('database.sslRootCertPath');
  });

  it('refuses a root CA that is missing, unreadable as a file, relative or not PEM certificates', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-config-ca-'));
    const pem = await readFile(BUNDLED_DATABASE_ROOT_CERT_PATH, 'utf8');
    const notPem = join(root, 'not-pem.crt');
    const corrupt = join(root, 'corrupt.crt');
    const trailing = join(root, 'trailing.crt');
    const empty = join(root, 'empty.crt');
    await writeFile(notPem, 'not a certificate\n');
    await writeFile(corrupt, '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n');
    await writeFile(trailing, `${pem}unexpected trailing text\n`);
    await writeFile(empty, '');

    for (const path of [join(root, 'missing.crt'), root, notPem, corrupt, trailing, empty, 'tools/backup/certs/supabase-prod-ca-2021.crt']) {
      await expect(requireDatabaseRootCert(path)).rejects.toThrow('readable PEM CA certificate file');
    }
    await expect(readBackupConfig(await configWithDatabase({ sslRootCertPath: notPem }))).rejects.toThrow('readable PEM CA certificate file');
    await expect(requireDatabaseRootCert(BUNDLED_DATABASE_ROOT_CERT_PATH)).resolves.toBe(BUNDLED_DATABASE_ROOT_CERT_PATH);
  });

  it('refuses a database host whose certificate cannot be verified by name', async () => {
    for (const host of ['192.0.2.10', '2001:db8::1', '[2001:db8::1]', '::1', 'localhost', 'db_example.test', '-db.example.test', 'db..example.test', 'db.example.test.', 'db.example.test:5432', 'db.example.test/postgres', '192.0.2', `${'a'.repeat(64)}.example.test`, '']) {
      expect(() => requireVerifiableDatabaseHost(host)).toThrow();
    }
    expect(requireVerifiableDatabaseHost('db.example.test')).toBe('db.example.test');
    expect(requireVerifiableDatabaseHost('aws-0-region-1.pooler.example.test')).toBe('aws-0-region-1.pooler.example.test');
    await expect(readBackupConfig(await configWithDatabase({ host: '192.0.2.10' }))).rejects.toThrow('database.host must be a DNS hostname');
  });

  describe('hosted configuration from the environment', () => {
    const ENVIRONMENT = {
      TIPLEDGER_BACKUP_DB_HOST: 'db.example.test',
      TIPLEDGER_BACKUP_DB_PORT: '5432',
      TIPLEDGER_BACKUP_DB_USER: 'postgres',
      TIPLEDGER_BACKUP_DB_NAME: 'postgres',
      TIPLEDGER_BACKUP_DB_PASSWORD: 'synthetic-password',
      TIPLEDGER_BACKUP_KEY_HEX: 'ab'.repeat(32),
      TIPLEDGER_B2_KEY_ID: 'key-id',
      TIPLEDGER_B2_APPLICATION_KEY: 'application-key',
      TIPLEDGER_B2_BUCKET_NAME: 'tipledger-private-backups',
    };

    async function materialize(extra: Record<string, string>): Promise<{ directory: string; failed: boolean }> {
      const directory = join(await mkdtemp(join(tmpdir(), 'tipledger-backup-config-env-')), 'private');
      const failed = await promisify(execFile)('node_modules/.bin/tsx', ['tools/backup/config-from-env.ts', '--directory', directory], {
        env: { PATH: process.env.PATH, ...ENVIRONMENT, ...extra },
      }).then(() => false, () => true);
      return { directory, failed };
    }

    it('defaults to the bundled root CA and accepts an override', async () => {
      const bundled = await materialize({});
      expect(bundled.failed).toBe(false);
      await expect(readBackupConfig(join(bundled.directory, 'config.json')))
        .resolves.toMatchObject({ database: { host: 'db.example.test', sslRootCertPath: BUNDLED_DATABASE_ROOT_CERT_PATH } });

      const copy = join(await mkdtemp(join(tmpdir(), 'tipledger-backup-config-ca-copy-')), 'root.crt');
      await writeFile(copy, await readFile(BUNDLED_DATABASE_ROOT_CERT_PATH));
      const overridden = await materialize({ TIPLEDGER_BACKUP_DB_CA_CERT_PATH: copy });
      expect(overridden.failed).toBe(false);
      await expect(readBackupConfig(join(overridden.directory, 'config.json')))
        .resolves.toMatchObject({ database: { sslRootCertPath: copy } });
    }, 30_000);

    it('writes nothing for an IP host or an unusable root CA', async () => {
      const unusable: Record<string, string>[] = [
        { TIPLEDGER_BACKUP_DB_HOST: '192.0.2.10' },
        { TIPLEDGER_BACKUP_DB_CA_CERT_PATH: join(tmpdir(), 'tipledger-missing-root.crt') },
      ];
      for (const extra of unusable) {
        const { directory, failed } = await materialize(extra);
        expect(failed).toBe(true);
        expect(existsSync(directory)).toBe(false);
      }
    }, 30_000);
  });

  it('refuses a mutable PostgreSQL container tag', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-config-image-'));
    const keyPath = join(root, 'encryption-key.hex');
    const configPath = join(root, 'config.json');
    await writeFile(keyPath, randomBytes(32).toString('hex'), { mode: 0o600 });
    await writeFile(configPath, JSON.stringify({
      environment: 'production',
      database: { host: 'db.example.test', port: 5432, user: 'postgres', name: 'postgres', password: 'private-password', sslRootCertPath: BUNDLED_DATABASE_ROOT_CERT_PATH },
      b2: { keyId: 'key-id', applicationKey: 'application-key', bucketName: 'tipledger-private-backups' },
      encryptionKeyPath: keyPath,
      workingDirectory: join(root, 'work'),
      statusPath: join(root, 'status.json'),
      dockerImage: 'postgres:17.6-alpine',
    }), { mode: 0o600 });

    await expect(readBackupConfig(configPath)).rejects.toThrow('immutable PostgreSQL image digest');
  });

  it('reads the working directory as written, so commands that do not use it still work', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-config-work-'));
    const keyPath = join(root, 'encryption-key.hex');
    const configPath = join(root, 'config.json');
    await writeFile(keyPath, randomBytes(32).toString('hex'), { mode: 0o600 });
    await writeFile(configPath, JSON.stringify({
      environment: 'production',
      database: { host: 'db.example.test', port: 5432, user: 'postgres', name: 'postgres', password: 'private-password', sslRootCertPath: BUNDLED_DATABASE_ROOT_CERT_PATH },
      b2: { keyId: 'key-id', applicationKey: 'application-key', bucketName: 'tipledger-private-backups' },
      encryptionKeyPath: keyPath,
      workingDirectory: 'work',
      statusPath: join(root, 'status.json'),
      dockerImage: `postgres:17.6-alpine@sha256:${'a'.repeat(64)}`,
    }), { mode: 0o600 });

    await expect(readBackupConfig(configPath)).resolves.toMatchObject({ workingDirectory: 'work' });
    expect(() => requirePrivateWorkingDirectory('work')).toThrow(UnsafeWorkingDirectoryError);
  });

  it('refuses a working directory inside the repository checkout, even through a symlink', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-config-checkout-'));
    const checkout = join(root, 'checkout');
    await mkdir(checkout);
    await symlink(checkout, join(root, 'link'));

    for (const directory of [checkout, join(checkout, 'work'), join(root, 'link', 'work')]) {
      expect(() => requirePrivateWorkingDirectory(directory, checkout)).toThrow('absolute path outside any Git checkout');
    }
    expect(() => requirePrivateWorkingDirectory('work', checkout)).toThrow(UnsafeWorkingDirectoryError);
  });

  it('refuses a working directory inside any other Git checkout or worktree', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-config-clones-'));
    const checkout = join(root, 'checkout');
    const clone = join(root, 'other-clone');
    const worktree = join(root, 'worktree');
    await mkdir(checkout);
    await mkdir(join(clone, '.git'), { recursive: true });
    await mkdir(worktree);
    await writeFile(join(worktree, '.git'), 'gitdir: /elsewhere/.git/worktrees/worktree\n');

    for (const directory of [join(clone, 'work'), join(clone, 'nested', 'work'), join(worktree, 'work')]) {
      expect(() => requirePrivateWorkingDirectory(directory, checkout)).toThrow('absolute path outside any Git checkout');
    }
    expect(requirePrivateWorkingDirectory(join(root, 'private', 'work'), checkout)).toBe(join(realpathSync.native(root), 'private', 'work'));
  });

  it('refuses a working directory under a home folder that is itself a Git checkout', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-config-home-'));
    const home = join(root, 'home');
    const checkout = join(root, 'checkout');
    await mkdir(join(home, '.git'), { recursive: true });
    await mkdir(checkout);

    expect(() => requirePrivateWorkingDirectory(join(home, 'Library', 'Application Support', 'TipLedger', 'backups', 'work'), checkout))
      .toThrow('outside any Git checkout');
  });

  it('refuses a path that exists but cannot be resolved', () => {
    const native = vi.spyOn(fs.realpathSync, 'native').mockImplementation((() => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    }) as typeof fs.realpathSync.native);
    try {
      expect(() => requirePrivateWorkingDirectory('/private/backups/work', '/checkout')).toThrow(UnsafeWorkingDirectoryError);
      expect(() => requirePrivateWorkingDirectory('/private/backups/work', '/checkout')).toThrow('workingDirectory could not be resolved');
    } finally {
      native.mockRestore();
    }
  });

  it('compares letter case the way the volume does', () => {
    // A case-insensitive volume, as on macOS, where the native resolver returns the on-disk case.
    const native = vi.spyOn(fs.realpathSync, 'native').mockImplementation(
      ((path: fs.PathLike) => String(path).toLowerCase()) as typeof fs.realpathSync.native,
    );
    try {
      expect(() => requirePrivateWorkingDirectory('/Users/Owner/Code/TipLedger/work', '/users/owner/code/tipledger'))
        .toThrow(UnsafeWorkingDirectoryError);
      expect(native).toHaveBeenCalled();
    } finally {
      native.mockRestore();
    }
  });

  it('accepts an absolute working directory outside the checkout, even before it exists', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-config-outside-'));
    const checkout = join(root, 'checkout');
    await mkdir(checkout);

    const real = realpathSync.native(root);
    expect(requirePrivateWorkingDirectory(join(root, 'private', 'work'), checkout)).toBe(join(real, 'private', 'work'));
    expect(requirePrivateWorkingDirectory(join(root, 'checkout-sibling'), checkout)).toBe(join(real, 'checkout-sibling'));
  });

  it('refuses group-readable secret files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-config-mode-'));
    const configPath = join(root, 'config.json');
    await writeFile(configPath, '{}', { mode: 0o600 });
    await chmod(configPath, 0o644);
    await expect(readBackupConfig(configPath)).rejects.toThrow('0600');
  });

  it('accepts a private folder under the system temporary root, created or not yet', async () => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'tipledger-backup-owned-')));
    expect(() => requireOwnedPrivateDirectory(root, 'workingDirectory')).not.toThrow();
    expect(() => requireOwnedPrivateDirectory(join(root, 'not', 'made', 'yet'), 'workingDirectory')).not.toThrow();
    expect(requirePrivateWorkingDirectory(join(root, 'work'), join(root, 'checkout'))).toBe(join(root, 'work'));
    expect(requirePrivateStatusPath(join(root, 'status.json'))).toBe(join(root, 'status.json'));
    expect(requirePrivateStatusPath(join(root, 'later', 'status.json'))).toBe(join(root, 'later', 'status.json'));
  });

  it('refuses a folder that group or others can write, at the folder or above it', async () => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'tipledger-backup-shared-')));
    const inner = join(root, 'inner');
    await mkdir(inner, { mode: 0o700 });
    for (const mode of [0o720, 0o702, 0o777, 0o1777]) {
      await chmod(inner, mode);
      expect(() => requireOwnedPrivateDirectory(inner, 'workingDirectory'), mode.toString(8)).toThrow(UnsafeWorkingDirectoryError);
      expect(() => requirePrivateStatusPath(join(inner, 'status.json')), mode.toString(8)).toThrow(UnsafeWorkingDirectoryError);
    }
    await chmod(inner, 0o755);
    expect(() => requireOwnedPrivateDirectory(inner, 'workingDirectory')).not.toThrow();
    // A writable folder above lets someone else replace the private one. Sticky only counts on a root-owned folder.
    for (const mode of [0o770, 0o777, 0o1777]) {
      await chmod(root, mode);
      expect(() => requireOwnedPrivateDirectory(inner, 'workingDirectory'), mode.toString(8)).toThrow(UnsafeWorkingDirectoryError);
      expect(() => requirePrivateWorkingDirectory(join(inner, 'work'), join(root, 'checkout')), mode.toString(8)).toThrow(UnsafeWorkingDirectoryError);
    }
    await chmod(root, 0o700);
  });

  it('refuses a folder owned by another account, and the shared temporary root itself', () => {
    // Root owns these; the tests don't run as root.
    expect(process.getuid?.()).not.toBe(0);
    expect(() => requireOwnedPrivateDirectory('/', 'workingDirectory')).toThrow(UnsafeWorkingDirectoryError);
    expect(() => requireOwnedPrivateDirectory('/tmp', 'workingDirectory')).toThrow(UnsafeWorkingDirectoryError);
    expect(() => requirePrivateStatusPath('/tmp/status.json')).toThrow(UnsafeWorkingDirectoryError);
  });

  it('refuses a symlink or a file where a folder is expected, without following it', async () => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'tipledger-backup-links-')));
    const real = join(root, 'real');
    await mkdir(real, { mode: 0o700 });
    await symlink(real, join(root, 'link'));
    await writeFile(join(root, 'file'), '');
    expect(() => requireOwnedPrivateDirectory(join(root, 'link'), 'workingDirectory')).toThrow(UnsafeWorkingDirectoryError);
    expect(() => requireOwnedPrivateDirectory(join(root, 'link', 'work'), 'workingDirectory')).toThrow(UnsafeWorkingDirectoryError);
    expect(() => requireOwnedPrivateDirectory(join(root, 'file', 'work'), 'workingDirectory')).toThrow(UnsafeWorkingDirectoryError);
    expect(() => requireOwnedPrivateDirectory('relative', 'workingDirectory')).toThrow(UnsafeWorkingDirectoryError);
    // The working directory is resolved first, so the folder it really is gets checked.
    expect(requirePrivateWorkingDirectory(join(root, 'link', 'work'), join(root, 'checkout'))).toBe(join(real, 'work'));
    expect(() => requirePrivateStatusPath(join(root, 'link', 'status.json'))).toThrow('not a symlink');
    expect(() => requirePrivateStatusPath('status.json')).toThrow('absolute path');
    expect(requirePrivateStatusPath(join(real, 'status.json'))).toBe(join(real, 'status.json'));
  });

  it('refuses a configuration whose status path is relative or in a shared folder', async () => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'tipledger-backup-config-status-')));
    const keyPath = join(root, 'key.hex');
    const configPath = join(root, 'config.json');
    await writeFile(keyPath, randomBytes(32).toString('hex'), { mode: 0o600 });
    const write = (statusPath: string) => writeFile(configPath, JSON.stringify({
      environment: 'production',
      database: { host: 'db.example.test', port: 5432, user: 'backup', name: 'postgres', password: 'local-test-password', sslRootCertPath: BUNDLED_DATABASE_ROOT_CERT_PATH },
      b2: { keyId: 'key-id', applicationKey: 'application-key', bucketName: 'tipledger-private-backups' },
      encryptionKeyPath: keyPath,
      workingDirectory: join(root, 'work'),
      statusPath,
      dockerImage: `postgres:17.6-alpine@sha256:${'a'.repeat(64)}`,
    }), { mode: 0o600 });

    await write('status.json');
    await expect(readBackupConfig(configPath)).rejects.toThrow('statusPath must be an absolute path');
    // A real folder with explicit modes, not /tmp: macOS has /tmp as a symlink, which is refused for a different reason.
    await chmod(root, 0o755);
    const shared = join(root, 'shared');
    await mkdir(shared, { mode: 0o700 });
    await chmod(shared, 0o777);
    await write(join(shared, 'status.json'));
    await expect(readBackupConfig(configPath)).rejects.toThrow('statusPath directory must be a real directory owned by the current user');
    await write(join(root, 'status.json'));
    await expect(readBackupConfig(configPath)).resolves.toMatchObject({ statusPath: join(root, 'status.json') });
  });
});
