import { execFile } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { B2Client } from './b2';
import { readBackupConfig, requireOwnedPrivateDirectory, requirePrivateWorkingDirectory } from './config';
import { createPostgresDump } from './dump';
import { backupFailureReport } from './failure';
import { backupFreshness, requireManifestHmacKey } from './freshness';
import { runBackup } from './runner';

function argument(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function optionalArgument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  if (!value) throw new Error(`${name} requires a value`);
  return value;
}

async function notify(message: string): Promise<void> {
  if (process.platform !== 'darwin') return;
  try {
    await promisify(execFile)('/usr/bin/osascript', ['-e', `display notification ${JSON.stringify(message)} with title "TipLedger backup"`]);
  } catch {
    // The private status file and nonzero exit remain the authoritative alert.
  }
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const configPath = argument('--config');
  const sslRootCertPath = optionalArgument('--ssl-root-cert');
  const sslRootCertFor = optionalArgument('--ssl-root-cert-for');
  const config = await readBackupConfig(configPath, {
    ...(sslRootCertPath ? { sslRootCertPath } : {}),
    ...(sslRootCertFor ? { sslRootCertFor } : {}),
  });

  if (command === 'check') {
    const status: unknown = JSON.parse(await readFile(config.statusPath, 'utf8'));
    const result = backupFreshness(status && typeof status === 'object' ? status : {});
    if (!result.healthy) {
      await notify(`Production backup is ${result.reason}. Open the private backup status file.`);
      process.exitCode = 1;
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  if (command !== 'run') throw new Error('command must be run or check');
  const kind = argument('--kind');
  if (!['scheduled', 'pre-import', 'post-import', 'pre-migration', 'post-migration', 'pre-release', 'post-release'].includes(kind)) {
    throw new Error('--kind is invalid');
  }
  // Only `run` uses the working directory, so `check` works without a safe one.
  const workingDirectory = requirePrivateWorkingDirectory(config.workingDirectory);
  await mkdir(workingDirectory, { recursive: true, mode: 0o700 });
  requireOwnedPrivateDirectory(workingDirectory, 'workingDirectory');
  // Optional. An empty value, as GitHub passes for a secret that isn't set, counts as unset.
  const manifestHmacKey = process.env.TIPLEDGER_BACKUP_MANIFEST_HMAC_KEY
    ? requireManifestHmacKey(process.env.TIPLEDGER_BACKUP_MANIFEST_HMAC_KEY)
    : undefined;
  const client = new B2Client(config.b2);
  const manifest = await runBackup({
    environment: config.environment,
    kind: kind as 'scheduled' | 'pre-import' | 'post-import' | 'pre-migration' | 'post-migration' | 'pre-release' | 'post-release',
    now: new Date(),
    key: config.encryptionKey,
    workingRoot: workingDirectory,
    statusPath: config.statusPath,
    storage: client,
    manifestHmacKey,
    createDump: (path) => createPostgresDump(config.database, config.dockerImage, path),
    warn: (line) => process.stderr.write(`${line}\n`),
  });
  process.stdout.write(`${JSON.stringify({ state: 'healthy', environment: config.environment, ciphertextSha256: manifest.ciphertextSha256 })}\n`);
}

main().catch(async (error) => {
  const report = backupFailureReport(error);
  await notify(report.notification);
  for (const line of report.lines) process.stderr.write(`${line}\n`);
  process.exitCode = 1;
});
