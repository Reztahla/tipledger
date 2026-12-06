import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { readBackupConfig, requirePrivateWorkingDirectory, UnsafeWorkingDirectoryError } from './config';
import { installImmutableBackupRuntime, launchAgentPlists } from './launchd';

function requiredArgument(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) throw new Error(`${name} is required`);
  return resolve(value);
}

function optionalArgument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value ? resolve(value) : undefined;
}

async function main(): Promise<void> {
  const configPath = requiredArgument('--config');
  const config = await readBackupConfig(configPath);
  const workingDirectory = requirePrivateWorkingDirectory(config.workingDirectory);
  const repositoryPath = resolve(process.cwd());
  const runtimeRoot = optionalArgument('--runtime-dir')
    ?? join(homedir(), 'Library/Application Support/TipLedger/backup-runtime');
  const { commitSha, runtimeDirectory, sslRootCertPath, sslRootCertFor } = await installImmutableBackupRuntime({
    repositoryPath,
    runtimeRoot,
    workingDirectory,
    encryptionKeyPath: config.encryptionKeyPath,
    configuredSslRootCertPath: config.database.sslRootCertPath,
  });

  const launchAgents = join(homedir(), 'Library/LaunchAgents');
  const logDirectory = join(homedir(), 'Library/Logs/TipLedger');
  await mkdir(launchAgents, { recursive: true, mode: 0o700 });
  await mkdir(logDirectory, { recursive: true, mode: 0o700 });
  const values = launchAgentPlists({
    runtimeDirectory,
    configPath,
    logDirectory,
    nodePath: process.execPath,
    sslRootCertPath,
    sslRootCertFor,
  });
  const files = [
    { label: 'com.tipledger.backup', path: join(launchAgents, 'com.tipledger.backup.plist'), contents: values.backup },
    { label: 'com.tipledger.backup-freshness', path: join(launchAgents, 'com.tipledger.backup-freshness.plist'), contents: values.freshness },
  ];
  const exec = promisify(execFile);
  for (const file of files) {
    await writeFile(file.path, file.contents, { mode: 0o600 });
    await exec('/usr/bin/plutil', ['-lint', file.path]);
    await exec('/bin/launchctl', ['bootout', `gui/${process.getuid?.() ?? 0}`, file.path]).catch(() => undefined);
    await exec('/bin/launchctl', ['bootstrap', `gui/${process.getuid?.() ?? 0}`, file.path]);
  }
  process.stdout.write(`TipLedger backup and freshness LaunchAgents installed from commit ${commitSha.slice(0, 7)}.\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(error instanceof UnsafeWorkingDirectoryError
    ? `TipLedger LaunchAgent installation failed: ${error.message}.\n`
    : 'TipLedger LaunchAgent installation failed; private details were not printed.\n');
  process.exitCode = 1;
});
