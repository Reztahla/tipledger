import { z } from 'zod';
import { validateLedgerCommand } from '../domain/ledger';
import type { IsoDate, LedgerActivityKind, LedgerCommand, LedgerResult, LedgerTransaction, PayoutTarget, UUID } from '../domain/types';
import { supabase } from './client';
import { isDefinitiveRpcRejection } from './rpcOutcome';

export type PayoutRepositoryErrorKind = 'invalid-command' | 'rejected' | 'unknown';

export class PayoutRepositoryError extends Error {
  constructor(
    public readonly kind: PayoutRepositoryErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'PayoutRepositoryError';
  }
}

export type LedgerAllocation = {
  id: UUID;
  amountCents: number;
  accrualTransactionId: UUID;
  accrualEffectiveDate: IsoDate;
};

export type LedgerActivity = Omit<LedgerTransaction, 'kind' | 'createdBy'> & {
  kind: LedgerActivityKind;
  createdBy: UUID | null;
  runningBalanceCents: number;
  allocations: LedgerAllocation[];
};

export type HistoricalReconciliationEvidence = {
  recordedCents: number;
  sourceFile: string;
  line: number;
  text: string;
};

/** What one payout settled, and the shifts or dates it was for. */
export type PayoutApplication = {
  transactionId: UUID;
  effectiveDate: IsoDate;
  amountCents: number;
  appliedCents: number;
  target: PayoutTarget | null;
};

/** Something owed: the opening balance or a shift's due-back. */
export type PayoutClaim = {
  transactionId: UUID;
  kind: 'opening' | 'accrual';
  shiftId: UUID | null;
  effectiveDate: IsoDate;
  amountCents: number;
  paidCents: number;
};

export type PayoutAllocations = {
  /**
   * Whether the household follows the allocation rule (credit carries forward,
   * payouts can name shifts). Until its rebuild is approved, a household keeps
   * the old matching, and the app offers neither.
   */
  ruleAdopted: boolean;
  /** Payout credit that nothing owed needs yet. */
  unappliedCreditCents: number;
  /** Oldest first. */
  payouts: PayoutApplication[];
  /** The opening balance first, then shifts oldest first. */
  claims: PayoutClaim[];
};

export type PayoutLedgerSnapshot = {
  ledgerStarted: boolean;
  ledgerStartedOn: IsoDate | null;
  accruedDueBackCents: number;
  balanceCents: number;
  transactions: LedgerActivity[];
  historicalEvidence: HistoricalReconciliationEvidence[];
};

export type VoidLedgerTransactionCommand = {
  householdId: UUID;
  transactionId: UUID;
  reason: string;
  idempotencyKey: UUID;
  expectedVersion?: number;
};

export type VoidLedgerTransactionResult = {
  transaction: LedgerTransaction;
  balanceCents: number;
};

const UUID_CANONICAL_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_SCHEMA = z.string().regex(
  new RegExp(`^(?:${UUID_CANONICAL_PATTERN}|[0-9a-f]{32}|\\{${UUID_CANONICAL_PATTERN}\\})$`, 'i'),
  'Expected a PostgreSQL UUID',
);
const SAFE_INTEGER_SCHEMA = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const NON_NEGATIVE_SAFE_INTEGER_SCHEMA = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

function isPostgresDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1) {
    return false;
  }
  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month - 1, day);
  return parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month - 1
    && parsed.getUTCDate() === day;
}

const ISO_DATE_SCHEMA = z.string().refine(isPostgresDate, 'Expected a PostgreSQL date');
const TIMESTAMP_SCHEMA = z.string().refine(
  (value) => /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value)),
  'Expected an ISO timestamp',
);

const PAYOUT_TARGET_SCHEMA = z.union([
  z.object({ shiftIds: z.array(UUID_SCHEMA).min(1).max(1_000) }).strict(),
  z.object({ fromDate: ISO_DATE_SCHEMA, toDate: ISO_DATE_SCHEMA }).strict(),
]);

