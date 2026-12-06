import { z } from 'zod';
import { calculateShift } from '../domain/calculateShift';
import { supabase } from './client';
import { isDefinitiveRpcRejection, isOutdatedClientRpcCode, isStaleShiftRpcCode } from './rpcOutcome';
import type { Role } from '../domain/types';

export const SHIFT_WRITE_CONTRACT_VERSION = 2;

export type UUID = string;
export type IsoDate = string;

export type SaveShiftCommand = {
  householdId: UUID;
  shiftId?: UUID;
  workDate: IsoDate;
  expectedVersion: number;
  idempotencyKey: UUID;
  clientContractVersion?: number;
  segments: Array<{
    startMinute: number;
    endMinute: number;
    role: Role;
  }>;
  dueBackCents: number;
  cashCents: number;
  deductionCents: number;
  deductionReason: string | null;
  note: string | null;
};

export type SavedSegment = {
  id: UUID;
  startMinute: number;
  endMinute: number;
  durationMinutes: number;
  role: Role;
  rateCentsPerHour: number;
};

export type SavedShift = {
  id: UUID;
  householdId: UUID;
  workDate: IsoDate;
  version: number;
  status: 'active' | 'deleted';
  note: string | null;
  segments: SavedSegment[];
  dueBackCents: number;
  cashCents: number;
  deductionCents: number;
  deductionReason: string | null;
  durationMinutes: number;
  grossWageCents: number;
  netWageCents: number;
  totalTipCents: number;
  grossEarningsCents: number;
  netRecordedEarningsCents: number;
  createdBy: UUID;
  createdAt: string;
  updatedAt: string;
};

export type SaveShiftErrorKind = 'invalid-command' | 'outdated-client' | 'rejected' | 'stale-version' | 'unknown';

export class SaveShiftError extends Error {
  constructor(
    public readonly kind: SaveShiftErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'SaveShiftError';
  }
}

const UUID_CANONICAL_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_SCHEMA = z.string().regex(
  new RegExp(`^(?:${UUID_CANONICAL_PATTERN}|[0-9a-f]{32}|\\{${UUID_CANONICAL_PATTERN}\\})$`, 'i'),
  'Expected a PostgreSQL UUID',
);
const ROLE_SCHEMA = z.enum(['normal', 'supervisor']);
const NON_NEGATIVE_SAFE_INTEGER_SCHEMA = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const POSTGRES_INTEGER_SCHEMA = z.number().int().min(0).max(2_147_483_647);

function isPostgresDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const [year, month, day] = value.split('-').map(Number);
  if (year < 1) {
    return false;
  }
  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month - 1, day);
  return parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month - 1
    && parsed.getUTCDate() === day;
}

const ISO_DATE_SCHEMA = z.string().refine(isPostgresDate, 'Expected a PostgreSQL date');

const COMMAND_SEGMENT_SCHEMA = z.object({
  startMinute: z.number().int().min(0).max(1439),
  endMinute: z.number().int().min(0).max(1440),
  role: ROLE_SCHEMA,
}).strict().refine((segment) => segment.startMinute !== segment.endMinute, {
  message: 'Segment start and end must differ',
});

function segmentIntervals(segment: Pick<SaveShiftCommand['segments'][number], 'startMinute' | 'endMinute'>) {
  if (segment.endMinute > segment.startMinute) {
    return [[segment.startMinute, segment.endMinute]] as const;
  }

  return [
    [segment.startMinute, 1440],
    ...(segment.endMinute > 0 ? [[0, segment.endMinute] as const] : []),
  ];
}

function segmentsOverlap(segments: SaveShiftCommand['segments']): boolean {
  const ranges = segments.flatMap((segment, segmentIndex) => (
    segmentIntervals(segment).map(([start, end]) => ({ segmentIndex, start, end }))
  ));

  return ranges.some((left, index) => ranges.slice(index + 1).some((right) => (
    left.segmentIndex !== right.segmentIndex
      && left.start < right.end
      && right.start < left.end
  )));
}

