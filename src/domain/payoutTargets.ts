import { shiftPlainDate } from './weekDueBack';

/** The parts of a get_payout_allocations claim the target picker reads. */
export type TargetClaim = {
  kind: 'opening' | 'accrual';
  shiftId: string | null;
  effectiveDate: string;
  amountCents: number;
  paidCents: number;
};

export type TargetableShift = {
  shiftId: string;
  effectiveDate: string;
  dueBackCents: number;
  remainingCents: number;
};

/** How far back from a payout's date its shifts are offered, besides any still owed. */
export const TARGET_WINDOW_DAYS = 42;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The shifts a payout dated `payoutDate` can name: every shift still owed, and
 * every shift of the six weeks up to that date, paid or not, because a payout
 * names the shifts it was for whatever the oldest-first rule did with earlier
 * credit. Shifts in `chosen` stay on offer whatever their state, so a retry
 * after a refresh sends the same shifts. Newest first. The opening balance is
 * never a target.
 */
export function targetableShifts(
  claims: readonly TargetClaim[],
  payoutDate: string,
  chosen: ReadonlySet<string> = new Set(),
): TargetableShift[] {
  const windowStart = ISO_DATE.test(payoutDate) ? shiftPlainDate(payoutDate, -TARGET_WINDOW_DAYS) : undefined;
  const shifts = new Map<string, TargetableShift>();
  const recentShiftIds = new Set<string>();
  for (const claim of claims) {
    if (claim.kind !== 'accrual' || claim.shiftId === null) {
      continue;
    }
    if (windowStart !== undefined && claim.effectiveDate > windowStart && claim.effectiveDate <= payoutDate) {
      recentShiftIds.add(claim.shiftId);
    }
    const existing = shifts.get(claim.shiftId);
    shifts.set(claim.shiftId, {
      shiftId: claim.shiftId,
      effectiveDate: existing && existing.effectiveDate > claim.effectiveDate ? existing.effectiveDate : claim.effectiveDate,
      dueBackCents: (existing?.dueBackCents ?? 0) + claim.amountCents,
      remainingCents: (existing?.remainingCents ?? 0) + Math.max(0, claim.amountCents - claim.paidCents),
    });
  }
  return [...shifts.values()]
    .filter((shift) => shift.remainingCents > 0 || recentShiftIds.has(shift.shiftId) || chosen.has(shift.shiftId))
    .sort((left, right) => right.effectiveDate.localeCompare(left.effectiveDate) || left.shiftId.localeCompare(right.shiftId));
}

/** The due-back of the chosen shifts that are on offer. */
export function chosenDueBackCents(shifts: readonly TargetableShift[], chosen: ReadonlySet<string>): number {
  let total = 0;
  for (const shift of shifts) {
    if (chosen.has(shift.shiftId)) {
      total += shift.dueBackCents;
      if (!Number.isSafeInteger(total)) {
        throw new RangeError('Cents must stay safe integers');
      }
    }
  }
  return total;
}
