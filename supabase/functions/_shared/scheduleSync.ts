import { ICalendarError, parseICalendar, type ParseBudget, type ParsedEvent, type ParseResult } from './ical.ts';

export type SyncErrorCode =
  | 'feed_link_missing'
  | 'fetch_failed'
  | 'fetch_blocked'
  | 'http_error'
  | 'redirect_rejected'
  | 'too_large'
  | 'not_icalendar'
  | 'too_many_events'
  | 'overlapping_events'
  | 'apply_failed';

export class ScheduleSyncError extends Error {
  constructor(public readonly code: SyncErrorCode) {
    super(code);
    this.name = 'ScheduleSyncError';
  }
}

export type SyncEvent = {
  uid: string;
  startsAt: string;
  endsAt: string | null;
  cancelled: boolean;
};

const DAY_MS = 24 * 60 * 60 * 1000;
export const SYNC_PAST_DAYS = 35;
export const SYNC_FUTURE_DAYS = 120;
export const MAX_SYNC_EVENTS = 1000;
export const MAX_FEED_BYTES = 2_000_000;
/** One deadline for a whole feed: the first request, every redirect and the body. */
export const FEED_DEADLINE_MS = 15_000;
const MAX_REDIRECTS = 3;
const UID_KEY_DERIVATION_LABEL = 'tipledger:planned_shift_uid:v1';
export const MIN_UID_HMAC_KEY_LENGTH = 32;

/** True only for https URLs on a 7shifts host, with no credentials or custom port. */
export function isAllowedFeedUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return url.protocol === 'https:'
    && (host === '7shifts.com' || host.endsWith('.7shifts.com'))
    && url.username === ''
    && url.password === ''
    && (url.port === '' || url.port === '443');
}

/**
 * Turns parsed feed events into the apply_schedule_sync payload. Only events
 * near the present are kept. Overlapping shifts suggest the feed holds more
 * than one person's schedule (a department calendar), so the whole sync is
 * refused. This is a best-effort sanity check, not a privacy boundary: a feed
 * of coworkers' shifts that don't overlap passes it.
 */
export function buildSyncEvents(events: ParsedEvent[], now: Date): SyncEvent[] {
  const earliest = now.getTime() - SYNC_PAST_DAYS * DAY_MS;
  const latest = now.getTime() + SYNC_FUTURE_DAYS * DAY_MS;
  const inWindow = events
    .filter((event) => {
      const start = Date.parse(event.startsAt);
      return start >= earliest && start <= latest;
    })
    .sort((left, right) => left.startsAt.localeCompare(right.startsAt) || left.uid.localeCompare(right.uid));

  if (inWindow.length > MAX_SYNC_EVENTS) {
    throw new ScheduleSyncError('too_many_events');
  }

  const active = inWindow.filter((event) => !event.cancelled);
  for (let index = 1; index < active.length; index += 1) {
    const previous = active[index - 1];
    const previousEnd = previous.endsAt ? Date.parse(previous.endsAt) : Date.parse(previous.startsAt) + 60_000;
    if (Date.parse(active[index].startsAt) < previousEnd) {
      throw new ScheduleSyncError('overlapping_events');
    }
  }

  return inWindow.map((event) => ({
    uid: event.uid,
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    cancelled: event.cancelled,
  }));
}

async function hmacSha256(key: CryptoKey, message: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
}

function importHmacKey(bytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

/**
 * The key that turns feed UIDs into planned-shift keys. A dedicated secret is
 * used when set; otherwise the key is derived from the sync token, so the
 * token itself never signs UIDs.
 */
export async function importUidHmacKey(secrets: { uidKey?: string; syncToken: string }): Promise<CryptoKey> {
  const encoder = new TextEncoder();
  if (secrets.uidKey) {
    return importHmacKey(encoder.encode(secrets.uidKey));
  }
  const tokenKey = await importHmacKey(encoder.encode(secrets.syncToken));
  const derived = await hmacSha256(tokenKey, UID_KEY_DERIVATION_LABEL);
  return importHmacKey(new Uint8Array(derived));
}

/**
 * Replaces each feed UID with a keyed HMAC-SHA256 (64 hex characters), bound
 * to its source. A feed UID can embed the feed link or other details, so the
 * raw value never reaches the database.
 */
export async function hashEventUids(events: SyncEvent[], sourceId: string, key: CryptoKey): Promise<SyncEvent[]> {
  const source = sourceId.toLowerCase();
  return Promise.all(events.map(async (event) => {
    const digest = await hmacSha256(key, `${source}\0${event.uid}`);
    return { ...event, uid: Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') };
  }));
}

async function readCapped(response: Response, maxBytes: number, aborted: Promise<never>): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > maxBytes) {
    throw new ScheduleSyncError('too_large');
  }
  if (!response.body) {
    return '';
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        throw new ScheduleSyncError('too_large');
      }
      chunks.push(value);
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(bytes);
}

