import { z } from 'zod';
import type { Role } from '../domain/types';
import { supabase } from './client';
import { isDefinitiveRpcRejection, isStaleShiftRpcCode } from './rpcOutcome';
import { SavedShiftSchema, type SavedShift } from './shifts';

export type ShiftPayoutState = 'all' | 'outstanding' | 'settled';
export type ShiftProvenance = 'all' | 'imported' | 'corrected' | 'manual';
export type ShiftStatusState = 'all' | 'active' | 'deleted';
export type ShiftRoleKind = Role | 'split';

export type ShiftQuery = {
  householdId: string;
  startDate: string;
  endDate: string;
  roles: Role[];
  payoutState: ShiftPayoutState;
  provenance: ShiftProvenance;
  status: ShiftStatusState;
};

export type ShiftListCursor = {
  workDate: string;
  id: string;
};

export type ShiftListPageOptions = {
  limit?: number;
  cursor?: ShiftListCursor | null;
};

export type ShiftSummaryPage = {
  shifts: ShiftSummary[];
  nextCursor: ShiftListCursor | null;
  hasMore: boolean;
};

export type ShiftDetailsPage = {
  shifts: ShiftDetails[];
  nextCursor: ShiftListCursor | null;
  hasMore: boolean;
};

export const MAX_SHIFT_QUERY_DAYS = 366;
export const DEFAULT_SHIFT_PAGE_LIMIT = 100;
export const MAX_SHIFT_PAGE_LIMIT = 100;

export type ShiftSummary = Pick<
  SavedShift,
  'id' | 'workDate' | 'status' | 'durationMinutes' | 'grossWageCents' | 'totalTipCents' | 'netRecordedEarningsCents' | 'version'
> & {
  roleKind: ShiftRoleKind;
  corrected: boolean;
  payoutState: Exclude<ShiftPayoutState, 'all'>;
  provenance: Exclude<ShiftProvenance, 'all'>;
};

export type ShiftDetails = SavedShift & {
  sourceEntryId: string | null;
  sourceEntryCount: number;
  auditEventCount: number;
  corrected: boolean;
  payoutState: Exclude<ShiftPayoutState, 'all'>;
  provenance: Exclude<ShiftProvenance, 'all'>;
  roleKind: ShiftRoleKind;
  roles: Role[];
};

export type ShiftRevisionCommand = {
  shiftId: string;
  expectedVersion: number;
  reason: string;
  idempotencyKey: string;
};

export type ShiftQueryErrorKind = 'invalid-query' | 'invalid-command' | 'stale-version' | 'rejected' | 'unknown';

export class ShiftQueryError extends Error {
  constructor(
    public readonly kind: ShiftQueryErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'ShiftQueryError';
  }
}

const UUID_CANONICAL_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_SCHEMA = z.string().regex(
  new RegExp(`^(?:${UUID_CANONICAL_PATTERN}|[0-9a-f]{32}|\\{${UUID_CANONICAL_PATTERN}\\})$`, 'i'),
  'Expected a PostgreSQL UUID',
);
const ROLE_SCHEMA = z.enum(['normal', 'supervisor']);
const POSTGRES_INTEGER_SCHEMA = z.number().int().min(1).max(2_147_483_647);

const MIN_CANONICAL_YEAR = 1900;
const MAX_CANONICAL_YEAR = 9999;

function isPostgresDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [year, month, day] = value.split('-').map(Number);
  if (year < MIN_CANONICAL_YEAR || year > MAX_CANONICAL_YEAR || month < 1 || month > 12 || day < 1) {
    return false;
  }
  const monthDays = month === 2
    ? ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28)
    : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return day <= monthDays;
}

