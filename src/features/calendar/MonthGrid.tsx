/* eslint-disable react-refresh/only-export-components */

import { useRef, useState, type CSSProperties, type TouchEvent } from 'react';
import type { ShiftSummary } from '../../db/shiftQueries';
import { formatMoney } from '../../ui/format';

export const MONTH_SWIPE_THRESHOLD_PX = 50;
const MAX_SWIPE_OFFSET_PX = 24;

type MonthGridProps = {
  month: string;
  shifts: ShiftSummary[];
  onSelectShift: (shiftId: string) => void;
  /** Called with -1 (previous month) or 1 (next month) on a horizontal swipe. */
  onChangeMonth?: (offset: -1 | 1) => void;
  /** Plain date to ring as today. */
  today?: string;
  /** Plain date whose shift is currently open. */
  selectedDate?: string;
};

type CalendarDate = {
  year: number;
  month: number;
  day: number;
};

export type MonthCell = CalendarDate & {
  isoDate: string;
  inMonth: boolean;
};

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
/**
 * Calendar grids show Sunday-first weeks, the way the household reads a
 * calendar. This is display only: "This week's due-back" still runs Monday to
 * Sunday (src/domain/weekDueBack.ts).
 */
export const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function parseMonth(value: string): { year: number; month: number } {
  const match = /^(\d{4})-(\d{2})$/.exec(value);
  if (!match) {
    throw new RangeError('Month must be formatted as YYYY-MM');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!Number.isInteger(year) || year < 1 || year > 9999 || month < 1 || month > 12) {
    throw new RangeError('Month is outside the supported calendar range');
  }
  return { year, month };
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** 0 for Sunday through 6 for Saturday. */
function sundayFirstWeekday(year: number, month: number, day: number): number {
  const monthOffsets = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
  const adjustedYear = year - (month < 3 ? 1 : 0);
  return (
    adjustedYear
    + Math.floor(adjustedYear / 4)
    - Math.floor(adjustedYear / 100)
    + Math.floor(adjustedYear / 400)
    + monthOffsets[month - 1]
    + day
  ) % 7;
}

function addDays(date: CalendarDate, offset: number): CalendarDate {
  let { year, month, day } = date;
  let remaining = offset;

  while (remaining > 0) {
    const limit = daysInMonth(year, month);
    if (day < limit) {
      day += 1;
    } else {
      day = 1;
      if (month === 12) {
        year += 1;
        month = 1;
      } else {
        month += 1;
      }
    }
    remaining -= 1;
  }

  while (remaining < 0) {
    if (day > 1) {
      day -= 1;
    } else {
      if (month === 1) {
        year -= 1;
        month = 12;
      } else {
        month -= 1;
      }
      day = daysInMonth(year, month);
    }
    remaining += 1;
  }

  return { year, month, day };
}

function toIsoDate({ year, month, day }: CalendarDate): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseIsoDate(value: string): CalendarDate | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return null;
  }
  return { year, month, day };
}

export function formatCalendarDate(isoDate: string): string {
  const parsed = parseIsoDate(isoDate);
  if (!parsed) {
    return isoDate;
  }
  return `${MONTH_NAMES[parsed.month - 1]} ${parsed.day}, ${parsed.year}`;
}

export function monthLabel(month: string): string {
  const parsed = parseMonth(month);
  return `${MONTH_NAMES[parsed.month - 1]} ${parsed.year}`;
}

export function monthRange(month: string): { startDate: string; endDate: string } {
  const parsed = parseMonth(month);
  return {
    startDate: toIsoDate({ ...parsed, day: 1 }),
    endDate: toIsoDate({ ...parsed, day: daysInMonth(parsed.year, parsed.month) }),
  };
}

