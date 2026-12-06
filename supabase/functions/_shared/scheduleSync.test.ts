// @vitest-environment node
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import utcOwnShifts from './fixtures/utc-own-shifts.ics?raw';
import departmentOverlap from './fixtures/department-overlap.ics?raw';
import loginPage from './fixtures/login-page.html?raw';
import type { ParsedEvent } from './ical.ts';
import {
  MAX_SYNC_EVENTS,
  ScheduleSyncError,
  buildSyncEvents,
  fetchFeed,
  hashEventUids,
  importUidHmacKey,
  isAllowedFeedUrl,
  parseFeed,
} from './scheduleSync.ts';

const NOW = new Date('2026-10-20T12:00:00.000Z');
const FEED = 'https://synthetic.7shifts.com/ical/test-only-token';

function event(overrides: Partial<ParsedEvent> = {}): ParsedEvent {
  return {
    uid: 'uid-1',
    startsAt: '2026-10-23T22:30:00.000Z',
    endsAt: '2026-10-24T06:00:00.000Z',
    cancelled: false,
    sequence: 0,
    ...overrides,
  };
}

const FIXTURES: Record<string, string> = {
  'utc-own-shifts.ics': utcOwnShifts,
  'department-overlap.ics': departmentOverlap,
  'login-page.html': loginPage,
};

function fixture(name: string): string {
  return FIXTURES[name];
}

async function codeOf(promise: Promise<unknown> | (() => unknown)): Promise<string | undefined> {
  try {
    await (typeof promise === 'function' ? promise() : promise);
  } catch (error) {
    return error instanceof ScheduleSyncError ? error.code : 'unexpected';
  }
  return undefined;
}

describe('buildSyncEvents', () => {
  it('maps the synthetic own-shifts feed into the sync payload', () => {
    expect(buildSyncEvents(parseFeed(fixture('utc-own-shifts.ics')).events, NOW)).toEqual([
      {
        uid: 'synthetic-shift-0001@fixture.test',
        startsAt: '2026-10-23T22:30:00.000Z',
        endsAt: '2026-10-24T06:00:00.000Z',
        cancelled: false,
      },
      {
        uid: 'synthetic-shift-0002@fixture.test',
        startsAt: '2026-10-25T00:00:00.000Z',
        endsAt: '2026-10-25T08:00:00.000Z',
        cancelled: false,
      },
      {
        uid: 'synthetic-shift-0003@fixture.test',
        startsAt: '2026-10-27T23:00:00.000Z',
        endsAt: '2026-10-28T05:00:00.000Z',
        cancelled: true,
      },
    ]);
  });

  it('refuses a feed whose shifts overlap, which means it holds coworkers too', async () => {
    expect(await codeOf(() => buildSyncEvents(parseFeed(fixture('department-overlap.ics')).events, NOW))).toBe('overlapping_events');
  });

  it('treats two events at the same start without an end as overlapping', async () => {
    expect(await codeOf(() => buildSyncEvents([
      event({ uid: 'a', endsAt: null }),
      event({ uid: 'b', endsAt: null }),
    ], NOW))).toBe('overlapping_events');
  });

  it('allows back-to-back shifts and overlaps with cancelled events', () => {
    expect(buildSyncEvents([
      event({ uid: 'a', startsAt: '2026-10-23T16:00:00.000Z', endsAt: '2026-10-23T22:00:00.000Z' }),
      event({ uid: 'b', startsAt: '2026-10-23T22:00:00.000Z', endsAt: '2026-10-24T04:00:00.000Z' }),
      event({ uid: 'c', startsAt: '2026-10-23T23:00:00.000Z', endsAt: '2026-10-24T04:00:00.000Z', cancelled: true }),
    ], NOW).map((item) => item.uid)).toEqual(['a', 'b', 'c']);
  });

  it('keeps only events from 35 days back to 120 days ahead', () => {
    expect(buildSyncEvents([
      event({ uid: 'too-old', startsAt: '2026-09-14T12:00:00.000Z', endsAt: null }),
      event({ uid: 'oldest-kept', startsAt: '2026-09-15T12:00:00.000Z', endsAt: null }),
      event({ uid: 'latest-kept', startsAt: '2027-02-17T12:00:00.000Z', endsAt: null }),
      event({ uid: 'too-far', startsAt: '2027-02-17T12:00:01.000Z', endsAt: null }),
    ], NOW).map((item) => item.uid)).toEqual(['oldest-kept', 'latest-kept']);
  });

  it('caps the number of events', async () => {
    const many = Array.from({ length: MAX_SYNC_EVENTS + 1 }, (_, index) => event({
      uid: `uid-${index}`,
      startsAt: new Date(NOW.getTime() + index * 60_000).toISOString(),
      endsAt: null,
    }));
    expect(await codeOf(() => buildSyncEvents(many, NOW))).toBe('too_many_events');
  });
});

