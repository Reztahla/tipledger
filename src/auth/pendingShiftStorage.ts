import { SaveShiftCommandSchema, type SaveShiftCommand } from '../db/shifts';
import { currentAuthSessionId, currentAuthUserId } from './sessionGeneration';

const STORAGE_KEY = 'tipledger.pending-shift.v1';
const RECONCILED_DRAFT_STORAGE_KEY = 'tipledger.reconciled-draft.v1';

export type ReconciledDraftNotice = {
  userId: string;
  draftKey: string;
  revision: number;
  shiftId: string;
  workDate: string;
  dueBackCents: number;
  cashCents: number;
};

function readReconciledMap(): Record<string, ReconciledDraftNotice> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const parsed = JSON.parse(window.localStorage.getItem(RECONCILED_DRAFT_STORAGE_KEY) ?? 'null') as Record<string, ReconciledDraftNotice> | null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeReconciledMap(map: Record<string, ReconciledDraftNotice>): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    if (Object.keys(map).length === 0) {
      window.localStorage.removeItem(RECONCILED_DRAFT_STORAGE_KEY);
    } else {
      window.localStorage.setItem(RECONCILED_DRAFT_STORAGE_KEY, JSON.stringify(map));
    }
    return true;
  } catch {
    return false;
  }
}

export function rememberReconciledDraftNotice(
  draftKey: string,
  revision: number,
  saved: { id: string; workDate: string; dueBackCents: number; cashCents: number },
): boolean {
  const userId = currentAuthUserId();
  if (!userId) return false;
  const map = readReconciledMap();
  map[draftKey] = {
    userId,
    draftKey,
    revision,
    shiftId: saved.id,
    workDate: saved.workDate,
    dueBackCents: saved.dueBackCents,
    cashCents: saved.cashCents,
  };
  return writeReconciledMap(map);
}

export function readReconciledDraftNotice(draftKey: string, revision: number): ReconciledDraftNotice | undefined {
  const userId = currentAuthUserId();
  if (!userId) return undefined;
  const entry = readReconciledMap()[draftKey];
  if (
    entry
    && entry.userId === userId
    && entry.draftKey === draftKey
    && entry.revision === revision
  ) {
    return entry;
  }
  return undefined;
}

export function clearReconciledDraftNotice(draftKey: string): void {
  const map = readReconciledMap();
  if (draftKey in map) {
    delete map[draftKey];
    writeReconciledMap(map);
  }
}

function clearForeignReconciledDraftNotices(userId: string | null): void {
  const map = readReconciledMap();
  if (Object.keys(map).length === 0) return;
  if (!userId) {
    writeReconciledMap({});
    return;
  }
  const filtered: Record<string, ReconciledDraftNotice> = {};
  for (const [key, entry] of Object.entries(map)) {
    if (entry && entry.userId === userId) filtered[key] = entry;
  }
  writeReconciledMap(filtered);
}

type StoredRevision = { idempotencyKey: string; revision: number };
type StoredShifts = {
  sessionId: string;
  userId: string;
  commands: Record<string, unknown>;
  revisions?: Record<string, StoredRevision>;
};

function activeShifts(): StoredShifts | undefined {
  const sessionId = currentAuthSessionId();
  const userId = currentAuthUserId();
  if (!sessionId || !userId) return;
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? 'null') as StoredShifts | null;
    if (stored?.sessionId === sessionId && stored.userId === userId && stored.commands) return stored;
  } catch {
    // The current form can retry even if storage is unavailable.
  }
  return { sessionId, userId, commands: {} };
}

export function clearPendingShiftStorage(): void {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // A stored command is readable only by the matching auth session.
  }
  clearForeignReconciledDraftNotices(currentAuthUserId());
}

export function reconcilePendingShiftStorage(): void {
  if (!Object.keys(activeShifts()?.commands ?? {}).length) clearPendingShiftStorage();
  else clearForeignReconciledDraftNotices(currentAuthUserId());
}

export function readPendingShift(key: string, householdId: string, shiftId?: string): SaveShiftCommand | undefined {
  const command = SaveShiftCommandSchema.safeParse(activeShifts()?.commands[key]);
  if (command.success && command.data.householdId === householdId && command.data.shiftId === shiftId) {
    return command.data;
  }
}

