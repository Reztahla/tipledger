import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode, useLayoutEffect, useState } from 'react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const supabase = vi.hoisted(() => ({ rpc: vi.fn() }));
const shiftQueries = vi.hoisted(() => ({ listShifts: vi.fn() }));
const wageRates = vi.hoisted(() => ({ useWageRates: vi.fn() }));
const lastShift = vi.hoisted(() => ({ useLastShift: vi.fn() }));

vi.mock('../../db/client', () => ({ supabase }));
vi.mock('../../db/shiftQueries', () => shiftQueries);
vi.mock('./useWageRates', () => wageRates);
vi.mock('./useLastShift', () => lastShift);

import { ShiftForm } from './ShiftForm';
import type { SavedShift } from '../../db/shifts';
import type { ShiftSummary } from '../../db/shiftQueries';

const householdId = '00000000-0000-0000-0000-000000000100';
const shiftId = '00000000-0000-0000-0000-000000000200';
const userId = '00000000-0000-0000-0000-000000000001';

function makeSavedShift(overrides: Partial<SavedShift> = {}): SavedShift {
  return {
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
    ...overrides,
  };
}

function makeShiftSummary(overrides: Partial<ShiftSummary> = {}): ShiftSummary {
  return {
    id: shiftId,
    workDate: '2026-08-07',
    status: 'active',
    durationMinutes: 290,
    grossWageCents: 4833,
    totalTipCents: 15144,
    netRecordedEarningsCents: 19977,
    version: 1,
    roleKind: 'normal',
    corrected: false,
    payoutState: 'outstanding',
    provenance: 'manual',
    ...overrides,
  };
}

function enterValidNormalShift() {
  fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '17:00' } });
  fireEvent.change(screen.getByLabelText('End time'), { target: { value: '21:50' } });
}

function CommitPhaseCallbackSwapHarness({
  originalOnSaved,
  currentOnSaved,
  onReplacementReady,
  resolvePendingSave,
}: {
  originalOnSaved: (shift: SavedShift) => void;
  currentOnSaved: (shift: SavedShift) => void;
  onReplacementReady: (replace: () => void) => void;
  resolvePendingSave: () => void;
}) {
  const [usesCurrentCallback, setUsesCurrentCallback] = useState(false);

  useLayoutEffect(() => {
    onReplacementReady(() => setUsesCurrentCallback(true));
  }, [onReplacementReady]);

  useLayoutEffect(() => {
    if (usesCurrentCallback) {
      resolvePendingSave();
    }
  }, [resolvePendingSave, usesCurrentCallback]);

  return (
    <ShiftForm
      householdId={householdId}
      onSaved={usesCurrentCallback ? currentOnSaved : originalOnSaved}
    />
  );
}

