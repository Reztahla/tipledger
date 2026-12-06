import { beforeEach, describe, expect, it, vi } from 'vitest';

const supabase = vi.hoisted(() => ({ rpc: vi.fn() }));

vi.mock('./client', () => ({ supabase }));

import {
  PayoutRepositoryError,
  getPayoutAllocations,
  getPayoutLedger,
  recordLedgerTransaction,
  voidLedgerTransaction,
  type PayoutAllocations,
  type PayoutLedgerSnapshot,
  type VoidLedgerTransactionCommand,
} from './payouts';
import type { LedgerCommand, LedgerResult } from '../domain/types';

const householdId = '00000000-0000-0000-0000-000000000100';
const command: LedgerCommand = {
  householdId,
  effectiveDate: '2026-08-06',
  kind: 'payout',
  signedAmountCents: -3_000,
  reason: '  Friday payout  ',
  idempotencyKey: '00000000-0000-0000-0000-000000000900',
};

const result: LedgerResult = {
  transaction: {
    id: '00000000-0000-0000-0000-000000000201',
    householdId,
    effectiveDate: '2026-08-06',
    kind: 'payout',
    signedAmountCents: -3_000,
    reason: 'Friday payout',
    createdBy: '00000000-0000-0000-0000-000000000001',
    createdAt: '2026-08-06T20:00:00.000Z',
  },
  balanceCents: 7_000,
  allocationIds: ['00000000-0000-0000-0000-000000000301'],
};

const serverResult = {
  ...result,
  transaction: {
    ...result.transaction,
    shiftId: null,
    status: 'active',
    voidedAt: null,
    voidedBy: null,
    voidReason: null,
    version: 1,
    updatedAt: '2026-08-06T20:00:00.000Z',
  },
};

const snapshot: PayoutLedgerSnapshot = {
  ledgerStarted: true,
  ledgerStartedOn: '2026-08-01',
  accruedDueBackCents: 10_000,
  balanceCents: 7_000,
  transactions: [{
    ...result.transaction,
    kind: 'payout',
    runningBalanceCents: 7_000,
    allocations: [{
      id: '00000000-0000-0000-0000-000000000301',
      amountCents: 3_000,
      accrualTransactionId: '00000000-0000-0000-0000-000000000401',
      accrualEffectiveDate: '2026-08-01',
    }],
  }],
  historicalEvidence: [],
};

const allocations: PayoutAllocations = {
  ruleAdopted: true,
  unappliedCreditCents: 500,
  payouts: [{
    transactionId: '00000000-0000-0000-0000-000000000201',
    effectiveDate: '2026-08-06',
    amountCents: 3_000,
    appliedCents: 2_500,
    target: { shiftIds: ['00000000-0000-0000-0000-000000000501'] },
  }, {
    transactionId: '00000000-0000-0000-0000-000000000202',
    effectiveDate: '2026-08-07',
    amountCents: 1_000,
    appliedCents: 1_000,
    target: null,
  }],
  claims: [{
    transactionId: '00000000-0000-0000-0000-000000000400',
    kind: 'opening',
    shiftId: null,
    effectiveDate: '2026-08-01',
    amountCents: 1_000,
    paidCents: 1_000,
  }, {
    transactionId: '00000000-0000-0000-0000-000000000401',
    kind: 'accrual',
    shiftId: '00000000-0000-0000-0000-000000000501',
    effectiveDate: '2026-08-01',
    amountCents: 2_500,
    paidCents: 2_500,
  }],
};

