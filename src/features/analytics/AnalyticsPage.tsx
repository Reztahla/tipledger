import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Role } from '../../domain/types';
import { useHousehold } from '../../app/HouseholdProvider';
import { TransientState } from '../../ui/RouteIllustration';
import { getAnalyticsReport } from '../../db/reporting';
import { BestDaysChart } from './BestDaysChart';
import { CumulativeEarningsChart } from './CumulativeEarningsChart';
import { HoursByRoleChart } from './HoursByRoleChart';
import { MonthlyEarningsChart } from './MonthlyEarningsChart';
import { PayoutStatusChart } from './PayoutStatusChart';
import { PeriodPicker, type PeriodPreset } from './PeriodPicker';
import { monthRange } from './range';
import { SummaryCards } from './SummaryCards';
import { hasValidReportRange, useReportFilters } from './useReportFilters';
import { WEEKDAYS } from './chartOptions';
import { formatMoney } from '../../ui/format';
import type { AnalyticsContributingShift, BestDayPoint } from './types';

type AnalyticsPageProps = {
  initialNow?: Date;
};

function toggleLabel(role: Role): string {
  return role === 'normal' ? 'Normal' : 'Supervisor';
}

type DrillDown =
  | { kind: 'month'; month: string }
  | { kind: 'role'; role: Role }
  | { kind: 'weekday'; weekday: BestDayPoint['weekday'] };

function roleKindLabel(roleKind: AnalyticsContributingShift['roleKind']): string {
  return roleKind === 'normal' ? 'Normal' : roleKind === 'supervisor' ? 'Supervisor' : 'Split';
}

function isoWeekday(workDate: string): BestDayPoint['weekday'] {
  const [year, month, day] = workDate.split('-').map(Number);
  const sundayBased = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return (sundayBased === 0 ? 7 : sundayBased) as BestDayPoint['weekday'];
}

function drillDownHeading(drillDown: DrillDown): string {
  switch (drillDown.kind) {
    case 'month': {
      const [year, month] = drillDown.month.split('-').map(Number);
      return `${new Intl.DateTimeFormat('en-CA', { month: 'long', timeZone: 'UTC', year: 'numeric' }).format(new Date(Date.UTC(year, month - 1, 1)))} contributing shifts`;
    }
    case 'role':
      return `${toggleLabel(drillDown.role)} contributing shifts`;
    case 'weekday':
      return `${WEEKDAYS[drillDown.weekday]} contributing shifts`;
  }
}

function drillDownEmptyMessage(drillDown: DrillDown): string {
  return `No contributing shifts for this ${drillDown.kind} in the selected period.`;
}

function isContributorInDrillDown(shift: AnalyticsContributingShift, drillDown: DrillDown): boolean {
  switch (drillDown.kind) {
    case 'month':
      return shift.workDate.slice(0, 7) === drillDown.month;
    case 'role':
      return shift.roleKind === drillDown.role || shift.roleKind === 'split';
    case 'weekday':
      return isoWeekday(shift.workDate) === drillDown.weekday;
  }
}

