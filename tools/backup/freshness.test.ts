import { createHash, randomBytes } from 'node:crypto';
import type { B2Object } from './b2';
import {
  backupFreshness,
  dailyKeyTime,
  manifestKeyFor,
  manifestVerifies,
  MAX_CIPHERTEXT_BYTES,
  remoteBackupFreshness,
  requireManifestHmacKey,
  safeRemoteBackupStatus,
  signedBackupManifest,
  verifyRemoteBackup,
} from './freshness';

const NOW = new Date('2026-08-02T04:00:00Z');
const DAILY_KEY = 'production/daily/2026-08-02T030000Z.tlbk';
const HMAC_KEY = 'synthetic-manifest-key-0123456789abcdef';

function listed(fileName: string, bytes: Buffer, uploadedAt = '2026-08-02T03:02:00Z'): B2Object {
  return {
    fileId: `id-${fileName}`,
    fileName,
    uploadTimestamp: Date.parse(uploadedAt),
    contentLength: bytes.length,
    contentSha1: createHash('sha1').update(bytes).digest('hex'),
  };
}

function envelope(): Buffer {
  return Buffer.concat([Buffer.from('TLBK1'), randomBytes(12), randomBytes(64), randomBytes(16)]);
}

function remote(files: Record<string, Buffer>, uploadedAt?: string) {
  const downloads: Array<{ key: string; maxBytes: number }> = [];
  return {
    downloads,
    storage: {
      list: async () => Object.entries(files).map(([name, bytes]) => listed(name, bytes, uploadedAt)),
      download: async (object: B2Object, options: { maxBytes: number }) => {
        downloads.push({ key: object.fileName, maxBytes: options.maxBytes });
        return files[object.fileName];
      },
    },
  };
}

function manifestFor(bytes: Buffer, key = DAILY_KEY, hmacKey = HMAC_KEY): Buffer {
  return signedBackupManifest({
    key,
    ciphertextSha256: createHash('sha256').update(bytes).digest('hex'),
    ciphertextBytes: bytes.length,
    createdAt: '2026-08-02T03:00:00.000Z',
  }, hmacKey);
}

