import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const supabase = vi.hoisted(() => ({ rpc: vi.fn() }));
const draftState = vi.hoisted(() => ({
  createdKeys: [] as string[],
  nextRevision: 1000,
  revisions: new Map<string, number>(),
  tombstones: new Map<string, number>(),
  pendingLoads: new Map<string, Promise<unknown>>(),
  records: new Map<string, unknown>(),
  baseVersions: new Map<string, number>(),
  unresolvedConflicts: new Set<string>(),
  reviewedVersions: new Map<string, number>(),
  /** Read metadata as the build before the unresolved flag did: `baseVersion` only. */
  previousBuildReader: false,
  acceptedVersions: new Map<string, number>(),
  /** While set, draft writes stay in flight until it resolves. */
  saveGate: undefined as Promise<void> | undefined,
  clearUnavailable: false,
  loadUnavailable: false,
  saveMode: 'saved' as 'saved' | 'unavailable',
}));

vi.mock('../../db/client', () => ({ supabase }));
vi.mock('./useWageRates', () => ({
  useWageRates: () => ({
    isPending: false,
    data: [
      { role: 'normal', rateCentsPerHour: 1000, effectiveFrom: '2000-01-01', effectiveTo: null },
      { role: 'supervisor', rateCentsPerHour: 1200, effectiveFrom: '2000-01-01', effectiveTo: null },
    ],
  }),
}));
vi.mock('./useLastShift', () => ({ useLastShift: () => ({ data: undefined }) }));
vi.mock('../../offline/shiftDraft', () => ({
  clearDraftWithStatus: async (key: string, options?: { expectedRevision?: number; maxAcceptedVersion?: number; rejectUnresolved?: boolean; onPreserved?: () => void; onClearedAt?: (clearedAt: number) => void; shouldProceed?: () => boolean }) => {
    if (draftState.clearUnavailable || (options?.shouldProceed && !options.shouldProceed())) {
      return 'unavailable';
    }
    if (options?.expectedRevision !== undefined) {
      if (!draftState.records.has(key)) {
        if (draftState.saveMode === 'saved') {
          options.onClearedAt?.(draftState.tombstones.get(key) ?? 0);
        }
        return draftState.saveMode;
      }
      if ((draftState.revisions.get(key) ?? 0) !== options.expectedRevision) {
        options.onPreserved?.();
        return 'unavailable';
      }
    }
    if (options?.maxAcceptedVersion !== undefined && (draftState.acceptedVersions.get(key) ?? -1) > options.maxAcceptedVersion) {
      options.onPreserved?.();
      return 'unavailable';
    }
    if (options?.rejectUnresolved && draftState.unresolvedConflicts.has(key)) {
      options.onPreserved?.();
      return 'unavailable';
    }
    const existingRev = draftState.revisions.get(key);
    let clearedAt: number | undefined;
    if (existingRev !== undefined) {
      clearedAt = Math.max(existingRev, (draftState.tombstones.get(key) ?? 0) + 1);
      draftState.tombstones.set(key, clearedAt);
    }
    draftState.records.delete(key);
    draftState.revisions.delete(key);
    draftState.baseVersions.delete(key);
    draftState.unresolvedConflicts.delete(key);
    draftState.reviewedVersions.delete(key);
    if (draftState.saveMode === 'saved' && clearedAt !== undefined) {
      options?.onClearedAt?.(clearedAt);
    }
    return draftState.saveMode;
  },
  createDraftKey: ({ authenticatedUserId, householdId, shiftId, plannedShiftId }: {
    authenticatedUserId: string;
    householdId: string;
    shiftId?: string;
    plannedShiftId?: string;
  }) => {
    const key = `tipledger:${authenticatedUserId}:${householdId}:${shiftId ?? (plannedShiftId ? `planned-${plannedShiftId}` : 'new')}`;
    draftState.createdKeys.push(key);
    return key;
  },
  loadDraft: async (key: string) => draftState.pendingLoads.get(key) ?? draftState.records.get(key),
  inspectDraft: async (key: string) => {
    if (draftState.loadUnavailable) {
      return { status: 'unavailable' as const };
    }
    const pending = draftState.pendingLoads.get(key);
    const draft = pending ? await pending : draftState.records.get(key);
    if (draftState.loadUnavailable) {
      return { status: 'unavailable' as const };
    }
    if (!draft) {
      return { status: 'missing' as const, clearedAt: draftState.tombstones.get(key) ?? 0 };
    }
    const revision = draftState.revisions.get(key) ?? 0;
    const baseVersion = draftState.baseVersions.get(key);
    const unresolved = draftState.unresolvedConflicts.has(key);
    const reviewedVersion = draftState.reviewedVersions.get(key);
    const acceptedVersion = draftState.acceptedVersions.get(key);
    if (draftState.previousBuildReader) {
      return { status: 'found' as const, draft: { draft, revision, baseVersion: unresolved ? undefined : baseVersion, acceptedVersion } };
    }
    return {
      status: 'found' as const,
      draft: {
        draft,
        revision,
        baseVersion,
        unresolvedConflict: unresolved,
        reviewedVersion,
        acceptedVersion,
      },
    };
  },
  loadDraftWithRevision: async (key: string) => {
    const pending = draftState.pendingLoads.get(key);
    const draft = pending ? await pending : draftState.records.get(key);
    if (!draft) {
      return undefined;
    }
    // Capture draft, metadata, and accepted version atomically at read completion (matching single-transaction loadGuarded).
    const revision = draftState.revisions.get(key) ?? 0;
    const baseVersion = draftState.baseVersions.get(key);
    const unresolved = draftState.unresolvedConflicts.has(key);
    const reviewedVersion = draftState.reviewedVersions.get(key);
    const acceptedVersion = draftState.acceptedVersions.get(key);
    if (draftState.previousBuildReader) {
      // Production omits `baseVersion` on unresolved metadata so older readers (including 19d9c91)
      // see `baseVersion: undefined`, never delete it on load/accept, and still force review.
      return { draft, revision, baseVersion: unresolved ? undefined : baseVersion, acceptedVersion };
    }
    return {
      draft,
      revision,
      baseVersion,
      unresolvedConflict: unresolved,
      reviewedVersion,
      acceptedVersion,
    };
  },
  recordAcceptedShiftVersion: async (key: string, version: number, options?: { preserveOtherRevision?: boolean; expectedRevision?: number; shouldProceed?: () => boolean }) => {
    if (options?.shouldProceed && !options.shouldProceed()) {
      return 'unavailable';
    }
    const accepted = Math.max(version, draftState.acceptedVersions.get(key) ?? -1);
    draftState.acceptedVersions.set(key, accepted);
    const draftVersion = draftState.reviewedVersions.get(key) ?? draftState.baseVersions.get(key);
    if (draftVersion !== undefined && draftVersion < accepted && !draftState.unresolvedConflicts.has(key)) {
      if (options?.preserveOtherRevision && draftState.revisions.get(key) !== options.expectedRevision) {
        draftState.unresolvedConflicts.add(key);
        return 'saved';
      }
      draftState.records.delete(key);
      draftState.revisions.delete(key);
      draftState.baseVersions.delete(key);
    }
    return 'saved';
  },
  saveDraftWithStatus: async (key: string, draft: unknown, options?: { baseVersion?: number; unresolvedConflict?: boolean; reviewedVersion?: number; expectedRevision?: number | null; expectedClearedAt?: number; onSavedRevision?: (revision: number) => void; shouldProceed?: () => boolean }) => {
    if (options?.shouldProceed && !options.shouldProceed()) {
      return 'unavailable';
    }
    if (draftState.saveGate) await draftState.saveGate;
    if (options?.baseVersion !== undefined && (options.reviewedVersion ?? options.baseVersion) < (draftState.acceptedVersions.get(key) ?? -1)) {
      return 'unavailable';
    }
    if (options?.expectedRevision !== undefined) {
      if (options.expectedRevision === null) {
        if (draftState.records.has(key)) {
          return 'unavailable';
        }
        if (options.expectedClearedAt !== undefined && (draftState.tombstones.get(key) ?? 0) !== options.expectedClearedAt) {
          return 'unavailable';
        }
      } else if (!draftState.records.has(key) || draftState.revisions.get(key) !== options.expectedRevision) {
        return 'unavailable';
      }
    }
    if (draftState.saveMode === 'saved') {
      const revision = (draftState.nextRevision += 1);
      draftState.records.set(key, draft);
      draftState.revisions.set(key, revision);
      if (options?.baseVersion === undefined) {
        draftState.baseVersions.delete(key);
      } else {
        draftState.baseVersions.set(key, options.baseVersion);
      }
      if (options?.baseVersion !== undefined && options.unresolvedConflict) draftState.unresolvedConflicts.add(key);
      else draftState.unresolvedConflicts.delete(key);
      if (options?.baseVersion !== undefined && options.unresolvedConflict && options.reviewedVersion !== undefined) draftState.reviewedVersions.set(key, options.reviewedVersion);
      else draftState.reviewedVersions.delete(key);
      options?.onSavedRevision?.(revision);
    }
    return draftState.saveMode;
  },
}));

import { act } from '@testing-library/react';
import { recordAuthSession } from '../../auth/sessionGeneration';
import { ShiftForm } from './ShiftForm';
import type { SavedShift } from '../../db/shifts';

const authenticatedUserId = '00000000-0000-0000-0000-000000000001';
const householdId = '00000000-0000-0000-0000-000000000100';
const draftKey = `tipledger:${authenticatedUserId}:${householdId}:new`;
const secondHouseholdId = '00000000-0000-0000-0000-000000000101';
const secondShiftId = '00000000-0000-0000-0000-000000000210';

function savedShift(overrides: Partial<SavedShift> = {}): SavedShift {
  return {
    id: '00000000-0000-0000-0000-000000000200',
    householdId,
    workDate: '2026-08-08',
    version: 1,
    status: 'active',
    note: null,
    segments: [{ id: '00000000-0000-0000-0000-000000000201', startMinute: 1020, endMinute: 1310, durationMinutes: 290, role: 'normal', rateCentsPerHour: 1000 }],
    dueBackCents: 100,
    cashCents: 0,
    deductionCents: 0,
    deductionReason: null,
    durationMinutes: 290,
    grossWageCents: 4833,
    netWageCents: 4833,
    totalTipCents: 100,
    grossEarningsCents: 4933,
    netRecordedEarningsCents: 4933,
    createdBy: authenticatedUserId,
    createdAt: '2026-08-08T21:50:00.000Z',
    updatedAt: '2026-08-08T21:50:00.000Z',
    ...overrides,
  };
}

function enterValidShift() {
  fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '17:00' } });
  fireEvent.change(screen.getByLabelText('End time'), { target: { value: '21:50' } });
}

