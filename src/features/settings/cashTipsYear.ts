import type { MonthlyEarningsPoint } from '../analytics/types';
import { csvCell, formatCad } from './exportCsv';

export type CashTipsMonth = {
  /** `YYYY-MM`, by Edmonton work date. */
  month: string;
  cashCents: number;
  dueBackCents: number;
};

export type CashTipsYear = {
  year: number;
  months: CashTipsMonth[];
  totalCashCents: number;
  totalDueBackCents: number;
};

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function assertYear(year: number): void {
  if (!Number.isInteger(year) || year < 1 || year > 9999) {
    throw new RangeError('Expected a four-digit calendar year');
  }
}

function addCents(total: number, cents: number): number {
  const sum = total + cents;
  if (!Number.isSafeInteger(cents) || !Number.isSafeInteger(sum)) {
    throw new RangeError('Cents must stay safe integers');
  }
  return sum;
}

/** January 1 to December 31 of a calendar year, as plain work dates. */
export function calendarYearRange(year: number): { startDate: string; endDate: string } {
  assertYear(year);
  const yyyy = String(year).padStart(4, '0');
  return { startDate: `${yyyy}-01-01`, endDate: `${yyyy}-12-31` };
}

/**
 * Twelve months of cash and due-back tips for one calendar year, from the
 * analytics report's monthly points. Months with no shifts show zero, and a
 * point outside the year is ignored. Totals are integer-cent sums of the months.
 */
export function buildCashTipsYear(year: number, monthly: readonly MonthlyEarningsPoint[]): CashTipsYear {
  const { startDate } = calendarYearRange(year);
  const prefix = startDate.slice(0, 5);
  const byMonth = new Map(monthly.filter((point) => point.month.startsWith(prefix)).map((point) => [point.month, point]));
  const months: CashTipsMonth[] = [];
  let totalCashCents = 0;
  let totalDueBackCents = 0;
  for (let month = 1; month <= 12; month += 1) {
    const key = `${prefix}${pad(month)}`;
    const point = byMonth.get(key);
    const cashCents = point?.cashCents ?? 0;
    const dueBackCents = point?.dueBackCents ?? 0;
    totalCashCents = addCents(totalCashCents, cashCents);
    totalDueBackCents = addCents(totalDueBackCents, dueBackCents);
    months.push({ month: key, cashCents, dueBackCents });
  }
  return { year, months, totalCashCents, totalDueBackCents };
}

/**
 * The years the picker offers, newest first: from the year of the first active
 * shift through the current year. Without a first active shift, or before it is
 * known, only the current year is offered, so no untracked year reads as $0.00.
 */
export function cashTipsYearOptions(firstActiveWorkDate: string | null | undefined, currentYear: number): number[] {
  assertYear(currentYear);
  const firstYear = firstActiveWorkDate && /^\d{4}-\d{2}-\d{2}$/.test(firstActiveWorkDate)
    ? Number(firstActiveWorkDate.slice(0, 4))
    : currentYear;
  const years: number[] = [];
  for (let year = currentYear; year >= Math.min(firstYear, currentYear); year -= 1) {
    years.push(year);
  }
  return years;
}

const COLUMNS = ['month', 'cash_tips_cad', 'due_back_tips_cad'] as const;

/** UTF-8 RFC 4180 CSV: one row per month, then the year total. */
export function cashTipsYearCsv(summary: CashTipsYear): string {
  const rows = [
    ...summary.months.map((month) => [month.month, formatCad(month.cashCents), formatCad(month.dueBackCents)]),
    [`${summary.year} total`, formatCad(summary.totalCashCents), formatCad(summary.totalDueBackCents)],
  ];
  const lines = [
    COLUMNS.join(','),
    ...rows.map(([label, cash, dueBack]) => [csvCell(label), csvCell(cash, true), csvCell(dueBack, true)].join(',')),
  ];
  return `${lines.join('\r\n')}\r\n`;
}
