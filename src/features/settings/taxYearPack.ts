import { csvCell, formatCad } from './exportCsv';

export type TaxYearMonth = {
  /** `YYYY-MM`, by Edmonton work date / ledger effective date. */
  month: string;
  normalMinutes: number;
  supervisorMinutes: number;
  totalMinutes: number;
  normalGrossWageCents: number;
  supervisorGrossWageCents: number;
  totalGrossWageCents: number;
  cashTipsCents: number;
  dueBackAccruedCents: number;
  deductionsCents: number;
  payoutsReceivedCents: number;
  adjustmentsCents: number;
};

export type TaxYearAnnual = {
  normalMinutes: number;
  supervisorMinutes: number;
  totalMinutes: number;
  normalGrossWageCents: number;
  supervisorGrossWageCents: number;
  totalGrossWageCents: number;
  cashTipsCents: number;
  dueBackAccruedCents: number;
  deductionsCents: number;
  payoutsReceivedCents: number;
  adjustmentsCents: number;
  yearEndBalanceCents: number;
};

export type TaxYearPayoutEvent = {
  effectiveOn: string;
  kind: 'payout' | 'adjustment';
  amountCents: number;
  note: string | null;
};

export type TaxYearSummary = {
  year: number;
  months: TaxYearMonth[];
  annual: TaxYearAnnual;
  payoutEvents: TaxYearPayoutEvent[];
  firstActiveWorkDate?: string | null;
  firstLedgerDate?: string | null;
};

export type TaxYearPack = {
  year: number;
  months: TaxYearMonth[];
  annual: TaxYearAnnual;
  payoutEvents: TaxYearPayoutEvent[];
};

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

function assertYear(year: number): void {
  if (!Number.isInteger(year) || year < 1 || year > 9999) {
    throw new RangeError('Expected a four-digit calendar year');
  }
}

function assertSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be a safe integer`);
  }
}

function assertNonNegativeSafeInteger(value: number, label: string): void {
  assertSafeInteger(value, label);
  if (value < 0) {
    throw new RangeError(`${label} must not be negative`);
  }
}

function addSafeInt(total: number, value: number, label: string): number {
  assertSafeInteger(value, label);
  const sum = total + value;
  if (!Number.isSafeInteger(sum)) {
    throw new RangeError(`${label} must stay within safe integers`);
  }
  return sum;
}

function formatHours(minutes: number): string {
  assertNonNegativeSafeInteger(minutes, 'Minutes');
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
}

/**
 * Pure integer-cent validator & normalizer for an annual tax-filing summary.
 * Produces all 12 calendar months (`YYYY-01`..`YYYY-12`), recomputes annual
 * totals in safe integer cents, and rejects overflow or non-reconciling inputs
 * with a `RangeError`.
 */
export function buildTaxYearPack(summary: TaxYearSummary): TaxYearPack {
  assertYear(summary.year);
  const yyyy = String(summary.year).padStart(4, '0');
  const prefix = `${yyyy}-`;
  const byMonth = new Map(
    summary.months
      .filter((point) => point.month.startsWith(prefix))
      .map((point) => [point.month, point]),
  );

  const months: TaxYearMonth[] = [];
  let normalMinutes = 0;
  let supervisorMinutes = 0;
  let totalMinutes = 0;
  let normalGrossWageCents = 0;
  let supervisorGrossWageCents = 0;
  let totalGrossWageCents = 0;
  let cashTipsCents = 0;
  let dueBackAccruedCents = 0;
  let deductionsCents = 0;
  let payoutsReceivedCents = 0;
  let adjustmentsCents = 0;

  for (let monthIndex = 1; monthIndex <= 12; monthIndex += 1) {
    const key = `${prefix}${pad(monthIndex)}`;
    const point = byMonth.get(key);
    const row: TaxYearMonth = {
      month: key,
      normalMinutes: point?.normalMinutes ?? 0,
      supervisorMinutes: point?.supervisorMinutes ?? 0,
      totalMinutes: point?.totalMinutes ?? 0,
      normalGrossWageCents: point?.normalGrossWageCents ?? 0,
      supervisorGrossWageCents: point?.supervisorGrossWageCents ?? 0,
      totalGrossWageCents: point?.totalGrossWageCents ?? 0,
      cashTipsCents: point?.cashTipsCents ?? 0,
      dueBackAccruedCents: point?.dueBackAccruedCents ?? 0,
      deductionsCents: point?.deductionsCents ?? 0,
      payoutsReceivedCents: point?.payoutsReceivedCents ?? 0,
      adjustmentsCents: point?.adjustmentsCents ?? 0,
    };

    assertNonNegativeSafeInteger(row.normalMinutes, 'Normal minutes');
    assertNonNegativeSafeInteger(row.supervisorMinutes, 'Supervisor minutes');
    assertNonNegativeSafeInteger(row.totalMinutes, 'Total minutes');
    if (addSafeInt(row.normalMinutes, row.supervisorMinutes, 'Total minutes') !== row.totalMinutes) {
      throw new RangeError('Role minutes must sum to total minutes');
    }

    assertNonNegativeSafeInteger(row.normalGrossWageCents, 'Normal gross wage');
    assertNonNegativeSafeInteger(row.supervisorGrossWageCents, 'Supervisor gross wage');
    assertNonNegativeSafeInteger(row.totalGrossWageCents, 'Total gross wage');
    if (addSafeInt(row.normalGrossWageCents, row.supervisorGrossWageCents, 'Total gross wage') !== row.totalGrossWageCents) {
      throw new RangeError('Role gross wages must sum to total gross wage');
    }

    assertNonNegativeSafeInteger(row.cashTipsCents, 'Cash tips');
    assertNonNegativeSafeInteger(row.dueBackAccruedCents, 'Due-back accrued');
    assertNonNegativeSafeInteger(row.deductionsCents, 'Deductions');
    assertNonNegativeSafeInteger(row.payoutsReceivedCents, 'Payouts received');
    assertSafeInteger(row.adjustmentsCents, 'Adjustments');

    normalMinutes = addSafeInt(normalMinutes, row.normalMinutes, 'Annual normal minutes');
    supervisorMinutes = addSafeInt(supervisorMinutes, row.supervisorMinutes, 'Annual supervisor minutes');
    totalMinutes = addSafeInt(totalMinutes, row.totalMinutes, 'Annual total minutes');
    normalGrossWageCents = addSafeInt(normalGrossWageCents, row.normalGrossWageCents, 'Annual normal gross wage');
    supervisorGrossWageCents = addSafeInt(supervisorGrossWageCents, row.supervisorGrossWageCents, 'Annual supervisor gross wage');
    totalGrossWageCents = addSafeInt(totalGrossWageCents, row.totalGrossWageCents, 'Annual total gross wage');
    cashTipsCents = addSafeInt(cashTipsCents, row.cashTipsCents, 'Annual cash tips');
    dueBackAccruedCents = addSafeInt(dueBackAccruedCents, row.dueBackAccruedCents, 'Annual due-back accrued');
    deductionsCents = addSafeInt(deductionsCents, row.deductionsCents, 'Annual deductions');
    payoutsReceivedCents = addSafeInt(payoutsReceivedCents, row.payoutsReceivedCents, 'Annual payouts received');
    adjustmentsCents = addSafeInt(adjustmentsCents, row.adjustmentsCents, 'Annual adjustments');

    months.push(row);
  }

  assertSafeInteger(summary.annual.yearEndBalanceCents, 'Year-end balance');
  const payoutEvents = summary.payoutEvents.map((event) => {
    assertSafeInteger(event.amountCents, 'Payout event amount');
    return {
      effectiveOn: event.effectiveOn,
      kind: event.kind,
      amountCents: event.amountCents,
      note: event.note,
    };
  });

  return {
    year: summary.year,
    months,
    annual: {
      normalMinutes,
      supervisorMinutes,
      totalMinutes,
      normalGrossWageCents,
      supervisorGrossWageCents,
      totalGrossWageCents,
      cashTipsCents,
      dueBackAccruedCents,
      deductionsCents,
      payoutsReceivedCents,
      adjustmentsCents,
      yearEndBalanceCents: summary.annual.yearEndBalanceCents,
    },
    payoutEvents,
  };
}

/**
 * Years offered by the tax-filing pack picker, newest first: from the earliest
 * active shift or ledger date through the current year. Without any recorded
 * date, only the current year is offered.
 */
export function taxYearOptions(
  firstActiveWorkDate: string | null | undefined,
  firstLedgerDate: string | null | undefined,
  currentYear: number,
): number[] {
  assertYear(currentYear);
  const candidates = [firstActiveWorkDate, firstLedgerDate]
    .filter((value): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value))
    .map((value) => Number(value.slice(0, 4)));
  const earliestYear = candidates.length > 0 ? Math.min(...candidates, currentYear) : currentYear;
  const years: number[] = [];
  for (let year = currentYear; year >= earliestYear; year -= 1) {
    years.push(year);
  }
  return years;
}

const SUMMARY_COLUMNS = ['line_item', 'amount_cad', 'hours', 'filing_reference'] as const;
const MONTHLY_COLUMNS = [
  'month',
  'normal_hours',
  'supervisor_hours',
  'gross_wages_cad',
  'cash_tips_cad',
  'due_back_accrued_cad',
  'payouts_received_cad',
  'adjustments_cad',
  'deductions_cad',
] as const;
const EVENT_COLUMNS = ['date', 'type', 'amount_cad', 'note'] as const;

/**
 * UTF-8 RFC 4180 CSV tailored for Canada Federal (CRA T1) and Alberta
 * Provincial (AB428) tax reconciliation. Does not hardcode annual tax brackets
 * or CPP/EI rates.
 */
export function taxYearPackCsv(pack: TaxYearPack): string {
  const { annual, year } = pack;
  const summaryRows: Array<[string, string, string, string]> = [
    [
      'Estimated gross wages (normal)',
      formatCad(annual.normalGrossWageCents),
      formatHours(annual.normalMinutes),
      'T4 Box 14 cross-check',
    ],
    [
      'Estimated gross wages (supervisor)',
      formatCad(annual.supervisorGrossWageCents),
      formatHours(annual.supervisorMinutes),
      'T4 Box 14 cross-check',
    ],
    [
      'Estimated gross wages (total)',
      formatCad(annual.totalGrossWageCents),
      formatHours(annual.totalMinutes),
      'T4 Box 14 cross-check',
    ],
    [
      'Cash tips',
      formatCad(annual.cashTipsCents),
      '',
      'Compare with tips included on your T4',
    ],
    [
      'Due-back tips earned in calendar year',
      formatCad(annual.dueBackAccruedCents),
      '',
      'Accrual basis (reconcile against T4 Box 14 / payouts received)',
    ],
    [
      'Due-back payouts received in calendar year',
      formatCad(annual.payoutsReceivedCents),
      '',
      'Includes prior-year carryover paid this year. Compare with tips included on your T4.',
    ],
    [
      'Ledger adjustments',
      formatCad(annual.adjustmentsCents),
      '',
      'Ledger credit/debit adjustments effective in calendar year',
    ],
    [
      'Shift deductions',
      formatCad(annual.deductionsCents),
      '',
      'Recorded shift deductions in calendar year',
    ],
    [
      `Year-end unpaid due-back balance (${year}-12-31)`,
      formatCad(annual.yearEndBalanceCents),
      '',
      'Cumulative ledger balance through Dec 31 (excludes cash tips)',
    ],
    [
      'Alberta AB428 note',
      '',
      '',
      'Alberta AB428 uses federal taxable income (CRA T1 Line 26000); verify against T4 and current-year CRA/Alberta rates',
    ],
  ];

  const lines: string[] = [
    csvCell(`Annual Tax-Filing Pack (${year}) — Canada Federal (CRA T1) & Alberta (AB428)`),
    SUMMARY_COLUMNS.join(','),
    ...summaryRows.map(([item, amount, hours, ref]) => [
      csvCell(item),
      csvCell(amount, amount !== ''),
      csvCell(hours),
      csvCell(ref),
    ].join(',')),
    '',
    csvCell(`Monthly Breakdown (${year})`),
    MONTHLY_COLUMNS.join(','),
    ...pack.months.map((month) => [
      csvCell(month.month),
      csvCell(formatHours(month.normalMinutes)),
      csvCell(formatHours(month.supervisorMinutes)),
      csvCell(formatCad(month.totalGrossWageCents), true),
      csvCell(formatCad(month.cashTipsCents), true),
      csvCell(formatCad(month.dueBackAccruedCents), true),
      csvCell(formatCad(month.payoutsReceivedCents), true),
      csvCell(formatCad(month.adjustmentsCents), true),
      csvCell(formatCad(month.deductionsCents), true),
    ].join(',')),
    [
      csvCell(`${year} total`),
      csvCell(formatHours(annual.normalMinutes)),
      csvCell(formatHours(annual.supervisorMinutes)),
      csvCell(formatCad(annual.totalGrossWageCents), true),
      csvCell(formatCad(annual.cashTipsCents), true),
      csvCell(formatCad(annual.dueBackAccruedCents), true),
      csvCell(formatCad(annual.payoutsReceivedCents), true),
      csvCell(formatCad(annual.adjustmentsCents), true),
      csvCell(formatCad(annual.deductionsCents), true),
    ].join(','),
    '',
    csvCell(`Calendar-Year Payout & Adjustment Log (${year})`),
    EVENT_COLUMNS.join(','),
    ...pack.payoutEvents.map((event) => [
      csvCell(event.effectiveOn),
      csvCell(event.kind),
      csvCell(formatCad(event.amountCents), true),
      csvCell(event.note ?? ''),
    ].join(',')),
  ];

  return `${lines.join('\r\n')}\r\n`;
}