describe('payout repository', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends a normalized safe-integer command only through record_ledger_transaction', async () => {
    supabase.rpc.mockResolvedValue({ data: serverResult, error: null });

    await expect(recordLedgerTransaction(command)).resolves.toEqual(result);

    expect(supabase.rpc).toHaveBeenCalledWith('record_ledger_transaction', {
      p_command: { ...command, reason: 'Friday payout' },
    });
  });

  it.each([
    ['a positive payout', { signedAmountCents: 1 }],
    ['a zero adjustment', { kind: 'adjustment', signedAmountCents: 0, reason: 'Correct amount' }],
    ['an adjustment without a reason', { kind: 'adjustment', signedAmountCents: 1, reason: ' ' }],
    ['a fractional cent amount', { signedAmountCents: -3_000.5 }],
  ])('rejects %s before contacting Supabase', async (_case, invalid) => {
    await expect(recordLedgerTransaction({ ...command, ...invalid } as LedgerCommand)).rejects.toMatchObject({
      name: 'PayoutRepositoryError',
      kind: 'invalid-command',
    });
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('sends a payout\'s chosen shifts once each with the command', async () => {
    supabase.rpc.mockResolvedValue({ data: serverResult, error: null });
    const shiftId = '00000000-0000-0000-0000-000000000501';

    await recordLedgerTransaction({ ...command, targets: { shiftIds: [shiftId, shiftId] } });

    expect(supabase.rpc).toHaveBeenCalledWith('record_ledger_transaction', {
      p_command: { ...command, reason: 'Friday payout', targets: { shiftIds: [shiftId] } },
    });
  });

  it.each([
    ['a shift that is not a UUID', { shiftIds: ['shift-1'] }],
    ['a target with both forms', { shiftIds: ['00000000-0000-0000-0000-000000000501'], fromDate: '2026-08-01', toDate: '2026-08-02' }],
    ['a date range without its end', { fromDate: '2026-08-01' }],
  ])('rejects %s before contacting Supabase', async (_case, targets) => {
    await expect(recordLedgerTransaction({ ...command, targets } as LedgerCommand)).rejects.toMatchObject({
      kind: 'invalid-command',
    });
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it.each([
    { error: { code: '', message: 'Failed to fetch' }, status: 0 },
    { error: { code: '504', message: 'Gateway timeout' }, status: 504 },
  ])('keeps an indeterminate transport result retryable', async (response) => {
    supabase.rpc.mockResolvedValueOnce({ data: null, ...response });
    await expect(recordLedgerTransaction(command)).rejects.toMatchObject({ kind: 'unknown' });
  });

  it('turns malformed mutation response containers into a retry-safe unknown result', async () => {
    supabase.rpc.mockResolvedValue({ data: { transaction: { id: result.transaction.id } }, error: null });

    await expect(recordLedgerTransaction(command)).rejects.toEqual(
      new PayoutRepositoryError('unknown', 'Unable to confirm that this payout was recorded. Please retry.'),
    );
  });

  it('normalizes the server null used for an optional opening reason', async () => {
    supabase.rpc.mockResolvedValue({
      data: {
        ...serverResult,
        transaction: { ...serverResult.transaction, kind: 'opening', signedAmountCents: 0, reason: null },
      },
      error: null,
    });

    await expect(recordLedgerTransaction({ ...command, kind: 'opening', signedAmountCents: 0, reason: '' }))
      .resolves.toMatchObject({ transaction: { kind: 'opening', signedAmountCents: 0, reason: '' } });
  });

  it('accepts the authoritative transaction snapshot returned by a successful ledger RPC', async () => {
    supabase.rpc.mockResolvedValue({
      data: serverResult,
      error: null,
    });

    await expect(recordLedgerTransaction(command)).resolves.toEqual(result);
  });

  it('rejects malformed authoritative ledger reads rather than calculating a replacement balance', async () => {
    supabase.rpc.mockResolvedValue({ data: { balanceCents: 7_000 }, error: null });

    await expect(getPayoutLedger(householdId)).rejects.toEqual(
      new PayoutRepositoryError('unknown', 'Unable to load the payout ledger. Please refresh.'),
    );
    expect(supabase.rpc).toHaveBeenCalledWith('get_payout_ledger', { p_household_id: householdId });
  });

  it('rejects a started snapshot that omits the persisted ledger start date', async () => {
    const missingStartDate: Record<string, unknown> = { ...snapshot };
    delete missingStartDate.ledgerStartedOn;
    supabase.rpc.mockResolvedValue({ data: missingStartDate, error: null });

    await expect(getPayoutLedger(householdId)).rejects.toEqual(
      new PayoutRepositoryError('unknown', 'Unable to load the payout ledger. Please refresh.'),
    );
  });

  it('returns the server-created atomic ledger snapshot without recomputing it in the browser', async () => {
    supabase.rpc.mockResolvedValue({ data: snapshot, error: null });

    await expect(getPayoutLedger(householdId)).resolves.toEqual(snapshot);
  });

  it('keeps an audit actor that was later removed as null rather than rejecting the whole snapshot', async () => {
    const historicalActivity = {
      ...snapshot,
      transactions: [{ ...snapshot.transactions[0], createdBy: null }],
    };
    supabase.rpc.mockResolvedValue({ data: historicalActivity, error: null });

    await expect(getPayoutLedger(householdId)).resolves.toMatchObject({
      transactions: [{ createdBy: null }],
    });
  });

  it('returns what each payout settled and each claim was paid', async () => {
    supabase.rpc.mockResolvedValue({ data: allocations, error: null });

    await expect(getPayoutAllocations(householdId)).resolves.toEqual(allocations);
    expect(supabase.rpc).toHaveBeenCalledWith('get_payout_allocations', { p_household_id: householdId });
  });

  it.each([
    ['a payout that settled more than its amount', { ...allocations, payouts: [{ ...allocations.payouts[1], appliedCents: 1_001 }] }],
    ['a claim paid more than its amount', { ...allocations, claims: [{ ...allocations.claims[1], paidCents: 2_501 }] }],
    ['negative unapplied credit', { ...allocations, unappliedCreditCents: -1 }],
    ['an unknown claim kind', { ...allocations, claims: [{ ...allocations.claims[1], kind: 'adjustment' }] }],
    ['no word on the allocation rule', { unappliedCreditCents: 500, payouts: allocations.payouts, claims: allocations.claims }],
  ])('rejects allocations with %s', async (_case, data) => {
    supabase.rpc.mockResolvedValue({ data, error: null });

    await expect(getPayoutAllocations(householdId)).rejects.toEqual(
      new PayoutRepositoryError('unknown', 'Unable to load payout allocations. Please refresh.'),
    );
  });

  it('reports a failed allocations read as unknown', async () => {
    supabase.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'payout allocations are unavailable' } });

    await expect(getPayoutAllocations(householdId)).rejects.toMatchObject({ kind: 'unknown' });
  });

  describe('voidLedgerTransaction', () => {
    const voidCommand: VoidLedgerTransactionCommand = {
      householdId,
      transactionId: result.transaction.id,
      reason: '  Entered twice  ',
      idempotencyKey: '00000000-0000-0000-0000-000000000902',
    };

    const voidServerResult = {
      transaction: {
        ...result.transaction,
        shiftId: null,
        status: 'voided',
        voidedAt: '2026-08-06T21:00:00.000Z',
        voidedBy: '00000000-0000-0000-0000-000000000001',
        voidReason: 'Entered twice',
        version: 2,
        updatedAt: '2026-08-06T21:00:00.000Z',
      },
      balanceCents: 10_000,
    };

    it('sends a trimmed reason and default expectedVersion 1 through void_ledger_transaction', async () => {
      supabase.rpc.mockResolvedValue({ data: voidServerResult, error: null });

      await expect(voidLedgerTransaction(voidCommand)).resolves.toEqual({
        transaction: result.transaction,
        balanceCents: 10_000,
      });

      expect(supabase.rpc).toHaveBeenCalledWith('void_ledger_transaction', {
        p_command: {
          ...voidCommand,
          reason: 'Entered twice',
          expectedVersion: 1,
        },
      });
    });

    it('accepts an explicit expectedVersion and the exact 500-character trimmed reason limit', async () => {
      const exactReason = 'x'.repeat(500);
      supabase.rpc.mockResolvedValue({
        data: {
          ...voidServerResult,
          transaction: { ...voidServerResult.transaction, voidReason: exactReason, reason: null },
        },
        error: null,
      });

      await expect(voidLedgerTransaction({
        ...voidCommand,
        reason: ` ${exactReason} `,
        expectedVersion: 3,
      })).resolves.toEqual({
        transaction: { ...result.transaction, reason: '' },
        balanceCents: 10_000,
      });

      expect(supabase.rpc).toHaveBeenCalledWith('void_ledger_transaction', {
        p_command: {
          ...voidCommand,
          reason: exactReason,
          expectedVersion: 3,
        },
      });
    });

    it.each([
      ['an empty reason', { reason: '' }],
      ['a whitespace-only reason', { reason: '   ' }],
      ['a reason over 500 characters', { reason: 'x'.repeat(501) }],
      ['an invalid householdId', { householdId: 'not-a-uuid' }],
      ['an invalid transactionId', { transactionId: 'not-a-uuid' }],
      ['an invalid idempotencyKey', { idempotencyKey: 'not-a-uuid' }],
      ['a non-positive expectedVersion', { expectedVersion: 0 }],
    ])('rejects %s before contacting Supabase', async (_case, invalid) => {
      await expect(voidLedgerTransaction({ ...voidCommand, ...invalid })).rejects.toMatchObject({
        name: 'PayoutRepositoryError',
        kind: 'invalid-command',
      });
      expect(supabase.rpc).not.toHaveBeenCalled();
    });

    it('maps definitive RPC errors to rejected', async () => {
      supabase.rpc.mockResolvedValue({
        data: null,
        error: { code: '42501', message: 'ledger commands require editor membership in the target household' },
      });

      await expect(voidLedgerTransaction(voidCommand)).rejects.toEqual(
        new PayoutRepositoryError('rejected', 'Unable to void this entry. Review the details and try again.'),
      );
    });

    it('maps a stale version conflict (PT409, HTTP 409) to rejected', async () => {
      supabase.rpc.mockResolvedValue({
        data: null,
        error: { code: 'PT409', message: 'ledger transaction version is stale' },
        status: 409,
      });

      await expect(voidLedgerTransaction(voidCommand)).rejects.toEqual(
        new PayoutRepositoryError('rejected', 'Unable to void this entry. Review the details and try again.'),
      );
    });

    it('maps network errors and malformed responses to retry-safe unknown errors', async () => {
      supabase.rpc.mockRejectedValueOnce(new Error('network down'));
      await expect(voidLedgerTransaction(voidCommand)).rejects.toEqual(
        new PayoutRepositoryError('unknown', 'Unable to confirm that this entry was voided. Please retry.'),
      );

      supabase.rpc.mockResolvedValueOnce({
        data: {
          ...voidServerResult,
          transaction: { ...voidServerResult.transaction, status: 'active' },
        },
        error: null,
      });
      await expect(voidLedgerTransaction(voidCommand)).rejects.toEqual(
        new PayoutRepositoryError('unknown', 'Unable to confirm that this entry was voided. Please retry.'),
      );
    });
  });
});
