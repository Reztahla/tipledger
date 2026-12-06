// @vitest-environment node
import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import utcOwnShifts from '../_shared/fixtures/utc-own-shifts.ics?raw';
import departmentOverlap from '../_shared/fixtures/department-overlap.ics?raw';
import loginPage from '../_shared/fixtures/login-page.html?raw';
import { BATCH_DEADLINE_MS, MARK_HEADROOM_MS, TOKEN_HEADER, createSyncHandler } from './handler.ts';

const TOKEN = 'synthetic-sync-token-0123456789abcdef';
const SUPABASE_URL = 'http://127.0.0.1:54321';
const SOURCE_ID = '00000000-0000-0000-0000-000000000501';
const SECOND_SOURCE_ID = '00000000-0000-0000-0000-000000000502';
const FEED = 'https://synthetic.7shifts.com/ical/test-only-token';
const SECOND_FEED = 'https://synthetic.7shifts.com/ical/second-test-only-token';
const NOW = new Date('2026-10-20T12:00:00.000Z');

const FIXTURES: Record<string, string> = {
  'utc-own-shifts.ics': utcOwnShifts,
  'department-overlap.ics': departmentOverlap,
  'login-page.html': loginPage,
};

function fixture(name: string): string {
  return FIXTURES[name];
}

type RpcCall = { name: string; body: Record<string, unknown> };

function setup(options: {
  env?: Record<string, string | undefined>;
  targets?: unknown | (() => unknown);
  mark?: (body: Record<string, unknown>) => Response;
  failureStatus?: number;
  failureResult?: unknown;
  feed?: (url: string, init?: RequestInit) => Response | Promise<Response>;
  monotonicNow?: () => number;
  applyStatus?: number;
  applyResult?: Record<string, unknown>;
} = {}) {
  // rpcCalls holds the listing and result calls; the attempt marks sent before
  // each fetch are in markCalls, and order interleaves marks with feed fetches.
  const rpcCalls: RpcCall[] = [];
  const markCalls: RpcCall[] = [];
  const order: string[] = [];
  const feedCalls: string[] = [];
  const logs: string[] = [];
  const generations = new Map<string, number>();
  const env: Record<string, string | undefined> = {
    SCHEDULE_SYNC_TOKEN: TOKEN,
    SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-key',
    ...options.env,
  };
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.startsWith(`${SUPABASE_URL}/rest/v1/rpc/`)) {
      const name = url.slice(`${SUPABASE_URL}/rest/v1/rpc/`.length);
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      if (name === 'mark_schedule_sync_attempted') {
        markCalls.push({ name, body });
        order.push(`mark ${String(body.p_source_id)}`);
        if (options.mark) {
          return options.mark(body);
        }
        const sourceId = String(body.p_source_id);
        const nextGeneration = (generations.get(sourceId) ?? 0) + 1;
        generations.set(sourceId, nextGeneration);
        return Response.json(nextGeneration);
      }
      rpcCalls.push({ name, body });
      if (name === 'list_schedule_sync_targets') {
        const targets = typeof options.targets === 'function' ? options.targets() : options.targets;
        return Response.json(targets ?? [{ sourceId: SOURCE_ID, linkVersion: 2, feedUrl: FEED }]);
      }
      if (name === 'record_schedule_sync_failure') {
        if (options.failureStatus) {
          return new Response('', { status: options.failureStatus });
        }
        return Response.json(options.failureResult ?? true);
      }
      if (name === 'apply_schedule_sync') {
        return new Response(
          JSON.stringify(options.applyResult ?? { stale: false, upserted: 3, vanished: 0 }),
          { status: options.applyStatus ?? 200 },
        );
      }
      return new Response('', { status: 204 });
    }
    feedCalls.push(url);
    order.push(`feed ${url}`);
    return options.feed ? options.feed(url, init) : new Response(fixture('utc-own-shifts.ics'));
  });
  const handler = createSyncHandler({
    getEnv: (name) => env[name],
    fetch: fetchImpl,
    now: () => NOW,
    monotonicNow: options.monotonicNow,
    log: (message, details) => logs.push(`${message} ${JSON.stringify(details)}`),
  });
  return { handler, rpcCalls, markCalls, order, feedCalls, logs, fetchImpl };
}

