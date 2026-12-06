import type { PlannedShift } from '../../db/schedule';
import { isNotLoggedYet, isPastPlannedShift } from '../schedule/plannedShiftStatus';

/** Days without a logged shift before Home mentions it, when there is no 7shifts schedule to go by. */
export const NUDGE_AFTER_DAYS = 3;
/** How many days, ending today, Home searches for the last logged shift. */
export const LOOKBACK_DAYS = 14;

export type ShiftNudge =
  /** Past planned shifts from 7shifts with nothing logged for their hours, oldest first. */
  | { kind: 'planned'; shifts: PlannedShift[] }
  /** No 7shifts schedule for past days, and the last logged shift is NUDGE_AFTER_DAYS or more ago. */
  | { kind: 'since'; lastWorkDate: string; days: number }
  /** No 7shifts schedule for past days, and nothing logged within LOOKBACK_DAYS. */
  | { kind: 'none-recently' };

function daysBetween(from: string, to: string): number {
  const [fromYear, fromMonth, fromDay] = from.split('-').map(Number);
  const [toYear, toMonth, toDay] = to.split('-').map(Number);
  return Math.round((Date.UTC(toYear, toMonth - 1, toDay) - Date.UTC(fromYear, fromMonth - 1, fromDay)) / 86_400_000);
}

/**
 * Whether the gap note can show, and so whether Home needs the last logged
 * shift: only once planned shifts have loaded with none in the past. Planned
 * shifts are the precise signal, so once 7shifts covers past days, a gap with
 * no planned shifts is a day off.
 */
export function needsLastLoggedShift(planned: readonly PlannedShift[] | undefined, today: string): boolean {
  return planned !== undefined && !planned.some((shift) => isPastPlannedShift(shift, today));
}

/**
 * What Home reminds her to log. `today` is the Edmonton business date.
 * `planned` is undefined until it loads (or if it fails). `lastLoggedWorkDate`
 * is undefined until it loads, if it fails, or while Home skips the lookup
 * because needsLastLoggedShift is false; it is null when no active shift falls
 * within LOOKBACK_DAYS. Planned shifts need only the schedule; the gap note
 * also needs the last logged shift.
 */
export function shiftNudge({ planned, lastLoggedWorkDate, today }: {
  planned: readonly PlannedShift[] | undefined;
  lastLoggedWorkDate: string | null | undefined;
  today: string;
}): ShiftNudge | undefined {
  if (planned === undefined) {
    return undefined;
  }

  const notLogged = planned
    .filter((shift) => isNotLoggedYet(shift, today))
    .sort((left, right) => left.startsAt.localeCompare(right.startsAt) || left.id.localeCompare(right.id));
  if (notLogged.length > 0) {
    return { kind: 'planned', shifts: notLogged };
  }
  if (!needsLastLoggedShift(planned, today) || lastLoggedWorkDate === undefined) {
    return undefined;
  }

  if (lastLoggedWorkDate === null) {
    return { kind: 'none-recently' };
  }
  const days = daysBetween(lastLoggedWorkDate, today);
  return days >= NUDGE_AFTER_DAYS ? { kind: 'since', lastWorkDate: lastLoggedWorkDate, days } : undefined;
}