export function findPendingNewShift(householdId: string): {
  draftKey: string;
  command: SaveShiftCommand;
  draftRevision?: number;
} | undefined {
  const shifts = activeShifts();
  if (!shifts) return;
  for (const [draftKey, rawCommand] of Object.entries(shifts.commands)) {
    const command = SaveShiftCommandSchema.safeParse(rawCommand);
    if (command.success && command.data.householdId === householdId && command.data.shiftId === undefined) {
      return {
        draftKey,
        command: command.data,
        draftRevision: readPendingShiftDraftRevision(draftKey, command.data),
      };
    }
  }
}

function store(shifts: StoredShifts): boolean {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(shifts));
    return true;
  } catch {
    // The form retains the same command in memory for this attempt.
    return false;
  }
}

function writeShifts(
  sessionId: string,
  userId: string,
  commands: Record<string, unknown>,
  revisions?: Record<string, StoredRevision>,
): boolean {
  const next: StoredShifts = { sessionId, userId, commands };
  if (revisions && Object.keys(revisions).length) {
    next.revisions = revisions;
  }
  return store(next);
}

export function readPendingShiftDraftRevision(key: string, command: SaveShiftCommand): number | undefined {
  const entry = activeShifts()?.revisions?.[key];
  if (entry && entry.idempotencyKey === command.idempotencyKey && typeof entry.revision === 'number' && Number.isInteger(entry.revision) && entry.revision >= 0) {
    return entry.revision;
  }
}

export function rememberPendingShift(
  key: string,
  command: SaveShiftCommand,
  draftRevision?: number,
  replaceEntry?: { key: string; idempotencyKey: string },
): boolean {
  const shifts = activeShifts();
  if (!shifts) return false;
  const commands: Record<string, unknown> = { ...shifts.commands };
  const revisions: Record<string, StoredRevision> = { ...shifts.revisions };
  // Atomically drop an obsolete cross-key backup (e.g. generic :new legacy
  // command replaced by a planned v2 save) in the exact same sessionStorage
  // write so neither duplicate-survival nor dual-loss can occur on quota error.
  if (replaceEntry && replaceEntry.key !== key) {
    const replaced = SaveShiftCommandSchema.safeParse(commands[replaceEntry.key]);
    if (replaced.success && replaced.data.idempotencyKey === replaceEntry.idempotencyKey) {
      delete commands[replaceEntry.key];
      delete revisions[replaceEntry.key];
    }
  }
  commands[key] = command;
  const existing = revisions[key];
  if (draftRevision !== undefined) {
    const preserved = existing && existing.idempotencyKey === command.idempotencyKey ? Math.max(existing.revision, draftRevision) : draftRevision;
    revisions[key] = { idempotencyKey: command.idempotencyKey, revision: preserved };
  } else if (!existing || existing.idempotencyKey !== command.idempotencyKey) {
    delete revisions[key];
  }
  return writeShifts(shifts.sessionId, shifts.userId, commands, revisions);
}

export function updatePendingShiftDraftRevision(key: string, idempotencyKey: string, draftRevision: number): void {
  const shifts = activeShifts();
  if (!shifts) return;
  const stored = SaveShiftCommandSchema.safeParse(shifts.commands[key]);
  if (!stored.success || stored.data.idempotencyKey !== idempotencyKey) return;
  writeShifts(
    shifts.sessionId,
    shifts.userId,
    shifts.commands,
    { ...shifts.revisions, [key]: { idempotencyKey, revision: draftRevision } },
  );
}

export function forgetPendingShift(key: string, command: SaveShiftCommand): void {
  const shifts = activeShifts();
  const stored = readPendingShift(key, command.householdId, command.shiftId);
  if (!shifts || stored?.idempotencyKey !== command.idempotencyKey) return;
  const commands = { ...shifts.commands };
  delete commands[key];
  const revisions = shifts.revisions ? { ...shifts.revisions } : undefined;
  if (revisions) delete revisions[key];
  if (Object.keys(commands).length) {
    writeShifts(shifts.sessionId, shifts.userId, commands, revisions);
  } else {
    clearPendingShiftStorage();
  }
}
