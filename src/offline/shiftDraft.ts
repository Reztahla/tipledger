import { z } from 'zod';
import { currentAuthUserId } from '../auth/sessionGeneration';
import {
  DRAFT_CLOCK_KEY,
  DRAFT_TOMBSTONE_KEY_PREFIX,
  deleteDraftRecordsWhere,
  getDraftRecordStorage,
  type DraftCleanupOptions,
  type DraftRecordStorage,
  type DraftVersionGuard,
  type StoredDraftRecord,
} from './db';

export type { DraftRecordStorage } from './db';

export type ShiftDraft = {
  workDate: string;
  segments: Array<{
    start: string;
    end: string;
    role: 'normal' | 'supervisor';
  }>;
  dueBack: string;
  cash: string;
  deduction: string;
  deductionReason: string;
  note: string;
};

type DraftIdentity = {
  authenticatedUserId: string;
  householdId: string;
  /** Editing a saved shift. */
  shiftId?: string;
  /** Logging a planned shift from 7shifts, kept apart from Add shift's draft. */
  plannedShiftId?: string;
};

type DraftPersistenceStatus = 'saved' | 'unavailable';

export type DraftRevision = number;

export type LoadedShiftDraft = {
  draft: ShiftDraft;
  /** Strictly monotonic `updatedAt` revision stored on the v1 record. */
  revision: DraftRevision;
  /** Shift version the edit draft was made against. */
  baseVersion?: number;
  /** Newest version of this shift saved from this browser, if any. */
  acceptedVersion?: number;
  /** The draft was last written while a conflict review still had unresolved fields. */
  unresolvedConflict?: boolean;
  /** Saved version an unresolved draft was being reviewed against; `baseVersion` is then the older rejected version. */
  reviewedVersion?: number;
};

export type DraftWriteOptions = {
  /** Checked immediately before writing or clearing so superseded sessions cannot mutate a newer session's draft. */
  shouldProceed?: () => boolean;
  /** Receives the exact committed revision after a draft write succeeds. */
  onSavedRevision?: (revision: DraftRevision) => void;
  /**
   * Expected stored revision for atomic compare-and-swap deletion or save. When set
   * to a revision, a newer revision written by another form instance or browser tab
   * is preserved; when set to `null` on save, the write acts as atomic create-if-absent.
   */
  expectedRevision?: DraftRevision | null;
  /**
   * With `expectedRevision: null`: required clear-generation tombstone observed
   * when this form loaded an absent key, preventing a stale empty form from
   * writing after another tab created and cleared the same key.
   */
  expectedClearedAt?: number;
  /**
   * With `recordAcceptedShiftVersion`: preserve any stored draft whose revision
   * does not match `expectedRevision`, promoting it to unresolved for review on reopen.
   */
  preserveOtherRevision?: boolean;
  /**
   * With `clearDraft` / `clearDraftWithStatus`: refuse to delete when the stored
   * accepted shift version has advanced past `maxAcceptedVersion`.
   */
  maxAcceptedVersion?: number;
  /**
   * With `clearDraft` / `clearDraftWithStatus`: refuse to delete when the stored
   * draft metadata marks it as an unresolved conflict.
   */
  rejectUnresolved?: boolean;
  /**
   * With `clearDraft` / `clearDraftWithStatus`: invoked when the storage
   * transaction completes and preserves a different revision or guarded draft
   * (distinguishing an intentional preservation from a storage failure).
   */
  onPreserved?: () => void;
  /**
   * With `clearDraft` / `clearDraftWithStatus`: receives the exact `clearedAt`
   * tombstone generation committed atomically by this clear transaction.
   */
  onClearedAt?: (clearedAt: number) => void;
  /**
   * Shift version an edit draft is made against. The write is dropped when a
   * newer version of that shift has already been saved from this browser.
   */
  baseVersion?: number;
  /** The draft holds values not yet chosen over a newer saved version, so it must be reviewed again when loaded. */
  unresolvedConflict?: boolean;
  /**
   * With `unresolvedConflict`: the saved version under review. `baseVersion` is then the older
   * rejected version, and the write is dropped only when a version newer than this one was saved.
   */
  reviewedVersion?: number;
};

