import { beforeEach, describe, expect, it, vi } from 'vitest';

const supabase = vi.hoisted(() => ({ rpc: vi.fn() }));

vi.mock('./client', () => ({ supabase }));

import { SaveShiftError, lookupCompletedShiftSave, saveShift, type SaveShiftCommand, type SavedShift } from './shifts';

const householdId = '00000000-0000-0000-0000-000000000100';
const shiftId = '00000000-0000-0000-0000-000000000200';
const requestId = '00000000-0000-0000-0000-000000000901';
const userId = '00000000-0000-0000-0000-000000000001';

const validCommand: SaveShiftCommand = {
  householdId,
  workDate: '2026-08-06',
  expectedVersion: 0,
  idempotencyKey: requestId,
  segments: [{ startMinute: 17 * 60, endMinute: 21 * 60 + 50, role: 'normal' }],
  dueBackCents: 15144,
  cashCents: 0,
  deductionCents: 0,
  deductionReason: null,
  note: null,
};

const savedShift: SavedShift = {
  id: shiftId,
  householdId,
  workDate: '2026-08-06',
  version: 1,
  status: 'active',
  note: null,
  segments: [{ id: '00000000-0000-0000-0000-000000000201', startMinute: 1020, endMinute: 1310, durationMinutes: 290, role: 'normal', rateCentsPerHour: 1000 }],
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
  updatedAt: '2026-08-06T21:50:00.000Z',
};

