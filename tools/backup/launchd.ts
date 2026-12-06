import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { build } from 'vite';
import {
  requireOwnedPrivateDirectory,
  requirePrivateWorkingDirectory,
  UnsafeWorkingDirectoryError,
} from './config';

export const RUNTIME_ENTRY_FILENAME = 'backup-cli.mjs';
const BUNDLED_CERT_RELATIVE_PATH = join('certs', 'supabase-prod-ca-2021.crt');
const COMMIT_SHA_PATTERN = /^[a-f0-9]{40}$/;

export interface LaunchAgentOptions {
  /** Commit-pinned, read-only runtime snapshot directory outside any Git checkout. */
  runtimeDirectory: string;
  configPath: string;
  logDirectory: string;
  nodePath: string;
  /**
   * Optional override for `database.sslRootCertPath` passed via `--ssl-root-cert`
   * when the private config points at the checkout's bundled CA file.
   */
  sslRootCertPath?: string;
  /** Original configured CA path that `sslRootCertPath` substitutes for. */
  sslRootCertFor?: string;
}

export interface StageRuntimeOptions {
  repositoryPath: string;
  runtimeRoot: string;
  workingDirectory: string;
  /** Validated `encryptionKeyPath` from the private config; must be absolute and outside Git. */
  encryptionKeyPath?: string;
  /** Validated `database.sslRootCertPath` from the private config; remapped to snapshot CA if it points at the checkout CA. */
  configuredSslRootCertPath?: string;
  git?: (args: string[], cwd: string) => Promise<string>;
}

function inside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return fromRoot === '' || !(fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot));
}

function insideGitCheckout(path: string): boolean {
  for (let directory = path; ; directory = dirname(directory)) {
    if (existsSync(join(directory, '.git'))) return true;
    if (dirname(directory) === directory) return false;
  }
}

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function argumentsXml(values: string[]): string {
  return `<array>${values.map((value) => `<string>${xml(value)}</string>`).join('')}</array>`;
}

