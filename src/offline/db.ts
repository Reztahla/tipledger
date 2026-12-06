import Dexie, { type Table } from 'dexie';

export type StoredDraftRecord = {
  key: string;
  version: number;
  draft: unknown;
  updatedAt: number;
};

/**
 * Records kept beside an edit draft in the same table. The draft record keeps
 * the four fields above, which is all a previous build's parser accepts.
 */
type StoredCompanionRecord = StoredDraftRecord & {
  /** Metadata record: shift version a resolved draft was made against. Omitted on unresolved drafts so older builds never delete them on `acceptVersion` or load. */
  baseVersion?: number;
  /** Metadata record of an unresolved draft: the older shift version that was rejected before conflict review. */
  rejectedVersion?: number;
  /** Metadata record: `updatedAt` revision of the draft `baseVersion` describes. */
  revision?: number;
  /** Metadata record: the draft still holds values the user has not chosen over a newer saved version. */
  unresolvedConflict?: true;
  /** Metadata record of an unresolved draft: the saved version it is being reviewed against. */
  reviewedVersion?: number;
  /** Accepted-version record: the newest shift version saved from this browser. */
  acceptedVersion?: number;
  /** Tombstone record: highest cleared draft revision for this key so an untouched empty tab cannot resurrect a cleared key. */
  clearedAt?: number;
};

export const DRAFT_TOMBSTONE_KEY_PREFIX = 'tipledger:shift-draft-tombstone:v1';

export function draftTombstoneKey(draftKey: string): string {
  return draftKey.replace(/^tipledger:shift-draft:v1:/i, `${DRAFT_TOMBSTONE_KEY_PREFIX}:`);
}

/** Keys of the records kept beside one shift's edit draft. */
export type DraftVersionGuard = {
  acceptedKey: string;
  metaKey: string;
};

export type DraftSaveGuard = {
  expectedRevision?: number | null;
  /** Required cleared-at tombstone generation when `expectedRevision === null`. */
  expectedClearedAt?: number;
  acceptedKey?: string;
  metaKey?: string;
  baseVersion?: number;
  reviewedVersion?: number;
  unresolvedConflict?: boolean;
};

export type GuardedDraftRecords = {
  record: unknown;
  meta: unknown;
  accepted: unknown;
  tombstone?: unknown;
};

export type DraftStateRecord = {
  record: unknown;
  tombstone: unknown;
};

export type DraftRecordStorage = {
  /**
   * Deletes `key`. When `expectedUpdatedAt` is provided, deletes atomically
   * only if the stored record still has that exact monotonic `updatedAt`
   * revision. Returns the committed `clearedAt` tombstone revision (number)
   * when an existing draft was deleted, `true` when already absent, or `false`
   * when a newer revision was preserved, or when `guard.maxAcceptedVersion` was
   * superseded or `guard.rejectUnresolved` sees an unresolved draft in the same
   * transaction. The metadata record under `metaKey` is deleted with the draft.
   */
  clear(
    key: string,
    expectedUpdatedAt?: number,
    metaKey?: string,
    guard?: { acceptedKey?: string; maxAcceptedVersion?: number; rejectUnresolved?: boolean },
  ): Promise<number | boolean | void>;
  load(key: string): Promise<unknown>;
  /** Reads a draft and its clear-generation tombstone in one read-only transaction. */
  loadWithState?(key: string): Promise<DraftStateRecord>;
  /** Reads a draft, its metadata, its accepted version and its tombstone in one read-only transaction. */
  loadGuarded(key: string, guard: DraftVersionGuard): Promise<GuardedDraftRecords>;
  /**
   * Persists `record` with a strictly monotonic per-key `updatedAt` inside a
   * single transaction and returns the committed `updatedAt` revision.
   * With a `guard`, the same transaction stores metadata alongside the draft;
   * when the accepted version is newer than `reviewedVersion ?? baseVersion`, or
   * when `expectedRevision` is `null` (atomic create-if-absent) and a record
   * already exists, or when `expectedRevision` is a number and does not match
   * the currently stored record's `updatedAt`, nothing is written and `false` is returned.
   */
  save(record: StoredDraftRecord, guard?: DraftSaveGuard): Promise<number | false | void>;
  /**
   * In one transaction, raises the accepted version to at least `version` and
   * deletes the draft under `draftKey`, with its metadata, if it was made
   * against an older shift version. A draft with unresolved conflicts is kept
   * so its unreviewed values are reviewed against the newer version.
   * When `options.preserveOtherRevision` is true, a draft whose revision does
   * not match `options.expectedRevision` is never deleted; instead its metadata
   * is promoted to unresolved (omitting `baseVersion`) so reopen reviews it.
   */
  acceptVersion(
    guard: DraftVersionGuard,
    draftKey: string,
    version: number,
    options?: { preserveOtherRevision?: boolean; expectedRevision?: number },
  ): Promise<void>;
};

