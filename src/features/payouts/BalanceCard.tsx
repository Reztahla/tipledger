import { balanceState } from '../../ui/balance';
import { formatMoney } from '../../ui/format';
import { MoneyFigure } from '../../ui/MoneyFigure';

type BalanceCardProps = {
  balanceCents: number;
  /** Payout credit that nothing owed needs yet; unknown until allocations load. */
  unappliedCreditCents?: number;
};

export function BalanceCard({ balanceCents, unappliedCreditCents }: BalanceCardProps) {
  const { label, tone } = balanceState(balanceCents);
  return (
    <section aria-live="polite" className={`balance-card balance-card--${tone}`} data-testid="balance-card">
      <p className="balance-card__label">{label}</p>
      <strong><MoneyFigure cents={Math.abs(balanceCents)} /></strong>
      {unappliedCreditCents !== undefined && unappliedCreditCents > 0 ? (
        <p className="balance-card__unapplied">
          <span>Unapplied credit</span>
          <span>{formatMoney(unappliedCreditCents)}</span>
        </p>
      ) : null}
    </section>
  );
}
