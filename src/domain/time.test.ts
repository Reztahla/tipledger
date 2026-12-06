import { describe, expect, it } from 'vitest';
import { durationMinutes } from './time';

describe('durationMinutes', () => {
  it('calculates the January 10 4:30–11:12 PM shift as 402 minutes', () => {
    expect(durationMinutes(16 * 60 + 30, 23 * 60 + 12)).toBe(402);
  });

  it('treats midnight as the next day when it ends a shift', () => {
    expect(durationMinutes(19 * 60 + 30, 0)).toBe(270);
  });

  it('rejects fractions and values outside the day', () => {
    expect(() => durationMinutes(30.5, 60)).toThrow('Minutes must be integers');
    expect(() => durationMinutes(-1, 60)).toThrow('Minute outside day');
    expect(() => durationMinutes(60, 1441)).toThrow('Minute outside day');
  });
});
