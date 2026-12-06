export type Role = 'normal' | 'supervisor';

export type UUID = string;
export type IsoDate = string;

export type WorkSegmentDraft = {
  startMinute: number;
  endMinute: number;
  rateCentsPerHour: number;
  role: Role;
};

export type ShiftDraft = {
  segments: WorkSegmentDraft[];
  dueBackCents: number;
  cashCents: number;
  deductionCents: number;
};

export type ShiftTotals = {
  durationMinutes: number;
  grossWageCents: number;
  netWageCents: number;
  totalTipCents: number;
  grossEarningsCents: number;
  netRecordedEarningsCents: number;
};

export type LedgerKind = 'opening' | 'payout' | 'adjustment';

/** Every kind get_payout_ledger returns: the recorded kinds plus shift due-back accruals. */
export type LedgerActivityKind = LedgerKind | 'accrual';

export type LedgerTransaction = {
  id: UUID;
  householdId: UUID;
  effectiveDate: IsoDate;
  kind: LedgerKind;
  signedAmountCents: number;
  reason: string;
  createdBy: UUID;
  createdAt: string;
};

/**
 * The shifts, or the dates of the shifts, a payout was for. A payout without
 * one settles the oldest due-back first.
 */
export type PayoutTarget = { shiftIds: UUID[] } | { fromDate: IsoDate; toDate: IsoDate };

export type LedgerCommand = {
  householdId: UUID;
  effectiveDate: IsoDate;
  kind: LedgerKind;
  signedAmountCents: number;
  reason: string;
  idempotencyKey: UUID;
  /** Payouts only. */
  targets?: PayoutTarget;
};

export type LedgerResult = {
  transaction: LedgerTransaction;
  balanceCents: number;
  allocationIds: UUID[];
};
