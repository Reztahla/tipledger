/**
 * This week's due-back is the sum of shift tip due_back_cents for active shifts
 * whose work_date falls in the America/Edmonton Monday–Sunday week.
 *
 * Opening ledger amounts and cash tips are never included: opening is a ledger
 * transaction (not a shift tip), and cash stays off the ledger by definition
 * (total tips = due-back + cash).
 */

export type IsoDateRange = {
  startDate: string;
  endDate: string;
};

export type WeekDueBackShift = {
  workDate: string;
  dueBackCents: number;
  /** When omitted, the shift is treated as active. */
  status?: 'active' | 'retired' | string;
};

function requireSafeNonNegativeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
}

function requireIsoDate(value: string, label: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new RangeError(`${label} must be a YYYY-MM-DD calendar date`);
  }
}

function requireOrderedRange(range: IsoDateRange): void {
  requireIsoDate(range.startDate, 'startDate');
  requireIsoDate(range.endDate, 'endDate');
  if (range.startDate > range.endDate) {
    throw new RangeError('startDate must be on or before endDate');
  }
}

function addSafeNonNegative(left: number, right: number): number {
  if (right > Number.MAX_SAFE_INTEGER - left) {
    throw new RangeError('Due-back total exceeds the safe integer range');
  }
  return left + right;
}

/**
 * Sums due-back cents for active shifts whose workDate is inside [startDate, endDate].
 * Does not accept ledger opening/payout/adjustment rows — callers must only pass shifts.
 */
export function sumActiveDueBackCentsInRange(
  shifts: readonly WeekDueBackShift[],
  range: IsoDateRange,
): number {
  requireOrderedRange(range);

  return shifts.reduce((total, shift) => {
    requireIsoDate(shift.workDate, 'workDate');
    requireSafeNonNegativeInteger(shift.dueBackCents, 'dueBackCents');

    if (shift.status !== undefined && shift.status !== 'active') {
      return total;
    }
    if (shift.workDate < range.startDate || shift.workDate > range.endDate) {
      return total;
    }
    return addSafeNonNegative(total, shift.dueBackCents);
  }, 0);
}

/** A business date moved by whole days. Plain date arithmetic, like mondayWeekOf. */
export function shiftPlainDate(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split('-').map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day + days);
  return `${String(date.getUTCFullYear()).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

/**
 * The Monday–Sunday week containing a business date. Business dates are
 * already America/Edmonton calendar dates, so this is plain date arithmetic.
 */
export function mondayWeekOf(isoDate: string): IsoDateRange {
  requireIsoDate(isoDate, 'isoDate');
  const [year, month, day] = isoDate.split('-').map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new RangeError('isoDate must be a valid calendar date');
  }
  const daysSinceMonday = (date.getUTCDay() + 6) % 7;
  return {
    startDate: shiftPlainDate(isoDate, -daysSinceMonday),
    endDate: shiftPlainDate(isoDate, 6 - daysSinceMonday),
  };
}
