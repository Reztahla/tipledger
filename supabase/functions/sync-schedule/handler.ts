import {
  FEED_DEADLINE_MS,
  MIN_UID_HMAC_KEY_LENGTH,
  ScheduleSyncError,
  buildSyncEvents,
  fetchFeed,
  hashEventUids,
  hasUncertainFeedDiscard,
  importUidHmacKey,
  parseFeed,
  type SyncErrorCode,
} from '../_shared/scheduleSync.ts';

export type SyncDependencies = {
  getEnv: (name: string) => string | undefined;
  fetch: typeof fetch;
  now: () => Date;
  /** A monotonic clock in milliseconds, for deadlines; performance.now by default. */
  monotonicNow?: () => number;
  log?: (message: string, details: Record<string, unknown>) => void;
};

type SyncTarget = {
  sourceId: string;
  linkVersion: number;
  feedUrl: string | null;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const TOKEN_HEADER = 'x-schedule-sync-token';
const MIN_TOKEN_LENGTH = 32;
/** Everything one call does must fit inside Cron's 60 s request timeout. */
export const BATCH_DEADLINE_MS = 45_000;
const FAILURE_RECORD_TIMEOUT_MS = 5_000;
// A target starts only when the batch can still give it its whole 15 s fetch
// window, plus this allowance for marking the attempt first.
export const MARK_HEADROOM_MS = 2_000;

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function constantTimeEqual(left: string, right: string): boolean {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  let difference = a.length ^ b.length;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
}

function parseTargets(value: unknown): SyncTarget[] {
  if (!Array.isArray(value)) {
    throw new Error('invalid sync targets');
  }
  return value.map((item) => {
    if (
      typeof item !== 'object' || item === null
      || typeof item.sourceId !== 'string' || !UUID_PATTERN.test(item.sourceId)
      || !Number.isSafeInteger(item.linkVersion) || item.linkVersion < 1
      || (item.feedUrl !== null && typeof item.feedUrl !== 'string')
    ) {
      throw new Error('invalid sync target');
    }
    return { sourceId: item.sourceId, linkVersion: item.linkVersion, feedUrl: item.feedUrl };
  });
}

/**
 * The sync-schedule Edge Function. Supabase Cron calls it with a shared token;
 * it reads each household's feed link from Vault through a service-role RPC,
 * longest-waiting source first, marks each attempt before fetching, parses
 * the feed, and hands the events to apply_schedule_sync.
 * Responses and logs carry counts and error codes only.
 */
export function createSyncHandler(deps: SyncDependencies): (request: Request) => Promise<Response> {
  const log = deps.log ?? ((message, details) => console.log(message, JSON.stringify(details)));

  return async (request) => {
    if (request.method !== 'POST') {
      return json(405, { error: 'method_not_allowed' });
    }

    const token = deps.getEnv('SCHEDULE_SYNC_TOKEN');
    const supabaseUrl = deps.getEnv('SUPABASE_URL');
    const serviceKey = deps.getEnv('SUPABASE_SERVICE_ROLE_KEY');
    const uidKey = deps.getEnv('SCHEDULE_SYNC_UID_HMAC_KEY');
    if (
      !token || token.length < MIN_TOKEN_LENGTH || !supabaseUrl || !serviceKey
      || (uidKey !== undefined && uidKey.length < MIN_UID_HMAC_KEY_LENGTH)
    ) {
      return json(503, { error: 'not_configured' });
    }
    if (!constantTimeEqual(request.headers.get(TOKEN_HEADER) ?? '', token)) {
      return json(401, { error: 'unauthorized' });
    }

    const batch = new AbortController();
    const batchTimer = setTimeout(() => batch.abort(), BATCH_DEADLINE_MS);
    const monotonicNow = deps.monotonicNow ?? (() => performance.now());
    const batchDeadlineMs = monotonicNow() + BATCH_DEADLINE_MS;

    async function rpc(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
      const cut = new Promise<never>((_, reject) => {
        const fail = () => reject(new Error(`rpc ${name} timed out`));
        if (signal.aborted) {
          fail();
        } else {
          signal.addEventListener('abort', fail, { once: true });
        }
      });
      cut.catch(() => undefined);
      const response = await Promise.race([deps.fetch(`${supabaseUrl}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: {
          apikey: serviceKey as string,
          Authorization: `Bearer ${serviceKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(args),
        signal,
      }), cut]);
      if (!response.ok) {
        throw new Error(`rpc ${name} failed with ${response.status}`);
      }
      const text = await Promise.race([response.text(), cut]);
      return text ? JSON.parse(text) : null;
    }

    try {
      return await run();
    } finally {
      clearTimeout(batchTimer);
    }

    async function run(): Promise<Response> {
      let targets: SyncTarget[];
      let uidHmacKey: CryptoKey;
      try {
        targets = parseTargets(await rpc('list_schedule_sync_targets', {}, batch.signal));
        uidHmacKey = await importUidHmacKey({ uidKey, syncToken: token as string });
      } catch {
        log('schedule sync could not list targets', {});
        return json(502, { error: 'targets_unavailable' });
      }

      let synced = 0;
      let stale = 0;
      let skipped = 0;
      const failures: SyncErrorCode[] = [];
      let deferred = false;
      for (const target of targets) {
        // A target that started with less than a full window would be cut off,
        // marked and sent to the back, and could be cut off the same way on
        // every run. It and everything after it are left unmarked instead, so
        // they go first on the next run with a full window.
        deferred ||= batch.signal.aborted
          || batchDeadlineMs - monotonicNow() < FEED_DEADLINE_MS + MARK_HEADROOM_MS;
        if (deferred) {
          skipped += 1;
          continue;
        }
        // Claim a monotonic attempt generation before the fetch so a crash
        // rotates this source to the back and an older concurrent run cannot
        // overwrite a newer run's result.
        let attemptGeneration: number;
        try {
          const claimed = await rpc('mark_schedule_sync_attempted', {
            p_source_id: target.sourceId,
            p_link_version: target.linkVersion,
          }, batch.signal);
          // The link was replaced or removed after the targets were listed.
          if (claimed === null) {
            stale += 1;
            log('schedule sync skipped a replaced link', {});
            continue;
          }
          if (typeof claimed !== 'number' || !Number.isSafeInteger(claimed) || claimed < 1) {
            throw new Error('invalid attempt generation');
          }
          attemptGeneration = claimed;
        } catch {
          if (batch.signal.aborted) {
            skipped += 1;
            continue;
          }
          // Without an attempt generation the result RPCs will reject writes,
          // so skip fetching and leave this source for the next run.
          skipped += 1;
          log('schedule sync could not mark an attempt', {});
          continue;
        }
        const attemptedAt = deps.now();
        let code: SyncErrorCode | undefined;
        try {
          if (!target.feedUrl) {
            throw new ScheduleSyncError('feed_link_missing');
          }
          // Parsing is synchronous, so timers can't cut it off: it gets what is
          // left of this target's 15 s and of the batch's 45 s, and checks itself.
          const deadlineMs = Math.min(monotonicNow() + FEED_DEADLINE_MS, batchDeadlineMs);
          const text = await fetchFeed(target.feedUrl, deps.fetch, { signal: batch.signal });
          const parsed = parseFeed(text, { deadlineMs, now: monotonicNow });
          if (hasUncertainFeedDiscard(parsed)) {
            throw new ScheduleSyncError('not_icalendar');
          }
          const events = await hashEventUids(buildSyncEvents(parsed.events, attemptedAt), target.sourceId, uidHmacKey);
          let result: unknown;
          try {
            result = await rpc('apply_schedule_sync', {
              p_source_id: target.sourceId,
              p_link_version: target.linkVersion,
              p_attempt_generation: attemptGeneration,
              p_fetched_at: attemptedAt.toISOString(),
              p_events: events,
            }, batch.signal);
          } catch {
            throw new ScheduleSyncError('apply_failed');
          }
          // Either the link changed or a newer attempt claimed this source while
          // this sync ran; nothing was written.
          if (typeof result === 'object' && result !== null && (result as { stale?: unknown }).stale === true) {
            stale += 1;
            log('schedule sync skipped a stale attempt', {});
            continue;
          }
          synced += 1;
          log('schedule sync applied', { events: events.length, warnings: parsed.warnings });
        } catch (error) {
          code = error instanceof ScheduleSyncError ? error.code : 'fetch_failed';
        }

        if (code) {
          let recorded: unknown = true;
          try {
            recorded = await rpc('record_schedule_sync_failure', {
              p_source_id: target.sourceId,
              p_link_version: target.linkVersion,
              p_attempt_generation: attemptGeneration,
              p_error_code: code,
              p_attempted_at: attemptedAt.toISOString(),
            }, AbortSignal.timeout(FAILURE_RECORD_TIMEOUT_MS));
          } catch {
            log('schedule sync could not record a failure', { code });
          }
          if (recorded === false) {
            stale += 1;
            log('schedule sync skipped a stale failure', { code });
          } else {
            failures.push(code);
            log('schedule sync failed', { code });
          }
        }
      }

      if (skipped > 0) {
        log('schedule sync left targets for the next run', { skipped });
      }
      return json(200, { sources: targets.length, synced, stale, skipped, failed: failures.length, failures });
    }
  };
}
