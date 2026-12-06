import { describe, expect, it } from 'vitest';
import {
  buildTaxYearPack,
  taxYearOptions,
  taxYearPackCsv,
  type TaxYearMonth,
  type TaxYearSummary,
} from './taxYearPack';

function monthRow(month: string, overrides: Partial<TaxYearMonth> = {}): TaxYearMonth {
  const normalMinutes = overrides.normalMinutes ?? 0;
  const supervisorMinutes = overrides.supervisorMinutes ?? 0;
  const normalGrossWageCents = overrides.normalGrossWageCents ?? 0;
  const supervisorGrossWageCents = overrides.supervisorGrossWageCents ?? 0;
  return {
    month,
    normalMinutes,
    supervisorMinutes,
    totalMinutes: overrides.totalMinutes ?? normalMinutes + supervisorMinutes,
    normalGrossWageCents,
    supervisorGrossWageCents,
    totalGrossWageCents: overrides.totalGrossWageCents ?? normalGrossWageCents + supervisorGrossWageCents,
    cashTipsCents: overrides.cashTipsCents ?? 0,
    dueBackAccruedCents: overrides.dueBackAccruedCents ?? 0,
    deductionsCents: overrides.deductionsCents ?? 0,
    payoutsReceivedCents: overrides.payoutsReceivedCents ?? 0,
    adjustmentsCents: overrides.adjustmentsCents ?? 0,
  };
}

function summaryFixture(overrides: Partial<TaxYearSummary> = {}): TaxYearSummary {
  const months = overrides.months ?? [];
  const sum = (field: keyof Omit<TaxYearMonth, 'month'>) => months.reduce((total, row) => total + row[field], 0);
  return {
    year: overrides.year ?? 2026,
    months,
    annual: overrides.annual ?? {
      normalMinutes: sum('normalMinutes'),
      supervisorMinutes: sum('supervisorMinutes'),
      totalMinutes: sum('totalMinutes'),
      normalGrossWageCents: sum('normalGrossWageCents'),
      supervisorGrossWageCents: sum('supervisorGrossWageCents'),
      totalGrossWageCents: sum('totalGrossWageCents'),
      cashTipsCents: sum('cashTipsCents'),
      dueBackAccruedCents: sum('dueBackAccruedCents'),
      deductionsCents: sum('deductionsCents'),
      payoutsReceivedCents: sum('payoutsReceivedCents'),
      adjustmentsCents: sum('adjustmentsCents'),
      yearEndBalanceCents: 0,
    },
    payoutEvents: overrides.payoutEvents ?? [],
    firstActiveWorkDate: overrides.firstActiveWorkDate ?? null,
    firstLedgerDate: overrides.firstLedgerDate ?? null,
  };
}

describe('buildTaxYearPack', () => {
  it('fills all twelve calendar months with zeros for empty months and ignores out-of-year points', () => {
    const pack = buildTaxYearPack(summaryFixture({
      year: 2026,
      months: [
        monthRow('2025-12', { cashTipsCents: 9_999 }),
        monthRow('2026-02', {
          normalMinutes: 120,
          supervisorMinutes: 60,
          normalGrossWageCents: 3_000,
          supervisorGrossWageCents: 2_000,
          cashTipsCents: 1_500,
          dueBackAccruedCents: 4_000,
          deductionsCents: 250,
          payoutsReceivedCents: 3_500,
          adjustmentsCents: -200,
        }),
      ],
      annual: {
        normalMinutes: 120,
        supervisorMinutes: 60,
        totalMinutes: 180,
        normalGrossWageCents: 3_000,
        supervisorGrossWageCents: 2_000,
        totalGrossWageCents: 5_000,
        cashTipsCents: 1_500,
        dueBackAccruedCents: 4_000,
        deductionsCents: 250,
        payoutsReceivedCents: 3_500,
        adjustmentsCents: -200,
        yearEndBalanceCents: 1_800,
      },
    }));

    expect(pack.months).toHaveLength(12);
    expect(pack.months[0].month).toBe('2026-01');
    expect(pack.months[0].totalGrossWageCents).toBe(0);
    expect(pack.months[1].totalMinutes).toBe(180);
    expect(pack.months[11].month).toBe('2026-12');
    expect(pack.annual.cashTipsCents).toBe(1_500);
    expect(pack.annual.yearEndBalanceCents).toBe(1_800);
  });

  it('throws RangeError on non-integer year, unsafe integer overflow, or mismatched role totals', () => {
    expect(() => buildTaxYearPack(summaryFixture({ year: 0 }))).toThrow(RangeError);
    expect(() => buildTaxYearPack(summaryFixture({ year: 2026.5 }))).toThrow(RangeError);
    expect(() => buildTaxYearPack(summaryFixture({
      months: [
        monthRow('2026-01', { cashTipsCents: Number.MAX_SAFE_INTEGER }),
        monthRow('2026-02', { cashTipsCents: 1 }),
      ],
    }))).toThrow(RangeError);
    expect(() => buildTaxYearPack(summaryFixture({
      months: [
        monthRow('2026-01', { normalMinutes: 60, supervisorMinutes: 30, totalMinutes: 100 }),
      ],
    }))).toThrow(RangeError);
    expect(() => buildTaxYearPack(summaryFixture({
      months: [
        monthRow('2026-01', { normalGrossWageCents: 100, supervisorGrossWageCents: 200, totalGrossWageCents: 301 }),
      ],
    }))).toThrow(RangeError);
  });
});

