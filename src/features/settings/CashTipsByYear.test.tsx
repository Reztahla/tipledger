import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reporting = vi.hoisted(() => ({ getAnalyticsReport: vi.fn() }));
vi.mock('../../db/reporting', () => reporting);

import type { AnalyticsReport, MonthlyEarningsPoint } from '../analytics/types';
import { CashTipsByYear } from './CashTipsByYear';

const householdId = '00000000-0000-0000-0000-000000000100';
// 22:00 on December 31, 2026 in Edmonton, already January 1 in UTC.
const lateOnNewYearsEve = new Date('2027-01-01T05:00:00.000Z');

function report(monthlyEarnings: MonthlyEarningsPoint[], firstActiveWorkDate: string | null = '2025-11-03'): AnalyticsReport {
  return { monthlyEarnings, firstActiveWorkDate } as AnalyticsReport;
}

function renderSection(now = lateOnNewYearsEve) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <CashTipsByYear householdId={householdId} now={now} />
      </QueryClientProvider>,
    ),
  };
}

describe('CashTipsByYear', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    reporting.getAnalyticsReport.mockResolvedValue(report([
      { month: '2026-01', grossWageCents: 9_999, dueBackCents: 2_000, cashCents: 1_050 },
      { month: '2026-12', grossWageCents: 9_999, dueBackCents: 300, cashCents: 2_525 },
    ]));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults to the Edmonton calendar year and asks for January 1 to December 31 over all roles', async () => {
    renderSection();

    expect(await screen.findByRole('table', { name: 'Cash tips in 2026, by month' })).toBeVisible();
    expect(screen.getByRole('combobox', { name: 'Year' })).toHaveValue('2026');
    expect(reporting.getAnalyticsReport).toHaveBeenCalledWith({
      householdId,
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      roles: [],
    });
  });

  it('shows each month and the year total, with due-back alongside', async () => {
    renderSection();
    const table = await screen.findByRole('table', { name: 'Cash tips in 2026, by month' });

    expect(within(table).getAllByRole('row')).toHaveLength(14);
    expect(within(table).getByRole('row', { name: 'January $10.50 $20.00' })).toBeVisible();
    expect(within(table).getByRole('row', { name: 'June $0.00 $0.00' })).toBeVisible();
    expect(within(table).getByRole('row', { name: '2026 total $35.75 $23.00' })).toBeVisible();
    expect(table).not.toHaveTextContent('$99.99');
  });

  it('offers the years from the first active shift through the current year, newest first', async () => {
    renderSection();
    await screen.findByRole('table', { name: 'Cash tips in 2026, by month' });

    const options = within(screen.getByRole('combobox', { name: 'Year' })).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual(['2026', '2025']);
  });

  it.each([
    ['no active shifts', null],
    ['a database without the first work date', undefined],
  ])('offers only the current year with %s', async (_label, firstActiveWorkDate) => {
    reporting.getAnalyticsReport.mockResolvedValue({ monthlyEarnings: [], firstActiveWorkDate } as unknown as AnalyticsReport);
    renderSection();
    await screen.findByRole('table', { name: 'Cash tips in 2026, by month' });

    const options = within(screen.getByRole('combobox', { name: 'Year' })).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual(['2026']);
    expect(reporting.getAnalyticsReport).toHaveBeenCalledTimes(1);
  });

  it('loads another year when one is chosen', async () => {
    const user = userEvent.setup();
    renderSection();
    await screen.findByRole('table', { name: 'Cash tips in 2026, by month' });

    await user.selectOptions(screen.getByRole('combobox', { name: 'Year' }), '2025');

    await waitFor(() => expect(reporting.getAnalyticsReport).toHaveBeenLastCalledWith(expect.objectContaining({
      startDate: '2025-01-01',
      endDate: '2025-12-31',
    })));
    expect(await screen.findByRole('row', { name: '2025 total $0.00 $0.00' })).toBeVisible();
  });

  it('falls back to the newest year when the chosen year drops out of the options', async () => {
    const user = userEvent.setup();
    const { client } = renderSection();
    await screen.findByRole('table', { name: 'Cash tips in 2026, by month' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Year' }), '2025');
    expect(await screen.findByRole('table', { name: 'Cash tips in 2025, by month' })).toBeVisible();

    reporting.getAnalyticsReport.mockResolvedValue(report([
      { month: '2026-12', grossWageCents: 9_999, dueBackCents: 300, cashCents: 2_525 },
    ], '2026-02-02'));
    await client.invalidateQueries({ queryKey: ['analytics'] });

    expect(await screen.findByRole('table', { name: 'Cash tips in 2026, by month' })).toBeVisible();
    const select = screen.getByRole('combobox', { name: 'Year' });
    expect(select).toHaveValue('2026');
    expect(within(select).getAllByRole('option').map((option) => option.textContent)).toEqual(['2026']);
    expect(screen.getByRole('row', { name: '2026 total $25.25 $3.00' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Download 2026 CSV' })).toBeVisible();
    expect(screen.queryByRole('table', { name: 'Cash tips in 2025, by month' })).toBeNull();
  });

  it('downloads the year as a CSV built from the same totals', async () => {
    const user = userEvent.setup();
    let csv = '';
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      void (blob as Blob).text().then((text) => { csv = text; });
      return 'blob:cash-tips';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    renderSection();

    await user.click(await screen.findByRole('button', { name: 'Download 2026 CSV' }));

    expect(click).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('CSV for 2026 downloaded to this device.');
    await waitFor(() => expect(csv).toContain('2026 total,35.75,23.00\r\n'));
    expect(csv).toContain('2026-01,10.50,20.00\r\n');
  });

  it('says it is unavailable rather than showing zeros when the report fails', async () => {
    reporting.getAnalyticsReport.mockRejectedValue(new Error('offline'));
    renderSection();

    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load 2026. Please refresh.');
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('does not export cached figures after a refresh fails', async () => {
    const user = userEvent.setup();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const { client } = renderSection();
    const button = await screen.findByRole('button', { name: 'Download 2026 CSV' });
    expect(button).toBeEnabled();

    reporting.getAnalyticsReport.mockRejectedValueOnce(new Error('Refresh failed'));
    await client.invalidateQueries({ queryKey: ['analytics', householdId] });
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load 2026.');
    expect(screen.getByRole('table')).toBeVisible();
    expect(button).toBeDisabled();
    await user.click(button);
    expect(click).not.toHaveBeenCalled();

    await client.invalidateQueries({ queryKey: ['analytics', householdId] });
    await waitFor(() => expect(button).toBeEnabled());
  });

  it('shows its error alert instead of throwing when a year total is not a safe integer', async () => {
    reporting.getAnalyticsReport.mockResolvedValue(report([
      { month: '2026-01', grossWageCents: 0, dueBackCents: 0, cashCents: Number.MAX_SAFE_INTEGER },
      { month: '2026-02', grossWageCents: 0, dueBackCents: 0, cashCents: 1 },
    ]));
    renderSection();

    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load 2026. Please refresh.');
    expect(screen.getByRole('heading', { name: 'Cash tips by year' })).toBeVisible();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Download/ })).toBeNull();
  });
});
