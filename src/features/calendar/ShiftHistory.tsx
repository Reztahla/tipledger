import type { ShiftSummary } from '../../db/shiftQueries';
import { formatDuration, formatShortWeekday } from '../../ui/format';
import { Glyph } from '../../ui/Icons';
import { formatCalendarCad, formatCalendarDate } from './MonthGrid';

type ShiftHistoryProps = {
  shifts: ShiftSummary[];
  selectedShiftId?: string;
  onSelectShift: (shiftId: string) => void;
};

function roleLabel(roleKind: ShiftSummary['roleKind']): string {
  return roleKind === 'split' ? 'Split' : roleKind === 'normal' ? 'Normal' : 'Supervisor';
}

export function ShiftHistory({ shifts, selectedShiftId, onSelectShift }: ShiftHistoryProps) {
  return (
    <section aria-labelledby="shift-history-heading" className="card shift-history">
      <div className="card__header">
        <h2 id="shift-history-heading">Shift history</h2>
        {shifts.length > 0 ? <p className="card__meta">{shifts.length} {shifts.length === 1 ? 'shift' : 'shifts'}</p> : null}
      </div>
      {shifts.length === 0 ? <p className="empty-copy">No shifts match these filters.</p> : (
        <ul className="row-list">
          {shifts.map((shift) => {
            const summaryId = `shift-history-summary-${shift.id}`;
            const amountId = `shift-history-amount-${shift.id}`;
            return (
              <li key={shift.id}>
                <button
                  aria-describedby={`${summaryId} ${amountId}`}
                  aria-label={`View shift on ${formatCalendarDate(shift.workDate)}`}
                  aria-pressed={selectedShiftId === shift.id}
                  className="history-row"
                  onClick={() => onSelectShift(shift.id)}
                  type="button"
                >
                  <span aria-hidden="true" className="date-badge">
                    <span>{formatShortWeekday(shift.workDate)}</span>
                    <strong>{Number(shift.workDate.slice(8, 10))}</strong>
                  </span>
                  <span className="history-row__body shift-history__summary" id={summaryId}>
                    <span className="history-row__tags">
                      <span className={`role-tag role-tag--${shift.roleKind}`}>{roleLabel(shift.roleKind)}</span>
                      {shift.status === 'active' ? null : <span className="status-tag">Deleted</span>}
                    </span>
                    <span className="history-row__meta">{formatDuration(shift.durationMinutes)}<span className="sr-only"> · Total tips</span></span>
                  </span>
                  <span className="history-row__amount shift-history__amount" id={amountId}>{formatCalendarCad(shift.totalTipCents)}</span>
                  <Glyph name="chevron-right" size={16} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