class TipLedgerOfflineDatabase extends Dexie {
  drafts!: Table<StoredCompanionRecord, string>;

  constructor() {
    super(DATABASE_NAME);
    this.version(1).stores({ drafts: '&key, updatedAt' });
  }
}

const DATABASE_NAME = 'tipledger-offline';
const CLEAR_ATTEMPTS = 2;
/** Monotonic high-water mark stored in the v1 drafts table so deleting a draft never lets a clock rollback reuse its revision. */
export const DRAFT_CLOCK_KEY = 'tipledger:draft-clock:v1';

let database: TipLedgerOfflineDatabase | undefined;

function openDatabase(): TipLedgerOfflineDatabase {
  database ??= new TipLedgerOfflineDatabase();
  return database;
}

export class DraftCleanupError extends Error {
  constructor(cause: unknown) {
    super('draft_cleanup_failed', { cause });
    this.name = 'DraftCleanupError';
  }
}

export type DraftCleanupOptions = {
  /**
   * Asked before each destructive step. Returning false stops a cleanup that a
   * newer session has overtaken, so it can't erase that session's drafts.
   */
  shouldProceed?: () => boolean;
};

function supportsIndexedDb(): boolean {
  try {
    return typeof globalThis.indexedDB !== 'undefined';
  } catch {
    return false;
  }
}

/**
 * Erases every stored draft: clears the table, retries once, then falls back
 * to deleting the database. Resolves 'cleared' once nothing is left and
 * 'superseded' if `shouldProceed` stopped it; rejects with DraftCleanupError
 * when the browser would not erase the drafts.
 */
export async function clearAllDraftRecords(options: DraftCleanupOptions = {}): Promise<'cleared' | 'superseded'> {
  if (!supportsIndexedDb()) {
    return 'cleared';
  }
  const shouldProceed = options.shouldProceed ?? (() => true);

  for (let attempt = 0; attempt < CLEAR_ATTEMPTS; attempt += 1) {
    try {
      const db = openDatabase();
      const outcome = await db.transaction('rw', db.drafts, async () => {
        if (!shouldProceed()) {
          return 'superseded' as const;
        }
        await db.drafts.clear();
        return 'cleared' as const;
      });
      return outcome;
    } catch {
      // Retried, then handed to the fallback below.
    }
  }

  if (!shouldProceed()) {
    return 'superseded';
  }
  try {
    database?.close();
    database = undefined;
    await Dexie.delete(DATABASE_NAME);
    return 'cleared';
  } catch (error) {
    throw new DraftCleanupError(error);
  }
}

/**
 * Deletes the stored drafts whose key `shouldDelete` accepts and keeps the
 * rest, retrying once. Rejects with DraftCleanupError when the browser would
 * not list or delete them.
 */
export async function deleteDraftRecordsWhere(
  shouldDelete: (key: string) => boolean,
  options: DraftCleanupOptions = {},
): Promise<'cleared' | 'superseded'> {
  if (!supportsIndexedDb()) {
    return 'cleared';
  }
  const shouldProceed = options.shouldProceed ?? (() => true);

  let failure: unknown;
  for (let attempt = 0; attempt < CLEAR_ATTEMPTS; attempt += 1) {
    if (!shouldProceed()) {
      return 'superseded';
    }
    try {
      const drafts = openDatabase().drafts;
      const keys = (await drafts.toCollection().primaryKeys()).filter(shouldDelete);
      if (!shouldProceed()) {
        return 'superseded';
      }
      await drafts.bulkDelete(keys);
      return 'cleared';
    } catch (error) {
      failure = error;
    }
  }
  throw new DraftCleanupError(failure);
}