describe('parseFeed budget', () => {
  const text = fixture('utc-own-shifts.ics');

  it('reports a parse that runs past its deadline as fetch_failed, not as a bad feed', async () => {
    expect(await codeOf(() => parseFeed(text, { deadlineMs: 15_000, now: () => 15_000 }))).toBe('fetch_failed');
    expect(parseFeed(text, { deadlineMs: 15_000, now: () => 14_999 }).events.length).toBeGreaterThan(0);
    expect(parseFeed(text).events.length).toBeGreaterThan(0);
  });

  it('reports feeds over the raw budgets as not_icalendar', async () => {
    const duplicates = ['BEGIN:VCALENDAR', ...Array.from({ length: 2_001 }, () => [
      'BEGIN:VEVENT', 'UID:synthetic-same', 'DTSTART:19900101T000000Z', 'END:VEVENT',
    ]).flat(), 'END:VCALENDAR'].join('\n');
    expect(await codeOf(() => parseFeed(duplicates))).toBe('not_icalendar');
    expect(await codeOf(() => parseFeed(`BEGIN:VCALENDAR${'\n'.repeat(50_001)}END:VCALENDAR`))).toBe('not_icalendar');
  });
});

describe('isAllowedFeedUrl', () => {
  it.each([
    [FEED, true],
    ['https://7shifts.com/ical/x', true],
    ['https://synthetic.7shifts.com:443/ical/x', true],
    ['http://synthetic.7shifts.com/ical/x', false],
    ['https://synthetic.7shifts.com.attacker.example/ical/x', false],
    ['https://attacker.example/7shifts.com', false],
    ['https://user:pass@synthetic.7shifts.com/ical/x', false],
    ['https://synthetic.7shifts.com:8443/ical/x', false],
    ['https://not7shifts.com/ical/x', false],
  ])('%s → %s', (url, allowed) => {
    expect(isAllowedFeedUrl(new URL(url))).toBe(allowed);
  });
});

