import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const household = vi.hoisted(() => ({ useHousehold: vi.fn() }));
const offlineDrafts = vi.hoisted(() => ({ createdKeys: [] as string[] }));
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
vi.mock('../../offline/shiftDraft', () => ({
  clearDraftWithStatus: async () => 'saved',
  createDraftKey: ({ authenticatedUserId, householdId, shiftId }: {
    authenticatedUserId: string;
    householdId: string;
    shiftId?: string;
  }) => {
    const key = `tipledger:${authenticatedUserId}:${householdId}:${shiftId ?? 'new'}`;
    offlineDrafts.createdKeys.push(key);
    return key;
  },
  inspectDraft: async () => ({ status: 'missing', clearedAt: 0 }),
  loadDraft: async () => undefined,
  loadDraftWithRevision: async () => undefined,
  recordAcceptedShiftVersion: async () => 'saved',
  saveDraftWithStatus: async () => 'saved',
}));

import { CalendarPage } from './CalendarPage';
import { ShiftDetails } from './ShiftDetails';
import { ShiftQueryError } from '../../db/shiftQueries';

const householdId = '00000000-0000-0000-0000-000000000100';
const userId = '00000000-0000-0000-0000-000000000001';
const shiftAId = '00000000-0000-0000-0000-000000000200';
const shiftBId = '00000000-0000-0000-0000-000000000210';

function makeDetails({
  id,
  workDate,
  version,
  status = 'active',
}: {
  id: string;
  workDate: string;
  version: number;
  status?: 'active' | 'deleted';
}) {
  return {
    id,
    householdId,
    workDate,
    version,
    status,
    note: `Note for ${workDate}`,
    segments: [{
      id: `${id.slice(0, -1)}1`,
      startMinute: 1020,
      endMinute: 1310,
      durationMinutes: 290,
      role: 'normal' as const,
      rateCentsPerHour: 1000,
    }],
    dueBackCents: 15144,
    cashCents: 0,
    deductionCents: 0,
    deductionReason: null,
    durationMinutes: 290,
    grossWageCents: 4833,
    netWageCents: 4833,
    totalTipCents: 15144,
    grossEarningsCents: 19977,
    netRecordedEarningsCents: 19977,
    createdBy: userId,
    createdAt: '2026-08-06T21:50:00.000Z',
    updatedAt: '2026-08-07T01:00:00.000Z',
    sourceEntryId: null,
    auditEventCount: 0,
    provenance: 'manual' as const,
    corrected: false,
    payoutState: 'outstanding' as const,
  };
}

function asSavedShift(details: ReturnType<typeof makeDetails>) {
  const saved = { ...details };
  delete (saved as Partial<typeof details>).sourceEntryId;
  delete (saved as Partial<typeof details>).auditEventCount;
  delete (saved as Partial<typeof details>).provenance;
  delete (saved as Partial<typeof details>).corrected;
  delete (saved as Partial<typeof details>).payoutState;
  return saved;
}

const detailsA = makeDetails({ id: shiftAId, workDate: '2026-08-06', version: 4 });
const detailsB = makeDetails({ id: shiftBId, workDate: '2026-08-07', version: 7 });
const summaryA = {
  id: shiftAId,
  workDate: detailsA.workDate,
  status: detailsA.status,
  durationMinutes: detailsA.durationMinutes,
  grossWageCents: detailsA.grossWageCents,
  totalTipCents: detailsA.totalTipCents,
  netRecordedEarningsCents: detailsA.netRecordedEarningsCents,
  version: detailsA.version,
  roleKind: 'normal' as const,
  corrected: false,
  payoutState: 'outstanding' as const,
  provenance: 'manual' as const,
};
const summaryB = { ...summaryA, id: shiftBId, workDate: detailsB.workDate, version: detailsB.version };

function renderCalendar() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <CalendarPage initialMonth="2026-08" />
    </QueryClientProvider>,
  );
}

