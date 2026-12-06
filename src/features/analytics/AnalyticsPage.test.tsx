import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const household = vi.hoisted(() => ({ useHousehold: vi.fn() }));
const reporting = vi.hoisted(() => ({ getAnalyticsReport: vi.fn(), getSummary: vi.fn() }));

vi.mock('../../app/HouseholdProvider', () => household);
vi.mock('../../db/reporting', () => reporting);

import { AnalyticsPage } from './AnalyticsPage';
import { HomePage } from './HomePage';
import type { AnalyticsReport } from './types';

const householdId = '00000000-0000-0000-0000-000000000100';

function report(overrides: Partial<AnalyticsReport> = {}): AnalyticsReport {
  return {
    summary: {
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
      recentShift: null,
      rollingEarnings: [],
    },
    monthlyEarnings: [
      { month: '2026-07', grossWageCents: 2_000, dueBackCents: 500, cashCents: 700 },
      { month: '2026-08', grossWageCents: 3_600, dueBackCents: 1_700, cashCents: 1_400 },
    ],
    hoursByRole: [
      { role: 'normal', minutes: 120 },
      { role: 'supervisor', minutes: 180 },
    ],
    cumulativeEarnings: [
      { date: '2026-07-30', netRecordedEarningsCents: 3_200 },
      { date: '2026-08-04', netRecordedEarningsCents: 9_400 },
    ],
    bestDays: [
      { weekday: 1, averageEarningsCents: 3_200, tipsPerHourCents: 700 },
      { weekday: 7, averageEarningsCents: 5_300, tipsPerHourCents: 1_000 },
    ],
    payoutStatus: [
      { date: '2026-07-30', accruedCents: 500, paidCents: 0, creditCents: 0, balanceCents: 500 },
      { date: '2026-08-04', accruedCents: 1_700, paidCents: 1_000, creditCents: 250, balanceCents: 950 },
    ],
    contributingShifts: [
      {
        id: '00000000-0000-0000-0000-000000000321',
        workDate: '2026-07-30',
        roleKind: 'normal',
        selectedMinutes: 120,
        grossWageCents: 2_000,
        deductionCents: 0,
        dueBackCents: 500,
        cashCents: 700,
        totalTipCents: 1_200,
        netRecordedEarningsCents: 3_200,
      },
      {
        id: '00000000-0000-0000-0000-000000000322',
        workDate: '2026-08-03',
        roleKind: 'split',
        selectedMinutes: 180,
        grossWageCents: 3_600,
        deductionCents: 500,
        dueBackCents: 1_700,
        cashCents: 1_400,
        totalTipCents: 3_100,
        netRecordedEarningsCents: 6_200,
      },
    ],
    ...overrides,
  } as AnalyticsReport;
}

function renderAnalytics() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <AnalyticsPage initialNow={new Date('2026-08-08T18:00:00.000Z')} />
    </QueryClientProvider>,
  );
}

