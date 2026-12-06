import { describe, expect, it } from 'vitest';
import { roundDivHalfAwayFromZero } from './money';

describe('roundDivHalfAwayFromZero', () => {
  it('rounds positive and negative half cents away from zero', () => {
    expect(roundDivHalfAwayFromZero(1, 2)).toBe(1);
    expect(roundDivHalfAwayFromZero(-1, 2)).toBe(-1);
  });

  it('rounds values below a half toward zero', () => {
    expect(roundDivHalfAwayFromZero(4, 3)).toBe(1);
    expect(roundDivHalfAwayFromZero(-4, 3)).toBe(-1);
  });

  it('preserves safe results near the integer limit without an overflowing addition', () => {
    expect(roundDivHalfAwayFromZero(Number.MAX_SAFE_INTEGER, 1)).toBe(9007199254740991);
    expect(roundDivHalfAwayFromZero(9007199254740989, 60)).toBe(150119987579016);
  });

  it('rejects unsafe integers and non-positive denominators', () => {
    expect(() => roundDivHalfAwayFromZero(Number.MAX_SAFE_INTEGER + 1, 60)).toThrow(
      'roundDivHalfAwayFromZero requires safe integers and a positive denominator',
    );
    expect(() => roundDivHalfAwayFromZero(1, 0)).toThrow(
      'roundDivHalfAwayFromZero requires safe integers and a positive denominator',
    );
  });
});
