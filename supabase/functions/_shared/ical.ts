// A deliberately small RFC 5545 reader for 7shifts Calendar Sync feeds. The
// feed's exact contents are unconfirmed (time zone style, UID stability,
// cancellations, all-day items), so anything unexpected is skipped and
// counted rather than guessed at. Pure TypeScript: it runs in the Deno Edge
// Function and in Vitest.

export const DEFAULT_TIME_ZONE = 'America/Edmonton';

export type ParsedEvent = {
  uid: string;
  startsAt: string;
  endsAt: string | null;
  cancelled: boolean;
  sequence: number;
};

export type ParseWarning =
  | 'missing_uid'
  | 'all_day_skipped'
  | 'recurring_skipped'
  | 'unknown_time_zone'
  | 'invalid_event_skipped'
  | 'duplicate_uid_replaced';

export type ParseResult = {
  events: ParsedEvent[];
  warnings: Partial<Record<ParseWarning, number>>;
};

export class ICalendarError extends Error {
  constructor(public readonly code: 'not_icalendar' | 'deadline_exceeded') {
    super(code);
    this.name = 'ICalendarError';
  }
}

type ContentLine = {
  name: string;
  params: Record<string, string>;
  value: string;
};

const MAX_UID_LENGTH = 512;
export const MAX_ICALENDAR_PHYSICAL_LINES = 50_000;
/** VEVENT blocks per feed, counting duplicates, invalid and out-of-window ones. */
export const MAX_RAW_VEVENTS = 2_000;
export const MAX_EVENT_PROPERTIES = 64;
const DEADLINE_CHECK_INTERVAL_LINES = 256;
const MAX_ICALENDAR_UNFOLDED_LINE_LENGTH = 8_192;
const MAX_TIME_ZONE_ID_LENGTH = 255;
const MAX_TIME_ZONE_PATH_SEGMENTS = 8;
export const MAX_OFFSET_FORMATTERS = 64;
export const MAX_TIME_ZONE_IDS_PER_FEED = 32;

const WINDOWS_TIME_ZONES: Record<string, string> = {
  'america/edmonton': 'America/Edmonton',
  'america/calgary': 'America/Edmonton',
  // Windows ID for Mountain time with daylight saving, not a fixed UTC−7 offset.
  'mountain standard time': 'America/Edmonton',
  'mountain daylight time': 'America/Edmonton',
  'mountain time': 'America/Edmonton',
  'canada/mountain': 'America/Edmonton',
  'us/mountain': 'America/Denver',
  'pacific standard time': 'America/Vancouver',
  'central standard time': 'America/Winnipeg',
  'canada central standard time': 'America/Regina',
  'eastern standard time': 'America/Toronto',
  'utc': 'UTC',
  'gmt': 'UTC',
  'coordinated universal time': 'UTC',
};

/**
 * A budget for the synchronous parse. `deadlineMs` is an instant on the `now`
 * clock, which must be monotonic (performance.now by default). Parsing can't
 * be interrupted from outside, so it checks the clock itself as it goes.
 */
export type ParseBudget = {
  deadlineMs?: number;
  now?: () => number;
};

function deadlineCheck(budget: ParseBudget): () => void {
  const { deadlineMs } = budget;
  if (deadlineMs === undefined) {
    return () => undefined;
  }
  const now = budget.now ?? (() => performance.now());
  return () => {
    if (now() >= deadlineMs) {
      throw new ICalendarError('deadline_exceeded');
    }
  };
}

/**
 * Yields the text's physical lines one at a time, split at CRLF, LF or CR,
 * without first building an array of them, and stops at the line cap.
 */
function* physicalLines(text: string, checkDeadline: () => void): Generator<string> {
  let position = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let nextLf = -2;
  let nextCr = -2;
  let count = 0;
  for (;;) {
    count += 1;
    if (count > MAX_ICALENDAR_PHYSICAL_LINES) {
      throw new ICalendarError('not_icalendar');
    }
    if (count % DEADLINE_CHECK_INTERVAL_LINES === 0) {
      checkDeadline();
    }
    // Each is searched again only once the scan has passed the last one found,
    // so a feed using one kind of line ending is not rescanned for the other.
    if (nextLf !== -1 && nextLf < position) {
      nextLf = text.indexOf('\n', position);
    }
    if (nextCr !== -1 && nextCr < position) {
      nextCr = text.indexOf('\r', position);
    }
    const end = nextCr !== -1 && (nextLf === -1 || nextCr < nextLf) ? nextCr : nextLf;
    if (end === -1) {
      yield text.slice(position);
      return;
    }
    yield text.slice(position, end);
    position = end === nextCr && nextLf === nextCr + 1 ? end + 2 : end + 1;
  }
}

