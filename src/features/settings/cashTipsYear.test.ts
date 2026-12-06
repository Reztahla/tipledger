import { describe, expect, it } from 'vitest';
import type { MonthlyEarningsPoint } from '../analytics/types';
import { buildCashTipsYear, calendarYearRange, cashTipsYearCsv, cashTipsYearOptions } from './cashTipsYear';

function point(month: string, cashCents: number, dueBackCents = 0): MonthlyEarningsPoint {
  return { month, grossWageCents: 0, dueBackCents, cashCents };
}

describe('calendarYearRange', () => {
  it('covers January 1 through December 31', () => {
    expect(calendarYearRange(2026)).toEqual({ startDate: '2026-01-01', endDate: '2026-12-31' });
  });

  it('includes a leap day in the range', () => {
    const { startDate, endDate } = calendarYearRange(2028);
    expect('2028-02-29' >= startDate && '2028-02-29' <= endDate).toBe(true);
  });

  it('rejects a year that is not a whole calendar year', () => {
    expect(() => calendarYearRange(2026.5)).toThrow(RangeError);
    expect(() => calendarYearRange(0)).toThrow(RangeError);
  });
});

describe('buildCashTipsYear', () => {
  it('lists all twelve months, with zero for months without shifts', () => {
    const year = buildCashTipsYear(2026, [point('2026-03', 1_250, 400)]);

    expect(year.months).toHaveLength(12);
    expect(year.months[0]).toEqual({ month: '2026-01', cashCents: 0, dueBackCents: 0 });
    expect(year.months[2]).toEqual({ month: '2026-03', cashCents: 1_250, dueBackCents: 400 });
    expect(year.months[11].month).toBe('2026-12');
  });

  it('keeps December 31 and January 1 in their own years', () => {
    const monthly = [point('2025-12', 999, 1), point('2026-01', 101, 2), point('2026-12', 303, 3), point('2027-01', 777, 4)];

    const year = buildCashTipsYear(2026, monthly);

    expect(year.months[0].cashCents).toBe(101);
    expect(year.months[11].cashCents).toBe(303);
    expect(year.totalCashCents).toBe(404);
    expect(year.totalDueBackCents).toBe(5);
  });

  it('totals the months in exact integer cents', () => {
    const monthly = Array.from({ length: 12 }, (_, index) => point(`2026-${String(index + 1).padStart(2, '0')}`, 10, 1));
    monthly[5] = point('2026-06', 1, 3);

    const year = buildCashTipsYear(2026, monthly);

    expect(year.totalCashCents).toBe(111);
    expect(year.totalDueBackCents).toBe(14);
    expect(Number.isInteger(year.totalCashCents)).toBe(true);
  });

  it('refuses a total past the safe integer range instead of rounding', () => {
    const monthly = [point('2026-01', Number.MAX_SAFE_INTEGER), point('2026-02', 1)];

    expect(() => buildCashTipsYear(2026, monthly)).toThrow(RangeError);
  });
});

describe('cashTipsYearCsv', () => {
  it('writes each month and the year total as CAD amounts', () => {
    const csv = cashTipsYearCsv(buildCashTipsYear(2026, [point('2026-01', 5, 120_000), point('2026-02', 12_345)]));
    const lines = csv.split('\r\n');

    expect(lines[0]).toBe('month,cash_tips_cad,due_back_tips_cad');
    expect(lines[1]).toBe('2026-01,0.05,1200.00');
    expect(lines[2]).toBe('2026-02,123.45,0.00');
    expect(lines[12]).toBe('2026-12,0.00,0.00');
    expect(lines[13]).toBe('2026 total,123.50,1200.00');
    expect(lines).toHaveLength(15);
    expect(csv.endsWith('\r\n')).toBe(true);
  });
});

describe('cashTipsYearOptions', () => {
  it('runs from the year of the first active shift to the current year, newest first', () => {
    expect(cashTipsYearOptions('2024-11-03', 2026)).toEqual([2026, 2025, 2024]);
  });

  it('starts at the year of a first shift on January 1 or December 31', () => {
    expect(cashTipsYearOptions('2025-12-31', 2026)).toEqual([2026, 2025]);
    expect(cashTipsYearOptions('2026-01-01', 2026)).toEqual([2026]);
  });

  it('offers only the current year with no active shifts, or before the first is known', () => {
    expect(cashTipsYearOptions(null, 2026)).toEqual([2026]);
    expect(cashTipsYearOptions(undefined, 2026)).toEqual([2026]);
  });

  it('never offers a year after the current one', () => {
    expect(cashTipsYearOptions('2027-02-01', 2026)).toEqual([2026]);
  });
});
