import { useMemo } from 'react';
import type { LedgerActivity } from '../../db/payouts';
import { edmontonToday } from '../../domain/edmontonTime';
import { buildPaydays } from '../../domain/payday';
import { findUnpaidShiftAging } from '../../domain/payoutAutoMatch';
import { formatDateRange, formatMediumDate, formatMoney } from '../../ui/format';

type PaydaysProps = {
  /** On the allocation rule, what a payout didn't settle is credit the next due-back takes. */
  onRule: boolean;
  transactions: LedgerActivity[];
};

// Read-only: regroups the allocations get_payout_ledger already returns by
// the Monday–Sunday week of each due-back a payout settled, then the opening
// balance it settled and the credit nothing owed needs yet.
export function Paydays({ onRule, transactions }: PaydaysProps) {
  const paydays = useMemo(() => buildPaydays(transactions), [transactions]);
  const today = edmontonToday();
  const agedUnpaidShifts = useMemo(
    () => findUnpaidShiftAging(transactions, today).filter((shift) => shift.aged),
    [transactions, today],
  );
  return (
    <section aria-labelledby="paydays-heading" className="card paydays">
      <div className="card__header">
        <h2 id="paydays-heading">Paydays</h2>
      </div>
      {agedUnpaidShifts.length > 0 ? (
        <ul aria-label="Unpaid shifts older than 14 days" className="paydays__weeks">
          {agedUnpaidShifts.map((shift) => (
            <li key={shift.transactionId}>
              <div className="ledger-row__line ledger-row__line--meta">
                <span>{formatMediumDate(shift.effectiveDate)}</span>
                <span className="tag-row">
                  <span className="source-tag">14d+ unpaid</span>
                  <span>{formatMoney(shift.remainingCents)}</span>
                </span>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {paydays.length === 0 ? <p className="empty-copy">No payouts recorded yet.</p> : (
        <ol className="paydays__list">
          {paydays.map((payday) => (
            <li className="paydays__payout" key={payday.payoutId}>
              <div className="ledger-row__line">
                <strong>{formatMediumDate(payday.effectiveDate)}</strong>
                <strong className="ledger-row__amount">{formatMoney(payday.amountCents)}</strong>
              </div>
              <ul aria-label={`Weeks settled by the ${formatMediumDate(payday.effectiveDate)} payout`} className="paydays__weeks">
                {payday.weeks.map((week) => (
                  <li key={week.startDate}>
                    <div className="ledger-row__line ledger-row__line--meta">
                      <span>Week of {formatDateRange(week.startDate, week.endDate)}</span>
                      <span>{formatMoney(week.settledCents)}</span>
                    </div>
                  </li>
                ))}
                {payday.openingCents > 0 ? (
                  <li>
                    <div className="ledger-row__line ledger-row__line--meta">
                      <span>Opening balance</span>
                      <span>{formatMoney(payday.openingCents)}</span>
                    </div>
                  </li>
                ) : null}
                {payday.unappliedCents > 0 ? (
                  <li>
                    <div className="ledger-row__line ledger-row__line--meta">
                      <span>{onRule ? 'Unapplied credit' : 'Not matched to shift due-back'}</span>
                      <span>{formatMoney(payday.unappliedCents)}</span>
                    </div>
                  </li>
                ) : null}
              </ul>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
