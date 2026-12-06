import { beforeEach, describe, expect, it, vi } from 'vitest';

const dexie = vi.hoisted(() => ({
  clear: vi.fn(),
  put: vi.fn(),
  get: vi.fn(),
  del: vi.fn(),
  transaction: vi.fn(),
  primaryKeys: vi.fn(),
  bulkDelete: vi.fn(),
  close: vi.fn(),
  deleteDatabase: vi.fn(),
  opened: 0,
}));

vi.mock('dexie', () => {
  class FakeDexie {
    static delete = dexie.deleteDatabase;
    drafts: unknown;
    constructor(public name: string) {
      dexie.opened += 1;
    }
    // Like Dexie, the table appears once the schema is declared.
    version() {
      return {
        stores: () => {
          this.drafts = {
            clear: dexie.clear,
            put: dexie.put,
            get: dexie.get,
            delete: dexie.del,
            toCollection: () => ({ primaryKeys: dexie.primaryKeys }),
            bulkDelete: dexie.bulkDelete,
          };
        },
      };
    }
    transaction = dexie.transaction;
    close = dexie.close;
  }
  return { default: FakeDexie };
});

async function loadDb() {
  vi.resetModules();
  return import('./db');
}

describe('clearAllDraftRecords', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dexie.opened = 0;
    dexie.clear.mockResolvedValue(undefined);
    dexie.put.mockResolvedValue(undefined);
    dexie.get.mockResolvedValue(undefined);
    dexie.del.mockResolvedValue(undefined);
    dexie.transaction.mockImplementation(async (_mode: string, _table: unknown, callback: () => Promise<unknown>) => callback());
    dexie.deleteDatabase.mockResolvedValue(undefined);
    vi.stubGlobal('indexedDB', {});
  });

  it('clears the drafts table', async () => {
    const { clearAllDraftRecords } = await loadDb();
    await expect(clearAllDraftRecords()).resolves.toBe('cleared');
    expect(dexie.clear).toHaveBeenCalledOnce();
    expect(dexie.deleteDatabase).not.toHaveBeenCalled();
  });

  it('has nothing to erase where IndexedDB does not exist', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const { clearAllDraftRecords } = await loadDb();
    await expect(clearAllDraftRecords()).resolves.toBe('cleared');
    expect(dexie.opened).toBe(0);
  });

  it('retries a failed clear once before reporting success', async () => {
    dexie.clear.mockRejectedValueOnce(new Error('transaction aborted'));
    const { clearAllDraftRecords } = await loadDb();
    await expect(clearAllDraftRecords()).resolves.toBe('cleared');
    expect(dexie.clear).toHaveBeenCalledTimes(2);
    expect(dexie.deleteDatabase).not.toHaveBeenCalled();
  });

  it('falls back to deleting the database, which later saves reopen', async () => {
    dexie.clear.mockRejectedValue(new Error('transaction aborted'));
    const { clearAllDraftRecords, getDraftRecordStorage } = await loadDb();
    const storage = getDraftRecordStorage();
    await expect(clearAllDraftRecords()).resolves.toBe('cleared');
    expect(dexie.clear).toHaveBeenCalledTimes(2);
    expect(dexie.close).toHaveBeenCalledOnce();
    expect(dexie.deleteDatabase).toHaveBeenCalledExactlyOnceWith('tipledger-offline');

    const opened = dexie.opened;
    await storage!.save({ key: 'synthetic', version: 1, draft: {}, updatedAt: 0 });
    expect(dexie.opened).toBe(opened + 1);
    expect(dexie.put).toHaveBeenCalledWith({ key: 'synthetic', version: 1, draft: {}, updatedAt: 0 });
  });

  it('rejects when neither the clear nor the delete worked', async () => {
    dexie.clear.mockRejectedValue(new Error('transaction aborted'));
    dexie.deleteDatabase.mockRejectedValue(new Error('blocked'));
    const { clearAllDraftRecords, DraftCleanupError } = await loadDb();
    await expect(clearAllDraftRecords()).rejects.toBeInstanceOf(DraftCleanupError);
  });

  it('erases nothing once it has been superseded', async () => {
    const { clearAllDraftRecords } = await loadDb();
    await expect(clearAllDraftRecords({ shouldProceed: () => false })).resolves.toBe('superseded');
    expect(dexie.clear).not.toHaveBeenCalled();
    expect(dexie.deleteDatabase).not.toHaveBeenCalled();
  });

  it.each([
    ['retry', 1, 1],
    ['database delete', 2, 2],
  ])('stops before the %s when a newer session starts during a slow cleanup', async (_step, allowedChecks, clears) => {
    dexie.clear.mockRejectedValue(new Error('transaction aborted'));
    let checks = 0;
    const { clearAllDraftRecords } = await loadDb();
    await expect(clearAllDraftRecords({
      shouldProceed: () => {
        checks += 1;
        return checks <= allowedChecks;
      },
    })).resolves.toBe('superseded');
    expect(dexie.clear).toHaveBeenCalledTimes(clears);
    expect(dexie.deleteDatabase).not.toHaveBeenCalled();
  });

  describe('deleteDraftRecordsWhere', () => {
    const isForeign = (key: string) => key.startsWith('other:');

    beforeEach(() => {
      dexie.primaryKeys.mockResolvedValue(['mine:1', 'other:1', 'other:2']);
      dexie.bulkDelete.mockResolvedValue(undefined);
    });

    it('deletes only the matching records and never clears the table or the database', async () => {
      const { deleteDraftRecordsWhere } = await loadDb();
      await expect(deleteDraftRecordsWhere(isForeign)).resolves.toBe('cleared');
      expect(dexie.bulkDelete).toHaveBeenCalledExactlyOnceWith(['other:1', 'other:2']);
      expect(dexie.clear).not.toHaveBeenCalled();
      expect(dexie.deleteDatabase).not.toHaveBeenCalled();
    });

    it('retries once, then rejects without touching the records it should keep', async () => {
      dexie.bulkDelete.mockRejectedValueOnce(new Error('transaction aborted'));
      const { deleteDraftRecordsWhere, DraftCleanupError } = await loadDb();
      await expect(deleteDraftRecordsWhere(isForeign)).resolves.toBe('cleared');
      expect(dexie.bulkDelete).toHaveBeenCalledTimes(2);

      dexie.primaryKeys.mockRejectedValue(new Error('unreadable'));
      await expect(deleteDraftRecordsWhere(isForeign)).rejects.toBeInstanceOf(DraftCleanupError);
      expect(dexie.clear).not.toHaveBeenCalled();
      expect(dexie.deleteDatabase).not.toHaveBeenCalled();
    });

    it('deletes nothing once a newer session has started', async () => {
      let checks = 0;
      const { deleteDraftRecordsWhere } = await loadDb();
      await expect(deleteDraftRecordsWhere(isForeign, {
        shouldProceed: () => (checks += 1) <= 1,
      })).resolves.toBe('superseded');
      expect(dexie.bulkDelete).not.toHaveBeenCalled();
    });
  });

  describe('getDraftRecordStorage monotonic save and revision-checked clear', () => {
    it('preserves a high-water mark across save, clear, and recreate with the same timestamp so the old revision cannot clear the replacement', async () => {
      const rows = new Map<string, { key: string; version: number; draft: unknown; updatedAt: number }>();
      dexie.get.mockImplementation(async (key: string) => rows.get(key));
      dexie.put.mockImplementation(async (record: { key: string; version: number; draft: unknown; updatedAt: number }) => {
        rows.set(record.key, record);
      });
      dexie.del.mockImplementation(async (key: string) => {
        rows.delete(key);
      });

      const { DRAFT_CLOCK_KEY, getDraftRecordStorage } = await loadDb();
      const storage = getDraftRecordStorage()!;

      const firstRevision = await storage.save({ key: 'k', version: 1, draft: { note: 'first' }, updatedAt: 1000 });
      expect(firstRevision).toBe(1000);
      expect(Object.keys(rows.get('k')!).sort()).toEqual(['draft', 'key', 'updatedAt', 'version']);

      await expect(storage.clear('k', firstRevision as number)).resolves.toBe(true);
      expect(rows.has('k')).toBe(false);
      expect(rows.get(DRAFT_CLOCK_KEY)?.updatedAt).toBe(1000);

      // Clock repeats 1000 (or moves backward): recreated draft must still get a strictly higher revision.
      const replacementRevision = await storage.save({ key: 'k', version: 1, draft: { note: 'replacement' }, updatedAt: 1000 });
      expect(replacementRevision).toBe(1001);

      // A stale tab still holding `firstRevision` (1000) cannot delete the replacement draft.
      await expect(storage.clear('k', firstRevision as number)).resolves.toBe(false);
      expect(rows.get('k')).toEqual({ key: 'k', version: 1, draft: { note: 'replacement' }, updatedAt: 1001 });

      // The matching replacement revision clears normally.
      await expect(storage.clear('k', replacementRevision as number)).resolves.toBe(true);
      expect(rows.has('k')).toBe(false);
    });

    it('records the high-water mark when clearing a legacy draft written before the clock key existed', async () => {
      const rows = new Map<string, { key: string; version: number; draft: unknown; updatedAt: number }>();
      rows.set('k', { key: 'k', version: 1, draft: { note: 'legacy' }, updatedAt: 2000 });
      dexie.get.mockImplementation(async (key: string) => rows.get(key));
      dexie.put.mockImplementation(async (record: { key: string; version: number; draft: unknown; updatedAt: number }) => {
        rows.set(record.key, record);
      });
      dexie.del.mockImplementation(async (key: string) => {
        rows.delete(key);
      });

      const { getDraftRecordStorage } = await loadDb();
      const storage = getDraftRecordStorage()!;

      await expect(storage.clear('k', 2000)).resolves.toBe(true);
      const nextRevision = await storage.save({ key: 'k', version: 1, draft: { note: 'new' }, updatedAt: 2000 });
      expect(nextRevision).toBe(2001);
      await expect(storage.clear('k', 2000)).resolves.toBe(false);
      expect(rows.get('k')?.draft).toEqual({ note: 'new' });
    });

    describe('version guard', () => {
      type Row = { key: string; version: number; draft: unknown; updatedAt: number; baseVersion?: number; rejectedVersion?: number; revision?: number; acceptedVersion?: number; unresolvedConflict?: true; reviewedVersion?: number };
      const guard = { acceptedKey: 'accepted', metaKey: 'meta' };
      let rows: Map<string, Row>;

      beforeEach(() => {
        rows = new Map();
        dexie.get.mockImplementation(async (key: string) => rows.get(key));
        dexie.put.mockImplementation(async (record: Row) => {
          rows.set(record.key, record);
        });
        dexie.del.mockImplementation(async (key: string) => {
          rows.delete(key);
        });
      });

      it('omits baseVersion on unresolved drafts so older builds never delete them on acceptVersion or load, while still deleting resolved drafts', async () => {
        const { getDraftRecordStorage } = await loadDb();
        const storage = getDraftRecordStorage()!;

        // Unresolved drafts omit `baseVersion` and store `rejectedVersion` + `reviewedVersion`
        // so deployed 19d9c91's `acceptVersion` and load cleanup never delete them.
        await expect(storage.save({ key: 'k-unaccepted', version: 1, draft: { cash: '40.00' }, updatedAt: 900 }, { acceptedKey: 'accepted-unaccepted', metaKey: 'meta-unaccepted', baseVersion: 4, reviewedVersion: 5, unresolvedConflict: true })).resolves.toBe(900);
        expect(rows.get('meta-unaccepted')).toEqual({ key: 'meta-unaccepted', version: 1, draft: null, updatedAt: 0, revision: 900, unresolvedConflict: true, rejectedVersion: 4, reviewedVersion: 5 });
        expect(rows.get('meta-unaccepted')).not.toHaveProperty('baseVersion');

        rows.set('accepted', { key: 'accepted', version: 1, draft: null, updatedAt: 0, acceptedVersion: 5 });

        // The reviewed version, not the older rejected base, is checked against the accepted version.
        await expect(storage.save({ key: 'k', version: 1, draft: { cash: '50.00' }, updatedAt: 1000 }, { ...guard, baseVersion: 4, reviewedVersion: 5, unresolvedConflict: true })).resolves.toBe(1000);
        expect(rows.get('k')).toEqual({ key: 'k', version: 1, draft: { cash: '50.00' }, updatedAt: 1000 });
        expect(rows.get('meta')).toEqual({ key: 'meta', version: 1, draft: null, updatedAt: 0, revision: 1000, unresolvedConflict: true, rejectedVersion: 4, reviewedVersion: 5 });
        expect(rows.get('meta')).not.toHaveProperty('baseVersion');

        await storage.acceptVersion(guard, 'k', 6);
        expect(rows.get('accepted')).toMatchObject({ acceptedVersion: 6 });
        expect(rows.get('k')).toEqual({ key: 'k', version: 1, draft: { cash: '50.00' }, updatedAt: 1000 });
        expect(rows.get('meta')).toEqual({ key: 'meta', version: 1, draft: null, updatedAt: 0, revision: 1000, unresolvedConflict: true, rejectedVersion: 4, reviewedVersion: 5 });
        // A new write reviewed against the superseded version is still dropped.
        await expect(storage.save({ key: 'k', version: 1, draft: { cash: '45.00' }, updatedAt: 1000 }, { ...guard, baseVersion: 4, reviewedVersion: 5, unresolvedConflict: true })).resolves.toBe(false);
        expect(rows.get('k')).toMatchObject({ draft: { cash: '50.00' } });

        // Legacy unresolved metadata written by 19d9c91 with `baseVersion` is migrated off `baseVersion` on acceptVersion.
        rows.set('meta', { key: 'meta', version: 1, draft: null, updatedAt: 0, baseVersion: 4, revision: 1000, unresolvedConflict: true });
        await storage.acceptVersion(guard, 'k', 7);
        expect(rows.get('k')).toEqual({ key: 'k', version: 1, draft: { cash: '50.00' }, updatedAt: 1000 });
        expect(rows.get('meta')).toEqual({ key: 'meta', version: 1, draft: null, updatedAt: 0, revision: 1000, unresolvedConflict: true, rejectedVersion: 4 });
        expect(rows.get('meta')).not.toHaveProperty('baseVersion');

        // Metadata of another revision does not mark the draft unresolved.
        rows.set('meta', { ...rows.get('meta')!, revision: 999 });
        await storage.acceptVersion(guard, 'k', 7);
        expect(rows.has('k')).toBe(true);

        const resolvedGuard = { acceptedKey: 'accepted-2', metaKey: 'meta-2' };
        await expect(storage.save({ key: 'k2', version: 1, draft: { cash: '50.00' }, updatedAt: 1000 }, { ...resolvedGuard, baseVersion: 5, reviewedVersion: 5 })).resolves.toEqual(expect.any(Number));
        expect(rows.get('meta-2')).toEqual({ key: 'meta-2', version: 1, draft: null, updatedAt: 0, baseVersion: 5, revision: rows.get('k2')!.updatedAt });
        await storage.acceptVersion(resolvedGuard, 'k2', 6);
        expect(rows.has('k2')).toBe(false);
        expect(rows.has('meta-2')).toBe(false);
      });

      it('enforces expectedRevision atomically inside save so a stale resolution flush cannot overwrite a newer tab draft', async () => {
        const { getDraftRecordStorage } = await loadDb();
        const storage = getDraftRecordStorage()!;

        const r1 = await storage.save({ key: 'k', version: 1, draft: { note: 'tab1' }, updatedAt: 1000 }, { ...guard, baseVersion: 4, reviewedVersion: 5, unresolvedConflict: true });
        const r2 = await storage.save({ key: 'k', version: 1, draft: { note: 'tab2 newer' }, updatedAt: 1000 }, { ...guard, baseVersion: 4, reviewedVersion: 5, unresolvedConflict: true });
        expect(r2).toBe((r1 as number) + 1);

        // Stale tab holding r1 tries to flush resolved metadata with expectedRevision=r1 -> rejected, preserving tab2!
        await expect(storage.save({ key: 'k', version: 1, draft: { note: 'tab1' }, updatedAt: 2000 }, { ...guard, baseVersion: 5, unresolvedConflict: false, expectedRevision: r1 as number })).resolves.toBe(false);
        expect(rows.get('k')).toEqual({ key: 'k', version: 1, draft: { note: 'tab2 newer' }, updatedAt: r2 });

        // Matching expectedRevision=r2 succeeds and stamps resolved baseVersion.
        const r3 = await storage.save({ key: 'k', version: 1, draft: { note: 'tab2 resolved' }, updatedAt: 2000 }, { ...guard, baseVersion: 5, unresolvedConflict: false, expectedRevision: r2 as number });
        expect(r3).toBe(2000);
        expect(rows.get('k')).toEqual({ key: 'k', version: 1, draft: { note: 'tab2 resolved' }, updatedAt: 2000 });
        expect(rows.get('meta')).toEqual({ key: 'meta', version: 1, draft: null, updatedAt: 0, baseVersion: 5, revision: 2000 });

        // Numeric expectedRevision MUST NOT resurrect a deleted draft (another tab already cleared it).
        rows.delete('k');
        rows.delete('meta');
        await expect(storage.save({ key: 'k', version: 1, draft: { note: 'stale resurrection' }, updatedAt: 3000 }, { ...guard, baseVersion: 5, unresolvedConflict: false, expectedRevision: r1 as number })).resolves.toBe(false);
        expect(rows.has('k')).toBe(false);

        // expectedRevision: null acts as atomic create-if-absent: succeeds on an empty key, rejects when any draft already exists.
        await expect(storage.save({ key: 'k', version: 1, draft: { note: 'created on empty key' }, updatedAt: 4000 }, { ...guard, baseVersion: 5, expectedRevision: null })).resolves.toBe(4000);
        expect(rows.get('k')).toEqual({ key: 'k', version: 1, draft: { note: 'created on empty key' }, updatedAt: 4000 });
        await expect(storage.save({ key: 'k', version: 1, draft: { note: 'overwrite unread' }, updatedAt: 5000 }, { ...guard, baseVersion: 5, expectedRevision: null })).resolves.toBe(false);
        expect(rows.get('k')).toEqual({ key: 'k', version: 1, draft: { note: 'created on empty key' }, updatedAt: 4000 });
      });

      it('enforces expectedRevision CAS for new and planned draft keys without edit metadata (no overwrite or resurrection)', async () => {
        const { getDraftRecordStorage } = await loadDb();
        const storage = getDraftRecordStorage()!;

        const rev1 = await storage.save({ key: 'new-k', version: 1, draft: { dueBack: '100.00' }, updatedAt: 1000 }, { expectedRevision: null });
        expect(rev1).toBe(1000);
        // Second tab attempting create-if-absent cannot clobber existing :new draft.
        await expect(storage.save({ key: 'new-k', version: 1, draft: { dueBack: '200.00' }, updatedAt: 1500 }, { expectedRevision: null })).resolves.toBe(false);
        // Updating with exact rev1 succeeds; stale rev1 cannot overwrite rev2.
        const rev2 = await storage.save({ key: 'new-k', version: 1, draft: { dueBack: '150.00' }, updatedAt: 1500 }, { expectedRevision: rev1 as number });
        expect(rev2).toBe(1500);
        await expect(storage.save({ key: 'new-k', version: 1, draft: { dueBack: '100.00' }, updatedAt: 2000 }, { expectedRevision: rev1 as number })).resolves.toBe(false);
        // Clearing rev2 prevents stale tab holding rev2 from resurrecting it.
        await expect(storage.clear('new-k', rev2 as number)).resolves.toBe(true);
        await expect(storage.save({ key: 'new-k', version: 1, draft: { dueBack: '150.00' }, updatedAt: 2500 }, { expectedRevision: rev2 as number })).resolves.toBe(false);
        expect(rows.has('new-k')).toBe(false);
      });

      it('preserves a competing or unread draft on acceptVersion when preserveOtherRevision is set and promotes it to unresolved without baseVersion', async () => {
        const { getDraftRecordStorage } = await loadDb();
        const storage = getDraftRecordStorage()!;

        const unreadRev = await storage.save({ key: 'k', version: 1, draft: { dueBack: '250.00' }, updatedAt: 1000 }, { ...guard, baseVersion: 4 });
        // Another editor that never owned unreadRev saves version 6 -> raises acceptedVersion but keeps unreadRev for review.
        await storage.acceptVersion(guard, 'k', 6, { preserveOtherRevision: true, expectedRevision: undefined });
        expect(rows.get('accepted')).toMatchObject({ acceptedVersion: 6 });
        expect(rows.get('k')).toEqual({ key: 'k', version: 1, draft: { dueBack: '250.00' }, updatedAt: unreadRev });
        expect(rows.get('meta')).toEqual({ key: 'meta', version: 1, draft: null, updatedAt: 0, revision: unreadRev, unresolvedConflict: true, rejectedVersion: 4 });
        expect(rows.get('meta')).not.toHaveProperty('baseVersion');

        // A resolved draft owned by the saving editor IS still deleted when expectedRevision matches.
        const ownedGuard = { acceptedKey: 'accepted-owned', metaKey: 'meta-owned' };
        const ownedRev = await storage.save({ key: 'k-owned', version: 1, draft: { dueBack: '120.00' }, updatedAt: 1000 }, { ...ownedGuard, baseVersion: 5 });
        await storage.acceptVersion(ownedGuard, 'k-owned', 6, { preserveOtherRevision: true, expectedRevision: ownedRev as number });
        expect(rows.get('accepted-owned')).toMatchObject({ acceptedVersion: 6 });
        expect(rows.has('k-owned')).toBe(false);
        expect(rows.has('meta-owned')).toBe(false);
      });

      it('refuses guarded equality or stale cleanup when another tab advances acceptedVersion or promotes the draft to unresolved', async () => {
        const { getDraftRecordStorage } = await loadDb();
        const storage = getDraftRecordStorage()!;

        const rev = await storage.save({ key: 'k', version: 1, draft: { cash: '30.00' }, updatedAt: 1000 }, { ...guard, baseVersion: 4 });
        // Another tab saves v6 without owning `rev`, advancing acceptedVersion=6 and promoting `rev` to unresolved (same updatedAt!).
        await storage.acceptVersion(guard, 'k', 6, { preserveOtherRevision: true, expectedRevision: undefined });
        expect(rows.get('k')).toMatchObject({ updatedAt: rev });
        expect(rows.get('meta')).toMatchObject({ revision: rev, unresolvedConflict: true });

        // Equality cleanup queued by a v5 tab checks maxAcceptedVersion=5 and rejectUnresolved -> must NOT delete!
        await expect(storage.clear('k', rev as number, guard.metaKey, { acceptedKey: guard.acceptedKey, maxAcceptedVersion: 5, rejectUnresolved: true })).resolves.toBe(false);
        expect(rows.has('k')).toBe(true);
        expect(rows.has('meta')).toBe(true);

        // Stale-load cleanup with rejectUnresolved -> must NOT delete an unresolved draft either!
        await expect(storage.clear('k', rev as number, guard.metaKey, { rejectUnresolved: true })).resolves.toBe(false);
        expect(rows.has('k')).toBe(true);

        // Unconditional revision-matched clear (e.g. after saving that revision) still clears it.
        await expect(storage.clear('k', rev as number, guard.metaKey)).resolves.toBe(true);
        expect(rows.has('k')).toBe(false);
        expect(rows.has('meta')).toBe(false);
      });

      it('rejects a draft made against an older version than the accepted one and deletes the one already stored', async () => {
        const { DRAFT_CLOCK_KEY, getDraftRecordStorage } = await loadDb();
        const storage = getDraftRecordStorage()!;

        await expect(storage.save({ key: 'k', version: 1, draft: { cash: '50.00' }, updatedAt: 1000 }, { ...guard, baseVersion: 4 })).resolves.toBe(1000);
        const transactions = dexie.transaction.mock.calls.length;
        await storage.acceptVersion(guard, 'k', 6);
        expect(dexie.transaction).toHaveBeenCalledTimes(transactions + 1);
        expect(rows.has('k')).toBe(false);
        expect(rows.has('meta')).toBe(false);
        expect(rows.get('accepted')).toMatchObject({ acceptedVersion: 6 });
        expect(rows.get(DRAFT_CLOCK_KEY)?.updatedAt).toBe(1000);

        await expect(storage.save({ key: 'k', version: 1, draft: { cash: '50.00' }, updatedAt: 1000 }, { ...guard, baseVersion: 5 })).resolves.toBe(false);
        expect(rows.has('k')).toBe(false);
        expect(rows.has('meta')).toBe(false);

        await expect(storage.save({ key: 'k', version: 1, draft: { cash: '45.00' }, updatedAt: 1000 }, { ...guard, baseVersion: 6 })).resolves.toBe(1001);
        await storage.acceptVersion(guard, 'k', 5);
        expect(rows.get('accepted')).toMatchObject({ acceptedVersion: 6 });
        expect(rows.get('k')).toMatchObject({ draft: { cash: '45.00' } });
        expect(rows.get('meta')).toMatchObject({ baseVersion: 6, revision: 1001 });
      });

      it('keeps the draft record at its four v1 fields and writes the base version to the metadata record in the same transaction', async () => {
        const { getDraftRecordStorage } = await loadDb();
        const storage = getDraftRecordStorage()!;

        await storage.save({ key: 'k', version: 1, draft: { cash: '50.00' }, updatedAt: 1000 }, { ...guard, baseVersion: 4 });
        expect(dexie.transaction).toHaveBeenCalledOnce();
        expect(rows.get('k')).toEqual({ key: 'k', version: 1, draft: { cash: '50.00' }, updatedAt: 1000 });
        expect(rows.get('meta')).toMatchObject({ key: 'meta', baseVersion: 4, revision: 1000 });

        await expect(storage.clear('k', 999, 'meta')).resolves.toBe(false);
        expect(rows.has('meta')).toBe(true);
        await expect(storage.clear('k', 1000, 'meta')).resolves.toBe(true);
        expect(dexie.transaction).toHaveBeenCalledTimes(3);
        expect(rows.has('k')).toBe(false);
        expect(rows.has('meta')).toBe(false);
      });

      it('writes the unresolved mark to the metadata record in the draft’s transaction and drops it on the next resolved write', async () => {
        const { getDraftRecordStorage } = await loadDb();
        const storage = getDraftRecordStorage()!;
        await storage.acceptVersion(guard, 'k', 5);
        dexie.transaction.mockClear();

        await expect(storage.save({ key: 'k', version: 1, draft: { cash: '50.00' }, updatedAt: 1000 }, { ...guard, baseVersion: 4, unresolvedConflict: true })).resolves.toBe(false);
        await expect(storage.save({ key: 'k', version: 1, draft: { cash: '50.00' }, updatedAt: 1000 }, { ...guard, baseVersion: 5, unresolvedConflict: true })).resolves.toBe(1000);
        expect(dexie.transaction).toHaveBeenCalledTimes(2);
        expect(rows.get('k')).toEqual({ key: 'k', version: 1, draft: { cash: '50.00' }, updatedAt: 1000 });
        expect(rows.get('meta')).toEqual({ key: 'meta', version: 1, draft: null, updatedAt: 0, revision: 1000, unresolvedConflict: true, rejectedVersion: 5 });

        await expect(storage.save({ key: 'k', version: 1, draft: { cash: '30.00' }, updatedAt: 1000 }, { ...guard, baseVersion: 5, unresolvedConflict: false })).resolves.toBe(1001);
        expect(rows.get('meta')).toEqual({ key: 'meta', version: 1, draft: null, updatedAt: 0, baseVersion: 5, revision: 1001 });
      });

      it('leaves a draft whose metadata belongs to another revision, or that has none, to the revision-checked clear', async () => {
        const { getDraftRecordStorage } = await loadDb();
        const storage = getDraftRecordStorage()!;

        await storage.save({ key: 'k', version: 1, draft: { cash: '50.00' }, updatedAt: 1000 }, { ...guard, baseVersion: 4 });
        // A previous build rewrote the draft without touching the metadata record.
        rows.set('k', { key: 'k', version: 1, draft: { cash: '45.00' }, updatedAt: 1001 });
        await storage.acceptVersion(guard, 'k', 6);
        expect(rows.get('k')).toMatchObject({ draft: { cash: '45.00' } });

        rows.delete('meta');
        await storage.acceptVersion(guard, 'k', 7);
        expect(rows.get('k')).toMatchObject({ draft: { cash: '45.00' } });

        // Saving without a base version drops metadata left by an earlier draft.
        rows.set('meta', { key: 'meta', version: 1, draft: null, updatedAt: 0, baseVersion: 4, revision: 1000 });
        await storage.save({ key: 'k', version: 1, draft: {}, updatedAt: 1000 }, guard);
        expect(rows.has('meta')).toBe(false);
      });

      it('reads a draft, its metadata and its accepted version inside one read-only transaction', async () => {
        const { getDraftRecordStorage } = await loadDb();
        const storage = getDraftRecordStorage()!;
        await storage.save({ key: 'k', version: 1, draft: { cash: '50.00' }, updatedAt: 1000 }, { ...guard, baseVersion: 4 });
        await storage.acceptVersion({ acceptedKey: 'accepted', metaKey: 'other-meta' }, 'other', 6);
        dexie.transaction.mockClear();
        dexie.get.mockClear();
        let open = false;
        const readsInside: boolean[] = [];
        dexie.transaction.mockImplementation(async (_mode: string, _table: unknown, callback: () => Promise<unknown>) => {
          open = true;
          try {
            return await callback();
          } finally {
            open = false;
          }
        });
        dexie.get.mockImplementation(async (key: string) => {
          readsInside.push(open);
          return rows.get(key);
        });

        await expect(storage.loadGuarded('k', guard)).resolves.toEqual({
          record: { key: 'k', version: 1, draft: { cash: '50.00' }, updatedAt: 1000 },
          meta: expect.objectContaining({ baseVersion: 4, revision: 1000 }),
          accepted: expect.objectContaining({ acceptedVersion: 6 }),
          tombstone: undefined,
        });
        expect(dexie.transaction).toHaveBeenCalledOnce();
        expect(dexie.transaction.mock.calls[0][0]).toBe('r');
        expect(readsInside).toEqual([true, true, true]);
      });

      it('rejects a stale empty-form autosave after another tab creates and clears the same key', async () => {
        const { getDraftRecordStorage } = await loadDb();
        const storage = getDraftRecordStorage()!;
        const newKey = 'tipledger:shift-draft:v1:00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-000000000100:new';

        // Tab A and Tab B both open an empty key (clearedAt = 0).
        const tabAState = await storage.loadWithState!(newKey);
        expect(tabAState).toEqual({ record: undefined, tombstone: undefined });

        // Tab B creates a draft and saves/clears it, advancing the key's clear tombstone.
        const revB = await storage.save(
          { key: newKey, version: 1, draft: { dueBack: '125.00' }, updatedAt: 2000 },
          { expectedRevision: null, expectedClearedAt: 0 },
        );
        expect(revB).toBe(2000);
        await expect(storage.clear(newKey, 2000)).resolves.toBe(2000);
        // Clearing an already-absent key still returns its committed tombstone generation.
        await expect(storage.clear(newKey, 2000)).resolves.toBe(2000);

        // Tab A's held first autosave (expectedRevision: null, expectedClearedAt: 0) must be rejected.
        await expect(
          storage.save(
            { key: newKey, version: 1, draft: { dueBack: '125.00' }, updatedAt: 2001 },
            { expectedRevision: null, expectedClearedAt: 0 },
          ),
        ).resolves.toBe(false);
        expect(rows.has(newKey)).toBe(false);

        // Tab C opened AFTER Tab B's clear observes clearedAt = 2000 and can save cleanly.
        const tabCState = await storage.loadWithState!(newKey);
        expect(tabCState.tombstone).toMatchObject({ clearedAt: 2000 });
        await expect(
          storage.save(
            { key: newKey, version: 1, draft: { dueBack: '140.00' }, updatedAt: 2002 },
            { expectedRevision: null, expectedClearedAt: 2000 },
          ),
        ).resolves.toBe(2002);
      });
    });
  });
});
