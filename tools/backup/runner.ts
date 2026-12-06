import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { B2Object } from './b2';
import { requireOwnedPrivateDirectory, requirePrivateStatusPath } from './config';
import { encryptBackup, type BackupEncryptionManifest } from './crypto';
import { manifestKeyFor, requireManifestHmacKey, signedBackupManifest } from './freshness';
import { retentionPlan, storageKeysForRun } from './retention';
import { markFolderOwner, removeStaleFolders } from './stale-folders';

export interface BackupStorage {
  upload(key: string, bytes: Buffer): Promise<void>;
  /** Stores the signed manifest of an uploaded backup. Needed only when a manifest key is set. */
  uploadManifest?(key: string, bytes: Buffer): Promise<void>;
  list(prefix?: string): Promise<B2Object[]>;
  remove(object: B2Object): Promise<void>;
}

export type BackupStage =
  | 'database-dump'
  | 'database-dump-validation'
  | 'encryption'
  | 'storage-upload-readback'
  | 'retention';

export class BackupStageError extends Error {
  readonly stage: BackupStage;
  readonly detail: unknown;

  constructor(stage: BackupStage, detail: unknown) {
    super(`backup failed during ${stage}`);
    this.name = 'BackupStageError';
    this.stage = stage;
    this.detail = detail;
  }
}

async function runStage<T>(stage: BackupStage, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    throw new BackupStageError(stage, error);
  }
}

type BackupKind = 'scheduled' | 'pre-import' | 'post-import' | 'pre-migration' | 'post-migration' | 'pre-release' | 'post-release';

interface RunBackupOptions {
  environment: 'production' | 'staging';
  kind: BackupKind;
  now: Date;
  key: Buffer;
  workingRoot: string;
  statusPath: string;
  storage: BackupStorage;
  /** TIPLEDGER_BACKUP_MANIFEST_HMAC_KEY. When set, each uploaded backup gets a signed manifest beside it. */
  manifestHmacKey?: string;
  createDump(path: string): Promise<void>;
  /** Removes the `.run-*` folders that killed backups left, and returns how many. */
  removeStaleRunFolders?: (workingRoot: string) => Promise<number>;
  warn?: (line: string) => void;
}

export interface BackupStatus {
  state: 'healthy' | 'failed';
  environment: 'production' | 'staging';
  checkedAt: string;
  latestCompletedAt?: string;
  latestCiphertextSha256?: string;
  latestKeys?: string[];
  history?: Array<{
    completedAt: string;
    kind: BackupKind;
    ciphertextSha256: string;
    plaintextBytes: number;
    ciphertextBytes: number;
    keys: string[];
  }>;
  message: string;
}

/**
 * Replaces the status file through a temporary file with a random name, made
 * with O_EXCL and O_NOFOLLOW so a file or symlink planted under a guessed
 * name is never written through, in a directory no other account can change.
 */
