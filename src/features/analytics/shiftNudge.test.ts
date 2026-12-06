import { describe, expect, it } from 'vitest';
import type { PlannedShift } from '../../db/schedule';
import { NUDGE_AFTER_DAYS, needsLastLoggedShift, shiftNudge } from './shiftNudge';

function planned(overrides: Partial<PlannedShift> = {}): PlannedShift {
  return {
    id: '00000000-0000-0000-0000-000000000600',
    workDate: '2026-08-06',
    startMinute: 990,
    endMinute: 1380,
    startsAt: '2026-08-06T22:30:00.000Z',
    endsAt: '2026-08-07T05:00:00.000Z',
    hasLoggedShift: false,
    ...overrides,
  };
}

const today = '2026-08-08';

describe('shiftNudge', () => {
  it('waits for the schedule, and for the last logged shift before noting a gap', () => {
    expect(shiftNudge({ planned: undefined, lastLoggedWorkDate: '2026-08-01', today })).toBeUndefined();
    expect(shiftNudge({ planned: [], lastLoggedWorkDate: undefined, today })).toBeUndefined();
  });

  it('names unlogged planned shifts without waiting for the last logged shift', () => {
    expect(shiftNudge({ planned: [planned()], lastLoggedWorkDate: undefined, today })).toEqual({ kind: 'planned', shifts: [planned()] });
  });

  it('lists past planned shifts that are not logged, oldest first', () => {
    const later = planned({ id: '00000000-0000-0000-0000-000000000602', workDate: '2026-08-07', startsAt: '2026-08-07T22:30:00.000Z' });
    const earlier = planned({ id: '00000000-0000-0000-0000-000000000601' });
    const logged = planned({ id: '00000000-0000-0000-0000-000000000603', workDate: '2026-08-05', startsAt: '2026-08-05T22:30:00.000Z', hasLoggedShift: true });
    const tonight = planned({ id: '00000000-0000-0000-0000-000000000604', workDate: today, startsAt: '2026-08-08T22:30:00.000Z' });

    expect(shiftNudge({ planned: [later, logged, tonight, earlier], lastLoggedWorkDate: '2026-08-05', today })).toEqual({
      kind: 'planned',
      shifts: [earlier, later],
    });
  });

  it('says nothing when every past planned shift is logged, however long ago the last shift was', () => {
    expect(shiftNudge({ planned: [planned({ hasLoggedShift: true })], lastLoggedWorkDate: null, today })).toBeUndefined();
  });

  it('notes a gap without a schedule once the last shift is old enough', () => {
    expect(NUDGE_AFTER_DAYS).toBe(3);
    expect(shiftNudge({ planned: [], lastLoggedWorkDate: '2026-08-05', today })).toEqual({ kind: 'since', lastWorkDate: '2026-08-05', days: 3 });
    expect(shiftNudge({ planned: [], lastLoggedWorkDate: '2026-08-06', today })).toBeUndefined();
    expect(shiftNudge({ planned: [], lastLoggedWorkDate: today, today })).toBeUndefined();
  });

  it('counts calendar days across a month boundary', () => {
    expect(shiftNudge({ planned: [], lastLoggedWorkDate: '2026-07-30', today: '2026-08-02' })).toEqual({ kind: 'since', lastWorkDate: '2026-07-30', days: 3 });
  });

  it('notes when nothing was logged in the lookback window', () => {
    expect(shiftNudge({ planned: [], lastLoggedWorkDate: null, today })).toEqual({ kind: 'none-recently' });
  });

  it('ignores future planned shifts when deciding whether a schedule covers past days', () => {
    const upcoming = planned({ workDate: '2026-08-10', startsAt: '2026-08-10T22:30:00.000Z' });
    expect(shiftNudge({ planned: [upcoming], lastLoggedWorkDate: '2026-08-01', today })).toEqual({ kind: 'since', lastWorkDate: '2026-08-01', days: 7 });
  });
});

describe('needsLastLoggedShift', () => {
  it('asks for the last logged shift only once the schedule has loaded with no past planned shifts', () => {
    const upcoming = planned({ workDate: '2026-08-10', startsAt: '2026-08-10T22:30:00.000Z' });
    const tonight = planned({ workDate: today, startsAt: '2026-08-08T22:30:00.000Z' });

    expect(needsLastLoggedShift(undefined, today)).toBe(false);
    expect(needsLastLoggedShift([], today)).toBe(true);
    expect(needsLastLoggedShift([upcoming, tonight], today)).toBe(true);
    expect(needsLastLoggedShift([upcoming, planned()], today)).toBe(false);
    expect(needsLastLoggedShift([planned({ hasLoggedShift: true })], today)).toBe(false);
  });
});
