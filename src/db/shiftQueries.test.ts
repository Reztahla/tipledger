import { beforeEach, describe, expect, it, vi } from 'vitest';

const supabase = vi.hoisted(() => ({ rpc: vi.fn() }));

vi.mock('./client', () => ({ supabase }));

import {
  DEFAULT_SHIFT_PAGE_LIMIT,
  MAX_SHIFT_PAGE_LIMIT,
  MAX_SHIFT_QUERY_DAYS,
  ShiftQueryError,
  getShift,
  listShiftDetails,
  listShiftDetailsPage,
  listShiftPage,
  listShifts,
  restoreShift,
  softDeleteShift,
  type ShiftQuery,
} from './shiftQueries';

const householdId = '00000000-0000-0000-0000-000000000100';
const shiftId = '00000000-0000-0000-0000-000000000200';
const userId = '00000000-0000-0000-0000-000000000001';

const calendarSnapshot = {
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
  sourceEntryCount: 2,
  auditEventCount: 1,
  roleKind: 'normal',
  roles: ['normal'],
  corrected: true,
  payoutState: 'outstanding',
  provenance: 'corrected',
};

describe('shiftQueries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps all historical filters to the atomic RPC and reads no raw financial tables', async () => {
    supabase.rpc.mockResolvedValue({ data: { shifts: [calendarSnapshot], nextCursor: null, hasMore: false }, error: null });

    const result = await listShifts({
      householdId,
      startDate: '2026-08-01',
      endDate: '2026-08-31',
      roles: ['normal'],
      payoutState: 'outstanding',
      provenance: 'corrected',
      status: 'deleted',
    });

    expect(result).toEqual([expect.objectContaining({
      id: shiftId,
      roleKind: 'normal',
      corrected: true,
      payoutState: 'outstanding',
      provenance: 'corrected',
    })]);
    expect(supabase.rpc).toHaveBeenCalledWith('list_calendar_shifts_page', {
      p_household_id: householdId,
      p_start_date: '2026-08-01',
      p_end_date: '2026-08-31',
      p_statuses: ['deleted'],
      p_roles: ['normal'],
      p_payout_state: 'outstanding',
      p_provenance: 'corrected',
      p_limit: DEFAULT_SHIFT_PAGE_LIMIT,
      p_cursor_work_date: undefined,
      p_cursor_id: undefined,
    });
    expect(supabase).not.toHaveProperty('from');
  });

  it('lists full shift details, with segments, through the same validated calendar RPC', async () => {
    supabase.rpc.mockResolvedValue({ data: { shifts: [calendarSnapshot], nextCursor: null, hasMore: false }, error: null });
    const query: ShiftQuery = {
      householdId,
      startDate: '2026-06-10',
      endDate: '2026-08-08',
      roles: [],
      payoutState: 'all',
      provenance: 'all',
      status: 'active',
    };

    await expect(listShiftDetails(query)).resolves.toEqual([calendarSnapshot]);
    expect(supabase.rpc).toHaveBeenCalledWith('list_calendar_shifts_page', {
      p_household_id: householdId,
      p_start_date: '2026-06-10',
      p_end_date: '2026-08-08',
      p_statuses: ['active'],
      p_roles: [],
      p_payout_state: 'all',
      p_provenance: 'all',
      p_limit: DEFAULT_SHIFT_PAGE_LIMIT,
      p_cursor_work_date: undefined,
      p_cursor_id: undefined,
    });

    supabase.rpc.mockClear();
    await expect(listShiftDetails({ ...query, startDate: '2026-08-09' })).rejects.toEqual(
      new ShiftQueryError('invalid-query', 'Shift filters are invalid.'),
    );
    expect(supabase.rpc).not.toHaveBeenCalled();

    supabase.rpc.mockResolvedValue({ data: { shifts: [{ ...calendarSnapshot, segments: [] }], nextCursor: null, hasMore: false }, error: null });
    await expect(listShiftDetails(query)).rejects.toEqual(
      new ShiftQueryError('unknown', 'Unable to load shifts. Please try again.'),
    );
  });

  it('enforces the 366-day range limit, canonical date bounds, and bounded keyset pagination', async () => {
    const baseQuery: ShiftQuery = {
      householdId,
      startDate: '2024-01-01',
      endDate: '2024-12-31',
      roles: [],
      payoutState: 'all',
      provenance: 'all',
      status: 'active',
    };
    const nextCursor = { workDate: '2024-06-01', id: shiftId };
    supabase.rpc.mockResolvedValueOnce({
      data: { shifts: [calendarSnapshot], nextCursor, hasMore: true },
      error: null,
    });

    expect(MAX_SHIFT_QUERY_DAYS).toBe(366);
    const firstPage = await listShiftPage(baseQuery, { limit: 25 });
    expect(firstPage).toEqual({
      shifts: [expect.objectContaining({ id: shiftId })],
      nextCursor,
      hasMore: true,
    });
    expect(supabase.rpc).toHaveBeenLastCalledWith('list_calendar_shifts_page', expect.objectContaining({
      p_start_date: '2024-01-01',
      p_end_date: '2024-12-31',
      p_limit: 25,
      p_cursor_work_date: undefined,
      p_cursor_id: undefined,
    }));

    supabase.rpc.mockResolvedValueOnce({
      data: { shifts: [], nextCursor: null, hasMore: false },
      error: null,
    });
    const secondPage = await listShiftDetailsPage(baseQuery, { limit: 25, cursor: nextCursor });
    expect(secondPage).toEqual({ shifts: [], nextCursor: null, hasMore: false });
    expect(supabase.rpc).toHaveBeenLastCalledWith('list_calendar_shifts_page', expect.objectContaining({
      p_limit: 25,
      p_cursor_work_date: nextCursor.workDate,
      p_cursor_id: nextCursor.id,
    }));

    supabase.rpc.mockClear();
    // 367 inclusive days (leap year + 1 extra day) is rejected before RPC.
    await expect(listShiftPage({ ...baseQuery, endDate: '2025-01-01' })).rejects.toEqual(
      new ShiftQueryError('invalid-query', 'Shift filters are invalid.'),
    );
    // Pre-1900 dates are rejected before RPC.
    await expect(listShiftPage({ ...baseQuery, startDate: '1899-12-31', endDate: '1900-01-01' })).rejects.toEqual(
      new ShiftQueryError('invalid-query', 'Shift filters are invalid.'),
    );
    // Out-of-bounds page limits are rejected before RPC.
    await expect(listShiftPage(baseQuery, { limit: 0 })).rejects.toEqual(
      new ShiftQueryError('invalid-query', 'Shift filters are invalid.'),
    );
    await expect(listShiftPage(baseQuery, { limit: MAX_SHIFT_PAGE_LIMIT + 1 })).rejects.toEqual(
      new ShiftQueryError('invalid-query', 'Shift filters are invalid.'),
    );
    expect(supabase.rpc).not.toHaveBeenCalled();

    // Inconsistent hasMore/nextCursor payload from server is rejected safely.
    supabase.rpc.mockResolvedValueOnce({
      data: { shifts: [calendarSnapshot], nextCursor: null, hasMore: true },
      error: null,
    });
    await expect(listShiftPage(baseQuery)).rejects.toEqual(
      new ShiftQueryError('unknown', 'Unable to load shifts. Please try again.'),
    );
  });

  it('preserves importer provenance from the atomic server response: an empty corrections array is imported, not corrected', async () => {
    supabase.rpc.mockResolvedValue({
      data: {
        shifts: [{
          ...calendarSnapshot,
          corrected: false,
          provenance: 'imported',
          sourceEntryCount: 1,
        }],
        nextCursor: null,
        hasMore: false,
      },
      error: null,
    });

    const result = await listShifts({
      householdId,
      startDate: '2026-08-01',
      endDate: '2026-08-31',
      roles: [],
      payoutState: 'all',
      provenance: 'all',
      status: 'active',
    });

    expect(result[0]).toEqual(expect.objectContaining({ corrected: false, provenance: 'imported' }));
  });

  it('returns exact deterministic provenance cardinality and financial detail from one strict RPC response', async () => {
    supabase.rpc.mockResolvedValue({ data: calendarSnapshot, error: null });

    await expect(getShift(shiftId)).resolves.toMatchObject({
      ...calendarSnapshot,
      sourceEntryId: '00000000-0000-0000-0000-000000000301',
      sourceEntryCount: 2,
      totalTipCents: 15144,
      netRecordedEarningsCents: 17477,
    });
    expect(supabase.rpc).toHaveBeenCalledWith('get_calendar_shift', { p_shift_id: shiftId });
  });

  it('rejects malformed atomic response containers and payloads with safe errors', async () => {
    supabase.rpc.mockResolvedValue(undefined);
    await expect(getShift(shiftId)).rejects.toEqual(
      new ShiftQueryError('unknown', 'Unable to load this shift. Please try again.'),
    );

    supabase.rpc.mockResolvedValue({ data: { shifts: [{ ...calendarSnapshot, sourceEntryCount: -1 }], nextCursor: null, hasMore: false }, error: null });
    await expect(listShifts({
      householdId,
      startDate: '2026-08-01',
      endDate: '2026-08-31',
      roles: [],
      payoutState: 'all',
      provenance: 'all',
      status: 'active',
    })).rejects.toEqual(new ShiftQueryError('unknown', 'Unable to load shifts. Please try again.'));
  });

  it('sends a versioned idempotent soft-delete command only through the transactional RPC', async () => {
    const savedShift = { ...calendarSnapshot, status: 'deleted', version: 5 };
    delete (savedShift as Partial<typeof savedShift>).sourceEntryId;
    delete (savedShift as Partial<typeof savedShift>).sourceEntryCount;
    delete (savedShift as Partial<typeof savedShift>).auditEventCount;
    delete (savedShift as Partial<typeof savedShift>).roleKind;
    delete (savedShift as Partial<typeof savedShift>).roles;
    delete (savedShift as Partial<typeof savedShift>).corrected;
    delete (savedShift as Partial<typeof savedShift>).payoutState;
    delete (savedShift as Partial<typeof savedShift>).provenance;
    supabase.rpc.mockResolvedValue({ data: savedShift, error: null });

    await expect(softDeleteShift({
      shiftId,
      expectedVersion: 4,
      reason: 'Entered twice',
      idempotencyKey: '00000000-0000-0000-0000-000000000901',
    })).resolves.toMatchObject({ status: 'deleted', version: 5 });
    expect(supabase.rpc).toHaveBeenCalledWith('soft_delete_shift', {
      p_shift_id: shiftId,
      p_expected_version: 4,
      p_reason: 'Entered twice',
      p_idempotency_key: '00000000-0000-0000-0000-000000000901',
    });
  });

  it.each([['40001', 500], ['PT409', 409]])('classifies %s and allocated-accrual responses without exposing database errors', async (code, status) => {
    supabase.rpc.mockResolvedValue({
      data: null,
      status,
      error: { code, message: 'stale version on internal row' },
    });
    await expect(softDeleteShift({
      shiftId,
      expectedVersion: 4,
      reason: 'Entered twice',
      idempotencyKey: '00000000-0000-0000-0000-000000000901',
    })).rejects.toEqual(expect.objectContaining({
      kind: 'stale-version',
      message: 'This shift was updated elsewhere. It has been refreshed; review it before retrying.',
    }));

    supabase.rpc.mockResolvedValue({
      data: null,
      error: { code: '23514', message: 'a shift with allocated payouts cannot be restored' },
    });
    await expect(restoreShift({
      shiftId,
      expectedVersion: 5,
      reason: 'Restore accidental deletion',
      idempotencyKey: '00000000-0000-0000-0000-000000000902',
    })).rejects.toEqual(expect.objectContaining({
      kind: 'rejected',
      message: 'This revision cannot be completed because due-back payouts are already allocated.',
    }));
  });

  it('rejects malformed revision response containers safely', async () => {
    supabase.rpc.mockResolvedValue({ data: { id: shiftId }, error: null });
    await expect(restoreShift({
      shiftId,
      expectedVersion: 5,
      reason: 'Restore accidental deletion',
      idempotencyKey: '00000000-0000-0000-0000-000000000902',
    })).rejects.toEqual(
      new ShiftQueryError('unknown', 'Unable to confirm that this revision was saved. Please retry.'),
    );
  });
});