/** Yields unfolded, non-blank content lines. */
function* unfold(text: string, checkDeadline: () => void): Generator<string> {
  let chunks: string[] = [];
  let unfoldedLength = 0;
  for (const raw of physicalLines(text, checkDeadline)) {
    if ((raw.startsWith(' ') || raw.startsWith('\t')) && chunks.length > 0) {
      const continuation = raw.slice(1);
      unfoldedLength += continuation.length;
      if (unfoldedLength > MAX_ICALENDAR_UNFOLDED_LINE_LENGTH) {
        throw new ICalendarError('not_icalendar');
      }
      chunks.push(continuation);
    } else {
      if (raw.length > MAX_ICALENDAR_UNFOLDED_LINE_LENGTH) {
        throw new ICalendarError('not_icalendar');
      }
      const line = chunks.join('');
      chunks = [raw];
      unfoldedLength = raw.length;
      if (line.trim().length > 0) {
        yield line;
      }
    }
  }
  const line = chunks.join('');
  if (line.trim().length > 0) {
    yield line;
  }
}

function parseContentLine(line: string): ContentLine | undefined {
  let inQuotes = false;
  let valueStart = -1;
  const segments: string[] = [];
  let segmentStart = 0;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && character === ';') {
      segments.push(line.slice(segmentStart, index));
      segmentStart = index + 1;
    } else if (!inQuotes && character === ':') {
      segments.push(line.slice(segmentStart, index));
      valueStart = index + 1;
      break;
    }
  }
  if (valueStart < 0 || segments.length === 0) {
    return undefined;
  }
  const [name, ...rawParams] = segments;
  const params: Record<string, string> = {};
  for (const rawParam of rawParams) {
    const equals = rawParam.indexOf('=');
    if (equals > 0) {
      params[rawParam.slice(0, equals).trim().toUpperCase()] = rawParam.slice(equals + 1).trim().replace(/^"(.*)"$/, '$1');
    }
  }
  return { name: name.trim().toUpperCase(), params, value: line.slice(valueStart) };
}

/**
 * The runtime's canonical spelling of an IANA zone, or undefined when it does
 * not know the zone. Zone names are case-insensitive, so the feed's spelling
 * must never be used as a cache key.
 */
function canonicalTimeZone(zone: string): string | undefined {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

/** Maps a TZID to an IANA zone, or undefined when it can't be recognised. */
export function resolveTimeZone(tzid: string): string | undefined {
  const cleaned = tzid.trim().replace(/^"(.*)"$/, '$1');
  if (!cleaned) {
    return undefined;
  }
  if (cleaned.length > MAX_TIME_ZONE_ID_LENGTH) {
    throw new ICalendarError('not_icalendar');
  }

  const rawParts = cleaned.split('/');
  const parts = rawParts.filter(Boolean);
  if (rawParts.length > MAX_TIME_ZONE_PATH_SEGMENTS + 1 || parts.length > MAX_TIME_ZONE_PATH_SEGMENTS) {
    throw new ICalendarError('not_icalendar');
  }

  // Some producers prefix zones with a vendor path, e.g. /vendor/2005/America/Edmonton.
  // IANA names have at most three components, so only inspect those fixed suffixes.
  const candidates = new Set<string>([cleaned]);
  if (parts.length >= 2) {
    candidates.add(`${parts[parts.length - 2]}/${parts[parts.length - 1]}`);
  }
  if (parts.length >= 3) {
    candidates.add(`${parts[parts.length - 3]}/${parts[parts.length - 2]}/${parts[parts.length - 1]}`);
  }

  for (const candidate of candidates) {
    const mapped = WINDOWS_TIME_ZONES[candidate.toLowerCase()];
    if (mapped) {
      return mapped;
    }
    const canonical = /^[A-Za-z]/.test(candidate) ? canonicalTimeZone(candidate) : undefined;
    if (canonical) {
      return canonical;
    }
  }
  return undefined;
}

// Keyed by canonical zone and capped, so feeds can't grow it without bound.
const offsetFormatters = new Map<string, Intl.DateTimeFormat>();

export function offsetFormatterCacheSize(): number {
  return offsetFormatters.size;
}

/**
 * Alberta stopped changing its clocks in November 2026: from 2026-11-01 08:00 UTC
 * it stays on UTC−6. The runtime's time zone data may predate that and still fall
 * back to UTC−7, so Edmonton offsets from then on are fixed here. It matches
 * src/domain/edmontonTime.ts and public.edmonton_local_time.
 */
export const ALBERTA_FIXED_FROM_MS = Date.UTC(2026, 10, 1, 8);
const ALBERTA_FIXED_OFFSET_MS = -6 * 60 * 60 * 1000;

function zoneOffsetMs(zone: string, instantMs: number): number {
  if (zone === DEFAULT_TIME_ZONE && instantMs >= ALBERTA_FIXED_FROM_MS) {
    return ALBERTA_FIXED_OFFSET_MS;
  }
  let formatter = offsetFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    if (offsetFormatters.size >= MAX_OFFSET_FORMATTERS) {
      const oldest = offsetFormatters.keys().next().value;
      if (oldest !== undefined) {
        offsetFormatters.delete(oldest);
      }
    }
    offsetFormatters.set(zone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(new Date(instantMs)).map((part) => [part.type, part.value]));
  const asUtc = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour),
    Number(parts.minute),
    Number(parts.second),
  );
  return asUtc - Math.floor(instantMs / 1000) * 1000;
}