export const LEDGER_COMMAND_TRANSPORT_SCHEMA = z.object({
  householdId: UUID_SCHEMA,
  effectiveDate: ISO_DATE_SCHEMA,
  kind: z.enum(['opening', 'payout', 'adjustment']),
  signedAmountCents: SAFE_INTEGER_SCHEMA,
  reason: z.string().max(250),
  idempotencyKey: UUID_SCHEMA,
  targets: PAYOUT_TARGET_SCHEMA.optional(),
}).strict();

const LEDGER_TRANSACTION_SCHEMA = z.object({
  id: UUID_SCHEMA,
  householdId: UUID_SCHEMA,
  effectiveDate: ISO_DATE_SCHEMA,
  kind: z.enum(['opening', 'payout', 'adjustment']),
  signedAmountCents: SAFE_INTEGER_SCHEMA,
  reason: z.string().max(250).nullable(),
  createdBy: UUID_SCHEMA,
  createdAt: TIMESTAMP_SCHEMA,
}).strict();

// record_ledger_transaction returns the complete immutable transaction
// snapshot used by the audit trail. Validate every snapshot field, then expose
// only the LedgerTransaction contract consumed by the Payout UI.
const LEDGER_TRANSACTION_RESULT_SCHEMA = LEDGER_TRANSACTION_SCHEMA.extend({
  shiftId: UUID_SCHEMA.nullable(),
  status: z.enum(['active', 'voided']),
  voidedAt: TIMESTAMP_SCHEMA.nullable(),
  voidedBy: UUID_SCHEMA.nullable(),
  voidReason: z.string().nullable(),
  version: z.number().int().positive(),
  updatedAt: TIMESTAMP_SCHEMA,
}).strict().transform((snapshot) => ({
  id: snapshot.id,
  householdId: snapshot.householdId,
  effectiveDate: snapshot.effectiveDate,
  kind: snapshot.kind,
  signedAmountCents: snapshot.signedAmountCents,
  reason: snapshot.reason,
  createdBy: snapshot.createdBy,
  createdAt: snapshot.createdAt,
}));

const LEDGER_RESULT_SCHEMA = z.object({
  transaction: LEDGER_TRANSACTION_RESULT_SCHEMA,
  balanceCents: SAFE_INTEGER_SCHEMA,
  allocationIds: z.array(UUID_SCHEMA),
}).strict();

const VOID_LEDGER_COMMAND_SCHEMA = z.object({
  householdId: UUID_SCHEMA,
  transactionId: UUID_SCHEMA,
  reason: z.string().trim().min(1).max(500),
  idempotencyKey: UUID_SCHEMA,
  expectedVersion: z.number().int().min(1).max(2_147_483_647).default(1),
}).strict();

const VOID_LEDGER_TRANSACTION_RESULT_SCHEMA = LEDGER_TRANSACTION_SCHEMA.extend({
  kind: z.enum(['payout', 'adjustment']),
  shiftId: UUID_SCHEMA.nullable(),
  status: z.literal('voided'),
  voidedAt: TIMESTAMP_SCHEMA,
  voidedBy: UUID_SCHEMA,
  voidReason: z.string().trim().min(1).max(500),
  version: z.number().int().positive(),
  updatedAt: TIMESTAMP_SCHEMA,
}).strict().transform((snapshot) => ({
  id: snapshot.id,
  householdId: snapshot.householdId,
  effectiveDate: snapshot.effectiveDate,
  kind: snapshot.kind,
  signedAmountCents: snapshot.signedAmountCents,
  reason: snapshot.reason,
  createdBy: snapshot.createdBy,
  createdAt: snapshot.createdAt,
}));

const VOID_LEDGER_RESULT_SCHEMA = z.object({
  transaction: VOID_LEDGER_TRANSACTION_RESULT_SCHEMA,
  balanceCents: SAFE_INTEGER_SCHEMA,
}).strict();

const LEDGER_ALLOCATION_SCHEMA = z.object({
  id: UUID_SCHEMA,
  amountCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  accrualTransactionId: UUID_SCHEMA,
  accrualEffectiveDate: ISO_DATE_SCHEMA,
}).strict();