export type DraftInspection =
  | { status: 'found'; draft: LoadedShiftDraft }
  | { status: 'missing'; clearedAt: number }
  | { status: 'unavailable' };

type ShiftDraftStore = {
  clearDraft(key: string, options?: DraftWriteOptions): Promise<void>;
  clearDraftWithStatus(key: string, options?: DraftWriteOptions): Promise<DraftPersistenceStatus>;
  inspectDraft(key: string): Promise<DraftInspection>;
  loadDraft(key: string): Promise<ShiftDraft | undefined>;
  loadDraftWithRevision(key: string): Promise<LoadedShiftDraft | undefined>;
  recordAcceptedShiftVersion(key: string, version: number, options?: DraftWriteOptions): Promise<DraftPersistenceStatus>;
  saveDraft(key: string, draft: ShiftDraft, options?: DraftWriteOptions): Promise<void>;
  saveDraftWithStatus(key: string, draft: ShiftDraft, options?: DraftWriteOptions): Promise<DraftPersistenceStatus>;
};

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const TIME_VALUE = z.string().regex(/^(?:|(?:[01]\d|2[0-3]):[0-5]\d)$/);
const MONEY_VALUE = z.string().max(32);
const TEXT_VALUE = z.string().max(500);
const ShiftDraftSchema = z.object({
  workDate: z.string().max(10),
  segments: z.array(z.object({
    start: TIME_VALUE,
    end: TIME_VALUE,
    role: z.enum(['normal', 'supervisor']),
  }).strict()).min(1).max(2),
  dueBack: MONEY_VALUE,
  cash: MONEY_VALUE,
  deduction: MONEY_VALUE,
  deductionReason: z.string().max(250),
  note: TEXT_VALUE,
}).strict();

const DraftIdentitySchema = z.object({
  authenticatedUserId: UUID,
  householdId: UUID,
  shiftId: UUID.optional(),
  plannedShiftId: UUID.optional(),
}).strict();

const StoredDraftRecordSchema = z.object({
  key: z.string(),
  version: z.literal(1),
  draft: ShiftDraftSchema,
  updatedAt: z.number().int().nonnegative(),
}).strict();
const SHIFT_VERSION = z.number().int().nonnegative();
const DraftMetaSchema = z.object({
  baseVersion: SHIFT_VERSION.optional(),
  rejectedVersion: SHIFT_VERSION.optional(),
  revision: z.number().int().nonnegative(),
  unresolvedConflict: z.literal(true).optional(),
  reviewedVersion: SHIFT_VERSION.optional(),
}).refine((data) => data.baseVersion !== undefined || data.unresolvedConflict === true);
const AcceptedVersionSchema = z.object({ acceptedVersion: SHIFT_VERSION });
const TombstoneSchema = z.object({ clearedAt: z.number().int().nonnegative() });

const DRAFT_KEY_PREFIX = 'tipledger:shift-draft:v1';
const DRAFT_KEY_PATTERN = new RegExp(
  `^${DRAFT_KEY_PREFIX}:[0-9a-f-]{36}:[0-9a-f-]{36}:(?:new|planned-[0-9a-f-]{36}|[0-9a-f-]{36})$`,
  'i',
);

const ACCEPTED_KEY_PREFIX = 'tipledger:shift-accepted:v1';
const DRAFT_META_KEY_PREFIX = 'tipledger:shift-draft-meta:v1';
const EDIT_DRAFT_KEY_PATTERN = new RegExp(`^${DRAFT_KEY_PREFIX}:([0-9a-f-]{36}:[0-9a-f-]{36}:[0-9a-f-]{36})$`, 'i');
const COMPANION_KEY_PATTERN = new RegExp(
  `^(?:(?:${ACCEPTED_KEY_PREFIX}|${DRAFT_META_KEY_PREFIX}):([0-9a-f-]{36}):[0-9a-f-]{36}:[0-9a-f-]{36}|${DRAFT_TOMBSTONE_KEY_PREFIX}:([0-9a-f-]{36}):[0-9a-f-]{36}:(?:new|planned-[0-9a-f-]{36}|[0-9a-f-]{36}))$`,
  'i',
);

