import { describe, expect, it } from 'vitest';
import {
  findAutoMatchShiftSets,
  findUnpaidShiftAging,
  isUnpaidShiftAged,
  MAX_AUTO_MATCH_RESULTS,
  MAX_AUTO_MATCH_SHIFTS,
  MAX_AUTO_MATCH_SUBSET_SIZE,
} from './payoutAutoMatch';
import type { PaydayLedgerTransaction } from './payday';
import type { TargetClaim } from './payoutTargets';
import { shiftPlainDate } from './weekDueBack';

function accrualClaim(shiftId: string, effectiveDate: string, amountCents: number, paidCents = 0): TargetClaim {
  return {
    kind: 'accrual',
    shiftId,
    effectiveDate,
    amountCents,
    paidCents,
  };
}

describe('findAutoMatchShiftSets', () => {
  it('returns none for non-positive target amounts or when no exact subset exists', () => {
    const claims = [accrualClaim('s1', '2026-08-01', 2_500)];
    expect(findAutoMatchShiftSets(claims, 0)).toEqual({ status: 'none', matches: [], searchLimited: false });
    expect(findAutoMatchShiftSets(claims, -500)).toEqual({ status: 'none', matches: [], searchLimited: false });
    expect(findAutoMatchShiftSets(claims, 2_499)).toEqual({ status: 'none', matches: [], searchLimited: false });
  });

  it('finds a unique exact match across multiple shifts', () => {
    const claims = [
      accrualClaim('s1', '2026-08-01', 1_250),
      accrualClaim('s2', '2026-08-02', 2_100),
      accrualClaim('s3', '2026-08-04', 3_400),
    ];

    const result = findAutoMatchShiftSets(claims, 3_350);
    expect(result.status).toBe('unique');
    expect(result.matches).toHaveLength(1);
    const [match] = result.matches;
    expect(match?.shiftIds).toEqual(['s1', 's2']);
    expect(match?.totalCents).toBe(3_350);
    expect(match?.contiguous).toBe(true);
  });

  it('matches against remainingCents on partially paid shifts and skips fully paid shifts', () => {
    const claims = [
      accrualClaim('s-paid', '2026-08-01', 2_000, 2_000),
      accrualClaim('s-partial', '2026-08-02', 2_000, 400), // 1_600 remaining
      accrualClaim('s-open', '2026-08-03', 2_615, 0),      // 2_615 remaining
    ];

    expect(findAutoMatchShiftSets(claims, 2_000)).toEqual({ status: 'none', matches: [], searchLimited: false });

    const result = findAutoMatchShiftSets(claims, 4_215);
    expect(result.status).toBe('unique');
    const [match] = result.matches;
    expect(match?.shiftIds).toEqual(['s-partial', 's-open']);
    expect(match?.shifts.map((s) => s.remainingCents)).toEqual([1_600, 2_615]);
  });

  it('strictly excludes opening balance claims and null shiftIds', () => {
    const claims: TargetClaim[] = [
      { kind: 'opening', shiftId: null, effectiveDate: '2026-07-31', amountCents: 5_000, paidCents: 0 },
      { kind: 'opening', shiftId: 's-opening-bug', effectiveDate: '2026-07-31', amountCents: 5_000, paidCents: 0 },
      { kind: 'accrual', shiftId: null, effectiveDate: '2026-08-01', amountCents: 5_000, paidCents: 0 },
      accrualClaim('s1', '2026-08-02', 3_000),
    ];

    expect(findAutoMatchShiftSets(claims, 5_000)).toEqual({ status: 'none', matches: [], searchLimited: false });
    expect(findAutoMatchShiftSets(claims, 8_000)).toEqual({ status: 'none', matches: [], searchLimited: false });
  });

  it('prefers contiguous date runs over non-contiguous subsets even when non-contiguous is older', () => {
    const claims = [
      accrualClaim('s1', '2026-08-01', 2_000),
      accrualClaim('s2', '2026-08-02', 2_000),
      accrualClaim('s3', '2026-08-03', 3_000),
    ];

    // Target 5_000 matches [s2, s3] (contiguous) and [s1, s3] (non-contiguous, older).
    const result = findAutoMatchShiftSets(claims, 5_000);
    expect(result.status).toBe('ambiguous');
    expect(result.matches.map((m) => m.shiftIds)).toEqual([
      ['s2', 's3'],
      ['s1', 's3'],
    ]);
    expect(result.matches[0]?.contiguous).toBe(true);
    expect(result.matches[1]?.contiguous).toBe(false);
  });

  it('tie-breaks contiguous runs by oldest unpaid shifts, then fewer shifts', () => {
    const claims = [
      accrualClaim('s1', '2026-08-01', 1_500),
      accrualClaim('s2', '2026-08-02', 1_500),
      accrualClaim('s3', '2026-08-03', 3_000),
    ];

    // Both [s1, s2] and [s3] are contiguous; [s1, s2] starts on Aug 1 < Aug 3.
    const oldestWins = findAutoMatchShiftSets(claims, 3_000);
    expect(oldestWins.status).toBe('ambiguous');
    expect(oldestWins.matches.map((m) => m.shiftIds)).toEqual([
      ['s1', 's2'],
      ['s3'],
    ]);

    // Same oldest date (Aug 1): fewer shifts wins ([a] over [b, c]).
    const sameDateClaims = [
      accrualClaim('a', '2026-08-01', 3_000),
      accrualClaim('b', '2026-08-01', 1_200),
      accrualClaim('c', '2026-08-01', 1_800),
    ];
    const fewerWins = findAutoMatchShiftSets(sameDateClaims, 3_000);
    expect(fewerWins.status).toBe('ambiguous');
    expect(fewerWins.matches.map((m) => m.shiftIds)).toEqual([
      ['a'],
      ['b', 'c'],
    ]);
  });

  it('caps ambiguous results to 3 distinct matches', () => {
    const claims = [
      accrualClaim('s1', '2026-08-01', 2_000),
      accrualClaim('s2', '2026-08-02', 2_000),
      accrualClaim('s3', '2026-08-03', 2_000),
      accrualClaim('s4', '2026-08-04', 2_000),
      accrualClaim('s5', '2026-08-05', 2_000),
    ];

    const result = findAutoMatchShiftSets(claims, 2_000);
    expect(result.status).toBe('ambiguous');
    expect(result.matches).toHaveLength(MAX_AUTO_MATCH_RESULTS);
    expect(result.matches.map((m) => m.shiftIds)).toEqual([['s1'], ['s2'], ['s3']]);
  });

  it('enforces max subset size of 8 shifts', () => {
    const claims = Array.from({ length: MAX_AUTO_MATCH_SUBSET_SIZE + 1 }, (_, i) => (
      accrualClaim(`s${i + 1}`, shiftPlainDate('2026-08-01', i), 1_000)
    ));

    // 8 shifts = 8_000 matches; 9 shifts = 9_000 exceeds max subset size 8.
    expect(findAutoMatchShiftSets(claims, 8_000).status).toBe('ambiguous');
    expect(findAutoMatchShiftSets(claims, 9_000)).toEqual({ status: 'none', matches: [], searchLimited: false });
  });

  it('caps search to the 30 most recent unpaid shifts and executes under 5ms on 30+ adversarial shifts', () => {
    // 35 unpaid shifts: oldest 5 have a unique sentinel amount (7_777) that must be outside the 30-shift cap.
    const claims: TargetClaim[] = [];
    for (let i = 0; i < 5; i += 1) {
      claims.push(accrualClaim(`old-${i}`, shiftPlainDate('2026-06-01', i), 7_777));
    }
    for (let i = 0; i < MAX_AUTO_MATCH_SHIFTS; i += 1) {
      // Distinct values with no 8-shift sum equal to 99_999 (forces maximum DFS exploration).
      claims.push(accrualClaim(`recent-${i}`, shiftPlainDate('2026-07-01', i), 1_000 + i * 3));
    }

    // Oldest shift beyond the 30 most recent is excluded.
    expect(findAutoMatchShiftSets(claims, 7_777)).toEqual({ status: 'none', matches: [], searchLimited: true });

    // Adversarial worst-case target: unreachable sum near the middle of the range so pruning stays tight.
    const startMs = performance.now();
    const worstCase = findAutoMatchShiftSets(claims, 7_999);
    const elapsedMs = performance.now() - startMs;

    expect(worstCase.status).toBe('none');
    expect(elapsedMs).toBeLessThan(5);
  });

  it('reports a single match inside the candidate cap as a limited suggestion, not unique', () => {
    const claims = Array.from({ length: MAX_AUTO_MATCH_SHIFTS + 1 }, (_, i) => (
      accrualClaim(`shift-${i}`, shiftPlainDate('2026-08-01', i), i === 0 || i === MAX_AUTO_MATCH_SHIFTS ? 500 : 1_000)
    ));
    const result = findAutoMatchShiftSets(claims, 500);
    expect(result).toMatchObject({ status: 'ambiguous', searchLimited: true });
    expect(result.matches.map((match) => match.shiftIds)).toEqual([[`shift-${MAX_AUTO_MATCH_SHIFTS}`]]);
  });

  it('reports DFS budget exhaustion even when no candidates were dropped', () => {
    const claims = Array.from({ length: MAX_AUTO_MATCH_SHIFTS }, (_, i) => (
      accrualClaim(`shift-${i}`, shiftPlainDate('2026-08-01', i), 1_000 + i * 3)
    ));
    expect(findAutoMatchShiftSets(claims, 7_999)).toEqual({ status: 'none', matches: [], searchLimited: true });
  });
});

