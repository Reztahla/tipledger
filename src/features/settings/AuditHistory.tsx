import type { AuditEvent } from '../../db/settings';
import { edmontonFormat } from '../../domain/edmontonTime';

type AuditHistoryProps = {
  events: AuditEvent[];
  hasMore: boolean;
  isLoadingOlder: boolean;
  onLoadOlder: () => void;
};

function formatJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

const AUDIT_DATE = edmontonFormat({
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});

const AUDIT_TIME = edmontonFormat({
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZoneName: 'short',
});

/** Audit times read in Edmonton time, labelled MST or MDT as the clocks then were. */
function formatAuditTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return `${AUDIT_DATE.format(date)}, ${AUDIT_TIME.format(date)}`;
}

export function AuditHistory({ events, hasMore, isLoadingOlder, onLoadOlder }: AuditHistoryProps) {
  return (
    <section aria-labelledby="audit-history-heading" className="settings-section audit-history">
      <h2 id="audit-history-heading">Audit history</h2>
      {events.length === 0 ? <p className="empty-copy">No matching audit events.</p> : null}
      <ol>
        {events.map((event) => (
          <li key={event.id}>
            <article aria-label={`${event.entityType} ${event.operation}`} className="audit-event">
              <header>
                <strong className="audit-event__title">{event.entityType} {event.operation}</strong>
                <time dateTime={event.createdAt}>{formatAuditTimestamp(event.createdAt)}</time>
              </header>
              <p className="audit-event__meta">Actor: {event.actor?.displayName ?? 'Removed member'}</p>
              {event.reason ? <p className="audit-event__reason">Reason: {event.reason}</p> : null}
              <details className="audit-disclosure">
                <summary>Show before and after JSON</summary>
                <div className="audit-states">
                  <div><h3>Before</h3><pre tabIndex={0}>{formatJson(event.beforeState)}</pre></div>
                  <div><h3>After</h3><pre tabIndex={0}>{formatJson(event.afterState)}</pre></div>
                </div>
              </details>
            </article>
          </li>
        ))}
      </ol>
      {hasMore ? (
        <button className="button-secondary" disabled={isLoadingOlder} onClick={onLoadOlder} type="button">
          {isLoadingOlder ? 'Loading older audit events…' : 'Load older audit events'}
        </button>
      ) : null}
    </section>
  );
}