function post(token: string | null = TOKEN): Request {
  return new Request('http://127.0.0.1/functions/v1/sync-schedule', {
    method: 'POST',
    headers: token === null ? {} : { [TOKEN_HEADER]: token },
  });
}

const realSetTimeout = globalThis.setTimeout;

describe('sync-schedule handler', () => {
  it('does nothing until the sync token is configured', async () => {
    const { handler, fetchImpl } = setup({ env: { SCHEDULE_SYNC_TOKEN: undefined } });
    const response = await handler(post());
    expect(response.status).toBe(503);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a short sync token', async () => {
    const { handler } = setup({ env: { SCHEDULE_SYNC_TOKEN: 'short' } });
    expect((await handler(post('short'))).status).toBe(503);
  });

  it('rejects a missing or wrong token and non-POST requests', async () => {
    const { handler, fetchImpl } = setup();
    expect((await handler(post(null))).status).toBe(401);
    expect((await handler(post(`${TOKEN}x`))).status).toBe(401);
    expect((await handler(new Request('http://127.0.0.1/', { method: 'GET' }))).status).toBe(405);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fetches each feed and applies the parsed events with the service role', async () => {
    const { handler, rpcCalls, markCalls, order, feedCalls, fetchImpl } = setup();
    const response = await handler(post());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sources: 1, synced: 1, stale: 0, skipped: 0, failed: 0, failures: [] });
    expect(feedCalls).toEqual([FEED]);
    expect(markCalls.map((call) => call.body)).toEqual([{ p_source_id: SOURCE_ID, p_link_version: 2 }]);
    expect(order).toEqual([`mark ${SOURCE_ID}`, `feed ${FEED}`]);
    const [, markInit] = fetchImpl.mock.calls.find(([input]) => String(input).endsWith('/mark_schedule_sync_attempted')) ?? [];
    expect(markInit?.headers).toMatchObject({ apikey: 'synthetic-service-key', Authorization: 'Bearer synthetic-service-key' });
    expect(rpcCalls.map((call) => call.name)).toEqual(['list_schedule_sync_targets', 'apply_schedule_sync']);
    expect(rpcCalls[1].body).toMatchObject({
      p_source_id: SOURCE_ID,
      p_link_version: 2,
      p_attempt_generation: 1,
      p_fetched_at: NOW.toISOString(),
    });
    expect((rpcCalls[1].body.p_events as unknown[])).toHaveLength(3);
    const [, init] = fetchImpl.mock.calls.find(([input]) => String(input).endsWith('/apply_schedule_sync')) ?? [];
    expect(init?.headers).toMatchObject({ apikey: 'synthetic-service-key', Authorization: 'Bearer synthetic-service-key' });
  });

  it('records a coded failure and keeps the link out of responses and logs', async () => {
    const { handler, rpcCalls, logs } = setup({ feed: () => new Response(fixture('department-overlap.ics')) });
    const response = await handler(post());
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ sources: 1, synced: 0, stale: 0, skipped: 0, failed: 1, failures: ['overlapping_events'] });
    expect(rpcCalls.map((call) => call.name)).toEqual(['list_schedule_sync_targets', 'record_schedule_sync_failure']);
    expect(rpcCalls[1].body).toEqual({
      p_source_id: SOURCE_ID,
      p_link_version: 2,
      p_attempt_generation: 1,
      p_error_code: 'overlapping_events',
      p_attempted_at: NOW.toISOString(),
    });
    expect(body).not.toContain('test-only-token');
    expect(logs.join('\n')).not.toContain('test-only-token');
  });

  it('records feed_link_missing when Vault no longer holds the link', async () => {
    const { handler, rpcCalls, feedCalls } = setup({ targets: [{ sourceId: SOURCE_ID, linkVersion: 1, feedUrl: null }] });
    await handler(post());
    expect(feedCalls).toEqual([]);
    expect(rpcCalls[1].body.p_error_code).toBe('feed_link_missing');
  });

  it('records apply_failed when the database rejects the payload', async () => {
    const { handler, rpcCalls } = setup({ applyStatus: 400 });
    const response = await handler(post());
    expect(await response.json()).toMatchObject({ failed: 1, failures: ['apply_failed'] });
    expect(rpcCalls.at(-1)?.body.p_error_code).toBe('apply_failed');
  });

  it('counts a sync turned away for a replaced link as neither synced nor failed', async () => {
    const { handler, rpcCalls } = setup({ applyResult: { stale: true } });
    expect(await (await handler(post())).json()).toEqual({ sources: 1, synced: 0, stale: 1, skipped: 0, failed: 0, failures: [] });
    expect(rpcCalls.map((call) => call.name)).toEqual(['list_schedule_sync_targets', 'apply_schedule_sync']);
  });

  it('reports a login page as not_icalendar', async () => {
    const { handler } = setup({ feed: () => new Response(fixture('login-page.html'), { status: 200 }) });
    expect(await (await handler(post())).json()).toMatchObject({ failures: ['not_icalendar'] });
  });

  it('keeps the last good schedule when a malformed event or missing UID is discarded', async () => {
    const malformedEvent = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:broken-shift',
      'DTSTART:not-a-timestamp',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\n');
    const missingUid = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'DTSTART:20261023T223000Z',
      'DTEND:20261024T043000Z',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\n');

    for (const feedText of [malformedEvent, missingUid]) {
      const { handler, rpcCalls } = setup({ feed: () => new Response(feedText, { status: 200 }) });
      expect(await (await handler(post())).json()).toEqual({
        sources: 1,
        synced: 0,
        stale: 0,
        skipped: 0,
        failed: 1,
        failures: ['not_icalendar'],
      });
      expect(rpcCalls.map((call) => call.name)).toEqual([
        'list_schedule_sync_targets',
        'record_schedule_sync_failure',
      ]);
      expect(rpcCalls[1].body.p_error_code).toBe('not_icalendar');
    }
  });

  it('still applies a genuinely empty valid calendar and a calendar with benign all-day events', async () => {
    const emptyFeed = 'BEGIN:VCALENDAR\nVERSION:2.0\nEND:VCALENDAR\n';
    const emptyRun = setup({ feed: () => new Response(emptyFeed, { status: 200 }) });
    expect(await (await emptyRun.handler(post())).json()).toEqual({
      sources: 1,
      synced: 1,
      stale: 0,
      skipped: 0,
      failed: 0,
      failures: [],
    });
    expect(emptyRun.rpcCalls.map((call) => call.name)).toEqual([
      'list_schedule_sync_targets',
      'apply_schedule_sync',
    ]);
    expect(emptyRun.rpcCalls[1].body.p_events).toEqual([]);

    const withAllDay = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:holiday-1',
      'DTSTART;VALUE=DATE:20261025',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:shift-1',
      'DTSTART:20261023T223000Z',
      'DTEND:20261024T043000Z',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\n');
    const allDayRun = setup({ feed: () => new Response(withAllDay, { status: 200 }) });
    expect(await (await allDayRun.handler(post())).json()).toMatchObject({ synced: 1, failed: 0 });
    expect(allDayRun.rpcCalls.map((call) => call.name)).toEqual([
      'list_schedule_sync_targets',
      'apply_schedule_sync',
    ]);
  });

  it('continues to later targets after rejecting a pathological time zone', async () => {
    const pathological = [
      'BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:pathological-zone',
      'DTSTART;TZID=/a/b/c/d/e/f/g/h/America/Edmonton:20261023T163000',
      'END:VEVENT', 'END:VCALENDAR',
    ].join('\n');
    const { handler, rpcCalls } = setup({
      targets: [
        { sourceId: SOURCE_ID, linkVersion: 2, feedUrl: FEED },
        { sourceId: SECOND_SOURCE_ID, linkVersion: 1, feedUrl: SECOND_FEED },
      ],
      feed: (url) => new Response(url === FEED ? pathological : fixture('utc-own-shifts.ics')),
    });

    expect(await (await handler(post())).json()).toEqual({
      sources: 2,
      synced: 1,
      stale: 0,
      skipped: 0,
      failed: 1,
      failures: ['not_icalendar'],
    });
    expect(rpcCalls.map((call) => [call.name, call.body.p_source_id])).toEqual([
      ['list_schedule_sync_targets', undefined],
      ['record_schedule_sync_failure', SOURCE_ID],
      ['apply_schedule_sync', SECOND_SOURCE_ID],
    ]);
  });

  it('refuses malformed sync targets', async () => {
    const { handler, feedCalls } = setup({ targets: [{ sourceId: 'not-a-uuid', linkVersion: 1, feedUrl: FEED }] });
    expect((await handler(post())).status).toBe(502);
    expect(feedCalls).toEqual([]);
    const missingVersion = setup({ targets: [{ sourceId: SOURCE_ID, feedUrl: FEED }] });
    expect((await missingVersion.handler(post())).status).toBe(502);
    expect(missingVersion.feedCalls).toEqual([]);
  });

  it('never sends a raw VEVENT UID to the database, even one that is the feed link', async () => {
    const uidIsLink = [
      'BEGIN:VCALENDAR', 'BEGIN:VEVENT', `UID:${FEED}`,
      'DTSTART:20261023T223000Z', 'DTEND:20261024T060000Z',
      'END:VEVENT', 'END:VCALENDAR',
    ].join('\n');
    const { handler, rpcCalls, logs } = setup({ feed: () => new Response(uidIsLink) });
    const response = await handler(post());
    const body = await response.text();
    expect(JSON.parse(body)).toMatchObject({ synced: 1, failed: 0 });

    const derivedKey = createHmac('sha256', TOKEN).update('tipledger:planned_shift_uid:v1').digest();
    const events = rpcCalls[1].body.p_events as { uid: string }[];
    expect(events).toHaveLength(1);
    expect(events[0].uid).toMatch(/^[0-9a-f]{64}$/);
    expect(events[0].uid).toBe(createHmac('sha256', derivedKey).update(`${SOURCE_ID}\0${FEED}`).digest('hex'));
    expect(JSON.stringify(rpcCalls)).not.toContain('test-only-token');
    expect(body).not.toContain('test-only-token');
    expect(logs.join('\n')).not.toContain('test-only-token');
  });

  it('keys UIDs with SCHEDULE_SYNC_UID_HMAC_KEY when it is set, and refuses a short one', async () => {
    const uidKey = 'synthetic-uid-hmac-key-0123456789abcdef';
    const { handler, rpcCalls } = setup({ env: { SCHEDULE_SYNC_UID_HMAC_KEY: uidKey } });
    await handler(post());
    const events = rpcCalls[1].body.p_events as { uid: string }[];
    expect(events.map((event) => event.uid)).toContain(
      createHmac('sha256', uidKey).update(`${SOURCE_ID}\0synthetic-shift-0001@fixture.test`).digest('hex'),
    );
    expect(JSON.stringify(events)).not.toContain('fixture.test');

    const short = setup({ env: { SCHEDULE_SYNC_UID_HMAC_KEY: 'short' } });
    expect((await short.handler(post())).status).toBe(503);
    expect(short.fetchImpl).not.toHaveBeenCalled();
  });

  describe('parse deadline', () => {
    const targets = [
      { sourceId: SOURCE_ID, linkVersion: 2, feedUrl: FEED },
      { sourceId: SECOND_SOURCE_ID, linkVersion: 1, feedUrl: SECOND_FEED },
    ];

    it('fails a target whose parse would run past its 15 s deadline and carries on', async () => {
      // The clock reads 0 until the first feed has been fetched, then 20 s for
      // that feed's parse, then stands still for the second target.
      let clock = 0;
      const { handler, rpcCalls } = setup({
        targets,
        feed: (url) => {
          clock = url === FEED ? 20_000 : clock;
          return new Response(fixture('utc-own-shifts.ics'));
        },
        monotonicNow: () => clock,
      });
      expect(await (await handler(post())).json()).toEqual({
        sources: 2, synced: 1, stale: 0, skipped: 0, failed: 1, failures: ['fetch_failed'],
      });
      expect(rpcCalls.map((call) => [call.name, call.body.p_source_id, call.body.p_error_code])).toEqual([
        ['list_schedule_sync_targets', undefined, undefined],
        ['record_schedule_sync_failure', SOURCE_ID, 'fetch_failed'],
        ['apply_schedule_sync', SECOND_SOURCE_ID, undefined],
      ]);
    });

    it('holds a late target\'s parse to what is left of the 45 s batch deadline', async () => {
      // The second target starts at 28 s with a full window left, but its mark
      // takes until 33 s, so its own 15 s would end at 48 s; its parse at 46 s
      // must still be refused.
      // 0 until the first target is applied, 28 s as the second starts, 33 s
      // once it is marked, 46 s once it is fetched.
      let clock = 0;
      const { handler, rpcCalls } = setup({
        targets,
        mark: (body) => {
          if (body.p_source_id === SECOND_SOURCE_ID) {
            clock = 33_000;
          }
          return Response.json(1);
        },
        feed: (url) => {
          if (url === SECOND_FEED) {
            clock = 46_000;
          }
          return new Response(fixture('utc-own-shifts.ics'));
        },
        monotonicNow: () => {
          if (clock === 0 && rpcCalls.some((call) => call.name === 'apply_schedule_sync')) {
            clock = 28_000;
          }
          return clock;
        },
      });
      expect(await (await handler(post())).json()).toMatchObject({ synced: 1, failed: 1, failures: ['fetch_failed'] });
      expect(rpcCalls.map((call) => [call.name, call.body.p_source_id])).toEqual([
        ['list_schedule_sync_targets', undefined],
        ['apply_schedule_sync', SOURCE_ID],
        ['record_schedule_sync_failure', SECOND_SOURCE_ID],
      ]);
    });

    it('records a feed over the raw event budget as not_icalendar', async () => {
      const hostile = ['BEGIN:VCALENDAR', ...Array.from({ length: 2_001 }, () => [
        'BEGIN:VEVENT', 'UID:synthetic-same', 'DTSTART:19900101T000000Z', 'END:VEVENT',
      ]).flat(), 'END:VCALENDAR'].join('\n');
      const { handler, rpcCalls } = setup({ feed: () => new Response(hostile) });
      expect(await (await handler(post())).json()).toMatchObject({ synced: 0, failed: 1, failures: ['not_icalendar'] });
      expect(rpcCalls.map((call) => call.name)).toEqual(['list_schedule_sync_targets', 'record_schedule_sync_failure']);
    });
  });

  describe('batch deadline', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    function slowFeed(delayMs: number) {
      return (_url: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(new Response(fixture('utc-own-shifts.ics'))), delayMs);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    }

    // Web Crypto and body reads settle off the fake clock, so let them finish between steps.
    // Web Crypto and body reads settle off the fake clock, so wait for them in real time.
    async function until(condition: () => boolean): Promise<void> {
      for (let waited = 0; !condition() && waited < 2_000; waited += 1) {
        await new Promise((resolve) => realSetTimeout(resolve, 1));
      }
      expect(condition()).toBe(true);
    }

    const sourceId = (index: number) => `00000000-0000-0000-0000-0000000006${String(index).padStart(2, '0')}`;

    it('starts no target that cannot get its full 15 s and leaves it for the next run', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      // Five feeds of 12 s each fit their own 15 s deadline but need 60 s together.
      // After three, 9 s of the 45 s are left: too little for a fourth.
      const { handler, rpcCalls, markCalls, feedCalls, logs } = setup({
        targets: Array.from({ length: 5 }, (_, index) => ({
          sourceId: sourceId(index),
          linkVersion: 1,
          feedUrl: `https://synthetic.7shifts.com/ical/test-only-token-${index}`,
        })),
        feed: slowFeed(12_000),
      });
      const response = await runToEnd(handler(post()));

      expect(BATCH_DEADLINE_MS).toBe(45_000);
      expect(MARK_HEADROOM_MS).toBe(2_000);
      expect(await response.json()).toEqual({
        sources: 5, synced: 3, stale: 0, skipped: 2, failed: 0, failures: [],
      });
      // The fourth and fifth were never marked, fetched or failed.
      expect(feedCalls).toHaveLength(3);
      expect(markCalls.map((call) => call.body.p_source_id)).toEqual([sourceId(0), sourceId(1), sourceId(2)]);
      expect(rpcCalls.map((call) => [call.name, call.body.p_source_id])).toEqual([
        ['list_schedule_sync_targets', undefined],
        ['apply_schedule_sync', sourceId(0)],
        ['apply_schedule_sync', sourceId(1)],
        ['apply_schedule_sync', sourceId(2)],
      ]);
      expect(logs.join('\n')).toContain('schedule sync left targets for the next run {"skipped":2}');
      expect(logs.join('\n')).not.toContain('test-only-token');
    });

    it('defers every target behind one that cannot start, even a quick one', async () => {
      // Once the first target is applied the clock reads 29 s, so 16 s are
      // left: less than 15 s plus the mark allowance.
      const { handler, rpcCalls, markCalls, feedCalls } = setup({
        targets: [0, 1, 2].map((index) => ({
          sourceId: sourceId(index),
          linkVersion: 1,
          feedUrl: index === 2 ? null : `https://synthetic.7shifts.com/ical/test-only-token-${index}`,
        })),
        monotonicNow: () => (rpcCalls.some((call) => call.name === 'apply_schedule_sync') ? 29_000 : 0),
      });
      expect(await (await handler(post())).json()).toEqual({
        sources: 3, synced: 1, stale: 0, skipped: 2, failed: 0, failures: [],
      });
      expect(feedCalls).toHaveLength(1);
      expect(markCalls.map((call) => call.body.p_source_id)).toEqual([sourceId(0)]);
    });

    it('starts a target that has exactly 15 s plus the mark allowance left', async () => {
      const { handler, rpcCalls, markCalls } = setup({
        targets: [0, 1].map((index) => ({
          sourceId: sourceId(index),
          linkVersion: 1,
          feedUrl: `https://synthetic.7shifts.com/ical/test-only-token-${index}`,
        })),
        monotonicNow: () => (rpcCalls.some((call) => call.name === 'apply_schedule_sync') ? 28_000 : 0),
      });
      expect(await (await handler(post())).json()).toMatchObject({ synced: 2, skipped: 0 });
      expect(markCalls).toHaveLength(2);
    });

    // A stand-in for the database's rotation: targets are listed by last
    // attempt, never-attempted first, and a mark stamps the attempt.
    function rotation(count: number) {
      const lastAttempt = new Map<string, number>();
      let clock = 0;
      const ids = Array.from({ length: count }, (_, index) => sourceId(index));
      const feedUrl = (index: number) => `https://synthetic.7shifts.com/ical/test-only-token-${index}`;
      return {
        ids,
        feedUrl,
        targets: () => ids
          .map((id, index) => ({ sourceId: id, linkVersion: 1, feedUrl: feedUrl(index), index }))
          .sort((a, b) => (lastAttempt.get(a.sourceId) ?? -1) - (lastAttempt.get(b.sourceId) ?? -1) || a.index - b.index)
          .map(({ sourceId, linkVersion, feedUrl }) => ({ sourceId, linkVersion, feedUrl })),
        mark: (body: Record<string, unknown>) => {
          clock += 1;
          lastAttempt.set(String(body.p_source_id), clock);
          return Response.json(clock);
        },
        listed: (): string[] => ids
          .map((id, index) => ({ id, index }))
          .sort((a, b) => (lastAttempt.get(a.id) ?? -1) - (lastAttempt.get(b.id) ?? -1) || a.index - b.index)
          .map(({ id }) => id),
      };
    }

    async function runToEnd(pending: Promise<Response>): Promise<Response> {
      let response: Response | undefined;
      void pending.then((value) => { response = value; });
      for (let step = 0; !response && step < 200; step += 1) {
        await vi.advanceTimersByTimeAsync(1_000);
        await new Promise((resolve) => realSetTimeout(resolve, 2));
      }
      expect(response).toBeDefined();
      return response as Response;
    }

    it('applies every one of eight 12 s feeds within three runs', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      // Three 12 s feeds fit in a run; a fourth would start with 9 s left, be
      // cut off and rotate to the back, so it must not start at all.
      const queue = rotation(8);
      const { handler, rpcCalls, markCalls, logs } = setup({
        targets: queue.targets,
        mark: queue.mark,
        feed: slowFeed(12_000),
      });
      const applied = () => rpcCalls
        .filter((call) => call.name === 'apply_schedule_sync')
        .map((call) => call.body.p_source_id);

      expect(await (await runToEnd(handler(post()))).json()).toEqual({
        sources: 8, synced: 3, stale: 0, skipped: 5, failed: 0, failures: [],
      });
      expect(applied()).toEqual(queue.ids.slice(0, 3));
      expect(queue.listed()).toEqual([...queue.ids.slice(3), ...queue.ids.slice(0, 3)]);

      expect(await (await runToEnd(handler(post()))).json()).toEqual({
        sources: 8, synced: 3, stale: 0, skipped: 5, failed: 0, failures: [],
      });
      expect(applied()).toEqual(queue.ids.slice(0, 6));

      expect(await (await runToEnd(handler(post()))).json()).toEqual({
        sources: 8, synced: 3, stale: 0, skipped: 5, failed: 0, failures: [],
      });
      // Feeds 4 and 8, the ones a cut-off fourth slot would starve, applied too.
      expect(applied()).toEqual([...queue.ids, queue.ids[0]]);
      expect(new Set(applied())).toEqual(new Set(queue.ids));
      // Nothing was ever marked without then being applied, and nothing failed.
      expect(markCalls.map((call) => call.body.p_source_id)).toEqual(applied());
      expect(rpcCalls.some((call) => call.name === 'record_schedule_sync_failure')).toBe(false);
      expect(logs.join('\n')).not.toContain('schedule sync failed');
    });

    it('reaches every household within bounded runs when the oldest feeds time out', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      // Feeds 0 to 3 never answer and use 15 s each; feeds 4 to 6 answer at once.
      const queue = rotation(7);
      const slow = new Set([0, 1, 2, 3].map(queue.feedUrl));
      const { handler, rpcCalls, markCalls } = setup({
        targets: queue.targets,
        mark: queue.mark,
        feed: (url, init) => (slow.has(url) ? slowFeed(600_000)(url, init) : new Response(fixture('utc-own-shifts.ics'))),
      });
      const applied = () => rpcCalls
        .filter((call) => call.name === 'apply_schedule_sync')
        .map((call) => call.body.p_source_id);

      // Run 1: two hung feeds use 30 s, leaving no full window; five never start.
      expect(await (await runToEnd(handler(post()))).json()).toMatchObject({ sources: 7, synced: 0, skipped: 5, failed: 2 });
      expect(markCalls.map((call) => call.body.p_source_id)).toEqual(queue.ids.slice(0, 2));
      expect(queue.listed()).toEqual([...queue.ids.slice(2), ...queue.ids.slice(0, 2)]);

      // Run 2 starts with the skipped ones: the other two hung feeds, again 30 s.
      expect(await (await runToEnd(handler(post()))).json()).toMatchObject({ synced: 0, skipped: 5, failed: 2 });
      // Run 3 starts with the three healthy feeds, and they all apply.
      expect(await (await runToEnd(handler(post()))).json()).toMatchObject({ synced: 3, failed: 2 });
      expect(applied()).toEqual(queue.ids.slice(4));
      expect(new Set(markCalls.map((call) => call.body.p_source_id))).toEqual(new Set(queue.ids));
    });

    it('rotates a target to the back when the run dies before recording its result', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      // Every feed hangs until it is aborted and no failure can be recorded, so
      // the mark sent before each fetch is the only trace of the attempt.
      const queue = rotation(5);
      const { handler, rpcCalls, markCalls, order } = setup({
        targets: queue.targets,
        mark: queue.mark,
        failureStatus: 500,
        feed: slowFeed(600_000),
      });
      expect(await (await runToEnd(handler(post()))).json()).toMatchObject({ sources: 5, synced: 0, skipped: 3 });
      expect(order.slice(0, 2)).toEqual([`mark ${queue.ids[0]}`, `feed ${queue.feedUrl(0)}`]);
      expect(rpcCalls.some((call) => call.name === 'apply_schedule_sync')).toBe(false);
      // The two that started are behind the three that never did.
      expect(queue.listed()).toEqual([queue.ids[2], queue.ids[3], queue.ids[4], queue.ids[0], queue.ids[1]]);

      markCalls.length = 0;
      await runToEnd(handler(post()));
      expect(markCalls.map((call) => call.body.p_source_id)).toEqual([queue.ids[2], queue.ids[3]]);
    });

    it('does not fetch a link that was replaced after the targets were listed', async () => {
      const { handler, rpcCalls, feedCalls } = setup({ mark: () => Response.json(null) });
      expect(await (await handler(post())).json()).toEqual({ sources: 1, synced: 0, stale: 1, skipped: 0, failed: 0, failures: [] });
      expect(feedCalls).toEqual([]);
      expect(rpcCalls.map((call) => call.name)).toEqual(['list_schedule_sync_targets']);
    });

    it('skips a target without fetching when claiming an attempt generation fails', async () => {
      const { handler, rpcCalls, feedCalls, logs } = setup({ mark: () => new Response('', { status: 500 }) });
      expect(await (await handler(post())).json()).toEqual({ sources: 1, synced: 0, stale: 0, skipped: 1, failed: 0, failures: [] });
      expect(feedCalls).toEqual([]);
      expect(rpcCalls.map((call) => call.name)).toEqual(['list_schedule_sync_targets']);
      expect(logs.join('\n')).toContain('schedule sync could not mark an attempt');
    });

    it('counts a stale failure turned away by a newer attempt as stale rather than failed', async () => {
      const { handler, rpcCalls, logs } = setup({
        feed: () => new Response(fixture('department-overlap.ics')),
        failureResult: false,
      });
      expect(await (await handler(post())).json()).toEqual({ sources: 1, synced: 0, stale: 1, skipped: 0, failed: 0, failures: [] });
      expect(rpcCalls.map((call) => call.name)).toEqual(['list_schedule_sync_targets', 'record_schedule_sync_failure']);
      expect(logs.join('\n')).toContain('schedule sync skipped a stale failure');
    });

    it('prevents an older slow overlapping invocation from overwriting a newer invocation', async () => {
      let currentGeneration = 0;
      let completedGeneration = 0;
      let appliedByGeneration: number | null = null;
      let releaseFirstFeed!: () => void;
      let fetchNumber = 0;

      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url.startsWith(`${SUPABASE_URL}/rest/v1/rpc/`)) {
          const name = url.slice(`${SUPABASE_URL}/rest/v1/rpc/`.length);
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          if (name === 'list_schedule_sync_targets') {
            return Response.json([{ sourceId: SOURCE_ID, linkVersion: 2, feedUrl: FEED }]);
          }
          if (name === 'mark_schedule_sync_attempted') {
            currentGeneration += 1;
            return Response.json(currentGeneration);
          }
          if (name === 'apply_schedule_sync') {
            const generation = Number(body.p_attempt_generation);
            if (generation !== currentGeneration || completedGeneration >= generation) {
              return Response.json({ stale: true });
            }
            completedGeneration = generation;
            appliedByGeneration = generation;
            return Response.json({ stale: false, upserted: 3, vanished: 0 });
          }
          return Response.json(false);
        }
        fetchNumber += 1;
        if (fetchNumber === 1) {
          await new Promise<void>((resolve) => { releaseFirstFeed = resolve; });
        }
        return new Response(fixture('utc-own-shifts.ics'));
      });

      const env: Record<string, string> = {
        SCHEDULE_SYNC_TOKEN: TOKEN,
        SUPABASE_URL,
        SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-key',
      };
      const handler = createSyncHandler({
        getEnv: (name) => env[name],
        fetch: fetchImpl,
        now: () => NOW,
        log: () => undefined,
      });

      const olderRun = handler(post());
      await until(() => fetchNumber === 1);
      const newerResult = await (await handler(post())).json();
      expect(newerResult).toEqual({ sources: 1, synced: 1, stale: 0, skipped: 0, failed: 0, failures: [] });
      expect(appliedByGeneration).toBe(2);

      releaseFirstFeed();
      const olderResult = await (await olderRun).json();
      expect(olderResult).toEqual({ sources: 1, synced: 0, stale: 1, skipped: 0, failed: 0, failures: [] });
      expect(appliedByGeneration).toBe(2);
    });

    it('gives each target its own 15 s deadline inside the batch', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const { handler, rpcCalls, feedCalls } = setup({
        targets: [
          { sourceId: SOURCE_ID, linkVersion: 2, feedUrl: FEED },
          { sourceId: SECOND_SOURCE_ID, linkVersion: 1, feedUrl: SECOND_FEED },
        ],
        feed: (url, init) => (url === FEED ? slowFeed(60_000)(url, init) : new Response(fixture('utc-own-shifts.ics'))),
      });
      const pending = handler(post());
      await until(() => feedCalls.length === 1);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(rpcCalls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await (await pending).json()).toEqual({
        sources: 2, synced: 1, stale: 0, skipped: 0, failed: 1, failures: ['fetch_failed'],
      });
      expect(rpcCalls.map((call) => [call.name, call.body.p_source_id])).toEqual([
        ['list_schedule_sync_targets', undefined],
        ['record_schedule_sync_failure', SOURCE_ID],
        ['apply_schedule_sync', SECOND_SOURCE_ID],
      ]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
