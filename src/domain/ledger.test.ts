import { describe, expect, it } from 'vitest';
import {
  calculateLedgerBalance,
  LedgerValidationError,
  validateLedgerCommand,
} from './ledger';
import type { LedgerCommand, LedgerTransaction } from './types';

const householdId = '00000000-0000-0000-0000-000000000100';

function transaction(overrides: Partial<LedgerTransaction>): LedgerTransaction {
  return {
    id: '00000000-0000-0000-0000-000000000200',
    householdId,
    effectiveDate: '2026-08-06',
    kind: 'payout',
    signedAmountCents: -1,
    reason: '',
    createdBy: '00000000-0000-0000-0000-000000000001',
    createdAt: '2026-08-06T20:00:00.000Z',
    ...overrides,
  };
}

function command(overrides: Partial<LedgerCommand>): LedgerCommand {
  return {
    householdId,
    effectiveDate: '2026-08-06',
    kind: 'payout',
    signedAmountCents: -1,
    reason: '',
    idempotencyKey: '00000000-0000-0000-0000-000000000900',
    ...overrides,
  };
}

describe('calculateLedgerBalance', () => {
  it('adds live due-back accruals and a partial payout in integer cents', () => {
    const balance = calculateLedgerBalance(10_000, [
      transaction({ kind: 'payout', signedAmountCents: -3_000 }),
    ]);

    expect(balance).toBe(7_000);
  });

  it('preserves an overpayment as a negative credit carried forward', () => {
    const balance = calculateLedgerBalance(5_000, [
      transaction({ kind: 'payout', signedAmountCents: -6_250 }),
    ]);

    expect(balance).toBe(-1_250);
  });

  it('includes signed adjustments without changing the accrual source', () => {
    const balance = calculateLedgerBalance(4_000, [
      transaction({ kind: 'opening', signedAmountCents: 1_000 }),
      transaction({ kind: 'adjustment', signedAmountCents: -250, reason: 'Correct duplicate count' }),
      transaction({ kind: 'payout', signedAmountCents: -3_000 }),
    ]);

    expect(balance).toBe(1_750);
  });

  it('rejects aggregate sums that cannot remain exact safe integers', () => {
    expect(() => calculateLedgerBalance(Number.MAX_SAFE_INTEGER, [
      transaction({ kind: 'opening', signedAmountCents: 1 }),
    ])).toThrow(RangeError);
  });
});

describe('validateLedgerCommand', () => {
  it('accepts an explicit zero-cent opening balance', () => {
    expect(validateLedgerCommand(command({ kind: 'opening', signedAmountCents: 0 }))).toMatchObject({
      kind: 'opening',
      signedAmountCents: 0,
    });
  });

  it.each([
    ['a non-negative payout', command({ kind: 'payout', signedAmountCents: 0 })],
    ['a negative opening', command({ kind: 'opening', signedAmountCents: -1 })],
    ['a zero adjustment', command({ kind: 'adjustment', signedAmountCents: 0, reason: 'Reason' })],
    ['an adjustment without a reason', command({ kind: 'adjustment', signedAmountCents: 1, reason: '  ' })],
  ])('rejects %s', (_case, invalid) => {
    expect(() => validateLedgerCommand(invalid)).toThrow(LedgerValidationError);
  });

  it('keeps a payout\'s shift targets once each', () => {
    const shiftId = '00000000-0000-0000-0000-000000000501';
    const otherShiftId = '00000000-0000-0000-0000-000000000502';
    expect(validateLedgerCommand(command({
      kind: 'payout',
      signedAmountCents: -1_000,
      targets: { shiftIds: [shiftId, otherShiftId, shiftId] },
    })).targets).toEqual({ shiftIds: [shiftId, otherShiftId] });
  });

  it('keeps a payout\'s date range target', () => {
    expect(validateLedgerCommand(command({
      kind: 'payout',
      signedAmountCents: -1_000,
      targets: { fromDate: '2026-10-15', toDate: '2026-10-16' },
    })).targets).toEqual({ fromDate: '2026-10-15', toDate: '2026-10-16' });
  });

  it.each([
    ['targets on an adjustment', command({ kind: 'adjustment', signedAmountCents: 1, reason: 'Reason', targets: { shiftIds: ['00000000-0000-0000-0000-000000000501'] } })],
    ['targets on an opening', command({ kind: 'opening', signedAmountCents: 1, targets: { fromDate: '2026-10-15', toDate: '2026-10-16' } })],
    ['an empty shift target', command({ kind: 'payout', signedAmountCents: -1, targets: { shiftIds: [] } })],
    ['a date range that ends before it starts', command({ kind: 'payout', signedAmountCents: -1, targets: { fromDate: '2026-10-16', toDate: '2026-10-15' } })],
  ])('rejects %s', (_case, invalid) => {
    expect(() => validateLedgerCommand(invalid)).toThrow(LedgerValidationError);
  });
});