export const SaveShiftCommandSchema = z.object({
  householdId: UUID_SCHEMA,
  shiftId: UUID_SCHEMA.optional(),
  workDate: ISO_DATE_SCHEMA,
  expectedVersion: POSTGRES_INTEGER_SCHEMA,
  idempotencyKey: UUID_SCHEMA,
  clientContractVersion: POSTGRES_INTEGER_SCHEMA.optional(),
  segments: z.array(COMMAND_SEGMENT_SCHEMA).min(1).max(2),
  dueBackCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  cashCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  deductionCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  deductionReason: z.string().max(250).nullable(),
  note: z.string().max(500).nullable(),
}).strict().superRefine((command, context) => {
  if (segmentsOverlap(command.segments)) {
    context.addIssue({ code: 'custom', path: ['segments'], message: 'Shift segments overlap' });
  }

  const reason = command.deductionReason?.trim() ?? '';
  if (command.deductionCents > 0 && reason.length === 0) {
    context.addIssue({
      code: 'custom',
      path: ['deductionReason'],
      message: 'A deduction reason is required when a deduction is present',
    });
  }
  if (command.deductionCents === 0 && command.deductionReason !== null) {
    context.addIssue({
      code: 'custom',
      path: ['deductionReason'],
      message: 'A deduction reason requires a deduction amount',
    });
  }
  if (command.note !== null && command.note.trim().length > 500) {
    context.addIssue({ code: 'custom', path: ['note'], message: 'Note is too long' });
  }
  try {
    calculateShift({
      segments: command.segments.map((segment) => ({ ...segment, rateCentsPerHour: 0 })),
      dueBackCents: command.dueBackCents,
      cashCents: command.cashCents,
      deductionCents: command.deductionCents,
    });
  } catch {
    context.addIssue({ code: 'custom', path: ['dueBackCents'], message: 'Shift totals are unsafe' });
  }
});

const TIMESTAMP_SCHEMA = z.string().refine(
  (value) => /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value)),
  'Expected an ISO timestamp',
);

const SAVED_SEGMENT_SCHEMA = z.object({
  id: UUID_SCHEMA,
  startMinute: z.number().int().min(0).max(1439),
  endMinute: z.number().int().min(0).max(1440),
  durationMinutes: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  role: ROLE_SCHEMA,
  rateCentsPerHour: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
}).strict();

export const SavedShiftSchema = z.object({
  id: UUID_SCHEMA,
  householdId: UUID_SCHEMA,
  workDate: ISO_DATE_SCHEMA,
  version: POSTGRES_INTEGER_SCHEMA,
  status: z.enum(['active', 'deleted']),
  note: z.string().max(500).nullable(),
  segments: z.array(SAVED_SEGMENT_SCHEMA).min(1),
  dueBackCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  cashCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  deductionCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  deductionReason: z.string().max(250).nullable(),
  durationMinutes: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  grossWageCents: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
  netWageCents: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
  totalTipCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  grossEarningsCents: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
  netRecordedEarningsCents: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
  createdBy: UUID_SCHEMA,
  createdAt: TIMESTAMP_SCHEMA,
  updatedAt: TIMESTAMP_SCHEMA,
}).strict().superRefine((shift, context) => {
  const reason = shift.deductionReason?.trim() ?? '';
  if (shift.deductionCents > 0 && reason.length === 0) {
    context.addIssue({ code: 'custom', path: ['deductionReason'], message: 'Missing deduction reason' });
  }
  if (shift.deductionCents === 0 && shift.deductionReason !== null) {
    context.addIssue({ code: 'custom', path: ['deductionReason'], message: 'Unexpected deduction reason' });
  }
});