function renderDetails(onAuthoritativeChange = vi.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return {
    onAuthoritativeChange,
    ...render(
      <QueryClientProvider client={queryClient}>
        <ShiftDetails onAuthoritativeChange={onAuthoritativeChange} shiftId={shiftAId} />
      </QueryClientProvider>,
    ),
  };
}

async function openRevision(user: ReturnType<typeof userEvent.setup>) {
  await screen.findByRole('heading', { name: 'Shift details' });
  await user.click(screen.getByRole('button', { name: 'Delete shift' }));
  fireEvent.change(screen.getByLabelText('Delete reason'), { target: { value: 'Entered twice' } });
}

describe('calendar revision isolation and retry handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    offlineDrafts.createdKeys.length = 0;
    household.useHousehold.mockReturnValue({ householdId, role: 'editor', userId });
    shiftQueries.listShiftPage.mockResolvedValue({ shifts: [summaryA, summaryB], nextCursor: null, hasMore: false });
    shiftQueries.getShift.mockImplementation(async (id: string) => (id === shiftAId ? detailsA : detailsB));
    shiftQueries.softDeleteShift.mockResolvedValue({ ...asSavedShift(detailsA), status: 'deleted', version: 5 });
    shiftQueries.restoreShift.mockResolvedValue({ ...asSavedShift(detailsB), status: 'active', version: 8 });
    supabase.rpc.mockResolvedValue({ data: asSavedShift(detailsB), error: null });
  });

  it('remounts details so A edit values cannot be submitted using B id and version', async () => {
    const user = userEvent.setup();
    renderCalendar();
    await user.click(await screen.findByRole('button', { name: 'View shift on August 6, 2026' }));
    await user.click(screen.getByRole('button', { name: 'Edit shift' }));
    expect(screen.getByRole('button', { name: 'Open work date calendar' })).toHaveTextContent('August 6, 2026');

    await user.click(screen.getByRole('button', { name: 'View shift on August 7, 2026' }));

    expect(await screen.findByText('Friday, August 7, 2026')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Edit shift' }));
    expect(await screen.findByRole('button', { name: 'Open work date calendar' })).toHaveTextContent('August 7, 2026');
    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    await waitFor(() => expect(supabase.rpc).toHaveBeenCalledWith('save_shift', {
      p_command: expect.objectContaining({
        shiftId: shiftBId,
        expectedVersion: 7,
        workDate: '2026-08-07',
      }),
    }));
  });

  it('binds an edit draft to the signed-in user, household, and exact shift rather than the new-shift identity', async () => {
    const user = userEvent.setup();
    renderDetails();

    await screen.findByRole('heading', { name: 'Shift details' });
    await user.click(screen.getByRole('button', { name: 'Edit shift' }));

    await waitFor(() => expect(offlineDrafts.createdKeys).toContain(
      `tipledger:${userId}:${householdId}:${shiftAId}`,
    ));
    expect(offlineDrafts.createdKeys).not.toContain(`tipledger:${userId}:${householdId}:new`);
  });

  it.each([
    ['Keep my edit for Cash tips', 2345],
    ['Use saved value for Cash tips', 333],
  ])('keeps the editor open through a stale save and lets the user choose: %s', async (choice, resolvedCashCents) => {
    const user = userEvent.setup();
    renderDetails();
    await screen.findByRole('heading', { name: 'Shift details' });
    await user.click(screen.getByRole('button', { name: 'Edit shift' }));
    const cash = screen.getByLabelText('Cash tips');
    fireEvent.change(cash, { target: { value: '23.45' } });
    shiftQueries.getShift
      .mockResolvedValueOnce({ ...detailsA })
      .mockRejectedValueOnce(new Error('Refresh failed'))
      .mockResolvedValueOnce({ ...detailsA, version: 5, cashCents: 333 });
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: '40001' }, status: 500 });
    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    const retryRefresh = await screen.findByRole('button', { name: 'Retry refresh' });
    expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
    expect(cash).toHaveValue('23.45');
    await user.click(retryRefresh);
    await waitFor(() => expect(retryRefresh).toBeEnabled());
    expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
    await user.click(retryRefresh);

    expect(await screen.findByRole('alert')).toHaveTextContent('Review saved version 5');
    expect(screen.getByLabelText('Cash tips')).toBe(cash);
    expect(cash).toHaveValue('23.45');
    expect(screen.getByText('Cash tips conflict')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: choice }));
    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    const saves = supabase.rpc.mock.calls.filter(([name]) => name === 'save_shift');
    expect(saves[0][1].p_command).toEqual(expect.objectContaining({ expectedVersion: 4, cashCents: 2345 }));
    expect(saves[1][1].p_command).toEqual(expect.objectContaining({ expectedVersion: 5, cashCents: resolvedCashCents }));
    expect(saves[1][1].p_command.idempotencyKey).not.toBe(saves[0][1].p_command.idempotencyKey);
  });

  it('merges a local note and newer saved cash tips after a stale save', async () => {
    const user = userEvent.setup();
    renderDetails();
    await screen.findByRole('heading', { name: 'Shift details' });
    await user.click(screen.getByRole('button', { name: 'Edit shift' }));
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Revised note' } });
    shiftQueries.getShift.mockResolvedValueOnce({ ...detailsA, version: 5, cashCents: 333 });
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409' }, status: 409 });

    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Review saved version 5');
    expect(screen.getByLabelText('Note')).toHaveValue('Revised note');
    expect(screen.getByLabelText('Cash tips')).toHaveValue('3.33');
    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    const saves = supabase.rpc.mock.calls.filter(([name]) => name === 'save_shift');
    expect(saves[1][1].p_command).toMatchObject({ expectedVersion: 5, note: 'Revised note', cashCents: 333 });
  });

  it('requires a choice before removing a deduction whose reason changed remotely', async () => {
    const user = userEvent.setup();
    const withDeduction = {
      ...detailsA,
      deductionCents: 200,
      deductionReason: 'Original reason',
      netWageCents: detailsA.netWageCents - 200,
      netRecordedEarningsCents: detailsA.netRecordedEarningsCents - 200,
    };
    shiftQueries.getShift.mockResolvedValueOnce(withDeduction);
    renderDetails();
    await screen.findByRole('heading', { name: 'Shift details' });
    await user.click(screen.getByRole('button', { name: 'Edit shift' }));
    fireEvent.change(screen.getByLabelText('Deduction', { exact: true }), { target: { value: '' } });
    shiftQueries.getShift.mockResolvedValueOnce({ ...withDeduction, version: 5, deductionReason: 'Updated reason' });
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409' }, status: 409 });

    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    expect(await screen.findByText('Deduction conflict')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Use saved value for Deduction' }));
    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    const saves = supabase.rpc.mock.calls.filter(([name]) => name === 'save_shift');
    expect(saves[1][1].p_command).toMatchObject({ expectedVersion: 5, deductionCents: 200, deductionReason: 'Updated reason' });
  });

  it('does not let a pending A revision replace a newer B selection when it completes', async () => {
    const user = userEvent.setup();
    let resolveDelete!: (value: ReturnType<typeof asSavedShift>) => void;
    shiftQueries.softDeleteShift.mockReturnValue(new Promise((resolve) => { resolveDelete = resolve; }));
    renderCalendar();
    await user.click(await screen.findByRole('button', { name: 'View shift on August 6, 2026' }));
    await openRevision(user);
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(shiftQueries.softDeleteShift).toHaveBeenCalledOnce());

    await user.click(screen.getByRole('button', { name: 'View shift on August 7, 2026' }));
    expect(await screen.findByText('Friday, August 7, 2026')).toBeVisible();
    resolveDelete(asSavedShift(detailsA));

    await waitFor(() => expect(screen.getByText('Friday, August 7, 2026')).toBeVisible());
    expect(screen.queryByLabelText('Delete reason')).not.toBeInTheDocument();
  });

  it('uses a synchronous guard against two immediately-fired revision submits', async () => {
    const user = userEvent.setup();
    let resolveDelete!: (value: ReturnType<typeof asSavedShift>) => void;
    shiftQueries.softDeleteShift.mockReturnValue(new Promise((resolve) => { resolveDelete = resolve; }));
    renderDetails();
    await openRevision(user);

    const confirm = screen.getByRole('button', { name: 'Confirm delete' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);

    expect(shiftQueries.softDeleteShift).toHaveBeenCalledOnce();
    resolveDelete(asSavedShift(detailsA));
  });

  it('reuses one idempotency key for an unchanged ambiguous delete retry', async () => {
    const user = userEvent.setup();
    shiftQueries.softDeleteShift
      .mockRejectedValueOnce(new ShiftQueryError('unknown', 'Unable to confirm that this revision was saved. Please retry.'))
      .mockResolvedValueOnce({ ...asSavedShift(detailsA), status: 'deleted', version: 5 });
    renderDetails();
    await openRevision(user);

    await user.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }));

    await waitFor(() => expect(shiftQueries.softDeleteShift).toHaveBeenCalledTimes(2));
    expect(shiftQueries.softDeleteShift.mock.calls[1][0].idempotencyKey)
      .toBe(shiftQueries.softDeleteShift.mock.calls[0][0].idempotencyKey);
  });

  it('rotates the revision key after a definitive rejection or changed reason', async () => {
    const user = userEvent.setup();
    shiftQueries.softDeleteShift
      .mockRejectedValueOnce(new ShiftQueryError('rejected', 'Unable to update this shift. Review the current version and try again.'))
      .mockRejectedValueOnce(new ShiftQueryError('unknown', 'Unable to confirm that this revision was saved. Please retry.'))
      .mockResolvedValueOnce({ ...asSavedShift(detailsA), status: 'deleted', version: 5 });
    renderDetails();
    await openRevision(user);

    await user.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await screen.findByRole('alert');
    fireEvent.change(screen.getByLabelText('Delete reason'), { target: { value: 'Duplicate import record' } });
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }));

    await waitFor(() => expect(shiftQueries.softDeleteShift).toHaveBeenCalledTimes(3));
    expect(shiftQueries.softDeleteShift.mock.calls[1][0].idempotencyKey)
      .not.toBe(shiftQueries.softDeleteShift.mock.calls[0][0].idempotencyKey);
    expect(shiftQueries.softDeleteShift.mock.calls[2][0].idempotencyKey)
      .not.toBe(shiftQueries.softDeleteShift.mock.calls[1][0].idempotencyKey);
  });

  it('never delivers a revision completion after unmount', async () => {
    const user = userEvent.setup();
    let resolveDelete!: (value: ReturnType<typeof asSavedShift>) => void;
    shiftQueries.softDeleteShift.mockReturnValue(new Promise((resolve) => { resolveDelete = resolve; }));
    const onAuthoritativeChange = vi.fn();
    const { unmount } = renderDetails(onAuthoritativeChange);
    await openRevision(user);
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }));
    unmount();
    resolveDelete(asSavedShift(detailsA));

    await Promise.resolve();
    expect(onAuthoritativeChange).not.toHaveBeenCalled();
  });

  it('refetches the authoritative snapshot before allowing a stale-version retry', async () => {
    const user = userEvent.setup();
    const refreshed = makeDetails({ id: shiftAId, workDate: '2026-08-06', version: 5 });
    shiftQueries.getShift
      .mockResolvedValueOnce(detailsA)
      .mockResolvedValueOnce(refreshed);
    shiftQueries.softDeleteShift.mockRejectedValueOnce(new ShiftQueryError(
      'stale-version',
      'This shift was updated elsewhere. It has been refreshed; review it before retrying.',
    ));
    renderDetails();
    await openRevision(user);
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }));

    await waitFor(() => expect(shiftQueries.getShift).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('alert')).toHaveTextContent('This shift was updated elsewhere.');

    await user.click(screen.getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => expect(shiftQueries.softDeleteShift).toHaveBeenCalledTimes(2));
    expect(shiftQueries.softDeleteShift).toHaveBeenLastCalledWith(expect.objectContaining({ shiftId: shiftAId, expectedVersion: 5 }));
  });
});
