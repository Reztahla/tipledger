import { useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useHousehold } from '../../app/HouseholdProvider';
import {
  MAX_SHIFT_QUERY_DAYS,
  ShiftQueryError,
  isValidShiftQuery,
  listShiftPage,
  shiftDetail,
  type ShiftListCursor,
  type ShiftQuery,
  type ShiftSummary,
} from '../../db/shiftQueries';
import { formatMoney } from '../../ui/format';
import { Glyph } from '../../ui/Icons';
import { edmontonToday } from '../analytics/range';
import { HistoryFilters, type HistoryFilterValue } from './HistoryFilters';
import { MonthGrid, monthLabel, monthRange, moveMonth } from './MonthGrid';
import { ShiftDetails } from './ShiftDetails';
import { ShiftHistory } from './ShiftHistory';

type CalendarPageProps = {
  initialMonth?: string;
};

function initialFilters(month: string): HistoryFilterValue {
  return {
    ...monthRange(month),
    roles: [],
    payoutState: 'all',
    provenance: 'all',
    status: 'active',
  };
}

function activeFilterCount(filters: HistoryFilterValue, month: string): number {
  const range = monthRange(month);
  return [
    filters.startDate !== range.startDate || filters.endDate !== range.endDate,
    filters.roles.length > 0,
    filters.payoutState !== 'all',
    filters.provenance !== 'all',
    filters.status !== 'active',
  ].filter(Boolean).length;
}