describe('ShiftForm', () => {
  beforeEach(() => {
    vi.setSystemTime(new Date('2026-08-08T18:00:00.000Z'));
    vi.clearAllMocks();
    supabase.rpc.mockResolvedValue({ data: makeSavedShift(), error: null });
    shiftQueries.listShifts.mockResolvedValue([]);
    lastShift.useLastShift.mockReturnValue({ data: undefined });
    wageRates.useWageRates.mockReturnValue({
      isPending: false,
      data: [
        { role: 'normal', rateCentsPerHour: 1000, effectiveFrom: '2000-01-01', effectiveTo: null },
        { role: 'supervisor', rateCentsPerHour: 1200, effectiveFrom: '2000-01-01', effectiveTo: null },
      ],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('defaults the visible first segment to normal', () => {
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);

    expect(screen.getByRole('radio', { name: /^Normal\b/ })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Open work date calendar' })).toBeVisible();
    expect(screen.getByLabelText('Due-back tips')).toBeVisible();
    expect(screen.getByLabelText('Cash tips')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
  });

  it('dates a shift logged after midnight on the day it started', () => {
    // 01:30 MDT on Friday, right after a Thursday closing shift.
    vi.setSystemTime(new Date('2026-10-16T07:30:00.000Z'));
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);

    expect(screen.getByRole('button', { name: 'Open work date calendar' })).toHaveTextContent('Thursday, October 15, 2026');
  });

  it('prefills a planned shift and saves it through the unchanged save_shift command', async () => {
    const onSaved = vi.fn();
    render(
      <ShiftForm
        householdId={householdId}
        onSaved={onSaved}
        prefill={{ plannedShiftId: '00000000-0000-0000-0000-000000000601', workDate: '2026-08-06', start: '17:00', end: '21:50' }}
      />,
    );

    expect(screen.getByRole('button', { name: 'Open work date calendar' })).toHaveTextContent('Thursday, August 6, 2026');
    expect(screen.getByLabelText('Start time')).toHaveValue('17:00');
    expect(screen.getByLabelText('End time')).toHaveValue('21:50');
    expect(screen.getByRole('radio', { name: /^Normal\b/ })).toBeChecked();

    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '151.44' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(supabase.rpc).toHaveBeenCalledWith('save_shift', {
      p_command: expect.objectContaining({
        householdId,
        workDate: '2026-08-06',
        expectedVersion: 0,
        segments: [{ startMinute: 1020, endMinute: 1310, role: 'normal' }],
        dueBackCents: 15144,
        cashCents: 0,
      }),
    });
  });

  describe('Same as last shift', () => {
    const splitShift = {
      workDate: '2026-08-06',
      segments: [
        { start: '11:00', end: '15:00', role: 'normal' as const },
        { start: '17:00', end: '22:30', role: 'supervisor' as const },
      ],
    };

    it('copies the last shift’s times and roles into Add shift, keeping the work date and tips', async () => {
      const onSaved = vi.fn();
      lastShift.useLastShift.mockReturnValue({ data: splitShift });
      render(<ShiftForm householdId={householdId} onSaved={onSaved} />);

      expect(lastShift.useLastShift).toHaveBeenCalledWith(householdId, true);
      const copy = screen.getByRole('button', { name: 'Same as last shift' });
      expect(copy).toHaveAccessibleDescription('Thursday, August 6 · 11:00–15:00, 17:00–22:30');

      fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '80.25' } });
      fireEvent.click(copy);

      expect(screen.getByLabelText('Start time')).toHaveValue('11:00');
      expect(screen.getByLabelText('End time')).toHaveValue('15:00');
      expect(screen.getByRole('radio', { name: /^Normal\b/ })).toBeChecked();
      expect(screen.getByLabelText('Second segment start time')).toHaveValue('17:00');
      expect(screen.getByLabelText('Second segment end time')).toHaveValue('22:30');
      expect(screen.getByRole('radio', { name: /^Second segment supervisor\b/ })).toBeChecked();
      expect(screen.getByRole('button', { name: 'Open work date calendar' })).toHaveTextContent('Saturday, August 8, 2026');
      expect(screen.getByLabelText('Due-back tips')).toHaveValue('80.25');
      expect(screen.getByLabelText('Cash tips')).toHaveValue('');

      fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(supabase.rpc).toHaveBeenCalledWith('save_shift', {
        p_command: expect.objectContaining({
          householdId,
          workDate: '2026-08-08',
          expectedVersion: 0,
          segments: [
            { startMinute: 660, endMinute: 900, role: 'normal' },
            { startMinute: 1020, endMinute: 1350, role: 'supervisor' },
          ],
          dueBackCents: 8025,
          cashCents: 0,
          deductionCents: 0,
          deductionReason: null,
          note: null,
        }),
      });
    });

    it('replaces a second segment with a one-segment last shift', async () => {
      const user = userEvent.setup();
      lastShift.useLastShift.mockReturnValue({ data: { workDate: '2026-08-07', segments: [{ start: '16:30', end: '23:00', role: 'normal' }] } });
      render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);

      await user.click(screen.getByRole('button', { name: 'Add segment' }));
      expect(screen.getByLabelText('Second segment start time')).toBeVisible();
      await user.click(screen.getByRole('button', { name: 'Same as last shift' }));

      expect(screen.getByLabelText('Start time')).toHaveValue('16:30');
      expect(screen.getByLabelText('End time')).toHaveValue('23:00');
      expect(screen.queryByLabelText('Second segment start time')).not.toBeInTheDocument();
    });

    it('is offered only in Add shift, even when a copy is cached', () => {
      lastShift.useLastShift.mockReturnValue({ data: splitShift });
      const { unmount } = render(<ShiftForm householdId={householdId} initialShift={makeSavedShift()} onSaved={vi.fn()} />);
      expect(screen.queryByRole('button', { name: 'Same as last shift' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Last times' })).not.toBeInTheDocument();
      expect(lastShift.useLastShift).toHaveBeenLastCalledWith(householdId, false);
      unmount();

      render(<ShiftForm householdId={householdId} onSaved={vi.fn()} prefill={{ plannedShiftId: '00000000-0000-0000-0000-000000000601', workDate: '2026-08-06', start: '17:00', end: '21:50' }} />);
      expect(screen.queryByRole('button', { name: 'Same as last shift' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Last times' })).not.toBeInTheDocument();
      expect(lastShift.useLastShift).toHaveBeenLastCalledWith(householdId, true);
    });

    it('offers nothing while the last shift loads, or when there is none to copy', () => {
      const { unmount } = render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
      expect(screen.queryByRole('button', { name: 'Same as last shift' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Last times' })).not.toBeInTheDocument();
      unmount();

      lastShift.useLastShift.mockReturnValue({ data: null });
      render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
      expect(screen.queryByRole('button', { name: 'Same as last shift' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Last times' })).not.toBeInTheDocument();
    });
  });

  describe('7shifts prefill quick-log', () => {
    it('prefills planned start/end with last-used role and auto-focuses Due-back tips', () => {
      lastShift.useLastShift.mockReturnValue({
        data: { workDate: '2026-08-05', segments: [{ start: '16:00', end: '22:00', role: 'supervisor' }] },
      });
      render(
        <ShiftForm
          householdId={householdId}
          onSaved={vi.fn()}
          prefill={{ plannedShiftId: '00000000-0000-0000-0000-000000000601', workDate: '2026-08-06', start: '17:00', end: '21:50' }}
        />,
      );

      expect(screen.getByLabelText('Start time')).toHaveValue('17:00');
      expect(screen.getByLabelText('End time')).toHaveValue('21:50');
      expect(screen.getByRole('radio', { name: /^Supervisor\b/ })).toBeChecked();
      const dueBack = screen.getByLabelText('Due-back tips');
      expect(dueBack).toHaveAttribute('inputmode', 'decimal');
      expect(dueBack).toHaveFocus();
    });

    it('defaults prefill role to normal when no last shift exists and applies async last-used role unless edited', async () => {
      const user = userEvent.setup();
      const prefill = { plannedShiftId: '00000000-0000-0000-0000-000000000602', workDate: '2026-08-06', start: '17:00', end: '21:50' };
      const { rerender } = render(<ShiftForm householdId={householdId} onSaved={vi.fn()} prefill={prefill} />);
      expect(screen.getByRole('radio', { name: /^Normal\b/ })).toBeChecked();

      lastShift.useLastShift.mockReturnValue({
        data: { workDate: '2026-08-05', segments: [{ start: '16:00', end: '22:00', role: 'supervisor' }] },
      });
      rerender(<ShiftForm householdId={householdId} onSaved={vi.fn()} prefill={prefill} />);
      expect(screen.getByRole('radio', { name: /^Supervisor\b/ })).toBeChecked();

      await user.click(screen.getByRole('radio', { name: /^Normal\b/ }));
      rerender(<ShiftForm householdId={householdId} onSaved={vi.fn()} prefill={prefill} />);
      expect(screen.getByRole('radio', { name: /^Normal\b/ })).toBeChecked();
    });
  });

  describe('Last times chip', () => {
    it('fills last shift times and roles in one tap on a blank new shift and hides once filled', async () => {
      const user = userEvent.setup();
      lastShift.useLastShift.mockReturnValue({
        data: { workDate: '2026-08-07', segments: [{ start: '16:30', end: '23:00', role: 'supervisor' }] },
      });
      render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);

      const chip = screen.getByRole('button', { name: 'Last times' });
      expect(chip).toBeVisible();
      expect(chip).toHaveClass('chip');

      fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '45.00' } });
      await user.click(chip);

      expect(screen.getByLabelText('Start time')).toHaveValue('16:30');
      expect(screen.getByLabelText('End time')).toHaveValue('23:00');
      expect(screen.getByRole('radio', { name: /^Supervisor\b/ })).toBeChecked();
      expect(screen.getByLabelText('Due-back tips')).toHaveValue('45.00');
      expect(screen.queryByRole('button', { name: 'Last times' })).not.toBeInTheDocument();
    });

    it('hides once a start time is typed on a new shift', () => {
      lastShift.useLastShift.mockReturnValue({
        data: { workDate: '2026-08-07', segments: [{ start: '16:30', end: '23:00', role: 'normal' }] },
      });
      render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);

      expect(screen.getByRole('button', { name: 'Last times' })).toBeVisible();
      fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '17:00' } });
      expect(screen.queryByRole('button', { name: 'Last times' })).not.toBeInTheDocument();
    });
  });

  describe('Split shift helper', () => {
    it('splits a daytime range at a chosen handoff time into normal and supervisor segments', async () => {
      const user = userEvent.setup();
      const onSaved = vi.fn();
      render(<ShiftForm householdId={householdId} onSaved={onSaved} />);

      expect(screen.queryByRole('button', { name: 'Split shift' })).not.toBeInTheDocument();

      fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '16:00' } });
      fireEvent.change(screen.getByLabelText('End time'), { target: { value: '22:00' } });

      await user.click(screen.getByRole('button', { name: 'Split shift' }));
      const handoff = screen.getByLabelText('Handoff time');
      expect(handoff).toHaveValue('19:00');

      fireEvent.change(handoff, { target: { value: '18:30' } });
      await user.click(screen.getByRole('button', { name: 'Apply split' }));

      expect(screen.getByLabelText('Start time')).toHaveValue('16:00');
      expect(screen.getByLabelText('End time')).toHaveValue('18:30');
      expect(screen.getByRole('radio', { name: /^Normal\b/ })).toBeChecked();
      expect(screen.getByLabelText('Second segment start time')).toHaveValue('18:30');
      expect(screen.getByLabelText('Second segment end time')).toHaveValue('22:00');
      expect(screen.getByRole('radio', { name: /^Second segment supervisor\b/ })).toBeChecked();
      expect(screen.queryByRole('button', { name: 'Split shift' })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Save shift' }));
      await waitFor(() => expect(onSaved).toHaveBeenCalled());
      expect(supabase.rpc).toHaveBeenCalledWith('save_shift', {
        p_command: expect.objectContaining({
          segments: [
            { startMinute: 960, endMinute: 1110, role: 'normal' },
            { startMinute: 1110, endMinute: 1320, role: 'supervisor' },
          ],
        }),
      });
    });

    it('splits an overnight range and rejects out-of-range handoff times', async () => {
      const user = userEvent.setup();
      render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);

      fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '18:00' } });
      fireEvent.change(screen.getByLabelText('End time'), { target: { value: '01:00' } });

      await user.click(screen.getByRole('button', { name: 'Split shift' }));
      const handoff = screen.getByLabelText('Handoff time');
      expect(handoff).toHaveValue('21:30');

      fireEvent.change(handoff, { target: { value: '18:00' } });
      expect(screen.getByText('Choose a handoff time between 18:00 and 01:00.')).toBeVisible();
      expect(screen.getByRole('button', { name: 'Apply split' })).toBeDisabled();

      fireEvent.change(handoff, { target: { value: '02:00' } });
      expect(screen.getByRole('button', { name: 'Apply split' })).toBeDisabled();

      fireEvent.change(handoff, { target: { value: '00:15' } });
      expect(screen.getByRole('button', { name: 'Apply split' })).toBeEnabled();
      await user.click(screen.getByRole('button', { name: 'Apply split' }));

      expect(screen.getByLabelText('Start time')).toHaveValue('18:00');
      expect(screen.getByLabelText('End time')).toHaveValue('00:15');
      expect(screen.getByLabelText('Second segment start time')).toHaveValue('00:15');
      expect(screen.getByLabelText('Second segment end time')).toHaveValue('01:00');
      expect(screen.getByRole('button', { name: 'Save shift' })).toBeEnabled();
    });

    it('closes the split helper on Cancel without modifying the segment', async () => {
      const user = userEvent.setup();
      render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);

      fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '17:00' } });
      fireEvent.change(screen.getByLabelText('End time'), { target: { value: '22:00' } });

      await user.click(screen.getByRole('button', { name: 'Split shift' }));
      expect(screen.getByLabelText('Handoff time')).toBeVisible();

      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByLabelText('Handoff time')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Second segment start time')).not.toBeInTheDocument();
      expect(screen.getByLabelText('Start time')).toHaveValue('17:00');
      expect(screen.getByLabelText('End time')).toHaveValue('22:00');
    });
  });

  it('leaves the end blank when a planned shift has no end time', () => {
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} prefill={{ plannedShiftId: '00000000-0000-0000-0000-000000000601', workDate: '2026-08-06', start: '17:00', end: '' }} />);

    expect(screen.getByLabelText('Start time')).toHaveValue('17:00');
    expect(screen.getByLabelText('End time')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
  });

  it('ignores a prefill when editing a saved shift', () => {
    render(
      <ShiftForm
        householdId={householdId}
        initialShift={makeSavedShift()}
        onSaved={vi.fn()}
        prefill={{ plannedShiftId: '00000000-0000-0000-0000-000000000601', workDate: '2026-08-01', start: '09:00', end: '10:00' }}
      />,
    );

    expect(screen.getByLabelText('Start time')).toHaveValue('17:00');
  });

  it('keeps an existing household balance out of the new-shift due-back input', () => {
    render(
      <>
        <p>Owed CAD $250.00</p>
        <ShiftForm householdId={householdId} onSaved={vi.fn()} />
      </>,
    );

    const dueBack = screen.getByLabelText('Due-back tips');
    expect(dueBack).toHaveValue('');
    expect(dueBack).not.toHaveAttribute('aria-describedby');
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('keeps explicit zero valid and distinguishes this shift due-back amount in the preview', () => {
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
    enterValidNormalShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '0' } });

    expect(screen.getByRole('button', { name: 'Save shift' })).toBeEnabled();
    expect(screen.getByLabelText('Shift preview')).toHaveTextContent('Due-back tips$0.00');
  });

  it('switches the primary segment to the supervisor role', async () => {
    const user = userEvent.setup();
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);

    await user.click(screen.getByRole('radio', { name: /^Supervisor\b/ }));

    expect(screen.getByRole('radio', { name: /^Supervisor\b/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: /^Normal\b/ })).not.toBeChecked();
  });

  it('previews a 5:00–9:50 PM normal shift with the shared calculator', () => {
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
    enterValidNormalShift();

    expect(screen.getByLabelText('Shift preview')).toHaveTextContent('4h 50m');
    expect(screen.getByLabelText('Shift preview')).toHaveTextContent('$48.33');
  });

  describe('effective-dated wage rate preview', () => {
    const datedRates = [
      { role: 'normal', rateCentsPerHour: 1111, effectiveFrom: '2026-01-01', effectiveTo: '2026-09-01' },
      { role: 'normal', rateCentsPerHour: 1234, effectiveFrom: '2026-09-01', effectiveTo: null },
    ];

    it('previews with the rate in effect on the selected work date', () => {
      wageRates.useWageRates.mockReturnValue({ isPending: false, data: datedRates });
      const { unmount } = render(
        <ShiftForm householdId={householdId} initialShift={makeSavedShift({ workDate: '2026-08-31' })} onSaved={vi.fn()} />,
      );

      expect(wageRates.useWageRates).toHaveBeenCalledWith(householdId);
      expect(screen.getByLabelText('Shift preview')).toHaveTextContent('Gross wage$53.70');
      unmount();

      render(<ShiftForm householdId={householdId} initialShift={makeSavedShift({ workDate: '2026-09-01' })} onSaved={vi.fn()} />);
      expect(screen.getByLabelText('Shift preview')).toHaveTextContent('Gross wage$59.64');
    });

    it('shows each role the rate in effect on the work date', () => {
      wageRates.useWageRates.mockReturnValue({ isPending: false, data: datedRates });
      const { unmount } = render(
        <ShiftForm householdId={householdId} initialShift={makeSavedShift({ workDate: '2026-08-31' })} onSaved={vi.fn()} />,
      );
      expect(screen.getByRole('radio', { name: 'Normal ($11.11/hr)' })).toBeChecked();
      unmount();

      render(<ShiftForm householdId={householdId} initialShift={makeSavedShift({ workDate: '2026-09-01' })} onSaved={vi.fn()} />);
      expect(screen.getByRole('radio', { name: 'Normal ($12.34/hr)' })).toBeChecked();
    });

    it('updates a role option when the work date moves into another rate', async () => {
      wageRates.useWageRates.mockReturnValue({ isPending: false, data: datedRates });
      const user = userEvent.setup();
      render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
      expect(screen.getByRole('radio', { name: 'Normal ($11.11/hr)' })).toBeVisible();

      await user.click(screen.getByRole('button', { name: 'Open work date calendar' }));
      await user.click(screen.getByRole('button', { name: 'Next month' }));
      await user.click(await screen.findByRole('button', { name: /September 1, 2026, no saved shifts/ }));

      expect(screen.getByRole('radio', { name: 'Normal ($12.34/hr)' })).toBeVisible();
    });

    it('shows the role name with no amount when no rate is in effect', () => {
      wageRates.useWageRates.mockReturnValue({ isPending: false, data: datedRates });
      render(<ShiftForm householdId={householdId} initialShift={makeSavedShift({ workDate: '2025-12-31' })} onSaved={vi.fn()} />);

      expect(screen.getByRole('radio', { name: 'Normal' })).toBeChecked();
      // These rates have no supervisor rate on any date.
      expect(screen.getByRole('radio', { name: 'Supervisor' })).not.toBeChecked();
    });

    it.each([
      ['load', 'fetching'],
      ['come back online', 'paused'],
    ])('shows the role names with no amount while rates %s', (_label, fetchStatus) => {
      wageRates.useWageRates.mockReturnValue({ isPending: true, fetchStatus, data: undefined });
      render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);

      expect(screen.getByRole('radio', { name: 'Normal' })).toBeChecked();
      expect(screen.getByRole('radio', { name: 'Supervisor' })).not.toBeChecked();
      expect(screen.queryByText(/\/hr/)).toBeNull();
    });

    it('updates the preview when a new rate arrives for the work date', () => {
      wageRates.useWageRates.mockReturnValue({ isPending: false, data: datedRates.slice(0, 1) });
      const initialShift = makeSavedShift({ workDate: '2026-09-15' });
      const { rerender } = render(<ShiftForm householdId={householdId} initialShift={initialShift} onSaved={vi.fn()} />);
      expect(screen.getByLabelText('Shift preview')).toHaveTextContent('Gross wageWage rate unavailable for this date');

      wageRates.useWageRates.mockReturnValue({ isPending: false, data: datedRates });
      rerender(<ShiftForm householdId={householdId} initialShift={initialShift} onSaved={vi.fn()} />);
      expect(screen.getByLabelText('Shift preview')).toHaveTextContent('Gross wage$59.64');
    });

    it('says the wage rate is unavailable instead of guessing, keeps the tips preview, and leaves saving to the server', () => {
      wageRates.useWageRates.mockReturnValue({ isPending: false, data: datedRates });
      render(<ShiftForm householdId={householdId} initialShift={makeSavedShift({ workDate: '2025-12-31' })} onSaved={vi.fn()} />);

      const preview = screen.getByLabelText('Shift preview');
      expect(preview).toHaveTextContent('Gross wageWage rate unavailable for this date');
      expect(preview).toHaveTextContent('Total tips$');
      expect(preview).toHaveTextContent('Total earnings—');
      expect(screen.getByRole('button', { name: 'Save shift' })).toBeEnabled();
    });

    it('treats a failed rate load as unavailable', () => {
      wageRates.useWageRates.mockReturnValue({ isPending: false, isError: true, data: undefined });
      render(<ShiftForm householdId={householdId} initialShift={makeSavedShift()} onSaved={vi.fn()} />);

      expect(screen.getByLabelText('Shift preview')).toHaveTextContent('Gross wageWage rate unavailable for this date');
    });

    it('shows a loading note in place of the wage while rates load', () => {
      wageRates.useWageRates.mockReturnValue({ isPending: true, fetchStatus: 'fetching', data: undefined });
      render(<ShiftForm householdId={householdId} initialShift={makeSavedShift()} onSaved={vi.fn()} />);

      expect(screen.getByLabelText('Shift preview')).toHaveTextContent('Gross wageLoading wage rates…');
      expect(screen.getByLabelText('Shift preview')).toHaveTextContent('Total tips$');
    });

    it('keeps the preview working offline, when the rate query is paused', () => {
      wageRates.useWageRates.mockReturnValue({ isPending: true, fetchStatus: 'paused', data: undefined });
      render(<ShiftForm householdId={householdId} initialShift={makeSavedShift()} onSaved={vi.fn()} />);

      const preview = screen.getByLabelText('Shift preview');
      expect(preview).toHaveTextContent('Gross wageShows once you’re back online');
      expect(preview).toHaveTextContent('Hours');
      expect(preview).toHaveTextContent('Total tips$');
    });

    it('still blocks amounts too large to calculate safely while rates load', () => {
      wageRates.useWageRates.mockReturnValue({ isPending: true, fetchStatus: 'fetching', data: undefined });
      render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
      enterValidNormalShift();
      fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '90071992547409.91' } });
      fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '0.01' } });

      expect(screen.getByRole('alert')).toHaveTextContent('These shift amounts are too large to calculate safely.');
      expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
    });
  });

  it('changes an unused work date through the calendar without saving', async () => {
    const user = userEvent.setup();
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Open work date calendar' }));
    await user.click(await screen.findByRole('button', { name: /August 7, 2026, no saved shifts/ }));

    expect(screen.getByRole('button', { name: 'Open work date calendar' })).toHaveTextContent('August 7, 2026');
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('delegates an occupied-date edit without saving or mutating the current draft', async () => {
    const user = userEvent.setup();
    const onEditExisting = vi.fn();
    shiftQueries.listShifts.mockResolvedValue([makeShiftSummary()]);
    render(
      <ShiftForm
        householdId={householdId}
        onEditExisting={onEditExisting}
        onSaved={vi.fn()}
      />,
    );

    await user.click(screen.getByRole('button', { name: 'Open work date calendar' }));
    await user.click(await screen.findByRole('button', { name: /August 7, 2026, 1 saved shift/ }));
    await user.click(screen.getByRole('button', { name: 'Edit saved shift 1' }));

    expect(onEditExisting).toHaveBeenCalledWith(shiftId);
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('disables saving and shows a safe calculation error for individually safe amounts with an unsafe aggregate', () => {
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
    enterValidNormalShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '90071992547409.91' } });
    fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '0.01' } });

    expect(screen.getByRole('alert')).toHaveTextContent('These shift amounts are too large to calculate safely.');
    expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('reveals a second normal segment at the first segment end and can remove it', async () => {
    const user = userEvent.setup();
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
    enterValidNormalShift();

    await user.click(screen.getByRole('button', { name: 'Add segment' }));

    expect(screen.getByLabelText('Second segment start time')).toHaveValue('21:50');
    expect(screen.getByRole('radio', { name: /^Second segment normal\b/ })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Remove second segment' })).toBeVisible();

    await user.click(screen.getByRole('button', { name: 'Remove second segment' }));

    expect(screen.queryByLabelText('Second segment start time')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add segment' })).toBeVisible();
  });

  it('reveals optional deduction and note fields and requires a deduction reason', async () => {
    const user = userEvent.setup();
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);

    expect(screen.queryByLabelText('Deduction (CAD)')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Note')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add deduction' }));
    await user.click(screen.getByRole('button', { name: 'Add note' }));
    fireEvent.change(screen.getByLabelText('Deduction'), { target: { value: '25' } });

    expect(screen.getByLabelText('Deduction reason')).toBeVisible();
    expect(screen.getByLabelText('Note')).toBeVisible();
    expect(screen.getByText('A deduction reason is required.')).toBeVisible();
  });

  it('disables save and links an inline error for invalid CAD input', () => {
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
    enterValidNormalShift();
    const dueBack = screen.getByLabelText('Due-back tips');
    fireEvent.change(dueBack, { target: { value: '-4.00' } });

    expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
    expect(screen.getByText('Enter a non-negative CAD amount with up to 2 decimal places.')).toBeVisible();
    expect(dueBack).toHaveAttribute('aria-describedby', 'due-back-error');
  });

  it('rejects equal times and overlaps that cross midnight before saving', async () => {
    const user = userEvent.setup();
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Start time'), { target: { value: '17:00' } });
    fireEvent.change(screen.getByLabelText('End time'), { target: { value: '17:00' } });

    expect(screen.getByText('End time must be different from start time.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();

    fireEvent.change(screen.getByLabelText('End time'), { target: { value: '02:00' } });
    await user.click(screen.getByRole('button', { name: 'Add segment' }));
    fireEvent.change(screen.getByLabelText('Second segment start time'), { target: { value: '01:00' } });
    fireEvent.change(screen.getByLabelText('Second segment end time'), { target: { value: '03:00' } });

    expect(screen.getByText('Segments cannot overlap, including overnight.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('sends integer cents with expected version zero for a new shift', async () => {
    const user = userEvent.setup();
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
    enterValidNormalShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '151.44' } });

    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    await waitFor(() => expect(supabase.rpc).toHaveBeenCalledOnce());
    expect(supabase.rpc).toHaveBeenCalledWith('save_shift', {
      p_command: expect.objectContaining({
        householdId,
        expectedVersion: 0,
        dueBackCents: 15144,
        cashCents: 0,
        deductionCents: 0,
      }),
    });
    expect(supabase.rpc.mock.calls[0][1].p_command).not.toHaveProperty('shiftId');
  });

  it('forwards the server version and id when editing an initial shift', async () => {
    const user = userEvent.setup();
    const initialShift = makeSavedShift({ version: 4 });
    render(<ShiftForm householdId={householdId} initialShift={initialShift} onSaved={vi.fn()} />);

    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    await waitFor(() => expect(supabase.rpc).toHaveBeenCalledOnce());
    expect(supabase.rpc).toHaveBeenCalledWith('save_shift', {
      p_command: expect.objectContaining({ shiftId, expectedVersion: 4 }),
    });
  });

  it('refuses an edit that would hide server segments beyond the two-segment UI limit', () => {
    const initialShift = makeSavedShift({
      segments: [
        { id: '00000000-0000-0000-0000-000000000201', startMinute: 8 * 60, endMinute: 9 * 60, durationMinutes: 60, role: 'normal', rateCentsPerHour: 1000 },
        { id: '00000000-0000-0000-0000-000000000202', startMinute: 9 * 60, endMinute: 10 * 60, durationMinutes: 60, role: 'supervisor', rateCentsPerHour: 1200 },
        { id: '00000000-0000-0000-0000-000000000203', startMinute: 10 * 60, endMinute: 11 * 60, durationMinutes: 60, role: 'normal', rateCentsPerHour: 1000 },
      ],
    });

    render(<ShiftForm householdId={householdId} initialShift={initialShift} onSaved={vi.fn()} />);

    expect(screen.getByRole('alert')).toHaveTextContent(
      'This shift has more than two segments and cannot be edited in this form.',
    );
    expect(screen.queryByRole('button', { name: 'Save shift' })).not.toBeInTheDocument();
  });

  it('refuses a midnight-to-24:00 initial segment rather than converting it to an equal editable time range', () => {
    const initialShift = makeSavedShift({
      segments: [{
        id: '00000000-0000-0000-0000-000000000201',
        startMinute: 0,
        endMinute: 1440,
        durationMinutes: 1440,
        role: 'normal',
        rateCentsPerHour: 1000,
      }],
    });

    render(<ShiftForm householdId={householdId} initialShift={initialShift} onSaved={vi.fn()} />);

    expect(screen.getByRole('alert')).toHaveTextContent(
      'A 00:00–24:00 segment cannot be edited in this form.',
    );
    expect(screen.queryByRole('button', { name: 'Save shift' })).not.toBeInTheDocument();
  });

  it('guards an in-flight submit from duplicate clicks', async () => {
    const user = userEvent.setup();
    let resolveSave!: (value: { data: SavedShift; error: null }) => void;
    supabase.rpc.mockReturnValue(new Promise((resolve) => { resolveSave = resolve; }));
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
    enterValidNormalShift();

    const saveButton = screen.getByRole('button', { name: 'Save shift' });
    await user.click(saveButton);
    expect(screen.getByRole('button', { name: 'Saving shift…' })).toBeDisabled();
    fireEvent.submit(saveButton.closest('form')!);

    expect(supabase.rpc).toHaveBeenCalledOnce();
    resolveSave({ data: makeSavedShift(), error: null });
    expect(await screen.findByRole('status')).toHaveTextContent('Shift saved');
  });

  it('reuses one idempotency key after an unknown network failure', async () => {
    const user = userEvent.setup();
    supabase.rpc
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce({ data: makeSavedShift(), error: null });
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
    enterValidNormalShift();

    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Unable to confirm that this shift was saved. Please retry.',
    );
    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    await waitFor(() => expect(supabase.rpc).toHaveBeenCalledTimes(2));
    expect(supabase.rpc.mock.calls[1][1].p_command.idempotencyKey)
      .toBe(supabase.rpc.mock.calls[0][1].p_command.idempotencyKey);
  });

  it('rotates the idempotency key after a user edit following an ambiguous failure', async () => {
    const user = userEvent.setup();
    supabase.rpc
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce({ data: makeSavedShift(), error: null });
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
    enterValidNormalShift();

    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByRole('alert');
    fireEvent.change(screen.getByLabelText('Cash tips'), { target: { value: '0.01' } });
    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    await waitFor(() => expect(supabase.rpc).toHaveBeenCalledTimes(2));
    expect(supabase.rpc.mock.calls[1][1].p_command.idempotencyKey)
      .not.toBe(supabase.rpc.mock.calls[0][1].p_command.idempotencyKey);
  });

  it('clears the idempotency key after a definitive server rejection even when the command is unchanged', async () => {
    const user = userEvent.setup();
    supabase.rpc
      .mockResolvedValueOnce({ data: null, error: { code: '22023', message: 'private detail' } })
      .mockResolvedValueOnce({ data: makeSavedShift(), error: null });
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
    enterValidNormalShift();

    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Unable to save this shift. Review the details and try again.',
    );
    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    await waitFor(() => expect(supabase.rpc).toHaveBeenCalledTimes(2));
    expect(supabase.rpc.mock.calls[1][1].p_command.idempotencyKey)
      .not.toBe(supabase.rpc.mock.calls[0][1].p_command.idempotencyKey);
  });

  it('does not carry an ambiguous attempt key through a later invalid submission', async () => {
    const user = userEvent.setup();
    supabase.rpc
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce({ data: makeSavedShift(), error: null });
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
    enterValidNormalShift();

    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    await screen.findByRole('alert');
    const form = screen.getByRole('button', { name: 'Save shift' }).closest('form')!;
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '-1' } });
    fireEvent.submit(form);
    expect(supabase.rpc).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '1' } });
    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    await waitFor(() => expect(supabase.rpc).toHaveBeenCalledTimes(2));
    expect(supabase.rpc.mock.calls[1][1].p_command.idempotencyKey)
      .not.toBe(supabase.rpc.mock.calls[0][1].p_command.idempotencyKey);
  });

  it('does not update state or call onSaved after unmounting a pending save', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    let resolveSave!: (value: { data: SavedShift; error: null }) => void;
    supabase.rpc.mockReturnValue(new Promise((resolve) => { resolveSave = resolve; }));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { unmount } = render(<ShiftForm householdId={householdId} onSaved={onSaved} />);
    enterValidNormalShift();

    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    unmount();
    await act(async () => {
      resolveSave({ data: makeSavedShift(), error: null });
      await Promise.resolve();
    });

    expect(onSaved).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('does not update state after unmounting a pending save that rejects', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    let rejectSave!: (error: unknown) => void;
    supabase.rpc.mockReturnValue(new Promise((_, reject) => { rejectSave = reject; }));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { unmount } = render(<ShiftForm householdId={householdId} onSaved={onSaved} />);
    enterValidNormalShift();

    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    unmount();
    await act(async () => {
      rejectSave(new Error('network unavailable'));
      await Promise.resolve();
    });

    expect(onSaved).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('uses the latest onSaved callback when it changes during a pending save', async () => {
    const user = userEvent.setup();
    const originalOnSaved = vi.fn();
    const currentOnSaved = vi.fn();
    let resolveSave!: (value: { data: SavedShift; error: null }) => void;
    supabase.rpc.mockReturnValue(new Promise((resolve) => { resolveSave = resolve; }));
    const { rerender } = render(<ShiftForm householdId={householdId} onSaved={originalOnSaved} />);
    enterValidNormalShift();

    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    rerender(<ShiftForm householdId={householdId} onSaved={currentOnSaved} />);
    await act(async () => {
      resolveSave({ data: makeSavedShift(), error: null });
      await Promise.resolve();
    });

    expect(originalOnSaved).not.toHaveBeenCalled();
    expect(currentOnSaved).toHaveBeenCalledOnce();
  });

  it('uses the callback committed in the layout phase that resolves a pending save', async () => {
    const user = userEvent.setup();
    const originalOnSaved = vi.fn();
    const currentOnSaved = vi.fn();
    let replaceCallback!: () => void;
    let resolveSave!: (value: { data: SavedShift; error: null }) => void;
    supabase.rpc.mockReturnValue(new Promise((resolve) => { resolveSave = resolve; }));
    render(
      <CommitPhaseCallbackSwapHarness
        currentOnSaved={currentOnSaved}
        originalOnSaved={originalOnSaved}
        onReplacementReady={(replace) => { replaceCallback = replace; }}
        resolvePendingSave={() => resolveSave({ data: makeSavedShift(), error: null })}
      />,
    );
    enterValidNormalShift();

    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        const reactActEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
        replaceCallback();
        (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = reactActEnvironment;
        resolve();
      }, 0);
    });

    await waitFor(() => expect(originalOnSaved.mock.calls.length + currentOnSaved.mock.calls.length).toBe(1));
    expect(originalOnSaved).not.toHaveBeenCalled();
    expect(currentOnSaved).toHaveBeenCalledOnce();
  });

  it('remains eligible to complete a save after Strict Mode replays its effect cleanup', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    let resolveSave!: (value: { data: SavedShift; error: null }) => void;
    supabase.rpc.mockReturnValue(new Promise((resolve) => { resolveSave = resolve; }));
    render(
      <StrictMode>
        <ShiftForm householdId={householdId} onSaved={onSaved} />
      </StrictMode>,
    );
    enterValidNormalShift();

    await user.click(screen.getByRole('button', { name: 'Save shift' }));
    await act(async () => {
      resolveSave({ data: makeSavedShift(), error: null });
      await Promise.resolve();
    });

    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('keeps entered values and reports a safe error when the server response is malformed', async () => {
    const user = userEvent.setup();
    supabase.rpc.mockResolvedValue({ data: { id: shiftId }, error: null });
    render(<ShiftForm householdId={householdId} onSaved={vi.fn()} />);
    enterValidNormalShift();
    fireEvent.change(screen.getByLabelText('Due-back tips'), { target: { value: '12.50' } });

    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Unable to confirm that this shift was saved. Please retry.',
    );
    expect(screen.getByLabelText('Due-back tips')).toHaveValue('12.50');
    expect(screen.getByLabelText('Start time')).toHaveValue('17:00');
    expect(screen.getByLabelText('End time')).toHaveValue('21:50');
  });

  it('renders the server-authoritative values and calls onSaved once after success', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    const serverShift = makeSavedShift({
      grossWageCents: 9999,
      netWageCents: 9999,
      grossEarningsCents: 9999,
      netRecordedEarningsCents: 9999,
    });
    supabase.rpc.mockResolvedValue({ data: serverShift, error: null });
    render(<ShiftForm householdId={householdId} onSaved={onSaved} />);
    enterValidNormalShift();

    await user.click(screen.getByRole('button', { name: 'Save shift' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Shift saved');
    expect(screen.getByRole('status')).toHaveTextContent('Gross wage$99.99');
    expect(screen.getByRole('status')).toHaveTextContent('Due-back tips$151.44');
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledWith(serverShift);
    expect(screen.getByRole('button', { name: 'Save shift' })).toBeDisabled();
  });
});
