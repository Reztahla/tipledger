import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const shiftQueries = vi.hoisted(() => ({ listShifts: vi.fn() }));

vi.mock('../../db/shiftQueries', () => shiftQueries);

import { ShiftDatePicker } from './ShiftDatePicker';
import type { ShiftSummary } from '../../db/shiftQueries';

const householdId = '00000000-0000-0000-0000-000000000100';
const firstShiftId = '00000000-0000-0000-0000-000000000201';
const secondShiftId = '00000000-0000-0000-0000-000000000202';

function shiftSummary(overrides: Partial<ShiftSummary> = {}): ShiftSummary {
  return {
    id: firstShiftId,
    workDate: '2026-09-04',
    status: 'active',
    durationMinutes: 240,
    grossWageCents: 4_000,
    totalTipCents: 1_000,
    netRecordedEarningsCents: 5_000,
    version: 1,
    roleKind: 'normal',
    corrected: false,
    payoutState: 'outstanding',
    provenance: 'manual',
    ...overrides,
  };
}

function renderPicker({
  value = '2026-09-01',
  onChange = vi.fn(),
  onEditExisting = vi.fn(),
}: {
  value?: string;
  onChange?: (date: string) => void;
  onEditExisting?: (shiftId: string) => void;
} = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const renderResult = render(
    <QueryClientProvider client={queryClient}>
      <ShiftDatePicker
        disabled={false}
        householdId={householdId}
        onChange={onChange}
        onEditExisting={onEditExisting}
        value={value}
      />
    </QueryClientProvider>,
  );
  return { ...renderResult, onChange, onEditExisting };
}

