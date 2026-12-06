import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reporting = vi.hoisted(() => ({ getTaxYearSummary: vi.fn(), getAnalyticsReport: vi.fn() }));
vi.mock('../../db/reporting', () => reporting);

import { TaxFilingPack } from './TaxFilingPack';
import type { TaxYearSummary } from './taxYearPack';

const householdId = '00000000-0000-0000-0000-000000000100';
// 22:00 on December 31, 2026 in Edmonton, already January 1 in UTC.
const lateOnNewYearsEve = new Date('2027-01-01T05:00:00.000Z');

function summary(year: number, overrides: Partial<TaxYearSummary> = {}): TaxYearSummary {
  const months = overrides.months ?? [
    {
      month: `${year}-01`,
      normalMinutes: 120,
      supervisorMinutes: 60,
      totalMinutes: 180,
      normalGrossWageCents: 3_000,
      supervisorGrossWageCents: 2_000,
      totalGrossWageCents: 5_000,
      cashTipsCents: 1_050,
      dueBackAccruedCents: 2_000,
      deductionsCents: 250,
      payoutsReceivedCents: 15_000,
      adjustmentsCents: 700,
    },
  ];
  const sum = (field: keyof Omit<TaxYearSummary['months'][number], 'month'>) => (
    months.reduce((total, row) => total + row[field], 0)
  );
  return {
    year,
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
      yearEndBalanceCents: 4_500,
    },
    payoutEvents: overrides.payoutEvents ?? [
      { effectiveOn: `${year}-01-02`, kind: 'payout', amountCents: 15_000, note: 'Biweekly payout' },
      { effectiveOn: `${year}-01-15`, kind: 'adjustment', amountCents: 700, note: 'Correction' },
    ],
    firstActiveWorkDate: 'firstActiveWorkDate' in overrides ? overrides.firstActiveWorkDate : '2025-11-03',
    firstLedgerDate: 'firstLedgerDate' in overrides ? overrides.firstLedgerDate : '2025-01-01',
  };
}

function renderSection(now = lateOnNewYearsEve) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <TaxFilingPack householdId={householdId} now={now} />
      </QueryClientProvider>,
    ),
  };
}

