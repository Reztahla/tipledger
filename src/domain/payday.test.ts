import { describe, expect, it } from 'vitest';
import { buildPaydays, type PaydayLedgerTransaction } from './payday';
import { mondayWeekOf } from './weekDueBack';

function accrual(id: string, effectiveDate: string, cents: number): PaydayLedgerTransaction {
  return { id, kind: 'accrual', effectiveDate, signedAmountCents: cents, allocations: [] };
}

/** Allocations are [due-back date, cents], or [date, cents, claim id] to name the claim. */
function payout(id: string, effectiveDate: string, cents: number, allocations: ([string, number] | [string, number, string])[]): PaydayLedgerTransaction {
  return {
    id,
    kind: 'payout',
    effectiveDate,
    signedAmountCents: -cents,
    allocations: allocations.map(([accrualEffectiveDate, amountCents, accrualTransactionId]) => ({
      accrualEffectiveDate,
      amountCents,
      accrualTransactionId: accrualTransactionId ?? `accrual-${accrualEffectiveDate}`,
    })),
  };
}

describe('mondayWeekOf', () => {
  it('runs Monday to Sunday', () => {
    // 2026-08-03 is a Monday.
    expect(mondayWeekOf('2026-08-03')).toEqual({ startDate: '2026-08-03', endDate: '2026-08-09' });
    expect(mondayWeekOf('2026-08-06')).toEqual({ startDate: '2026-08-03', endDate: '2026-08-09' });
    expect(mondayWeekOf('2026-08-09')).toEqual({ startDate: '2026-08-03', endDate: '2026-08-09' });
    expect(mondayWeekOf('2026-08-10')).toEqual({ startDate: '2026-08-10', endDate: '2026-08-16' });
  });

  it('crosses month and year ends', () => {
    expect(mondayWeekOf('2027-01-01')).toEqual({ startDate: '2026-12-28', endDate: '2027-01-03' });
  });

  it('rejects an impossible date', () => {
    expect(() => mondayWeekOf('2026-02-30')).toThrow(RangeError);
    expect(() => mondayWeekOf('Aug 3')).toThrow(RangeError);
  });
});

