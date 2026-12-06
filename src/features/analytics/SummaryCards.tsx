import { balanceState } from '../../ui/balance';
import { formatDuration, formatMoney } from '../../ui/format';
import { MoneyFigure } from '../../ui/MoneyFigure';
import type { ReportSummary } from './types';

type SummaryCardsProps = {
  summary: ReportSummary;
  /** When set, renders a prominent Mon–Sun weekly due-back metric (shift tips only). */
  thisWeekDueBackCents?: number;
};

// The reporting RPC returns null per-hour figures when no hours were worked.
function perHour(cents: number | null): string {
  return cents === null ? '—' : formatMoney(cents);
}

type MixPart = { key: 'wages' | 'due-back' | 'cash'; label: string; cents: number };

/** Decorative composition of gross earnings; the exact values live in the tiles below. */
function EarningsMix({ summary }: { summary: ReportSummary }) {
  const parts: MixPart[] = [
    { key: 'wages', label: 'Wages', cents: Math.max(0, summary.grossWageCents) },
    { key: 'due-back', label: 'Due-back', cents: Math.max(0, summary.dueBackCents) },
    { key: 'cash', label: 'Cash', cents: Math.max(0, summary.cashCents) },
  ];
  const total = parts.reduce((sum, part) => sum + part.cents, 0);
  if (total <= 0) {
    return null;
  }

  return (
    <div aria-hidden="true" className="earnings-mix">
      <div className="earnings-mix__bar">
        {parts.filter((part) => part.cents > 0).map((part) => (
          <span className={`earnings-mix__segment earnings-mix__segment--${part.key}`} key={part.key} style={{ flexGrow: part.cents }} />
        ))}
      </div>
      <div className="earnings-mix__legend">
        {parts.map((part) => (
          <span className={`earnings-mix__key earnings-mix__key--${part.key}`} key={part.key}>
            {`${part.label} ${Math.round((part.cents / total) * 100)}%`}
          </span>
        ))}
      </div>
    </div>
  );
}

export function SummaryCards({ summary, thisWeekDueBackCents }: SummaryCardsProps) {
  const ledger = balanceState(summary.outstandingBalanceCents);
  const showWeekly = typeof thisWeekDueBackCents === 'number';
  return (
    <section aria-label="Period metrics" className="summary-cards">
      {showWeekly ? (
        <article className="metric metric--wide metric--owed" data-testid="this-week-due-back">
          <p className="metric__label">This week&apos;s due-back</p>
          <strong className="metric__value">{formatMoney(thisWeekDueBackCents)}</strong>
        </article>
      ) : null}
      <article className="metric metric--hero">
        <p className="metric__label">Net recorded earnings</p>
        <strong className="metric__value"><MoneyFigure cents={summary.netRecordedEarningsCents} /></strong>
        <span className="metric__detail">{summary.shiftCount} {summary.shiftCount === 1 ? 'shift' : 'shifts'} in this period</span>
        <EarningsMix summary={summary} />
      </article>
      <article className={`metric metric--wide metric--${ledger.tone}`} data-testid="ledger-balance-card">
        <p className="metric__label">{ledger.label}</p>
        <strong className="metric__value">{formatMoney(Math.abs(summary.outstandingBalanceCents))}</strong>
      </article>
      <article className="metric metric--tips">
        <p className="metric__label">Tips</p>
        <strong className="metric__value">{formatMoney(summary.totalTipCents)}</strong>
        <span className="metric__detail">{formatMoney(summary.dueBackCents)} due-back · {formatMoney(summary.cashCents)} cash</span>
      </article>
      <article className="metric">
        <p className="metric__label">Hours worked</p>
        <strong className="metric__value">{formatDuration(summary.durationMinutes)}</strong>
        <span className="metric__detail">Normal {formatDuration(summary.normalMinutes)} · Supervisor {formatDuration(summary.supervisorMinutes)}</span>
      </article>
      <article className="metric metric--wages">
        <p className="metric__label">Wages</p>
        <strong className="metric__value">{formatMoney(summary.grossWageCents)}</strong>
        <span className="metric__detail">{formatMoney(summary.deductionCents)} deductions · {formatMoney(summary.netWageCents)} net wages</span>
      </article>
      <article className="metric">
        <p className="metric__label">Tips per hour</p>
        <strong className="metric__value">{perHour(summary.tipsPerHourCents)}</strong>
      </article>
      <article className="metric metric--wide" data-testid="earnings-per-hour">
        <p className="metric__label">Earnings per hour</p>
        <strong className="metric__value">{perHour(summary.grossPerHourCents)}</strong>
      </article>
    </section>
  );
}