/** Keys of the metadata and accepted-version records of the shift an edit draft belongs to. */
function versionGuardKeys(draftKey: string): DraftVersionGuard | undefined {
  const scope = EDIT_DRAFT_KEY_PATTERN.exec(draftKey)?.[1];
  return scope ? { acceptedKey: `${ACCEPTED_KEY_PREFIX}:${scope}`, metaKey: `${DRAFT_META_KEY_PREFIX}:${scope}` } : undefined;
}

function isDraftKey(key: string): boolean {
  return DRAFT_KEY_PATTERN.test(key);
}

export function createDraftKey(identity: DraftIdentity): string | undefined {
  const parsed = DraftIdentitySchema.safeParse(identity);
  if (!parsed.success) {
    return undefined;
  }

  const { shiftId, plannedShiftId } = parsed.data;
  const target = shiftId ?? (plannedShiftId ? `planned-${plannedShiftId}` : 'new');
  return `${DRAFT_KEY_PREFIX}:${parsed.data.authenticatedUserId}:${parsed.data.householdId}:${target}`;
}

function draftKeyUserId(key: string): string {
  return key.slice(DRAFT_KEY_PREFIX.length + 1, DRAFT_KEY_PREFIX.length + 37).toLowerCase();
}

/**
 * Erases every stored record that is not a draft of `userId`, so no other
 * account's drafts stay in this browser once `userId` is signed in.
 */
export async function clearForeignDraftRecords(
  userId: string,
  options: DraftCleanupOptions = {},
  deleteWhere: typeof deleteDraftRecordsWhere = deleteDraftRecordsWhere,
): Promise<'cleared' | 'superseded'> {
  const owner = userId.toLowerCase();
  return deleteWhere(
    (key) => {
      if (key === DRAFT_CLOCK_KEY) return false;
      const companionMatch = COMPANION_KEY_PATTERN.exec(key);
      const companionOwner = companionMatch?.[1] ?? companionMatch?.[2];
      if (companionOwner) return companionOwner.toLowerCase() !== owner;
      return !isDraftKey(key) || draftKeyUserId(key) !== owner;
    },
    options,
  );
}

type ShiftDraftStoreOptions = {
  /** When given, drafts are only written or cleared for a user this accepts. */
  isActiveUser?: (userId: string) => boolean;
};