describe('ShiftDatePicker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    shiftQueries.listShifts.mockResolvedValue([]);
  });

  it('offers edit existing and add another without writing on date selection', async () => {
    const user = userEvent.setup();
    shiftQueries.listShifts.mockResolvedValue([shiftSummary()]);
    const { onChange, onEditExisting } = renderPicker();

    await user.click(screen.getByRole('button', { name: 'Open work date calendar' }));
    await user.click(await screen.findByRole('button', { name: /September 4, 2026, 1 saved shift/ }));

    expect(screen.getByRole('button', { name: 'Edit saved shift 1' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Add another shift on September 4, 2026' })).toBeVisible();
    expect(onChange).not.toHaveBeenCalled();
    expect(onEditExisting).not.toHaveBeenCalled();
  });

  it('chooses an unused date without editing or saving and restores focus', async () => {
    const user = userEvent.setup();
    const { onChange, onEditExisting } = renderPicker();
    const trigger = screen.getByRole('button', { name: 'Open work date calendar' });

    await user.click(trigger);
    await user.click(await screen.findByRole('button', { name: /September 5, 2026, no saved shifts/ }));

    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange).toHaveBeenCalledWith('2026-09-05');
    expect(onEditExisting).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: 'Choose work date' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('offers every saved shift on a date and invokes only the selected edit callback', async () => {
    const user = userEvent.setup();
    shiftQueries.listShifts.mockResolvedValue([
      shiftSummary(),
      shiftSummary({ id: secondShiftId, roleKind: 'supervisor', version: 2 }),
    ]);
    const { onChange, onEditExisting } = renderPicker();

    await user.click(screen.getByRole('button', { name: 'Open work date calendar' }));
    await user.click(await screen.findByRole('button', { name: /September 4, 2026, 2 saved shifts/ }));
    await user.click(screen.getByRole('button', { name: 'Edit saved shift 2' }));

    expect(onEditExisting).toHaveBeenCalledOnce();
    expect(onEditExisting).toHaveBeenCalledWith(secondShiftId);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('adds another shift only after the explicit occupied-date action', async () => {
    const user = userEvent.setup();
    shiftQueries.listShifts.mockResolvedValue([shiftSummary()]);
    const { onChange, onEditExisting } = renderPicker();

    await user.click(screen.getByRole('button', { name: 'Open work date calendar' }));
    await user.click(await screen.findByRole('button', { name: /September 4, 2026, 1 saved shift/ }));
    await user.click(screen.getByRole('button', { name: 'Add another shift on September 4, 2026' }));

    expect(onChange).toHaveBeenCalledWith('2026-09-04');
    expect(onEditExisting).not.toHaveBeenCalled();
  });

  it('opens with the native modal dialog API so iPhone gets a top-layer sheet', async () => {
    const user = userEvent.setup();
    const showModal = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute('open', '');
    });
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value: showModal,
      writable: true,
    });
    renderPicker();

    await user.click(screen.getByRole('button', { name: 'Open work date calendar' }));
    const dialog = await screen.findByRole('dialog', { name: 'Choose work date' });

    expect(showModal).toHaveBeenCalled();
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  });

  it('exposes a complete ARIA calendar grid with weekday headers and day cells', async () => {
    const user = userEvent.setup();
    renderPicker();

    await user.click(screen.getByRole('button', { name: 'Open work date calendar' }));
    const grid = await screen.findByRole('grid', { name: 'Work date calendar' });

    expect(within(grid).getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
      'Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat',
    ]);
    expect(within(grid).getAllByRole('row')).toHaveLength(7);
    expect(within(grid).getAllByRole('gridcell')).toHaveLength(42);
    expect(within(grid).getAllByRole('gridcell')[0]).toHaveAttribute('aria-colindex', '1');
    expect(within(grid).getAllByRole('gridcell')[0]).toHaveAttribute('aria-rowindex', '2');
    // Thursday, September 17, 2026 sits under Thu, the fifth column.
    const thursday = within(grid).getByRole('button', { name: /September 17, 2026/ });
    expect(thursday.closest('[role="gridcell"]')).toHaveAttribute('aria-colindex', '5');
    expect(screen.getByRole('dialog', { name: 'Choose work date' })).toHaveClass('shift-date-dialog');
    expect(screen.getByRole('button', { name: 'Cancel date selection' })).toHaveClass('shift-date-dialog__cancel');
  });

  it('cancels without changing the date and restores focus to Work date', async () => {
    const user = userEvent.setup();
    const { onChange, onEditExisting } = renderPicker();
    const trigger = screen.getByRole('button', { name: 'Open work date calendar' });

    await user.click(trigger);
    await screen.findByRole('dialog', { name: 'Choose work date' });
    await user.click(screen.getByRole('button', { name: 'Cancel date selection' }));

    expect(onChange).not.toHaveBeenCalled();
    expect(onEditExisting).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();
  });

  it('queries only the displayed active month and navigates safely', async () => {
    const user = userEvent.setup();
    renderPicker();

    await user.click(screen.getByRole('button', { name: 'Open work date calendar' }));
    await waitFor(() => expect(shiftQueries.listShifts).toHaveBeenLastCalledWith({
      householdId,
      startDate: '2026-09-01',
      endDate: '2026-09-30',
      roles: [],
      payoutState: 'all',
      provenance: 'all',
      status: 'active',
    }));
    await user.click(screen.getByRole('button', { name: 'Next month' }));
    await waitFor(() => expect(shiftQueries.listShifts).toHaveBeenLastCalledWith(expect.objectContaining({
      startDate: '2026-10-01',
      endDate: '2026-10-31',
    })));
    expect(screen.getByRole('heading', { name: 'October 2026' })).toBeVisible();
  });

  it('disables navigation beyond the supported calendar bounds', async () => {
    const user = userEvent.setup();
    const { rerender } = renderPicker({ value: '0001-01-01' });

    await user.click(screen.getByRole('button', { name: 'Open work date calendar' }));
    expect(await screen.findByRole('button', { name: 'Previous month' })).toBeDisabled();

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    rerender(
      <QueryClientProvider client={queryClient}>
        <ShiftDatePicker
          disabled={false}
          householdId={householdId}
          onChange={vi.fn()}
          onEditExisting={vi.fn()}
          value="9999-12-01"
        />
      </QueryClientProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Open work date calendar' }));
    expect(await screen.findByRole('button', { name: 'Next month' })).toBeDisabled();
  });
});