describe('fetchFeed', () => {
  it('fetches over https with manual redirects and a timeout', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('BEGIN:VCALENDAR\nEND:VCALENDAR\n'));
    await expect(fetchFeed(FEED.replace('https://', 'webcal://'), fetchImpl)).resolves.toContain('VCALENDAR');
    expect(fetchImpl).toHaveBeenCalledWith(FEED, expect.objectContaining({ redirect: 'manual', signal: expect.any(AbortSignal) }));
  });

  it('follows a redirect that stays on a 7shifts host', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/ical/moved' } }))
      .mockResolvedValueOnce(new Response('BEGIN:VCALENDAR\nEND:VCALENDAR\n'));
    await expect(fetchFeed(FEED, fetchImpl)).resolves.toContain('VCALENDAR');
    expect(fetchImpl.mock.calls[1][0]).toBe('https://synthetic.7shifts.com/ical/moved');
  });

  it('refuses a redirect off 7shifts', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } }));
    expect(await codeOf(fetchFeed(FEED, fetchImpl))).toBe('redirect_rejected');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses an endless redirect loop', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 302, headers: { location: FEED } }));
    expect(await codeOf(fetchFeed(FEED, fetchImpl))).toBe('redirect_rejected');
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('never fetches a link that is not on 7shifts', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    expect(await codeOf(fetchFeed('https://attacker.example/feed.ics', fetchImpl))).toBe('fetch_failed');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reports a Cloudflare challenge as blocked rather than as a bad link', async () => {
    const challenge = new Response('<title>Just a moment...</title>', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
    expect(await codeOf(fetchFeed(FEED, vi.fn<typeof fetch>().mockResolvedValue(challenge)))).toBe('fetch_blocked');
    const plainForbidden = new Response('forbidden', { status: 403 });
    expect(await codeOf(fetchFeed(FEED, vi.fn<typeof fetch>().mockResolvedValue(plainForbidden)))).toBe('http_error');
  });

  it('reports HTTP errors and network failures by code only', async () => {
    expect(await codeOf(fetchFeed(FEED, vi.fn<typeof fetch>().mockResolvedValue(new Response('gone', { status: 404 }))))).toBe('http_error');
    const networkError = vi.fn<typeof fetch>().mockRejectedValue(new TypeError(`could not reach ${FEED}`));
    const error = await fetchFeed(FEED, networkError).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ScheduleSyncError);
    expect(String((error as Error).message)).not.toContain('test-only-token');
  });

  it('stops reading a feed larger than the cap', async () => {
    const declared = vi.fn<typeof fetch>().mockResolvedValue(new Response('x', { headers: { 'content-length': '5000' } }));
    expect(await codeOf(fetchFeed(FEED, declared, { maxBytes: 100 }))).toBe('too_large');
    const streamed = vi.fn<typeof fetch>().mockResolvedValue(new Response('y'.repeat(500)));
    expect(await codeOf(fetchFeed(FEED, streamed, { maxBytes: 100 }))).toBe('too_large');
  });
});

describe('fetchFeed deadline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Answers after delayMs, or rejects as soon as the request is aborted, like fetch. */
  function delayed(delayMs: number, respond: () => Response): typeof fetch {
    return (_input, init) => new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(respond()), delayMs);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new DOMException('aborted', 'AbortError'));
      });
    });
  }

  const redirect = () => new Response(null, { status: 302, headers: { location: FEED } });
  const calendar = () => new Response('BEGIN:VCALENDAR\nEND:VCALENDAR\n');

  it('applies one 15 s deadline across delayed redirects, not 15 s per hop', async () => {
    vi.useFakeTimers();
    // Each hop takes 6 s: under any per-hop timeout, but 24 s in total.
    const responses = [redirect, redirect, redirect, calendar];
    let hop = 0;
    const fetchImpl = vi.fn<typeof fetch>((input, init) => delayed(6_000, responses[hop++])(input, init));
    const outcome = codeOf(fetchFeed(FEED, fetchImpl));
    await vi.advanceTimersByTimeAsync(14_999);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const signal = fetchImpl.mock.calls[2][1]?.signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(await outcome).toBe('fetch_failed');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still follows delayed redirects that finish inside the deadline', async () => {
    vi.useFakeTimers();
    const responses = [redirect, redirect, redirect, calendar];
    let hop = 0;
    const fetchImpl = vi.fn<typeof fetch>((input, init) => delayed(3_000, responses[hop++])(input, init));
    const text = fetchFeed(FEED, fetchImpl);
    await vi.advanceTimersByTimeAsync(12_000);
    await expect(text).resolves.toContain('VCALENDAR');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts a stalled body against the same deadline, even when fetch ignores the signal', async () => {
    vi.useFakeTimers();
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('BEGIN:VCALENDAR\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(stalled));
    const outcome = codeOf(fetchFeed(FEED, fetchImpl));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await outcome).toBe('fetch_failed');
    expect(cancelled).toBe(true);
  });

  it('stops at once when the caller\'s signal fires', async () => {
    vi.useFakeTimers();
    const batch = new AbortController();
    const fetchImpl = vi.fn<typeof fetch>(delayed(10_000, calendar));
    const outcome = codeOf(fetchFeed(FEED, fetchImpl, { signal: batch.signal }));
    await vi.advanceTimersByTimeAsync(1_000);
    batch.abort();
    expect(await outcome).toBe('fetch_failed');
    expect(vi.getTimerCount()).toBe(0);

    const neverCalled = vi.fn<typeof fetch>();
    expect(await codeOf(fetchFeed(FEED, neverCalled, { signal: batch.signal }))).toBe('fetch_failed');
    expect(neverCalled).not.toHaveBeenCalled();
  });
});

