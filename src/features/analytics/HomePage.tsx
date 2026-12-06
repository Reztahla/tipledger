import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useHousehold } from '../../app/HouseholdProvider';
import { getSummary } from '../../db/reporting';
import { listPlannedShifts } from '../../db/schedule';
import { getShift, listShifts, type ShiftDetails } from '../../db/shiftQueries';
import {
  formatDateRange,
  formatDuration,
  formatLongDate,
  formatMoney,
  formatShortWeekday,
} from '../../ui/format';
import { MoneyFigure } from '../../ui/MoneyFigure';
import { Glyph } from '../../ui/Icons';
import { TransientState } from '../../ui/RouteIllustration';
import { PlannedShiftsCard } from '../schedule/PlannedShiftsCard';
import { plannedShiftPrefill } from '../schedule/plannedShiftPrefill';
import { ShiftForm, type ShiftPrefill } from '../shifts/ShiftForm';
import { addCalendarDays, edmontonShiftDate, mondayWeekRange } from './range';
import { RollingEarningsChart } from './RollingEarningsChart';
import { LOOKBACK_DAYS, needsLastLoggedShift, shiftNudge } from './shiftNudge';
import { ShiftNudgeCard } from './ShiftNudgeCard';
import { SummaryCards } from './SummaryCards';
import { hasValidReportRange, useReportFilters } from './useReportFilters';
import type { RecentShift } from './types';

type HomePageProps = {
  initialNow?: Date;
};

function roleLabel(roleKind: RecentShift['roleKind']): string {
  return roleKind === 'split' ? 'Split' : roleKind === 'normal' ? 'Normal' : 'Supervisor';
}

function RecentShiftCard({ shift }: { shift: RecentShift | null }) {
  return (
    <section aria-labelledby="recent-shift-heading" className="card recent-shift">
      <div className="card__header">
        <h2 id="recent-shift-heading">Recent shift</h2>
        {shift ? (
          <p className="recent-shift__total">
            <strong>{formatMoney(shift.netRecordedEarningsCents)}</strong>
          </p>
        ) : null}
      </div>
      {shift ? (
        <div className="recent-shift__body">
          <span aria-hidden="true" className="date-badge">
            <span>{formatShortWeekday(shift.workDate)}</span>
            <strong>{Number(shift.workDate.slice(8, 10))}</strong>
          </span>
          <div className="recent-shift__main">
            <p className="recent-shift__date">{formatLongDate(shift.workDate)}</p>
            <p className="recent-shift__meta">
              <span className={`role-tag role-tag--${shift.roleKind}`}>{roleLabel(shift.roleKind)}</span>
              <span>{formatDuration(shift.durationMinutes)} · {formatMoney(shift.grossWageCents)} wages · {formatMoney(shift.totalTipCents)} tips</span>
            </p>
          </div>
        </div>
      ) : <p className="empty-copy">No recent shift in this period.</p>}
    </section>
  );
}

type WeekDueBackCardProps = {
  dueBackCents: number | undefined;
  isPending: boolean;
  isError: boolean;
  weekStart: string;
  weekEnd: string;
};

