import { edmontonFormat, edmontonToday as fromEdmonton } from '../../domain/edmontonTime';
import { mondayWeekOf } from '../../domain/weekDueBack';

export { edmontonToday } from '../../domain/edmontonTime';

export type DateRange = {
  startDate: string;
  endDate: string;
};

export const PAY_PERIOD_ANCHOR_STORAGE_KEY = 'tipledger.payPeriodAnchor';
const DEFAULT_PAY_PERIOD_ANCHOR = '2025-07-28';

function validPayPeriodAnchor(value: string): string {
  try {
    parseIsoDate(value);
    return value;
  } catch {
    return DEFAULT_PAY_PERIOD_ANCHOR;
  }
}

export function readPayPeriodAnchor(): string {
  try {
    return validPayPeriodAnchor(window.localStorage.getItem(PAY_PERIOD_ANCHOR_STORAGE_KEY) ?? '');
  } catch {
    return DEFAULT_PAY_PERIOD_ANCHOR;
  }
}

/** Called on sign-out, so the next person to sign in on this device starts from the default. */
export function clearPayPeriodAnchor(): void {
  try {
    window.localStorage.removeItem(PAY_PERIOD_ANCHOR_STORAGE_KEY);
  } catch {
    // Blocked storage holds no anchor to remove.
  }
}

export function writePayPeriodAnchor(value: string): string {
  const anchor = validPayPeriodAnchor(value);
  try {
    window.localStorage.setItem(PAY_PERIOD_ANCHOR_STORAGE_KEY, anchor);
  } catch {
    // Blocked storage still allows the current session to use the anchor.
  }
  return anchor;
}

export function payPeriodRange(anchor: string, now = new Date()): DateRange {
  const anchorTime = Date.parse(validPayPeriodAnchor(anchor));
  const daysBetween = (Date.parse(fromEdmonton(now)) - anchorTime) / 86_400_000;
  const startTime = anchorTime + 14 * Math.floor(daysBetween / 14) * 86_400_000;
  return {
    startDate: new Date(startTime).toISOString().slice(0, 10),
    endDate: new Date(startTime + 13 * 86_400_000).toISOString().slice(0, 10),
  };
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function parseIsoDate(value: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    throw new RangeError('Expected a plain YYYY-MM-DD calendar date');
  }
  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new RangeError('Expected a valid plain calendar date');
  }
  return { year, month, day };
}

export function addCalendarDays(value: string, days: number): string {
  const { year, month, day } = parseIsoDate(value);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

export function monthRange(month: string): DateRange {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match) {
    throw new RangeError('Expected a YYYY-MM month');
  }
  const year = Number(match[1]);
  const monthNumber = Number(match[2]);
  if (year < 1 || monthNumber < 1 || monthNumber > 12) {
    throw new RangeError('Expected a valid calendar month');
  }
  return {
    startDate: `${year}-${pad(monthNumber)}-01`,
    endDate: `${year}-${pad(monthNumber)}-${pad(daysInMonth(year, monthNumber))}`,
  };
}

/** Closing shifts end after midnight, so a shift logged before 06:00 belongs to the previous day. */
export const SHIFT_DATE_ROLLOVER_HOUR = 6;

const EDMONTON_DATE_AND_HOUR = edmontonFormat({
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  hourCycle: 'h23',
});

/** The work date a new shift defaults to: the previous day until 06:00 Edmonton time, then today. */
export function edmontonShiftDate(now = new Date()): string {
  const parts = EDMONTON_DATE_AND_HOUR.formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((value) => value.type === type)?.value;
  const today = `${part('year')}-${part('month')}-${part('day')}`;
  return Number(part('hour')) < SHIFT_DATE_ROLLOVER_HOUR ? addCalendarDays(today, -1) : today;
}

export function currentMonthRange(now = new Date()): DateRange {
  const { year, month } = parseIsoDate(fromEdmonton(now));
  return monthRange(`${year}-${pad(month)}`);
}

export function currentYearRange(now = new Date()): DateRange {
  const { year } = parseIsoDate(fromEdmonton(now));
  return {
    startDate: `${year}-01-01`,
    endDate: `${year}-12-31`,
  };
}

export function allTimeRange(now = new Date()): DateRange {
  return {
    startDate: '2025-07-28',
    endDate: fromEdmonton(now),
  };
}

export function mondayWeekRange(now = new Date()): DateRange {
  return mondayWeekOf(fromEdmonton(now));
}
