import { describe, expect, it } from 'vitest';
import { chosenDueBackCents, targetableShifts, type TargetClaim } from './payoutTargets';

function shift(shiftId: string, effectiveDate: string, amountCents: number, paidCents: number): TargetClaim {
  return { kind: 'accrual', shiftId, effectiveDate, amountCents, paidCents };
}

const opening: TargetClaim = { kind: 'opening', shiftId: null, effectiveDate: '2026-08-01', amountCents: 4_275, paidCents: 0 };

describe('targetableShifts', () => {
  it('offers every shift of the six weeks up to the payout date, paid or not, newest first', () => {
    const shifts = targetableShifts([
      opening,
      shift('s-old-paid', '2026-09-21', 1_015, 1_015),
      shift('s-edge-paid', '2026-09-22', 1_120, 1_120),
      shift('s-paid', '2026-10-15', 2_245, 2_245),
      shift('s-owed', '2026-10-16', 1_985, 1_610),
      shift('s-today', '2026-11-02', 2_960, 0),
    ], '2026-11-02');

    // 2026-09-22 is the first of the 42 days up to 2026-11-02; 09-21 is paid and older.
    expect(shifts.map((entry) => entry.shiftId)).toEqual(['s-today', 's-owed', 's-paid', 's-edge-paid']);
    expect(shifts[1]).toEqual({ shiftId: 's-owed', effectiveDate: '2026-10-16', dueBackCents: 1_985, remainingCents: 375 });
  });

  it('also offers an older shift that is still owed, and never the opening balance', () => {
    const shifts = targetableShifts([
      opening,
      shift('s-old-owed', '2026-08-10', 3_940, 1_015),
      shift('s-recent', '2026-10-30', 2_035, 0),
    ], '2026-11-02');

    expect(shifts.map((entry) => entry.shiftId)).toEqual(['s-recent', 's-old-owed']);
  });

  it('includes already settled claims in an old shift’s due-back, not in its remaining amount', () => {
    expect(targetableShifts([
      shift('old', '2026-08-10', 2_000, 2_000),
      shift('old', '2026-08-10', 1_500, 500),
    ], '2026-11-02')).toEqual([
      { shiftId: 'old', effectiveDate: '2026-08-10', dueBackCents: 3_500, remainingCents: 1_000 },
    ]);
  });

  it('leaves out paid shifts after the payout date, and offers only owed shifts without a valid date', () => {
    const claims = [
      shift('s-before', '2026-10-30', 2_035, 2_035),
      shift('s-after-paid', '2026-11-05', 1_755, 1_755),
      shift('s-after-owed', '2026-11-06', 1_865, 0),
    ];

    expect(targetableShifts(claims, '2026-11-02').map((entry) => entry.shiftId)).toEqual(['s-after-owed', 's-before']);
    expect(targetableShifts(claims, '').map((entry) => entry.shiftId)).toEqual(['s-after-owed']);
  });

  it('keeps a chosen shift on offer after it is paid, so a retry names the same shifts', () => {
    const owedOld = shift('s-old', '2026-08-10', 1_985, 0);
    const paidOld = { ...owedOld, paidCents: 1_985 };

    expect(targetableShifts([paidOld], '2026-11-02').map((entry) => entry.shiftId)).toEqual([]);
    expect(targetableShifts([paidOld], '2026-11-02', new Set(['s-old'])).map((entry) => entry.shiftId)).toEqual(['s-old']);
  });

  it('skips claims without a shift', () => {
    expect(targetableShifts([{ ...shift('x', '2026-10-30', 2_035, 0), shiftId: null }], '2026-11-02')).toEqual([]);
  });
});

describe('chosenDueBackCents', () => {
  it('adds the full due-back of each chosen shift on offer', () => {
    const shifts = targetableShifts([
      shift('a', '2026-10-15', 2_245, 2_245),
      shift('b', '2026-10-16', 1_985, 1_610),
      shift('c', '2026-10-25', 2_615, 0),
    ], '2026-11-02');

    expect(chosenDueBackCents(shifts, new Set(['a', 'b']))).toBe(4_230);
    expect(chosenDueBackCents(shifts, new Set(['gone']))).toBe(0);
  });
});