function zonedTimeToInstant(fields: DateTimeFields, zone: string): number {
  const wallClock = Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute, fields.second);
  const firstOffset = zoneOffsetMs(zone, wallClock);
  const candidate = wallClock - firstOffset;
  const secondOffset = zoneOffsetMs(zone, candidate);
  return secondOffset === firstOffset ? candidate : wallClock - secondOffset;
}

type DateTimeFields = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

type DateValue =
  | { kind: 'date' }
  | { kind: 'date-time'; instantMs: number; unknownZone: boolean };

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** One feed's TZID lookups; more distinct TZIDs than the cap rejects the feed. */
type FeedTimeZones = Map<string, string | undefined>;

function resolveFeedTimeZone(tzid: string, zones: FeedTimeZones): string | undefined {
  if (zones.has(tzid)) {
    return zones.get(tzid);
  }
  if (zones.size >= MAX_TIME_ZONE_IDS_PER_FEED) {
    throw new ICalendarError('not_icalendar');
  }
  const zone = resolveTimeZone(tzid);
  zones.set(tzid, zone);
  return zone;
}

function parseDateValue(line: ContentLine, defaultTimeZone: string, zones: FeedTimeZones): DateValue | undefined {
  const value = line.value.trim();
  if (line.params.VALUE?.toUpperCase() === 'DATE' || /^\d{8}$/.test(value)) {
    return /^\d{8}$/.test(value) ? { kind: 'date' } : undefined;
  }
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/i.exec(value);
  if (!match) {
    return undefined;
  }
  const fields: DateTimeFields = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Math.min(Number(match[6] ?? '0'), 59),
  };
  if (
    fields.month < 1 || fields.month > 12
    || fields.day < 1 || fields.day > daysInMonth(fields.year, fields.month)
    || fields.hour > 23 || fields.minute > 59
  ) {
    return undefined;
  }
  if (match[7]) {
    return {
      kind: 'date-time',
      instantMs: Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute, fields.second),
      unknownZone: false,
    };
  }
  const tzid = line.params.TZID;
  const zone = tzid ? resolveFeedTimeZone(tzid, zones) : defaultTimeZone;
  return {
    kind: 'date-time',
    instantMs: zonedTimeToInstant(fields, zone ?? defaultTimeZone),
    unknownZone: Boolean(tzid) && !zone,
  };
}

