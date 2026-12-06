import type { PlannedShift } from '../../db/schedule';
import { formatShortWeekday, formatWeekdayDate } from '../../ui/format';
import { minutesToTimeInput } from '../shifts/shiftFormSchema';
import type { ShiftPrefill } from '../shifts/ShiftForm';
import { plannedShiftPrefill } from './plannedShiftPrefill';
import { isNotLoggedYet, isPastPlannedShift } from './plannedShiftStatus';

type PlannedShiftsCardProps = {
  shifts: PlannedShift[];
  today: string;
  onSelect: (prefill: ShiftPrefill) => void;
};

const MAX_UPCOMING = 7;

function timeRange(shift: PlannedShift): string {
  const start = minutesToTimeInput(shift.startMinute);
  return shift.endMinute === null ? `${start} start` : `${start}–${minutesToTimeInput(shift.endMinute)}`;
}

function PlannedShiftRow({ shift, onSelect }: { shift: PlannedShift; onSelect: PlannedShiftsCardProps['onSelect'] }) {
  const label = `${formatWeekdayDate(shift.workDate)}, ${timeRange(shift)}`;
  const body = (
    <>
      <span aria-hidden="true" className="date-badge">
        <span>{formatShortWeekday(shift.workDate)}</span>
        <strong>{Number(shift.workDate.slice(8, 10))}</strong>
      </span>
      <span className="planned-shift__main">
        <span className="planned-shift__date">{formatWeekdayDate(shift.workDate)}</span>
        <span className="planned-shift__meta">{timeRange(shift)}</span>
      </span>
    </>
  );

  if (shift.hasLoggedShift) {
    return (
      <li className="planned-shift planned-shift--logged">
        {body}
        <span className="planned-shift__state">Logged</span>
      </li>
    );
  }
  return (
    <li>
      <button
        aria-label={`Log planned shift: ${label}`}
        className="planned-shift"
        onClick={() => onSelect(plannedShiftPrefill(shift))}
        type="button"
      >
        {body}
        <span className="planned-shift__state">Log</span>
      </button>
    </li>
  );
}

/** Shifts pre-loaded from 7shifts. They carry no money until saved as a shift. */
export function PlannedShiftsCard({ shifts, today, onSelect }: PlannedShiftsCardProps) {
  const notLogged = shifts.filter((shift) => isNotLoggedYet(shift, today));
  const upcoming = shifts.filter((shift) => !isPastPlannedShift(shift, today)).slice(0, MAX_UPCOMING);

  if (notLogged.length === 0 && upcoming.length === 0) {
    return null;
  }

  return (
    <section aria-labelledby="planned-shifts-heading" className="card planned-shifts">
      <div className="card__header">
        <h2 id="planned-shifts-heading">Planned shifts</h2>
        <p className="card__meta">From 7shifts</p>
      </div>
      {notLogged.length > 0 ? (
        <>
          <h3 className="planned-shifts__group">Not logged yet</h3>
          <ul aria-label="Planned shifts not logged yet" className="planned-shifts__list">
            {notLogged.map((shift) => <PlannedShiftRow key={shift.id} onSelect={onSelect} shift={shift} />)}
          </ul>
        </>
      ) : null}
      {upcoming.length > 0 ? (
        <>
          <h3 className="planned-shifts__group">Upcoming</h3>
          <ul aria-label="Upcoming planned shifts" className="planned-shifts__list">
            {upcoming.map((shift) => <PlannedShiftRow key={shift.id} onSelect={onSelect} shift={shift} />)}
          </ul>
        </>
      ) : null}
      <p className="card__caption">Tap a shift to log it with its times filled in. Add tips before saving.</p>
    </section>
  );
}