describe('taxYearOptions', () => {
  it('starts from the earliest of firstActiveWorkDate and firstLedgerDate, newest first', () => {
    expect(taxYearOptions('2025-12-31', '2024-06-01', 2026)).toEqual([2026, 2025, 2024]);
    expect(taxYearOptions('2024-01-01', '2025-01-01', 2026)).toEqual([2026, 2025, 2024]);
  });

  it('offers only the current year when neither date exists or both are in the future', () => {
    expect(taxYearOptions(null, null, 2026)).toEqual([2026]);
    expect(taxYearOptions(undefined, undefined, 2026)).toEqual([2026]);
    expect(taxYearOptions('2028-01-01', '2027-01-01', 2026)).toEqual([2026]);
  });
});

describe('taxYearPackCsv', () => {
  it('writes RFC 4180 CSV with CRA T1 & Alberta AB428 summary, 12-month breakdown, and neutralized payout log', () => {
    const pack = buildTaxYearPack(summaryFixture({
      year: 2026,
      months: [
        monthRow('2026-01', {
          normalMinutes: 90,
          supervisorMinutes: 30,
          normalGrossWageCents: 2_250,
          supervisorGrossWageCents: 900,
          cashTipsCents: 1_234,
          dueBackAccruedCents: 5_000,
          deductionsCents: 200,
          payoutsReceivedCents: 15_000,
          adjustmentsCents: 700,
        }),
      ],
      annual: {
        normalMinutes: 90,
        supervisorMinutes: 30,
        totalMinutes: 120,
        normalGrossWageCents: 2_250,
        supervisorGrossWageCents: 900,
        totalGrossWageCents: 3_150,
        cashTipsCents: 1_234,
        dueBackAccruedCents: 5_000,
        deductionsCents: 200,
        payoutsReceivedCents: 15_000,
        adjustmentsCents: 700,
        yearEndBalanceCents: 6_700,
      },
      payoutEvents: [
        { effectiveOn: '2026-01-02', kind: 'payout', amountCents: 15_000, note: 'Biweekly payout' },
        { effectiveOn: '2026-01-15', kind: 'adjustment', amountCents: 700, note: '=SUM(A1:A2), correction' },
      ],
    }));

    const csv = taxYearPackCsv(pack);
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(csv).toContain('T4 Box 14 cross-check');
    expect(csv).not.toContain('CRA T1 Line 10400');
    expect(csv).toContain('Includes prior-year carryover paid this year. Compare with tips included on your T4.');
    expect(csv).toContain('CRA T1 Line 26000');
    expect(csv).toContain('Estimated gross wages (total),31.50,2:00,T4 Box 14 cross-check\r\n');
    expect(csv).toContain('Cash tips,12.34,,Compare with tips included on your T4\r\n');
    expect(csv).toContain('Year-end unpaid due-back balance (2026-12-31),67.00,,Cumulative ledger balance through Dec 31 (excludes cash tips)\r\n');
    expect(csv).toContain('month,normal_hours,supervisor_hours,gross_wages_cad,cash_tips_cad,due_back_accrued_cad,payouts_received_cad,adjustments_cad,deductions_cad\r\n');
    expect(csv).toContain('2026-01,1:30,0:30,31.50,12.34,50.00,150.00,7.00,2.00\r\n');
    expect(csv).toContain('2026-12,0:00,0:00,0.00,0.00,0.00,0.00,0.00,0.00\r\n');
    expect(csv).toContain('2026 total,1:30,0:30,31.50,12.34,50.00,150.00,7.00,2.00\r\n');
    expect(csv).toContain('date,type,amount_cad,note\r\n');
    expect(csv).toContain('2026-01-02,payout,150.00,Biweekly payout\r\n');
    expect(csv).toContain('2026-01-15,adjustment,7.00,"\'=SUM(A1:A2), correction"\r\n');
  });
});