function renderForm(overrides: Partial<ComponentProps<typeof ShiftForm>> = {}) {
  return render(
    <ShiftForm
      authenticatedUserId={authenticatedUserId}
      householdId={householdId}
      onSaved={vi.fn()}
      {...overrides}
    />,
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('ShiftForm offline drafts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    const localMap = new Map<string, string>();
    const memoryLocalStorage: Storage = {
      get length() { return localMap.size; },
      clear: () => { localMap.clear(); },
      getItem: (key: string) => localMap.get(key) ?? null,
      key: (index: number) => [...localMap.keys()][index] ?? null,
      removeItem: (key: string) => { localMap.delete(key); },
      setItem: (key: string, value: string) => { localMap.set(key, String(value)); },
    };
    vi.stubGlobal('localStorage', memoryLocalStorage);
    Object.defineProperty(window, 'localStorage', { configurable: true, value: memoryLocalStorage });
    draftState.createdKeys.length = 0;
    draftState.nextRevision = 1000;
    draftState.revisions.clear();
    draftState.tombstones.clear();
    draftState.pendingLoads.clear();
    draftState.records.clear();
    draftState.baseVersions.clear();
    draftState.unresolvedConflicts.clear();
    draftState.reviewedVersions.clear();
    draftState.previousBuildReader = false;
    draftState.acceptedVersions.clear();
    draftState.saveGate = undefined;
    draftState.clearUnavailable = false;
    draftState.loadUnavailable = false;
    draftState.saveMode = 'saved';
    supabase.rpc.mockResolvedValue({ data: savedShift(), error: null });
  });

  it('retries the exact shift command after an unconfirmed save and reopening', async () => {
    recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: '' }, status: 0 });
    const firstForm = renderForm();
    enterValidShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '24.50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByRole('button', { name: 'Retry shift save' });
    const firstCommand = supabase.rpc.mock.calls[0][1].p_command;
    expect(firstCommand.idempotencyKey).toEqual(expect.any(String));
    firstForm.unmount();

    renderForm();
    expect(screen.getByLabelText('Due-back tips')).toHaveValue('24.50');
    expect(screen.getByLabelText('Due-back tips')).toBeDisabled();
    expect(supabase.rpc).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
    await waitFor(() => expect(supabase.rpc).toHaveBeenCalledTimes(2));
    expect(supabase.rpc.mock.calls[1][1].p_command).toEqual(firstCommand);
    await screen.findByText('Shift saved');
    recordAuthSession('SIGNED_OUT', null);
  });

  it('recovers a planned shift from Add shift even before its IndexedDB draft finishes loading', async () => {
    recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
    const plannedShiftId = '00000000-0000-0000-0000-000000000301';
    const plannedKey = `tipledger:${authenticatedUserId}:${householdId}:planned-${plannedShiftId}`;
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: '' }, status: 0 });
    const first = renderForm({ prefill: { plannedShiftId, workDate: '2026-08-08', start: '17:00', end: '21:50' } });
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '24.50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByRole('button', { name: 'Retry shift save' });
    first.unmount();
    const draft = draftState.records.get(plannedKey);
    const load = deferred<unknown>();
    draftState.pendingLoads.set(plannedKey, load.promise);

    const second = renderForm();
    expect(screen.getByLabelText('Due-back tips')).toHaveValue('24.50');
    fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
    await waitFor(() => expect(supabase.rpc).toHaveBeenCalledTimes(2));
    expect(supabase.rpc.mock.calls[1][1].p_command).toEqual(supabase.rpc.mock.calls[0][1].p_command);
    await act(async () => load.resolve(draft));
    await screen.findByText('Shift saved');
    expect(draftState.records.has(plannedKey)).toBe(false);
    second.unmount();

    renderForm();
    expect(screen.getByLabelText('Due-back tips')).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Retry shift save' })).not.toBeInTheDocument();
    recordAuthSession('SIGNED_OUT', null);
  });

  it('restores a fast-entry change after closing before debounce', async () => {
    const firstForm = renderForm();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '24.50' } });
    expect(draftState.records.has(draftKey)).toBe(false);
    firstForm.unmount();

    renderForm();
    await waitFor(() => expect(screen.getByLabelText('Due-back tips')).toHaveValue('24.50'));
  });

  it('retries a generic pending save from a same-date planned shift only', async () => {
    recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: '' }, status: 0 });
    const generic = renderForm();
    enterValidShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '24.50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByRole('button', { name: 'Retry shift save' });
    const pending = supabase.rpc.mock.calls[0][1].p_command;
    generic.unmount();

    const prefill = { plannedShiftId: '00000000-0000-0000-0000-000000000301', workDate: pending.workDate, start: '18:00', end: '22:00' };
    const other = renderForm({ prefill: { ...prefill, workDate: pending.workDate === '2026-08-08' ? '2026-08-09' : '2026-08-08' } });
    expect(screen.getByLabelText('Start time')).toHaveValue('18:00');
    expect(screen.queryByRole('button', { name: 'Retry shift save' })).not.toBeInTheDocument();
    other.unmount();

    renderForm({ prefill });
    expect(screen.getByLabelText('Start time')).toHaveValue('17:00');
    expect(screen.getByLabelText('Due-back tips')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
    await screen.findByText('Shift saved');
    expect(supabase.rpc.mock.calls[1][1].p_command).toEqual(pending);
    expect(draftState.records.has(draftKey)).toBe(false);
    recordAuthSession('SIGNED_OUT', null);
  });

  it('opens another planned shift without retrying the first planned shift', async () => {
    recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
    const prefill = { plannedShiftId: '00000000-0000-0000-0000-000000000301', workDate: '2026-08-08', start: '17:00', end: '21:50' };
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: '' }, status: 0 });
    const first = renderForm({ prefill });
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '24.50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByRole('button', { name: 'Retry shift save' });
    const pending = supabase.rpc.mock.calls[0][1].p_command;
    first.unmount();

    const sameDate = renderForm({ prefill: { ...prefill, plannedShiftId: '00000000-0000-0000-0000-000000000303' } });
    expect(screen.queryByRole('button', { name: 'Retry shift save' })).not.toBeInTheDocument();
    sameDate.unmount();

    const other = renderForm({ prefill: { ...prefill, plannedShiftId: '00000000-0000-0000-0000-000000000302', workDate: '2026-08-09', start: '18:00' } });
    expect(screen.getByLabelText('Start time')).toHaveValue('18:00');
    expect(screen.getByLabelText('Due-back tips')).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Retry shift save' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByText('Shift saved');
    expect(supabase.rpc.mock.calls[1][1].p_command).toMatchObject({ workDate: '2026-08-09' });
    expect(supabase.rpc.mock.calls[1][1].p_command.idempotencyKey).not.toBe(pending.idempotencyKey);
    other.unmount();

    renderForm({ prefill });
    fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
    await screen.findByText('Shift saved');
    expect(supabase.rpc.mock.calls[2][1].p_command).toEqual(pending);
    recordAuthSession('SIGNED_OUT', null);
  });

  it.each([
    ['start-only plan', '17:00', '22:00', '17:00', ''],
    ['pre-06:00 plan and overnight save', '22:00', '02:00', '01:00', '03:00'],
    ['overnight plan and pre-06:00 save', '01:00', '03:00', '22:00', '02:00'],
  ])('recovers the exact generic pending save for a %s', async (_label, savedStart, savedEnd, start, end) => {
    recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: '' }, status: 0 });
    const generic = renderForm();
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: savedStart } });
    fireEvent.change(screen.getByLabelText('End time'), { target: { value: savedEnd } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByRole('button', { name: 'Retry shift save' });
    const pending = supabase.rpc.mock.calls[0][1].p_command;
    generic.unmount();

    renderForm({ prefill: { plannedShiftId: '00000000-0000-0000-0000-000000000301', workDate: pending.workDate, start, end } });
    expect(screen.getByLabelText('Start time')).toHaveValue(savedStart);
    expect(supabase.rpc).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
    await screen.findByText('Shift saved');
    expect(supabase.rpc.mock.calls[1][1].p_command).toEqual(pending);
    recordAuthSession('SIGNED_OUT', null);
  });

  it('does not retry a generic lunch save when opening a planned dinner on the same date', async () => {
    recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: '' }, status: 0 });
    const generic = renderForm();
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '11:00' } });
    fireEvent.change(screen.getByLabelText('End time'), { target: { value: '14:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByRole('button', { name: 'Retry shift save' });
    const pending = supabase.rpc.mock.calls[0][1].p_command;
    generic.unmount();

    renderForm({ prefill: { plannedShiftId: '00000000-0000-0000-0000-000000000301', workDate: pending.workDate, start: '17:00', end: '22:00' } });
    expect(screen.getByLabelText('Start time')).toHaveValue('17:00');
    expect(screen.queryByRole('button', { name: 'Retry shift save' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByText('Shift saved');
    expect(supabase.rpc.mock.calls[1][1].p_command).toMatchObject({
      workDate: pending.workDate,
      segments: [expect.objectContaining({ startMinute: 1020, endMinute: 1320 })],
    });
    expect(supabase.rpc.mock.calls[1][1].p_command.idempotencyKey).not.toBe(pending.idempotencyKey);
    recordAuthSession('SIGNED_OUT', null);
  });

  it('keeps the exact retry if the browser cannot remove the draft after confirming the save', async () => {
    recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
    draftState.clearUnavailable = true;
    const first = renderForm();
    enterValidShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '24.50' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByText('Shift saved');
    expect(draftState.records.has(draftKey)).toBe(true);
    first.unmount();

    draftState.clearUnavailable = false;
    renderForm();
    fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
    await screen.findByText('Shift saved');
    expect(supabase.rpc.mock.calls[1][1].p_command).toEqual(supabase.rpc.mock.calls[0][1].p_command);
    expect(draftState.records.has(draftKey)).toBe(false);
    recordAuthSession('SIGNED_OUT', null);
  });

  it('blocks a reopened edit until the remaining saved-field conflict is resolved', async () => {
    recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
    const original = savedShift({ version: 4, note: 'Original note' });
    const refreshed = savedShift({ version: 5, cashCents: 300, note: 'Saved note' });
    const latest = { ...refreshed, version: 6, cashCents: 450 };
    const onReloadShift = vi.fn().mockResolvedValue(refreshed);
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409' }, status: 409 });
    const first = renderForm({ initialShift: original, onReloadShift });
    fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '5.00' } });
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Local note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByText('Cash tips conflict');
    expect(screen.getByText('Note conflict')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Use saved value for Cash tips' }));
    expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
    first.unmount();

    const editKey = `tipledger:${authenticatedUserId}:${householdId}:${original.id}`;
    const load = deferred<unknown>();
    draftState.pendingLoads.set(editKey, load.promise);
    onReloadShift.mockResolvedValue(latest);
    supabase.rpc.mockImplementation(async (_name, { p_command }) => (
      p_command.expectedVersion === latest.version
        ? { data: { ...latest, version: 7, note: p_command.note }, error: null }
        : { data: null, error: { code: 'PT409' }, status: 409 }
    ));
    const reopened = renderForm({ initialShift: latest, onReloadShift });
    expect(screen.getByRole('alert')).toHaveTextContent('Review saved version 6');
    expect(screen.queryByText('Cash tips conflict')).not.toBeInTheDocument();
    expect(screen.getByText('Note conflict')).toBeVisible();
    expect(screen.getByLabelText('Cash tips')).toHaveValue('4.50');
    expect(screen.getByLabelText('Note')).toHaveValue('Local note');
    const submit = screen.getByRole('button', { name: 'Save shift' });
    expect(submit).toBeDisabled();
    fireEvent.submit(submit.closest('form')!);
    expect(supabase.rpc).toHaveBeenCalledOnce();

    await act(async () => load.resolve(draftState.records.get(editKey)));
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep my edit for Note' }));
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await screen.findByText('Shift saved');
    expect(supabase.rpc.mock.calls[1][1].p_command).toMatchObject({ expectedVersion: latest.version, note: 'Local note', cashCents: 450 });
    reopened.unmount();

    renderForm({ initialShift: { ...latest, version: 7 }, onReloadShift });
    expect(screen.queryByText(/Review saved version/)).not.toBeInTheDocument();
    recordAuthSession('SIGNED_OUT', null);
  });

  it.each([
    ['Keep my edit for Note', 'Newer tab note'],
    ['Use saved value for Note', 'Saved note'],
  ])('reviews another tab’s newer draft instead of a reopened older review: %s', async (choice, note) => {
    recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
    const original = savedShift({ version: 4, note: 'Original note' });
    const refreshed = savedShift({ version: 5, note: 'Saved note' });
    const onReloadShift = vi.fn().mockResolvedValue(refreshed);
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409' }, status: 409 });
    const first = renderForm({ initialShift: original, onReloadShift });
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Local note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByText('Note conflict');
    first.unmount();

    const editKey = `tipledger:${authenticatedUserId}:${householdId}:${original.id}`;
    const newerDraft = { ...(draftState.records.get(editKey) as object), note: 'Newer tab note' };
    const newerRevision = ++draftState.nextRevision;
    draftState.records.set(editKey, newerDraft);
    draftState.revisions.set(editKey, newerRevision);

    await act(async () => { renderForm({ initialShift: refreshed, onReloadShift }); });
    expect(screen.getByLabelText('Note')).toHaveValue('Newer tab note');
    expect(screen.getByText('Note conflict')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
    expect(draftState.records.get(editKey)).toEqual(newerDraft);
    expect(draftState.revisions.get(editKey)).toBe(newerRevision);
    const stored = JSON.parse(window.sessionStorage.getItem('tipledger.shift-edit-review.v1')!).reviews[editKey];
    expect(stored).toMatchObject({ values: { note: 'Newer tab note' }, draftRevision: newerRevision });

    supabase.rpc.mockResolvedValueOnce({ data: { ...refreshed, version: 6, note }, error: null });
    fireEvent.click(screen.getByRole('button', { name: choice }));
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByText('Shift saved');
    expect(supabase.rpc.mock.calls[1][1].p_command).toMatchObject({ expectedVersion: 5, note });
    recordAuthSession('SIGNED_OUT', null);
  });

  it('keeps Keep mine when another tab’s newer draft finishes loading after the choice', async () => {
    recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
    const original = savedShift({ version: 4, cashCents: 2000 });
    const refreshed = savedShift({ version: 5, cashCents: 3000 });
    const onReloadShift = vi.fn().mockResolvedValue(refreshed);
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409' }, status: 409 });
    const first = renderForm({ initialShift: original, onReloadShift });
    fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '50.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByText('Cash tips conflict');
    first.unmount();

    const editKey = `tipledger:${authenticatedUserId}:${householdId}:${original.id}`;
    const load = deferred<unknown>();
    draftState.pendingLoads.set(editKey, load.promise);
    renderForm({ initialShift: refreshed, onReloadShift });
    expect(screen.getByText('Cash tips conflict')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Keep my edit for Cash tips' }));
    expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');

    draftState.revisions.set(editKey, ++draftState.nextRevision);
    await act(async () => { load.resolve({ ...(draftState.records.get(editKey) as object), cash: '45.00' }); });
    await act(async () => { await Promise.resolve(); });

    expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');
    expect(screen.queryByText('Cash tips conflict')).not.toBeInTheDocument();
    recordAuthSession('SIGNED_OUT', null);
  });

  it.each([
    ['finds a newer version', true],
    ['fails', false],
  ])('keeps a worked review over another tab’s newer draft after a stale save whose refresh %s', async (_outcome, refreshSucceeds) => {
    recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
    const original = savedShift({ version: 4, cashCents: 2000 });
    const refreshed = savedShift({ version: 5, cashCents: 3000 });
    const latest = savedShift({ version: 6, cashCents: 3500 });
    const onReloadShift = vi.fn().mockResolvedValue(refreshed);
    supabase.rpc.mockResolvedValue({ data: null, error: { code: 'PT409' }, status: 409 });
    const first = renderForm({ initialShift: original, onReloadShift });
    fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '50.00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByText('Cash tips conflict');
    fireEvent.click(screen.getByRole('button', { name: 'Keep my edit for Cash tips' }));
    first.unmount();

    const editKey = `tipledger:${authenticatedUserId}:${householdId}:${original.id}`;
    const stored = () => JSON.parse(window.sessionStorage.getItem('tipledger.shift-edit-review.v1')!).reviews[editKey];
    const newerDraft = { ...(draftState.records.get(editKey) as object), cash: '45.00' };
    draftState.records.set(editKey, newerDraft);
    draftState.revisions.set(editKey, ++draftState.nextRevision);

    let second!: ReturnType<typeof renderForm>;
    await act(async () => { second = renderForm({ initialShift: refreshed, onReloadShift }); });
    expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');
    if (refreshSucceeds) onReloadShift.mockResolvedValue(latest);
    else onReloadShift.mockRejectedValue(new Error('offline'));
    const reloads = onReloadShift.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await waitFor(() => expect(onReloadShift.mock.calls.length).toBeGreaterThan(reloads));
    await waitFor(() => expect(stored()).toMatchObject({ rejectedVersion: 5, values: { cash: '50.00' }, editedInSession: true }));
    second.unmount();

    await act(async () => { renderForm({ initialShift: refreshSucceeds ? latest : refreshed, onReloadShift }); });
    expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');
    expect(draftState.records.get(editKey)).toEqual(newerDraft);
    recordAuthSession('SIGNED_OUT', null);
  });

  it('autosaves edits again after another tab’s newer draft replaced a reopened review', async () => {
    recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
    const original = savedShift({ version: 4, note: 'Original note' });
    const refreshed = savedShift({ version: 5, note: 'Saved note' });
    const onReloadShift = vi.fn().mockResolvedValue(refreshed);
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409' }, status: 409 });
    const first = renderForm({ initialShift: original, onReloadShift });
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Local note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByText('Note conflict');
    first.unmount();

    const editKey = `tipledger:${authenticatedUserId}:${householdId}:${original.id}`;
    const newerRevision = ++draftState.nextRevision;
    draftState.records.set(editKey, { ...(draftState.records.get(editKey) as object), note: 'Newer tab note' });
    draftState.revisions.set(editKey, newerRevision);

    await act(async () => { renderForm({ initialShift: refreshed, onReloadShift }); });
    expect(screen.getByLabelText('Note')).toHaveValue('Newer tab note');
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Typed after reopening' } });
    await waitFor(() => expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ note: 'Typed after reopening' })));
    expect(draftState.revisions.get(editKey)).toBeGreaterThan(newerRevision);

    fireEvent.click(screen.getByRole('button', { name: 'Use saved value for Note' }));
    await waitFor(() => expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ note: 'Saved note' })));
    recordAuthSession('SIGNED_OUT', null);
  });

  it('autosaves edits again after another tab’s newer matching draft cleared a reopened review', async () => {
    recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
    const original = savedShift({ version: 4, note: 'Original note' });
    const refreshed = savedShift({ version: 5, note: 'Saved note' });
    const onReloadShift = vi.fn().mockResolvedValue(refreshed);
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409' }, status: 409 });
    const first = renderForm({ initialShift: original, onReloadShift });
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Local note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByText('Note conflict');
    first.unmount();

    const editKey = `tipledger:${authenticatedUserId}:${householdId}:${original.id}`;
    draftState.records.set(editKey, { ...(draftState.records.get(editKey) as object), note: 'Saved note' });
    draftState.revisions.set(editKey, ++draftState.nextRevision);

    await act(async () => { renderForm({ initialShift: refreshed, onReloadShift }); });
    expect(screen.queryByText('Note conflict')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Note')).toHaveValue('Saved note');
    await waitFor(() => expect(draftState.records.has(editKey)).toBe(false));

    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Typed after reopening' } });
    await waitFor(() => expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ note: 'Typed after reopening' })));
    recordAuthSession('SIGNED_OUT', null);
  });

  it.each([
    ['typed in', (): void => { fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Typed in review' } }); }, 'Typed in review', true],
    ['resolved with Keep mine', (): void => { fireEvent.click(screen.getByRole('button', { name: 'Keep my edit for Note' })); }, 'Local note', false],
  ])('keeps a reopened review the user %s over another tab’s newer draft', async (_how, work, note, stillConflicting) => {
    recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
    const original = savedShift({ version: 4, note: 'Original note' });
    const refreshed = savedShift({ version: 5, note: 'Saved note' });
    const onReloadShift = vi.fn().mockResolvedValue(refreshed);
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409' }, status: 409 });
    const first = renderForm({ initialShift: original, onReloadShift });
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Local note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByText('Note conflict');
    work();
    await waitFor(() => expect(draftState.records.get(`tipledger:${authenticatedUserId}:${householdId}:${original.id}`)).toEqual(expect.objectContaining({ note })));
    first.unmount();

    const editKey = `tipledger:${authenticatedUserId}:${householdId}:${original.id}`;
    const stored = () => JSON.parse(window.sessionStorage.getItem('tipledger.shift-edit-review.v1')!).reviews[editKey];
    expect(stored()).toMatchObject({ editedInSession: true });
    const newerDraft = { ...(draftState.records.get(editKey) as object), note: 'Newer tab note' };
    const newerRevision = ++draftState.nextRevision;
    draftState.records.set(editKey, newerDraft);
    draftState.revisions.set(editKey, newerRevision);

    await act(async () => { renderForm({ initialShift: refreshed, onReloadShift }); });
    expect(screen.getByLabelText('Note')).toHaveValue(note);
    expect(screen.queryByText('Note conflict') !== null).toBe(stillConflicting);
    expect(stored()).toMatchObject({ values: { note }, editedInSession: true });
    expect(draftState.records.get(editKey)).toEqual(newerDraft);
    expect(draftState.revisions.get(editKey)).toBe(newerRevision);
    recordAuthSession('SIGNED_OUT', null);
  });

  it('clears the rejected draft when a reopened review is saved with the saved value', async () => {
    recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
    const original = savedShift({ version: 4, note: 'Original note' });
    const refreshed = savedShift({ version: 5, note: 'Saved note' });
    const onReloadShift = vi.fn().mockResolvedValue(refreshed);
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409' }, status: 409 });
    const first = renderForm({ initialShift: original, onReloadShift });
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Local note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByText('Note conflict');
    first.unmount();

    const editKey = `tipledger:${authenticatedUserId}:${householdId}:${original.id}`;
    expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ note: 'Local note' }));

    const saved = { ...refreshed, version: 6 };
    supabase.rpc.mockResolvedValueOnce({ data: saved, error: null });
    let reopened!: ReturnType<typeof renderForm>;
    await act(async () => { reopened = renderForm({ initialShift: refreshed, onReloadShift }); });
    fireEvent.click(screen.getByRole('button', { name: 'Use saved value for Note' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByText('Shift saved');
    expect(supabase.rpc.mock.calls[1][1].p_command).toMatchObject({ expectedVersion: 5, note: 'Saved note' });
    expect(draftState.records.has(editKey)).toBe(false);
    reopened.unmount();

    await act(async () => { renderForm({ initialShift: saved, onReloadShift }); });
    expect(screen.queryByText(/Review saved version/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Note')).toHaveValue('Saved note');
    recordAuthSession('SIGNED_OUT', null);
  });

  it('flushes fast entry immediately when the page becomes hidden', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      renderForm();
      fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '24.50' } });
      expect(draftState.records.has(draftKey)).toBe(false);
      fireEvent(document, new Event('visibilitychange'));
      expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '24.50' }));
    } finally {
      visibility.mockRestore();
    }
  });

  it('restores an unsaved form after a reload and marks it as not yet saved', async () => {
    draftState.records.set(draftKey, {
      workDate: '2026-08-07',
      segments: [{ start: '17:00', end: '21:50', role: 'supervisor' }],
      dueBack: '151.44',
      cash: '20.00',
      deduction: '',
      deductionReason: '',
      note: 'Local only',
    });

    renderForm();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Open work date calendar' })).toHaveTextContent('August 7, 2026'));
    expect(screen.getByLabelText('Due-back tips')).toHaveValue('151.44');
    expect(screen.getByLabelText('Note')).toHaveValue('Local only');
    expect(screen.getByRole('status')).toHaveTextContent('Not yet saved');
  });

  it('clears the local draft only after the server returns an authoritative saved shift', async () => {
    const user = userEvent.setup();
    renderForm();
    enterValidShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '12.50' } });

    await waitFor(() => expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '12.50' })));
    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Shift saved');
    expect(draftState.records.has(draftKey)).toBe(false);
  });

  it('retains a local draft when the save result is unknown and never claims that the shift was saved', async () => {
    const user = userEvent.setup();
    supabase.rpc.mockRejectedValueOnce(new Error('offline'));
    renderForm();
    enterValidShift();
    fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '2.00' } });

    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to confirm that this shift was saved. Please retry.');
    await waitFor(() => expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ cash: '2.00' })));
    expect(screen.queryByText('Shift saved')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Not yet saved');
  });

  it('retains a local draft when the server definitively rejects the save', async () => {
    const user = userEvent.setup();
    supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: '22023', message: 'invalid command' } });
    renderForm();
    enterValidShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '3.00' } });

    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to save this shift. Review the details and try again.');
    await waitFor(() => expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '3.00' })));
    expect(screen.queryByText('Shift saved')).not.toBeInTheDocument();
  });

  it('keeps the form usable and truthful when this browser cannot store drafts or run a service worker', async () => {
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: undefined });
    draftState.saveMode = 'unavailable';
    renderForm();
    enterValidShift();

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('cannot keep a local draft'));
    expect(screen.getByRole('status')).toHaveTextContent('Not yet saved');
    expect(screen.getByRole('button', { name: 'Save shift' })).toBeEnabled();
  });

  it('resets to B when B has no draft, keeps A under A identity, and submits only B', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    const bKey = `tipledger:${authenticatedUserId}:${secondHouseholdId}:new`;
    const { rerender } = renderForm({ onSaved });
    enterValidShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '12.50' } });

    await waitFor(() => expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '12.50' })));
    rerender(
      <ShiftForm
        authenticatedUserId={authenticatedUserId}
        householdId={secondHouseholdId}
        onSaved={onSaved}
      />,
    );

    await waitFor(() => expect(draftState.createdKeys).toContain(bKey));
    expect(screen.getByLabelText('Due-back tips')).toHaveValue('');
    expect(screen.getByLabelText('Start time')).toHaveValue('');
    expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '12.50' }));
    expect(draftState.records.has(bKey)).toBe(false);

    enterValidShift();
    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    await waitFor(() => expect(supabase.rpc).toHaveBeenCalledWith('save_shift', {
      p_command: expect.objectContaining({ householdId: secondHouseholdId }),
    }));
    expect(supabase.rpc.mock.calls[0][1].p_command).not.toHaveProperty('shiftId');
  });

  it('restores only B draft and ignores an A restore that resolves after the identity changes', async () => {
    const aLoad = deferred<unknown>();
    const bLoad = deferred<unknown>();
    const bKey = `tipledger:${authenticatedUserId}:${secondHouseholdId}:${secondShiftId}`;
    draftState.pendingLoads.set(draftKey, aLoad.promise);
    draftState.pendingLoads.set(bKey, bLoad.promise);
    const initialB = savedShift({
      id: secondShiftId,
      householdId: secondHouseholdId,
      workDate: '2026-08-07',
      dueBackCents: 500,
    });
    const { rerender } = renderForm();

    rerender(
      <ShiftForm
        authenticatedUserId={authenticatedUserId}
        householdId={secondHouseholdId}
        initialShift={initialB}
        onSaved={vi.fn()}
      />,
    );
    bLoad.resolve({
      workDate: '2026-08-07',
      segments: [{ start: '17:00', end: '21:50', role: 'supervisor' }],
      dueBack: '22.22',
      cash: '',
      deduction: '',
      deductionReason: '',
      note: 'B only',
    });

    await waitFor(() => expect(screen.getByLabelText('Due-back tips')).toHaveValue('22.22'));
    aLoad.resolve({
      workDate: '2026-08-08',
      segments: [{ start: '17:00', end: '21:50', role: 'normal' }],
      dueBack: '11.11',
      cash: '',
      deduction: '',
      deductionReason: '',
      note: 'A stale draft',
    });

    await Promise.resolve();
    expect(screen.getByLabelText('Due-back tips')).toHaveValue('22.22');
    expect(screen.getByLabelText('Note')).toHaveValue('B only');
    expect(draftState.createdKeys).toContain(bKey);
  });

  describe('for a planned shift from 7shifts', () => {
    const prefill = { plannedShiftId: '00000000-0000-0000-0000-000000000601', workDate: '2026-08-09', start: '16:30', end: '23:00' };
    const plannedKey = `tipledger:${authenticatedUserId}:${householdId}:planned-${prefill.plannedShiftId}`;
    const fastEntryDraft = {
      workDate: '2026-08-07',
      segments: [{ start: '17:00', end: '21:50', role: 'normal' as const }],
      dueBack: '151.44',
      cash: '',
      deduction: '',
      deductionReason: '',
      note: '',
    };

    it('keeps its own draft and leaves Add shift’s draft alone', async () => {
      draftState.records.set(draftKey, fastEntryDraft);
      renderForm({ prefill });

      await waitFor(() => expect(draftState.createdKeys).toContain(plannedKey));
      expect(screen.getByRole('button', { name: 'Open work date calendar' })).toHaveTextContent('August 9, 2026');
      expect(screen.getByLabelText('Due-back tips')).toHaveValue('');

      fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '12.50' } });

      await waitFor(() => expect(draftState.records.get(plannedKey)).toEqual(expect.objectContaining({
        workDate: prefill.workDate,
        dueBack: '12.50',
      })));
      expect(draftState.records.get(draftKey)).toEqual(fastEntryDraft);
    });

    it('resumes its own draft when the planned shift is opened again', async () => {
      draftState.records.set(plannedKey, {
        ...fastEntryDraft,
        workDate: prefill.workDate,
        segments: [{ start: prefill.start, end: '22:15', role: 'normal' }],
      });
      renderForm({ prefill });

      await waitFor(() => expect(screen.getByLabelText('Due-back tips')).toHaveValue('151.44'));
      expect(screen.getByLabelText('End time')).toHaveValue('22:15');
      expect(screen.getByRole('status')).toHaveTextContent('Not yet saved');
    });

    it('clears only its own draft after saving', async () => {
      const user = userEvent.setup();
      const onSaved = vi.fn();
      draftState.records.set(draftKey, fastEntryDraft);
      draftState.records.set(plannedKey, { ...fastEntryDraft, workDate: prefill.workDate, segments: [{ start: prefill.start, end: prefill.end, role: 'normal' }] });
      renderForm({ prefill, onSaved });

      await waitFor(() => expect(screen.getByLabelText('Due-back tips')).toHaveValue('151.44'));
      await user.click(screen.getByRole('button', { name: 'Save shift' }));

      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(draftState.records.has(plannedKey)).toBe(false);
      expect(draftState.records.get(draftKey)).toEqual(fastEntryDraft);
    });
  });

  it('does not erase the next session’s same-key draft when an old save resolves after sign-out and same-user sign-in', async () => {
    const user = userEvent.setup();
    recordAuthSession('SIGNED_IN', authenticatedUserId);
    const oldSave = deferred<{ data: SavedShift; error: null }>();
    supabase.rpc.mockReturnValueOnce(oldSave.promise);
    const oldOnSaved = vi.fn();

    const firstSession = renderForm({ onSaved: oldOnSaved });
    enterValidShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '12.50' } });
    await waitFor(() => expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '12.50' })));

    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    // Sign out unmounts the old form and clears drafts, then the same user signs back in and writes a new draft.
    firstSession.unmount();
    recordAuthSession('SIGNED_OUT', null);
    draftState.records.clear();
    recordAuthSession('SIGNED_IN', authenticatedUserId);

    renderForm();
    enterValidShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '99.00' } });
    await waitFor(() => expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '99.00' })));

    // The stale save from the earlier auth generation now resolves.
    await act(async () => {
      oldSave.resolve({ data: savedShift(), error: null });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(oldOnSaved).not.toHaveBeenCalled();
    expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '99.00' }));
  });

  it('does not erase a same-key draft if the auth generation changes while the form is still mounted', async () => {
    const user = userEvent.setup();
    recordAuthSession('SIGNED_IN', authenticatedUserId);
    const pendingSave = deferred<{ data: SavedShift; error: null }>();
    supabase.rpc.mockReturnValueOnce(pendingSave.promise);
    const onSaved = vi.fn();

    renderForm({ onSaved });
    enterValidShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '15.00' } });
    await waitFor(() => expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '15.00' })));

    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    recordAuthSession('SIGNED_OUT', null);
    recordAuthSession('SIGNED_IN', authenticatedUserId);
    draftState.records.set(draftKey, {
      workDate: '2026-08-08',
      segments: [{ start: '17:00', end: '21:50', role: 'normal' }],
      dueBack: '77.00',
      cash: '',
      deduction: '',
      deductionReason: '',
      note: 'Next session draft',
    });

    await act(async () => {
      pendingSave.resolve({ data: savedShift(), error: null });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSaved).not.toHaveBeenCalled();
    expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '77.00', note: 'Next session draft' }));
  });

  it('clears the saved draft when the form is closed during a save in the same session, preventing duplicate saves on reopen', async () => {
    const user = userEvent.setup();
    recordAuthSession('SIGNED_IN', authenticatedUserId);
    const pendingSave = deferred<{ data: SavedShift; error: null }>();
    supabase.rpc.mockReturnValueOnce(pendingSave.promise);
    const onSaved = vi.fn();

    const firstForm = renderForm({ onSaved });
    enterValidShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '40.00' } });
    await waitFor(() => expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '40.00' })));

    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    firstForm.unmount();

    await act(async () => {
      pendingSave.resolve({ data: savedShift({ dueBackCents: 4000 }), error: null });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSaved).not.toHaveBeenCalled();
    expect(draftState.records.has(draftKey)).toBe(false);
  });

  it('preserves a replacement draft written after reopening Add shift in the same session while an earlier save is still pending', async () => {
    const user = userEvent.setup();
    recordAuthSession('SIGNED_IN', authenticatedUserId);
    const earlierSave = deferred<{ data: SavedShift; error: null }>();
    supabase.rpc.mockReturnValueOnce(earlierSave.promise);
    const onSaved = vi.fn();

    const firstForm = renderForm({ onSaved });
    enterValidShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '40.00' } });
    await waitFor(() => expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '40.00' })));

    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    firstForm.unmount();

    // User reopens Add shift in the same session and edits a replacement draft before the earlier save finishes.
    renderForm();
    await waitFor(() => expect(screen.getByLabelText('Due-back tips')).toHaveValue('40.00'));
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '85.00' } });
    await waitFor(() => expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '85.00' })));

    await act(async () => {
      earlierSave.resolve({ data: savedShift({ dueBackCents: 4000 }), error: null });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSaved).not.toHaveBeenCalled();
    expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '85.00' }));
  });

  it('clears a restored draft when a reopened form submits it unchanged so reopening again starts clean', async () => {
    const user = userEvent.setup();
    recordAuthSession('SIGNED_IN', authenticatedUserId);

    // Autosave in first form, then close without submitting.
    const firstForm = renderForm();
    enterValidShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '40.00' } });
    await waitFor(() => expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '40.00' })));
    firstForm.unmount();

    // Reopen and submit the restored draft without editing it.
    const secondForm = renderForm();
    await waitFor(() => expect(screen.getByLabelText('Due-back tips')).toHaveValue('40.00'));
    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Shift saved');
    expect(draftState.records.has(draftKey)).toBe(false);
    secondForm.unmount();

    // Reopening a third time must not restore the already-saved draft.
    renderForm();
    await waitFor(() => expect(screen.getByLabelText('Due-back tips')).toHaveValue(''));
    expect(screen.queryByText('Not yet saved')).not.toBeInTheDocument();
  });

  it('preserves a replacement draft written in another tab when a closed form’s earlier save finishes', async () => {
    const user = userEvent.setup();
    recordAuthSession('SIGNED_IN', authenticatedUserId);
    const tabASave = deferred<{ data: SavedShift; error: null }>();
    supabase.rpc.mockReturnValueOnce(tabASave.promise);
    const onSaved = vi.fn();

    const tabAForm = renderForm({ onSaved });
    enterValidShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '40.00' } });
    await waitFor(() => expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '40.00' })));

    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    tabAForm.unmount();

    // Another tab autosaves a newer revision to the shared IndexedDB key before Tab A's save resolves.
    draftState.records.set(draftKey, {
      workDate: '2026-08-08',
      segments: [{ start: '17:00', end: '21:50', role: 'normal' }],
      dueBack: '91.50',
      cash: '',
      deduction: '',
      deductionReason: '',
      note: 'Tab B replacement',
    });
    draftState.revisions.set(draftKey, 9999);

    await act(async () => {
      tabASave.resolve({ data: savedShift({ dueBackCents: 4000 }), error: null });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSaved).not.toHaveBeenCalled();
    expect(draftState.records.get(draftKey)).toEqual(expect.objectContaining({ dueBack: '91.50', note: 'Tab B replacement' }));
  });

  describe('late drafts from a superseded shift version', () => {
    const editKey = `tipledger:${authenticatedUserId}:${householdId}:${savedShift().id}`;
    const original = savedShift({ version: 4, cashCents: 2000 });
    const refreshed = savedShift({ version: 5, cashCents: 3000 });
    const accepted = { ...refreshed, version: 6 };

    /**
     * Edits version 4 to $50.00 while version 5 holds $30.00, closes the editor
     * with the $50.00 draft write still in flight, then reopens the review,
     * picks Use saved and saves version 6. Returns the release of the late write.
     */
    async function acceptSavedValueWhileDraftWriteIsPending() {
      recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
      const onReloadShift = vi.fn().mockResolvedValue(refreshed);
      const lateWrite = deferred<void>();
      draftState.saveGate = lateWrite.promise;
      supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409' }, status: 409 });
      const first = renderForm({ initialShift: original, onReloadShift });
      fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '50.00' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
      await screen.findByText('Cash tips conflict');
      first.unmount();
      expect(draftState.records.has(editKey)).toBe(false);

      supabase.rpc.mockResolvedValueOnce({ data: accepted, error: null });
      let reopened!: ReturnType<typeof renderForm>;
      await act(async () => { reopened = renderForm({ initialShift: refreshed, onReloadShift }); });
      fireEvent.click(screen.getByRole('button', { name: 'Use saved value for Cash tips' }));
      fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
      await screen.findByText('Shift saved');
      expect(supabase.rpc.mock.calls[1][1].p_command).toMatchObject({ expectedVersion: 5, cashCents: 3000 });
      reopened.unmount();

      return async () => {
        draftState.saveGate = undefined;
        await act(async () => {
          lateWrite.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
      };
    }

    it('never prefills a closed editor’s draft write that finishes after the saved value was accepted', async () => {
      const finishLateWrite = await acceptSavedValueWhileDraftWriteIsPending();
      await finishLateWrite();
      expect(draftState.records.has(editKey)).toBe(false);

      await act(async () => { renderForm({ initialShift: accepted }); });
      expect(screen.getByLabelText('Cash tips')).toHaveValue('30.00');
      expect(screen.queryByText(/Review saved version/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Draft saved on this device/)).not.toBeInTheDocument();
      recordAuthSession('SIGNED_OUT', null);
    });

    it('still rejects the late draft write after a reload', async () => {
      const finishLateWrite = await acceptSavedValueWhileDraftWriteIsPending();
      // A reload keeps only what IndexedDB holds.
      sessionStorage.clear();
      recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-after-reload');
      await finishLateWrite();
      expect(draftState.acceptedVersions.get(editKey)).toBe(6);
      expect(draftState.records.has(editKey)).toBe(false);

      await act(async () => { renderForm({ initialShift: accepted }); });
      expect(screen.getByLabelText('Cash tips')).toHaveValue('30.00');
      expect(screen.queryByText(/Review saved version/)).not.toBeInTheDocument();
      recordAuthSession('SIGNED_OUT', null);
    });

    it('ignores and clears a stored draft made against an older version than the accepted one', async () => {
      recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
      draftState.records.set(editKey, { workDate: '2026-08-08', segments: [{ start: '17:00', end: '21:50', role: 'normal' }], dueBack: '1.00', cash: '50.00', deduction: '', deductionReason: '', note: '' });
      draftState.revisions.set(editKey, 2000);
      draftState.baseVersions.set(editKey, 4);
      draftState.acceptedVersions.set(editKey, 6);

      await act(async () => { renderForm({ initialShift: accepted }); });
      expect(screen.getByLabelText('Cash tips')).toHaveValue('30.00');
      await waitFor(() => expect(draftState.records.has(editKey)).toBe(false));
      recordAuthSession('SIGNED_OUT', null);
    });

    it('keeps a newer draft another tab wrote on the accepted version', async () => {
      const finishLateWrite = await acceptSavedValueWhileDraftWriteIsPending();
      const newerDraft = { workDate: '2026-08-08', segments: [{ start: '17:00', end: '21:50', role: 'normal' }], dueBack: '1.00', cash: '45.00', deduction: '', deductionReason: '', note: '' };
      draftState.records.set(editKey, newerDraft);
      draftState.revisions.set(editKey, 9999);
      draftState.baseVersions.set(editKey, 6);
      await finishLateWrite();
      expect(draftState.records.get(editKey)).toEqual(newerDraft);
      expect(draftState.revisions.get(editKey)).toBe(9999);

      await act(async () => { renderForm({ initialShift: accepted }); });
      expect(screen.getByLabelText('Cash tips')).toHaveValue('45.00');
      expect(screen.getByText(/Draft saved on this device/)).toBeVisible();
      expect(draftState.records.get(editKey)).toEqual(newerDraft);
      recordAuthSession('SIGNED_OUT', null);
    });

    it('still restores an offline edit and reviews the conflict when no newer version was accepted here', async () => {
      recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
      const onReloadShift = vi.fn().mockResolvedValue(refreshed);
      const first = renderForm({ initialShift: original, onReloadShift });
      fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '50.00' } });
      first.unmount();
      await waitFor(() => expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ cash: '50.00' })));
      expect(draftState.baseVersions.get(editKey)).toBe(4);
      expect(draftState.acceptedVersions.has(editKey)).toBe(false);

      supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409' }, status: 409 });
      await act(async () => { renderForm({ initialShift: original, onReloadShift }); });
      expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');
      fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
      await screen.findByText('Cash tips conflict');
      expect(supabase.rpc.mock.calls[0][1].p_command).toMatchObject({ expectedVersion: 4, cashCents: 5000 });
      expect(screen.getByRole('alert')).toHaveTextContent('Review saved version 5');
      expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
      expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ cash: '50.00' }));
      recordAuthSession('SIGNED_OUT', null);
    });

    describe('a draft made on this device against an older version than the one opened', () => {
      const staleDraft = { workDate: '2026-08-08', segments: [{ start: '17:00', end: '21:50', role: 'normal' }], dueBack: '1.00', cash: '50.00', deduction: '', deductionReason: '', note: '' };
      const storedReview = () => JSON.parse(window.sessionStorage.getItem('tipledger.shift-edit-review.v1') ?? '{"reviews":{}}').reviews[editKey];

      async function openNewerVersionOverStoredDraft(baseVersion: number | undefined, draft = staleDraft) {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        draftState.records.set(editKey, draft);
        draftState.revisions.set(editKey, 2000);
        if (baseVersion !== undefined) draftState.baseVersions.set(editKey, baseVersion);
        expect(draftState.acceptedVersions.has(editKey)).toBe(false);
        await act(async () => { renderForm({ initialShift: refreshed }); });
      }

      it('opens the conflict review instead of saving the draft over the newer version', async () => {
        await openNewerVersionOverStoredDraft(4);

        expect(screen.getByText('Cash tips conflict')).toBeVisible();
        expect(screen.getByRole('alert')).toHaveTextContent('Review saved version 5');
        expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');
        expect(screen.getByText('$30.00')).toBeVisible();
        expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
        fireEvent.submit(screen.getByRole('button', { name: 'Save shift' }).closest('form')!);
        await act(async () => { await Promise.resolve(); });
        expect(supabase.rpc).not.toHaveBeenCalled();
        expect(draftState.records.get(editKey)).toEqual(staleDraft);
        expect(storedReview()).toMatchObject({ rejectedVersion: 4, baseline: { version: 5 }, remaining: ['cash'], values: { cash: '50.00' }, draftRevision: 2000 });
        recordAuthSession('SIGNED_OUT', null);
      });

      it('saves the saved value after Use saved and clears the draft', async () => {
        await openNewerVersionOverStoredDraft(4);
        supabase.rpc.mockResolvedValueOnce({ data: accepted, error: null });

        fireEvent.click(screen.getByRole('button', { name: 'Use saved value for Cash tips' }));
        expect(screen.getByLabelText('Cash tips')).toHaveValue('30.00');
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByText('Shift saved');

        expect(supabase.rpc).toHaveBeenCalledTimes(1);
        expect(supabase.rpc.mock.calls[0][1].p_command).toMatchObject({ expectedVersion: 5, cashCents: 3000 });
        await waitFor(() => expect(draftState.records.has(editKey)).toBe(false));
        expect(storedReview()).toBeUndefined();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('saves the draft value only after Keep mine and clears the draft', async () => {
        await openNewerVersionOverStoredDraft(4);
        supabase.rpc.mockResolvedValueOnce({ data: { ...accepted, cashCents: 5000 }, error: null });

        fireEvent.click(screen.getByRole('button', { name: 'Keep my edit for Cash tips' }));
        expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByText('Shift saved');

        expect(supabase.rpc).toHaveBeenCalledTimes(1);
        expect(supabase.rpc.mock.calls[0][1].p_command).toMatchObject({ expectedVersion: 5, cashCents: 5000 });
        await waitFor(() => expect(draftState.records.has(editKey)).toBe(false));
        expect(storedReview()).toBeUndefined();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('keeps reviewing an unresolved field in a fresh tab after another field is resolved', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        const saved = { ...refreshed, note: 'Saved note' };
        draftState.records.set(editKey, { ...staleDraft, note: 'Draft note' });
        draftState.revisions.set(editKey, 2000);
        draftState.baseVersions.set(editKey, 4);
        await act(async () => { renderForm({ initialShift: saved }); });
        expect(screen.getByText('Cash tips conflict')).toBeVisible();
        expect(screen.getByText('Note conflict')).toBeVisible();

        fireEvent.click(screen.getByRole('button', { name: 'Use saved value for Note' }));
        expect(screen.queryByText('Note conflict')).not.toBeInTheDocument();
        await waitFor(() => expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ cash: '50.00', note: 'Saved note' })));
        expect(draftState.baseVersions.get(editKey)).toBe(4);
        expect(draftState.reviewedVersions.get(editKey)).toBe(5);
        expect(draftState.unresolvedConflicts.has(editKey)).toBe(true);

        cleanup();
        sessionStorage.clear();
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-fresh-tab');
        await act(async () => { renderForm({ initialShift: saved }); });

        expect(screen.getByText('Cash tips conflict')).toBeVisible();
        expect(screen.queryByText('Note conflict')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');
        expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
        fireEvent.submit(screen.getByRole('button', { name: 'Save shift' }).closest('form')!);
        await act(async () => { await Promise.resolve(); });
        expect(supabase.rpc).not.toHaveBeenCalled();
        recordAuthSession('SIGNED_OUT', null);
      });

      it.each([
        ['reviews and preserves it when this browser has not saved the newer version', false],
        ['reviews and preserves it even when this browser already saved the newer version', true],
      ])('never lets an older build drop or save a partly reviewed draft unreviewed: %s', async (_outcome, acceptedHere) => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        const saved = { ...refreshed, note: 'Saved note' };
        draftState.records.set(editKey, { ...staleDraft, note: 'Draft note' });
        draftState.revisions.set(editKey, 2000);
        draftState.baseVersions.set(editKey, 4);
        await act(async () => { renderForm({ initialShift: saved }); });
        if (acceptedHere) draftState.acceptedVersions.set(editKey, 5);
        fireEvent.click(screen.getByRole('button', { name: 'Use saved value for Note' }));
        await waitFor(() => expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ cash: '50.00', note: 'Saved note' })));
        expect(draftState.unresolvedConflicts.has(editKey)).toBe(true);

        cleanup();
        sessionStorage.clear();
        // Deployed 19d9c91 and earlier builds treat unresolved metadata (no `baseVersion`) as unknown-base.
        draftState.previousBuildReader = true;
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-previous-build');
        supabase.rpc.mockResolvedValue({ data: { ...saved, version: 6, cashCents: 5000 }, error: null });
        await act(async () => { renderForm({ initialShift: saved }); });

        expect(screen.getByText('Cash tips conflict')).toBeVisible();
        expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');
        expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
        expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ cash: '50.00' }));

        fireEvent.submit(screen.getByRole('button', { name: 'Save shift' }).closest('form')!);
        await act(async () => { await Promise.resolve(); });
        const commands = supabase.rpc.mock.calls.map(([, args]) => args.p_command);
        expect(commands).toEqual([]);
        recordAuthSession('SIGNED_OUT', null);
      });

      it('preserves an unresolved draft when reopening a cached shift older than acceptedVersion even if it equals the cached copy', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-cached');
        const cachedV6 = { ...refreshed, version: 6, cashCents: 5000, note: 'Matches cached v6' };
        draftState.records.set(editKey, { ...staleDraft, cash: '50.00', note: 'Matches cached v6' });
        draftState.revisions.set(editKey, 2000);
        draftState.baseVersions.set(editKey, 4);
        draftState.reviewedVersions.set(editKey, 5);
        draftState.unresolvedConflicts.add(editKey);
        draftState.acceptedVersions.set(editKey, 7);

        await act(async () => { renderForm({ initialShift: cachedV6 }); });
        expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ cash: '50.00', note: 'Matches cached v6' }));
        expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');
        recordAuthSession('SIGNED_OUT', null);
      });

      it('never lets a late draft load during save inject unreviewed amounts into the next submit after PT409', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-late-save');
        const openedV4 = { ...refreshed, version: 4, dueBackCents: 12000 };
        let resolveDraftLoad!: (value: unknown) => void;
        draftState.pendingLoads.set(editKey, new Promise((resolve) => { resolveDraftLoad = resolve; }));
        draftState.revisions.set(editKey, 2000);
        draftState.baseVersions.set(editKey, 4);

        let resolveFirstRpc!: (value: unknown) => void;
        supabase.rpc
          .mockImplementationOnce(() => new Promise((resolve) => { resolveFirstRpc = resolve; }))
          .mockResolvedValueOnce({ data: { ...openedV4, version: 6 }, error: null });

        const reloadedV5 = { ...openedV4, version: 5 };
        const onReloadShift = vi.fn().mockResolvedValue(reloadedV5);
        await act(async () => { renderForm({ initialShift: openedV4, onReloadShift }); });

        expect(screen.getByLabelText('Due-back tips')).toHaveValue('120.00');
        fireEvent.submit(screen.getByRole('button', { name: 'Save shift' }).closest('form')!);

        // Late draft with a completely different due-back amount ($250.00) lands while save_shift is pending.
        await act(async () => {
          resolveDraftLoad({ ...staleDraft, dueBack: '250.00', note: 'Unreviewed late draft' });
          await Promise.resolve();
        });
        expect(screen.getByLabelText('Due-back tips')).toHaveValue('120.00');

        // First save returns PT409; refresh returns v5 with same editable values as submitted.
        await act(async () => {
          resolveFirstRpc({ data: null, error: { code: 'PT409', message: 'shift version is stale' } });
          await Promise.resolve();
        });
        await waitFor(() => expect(onReloadShift).toHaveBeenCalledOnce());
        expect(screen.getByLabelText('Due-back tips')).toHaveValue('120.00');

        // Next save submits the reviewed $120.00 (12000 cents), NEVER the unreviewed $250.00 (25000 cents).
        await act(async () => {
          fireEvent.submit(screen.getByRole('button', { name: 'Save shift' }).closest('form')!);
          await Promise.resolve();
        });
        expect(supabase.rpc).toHaveBeenCalledTimes(2);
        expect(supabase.rpc.mock.calls[1][1].p_command).toEqual(expect.objectContaining({
          expectedVersion: 5,
          dueBackCents: 12000,
        }));
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not let final Keep mine overwrite a newer draft written by another tab', async () => {
        await openNewerVersionOverStoredDraft(4);
        const tab1Rev = draftState.revisions.get(editKey)!;

        // Another tab saves a newer draft revision (R2 > R1) while Tab 1's conflict review is open.
        const tab2Rev = tab1Rev + 10;
        draftState.records.set(editKey, { ...staleDraft, cash: '50.00', note: 'Tab 2 newer note' });
        draftState.revisions.set(editKey, tab2Rev);

        fireEvent.click(screen.getByRole('button', { name: 'Keep my edit for Cash tips' }));
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 450));
        });

        expect(draftState.revisions.get(editKey)).toBe(tab2Rev);
        expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ note: 'Tab 2 newer note' }));
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not let an earlier partial Use saved write disarm final Keep mine or overwrite a competing tab draft', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-two-conflicts');
        const saved = { ...refreshed, note: 'Saved note' };
        draftState.records.set(editKey, { ...staleDraft, note: 'Draft note' });
        draftState.revisions.set(editKey, 2000);
        draftState.baseVersions.set(editKey, 4);
        await act(async () => { renderForm({ initialShift: saved }); });

        let releaseFirstWrite!: () => void;
        draftState.saveGate = new Promise<void>((resolve) => { releaseFirstWrite = resolve; });

        // Partial Use saved starts autosave #1 and holds at saveGate.
        fireEvent.click(screen.getByRole('button', { name: 'Use saved value for Note' }));
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });

        // While write #1 is pending, user clicks final Keep mine -> schedules serialized write #2.
        fireEvent.click(screen.getByRole('button', { name: 'Keep my edit for Cash tips' }));

        // Release write #1 so it finishes (committing revision R1b), then Tab 2 immediately writes R2 > R1b!
        draftState.saveGate = undefined;
        await act(async () => {
          releaseFirstWrite();
          await Promise.resolve();
          await Promise.resolve();
        });
        const afterWrite1Rev = draftState.revisions.get(editKey)!;
        const tab2Rev = afterWrite1Rev + 10;
        draftState.records.set(editKey, { ...staleDraft, note: 'Tab 2 wrote between partial and final' });
        draftState.revisions.set(editKey, tab2Rev);

        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });
        expect(draftState.revisions.get(editKey)).toBe(tab2Rev);
        expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ note: 'Tab 2 wrote between partial and final' }));
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not let Use saved overwrite a newer draft written by another tab', async () => {
        await openNewerVersionOverStoredDraft(4);
        const tab1Rev = draftState.revisions.get(editKey)!;
        const tab2Rev = tab1Rev + 10;
        draftState.records.set(editKey, { ...staleDraft, note: 'Tab 2 newer before Use saved' });
        draftState.revisions.set(editKey, tab2Rev);

        fireEvent.click(screen.getByRole('button', { name: 'Use saved value for Cash tips' }));
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });

        expect(draftState.revisions.get(editKey)).toBe(tab2Rev);
        expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ note: 'Tab 2 newer before Use saved' }));
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not let a PT409 refresh auto-merge or subsequent save overwrite or delete an unread draft already on disk', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-unread-pt409');
        const openedV4 = { ...refreshed, version: 4, dueBackCents: 12000, cashCents: 2000 };
        const unreadDraft = { ...staleDraft, dueBack: '250.00', note: 'Unread money draft on disk' };
        draftState.records.set(editKey, unreadDraft);
        draftState.revisions.set(editKey, 2000);
        draftState.baseVersions.set(editKey, 4);
        let resolveDraftLoad!: (value: unknown) => void;
        draftState.pendingLoads.set(editKey, new Promise((resolve) => { resolveDraftLoad = resolve; }));

        let resolveFirstRpc!: (value: unknown) => void;
        supabase.rpc.mockImplementationOnce(() => new Promise((resolve) => { resolveFirstRpc = resolve; }));
        // Remote v5 changed an untouched field (cashCents 2000 -> 3500) so reloadConflictingShift merges it.
        const reloadedV5 = { ...openedV4, version: 5, cashCents: 3500 };
        const savedV6 = { ...reloadedV5, version: 6 };
        const onReloadShift = vi.fn().mockResolvedValue(reloadedV5);
        let form!: ReturnType<typeof renderForm>;
        await act(async () => { form = renderForm({ initialShift: openedV4, onReloadShift }); });

        fireEvent.submit(screen.getByRole('button', { name: 'Save shift' }).closest('form')!);
        await act(async () => {
          resolveDraftLoad(unreadDraft);
          resolveFirstRpc({ data: null, error: { code: 'PT409', message: 'shift version is stale' } });
          await Promise.resolve();
        });
        await waitFor(() => expect(onReloadShift).toHaveBeenCalledOnce());
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });

        // The merged cash value is shown in this tab's form, while the unread draft on disk stays untouched!
        expect(screen.getByLabelText('Cash tips')).toHaveValue('35.00');
        expect(draftState.records.get(editKey)).toEqual(unreadDraft);
        expect(draftState.revisions.get(editKey)).toBe(2000);

        // Saving v6 must raise acceptedVersion AND preserve the unread draft (promoted to unresolved) for review on reopen.
        supabase.rpc.mockResolvedValueOnce({ data: savedV6, error: null });
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByText('Shift saved');
        expect(draftState.acceptedVersions.get(editKey)).toBe(6);
        expect(draftState.records.get(editKey)).toEqual(unreadDraft);
        expect(draftState.revisions.get(editKey)).toBe(2000);
        expect(draftState.unresolvedConflicts.has(editKey)).toBe(true);
        form.unmount();
        draftState.pendingLoads.delete(editKey);

        await act(async () => { renderForm({ initialShift: savedV6, onReloadShift }); });
        expect(screen.getByText('Due-back tips conflict')).toBeVisible();
        expect(screen.getByLabelText('Due-back tips')).toHaveValue('250.00');
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not adopt an unread draft revision when the user edits before load finishes on a cached shift', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-dirty-before-load');
        const openedV4 = { ...refreshed, version: 4, dueBackCents: 12000, cashCents: 2000, note: 'v4 note' };
        const unreadDraft = { ...staleDraft, dueBack: '275.00', note: 'Unread unresolved draft' };
        draftState.records.set(editKey, unreadDraft);
        draftState.revisions.set(editKey, 3000);
        draftState.baseVersions.set(editKey, 4);
        draftState.reviewedVersions.set(editKey, 5);
        draftState.unresolvedConflicts.add(editKey);
        draftState.acceptedVersions.set(editKey, 5);
        let resolveDraftLoad!: (value: unknown) => void;
        draftState.pendingLoads.set(editKey, new Promise((resolve) => { resolveDraftLoad = resolve; }));

        const reloadedV5 = { ...openedV4, version: 5, cashCents: 3500 };
        const onReloadShift = vi.fn().mockResolvedValue(reloadedV5);
        supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409', message: 'shift version is stale' } });
        await act(async () => { renderForm({ initialShift: openedV4, onReloadShift }); });

        // User edits note before load finishes; v4 autosave is rejected by acceptedVersion=5, leaving no owned revision.
        fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'typed on cached v4' } });
        await act(async () => {
          resolveDraftLoad(unreadDraft);
          await Promise.resolve();
        });
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });
        expect(draftState.records.get(editKey)).toEqual(unreadDraft);

        // PT409 refresh to v5 auto-merges untouched cashCents (2000 -> 3500) and must NOT overwrite the unread draft!
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await waitFor(() => expect(onReloadShift).toHaveBeenCalledOnce());
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });
        expect(screen.getByLabelText('Cash tips')).toHaveValue('35.00');
        expect(draftState.records.get(editKey)).toEqual(unreadDraft);
        expect(draftState.revisions.get(editKey)).toBe(3000);
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not let a version-only PT409 refresh or subsequent typing overwrite an unread draft on disk', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-version-only-pt409');
        const openedV4 = { ...refreshed, version: 4, dueBackCents: 12000, cashCents: 2000, note: 'v4 note' };
        const unreadDraft = { ...staleDraft, dueBack: '290.00', note: 'Unread unresolved draft' };
        draftState.records.set(editKey, unreadDraft);
        draftState.revisions.set(editKey, 4000);
        draftState.baseVersions.set(editKey, 4);
        draftState.reviewedVersions.set(editKey, 5);
        draftState.unresolvedConflicts.add(editKey);
        draftState.acceptedVersions.set(editKey, 5);
        let resolveDraftLoad!: (value: unknown) => void;
        draftState.pendingLoads.set(editKey, new Promise((resolve) => { resolveDraftLoad = resolve; }));

        // Version-only v5 bump: identical editable fields to v4!
        const reloadedV5SameFields = { ...openedV4, version: 5 };
        const onReloadShift = vi.fn().mockResolvedValue(reloadedV5SameFields);
        supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409', message: 'shift version is stale' } });
        await act(async () => { renderForm({ initialShift: openedV4, onReloadShift }); });

        // User edits note before load finishes; v4 autosave is rejected by acceptedVersion=5.
        fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'typed on cached v4' } });
        await act(async () => {
          resolveDraftLoad(unreadDraft);
          await Promise.resolve();
        });
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });
        expect(draftState.records.get(editKey)).toEqual(unreadDraft);

        // Version-only PT409 refresh advances editBaseVersion to 5 without changing form values -> must NOT flush over unreadDraft!
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await waitFor(() => expect(onReloadShift).toHaveBeenCalledOnce());
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });
        expect(draftState.records.get(editKey)).toEqual(unreadDraft);
        expect(draftState.revisions.get(editKey)).toBe(4000);

        // Ordinary typing after the protected refresh must ALSO stay guarded and preserve unreadDraft!
        fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'typed after version-only refresh' } });
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });
        expect(draftState.records.get(editKey)).toEqual(unreadDraft);
        expect(draftState.revisions.get(editKey)).toBe(4000);
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not delete an unread draft with an unfinished deduction reason on successful save of a reviewed edit with no owned revision', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-unfinished-reason-save');
        const openedV4 = { ...refreshed, version: 4, dueBackCents: 12000, cashCents: 2000, deductionCents: 0, deductionReason: null, note: 'v4 note' };
        const unreadWithReason = {
          workDate: openedV4.workDate,
          segments: [{ start: '17:00', end: '21:50', role: 'normal' as const }],
          dueBack: '120.00',
          cash: '20.00',
          deduction: '',
          deductionReason: 'Broken glassware explanation still in progress',
          note: 'v4 note',
        };
        draftState.records.set(editKey, unreadWithReason);
        draftState.revisions.set(editKey, 5000);
        draftState.baseVersions.set(editKey, 4);
        let resolveDraftLoad!: (value: unknown) => void;
        draftState.pendingLoads.set(editKey, new Promise((resolve) => { resolveDraftLoad = resolve; }));

        const reloadedV5 = { ...openedV4, version: 5 };
        const savedV6 = { ...reloadedV5, version: 6 };
        const onReloadShift = vi.fn().mockResolvedValue(reloadedV5);
        supabase.rpc
          .mockResolvedValueOnce({ data: null, error: { code: 'PT409', message: 'shift version is stale' } })
          .mockResolvedValueOnce({ data: savedV6, error: null });
        await act(async () => { renderForm({ initialShift: openedV4, onReloadShift }); });

        fireEvent.submit(screen.getByRole('button', { name: 'Save shift' }).closest('form')!);
        await act(async () => {
          resolveDraftLoad(unreadWithReason);
          await Promise.resolve();
        });
        await waitFor(() => expect(onReloadShift).toHaveBeenCalledOnce());

        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByText('Shift saved');
        // Unread draft with unfinished deductionReason must survive (promoted to unresolved) instead of being deleted by lossy matchesCommand!
        expect(draftState.records.get(editKey)).toEqual(unreadWithReason);
        expect(draftState.revisions.get(editKey)).toBe(5000);
        expect(draftState.unresolvedConflicts.has(editKey)).toBe(true);
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not let typing before the first conflict choice overwrite another tab’s newer draft', async () => {
        await openNewerVersionOverStoredDraft(4);
        // Editor adopted R1 (2000) into conflict review. Another tab now writes R2 (2001).
        const tab2Draft = { ...staleDraft, cash: '65.00', note: 'Tab 2 newer before choice' };
        draftState.records.set(editKey, tab2Draft);
        draftState.revisions.set(editKey, 2001);

        // User types in Tab 1 before clicking Keep mine or Use saved -> CAS (expectedRevision=2000) must reject!
        fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '55.00' } });
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });
        expect(draftState.records.get(editKey)).toEqual(tab2Draft);
        expect(draftState.revisions.get(editKey)).toBe(2001);
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not let a failed PT409 refresh allow subsequent typing to overwrite an unread draft on disk', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-failed-refresh');
        const openedV4 = { ...refreshed, version: 4, dueBackCents: 12000, cashCents: 2000, note: 'v4 note' };
        const unreadDraft = { ...staleDraft, dueBack: '310.00', note: 'Unread money draft' };
        draftState.records.set(editKey, unreadDraft);
        draftState.revisions.set(editKey, 6000);
        draftState.baseVersions.set(editKey, 4);
        let resolveDraftLoad!: (value: unknown) => void;
        draftState.pendingLoads.set(editKey, new Promise((resolve) => { resolveDraftLoad = resolve; }));

        const onReloadShift = vi.fn().mockRejectedValue(new Error('offline during refresh'));
        supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409', message: 'shift version is stale' } });
        await act(async () => { renderForm({ initialShift: openedV4, onReloadShift }); });

        fireEvent.submit(screen.getByRole('button', { name: 'Save shift' }).closest('form')!);
        await act(async () => {
          resolveDraftLoad(unreadDraft);
          await Promise.resolve();
        });
        await waitFor(() => expect(onReloadShift).toHaveBeenCalledOnce());

        // Refresh failed and form re-enabled typing; create-if-absent (`expectedRevision: null`) must protect unreadDraft!
        fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'typed after failed refresh' } });
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });
        expect(draftState.records.get(editKey)).toEqual(unreadDraft);
        expect(draftState.revisions.get(editKey)).toBe(6000);
        recordAuthSession('SIGNED_OUT', null);
      });

      it('still durably autosaves edits after a PT409 refresh on an empty draft key without falsely claiming stored beforehand', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-empty-key-pt409');
        const openedV4 = { ...refreshed, version: 4, dueBackCents: 12000, cashCents: 2000, note: 'v4 note' };
        const reloadedV5 = { ...openedV4, version: 5 };
        const onReloadShift = vi.fn().mockResolvedValue(reloadedV5);
        supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409', message: 'shift version is stale' } });
        await act(async () => { renderForm({ initialShift: openedV4, onReloadShift }); });

        // Unchanged submit with empty draft key -> PT409 refresh must NOT claim "Draft saved on this device".
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await waitFor(() => expect(onReloadShift).toHaveBeenCalledOnce());
        expect(screen.queryByText(/Draft saved on this device/)).not.toBeInTheDocument();

        // Subsequent edit on the empty draft key MUST persist via atomic create-if-absent!
        fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'edited after empty-key PT409' } });
        await waitFor(() => expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ note: 'edited after empty-key PT409' })));
        expect(screen.getByText(/Draft saved on this device/)).toBeVisible();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not let an existing-shift idempotent retry delete another tab’s later matching draft', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-retry-later-draft');
        const v2 = { ...original, version: 2, dueBackCents: 10000, cashCents: 2000, note: 'v2' };
        const v3Saved = { ...v2, version: 3, dueBackCents: 15000 };
        const v4Current = { ...v2, version: 4, dueBackCents: 18000 };

        // Tab 1 edits v2 -> dueBack=150.00, submits, and loses network response (status: 0 -> pending retry stored with R1).
        supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: '' }, status: 0 });
        const tab1 = renderForm({ initialShift: v2 });
        fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '150.00' } });
        await waitFor(() => expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ dueBack: '150.00' })));
        const r1 = draftState.revisions.get(editKey)!;
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByRole('button', { name: 'Retry shift save' });
        tab1.unmount();

        // Later, shift moves to v4 and Tab 2 writes a NEWER draft R2 against v4 whose values happen to match 150.00!
        const r2 = r1 + 10;
        const tab2V4Draft = { ...(draftState.records.get(editKey) as object), dueBack: '150.00' };
        draftState.records.set(editKey, tab2V4Draft);
        draftState.revisions.set(editKey, r2);
        draftState.baseVersions.set(editKey, 4);

        // Tab 1 reopens and clicks Retry -> idempotent RPC returns stored v3 response -> must NOT delete Tab 2's R2 draft!
        supabase.rpc.mockResolvedValueOnce({ data: v3Saved, error: null });
        let retried!: ReturnType<typeof renderForm>;
        await act(async () => { retried = renderForm({ initialShift: v4Current }); });
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText('Shift saved');
        expect(draftState.records.get(editKey)).toEqual(tab2V4Draft);
        expect(draftState.revisions.get(editKey)).toBe(r2);
        retried.unmount();

        // Fresh reopen must NOT be stuck in retry mode; it opens editable with Tab 2's preserved R2 draft!
        await act(async () => { renderForm({ initialShift: v4Current }); });
        expect(screen.queryByRole('button', { name: 'Retry shift save' })).not.toBeInTheDocument();
        expect(screen.getByLabelText('Due-back tips')).toHaveValue('150.00');
        expect(screen.getByLabelText('Due-back tips')).not.toBeDisabled();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not let a closed editor’s delayed autosave bind its revision to a different save attempt', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-delayed-unmount-bind');
        const v2 = { ...original, version: 2, dueBackCents: 10000, cashCents: 2000, note: 'v2' };
        const delayedFlush = deferred<void>();
        draftState.saveGate = delayedFlush.promise;

        // First editor edits dueBack to 220.00 and closes without submitting -> flush stays in flight.
        const first = renderForm({ initialShift: v2 });
        fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '220.00' } });
        first.unmount();
        expect(draftState.records.has(editKey)).toBe(false);

        // Second editor opens same shift and submits original v2 before the delayed flush lands; network result is unknown.
        supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: '' }, status: 0 });
        const second = renderForm({ initialShift: v2 });
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByRole('button', { name: 'Retry shift save' });

        // First editor's delayed flush finishes now -> must NOT attach its revision to the second editor's pending retry!
        draftState.saveGate = undefined;
        await act(async () => {
          delayedFlush.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ dueBack: '220.00' }));
        second.unmount();

        // Reopening and confirming the second editor's retry must preserve the first editor's unsent 220.00 draft!
        supabase.rpc.mockResolvedValueOnce({ data: { ...v2, version: 3 }, error: null });
        await act(async () => { renderForm({ initialShift: v2 }); });
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText('Shift saved');
        expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ dueBack: '220.00' }));
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not let a closed editor’s delayed autosave attach to an intervening PT409 review and authorize retry deletion', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-delayed-review-owner');
        const v2 = { ...original, version: 2, dueBackCents: 10000, cashCents: 2000, note: 'v2' };
        const v3Remote = { ...v2, version: 3, cashCents: 3500 };
        const delayedFlush = deferred<void>();
        draftState.saveGate = delayedFlush.promise;

        // First editor edits dueBack to 240.00 and closes without submitting -> flush stays in flight.
        const first = renderForm({ initialShift: v2 });
        fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '240.00' } });
        first.unmount();
        expect(draftState.records.has(editKey)).toBe(false);

        // Second editor opens same shift, submits -> PT409 creates a review owned by the second editor,
        // then submits again with unknown network outcome (storing a pending retry).
        const onReloadShift = vi.fn().mockResolvedValue(v3Remote);
        supabase.rpc
          .mockResolvedValueOnce({ data: null, error: { code: 'PT409', message: 'shift version is stale' } })
          .mockResolvedValueOnce({ data: null, error: { code: '' }, status: 0 });
        const second = renderForm({ initialShift: v2, onReloadShift });
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await waitFor(() => expect(onReloadShift).toHaveBeenCalledOnce());

        // First editor's delayed flush lands now -> must NOT attach its revision to the second editor's review!
        draftState.saveGate = undefined;
        await act(async () => {
          delayedFlush.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ dueBack: '240.00' }));

        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByRole('button', { name: 'Retry shift save' });
        second.unmount();

        // Reopening and confirming the second editor's retry must preserve the first editor's unsent 240.00 draft!
        supabase.rpc.mockResolvedValueOnce({ data: { ...v3Remote, version: 4 }, error: null });
        await act(async () => { renderForm({ initialShift: v3Remote, onReloadShift }); });
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText('Shift saved');
        expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ dueBack: '240.00' }));
        recordAuthSession('SIGNED_OUT', null);
      });

      it('settles an existing-shift retry directly when clear reports a preserved competing revision even if that draft disappears before any follow-up read', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-on-preserved-settle');
        const v2 = { ...original, version: 2, dueBackCents: 10000, cashCents: 2000, note: 'v2' };
        const v3Saved = { ...v2, version: 3, dueBackCents: 15000 };
        const v4Current = { ...v2, version: 4, dueBackCents: 18000 };

        supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: '' }, status: 0 });
        const tab1 = renderForm({ initialShift: v2 });
        fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '150.00' } });
        await waitFor(() => expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ dueBack: '150.00' })));
        const r1 = draftState.revisions.get(editKey)!;
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByRole('button', { name: 'Retry shift save' });
        tab1.unmount();

        // Competing revision R2 is on disk when clear runs, then vanishes before any follow-up load could see it.
        const r2 = r1 + 10;
        draftState.revisions.set(editKey, r2);
        draftState.baseVersions.set(editKey, 4);
        draftState.pendingLoads.set(editKey, Promise.resolve(undefined));

        supabase.rpc.mockResolvedValueOnce({ data: v3Saved, error: null });
        let retried!: ReturnType<typeof renderForm>;
        await act(async () => { retried = renderForm({ initialShift: v4Current }); });
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText('Shift saved');
        retried.unmount();
        draftState.pendingLoads.delete(editKey);
        draftState.records.delete(editKey);

        // Fresh reopen must NOT be stuck in retry mode!
        await act(async () => { renderForm({ initialShift: v4Current }); });
        expect(screen.queryByRole('button', { name: 'Retry shift save' })).not.toBeInTheDocument();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not let a closed editor’s late save success erase a newer editor’s conflict review', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-late-save-review-owner');
        const v4 = { ...original, version: 4, cashCents: 2000 };
        const v5 = { ...original, version: 5, cashCents: 3000 };
        const v6 = { ...original, version: 6, cashCents: 3500 };
        const onReloadShift = vi.fn().mockResolvedValue(v5);

        // Editor 1 hits PT409, resolves Keep mine, starts saving v5 -> holds response, then unmounts.
        const slowSave = deferred<{ data: SavedShift; error: null }>();
        supabase.rpc
          .mockResolvedValueOnce({ data: null, error: { code: 'PT409', message: 'shift version is stale' } })
          .mockReturnValueOnce(slowSave.promise);
        const first = renderForm({ initialShift: v4, onReloadShift });
        fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '50.00' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByText('Cash tips conflict');
        fireEvent.click(screen.getByRole('button', { name: 'Keep my edit for Cash tips' }));
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        first.unmount();

        // Editor 2 settles the pending command and later starts a NEW conflict review owned by Editor 2.
        window.sessionStorage.removeItem('tipledger.pending-shift.v1');
        window.sessionStorage.removeItem('tipledger.shift-edit-review.v1');
        onReloadShift.mockResolvedValue(v6);
        supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409', message: 'shift version is stale' } });
        const second = renderForm({ initialShift: v5, onReloadShift });
        fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '70.00' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByText('Cash tips conflict');

        // Editor 1's delayed save success arrives now -> must NOT erase Editor 2's review in sessionStorage!
        await act(async () => {
          slowSave.resolve({ data: { ...v5, version: 6, cashCents: 5000 }, error: null });
          await Promise.resolve();
          await Promise.resolve();
        });
        const storedReviews = JSON.parse(window.sessionStorage.getItem('tipledger.shift-edit-review.v1') ?? '{}').reviews;
        expect(storedReviews?.[editKey]).toMatchObject({ rejectedVersion: 5, values: { cash: '70.00' } });
        second.unmount();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('retains a submit-flushed draft revision when retrying in the same open editor after an unknown RPC outcome', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-same-editor-retry');
        const v2 = { ...original, version: 2, dueBackCents: 10000, cashCents: 2000, note: 'v2' };
        const v3Saved = { ...v2, version: 3, dueBackCents: 16000 };
        const delayedFlush = deferred<void>();
        draftState.saveGate = delayedFlush.promise;

        // First RPC returns unknown outcome BEFORE submit-triggered autosave finishes writing.
        supabase.rpc
          .mockResolvedValueOnce({ data: null, error: { code: '' }, status: 0 })
          .mockResolvedValueOnce({ data: v3Saved, error: null });
        await act(async () => { renderForm({ initialShift: v2 }); });
        fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '160.00' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByRole('button', { name: 'Retry shift save' });

        // Submit-triggered autosave now commits and updates the pending command's bound revision in sessionStorage.
        draftState.saveGate = undefined;
        await act(async () => {
          delayedFlush.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ dueBack: '160.00' }));

        // Clicking Retry in the SAME open editor must resolve that bound revision and clear its own submitted draft!
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText('Shift saved');
        expect(draftState.records.has(editKey)).toBe(false);
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not let a late draft load during manual Retry refresh adopt a competing revision', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-manual-retry-refresh');
        const v4 = { ...original, version: 4, cashCents: 2000, note: 'v4 note' };
        const v5 = { ...original, version: 5, cashCents: 3500, note: 'v4 note' };
        const onReloadShift = vi.fn().mockRejectedValueOnce(new Error('offline during first refresh'));
        supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409', message: 'shift version is stale' } });

        // First editor hits PT409, refresh fails -> failed review saved to sessionStorage, then unmounts.
        const first = renderForm({ initialShift: v4, onReloadShift });
        fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Tab 1 local note' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByRole('button', { name: 'Retry refresh' });
        first.unmount();

        // Tab 2 writes a newer competing draft R2 while the reopened editor's draft load is pending.
        const tab2Draft = { ...(draftState.records.get(editKey) as object), dueBack: '260.00', note: 'Tab 2 newer draft' };
        const r2 = ++draftState.nextRevision;
        draftState.records.set(editKey, tab2Draft);
        draftState.revisions.set(editKey, r2);
        const pendingLoad = deferred<unknown>();
        draftState.pendingLoads.set(editKey, pendingLoad.promise);

        const refreshGate = deferred<SavedShift>();
        onReloadShift.mockReturnValueOnce(refreshGate.promise);
        await act(async () => { renderForm({ initialShift: v4, onReloadShift }); });
        fireEvent.click(screen.getByRole('button', { name: 'Retry refresh' }));

        // Late draft load resolves DURING manual Retry refresh -> must be ignored (must NOT adopt R2)!
        await act(async () => {
          pendingLoad.resolve(tab2Draft);
          refreshGate.resolve(v5);
          await Promise.resolve();
          await Promise.resolve();
        });
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 450)); });

        // Competing Tab 2 draft R2 must remain untouched in IndexedDB!
        expect(draftState.records.get(editKey)).toEqual(tab2Draft);
        expect(draftState.revisions.get(editKey)).toBe(r2);
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not let a closed editor’s late save success erase edits made to the same restored review in a reopened editor', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-restored-review-owner-advance');
        const v4 = { ...original, version: 4, cashCents: 2000 };
        const v5 = { ...original, version: 5, cashCents: 3000 };
        const onReloadShift = vi.fn().mockResolvedValue(v5);

        const slowSave = deferred<{ data: SavedShift; error: null }>();
        supabase.rpc
          .mockResolvedValueOnce({ data: null, error: { code: 'PT409', message: 'shift version is stale' } })
          .mockReturnValueOnce(slowSave.promise);
        const first = renderForm({ initialShift: v4, onReloadShift });
        fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '50.00' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByText('Cash tips conflict');
        fireEvent.click(screen.getByRole('button', { name: 'Keep my edit for Cash tips' }));
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        first.unmount();

        // Simulate pending-shift write unavailable while review stays readable/writable; reopened editor edits the restored review!
        window.sessionStorage.removeItem('tipledger.pending-shift.v1');
        const second = renderForm({ initialShift: v5, onReloadShift });
        fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '62.00' } });

        // First editor's delayed save resolves now -> must NOT erase second editor's updated review!
        await act(async () => {
          slowSave.resolve({ data: { ...v5, version: 6, cashCents: 5000 }, error: null });
          await Promise.resolve();
          await Promise.resolve();
        });
        const storedReviews = JSON.parse(window.sessionStorage.getItem('tipledger.shift-edit-review.v1') ?? '{}').reviews;
        expect(storedReviews?.[editKey]).toMatchObject({ values: { cash: '62.00' } });
        second.unmount();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not let a closed editor’s late save success erase an automatically rebased restored review', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-rebased-review-owner');
        const v4 = { ...original, version: 4, cashCents: 2000 };
        const v5 = { ...original, version: 5, cashCents: 3000 };
        const v6 = { ...original, version: 6, cashCents: 3500 };
        const onReloadShift = vi.fn().mockResolvedValue(v5);

        const slowSave = deferred<{ data: SavedShift; error: null }>();
        supabase.rpc
          .mockResolvedValueOnce({ data: null, error: { code: 'PT409', message: 'shift version is stale' } })
          .mockReturnValueOnce(slowSave.promise);
        const first = renderForm({ initialShift: v4, onReloadShift });
        fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '50.00' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByText('Cash tips conflict');
        fireEvent.click(screen.getByRole('button', { name: 'Keep my edit for Cash tips' }));
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        first.unmount();

        // Pending-command absent; reopened editor opens v6 -> automatically rebases review and rotates owner token!
        window.sessionStorage.removeItem('tipledger.pending-shift.v1');
        const second = renderForm({ initialShift: v6, onReloadShift });

        await act(async () => {
          slowSave.resolve({ data: { ...v5, version: 6, cashCents: 5000 }, error: null });
          await Promise.resolve();
          await Promise.resolve();
        });
        const storedReviews = JSON.parse(window.sessionStorage.getItem('tipledger.shift-edit-review.v1') ?? '{}').reviews;
        expect(storedReviews?.[editKey]).toMatchObject({ baseline: expect.objectContaining({ version: 6, cashCents: 3500 }), values: { cash: '50.00' } });
        second.unmount();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('binds an already-in-flight debounced autosave to a same-snapshot pending retry command', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-inflight-debounce-bind');
        const v2 = { ...original, version: 2, dueBackCents: 10000, cashCents: 2000, note: 'v2' };
        const v3Saved = { ...v2, version: 3, dueBackCents: 17500 };
        const delayedFlush = deferred<void>();
        draftState.saveGate = delayedFlush.promise;

        supabase.rpc
          .mockResolvedValueOnce({ data: null, error: { code: '' }, status: 0 })
          .mockResolvedValueOnce({ data: v3Saved, error: null });
        await act(async () => { renderForm({ initialShift: v2 }); });
        fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '175.00' } });
        // Let the 350ms debounce fire so flush() starts in flight BEFORE submit() is clicked!
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
        expect(draftState.records.has(editKey)).toBe(false);

        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByRole('button', { name: 'Retry shift save' });

        // The already-in-flight debounced flush now commits and binds its revision via matching generation!
        draftState.saveGate = undefined;
        await act(async () => {
          delayedFlush.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ dueBack: '175.00' }));

        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText('Shift saved');
        expect(draftState.records.has(editKey)).toBe(false);
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not claim Draft saved on this device when a definitive save rejection arrives while the first local write is still pending', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-pending-write-status');
        const pendingWrite = deferred<void>();
        draftState.saveGate = pendingWrite.promise;
        supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'P0001', message: 'Server validation rejected' }, status: 400 });

        await act(async () => { renderForm({ initialShift: original }); });
        fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '55.00' } });
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByText('Unable to save this shift. Review the details and try again.');

        // Local IndexedDB write has NOT completed yet -> must remain "Saving a local draft", NOT "Draft saved on this device"!
        expect(screen.queryByText(/Draft saved on this device/)).not.toBeInTheDocument();
        expect(screen.getByText(/Saving a local draft/)).toBeVisible();

        draftState.saveGate = undefined;
        await act(async () => {
          pendingWrite.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        await waitFor(() => expect(screen.getByText(/Draft saved on this device/)).toBeVisible());
        recordAuthSession('SIGNED_OUT', null);
      });

      it('stamps the draft with the saved version once every conflict is resolved', async () => {
        await openNewerVersionOverStoredDraft(4);
        fireEvent.click(screen.getByRole('button', { name: 'Use saved value for Cash tips' }));
        await waitFor(() => expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ cash: '30.00' })));
        expect(draftState.baseVersions.get(editKey)).toBe(5);
        expect(draftState.unresolvedConflicts.has(editKey)).toBe(false);
        recordAuthSession('SIGNED_OUT', null);
      });

      it('reopens the review after a reload while the draft is unresolved', async () => {
        await openNewerVersionOverStoredDraft(4);
        cleanup();
        sessionStorage.clear();
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-after-reload');

        await act(async () => { renderForm({ initialShift: refreshed }); });
        expect(screen.getByText('Cash tips conflict')).toBeVisible();
        expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');
        expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('clears the draft without a review when it already matches the opened version', async () => {
        await openNewerVersionOverStoredDraft(4, { ...staleDraft, cash: '30.00' });

        expect(screen.queryByText(/Review saved version/)).not.toBeInTheDocument();
        expect(screen.getByLabelText('Cash tips')).toHaveValue('30.00');
        await waitFor(() => expect(draftState.records.has(editKey)).toBe(false));
        expect(storedReview()).toBeUndefined();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('loads a draft made against the opened version without a review', async () => {
        await openNewerVersionOverStoredDraft(5);
        supabase.rpc.mockResolvedValueOnce({ data: { ...accepted, cashCents: 5000 }, error: null });

        expect(screen.queryByText(/Review saved version/)).not.toBeInTheDocument();
        expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');
        expect(screen.getByText(/Draft saved on this device/)).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByText('Shift saved');
        expect(supabase.rpc.mock.calls[0][1].p_command).toMatchObject({ expectedVersion: 5, cashCents: 5000 });
        recordAuthSession('SIGNED_OUT', null);
      });

      it('keeps a partly reviewed draft after another tab saved the newer version in this browser', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        const saved = { ...refreshed, note: 'Saved note' };
        draftState.records.set(editKey, { ...staleDraft, note: 'Draft note' });
        draftState.revisions.set(editKey, 2000);
        draftState.baseVersions.set(editKey, 4);
        await act(async () => { renderForm({ initialShift: saved }); });
        expect(screen.getByText('Cash tips conflict')).toBeVisible();
        // The other tab's save of version 5 lands while this review is open.
        draftState.acceptedVersions.set(editKey, 5);

        fireEvent.click(screen.getByRole('button', { name: 'Use saved value for Note' }));
        await waitFor(() => expect(draftState.records.get(editKey)).toEqual(expect.objectContaining({ cash: '50.00', note: 'Saved note' })));
        expect(draftState.baseVersions.get(editKey)).toBe(4);
        expect(draftState.reviewedVersions.get(editKey)).toBe(5);
        expect(draftState.unresolvedConflicts.has(editKey)).toBe(true);

        cleanup();
        sessionStorage.clear();
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session-fresh-tab');
        await act(async () => { renderForm({ initialShift: saved }); });

        expect(screen.getByText('Cash tips conflict')).toBeVisible();
        expect(screen.queryByText('Note conflict')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');
        expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
        fireEvent.submit(screen.getByRole('button', { name: 'Save shift' }).closest('form')!);
        await act(async () => { await Promise.resolve(); });
        expect(supabase.rpc).not.toHaveBeenCalled();
        recordAuthSession('SIGNED_OUT', null);
      });

      it.each([
        ['matches', '30.00', false],
        ['matches and is still under review', '30.00', true],
        ['differs from', '50.00', false],
      ])('keeps a draft made against a newer version than the cached shift that was opened when it %s that shift', async (_case, cash, unresolved) => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        const draft = { ...staleDraft, cash, note: 'Cached note' };
        draftState.records.set(editKey, draft);
        draftState.revisions.set(editKey, 2000);
        draftState.baseVersions.set(editKey, 5);
        if (unresolved) draftState.unresolvedConflicts.add(editKey);
        await act(async () => { renderForm({ initialShift: { ...refreshed, version: 4, note: 'Cached note' } }); });

        expect(screen.queryByText(/Review saved version/)).not.toBeInTheDocument();
        expect(screen.getByLabelText('Cash tips')).toHaveValue(cash);
        await act(async () => { await Promise.resolve(); });
        expect(draftState.records.get(editKey)).toEqual(draft);
        expect(draftState.revisions.get(editKey)).toBe(2000);
        expect(storedReview()).toBeUndefined();

        // A later autosave keeps the newer base version and the unresolved mark instead of the cached version.
        fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Typed offline' } });
        await waitFor(() => expect(draftState.records.get(editKey)).toEqual({ ...draft, note: 'Typed offline' }));
        expect(draftState.baseVersions.get(editKey)).toBe(5);
        expect(draftState.unresolvedConflicts.has(editKey)).toBe(unresolved);

        // Saving is left to the version check: it is sent against the cached version, never the newer one.
        supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409' }, status: 409 });
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await waitFor(() => expect(supabase.rpc).toHaveBeenCalledTimes(1));
        expect(supabase.rpc.mock.calls[0][1].p_command).toMatchObject({ expectedVersion: 4 });
        recordAuthSession('SIGNED_OUT', null);
      });

      it.each([
        ['still under review', true],
        ['made against a newer version', false],
      ])('reviews a draft %s once a save from the cached shift is rejected, even where the latest version matches the cached one', async (_case, unresolved) => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        draftState.records.set(editKey, staleDraft);
        draftState.revisions.set(editKey, 2000);
        draftState.baseVersions.set(editKey, 5);
        if (unresolved) draftState.unresolvedConflicts.add(editKey);
        const onReloadShift = vi.fn().mockResolvedValue(refreshed);
        await act(async () => { renderForm({ initialShift: { ...refreshed, version: 4 }, onReloadShift }); });
        expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');

        supabase.rpc.mockResolvedValueOnce({ data: null, error: { code: 'PT409' }, status: 409 });
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        expect(await screen.findByText('Cash tips conflict')).toBeVisible();
        expect(supabase.rpc.mock.calls[0][1].p_command).toMatchObject({ expectedVersion: 4 });
        expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');
        expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
        fireEvent.submit(screen.getByRole('button', { name: 'Save shift' }).closest('form')!);
        await act(async () => { await Promise.resolve(); });
        expect(supabase.rpc).toHaveBeenCalledTimes(1);

        supabase.rpc.mockResolvedValueOnce({ data: { ...accepted, cashCents: 5000 }, error: null });
        fireEvent.click(screen.getByRole('button', { name: 'Keep my edit for Cash tips' }));
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByText('Shift saved');
        expect(supabase.rpc.mock.calls[1][1].p_command).toMatchObject({ expectedVersion: 5, cashCents: 5000 });
        recordAuthSession('SIGNED_OUT', null);
      });

      describe('stored by an older build without a base version', () => {
        it('opens the conflict review instead of saving the draft over the opened version', async () => {
          await openNewerVersionOverStoredDraft(undefined);

          expect(screen.getByText('Cash tips conflict')).toBeVisible();
          expect(screen.getByLabelText('Cash tips')).toHaveValue('50.00');
          expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
          fireEvent.submit(screen.getByRole('button', { name: 'Save shift' }).closest('form')!);
          await act(async () => { await Promise.resolve(); });
          expect(supabase.rpc).not.toHaveBeenCalled();
          expect(draftState.records.get(editKey)).toEqual(staleDraft);
          expect(storedReview()).toMatchObject({ baseline: { version: 5 }, remaining: ['cash'], draftRevision: 2000 });
          recordAuthSession('SIGNED_OUT', null);
        });

        it.each([
          ['Keep my edit for Cash tips', 5000],
          ['Use saved value for Cash tips', 3000],
        ])('saves only after an explicit choice: %s', async (choice, cashCents) => {
          await openNewerVersionOverStoredDraft(undefined);
          supabase.rpc.mockResolvedValueOnce({ data: { ...accepted, cashCents }, error: null });

          fireEvent.click(screen.getByRole('button', { name: choice }));
          fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
          await screen.findByText('Shift saved');

          expect(supabase.rpc).toHaveBeenCalledTimes(1);
          expect(supabase.rpc.mock.calls[0][1].p_command).toMatchObject({ expectedVersion: 5, cashCents });
          await waitFor(() => expect(draftState.records.has(editKey)).toBe(false));
          recordAuthSession('SIGNED_OUT', null);
        });

        it('clears the draft when it already matches the opened version', async () => {
          await openNewerVersionOverStoredDraft(undefined, { ...staleDraft, cash: '30.00' });

          expect(screen.queryByText(/Review saved version/)).not.toBeInTheDocument();
          await waitFor(() => expect(draftState.records.has(editKey)).toBe(false));
          recordAuthSession('SIGNED_OUT', null);
        });
      });

      it.each([
        ['older', 4, ''],
        ['older', 4, '0'],
        ['unversioned', undefined, ''],
      ])('keeps an %s draft whose only difference is an unfinished deduction reason (amount "%s%s")', async (_kind, baseVersion, deduction) => {
        const draft = { ...staleDraft, cash: '30.00', deduction, deductionReason: 'Synthetic deduction reason to reconcile' };
        await openNewerVersionOverStoredDraft(baseVersion, draft);

        expect(screen.queryByText(/Review saved version/)).not.toBeInTheDocument();
        expect(screen.getByLabelText('Cash tips')).toHaveValue('30.00');
        expect(screen.getByDisplayValue('Synthetic deduction reason to reconcile')).toBeVisible();
        await act(async () => { await Promise.resolve(); });
        expect(draftState.records.get(editKey)).toEqual(draft);
        expect(storedReview()).toBeUndefined();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('keeps an unfinished deduction reason while reviewing a differing field', async () => {
        const draft = { ...staleDraft, deductionReason: 'Synthetic deduction reason to reconcile' };
        await openNewerVersionOverStoredDraft(4, draft);

        expect(screen.getByText('Cash tips conflict')).toBeVisible();
        expect(screen.queryByText('Deduction conflict')).not.toBeInTheDocument();
        expect(screen.getByDisplayValue('Synthetic deduction reason to reconcile')).toBeVisible();
        expect(draftState.records.get(editKey)).toEqual(draft);
        recordAuthSession('SIGNED_OUT', null);
      });
    });

    describe('legacy pending save reconciliation', () => {
      const legacyKey = '99999999-9999-4999-8999-999999999999';
      const newDraftKey = `tipledger:${authenticatedUserId}:${householdId}:new`;
      const plannedDraftKey = `tipledger:${authenticatedUserId}:${householdId}:planned-plan-1`;

      function seedLegacySessionStorage(
        draftKey: string,
        command: Record<string, unknown>,
        revisions?: Record<string, { idempotencyKey: string; revision: number }>,
      ) {
        sessionStorage.setItem(
          'tipledger.pending-shift.v1',
          JSON.stringify({
            sessionId: 'shift-test-session',
            userId: authenticatedUserId,
            commands: {
              [draftKey]: command,
            },
            ...(revisions ? { revisions } : {}),
          }),
        );
      }

      it('settles an already-committed legacy create via lookup_completed_shift_save, preserves unowned draft, and blocks silent duplicate resubmission on reopen', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        const legacyCommand = {
          householdId,
          workDate: '2026-08-08',
          expectedVersion: 0,
          idempotencyKey: legacyKey,
          segments: [{ startMinute: 1020, endMinute: 1310, role: 'normal' as const }],
          dueBackCents: 12500,
          cashCents: 2000,
          deductionCents: 0,
          deductionReason: null,
          note: null,
        };
        const valueIdenticalCompetingDraft = {
          workDate: '2026-08-08',
          segments: [{ start: '17:00', end: '21:50', role: 'normal' as const }],
          dueBack: '125.00',
          cash: '20.00',
          deduction: '',
          deductionReason: '',
          note: '',
        };
        // No bound draftRevision in legacy sessionStorage: another tab's draft (even value-identical) must be preserved.
        draftState.records.set(newDraftKey, valueIdenticalCompetingDraft);
        draftState.revisions.set(newDraftKey, 1002);
        seedLegacySessionStorage(newDraftKey, legacyCommand);
        const committed = savedShift({ dueBackCents: 12500, cashCents: 2000 });
        supabase.rpc.mockResolvedValueOnce({ status: 200, data: { status: 'found', shift: committed }, error: null });

        const first = renderForm();
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));

        await screen.findByText('Shift saved');
        expect(supabase.rpc).toHaveBeenCalledTimes(1);
        expect(supabase.rpc).toHaveBeenCalledWith('lookup_completed_shift_save', { p_command: legacyCommand });
        expect(sessionStorage.getItem('tipledger.pending-shift.v1')).toBeNull();
        expect(draftState.records.get(newDraftKey)).toEqual(valueIdenticalCompetingDraft);
        expect(draftState.revisions.get(newDraftKey)).toBe(1002);
        first.unmount();

        // Reopening Add shift while revision 1002 is still on disk warns and disables Save until discarded or kept.
        renderForm();
        await screen.findByText(/A shift matching this draft was already saved/i);
        expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();

        // Discarding clears exact revision 1002 and starts fresh.
        fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
        await waitFor(() => expect(draftState.records.has(newDraftKey)).toBe(false));
        expect(screen.queryByText(/A shift matching this draft was already saved/i)).not.toBeInTheDocument();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('preserves legacy retry state on 55000, 404/PGRST202, and bodyless 204/404, then reconciles once lookup succeeds', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        const legacyCommand = {
          householdId,
          workDate: '2026-08-08',
          expectedVersion: 0,
          idempotencyKey: legacyKey,
          segments: [{ startMinute: 1020, endMinute: 1310, role: 'normal' as const }],
          dueBackCents: 15500,
          cashCents: 0,
          deductionCents: 0,
          deductionReason: null,
          note: null,
        };
        seedLegacySessionStorage(newDraftKey, legacyCommand);
        const committed = savedShift({ dueBackCents: 15500, cashCents: 0 });
        supabase.rpc
          .mockResolvedValueOnce({
            status: 400,
            data: null,
            error: { code: '55000', message: 'shift write cutoff is not active; wait for cutover drain before retrying' },
          })
          .mockResolvedValueOnce({
            status: 404,
            data: null,
            error: { code: 'PGRST202', message: 'Could not find the function public.lookup_completed_shift_save' },
          })
          .mockResolvedValueOnce({
            status: 204,
            data: null,
            error: null,
          })
          .mockResolvedValueOnce({ status: 200, data: { status: 'found', shift: committed }, error: null });

        renderForm();
        for (let attempt = 0; attempt < 3; attempt += 1) {
          fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
          await screen.findByRole('alert');
          expect(screen.getByRole('button', { name: 'Retry shift save' })).toBeVisible();
          expect(screen.queryByRole('button', { name: 'Save shift' })).not.toBeInTheDocument();
          expect(sessionStorage.getItem('tipledger.pending-shift.v1')).toContain(legacyKey);
        }

        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText('Shift saved');
        expect(supabase.rpc).toHaveBeenCalledTimes(4);
        expect(supabase.rpc).toHaveBeenNthCalledWith(4, 'lookup_completed_shift_save', { p_command: legacyCommand });
        expect(sessionStorage.getItem('tipledger.pending-shift.v1')).toBeNull();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('persists recovered values durably before forgetting legacy sessionStorage on a post-cutoff confirmed miss, and unlocks v2 save', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        const legacyCommand = {
          householdId,
          workDate: '2026-08-08',
          expectedVersion: 0,
          idempotencyKey: legacyKey,
          segments: [{ startMinute: 1020, endMinute: 1310, role: 'normal' as const }],
          dueBackCents: 15500,
          cashCents: 0,
          deductionCents: 0,
          deductionReason: null,
          note: null,
        };
        // No draft in IndexedDB (original autosave failed); sessionStorage holds the only durable copy.
        seedLegacySessionStorage(newDraftKey, legacyCommand);
        const saved = savedShift({ dueBackCents: 15500, cashCents: 0 });
        supabase.rpc
          .mockResolvedValueOnce({ status: 200, data: { status: 'not_found', minClientContractVersion: 2 }, error: null })
          .mockResolvedValueOnce({ data: saved, error: null });

        const first = renderForm();
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));

        await screen.findByText(/The earlier save did not complete before cutover/);
        // Recovered values were written to IndexedDB before forgetting sessionStorage.
        expect(draftState.records.get(newDraftKey)).toMatchObject({ dueBack: '155.00' });
        expect(sessionStorage.getItem('tipledger.pending-shift.v1')).toBeNull();

        // Close and reopen before clicking Save: values survive via IndexedDB!
        first.unmount();
        renderForm();
        await waitFor(() => expect(screen.getByLabelText('Due-back tips')).toHaveValue('155.00'));

        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByText('Shift saved');

        expect(supabase.rpc).toHaveBeenCalledTimes(2);
        expect(supabase.rpc.mock.calls[0]).toEqual(['lookup_completed_shift_save', { p_command: legacyCommand }]);
        expect(supabase.rpc.mock.calls[1][0]).toBe('save_shift');
        const v2Cmd = supabase.rpc.mock.calls[1][1].p_command;
        expect(v2Cmd).toMatchObject({
          clientContractVersion: 2,
          dueBackCents: 15500,
        });
        expect(v2Cmd.idempotencyKey).not.toBe(legacyKey);
        expect(sessionStorage.getItem('tipledger.pending-shift.v1')).toBeNull();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('retains sessionStorage backup on confirmed miss when IndexedDB cannot persist the recovered values', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        const legacyCommand = {
          householdId,
          workDate: '2026-08-08',
          expectedVersion: 0,
          idempotencyKey: legacyKey,
          segments: [{ startMinute: 1020, endMinute: 1310, role: 'normal' as const }],
          dueBackCents: 15500,
          cashCents: 0,
          deductionCents: 0,
          deductionReason: null,
          note: null,
        };
        draftState.saveMode = 'unavailable';
        seedLegacySessionStorage(newDraftKey, legacyCommand);
        supabase.rpc.mockResolvedValueOnce({ status: 200, data: { status: 'not_found', minClientContractVersion: 2 }, error: null });

        const first = renderForm();
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText(/The earlier save did not complete before cutover/);
        expect(sessionStorage.getItem('tipledger.pending-shift.v1')).toContain(legacyKey);
        first.unmount();

        // Reopen without saving: values are still intact from sessionStorage!
        const second = renderForm();
        expect(screen.getByLabelText('Due-back tips')).toHaveValue('155.00');
        // After a confirmed miss when sessionStorage backup is retained, clicking Save shift proceeds directly to v2 save.
        supabase.rpc
          .mockResolvedValueOnce({ status: 200, data: { status: 'not_found', minClientContractVersion: 2 }, error: null })
          .mockResolvedValueOnce({ data: savedShift({ dueBackCents: 15500, cashCents: 0 }), error: null });
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText(/The earlier save did not complete before cutover/);
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByText('Shift saved');
        expect(supabase.rpc).toHaveBeenLastCalledWith('save_shift', expect.objectContaining({
          p_command: expect.objectContaining({ clientContractVersion: 2, dueBackCents: 15500 }),
        }));
        second.unmount();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('enters conflict review instead of overwriting a newer version when a legacy edit misses lookup after cutover', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        const shiftV5 = savedShift({
          id: '44444444-4444-4444-8444-444444444444',
          version: 5,
          dueBackCents: 11000,
          cashCents: 2000,
        });
        const editDraftKey = `tipledger:${authenticatedUserId}:${householdId}:${shiftV5.id}`;
        const legacyEditCommand = {
          householdId,
          shiftId: shiftV5.id,
          workDate: '2026-08-08',
          expectedVersion: 4,
          idempotencyKey: legacyKey,
          segments: [{ startMinute: 1020, endMinute: 1310, role: 'normal' as const }],
          dueBackCents: 15000,
          cashCents: 2000,
          deductionCents: 0,
          deductionReason: null,
          note: null,
        };
        seedLegacySessionStorage(editDraftKey, legacyEditCommand);
        supabase.rpc.mockResolvedValueOnce({ status: 200, data: { status: 'not_found', minClientContractVersion: 2 }, error: null });

        renderForm({ initialShift: shiftV5 });
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));

        await screen.findByText(/Due-back tips conflict/i);
        expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
        expect(supabase.rpc).toHaveBeenCalledTimes(1);
        expect(supabase.rpc).toHaveBeenCalledWith('lookup_completed_shift_save', { p_command: legacyEditCommand });
        recordAuthSession('SIGNED_OUT', null);
      });

      it('does not attach a restored edit review draftRevision to an unbound legacy retry after a lookup error', async () => {
        const auth = recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        const shiftV5 = savedShift({
          id: '44444444-4444-4444-8444-444444444444',
          version: 5,
          dueBackCents: 11000,
          cashCents: 2000,
        });
        const editDraftKey = `tipledger:${authenticatedUserId}:${householdId}:${shiftV5.id}`;
        const otherTabDraft = {
          workDate: '2026-08-08',
          segments: [{ start: '17:00', end: '21:50', role: 'normal' as const }],
          dueBack: '222.00',
          cash: '20.00',
          deduction: '',
          deductionReason: '',
          note: 'other-tab',
        };
        draftState.records.set(editDraftKey, otherTabDraft);
        draftState.revisions.set(editDraftKey, 1005);
        draftState.baseVersions.set(editDraftKey, 5);
        sessionStorage.setItem(
          'tipledger.shift-edit-review.v1',
          JSON.stringify({
            sessionId: 'shift-test-session',
            userId: authenticatedUserId,
            authGeneration: auth.generation,
            reviews: {
              [editDraftKey]: {
                ownerId: 'owner-1',
                householdId,
                shiftId: shiftV5.id,
                rejectedVersion: 4,
                baseline: shiftV5,
                values: otherTabDraft,
                remaining: ['dueBack'],
                draftRevision: 1005,
                editedInSession: false,
              },
            },
          }),
        );
        const legacyEditCommand = {
          householdId,
          shiftId: shiftV5.id,
          workDate: '2026-08-08',
          expectedVersion: 4,
          idempotencyKey: legacyKey,
          segments: [{ startMinute: 1020, endMinute: 1310, role: 'normal' as const }],
          dueBackCents: 15000,
          cashCents: 2000,
          deductionCents: 0,
          deductionReason: null,
          note: null,
        };
        seedLegacySessionStorage(editDraftKey, legacyEditCommand);
        const committed = savedShift({ id: shiftV5.id, version: 5, dueBackCents: 15000, cashCents: 2000 });
        supabase.rpc
          .mockResolvedValueOnce({
            status: 404,
            data: null,
            error: { code: 'PGRST202', message: 'missing function' },
          })
          .mockResolvedValueOnce({ status: 200, data: { status: 'found', shift: committed }, error: null });

        renderForm({ initialShift: shiftV5 });
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText(/Unable to confirm whether this shift was saved/i);

        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText('Shift saved');

        // Unrelated revision 1005 must NOT have been bound or deleted!
        expect(draftState.records.get(editDraftKey)).toEqual(otherTabDraft);
        expect(draftState.revisions.get(editDraftKey)).toBe(1005);
        recordAuthSession('SIGNED_OUT', null);
      });

      it('clears only the exact bound draft revision on retry and preserves a competing tab value-identical newer revision', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        const v2PendingKey = '88888888-8888-4888-8888-888888888888';
        const v2Command = {
          householdId,
          workDate: '2026-08-08',
          expectedVersion: 0,
          idempotencyKey: v2PendingKey,
          clientContractVersion: 2,
          segments: [{ startMinute: 1020, endMinute: 1310, role: 'normal' as const }],
          dueBackCents: 15500,
          cashCents: 0,
          deductionCents: 0,
          deductionReason: null,
          note: null,
        };
        const identicalDraft = {
          workDate: '2026-08-08',
          segments: [{ start: '17:00', end: '21:50', role: 'normal' as const }],
          dueBack: '155.00',
          cash: '',
          deduction: '',
          deductionReason: '',
          note: '',
        };
        // Tab 1 bound rev 1001 using the real `revisions` storage shape, then Tab 2 saved an identical-value draft at rev 1002.
        draftState.records.set(newDraftKey, identicalDraft);
        draftState.revisions.set(newDraftKey, 1002);
        seedLegacySessionStorage(newDraftKey, v2Command, {
          [newDraftKey]: { idempotencyKey: v2PendingKey, revision: 1001 },
        });
        supabase.rpc.mockResolvedValueOnce({ data: savedShift({ dueBackCents: 15500, cashCents: 0 }), error: null });

        renderForm();
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText('Shift saved');

        expect(sessionStorage.getItem('tipledger.pending-shift.v1')).toBeNull();
        expect(draftState.records.get(newDraftKey)).toEqual(identicalDraft);
        expect(draftState.revisions.get(newDraftKey)).toBe(1002);
        recordAuthSession('SIGNED_OUT', null);
      });

      it('retains pending retry when post-save clear AND verification inspectDraft both fail', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        const v2PendingKey = '77777777-7777-4777-8777-777777777777';
        const v2Command = {
          householdId,
          workDate: '2026-08-08',
          expectedVersion: 0,
          idempotencyKey: v2PendingKey,
          clientContractVersion: 2,
          segments: [{ startMinute: 1020, endMinute: 1310, role: 'normal' as const }],
          dueBackCents: 15500,
          cashCents: 0,
          deductionCents: 0,
          deductionReason: null,
          note: null,
        };
        const survivingDraft = {
          workDate: '2026-08-08',
          segments: [{ start: '17:00', end: '21:50', role: 'normal' as const }],
          dueBack: '155.00',
          cash: '',
          deduction: '',
          deductionReason: '',
          note: '',
        };
        draftState.records.set(newDraftKey, survivingDraft);
        draftState.revisions.set(newDraftKey, 1001);
        seedLegacySessionStorage(newDraftKey, v2Command, {
          [newDraftKey]: { idempotencyKey: v2PendingKey, revision: 1001 },
        });
        supabase.rpc.mockResolvedValueOnce({ data: savedShift({ dueBackCents: 15500, cashCents: 0 }), error: null });

        renderForm();
        draftState.clearUnavailable = true;
        draftState.loadUnavailable = true;
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText('Shift saved');

        // Because verification read failed (unavailable), sessionStorage MUST retain the retry command!
        expect(sessionStorage.getItem('tipledger.pending-shift.v1')).toContain(v2PendingKey);
        expect(draftState.records.get(newDraftKey)).toEqual(survivingDraft);
        recordAuthSession('SIGNED_OUT', null);
      });

      it('prevents a stale tab from overwriting or resurrecting another tab draft on new and planned keys (including empty-form create-after-clear)', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        const originalDraft = {
          workDate: '2026-08-08',
          segments: [{ start: '17:00', end: '21:50', role: 'normal' as const }],
          dueBack: '120.00',
          cash: '',
          deduction: '',
          deductionReason: '',
          note: '',
        };
        draftState.records.set(plannedDraftKey, originalDraft);
        draftState.revisions.set(plannedDraftKey, 1001);

        const view1 = renderForm({
          prefill: { plannedShiftId: 'plan-1', workDate: '2026-08-08', start: '17:00', end: '21:50' },
        });
        await waitFor(() => expect(screen.getByLabelText('Due-back tips')).toHaveValue('120.00'));

        // Another tab updates the planned draft to revision 1002.
        const tab2Draft = { ...originalDraft, dueBack: '310.00' };
        draftState.records.set(plannedDraftKey, tab2Draft);
        draftState.revisions.set(plannedDraftKey, 1002);

        fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '125.00' } });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 450));
        });
        expect(draftState.records.get(plannedDraftKey)).toEqual(tab2Draft);
        expect(draftState.revisions.get(plannedDraftKey)).toBe(1002);

        // Another tab deletes the planned draft after saving; stale tab must not resurrect it.
        draftState.records.delete(plannedDraftKey);
        draftState.revisions.delete(plannedDraftKey);
        draftState.tombstones.set(plannedDraftKey, 1002);
        fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '130.00' } });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 450));
        });
        expect(draftState.records.has(plannedDraftKey)).toBe(false);
        view1.unmount();

        // Empty-form create-after-clear (Finding #6): Tab A opens empty :new (clearedAt=0),
        // Tab B creates and clears :new (tombstone=2001), Tab A's held autosave must NOT recreate it.
        const gate = deferred<void>();
        draftState.saveGate = gate.promise;
        renderForm();
        await act(async () => {
          await Promise.resolve();
        });
        fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '125.00' } });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 450));
        });
        draftState.tombstones.set(newDraftKey, 2001);
        gate.resolve();
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 50));
        });
        expect(draftState.records.has(newDraftKey)).toBe(false);
        recordAuthSession('SIGNED_OUT', null);
      });

      it('retains retry when reconciled notice localStorage write fails, keeps notice on failed Discard, and retires cross-key legacy backup on planned v2 save', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        const legacyCommand = {
          householdId,
          workDate: '2026-08-08',
          expectedVersion: 0,
          idempotencyKey: legacyKey,
          segments: [{ startMinute: 1020, endMinute: 1310, role: 'normal' as const }],
          dueBackCents: 12500,
          cashCents: 2000,
          deductionCents: 0,
          deductionReason: null,
          note: null,
        };
        const matchingDraft = {
          workDate: '2026-08-08',
          segments: [{ start: '17:00', end: '21:50', role: 'normal' as const }],
          dueBack: '125.00',
          cash: '20.00',
          deduction: '',
          deductionReason: '',
          note: '',
        };
        // 1. Quota error writing reconciled notice retains sessionStorage retry instead of swallowing it.
        draftState.records.set(newDraftKey, matchingDraft);
        draftState.revisions.set(newDraftKey, 1002);
        seedLegacySessionStorage(newDraftKey, legacyCommand);
        const setItemSpy = vi.spyOn(window.localStorage, 'setItem').mockImplementationOnce(() => {
          throw new Error('QuotaExceededError');
        });
        supabase.rpc.mockResolvedValueOnce({ status: 200, data: { status: 'found', shift: savedShift({ dueBackCents: 12500, cashCents: 2000 }) }, error: null });
        const q1 = renderForm();
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText('Shift saved');
        expect(sessionStorage.getItem('tipledger.pending-shift.v1')).toContain(legacyKey);
        setItemSpy.mockRestore();
        q1.unmount();

        // 2. When notice succeeds, failed Discard draft keeps notice active & Save shift disabled.
        supabase.rpc.mockResolvedValueOnce({ status: 200, data: { status: 'found', shift: savedShift({ dueBackCents: 12500, cashCents: 2000 }) }, error: null });
        const q2 = renderForm();
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText('Shift saved');
        expect(sessionStorage.getItem('tipledger.pending-shift.v1')).toBeNull();
        q2.unmount();

        draftState.clearUnavailable = true;
        const q3 = renderForm();
        await screen.findByText(/A shift matching this draft was already saved/i);
        fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
        await screen.findByText(/Unable to discard the saved draft/i);
        expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
        q3.unmount();
        draftState.clearUnavailable = false;
        draftState.records.clear();
        draftState.revisions.clear();
        window.localStorage.clear();

        // 3. Cross-key planned recovery with failing IndexedDB retires generic :new legacy backup once v2 save starts/succeeds.
        draftState.saveMode = 'unavailable';
        seedLegacySessionStorage(newDraftKey, legacyCommand);
        supabase.rpc
          .mockResolvedValueOnce({ status: 200, data: { status: 'not_found', minClientContractVersion: 2 }, error: null })
          .mockResolvedValueOnce({ data: savedShift({ dueBackCents: 12500, cashCents: 2000 }), error: null });
        const q4 = renderForm({
          prefill: { plannedShiftId: 'plan-1', workDate: '2026-08-08', start: '17:00', end: '21:50' },
        });
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText(/The earlier save did not complete before cutover/i);
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByText('Shift saved');
        expect(sessionStorage.getItem('tipledger.pending-shift.v1')).toBeNull();
        q4.unmount();
        recordAuthSession('SIGNED_OUT', null);
      });

      it('fails closed on empty-form autosave after initial inspectDraft fails and another tab creates and clears the key', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        draftState.loadUnavailable = true;
        renderForm();
        await act(async () => {
          await Promise.resolve();
        });
        // Storage recovers after Tab B created and cleared the key (tombstone 3001).
        draftState.loadUnavailable = false;
        draftState.tombstones.set(newDraftKey, 3001);
        fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '125.00' } });
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 450));
        });
        expect(draftState.records.has(newDraftKey)).toBe(false);
        recordAuthSession('SIGNED_OUT', null);
      });

      it('matches semantically equivalent unformatted amounts (125 vs 125.00) when tagging reconciled drafts and preserves cross-key backup on sessionStorage quota error', async () => {
        recordAuthSession('SIGNED_IN', authenticatedUserId, 'shift-test-session');
        const legacyCommand = {
          householdId,
          workDate: '2026-08-08',
          expectedVersion: 0,
          idempotencyKey: legacyKey,
          segments: [{ startMinute: 1020, endMinute: 1310, role: 'normal' as const }],
          dueBackCents: 12500,
          cashCents: 2000,
          deductionCents: 0,
          deductionReason: null,
          note: null,
        };
        const unformattedMatchingDraft = {
          workDate: '2026-08-08',
          segments: [{ start: '17:00', end: '21:50', role: 'normal' as const }],
          dueBack: '125',
          cash: '20',
          deduction: '',
          deductionReason: '',
          note: '',
        };
        draftState.records.set(newDraftKey, unformattedMatchingDraft);
        draftState.revisions.set(newDraftKey, 1002);
        seedLegacySessionStorage(newDraftKey, legacyCommand);
        supabase.rpc.mockResolvedValueOnce({ status: 200, data: { status: 'found', shift: savedShift({ dueBackCents: 12500, cashCents: 2000 }) }, error: null });

        const s1 = renderForm();
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText('Shift saved');
        s1.unmount();

        const s2 = renderForm();
        await screen.findByText(/A shift matching this draft was already saved/i);
        expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
        // When another tab already cleared the tagged draft before Discard draft is clicked,
        // Discard draft still observes the existing tombstone so subsequent fresh typing autosaves.
        draftState.records.delete(newDraftKey);
        draftState.revisions.delete(newDraftKey);
        draftState.tombstones.set(newDraftKey, 1002);
        fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
        await waitFor(() => expect(screen.queryByText(/A shift matching this draft was already saved/i)).not.toBeInTheDocument());
        fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '88.00' } });
        await waitFor(() => expect(draftState.records.get(newDraftKey)).toMatchObject({ dueBack: '88.00' }));
        s2.unmount();
        draftState.records.clear();
        draftState.revisions.clear();
        draftState.tombstones.clear();
        window.localStorage.clear();

        // Cross-key atomic swap: if sessionStorage.setItem throws when writing planned v2 command,
        // the form fails closed BEFORE calling save_shift and preserves the generic :new backup!
        draftState.saveMode = 'unavailable';
        seedLegacySessionStorage(newDraftKey, legacyCommand);
        supabase.rpc.mockClear();
        supabase.rpc
          .mockResolvedValueOnce({ status: 200, data: { status: 'not_found', minClientContractVersion: 2 }, error: null });

        const s3 = renderForm({
          prefill: { plannedShiftId: 'plan-1', workDate: '2026-08-08', start: '17:00', end: '21:50' },
        });
        fireEvent.click(screen.getByRole('button', { name: 'Retry shift save' }));
        await screen.findByText(/The earlier save did not complete before cutover/i);
        const ssSpy = vi.spyOn(Object.getPrototypeOf(window.sessionStorage), 'setItem').mockImplementation(() => {
          throw new Error('QuotaExceededError');
        });
        fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
        await screen.findByText(/Unable to update local recovery storage before saving/i);
        ssSpy.mockRestore();
        expect(supabase.rpc).toHaveBeenCalledTimes(1);
        expect(sessionStorage.getItem('tipledger.pending-shift.v1')).toContain(legacyKey);
        s3.unmount();
        recordAuthSession('SIGNED_OUT', null);
      });
    });
  });
});
