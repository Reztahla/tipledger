import { describe, expect, it } from 'vitest';
import { shiftFormEditBlocker } from './shiftFormSchema';

describe('shiftFormEditBlocker', () => {
  it('lets the form edit one or two segments, including overnight ones', () => {
    expect(shiftFormEditBlocker([{ startMinute: 990, endMinute: 1380 }])).toBeNull();
    expect(shiftFormEditBlocker([
      { startMinute: 660, endMinute: 840 },
      { startMinute: 1020, endMinute: 60 },
    ])).toBeNull();
  });

  it('blocks more than two segments', () => {
    expect(shiftFormEditBlocker([
      { startMinute: 600, endMinute: 660 },
      { startMinute: 720, endMinute: 780 },
      { startMinute: 840, endMinute: 900 },
    ])).toBe('too-many-segments');
  });

  it('blocks a 00:00–24:00 segment', () => {
    expect(shiftFormEditBlocker([{ startMinute: 0, endMinute: 1440 }])).toBe('full-day-segment');
  });
});