export function CalendarPage({ initialMonth = edmontonToday().slice(0, 7) }: CalendarPageProps) {
  const { householdId } = useHousehold();
  const queryClient = useQueryClient();
  const [month, setMonth] = useState(initialMonth);
  const [filters, setFilters] = useState<HistoryFilterValue>(() => initialFilters(initialMonth));
  const [selectedShiftId, setSelectedShiftId] = useState<string>();
  const detailRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const query: ShiftQuery = useMemo(() => ({ householdId, ...filters }), [filters, householdId]);
  const shifts = useInfiniteQuery({
    queryKey: ['shifts', householdId, query],
    initialPageParam: null as ShiftListCursor | null,
    queryFn: ({ pageParam }) => listShiftPage(query, { cursor: pageParam }),
    getNextPageParam: (lastPage) => (lastPage.hasMore ? lastPage.nextCursor : undefined),
  });

  // Shift details open as a full-screen layer above the calendar; focus moves
  // into it and returns to the day or history row that opened it.
  useEffect(() => {
    if (selectedShiftId) {
      detailRef.current?.focus({ preventScroll: true });
      return;
    }
    const origin = returnFocusRef.current;
    returnFocusRef.current = null;
    if (origin?.isConnected) {
      origin.focus({ preventScroll: true });
    }
  }, [selectedShiftId]);

  function selectShift(shiftId: string): void {
    if (!selectedShiftId && document.activeElement instanceof HTMLElement) {
      returnFocusRef.current = document.activeElement;
    }
    setSelectedShiftId(shiftId);
  }

  function changeMonth(offset: number) {
    const nextMonth = moveMonth(month, offset);
    setMonth(nextMonth);
    setFilters((current) => ({ ...current, ...monthRange(nextMonth) }));
  }

  async function refreshAuthoritativeData(shiftId: string): Promise<void> {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['shifts', householdId] }),
      queryClient.invalidateQueries({ queryKey: shiftDetail(householdId, shiftId) }),
    ]);
  }

  const MAX_MONTH_GRID_PAGES = 10;
  const queryIsValid = useMemo(() => isValidShiftQuery(query), [query]);
  const displayedMonthRange = useMemo(() => monthRange(month), [month]);
  const monthGridRange = useMemo(() => {
    const startDate = filters.startDate > displayedMonthRange.startDate ? filters.startDate : displayedMonthRange.startDate;
    const endDate = filters.endDate < displayedMonthRange.endDate ? filters.endDate : displayedMonthRange.endDate;
    return startDate <= endDate ? { startDate, endDate } : null;
  }, [displayedMonthRange.endDate, displayedMonthRange.startDate, filters.endDate, filters.startDate]);
  const rangeExtendsOutsideMonth = filters.startDate < displayedMonthRange.startDate || filters.endDate > displayedMonthRange.endDate;
  const needsSeparateMonthQuery = queryIsValid
    && filters.status !== 'deleted'
    && monthGridRange !== null
    && (rangeExtendsOutsideMonth || Boolean(shifts.hasNextPage));
  const monthGridQuery = useQuery({
    queryKey: [
      'shifts',
      householdId,
      'month-grid',
      month,
      monthGridRange?.startDate,
      monthGridRange?.endDate,
      filters.roles,
      filters.payoutState,
      filters.provenance,
    ],
    enabled: needsSeparateMonthQuery,
    queryFn: async (): Promise<ShiftSummary[]> => {
      if (!monthGridRange) return [];
      const monthQuery: ShiftQuery = {
        householdId,
        startDate: monthGridRange.startDate,
        endDate: monthGridRange.endDate,
        roles: filters.roles,
        payoutState: filters.payoutState,
        provenance: filters.provenance,
        status: 'active',
      };
      const all: ShiftSummary[] = [];
      let cursor: ShiftListCursor | null = null;
      for (let pageIndex = 0; pageIndex < MAX_MONTH_GRID_PAGES; pageIndex += 1) {
        const page = await listShiftPage(monthQuery, { cursor });
        all.push(...page.shifts);
        if (!page.hasMore || !page.nextCursor) {
          break;
        }
        cursor = page.nextCursor;
      }
      return all;
    },
  });

  const loadedShifts = useMemo(
    () => shifts.data?.pages.flatMap((page) => page.shifts) ?? [],
    [shifts.data],
  );
  const visibleMonthShifts = useMemo(() => {
    if (!queryIsValid || filters.status === 'deleted' || monthGridRange === null) {
      return [];
    }
    if (needsSeparateMonthQuery) {
      return (monthGridQuery.data ?? []).filter((shift) => (
        shift.status === 'active' && shift.workDate.startsWith(`${month}-`)
      ));
    }
    return loadedShifts.filter((shift) => (
      shift.status === 'active' && shift.workDate.startsWith(`${month}-`)
    ));
  }, [filters.status, loadedShifts, month, monthGridQuery.data, monthGridRange, needsSeparateMonthQuery, queryIsValid]);
  const monthGridReady = queryIsValid && (needsSeparateMonthQuery ? monthGridQuery.isSuccess : Boolean(shifts.data));
  const monthTips = visibleMonthShifts.reduce((total, shift) => total + BigInt(shift.totalTipCents), 0n);
  const selectedDate = (
    loadedShifts.find((shift) => shift.id === selectedShiftId)
    ?? visibleMonthShifts.find((shift) => shift.id === selectedShiftId)
  )?.workDate;
  const filterCount = activeFilterCount(filters, month);
  const queryErrorMessage = shifts.error instanceof ShiftQueryError && shifts.error.kind === 'invalid-query'
    ? `Choose a valid date range of ${MAX_SHIFT_QUERY_DAYS} days or fewer.`
    : 'Unable to load shifts. Please try again.';

  return (
    <main className="calendar-page">
      <div className="page-stack" inert={selectedShiftId ? true : undefined}>
        <header className="page-header">
          <h1>Calendar</h1>
        </header>
        <section aria-labelledby="calendar-month-heading" className="card calendar-month">
          <div className="calendar-page__month-controls">
            <button aria-label="Previous month" className="icon-button" onClick={() => changeMonth(-1)} type="button">
              <Glyph name="chevron-left" size={20} />
            </button>
            <h2 id="calendar-month-heading">{monthLabel(month)}</h2>
            <button aria-label="Next month" className="icon-button" onClick={() => changeMonth(1)} type="button">
              <Glyph name="chevron-right" size={20} />
            </button>
          </div>
          {monthGridReady ? (
            <p className="calendar-month__summary">
              {visibleMonthShifts.length} {visibleMonthShifts.length === 1 ? 'shift' : 'shifts'}
              {visibleMonthShifts.length > 0 ? <> · <strong>{formatMoney(monthTips)}</strong> in tips</> : null}
            </p>
          ) : null}
          <MonthGrid
            month={month}
            onSelectShift={selectShift}
            selectedDate={selectedDate}
            shifts={visibleMonthShifts}
            today={edmontonToday()}
          />
        </section>
        <details className="card filter-disclosure">
          <summary>
            <Glyph name="sliders" size={18} />
            <span className="filter-disclosure__title">Filter history</span>
            <span className="filter-disclosure__count">{filterCount === 0 ? null : `${filterCount} applied`}</span>
            <span className="filter-disclosure__chevron"><Glyph name="chevron-down" size={16} /></span>
          </summary>
          <HistoryFilters onChange={setFilters} value={filters} />
        </details>
        {shifts.isPending ? <p className="card__caption" role="status">Loading shifts…</p> : null}
        {shifts.isError ? <p role="alert">{queryErrorMessage}</p> : null}
        {!shifts.isPending && !shifts.isError ? (
          <>
            <ShiftHistory onSelectShift={selectShift} selectedShiftId={selectedShiftId} shifts={loadedShifts} />
            {shifts.hasNextPage ? (
              <div className="action-row">
                <button
                  className="secondary-button"
                  disabled={shifts.isFetchingNextPage}
                  onClick={() => void shifts.fetchNextPage()}
                  type="button"
                >
                  {shifts.isFetchingNextPage ? 'Loading more shifts…' : 'Load more shifts'}
                </button>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
      {selectedShiftId ? (
        <div className="layer" ref={detailRef} tabIndex={-1}>
          <div className="layer__bar">
            <button aria-label="Back to calendar" className="layer__back" onClick={() => setSelectedShiftId(undefined)} type="button">
              <Glyph name="chevron-left" size={20} />
              Calendar
            </button>
          </div>
          <div className="layer__body">
            <ShiftDetails key={selectedShiftId} onAuthoritativeChange={refreshAuthoritativeData} shiftId={selectedShiftId} />
          </div>
        </div>
      ) : null}
    </main>
  );
}