function normalizeCommand(command: SaveShiftCommand): SaveShiftCommand {
  return {
    ...command,
    deductionReason: command.deductionReason?.trim() || null,
    note: command.note?.trim() || null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export async function saveShift(command: SaveShiftCommand): Promise<SavedShift> {
  const parsedCommand = SaveShiftCommandSchema.safeParse(command);
  if (!parsedCommand.success) {
    throw new SaveShiftError('invalid-command', 'Shift details are invalid.');
  }

  const normalizedCommand = normalizeCommand(parsedCommand.data);
  let result: unknown;

  try {
    result = await supabase.rpc('save_shift', { p_command: normalizedCommand });
  } catch {
    throw new SaveShiftError('unknown', 'Unable to confirm that this shift was saved. Please retry.');
  }

  if (!isRecord(result) || !Object.hasOwn(result, 'error')) {
    throw new SaveShiftError('unknown', 'Unable to confirm that this shift was saved. Please retry.');
  }

  if (result.error !== null) {
    const rejected = isDefinitiveRpcRejection(result);
    if (rejected && isRecord(result.error) && isStaleShiftRpcCode(result.error.code)) {
      throw new SaveShiftError('stale-version', 'This shift was updated elsewhere.');
    }
    if (rejected && isRecord(result.error) && isOutdatedClientRpcCode(result.error.code)) {
      throw new SaveShiftError('outdated-client', 'A newer version of TipLedger is required to save shifts. Reload the app before saving again.');
    }
    throw new SaveShiftError(
      rejected ? 'rejected' : 'unknown',
      rejected
        ? 'Unable to save this shift. Review the details and try again.'
        : 'Unable to confirm that this shift was saved. Please retry.',
    );
  }

  if (!Object.hasOwn(result, 'data')) {
    throw new SaveShiftError('unknown', 'Unable to confirm that this shift was saved. Please retry.');
  }

  const parsedResponse = SavedShiftSchema.safeParse(result.data);
  if (!parsedResponse.success) {
    throw new SaveShiftError('unknown', 'Unable to confirm that this shift was saved. Please retry.');
  }

  return parsedResponse.data;
}

const LookupCompletedShiftResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('found'),
    shift: SavedShiftSchema,
  }).strict(),
  z.object({
    status: z.literal('not_found'),
    minClientContractVersion: z.number().int().min(SHIFT_WRITE_CONTRACT_VERSION),
  }).strict(),
]);

export async function lookupCompletedShiftSave(command: SaveShiftCommand): Promise<SavedShift | null> {
  const parsedCommand = SaveShiftCommandSchema.safeParse(command);
  if (!parsedCommand.success) {
    throw new SaveShiftError('invalid-command', 'Shift details are invalid.');
  }

  const normalizedCommand = normalizeCommand(parsedCommand.data);
  let result: unknown;

  try {
    result = await supabase.rpc('lookup_completed_shift_save', { p_command: normalizedCommand });
  } catch {
    throw new SaveShiftError('unknown', 'Unable to confirm whether this shift was saved. Please retry.');
  }

  if (!isRecord(result) || !Object.hasOwn(result, 'error')) {
    throw new SaveShiftError('unknown', 'Unable to confirm whether this shift was saved. Please retry.');
  }

  if (result.error !== null) {
    // Any lookup RPC error (including 404/PGRST202 during schema-cache lag,
    // 55000 before cutover drain, or transient backend failures) leaves the
    // original command's outcome unknown.
    throw new SaveShiftError('unknown', 'Unable to confirm whether this shift was saved. Please retry.');
  }

  if (result.status !== 200) {
    // Require an explicit HTTP 200 status so bodyless 404 (status 204),
    // missing status, or any non-200 response is never treated as a confirmed miss.
    throw new SaveShiftError('unknown', 'Unable to confirm whether this shift was saved. Please retry.');
  }

  if (!Object.hasOwn(result, 'data')) {
    throw new SaveShiftError('unknown', 'Unable to confirm whether this shift was saved. Please retry.');
  }

  const parsedEnvelope = LookupCompletedShiftResponseSchema.safeParse(result.data);
  if (!parsedEnvelope.success) {
    // Bare null (e.g. empty 200/204), malformed payloads, or not_found with
    // minClientContractVersion < 2 are treated as unknown, never confirmed miss.
    throw new SaveShiftError('unknown', 'Unable to confirm whether this shift was saved. Please retry.');
  }

  if (parsedEnvelope.data.status === 'not_found') {
    return null;
  }

  const { shift } = parsedEnvelope.data;
  if (
    shift.householdId !== normalizedCommand.householdId
    || (normalizedCommand.shiftId !== undefined && shift.id !== normalizedCommand.shiftId)
  ) {
    throw new SaveShiftError('unknown', 'Unable to confirm whether this shift was saved. Please retry.');
  }

  return shift;
}
