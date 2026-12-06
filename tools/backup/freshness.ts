import { createHmac, timingSafeEqual } from 'node:crypto';
import { MAX_MANIFEST_BYTES, type B2Object } from './b2';
import { inspectBackupEnvelope, MINIMUM_ENVELOPE_BYTES } from './crypto';

interface StoredStatus {
  state?: unknown;
  latestCompletedAt?: unknown;
}

export function backupFreshness(status: StoredStatus, now = new Date()): { healthy: boolean; reason: 'fresh' | 'stale' | 'failed' } {
  if (status.state !== 'healthy') return { healthy: false, reason: 'failed' };
  if (typeof status.latestCompletedAt !== 'string') return { healthy: false, reason: 'stale' };
  const completed = new Date(status.latestCompletedAt);
  if (!Number.isFinite(completed.getTime())) return { healthy: false, reason: 'stale' };
  const age = now.getTime() - completed.getTime();
  return age >= 0 && age <= 26 * 60 * 60 * 1000
    ? { healthy: true, reason: 'fresh' }
    : { healthy: false, reason: 'stale' };
}

const FRESH_MS = 26 * 60 * 60 * 1000;
/** How far the provider's clock and this one may disagree. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;
/**
 * A daily key holds the time its backup started; the upload follows the dump
 * and encryption. The backup job is stopped after 20 minutes, so an upload
 * later than this was not made by the run its key names.
 */
export const MAX_UPLOAD_DELAY_MS = 60 * 60 * 1000;
/** The largest encrypted backup the monitor accepts and downloads. */
export const MAX_CIPHERTEXT_BYTES = 256 * 1024 * 1024;
export const MIN_CIPHERTEXT_BYTES = MINIMUM_ENVELOPE_BYTES;

const DAILY_KEY = /^(production|staging)\/daily\/(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})(\d{2})Z\.tlbk$/;

/** The UTC time a canonical daily key names, or undefined for any other key. */
export function dailyKeyTime(key: string, environment: 'production' | 'staging'): number | undefined {
  const match = DAILY_KEY.exec(key);
  if (!match || match[1] !== environment) return undefined;
  const [year, month, day, hour, minute, second] = match.slice(2).map(Number);
  const time = Date.UTC(year, month - 1, day, hour, minute, second);
  const date = new Date(time);
  // Date.UTC rolls 02-30 or 25:00 over; a canonical key names a real instant.
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    && date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second
    ? time
    : undefined;
}

interface DailyBackup {
  object: B2Object;
  /** The time in the key, which is when the backup started. */
  startedAt: number;
}

/**
 * The daily backups whose listing is consistent: a canonical key, an upload
 * time that follows the time in the key closely, neither in the future, and
 * a size an encrypted archive can have. Newest first, by the key's time.
 * Anything else under the prefix is ignored, so it can't pass for a backup.
 */
export function canonicalDailyBackups(objects: B2Object[], environment: 'production' | 'staging', now = new Date()): DailyBackup[] {
  const current = now.getTime();
  return objects.flatMap((object) => {
    const startedAt = dailyKeyTime(object.fileName, environment);
    if (startedAt === undefined) return [];
    const delay = object.uploadTimestamp - startedAt;
    if (!Number.isSafeInteger(object.uploadTimestamp) || delay < -CLOCK_SKEW_MS || delay > MAX_UPLOAD_DELAY_MS) return [];
    if (startedAt > current + CLOCK_SKEW_MS || object.uploadTimestamp > current + CLOCK_SKEW_MS) return [];
    if (!Number.isSafeInteger(object.contentLength)
      || object.contentLength < MIN_CIPHERTEXT_BYTES || object.contentLength > MAX_CIPHERTEXT_BYTES) return [];
    return [{ object, startedAt }];
  }).sort((left, right) => right.startedAt - left.startedAt || right.object.uploadTimestamp - left.object.uploadTimestamp);
}

export function remoteBackupFreshness(
  objects: B2Object[],
  now = new Date(),
  environment: 'production' | 'staging' = 'production',
): { healthy: boolean; reason: 'fresh' | 'stale' | 'missing' } {
  const latest = canonicalDailyBackups(objects, environment, now)[0];
  if (!latest) return { healthy: false, reason: 'missing' };
  return now.getTime() - latest.startedAt <= FRESH_MS
    ? { healthy: true, reason: 'fresh' }
    : { healthy: false, reason: 'stale' };
}

export interface SafeRemoteBackupStatus {
  healthy: boolean;
  reason: 'fresh' | 'stale' | 'missing' | 'invalid';
  object?: {
    key: string;
    uploadedAt: string;
    bytes: number;
    providerSha1: string;
  };
  /** Set once the newest backup was downloaded and its `.tlbk` framing checked. */
  envelope?: 'valid' | 'invalid';
  manifest?: 'verified' | 'invalid' | 'not-configured';
}

export function safeRemoteBackupStatus(
  objects: B2Object[],
  now = new Date(),
  environment: 'production' | 'staging' = 'production',
): SafeRemoteBackupStatus {
  const result = remoteBackupFreshness(objects, now, environment);
  const latest = canonicalDailyBackups(objects, environment, now)[0]?.object;
  if (!latest) return result;
  return {
    ...result,
    object: {
      key: latest.fileName,
      uploadedAt: new Date(latest.uploadTimestamp).toISOString(),
      bytes: latest.contentLength,
      providerSha1: latest.contentSha1,
    },
  };
}