export function moveMonth(month: string, offset: number): string {
  const parsed = parseMonth(month);
  const totalMonths = parsed.year * 12 + (parsed.month - 1) + offset;
  const year = Math.floor(totalMonths / 12);
  const nextMonth = ((totalMonths % 12) + 12) % 12 + 1;
  if (year < 1 || year > 9999) {
    throw new RangeError('Month is outside the supported calendar range');
  }
  return `${String(year).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
}

export function buildMonthCells(month: string): MonthCell[] {
  const parsed = parseMonth(month);
  const firstWeekday = sundayFirstWeekday(parsed.year, parsed.month, 1);
  const firstCell = addDays({ ...parsed, day: 1 }, -firstWeekday);

  return Array.from({ length: 42 }, (_, index) => {
    const cellDate = addDays(firstCell, index);
    return {
      ...cellDate,
      isoDate: toIsoDate(cellDate),
      inMonth: cellDate.year === parsed.year && cellDate.month === parsed.month,
    };
  });
}

export function formatCalendarCad(cents: number | bigint): string {
  return formatMoney(cents);
}

function dailyRoleMarker(shifts: ShiftSummary[]): string {
  const roles = new Set(shifts.map((shift) => shift.roleKind));
  if (roles.size === 1 && roles.has('normal')) {
    return 'Normal';
  }
  if (roles.size === 1 && roles.has('supervisor')) {
    return 'Supervisor';
  }
  return 'Split';
}

function markerTag(marker: string): string | undefined {
  // Normal is the everyday default; only the exceptions carry a visible tag.
  return marker === 'Supervisor' ? 'Sup' : marker === 'Split' ? 'Split' : undefined;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function MonthGrid({ month, shifts, onSelectShift, onChangeMonth, today, selectedDate }: MonthGridProps) {
  const gridRef = useRef<HTMLElement>(null);
  const touchStartRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const [dragOffsetX, setDragOffsetX] = useState(0);
  const [isDragging, setIsDragging] = useState(false);

  const shiftsByDate = new Map<string, ShiftSummary[]>();
  shifts.filter((shift) => shift.status === 'active').forEach((shift) => {
    const existing = shiftsByDate.get(shift.workDate) ?? [];
    existing.push(shift);
    shiftsByDate.set(shift.workDate, existing);
  });

  function navigateMonth(offset: -1 | 1) {
    if (onChangeMonth) {
      onChangeMonth(offset);
      return;
    }
    const container = gridRef.current?.closest('.calendar-month');
    const buttonLabel = offset > 0 ? 'Next month' : 'Previous month';
    container?.querySelector<HTMLButtonElement>(`button[aria-label="${buttonLabel}"]`)?.click();
  }

  function resetSwipe() {
    touchStartRef.current = null;
    setIsDragging(false);
    setDragOffsetX(0);
  }

  function handleTouchStart(event: TouchEvent<HTMLElement>) {
    if (event.touches.length !== 1) {
      resetSwipe();
      return;
    }
    const touch = event.touches[0];
    touchStartRef.current = { id: touch.identifier, x: touch.clientX, y: touch.clientY };
    setIsDragging(true);
    setDragOffsetX(0);
  }

  function handleTouchMove(event: TouchEvent<HTMLElement>) {
    const start = touchStartRef.current;
    if (!start || event.touches.length !== 1) {
      resetSwipe();
      return;
    }
    const touch = Array.from(event.touches).find((item) => item.identifier === start.id) ?? event.touches[0];
    const deltaX = touch.clientX - start.x;
    const deltaY = touch.clientY - start.y;
    if (!prefersReducedMotion() && Math.abs(deltaX) > Math.abs(deltaY)) {
      const clamped = Math.max(-MAX_SWIPE_OFFSET_PX, Math.min(MAX_SWIPE_OFFSET_PX, deltaX * 0.35));
      setDragOffsetX(clamped);
    } else {
      setDragOffsetX(0);
    }
  }

  function handleTouchEnd(event: TouchEvent<HTMLElement>) {
    const start = touchStartRef.current;
    resetSwipe();
    if (!start) {
      return;
    }
    const touch = Array.from(event.changedTouches).find((item) => item.identifier === start.id) ?? event.changedTouches[0];
    if (!touch) {
      return;
    }
    const deltaX = touch.clientX - start.x;
    const deltaY = touch.clientY - start.y;
    if (Math.abs(deltaX) >= MONTH_SWIPE_THRESHOLD_PX && Math.abs(deltaX) > Math.abs(deltaY)) {
      navigateMonth(deltaX < 0 ? 1 : -1);
    }
  }

  const reducedMotion = prefersReducedMotion();
  const swipeStyle: CSSProperties = reducedMotion
    ? { touchAction: 'pan-y' }
    : {
        touchAction: 'pan-y',
        transform: dragOffsetX !== 0 ? `translateX(${dragOffsetX}px)` : undefined,
        transition: isDragging ? undefined : 'transform 180ms ease-out',
      };

  return (
    <section
      aria-label="Calendar month grid"
      className="month-grid"
      onTouchCancel={resetSwipe}
      onTouchEnd={handleTouchEnd}
      onTouchMove={handleTouchMove}
      onTouchStart={handleTouchStart}
      ref={gridRef}
      role="grid"
      style={swipeStyle}
    >
      <div className="month-grid-row month-grid-weekdays" role="row">
        {WEEKDAY_LABELS.map((weekday) => <span key={weekday} role="columnheader">{weekday}</span>)}
      </div>
      {Array.from({ length: 6 }, (_, rowIndex) => (
        <div className="month-grid-row" key={rowIndex} role="row">
          {buildMonthCells(month).slice(rowIndex * 7, rowIndex * 7 + 7).map((cell, columnIndex) => {
          const dayShifts = shiftsByDate.get(cell.isoDate) ?? [];
          const totalTips = dayShifts.reduce((total, shift) => total + BigInt(shift.totalTipCents), 0n);
          const marker = dayShifts.length > 0 ? dailyRoleMarker(dayShifts) : undefined;
          const label = dayShifts.length === 0
            ? `${formatCalendarDate(cell.isoDate)}, no shifts`
            : `${formatCalendarDate(cell.isoDate)}, Total tips CAD ${formatCalendarCad(totalTips)}, ${marker}`;

            return (
              <div aria-colindex={columnIndex + 1} aria-rowindex={rowIndex + 2} className="month-grid-cell" key={cell.isoDate} role="gridcell">
                <button
                  aria-current={cell.isoDate === today ? 'date' : undefined}
                  aria-label={label}
                  className={[
                    'month-day',
                    cell.inMonth ? '' : 'month-day-outside',
                    dayShifts.length > 0 ? 'month-day--worked' : '',
                    cell.isoDate === today ? 'month-day--today' : '',
                    cell.isoDate === selectedDate ? 'month-day--selected' : '',
                  ].filter(Boolean).join(' ')}
                  onClick={() => {
                    if (dayShifts[0]) {
                      onSelectShift(dayShifts[0].id);
                    }
                  }}
                  type="button"
                >
                  <span className="month-day-number">{cell.day}</span>
                  {dayShifts.length > 0 ? (
                    <span className="month-day-summary">
                      <span className="month-day-amount">{formatCalendarCad(totalTips)}</span>
                      {marker && markerTag(marker) ? <span className="month-day-role">{markerTag(marker)}</span> : null}
                    </span>
                  ) : null}
                </button>
              </div>
            );
          })}
        </div>
      ))}
    </section>
  );
}
