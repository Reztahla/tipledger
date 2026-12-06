import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { listShifts, type ShiftSummary } from '../../db/shiftQueries';
import { formatWeekday } from '../../ui/format';
import { Glyph } from '../../ui/Icons';
import { edmontonToday } from '../analytics/range';
import {
  WEEKDAY_LABELS,
  buildMonthCells,
  formatCalendarDate,
  monthLabel,
  monthRange,
  moveMonth,
} from '../calendar/MonthGrid';

type ShiftDatePickerProps = {
  disabled: boolean;
  householdId: string;
  value: string;
  onChange: (isoDate: string) => void;
  onEditExisting: (shiftId: string) => void | Promise<void>;
  describedBy?: string;
  invalid?: boolean;
};

function shiftsByDate(shifts: ShiftSummary[]): Map<string, ShiftSummary[]> {
  const grouped = new Map<string, ShiftSummary[]>();
  shifts.forEach((shift) => {
    const current = grouped.get(shift.workDate) ?? [];
    current.push(shift);
    grouped.set(shift.workDate, current);
  });
  return grouped;
}

function dateButtonLabel(isoDate: string, count: number): string {
  return `${formatCalendarDate(isoDate)}, ${count === 0 ? 'no saved shifts' : `${count} saved ${count === 1 ? 'shift' : 'shifts'}`}`;
}

