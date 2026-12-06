import { describe, expect, it } from 'vitest';
import { applyEffectiveRates, effectiveRateCents, type DatedWageRate } from './wageRates';

const rates: DatedWageRate[] = [
  { role: 'normal', rateCentsPerHour: 1111, effectiveFrom: '2026-01-01', effectiveTo: '2026-09-01' },
  { role: 'normal', rateCentsPerHour: 1234, effectiveFrom: '2026-09-01', effectiveTo: null },
  { role: 'supervisor', rateCentsPerHour: 2222, effectiveFrom: '2026-01-01', effectiveTo: null },
];

describe('effectiveRateCents', () => {
  it('uses the rate in effect on the work date for the role', () => {
    expect(effectiveRateCents(rates, 'normal', '2026-08-31')).toBe(1111);
    expect(effectiveRateCents(rates, 'supervisor', '2026-08-31')).toBe(2222);
  });

  it('treats effectiveFrom as inclusive and effectiveTo as exclusive', () => {
    expect(effectiveRateCents(rates, 'normal', '2026-09-01')).toBe(1234);
    expect(effectiveRateCents(rates, 'normal', '2026-01-01')).toBe(1111);
  });

  it('keeps an open-ended rate in effect on later dates', () => {
    expect(effectiveRateCents(rates, 'normal', '2027-03-15')).toBe(1234);
  });

  it('returns undefined before the first rate or when the role has none', () => {
    expect(effectiveRateCents(rates, 'normal', '2025-12-31')).toBeUndefined();
    expect(effectiveRateCents(rates.slice(0, 2), 'supervisor', '2026-08-31')).toBeUndefined();
    expect(effectiveRateCents([], 'normal', '2026-08-31')).toBeUndefined();
  });

  it('picks the latest effectiveFrom regardless of list order', () => {
    const unordered: DatedWageRate[] = [
      { role: 'normal', rateCentsPerHour: 1234, effectiveFrom: '2026-09-01', effectiveTo: null },
      { role: 'normal', rateCentsPerHour: 1111, effectiveFrom: '2026-01-01', effectiveTo: null },
    ];
    expect(effectiveRateCents(unordered, 'normal', '2026-10-01')).toBe(1234);
  });
});

describe('applyEffectiveRates', () => {
  const segments = [
    { startMinute: 1020, endMinute: 1140, role: 'normal' as const },
    { startMinute: 1140, endMinute: 1260, role: 'supervisor' as const },
  ];

  it('attaches each segment its role rate for the work date', () => {
    expect(applyEffectiveRates(segments, rates, '2026-09-01')).toEqual([
      { startMinute: 1020, endMinute: 1140, role: 'normal', rateCentsPerHour: 1234 },
      { startMinute: 1140, endMinute: 1260, role: 'supervisor', rateCentsPerHour: 2222 },
    ]);
  });

  it('returns undefined when any segment has no rate in effect', () => {
    expect(applyEffectiveRates(segments, rates.slice(0, 2), '2026-09-01')).toBeUndefined();
  });
});