/** Parses an RFC 5545 DURATION into milliseconds; negative or malformed durations return undefined. */
export function parseDuration(value: string): number | undefined {
  const match = /^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(value.trim());
  if (!match || value.trim().toUpperCase() === 'P' || /T$/i.test(value.trim())) {
    return undefined;
  }
  const [, weeks, days, hours, minutes, seconds] = match.map((part) => Number(part ?? '0'));
  return ((((weeks * 7 + days) * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

function first(properties: Map<string, ContentLine[]>, name: string): ContentLine | undefined {
  return properties.get(name)?.[0];
}

function countWarning(warnings: ParseResult['warnings'], warning: ParseWarning): void {
  warnings[warning] = (warnings[warning] ?? 0) + 1;
}

function toEvent(
  properties: Map<string, ContentLine[]>,
  defaultTimeZone: string,
  warnings: ParseResult['warnings'],
  zones: FeedTimeZones,
): ParsedEvent | undefined {
  if (properties.has('RRULE') || properties.has('RDATE')) {
    countWarning(warnings, 'recurring_skipped');
    return undefined;
  }
  const startLine = first(properties, 'DTSTART');
  const start = startLine ? parseDateValue(startLine, defaultTimeZone, zones) : undefined;
  if (!start) {
    countWarning(warnings, 'invalid_event_skipped');
    return undefined;
  }
  if (start.kind === 'date') {
    countWarning(warnings, 'all_day_skipped');
    return undefined;
  }

  let endsAtMs: number | undefined;
  let unknownZone = start.unknownZone;
  const endLine = first(properties, 'DTEND');
  const durationLine = first(properties, 'DURATION');
  if (endLine) {
    const end = parseDateValue(endLine, defaultTimeZone, zones);
    if (end?.kind === 'date-time') {
      endsAtMs = end.instantMs;
      unknownZone ||= end.unknownZone;
    }
  } else if (durationLine) {
    const duration = parseDuration(durationLine.value);
    endsAtMs = duration === undefined ? undefined : start.instantMs + duration;
  }
  if (endsAtMs !== undefined && endsAtMs <= start.instantMs) {
    endsAtMs = undefined;
  }
  if (unknownZone) {
    countWarning(warnings, 'unknown_time_zone');
  }

  const startsAt = new Date(start.instantMs).toISOString();
  let uid = first(properties, 'UID')?.value.trim() ?? '';
  if (!uid) {
    countWarning(warnings, 'missing_uid');
    uid = `nouid:${startsAt}`;
  }
  const recurrenceId = first(properties, 'RECURRENCE-ID')?.value.trim();
  if (recurrenceId) {
    uid = `${uid}#${recurrenceId}`;
  }

  const status = first(properties, 'STATUS')?.value.trim().toUpperCase();
  const sequence = Number.parseInt(first(properties, 'SEQUENCE')?.value.trim() ?? '0', 10);

  return {
    uid: uid.slice(0, MAX_UID_LENGTH),
    startsAt,
    endsAt: endsAtMs === undefined ? null : new Date(endsAtMs).toISOString(),
    cancelled: status === 'CANCELLED',
    sequence: Number.isFinite(sequence) ? sequence : 0,
  };
}

export function parseICalendar(
  text: string,
  options: { defaultTimeZone?: string } & ParseBudget = {},
): ParseResult {
  const defaultTimeZone = options.defaultTimeZone ?? DEFAULT_TIME_ZONE;
  const checkDeadline = deadlineCheck(options);
  checkDeadline();

  const warnings: ParseResult['warnings'] = {};
  const zones: FeedTimeZones = new Map();
  const byUid = new Map<string, ParsedEvent>();
  const stack: string[] = [];
  let properties: Map<string, ContentLine[]> | undefined;
  let propertyCount = 0;
  let rawEvents = 0;
  let lineCount = 0;
  let calendarEnded = false;

  for (const line of unfold(text, checkDeadline)) {
    lineCount += 1;
    const marker = line.trim().toUpperCase();
    if (lineCount === 1 && marker !== 'BEGIN:VCALENDAR') {
      throw new ICalendarError('not_icalendar');
    }
    if (calendarEnded) {
      if (marker === '') {
        continue;
      }
      throw new ICalendarError('not_icalendar');
    }
    calendarEnded ||= marker === 'END:VCALENDAR';

    const content = parseContentLine(line);
    if (!content) {
      continue;
    }
    if (content.name === 'BEGIN') {
      const component = content.value.trim().toUpperCase();
      stack.push(component);
      if (component === 'VEVENT' && stack.length === 2 && stack[0] === 'VCALENDAR') {
        // Every block counts, whether or not it turns out valid, new or in range.
        rawEvents += 1;
        if (rawEvents > MAX_RAW_VEVENTS) {
          throw new ICalendarError('not_icalendar');
        }
        properties = new Map();
        propertyCount = 0;
      }
      continue;
    }
    if (content.name === 'END') {
      const closing = content.value.trim().toUpperCase();
      const component = stack.pop();
      if (!component || component !== closing) {
        throw new ICalendarError('not_icalendar');
      }
      if (component === 'VEVENT' && properties && stack.length === 1) {
        checkDeadline();
        const event = toEvent(properties, defaultTimeZone, warnings, zones);
        if (event) {
          const existing = byUid.get(event.uid);
          if (existing) {
            countWarning(warnings, 'duplicate_uid_replaced');
          }
          if (!existing || event.sequence >= existing.sequence) {
            byUid.set(event.uid, event);
          }
        }
        properties = undefined;
      }
      continue;
    }
    // Properties of nested components such as VALARM are not the event's own.
    if (properties && stack.length === 2 && stack[1] === 'VEVENT') {
      propertyCount += 1;
      if (propertyCount > MAX_EVENT_PROPERTIES) {
        throw new ICalendarError('not_icalendar');
      }
      const list = properties.get(content.name) ?? [];
      list.push(content);
      properties.set(content.name, list);
    }
  }

  if (!calendarEnded || stack.length !== 0) {
    throw new ICalendarError('not_icalendar');
  }
  return { events: [...byUid.values()], warnings };
}