export async function writeStatus(path: string, value: BackupStatus): Promise<void> {
  const target = requirePrivateStatusPath(path);
  const directory = dirname(target);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  requireOwnedPrivateDirectory(directory, 'statusPath directory');
  const temporary = join(directory, `.${basename(target)}.${randomBytes(16).toString('hex')}.tmp`);
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function readHistory(path: string): Promise<NonNullable<BackupStatus['history']>> {
  try {
    const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
    const candidate = raw && typeof raw === 'object' ? (raw as BackupStatus).history : undefined;
    return Array.isArray(candidate) ? candidate.slice(-64) : [];
  } catch {
    return [];
  }
}

function checkpointKeys(environment: 'production' | 'staging', kind: Exclude<BackupKind, 'scheduled'>, now: Date): string[] {
  const timestamp = now.toISOString().replace(/:/g, '').replace(/\.\d{3}Z$/, 'Z');
  return [`${environment}/checkpoints/${timestamp}-${kind}.tlbk`];
}

export async function runBackup(options: RunBackupOptions): Promise<BackupEncryptionManifest> {
  const checkedAt = options.now.toISOString();
  const manifestHmacKey = options.manifestHmacKey === undefined ? undefined : requireManifestHmacKey(options.manifestHmacKey);
  const uploadManifest = options.storage.uploadManifest?.bind(options.storage);
  if (manifestHmacKey && !uploadManifest) throw new Error('backup storage cannot store signed manifests');
  const history = await readHistory(options.statusPath);
  // A killed backup leaves its folder, which can hold the unencrypted dump and
  // the database password. Clearing it must never stop this backup.
  const removeStaleRunFolders = options.removeStaleRunFolders ?? ((root: string) => removeStaleFolders(root, '.run-'));
  try {
    const stale = await removeStaleRunFolders(options.workingRoot);
    if (stale > 0) options.warn?.(`Removed ${stale} backup folder(s) left by an earlier backup that was killed.`);
  } catch {
    options.warn?.('Could not check the working directory for folders left by a killed backup.');
  }
  const runDirectory = await mkdtemp(join(options.workingRoot, '.run-'));
  const dumpPath = join(runDirectory, 'database.dump');
  const encryptedPath = join(runDirectory, 'database.dump.tlbk');
  try {
    // Another backup's sweep keeps a folder whose owner still runs. Without the
    // mark the folder still gets 15 minutes, far longer than a backup takes.
    await markFolderOwner(runDirectory).catch(() => undefined);
    await runStage('database-dump', () => options.createDump(dumpPath));
    await runStage('database-dump-validation', async () => {
      const dumpStat = await stat(dumpPath);
      if (dumpStat.size === 0) throw new Error('logical database dump is empty');
    });

    const manifest = await runStage('encryption', () => encryptBackup(dumpPath, encryptedPath, options.key));
    await rm(dumpPath, { force: true });
    const bytes = await readFile(encryptedPath);
    const keys = await runStage('storage-upload-readback', async () => {
      const runKeys = options.kind === 'scheduled'
        ? storageKeysForRun(
          options.environment,
          options.now,
          (await options.storage.list(`${options.environment}/`)).map((object) => object.fileName),
        )
        : checkpointKeys(options.environment, options.kind, options.now);
      for (const key of runKeys) {
        await options.storage.upload(key, bytes);
        if (manifestHmacKey && uploadManifest) {
          await uploadManifest(manifestKeyFor(key), signedBackupManifest({
            key,
            ciphertextSha256: manifest.ciphertextSha256,
            ciphertextBytes: manifest.ciphertextBytes,
            createdAt: checkedAt,
          }, manifestHmacKey));
        }
      }
      return runKeys;
    });

    if (options.kind === 'scheduled') {
      await runStage('retention', async () => {
        const objects = await options.storage.list(`${options.environment}/`);
        const plan = retentionPlan(objects.map((object) => object.fileName));
        const byName = new Map(objects.map((object) => [object.fileName, object]));
        for (const fileName of plan.remove) {
          const object = byName.get(fileName);
          if (object) await options.storage.remove(object);
          // A removed backup's manifest goes with it.
          const signed = byName.get(manifestKeyFor(fileName));
          if (signed) await options.storage.remove(signed);
        }
      });
    }

    await writeStatus(options.statusPath, {
      state: 'healthy',
      environment: options.environment,
      checkedAt,
      latestCompletedAt: checkedAt,
      latestCiphertextSha256: manifest.ciphertextSha256,
      latestKeys: keys,
      history: [...history, {
        completedAt: checkedAt,
        kind: options.kind,
        ciphertextSha256: manifest.ciphertextSha256,
        plaintextBytes: manifest.plaintextBytes,
        ciphertextBytes: manifest.ciphertextBytes,
        keys,
      }].slice(-64),
      message: 'encrypted off-site backup completed',
    });
    return manifest;
  } catch (error) {
    await writeStatus(options.statusPath, {
      state: 'failed',
      environment: options.environment,
      checkedAt,
      history,
      message: 'backup failed; inspect the private launchd log',
    });
    throw error;
  } finally {
    await rm(runDirectory, { recursive: true, force: true });
  }
}