export function getDraftRecordStorage(): DraftRecordStorage | undefined {
  if (!supportsIndexedDb()) {
    return undefined;
  }

  try {
    openDatabase();
    // Reopened on use: the cleanup fallback may have deleted the database.
    return {
      clear: async (key, expectedUpdatedAt, metaKey, guard) => {
        const db = openDatabase();
        return db.transaction('rw', db.drafts, async () => {
          const existing = await db.drafts.get(key);
          if (!existing) {
            if (metaKey !== undefined) await db.drafts.delete(metaKey);
            const tKey = draftTombstoneKey(key);
            if (tKey !== key) {
              const existingTombstone = await db.drafts.get(tKey);
              return existingTombstone?.clearedAt ?? 0;
            }
            return true;
          }
          if (expectedUpdatedAt !== undefined && existing.updatedAt !== expectedUpdatedAt) {
            return false;
          }
          if (guard?.acceptedKey !== undefined && guard.maxAcceptedVersion !== undefined) {
            const accepted = await db.drafts.get(guard.acceptedKey);
            if ((accepted?.acceptedVersion ?? -1) > guard.maxAcceptedVersion) {
              return false;
            }
          }
          if (guard?.rejectUnresolved && metaKey !== undefined) {
            const meta = await db.drafts.get(metaKey);
            if (meta?.revision === existing.updatedAt && meta.unresolvedConflict === true) {
              return false;
            }
          }
          const clock = await db.drafts.get(DRAFT_CLOCK_KEY);
          if (existing.updatedAt > (clock?.updatedAt ?? -1)) {
            await db.drafts.put({ key: DRAFT_CLOCK_KEY, version: 1, draft: null, updatedAt: existing.updatedAt });
          }
          const tKey = draftTombstoneKey(key);
          let clearedAt: number | undefined;
          if (tKey !== key) {
            const prevTombstone = await db.drafts.get(tKey);
            clearedAt = Math.max(existing.updatedAt, (prevTombstone?.clearedAt ?? 0) + 1);
            await db.drafts.put({ key: tKey, version: 1, draft: null, updatedAt: 0, clearedAt });
          }
          await db.drafts.delete(key);
          if (metaKey !== undefined) await db.drafts.delete(metaKey);
          return clearedAt ?? true;
        });
      },
      load: async (key) => openDatabase().drafts.get(key),
      loadWithState: async (key) => {
        const db = openDatabase();
        const tKey = draftTombstoneKey(key);
        return db.transaction('r', db.drafts, async () => ({
          record: await db.drafts.get(key),
          tombstone: tKey !== key ? await db.drafts.get(tKey) : undefined,
        }));
      },
      loadGuarded: async (key, guard) => {
        const db = openDatabase();
        const tKey = draftTombstoneKey(key);
        return db.transaction('r', db.drafts, async () => ({
          record: await db.drafts.get(key),
          meta: await db.drafts.get(guard.metaKey),
          accepted: await db.drafts.get(guard.acceptedKey),
          tombstone: tKey !== key ? await db.drafts.get(tKey) : undefined,
        }));
      },
      save: async (record, guard) => {
        const db = openDatabase();
        return db.transaction('rw', db.drafts, async () => {
          if (guard?.acceptedKey !== undefined && guard.baseVersion !== undefined) {
            const accepted = await db.drafts.get(guard.acceptedKey);
            const acceptedVersion = accepted?.acceptedVersion ?? -1;
            if ((guard.reviewedVersion ?? guard.baseVersion) < acceptedVersion) {
              return false;
            }
          }
          const existing = await db.drafts.get(record.key);
          if (guard?.expectedRevision !== undefined) {
            if (guard.expectedRevision === null) {
              if (existing !== undefined) {
                return false;
              }
              if (guard.expectedClearedAt !== undefined) {
                const tKey = draftTombstoneKey(record.key);
                const tombstone = tKey !== record.key ? await db.drafts.get(tKey) : undefined;
                if ((tombstone?.clearedAt ?? 0) !== guard.expectedClearedAt) {
                  return false;
                }
              }
            } else if (existing === undefined || existing.updatedAt !== guard.expectedRevision) {
              return false;
            }
          }
          const clock = await db.drafts.get(DRAFT_CLOCK_KEY);
          const updatedAt = Math.max(
            record.updatedAt,
            (existing?.updatedAt ?? -1) + 1,
            (clock?.updatedAt ?? -1) + 1,
          );
          await db.drafts.put({ key: DRAFT_CLOCK_KEY, version: 1, draft: null, updatedAt });
          await db.drafts.put({ key: record.key, version: record.version, draft: record.draft, updatedAt });
          if (guard?.metaKey !== undefined && guard.baseVersion !== undefined) {
            if (guard.unresolvedConflict) {
              // Omit `baseVersion` on unresolved drafts: older builds (including deployed 19d9c91)
              // treat `baseVersion === undefined` as non-deletable in both `acceptVersion` and load
              // cleanup, while still forcing conflict review before any save can proceed.
              await db.drafts.put({
                key: guard.metaKey,
                version: 1,
                draft: null,
                updatedAt: 0,
                revision: updatedAt,
                unresolvedConflict: true as const,
                rejectedVersion: guard.baseVersion,
                ...(guard.reviewedVersion !== undefined ? { reviewedVersion: guard.reviewedVersion } : {}),
              });
            } else {
              await db.drafts.put({ key: guard.metaKey, version: 1, draft: null, updatedAt: 0, baseVersion: guard.baseVersion, revision: updatedAt });
            }
          } else if (guard?.metaKey !== undefined) {
            await db.drafts.delete(guard.metaKey);
          }
          return updatedAt;
        });
      },
      acceptVersion: async (guard, draftKey, version, options) => {
        const db = openDatabase();
        await db.transaction('rw', db.drafts, async () => {
          const accepted = await db.drafts.get(guard.acceptedKey);
          const acceptedVersion = Math.max(version, accepted?.acceptedVersion ?? -1);
          if (acceptedVersion !== accepted?.acceptedVersion) {
            await db.drafts.put({ key: guard.acceptedKey, version: 1, draft: null, updatedAt: 0, acceptedVersion });
          }
          const existing = await db.drafts.get(draftKey);
          const meta = await db.drafts.get(guard.metaKey);
          if (!existing) {
            if (meta) await db.drafts.delete(guard.metaKey);
            return;
          }
          // Metadata of another revision says nothing about this draft.
          const current = meta?.revision === existing.updatedAt ? meta : undefined;
          const draftVersion = current?.reviewedVersion ?? current?.baseVersion ?? current?.rejectedVersion;
          if (current?.unresolvedConflict === true) {
            if (current.baseVersion !== undefined) {
              // Migrate legacy unresolved metadata off `baseVersion` so an open 19d9c91 tab cannot delete it.
              const migrated: StoredCompanionRecord = {
                key: current.key,
                version: current.version,
                draft: current.draft,
                updatedAt: current.updatedAt,
                revision: current.revision,
                unresolvedConflict: true,
                rejectedVersion: current.rejectedVersion ?? current.baseVersion,
                ...(current.reviewedVersion !== undefined ? { reviewedVersion: current.reviewedVersion } : {}),
              };
              await db.drafts.put(migrated);
            }
            return;
          }
          if (draftVersion === undefined || draftVersion >= acceptedVersion) {
            return;
          }
          if (options?.preserveOtherRevision && existing.updatedAt !== options.expectedRevision && current) {
            // Preserve a competing or unread draft revision this save did not own, promoting its
            // metadata to unresolved (without `baseVersion`) so neither this build nor 19d9c91
            // deletes it and reopen presents it for conflict review.
            const preserved: StoredCompanionRecord = {
              key: current.key,
              version: current.version,
              draft: current.draft,
              updatedAt: current.updatedAt,
              revision: current.revision,
              unresolvedConflict: true,
              rejectedVersion: current.rejectedVersion ?? current.baseVersion,
              ...(current.reviewedVersion !== undefined ? { reviewedVersion: current.reviewedVersion } : {}),
            };
            await db.drafts.put(preserved);
            return;
          }
          const clock = await db.drafts.get(DRAFT_CLOCK_KEY);
          if (existing.updatedAt > (clock?.updatedAt ?? -1)) {
            await db.drafts.put({ key: DRAFT_CLOCK_KEY, version: 1, draft: null, updatedAt: existing.updatedAt });
          }
          const tKey = draftTombstoneKey(draftKey);
          if (tKey !== draftKey) {
            const prevTombstone = await db.drafts.get(tKey);
            const clearedAt = Math.max(existing.updatedAt, (prevTombstone?.clearedAt ?? 0) + 1);
            await db.drafts.put({ key: tKey, version: 1, draft: null, updatedAt: 0, clearedAt });
          }
          await db.drafts.delete(draftKey);
          await db.drafts.delete(guard.metaKey);
        });
      },
    };
  } catch {
    return undefined;
  }
}