const LEDGER_ACTIVITY_SCHEMA = LEDGER_TRANSACTION_SCHEMA.omit({ createdBy: true }).extend({
  kind: z.enum(['opening', 'payout', 'adjustment', 'accrual']),
  createdBy: UUID_SCHEMA.nullable(),
  runningBalanceCents: SAFE_INTEGER_SCHEMA,
  allocations: z.array(LEDGER_ALLOCATION_SCHEMA),
}).strict();

const HISTORICAL_EVIDENCE_SCHEMA = z.object({
  recordedCents: SAFE_INTEGER_SCHEMA,
  sourceFile: z.string().trim().min(1).max(500),
  line: z.number().int().positive().max(2_147_483_647),
  text: z.string().trim().min(1).max(10_000),
}).strict();

const PAYOUT_LEDGER_SNAPSHOT_SCHEMA = z.object({
  ledgerStarted: z.boolean(),
  ledgerStartedOn: ISO_DATE_SCHEMA.nullable(),
  accruedDueBackCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  balanceCents: SAFE_INTEGER_SCHEMA,
  transactions: z.array(LEDGER_ACTIVITY_SCHEMA),
  historicalEvidence: z.array(HISTORICAL_EVIDENCE_SCHEMA),
}).strict().superRefine((snapshot, context) => {
  if (snapshot.ledgerStarted && snapshot.ledgerStartedOn === null) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Started ledgers require a persisted start date',
      path: ['ledgerStartedOn'],
    });
  }
  if (!snapshot.ledgerStarted && snapshot.ledgerStartedOn !== null) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Unstarted ledgers cannot have a persisted start date',
      path: ['ledgerStartedOn'],
    });
  }
});

const PAYOUT_APPLICATION_SCHEMA = z.object({
  transactionId: UUID_SCHEMA,
  effectiveDate: ISO_DATE_SCHEMA,
  amountCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  appliedCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  target: PAYOUT_TARGET_SCHEMA.nullable(),
}).strict().refine((payout) => payout.appliedCents <= payout.amountCents, 'A payout cannot settle more than its amount');

const PAYOUT_CLAIM_SCHEMA = z.object({
  transactionId: UUID_SCHEMA,
  kind: z.enum(['opening', 'accrual']),
  shiftId: UUID_SCHEMA.nullable(),
  effectiveDate: ISO_DATE_SCHEMA,
  amountCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  paidCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
}).strict().refine((claim) => claim.paidCents <= claim.amountCents, 'A claim cannot be paid more than its amount');

const PAYOUT_ALLOCATIONS_SCHEMA = z.object({
  ruleAdopted: z.boolean(),
  unappliedCreditCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  payouts: z.array(PAYOUT_APPLICATION_SCHEMA),
  claims: z.array(PAYOUT_CLAIM_SCHEMA),
}).strict();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function ensureResultContainer(result: unknown): { data: unknown; error: unknown } | null {
  if (!isRecord(result) || !Object.hasOwn(result, 'error')) {
    return null;
  }
  return { data: result.data, error: result.error };
}

function invalidCommand(): PayoutRepositoryError {
  return new PayoutRepositoryError('invalid-command', 'Payout details are invalid.');
}

function normalizeReturnedReason<T extends { reason: string | null }>(transaction: T): Omit<T, 'reason'> & { reason: string } {
  return { ...transaction, reason: transaction.reason ?? '' };
}

export async function recordLedgerTransaction(command: LedgerCommand): Promise<LedgerResult> {
  const transport = LEDGER_COMMAND_TRANSPORT_SCHEMA.safeParse(command);
  if (!transport.success) {
    throw invalidCommand();
  }

  let normalizedCommand: LedgerCommand;
  try {
    normalizedCommand = validateLedgerCommand(transport.data);
  } catch {
    throw invalidCommand();
  }

  let result: unknown;
  try {
    result = await supabase.rpc('record_ledger_transaction', { p_command: normalizedCommand });
  } catch {
    throw new PayoutRepositoryError('unknown', 'Unable to confirm that this payout was recorded. Please retry.');
  }

  const container = ensureResultContainer(result);
  if (!container) {
    throw new PayoutRepositoryError('unknown', 'Unable to confirm that this payout was recorded. Please retry.');
  }
  if (container.error !== null) {
    throw new PayoutRepositoryError(
      isDefinitiveRpcRejection(result) ? 'rejected' : 'unknown',
      isDefinitiveRpcRejection(result)
        ? 'Unable to record this payout. Review the details and try again.'
        : 'Unable to confirm that this payout was recorded. Please retry.',
    );
  }

  const parsed = LEDGER_RESULT_SCHEMA.safeParse(container.data);
  if (!parsed.success) {
    throw new PayoutRepositoryError('unknown', 'Unable to confirm that this payout was recorded. Please retry.');
  }
  return {
    ...parsed.data,
    transaction: normalizeReturnedReason(parsed.data.transaction),
  };
}

