import { z } from 'zod';
import { supabase } from './client';

export type ScheduleFeedStatus =
  | { connected: false }
  | {
    connected: true;
    urlHint: string;
    status: 'pending' | 'active' | 'error';
    lastAttemptedAt: string | null;
    lastSyncedAt: string | null;
    lastErrorCode: string | null;
    lastEventCount: number | null;
    updatedAt: string;
  };

export type PlannedShift = {
  id: string;
  workDate: string;
  startMinute: number;
  endMinute: number | null;
  startsAt: string;
  endsAt: string | null;
  hasLoggedShift: boolean;
};

export class ScheduleRepositoryError extends Error {
  constructor(
    public readonly kind: 'invalid-command' | 'rejected' | 'unknown',
    message: string,
  ) {
    super(message);
    this.name = 'ScheduleRepositoryError';
  }
}

const UUID_SCHEMA = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const ISO_DATE_SCHEMA = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const TIMESTAMP_SCHEMA = z.string().refine(
  (value) => /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value)),
  'Expected an ISO timestamp',
);

const STATUS_SCHEMA: z.ZodType<ScheduleFeedStatus> = z.union([
  z.object({ connected: z.literal(false) }).strict(),
  z.object({
    connected: z.literal(true),
    urlHint: z.string().min(1).max(80),
    status: z.enum(['pending', 'active', 'error']),
    lastAttemptedAt: TIMESTAMP_SCHEMA.nullable(),
    lastSyncedAt: TIMESTAMP_SCHEMA.nullable(),
    lastErrorCode: z.string().max(40).nullable(),
    lastEventCount: z.number().int().min(0).nullable(),
    updatedAt: TIMESTAMP_SCHEMA,
  }).strict(),
]);

const PLANNED_SHIFT_SCHEMA: z.ZodType<PlannedShift> = z.object({
  id: UUID_SCHEMA,
  workDate: ISO_DATE_SCHEMA,
  startMinute: z.number().int().min(0).max(1439),
  endMinute: z.number().int().min(0).max(1439).nullable(),
  startsAt: TIMESTAMP_SCHEMA,
  endsAt: TIMESTAMP_SCHEMA.nullable(),
  hasLoggedShift: z.boolean(),
}).strict();

const FEED_HOST_PATTERN = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)*7shifts\.com$/i;

/**
 * A quick check before sending the link; the database applies the same rule
 * and is authoritative.
 */
export function isSevenShiftsFeedLink(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 2048 || /\s/.test(trimmed)) {
    return false;
  }
  try {
    const url = new URL(trimmed.replace(/^webcal:\/\//i, 'https://'));
    return url.protocol === 'https:'
      && FEED_HOST_PATTERN.test(url.hostname)
      && url.username === ''
      && url.password === ''
      && url.port === ''
      && url.pathname.length > 1;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseResult<T>(result: unknown, schema: z.ZodType<T>, message: string): T {
  if (!isRecord(result) || result.error !== null) {
    const definitive = isRecord(result) && isRecord(result.error) && typeof result.error.code === 'string';
    throw new ScheduleRepositoryError(definitive ? 'rejected' : 'unknown', message);
  }
  const parsed = schema.safeParse(result.data);
  if (!parsed.success) {
    throw new ScheduleRepositoryError('unknown', message);
  }
  return parsed.data;
}

export async function getScheduleFeedStatus(householdId: string): Promise<ScheduleFeedStatus> {
  const message = 'Unable to load schedule sync. Please refresh.';
  let result: unknown;
  try {
    result = await supabase.rpc('get_schedule_feed_status', { p_household_id: householdId });
  } catch {
    throw new ScheduleRepositoryError('unknown', message);
  }
  return parseResult(result, STATUS_SCHEMA, message);
}

export async function saveScheduleFeed(householdId: string, feedUrl: string): Promise<ScheduleFeedStatus> {
  if (!isSevenShiftsFeedLink(feedUrl)) {
    throw new ScheduleRepositoryError('invalid-command', 'Paste the Calendar Sync link from 7shifts.');
  }
  let result: unknown;
  try {
    result = await supabase.rpc('set_schedule_feed', { p_command: { householdId, feedUrl: feedUrl.trim() } });
  } catch {
    throw new ScheduleRepositoryError('unknown', 'Unable to confirm the link was saved. Please retry.');
  }
  return parseResult(result, STATUS_SCHEMA, 'Unable to save this link. Check that it is your 7shifts Calendar Sync link.');
}

export async function removeScheduleFeed(householdId: string): Promise<ScheduleFeedStatus> {
  let result: unknown;
  try {
    result = await supabase.rpc('remove_schedule_feed', { p_household_id: householdId });
  } catch {
    throw new ScheduleRepositoryError('unknown', 'Unable to confirm the link was removed. Please retry.');
  }
  return parseResult(result, STATUS_SCHEMA, 'Unable to remove the link. Please retry.');
}

export async function listPlannedShifts(householdId: string, from: string, to: string): Promise<PlannedShift[]> {
  const message = 'Unable to load planned shifts.';
  let result: unknown;
  try {
    result = await supabase.rpc('list_planned_shifts', { p_household_id: householdId, p_from: from, p_to: to });
  } catch {
    throw new ScheduleRepositoryError('unknown', message);
  }
  return parseResult(result, z.array(PLANNED_SHIFT_SCHEMA), message);
}