describe('buildPaydays', () => {
  it('groups a payout by the week of each due-back it settled, with an amount per week', () => {
    const paydays = buildPaydays([
      accrual('a1', '2026-08-04', 2_000),
      accrual('a2', '2026-08-07', 1_500),
      accrual('a3', '2026-08-12', 4_000),
      payout('p1', '2026-08-14', 7_500, [['2026-08-04', 2_000], ['2026-08-07', 1_500], ['2026-08-12', 4_000]]),
    ]);

    expect(paydays).toEqual([{
      payoutId: 'p1',
      effectiveDate: '2026-08-14',
      amountCents: 7_500,
      weeks: [
        { startDate: '2026-08-03', endDate: '2026-08-09', settledCents: 3_500 },
        { startDate: '2026-08-10', endDate: '2026-08-16', settledCents: 4_000 },
      ],
      openingCents: 0,
      unappliedCents: 0,
    }]);
  });

  it('keeps Sunday in its week and starts a new week on Monday', () => {
    const paydays = buildPaydays([
      accrual('sun', '2026-08-09', 1_000),
      accrual('mon', '2026-08-10', 2_000),
      payout('p1', '2026-08-11', 3_000, [['2026-08-09', 1_000], ['2026-08-10', 2_000]]),
    ]);

    expect(paydays[0].weeks).toEqual([
      { startDate: '2026-08-03', endDate: '2026-08-09', settledCents: 1_000 },
      { startDate: '2026-08-10', endDate: '2026-08-16', settledCents: 2_000 },
    ]);
  });

  it('shows each payout only its own part of a week settled across two payouts', () => {
    const [second, first] = buildPaydays([
      accrual('a1', '2026-08-04', 3_000),
      accrual('a2', '2026-08-06', 2_000),
      payout('p1', '2026-08-08', 4_000, [['2026-08-04', 3_000], ['2026-08-06', 1_000]]),
      payout('p2', '2026-08-20', 1_000, [['2026-08-06', 1_000]]),
    ]);

    expect(first.weeks).toEqual([{ startDate: '2026-08-03', endDate: '2026-08-09', settledCents: 4_000 }]);
    expect(second.weeks).toEqual([{ startDate: '2026-08-03', endDate: '2026-08-09', settledCents: 1_000 }]);
  });

  it('depends only on the payout\'s own allocations, not on later accruals or payouts', () => {
    const before = [
      accrual('a1', '2026-08-04', 3_000),
      payout('p1', '2026-08-05', 2_000, [['2026-08-04', 2_000]]),
    ];
    const pastBefore = buildPaydays(before).find((payday) => payday.payoutId === 'p1');

    // A shift later in the same week, logged after the payout.
    const withLaterAccrual = [...before, accrual('a2', '2026-08-08', 5_000)];
    expect(buildPaydays(withLaterAccrual).find((payday) => payday.payoutId === 'p1')).toEqual(pastBefore);

    // A later payout settles the rest of that week.
    const withLaterPayout = [...withLaterAccrual, payout('p2', '2026-08-12', 6_000, [['2026-08-04', 1_000], ['2026-08-08', 5_000]])];
    expect(buildPaydays(withLaterPayout).find((payday) => payday.payoutId === 'p1')).toEqual(pastBefore);
    expect(pastBefore?.weeks).toEqual([{ startDate: '2026-08-03', endDate: '2026-08-09', settledCents: 2_000 }]);
  });

  it('shows the credit beyond what is owed as unapplied, after a later shift took part of it', () => {
    // $60 accrues and a $100 payout settles it. A $30 shift logged later takes
    // $30 of the $40 left over, so $10 stays unapplied. A $10 payout then finds
    // nothing owed. The ledger balance is -$20, both unapplied amounts.
    const [latest, earlier] = buildPaydays([
      accrual('a1', '2026-08-04', 6_000),
      payout('p1', '2026-08-08', 10_000, [['2026-08-04', 6_000], ['2026-08-12', 3_000]]),
      accrual('a2', '2026-08-12', 3_000),
      payout('p2', '2026-08-14', 1_000, []),
    ]);

    expect(latest.weeks).toEqual([]);
    expect(latest.unappliedCents).toBe(1_000);
    expect(earlier.weeks).toEqual([
      { startDate: '2026-08-03', endDate: '2026-08-09', settledCents: 6_000 },
      { startDate: '2026-08-10', endDate: '2026-08-16', settledCents: 3_000 },
    ]);
    expect(earlier.unappliedCents).toBe(1_000);
  });

  it('shows what a payout settled of the opening balance apart from shift weeks', () => {
    const [payday] = buildPaydays([
      { id: 'o', kind: 'opening', effectiveDate: '2026-08-01', signedAmountCents: 5_000, allocations: [] },
      accrual('a1', '2026-08-04', 1_000),
      payout('p1', '2026-08-08', 5_500, [['2026-08-01', 5_000, 'o'], ['2026-08-04', 500]]),
    ]);

    expect(payday.weeks).toEqual([{ startDate: '2026-08-03', endDate: '2026-08-09', settledCents: 500 }]);
    expect(payday.openingCents).toBe(5_000);
    expect(payday.unappliedCents).toBe(0);
  });

  it('lists only payouts, newest first, and ignores openings and adjustments', () => {
    const paydays = buildPaydays([
      { id: 'o', kind: 'opening', effectiveDate: '2026-08-01', signedAmountCents: 5_000, allocations: [] },
      accrual('a1', '2026-08-04', 1_000),
      payout('p1', '2026-08-05', 1_000, [['2026-08-04', 1_000]]),
      { id: 'adj', kind: 'adjustment', effectiveDate: '2026-08-06', signedAmountCents: -300, allocations: [] },
      payout('p2', '2026-08-12', 500, []),
    ]);

    expect(paydays.map((payday) => payday.payoutId)).toEqual(['p2', 'p1']);
  });

  it('keeps every amount in integer cents', () => {
    const [payday] = buildPaydays([
      accrual('a1', '2026-08-04', 1),
      accrual('a2', '2026-08-05', 2),
      payout('p1', '2026-08-06', 3, [['2026-08-04', 1], ['2026-08-05', 2]]),
    ]);

    expect(payday.weeks[0].settledCents).toBe(3);
    expect(() => buildPaydays([payout('p1', '2026-08-06', 1, [['2026-08-04', 0.5]])])).toThrow(RangeError);
  });
});
