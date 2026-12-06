import { z } from 'zod';
import { edmontonToday } from '../domain/edmontonTime';
import type { Role } from '../domain/types';
import type {
  CanonicalExportDataset,
  CanonicalExportLedgerTransaction,
  CanonicalExportSegment,
  CanonicalExportShift,
} from '../features/settings/exportCsv';
import { supabase } from './client';
import { isDefinitiveRpcRejection } from './rpcOutcome';

export type UUID = string;
export type IsoDate = string;

export type WageRate = {
  id: UUID;
  householdId: UUID;
  role: Role;
  rateCentsPerHour: number;
  effectiveFrom: IsoDate;
  effectiveTo: IsoDate | null;
  createdAt: string;
};

export type CreateWageRateInput = Omit<WageRate, 'id' | 'createdAt'> & {
  idempotencyKey: UUID;
};

export type HouseholdMember = {
  userId: UUID;
  displayName: string;
  role: 'owner' | 'editor' | 'viewer';
};

export type AuditActor = {
  id: UUID;
  displayName: string;
};

export type AuditEvent = {
  id: UUID;
  entityType: string;
  entityId: UUID;
  operation: string;
  beforeState: unknown;
  afterState: unknown;
  actor: AuditActor | null;
  createdAt: string;
  reason: string | null;
};

export type AuditCursor = {
  createdAt: string;
  id: UUID;
};

export type AuditPage = {
  events: AuditEvent[];
  nextCursor: AuditCursor | null;
  hasMore: boolean;
};

export type AuditFilter = {
  householdId: UUID;
  entityTypes?: string[];
  operations?: string[];
  limit?: number;
  cursor?: AuditCursor;
};

export type SettingsRepositoryErrorKind = 'invalid-command' | 'rejected' | 'unknown';

export class SettingsRepositoryError extends Error {
  constructor(
    public readonly kind: SettingsRepositoryErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'SettingsRepositoryError';
  }
}

const UUID_CANONICAL_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_SCHEMA = z.string().regex(
  new RegExp(`^(?:${UUID_CANONICAL_PATTERN}|[0-9a-f]{32}|\\{${UUID_CANONICAL_PATTERN}\\})$`, 'i'),
  'Expected a PostgreSQL UUID',
);
const SAFE_INTEGER_SCHEMA = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const POSITIVE_SAFE_INTEGER_SCHEMA = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

function isPostgresDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1) {
    return false;
  }
  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month - 1, day);
  return parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month - 1
    && parsed.getUTCDate() === day;
}

const ISO_DATE_SCHEMA = z.string().refine(isPostgresDate, 'Expected a PostgreSQL date');
const TIMESTAMP_SCHEMA = z.string().refine(
  (value) => /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value)),
  'Expected an ISO timestamp',
);
const ROLE_SCHEMA = z.enum(['normal', 'supervisor']);
const WAGE_RATE_FIELDS_SCHEMA = z.object({
  id: UUID_SCHEMA,
  householdId: UUID_SCHEMA,
  role: ROLE_SCHEMA,
  rateCentsPerHour: POSITIVE_SAFE_INTEGER_SCHEMA,
  effectiveFrom: ISO_DATE_SCHEMA,
  effectiveTo: ISO_DATE_SCHEMA.nullable(),
  createdAt: TIMESTAMP_SCHEMA,
}).strict();
const WAGE_RATE_SCHEMA = WAGE_RATE_FIELDS_SCHEMA.refine((rate) => rate.effectiveTo === null || rate.effectiveTo > rate.effectiveFrom, {
  message: 'Effective end must follow effective start',
});
const CREATE_WAGE_RATE_SCHEMA = WAGE_RATE_FIELDS_SCHEMA.pick({
  householdId: true,
  role: true,
  rateCentsPerHour: true,
  effectiveFrom: true,
  effectiveTo: true,
}).extend({ idempotencyKey: UUID_SCHEMA }).strict()
  .refine((rate) => rate.effectiveTo === null || rate.effectiveTo > rate.effectiveFrom, {
    message: 'Effective end must follow effective start',
  })
  .refine((rate) => rate.effectiveFrom > edmontonToday(), {
    message: 'Effective start must be in the future',
  });
