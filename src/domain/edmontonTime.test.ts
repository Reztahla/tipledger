import { describe, expect, it } from 'vitest';
import { ALBERTA_FIXED_FROM_MS, edmontonFormat, edmontonToday } from './edmontonTime';

const clock = edmontonFormat({
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZoneName: 'short',
});

describe('edmontonToday', () => {
  it.each([
    ['2026-02-01T06:30:00Z', '2026-01-31'],
    ['2026-11-01T05:59:59Z', '2026-10-31'],
    ['2026-11-01T07:59:59Z', '2026-11-01'],
    ['2026-11-01T08:00:00Z', '2026-11-01'],
    ['2026-11-02T05:59:59Z', '2026-11-01'],
    ['2026-11-02T06:00:00Z', '2026-11-02'],
  ])('uses the Alberta calendar date at %s', (instant, expected) => {
    expect(edmontonToday(new Date(instant))).toBe(expected);
  });
});

describe('edmontonFormat', () => {
  it('keeps the daylight-time offset through the night clocks used to fall back', () => {
    expect(ALBERTA_FIXED_FROM_MS).toBe(Date.parse('2026-11-01T08:00:00Z'));
    expect(clock.format(new Date('2026-11-01T07:59:00Z'))).toBe('2026-11-01, 01:59 MDT');
    expect(clock.format(new Date('2026-11-01T08:00:00Z'))).toBe('2026-11-01, 02:00 MDT');
    expect(clock.format(new Date('2026-11-01T09:30:00Z'))).toBe('2026-11-01, 03:30 MDT');
  });

  it('stays on UTC−6 through the winter and the following years', () => {
    expect(clock.format(new Date('2026-12-15T06:00:00Z'))).toBe('2026-12-15, 00:00 MDT');
    expect(clock.format(new Date('2027-01-31T05:59:00Z'))).toBe('2027-01-30, 23:59 MDT');
    expect(clock.format(new Date('2027-07-01T12:00:00Z'))).toBe('2027-07-01, 06:00 MDT');
  });

  it('keeps the old rules before the change', () => {
    expect(clock.format(new Date('2025-12-15T12:00:00Z'))).toBe('2025-12-15, 05:00 MST');
    expect(clock.format(new Date('2026-03-01T12:00:00Z'))).toBe('2026-03-01, 05:00 MST');
    expect(clock.format(new Date('2026-07-10T12:00:00Z'))).toBe('2026-07-10, 06:00 MDT');
  });

  it('gives the same parts as format', () => {
    const date = new Date('2026-11-20T18:45:00Z');
    expect(clock.formatToParts(date).map((part) => part.value).join('')).toBe(clock.format(date));
    expect(clock.formatToParts(date).find((part) => part.type === 'hour')?.value).toBe('12');
  });
});