describe('saveShift', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    supabase.rpc.mockResolvedValue({ data: savedShift, error: null });
  });

  it('sends a camel-case integer command only to the save_shift RPC', async () => {
    const result = await saveShift({
      ...validCommand,
      deductionCents: 2500,
      deductionReason: '  Uniform replacement  ',
      note: '  Late close  ',
    });

    expect(result).toEqual(savedShift);
    expect(supabase.rpc).toHaveBeenCalledOnce();
    expect(supabase.rpc).toHaveBeenCalledWith('save_shift', {
      p_command: {
        ...validCommand,
        deductionCents: 2500,
        deductionReason: 'Uniform replacement',
        note: 'Late close',
      },
    });
  });

  it('preserves an edit id and its expected version in the RPC command', async () => {
    await saveShift({ ...validCommand, shiftId, expectedVersion: 4 });

    expect(supabase.rpc).toHaveBeenCalledWith('save_shift', {
      p_command: expect.objectContaining({ shiftId, expectedVersion: 4 }),
    });
  });

  it('sends a split shift of two segments', async () => {
    const segments: SaveShiftCommand['segments'] = [
      { startMinute: 8 * 60, endMinute: 9 * 60, role: 'normal' },
      { startMinute: 9 * 60, endMinute: 10 * 60, role: 'supervisor' },
    ];

    await saveShift({ ...validCommand, segments });

    expect(supabase.rpc).toHaveBeenCalledWith('save_shift', {
      p_command: expect.objectContaining({ segments }),
    });
  });

  it('accepts PostgreSQL year 0001 and canonical, unhyphenated, and braced UUIDs without rewriting them', async () => {
    const unhyphenatedHouseholdId = '00000000000000000000000000000100';
    const bracedRequestId = '{00000000-0000-0000-0000-000000000901}';

    await saveShift({
      ...validCommand,
      householdId: unhyphenatedHouseholdId,
      workDate: '0001-01-01',
      idempotencyKey: bracedRequestId,
    });

    expect(supabase.rpc).toHaveBeenCalledWith('save_shift', {
      p_command: expect.objectContaining({
        householdId: unhyphenatedHouseholdId,
        workDate: '0001-01-01',
        idempotencyKey: bracedRequestId,
      }),
    });
  });

  it.each([
    ['a non-integer amount', { dueBackCents: 12.5 }],
    ['an invalid Postgres date', { workDate: '2026-02-30' }],
    ['an invalid full-year leap date', { workDate: '0001-02-29' }],
    ['no segments', { segments: [] }],
    ['more than two segments', {
      segments: [
        { startMinute: 8 * 60, endMinute: 9 * 60, role: 'normal' },
        { startMinute: 9 * 60, endMinute: 10 * 60, role: 'supervisor' },
        { startMinute: 10 * 60, endMinute: 11 * 60, role: 'normal' },
      ],
    }],
    ['equal segment times', { segments: [{ startMinute: 1020, endMinute: 1020, role: 'normal' }] }],
    ['overnight overlap', {
      segments: [
        { startMinute: 20 * 60, endMinute: 2 * 60, role: 'normal' },
        { startMinute: 1 * 60, endMinute: 3 * 60, role: 'supervisor' },
      ],
    }],
    ['a deduction without a reason', { deductionCents: 1, deductionReason: null }],
    ['a reason when no deduction exists', { deductionCents: 0, deductionReason: 'Not applicable' }],
  ])('rejects %s before contacting Supabase', async (_case, overrides) => {
    await expect(saveShift({ ...validCommand, ...overrides } as SaveShiftCommand)).rejects.toMatchObject({
      name: 'SaveShiftError',
      kind: 'invalid-command',
    });

    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('rejects money that is individually safe but unsafe once the shared shift calculation aggregates it', async () => {
    await expect(saveShift({
      ...validCommand,
      dueBackCents: Number.MAX_SAFE_INTEGER,
      cashCents: 1,
    })).rejects.toMatchObject({ name: 'SaveShiftError', kind: 'invalid-command' });

    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('returns a safe definitive error for an RPC rejection', async () => {
    supabase.rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'private database detail' } });

    await expect(saveShift(validCommand)).rejects.toMatchObject({
      name: 'SaveShiftError',
      kind: 'rejected',
      message: 'Unable to save this shift. Review the details and try again.',
    });
  });

  it.each([['40001', 409], ['40001', 500], ['PT409', 409]])('reports a definitive %s response (HTTP %i) as stale-version', async (code, status) => {
    supabase.rpc.mockResolvedValue({ data: null, error: { code }, status });
    await expect(saveShift({ ...validCommand, shiftId, expectedVersion: 1 })).rejects.toMatchObject({ kind: 'stale-version' });
  });

  it('keeps malformed server data from becoming a saved shift', async () => {
    supabase.rpc.mockResolvedValue({ data: { id: shiftId }, error: null });

    await expect(saveShift(validCommand)).rejects.toMatchObject({
      name: 'SaveShiftError',
      kind: 'unknown',
      message: 'Unable to confirm that this shift was saved. Please retry.',
    });
  });

  it('keeps a thrown network error safe and retryable', async () => {
    supabase.rpc.mockRejectedValue(new Error('socket failed with sensitive metadata'));

    await expect(saveShift(validCommand)).rejects.toEqual(
      new SaveShiftError('unknown', 'Unable to confirm that this shift was saved. Please retry.'),
    );
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a primitive', 7],
    ['a missing data and error container', {}],
    ['a container with only data', { data: savedShift }],
    ['a container with only a null error', { error: null }],
    ['a container with a malformed error', { data: null, error: { message: 'opaque failure' } }],
  ])('turns an RPC result of %s into a safe unknown error', async (_case, rpcResult) => {
    supabase.rpc.mockResolvedValue(rpcResult);

    await expect(saveShift(validCommand)).rejects.toEqual(
      new SaveShiftError('unknown', 'Unable to confirm that this shift was saved. Please retry.'),
    );
  });

  it('classifies a well-formed definitive RPC error even when the data field is absent', async () => {
    supabase.rpc.mockResolvedValue({ error: { code: '22023', message: 'private database detail' } });

    await expect(saveShift(validCommand)).rejects.toEqual(
      new SaveShiftError('rejected', 'Unable to save this shift. Review the details and try again.'),
    );
  });

  it('distinguishes PT426 outdated-client rejections from PT409 stale-version conflicts', async () => {
    supabase.rpc.mockResolvedValueOnce({ status: 426, data: null, error: { code: 'PT426', message: 'client build is outdated' } });

    await expect(saveShift({ ...validCommand, clientContractVersion: 2 })).rejects.toEqual(
      new SaveShiftError('outdated-client', 'A newer version of TipLedger is required to save shifts. Reload the app before saving again.'),
    );

    supabase.rpc.mockResolvedValueOnce({ status: 409, data: null, error: { code: 'PT409', message: 'shift version is stale' } });

    await expect(saveShift({ ...validCommand, clientContractVersion: 2 })).rejects.toEqual(
      new SaveShiftError('stale-version', 'This shift was updated elsewhere.'),
    );
  });

  it('reconciles completed legacy saves read-only via structured lookup_completed_shift_save envelope', async () => {
    supabase.rpc.mockResolvedValueOnce({ status: 200, data: { status: 'found', shift: savedShift }, error: null });
    await expect(lookupCompletedShiftSave(validCommand)).resolves.toEqual(savedShift);
    expect(supabase.rpc).toHaveBeenCalledWith('lookup_completed_shift_save', { p_command: validCommand });

    supabase.rpc.mockResolvedValueOnce({ status: 200, data: { status: 'not_found', minClientContractVersion: 2 }, error: null });
    await expect(lookupCompletedShiftSave(validCommand)).resolves.toBeNull();

    // Bodyless 404 (status 204), missing HTTP status, and empty 200 must NEVER be treated as confirmed misses.
    for (const ambiguous of [
      { status: 204, data: null, error: null },
      { status: 200, data: null, error: null },
      { data: { status: 'not_found', minClientContractVersion: 2 }, error: null },
      { status: 200, data: { status: 'not_found', minClientContractVersion: 0 }, error: null },
      { status: 404, data: null, error: { code: 'PGRST202', message: 'Could not find the function public.lookup_completed_shift_save' } },
      { status: 400, data: null, error: { code: '55000', message: 'shift write cutoff is not active; wait for cutover drain before retrying' } },
      { status: 200, data: { status: 'found', shift: { ...savedShift, householdId: '00000000-0000-0000-0000-000000000999' } }, error: null },
    ]) {
      supabase.rpc.mockResolvedValueOnce(ambiguous);
      await expect(lookupCompletedShiftSave(validCommand)).rejects.toEqual(
        new SaveShiftError('unknown', 'Unable to confirm whether this shift was saved. Please retry.'),
      );
    }
  });
});