/**
 * Fetches the feed server-side. Redirects are followed by hand so that every
 * hop stays on a 7shifts host over https. One deadline covers the first
 * request, every redirect and the body, so slow hops can't add up; an outer
 * signal (the batch deadline) ends it early. Errors carry only a code, never
 * the link, because the link is a bearer secret.
 */
export async function fetchFeed(
  feedUrl: string,
  fetchImpl: typeof fetch,
  options: { maxBytes?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  let url: URL;
  try {
    url = new URL(feedUrl.replace(/^webcal:\/\//i, 'https://'));
  } catch {
    throw new ScheduleSyncError('fetch_failed');
  }
  if (!isAllowedFeedUrl(url)) {
    throw new ScheduleSyncError('fetch_failed');
  }
  if (options.signal?.aborted) {
    throw new ScheduleSyncError('fetch_failed');
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(new ScheduleSyncError('fetch_failed')), { once: true });
  });
  aborted.catch(() => undefined);
  const timer = setTimeout(abort, options.timeoutMs ?? FEED_DEADLINE_MS);
  options.signal?.addEventListener('abort', abort, { once: true });

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      let response: Response;
      try {
        response = await Promise.race([
          fetchImpl(url.toString(), {
            method: 'GET',
            redirect: 'manual',
            headers: { Accept: 'text/calendar, text/plain;q=0.5' },
            signal: controller.signal,
          }),
          aborted,
        ]);
      } catch {
        throw new ScheduleSyncError('fetch_failed');
      }

      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => undefined);
        const location = response.headers.get('location');
        let next: URL | undefined;
        try {
          next = location ? new URL(location, url) : undefined;
        } catch {
          next = undefined;
        }
        if (!next || !isAllowedFeedUrl(next)) {
          throw new ScheduleSyncError('redirect_rejected');
        }
        url = next;
        continue;
      }
      // Cloudflare marks a bot challenge this way. It says nothing about the
      // link, which may be fine.
      if (response.headers.get('cf-mitigated')?.toLowerCase() === 'challenge') {
        throw new ScheduleSyncError('fetch_blocked');
      }
      if (!response.ok) {
        throw new ScheduleSyncError('http_error');
      }
      try {
        return await readCapped(response, options.maxBytes ?? MAX_FEED_BYTES, aborted);
      } catch (error) {
        if (error instanceof ScheduleSyncError) {
          throw error;
        }
        throw new ScheduleSyncError('fetch_failed');
      }
    }
    throw new ScheduleSyncError('redirect_rejected');
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
    // Releases the connection of a response that was abandoned mid-flight.
    controller.abort();
  }
}

/**
 * True when the parser had to discard a malformed or unidentifiable event.
 * Applying a snapshot after such a discard risks cancelling existing planned
 * shifts whose upstream events failed to parse, so the sync must keep the
 * last good schedule and record an error instead.
 */
export function hasUncertainFeedDiscard(parsed: ParseResult): boolean {
  return (parsed.warnings.invalid_event_skipped ?? 0) > 0
    || (parsed.warnings.missing_uid ?? 0) > 0;
}

/**
 * Parses a fetched feed. Parsing is synchronous, so no timer or abort signal
 * can stop it: the budget's deadline is checked inside the parser, and running
 * past it is reported as fetch_failed, like any other missed deadline.
 */
export function parseFeed(text: string, budget: ParseBudget = {}): ParseResult {
  try {
    return parseICalendar(text, budget);
  } catch (error) {
    if (error instanceof ICalendarError && error.code === 'deadline_exceeded') {
      throw new ScheduleSyncError('fetch_failed');
    }
    throw new ScheduleSyncError('not_icalendar');
  }
}