export function requireManifestHmacKey(value: string): string {
  if (value.length < 32) throw new Error('TIPLEDGER_BACKUP_MANIFEST_HMAC_KEY must hold at least 32 characters');
  return value;
}

export function manifestKeyFor(backupKey: string): string {
  return `${backupKey}.manifest.json`;
}

export interface BackupManifestFields {
  /** The storage key of the backup, so a manifest can't be reused for another object. */
  key: string;
  ciphertextSha256: string;
  ciphertextBytes: number;
  createdAt: string;
}

function manifestMac(fields: BackupManifestFields, hmacKey: string): Buffer {
  return createHmac('sha256', hmacKey)
    .update(['tipledger-backup-manifest-v1', fields.key, fields.ciphertextSha256, String(fields.ciphertextBytes), fields.createdAt].join('\n'))
    .digest();
}

export function signedBackupManifest(fields: BackupManifestFields, hmacKey: string): Buffer {
  requireManifestHmacKey(hmacKey);
  return Buffer.from(`${JSON.stringify({ version: 1, ...fields, hmacSha256: manifestMac(fields, hmacKey).toString('hex') })}\n`);
}

/** Whether the manifest is signed with the key and names exactly this backup's key, size and SHA-256. */
export function manifestVerifies(
  manifest: Buffer,
  expected: Pick<BackupManifestFields, 'key' | 'ciphertextSha256' | 'ciphertextBytes'>,
  hmacKey: string,
): boolean {
  requireManifestHmacKey(hmacKey);
  let value: unknown;
  try {
    value = JSON.parse(manifest.toString('utf8'));
  } catch {
    return false;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { version, key, ciphertextSha256, ciphertextBytes, createdAt, hmacSha256 } = value as Record<string, unknown>;
  if (version !== 1 || typeof key !== 'string' || typeof ciphertextSha256 !== 'string' || !Number.isSafeInteger(ciphertextBytes)
    || typeof createdAt !== 'string' || typeof hmacSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(hmacSha256)) return false;
  const mac = manifestMac({ key, ciphertextSha256, ciphertextBytes: ciphertextBytes as number, createdAt }, hmacKey);
  if (!timingSafeEqual(mac, Buffer.from(hmacSha256, 'hex'))) return false;
  return key === expected.key && ciphertextSha256 === expected.ciphertextSha256 && ciphertextBytes === expected.ciphertextBytes;
}

export interface RemoteBackupStorage {
  list(prefix: string): Promise<B2Object[]>;
  download(object: B2Object, options: { maxBytes: number }): Promise<Buffer>;
}

/**
 * The remote monitor's check. A listing alone proves nothing about an
 * object's contents, so the newest daily backup that is fresh is also
 * downloaded, up to the size limit, and must be a framed `.tlbk` file of the
 * listed size. With a manifest key, its signed manifest must also name
 * exactly the downloaded bytes.
 */
export async function verifyRemoteBackup(options: {
  storage: RemoteBackupStorage;
  environment?: 'production' | 'staging';
  now?: Date;
  manifestHmacKey?: string;
}): Promise<SafeRemoteBackupStatus> {
  const environment = options.environment ?? 'production';
  const now = options.now ?? new Date();
  const manifestHmacKey = options.manifestHmacKey === undefined ? undefined : requireManifestHmacKey(options.manifestHmacKey);
  const objects = await options.storage.list(`${environment}/daily/`);
  const status = safeRemoteBackupStatus(objects, now, environment);
  const latest = canonicalDailyBackups(objects, environment, now)[0]?.object;
  if (!status.healthy || !latest) return status;
  const invalid = (detail: Pick<SafeRemoteBackupStatus, 'envelope' | 'manifest'>): SafeRemoteBackupStatus => (
    { ...status, healthy: false, reason: 'invalid', ...detail }
  );
  let envelope: ReturnType<typeof inspectBackupEnvelope>;
  try {
    envelope = inspectBackupEnvelope(await options.storage.download(latest, { maxBytes: MAX_CIPHERTEXT_BYTES }));
    if (envelope.ciphertextBytes !== latest.contentLength) throw new Error('size differs from the listing');
  } catch {
    return invalid({ envelope: 'invalid' });
  }
  if (!manifestHmacKey) return { ...status, envelope: 'valid', manifest: 'not-configured' };
  const manifestKey = manifestKeyFor(latest.fileName);
  const candidates = objects.filter((object) => object.fileName === manifestKey);
  try {
    if (candidates.length !== 1) throw new Error('manifest missing');
    const manifest = await options.storage.download(candidates[0], { maxBytes: MAX_MANIFEST_BYTES });
    if (!manifestVerifies(manifest, { key: latest.fileName, ...envelope }, manifestHmacKey)) throw new Error('manifest mismatch');
  } catch {
    return invalid({ envelope: 'valid', manifest: 'invalid' });
  }
  return { ...status, envelope: 'valid', manifest: 'verified' };
}
