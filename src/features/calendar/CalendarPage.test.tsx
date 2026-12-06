import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const household = vi.hoisted(() => ({ useHousehold: vi.fn() }));
const shiftQueries = vi.hoisted(() => ({
  listShiftPage: vi.fn(),
  getShift: vi.fn(),
  softDeleteShift: vi.fn(),
  restoreShift: vi.fn(),
}));

vi.mock('../../app/HouseholdProvider', () => household);
vi.mock('../../db/shiftQueries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/shiftQueries')>();
  return {
    ...actual,
    ...shiftQueries,
  };
});

import { ShiftQueryError } from '../../db/shiftQueries';
import { CalendarPage } from './CalendarPage';
import { buildMonthCells, monthRange, moveMonth } from './MonthGrid';

const householdId = '00000000-0000-0000-0000-000000000100';

function renderCalendar() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <CalendarPage initialMonth="2026-08" />
    </QueryClientProvider>,
  );
}

describe('CalendarPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    household.useHousehold.mockReturnValue({ householdId, role: 'editor' });
    shiftQueries.listShiftPage.mockResolvedValue({
      shifts: [
        {
          id: '00000000-0000-0000-0000-000000000200',
          workDate: '2026-08-06',
          status: 'active',
          durationMinutes: 290,
          grossWageCents: 4833,
          totalTipCents: 15144,
          netRecordedEarningsCents: 19977,
          version: 4,
          roleKind: 'normal',
          corrected: false,
          payoutState: 'outstanding',
          provenance: 'manual',
        },
        {
          id: '00000000-0000-0000-0000-000000000201',
          workDate: '2026-08-06',
          status: 'active',
          durationMinutes: 90,
          grossWageCents: 1800,
          totalTipCents: 500,
          netRecordedEarningsCents: 2300,
          version: 2,
          roleKind: 'supervisor',
          corrected: true,
          payoutState: 'settled',
          provenance: 'corrected',
        },
      ],
      nextCursor: null,
      hasMore: false,
    });
    shiftQueries.getShift.mockResolvedValue(null);
  });

  it('builds a Monday-first 42-cell August grid with visible and accessible daily tip and split-role markers', async () => {
    renderCalendar();

    const monthHeading = await screen.findByRole('heading', { name: 'August 2026' });
    expect(monthHeading).toBeVisible();
    expect(monthHeading.parentElement).toHaveClass('calendar-page__month-controls');
    const grid = screen.getByRole('grid', { name: 'Calendar month grid' });
    expect(within(grid).getAllByRole('button', { name: /2026/ })).toHaveLength(42);
    expect(within(grid).getByRole('button', { name: /July 27, 2026/ })).toBeVisible();
    expect(await within(grid).findByRole('button', { name: /August 6, 2026, Total tips CAD \$156\.44, Split/ })).toBeVisible();
    expect(screen.getByText('Split')).toBeVisible();
  });

  it('moves to the next month using string-safe calendar dates', async () => {
    const user = userEvent.setup();
    renderCalendar();
    await screen.findByRole('heading', { name: 'August 2026' });

    await user.click(screen.getByRole('button', { name: 'Next month' }));

    expect(await screen.findByRole('heading', { name: 'September 2026' })).toBeVisible();
    await waitFor(() => expect(shiftQueries.listShiftPage).toHaveBeenLastCalledWith({
      householdId,
      startDate: '2026-09-01',
      endDate: '2026-09-30',
      roles: [],
      payoutState: 'all',
      provenance: 'all',
      status: 'active',
    }, { cursor: null }));
  });

  it('maps date, role, payout, and corrected-source history filters into the query', async () => {
    const user = userEvent.setup();
    renderCalendar();
    await screen.findByRole('heading', { name: 'August 2026' });

    fireEvent.change(screen.getByLabelText('Start date'), { target: { value: '2026-08-06' } });
    fireEvent.change(screen.getByLabelText('End date'), { target: { value: '2026-08-20' } });
    await user.click(screen.getByRole('checkbox', { name: 'Supervisor' }));
    await user.selectOptions(screen.getByLabelText('Due-back state'), 'outstanding');
    await user.selectOptions(screen.getByLabelText('Source state'), 'corrected');

    await waitFor(() => expect(shiftQueries.listShiftPage).toHaveBeenLastCalledWith({
      householdId,
      startDate: '2026-08-06',
      endDate: '2026-08-20',
      roles: ['supervisor'],
      payoutState: 'outstanding',
      provenance: 'corrected',
      status: 'active',
    }, { cursor: null }));
  });

  it('starts each week on Sunday and keeps leap-year boundaries as plain date identities', () => {
    const february = buildMonthCells('2024-02').map((cell) => cell.isoDate);
    expect(february[0]).toBe('2024-01-28');
    expect(february).toContain('2024-02-29');
    expect(february[41]).toBe('2024-03-09');
    expect(buildMonthCells('2026-09').slice(0, 7).map((cell) => cell.isoDate)).toEqual([
      '2026-08-30', '2026-08-31', '2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04', '2026-09-05',
    ]);
    // A month that begins on a Sunday needs no leading days.
    expect(buildMonthCells('2024-09')[0].isoDate).toBe('2024-09-01');
    expect(monthRange('2024-02')).toEqual({ startDate: '2024-02-01', endDate: '2024-02-29' });
    expect(moveMonth('2024-12', 1)).toBe('2025-01');
    expect(moveMonth('2025-01', -1)).toBe('2024-12');
  });

  it('shows deleted shifts only in history when the deleted status filter is explicitly selected', async () => {
    const user = userEvent.setup();
    const deletedSummary = {
        id: '00000000-0000-0000-0000-000000000202',
        workDate: '2026-08-06',
        status: 'deleted',
        durationMinutes: 290,
        grossWageCents: 4833,
        totalTipCents: 15144,
        netRecordedEarningsCents: 19977,
        version: 5,
        roleKind: 'normal',
        corrected: false,
        payoutState: 'settled',
        provenance: 'manual',
      };
    shiftQueries.listShiftPage.mockImplementation(async (query) => ({
      shifts: query.status === 'deleted' ? [deletedSummary] : [],
      nextCursor: null,
      hasMore: false,
    }));
    renderCalendar();

    await user.selectOptions(screen.getByLabelText('Shift status'), 'deleted');

    await waitFor(() => expect(shiftQueries.listShiftPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'deleted' }),
      { cursor: null },
    ));
    expect(await screen.findByRole('button', { name: /View shift on August 6, 2026/ })).toBeVisible();
    expect(screen.getByRole('button', { name: /August 6, 2026, no shifts/ })).toBeVisible();
  });

  it('loads additional pages via the keyset cursor and reports invalid range filters clearly', async () => {
    const user = userEvent.setup();
    const cursor = { workDate: '2026-08-06', id: '00000000-0000-0000-0000-000000000200' };
    const page1Shift = {
      id: cursor.id,
      workDate: cursor.workDate,
      status: 'active' as const,
      durationMinutes: 290,
      grossWageCents: 4833,
      totalTipCents: 15144,
      netRecordedEarningsCents: 19977,
      version: 4,
      roleKind: 'normal' as const,
      corrected: false,
      payoutState: 'outstanding' as const,
      provenance: 'manual' as const,
    };
    const page2Shift = {
      id: '00000000-0000-0000-0000-000000000209',
      workDate: '2026-08-02',
      status: 'active' as const,
      durationMinutes: 120,
      grossWageCents: 2000,
      totalTipCents: 1000,
      netRecordedEarningsCents: 3000,
      version: 1,
      roleKind: 'normal' as const,
      corrected: false,
      payoutState: 'settled' as const,
      provenance: 'manual' as const,
    };
    shiftQueries.listShiftPage.mockImplementation(async (query, options) => {
      if (query.startDate === '2020-01-01') {
        throw new ShiftQueryError('invalid-query', 'Shift filters are invalid.');
      }
      if (!options?.cursor) {
        return { shifts: [page1Shift], nextCursor: cursor, hasMore: true };
      }
      return { shifts: [page2Shift], nextCursor: null, hasMore: false };
    });

    renderCalendar();
    const loadMore = await screen.findByRole('button', { name: 'Load more shifts' });
    await user.click(loadMore);

    await waitFor(() => expect(shiftQueries.listShiftPage).toHaveBeenCalledWith(
      expect.objectContaining({ householdId }),
      { cursor },
    ));
    expect(await screen.findByRole('button', { name: /View shift on August 2, 2026/ })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Load more shifts' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Start date'), { target: { value: '2020-01-01' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a valid date range of 366 days or fewer.');
    const monthSection = screen.getByRole('heading', { name: 'August 2026' }).closest('section') as HTMLElement;
    expect(monthSection.querySelector('.calendar-month__summary')).toBeNull();
    expect(within(screen.getByRole('grid', { name: 'Calendar month grid' })).getByRole('button', { name: /August 6, 2026, no shifts/ })).toBeVisible();
  });

  it('keeps displayed-month grid and tip totals accurate when a wide history range pushes month shifts onto later pages', async () => {
    const augShift = {
      id: '00000000-0000-0000-0000-000000000210',
      workDate: '2026-08-14',
      status: 'active' as const,
      durationMinutes: 240,
      grossWageCents: 4000,
      totalTipCents: 12500,
      netRecordedEarningsCents: 16500,
      version: 1,
      roleKind: 'normal' as const,
      corrected: false,
      payoutState: 'settled' as const,
      provenance: 'manual' as const,
    };
    const novShift = {
      id: '00000000-0000-0000-0000-000000000211',
      workDate: '2026-11-20',
      status: 'active' as const,
      durationMinutes: 240,
      grossWageCents: 4000,
      totalTipCents: 9900,
      netRecordedEarningsCents: 13900,
      version: 1,
      roleKind: 'normal' as const,
      corrected: false,
      payoutState: 'settled' as const,
      provenance: 'manual' as const,
    };
    shiftQueries.listShiftPage.mockImplementation(async (query) => {
      if (query.endDate === '2026-11-30') {
        // First page of the wide range only contains newer November shifts.
        return {
          shifts: [novShift],
          nextCursor: { workDate: novShift.workDate, id: novShift.id },
          hasMore: true,
        };
      }
      // Scoped displayed-month query returns August's shift.
      return { shifts: [augShift], nextCursor: null, hasMore: false };
    });

    renderCalendar();
    await screen.findByRole('heading', { name: 'August 2026' });

    fireEvent.change(screen.getByLabelText('End date'), { target: { value: '2026-11-30' } });

    await waitFor(() => expect(shiftQueries.listShiftPage).toHaveBeenCalledWith(
      expect.objectContaining({ startDate: '2026-08-01', endDate: '2026-08-31', status: 'active' }),
      { cursor: null },
    ));
    const monthSection = screen.getByRole('heading', { name: 'August 2026' }).closest('section') as HTMLElement;
    await waitFor(() => expect(monthSection.querySelector('.calendar-month__summary')).toHaveTextContent('1 shift · $125.00 in tips'));
    const grid = screen.getByRole('grid', { name: 'Calendar month grid' });
    expect(within(grid).getByRole('button', { name: /August 14, 2026, Total tips CAD \$125\.00/ })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Load more shifts' })).toBeVisible();
  });
});
