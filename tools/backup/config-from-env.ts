import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { parseBackupKey } from './crypto';
import { BUNDLED_DATABASE_ROOT_CERT_PATH, PINNED_POSTGRES_IMAGE, requireDatabaseRootCert, requireVerifiableDatabaseHost } from './config';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function directoryArgument(): string {
  const index = process.argv.indexOf('--directory');
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value) throw new Error('--directory is required');
  return resolve(value);
}

async function main(): Promise<void> {
  const directory = directoryArgument();
  const key = required('TIPLEDGER_BACKUP_KEY_HEX');
  parseBackupKey(key);
  const port = Number(required('TIPLEDGER_BACKUP_DB_PORT'));
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('TIPLEDGER_BACKUP_DB_PORT is invalid');
  // Checked before anything is written, so a run without a verifiable server
  // identity leaves no configuration behind.
  const host = requireVerifiableDatabaseHost(required('TIPLEDGER_BACKUP_DB_HOST'));
  const override = process.env.TIPLEDGER_BACKUP_DB_CA_CERT_PATH;
  const sslRootCertPath = await requireDatabaseRootCert(override ? resolve(override) : BUNDLED_DATABASE_ROOT_CERT_PATH);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const keyPath = join(directory, 'encryption-key.hex');
  const configPath = join(directory, 'config.json');
  await writeFile(keyPath, `${key}\n`, { mode: 0o600, flag: 'wx' });
  await writeFile(configPath, `${JSON.stringify({
    environment: 'production',
    database: {
      host,
      port,
      user: required('TIPLEDGER_BACKUP_DB_USER'),
      name: required('TIPLEDGER_BACKUP_DB_NAME'),
      password: required('TIPLEDGER_BACKUP_DB_PASSWORD'),
      sslRootCertPath,
    },
    b2: {
      keyId: required('TIPLEDGER_B2_KEY_ID'),
      applicationKey: required('TIPLEDGER_B2_APPLICATION_KEY'),
      bucketName: required('TIPLEDGER_B2_BUCKET_NAME'),
    },
    encryptionKeyPath: keyPath,
    workingDirectory: join(directory, 'work'),
    statusPath: join(directory, 'status.json'),
    dockerImage: PINNED_POSTGRES_IMAGE,
  })}\n`, { mode: 0o600, flag: 'wx' });
}

main().catch(() => {
  process.stderr.write('TipLedger private backup configuration failed; secret values were not printed.\n');
  process.exitCode = 1;
});