describe('TaxFilingPack', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    reporting.getTaxYearSummary.mockImplementation(({ year }: { year: number }) => Promise.resolve(summary(year)));
    reporting.getAnalyticsReport.mockResolvedValue({ monthlyEarnings: [
      { month: '2026-01', grossWageCents: 5_000, cashCents: 1_050, dueBackCents: 2_000 },
    ] });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults to the Edmonton calendar year and renders annual, monthly, and payout tables', async () => {
    renderSection();

    const annualTable = await screen.findByRole('table', { name: 'Annual tax summary for 2026' });
    expect(screen.getByRole('combobox', { name: 'Tax year' })).toHaveValue('2026');
    expect(reporting.getTaxYearSummary).toHaveBeenCalledWith({ householdId, year: 2026 });

    expect(within(annualTable).getByRole('row', { name: 'Gross wages $50.00 3h 00m' })).toBeVisible();
    expect(within(annualTable).getByRole('row', { name: 'Cash tips $10.50 —' })).toBeVisible();
    expect(within(annualTable).getByRole('row', { name: 'Due-back earned $20.00 —' })).toBeVisible();
    expect(within(annualTable).getByRole('row', { name: 'Payouts received $150.00 —' })).toBeVisible();
    expect(within(annualTable).getByRole('row', { name: 'Adjustments +$7.00 —' })).toBeVisible();
    expect(within(annualTable).getByRole('row', { name: 'Deductions $2.50 —' })).toBeVisible();
    expect(within(annualTable).getByRole('row', { name: 'Year-end balance $45.00 —' })).toBeVisible();

    const monthlyTable = screen.getByRole('table', { name: 'Monthly tax breakdown for 2026' });
    expect(within(monthlyTable).getAllByRole('row')).toHaveLength(14);
    expect(within(monthlyTable).getByRole('row', { name: '2026 total 3h 00m $50.00 $10.50 $20.00 $150.00 +$7.00 $2.50' })).toBeVisible();

    const eventsTable = screen.getByRole('table', { name: 'Payouts and adjustments in 2026' });
    expect(within(eventsTable).getByRole('row', { name: 'Jan 2 Payout $150.00 Biweekly payout' })).toBeVisible();
    expect(within(eventsTable).getByRole('row', { name: 'Jan 15 Adjustment +$7.00 Correction' })).toBeVisible();
  });

  it('switches years and falls back safely when the chosen year drops out of options', async () => {
    const user = userEvent.setup();
    const { client } = renderSection();
    await screen.findByRole('table', { name: 'Annual tax summary for 2026' });

    const select = screen.getByRole('combobox', { name: 'Tax year' });
    expect(within(select).getAllByRole('option').map((opt) => opt.textContent)).toEqual(['2026', '2025']);

    await user.selectOptions(select, '2025');
    expect(await screen.findByRole('table', { name: 'Annual tax summary for 2025' })).toBeVisible();

    reporting.getTaxYearSummary.mockResolvedValue(summary(2026, {
      firstActiveWorkDate: '2026-02-01',
      firstLedgerDate: '2026-02-01',
    }));
    await client.invalidateQueries({ queryKey: ['analytics'] });

    expect(await screen.findByRole('table', { name: 'Annual tax summary for 2026' })).toBeVisible();
    expect(select).toHaveValue('2026');
    expect(within(select).getAllByRole('option').map((opt) => opt.textContent)).toEqual(['2026']);
  });

  it('downloads tip-ledger-tax-pack-YYYY.csv and triggers browser print', async () => {
    const user = userEvent.setup();
    let csv = '';
    let downloadName = '';
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      void (blob as Blob).text().then((text) => { csv = text; });
      return 'blob:tax-pack';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloadName = this.download;
    });
    const print = vi.spyOn(window, 'print').mockImplementation(() => undefined);
    renderSection();

    await user.click(await screen.findByRole('button', { name: 'Download 2026 tax pack CSV' }));
    expect(click).toHaveBeenCalledTimes(1);
    expect(downloadName).toBe('tip-ledger-tax-pack-2026.csv');
    expect(screen.getByRole('status')).toHaveTextContent('Tax pack CSV for 2026 downloaded to this device.');
    await waitFor(() => expect(csv).toContain('Estimated gross wages (total),50.00,3:00,T4 Box 14 cross-check\r\n'));

    await user.click(screen.getByRole('button', { name: 'Print 2026 summary' }));
    expect(print).toHaveBeenCalledTimes(1);
  });

  it('renders an alert instead of throwing when RPC fails or totals overflow safe integers', async () => {
    reporting.getTaxYearSummary.mockRejectedValueOnce(new Error('offline'));
    const { unmount } = renderSection();
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load 2026. Please refresh.');
    expect(screen.queryByRole('table')).toBeNull();
    unmount();

    reporting.getTaxYearSummary.mockResolvedValueOnce(summary(2026, {
      months: [
        {
          month: '2026-01',
          normalMinutes: 0,
          supervisorMinutes: 0,
          totalMinutes: 0,
          normalGrossWageCents: 0,
          supervisorGrossWageCents: 0,
          totalGrossWageCents: 0,
          cashTipsCents: Number.MAX_SAFE_INTEGER,
          dueBackAccruedCents: 0,
          deductionsCents: 0,
          payoutsReceivedCents: 0,
          adjustmentsCents: 0,
        },
        {
          month: '2026-02',
          normalMinutes: 0,
          supervisorMinutes: 0,
          totalMinutes: 0,
          normalGrossWageCents: 0,
          supervisorGrossWageCents: 0,
          totalGrossWageCents: 0,
          cashTipsCents: 1,
          dueBackAccruedCents: 0,
          deductionsCents: 0,
          payoutsReceivedCents: 0,
          adjustmentsCents: 0,
        },
      ],
      annual: {
        normalMinutes: 0,
        supervisorMinutes: 0,
        totalMinutes: 0,
        normalGrossWageCents: 0,
        supervisorGrossWageCents: 0,
        totalGrossWageCents: 0,
        cashTipsCents: 0,
        dueBackAccruedCents: 0,
        deductionsCents: 0,
        payoutsReceivedCents: 0,
        adjustmentsCents: 0,
        yearEndBalanceCents: 0,
      },
    }));
    renderSection();
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load 2026. Please refresh.');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('prints separate recorded amounts for reconciliation with the actual T4', async () => {
    const { container } = renderSection();
    await screen.findByRole('table', { name: 'Annual tax summary for 2026' });
    const header = container.querySelector('.tax-filing-pack__print-header')!;
    expect(header).toHaveTextContent('2026 tax reconciliation');
    expect(header).toHaveTextContent('Generated December 31, 2026');
    expect(header.querySelectorAll('dl > div')).toHaveLength(3);
    expect(header.querySelector('dl')).toHaveTextContent('Estimated gross wages$50.00Recorded cash tips$10.50Recorded payouts received$150.00');
    expect(header).toHaveTextContent('Reconcile these amounts against your T4');
    expect(header).not.toHaveTextContent('Line 10400');
  });

  it('disables the tax pack download and removes printable data when a refresh fails', async () => {
    const { client, container } = renderSection();
    const download = await screen.findByRole('button', { name: 'Download 2026 tax pack CSV' });
    const print = screen.getByRole('button', { name: 'Print 2026 summary' });
    expect(download).toBeEnabled();
    expect(print).toBeEnabled();

    reporting.getTaxYearSummary.mockRejectedValue(new Error('offline'));
    await client.invalidateQueries({ queryKey: ['analytics', householdId, 'tax-year-summary'] });
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load 2026.');
    expect(download).toBeDisabled();
    expect(print).toBeDisabled();
    expect(container.querySelector('.tax-filing-pack__print-header')).not.toBeInTheDocument();
  });

  it('downloads cash tips from the selected year and refreshes through analytics invalidation', async () => {
    const user = userEvent.setup();
    let csv = '';
    let filename = '';
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      void (blob as Blob).text().then((value) => { csv = value; });
      return 'blob:cash-tips';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      filename = this.download;
    });
    const { client } = renderSection();
    const button = await screen.findByRole('button', { name: 'Download 2026 cash tips CSV' });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    expect(filename).toBe('tip-ledger-cash-tips-2026.csv');
    await waitFor(() => expect(csv).toContain('2026-01,10.50,20.00\r\n'));
    expect(screen.getByRole('status')).toHaveTextContent('Cash tips CSV for 2026 downloaded to this device.');
    await user.selectOptions(screen.getByLabelText('Tax year'), '2025');
    await user.click(await screen.findByRole('button', { name: 'Download 2025 cash tips CSV' }));
    expect(filename).toBe('tip-ledger-cash-tips-2025.csv');
    expect(reporting.getAnalyticsReport).toHaveBeenCalledWith({ householdId, startDate: '2025-01-01', endDate: '2025-12-31', roles: [] });
    const calls = reporting.getAnalyticsReport.mock.calls.length;
    await client.invalidateQueries({ queryKey: ['analytics', householdId] });
    expect(reporting.getAnalyticsReport.mock.calls.length).toBeGreaterThan(calls);
  });

  it('disables cash download while loading and reports errors and unsafe totals', async () => {
    reporting.getAnalyticsReport.mockReturnValue(new Promise(() => {}));
    const first = renderSection();
    expect(await screen.findByRole('button', { name: 'Download 2026 cash tips CSV' })).toBeDisabled();
    first.unmount();
    reporting.getAnalyticsReport.mockRejectedValue(new Error('offline'));
    const second = renderSection();
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load 2026 cash tips.');
    expect(screen.getByRole('button', { name: 'Download 2026 cash tips CSV' })).toBeDisabled();
    second.unmount();
    reporting.getAnalyticsReport.mockResolvedValue({ monthlyEarnings: [
      { month: '2026-01', cashCents: Number.MAX_SAFE_INTEGER, dueBackCents: 0 },
      { month: '2026-02', cashCents: 1, dueBackCents: 0 },
    ] });
    renderSection();
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load 2026 cash tips.');
    expect(screen.getByRole('button', { name: 'Download 2026 cash tips CSV' })).toBeDisabled();
  });

  it('reports an empty cash tips year and keeps cash and payout amounts separate', async () => {
    reporting.getAnalyticsReport.mockResolvedValue({ monthlyEarnings: [] });
    const first = renderSection();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Download 2026 cash tips CSV' })).toBeEnabled());
    first.unmount();
    const data = summary(2026);
    data.months[0].cashTipsCents = Number.MAX_SAFE_INTEGER;
    data.annual.cashTipsCents = Number.MAX_SAFE_INTEGER;
    reporting.getTaxYearSummary.mockResolvedValue(data);
    const { container } = renderSection();
    await screen.findByRole('table', { name: 'Annual tax summary for 2026' });
    const header = container.querySelector('.tax-filing-pack__print-header');
    expect(header).toHaveTextContent('Recorded cash tips$90,071,992,547,409.91Recorded payouts received$150.00');
  });
});
