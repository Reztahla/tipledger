// Shared display formatting. Values stay integer cents and plain YYYY-MM-DD
// dates everywhere else; these helpers only turn them into visible text.

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

function groupedDigits(value: string): string {
  return value.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Exact CAD amount from integer cents: `$1,234.56`, `-$1.25`. */
export function formatMoney(cents: number | bigint): string {
  if (typeof cents === 'number' && !Number.isSafeInteger(cents)) {
    throw new RangeError('CAD cents must be a safe integer');
  }
  const value = typeof cents === 'bigint' ? cents : BigInt(cents);
  const negative = value < 0n;
  const digits = String(negative ? -value : value);
  const fraction = digits.length === 1 ? `0${digits}` : digits.slice(-2);
  const dollars = digits.length <= 2 ? '0' : digits.slice(0, -2);
  return `${negative ? '-' : ''}$${groupedDigits(dollars)}.${fraction}`;
}

/** Ledger movement with an explicit direction: `+$12.00`, `-$12.00`, `$0.00`. */
export function formatSignedMoney(cents: number): string {
  return cents > 0 ? `+${formatMoney(cents)}` : formatMoney(cents);
}

export function formatDuration(minutes: number): string {
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

type PlainDate = { year: number; month: number; day: number };

function parsePlainDate(isoDate: string): PlainDate | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) {
    return null;
  }
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return month >= 1 && month <= 12 && day >= 1 && day <= 31 ? { year, month, day } : null;
}

/** ISO weekday, Monday = 1 through Sunday = 7. */
export function isoWeekday(isoDate: string): number {
  const date = parsePlainDate(isoDate);
  if (!date) {
    return 1;
  }
  const utc = new Date(0);
  utc.setUTCFullYear(date.year, date.month - 1, date.day);
  const sundayBased = utc.getUTCDay();
  return sundayBased === 0 ? 7 : sundayBased;
}

/** `September 22, 2026` */
export function formatLongDate(isoDate: string): string {
  const date = parsePlainDate(isoDate);
  return date ? `${MONTHS[date.month - 1]} ${date.day}, ${date.year}` : isoDate;
}

/** `Sep 22, 2026` */
export function formatMediumDate(isoDate: string): string {
  const date = parsePlainDate(isoDate);
  return date ? `${MONTHS_SHORT[date.month - 1]} ${date.day}, ${date.year}` : isoDate;
}

/** `Sep 22` */
export function formatShortDate(isoDate: string): string {
  const date = parsePlainDate(isoDate);
  return date ? `${MONTHS_SHORT[date.month - 1]} ${date.day}` : isoDate;
}

/** `Tuesday` */
export function formatWeekday(isoDate: string): string {
  return WEEKDAYS[isoWeekday(isoDate) - 1];
}

/** `Tue` */
export function formatShortWeekday(isoDate: string): string {
  return formatWeekday(isoDate).slice(0, 3);
}

/** `Tuesday, September 22` */
export function formatWeekdayDate(isoDate: string): string {
  const date = parsePlainDate(isoDate);
  return date ? `${formatWeekday(isoDate)}, ${MONTHS[date.month - 1]} ${date.day}` : isoDate;
}

function lastDayOfMonth(year: number, month: number): number {
  if (month === 2) {
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** Compact inclusive range: `September 2026`, `Sep 2 – 8, 2026`, `Aug 29 – Sep 4, 2026`. */
export function formatDateRange(startDate: string, endDate: string): string {
  const start = parsePlainDate(startDate);
  const end = parsePlainDate(endDate);
  if (!start || !end) {
    return `${startDate} – ${endDate}`;
  }
  if (startDate === endDate) {
    return formatMediumDate(startDate);
  }
  if (start.year === end.year && start.month === end.month) {
    if (start.day === 1 && end.day === lastDayOfMonth(end.year, end.month)) {
      return `${MONTHS[start.month - 1]} ${start.year}`;
    }
    return `${MONTHS_SHORT[start.month - 1]} ${start.day} – ${end.day}, ${end.year}`;
  }
  if (start.year === end.year) {
    if (start.month === 1 && start.day === 1 && end.month === 12 && end.day === 31) {
      return String(start.year);
    }
    return `${formatShortDate(startDate)} – ${formatShortDate(endDate)}, ${end.year}`;
  }
  return `${formatMediumDate(startDate)} – ${formatMediumDate(endDate)}`;
}
