import type { LedgerCommand, LedgerKind, LedgerTransaction, PayoutTarget } from './types';

export class LedgerValidationError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerValidationError';
  }
}

function requireSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new LedgerValidationError(`${label} must be a safe integer`);
  }
}

function validateLedgerAmount(kind: LedgerKind, signedAmountCents: number, reason: string): void {
  requireSafeInteger(signedAmountCents, 'signedAmountCents');

  if (kind === 'opening' && signedAmountCents < 0) {
    throw new LedgerValidationError('opening signedAmountCents must be non-negative');
  }
  if (kind === 'payout' && signedAmountCents >= 0) {
    throw new LedgerValidationError('payout signedAmountCents must be negative');
  }
  if (kind === 'adjustment' && signedAmountCents === 0) {
    throw new LedgerValidationError('adjustment signedAmountCents must be non-zero');
  }
  if (kind === 'adjustment' && reason.trim().length === 0) {
    throw new LedgerValidationError('adjustment reason is required');
  }
}

function addSafeIntegers(left: number, right: number): number {
  if (right > 0 && left > Number.MAX_SAFE_INTEGER - right) {
    throw new RangeError('Ledger balance exceeds the safe integer range');
  }
  if (right < 0 && left < -Number.MAX_SAFE_INTEGER - right) {
    throw new RangeError('Ledger balance exceeds the safe integer range');
  }
  return left + right;
}

/**
 * Validates the ledger-specific business invariants and returns a normalized
 * reason. UUID and date shape checks belong at the transport boundary.
 */
export function validateLedgerCommand(command: LedgerCommand): LedgerCommand {
  if (command.kind !== 'opening' && command.kind !== 'payout' && command.kind !== 'adjustment') {
    throw new LedgerValidationError('kind must be opening, payout, or adjustment');
  }
  if (typeof command.reason !== 'string') {
    throw new LedgerValidationError('reason must be a string');
  }

  const reason = command.reason.trim();
  validateLedgerAmount(command.kind, command.signedAmountCents, reason);
  if (command.targets === undefined) {
    return { ...command, reason };
  }
  return { ...command, reason, targets: validatePayoutTarget(command.kind, command.targets) };
}

/** A payout's target with duplicate shifts removed, so the server stores each shift once. */
function validatePayoutTarget(kind: LedgerKind, target: PayoutTarget): PayoutTarget {
  if (kind !== 'payout') {
    throw new LedgerValidationError('only a payout can have targets');
  }
  if ('shiftIds' in target) {
    if (target.shiftIds.length === 0) {
      throw new LedgerValidationError('a shift target needs at least one shift');
    }
    return { shiftIds: [...new Set(target.shiftIds)] };
  }
  if (target.toDate < target.fromDate) {
    throw new LedgerValidationError('a date range target cannot end before it starts');
  }
  return { fromDate: target.fromDate, toDate: target.toDate };
}

function validateLedgerTransaction(transaction: LedgerTransaction): void {
  if (transaction.kind !== 'opening' && transaction.kind !== 'payout' && transaction.kind !== 'adjustment') {
    throw new LedgerValidationError('transaction kind must be opening, payout, or adjustment');
  }
  if (typeof transaction.reason !== 'string') {
    throw new LedgerValidationError('transaction reason must be a string');
  }
  validateLedgerAmount(transaction.kind, transaction.signedAmountCents, transaction.reason);
}

/**
 * Produces the live balance from the server-provided live accrual total and
 * manually recorded transactions. Historical import evidence is deliberately
 * not an input to this calculation.
 */
export function calculateLedgerBalance(
  accruedDueBackCents: number,
  transactions: LedgerTransaction[],
): number {
  requireSafeInteger(accruedDueBackCents, 'accruedDueBackCents');
  if (accruedDueBackCents < 0) {
    throw new LedgerValidationError('accruedDueBackCents must be non-negative');
  }

  return transactions.reduce((balance, transaction) => {
    validateLedgerTransaction(transaction);
    return addSafeIntegers(balance, transaction.signedAmountCents);
  }, accruedDueBackCents);
}
