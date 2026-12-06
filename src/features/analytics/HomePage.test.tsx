import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const household = vi.hoisted(() => ({ useHousehold: vi.fn() }));
const reporting = vi.hoisted(() => ({ getSummary: vi.fn() }));
const schedule = vi.hoisted(() => ({ listPlannedShifts: vi.fn() }));
const shiftQueries = vi.hoisted(() => ({ getShift: vi.fn(), listShiftDetails: vi.fn(), listShifts: vi.fn() }));

vi.mock('../../app/HouseholdProvider', () => household);
vi.mock('../../db/reporting', () => reporting);
vi.mock('../../db/schedule', () => schedule);
vi.mock('../../db/shiftQueries', () => shiftQueries);

import { HomePage } from './HomePage';
import type { ReportSummary } from './types';
import type { PlannedShift } from '../../db/schedule';
import type { ShiftSummary } from '../../db/shiftQueries';

const householdId = '00000000-0000-0000-0000-000000000100';

function summary(overrides: Partial<ReportSummary> = {}): ReportSummary {
  return {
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
    ...overrides,
  };
}

function plannedShift(overrides: Partial<PlannedShift> = {}): PlannedShift {
  return {
    id: '00000000-0000-0000-0000-000000000600',
    workDate: '2026-08-09',
    startMinute: 990,
    endMinute: 1380,
    startsAt: '2026-08-09T22:30:00.000Z',
    endsAt: '2026-08-10T05:00:00.000Z',
    hasLoggedShift: false,
    ...overrides,
  };
}

function loggedShift(workDate: string): ShiftSummary {
  return {
    id: '00000000-0000-0000-0000-000000000300',
    workDate,
    status: 'active',
    durationMinutes: 300,
    grossWageCents: 0,
    totalTipCents: 0,
    netRecordedEarningsCents: 0,
    version: 1,
    roleKind: 'normal',
    corrected: false,
    payoutState: 'outstanding',
    provenance: 'manual',
  };
}

function renderHome() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <HomePage initialNow={new Date('2026-08-08T18:00:00.000Z')} />
    </QueryClientProvider>,
  );
}

