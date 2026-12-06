import { describe, expect, it } from 'vitest';
import { calculateShift } from './calculateShift';
import type { ShiftDraft } from './types';

describe('calculateShift', () => {
  it('calculates the January 17 split-rate shift with one final wage rounding', () => {
    const input: ShiftDraft = {
      segments: [
        { startMinute: 16 * 60 + 30, endMinute: 19 * 60 + 32, rateCentsPerHour: 1000, role: 'normal' },
        { startMinute: 19 * 60 + 32, endMinute: 22 * 60 + 39, rateCentsPerHour: 1150, role: 'supervisor' },
      ],
      dueBackCents: 21727,
      cashCents: 2000,
      deductionCents: 0,
    };

    // The same shift as pgTAP 003. The segments come to 3,033.33 and 3,584.17
    // cents, so rounding each one would give 6,617; one final rounding of their
    // sum, 6,617.5, gives 6,618.
    expect(calculateShift(input)).toEqual({
      durationMinutes: 369,
      grossWageCents: 6618,
      netWageCents: 6618,
      totalTipCents: 23727,
      grossEarningsCents: 30345,
      netRecordedEarningsCents: 30345,
    });
  });

  it('calculates the August 6, 2026 normal shift from integer cents', () => {
    const input: ShiftDraft = {
      segments: [
        { startMinute: 17 * 60, endMinute: 21 * 60 + 52, rateCentsPerHour: 1000, role: 'normal' },
      ],
      dueBackCents: 15144,
      cashCents: 0,
      deductionCents: 0,
    };

    expect(calculateShift(input)).toEqual({
      durationMinutes: 292,
      grossWageCents: 4867,
      netWageCents: 4867,
      totalTipCents: 15144,
      grossEarningsCents: 20011,
      netRecordedEarningsCents: 20011,
    });
  });

  it('rounds after combining segment wage numerators', () => {
    const input: ShiftDraft = {
      segments: [
        { startMinute: 17 * 60, endMinute: 17 * 60 + 2, rateCentsPerHour: 1000, role: 'normal' },
        { startMinute: 17 * 60 + 2, endMinute: 17 * 60 + 3, rateCentsPerHour: 1100, role: 'supervisor' },
      ],
      dueBackCents: 0,
      cashCents: 0,
      deductionCents: 0,
    };

    expect(calculateShift(input).grossWageCents).toBe(52);
  });

  it('preserves a safe wage numerator at the final-rounding boundary', () => {
    const input: ShiftDraft = {
      segments: [
        { startMinute: 0, endMinute: 1, rateCentsPerHour: 9007199254740989, role: 'normal' },
      ],
      dueBackCents: 0,
      cashCents: 0,
      deductionCents: 0,
    };

    expect(calculateShift(input)).toEqual({
      durationMinutes: 1,
      grossWageCents: 150119987579016,
      netWageCents: 150119987579016,
      totalTipCents: 0,
      grossEarningsCents: 150119987579016,
      netRecordedEarningsCents: 150119987579016,
    });
  });

  it('subtracts recorded deductions from net wage and recorded earnings', () => {
    const input: ShiftDraft = {
      segments: [
        { startMinute: 17 * 60, endMinute: 18 * 60, rateCentsPerHour: 1000, role: 'normal' },
      ],
      dueBackCents: 0,
      cashCents: 0,
      deductionCents: 2500,
    };

    expect(calculateShift(input)).toEqual({
      durationMinutes: 60,
      grossWageCents: 1000,
      netWageCents: -1500,
      totalTipCents: 0,
      grossEarningsCents: 1000,
      netRecordedEarningsCents: -1500,
    });
  });

  it('rejects empty segments and negative money amounts', () => {
    const validSegment = { startMinute: 17 * 60, endMinute: 18 * 60, rateCentsPerHour: 1000, role: 'normal' } as const;

    expect(() =>
      calculateShift({ segments: [], dueBackCents: 0, cashCents: 0, deductionCents: 0 }),
    ).toThrow();
    expect(() =>
      calculateShift({ segments: [validSegment], dueBackCents: -1, cashCents: 0, deductionCents: 0 }),
    ).toThrow();
    expect(() =>
      calculateShift({ segments: [validSegment], dueBackCents: 0, cashCents: -1, deductionCents: 0 }),
    ).toThrow();
    expect(() =>
      calculateShift({ segments: [validSegment], dueBackCents: 0, cashCents: 0, deductionCents: -1 }),
    ).toThrow();
    expect(() =>
      calculateShift({
        segments: [{ ...validSegment, rateCentsPerHour: -1 }],
        dueBackCents: 0,
        cashCents: 0,
        deductionCents: 0,
      }),
    ).toThrow();
  });
});
