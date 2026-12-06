import type { ShiftDetails } from '../../db/shiftQueries';
import { formatWeekdayDate } from '../../ui/format';
import { SHIFT_DATE_ROLLOVER_HOUR } from '../analytics/range';
import { minutesToTimeInput, shiftFormEditBlocker, type FormSegment } from './shiftFormSchema';

/** How many days, ending today, Add shift searches for the last shift. */
export const LAST_SHIFT_LOOKBACK_DAYS = 60;

/** The last shift's work date and segments, ready for the shift form. */
export type LastShiftCopy = {
  workDate: string;
  segments: FormSegment[];
};

// Closing times before 06:00 belong to the previous business day, so they sort after the evening.
const ROLLOVER_MINUTE = SHIFT_DATE_ROLLOVER_HOUR * 60;

function businessStartMinute(shift: ShiftDetails): number {
  return Math.min(...shift.segments.map(({ startMinute }) => (
    startMinute < ROLLOVER_MINUTE ? startMinute + 1440 : startMinute
  )));
}

function isLater(candidate: ShiftDetails, current: ShiftDetails): boolean {
  if (candidate.workDate !== current.workDate) {
    return candidate.workDate > current.workDate;
  }
  const startDifference = businessStartMinute(candidate) - businessStartMinute(current);
  if (startDifference !== 0) {
    return startDifference > 0;
  }
  return Date.parse(candidate.createdAt) > Date.parse(current.createdAt);
}

/**
 * The latest active shift, by work date and then start time, as Add shift
 * copies it: its segments' times and roles, never its date, tips, deduction or
 * note. Null when there is none, or when the latest shift can't be edited in
 * the form (more than two segments, or a 00:00–24:00 segment). An older shift
 * isn't offered instead, because it isn't the last shift.
 */
export function lastShiftCopy(shifts: readonly ShiftDetails[]): LastShiftCopy | null {
  const latest = shifts
    .filter((shift) => shift.status === 'active')
    .reduce<ShiftDetails | undefined>((current, shift) => (!current || isLater(shift, current) ? shift : current), undefined);
  if (!latest || shiftFormEditBlocker(latest.segments) !== null) {
    return null;
  }

  return {
    workDate: latest.workDate,
    segments: latest.segments.map((segment) => ({
      start: minutesToTimeInput(segment.startMinute),
      end: minutesToTimeInput(segment.endMinute),
      role: segment.role,
    })),
  };
}

/** "Thursday, August 6 · 17:00–21:50", with each segment's times. */
export function describeLastShift(copy: LastShiftCopy): string {
  const times = copy.segments.map((segment) => `${segment.start}–${segment.end}`).join(', ');
  return `${formatWeekdayDate(copy.workDate)} · ${times}`;
}
