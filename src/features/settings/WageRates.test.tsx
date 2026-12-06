import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const household = vi.hoisted(() => ({ useHousehold: vi.fn() }));
const settings = vi.hoisted(() => ({
  createWageRate: vi.fn(),
  getCanonicalExportDataset: vi.fn(),
  listAuditEvents: vi.fn(),
  listHouseholdMembers: vi.fn(),
  listWageRates: vi.fn(),
}));
const reporting = vi.hoisted(() => ({
  getAnalyticsReport: vi.fn(),
  getTaxYearSummary: vi.fn(),
}));

vi.mock('../../app/HouseholdProvider', () => household);
vi.mock('../../db/settings', () => settings);
vi.mock('../../db/reporting', () => reporting);
vi.mock('../../db/schedule', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../db/schedule')>(),
  getScheduleFeedStatus: vi.fn().mockResolvedValue({ connected: false }),
}));

import { ThemeProvider } from '../../ui/ThemeProvider';
import { MorePage } from './MorePage';

const householdId = '00000000-0000-0000-0000-000000000100';

function renderMore() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/more']}>
        <ThemeProvider>
          <Routes><Route element={<MorePage />} path="/more" /></Routes>
        </ThemeProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('MorePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    household.useHousehold.mockReturnValue({ householdId, role: 'editor' });
    settings.listWageRates.mockResolvedValue([{
      id: '00000000-0000-0000-0000-000000000401', householdId, role: 'normal', rateCentsPerHour: 1_000,
      effectiveFrom: '2026-01-01', effectiveTo: null, createdAt: '2026-01-01T00:00:00.000Z',
    }]);
    settings.listHouseholdMembers.mockResolvedValue([
      { userId: '00000000-0000-0000-0000-000000000001', displayName: 'TipLedger Owner', role: 'owner' },
      { userId: '00000000-0000-0000-0000-000000000002', displayName: 'TipLedger Editor', role: 'editor' },
    ]);
    settings.listAuditEvents.mockResolvedValue({
      events: [{
        id: '00000000-0000-0000-0000-000000000601',
        entityType: 'shift',
        entityId: '00000000-0000-0000-0000-000000000401',
        operation: 'update',
        beforeState: { note: 'before' },
        afterState: { note: 'after' },
        actor: { id: '00000000-0000-0000-0000-000000000001', displayName: 'TipLedger Owner' },
        createdAt: '2026-08-08T20:00:00.000Z',
        reason: 'Corrected entry',
      }],
      nextCursor: null,
      hasMore: false,
    });
    settings.getCanonicalExportDataset.mockResolvedValue({ householdId, shifts: [], ledgerTransactions: [] });
    reporting.getAnalyticsReport.mockResolvedValue({ monthlyEarnings: [], firstActiveWorkDate: null });
    reporting.getTaxYearSummary.mockResolvedValue({
      year: 2026,
      months: [],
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
      payoutEvents: [],
      firstActiveWorkDate: null,
      firstLedgerDate: null,
    });
    settings.createWageRate.mockResolvedValue({
      id: '00000000-0000-0000-0000-000000000402', householdId, role: 'supervisor', rateCentsPerHour: 1_400,
      effectiveFrom: '2099-01-01', effectiveTo: null, createdAt: '2026-08-08T20:00:00.000Z',
    });
  });

  it('is reachable at /more and renders accessible wage-rate, member, audit, and export sections', async () => {
    renderMore();

    expect(await screen.findByRole('heading', { name: 'More' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Theme on this phone' })).toBeVisible();
    expect(await screen.findByRole('heading', { name: 'Wage rates' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Household members' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Audit history' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Export CSV' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Cash tips by year' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Tax filing pack' })).toBeVisible();
    expect(reporting.getAnalyticsReport).toHaveBeenCalledWith(expect.objectContaining({ householdId }));
    expect(reporting.getTaxYearSummary).toHaveBeenCalledWith(expect.objectContaining({ householdId }));
    expect(screen.getByText('TipLedger Owner')).toBeVisible();
    expect(screen.getByText('owner')).toBeVisible();
    expect(screen.getByText('TipLedger Editor')).toBeVisible();
    expect(screen.getByText('editor')).toBeVisible();
    const wageRateTable = screen.getByRole('table', { name: 'Wage rate schedule' });
    const wageRateRegion = screen.getByRole('region', { name: 'Wage rate schedule' });
    expect(wageRateRegion).toHaveAttribute('tabindex', '0');
    expect(wageRateRegion).toContainElement(wageRateTable);
  });

  it('shows each wage rate\'s effective period in one column', async () => {
    settings.listWageRates.mockResolvedValue([
      {
        id: '00000000-0000-0000-0000-000000000403', householdId, role: 'supervisor', rateCentsPerHour: 1_200,
        effectiveFrom: '2025-07-01', effectiveTo: '2026-01-01', createdAt: '2025-07-01T00:00:00.000Z',
      },
      {
        id: '00000000-0000-0000-0000-000000000401', householdId, role: 'normal', rateCentsPerHour: 1_000,
        effectiveFrom: '2026-01-01', effectiveTo: null, createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    renderMore();

    const table = await screen.findByRole('table', { name: 'Wage rate schedule' });
    expect(within(table).getAllByRole('columnheader').map((header) => header.textContent)).toEqual(['Role', 'Rate', 'Effective']);
    expect(await within(table).findByRole('cell', { name: 'From Jul 1, 2025 until Jan 1, 2026' })).toBeVisible();
    expect(within(table).getByRole('cell', { name: 'From Jan 1, 2026' })).toBeVisible();
  });

  it('ends with the version this phone is running', async () => {
    renderMore();

    expect(await screen.findByRole('heading', { name: 'Audit history' })).toBeVisible();
    const version = screen.getByText(/^Version (?:[0-9a-f]{7,}|dev) · Built \S+ \d{1,2}, \d{4}$/);
    expect(version).toBeVisible();
    expect(screen.getByRole('main').lastElementChild).toContainElement(version);
  });

  it('renders exact before/after JSON with the actor, operation, and Edmonton timestamp', async () => {
    renderMore();

    expect(await screen.findByText('TipLedger Owner')).toBeVisible();
    const event = screen.getByRole('article', { name: 'shift update' });
    const stamp = within(event).getByText((_, node) => node?.tagName === 'TIME');
    expect(stamp).toHaveAttribute('dateTime', '2026-08-08T20:00:00.000Z');
    expect(stamp).toHaveTextContent('Aug 8, 2026, 14:00 MDT');
    const disclosure = within(event).getByText('Show before and after JSON').closest('details');
    expect(disclosure).not.toHaveAttribute('open');
    fireEvent.click(within(event).getByText('Show before and after JSON'));
    const before = within(event).getByText(/"note": "before"/);
    const after = within(event).getByText(/"note": "after"/);
    expect(before).toBeVisible();
    expect(after).toBeVisible();
    expect(before.closest('pre')).toHaveAttribute('tabindex', '0');
    expect(after.closest('pre')).toHaveAttribute('tabindex', '0');
  });

  it('loads older audit pages once, retains the existing page, and resets when filters change', async () => {
    const olderEvent = {
      id: '00000000-0000-0000-0000-000000000600',
      entityType: 'shift',
      entityId: '00000000-0000-0000-0000-000000000400',
      operation: 'soft_delete',
      beforeState: { note: 'active' },
      afterState: { note: 'deleted' },
      actor: { id: '00000000-0000-0000-0000-000000000001', displayName: 'TipLedger Owner' },
      createdAt: '2026-08-07T20:00:00.000Z',
      reason: 'Correction',
    };
    settings.listAuditEvents
      .mockResolvedValueOnce({
        events: [{
          id: '00000000-0000-0000-0000-000000000601',
          entityType: 'shift',
          entityId: '00000000-0000-0000-0000-000000000401',
          operation: 'update',
          beforeState: { note: 'before' },
          afterState: { note: 'after' },
          actor: { id: '00000000-0000-0000-0000-000000000001', displayName: 'TipLedger Owner' },
          createdAt: '2026-08-08T20:00:00.000Z',
          reason: 'Corrected entry',
        }],
        nextCursor: { createdAt: '2026-08-08T20:00:00.000Z', id: '00000000-0000-0000-0000-000000000601' },
        hasMore: true,
      })
      .mockResolvedValueOnce({ events: [olderEvent], nextCursor: null, hasMore: false })
      .mockResolvedValue({ events: [], nextCursor: null, hasMore: false });

    const user = userEvent.setup();
    renderMore();

    await screen.findByRole('button', { name: 'Load older audit events' });
    await user.click(screen.getByRole('button', { name: 'Load older audit events' }));
    await screen.findByRole('article', { name: 'shift soft_delete' });
    expect(settings.listAuditEvents).toHaveBeenNthCalledWith(2, expect.objectContaining({
      cursor: { createdAt: '2026-08-08T20:00:00.000Z', id: '00000000-0000-0000-0000-000000000601' },
    }));
    expect(screen.getByRole('article', { name: 'shift update' })).toBeVisible();

    await user.selectOptions(screen.getByLabelText('Audit operation'), 'soft_delete');
    await waitFor(() => expect(settings.listAuditEvents).toHaveBeenLastCalledWith(expect.objectContaining({
      cursor: undefined,
      operations: ['soft_delete'],
    })));
  });

  it('disables a pending older-page request and ignores it after an audit filter changes', async () => {
    let resolveOlderPage: ((value: unknown) => void) | undefined;
    settings.listAuditEvents.mockReset();
    settings.listAuditEvents
      .mockResolvedValueOnce({
        events: [{
          id: '00000000-0000-0000-0000-000000000601',
          entityType: 'shift',
          entityId: '00000000-0000-0000-0000-000000000401',
          operation: 'update',
          beforeState: { note: 'before' },
          afterState: { note: 'after' },
          actor: { id: '00000000-0000-0000-0000-000000000001', displayName: 'TipLedger Owner' },
          createdAt: '2026-08-08T20:00:00.000Z',
          reason: null,
        }],
        nextCursor: { createdAt: '2026-08-08T20:00:00.000Z', id: '00000000-0000-0000-0000-000000000601' },
        hasMore: true,
      })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOlderPage = resolve; }))
      .mockResolvedValueOnce({
        events: [{
          id: '00000000-0000-0000-0000-000000000599',
          entityType: 'shift',
          entityId: '00000000-0000-0000-0000-000000000399',
          operation: 'soft_delete',
          beforeState: { note: 'active' },
          afterState: { note: 'deleted' },
          actor: { id: '00000000-0000-0000-0000-000000000001', displayName: 'TipLedger Owner' },
          createdAt: '2026-08-06T20:00:00.000Z',
          reason: 'Correction',
        }],
        nextCursor: null,
        hasMore: false,
      });

    const user = userEvent.setup();
    renderMore();
    await screen.findByRole('button', { name: 'Load older audit events' });
    await user.click(screen.getByRole('button', { name: 'Load older audit events' }));
    expect(screen.getByRole('button', { name: 'Loading older audit events…' })).toBeDisabled();

    await user.selectOptions(screen.getByLabelText('Audit operation'), 'soft_delete');
    await screen.findByRole('article', { name: 'shift soft_delete' });
    resolveOlderPage?.({
      events: [{
        id: '00000000-0000-0000-0000-000000000598',
        entityType: 'shift',
        entityId: '00000000-0000-0000-0000-000000000398',
        operation: 'update',
        beforeState: null,
        afterState: { stale: true },
        actor: null,
        createdAt: '2026-08-05T20:00:00.000Z',
        reason: null,
      }],
      nextCursor: null,
      hasMore: false,
    });
    await waitFor(() => expect(screen.queryByRole('article', { name: 'shift update' })).not.toBeInTheDocument());
  });

  it('sends a new future rate command and refreshes only after the server response', async () => {
    const user = userEvent.setup();
    renderMore();
    await screen.findByRole('heading', { name: 'Wage rates' });

    fireEvent.change(screen.getByLabelText('Role'), { target: { value: 'supervisor' } });
    fireEvent.change(screen.getByLabelText('Hourly rate'), { target: { value: '14.00' } });
    fireEvent.change(screen.getByLabelText('Effective from'), { target: { value: '2099-01-01' } });
    await user.click(screen.getByRole('button', { name: 'Add wage rate' }));

    await waitFor(() => expect(settings.createWageRate).toHaveBeenCalledWith(expect.objectContaining({
      householdId,
      role: 'supervisor',
      rateCentsPerHour: 1_400,
      effectiveFrom: '2099-01-01',
    })));
    await waitFor(() => expect(settings.listWageRates).toHaveBeenCalledTimes(2));
  });
});