describe('backup freshness monitoring', () => {
  it('is healthy inside the 26-hour grace window and stale outside it', () => {
    expect(backupFreshness({ state: 'healthy', latestCompletedAt: '2026-08-01T03:00:00Z' }, new Date('2026-08-02T04:59:59Z'))).toEqual({ healthy: true, reason: 'fresh' });
    expect(backupFreshness({ state: 'healthy', latestCompletedAt: '2026-08-01T03:00:00Z' }, new Date('2026-08-02T05:00:01Z'))).toEqual({ healthy: false, reason: 'stale' });
    expect(backupFreshness({ state: 'failed' }, new Date('2026-08-01T04:00:00Z'))).toEqual({ healthy: false, reason: 'failed' });
  });

  it('uses the newest encrypted daily object for remote freshness', () => {
    expect(remoteBackupFreshness([
      { fileId: 'a', fileName: 'production/daily/2026-08-01T030000Z.tlbk', uploadTimestamp: Date.parse('2026-08-01T03:00:00Z'), contentLength: 100, contentSha1: 'a'.repeat(40) },
      { fileId: 'b', fileName: 'production/daily/2026-08-02T030000Z.tlbk', uploadTimestamp: Date.parse('2026-08-02T03:04:00Z'), contentLength: 200, contentSha1: 'b'.repeat(40) },
    ], new Date('2026-08-03T04:59:59Z'))).toEqual({ healthy: true, reason: 'fresh' });
    expect(remoteBackupFreshness([], new Date('2026-08-03T05:00:01Z'))).toEqual({ healthy: false, reason: 'missing' });
  });

  it('does not treat a non-encrypted daily object as a successful backup', () => {
    expect(remoteBackupFreshness([
      { fileId: 'plaintext', fileName: 'production/daily/recent.sql', uploadTimestamp: Date.parse('2026-08-03T04:00:00Z'), contentLength: 10, contentSha1: 'a'.repeat(40) },
    ], new Date('2026-08-03T04:30:00Z'))).toEqual({ healthy: false, reason: 'missing' });
  });

  it('reports safe metadata for the newest encrypted daily object', () => {
    expect(safeRemoteBackupStatus([
      { fileId: 'private-id', fileName: 'production/daily/2026-08-02T030000Z.tlbk', uploadTimestamp: Date.parse('2026-08-02T03:00:00Z'), contentLength: 1234, contentSha1: 'c'.repeat(40) },
    ], new Date('2026-08-02T04:00:00Z'))).toEqual({
      healthy: true,
      reason: 'fresh',
      object: {
        key: 'production/daily/2026-08-02T030000Z.tlbk',
        uploadedAt: '2026-08-02T03:00:00.000Z',
        bytes: 1234,
        providerSha1: 'c'.repeat(40),
      },
    });
  });

  it('accepts only canonical daily keys that name a real UTC time', () => {
    expect(dailyKeyTime(DAILY_KEY, 'production')).toBe(Date.parse('2026-08-02T03:00:00Z'));
    for (const key of [
      'production/daily/2026-08-02T030000Z.tlbk.manifest.json',
      'production/daily/2026-08-02T03:00:00Z.tlbk',
      'production/daily/2026-08-02T030000.000Z.tlbk',
      'production/daily/2026-02-30T030000Z.tlbk',
      'production/daily/2026-08-02T250000Z.tlbk',
      'production/daily/x/2026-08-02T030000Z.tlbk',
      'production/daily/2026-08-02T030000Z.tlbk\n',
      ' production/daily/2026-08-02T030000Z.tlbk',
      'production/weekly/2026-08-02T030000Z.tlbk',
      'staging/daily/2026-08-02T030000Z.tlbk',
      'other/daily/2026-08-02T030000Z.tlbk',
    ]) {
      expect(dailyKeyTime(key, 'production'), key).toBeUndefined();
    }
  });

  it('ignores a daily key whose upload time does not follow the time it names', () => {
    const at = (uploadedAt: string, now = NOW) => remoteBackupFreshness([listed(DAILY_KEY, envelope(), uploadedAt)], now);
    expect(at('2026-08-02T03:00:00Z')).toEqual({ healthy: true, reason: 'fresh' });
    expect(at('2026-08-02T04:00:00Z')).toEqual({ healthy: true, reason: 'fresh' });
    // Uploaded over an hour after the run its key names, or before that run began.
    expect(at('2026-08-02T04:00:01Z', new Date('2026-08-02T05:00:00Z'))).toEqual({ healthy: false, reason: 'missing' });
    expect(at('2026-08-02T02:54:59Z')).toEqual({ healthy: false, reason: 'missing' });
    // An old object re-uploaded under a fresh-looking name is not a fresh backup, and neither is a future one.
    expect(remoteBackupFreshness([listed('production/daily/2026-07-01T030000Z.tlbk', envelope(), '2026-08-02T03:02:00Z')], NOW)).toEqual({ healthy: false, reason: 'missing' });
    expect(remoteBackupFreshness([listed('production/daily/2026-08-03T030000Z.tlbk', envelope(), '2026-08-03T03:02:00Z')], NOW)).toEqual({ healthy: false, reason: 'missing' });
  });

  it('measures freshness from the time in the key', () => {
    const objects = [listed('production/daily/2026-08-01T030000Z.tlbk', envelope(), '2026-08-01T03:59:00Z')];
    expect(remoteBackupFreshness(objects, new Date('2026-08-02T05:00:00Z'))).toEqual({ healthy: true, reason: 'fresh' });
    expect(remoteBackupFreshness(objects, new Date('2026-08-02T05:00:01Z'))).toEqual({ healthy: false, reason: 'stale' });
  });

  it('ignores a daily object too small or too large to be an encrypted archive', () => {
    const sized = (contentLength: number) => remoteBackupFreshness([{ ...listed(DAILY_KEY, envelope()), contentLength }], NOW);
    expect(sized(33)).toEqual({ healthy: false, reason: 'missing' });
    expect(sized(34)).toEqual({ healthy: true, reason: 'fresh' });
    expect(sized(MAX_CIPHERTEXT_BYTES)).toEqual({ healthy: true, reason: 'fresh' });
    expect(sized(MAX_CIPHERTEXT_BYTES + 1)).toEqual({ healthy: false, reason: 'missing' });
    expect(sized(34.5)).toEqual({ healthy: false, reason: 'missing' });
  });

  it('downloads the newest daily backup with a size cap and passes a framed envelope without a manifest key', async () => {
    const bytes = envelope();
    const { storage, downloads } = remote({ 'production/daily/2026-08-01T030000Z.tlbk': Buffer.from('older'), [DAILY_KEY]: bytes });
    await expect(verifyRemoteBackup({ storage, now: NOW })).resolves.toEqual({
      healthy: true,
      reason: 'fresh',
      object: { key: DAILY_KEY, uploadedAt: '2026-08-02T03:02:00.000Z', bytes: bytes.length, providerSha1: createHash('sha1').update(bytes).digest('hex') },
      envelope: 'valid',
      manifest: 'not-configured',
    });
    expect(downloads).toEqual([{ key: DAILY_KEY, maxBytes: MAX_CIPHERTEXT_BYTES }]);
  });

  it('fails a fresh daily object that is not a framed encrypted backup', async () => {
    const wrongHeader = Buffer.concat([Buffer.from('PGDMP'), randomBytes(60)]);
    await expect(verifyRemoteBackup({ ...remote({ [DAILY_KEY]: wrongHeader }), now: NOW }))
      .resolves.toMatchObject({ healthy: false, reason: 'invalid', envelope: 'invalid' });
    // The download no longer matches the listing it was chosen by.
    const swapped = remote({ [DAILY_KEY]: envelope() });
    swapped.storage.download = async () => envelope().subarray(0, 40);
    await expect(verifyRemoteBackup({ ...swapped, now: NOW })).resolves.toMatchObject({ healthy: false, reason: 'invalid', envelope: 'invalid' });
    const failing = remote({ [DAILY_KEY]: envelope() });
    failing.storage.download = async () => { throw new Error('Backblaze download exceeds the download size limit'); };
    await expect(verifyRemoteBackup({ ...failing, now: NOW })).resolves.toMatchObject({ healthy: false, reason: 'invalid', envelope: 'invalid' });
  });

  it('does not download anything when no fresh canonical backup exists', async () => {
    const stale = remote({ 'production/daily/2026-07-01T030000Z.tlbk': envelope() }, '2026-07-01T03:02:00Z');
    await expect(verifyRemoteBackup({ ...stale, now: NOW })).resolves.toMatchObject({ healthy: false, reason: 'stale' });
    expect(stale.downloads).toEqual([]);
  });

  it('with a manifest key, requires a signed manifest naming exactly the downloaded backup', async () => {
    const bytes = envelope();
    const verified = remote({ [DAILY_KEY]: bytes, [manifestKeyFor(DAILY_KEY)]: manifestFor(bytes) });
    await expect(verifyRemoteBackup({ ...verified, now: NOW, manifestHmacKey: HMAC_KEY }))
      .resolves.toMatchObject({ healthy: true, reason: 'fresh', envelope: 'valid', manifest: 'verified' });
    expect(verified.downloads.map((download) => download.maxBytes)).toEqual([MAX_CIPHERTEXT_BYTES, 4096]);

    const other = envelope();
    const tampered = JSON.parse(manifestFor(bytes).toString()) as Record<string, unknown>;
    tampered.ciphertextBytes = bytes.length + 1;
    const cases: Record<string, Record<string, Buffer>> = {
      'no manifest': { [DAILY_KEY]: bytes },
      'signed with another key': { [DAILY_KEY]: bytes, [manifestKeyFor(DAILY_KEY)]: manifestFor(bytes, DAILY_KEY, 'another-synthetic-key-0123456789abcdef') },
      'signed for other bytes': { [DAILY_KEY]: bytes, [manifestKeyFor(DAILY_KEY)]: manifestFor(other) },
      'signed for another object': { [DAILY_KEY]: bytes, [manifestKeyFor(DAILY_KEY)]: manifestFor(bytes, 'production/daily/2026-08-01T030000Z.tlbk') },
      'edited after signing': { [DAILY_KEY]: bytes, [manifestKeyFor(DAILY_KEY)]: Buffer.from(JSON.stringify(tampered)) },
      'not JSON': { [DAILY_KEY]: bytes, [manifestKeyFor(DAILY_KEY)]: Buffer.from('not json') },
    };
    for (const [name, files] of Object.entries(cases)) {
      await expect(verifyRemoteBackup({ ...remote(files), now: NOW, manifestHmacKey: HMAC_KEY }), name)
        .resolves.toMatchObject({ healthy: false, reason: 'invalid', envelope: 'valid', manifest: 'invalid' });
    }
  });

  it('refuses a manifest key shorter than 32 characters', async () => {
    expect(() => requireManifestHmacKey('x'.repeat(31))).toThrow('at least 32 characters');
    expect(requireManifestHmacKey('x'.repeat(32))).toBe('x'.repeat(32));
    await expect(verifyRemoteBackup({ ...remote({ [DAILY_KEY]: envelope() }), now: NOW, manifestHmacKey: 'short' })).rejects.toThrow('at least 32 characters');
    expect(manifestVerifies(manifestFor(envelope()), { key: DAILY_KEY, ciphertextSha256: '0'.repeat(64), ciphertextBytes: 1 }, HMAC_KEY)).toBe(false);
  });
});
