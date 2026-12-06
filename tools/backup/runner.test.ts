import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { manifestVerifies } from './freshness';
import { runBackup, writeStatus, type BackupStatus, type BackupStorage } from './runner';
import { markFolderOwner, STALE_FOLDER_MS } from './stale-folders';

const NO_STORAGE: BackupStorage = { upload: async () => {}, list: async () => [], remove: async () => {} };

describe('backup runner', () => {
  it('encrypts before upload, records hashes, prunes retention, and removes plaintext temp files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-run-'));
    const statusPath = join(root, 'status.json');
    const uploads: Array<{ key: string; bytes: Buffer }> = [];
    const removed: string[] = [];
    const storage: BackupStorage = {
      async upload(key, bytes) { uploads.push({ key, bytes }); },
      async list() {
        return [
          ...Array.from({ length: 15 }, (_, index) => `production/daily/2026-07-${String(31 - index).padStart(2, '0')}T030000Z.tlbk`),
          'production/weekly/2026-W31.tlbk',
        ].map((fileName, index) => ({
          fileId: `id-${index}`,
          fileName,
          uploadTimestamp: index,
          contentLength: 1,
          contentSha1: 'a'.repeat(40),
        }));
      },
      async remove(object) { removed.push(object.fileName); },
    };

    const result = await runBackup({
      environment: 'production',
      kind: 'scheduled',
      now: new Date('2026-08-02T03:00:00Z'),
      key: randomBytes(32),
      workingRoot: root,
      statusPath,
      storage,
      async createDump(path) { await writeFile(path, Buffer.from('PGDMP private fixture'), { mode: 0o600 }); },
    });

    // This week's copy already exists, so only the daily and the month's first copy upload.
    expect(uploads.map((upload) => upload.key)).toEqual([
      'production/daily/2026-08-02T030000Z.tlbk',
      'production/monthly/2026-08.tlbk',
    ]);
    expect(uploads.every((upload) => upload.bytes.subarray(0, 5).toString() === 'TLBK1')).toBe(true);
    expect(uploads.every((upload) => !upload.bytes.includes(Buffer.from('private fixture')))).toBe(true);
    expect(removed).toHaveLength(1);
    expect(result.ciphertextSha256).toMatch(/^[a-f0-9]{64}$/);
    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>;
    expect(status.state).toBe('healthy');
    expect(status.latestCiphertextSha256).toBe(result.ciphertextSha256);
    expect(status.history).toEqual([expect.objectContaining({
      completedAt: '2026-08-02T03:00:00.000Z',
      ciphertextSha256: result.ciphertextSha256,
      kind: 'scheduled',
    })]);
    expect((await readdir(root)).sort()).toEqual(['status.json']);
  });

  it('records a visible failed state without retaining a partial dump', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-failure-'));
    const statusPath = join(root, 'status.json');
    const storage: BackupStorage = { upload: async () => {}, list: async () => [], remove: async () => {} };

    await expect(runBackup({
      environment: 'production',
      kind: 'scheduled',
      now: new Date('2026-08-03T03:00:00Z'),
      key: randomBytes(32),
      workingRoot: root,
      statusPath,
      storage,
      async createDump() { throw new Error('safe test failure'); },
    })).rejects.toThrow('backup failed during database-dump');

    const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>;
    expect(status.state).toBe('failed');
    expect(status.message).toBe('backup failed; inspect the private launchd log');
    expect((await readdir(root)).sort()).toEqual(['status.json']);
  });

  it('first removes the folders of killed backups, keeps a running backup\'s, and says so', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-sweep-'));
    const finished = spawnSync(process.execPath, ['-e', '']).pid;
    for (const name of ['.run-killed', '.run-running', '.run-unmarked-old', '.restore-drill']) await mkdir(join(root, name));
    await writeFile(join(root, '.run-killed', 'database.dump'), 'PGDMP fixture');
    await markFolderOwner(join(root, '.run-killed'), finished);
    await markFolderOwner(join(root, '.run-running'));
    const old = new Date(Date.now() - STALE_FOLDER_MS - 60_000);
    await utimes(join(root, '.run-unmarked-old'), old, old);
    const warnings: string[] = [];
    let marked = false;

    await runBackup({
      environment: 'production',
      kind: 'pre-release',
      now: new Date('2026-08-04T03:00:00Z'),
      key: randomBytes(32),
      workingRoot: root,
      statusPath: join(root, 'status.json'),
      storage: NO_STORAGE,
      async createDump(path) {
        const owner = join(dirname(path), 'owner.pid');
        marked = existsSync(owner) && (await readFile(owner, 'utf8')).startsWith(`${process.pid} `);
        await writeFile(path, Buffer.from('PGDMP synthetic fixture'), { mode: 0o600 });
      },
      warn: (line) => warnings.push(line),
    });

    expect(warnings).toEqual(['Removed 2 backup folder(s) left by an earlier backup that was killed.']);
    expect(marked).toBe(true);
    expect((await readdir(root)).sort()).toEqual(['.restore-drill', '.run-running', 'status.json']);
  });

  it('still backs up when it cannot check for folders a killed backup left', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-sweep-failure-'));
    const warnings: string[] = [];

    const manifest = await runBackup({
      environment: 'production',
      kind: 'pre-release',
      now: new Date('2026-08-05T03:00:00Z'),
      key: randomBytes(32),
      workingRoot: root,
      statusPath: join(root, 'status.json'),
      storage: NO_STORAGE,
      async createDump(path) { await writeFile(path, Buffer.from('PGDMP synthetic fixture'), { mode: 0o600 }); },
      removeStaleRunFolders: async () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); },
      warn: (line) => warnings.push(line),
    });

    expect(manifest.ciphertextSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(warnings).toEqual(['Could not check the working directory for folders left by a killed backup.']);
    expect((await readdir(root)).sort()).toEqual(['status.json']);
  });

  const STATUS: BackupStatus = { state: 'healthy', environment: 'production', checkedAt: '2026-08-02T03:00:00.000Z', message: 'encrypted off-site backup completed', history: [] };

  it('replaces the status file through a private, randomly named temporary file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-status-'));
    const statusPath = join(root, 'status.json');
    const victim = join(root, 'victim');
    await writeFile(victim, 'untouched');
    // The old predictable name, planted as a symlink, is neither written through nor removed.
    await symlink(victim, `${statusPath}.tmp`);
    await writeFile(statusPath, 'old', { mode: 0o644 });

    await writeStatus(statusPath, STATUS);
    await writeStatus(statusPath, { ...STATUS, state: 'failed' });

    expect(JSON.parse(await readFile(statusPath, 'utf8'))).toMatchObject({ state: 'failed' });
    expect((await lstat(statusPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(victim, 'utf8')).toBe('untouched');
    expect(await readlink(`${statusPath}.tmp`)).toBe(victim);
    expect((await readdir(root)).sort()).toEqual(['status.json', 'status.json.tmp', 'victim']);
  });

  it('replaces a symlink planted at the status path instead of writing through it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-status-link-'));
    const statusPath = join(root, 'status.json');
    const victim = join(root, 'victim');
    await writeFile(victim, 'untouched');
    await symlink(victim, statusPath);

    await writeStatus(statusPath, STATUS);

    expect((await lstat(statusPath)).isFile()).toBe(true);
    expect(await readFile(victim, 'utf8')).toBe('untouched');
  });

  it('refuses to write status into a relative, symlinked or shared directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-status-unsafe-'));
    const shared = join(root, 'shared');
    await mkdir(shared, { mode: 0o700 });
    await symlink(shared, join(root, 'link'));
    await expect(writeStatus('status.json', STATUS)).rejects.toThrow('absolute path');
    await expect(writeStatus(join(root, 'link', 'status.json'), STATUS)).rejects.toThrow('not a symlink');
    await chmod(shared, 0o777);
    await expect(writeStatus(join(shared, 'status.json'), STATUS)).rejects.toThrow('owned by the current user');
    expect(await readdir(shared)).toEqual([]);
    await expect(runBackup({
      environment: 'production', kind: 'scheduled', now: new Date('2026-08-02T03:00:00Z'), key: randomBytes(32),
      workingRoot: root, statusPath: join(shared, 'status.json'), storage: NO_STORAGE,
      async createDump(path) { await writeFile(path, Buffer.from('PGDMP private fixture'), { mode: 0o600 }); },
    })).rejects.toThrow();
    expect(await readdir(shared)).toEqual([]);
  });

  it('uploads a signed manifest beside each backup when a manifest key is set, and none otherwise', async () => {
    const hmacKey = 'synthetic-manifest-key-0123456789abcdef';
    const run = async (manifestHmacKey?: string) => {
      const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-manifest-'));
      const order: string[] = [];
      const uploads = new Map<string, Buffer>();
      const manifests = new Map<string, Buffer>();
      const removed: string[] = [];
      const storage: BackupStorage = {
        async upload(key, bytes) { order.push(key); uploads.set(key, bytes); },
        async uploadManifest(key, bytes) { order.push(key); manifests.set(key, bytes); },
        async list() {
          const old = Array.from({ length: 15 }, (_, index) => `production/daily/2026-07-${String(31 - index).padStart(2, '0')}T030000Z.tlbk`);
          return [...old, ...old.map((name) => `${name}.manifest.json`), 'production/weekly/2026-W31.tlbk', 'production/monthly/2026-08.tlbk']
            .map((fileName, index) => ({ fileId: `id-${index}`, fileName, uploadTimestamp: index, contentLength: 1, contentSha1: 'a'.repeat(40) }));
        },
        async remove(object) { removed.push(object.fileName); },
      };
      await runBackup({
        environment: 'production', kind: 'scheduled', now: new Date('2026-08-02T03:00:00Z'), key: randomBytes(32),
        workingRoot: root, statusPath: join(root, 'status.json'), storage, manifestHmacKey,
        async createDump(path) { await writeFile(path, Buffer.from('PGDMP private fixture'), { mode: 0o600 }); },
      });
      return { order, uploads, manifests, removed };
    };

    const signed = await run(hmacKey);
    const key = 'production/daily/2026-08-02T030000Z.tlbk';
    expect(signed.order).toEqual([key, `${key}.manifest.json`]);
    const bytes = signed.uploads.get(key) as Buffer;
    const manifest = signed.manifests.get(`${key}.manifest.json`) as Buffer;
    const expected = { key, ciphertextSha256: createHash('sha256').update(bytes).digest('hex'), ciphertextBytes: bytes.length };
    expect(manifestVerifies(manifest, expected, hmacKey)).toBe(true);
    expect(manifestVerifies(manifest, { ...expected, ciphertextBytes: bytes.length + 1 }, hmacKey)).toBe(false);
    expect(manifest.toString()).not.toContain(hmacKey);
    // Retention removes the oldest daily copy and its manifest together.
    expect(signed.removed).toEqual(['production/daily/2026-07-17T030000Z.tlbk', 'production/daily/2026-07-17T030000Z.tlbk.manifest.json']);

    const unsigned = await run();
    expect(unsigned.order).toEqual([key]);
    expect(unsigned.manifests.size).toBe(0);
  });

  it('refuses a short manifest key or storage that cannot hold manifests before dumping', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tipledger-backup-manifest-key-'));
    let dumped = false;
    const options = {
      environment: 'production' as const, kind: 'scheduled' as const, now: new Date('2026-08-02T03:00:00Z'), key: randomBytes(32),
      workingRoot: root, statusPath: join(root, 'status.json'),
      async createDump() { dumped = true; },
    };
    await expect(runBackup({ ...options, storage: NO_STORAGE, manifestHmacKey: 'short' })).rejects.toThrow('at least 32 characters');
    await expect(runBackup({ ...options, storage: NO_STORAGE, manifestHmacKey: 'x'.repeat(32) })).rejects.toThrow('signed manifests');
    expect(dumped).toBe(false);
  });
});