describe('hashEventUids', () => {
  const SOURCE_ID = '00000000-0000-0000-0000-000000000501';
  const TOKEN = 'synthetic-sync-token-0123456789abcdef';
  const UID_KEY = 'synthetic-uid-hmac-key-0123456789abcdef';
  const syncEvent = { uid: FEED, startsAt: '2026-10-23T22:30:00.000Z', endsAt: null, cancelled: false };

  function expected(key: string | Buffer, sourceId: string, uid: string): string {
    return createHmac('sha256', key).update(`${sourceId}\0${uid}`).digest('hex');
  }

  it('replaces a UID that is the feed link with a 64-character keyed HMAC', async () => {
    const key = await importUidHmacKey({ uidKey: UID_KEY, syncToken: TOKEN });
    const [hashed] = await hashEventUids([syncEvent], SOURCE_ID, key);
    expect(hashed.uid).toMatch(/^[0-9a-f]{64}$/);
    expect(hashed.uid).toBe(expected(UID_KEY, SOURCE_ID, FEED));
    expect(JSON.stringify(hashed)).not.toContain('test-only-token');
    expect(hashed).toEqual({ ...syncEvent, uid: hashed.uid });
  });

  it('derives the key from the sync token when no dedicated key is set', async () => {
    const key = await importUidHmacKey({ syncToken: TOKEN });
    const derived = createHmac('sha256', TOKEN).update('tipledger:planned_shift_uid:v1').digest();
    const [hashed] = await hashEventUids([syncEvent], SOURCE_ID, key);
    expect(hashed.uid).toBe(expected(derived, SOURCE_ID, FEED));
    expect(hashed.uid).not.toBe(expected(TOKEN, SOURCE_ID, FEED));
  });

  it('is stable per source and UID, and differs across sources, UIDs and keys', async () => {
    const key = await importUidHmacKey({ syncToken: TOKEN });
    const other = await importUidHmacKey({ uidKey: UID_KEY, syncToken: TOKEN });
    const uidOf = async (uid: string, sourceId: string, hmacKey: CryptoKey) => (
      (await hashEventUids([{ ...syncEvent, uid }], sourceId, hmacKey))[0].uid
    );
    const base = await uidOf('synthetic-shift-0001@fixture.test', SOURCE_ID, key);
    expect(await uidOf('synthetic-shift-0001@fixture.test', SOURCE_ID.toUpperCase(), key)).toBe(base);
    expect(await uidOf('synthetic-shift-0002@fixture.test', SOURCE_ID, key)).not.toBe(base);
    expect(await uidOf('synthetic-shift-0001@fixture.test', '00000000-0000-0000-0000-000000000502', key)).not.toBe(base);
    expect(await uidOf('synthetic-shift-0001@fixture.test', SOURCE_ID, other)).not.toBe(base);
  });
});

describe('parseFeed', () => {
  it('reports a non-calendar response as not_icalendar', async () => {
    expect(await codeOf(() => parseFeed(fixture('login-page.html')))).toBe('not_icalendar');
  });
});
