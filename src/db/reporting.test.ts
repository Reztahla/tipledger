import { beforeEach, describe, expect, it, vi } from 'vitest';

const supabase = vi.hoisted(() => ({ rpc: vi.fn() }));

vi.mock('./client', () => ({ supabase }));

import { ReportingRepositoryError, getAnalyticsReport, getSummary, getTaxYearSummary } from './reporting';
import type { ReportFilter } from '../features/analytics/types';

const householdId = '00000000-0000-0000-0000-000000000100';

const report = {
  durationMinutes: 300,
  normalMinutes: 120,
  supervisorMinutes: 180,
  grossWageCents: 5_600,
  deductionCents: 500,
  netWageCents: 5_100,
  dueBackCents: 2_200,
  cashCents: 2_100,
  totalTipCents: 4_300,
  grossEarningsCents: 9_900,
  netRecordedEarningsCents: 9_400,
  shiftCount: 3,
  tipsPerHourCents: 860,
  grossPerHourCents: 1_980,
  outstandingBalanceCents: 4_000,
  recentShift: {
    id: '00000000-0000-0000-0000-000000000202',
    workDate: '2026-08-03',
    roleKind: 'supervisor',
    durationMinutes: 120,
    grossWageCents: 2_400,
    totalTipCents: 1_000,
    netRecordedEarningsCents: 3_400,
  },
  rollingEarnings: [
    { date: '2026-08-01', netRecordedEarningsCents: 2_300 },
    { date: '2026-08-02', netRecordedEarningsCents: 3_700 },
    { date: '2026-08-03', netRecordedEarningsCents: 3_400 },
  ],
};

const analytics = {
  summary: {
    ...report,
    rollingEarnings: [
      { date: '2026-08-01', netRecordedEarningsCents: 3_300 },
      { date: '2026-08-02', netRecordedEarningsCents: 3_700 },
      { date: '2026-08-03', netRecordedEarningsCents: 3_400 },
    ],
  },
  monthlyEarnings: [{ month: '2026-08', grossWageCents: 5_600, dueBackCents: 2_200, cashCents: 2_100 }],
  hoursByRole: [{ role: 'normal', minutes: 120 }, { role: 'supervisor', minutes: 180 }],
  cumulativeEarnings: [{ date: '2026-08-01', netRecordedEarningsCents: 3_300 }],
  bestDays: [{ weekday: 6, averageEarningsCents: 3_300, tipsPerHourCents: 860 }],
  payoutStatus: [{ date: '2026-08-01', accruedCents: 1_000, paidCents: 0, creditCents: 0, balanceCents: 5_000 }],
  contributingShifts: [{
    id: '00000000-0000-0000-0000-000000000202',
    workDate: '2026-08-01',
    roleKind: 'normal',
    selectedMinutes: 120,
    grossWageCents: 2_000,
    deductionCents: 0,
    dueBackCents: 700,
    cashCents: 600,
    totalTipCents: 1_300,
    netRecordedEarningsCents: 3_300,
  }, {
    id: '00000000-0000-0000-0000-000000000203',
    workDate: '2026-08-02',
    roleKind: 'supervisor',
    selectedMinutes: 180,
    grossWageCents: 3_600,
    deductionCents: 500,
    dueBackCents: 1_500,
    cashCents: 1_500,
    totalTipCents: 3_000,
    netRecordedEarningsCents: 6_100,
  }],
};