const HOUSEHOLD_MEMBER_SCHEMA = z.object({
  userId: UUID_SCHEMA,
  displayName: z.string().trim().min(1).max(250),
  role: z.enum(['owner', 'editor', 'viewer']),
}).strict();
const AUDIT_ACTOR_SCHEMA = z.object({
  id: UUID_SCHEMA,
  displayName: z.string().trim().min(1).max(250),
}).strict();
const AUDIT_EVENT_SCHEMA = z.object({
  id: UUID_SCHEMA,
  entityType: z.string().trim().min(1).max(100),
  entityId: UUID_SCHEMA,
  operation: z.string().trim().min(1).max(100),
  beforeState: z.json(),
  afterState: z.json(),
  actor: AUDIT_ACTOR_SCHEMA.nullable(),
  createdAt: TIMESTAMP_SCHEMA,
  reason: z.string().max(500).nullable(),
}).strict();
const AUDIT_CURSOR_SCHEMA: z.ZodType<AuditCursor> = z.object({
  createdAt: TIMESTAMP_SCHEMA,
  id: UUID_SCHEMA,
}).strict();
const AUDIT_PAGE_SCHEMA: z.ZodType<AuditPage> = z.object({
  events: z.array(AUDIT_EVENT_SCHEMA),
  nextCursor: AUDIT_CURSOR_SCHEMA.nullable(),
  hasMore: z.boolean(),
}).strict().refine((page) => page.hasMore === (page.nextCursor !== null), {
  message: 'Audit page continuation must be internally consistent',
});
const AUDIT_FILTER_SCHEMA = z.object({
  householdId: UUID_SCHEMA,
  entityTypes: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  operations: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  cursor: AUDIT_CURSOR_SCHEMA.optional(),
}).strict();
const EXPORT_SEGMENT_SCHEMA: z.ZodType<CanonicalExportSegment> = z.object({
  id: UUID_SCHEMA,
  startMinute: z.number().int().min(0).max(1439),
  endMinute: z.number().int().min(0).max(1440),
  durationMinutes: POSITIVE_SAFE_INTEGER_SCHEMA,
  role: ROLE_SCHEMA,
  rateCentsPerHour: POSITIVE_SAFE_INTEGER_SCHEMA,
  createdAt: TIMESTAMP_SCHEMA,
}).strict();
const EXPORT_SHIFT_SCHEMA: z.ZodType<CanonicalExportShift> = z.object({
  id: UUID_SCHEMA,
  workDate: ISO_DATE_SCHEMA,
  status: z.enum(['draft', 'active', 'deleted']),
  createdBy: UUID_SCHEMA,
  createdAt: TIMESTAMP_SCHEMA,
  durationMinutes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  dueBackCents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  cashCents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  deductionCents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  grossWageCents: SAFE_INTEGER_SCHEMA,
  netRecordedEarningsCents: SAFE_INTEGER_SCHEMA,
  segments: z.array(EXPORT_SEGMENT_SCHEMA),
}).strict();
const EXPORT_LEDGER_SCHEMA: z.ZodType<CanonicalExportLedgerTransaction> = z.object({
  id: UUID_SCHEMA,
  effectiveDate: ISO_DATE_SCHEMA,
  kind: z.enum(['opening', 'payout', 'adjustment']),
  signedAmountCents: SAFE_INTEGER_SCHEMA,
  status: z.enum(['active', 'voided']),
  createdBy: UUID_SCHEMA.nullable(),
  createdAt: TIMESTAMP_SCHEMA,
}).strict();
const CANONICAL_EXPORT_DATASET_SCHEMA: z.ZodType<CanonicalExportDataset> = z.object({
  householdId: UUID_SCHEMA,
  shifts: z.array(EXPORT_SHIFT_SCHEMA),
  ledgerTransactions: z.array(EXPORT_LEDGER_SCHEMA),
}).strict();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseRpcResult<T>(result: unknown, schema: z.ZodType<T>, message: string): T {
  if (!isRecord(result) || !Object.hasOwn(result, 'data') || !Object.hasOwn(result, 'error') || result.error !== null) {
    throw new SettingsRepositoryError('unknown', message);
  }
  const parsed = schema.safeParse(result.data);
  if (!parsed.success) {
    throw new SettingsRepositoryError('unknown', message);
  }
  return parsed.data;
}

