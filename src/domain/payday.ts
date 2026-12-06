import type { LedgerActivityKind } from './types';
import { mondayWeekOf } from './weekDueBack';

/** The parts of a get_payout_ledger transaction the payday view reads. */
export type PaydayLedgerTransaction = {
  id: string;
  kind: LedgerActivityKind;
  effectiveDate: string;
  signedAmountCents: number;
  allocations: readonly { amountCents: number; accrualTransactionId: string; accrualEffectiveDate: string }[];
};

export type PaydayWeek = {
  /** Monday. */
  startDate: string;
  /** Sunday. */
  endDate: string;
  /** What this payout settled of the week's shift due-back. */
  settledCents: number;
};

export type Payday = {
  payoutId: string;
  effectiveDate: string;
  amountCents: number;
  /** Oldest week first. */
  weeks: PaydayWeek[];
  /** What this payout settled of the opening balance. */
  openingCents: number;
  /**
   * The part of the payout nothing owed needs yet. It stays on the ledger as
   * credit, and the next due-back logged takes it.
   */
  unappliedCents: number;
};

function add(total: number, cents: number): number {
  const sum = total + cents;
  if (!Number.isSafeInteger(cents) || !Number.isSafeInteger(sum)) {
    throw new RangeError('Cents must stay safe integers');
  }
  return sum;
}

/**
 * Groups each payout's allocations by the Monday–Sunday week of the due-back
 * they settled. Read-only: it only regroups what get_payout_ledger returns.
 * Newest payout first. The server rebuilds allocations whenever the ledger
 * changes (202611030003_ledger_allocation_compute.sql), so a payday can change
 * too: a later shift takes a payout's unapplied credit, and edits and voids
 * move what was settled. It never says what is still owed; only the ledger
 * balance can say that.
 */
export function buildPaydays(transactions: readonly PaydayLedgerTransaction[]): Payday[] {
  const openingIds = new Set(transactions.filter((transaction) => transaction.kind === 'opening').map((transaction) => transaction.id));
  const paydays: Payday[] = [];
  for (const transaction of transactions) {
    if (transaction.kind !== 'payout') {
      continue;
    }
    const amountCents = -transaction.signedAmountCents;
    const weeks = new Map<string, PaydayWeek>();
    let matchedCents = 0;
    let openingCents = 0;
    for (const allocation of transaction.allocations) {
      matchedCents = add(matchedCents, allocation.amountCents);
      if (openingIds.has(allocation.accrualTransactionId)) {
        openingCents = add(openingCents, allocation.amountCents);
        continue;
      }
      const week = mondayWeekOf(allocation.accrualEffectiveDate);
      const entry = weeks.get(week.startDate) ?? { ...week, settledCents: 0 };
      entry.settledCents = add(entry.settledCents, allocation.amountCents);
      weeks.set(week.startDate, entry);
    }
    paydays.push({
      payoutId: transaction.id,
      effectiveDate: transaction.effectiveDate,
      amountCents,
      weeks: [...weeks.values()].sort((left, right) => left.startDate.localeCompare(right.startDate)),
      openingCents,
      unappliedCents: Math.max(0, amountCents - matchedCents),
    });
  }
  return paydays.reverse();
}