function diffCalendarDays(startDate: string, endDate: string): number {
  const [sy, sm, sd] = startDate.split('-').map(Number);
  const [ey, em, ed] = endDate.split('-').map(Number);
  return (Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86_400_000;
}

const ISO_DATE_SCHEMA = z.string().refine(isPostgresDate, 'Expected a canonical calendar date');
const SHIFT_CURSOR_SCHEMA = z.object({
  workDate: ISO_DATE_SCHEMA,
  id: UUID_SCHEMA,
}).strict();
const SHIFT_PAGE_OPTIONS_SCHEMA = z.object({
  limit: z.number().int().min(1).max(MAX_SHIFT_PAGE_LIMIT).default(DEFAULT_SHIFT_PAGE_LIMIT),
  cursor: SHIFT_CURSOR_SCHEMA.nullable().optional(),
}).strict();
const SHIFT_QUERY_SCHEMA = z.object({
  householdId: UUID_SCHEMA,
  startDate: ISO_DATE_SCHEMA,
  endDate: ISO_DATE_SCHEMA,
  roles: z.array(ROLE_SCHEMA).max(2).refine((roles) => new Set(roles).size === roles.length, 'Roles must be unique'),
  payoutState: z.enum(['all', 'outstanding', 'settled']),
  provenance: z.enum(['all', 'imported', 'corrected', 'manual']),
  status: z.enum(['all', 'active', 'deleted']),
}).strict().refine((query) => query.startDate <= query.endDate, {
  message: 'Start date must not be after end date',
}).refine((query) => diffCalendarDays(query.startDate, query.endDate) <= MAX_SHIFT_QUERY_DAYS - 1, {
  message: `Date range cannot exceed ${MAX_SHIFT_QUERY_DAYS} days`,
});
const REVISION_COMMAND_SCHEMA = z.object({
  shiftId: UUID_SCHEMA,
  expectedVersion: POSTGRES_INTEGER_SCHEMA,
  reason: z.string().trim().min(1).max(500),
  idempotencyKey: UUID_SCHEMA,
}).strict();

const CALENDAR_SNAPSHOT_SCHEMA = SavedShiftSchema.extend({
  sourceEntryId: UUID_SCHEMA.nullable(),
  sourceEntryCount: z.number().int().min(0).max(2_147_483_647),
  auditEventCount: z.number().int().min(0).max(2_147_483_647),
  roleKind: z.enum(['normal', 'supervisor', 'split']),
  roles: z.array(ROLE_SCHEMA).max(2),
  corrected: z.boolean(),
  payoutState: z.enum(['outstanding', 'settled']),
  provenance: z.enum(['imported', 'corrected', 'manual']),
}).strict();

const CALENDAR_PAGE_SCHEMA = z.object({
  shifts: z.array(CALENDAR_SNAPSHOT_SCHEMA).max(MAX_SHIFT_PAGE_LIMIT),
  nextCursor: SHIFT_CURSOR_SCHEMA.nullable(),
  hasMore: z.boolean(),
}).strict().refine(
  (page) => (page.hasMore ? page.nextCursor !== null : page.nextCursor === null),
  'Calendar page cursor must match hasMore',
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function rpcErrorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
}

function isAllocatedAccrualError(error: unknown): boolean {
  return isRecord(error)
    && error.code === '23514'
    && typeof error.message === 'string'
    && /allocated payout/i.test(error.message);
}

function parseRpcResult<T>(result: unknown, schema: z.ZodType<T>, message: string): T {
  if (!isRecord(result) || !Object.hasOwn(result, 'data') || !Object.hasOwn(result, 'error') || result.error !== null) {
    throw new ShiftQueryError('unknown', message);
  }
  const parsed = schema.safeParse(result.data);
  if (!parsed.success) {
    throw new ShiftQueryError('unknown', message);
  }
  return parsed.data;
}

function statusValues(status: ShiftStatusState): Array<'active' | 'deleted'> {
  return status === 'all' ? ['active', 'deleted'] : [status];
}

function toSummary(snapshot: ShiftDetails): ShiftSummary {
  return {
    id: snapshot.id,
    workDate: snapshot.workDate,
    status: snapshot.status,
    durationMinutes: snapshot.durationMinutes,
    grossWageCents: snapshot.grossWageCents,
    totalTipCents: snapshot.totalTipCents,
    netRecordedEarningsCents: snapshot.netRecordedEarningsCents,
    version: snapshot.version,
    roleKind: snapshot.roleKind,
    corrected: snapshot.corrected,
    payoutState: snapshot.payoutState,
    provenance: snapshot.provenance,
  };
}

export function isValidShiftQuery(query: ShiftQuery): boolean {
  return SHIFT_QUERY_SCHEMA.safeParse(query).success;
}

export async function listShiftPage(
  query: ShiftQuery,
  options?: ShiftListPageOptions,
): Promise<ShiftSummaryPage> {
  const page = await listShiftDetailsPage(query, options);
  return {
    shifts: page.shifts.map(toSummary),
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
  };
}

export async function listShifts(
  query: ShiftQuery,
  options?: ShiftListPageOptions,
): Promise<ShiftSummary[]> {
  return (await listShiftPage(query, options)).shifts;
}

/** One bounded, keyset-paginated page of shifts, newest work date first. */
export async function listShiftDetailsPage(
  query: ShiftQuery,
  options: ShiftListPageOptions = {},
): Promise<ShiftDetailsPage> {
  const parsedQuery = SHIFT_QUERY_SCHEMA.safeParse(query);
  const parsedOptions = SHIFT_PAGE_OPTIONS_SCHEMA.safeParse(options);
  if (!parsedQuery.success || !parsedOptions.success) {
    throw new ShiftQueryError('invalid-query', 'Shift filters are invalid.');
  }

  const value = parsedQuery.data;
  const page = parsedOptions.data;
  let result: unknown;
  try {
    result = await supabase.rpc('list_calendar_shifts_page', {
      p_household_id: value.householdId,
      p_start_date: value.startDate,
      p_end_date: value.endDate,
      p_statuses: statusValues(value.status),
      p_roles: value.roles,
      p_payout_state: value.payoutState,
      p_provenance: value.provenance,
      p_limit: page.limit,
      p_cursor_work_date: page.cursor?.workDate ?? undefined,
      p_cursor_id: page.cursor?.id ?? undefined,
    });
  } catch {
    throw new ShiftQueryError('unknown', 'Unable to load shifts. Please try again.');
  }

  return parseRpcResult(result, CALENDAR_PAGE_SCHEMA, 'Unable to load shifts. Please try again.');
}

/** The first bounded page of shifts, newest work date first, with segments and totals. */
export async function listShiftDetails(
  query: ShiftQuery,
  options?: ShiftListPageOptions,
): Promise<ShiftDetails[]> {
  return (await listShiftDetailsPage(query, options)).shifts;
}

export function shiftDetail(householdId: string, shiftId: string) {
  return ['shift', householdId, shiftId] as const;
}

export async function getShift(id: string): Promise<ShiftDetails> {
  if (!UUID_SCHEMA.safeParse(id).success) {
    throw new ShiftQueryError('invalid-query', 'Shift details are invalid.');
  }
  let result: unknown;
  try {
    result = await supabase.rpc('get_calendar_shift', { p_shift_id: id });
  } catch {
    throw new ShiftQueryError('unknown', 'Unable to load this shift. Please try again.');
  }
  return parseRpcResult(result, CALENDAR_SNAPSHOT_SCHEMA, 'Unable to load this shift. Please try again.');
}

async function reviseShift(
  rpcName: 'soft_delete_shift' | 'restore_shift',
  command: ShiftRevisionCommand,
): Promise<SavedShift> {
  const parsedCommand = REVISION_COMMAND_SCHEMA.safeParse(command);
  if (!parsedCommand.success) {
    throw new ShiftQueryError('invalid-command', 'Revision details are invalid.');
  }
  const value = parsedCommand.data;
  let result: unknown;
  try {
    result = await supabase.rpc(rpcName, {
      p_shift_id: value.shiftId,
      p_expected_version: value.expectedVersion,
      p_reason: value.reason.trim(),
      p_idempotency_key: value.idempotencyKey,
    });
  } catch {
    throw new ShiftQueryError('unknown', 'Unable to confirm that this revision was saved. Please retry.');
  }

  if (!isRecord(result) || !Object.hasOwn(result, 'data') || !Object.hasOwn(result, 'error')) {
    throw new ShiftQueryError('unknown', 'Unable to confirm that this revision was saved. Please retry.');
  }
  if (result.error !== null) {
    const rejected = isDefinitiveRpcRejection(result);
    if (rejected && isStaleShiftRpcCode(rpcErrorCode(result.error))) {
      throw new ShiftQueryError('stale-version', 'This shift was updated elsewhere. It has been refreshed; review it before retrying.');
    }
    if (rejected && isAllocatedAccrualError(result.error)) {
      throw new ShiftQueryError('rejected', 'This revision cannot be completed because due-back payouts are already allocated.');
    }
    throw new ShiftQueryError(
      rejected ? 'rejected' : 'unknown',
      rejected
        ? 'Unable to update this shift. Review the current version and try again.'
        : 'Unable to confirm that this revision was saved. Please retry.',
    );
  }
  const parsedResponse = SavedShiftSchema.safeParse(result.data);
  if (!parsedResponse.success) {
    throw new ShiftQueryError('unknown', 'Unable to confirm that this revision was saved. Please retry.');
  }
  return parsedResponse.data;
}

export function softDeleteShift(command: ShiftRevisionCommand): Promise<SavedShift> {
  return reviseShift('soft_delete_shift', command);
}

export function restoreShift(command: ShiftRevisionCommand): Promise<SavedShift> {
  return reviseShift('restore_shift', command);
}