export function createShiftDraftStore(
  storage: DraftRecordStorage | undefined = getDraftRecordStorage(),
  options: ShiftDraftStoreOptions = {},
): ShiftDraftStore {
  async function saveDraftWithStatus(
    key: string,
    draft: ShiftDraft,
    writeOptions: DraftWriteOptions = {},
  ): Promise<DraftPersistenceStatus> {
    if (!storage || !isDraftKey(key)) {
      return 'unavailable';
    }
    if (writeOptions.shouldProceed && !writeOptions.shouldProceed()) {
      return 'unavailable';
    }
    // A save still in flight when its user signs out would otherwise land
    // after the sign-out erased the drafts.
    if (options.isActiveUser && !options.isActiveUser(draftKeyUserId(key))) {
      return 'unavailable';
    }

    const parsedDraft = ShiftDraftSchema.safeParse(draft);
    if (!parsedDraft.success) {
      return 'unavailable';
    }

    const guard = versionGuardKeys(key);
    const baseVersion = SHIFT_VERSION.safeParse(writeOptions.baseVersion);
    const unresolvedConflict = writeOptions.unresolvedConflict === true;
    const reviewedVersion = SHIFT_VERSION.safeParse(writeOptions.reviewedVersion);
    const record: StoredDraftRecord = {
      key,
      version: 1,
      draft: parsedDraft.data,
      updatedAt: Date.now(),
    };

    try {
      const saveGuard = (guard || writeOptions.expectedRevision !== undefined || writeOptions.expectedClearedAt !== undefined)
        ? {
          ...(guard ?? {}),
          ...(writeOptions.expectedRevision !== undefined ? { expectedRevision: writeOptions.expectedRevision } : {}),
          ...(writeOptions.expectedClearedAt !== undefined ? { expectedClearedAt: writeOptions.expectedClearedAt } : {}),
          ...(guard && baseVersion.success ? { baseVersion: baseVersion.data, unresolvedConflict, ...(unresolvedConflict && reviewedVersion.success ? { reviewedVersion: reviewedVersion.data } : {}) } : {}),
        }
        : undefined;
      const committed = await storage.save(record, saveGuard);
      if (committed === false) {
        return 'unavailable';
      }
      writeOptions.onSavedRevision?.(typeof committed === 'number' ? committed : record.updatedAt);
      return 'saved';
    } catch {
      return 'unavailable';
    }
  }

  async function inspectDraft(key: string): Promise<DraftInspection> {
    if (!storage || !isDraftKey(key)) {
      return { status: 'unavailable' };
    }

    try {
      const guard = versionGuardKeys(key);
      // One read for all companion records, so an accepted version or clear
      // tombstone recorded by another tab cannot fall between them.
      const stored = guard
        ? await storage.loadGuarded(key, guard)
        : (storage.loadWithState
          ? { ...(await storage.loadWithState(key)), meta: undefined, accepted: undefined }
          : { record: await storage.load(key), tombstone: undefined, meta: undefined, accepted: undefined });
      const tombstone = TombstoneSchema.safeParse(stored.tombstone);
      const clearedAt = tombstone.success ? tombstone.data.clearedAt : 0;
      const record = StoredDraftRecordSchema.safeParse(stored.record);
      if (!record.success || record.data.key !== key) {
        return { status: 'missing', clearedAt };
      }
      const meta = DraftMetaSchema.safeParse(stored.meta);
      const accepted = AcceptedVersionSchema.safeParse(stored.accepted);
      // Metadata of another revision belongs to a draft that was since replaced.
      const current = meta.success && meta.data.revision === record.data.updatedAt ? meta.data : undefined;
      const effectiveBaseVersion = current?.baseVersion ?? current?.rejectedVersion;
      return {
        status: 'found',
        draft: {
          draft: record.data.draft,
          revision: record.data.updatedAt,
          ...(effectiveBaseVersion !== undefined ? { baseVersion: effectiveBaseVersion } : {}),
          ...(current?.unresolvedConflict ? { unresolvedConflict: true } : {}),
          ...(current?.unresolvedConflict && current.reviewedVersion !== undefined ? { reviewedVersion: current.reviewedVersion } : {}),
          ...(accepted.success ? { acceptedVersion: accepted.data.acceptedVersion } : {}),
        },
      };
    } catch {
      return { status: 'unavailable' };
    }
  }

  async function loadDraftWithRevision(key: string): Promise<LoadedShiftDraft | undefined> {
    const inspected = await inspectDraft(key);
    return inspected.status === 'found' ? inspected.draft : undefined;
  }

  async function loadDraft(key: string): Promise<ShiftDraft | undefined> {
    return (await loadDraftWithRevision(key))?.draft;
  }

  async function clearDraftWithStatus(
    key: string,
    writeOptions: DraftWriteOptions = {},
  ): Promise<DraftPersistenceStatus> {
    if (!storage || !isDraftKey(key)) {
      return 'unavailable';
    }
    // A clear started in an older session must never erase a newer session's
    // draft for the same user/household/target key.
    if (writeOptions.shouldProceed && !writeOptions.shouldProceed()) {
      return 'unavailable';
    }
    if (options.isActiveUser && !options.isActiveUser(draftKeyUserId(key))) {
      return 'unavailable';
    }

    try {
      const guardKeys = versionGuardKeys(key);
      const clearGuard = writeOptions.maxAcceptedVersion !== undefined || writeOptions.rejectUnresolved
        ? {
          acceptedKey: guardKeys?.acceptedKey,
          maxAcceptedVersion: writeOptions.maxAcceptedVersion,
          rejectUnresolved: writeOptions.rejectUnresolved,
        }
        : undefined;
      const cleared = await storage.clear(key, writeOptions.expectedRevision ?? undefined, guardKeys?.metaKey, clearGuard);
      if (cleared === false) {
        writeOptions.onPreserved?.();
        return 'unavailable';
      }
      if (typeof cleared === 'number') {
        writeOptions.onClearedAt?.(cleared);
      }
      return 'saved';
    } catch {
      return 'unavailable';
    }
  }

  async function recordAcceptedShiftVersion(
    key: string,
    version: number,
    writeOptions: DraftWriteOptions = {},
  ): Promise<DraftPersistenceStatus> {
    const guard = versionGuardKeys(key);
    if (!storage || !guard || !SHIFT_VERSION.safeParse(version).success) {
      return 'unavailable';
    }
    if (writeOptions.shouldProceed && !writeOptions.shouldProceed()) {
      return 'unavailable';
    }
    if (options.isActiveUser && !options.isActiveUser(draftKeyUserId(key))) {
      return 'unavailable';
    }

    try {
      await storage.acceptVersion(
        guard,
        key,
        version,
        writeOptions.preserveOtherRevision
          ? { preserveOtherRevision: true, expectedRevision: writeOptions.expectedRevision ?? undefined }
          : undefined,
      );
      return 'saved';
    } catch {
      return 'unavailable';
    }
  }

  return {
    recordAcceptedShiftVersion,
    clearDraft: async (key, writeOptions) => {
      await clearDraftWithStatus(key, writeOptions);
    },
    clearDraftWithStatus,
    inspectDraft,
    loadDraft,
    loadDraftWithRevision,
    saveDraft: async (key, draft, writeOptions) => {
      await saveDraftWithStatus(key, draft, writeOptions);
    },
    saveDraftWithStatus,
  };
}

