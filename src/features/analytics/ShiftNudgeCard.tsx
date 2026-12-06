import type { PlannedShift } from '../../db/schedule';
import { formatWeekday, formatWeekdayDate } from '../../ui/format';
import type { ShiftNudge } from './shiftNudge';

type ShiftNudgeCardProps = {
  nudge: ShiftNudge;
  onLogPlanned: (shift: PlannedShift) => void;
};

/** A reminder under Add shift for shifts that may not be logged yet. */
export function ShiftNudgeCard({ nudge, onLogPlanned }: ShiftNudgeCardProps) {
  if (nudge.kind === 'planned') {
    const [oldest] = nudge.shifts;
    return (
      <section aria-label="Shifts to log" className="shift-nudge">
        <p className="shift-nudge__text">
          {nudge.shifts.length === 1
            ? `Your ${formatWeekday(oldest.workDate)} shift from 7shifts isn’t logged yet.`
            : `${nudge.shifts.length} shifts from 7shifts aren’t logged yet.`}
        </p>
        <button className="button-secondary" onClick={() => onLogPlanned(oldest)} type="button">
          Log {formatWeekdayDate(oldest.workDate)}
        </button>
      </section>
    );
  }

  return (
    <section aria-label="Shifts to log" className="shift-nudge">
      <p className="shift-nudge__text">
        {nudge.kind === 'since'
          ? `No shift logged since ${formatWeekdayDate(nudge.lastWorkDate)}, ${nudge.days} days ago.`
          : 'No shift logged in the last two weeks.'}
      </p>
    </section>
  );
}
