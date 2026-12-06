import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const household = vi.hoisted(() => ({ useHousehold: vi.fn() }));
const supabase = vi.hoisted(() => ({ rpc: vi.fn() }));
const queryErrors = vi.hoisted(() => ({
  ShiftQueryError: class ShiftQueryError extends Error {
    constructor(
      public readonly kind: string,
      message: string,
    ) {
      super(message);
    }
  },
}));
const shiftQueries = vi.hoisted(() => ({
  listShiftPage: vi.fn(),
  getShift: vi.fn(),
  softDeleteShift: vi.fn(),
  restoreShift: vi.fn(),
}));

vi.mock('../../app/HouseholdProvider', () => household);
vi.mock('../../db/client', () => ({ supabase }));
vi.mock('../../db/shiftQueries', async (importOriginal) => ({ ...await importOriginal<typeof import('../../db/shiftQueries')>(), ...shiftQueries, MAX_SHIFT_QUERY_DAYS: 366, ShiftQueryError: queryErrors.ShiftQueryError, isValidShiftQuery: () => true }));

import { CalendarPage } from './CalendarPage';
import { ShiftHistory } from './ShiftHistory';
import { ShiftQueryError, type ShiftSummary } from '../../db/shiftQueries';

const householdId = '00000000-0000-0000-0000-000000000100';
const shiftId = '00000000-0000-0000-0000-000000000200';
const userId = '00000000-0000-0000-0000-000000000001';

const summary: ShiftSummary = {
  id: shiftId,
  workDate: '2026-08-06',
  status: 'active',
  durationMinutes: 290,
  grossWageCents: 4833,
  totalTipCents: 15144,
  netRecordedEarningsCents: 17477,
  version: 4,
  roleKind: 'normal',
  corrected: true,
  payoutState: 'outstanding',
  provenance: 'corrected',
};

const details = {
  id: shiftId,
  householdId,
  workDate: '2026-08-06',
  version: 4,
  status: 'active',
  note: 'Busy dinner service',
  segments: [{
    id: '00000000-0000-0000-0000-000000000201',
    startMinute: 1020,
    endMinute: 1310,
    durationMinutes: 290,
    role: 'normal',
    rateCentsPerHour: 1000,
  }],
  dueBackCents: 15144,
  cashCents: 0,
  deductionCents: 2500,
  deductionReason: 'Uniform',
  durationMinutes: 290,
  grossWageCents: 4833,
  netWageCents: 2333,
  totalTipCents: 15144,
  grossEarningsCents: 19977,
  netRecordedEarningsCents: 17477,
  createdBy: userId,
  createdAt: '2026-08-06T21:50:00.000Z',
  updatedAt: '2026-08-07T01:00:00.000Z',
  sourceEntryId: '00000000-0000-0000-0000-000000000301',
  auditEventCount: 3,
  provenance: 'corrected',
  corrected: true,
  payoutState: 'outstanding',
};

function savedShiftResponse() {
  const saved = { ...details };
  delete (saved as Partial<typeof details>).sourceEntryId;
  delete (saved as Partial<typeof details>).auditEventCount;
  delete (saved as Partial<typeof details>).provenance;
  delete (saved as Partial<typeof details>).corrected;
  delete (saved as Partial<typeof details>).payoutState;
  return saved;
}

function renderHistory() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <CalendarPage initialMonth="2026-08" />
    </QueryClientProvider>,
  );
}

async function openDetails(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByRole('button', { name: /View shift on August 6, 2026/ });
  await user.click(screen.getByRole('button', { name: /View shift on August 6, 2026/ }));
  await screen.findByRole('heading', { name: 'Shift details' });
}