export function AnalyticsPage({ initialNow }: AnalyticsPageProps) {
  const { householdId } = useHousehold();
  const { filter, setEndDate, setRange, setRoles, setStartDate, toggleRole } = useReportFilters(householdId, initialNow);
  const [preset, setPreset] = useState<PeriodPreset>('month');
  const [drillDown, setDrillDown] = useState<DrillDown>();
  const rangeIsValid = hasValidReportRange(filter);
  const analytics = useQuery({
    queryKey: ['analytics', householdId, filter.startDate, filter.endDate, filter.roles],
    queryFn: () => getAnalyticsReport(filter),
    enabled: rangeIsValid,
  });
  const matchingContributingShifts = drillDown && analytics.data
    ? analytics.data.contributingShifts.filter((shift) => isContributorInDrillDown(shift, drillDown))
    : [];
  const drillDownResultsRef = useRef<HTMLElement>(null);
  const revealedDrillDown = useRef<DrillDown>(undefined);
  const drillDownReady = Boolean(drillDown && analytics.data);

  // Contributing shifts render below the charts; bring each new drill-down into view once.
  useEffect(() => {
    if (!drillDown || !drillDownReady || revealedDrillDown.current === drillDown) {
      return;
    }
    revealedDrillDown.current = drillDown;
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    drillDownResultsRef.current?.scrollIntoView?.({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
  }, [drillDown, drillDownReady]);

  function selectPreset(nextPreset: PeriodPreset, nextRange: { startDate: string; endDate: string }) {
    setPreset(nextPreset);
    setDrillDown(undefined);
    setRange(nextRange);
  }

  function selectMonth(month: string) {
    setPreset('custom');
    setDrillDown({ kind: 'month', month });
    setRange(monthRange(month));
  }

  function selectRole(role: Role) {
    setDrillDown({ kind: 'role', role });
    setRoles([role]);
  }

  function selectWeekday(weekday: BestDayPoint['weekday']) {
    setDrillDown({ kind: 'weekday', weekday });
  }

  function updateStartDate(startDate: string) {
    setPreset('custom');
    setDrillDown(undefined);
    setStartDate(startDate);
  }

  function updateEndDate(endDate: string) {
    setPreset('custom');
    setDrillDown(undefined);
    setEndDate(endDate);
  }

  return (
    <main className="analytics-page">
      <header className="page-header analytics-header">
        <h1>Analytics</h1>
      </header>

      <PeriodPicker
        now={initialNow}
        onEndDateChange={updateEndDate}
        onPresetChange={selectPreset}
        onStartDateChange={updateStartDate}
        preset={preset}
        value={filter}
      />

      <fieldset className="chip-group analytics-role-filter">
        <legend>Roles</legend>
        <div className="chip-row">
          {(['normal', 'supervisor'] as Role[]).map((role) => (
            <label className="chip" key={role}>
              <input checked={filter.roles.includes(role)} onChange={() => { setDrillDown(undefined); toggleRole(role); }} type="checkbox" />
              {toggleLabel(role)}
            </label>
          ))}
        </div>
      </fieldset>

      {drillDown ? <p className="analytics-drilldown" role="status">Drill-down filter: {drillDownHeading(drillDown).replace(' contributing shifts', '')}.</p> : null}
      {!rangeIsValid ? (
        <TransientState kind="error">
          <p role="alert">Choose a valid report date range.</p>
        </TransientState>
      ) : null}
      {rangeIsValid && analytics.isPending ? (
        <TransientState kind="loading">
          <p role="status">Loading analytics…</p>
        </TransientState>
      ) : null}
      {rangeIsValid && analytics.isError ? (
        <TransientState kind="error">
          <p role="alert">Unable to load analytics. Please refresh.</p>
        </TransientState>
      ) : null}

      {rangeIsValid && analytics.data ? (
        <>
          <SummaryCards
            summary={analytics.data.summary}
            thisWeekDueBackCents={preset === 'week' ? analytics.data.summary.dueBackCents : undefined}
          />
          <div className="analytics-chart-grid">
            <MonthlyEarningsChart onDrillDown={selectMonth} points={analytics.data.monthlyEarnings} />
            <HoursByRoleChart onDrillDown={selectRole} points={analytics.data.hoursByRole} />
            <CumulativeEarningsChart points={analytics.data.cumulativeEarnings} />
            <BestDaysChart onDrillDown={selectWeekday} points={analytics.data.bestDays} />
            <PayoutStatusChart points={analytics.data.payoutStatus} />
          </div>
        </>
      ) : null}

      {drillDown && analytics.data ? (
        <section aria-labelledby="contributing-shifts-heading" className="card analytics-drilldown-results" ref={drillDownResultsRef}>
          <h2 id="contributing-shifts-heading">{drillDownHeading(drillDown)}</h2>
          {matchingContributingShifts.length === 0 ? (
            <p>{drillDownEmptyMessage(drillDown)}</p>
          ) : null}
          {matchingContributingShifts.length > 0 ? (
            <ul className="row-list contributor-list">
              {matchingContributingShifts.map((shift) => (
                <li key={shift.id}>
                  <strong>{shift.workDate} · {roleKindLabel(shift.roleKind)} · {formatMoney(shift.netRecordedEarningsCents)}</strong>
                  <span>
                    {shift.selectedMinutes} selected minutes · {formatMoney(shift.grossWageCents)} wages · {formatMoney(shift.deductionCents)} deductions · {formatMoney(shift.dueBackCents)} due-back · {formatMoney(shift.cashCents)} cash
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}
    </main>
  );
}
