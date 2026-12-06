import { describe, expect, it } from 'vitest';
import { sumActiveDueBackCentsInRange } from './weekDueBack';

describe('sumActiveDueBackCentsInRange', () => {
  const weekContainingOpeningSundayVsFirstMonday = {
    // Week of the first Monday accrual after go-live opening Sunday 2026-08-30.
    startDate: '2026-08-31',
    endDate: '2026-09-06',
  };

  const weekContainingOpeningSunday = {
    startDate: '2026-08-24',
    endDate: '2026-08-30',
  };

  it('sums only active shifts inside the Mon–Sun week (Fri 2026-09-04 sanity: $123.40 + $56.70)', () => {
    const total = sumActiveDueBackCentsInRange(
      [
        { workDate: '2026-08-30', dueBackCents: 25_000, status: 'active' }, // opening Sunday — prior week
        { workDate: '2026-08-31', dueBackCents: 12_340, status: 'active' },
        { workDate: '2026-09-02', dueBackCents: 5_670, status: 'active' },
        { workDate: '2026-09-07', dueBackCents: 3_210, status: 'active' }, // next Monday
      ],
      weekContainingOpeningSundayVsFirstMonday,
    );

    expect(total).toBe(18_010);
  });

  it('keeps an opening-Sunday shift in the week that ends that Sunday, not the following Monday week', () => {
    expect(
      sumActiveDueBackCentsInRange(
        [{ workDate: '2026-08-30', dueBackCents: 4_321, status: 'active' }],
        weekContainingOpeningSunday,
      ),
    ).toBe(4_321);

    expect(
      sumActiveDueBackCentsInRange(
        [{ workDate: '2026-08-30', dueBackCents: 4_321, status: 'active' }],
        weekContainingOpeningSundayVsFirstMonday,
      ),
    ).toBe(0);
  });

  it('excludes retired shifts and never folds an opening ledger amount into weekly due-back', () => {
    // Opening $250.00 is a ledger transaction, not a shift tip — callers must not pass it here.
    const total = sumActiveDueBackCentsInRange(
      [
        { workDate: '2026-08-31', dueBackCents: 12_340, status: 'active' },
        { workDate: '2026-09-02', dueBackCents: 5_670, status: 'retired' },
      ],
      weekContainingOpeningSundayVsFirstMonday,
    );

    expect(total).toBe(12_340);
  });

  it('sums due-back only (cash stays off this metric and off the ledger)', () => {
    expect(
      sumActiveDueBackCentsInRange(
        [{ workDate: '2026-09-01', dueBackCents: 100, status: 'active' }],
        weekContainingOpeningSundayVsFirstMonday,
      ),
    ).toBe(100);
  });

  it('rejects unsafe or inverted inputs', () => {
    expect(() => sumActiveDueBackCentsInRange(
      [{ workDate: '2026-09-01', dueBackCents: -1 }],
      weekContainingOpeningSundayVsFirstMonday,
    )).toThrow(RangeError);

    expect(() => sumActiveDueBackCentsInRange(
      [{ workDate: '2026-09-01', dueBackCents: 1 }],
      { startDate: '2026-09-06', endDate: '2026-08-31' },
    )).toThrow(RangeError);
  });
});