function plist(label: string, args: string[], options: LaunchAgentOptions, schedule: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xml(label)}</string>
<key>ProgramArguments</key>${argumentsXml(args)}
<key>WorkingDirectory</key><string>${xml(options.runtimeDirectory)}</string>
${schedule}
<key>RunAtLoad</key><true/>
<key>ProcessType</key><string>Background</string>
<key>StandardOutPath</key><string>${xml(join(options.logDirectory, `${label}.log`))}</string>
<key>StandardErrorPath</key><string>${xml(join(options.logDirectory, `${label}.error.log`))}</string>
</dict></plist>
`;
}

/**
 * Ensures the bundled LaunchAgent runtime imports only Node built-in modules,
 * so scheduled backups never depend on `tsx`, `node_modules`, or a Git worktree.
 */
export function assertStandaloneBundle(source: string): void {
  const staticImports = source.matchAll(/^\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gm);
  for (const match of staticImports) {
    if (!match[1].startsWith('node:')) {
      throw new Error(`bundled backup runtime must only import Node built-ins; found ${match[1]}`);
    }
  }
  const dynamicCalls = source.matchAll(/\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g);
  for (const match of dynamicCalls) {
    if (!match[1].startsWith('node:')) {
      throw new Error(`bundled backup runtime must only import Node built-ins; found ${match[1]}`);
    }
  }
}

async function defaultGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await promisify(execFile)('git', args, { cwd, maxBuffer: 1024 * 1024 });
  return stdout;
}

/**
 * Verifies the source checkout is a clean Git worktree with a valid HEAD commit
 * and returns its resolved top-level directory and 40-character commit SHA.
 */
export async function requireCleanApprovedWorktree(
  repositoryPath: string,
  git: (args: string[], cwd: string) => Promise<string> = defaultGit,
): Promise<{ repositoryRoot: string; commitSha: string }> {
  const rootOutput = (await git(['rev-parse', '--show-toplevel'], repositoryPath)).trim();
  if (!rootOutput || !isAbsolute(rootOutput)) {
    throw new UnsafeWorkingDirectoryError('backup:install must be run from an approved Git checkout');
  }
  const commitSha = (await git(['rev-parse', '--verify', 'HEAD'], rootOutput)).trim();
  if (!COMMIT_SHA_PATTERN.test(commitSha)) {
    throw new UnsafeWorkingDirectoryError('backup:install could not verify the approved Git commit');
  }
  const status = (await git(['status', '--porcelain', '--untracked-files=all'], rootOutput)).trim();
  if (status.length > 0) {
    throw new UnsafeWorkingDirectoryError('backup:install requires a clean Git worktree with no modified or untracked files');
  }
  return { repositoryRoot: resolve(rootOutput), commitSha };
}

async function removeLockedDirectory(directory: string): Promise<void> {
  const certsDir = join(directory, 'certs');
  await chmod(directory, 0o700).catch(() => undefined);
  await chmod(certsDir, 0o700).catch(() => undefined);
  await rm(directory, { recursive: true, force: true });
}

/**
 * Compiles `tools/backup/cli.ts` into a self-contained pure-Node ESM bundle,
 * copies the pinned Supabase root CA alongside it, locks permissions read-only
 * (`0500` dirs / `0400` files), and installs it at `<runtimeRoot>/<commitSha>`
 * outside any Git checkout so later worktree changes never affect LaunchAgents.
 */
/**
 * Validates LaunchAgent-specific config paths before installing agents.
 * - Rejects relative `encryptionKeyPath` (which would break once WorkingDirectory moves
 *   to the immutable snapshot) and rejects keys stored inside any Git checkout.
 * - Remaps `database.sslRootCertPath` to the snapshot's bundled CA when the config
 *   points at the checkout's bundled CA, rejects any other CA inside a Git checkout,
 *   and preserves intentionally configured external CA paths untouched.
 */
export function resolveLaunchAgentConfigPaths(options: {
  repositoryRoot: string;
  runtimeDirectory: string;
  encryptionKeyPath?: string;
  configuredSslRootCertPath?: string;
}): { sslRootCertPath?: string; sslRootCertFor?: string } {
  const resolvedRepoRoot = realpathSync.native(options.repositoryRoot);
  if (options.encryptionKeyPath !== undefined) {
    if (!isAbsolute(options.encryptionKeyPath)) {
      throw new UnsafeWorkingDirectoryError('encryptionKeyPath must be an absolute path for LaunchAgent installation');
    }
    const realKeyPath = realpathSync.native(options.encryptionKeyPath);
    if (inside(resolvedRepoRoot, realKeyPath) || insideGitCheckout(realKeyPath)) {
      throw new UnsafeWorkingDirectoryError('encryptionKeyPath must be outside any Git checkout');
    }
  }
  if (options.configuredSslRootCertPath === undefined) {
    return {};
  }
  const realConfiguredCert = realpathSync.native(options.configuredSslRootCertPath);
  const bundledCheckoutCert = realpathSync.native(join(resolvedRepoRoot, 'tools/backup', BUNDLED_CERT_RELATIVE_PATH));
  if (realConfiguredCert === bundledCheckoutCert) {
    return {
      sslRootCertPath: join(options.runtimeDirectory, BUNDLED_CERT_RELATIVE_PATH),
      sslRootCertFor: options.configuredSslRootCertPath,
    };
  }
  if (inside(resolvedRepoRoot, realConfiguredCert) || insideGitCheckout(realConfiguredCert)) {
    throw new UnsafeWorkingDirectoryError('database.sslRootCertPath must not point at an unbundled file inside a Git checkout');
  }
  return {};
}

export async function installImmutableBackupRuntime(options: StageRuntimeOptions): Promise<{
  commitSha: string;
  runtimeDirectory: string;
  entryPath: string;
  sslRootCertPath?: string;
  sslRootCertFor?: string;
}> {
  const { repositoryRoot, commitSha } = await requireCleanApprovedWorktree(options.repositoryPath, options.git);
  const resolvedRuntimeRoot = requirePrivateWorkingDirectory(options.runtimeRoot, repositoryRoot);
  const resolvedWorkingDir = requirePrivateWorkingDirectory(options.workingDirectory, repositoryRoot);
  if (inside(resolvedRuntimeRoot, resolvedWorkingDir) || inside(resolvedWorkingDir, resolvedRuntimeRoot)) {
    throw new UnsafeWorkingDirectoryError('backup runtime directory must not overlap workingDirectory');
  }
  const snapshotDir = join(resolvedRuntimeRoot, commitSha);
  const { sslRootCertPath, sslRootCertFor } = resolveLaunchAgentConfigPaths({
    repositoryRoot,
    runtimeDirectory: snapshotDir,
    encryptionKeyPath: options.encryptionKeyPath,
    configuredSslRootCertPath: options.configuredSslRootCertPath,
  });

  await mkdir(resolvedRuntimeRoot, { recursive: true, mode: 0o700 });
  requireOwnedPrivateDirectory(resolvedRuntimeRoot, 'backup runtime directory');

  const stageDir = await mkdtemp(join(resolvedRuntimeRoot, '.stage-'));
  let replacedPreviousDir: string | undefined;
  let movedIntoPlace = false;

  try {
    await chmod(stageDir, 0o700);
    await build({
      configFile: false,
      logLevel: 'silent',
      root: repositoryRoot,
      build: {
        ssr: join(repositoryRoot, 'tools/backup/cli.ts'),
        target: 'node22',
        outDir: stageDir,
        emptyOutDir: true,
        rolldownOptions: {
          output: {
            entryFileNames: RUNTIME_ENTRY_FILENAME,
            format: 'es',
          },
        },
      },
    });

    const stagedEntry = join(stageDir, RUNTIME_ENTRY_FILENAME);
    assertStandaloneBundle(await readFile(stagedEntry, 'utf8'));

    const stagedCertsDir = join(stageDir, 'certs');
    const stagedCertPath = join(stagedCertsDir, 'supabase-prod-ca-2021.crt');
    await mkdir(stagedCertsDir, { mode: 0o700 });
    await copyFile(join(repositoryRoot, 'tools/backup/certs/supabase-prod-ca-2021.crt'), stagedCertPath);

    // Lock snapshot files and directories read-only before activating.
    await chmod(stagedEntry, 0o400);
    await chmod(stagedCertPath, 0o400);
    await chmod(stagedCertsDir, 0o500);
    await chmod(stageDir, 0o500);

    let existingEntry: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      existingEntry = await lstat(snapshotDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (existingEntry) {
      if (!existingEntry.isDirectory() || existingEntry.isSymbolicLink()) {
        throw new UnsafeWorkingDirectoryError('backup runtime snapshot path must be a real directory, not a symlink');
      }
      replacedPreviousDir = join(resolvedRuntimeRoot, `.replacing-${randomBytes(6).toString('hex')}`);
      await rename(snapshotDir, replacedPreviousDir);
    }

    try {
      await rename(stageDir, snapshotDir);
      movedIntoPlace = true;
    } catch (error) {
      if (replacedPreviousDir && !existsSync(snapshotDir)) {
        await rename(replacedPreviousDir, snapshotDir).catch(() => undefined);
      }
      throw error;
    }

    if (replacedPreviousDir) {
      await removeLockedDirectory(replacedPreviousDir);
    }
    return {
      commitSha,
      runtimeDirectory: snapshotDir,
      entryPath: join(snapshotDir, RUNTIME_ENTRY_FILENAME),
      sslRootCertPath,
      sslRootCertFor,
    };
  } finally {
    if (!movedIntoPlace) {
      await removeLockedDirectory(stageDir).catch(() => undefined);
    }
  }
}

export function launchAgentPlists(options: LaunchAgentOptions): { backup: string; freshness: string } {
  if (!isAbsolute(options.runtimeDirectory) || !COMMIT_SHA_PATTERN.test(basename(options.runtimeDirectory))) {
    throw new UnsafeWorkingDirectoryError('LaunchAgent runtimeDirectory must be a commit-pinned immutable directory outside any Git checkout');
  }
  const normalizedRuntime = resolve(options.runtimeDirectory);
  let realRuntime = normalizedRuntime;
  try {
    realRuntime = realpathSync.native(normalizedRuntime);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new UnsafeWorkingDirectoryError('LaunchAgent runtimeDirectory could not be resolved safely');
    }
  }
  if (insideGitCheckout(normalizedRuntime) || insideGitCheckout(realRuntime)) {
    throw new UnsafeWorkingDirectoryError('LaunchAgent runtimeDirectory must be a commit-pinned immutable directory outside any Git checkout');
  }
  if (!isAbsolute(options.configPath) || !isAbsolute(options.logDirectory) || !isAbsolute(options.nodePath)) {
    throw new UnsafeWorkingDirectoryError('LaunchAgent configPath, logDirectory, and nodePath must be absolute paths');
  }
  if (options.sslRootCertPath !== undefined && !isAbsolute(options.sslRootCertPath)) {
    throw new UnsafeWorkingDirectoryError('LaunchAgent sslRootCertPath must be an absolute path');
  }
  if (options.sslRootCertFor !== undefined && options.sslRootCertPath === undefined) {
    throw new UnsafeWorkingDirectoryError('LaunchAgent sslRootCertFor requires sslRootCertPath');
  }
  if (options.sslRootCertFor !== undefined && !isAbsolute(options.sslRootCertFor)) {
    throw new UnsafeWorkingDirectoryError('LaunchAgent sslRootCertFor must be an absolute path');
  }
  const entry = join(normalizedRuntime, RUNTIME_ENTRY_FILENAME);
  const certArgs = [
    ...(options.sslRootCertPath ? ['--ssl-root-cert', options.sslRootCertPath] : []),
    ...(options.sslRootCertFor ? ['--ssl-root-cert-for', options.sslRootCertFor] : []),
  ];
  const normalizedOptions: LaunchAgentOptions = {
    ...options,
    runtimeDirectory: normalizedRuntime,
  };
  return {
    backup: plist('com.tipledger.backup', [
      options.nodePath, entry, 'run', '--config', options.configPath, ...certArgs, '--kind', 'scheduled',
    ], normalizedOptions, '<key>StartCalendarInterval</key><dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>0</integer></dict>'),
    freshness: plist('com.tipledger.backup-freshness', [
      options.nodePath, entry, 'check', '--config', options.configPath, ...certArgs,
    ], normalizedOptions, '<key>StartInterval</key><integer>21600</integer>'),
  };
}
