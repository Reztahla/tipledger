import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { BUNDLED_DATABASE_ROOT_CERT_PATH, PINNED_POSTGRES_IMAGE, readBackupConfig, UnsafeWorkingDirectoryError } from './config';
import {
  assertStandaloneBundle,
  installImmutableBackupRuntime,
  launchAgentPlists,
  requireCleanApprovedWorktree,
  resolveLaunchAgentConfigPaths,
  RUNTIME_ENTRY_FILENAME,
} from './launchd';

const COMMIT_SHA = 'a'.repeat(40);

async function makeTempRoot(prefix: string): Promise<string> {
  return realpathSync.native(await mkdtemp(join(tmpdir(), prefix)));
}

describe('launchd backup schedule', () => {
  it('runs a daily backup and 6-hour freshness check from an immutable snapshot with no worktree, tsx, or credential values', () => {
    const runtimeDirectory = `/Users/example/Library/Application Support/TipLedger/backup-runtime/${COMMIT_SHA}`;
    const plists = launchAgentPlists({
      runtimeDirectory,
      configPath: '/Users/example/Library/Application Support/TipLedger/backups/config.json',
      logDirectory: '/Users/example/Library/Logs/TipLedger',
      nodePath: '/opt/homebrew/bin/node',
    });

    expect(plists.backup).toContain('<key>Hour</key><integer>3</integer>');
    expect(plists.backup).toContain('<string>scheduled</string>');
    expect(plists.backup).toContain(`<key>WorkingDirectory</key><string>${runtimeDirectory}</string>`);
    expect(plists.backup).toContain(`<string>${join(runtimeDirectory, RUNTIME_ENTRY_FILENAME)}</string>`);
    expect(plists.freshness).toContain('<key>StartInterval</key><integer>21600</integer>');
    expect(plists.freshness).toContain(`<string>${join(runtimeDirectory, RUNTIME_ENTRY_FILENAME)}</string>`);
    expect(`${plists.backup}${plists.freshness}`).not.toMatch(/tsx|node_modules|tools\/backup\/cli\.ts|password|applicationKey|databaseUrl/i);

    const snapshotCert = join(runtimeDirectory, 'certs', 'supabase-prod-ca-2021.crt');
    const originalCheckoutCert = '/Users/example/src/tipledger/tools/backup/certs/supabase-prod-ca-2021.crt';
    const withCert = launchAgentPlists({
      runtimeDirectory,
      configPath: '/Users/example/Library/Application Support/TipLedger/backups/config.json',
      logDirectory: '/Users/example/Library/Logs/TipLedger',
      nodePath: '/opt/homebrew/bin/node',
      sslRootCertPath: snapshotCert,
      sslRootCertFor: originalCheckoutCert,
    });
    expect(withCert.backup).toContain(`<string>--ssl-root-cert</string><string>${snapshotCert}</string>`);
    expect(withCert.backup).toContain(`<string>--ssl-root-cert-for</string><string>${originalCheckoutCert}</string>`);
    expect(withCert.freshness).toContain(`<string>--ssl-root-cert</string><string>${snapshotCert}</string>`);
    expect(withCert.freshness).toContain(`<string>--ssl-root-cert-for</string><string>${originalCheckoutCert}</string>`);
    expect(() => launchAgentPlists({
      runtimeDirectory,
      configPath: '/Users/example/Library/Application Support/TipLedger/backups/config.json',
      logDirectory: '/Users/example/Library/Logs/TipLedger',
      nodePath: '/opt/homebrew/bin/node',
      sslRootCertFor: originalCheckoutCert,
    })).toThrow(UnsafeWorkingDirectoryError);
  });

  it('refuses a development worktree, non-commit-pinned path, or relative path as runtimeDirectory', async () => {
    const root = await makeTempRoot('tipledger-launchd-reject-');
    try {
      const fakeCheckout = join(root, 'repo');
      const insideRepoSnapshot = join(fakeCheckout, COMMIT_SHA);
      await mkdir(join(fakeCheckout, '.git'), { recursive: true });
      await mkdir(insideRepoSnapshot, { recursive: true });

      const symlinkOutside = join(root, COMMIT_SHA);
      await symlink(insideRepoSnapshot, symlinkOutside);

      for (const badRuntime of [
        '/Users/example/TipLedger',
        `relative/${COMMIT_SHA}`,
        insideRepoSnapshot,
        symlinkOutside,
      ]) {
        expect(() => launchAgentPlists({
          runtimeDirectory: badRuntime,
          configPath: '/Users/example/Library/Application Support/TipLedger/backups/config.json',
          logDirectory: '/Users/example/Library/Logs/TipLedger',
          nodePath: '/opt/homebrew/bin/node',
        })).toThrow(UnsafeWorkingDirectoryError);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('validates that the bundled runtime imports only Node built-in modules', () => {
    expect(() => assertStandaloneBundle('import { readFile } from "node:fs/promises";\nimport { join } from "node:path";\n')).not.toThrow();
    expect(() => assertStandaloneBundle('import { z } from "zod";\n')).toThrow('only import Node built-ins');
    expect(() => assertStandaloneBundle('const x = await import("./local.js");\n')).toThrow('only import Node built-ins');
  });

  it('requires a clean Git worktree with a valid HEAD commit before installing', async () => {
    const repoRoot = resolve('.');
    await expect(requireCleanApprovedWorktree(repoRoot, async (args) => {
      if (args.includes('--show-toplevel')) return `${repoRoot}\n`;
      if (args.includes('--verify')) return `${COMMIT_SHA}\n`;
      return ' M tools/backup/cli.ts\n';
    })).rejects.toThrow('clean Git worktree');

    await expect(requireCleanApprovedWorktree(repoRoot, async (args) => {
      if (args.includes('--show-toplevel')) return `${repoRoot}\n`;
      if (args.includes('--verify')) return 'not-a-sha\n';
      return '';
    })).rejects.toThrow('approved Git commit');
  });

  it('bundles an immutable read-only snapshot outside Git that runs check without tsx or node_modules', async () => {
    const root = await makeTempRoot('tipledger-launchd-stage-');
    const repoRoot = resolve('.');
    const runtimeRoot = join(root, 'backup-runtime');
    const workingDirectory = join(root, 'work');
    const statusPath = join(root, 'status.json');
    const keyPath = join(root, 'backup.key');
    const configPath = join(root, 'config.json');

    const cleanGit = async (args: string[]) => {
      if (args.includes('--show-toplevel')) return `${repoRoot}\n`;
      if (args.includes('--verify')) return `${COMMIT_SHA}\n`;
      return '';
    };

    try {
      // Refuses overlapping runtimeRoot and workingDirectory.
      await expect(installImmutableBackupRuntime({
        repositoryPath: repoRoot,
        runtimeRoot: join(workingDirectory, 'runtime'),
        workingDirectory,
        git: cleanGit,
      })).rejects.toThrow('must not overlap workingDirectory');

      // Refuses a dangling symlink sitting at the snapshot destination.
      await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
      await symlink(join(root, 'nonexistent'), join(runtimeRoot, COMMIT_SHA));
      await expect(installImmutableBackupRuntime({
        repositoryPath: repoRoot,
        runtimeRoot,
        workingDirectory,
        git: cleanGit,
      })).rejects.toThrow('not a symlink');
      await rm(join(runtimeRoot, COMMIT_SHA), { force: true });

      await writeFile(keyPath, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });

      // Rejects a relative encryptionKeyPath (even when it exists relative to the checkout) before modifying anything.
      const relativeKeyPath = relative(repoRoot, keyPath);
      await expect(installImmutableBackupRuntime({
        repositoryPath: repoRoot,
        runtimeRoot,
        workingDirectory,
        encryptionKeyPath: relativeKeyPath,
        configuredSslRootCertPath: BUNDLED_DATABASE_ROOT_CERT_PATH,
        git: cleanGit,
      })).rejects.toThrow('encryptionKeyPath must be an absolute path');

      // Preserves an intentionally configured external CA outside Git untouched.
      const externalCertPath = join(root, 'external-ca.crt');
      await copyFile(BUNDLED_DATABASE_ROOT_CERT_PATH, externalCertPath);
      expect(resolveLaunchAgentConfigPaths({
        repositoryRoot: repoRoot,
        runtimeDirectory: join(runtimeRoot, COMMIT_SHA),
        encryptionKeyPath: keyPath,
        configuredSslRootCertPath: externalCertPath,
      })).toEqual({});

      // Remaps the documented checkout CA path to the installed snapshot's bundled CA.
      const installed = await installImmutableBackupRuntime({
        repositoryPath: repoRoot,
        runtimeRoot,
        workingDirectory,
        encryptionKeyPath: keyPath,
        configuredSslRootCertPath: BUNDLED_DATABASE_ROOT_CERT_PATH,
        git: cleanGit,
      });

      const snapshotCert = join(installed.runtimeDirectory, 'certs', 'supabase-prod-ca-2021.crt');
      expect(installed.commitSha).toBe(COMMIT_SHA);
      expect(installed.runtimeDirectory).toBe(join(runtimeRoot, COMMIT_SHA));
      expect(installed.sslRootCertPath).toBe(snapshotCert);
      expect(installed.sslRootCertFor).toBe(BUNDLED_DATABASE_ROOT_CERT_PATH);
      expect(statSync(installed.runtimeDirectory).mode & 0o777).toBe(0o500);
      expect(statSync(installed.entryPath).mode & 0o777).toBe(0o400);
      expect(statSync(join(installed.runtimeDirectory, 'certs')).mode & 0o777).toBe(0o500);
      expect(statSync(snapshotCert).mode & 0o777).toBe(0o400);

      // Re-installing the exact same commit SHA cleanly replaces the locked snapshot.
      const reinstalled = await installImmutableBackupRuntime({
        repositoryPath: repoRoot,
        runtimeRoot,
        workingDirectory,
        encryptionKeyPath: keyPath,
        configuredSslRootCertPath: BUNDLED_DATABASE_ROOT_CERT_PATH,
        git: cleanGit,
      });
      expect(reinstalled.entryPath).toBe(installed.entryPath);
      expect(reinstalled.sslRootCertPath).toBe(snapshotCert);
      expect(reinstalled.sslRootCertFor).toBe(BUNDLED_DATABASE_ROOT_CERT_PATH);
      expect(statSync(reinstalled.entryPath).mode & 0o777).toBe(0o400);

      // Verify the bundled standalone entry executes `check` directly under `node`
      // from outside the Git checkout using `--ssl-root-cert` + `--ssl-root-cert-for`
      // even when the config's original checkout CA path no longer exists (e.g., after a branch switch).
      const missingCheckoutCert = join(root, 'missing-after-branch-switch', 'supabase-prod-ca-2021.crt');
      await writeFile(statusPath, JSON.stringify({
        state: 'healthy',
        environment: 'production',
        kind: 'scheduled',
        latestCompletedAt: new Date().toISOString(),
        objectKey: 'production/daily/2026-11-23T030000Z.tlbk',
        ciphertextSha256: 'b'.repeat(64),
        ciphertextBytes: 1024,
      }), { mode: 0o600 });
      const writeConfigWithCert = async (sslRootCertPath: string) => writeFile(configPath, JSON.stringify({
        environment: 'production',
        database: {
          host: 'db.example.supabase.co',
          port: 5432,
          name: 'postgres',
          user: 'postgres',
          password: 'synthetic-test-password',
          sslRootCertPath,
        },
        b2: {
          keyId: 'synthetic-key-id',
          applicationKey: 'synthetic-app-key',
          bucketName: 'tipledger-backups-test',
        },
        encryptionKeyPath: keyPath,
        workingDirectory,
        statusPath,
        dockerImage: PINNED_POSTGRES_IMAGE,
      }), { mode: 0o600 });
      await writeConfigWithCert(missingCheckoutCert);

      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          installed.entryPath,
          'check',
          '--config',
          configPath,
          '--ssl-root-cert',
          installed.sslRootCertPath!,
          '--ssl-root-cert-for',
          missingCheckoutCert,
        ],
        { cwd: installed.runtimeDirectory },
      );
      expect(JSON.parse(stdout)).toMatchObject({ healthy: true });

      // Rotating `database.sslRootCertPath` in config.json to a new external CA must take effect
      // immediately without re-installing the LaunchAgent, instead of staying pinned to the snapshot CA.
      await writeConfigWithCert(externalCertPath);
      const rotatedConfig = await readBackupConfig(configPath, {
        sslRootCertPath: installed.sslRootCertPath,
        sslRootCertFor: missingCheckoutCert,
      });
      expect(rotatedConfig.database.sslRootCertPath).toBe(externalCertPath);

      const { stdout: rotatedStdout } = await promisify(execFile)(
        process.execPath,
        [
          installed.entryPath,
          'check',
          '--config',
          configPath,
          '--ssl-root-cert',
          installed.sslRootCertPath!,
          '--ssl-root-cert-for',
          missingCheckoutCert,
        ],
        { cwd: installed.runtimeDirectory },
      );
      expect(JSON.parse(rotatedStdout)).toMatchObject({ healthy: true });

      // Rotating `database.sslRootCertPath` to a different file inside a Git checkout must be rejected.
      await writeConfigWithCert(BUNDLED_DATABASE_ROOT_CERT_PATH);
      await expect(readBackupConfig(configPath, {
        sslRootCertPath: installed.sslRootCertPath,
        sslRootCertFor: missingCheckoutCert,
      })).rejects.toThrow(UnsafeWorkingDirectoryError);

      const bundleSource = await readFile(installed.entryPath, 'utf8');
      expect(() => assertStandaloneBundle(bundleSource)).not.toThrow();
    } finally {
      await chmod(join(runtimeRoot, COMMIT_SHA), 0o700).catch(() => undefined);
      await chmod(join(runtimeRoot, COMMIT_SHA, 'certs'), 0o700).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });
});