export async function createWageRate(input: CreateWageRateInput): Promise<WageRate> {
  const parsedInput = CREATE_WAGE_RATE_SCHEMA.safeParse(input);
  if (!parsedInput.success) {
    throw new SettingsRepositoryError('invalid-command', 'Wage rate details are invalid.');
  }

  let result: unknown;
  try {
    result = await supabase.rpc('create_wage_rate', { p_command: parsedInput.data });
  } catch {
    throw new SettingsRepositoryError('unknown', 'Unable to confirm that this wage rate was saved. Please retry.');
  }

  if (isRecord(result) && Object.hasOwn(result, 'error') && result.error !== null && isDefinitiveRpcRejection(result)) {
    throw new SettingsRepositoryError('rejected', 'Unable to save this wage rate. Review the effective date and try again.');
  }
  return parseRpcResult(result, WAGE_RATE_SCHEMA, 'Unable to confirm that this wage rate was saved. Please retry.');
}

export async function listWageRates(householdId: UUID): Promise<WageRate[]> {
  if (!UUID_SCHEMA.safeParse(householdId).success) {
    throw new SettingsRepositoryError('invalid-command', 'Wage rate details are invalid.');
  }
  let result: unknown;
  try {
    result = await supabase.rpc('list_wage_rates', { p_household_id: householdId });
  } catch {
    throw new SettingsRepositoryError('unknown', 'Unable to load wage rates. Please refresh.');
  }
  return parseRpcResult(result, z.array(WAGE_RATE_SCHEMA), 'Unable to load wage rates. Please refresh.');
}

export async function listHouseholdMembers(householdId: UUID): Promise<HouseholdMember[]> {
  if (!UUID_SCHEMA.safeParse(householdId).success) {
    throw new SettingsRepositoryError('invalid-command', 'Household member details are invalid.');
  }
  let result: unknown;
  try {
    result = await supabase.rpc('list_household_members', { p_household_id: householdId });
  } catch {
    throw new SettingsRepositoryError('unknown', 'Unable to load household members. Please refresh.');
  }
  return parseRpcResult(result, z.array(HOUSEHOLD_MEMBER_SCHEMA), 'Unable to load household members. Please refresh.');
}

export async function listAuditEvents(filter: AuditFilter): Promise<AuditPage> {
  const parsedFilter = AUDIT_FILTER_SCHEMA.safeParse(filter);
  if (!parsedFilter.success) {
    throw new SettingsRepositoryError('invalid-command', 'Audit filters are invalid.');
  }
  const value = parsedFilter.data;
  let result: unknown;
  try {
    const params = {
      p_household_id: value.householdId,
      p_entity_types: value.entityTypes ?? [],
      p_operations: value.operations ?? [],
      p_limit: value.limit ?? 100,
    };
    result = await supabase.rpc('list_audit_events', value.cursor
      ? {
        ...params,
        p_cursor_created_at: value.cursor.createdAt,
        p_cursor_id: value.cursor.id,
      }
      : params);
  } catch {
    throw new SettingsRepositoryError('unknown', 'Unable to load audit history. Please refresh.');
  }
  return parseRpcResult(result, AUDIT_PAGE_SCHEMA, 'Unable to load audit history. Please refresh.');
}

export async function getCanonicalExportDataset(householdId: UUID): Promise<CanonicalExportDataset> {
  if (!UUID_SCHEMA.safeParse(householdId).success) {
    throw new SettingsRepositoryError('invalid-command', 'Export details are invalid.');
  }
  let result: unknown;
  try {
    result = await supabase.rpc('get_canonical_export_dataset', { p_household_id: householdId });
  } catch {
    throw new SettingsRepositoryError('unknown', 'Unable to prepare the export. Please refresh and try again.');
  }
  return parseRpcResult(result, CANONICAL_EXPORT_DATASET_SCHEMA, 'Unable to prepare the export. Please refresh and try again.');
}
