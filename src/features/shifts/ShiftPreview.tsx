import type { ShiftTotals } from '../../domain/types';
import type { SavedShift } from '../../db/shifts';
import { formatDuration, formatMoney } from '../../ui/format';

type ShiftPreviewProps = {
  totals?: ShiftTotals;
  dueBackCents?: number;
  /** Shown in place of the wage, and total earnings is left blank, when no wage rate is available. */
  wageUnavailable?: string;
  savedShift?: SavedShift;
};

export function ShiftPreview({ totals, dueBackCents, wageUnavailable, savedShift }: ShiftPreviewProps) {
  if (savedShift) {
    return (
      <section aria-live="polite" className="shift-confirmation" role="status">
        <h2>Shift saved</h2>
        <dl className="receipt">
          <div><dt>Hours</dt><dd>{formatDuration(savedShift.durationMinutes)}</dd></div>
          <div><dt>Gross wage</dt><dd>{formatMoney(savedShift.grossWageCents)}</dd></div>
          <div><dt>Due-back tips</dt><dd>{formatMoney(savedShift.dueBackCents)}</dd></div>
          <div className="receipt__total"><dt>Total earnings</dt><dd>{formatMoney(savedShift.grossEarningsCents)}</dd></div>
        </dl>
      </section>
    );
  }

  // The preview appears once the shift's times are valid.
  if (!totals) {
    return null;
  }

  return (
    <section aria-label="Shift preview" className="shift-preview">
      <h2>Preview</h2>
      <dl className="receipt">
        <div><dt>Hours</dt><dd>{formatDuration(totals.durationMinutes)}</dd></div>
        <div><dt>Gross wage</dt><dd>{wageUnavailable ?? formatMoney(totals.grossWageCents)}</dd></div>
        <div><dt>Due-back tips</dt><dd>{formatMoney(dueBackCents ?? 0)}</dd></div>
        <div><dt>Total tips</dt><dd>{formatMoney(totals.totalTipCents)}</dd></div>
        <div className="receipt__total"><dt>Total earnings</dt><dd>{wageUnavailable ? '—' : formatMoney(totals.grossEarningsCents)}</dd></div>
      </dl>
    </section>
  );
}
