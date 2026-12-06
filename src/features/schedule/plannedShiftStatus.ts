import type { PlannedShift } from '../../db/schedule';

/** A planned shift dated before `today`, the Edmonton business date. */
export function isPastPlannedShift(shift: PlannedShift, today: string): boolean {
  return shift.workDate < today;
}

/** A past planned shift with nothing logged for its hours. */
export function isNotLoggedYet(shift: PlannedShift, today: string): boolean {
  return isPastPlannedShift(shift, today) && !shift.hasLoggedShift;
}
