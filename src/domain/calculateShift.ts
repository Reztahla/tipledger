import { roundDivHalfAwayFromZero } from './money';
import { durationMinutes } from './time';
import type { ShiftDraft, ShiftTotals } from './types';

function assertNonNegativeSafeInteger(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
}

function addSafeIntegers(left: number, right: number, label: string) {
  const total = left + right;
  if (!Number.isSafeInteger(total)) {
    throw new RangeError(`${label} must be a safe integer`);
  }
  return total;
}

export function calculateShift(input: ShiftDraft): ShiftTotals {
  if (input.segments.length === 0) {
    throw new RangeError('A shift requires at least one work segment');
  }

  assertNonNegativeSafeInteger(input.dueBackCents, 'Due-back cents');
  assertNonNegativeSafeInteger(input.cashCents, 'Cash cents');
  assertNonNegativeSafeInteger(input.deductionCents, 'Deduction cents');

  let duration = 0;
  let wageNumerator = 0;
  for (const segment of input.segments) {
    assertNonNegativeSafeInteger(segment.rateCentsPerHour, 'Rate cents per hour');
    const segmentDuration = durationMinutes(segment.startMinute, segment.endMinute);
    const segmentWageNumerator = segmentDuration * segment.rateCentsPerHour;
    if (!Number.isSafeInteger(segmentWageNumerator)) {
      throw new RangeError('Segment wage numerator must be a safe integer');
    }

    duration = addSafeIntegers(duration, segmentDuration, 'Duration minutes');
    wageNumerator = addSafeIntegers(wageNumerator, segmentWageNumerator, 'Wage numerator');
  }

  const grossWageCents = roundDivHalfAwayFromZero(wageNumerator, 60);
  const netWageCents = addSafeIntegers(grossWageCents, -input.deductionCents, 'Net wage cents');
  const totalTipCents = addSafeIntegers(input.dueBackCents, input.cashCents, 'Total tip cents');
  const grossEarningsCents = addSafeIntegers(grossWageCents, totalTipCents, 'Gross earnings cents');
  const netRecordedEarningsCents = addSafeIntegers(netWageCents, totalTipCents, 'Net recorded earnings cents');

  return {
    durationMinutes: duration,
    grossWageCents,
    netWageCents,
    totalTipCents,
    grossEarningsCents,
    netRecordedEarningsCents,
  };
}
