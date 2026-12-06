import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { allTimeRange, currentMonthRange, currentYearRange, edmontonShiftDate, edmontonToday, mondayWeekRange, monthRange } from './range';
import { PAY_PERIOD_ANCHOR_STORAGE_KEY, clearPayPeriodAnchor, payPeriodRange, readPayPeriodAnchor, writePayPeriodAnchor } from './range';

describe('pay periods', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    ['2025-07-28', '2025-07-28', '2025-08-10'],
    ['2025-08-10', '2025-07-28', '2025-08-10'],
    ['2025-08-11', '2025-08-11', '2025-08-24'],
    ['2025-07-27', '2025-07-14', '2025-07-27'],
    ['2025-07-14', '2025-07-14', '2025-07-27'],
  ])('contains Edmonton date %s', (today, startDate, endDate) => {
    expect(payPeriodRange('2025-07-28', new Date(today + 'T18:00:00Z'))).toEqual({ startDate, endDate });
  });

  it('uses Edmonton today rather than UTC or the shift rollover', () => {
    expect(payPeriodRange('2025-07-28', new Date('2025-08-11T05:30:00Z'))).toEqual({
      startDate: '2025-07-28', endDate: '2025-08-10',
    });
  });

  it('accepts a valid anchor in the first century without Date.UTC year coercion', () => {
    expect(payPeriodRange('0025-07-28', new Date('2025-07-28T18:00:00Z'))).toEqual({
      startDate: '2025-07-21', endDate: '2025-08-03',
    });
  });

  it.each([null, '', '2025-02-29', '2025-07-28T00:00:00Z', 'not a date'])('defaults missing or invalid stored anchor %s', (value) => {
    localStorage.clear();
    if (value !== null) localStorage.setItem(PAY_PERIOD_ANCHOR_STORAGE_KEY, value);
    expect(readPayPeriodAnchor()).toBe('2025-07-28');
  });

  it('clears a stored anchor back to the default', () => {
    writePayPeriodAnchor('2026-08-03');
    expect(localStorage.getItem('tipledger.payPeriodAnchor')).toBe('2026-08-03');
    clearPayPeriodAnchor();
    expect(localStorage.getItem('tipledger.payPeriodAnchor')).toBeNull();
    expect(readPayPeriodAnchor()).toBe('2025-07-28');
    vi.spyOn(localStorage, 'removeItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(() => clearPayPeriodAnchor()).not.toThrow();
  });

  it('validates and persists plain dates', () => {
    expect(writePayPeriodAnchor('2026-08-01')).toBe('2026-08-01');
    expect(readPayPeriodAnchor()).toBe('2026-08-01');
    expect(writePayPeriodAnchor('2026-02-30')).toBe('2025-07-28');
    expect(readPayPeriodAnchor()).toBe('2025-07-28');
  });

  it('survives blocked reads and writes', () => {
    vi.spyOn(localStorage, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(readPayPeriodAnchor()).toBe('2025-07-28');
    expect(writePayPeriodAnchor('2026-08-01')).toBe('2026-08-01');
  });
});

describe('new shift work date', () => {
  it('keeps a shift logged after midnight on the day it started, until 06:00 Edmonton time', () => {
    // A Thursday closing shift logged at 01:30 MDT on Friday.
    expect(edmontonShiftDate(new Date('2026-10-16T07:30:00.000Z'))).toBe('2026-10-15');
    expect(edmontonShiftDate(new Date('2026-10-16T11:59:00.000Z'))).toBe('2026-10-15');
    expect(edmontonShiftDate(new Date('2026-10-16T12:00:00.000Z'))).toBe('2026-10-16');
  });

  it('uses the Edmonton date, not the UTC date, in the evening', () => {
    // 23:30 MDT on Thursday is already Friday in UTC.
    expect(edmontonShiftDate(new Date('2026-10-16T05:30:00.000Z'))).toBe('2026-10-15');
    expect(edmontonShiftDate(new Date('2026-10-15T23:00:00.000Z'))).toBe('2026-10-15');
  });

  it('crosses month boundaries and follows the 06:00 cutoff in standard time', () => {
    expect(edmontonShiftDate(new Date('2026-10-01T06:30:00.000Z'))).toBe('2026-09-30');
    expect(edmontonShiftDate(new Date('2026-02-01T12:30:00.000Z'))).toBe('2026-01-31');
    expect(edmontonShiftDate(new Date('2026-02-01T13:00:00.000Z'))).toBe('2026-02-01');
  });

  it('keeps the 06:00 cutoff on UTC−6 after Alberta stopped changing its clocks', () => {
    // Under the old rules 12:00Z on December 1 was 05:00 MST, the previous work date.
    expect(edmontonShiftDate(new Date('2026-12-01T11:59:00.000Z'))).toBe('2026-11-30');
    expect(edmontonShiftDate(new Date('2026-12-01T12:00:00.000Z'))).toBe('2026-12-01');
    expect(edmontonToday(new Date('2027-01-01T05:30:00.000Z'))).toBe('2026-12-31');
    expect(edmontonToday(new Date('2027-01-01T06:00:00.000Z'))).toBe('2027-01-01');
  });
});

describe('report date ranges', () => {
  it('builds a leap-month range from plain calendar identities', () => {
    expect(monthRange('2024-02')).toEqual({
      startDate: '2024-02-01',
      endDate: '2024-02-29',
    });
  });

  it('uses the Edmonton month rather than UTC when choosing the default report period', () => {
    expect(currentMonthRange(new Date('2024-02-01T01:30:00.000Z'))).toEqual({
      startDate: '2024-01-01',
      endDate: '2024-01-31',
    });
  });

  it('uses Monday through Sunday for an Edmonton reporting week without converting date strings through local time', () => {
    expect(mondayWeekRange(new Date('2026-08-09T18:00:00.000Z'))).toEqual({
      startDate: '2026-08-03',
      endDate: '2026-08-09',
    });
  });

  it('builds an Edmonton current-year range and preserves the known first historical work date for all time', () => {
    expect(currentYearRange(new Date('2026-01-01T01:30:00.000Z'))).toEqual({
      startDate: '2025-01-01',
      endDate: '2025-12-31',
    });
    expect(allTimeRange(new Date('2026-08-08T18:00:00.000Z'))).toEqual({
      startDate: '2025-07-28',
      endDate: '2026-08-08',
    });
  });

  it('places opening Sunday 2026-08-30 in the Mon–Sun week that ends that Sunday', () => {
    expect(mondayWeekRange(new Date('2026-08-30T18:00:00.000Z'))).toEqual({
      startDate: '2026-08-24',
      endDate: '2026-08-30',
    });
  });

  it('starts the first post-opening accrual week on Monday 2026-08-31 through Sunday 2026-09-06', () => {
    expect(mondayWeekRange(new Date('2026-08-31T12:00:00.000Z'))).toEqual({
      startDate: '2026-08-31',
      endDate: '2026-09-06',
    });
    expect(mondayWeekRange(new Date('2026-09-04T20:00:00.000Z'))).toEqual({
      startDate: '2026-08-31',
      endDate: '2026-09-06',
    });
  });

  it('resets the reporting week on the Monday after Sunday end', () => {
    expect(mondayWeekRange(new Date('2026-09-07T06:00:00.000Z'))).toEqual({
      startDate: '2026-09-07',
      endDate: '2026-09-13',
    });
  });

});