describe('unpaid shift aging', () => {
  it('flags shifts strictly older than 14 days relative to today', () => {
    expect(isUnpaidShiftAged('2026-08-05', '2026-08-20')).toBe(true);  // 15 days old
    expect(isUnpaidShiftAged('2026-08-06', '2026-08-20')).toBe(false); // 14 days old
    expect(isUnpaidShiftAged('2026-08-19', '2026-08-20')).toBe(false); // 1 day old
    expect(isUnpaidShiftAged('2026-08-20', '2026-08-20')).toBe(false); // today
  });

  it('derives unpaid accruals from ledger transactions while excluding opening and fully paid shifts', () => {
    const transactions: PaydayLedgerTransaction[] = [
      {
        id: 'tx-open',
        kind: 'opening',
        effectiveDate: '2026-07-01',
        signedAmountCents: 5_000,
        allocations: [],
      },
      {
        id: 'tx-paid',
        kind: 'accrual',
        effectiveDate: '2026-08-01',
        signedAmountCents: 2_000,
        allocations: [],
      },
      {
        id: 'tx-aged-partial',
        kind: 'accrual',
        effectiveDate: '2026-08-05',
        signedAmountCents: 3_000,
        allocations: [],
      },
      {
        id: 'tx-recent',
        kind: 'accrual',
        effectiveDate: '2026-08-10',
        signedAmountCents: 2_500,
        allocations: [],
      },
      {
        id: 'tx-payout',
        kind: 'payout',
        effectiveDate: '2026-08-12',
        signedAmountCents: -2_500,
        allocations: [
          { amountCents: 2_000, accrualTransactionId: 'tx-paid', accrualEffectiveDate: '2026-08-01' },
          { amountCents: 500, accrualTransactionId: 'tx-aged-partial', accrualEffectiveDate: '2026-08-05' },
        ],
      },
    ];

    expect(findUnpaidShiftAging(transactions, '2026-08-20')).toEqual([
      {
        transactionId: 'tx-aged-partial',
        effectiveDate: '2026-08-05',
        remainingCents: 2_500,
        aged: true,
      },
      {
        transactionId: 'tx-recent',
        effectiveDate: '2026-08-10',
        remainingCents: 2_500,
        aged: false,
      },
    ]);
  });
});