function WeekDueBackCard({ dueBackCents, isPending, isError, weekStart, weekEnd }: WeekDueBackCardProps) {
  return (
    <section
      aria-labelledby="week-due-back-heading"
      className="card home-week-due-back"
      data-testid="week-due-back-card"
    >
      <div className="card__header">
        <h2 id="week-due-back-heading">This week's due-back</h2>
        <p className="card__meta">{formatDateRange(weekStart, weekEnd)}</p>
      </div>
      {isPending ? <p className="card__caption" role="status">Loading this week's due-back…</p> : null}
      {isError ? <p role="alert">Unable to load this week's due-back.</p> : null}
      {!isPending && !isError && dueBackCents !== undefined ? (
        <strong className="figure figure--owed"><MoneyFigure cents={dueBackCents} /></strong>
      ) : null}
    </section>
  );
}

export function HomePage({ initialNow }: HomePageProps) {
  const { householdId, userId } = useHousehold();
  const queryClient = useQueryClient();
  const now = initialNow ?? new Date();
  const { filter, setStartDate, setEndDate, toggleRole } = useReportFilters(householdId, initialNow);
  const [showShiftForm, setShowShiftForm] = useState(false);
  const [editingShift, setEditingShift] = useState<ShiftDetails>();
  const [editingState, setEditingState] = useState<'idle' | 'loading' | 'error'>('idle');
  const [prefill, setPrefill] = useState<ShiftPrefill>();
  const addShiftRef = useRef<HTMLButtonElement>(null);
  const entryRef = useRef<HTMLElement>(null);
  const entryWasOpen = useRef(false);
  const rangeIsValid = hasValidReportRange(filter);
  const weekRange = mondayWeekRange(now);
  const report = useQuery({
    queryKey: ['home-report', householdId, filter.startDate, filter.endDate, filter.roles],
    queryFn: () => getSummary(filter),
    enabled: rangeIsValid,
  });
  const shiftDate = edmontonShiftDate(now);
  const plannedRange = { from: addCalendarDays(shiftDate, -7), to: addCalendarDays(shiftDate, 56) };
  const plannedShifts = useQuery({
    queryKey: ['planned-shifts', householdId, plannedRange.from, plannedRange.to],
    queryFn: () => listPlannedShifts(householdId, plannedRange.from, plannedRange.to),
  });
  // The latest active shift's date within the lookback, or null when there is none.
  // Only the gap note reads it, and that note never shows once 7shifts covers past days.
  const lookbackStart = addCalendarDays(shiftDate, -(LOOKBACK_DAYS - 1));
  const lastLogged = useQuery({
    queryKey: ['shifts', householdId, 'last-logged', lookbackStart, shiftDate],
    enabled: needsLastLoggedShift(plannedShifts.data, shiftDate),
    queryFn: async () => {
      const shifts = await listShifts({
        householdId,
        startDate: lookbackStart,
        endDate: shiftDate,
        roles: [],
        payoutState: 'all',
        provenance: 'all',
        status: 'active',
      });
      return shifts.reduce<string | null>((latest, shift) => (latest === null || shift.workDate > latest ? shift.workDate : latest), null);
    },
  });
  const nudge = shiftNudge({ planned: plannedShifts.data, lastLoggedWorkDate: lastLogged.data, today: shiftDate });
  const weekDueBack = useQuery({
    queryKey: ['home-week-due-back', householdId, weekRange.startDate, weekRange.endDate],
    queryFn: () => getSummary({
      householdId,
      startDate: weekRange.startDate,
      endDate: weekRange.endDate,
      roles: [],
    }),
  });

  // Shift entry opens as a full-screen layer: move focus into it, and back to
  // the Add shift action when it closes. A 7shifts prefill moves focus straight
  // to Due-back tips inside ShiftForm.
  useEffect(() => {
    if (showShiftForm) {
      if (!entryWasOpen.current) {
        entryWasOpen.current = true;
        if (!prefill) {
          entryRef.current?.focus({ preventScroll: true });
        }
      }
    } else if (entryWasOpen.current) {
      entryWasOpen.current = false;
      addShiftRef.current?.focus({ preventScroll: true });
    }
  }, [showShiftForm, prefill]);

  function handleSavedShift(): void {
    setShowShiftForm(false);
    setEditingShift(undefined);
    setEditingState('idle');
    setPrefill(undefined);
    void queryClient.invalidateQueries({ queryKey: ['home-report', householdId] });
    void queryClient.invalidateQueries({ queryKey: ['home-week-due-back', householdId] });
    void queryClient.invalidateQueries({ queryKey: ['planned-shifts', householdId] });
    void queryClient.invalidateQueries({ queryKey: ['shifts', householdId] });
  }

  async function handleEditExisting(shiftId: string): Promise<void> {
    setEditingShift(undefined);
    setEditingState('loading');
    try {
      const shift = await getShift(shiftId);
      setEditingShift(shift);
      setEditingState('idle');
    } catch {
      setEditingShift(undefined);
      setEditingState('error');
    }
  }

  function openNewShift(): void {
    setEditingShift(undefined);
    setEditingState('idle');
    setPrefill(undefined);
    setShowShiftForm(true);
  }

  function openPlannedShift(planned: ShiftPrefill): void {
    setEditingShift(undefined);
    setEditingState('idle');
    setPrefill(planned);
    setShowShiftForm(true);
  }

  function closeShiftEntry(): void {
    setShowShiftForm(false);
    setEditingShift(undefined);
    setEditingState('idle');
    setPrefill(undefined);
  }

  const rolesSummary = filter.roles.length === 1
    ? `${filter.roles[0] === 'normal' ? 'Normal' : 'Supervisor'} only`
    : 'All roles';

  return (
    <main className="home-page">
      <div className="page-stack" inert={showShiftForm || undefined}>
        <header className="page-header home-header">
          <h1>Home</h1>
        </header>
        <button className="add-shift" onClick={openNewShift} ref={addShiftRef} type="button">
          <Glyph name="plus" size={20} />
          Add shift
        </button>

        {nudge ? <ShiftNudgeCard nudge={nudge} onLogPlanned={(shift) => openPlannedShift(plannedShiftPrefill(shift))} /> : null}

        <WeekDueBackCard
          dueBackCents={weekDueBack.data?.dueBackCents}
          isError={weekDueBack.isError}
          isPending={weekDueBack.isPending}
          weekEnd={weekRange.endDate}
          weekStart={weekRange.startDate}
        />

        {plannedShifts.data ? (
          <PlannedShiftsCard onSelect={openPlannedShift} shifts={plannedShifts.data} today={shiftDate} />
        ) : null}

        <details className="period-bar">
          <summary>
            <span className="period-bar__text">
              <span className="period-bar__label">Report period</span>
              <span className="period-bar__value">{formatDateRange(filter.startDate, filter.endDate)} · {rolesSummary}</span>
            </span>
            <span className="period-bar__action">Change</span>
          </summary>
          <section aria-label="Report filters" className="report-filters">
            <label>
              Report start date
              <input onChange={(event) => setStartDate(event.target.value)} type="date" value={filter.startDate} />
            </label>
            <label>
              Report end date
              <input onChange={(event) => setEndDate(event.target.value)} type="date" value={filter.endDate} />
            </label>
            <fieldset className="chip-group">
              <legend>Roles</legend>
              <div className="chip-row">
                <label className="chip">
                  <input checked={filter.roles.includes('normal')} onChange={() => toggleRole('normal')} type="checkbox" />
                  Normal
                </label>
                <label className="chip">
                  <input checked={filter.roles.includes('supervisor')} onChange={() => toggleRole('supervisor')} type="checkbox" />
                  Supervisor
                </label>
              </div>
            </fieldset>
          </section>
        </details>

        {!rangeIsValid ? (
          <TransientState kind="error">
            <p role="alert">Choose a valid report date range.</p>
          </TransientState>
        ) : null}
        {rangeIsValid && report.isPending ? (
          <TransientState kind="loading">
            <p role="status">Loading household report…</p>
          </TransientState>
        ) : null}
        {rangeIsValid && report.isError ? (
          <TransientState kind="error">
            <p role="alert">Unable to load the home report. Please refresh.</p>
          </TransientState>
        ) : null}
        {rangeIsValid && report.data ? (
          <>
            {report.data.shiftCount === 0 ? (
              <TransientState kind="empty">
                <p className="home-empty-state empty-copy">No shifts recorded in this period.</p>
              </TransientState>
            ) : null}
            <SummaryCards summary={report.data} />
            <div className="home-secondary-grid">
              <RollingEarningsChart points={report.data.rollingEarnings} />
              <RecentShiftCard shift={report.data.recentShift} />
            </div>
          </>
        ) : null}
      </div>

      {showShiftForm ? (
        <section aria-label="Add shift" className="layer home-shift-entry" ref={entryRef} tabIndex={-1}>
          <div className="layer__bar">
            <button aria-label="Close shift entry" className="layer__back" onClick={closeShiftEntry} type="button">
              <Glyph name="chevron-left" size={20} />
              Close
            </button>
          </div>
          <div className="layer__body">
            {editingState === 'loading' ? <p className="card__caption" role="status">Loading the saved shift…</p> : null}
            {editingState === 'error' ? <p role="alert">Unable to load that saved shift. Try again.</p> : null}
            {editingState !== 'loading' ? (
              <ShiftForm
                authenticatedUserId={userId}
                householdId={householdId}
                initialShift={editingShift}
                onEditExisting={handleEditExisting}
                prefill={prefill}
                onSaved={handleSavedShift}
              />
            ) : null}
          </div>
        </section>
      ) : null}
    </main>
  );
}
