import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  clearForeignDraftRecords,
  createDraftKey,
  createShiftDraftStore,
  type DraftRecordStorage,
  type ShiftDraft,
} from './shiftDraft';
import type { deleteDraftRecordsWhere } from './db';

const authenticatedUserId = '00000000-0000-0000-0000-000000000001';
const householdId = '00000000-0000-0000-0000-000000000100';
const shiftId = '00000000-0000-0000-0000-000000000200';

function draft(overrides: Partial<ShiftDraft> = {}): ShiftDraft {
  return {
    workDate: '2026-08-08',
    segments: [{ start: '17:00', end: '21:50', role: 'normal' }],
    dueBack: '151.44',
    cash: '20.00',
    deduction: '',
    deductionReason: '',
    note: 'Counted before close.',
    ...overrides,
  };
}

type MemoryRecord = { updatedAt?: number; baseVersion?: number; revision?: number; acceptedVersion?: number; unresolvedConflict?: true; reviewedVersion?: number };

function memoryStorage(): DraftRecordStorage & { records: Map<string, unknown>; tombstones: Map<string, number> } {
  const records = new Map<string, unknown>();
  const tombstones = new Map<string, number>();
  const get = (key: string) => records.get(key) as MemoryRecord | undefined;
  return {
    records,
    tombstones,
    async clear(key, expectedUpdatedAt, metaKey, guard) {
      const existing = get(key);
      if (existing && expectedUpdatedAt !== undefined && existing.updatedAt !== expectedUpdatedAt) {
        return false;
      }
      if (existing && guard?.acceptedKey && guard.maxAcceptedVersion !== undefined && (get(guard.acceptedKey)?.acceptedVersion ?? -1) > guard.maxAcceptedVersion) {
        return false;
      }
      if (existing && guard?.rejectUnresolved && metaKey) {
        const meta = get(metaKey);
        if (meta && meta.revision === existing.updatedAt && meta.unresolvedConflict === true) {
          return false;
        }
      }
      let clearedAt: number | undefined;
      if (existing?.updatedAt !== undefined) {
        clearedAt = Math.max(existing.updatedAt, (tombstones.get(key) ?? 0) + 1);
        tombstones.set(key, clearedAt);
      } else {
        clearedAt = tombstones.get(key) ?? 0;
      }
      records.delete(key);
      if (metaKey) records.delete(metaKey);
      return clearedAt;
    },
    async load(key) {
      return records.get(key);
    },
    async loadWithState(key) {
      const clearedAt = tombstones.get(key);
      return {
        record: records.get(key),
        tombstone: clearedAt !== undefined ? { clearedAt } : undefined,
      };
    },
    async loadGuarded(key, guard) {
      const clearedAt = tombstones.get(key);
      return {
        record: records.get(key),
        meta: records.get(guard.metaKey),
        accepted: records.get(guard.acceptedKey),
        tombstone: clearedAt !== undefined ? { clearedAt } : undefined,
      };
    },
    async acceptVersion(guard, draftKey, version, options) {
      const acceptedVersion = Math.max(version, get(guard.acceptedKey)?.acceptedVersion ?? -1);
      records.set(guard.acceptedKey, { key: guard.acceptedKey, version: 1, draft: null, updatedAt: 0, acceptedVersion });
      const existing = get(draftKey);
      const meta = get(guard.metaKey) as ({ baseVersion?: number; rejectedVersion?: number; revision?: number; unresolvedConflict?: true; reviewedVersion?: number } | undefined);
      const current = existing && meta && meta.revision === existing.updatedAt ? meta : undefined;
      if (current?.unresolvedConflict) {
        if (current.baseVersion !== undefined) {
          records.set(guard.metaKey, { key: guard.metaKey, version: 1, draft: null, updatedAt: 0, revision: current.revision, unresolvedConflict: true, rejectedVersion: current.rejectedVersion ?? current.baseVersion, ...(current.reviewedVersion !== undefined ? { reviewedVersion: current.reviewedVersion } : {}) });
        }
        return;
      }
      const draftVersion = current?.reviewedVersion ?? current?.baseVersion ?? current?.rejectedVersion;
      if (existing && draftVersion !== undefined && draftVersion < acceptedVersion) {
        if (options?.preserveOtherRevision && existing.updatedAt !== options.expectedRevision && current) {
          records.set(guard.metaKey, { key: guard.metaKey, version: 1, draft: null, updatedAt: 0, revision: current.revision, unresolvedConflict: true, rejectedVersion: current.rejectedVersion ?? current.baseVersion, ...(current.reviewedVersion !== undefined ? { reviewedVersion: current.reviewedVersion } : {}) });
          return;
        }
        records.delete(draftKey);
        records.delete(guard.metaKey);
      }
    },
    async save(record, guard) {
      if (guard?.acceptedKey && guard.baseVersion !== undefined && (guard.reviewedVersion ?? guard.baseVersion) < (get(guard.acceptedKey)?.acceptedVersion ?? -1)) return false;
      const existing = get(record.key);
      if (guard?.expectedRevision !== undefined) {
        if (guard.expectedRevision === null) {
          if (existing !== undefined) return false;
          if (guard.expectedClearedAt !== undefined && (tombstones.get(record.key) ?? 0) !== guard.expectedClearedAt) {
            return false;
          }
        } else if (existing === undefined || existing.updatedAt !== guard.expectedRevision) {
          return false;
        }
      }
      const updatedAt = Math.max(record.updatedAt, (existing?.updatedAt ?? -1) + 1);
      records.set(record.key, { ...record, updatedAt });
      if (guard?.metaKey) {
        if (guard.baseVersion !== undefined) {
          if (guard.unresolvedConflict) {
            records.set(guard.metaKey, { key: guard.metaKey, version: 1, draft: null, updatedAt: 0, revision: updatedAt, unresolvedConflict: true, rejectedVersion: guard.baseVersion, ...(guard.reviewedVersion !== undefined ? { reviewedVersion: guard.reviewedVersion } : {}) });
          } else {
            records.set(guard.metaKey, { key: guard.metaKey, version: 1, draft: null, updatedAt: 0, baseVersion: guard.baseVersion, revision: updatedAt });
          }
        } else {
          records.delete(guard.metaKey);
        }
      }
      return updatedAt;
    },
  };
}