describe('ShiftHistory and revision controls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    household.useHousehold.mockReturnValue({ householdId, role: 'editor' });
    shiftQueries.listShiftPage.mockResolvedValue({ shifts: [summary], nextCursor: null, hasMore: false });
    shiftQueries.getShift.mockResolvedValue(details);
    shiftQueries.softDeleteShift.mockResolvedValue({ ...details, status: 'deleted', version: 5 });
    shiftQueries.restoreShift.mockResolvedValue({ ...details, status: 'active', version: 6 });
    supabase.rpc.mockResolvedValue({ data: savedShiftResponse(), error: null });
  });

  it('shows the persisted segments, financial values, provenance, correction state and status exactly', async () => {
    const user = userEvent.setup();
    renderHistory();
    await openDetails(user);

    const detailValue = (term: string) => within(screen.getByText(term, { selector: 'dt' }).closest('div')!).getByRole('definition');

    expect(screen.getByText('17:00–21:50')).toBeVisible();
    expect(screen.getByText('Normal at $10.00/hr')).toBeVisible();
    expect(detailValue('Due back')).toHaveTextContent(/^\$151\.44$/);
    expect(detailValue('Deduction')).toHaveTextContent(/^\$25\.00: Uniform$/);
    expect(detailValue('Gross wage')).toHaveTextContent(/^\$48\.33$/);
    expect(within(screen.getByText('Net recorded earnings').closest('div')!).getByText('$174.77')).toBeVisible();
    expect(screen.getByText('Corrected source', { selector: '.source-tag' })).toBeVisible();
    expect(screen.queryByText('Deleted')).not.toBeInTheDocument();
  });

  it('keeps long date, exact currency, role, and status values separately visible', () => {
    render(
      <ShiftHistory
        onSelectShift={vi.fn()}
        shifts={[{
          ...summary,
          workDate: '9999-12-31',
          totalTipCents: -900_719_925_474_099,
          roleKind: 'split',
          status: 'deleted',
        }]}
      />,
    );

    expect(screen.getByRole('button', { name: 'View shift on December 31, 9999' })).toBeVisible();
    expect(screen.getByText('Split')).toBeVisible();
    expect(screen.getByText('-$9,007,199,254,740.99')).toBeVisible();
    expect(screen.getByText('Deleted')).toBeVisible();
  });

  it('forwards the exact fetched version to Task 9 editing and refreshes authoritative history after save', async () => {
    const user = userEvent.setup();
    renderHistory();
    await openDetails(user);

    await user.click(screen.getByRole('button', { name: 'Edit shift' }));
    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    await waitFor(() => expect(supabase.rpc).toHaveBeenCalledWith('save_shift', {
      p_command: expect.objectContaining({ shiftId, expectedVersion: 4 }),
    }));
    await waitFor(() => expect(shiftQueries.listShiftPage).toHaveBeenCalledTimes(2));
  });

  it('requires a delete reason and sends the selected shift version and a new idempotency key', async () => {
    const user = userEvent.setup();
    renderHistory();
    await openDetails(user);

    await user.click(screen.getByRole('button', { name: 'Delete shift' }));
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }));
    expect(screen.getByText('A delete reason is required.')).toBeVisible();
    expect(shiftQueries.softDeleteShift).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Delete reason'), { target: { value: 'Entered twice' } });
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }));

    await waitFor(() => expect(shiftQueries.softDeleteShift).toHaveBeenCalledWith(expect.objectContaining({
      shiftId,
      expectedVersion: 4,
      reason: 'Entered twice',
      idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/i),
    })));
    await waitFor(() => expect(shiftQueries.listShiftPage).toHaveBeenCalledTimes(2));
  });

  it('uses restore as an explicit compensating revision and surfaces allocated-accrual rejection safely', async () => {
    const user = userEvent.setup();
    shiftQueries.getShift.mockResolvedValue({ ...details, status: 'deleted', version: 5 });
    shiftQueries.restoreShift.mockRejectedValue(new ShiftQueryError(
      'rejected',
      'This revision cannot be completed because due-back payouts are already allocated.',
    ));
    renderHistory();
    await openDetails(user);

    expect(screen.getByText('Deleted', { selector: '.status-tag' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Restore shift' }));
    await user.click(screen.getByRole('button', { name: 'Confirm restore' }));
    expect(screen.getByText('A restore reason is required.')).toBeVisible();

    fireEvent.change(screen.getByLabelText('Restore reason'), { target: { value: 'Restore accidental deletion' } });
    await user.click(screen.getByRole('button', { name: 'Confirm restore' }));

    await waitFor(() => expect(shiftQueries.restoreShift).toHaveBeenCalledWith(expect.objectContaining({
      shiftId,
      expectedVersion: 5,
      reason: 'Restore accidental deletion',
      idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/i),
    })));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This revision cannot be completed because due-back payouts are already allocated.',
    );
  });

  it('refreshes authoritative history after a successful restore', async () => {
    const user = userEvent.setup();
    shiftQueries.getShift.mockResolvedValue({ ...details, status: 'deleted', version: 5 });
    shiftQueries.restoreShift.mockResolvedValue({ ...savedShiftResponse(), status: 'active', version: 6 });
    renderHistory();
    await openDetails(user);

    await user.click(screen.getByRole('button', { name: 'Restore shift' }));
    fireEvent.change(screen.getByLabelText('Restore reason'), { target: { value: 'Restore accidental deletion' } });
    await user.click(screen.getByRole('button', { name: 'Confirm restore' }));

    await waitFor(() => expect(shiftQueries.restoreShift).toHaveBeenCalledWith(expect.objectContaining({
      shiftId,
      expectedVersion: 5,
    })));
    await waitFor(() => expect(shiftQueries.listShiftPage).toHaveBeenCalledTimes(2));
  });
});