describe('reporting repository', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('requests one validated server-built report for the complete household/date/role filter', async () => {
    supabase.rpc.mockResolvedValue({ data: report, error: null });

    await expect(getSummary({
      householdId,
      startDate: '2026-08-01',
      endDate: '2026-08-31',
      roles: ['normal'],
    })).resolves.toEqual(report);

    expect(supabase.rpc).toHaveBeenCalledWith('get_home_report', {
      p_household_id: householdId,
      p_start_date: '2026-08-01',
      p_end_date: '2026-08-31',
      p_roles: ['normal'],
    });
    expect(supabase).not.toHaveProperty('from');
  });

  it('requests one complete, validated analytics snapshot rather than deriving charts from the seven-point home sparkline', async () => {
    supabase.rpc.mockResolvedValue({ data: analytics, error: null });

    await expect(getAnalyticsReport({
      householdId,
      startDate: '2026-08-01',
      endDate: '2026-08-31',
      roles: ['supervisor'],
    })).resolves.toEqual(analytics);

    expect(supabase.rpc).toHaveBeenCalledWith('get_analytics_report', {
      p_household_id: householdId,
      p_start_date: '2026-08-01',
      p_end_date: '2026-08-31',
      p_roles: ['supervisor'],
    });
    expect(supabase).not.toHaveProperty('from');

    const filter = { householdId, startDate: '2026-01-01', endDate: '2026-12-31', roles: [] };
    for (const firstActiveWorkDate of ['2025-11-03', null]) {
      supabase.rpc.mockResolvedValue({ data: { ...analytics, firstActiveWorkDate }, error: null });
      await expect(getAnalyticsReport(filter)).resolves.toEqual({ ...analytics, firstActiveWorkDate });
    }
    supabase.rpc.mockResolvedValue({ data: { ...analytics, firstActiveWorkDate: '2025-02-30' }, error: null });
    await expect(getAnalyticsReport(filter)).rejects.toMatchObject({ kind: 'unknown' });
  });

  const invalidFilters: Array<[string, Partial<ReportFilter>]> = [
    ['a malformed date', { startDate: '2026-02-30' }],
    ['a reversed range', { startDate: '2026-09-01', endDate: '2026-08-31' }],
    ['a duplicate role', { roles: ['normal', 'normal'] }],
  ];

  it.each(invalidFilters)('rejects %s before querying Supabase', async (_case, invalid) => {
    await expect(getSummary({
      householdId,
      startDate: '2026-08-01',
      endDate: '2026-08-31',
      roles: [],
      ...invalid,
    })).rejects.toEqual(new ReportingRepositoryError('invalid-filter', 'Report filters are invalid.'));
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('fails closed when the atomic report payload is malformed instead of rebuilding values in the browser', async () => {
    const malformed = { ...report } as Record<string, unknown>;
    delete malformed.rollingEarnings;
    supabase.rpc.mockResolvedValue({ data: malformed, error: null });

    await expect(getSummary({
      householdId,
      startDate: '2026-08-01',
      endDate: '2026-08-31',
      roles: [],
    })).rejects.toEqual(new ReportingRepositoryError('unknown', 'Unable to load the home report. Please refresh.'));
  });

  const allRoles: ReportFilter = { householdId, startDate: '2026-08-01', endDate: '2026-08-31', roles: [] };

  it('keeps reading a home report after the server adds a top-level key, returning only the known fields', async () => {
    supabase.rpc.mockResolvedValue({ data: { ...report, futureTotalCents: 1_234 }, error: null });

    const summary = await getSummary(allRoles);

    expect(summary).toStrictEqual(report);
    expect(summary).not.toHaveProperty('futureTotalCents');
  });

  it('keeps reading analytics after the server adds top-level keys to the report or its summary', async () => {
    supabase.rpc.mockResolvedValue({
      data: { ...analytics, summary: { ...analytics.summary, futureTotalCents: 1_234 }, cashTipsByYear: [{ year: 2026 }] },
      error: null,
    });

    const result = await getAnalyticsReport(allRoles);

    expect(result).toStrictEqual(analytics);
    expect(result).not.toHaveProperty('cashTipsByYear');
    expect(result.summary).not.toHaveProperty('futureTotalCents');
  });

  it('still runs every reconciliation check when a top-level key is added', async () => {
    supabase.rpc.mockResolvedValue({
      data: { ...report, futureTotalCents: 1_234, totalTipCents: report.totalTipCents + 1 },
      error: null,
    });
    await expect(getSummary(allRoles)).rejects.toMatchObject({ kind: 'unknown' });

    const [first, second] = analytics.contributingShifts;
    supabase.rpc.mockResolvedValue({
      data: { ...analytics, futureKey: true, contributingShifts: [{ ...first, cashCents: 0, totalTipCents: 700, netRecordedEarningsCents: 2_700 }, second] },
      error: null,
    });
    await expect(getAnalyticsReport(allRoles)).rejects.toMatchObject({ kind: 'unknown' });
  });

  const nestedUnknownKeys: Array<[string, () => unknown, typeof getSummary | typeof getAnalyticsReport]> = [
    ['a home recent shift', () => ({ ...report, recentShift: { ...report.recentShift, extra: 1 } }), getSummary],
    ['a home rolling-earnings point', () => ({ ...report, rollingEarnings: [{ ...report.rollingEarnings[0], extra: 1 }] }), getSummary],
    ['an analytics contributing shift', () => ({
      ...analytics,
      contributingShifts: analytics.contributingShifts.map((shift) => ({ ...shift, extra: 1 })),
    }), getAnalyticsReport],
    ['an analytics payout-status point', () => ({
      ...analytics,
      payoutStatus: analytics.payoutStatus.map((point) => ({ ...point, extra: 1 })),
    }), getAnalyticsReport],
    ['an analytics monthly-earnings point', () => ({
      ...analytics,
      monthlyEarnings: analytics.monthlyEarnings.map((point) => ({ ...point, extra: 1 })),
    }), getAnalyticsReport],
  ];

  it.each(nestedUnknownKeys)('still rejects an unknown key inside %s', async (_case, payload, load) => {
    supabase.rpc.mockResolvedValue({ data: payload(), error: null });

    await expect(load(allRoles)).rejects.toMatchObject({ kind: 'unknown' });
  });

  it('does not expose database errors from an unavailable report', async () => {
    supabase.rpc.mockResolvedValue({
      data: null,
      error: { code: '42501', message: 'household 100 is forbidden' },
    });

    await expect(getSummary({
      householdId,
      startDate: '2026-08-01',
      endDate: '2026-08-31',
      roles: [],
    })).rejects.toEqual(new ReportingRepositoryError('rejected', 'Unable to load the home report. Please refresh.'));
  });

  it('fetches and validates a tax year summary from get_tax_year_summary', async () => {
    const payload = {
      year: 2026,
      months: [{
        month: '2026-01',
        normalMinutes: 60,
        supervisorMinutes: 30,
        totalMinutes: 90,
        normalGrossWageCents: 1_500,
        supervisorGrossWageCents: 1_000,
        totalGrossWageCents: 2_500,
        cashTipsCents: 800,
        dueBackAccruedCents: 1_200,
        deductionsCents: 100,
        payoutsReceivedCents: 1_000,
        adjustmentsCents: -200,
      }],
      annual: {
        normalMinutes: 60,
        supervisorMinutes: 30,
        totalMinutes: 90,
        normalGrossWageCents: 1_500,
        supervisorGrossWageCents: 1_000,
        totalGrossWageCents: 2_500,
        cashTipsCents: 800,
        dueBackAccruedCents: 1_200,
        deductionsCents: 100,
        payoutsReceivedCents: 1_000,
        adjustmentsCents: -200,
        yearEndBalanceCents: 500,
      },
      payoutEvents: [
        { effectiveOn: '2026-01-05', kind: 'payout', amountCents: 1_000, note: 'Payout' },
      ],
      firstActiveWorkDate: '2025-12-31',
      firstLedgerDate: '2025-01-01',
    };
    supabase.rpc.mockResolvedValue({ data: payload, error: null });

    const result = await getTaxYearSummary({ householdId, year: 2026 });

    expect(supabase.rpc).toHaveBeenCalledWith('get_tax_year_summary', {
      p_household_id: householdId,
      p_year: 2026,
    });
    expect(result).toEqual(payload);
  });

  it('rejects invalid tax year filters and non-reconciling payloads', async () => {
    await expect(getTaxYearSummary({ householdId, year: 0 })).rejects.toMatchObject({ kind: 'invalid-filter' });
    expect(supabase.rpc).not.toHaveBeenCalled();

    supabase.rpc.mockResolvedValue({
      data: {
        year: 2026,
        months: [{
          month: '2026-01',
          normalMinutes: 60,
          supervisorMinutes: 0,
          totalMinutes: 60,
          normalGrossWageCents: 1_000,
          supervisorGrossWageCents: 0,
          totalGrossWageCents: 1_000,
          cashTipsCents: 500,
          dueBackAccruedCents: 0,
          deductionsCents: 0,
          payoutsReceivedCents: 0,
          adjustmentsCents: 0,
        }],
        annual: {
          normalMinutes: 60,
          supervisorMinutes: 0,
          totalMinutes: 60,
          normalGrossWageCents: 1_000,
          supervisorGrossWageCents: 0,
          totalGrossWageCents: 1_000,
          cashTipsCents: 999,
          dueBackAccruedCents: 0,
          deductionsCents: 0,
          payoutsReceivedCents: 0,
          adjustmentsCents: 0,
          yearEndBalanceCents: 0,
        },
        payoutEvents: [],
        firstActiveWorkDate: null,
        firstLedgerDate: null,
      },
      error: null,
    });

    await expect(getTaxYearSummary({ householdId, year: 2026 })).rejects.toMatchObject({ kind: 'unknown' });
  });
});
