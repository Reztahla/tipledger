import { z } from 'zod';
import { SavedShiftSchema } from '../db/shifts';
import { ShiftFormValuesSchema } from '../features/shifts/shiftFormSchema';
import { currentAuthGeneration, currentAuthSessionId, currentAuthUserId } from './sessionGeneration';

const STORAGE_KEY = 'tipledger.shift-edit-review.v1';
const shift = SavedShiftSchema.shape;
const baselineSchema = z.object({
  id: shift.id,
  householdId: shift.householdId,
  version: shift.version,
  status: shift.status,
  workDate: shift.workDate,
  segments: z.array(shift.segments.element.pick({ startMinute: true, endMinute: true, role: true }).strip()).min(1),
  dueBackCents: shift.dueBackCents,
  cashCents: shift.cashCents,
  deductionCents: shift.deductionCents,
  deductionReason: shift.deductionReason,
  note: shift.note,
});
const fieldSchema = z.enum(['workDate', 'segments', 'dueBack', 'cash', 'deduction', 'note']);
const reviewSchema = z.object({
  rejectedVersion: shift.version,
  baseline: baselineSchema.optional(),
  remaining: z.array(fieldSchema),
  values: ShiftFormValuesSchema,
  /** Revision of the offline draft that holds the rejected edit, cleared once the review is saved. */
  draftRevision: z.number().finite().optional(),
  /** The user typed or chose a value in this review, so a draft from another tab must not replace it. */
  editedInSession: z.boolean().optional(),
});
const storageSchema = z.object({
  userId: z.string(),
  sessionId: z.string(),
  reviews: z.record(z.string(), z.unknown()),
  owners: z.record(z.string(), z.string()).optional(),
});
export type ShiftEditBaseline = z.infer<typeof baselineSchema>;
export type ShiftEditReview = z.infer<typeof reviewSchema>;
export type ShiftConflictField = z.infer<typeof fieldSchema>;

function activeStorage() {
  const userId = currentAuthUserId();
  const sessionId = currentAuthSessionId();
  if (!userId || !sessionId) return;
  try {
    const parsed = storageSchema.safeParse(JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? 'null'));
    if (parsed.success && parsed.data.userId === userId && parsed.data.sessionId === sessionId) return parsed.data;
  } catch {
    // Storage can be unavailable even in an authenticated session.
  }
  return { userId, sessionId, reviews: {} as Record<string, unknown> };
}

export function clearShiftEditReviews(): void {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Reviews are only readable by the corresponding auth session.
  }
}

export function reconcileShiftEditReviews(): void {
  if (!Object.keys(activeStorage()?.reviews ?? {}).length) clearShiftEditReviews();
}

export function readShiftEditReview(key: string, householdId: string, shiftId: string): ShiftEditReview | undefined {
  const parsed = reviewSchema.safeParse(activeStorage()?.reviews[key]);
  if (!parsed.success) return;
  const { baseline } = parsed.data;
  if (!baseline || (baseline.householdId === householdId && baseline.id === shiftId)) return parsed.data;
}

export function readShiftEditReviewOwner(key: string): string | undefined {
  return activeStorage()?.owners?.[key];
}

export function storeShiftEditReview(key: string, generation: number, review?: ShiftEditReview, ownerId?: string): void {
  if (currentAuthGeneration() !== generation) return;
  const storage = activeStorage();
  if (!storage) return;
  const owners: Record<string, string> = { ...storage.owners };
  if (review) {
    storage.reviews[key] = reviewSchema.parse(review);
    if (ownerId) owners[key] = ownerId;
    else delete owners[key];
  } else {
    if (ownerId !== undefined && owners[key] !== undefined && owners[key] !== ownerId) {
      return;
    }
    delete storage.reviews[key];
    delete owners[key];
  }
  if (!Object.keys(storage.reviews).length) {
    clearShiftEditReviews();
    return;
  }
  const next = {
    userId: storage.userId,
    sessionId: storage.sessionId,
    reviews: storage.reviews,
    ...(Object.keys(owners).length ? { owners } : {}),
  };
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // The open editor still retains the review in memory.
  }
}

/**
 * Records the offline draft revision behind a stored review owned by `ownerId`
 * without touching reviews created by another editor instance. A cleared review
 * is never recreated.
 */
export function updateShiftEditReviewDraftRevision(
  key: string,
  generation: number,
  householdId: string,
  shiftId: string,
  revision: number,
  ownerId: string,
): void {
  if (currentAuthGeneration() !== generation) return;
  const storage = activeStorage();
  if (!storage || storage.owners?.[key] !== ownerId) return;
  const current = readShiftEditReview(key, householdId, shiftId);
  if (!current?.baseline || (current.draftRevision !== undefined && revision <= current.draftRevision)) return;
  storeShiftEditReview(key, generation, { ...current, draftRevision: revision }, ownerId);
}