describe('AnalyticsPage', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    });
    vi.clearAllMocks();
    household.useHousehold.mockReturnValue({ householdId, role: 'editor' });
    reporting.getAnalyticsReport.mockResolvedValue(report());
    reporting.getSummary.mockResolvedValue(report().summary);
  });

  afterEach(() => vi.unstubAllGlobals());

  it('keeps primary periods ahead of a closed Advanced dates disclosure', async () => {
    const user = userEvent.setup();
    renderAnalytics();
    await screen.findByRole('heading', { name: 'Analytics' });

    const presets = screen.getByRole('group', { name: 'Period presets' });
    expect(within(presets).getAllByRole('button').map((button) => button.textContent)).toEqual([
      'This week',
      'Pay period',
      'This month',
      'This year',
      'All time',
    ]);
    expect(within(presets).queryByRole('button', { name: 'Custom range' })).not.toBeInTheDocument();

    const advancedSummary = screen.getByText('Advanced dates');
    const advanced = advancedSummary.closest('details');
    expect(advanced).not.toHaveAttribute('open');
    expect(presets.compareDocumentPosition(advanced!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    await user.click(advancedSummary);
    expect(advanced).toHaveAttribute('open');
    expect(within(advanced!).getByLabelText('Report start date')).toBeVisible();
    expect(within(advanced!).getByLabelText('Report end date')).toBeVisible();
  });

  it('uses the stored pay period anchor and reapplies changes to the active period', async () => {
    localStorage.setItem('tipledger.payPeriodAnchor', '2026-08-01');
    const user = userEvent.setup();
    renderAnalytics();
    await user.click(screen.getByRole('button', { name: 'Pay period' }));
    await waitFor(() => expect(reporting.getAnalyticsReport).toHaveBeenLastCalledWith({
      householdId, startDate: '2026-08-01', endDate: '2026-08-14', roles: [],
    }));
    await user.click(screen.getByText('Advanced dates'));
    fireEvent.change(screen.getByLabelText('Pay period anchor'), { target: { value: '2026-08-03' } });
    await waitFor(() => expect(reporting.getAnalyticsReport).toHaveBeenLastCalledWith({
      householdId, startDate: '2026-08-03', endDate: '2026-08-16', roles: [],
    }));
    expect(localStorage.getItem('tipledger.payPeriodAnchor')).toBe('2026-08-03');
    localStorage.removeItem('tipledger.payPeriodAnchor');
  });

  it('does not reuse a home dashboard result as the complete analytics snapshot', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const home = render(
      <QueryClientProvider client={queryClient}>
        <HomePage initialNow={new Date('2026-08-08T18:00:00.000Z')} />
      </QueryClientProvider>,
    );

    await screen.findByRole('heading', { name: 'Home' });
    await waitFor(() => expect(reporting.getSummary).toHaveBeenCalledTimes(2));
    home.unmount();

    render(
      <QueryClientProvider client={queryClient}>
        <AnalyticsPage initialNow={new Date('2026-08-08T18:00:00.000Z')} />
      </QueryClientProvider>,
    );

    expect(await screen.findByRole('heading', { name: 'Analytics' })).toBeVisible();
    await waitFor(() => expect(reporting.getAnalyticsReport).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('heading', { name: 'Payout status' })).toBeVisible();
  });

  it('renders every accessible chart-data fallback with exact dollar values and labels beyond colour', async () => {
    renderAnalytics();

    expect(await screen.findByRole('heading', { name: 'Analytics' })).toBeVisible();
    expect((await screen.findAllByText('$94.00')).length).toBeGreaterThan(0);
    expect(screen.getByRole('heading', { name: 'Monthly earnings mix' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Hours by role' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Cumulative earnings' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Best days' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Payout status' })).toBeVisible();

    const monthly = screen.getByRole('table', { name: 'Monthly earnings data' });
    expect(within(monthly).getByText('$36.00')).toBeVisible();
    expect(within(monthly).getByText('Due-back tips')).toBeVisible();
    const chartTableRegions = [
      ['Monthly earnings data table', monthly],
      ['Hours by role data table', screen.getByRole('table', { name: 'Hours by role data' })],
      ['Cumulative earnings data table', screen.getByRole('table', { name: 'Cumulative earnings data' })],
      ['Best days data table', screen.getByRole('table', { name: 'Best days data' })],
    ] as const;
    for (const [name, table] of chartTableRegions) {
      const region = screen.getByRole('region', { name });
      expect(region).toHaveAttribute('tabindex', '0');
      expect(region).toContainElement(table);
    }
    const payout = screen.getByRole('table', { name: 'Payout status data' });
    expect(within(payout).getByText('Credits')).toBeVisible();
    expect(within(payout).getByText('Ledger balance')).toBeVisible();
    expect(within(payout).getByText('$2.50')).toBeVisible();
    const payoutRegion = screen.getByRole('region', { name: 'Payout status data table' });
    expect(payoutRegion).toHaveAttribute('tabindex', '0');
    expect(payoutRegion).toContainElement(payout);
  });

  it('propagates the selected period and role to the single coordinated analytics request', async () => {
    const user = userEvent.setup();
    renderAnalytics();
    await screen.findByRole('heading', { name: 'Analytics' });

    await user.click(screen.getByRole('button', { name: 'This week' }));
    await user.click(screen.getByRole('checkbox', { name: 'Normal' }));

    await waitFor(() => expect(reporting.getAnalyticsReport).toHaveBeenLastCalledWith({
      householdId,
      startDate: '2026-08-03',
      endDate: '2026-08-09',
      roles: ['normal'],
    }));
  });

  it('filters the atomic contributing snapshot by YYYY-MM after a monthly drill-down', async () => {
    const user = userEvent.setup();
    renderAnalytics();
    await screen.findByRole('heading', { name: 'Analytics' });
    await screen.findByRole('button', { name: 'View August 2026 shifts' });

    await user.click(screen.getByRole('button', { name: 'View August 2026 shifts' }));

    expect(screen.getByLabelText('Report start date')).toHaveValue('2026-08-01');
    expect(screen.getByLabelText('Report end date')).toHaveValue('2026-08-31');
    await waitFor(() => expect(reporting.getAnalyticsReport).toHaveBeenLastCalledWith({
      householdId,
      startDate: '2026-08-01',
      endDate: '2026-08-31',
      roles: [],
    }));
    expect(await screen.findByRole('heading', { name: 'August 2026 contributing shifts' })).toBeVisible();
    expect(screen.getByText('2026-08-03 · Split · $62.00')).toBeVisible();
    expect(screen.queryByText('2026-07-30 · Normal · $32.00')).not.toBeInTheDocument();
  });

  it('uses keyboard-operable role and weekday drill-down controls against server-allocated contributors', async () => {
    const user = userEvent.setup();
    const supervisorSnapshot = report({
      contributingShifts: [{
        id: '00000000-0000-0000-0000-000000000322',
        workDate: '2026-08-03',
        roleKind: 'split',
        selectedMinutes: 60,
        grossWageCents: 4_000,
        deductionCents: 300,
        dueBackCents: 1_000,
        cashCents: 700,
        totalTipCents: 1_700,
        netRecordedEarningsCents: 5_400,
      }],
      summary: { ...report().summary, durationMinutes: 60, normalMinutes: 0, supervisorMinutes: 60, grossWageCents: 4_000, deductionCents: 300, netWageCents: 3_700, dueBackCents: 1_000, cashCents: 700, totalTipCents: 1_700, grossEarningsCents: 5_700, netRecordedEarningsCents: 5_400, shiftCount: 1 },
      hoursByRole: [{ role: 'normal', minutes: 0 }, { role: 'supervisor', minutes: 60 }],
    });
    reporting.getAnalyticsReport.mockReset();
    reporting.getAnalyticsReport.mockResolvedValueOnce(report()).mockResolvedValue(supervisorSnapshot);
    renderAnalytics();
    await screen.findByRole('heading', { name: 'Analytics' });
    await screen.findByRole('button', { name: 'View supervisor shifts' });

    screen.getByRole('button', { name: 'View supervisor shifts' }).focus();
    await user.keyboard('{Enter}');

    await waitFor(() => expect(reporting.getAnalyticsReport).toHaveBeenLastCalledWith({
      householdId,
      startDate: '2026-08-01',
      endDate: '2026-08-31',
      roles: ['supervisor'],
    }));
    expect(await screen.findByRole('heading', { name: 'Supervisor contributing shifts' })).toBeVisible();
    expect(screen.getByText('2026-08-03 · Split · $54.00')).toBeVisible();
    expect(screen.getByText('60 selected minutes · $40.00 wages · $3.00 deductions · $10.00 due-back · $7.00 cash')).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Filter contributing Monday shifts' }));
    expect(screen.getByText('Drill-down filter: Monday.')).toBeVisible();
    expect(await screen.findByRole('heading', { name: 'Monday contributing shifts' })).toBeVisible();
    expect(screen.getByText('2026-08-03 · Split · $54.00')).toBeVisible();
  });

  it('says which kind of drill-down found no contributing shifts', async () => {
    const user = userEvent.setup();
    reporting.getAnalyticsReport.mockResolvedValue(report({ contributingShifts: [] }));
    renderAnalytics();

    await user.click(await screen.findByRole('button', { name: 'View August 2026 shifts' }));
    expect(await screen.findByRole('heading', { name: 'August 2026 contributing shifts' })).toBeVisible();
    expect(screen.getByText('No contributing shifts for this month in the selected period.')).toBeVisible();

    await user.click(await screen.findByRole('button', { name: 'View supervisor shifts' }));
    expect(await screen.findByRole('heading', { name: 'Supervisor contributing shifts' })).toBeVisible();
    expect(screen.getByText('No contributing shifts for this role in the selected period.')).toBeVisible();

    await user.click(await screen.findByRole('button', { name: 'Filter contributing Monday shifts' }));
    expect(await screen.findByRole('heading', { name: 'Monday contributing shifts' })).toBeVisible();
    expect(screen.getByText('No contributing shifts for this weekday in the selected period.')).toBeVisible();
  });

  it('keeps the newest filter result visible when an older analytics request resolves last', async () => {
    const user = userEvent.setup();
    let resolveMonth!: (value: AnalyticsReport) => void;
    let resolveWeek!: (value: AnalyticsReport) => void;
    reporting.getAnalyticsReport.mockReset();
    reporting.getAnalyticsReport.mockImplementation((filter: { startDate: string }) => new Promise((resolve) => {
      if (filter.startDate === '2026-08-03') {
        resolveWeek = resolve;
      } else {
        resolveMonth = resolve;
      }
    }));

    renderAnalytics();
    await screen.findByRole('heading', { name: 'Analytics' });
    await user.click(screen.getByRole('button', { name: 'This week' }));
    await waitFor(() => expect(reporting.getAnalyticsReport).toHaveBeenCalledTimes(2));

    resolveWeek(report({ summary: { ...report().summary, netRecordedEarningsCents: 7_750 } }));
    expect(await screen.findByText('$77.50')).toBeVisible();

    resolveMonth(report());
    await Promise.resolve();
    expect(screen.getByText('$77.50')).toBeVisible();
    expect(within(screen.getByLabelText('Period metrics')).queryByText('$94.00')).not.toBeInTheDocument();
  });

  it('renders empty lists rather than fabricated periods or payout values', async () => {
    reporting.getAnalyticsReport.mockResolvedValue(report({
      monthlyEarnings: [],
      hoursByRole: [{ role: 'normal', minutes: 0 }, { role: 'supervisor', minutes: 0 }],
      cumulativeEarnings: [],
      bestDays: [],
      payoutStatus: [],
      contributingShifts: [],
    }));
    renderAnalytics();

    expect(await screen.findByText('No monthly earnings data for this period.')).toBeVisible();
    expect(screen.getByText('No cumulative earnings data for this period.')).toBeVisible();
    expect(screen.getByText('No payout activity for this period.')).toBeVisible();
    expect(screen.getByRole('table', { name: 'Hours by role data' })).toBeVisible();
  });

  it('does not fetch an invalid custom date range', async () => {
    const user = userEvent.setup();
    renderAnalytics();
    await screen.findByRole('heading', { name: 'Analytics' });
    const before = reporting.getAnalyticsReport.mock.calls.length;

    await user.click(screen.getByText('Advanced dates'));
    fireEvent.change(screen.getByLabelText('Report start date'), { target: { value: '2026-08-31' } });
    fireEvent.change(screen.getByLabelText('Report end date'), { target: { value: '2026-08-01' } });

    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a valid report date range.');
    expect(reporting.getAnalyticsReport).toHaveBeenCalledTimes(before + 1);
  });
});