/** The stored-record parser of the build before base versions, copied as it shipped. */
const PreviousBuildStoredDraftRecordSchema = z.object({
  key: z.string(),
  version: z.literal(1),
  draft: z.object({
    workDate: z.string().max(10),
    segments: z.array(z.object({
      start: z.string().regex(/^(?:|(?:[01]\d|2[0-3]):[0-5]\d)$/),
      end: z.string().regex(/^(?:|(?:[01]\d|2[0-3]):[0-5]\d)$/),
      role: z.enum(['normal', 'supervisor']),
    }).strict()).min(1).max(2),
    dueBack: z.string().max(32),
    cash: z.string().max(32),
    deduction: z.string().max(32),
    deductionReason: z.string().max(250),
    note: z.string().max(500),
  }).strict(),
  updatedAt: z.number().int().nonnegative(),
}).strict();

/** The companion metadata parser of the build before the unresolved mark, copied as it shipped. */
const PreviousBuildDraftMetaSchema = z.object({ baseVersion: z.number().int().nonnegative(), revision: z.number().int().nonnegative() });

describe('shift drafts', () => {
  it('refuses to save a draft for a user who is no longer the active one', async () => {
    const storage = memoryStorage();
    let activeUserId: string | null = authenticatedUserId;
    const store = createShiftDraftStore(storage, { isActiveUser: (userId) => userId === activeUserId });
    const key = createDraftKey({ authenticatedUserId, householdId })!;

    await expect(store.saveDraftWithStatus(key, draft())).resolves.toBe('saved');
    storage.records.clear();

    // A save that lands after sign-out, or after someone else signed in.
    for (const next of [null, '00000000-0000-0000-0000-000000000002']) {
      activeUserId = next;
      await expect(store.saveDraftWithStatus(key, draft())).resolves.toBe('unavailable');
      expect(storage.records.size).toBe(0);
    }

    // A save from a superseded generation for the same active user.
    activeUserId = authenticatedUserId;
    await expect(store.saveDraftWithStatus(key, draft(), { shouldProceed: () => false })).resolves.toBe('unavailable');
    expect(storage.records.size).toBe(0);
  });

  it('refuses to clear a draft for an inactive user or a superseded session generation', async () => {
    const storage = memoryStorage();
    let activeUserId: string | null = authenticatedUserId;
    const store = createShiftDraftStore(storage, { isActiveUser: (userId) => userId === activeUserId });
    const key = createDraftKey({ authenticatedUserId, householdId })!;

    await expect(store.saveDraftWithStatus(key, draft({ note: 'Current session draft' }))).resolves.toBe('saved');

    // Same user signed out and signed back in: a stale continuation with shouldProceed() === false must not erase the new draft.
    await expect(store.clearDraftWithStatus(key, { shouldProceed: () => false })).resolves.toBe('unavailable');
    await expect(store.loadDraft(key)).resolves.toEqual(draft({ note: 'Current session draft' }));

    // Signed out or switched to another user: clear must also refuse.
    for (const next of [null, '00000000-0000-0000-0000-000000000002']) {
      activeUserId = next;
      await expect(store.clearDraftWithStatus(key)).resolves.toBe('unavailable');
    const editKey = createDraftKey({ authenticatedUserId, householdId, shiftId })!;
    await expect(store.recordAcceptedShiftVersion(editKey, 6)).resolves.toBe('unavailable');
    await expect(store.loadDraftWithRevision(editKey)).resolves.toBeUndefined();
      expect(storage.records.has(key)).toBe(true);
    }

    // Current session and active user can still clear normally.
    activeUserId = authenticatedUserId;
    await expect(store.clearDraftWithStatus(key, { shouldProceed: () => true })).resolves.toBe('saved');
    expect(storage.records.has(key)).toBe(false);
  });

  it('prevents one store instance from deleting a newer revision written by another store while preserving the strict v1 record shape', async () => {
    const sharedStorage = memoryStorage();
    const tabA = createShiftDraftStore(sharedStorage);
    const tabB = createShiftDraftStore(sharedStorage);
    const key = createDraftKey({ authenticatedUserId, householdId })!;

    let tabARevision: number | undefined;
    let tabBRevision: number | undefined;
    await expect(tabA.saveDraftWithStatus(key, draft({ note: 'Tab A draft' }), {
      onSavedRevision: (revision) => {
        tabARevision = revision;
      },
    })).resolves.toBe('saved');
    await expect(tabB.saveDraftWithStatus(key, draft({ note: 'Tab B replacement' }), {
      onSavedRevision: (revision) => {
        tabBRevision = revision;
      },
    })).resolves.toBe('saved');

    expect(tabARevision).toBeTypeOf('number');
    expect(tabBRevision).toBeGreaterThan(tabARevision!);
    // Rollback compatibility: persisted v1 record contains only the exact 4 strict fields.
    expect(Object.keys(sharedStorage.records.get(key) as Record<string, unknown>).sort())
      .toEqual(['draft', 'key', 'updatedAt', 'version']);

    // Tab A finishing its earlier save cannot delete Tab B's newer draft revision.
    await expect(tabA.clearDraftWithStatus(key, { expectedRevision: tabARevision })).resolves.toBe('unavailable');
    await expect(tabB.loadDraftWithRevision(key)).resolves.toEqual({
      draft: draft({ note: 'Tab B replacement' }),
      revision: tabBRevision,
    });

    // Any form that loaded or wrote `tabBRevision` can clear it when saving unchanged.
    const reopened = await tabA.loadDraftWithRevision(key);
    expect(reopened?.revision).toBe(tabBRevision);
    await expect(tabA.clearDraftWithStatus(key, { expectedRevision: reopened?.revision })).resolves.toBe('saved');
    expect(sharedStorage.records.has(key)).toBe(false);
  });

  it('erases every record that is not a draft of the signed-in user', async () => {
    const otherUserId = '00000000-0000-0000-0000-000000000002';
    const keys = [
      createDraftKey({ authenticatedUserId, householdId })!,
      createDraftKey({ authenticatedUserId, householdId, shiftId: '00000000-0000-0000-0000-000000000300' })!,
      createDraftKey({ authenticatedUserId: otherUserId, householdId })!,
      createDraftKey({ authenticatedUserId: otherUserId, householdId, plannedShiftId: '00000000-0000-0000-0000-000000000400' })!,
      'not-a-draft-key',
    ];
    const options = { shouldProceed: () => true };
    const deleteWhere = vi.fn<typeof deleteDraftRecordsWhere>(async (shouldDelete) => {
      keys.splice(0, keys.length, ...keys.filter((key) => !shouldDelete(key)));
      return 'cleared' as const;
    });

    await expect(
      clearForeignDraftRecords(authenticatedUserId.toUpperCase(), options, deleteWhere),
    ).resolves.toBe('cleared');
    expect(deleteWhere.mock.calls[0][1]).toBe(options);
    expect(keys).toHaveLength(2);
    expect(keys.every((key) => key.includes(authenticatedUserId))).toBe(true);
  });

  it('reports a failed purge of other accounts\' drafts instead of swallowing it', async () => {
    const failure = new Error('draft_cleanup_failed');
    await expect(
      clearForeignDraftRecords(authenticatedUserId, {}, () => Promise.reject(failure)),
    ).rejects.toBe(failure);
  });

  it('keeps an unsaved new-shift draft separate for each authenticated user and household', async () => {
    const storage = memoryStorage();
    const store = createShiftDraftStore(storage);
    const ownerKey = createDraftKey({ authenticatedUserId, householdId });
    const otherUserKey = createDraftKey({
      authenticatedUserId: '00000000-0000-0000-0000-000000000002',
      householdId,
    });
    const otherHouseholdKey = createDraftKey({
      authenticatedUserId,
      householdId: '00000000-0000-0000-0000-000000000101',
    });

    expect(ownerKey).toBeDefined();
    expect(ownerKey).not.toBe(otherUserKey);
    expect(ownerKey).not.toBe(otherHouseholdKey);

    await store.saveDraft(ownerKey!, draft());

    await expect(store.loadDraft(otherUserKey!)).resolves.toBeUndefined();
    await expect(store.loadDraft(otherHouseholdKey!)).resolves.toBeUndefined();
    await expect(store.loadDraft(ownerKey!)).resolves.toEqual(draft());
  });

  it('uses a distinct local record for editing an existing shift', async () => {
    const storage = memoryStorage();
    const store = createShiftDraftStore(storage);
    const newShiftKey = createDraftKey({ authenticatedUserId, householdId });
    const editShiftKey = createDraftKey({ authenticatedUserId, householdId, shiftId });

    await store.saveDraft(newShiftKey!, draft({ note: 'New record' }));
    await store.saveDraft(editShiftKey!, draft({ note: 'Edit record' }));

    await expect(store.loadDraft(newShiftKey!)).resolves.toEqual(draft({ note: 'New record' }));
    await expect(store.loadDraft(editShiftKey!)).resolves.toEqual(draft({ note: 'Edit record' }));
  });

  it('keeps a planned shift’s draft apart from the new-shift and edit drafts', async () => {
    const storage = memoryStorage();
    const store = createShiftDraftStore(storage);
    const plannedShiftId = '00000000-0000-0000-0000-000000000601';
    const newShiftKey = createDraftKey({ authenticatedUserId, householdId });
    const plannedKey = createDraftKey({ authenticatedUserId, householdId, plannedShiftId });
    const otherPlannedKey = createDraftKey({ authenticatedUserId, householdId, plannedShiftId: '00000000-0000-0000-0000-000000000602' });

    expect(plannedKey).toBeDefined();
    expect(plannedKey).not.toBe(newShiftKey);
    expect(plannedKey).not.toBe(createDraftKey({ authenticatedUserId, householdId, shiftId: plannedShiftId }));
    expect(createDraftKey({ authenticatedUserId, householdId, plannedShiftId: 'not-a-uuid' })).toBeUndefined();

    await store.saveDraft(newShiftKey!, draft({ note: 'Fast entry' }));
    await store.saveDraft(plannedKey!, draft({ note: 'Planned shift' }));

    await expect(store.loadDraft(newShiftKey!)).resolves.toEqual(draft({ note: 'Fast entry' }));
    await expect(store.loadDraft(plannedKey!)).resolves.toEqual(draft({ note: 'Planned shift' }));
    await expect(store.loadDraft(otherPlannedKey!)).resolves.toBeUndefined();
  });

  it('does not restore malformed or obsolete local records', async () => {
    const storage = memoryStorage();
    const store = createShiftDraftStore(storage);
    const key = createDraftKey({ authenticatedUserId, householdId })!;
    storage.records.set(key, {
      key,
      version: 0,
      draft: { accessToken: 'never-store-this' },
      updatedAt: Date.now(),
    });

    await expect(store.loadDraft(key)).resolves.toBeUndefined();
  });

  it('clears a local draft only when asked after a confirmed save', async () => {
    const storage = memoryStorage();
    const store = createShiftDraftStore(storage);
    const key = createDraftKey({ authenticatedUserId, householdId })!;
    await store.saveDraft(key, draft());

    await store.clearDraft(key);

    await expect(store.loadDraft(key)).resolves.toBeUndefined();
  });

  it('fails closed when IndexedDB is unavailable or quota-limited', async () => {
    const unavailable: DraftRecordStorage = {
      async acceptVersion() {
        throw new DOMException('IndexedDB is unavailable.', 'InvalidStateError');
      },
      async clear() {
        throw new DOMException('The quota was exceeded.', 'QuotaExceededError');
      },
      async load() {
        throw new DOMException('IndexedDB is unavailable.', 'InvalidStateError');
      },
      async loadGuarded() {
        throw new DOMException('IndexedDB is unavailable.', 'InvalidStateError');
      },
      async save() {
        throw new DOMException('The quota was exceeded.', 'QuotaExceededError');
      },
    };
    const store = createShiftDraftStore(unavailable);
    const key = createDraftKey({ authenticatedUserId, householdId })!;

    await expect(store.saveDraftWithStatus(key, draft())).resolves.toBe('unavailable');
    await expect(store.loadDraft(key)).resolves.toBeUndefined();
    await expect(store.clearDraftWithStatus(key)).resolves.toBe('unavailable');
  });

  describe('accepted shift versions', () => {
    const editKey = createDraftKey({ authenticatedUserId, householdId, shiftId })!;

    it('drops an edit draft made against an older version than the accepted one and keeps newer ones', async () => {
      const storage = memoryStorage();
      const store = createShiftDraftStore(storage);
      await expect(store.saveDraftWithStatus(editKey, draft({ cash: '50.00' }), { baseVersion: 4 })).resolves.toBe('saved');
      await expect(store.loadDraftWithRevision(editKey)).resolves.toMatchObject({ baseVersion: 4 });

      await expect(store.recordAcceptedShiftVersion(editKey, 6)).resolves.toBe('saved');
      await expect(store.loadDraft(editKey)).resolves.toBeUndefined();

      const onSavedRevision = vi.fn();
      await expect(store.saveDraftWithStatus(editKey, draft({ cash: '50.00' }), { baseVersion: 5, onSavedRevision })).resolves.toBe('unavailable');
      expect(onSavedRevision).not.toHaveBeenCalled();
      await expect(store.loadDraft(editKey)).resolves.toBeUndefined();

      await expect(store.saveDraftWithStatus(editKey, draft({ cash: '45.00' }), { baseVersion: 6 })).resolves.toBe('saved');
      await expect(store.loadDraftWithRevision(editKey)).resolves.toMatchObject({
        draft: draft({ cash: '45.00' }),
        baseVersion: 6,
        acceptedVersion: 6,
      });
    });

    it('never lowers the accepted version and keeps a draft made on it', async () => {
      const storage = memoryStorage();
      const store = createShiftDraftStore(storage);
      await store.recordAcceptedShiftVersion(editKey, 6);
      await store.saveDraft(editKey, draft(), { baseVersion: 6 });
      await store.recordAcceptedShiftVersion(editKey, 5);

      await expect(store.loadDraftWithRevision(editKey)).resolves.toMatchObject({ baseVersion: 6, acceptedVersion: 6 });
    });

    it('keeps accepted versions apart per shift and never guards new or planned shift drafts', async () => {
      const storage = memoryStorage();
      const store = createShiftDraftStore(storage);
      const otherShiftKey = createDraftKey({ authenticatedUserId, householdId, shiftId: '00000000-0000-0000-0000-000000000201' })!;
      const newShiftKey = createDraftKey({ authenticatedUserId, householdId })!;
      await store.recordAcceptedShiftVersion(editKey, 6);

      await expect(store.recordAcceptedShiftVersion(newShiftKey, 6)).resolves.toBe('unavailable');
      await expect(store.saveDraftWithStatus(otherShiftKey, draft(), { baseVersion: 2 })).resolves.toBe('saved');
      await expect(store.saveDraftWithStatus(newShiftKey, draft(), { baseVersion: 0 })).resolves.toBe('saved');
      await expect(store.loadDraftWithRevision(newShiftKey)).resolves.not.toHaveProperty('baseVersion');
    });

    it('does not record an accepted version for a signed-out user or a superseded session', async () => {
      const storage = memoryStorage();
      const store = createShiftDraftStore(storage, { isActiveUser: () => false });
      await expect(store.recordAcceptedShiftVersion(editKey, 6)).resolves.toBe('unavailable');
      await expect(createShiftDraftStore(storage).recordAcceptedShiftVersion(editKey, 6, { shouldProceed: () => false })).resolves.toBe('unavailable');
      expect(storage.records.size).toBe(0);
    });

    it('keeps the signed-in user’s accepted versions and erases another user’s', async () => {
      const otherUserId = '00000000-0000-0000-0000-000000000002';
      const storage = memoryStorage();
      const store = createShiftDraftStore(storage);
      const otherKey = createDraftKey({ authenticatedUserId: otherUserId, householdId, shiftId })!;
      await store.recordAcceptedShiftVersion(editKey, 6);
      await store.recordAcceptedShiftVersion(otherKey, 3);
      await store.saveDraft(editKey, draft(), { baseVersion: 6 });
      await store.saveDraft(otherKey, draft(), { baseVersion: 3 });
      expect(storage.records.size).toBe(6);

      await clearForeignDraftRecords(authenticatedUserId, {}, async (shouldDelete) => {
        for (const key of [...storage.records.keys()]) if (shouldDelete(key)) storage.records.delete(key);
        return 'cleared';
      });

      expect([...storage.records.keys()].sort()).toEqual([
        `tipledger:shift-accepted:v1:${authenticatedUserId}:${householdId}:${shiftId}`,
        `tipledger:shift-draft-meta:v1:${authenticatedUserId}:${householdId}:${shiftId}`,
        editKey,
      ]);
      await expect(store.loadDraftWithRevision(editKey)).resolves.toMatchObject({ baseVersion: 6, acceptedVersion: 6 });
      await expect(store.saveDraftWithStatus(editKey, draft(), { baseVersion: 4 })).resolves.toBe('unavailable');
    });

    it('stores an edit autosave as the exact four-field v1 record the previous build parses', async () => {
      const storage = memoryStorage();
      const store = createShiftDraftStore(storage);
      await expect(store.saveDraftWithStatus(editKey, draft({ cash: '50.00' }), { baseVersion: 4 })).resolves.toBe('saved');

      const stored = storage.records.get(editKey);
      expect(Object.keys(stored as object).sort()).toEqual(['draft', 'key', 'updatedAt', 'version']);
      expect(PreviousBuildStoredDraftRecordSchema.safeParse(stored).success).toBe(true);
      const metaKey = `tipledger:shift-draft-meta:v1:${authenticatedUserId}:${householdId}:${shiftId}`;
      expect(storage.records.get(metaKey)).toMatchObject({ baseVersion: 4, revision: (stored as { updatedAt: number }).updatedAt });

      await store.clearDraft(editKey);
      expect(storage.records.size).toBe(0);
    });

    it('keeps a partly reviewed draft made on the accepted version and marks it unresolved until a later write clears the mark', async () => {
      const storage = memoryStorage();
      const store = createShiftDraftStore(storage);
      const metaKey = `tipledger:shift-draft-meta:v1:${authenticatedUserId}:${householdId}:${shiftId}`;
      await store.recordAcceptedShiftVersion(editKey, 5);

      await expect(store.saveDraftWithStatus(editKey, draft({ cash: '50.00' }), { baseVersion: 4, unresolvedConflict: true })).resolves.toBe('unavailable');
      await expect(store.saveDraftWithStatus(editKey, draft({ cash: '50.00' }), { baseVersion: 5, unresolvedConflict: true })).resolves.toBe('saved');
      const stored = storage.records.get(editKey);
      expect(Object.keys(stored as object).sort()).toEqual(['draft', 'key', 'updatedAt', 'version']);
      expect(PreviousBuildStoredDraftRecordSchema.safeParse(stored).success).toBe(true);
      expect(storage.records.get(metaKey)).toMatchObject({ rejectedVersion: 5, unresolvedConflict: true });
      expect(storage.records.get(metaKey)).not.toHaveProperty('baseVersion');
      await expect(store.loadDraftWithRevision(editKey)).resolves.toMatchObject({ baseVersion: 5, acceptedVersion: 5, unresolvedConflict: true });

      await expect(store.saveDraftWithStatus(editKey, draft({ cash: '30.00' }), { baseVersion: 5, unresolvedConflict: false })).resolves.toBe('saved');
      expect(storage.records.get(metaKey)).not.toHaveProperty('unresolvedConflict');
      expect(storage.records.get(metaKey)).toMatchObject({ baseVersion: 5 });
      await expect(store.loadDraftWithRevision(editKey)).resolves.not.toHaveProperty('unresolvedConflict');
    });

    it('omits baseVersion on an unresolved draft so older builds review instead of deleting it on load or acceptVersion', async () => {
      const storage = memoryStorage();
      const store = createShiftDraftStore(storage);
      const metaKey = `tipledger:shift-draft-meta:v1:${authenticatedUserId}:${householdId}:${shiftId}`;
      await store.recordAcceptedShiftVersion(editKey, 5);

      await expect(store.saveDraftWithStatus(editKey, draft({ cash: '50.00' }), { baseVersion: 4, reviewedVersion: 5, unresolvedConflict: true })).resolves.toBe('saved');
      const stored = storage.records.get(editKey);
      expect(Object.keys(stored as object).sort()).toEqual(['draft', 'key', 'updatedAt', 'version']);
      expect(PreviousBuildStoredDraftRecordSchema.safeParse(stored).success).toBe(true);
      expect(storage.records.get(metaKey)).toMatchObject({ rejectedVersion: 4, reviewedVersion: 5, unresolvedConflict: true });
      expect(storage.records.get(metaKey)).not.toHaveProperty('baseVersion');
      await expect(store.loadDraftWithRevision(editKey)).resolves.toMatchObject({ baseVersion: 4, reviewedVersion: 5, acceptedVersion: 5, unresolvedConflict: true });

      // Both deployed 19d9c91 and earlier metadata readers require `baseVersion`, so they treat the
      // draft as unknown-base: neither deletes it on load or acceptVersion, and both force review.
      expect(PreviousBuildDraftMetaSchema.safeParse(storage.records.get(metaKey)).success).toBe(false);
    });

    it('keeps an unresolved draft when a newer version is accepted and still drops a resolved one', async () => {
      const storage = memoryStorage();
      const store = createShiftDraftStore(storage);
      await store.saveDraft(editKey, draft({ cash: '50.00' }), { baseVersion: 4, reviewedVersion: 5, unresolvedConflict: true });
      await store.recordAcceptedShiftVersion(editKey, 6);
      await expect(store.loadDraftWithRevision(editKey)).resolves.toMatchObject({ draft: { cash: '50.00' }, baseVersion: 4, reviewedVersion: 5, acceptedVersion: 6, unresolvedConflict: true });
      await expect(store.saveDraftWithStatus(editKey, draft({ cash: '45.00' }), { baseVersion: 4, reviewedVersion: 5, unresolvedConflict: true })).resolves.toBe('unavailable');

      await store.clearDraft(editKey);
      await store.saveDraft(editKey, draft({ cash: '50.00' }), { baseVersion: 6, reviewedVersion: 6 });
      await expect(store.loadDraftWithRevision(editKey)).resolves.not.toHaveProperty('reviewedVersion');
      await store.recordAcceptedShiftVersion(editKey, 7);
      await expect(store.loadDraftWithRevision(editKey)).resolves.toBeUndefined();
    });

    it('preserves a different draft revision as unresolved when preserveOtherRevision is set', async () => {
      const storage = memoryStorage();
      const store = createShiftDraftStore(storage);
      await store.saveDraft(editKey, draft({ dueBack: '250.00' }), { baseVersion: 4 });
      const { revision } = (await store.loadDraftWithRevision(editKey))!;

      await store.recordAcceptedShiftVersion(editKey, 6, { preserveOtherRevision: true, expectedRevision: revision + 1 });
      await expect(store.loadDraftWithRevision(editKey)).resolves.toMatchObject({
        draft: { dueBack: '250.00' },
        revision,
        baseVersion: 4,
        acceptedVersion: 6,
        unresolvedConflict: true,
      });
    });

    it('does not carry an unresolved mark over to a draft a previous build rewrote', async () => {
      const storage = memoryStorage();
      const store = createShiftDraftStore(storage);
      await store.saveDraft(editKey, draft({ cash: '50.00' }), { baseVersion: 5, unresolvedConflict: true });
      const stored = storage.records.get(editKey) as { updatedAt: number };
      storage.records.set(editKey, { ...stored, updatedAt: stored.updatedAt + 1 });

      const loaded = await store.loadDraftWithRevision(editKey);
      expect(loaded).not.toHaveProperty('unresolvedConflict');
      expect(loaded).not.toHaveProperty('baseVersion');
    });

    it('does not give a draft rewritten by a previous build the base version of the one it replaced', async () => {
      const storage = memoryStorage();
      const store = createShiftDraftStore(storage);
      await store.saveDraft(editKey, draft({ cash: '50.00' }), { baseVersion: 4 });
      const { revision } = (await store.loadDraftWithRevision(editKey))!;
      // A rolled-back build rewrites the draft and knows nothing of the metadata record.
      storage.records.set(editKey, { key: editKey, version: 1, draft: draft({ cash: '45.00' }), updatedAt: revision + 1 });

      const loaded = await store.loadDraftWithRevision(editKey);
      expect(loaded).toEqual({ draft: draft({ cash: '45.00' }), revision: revision + 1 });

      await store.recordAcceptedShiftVersion(editKey, 6);
      await expect(store.loadDraft(editKey)).resolves.toEqual(draft({ cash: '45.00' }));
    });

    it('loads a draft, its base version and the accepted version in one read, so a stale draft is always seen as stale', async () => {
      const storage = memoryStorage();
      const store = createShiftDraftStore(storage);
      await store.saveDraft(editKey, draft({ cash: '50.00' }), { baseVersion: 4 });
      const load = vi.spyOn(storage, 'load');
      const loadGuarded = vi.spyOn(storage, 'loadGuarded').mockImplementation(async (key, guard) => {
        const snapshot = { record: storage.records.get(key), meta: storage.records.get(guard.metaKey), accepted: undefined as unknown };
        // Another tab accepts version 6 while this read is open: the read sees all of it or none of it.
        await store.recordAcceptedShiftVersion(editKey, 6);
        snapshot.accepted = storage.records.get(guard.acceptedKey);
        return snapshot;
      });

      await expect(store.loadDraftWithRevision(editKey)).resolves.toMatchObject({ baseVersion: 4, acceptedVersion: 6 });
      expect(loadGuarded).toHaveBeenCalledOnce();
      expect(load).not.toHaveBeenCalled();
    });

    it('enforces expectedRevision CAS and non-resurrection for new and planned draft keys', async () => {
      const storage = memoryStorage();
      const store = createShiftDraftStore(storage);
      for (const key of [
        createDraftKey({ authenticatedUserId, householdId })!,
        createDraftKey({ authenticatedUserId, householdId, plannedShiftId: '00000000-0000-0000-0000-000000000400' })!,
      ]) {
        let rev1 = 0;
        await expect(
          store.saveDraftWithStatus(key, draft({ dueBack: '100.00' }), {
            expectedRevision: null,
            onSavedRevision: (rev) => { rev1 = rev; },
          }),
        ).resolves.toBe('saved');
        expect(rev1).toBeGreaterThan(0);

        // Another tab without a revision cannot overwrite an existing draft.
        await expect(
          store.saveDraftWithStatus(key, draft({ dueBack: '999.00' }), { expectedRevision: null }),
        ).resolves.toBe('unavailable');

        // Advancing the draft to rev2 rejects a stale rev1 writer.
        let rev2 = 0;
        await expect(
          store.saveDraftWithStatus(key, draft({ dueBack: '200.00' }), {
            expectedRevision: rev1,
            onSavedRevision: (rev) => { rev2 = rev; },
          }),
        ).resolves.toBe('saved');
        expect(rev2).toBeGreaterThan(rev1);
        await expect(
          store.saveDraftWithStatus(key, draft({ dueBack: '111.00' }), { expectedRevision: rev1 }),
        ).resolves.toBe('unavailable');
        await expect(store.loadDraftWithRevision(key)).resolves.toEqual({ draft: draft({ dueBack: '200.00' }), revision: rev2 });

        // Once cleared by the owning revision, a stale writer holding rev2 cannot resurrect it.
        let preserved = false;
        await expect(
          store.clearDraftWithStatus(key, {
            expectedRevision: rev1,
            onPreserved: () => { preserved = true; },
          }),
        ).resolves.toBe('unavailable');
        expect(preserved).toBe(true);
        await expect(store.clearDraftWithStatus(key, { expectedRevision: rev2 })).resolves.toBe('saved');
        await expect(
          store.saveDraftWithStatus(key, draft({ dueBack: '200.00' }), { expectedRevision: rev2 }),
        ).resolves.toBe('unavailable');
        await expect(store.loadDraftWithRevision(key)).resolves.toBeUndefined();

        // A stale empty form holding expectedClearedAt: 0 cannot recreate after the key was cleared.
        await expect(
          store.saveDraftWithStatus(key, draft({ dueBack: '100.00' }), { expectedRevision: null, expectedClearedAt: 0 }),
        ).resolves.toBe('unavailable');
        const inspected = await store.inspectDraft(key);
        expect(inspected).toEqual({ status: 'missing', clearedAt: rev2 });
      }
    });

    it('distinguishes a storage read failure from a missing draft in inspectDraft', async () => {
      const storage = memoryStorage();
      const key = createDraftKey({ authenticatedUserId, householdId })!;
      vi.spyOn(storage, 'loadWithState').mockRejectedValueOnce(new Error('idb read failed'));
      const store = createShiftDraftStore(storage);
      await expect(store.inspectDraft(key)).resolves.toEqual({ status: 'unavailable' });
    });
  });
});
