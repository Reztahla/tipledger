import { beforeEach, describe, expect, it, vi } from 'vitest';

const supabase = vi.hoisted(() => ({ rpc: vi.fn() }));

vi.mock('./client', () => ({ supabase }));

import {
  ScheduleRepositoryError,
  getScheduleFeedStatus,
  isSevenShiftsFeedLink,
  listPlannedShifts,
  removeScheduleFeed,
  saveScheduleFeed,
} from './schedule';

const householdId = '00000000-0000-0000-0000-000000000100';
const FEED = 'https://synthetic.7shifts.com/ical/test-only-token';
const connected = {
  connected: true,
  urlHint: 'synthetic.7shifts.com · …oken',
  status: 'pending',
  lastAttemptedAt: null,
  lastSyncedAt: null,
  lastErrorCode: null,
  lastEventCount: null,
  updatedAt: '2026-10-16T03:00:00.000Z',
};
const planned = {
  id: '00000000-0000-0000-0000-000000000601',
  workDate: '2026-10-23',
  startMinute: 990,
  endMinute: 1380,
  startsAt: '2026-10-23T22:30:00+00:00',
  endsAt: '2026-10-24T05:00:00+00:00',
  hasLoggedShift: false,
};

describe('schedule repository', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    [FEED, true],
    [FEED.replace('https://', 'webcal://'), true],
    [`  ${FEED}  `, true],
    ['https://calendar.example.com/feed.ics', false],
    ['http://synthetic.7shifts.com/ical/x', false],
    ['https://synthetic.7shifts.com.attacker.example/ical/x', false],
    ['https://user@synthetic.7shifts.com/ical/x', false],
    ['https://synthetic.7shifts.com/', false],
    ['not a link', false],
  ])('checks feed link %s → %s', (value, expected) => {
    expect(isSevenShiftsFeedLink(value)).toBe(expected);
  });

  it('saves the link through set_schedule_feed and returns only the hint', async () => {
    supabase.rpc.mockResolvedValue({ data: connected, error: null });
    await expect(saveScheduleFeed(householdId, ` ${FEED} `)).resolves.toEqual(connected);
    expect(supabase.rpc).toHaveBeenCalledWith('set_schedule_feed', { p_command: { householdId, feedUrl: FEED } });
  });

  it('refuses a non-7shifts link before calling the database', async () => {
    await expect(saveScheduleFeed(householdId, 'https://calendar.example.com/feed.ics')).rejects.toMatchObject({ kind: 'invalid-command' });
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('rejects a status response that contains anything beyond the known fields', async () => {
    supabase.rpc.mockResolvedValue({ data: { ...connected, feedUrl: FEED }, error: null });
    await expect(getScheduleFeedStatus(householdId)).rejects.toBeInstanceOf(ScheduleRepositoryError);
  });

  it('reports a database rejection as rejected', async () => {
    supabase.rpc.mockResolvedValue({ data: null, error: { code: '22023', message: 'invalid' } });
    await expect(saveScheduleFeed(householdId, FEED)).rejects.toMatchObject({ kind: 'rejected' });
  });

  it('removes the link', async () => {
    supabase.rpc.mockResolvedValue({ data: { connected: false }, error: null });
    await expect(removeScheduleFeed(householdId)).resolves.toEqual({ connected: false });
    expect(supabase.rpc).toHaveBeenCalledWith('remove_schedule_feed', { p_household_id: householdId });
  });

  it('lists planned shifts for a date range', async () => {
    supabase.rpc.mockResolvedValue({ data: [planned], error: null });
    await expect(listPlannedShifts(householdId, '2026-10-16', '2026-12-11')).resolves.toEqual([planned]);
    expect(supabase.rpc).toHaveBeenCalledWith('list_planned_shifts', {
      p_household_id: householdId,
      p_from: '2026-10-16',
      p_to: '2026-12-11',
    });
  });

  it('rejects planned shifts with out-of-range minutes', async () => {
    supabase.rpc.mockResolvedValue({ data: [{ ...planned, startMinute: 1440 }], error: null });
    await expect(listPlannedShifts(householdId, '2026-10-16', '2026-12-11')).rejects.toBeInstanceOf(ScheduleRepositoryError);
  });
});