export function ShiftDatePicker({
  disabled,
  householdId,
  value,
  onChange,
  onEditExisting,
  describedBy,
  invalid = false,
}: ShiftDatePickerProps) {
  const [open, setOpen] = useState(false);
  const [month, setMonth] = useState(value.slice(0, 7));
  const [selectedDate, setSelectedDate] = useState<string>();
  const [savedShifts, setSavedShifts] = useState<ShiftSummary[]>([]);
  const [loadState, setLoadState] = useState<'idle' | 'loading' | 'error'>('idle');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const firstDialogControlRef = useRef<HTMLButtonElement>(null);
  const requestGenerationRef = useRef(0);
  const groupedShifts = useMemo(() => shiftsByDate(savedShifts), [savedShifts]);

  async function loadMonth(targetMonth: string): Promise<void> {
    const generation = requestGenerationRef.current + 1;
    requestGenerationRef.current = generation;
    const queryRange = monthRange(targetMonth);
    setSavedShifts([]);
    setLoadState('loading');
    try {
      const result = await listShifts({
        householdId,
        ...queryRange,
        roles: [],
        payoutState: 'all',
        provenance: 'all',
        status: 'active',
      });
      if (requestGenerationRef.current !== generation) return;
      setSavedShifts(result);
      setLoadState('idle');
    } catch {
      if (requestGenerationRef.current !== generation) return;
      setLoadState('error');
    }
  }

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) {
      return undefined;
    }
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else {
      dialog.setAttribute('open', '');
    }
    firstDialogControlRef.current?.focus();
    return () => {
      if (typeof dialog.close === 'function' && dialog.open) {
        dialog.close();
      } else {
        dialog.removeAttribute('open');
      }
    };
  }, [open]);

  function openDialog(): void {
    if (disabled) return;
    const valueMonth = value.slice(0, 7);
    setMonth(valueMonth);
    setSelectedDate(undefined);
    setOpen(true);
    void loadMonth(valueMonth);
  }

  function closeDialog(): void {
    requestGenerationRef.current += 1;
    setOpen(false);
    setSelectedDate(undefined);
    triggerRef.current?.focus();
  }

  function chooseDate(isoDate: string): void {
    const saved = groupedShifts.get(isoDate) ?? [];
    if (saved.length > 0) {
      setSelectedDate(isoDate);
      return;
    }
    onChange(isoDate);
    closeDialog();
  }

  function navigateMonth(offset: -1 | 1): void {
    const nextMonth = moveMonth(month, offset);
    setMonth(nextMonth);
    setSelectedDate(undefined);
    void loadMonth(nextMonth);
  }

  function handleDialogKeyDown(event: KeyboardEvent<HTMLDialogElement>): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDialog();
      return;
    }
    if (event.key !== 'Tab') return;

    const controls = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])',
    ) ?? []);
    if (controls.length === 0) return;
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  const selectedShifts = selectedDate ? groupedShifts.get(selectedDate) ?? [] : [];
  const today = edmontonToday();

  return (
    <div className="shift-date-picker">
      <button
        aria-describedby={describedBy}
        aria-haspopup="dialog"
        aria-invalid={invalid}
        aria-label="Open work date calendar"
        className="shift-date-picker__trigger"
        disabled={disabled}
        onClick={openDialog}
        ref={triggerRef}
        type="button"
      >
        <Glyph name="calendar" size={18} />
        <span>{formatWeekday(value)}, {formatCalendarDate(value)}</span>
      </button>

      {open ? (
        <dialog
          aria-labelledby="shift-date-dialog-heading"
          aria-modal="true"
          className="shift-date-dialog"
          onCancel={(event) => {
            event.preventDefault();
            closeDialog();
          }}
          onKeyDown={handleDialogKeyDown}
          ref={dialogRef}
        >
          <div className="shift-date-dialog__header">
            <h2 id="shift-date-dialog-heading">Choose work date</h2>
            <p>Browsing and selecting a date does not save a shift.</p>
          </div>
          <div className="shift-date-dialog__month-controls">
            <button
              aria-label="Previous month"
              disabled={month === '0001-01'}
              onClick={() => navigateMonth(-1)}
              ref={firstDialogControlRef}
              type="button"
            >
              <Glyph name="chevron-left" size={20} />
            </button>
            <h3>{monthLabel(month)}</h3>
            <button
              aria-label="Next month"
              disabled={month === '9999-12'}
              onClick={() => navigateMonth(1)}
              type="button"
            >
              <Glyph name="chevron-right" size={20} />
            </button>
          </div>

          {loadState === 'loading' ? <p role="status">Loading saved shifts…</p> : null}
          {loadState === 'error' ? <p role="alert">Unable to load saved shifts for this month.</p> : null}

          <div aria-label="Work date calendar" className="shift-date-dialog__calendar" role="grid">
            <div className="shift-date-dialog__row" role="row">
              {WEEKDAY_LABELS.map((weekday) => <span key={weekday} role="columnheader">{weekday}</span>)}
            </div>
            {Array.from({ length: 6 }, (_, rowIndex) => (
              <div className="shift-date-dialog__row" key={rowIndex} role="row">
                {buildMonthCells(month).slice(rowIndex * 7, rowIndex * 7 + 7).map((cell, columnIndex) => {
                  const outsideSupportedRange = cell.year < 1 || cell.year > 9999;
                  const count = groupedShifts.get(cell.isoDate)?.length ?? 0;
                  return (
                    <div
                      aria-colindex={columnIndex + 1}
                      aria-rowindex={rowIndex + 2}
                      key={cell.isoDate}
                      role="gridcell"
                    >
                      <button
                        aria-current={cell.isoDate === today ? 'date' : undefined}
                        aria-label={outsideSupportedRange ? 'Date outside supported range' : dateButtonLabel(cell.isoDate, count)}
                        className={[
                          'shift-date-dialog__day',
                          cell.inMonth ? '' : 'shift-date-dialog__day--outside',
                          cell.isoDate === value ? 'is-selected' : '',
                          cell.isoDate === today ? 'is-today' : '',
                        ].filter(Boolean).join(' ')}
                        disabled={!cell.inMonth || outsideSupportedRange || loadState !== 'idle'}
                        onClick={() => chooseDate(cell.isoDate)}
                        type="button"
                      >
                        <span className="shift-date-dialog__day-number">{outsideSupportedRange ? '' : cell.day}</span>
                        {count > 0 ? (
                          <span aria-hidden="true" className="shift-date-dialog__count">
                            {Array.from({ length: Math.min(count, 3) }, (_, dot) => <i key={dot} />)}
                          </span>
                        ) : null}
                      </button>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>

          {selectedDate ? (
            <section aria-labelledby="saved-shift-choice-heading" className="shift-date-dialog__choices">
              <h3 id="saved-shift-choice-heading">Saved shifts on {formatCalendarDate(selectedDate)}</h3>
              {selectedShifts.map((shift, index) => (
                <button
                  aria-label={`Edit saved shift ${index + 1}`}
                  className="shift-date-dialog__choice"
                  key={shift.id}
                  onClick={() => {
                    closeDialog();
                    void onEditExisting(shift.id);
                  }}
                  type="button"
                >
                  <span>
                    Edit saved shift {index + 1} · {shift.roleKind === 'normal' ? 'Normal' : shift.roleKind === 'supervisor' ? 'Supervisor' : 'Split'}
                  </span>
                  <Glyph name="chevron-right" size={16} />
                </button>
              ))}
              <button
                aria-label={`Add another shift on ${formatCalendarDate(selectedDate)}`}
                className="shift-date-dialog__choice shift-date-dialog__choice--add"
                onClick={() => {
                  onChange(selectedDate);
                  closeDialog();
                }}
                type="button"
              >
                <span>Add another shift</span>
                <Glyph name="plus" size={16} />
              </button>
            </section>
          ) : null}

          <button aria-label="Cancel date selection" className="shift-date-dialog__cancel" onClick={closeDialog} type="button">Cancel</button>
        </dialog>
      ) : null}
    </div>
  );
}
