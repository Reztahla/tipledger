/** How the ledger balance is named everywhere it shows. A negative balance is a credit. */
export type BalanceState = { label: 'Total owed' | 'Credit' | 'Settled'; tone: 'owed' | 'credit' | 'settled' };

export function balanceState(balanceCents: number): BalanceState {
  if (balanceCents < 0) return { label: 'Credit', tone: 'credit' };
  if (balanceCents === 0) return { label: 'Settled', tone: 'settled' };
  return { label: 'Total owed', tone: 'owed' };
}