const defaultDraftStore = createShiftDraftStore(getDraftRecordStorage(), {
  isActiveUser: (userId) => currentAuthUserId()?.toLowerCase() === userId,
});

export async function saveDraft(key: string, draft: ShiftDraft, options?: DraftWriteOptions): Promise<void> {
  await defaultDraftStore.saveDraft(key, draft, options);
}

export async function saveDraftWithStatus(
  key: string,
  draft: ShiftDraft,
  options?: DraftWriteOptions,
): Promise<DraftPersistenceStatus> {
  return defaultDraftStore.saveDraftWithStatus(key, draft, options);
}

export async function loadDraft(key: string): Promise<ShiftDraft | undefined> {
  return defaultDraftStore.loadDraft(key);
}

export async function loadDraftWithRevision(key: string): Promise<LoadedShiftDraft | undefined> {
  return defaultDraftStore.loadDraftWithRevision(key);
}

export async function inspectDraft(key: string): Promise<DraftInspection> {
  return defaultDraftStore.inspectDraft(key);
}

export async function clearDraft(key: string, options?: DraftWriteOptions): Promise<void> {
  await defaultDraftStore.clearDraft(key, options);
}

export async function clearDraftWithStatus(
  key: string,
  options?: DraftWriteOptions,
): Promise<DraftPersistenceStatus> {
  return defaultDraftStore.clearDraftWithStatus(key, options);
}

/**
 * Records that `version` of the shift behind edit draft `key` was saved from
 * this browser. Its drafts made against an older version are deleted and can
 * no longer be written, even by a write that was already in flight.
 */
export async function recordAcceptedShiftVersion(
  key: string,
  version: number,
  options?: DraftWriteOptions,
): Promise<DraftPersistenceStatus> {
  return defaultDraftStore.recordAcceptedShiftVersion(key, version, options);
}