export async function voidLedgerTransaction(
  command: VoidLedgerTransactionCommand,
): Promise<VoidLedgerTransactionResult> {
  const parsedCommand = VOID_LEDGER_COMMAND_SCHEMA.safeParse(command);
  if (!parsedCommand.success) {
    throw new PayoutRepositoryError('invalid-command', 'Void details are invalid.');
  }

  let result: unknown;
  try {
    result = await supabase.rpc('void_ledger_transaction', {
      p_command: parsedCommand.data,
    });
  } catch {
    throw new PayoutRepositoryError('unknown', 'Unable to confirm that this entry was voided. Please retry.');
  }

  const container = ensureResultContainer(result);
  if (!container) {
    throw new PayoutRepositoryError('unknown', 'Unable to confirm that this entry was voided. Please retry.');
  }
  if (container.error !== null) {
    throw new PayoutRepositoryError(
      isDefinitiveRpcRejection(result) ? 'rejected' : 'unknown',
      isDefinitiveRpcRejection(result)
        ? 'Unable to void this entry. Review the details and try again.'
        : 'Unable to confirm that this entry was voided. Please retry.',
    );
  }

  const parsed = VOID_LEDGER_RESULT_SCHEMA.safeParse(container.data);
  if (!parsed.success) {
    throw new PayoutRepositoryError('unknown', 'Unable to confirm that this entry was voided. Please retry.');
  }
  return {
    ...parsed.data,
    transaction: normalizeReturnedReason(parsed.data.transaction),
  };
}

export async function getPayoutLedger(householdId: UUID): Promise<PayoutLedgerSnapshot> {
  if (!UUID_SCHEMA.safeParse(householdId).success) {
    throw new PayoutRepositoryError('invalid-command', 'Payout details are invalid.');
  }

  let result: unknown;
  try {
    result = await supabase.rpc('get_payout_ledger', { p_household_id: householdId });
  } catch {
    throw new PayoutRepositoryError('unknown', 'Unable to load the payout ledger. Please refresh.');
  }

  const container = ensureResultContainer(result);
  if (!container || container.error !== null) {
    throw new PayoutRepositoryError('unknown', 'Unable to load the payout ledger. Please refresh.');
  }
  const parsed = PAYOUT_LEDGER_SNAPSHOT_SCHEMA.safeParse(container.data);
  if (!parsed.success) {
    throw new PayoutRepositoryError('unknown', 'Unable to load the payout ledger. Please refresh.');
  }
  return {
    ...parsed.data,
    transactions: parsed.data.transactions.map(normalizeReturnedReason),
  };
}

/** What each payout settled, what each claim has been paid, and the credit left over. */
export async function getPayoutAllocations(householdId: UUID): Promise<PayoutAllocations> {
  if (!UUID_SCHEMA.safeParse(householdId).success) {
    throw new PayoutRepositoryError('invalid-command', 'Payout details are invalid.');
  }

  let result: unknown;
  try {
    result = await supabase.rpc('get_payout_allocations', { p_household_id: householdId });
  } catch {
    throw new PayoutRepositoryError('unknown', 'Unable to load payout allocations. Please refresh.');
  }

  const container = ensureResultContainer(result);
  if (!container || container.error !== null) {
    throw new PayoutRepositoryError('unknown', 'Unable to load payout allocations. Please refresh.');
  }
  const parsed = PAYOUT_ALLOCATIONS_SCHEMA.safeParse(container.data);
  if (!parsed.success) {
    throw new PayoutRepositoryError('unknown', 'Unable to load payout allocations. Please refresh.');
  }
  return parsed.data;
}