describe('HomePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    household.useHousehold.mockReturnValue({ householdId, role: 'editor', userId: '00000000-0000-0000-0000-000000000001' });
    reporting.getSummary.mockResolvedValue(summary());
    schedule.listPlannedShifts.mockResolvedValue([]);
    shiftQueries.listShifts.mockResolvedValue([loggedShift('2026-08-07')]);
    shiftQueries.listShiftDetails.mockResolvedValue([]);
  });

  it('renders coordinated current-month earnings, live due-back, role hours, the latest shift, and actual rolling data', async () => {
    renderHome();

    expect(await screen.findByRole('heading', { name: 'Home' })).toBeVisible();
    expect(screen.getByText('August 2026 · All roles')).toBeVisible();
    expect(await screen.findByText('$94.00')).toBeVisible();
    expect(screen.getByText('Total owed')).toBeVisible();
    expect(screen.getByText('$40.00')).toBeVisible();
    expect(screen.getByText('5h 00m')).toBeVisible();
    expect(screen.getByText('Normal 2h 00m · Supervisor 3h 00m')).toBeVisible();
    expect(screen.getByText('$43.00')).toBeVisible();
    expect(screen.getByText('$56.00')).toBeVisible();
    const recent = screen.getByRole('region', { name: 'Recent shift' });
    expect(within(recent).getByText('August 3, 2026')).toBeVisible();
    expect(within(recent).getByText('Supervisor')).toBeVisible();
    expect(within(recent).getByText('$34.00')).toBeVisible();

    const chart = screen.getByRole('region', { name: 'Rolling earnings' });
    expect(within(chart).getByText('Aug 1')).toBeVisible();
    expect(within(chart).getByText('$37.00')).toBeVisible();
    expect(within(chart).getByRole('slider', { name: 'Inspect rolling earnings' })).toBeVisible();
    expect(within(chart).getByRole('table', { name: 'Exact rolling earnings values' })).toBeVisible();
    expect(chart.querySelector('svg.rolling-earnings__chart')).not.toBeNull();
    expect(within(chart).getByRole('status')).toHaveTextContent('Aug 3 · $34.00');

    expect(screen.getByRole('heading', { name: "This week's due-back" })).toBeVisible();
    expect(await screen.findByTestId('week-due-back-card')).toHaveTextContent('$22.00');

    await waitFor(() => expect(reporting.getSummary).toHaveBeenCalledWith({
      householdId,
      startDate: '2026-08-01',
      endDate: '2026-08-31',
      roles: [],
    }));
    expect(reporting.getSummary).toHaveBeenCalledWith({
      householdId,
      startDate: '2026-08-03',
      endDate: '2026-08-09',
      roles: [],
    });
  });

  it('reissues the one coordinated report only for the current plain-date and role filter', async () => {
    const user = userEvent.setup();
    renderHome();
    await screen.findByRole('heading', { name: 'Home' });

    fireEvent.change(screen.getByLabelText('Report start date'), { target: { value: '2026-08-02' } });
    fireEvent.change(screen.getByLabelText('Report end date'), { target: { value: '2026-08-08' } });
    await user.click(screen.getByRole('checkbox', { name: 'Supervisor' }));

    await waitFor(() => expect(reporting.getSummary).toHaveBeenLastCalledWith({
      householdId,
      startDate: '2026-08-02',
      endDate: '2026-08-08',
      roles: ['supervisor'],
    }));
  });

  it('keeps the current role-filter result when an older report request resolves afterwards', async () => {
    const user = userEvent.setup();
    let resolveInitial!: (value: ReportSummary) => void;
    let resolveSupervisor!: (value: ReportSummary) => void;
    reporting.getSummary.mockReset();
    reporting.getSummary.mockImplementation((filter: { roles: string[]; startDate: string }) => new Promise((resolve) => {
      // Week due-back uses the fixed Mon–Sun range and must not block the role-filter race.
      if (filter.startDate === '2026-08-03') {
        resolve(summary({ dueBackCents: 2_200 }));
        return;
      }
      if (filter.roles.includes('supervisor')) {
        resolveSupervisor = resolve;
      } else {
        resolveInitial = resolve;
      }
    }));

    renderHome();
    await screen.findByRole('heading', { name: 'Home' });
    await user.click(screen.getByRole('checkbox', { name: 'Supervisor' }));
    await waitFor(() => expect(reporting.getSummary).toHaveBeenCalledWith(expect.objectContaining({
      startDate: '2026-08-01',
      roles: ['supervisor'],
    })));

    resolveSupervisor(summary({
      durationMinutes: 180,
      normalMinutes: 0,
      supervisorMinutes: 180,
      grossWageCents: 3_600,
      deductionCents: 150,
      netWageCents: 3_450,
      dueBackCents: 600,
      cashCents: 1_300,
      totalTipCents: 1_900,
      grossEarningsCents: 5_500,
      netRecordedEarningsCents: 5_350,
      shiftCount: 2,
      tipsPerHourCents: 633,
      grossPerHourCents: 1_833,
    }));
    expect(await screen.findByText('$53.50')).toBeVisible();

    resolveInitial(summary());
    await Promise.resolve();
    expect(screen.getByText('$53.50')).toBeVisible();
    expect(screen.queryByText('$94.00')).not.toBeInTheDocument();
  });

  it('opens the existing fast shift-entry flow from the prominent Add shift action', async () => {
    const user = userEvent.setup();
    renderHome();
    await screen.findByRole('heading', { name: 'Home' });

    await user.click(screen.getByRole('button', { name: 'Add shift' }));

    const entry = screen.getByRole('region', { name: 'Add shift' });
    expect(within(entry).getByRole('heading', { name: 'Add shift' })).toBeVisible();
    expect(entry).toHaveFocus();

    await user.click(within(entry).getByRole('button', { name: 'Close shift entry' }));
    expect(screen.queryByRole('region', { name: 'Add shift' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add shift' })).toHaveFocus();
  });

  it('renders explicit zero values and no fabricated chart or recent activity for an empty period', async () => {
    reporting.getSummary.mockResolvedValue(summary({
      durationMinutes: 0,
      normalMinutes: 0,
      supervisorMinutes: 0,
      grossWageCents: 0,
      deductionCents: 0,
      netWageCents: 0,
      dueBackCents: 0,
      cashCents: 0,
      totalTipCents: 0,
      grossEarningsCents: 0,
      netRecordedEarningsCents: 0,
      shiftCount: 0,
      tipsPerHourCents: null,
      grossPerHourCents: null,
      recentShift: null,
      rollingEarnings: [],
    }));
    renderHome();

    expect(await screen.findByText('No shifts recorded in this period.')).toBeVisible();
    expect(document.querySelector('svg.route-illustration')).not.toBeNull();
    expect(screen.getByText('0h 00m')).toBeVisible();
    expect(within(screen.getByText('Tips').closest('article')!).getByText('$0.00')).toBeVisible();
    expect(within(screen.getByText('Tips per hour').closest('article')!).getByText('—')).toBeVisible();
    expect(screen.getByText('No recent shift in this period.')).toBeVisible();
    expect(screen.getByText('No earnings to chart for this period.')).toBeVisible();
  });

  it('hides the planned shifts card when nothing is planned', async () => {
    renderHome();
    await screen.findByRole('heading', { name: 'Home' });
    await waitFor(() => expect(schedule.listPlannedShifts).toHaveBeenCalledWith(householdId, '2026-08-01', '2026-10-03'));
    expect(screen.queryByRole('heading', { name: 'Planned shifts' })).not.toBeInTheDocument();
  });

  it('lists planned shifts and opens a prefilled shift form from one', async () => {
    const user = userEvent.setup();
    schedule.listPlannedShifts.mockResolvedValue([
      plannedShift({ id: '00000000-0000-0000-0000-000000000601', workDate: '2026-08-06', hasLoggedShift: true }),
      plannedShift({ id: '00000000-0000-0000-0000-000000000602', workDate: '2026-08-07', startMinute: 1020, endMinute: 60 }),
      plannedShift({ id: '00000000-0000-0000-0000-000000000603', workDate: '2026-08-09' }),
      plannedShift({ id: '00000000-0000-0000-0000-000000000604', workDate: '2026-08-10', hasLoggedShift: true }),
      plannedShift({ id: '00000000-0000-0000-0000-000000000605', workDate: '2026-08-11', endMinute: null }),
    ]);
    renderHome();

    const card = (await screen.findByRole('heading', { name: 'Planned shifts' })).closest('section')!;
    const notLogged = within(card).getByRole('list', { name: 'Planned shifts not logged yet' });
    expect(within(notLogged).getAllByRole('listitem')).toHaveLength(1);
    expect(within(notLogged).getByRole('button', { name: 'Log planned shift: Friday, August 7, 17:00–01:00' })).toBeVisible();
    const upcoming = within(card).getByRole('list', { name: 'Upcoming planned shifts' });
    expect(within(upcoming).getByText('Logged')).toBeVisible();
    expect(within(upcoming).getByRole('button', { name: 'Log planned shift: Tuesday, August 11, 16:30 start' })).toBeVisible();

    await user.click(within(upcoming).getByRole('button', { name: 'Log planned shift: Sunday, August 9, 16:30–23:00' }));

    const entry = screen.getByRole('region', { name: 'Add shift' });
    expect(within(entry).getByRole('button', { name: 'Open work date calendar' })).toHaveTextContent('Sunday, August 9, 2026');
    expect(within(entry).getByLabelText('Start time')).toHaveValue('16:30');
    expect(within(entry).getByLabelText('End time')).toHaveValue('23:00');
    expect(within(entry).getByLabelText('Due-back tips')).toHaveFocus();

    await user.click(within(entry).getByRole('button', { name: 'Close shift entry' }));
    expect(screen.getByRole('button', { name: 'Add shift' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Add shift' }));
    expect(within(screen.getByRole('region', { name: 'Add shift' })).getByLabelText('Start time')).toHaveValue('');
  });

  it('reminds her of a past planned shift that is not logged and opens it from the reminder', async () => {
    const user = userEvent.setup();
    schedule.listPlannedShifts.mockResolvedValue([
      plannedShift({ id: '00000000-0000-0000-0000-000000000602', workDate: '2026-08-06', startsAt: '2026-08-06T22:30:00.000Z' }),
    ]);
    renderHome();

    const reminder = await screen.findByRole('region', { name: 'Shifts to log' });
    expect(within(reminder).getByText('Your Thursday shift from 7shifts isn’t logged yet.')).toBeVisible();
    await user.click(within(reminder).getByRole('button', { name: 'Log Thursday, August 6' }));

    const entry = screen.getByRole('region', { name: 'Add shift' });
    expect(within(entry).getByRole('button', { name: 'Open work date calendar' })).toHaveTextContent('Thursday, August 6, 2026');
    expect(within(entry).getByLabelText('Start time')).toHaveValue('16:30');
  });

  it('still reminds her of a planned shift when the last-logged lookup fails', async () => {
    shiftQueries.listShifts.mockRejectedValue(new Error('offline'));
    schedule.listPlannedShifts.mockResolvedValue([
      plannedShift({ id: '00000000-0000-0000-0000-000000000602', workDate: '2026-08-06', startsAt: '2026-08-06T22:30:00.000Z' }),
    ]);
    renderHome();

    const reminder = await screen.findByRole('region', { name: 'Shifts to log' });
    expect(within(reminder).getByRole('button', { name: 'Log Thursday, August 6' })).toBeVisible();
  });

  it('notes the gap since the last logged shift when there is no 7shifts schedule', async () => {
    shiftQueries.listShifts.mockResolvedValue([loggedShift('2026-08-03'), loggedShift('2026-08-04')]);
    renderHome();

    const reminder = await screen.findByRole('region', { name: 'Shifts to log' });
    expect(reminder).toHaveTextContent('No shift logged since Tuesday, August 4, 4 days ago.');
    expect(within(reminder).queryByRole('button')).not.toBeInTheDocument();
    expect(shiftQueries.listShifts).toHaveBeenCalledWith({
      householdId,
      startDate: '2026-07-26',
      endDate: '2026-08-08',
      roles: [],
      payoutState: 'all',
      provenance: 'all',
      status: 'active',
    });
  });

  it('skips the last-logged lookup when 7shifts covers past days', async () => {
    schedule.listPlannedShifts.mockResolvedValue([
      plannedShift({ id: '00000000-0000-0000-0000-000000000601', workDate: '2026-08-06', hasLoggedShift: true }),
      plannedShift({ id: '00000000-0000-0000-0000-000000000603', workDate: '2026-08-09' }),
    ]);
    renderHome();

    expect(await screen.findByRole('heading', { name: 'Planned shifts' })).toBeVisible();
    expect(await screen.findByText('$94.00')).toBeVisible();
    expect(shiftQueries.listShifts).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Shifts to log' })).not.toBeInTheDocument();
  });

  it('still notes the gap since the last logged shift when 7shifts has only upcoming shifts', async () => {
    shiftQueries.listShifts.mockResolvedValue([loggedShift('2026-08-04')]);
    schedule.listPlannedShifts.mockResolvedValue([
      plannedShift({ id: '00000000-0000-0000-0000-000000000603', workDate: '2026-08-09' }),
    ]);
    renderHome();

    const reminder = await screen.findByRole('region', { name: 'Shifts to log' });
    expect(reminder).toHaveTextContent('No shift logged since Tuesday, August 4, 4 days ago.');
  });

  it('stays quiet when a shift was logged recently', async () => {
    renderHome();
    expect(await screen.findByText('$94.00')).toBeVisible();
    await waitFor(() => expect(shiftQueries.listShifts).toHaveBeenCalled());
    await waitFor(() => expect(schedule.listPlannedShifts).toHaveBeenCalled());
    expect(screen.queryByRole('region', { name: 'Shifts to log' })).not.toBeInTheDocument();
  });

  it('keeps Home working when planned shifts fail to load', async () => {
    schedule.listPlannedShifts.mockRejectedValue(new Error('offline'));
    renderHome();

    expect(await screen.findByText('$94.00')).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Planned shifts' })).not.toBeInTheDocument();
  });
});
