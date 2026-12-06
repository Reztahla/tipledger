import type { PaydayLedgerTransaction } from './payday';
import type { TargetClaim } from './payoutTargets';
import { shiftPlainDate } from './weekDueBack';

/** Maximum number of most-recent unpaid shifts considered by the auto-match solver. */
export const MAX_AUTO_MATCH_SHIFTS = 30;
/** Maximum number of shifts in any single auto-match subset. */
export const MAX_AUTO_MATCH_SUBSET_SIZE = 8;
/** Maximum number of distinct matches returned when a payout amount is ambiguous. */
export const MAX_AUTO_MATCH_RESULTS = 3;
/** Bounded DFS state budget to keep worst-case execution well under 5ms. */
export const MAX_AUTO_MATCH_STATES = 15_000;
/** Unpaid shifts strictly older than this many days show the aging badge. */
export const UNPAID_AGING_THRESHOLD_DAYS = 14;

const MAX_COLLECTED_MATCHES = 64;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export type AutoMatchShift = {
  shiftId: string;
  effectiveDate: string;
  remainingCents: number;
};

export type AutoMatchCandidate = {
  shiftIds: string[];
  shifts: AutoMatchShift[];
  totalCents: number;
  contiguous: boolean;
  runCount: number;
  earliestDate: string;
  latestDate: string;
};

export type AutoMatchResult =
  | { status: 'none'; matches: []; searchLimited: boolean }
  | { status: 'unique'; matches: [AutoMatchCandidate]; searchLimited: false }
  | { status: 'ambiguous'; matches: AutoMatchCandidate[]; searchLimited: boolean };

export type UnpaidShiftAging = {
  transactionId: string;
  effectiveDate: string;
  remainingCents: number;
  aged: boolean;
};

function requireSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be a safe integer`);
  }
}

function addSafe(left: number, right: number): number {
  const sum = left + right;
  if (!Number.isSafeInteger(sum)) {
    throw new RangeError('Cents must stay safe integers');
  }
  return sum;
}

function countRuns(indices: readonly number[]): number {
  if (indices.length === 0) {
    return 0;
  }
  let runs = 1;
  for (let i = 1; i < indices.length; i += 1) {
    if (indices[i] !== indices[i - 1] + 1) {
      runs += 1;
    }
  }
  return runs;
}

function buildCandidate(candidates: readonly AutoMatchShift[], indices: readonly number[], totalCents: number): AutoMatchCandidate {
  const shifts = indices.map((index) => candidates[index]);
  const runCount = countRuns(indices);
  return {
    shiftIds: shifts.map((shift) => shift.shiftId),
    shifts,
    totalCents,
    contiguous: runCount === 1,
    runCount,
    earliestDate: shifts[0].effectiveDate,
    latestDate: shifts[shifts.length - 1].effectiveDate,
  };
}

function compareCandidates(left: AutoMatchCandidate, right: AutoMatchCandidate): number {
  // 1. Contiguous date runs first (fewer runs wins; runCount === 1 is a single contiguous run).
  if (left.runCount !== right.runCount) {
    return left.runCount - right.runCount;
  }
  // 2. Oldest unpaid shifts first (lexicographic comparison of sorted effective dates).
  const sharedLength = Math.min(left.shifts.length, right.shifts.length);
  for (let i = 0; i < sharedLength; i += 1) {
    const dateDiff = left.shifts[i].effectiveDate.localeCompare(right.shifts[i].effectiveDate);
    if (dateDiff !== 0) {
      return dateDiff;
    }
  }
  // 3. Fewer shifts.
  if (left.shifts.length !== right.shifts.length) {
    return left.shifts.length - right.shifts.length;
  }
  // 4. Deterministic fallback by shiftId.
  for (let i = 0; i < sharedLength; i += 1) {
    const idDiff = left.shiftIds[i].localeCompare(right.shiftIds[i]);
    if (idDiff !== 0) {
      return idDiff;
    }
  }
  return 0;
}

/**
 * Pure integer-cent subset-sum solver that matches a payout amount to unpaid
 * shift claims (`remainingCents > 0`, strictly excluding opening balances).
 *
 * Bounded to the 30 most recent unpaid shifts, subsets of at most 8 shifts,
 * and a fixed DFS state budget so worst-case execution stays under 5ms.
 *
 * Tie-break order: exact sum -> contiguous date runs -> oldest unpaid shifts -> fewer shifts.
 */
export function findAutoMatchShiftSets(
  claims: readonly TargetClaim[],
  amountCents: number,
): AutoMatchResult {
  requireSafeInteger(amountCents, 'amountCents');
  if (amountCents <= 0) {
    return { status: 'none', matches: [], searchLimited: false };
  }

  const byShift = new Map<string, AutoMatchShift>();
  for (const claim of claims) {
    if (claim.kind !== 'accrual' || claim.shiftId === null) {
      continue;
    }
    requireSafeInteger(claim.amountCents, 'claim.amountCents');
    requireSafeInteger(claim.paidCents, 'claim.paidCents');
    const remaining = claim.amountCents - claim.paidCents;
    if (remaining <= 0) {
      continue;
    }
    const existing = byShift.get(claim.shiftId);
    byShift.set(claim.shiftId, {
      shiftId: claim.shiftId,
      effectiveDate: existing && existing.effectiveDate > claim.effectiveDate ? existing.effectiveDate : claim.effectiveDate,
      remainingCents: addSafe(existing?.remainingCents ?? 0, remaining),
    });
  }

  // Keep the 30 most recent unpaid shifts, then order oldest-first for contiguous & age ranking.
  let searchLimited = byShift.size > MAX_AUTO_MATCH_SHIFTS;
  const recentCapped = [...byShift.values()]
    .sort((left, right) => (
      right.effectiveDate.localeCompare(left.effectiveDate) || left.shiftId.localeCompare(right.shiftId)
    ))
    .slice(0, MAX_AUTO_MATCH_SHIFTS);

  const candidates = recentCapped.sort((left, right) => (
    left.effectiveDate.localeCompare(right.effectiveDate) || left.shiftId.localeCompare(right.shiftId)
  ));

  const n = candidates.length;
  if (n === 0) {
    return { status: 'none', matches: [], searchLimited };
  }

  const found = new Map<string, AutoMatchCandidate>();

  function record(indices: readonly number[]): void {
    const key = indices.map((index) => candidates[index].shiftId).join('\0');
    if (!found.has(key)) {
      found.set(key, buildCandidate(candidates, indices, amountCents));
    }
  }

  // Pass 1: all contiguous runs of length 1..MAX_AUTO_MATCH_SUBSET_SIZE (at most 30 * 8 = 240 checks).
  for (let start = 0; start < n; start += 1) {
    let sum = 0;
    const maxEnd = Math.min(n, start + MAX_AUTO_MATCH_SUBSET_SIZE);
    for (let end = start; end < maxEnd; end += 1) {
      sum = addSafe(sum, candidates[end].remainingCents);
      if (sum === amountCents) {
        const indices: number[] = [];
        for (let i = start; i <= end; i += 1) {
          indices.push(i);
        }
        record(indices);
      } else if (sum > amountCents) {
        break;
      }
    }
  }

  // Pass 2: bounded DFS for non-contiguous subsets when fewer than MAX_AUTO_MATCH_RESULTS
  // contiguous matches exist (non-contiguous subsets can never outrank 3 contiguous runs).
  if (found.size < MAX_AUTO_MATCH_RESULTS && n >= 2) {
    const suffixMin = new Array<number>(n + 1).fill(Number.POSITIVE_INFINITY);
    for (let i = n - 1; i >= 0; i -= 1) {
      suffixMin[i] = Math.min(candidates[i].remainingCents, suffixMin[i + 1]);
    }

    // suffixMaxSum[i][k] = sum of up to k largest remainingCents in candidates[i..n-1].
    const suffixMaxSum: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(MAX_AUTO_MATCH_SUBSET_SIZE + 1).fill(0));
    const sortedValues: number[] = [];
    for (let i = n - 1; i >= 0; i -= 1) {
      const val = candidates[i].remainingCents;
      // Insert val into descending sortedValues.
      let pos = sortedValues.length;
      while (pos > 0 && sortedValues[pos - 1] < val) {
        pos -= 1;
      }
      sortedValues.splice(pos, 0, val);
      let running = 0;
      for (let k = 1; k <= MAX_AUTO_MATCH_SUBSET_SIZE; k += 1) {
        if (k <= sortedValues.length) {
          running += sortedValues[k - 1];
        }
        suffixMaxSum[i][k] = running;
      }
    }

    let statesVisited = 0;
    const chosen: number[] = [];

    function dfs(index: number, remainingTarget: number): void {
      if (remainingTarget === 0) {
        record(chosen);
        return;
      }
      if (statesVisited >= MAX_AUTO_MATCH_STATES || found.size >= MAX_COLLECTED_MATCHES) {
        searchLimited = true;
        return;
      }
      statesVisited += 1;

      const slotsLeft = MAX_AUTO_MATCH_SUBSET_SIZE - chosen.length;
      if (slotsLeft <= 0 || index >= n) {
        return;
      }
      if (remainingTarget < suffixMin[index] || remainingTarget > suffixMaxSum[index][slotsLeft]) {
        return;
      }

      const currentCents = candidates[index].remainingCents;
      if (currentCents <= remainingTarget) {
        chosen.push(index);
        dfs(index + 1, remainingTarget - currentCents);
        chosen.pop();
      }
      dfs(index + 1, remainingTarget);
    }

    dfs(0, amountCents);
  }

  const sorted = [...found.values()].sort(compareCandidates);
  if (sorted.length === 0) {
    return { status: 'none', matches: [], searchLimited };
  }
  if (sorted.length === 1 && !searchLimited) {
    return { status: 'unique', matches: [sorted[0]], searchLimited };
  }
  return {
    status: 'ambiguous',
    matches: sorted.slice(0, MAX_AUTO_MATCH_RESULTS),
    searchLimited,
  };
}

/** Whether an unpaid shift dated `effectiveDate` is strictly older than 14 days relative to `today`. */
export function isUnpaidShiftAged(effectiveDate: string, today: string): boolean {
  if (!ISO_DATE.test(effectiveDate) || !ISO_DATE.test(today)) {
    return false;
  }
  return effectiveDate < shiftPlainDate(today, -UNPAID_AGING_THRESHOLD_DAYS);
}

/**
 * Derives unpaid shift accruals and their 14d+ aging status from ledger
 * transactions. Opening balances are excluded. Oldest first.
 */
export function findUnpaidShiftAging(
  transactions: readonly PaydayLedgerTransaction[],
  today: string,
): UnpaidShiftAging[] {
  const allocatedByAccrual = new Map<string, number>();
  for (const transaction of transactions) {
    for (const allocation of transaction.allocations) {
      requireSafeInteger(allocation.amountCents, 'allocation.amountCents');
      allocatedByAccrual.set(
        allocation.accrualTransactionId,
        addSafe(allocatedByAccrual.get(allocation.accrualTransactionId) ?? 0, allocation.amountCents),
      );
    }
  }

  const unpaid: UnpaidShiftAging[] = [];
  for (const transaction of transactions) {
    if (transaction.kind !== 'accrual') {
      continue;
    }
    requireSafeInteger(transaction.signedAmountCents, 'transaction.signedAmountCents');
    if (transaction.signedAmountCents <= 0) {
      continue;
    }
    const paidCents = allocatedByAccrual.get(transaction.id) ?? 0;
    const remainingCents = transaction.signedAmountCents - paidCents;
    if (remainingCents <= 0) {
      continue;
    }
    unpaid.push({
      transactionId: transaction.id,
      effectiveDate: transaction.effectiveDate,
      remainingCents,
      aged: isUnpaidShiftAged(transaction.effectiveDate, today),
    });
  }

  return unpaid.sort((left, right) => (
    left.effectiveDate.localeCompare(right.effectiveDate) || left.transactionId.localeCompare(right.transactionId)
  ));
}
