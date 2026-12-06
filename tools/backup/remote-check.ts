import { B2Client } from './b2';
import { verifyRemoteBackup } from './freshness';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main(): Promise<void> {
  const client = new B2Client({
    keyId: required('TIPLEDGER_B2_KEY_ID'),
    applicationKey: required('TIPLEDGER_B2_APPLICATION_KEY'),
    bucketName: required('TIPLEDGER_B2_BUCKET_NAME'),
  });
  // Optional. An empty value, as GitHub passes for a secret that isn't set, counts as unset.
  const manifestHmacKey = process.env.TIPLEDGER_BACKUP_MANIFEST_HMAC_KEY || undefined;
  const result = await verifyRemoteBackup({ storage: client, environment: 'production', manifestHmacKey });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.healthy) process.exitCode = 1;
}

main().catch(() => {
  process.stderr.write('TipLedger remote backup freshness check failed; private details were not printed.\n');
  process.exitCode = 1;
});
