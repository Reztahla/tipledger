import { z } from 'zod';
import type { Role } from '../domain/types';
import type { AnalyticsContributingShift, AnalyticsReport, ReportFilter, ReportSummary } from '../features/analytics/types';
import type { TaxYearSummary } from '../features/settings/taxYearPack';
import { supabase } from './client';

export type ReportingRepositoryErrorKind = 'invalid-filter' | 'rejected' | 'unknown';

export class ReportingRepositoryError extends Error {
  constructor(
    public readonly kind: ReportingRepositoryErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'ReportingRepositoryError';
  }
}

const UUID_CANONICAL_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_SCHEMA = z.string().regex(
  new RegExp(`^(?:${UUID_CANONICAL_PATTERN}|[0-9a-f]{32}|\\{${UUID_CANONICAL_PATTERN}\\})$`, 'i'),
  'Expected a PostgreSQL UUID',
);
const ROLE_SCHEMA = z.enum(['normal', 'supervisor']);
const SAFE_INTEGER_SCHEMA = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const NON_NEGATIVE_SAFE_INTEGER_SCHEMA = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

function isPlainDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1) {
    return false;
  }
  const maxDays = month === 2
    ? ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28)
    : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return day <= maxDays;
}

const ISO_DATE_SCHEMA = z.string().refine(isPlainDate, 'Expected a YYYY-MM-DD date');
const REPORT_FILTER_SCHEMA = z.object({
  householdId: UUID_SCHEMA,
  startDate: ISO_DATE_SCHEMA,
  endDate: ISO_DATE_SCHEMA,
  roles: z.array(ROLE_SCHEMA).max(2).refine((roles) => new Set(roles).size === roles.length, 'Roles must be unique'),
}).strict().refine((filter) => filter.startDate <= filter.endDate, {
  message: 'Start date must be on or before end date',
});

const RECENT_SHIFT_SCHEMA = z.object({
  id: UUID_SCHEMA,
  workDate: ISO_DATE_SCHEMA,
  roleKind: z.enum(['normal', 'supervisor', 'split']),
  durationMinutes: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  grossWageCents: SAFE_INTEGER_SCHEMA,
  totalTipCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  netRecordedEarningsCents: SAFE_INTEGER_SCHEMA,
}).strict();

// Top-level report objects strip unknown keys instead of rejecting them, so builds already
// installed on phones keep reading reports after the server adds a field. get_home_report's
// result is also analytics.summary, so this schema strips in both places. Nested rows stay strict.
const REPORT_SUMMARY_SCHEMA = z.object({
  durationMinutes: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  normalMinutes: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  supervisorMinutes: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  grossWageCents: SAFE_INTEGER_SCHEMA,
  deductionCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  netWageCents: SAFE_INTEGER_SCHEMA,
  dueBackCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  cashCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  totalTipCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  grossEarningsCents: SAFE_INTEGER_SCHEMA,
  netRecordedEarningsCents: SAFE_INTEGER_SCHEMA,
  shiftCount: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  tipsPerHourCents: SAFE_INTEGER_SCHEMA.nullable(),
  grossPerHourCents: SAFE_INTEGER_SCHEMA.nullable(),
  outstandingBalanceCents: SAFE_INTEGER_SCHEMA,
  recentShift: RECENT_SHIFT_SCHEMA.nullable(),
  rollingEarnings: z.array(z.object({
    date: ISO_DATE_SCHEMA,
    netRecordedEarningsCents: SAFE_INTEGER_SCHEMA,
  }).strict()).max(7),
}).superRefine((summary, context) => {
  if (summary.durationMinutes !== summary.normalMinutes + summary.supervisorMinutes) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['durationMinutes'], message: 'Role minutes must sum to report minutes' });
  }
  if (summary.totalTipCents !== summary.dueBackCents + summary.cashCents) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['totalTipCents'], message: 'Tip values must sum exactly' });
  }
  if (summary.netWageCents !== summary.grossWageCents - summary.deductionCents) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['netWageCents'], message: 'Net wage must include deductions' });
  }
  if (summary.grossEarningsCents !== summary.grossWageCents + summary.totalTipCents) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['grossEarningsCents'], message: 'Gross earnings must include total tips' });
  }
  if (summary.netRecordedEarningsCents !== summary.netWageCents + summary.totalTipCents) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['netRecordedEarningsCents'], message: 'Net earnings must include total tips' });
  }
  if (summary.durationMinutes === 0 && (summary.tipsPerHourCents !== null || summary.grossPerHourCents !== null)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['tipsPerHourCents'], message: 'Zero-minute reports require null ratios' });
  }
});

const MONTH_SCHEMA = z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/, 'Expected a YYYY-MM month');
const WEEKDAY_SCHEMA = z.union([
  z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6), z.literal(7),
]);
const CONTRIBUTING_SHIFT_SCHEMA: z.ZodType<AnalyticsContributingShift> = z.object({
  id: UUID_SCHEMA,
  workDate: ISO_DATE_SCHEMA,
  roleKind: z.enum(['normal', 'supervisor', 'split']),
  selectedMinutes: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  grossWageCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  deductionCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  dueBackCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  cashCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  totalTipCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  netRecordedEarningsCents: SAFE_INTEGER_SCHEMA,
}).strict().superRefine((shift, context) => {
  if (shift.totalTipCents !== shift.dueBackCents + shift.cashCents) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['totalTipCents'], message: 'Contributor tips must reconcile' });
  }
  if (shift.netRecordedEarningsCents !== shift.grossWageCents - shift.deductionCents + shift.totalTipCents) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['netRecordedEarningsCents'], message: 'Contributor net earnings must reconcile' });
  }
});
const ANALYTICS_REPORT_SCHEMA: z.ZodType<AnalyticsReport> = z.object({
  summary: REPORT_SUMMARY_SCHEMA,
  monthlyEarnings: z.array(z.object({
    month: MONTH_SCHEMA,
    grossWageCents: SAFE_INTEGER_SCHEMA,
    dueBackCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
    cashCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  }).strict()),
  hoursByRole: z.array(z.object({
    role: ROLE_SCHEMA,
    minutes: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  }).strict()).length(2).superRefine((points, context) => {
    if (points[0]?.role !== 'normal' || points[1]?.role !== 'supervisor') {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'Role hours must be normal then supervisor' });
    }
  }),
  cumulativeEarnings: z.array(z.object({
    date: ISO_DATE_SCHEMA,
    netRecordedEarningsCents: SAFE_INTEGER_SCHEMA,
  }).strict()),
  bestDays: z.array(z.object({
    weekday: WEEKDAY_SCHEMA,
    averageEarningsCents: SAFE_INTEGER_SCHEMA,
    tipsPerHourCents: SAFE_INTEGER_SCHEMA,
  }).strict()),
  payoutStatus: z.array(z.object({
    date: ISO_DATE_SCHEMA,
    accruedCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
    paidCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
    creditCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
    balanceCents: SAFE_INTEGER_SCHEMA,
  }).strict()),
  contributingShifts: z.array(CONTRIBUTING_SHIFT_SCHEMA),
  // Optional so this build still reads a database without the field.
  firstActiveWorkDate: ISO_DATE_SCHEMA.nullable().optional(),
}).superRefine((analytics, context) => {
  const requireOrdered = (values: string[], path: string) => {
    if (values.some((value, index) => index > 0 && values[index - 1]! >= value)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [path], message: `${path} points must be ordered and unique` });
    }
  };
  requireOrdered(analytics.monthlyEarnings.map((point) => point.month), 'monthlyEarnings');
  requireOrdered(analytics.cumulativeEarnings.map((point) => point.date), 'cumulativeEarnings');
  requireOrdered(analytics.payoutStatus.map((point) => point.date), 'payoutStatus');
  if (analytics.bestDays.some((point, index) => index > 0 && analytics.bestDays[index - 1]!.weekday >= point.weekday)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['bestDays'], message: 'Best-day points must be ordered and unique' });
  }
  if (analytics.contributingShifts.some((shift, index) => {
    const prior = analytics.contributingShifts[index - 1];
    return index > 0 && prior !== undefined && `${prior.workDate}/${prior.id}` >= `${shift.workDate}/${shift.id}`;
  })) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['contributingShifts'], message: 'Contributors must be ordered and unique' });
  }

  const sum = (field: keyof Pick<AnalyticsContributingShift,
    'selectedMinutes' | 'grossWageCents' | 'deductionCents' | 'dueBackCents' | 'cashCents' | 'totalTipCents' | 'netRecordedEarningsCents'
  >) => analytics.contributingShifts.reduce((total, shift) => total + BigInt(shift[field]), 0n);
  const reconciliations: Array<[keyof typeof analytics.summary, bigint, string]> = [
    ['durationMinutes', sum('selectedMinutes'), 'Contributor minutes must reconcile'],
    ['grossWageCents', sum('grossWageCents'), 'Contributor wages must reconcile'],
    ['deductionCents', sum('deductionCents'), 'Contributor deductions must reconcile'],
    ['dueBackCents', sum('dueBackCents'), 'Contributor due-back tips must reconcile'],
    ['cashCents', sum('cashCents'), 'Contributor cash tips must reconcile'],
    ['totalTipCents', sum('totalTipCents'), 'Contributor tips must reconcile'],
    ['netRecordedEarningsCents', sum('netRecordedEarningsCents'), 'Contributor net earnings must reconcile'],
  ];
  for (const [field, contributorTotal, message] of reconciliations) {
    if (contributorTotal !== BigInt(analytics.summary[field] as number)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['contributingShifts'], message });
    }
  }
});

function isResult(value: unknown): value is { data: unknown; error: unknown } {
  return typeof value === 'object'
    && value !== null
    && Object.hasOwn(value, 'data')
    && Object.hasOwn(value, 'error');
}

function isDefinitiveRpcError(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && (typeof (error as Record<string, unknown>).code === 'string' || typeof (error as Record<string, unknown>).status === 'number');
}

export async function getSummary(filter: ReportFilter): Promise<ReportSummary> {
  const parsed = REPORT_FILTER_SCHEMA.safeParse(filter);
  if (!parsed.success) {
    throw new ReportingRepositoryError('invalid-filter', 'Report filters are invalid.');
  }

  let result: unknown;
  try {
    result = await supabase.rpc('get_home_report', {
      p_household_id: parsed.data.householdId,
      p_start_date: parsed.data.startDate,
      p_end_date: parsed.data.endDate,
      p_roles: parsed.data.roles as Role[],
    });
  } catch {
    throw new ReportingRepositoryError('unknown', 'Unable to load the home report. Please refresh.');
  }

  if (!isResult(result)) {
    throw new ReportingRepositoryError('unknown', 'Unable to load the home report. Please refresh.');
  }
  if (result.error !== null) {
    throw new ReportingRepositoryError(
      isDefinitiveRpcError(result.error) ? 'rejected' : 'unknown',
      'Unable to load the home report. Please refresh.',
    );
  }

  const report = REPORT_SUMMARY_SCHEMA.safeParse(result.data);
  if (!report.success) {
    throw new ReportingRepositoryError('unknown', 'Unable to load the home report. Please refresh.');
  }
  return report.data;
}

export async function getAnalyticsReport(filter: ReportFilter): Promise<AnalyticsReport> {
  const parsed = REPORT_FILTER_SCHEMA.safeParse(filter);
  if (!parsed.success) {
    throw new ReportingRepositoryError('invalid-filter', 'Report filters are invalid.');
  }

  let result: unknown;
  try {
    result = await supabase.rpc('get_analytics_report', {
      p_household_id: parsed.data.householdId,
      p_start_date: parsed.data.startDate,
      p_end_date: parsed.data.endDate,
      p_roles: parsed.data.roles as Role[],
    });
  } catch {
    throw new ReportingRepositoryError('unknown', 'Unable to load analytics. Please refresh.');
  }

  if (!isResult(result)) {
    throw new ReportingRepositoryError('unknown', 'Unable to load analytics. Please refresh.');
  }
  if (result.error !== null) {
    throw new ReportingRepositoryError(
      isDefinitiveRpcError(result.error) ? 'rejected' : 'unknown',
      'Unable to load analytics. Please refresh.',
    );
  }

  const analytics = ANALYTICS_REPORT_SCHEMA.safeParse(result.data);
  if (!analytics.success) {
    throw new ReportingRepositoryError('unknown', 'Unable to load analytics. Please refresh.');
  }
  return analytics.data;
}

const TAX_YEAR_FILTER_SCHEMA = z.object({
  householdId: UUID_SCHEMA,
  year: z.number().int().min(1).max(9999),
}).strict();

const TAX_YEAR_MONTH_SCHEMA = z.object({
  month: MONTH_SCHEMA,
  normalMinutes: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  supervisorMinutes: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  totalMinutes: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  normalGrossWageCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  supervisorGrossWageCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  totalGrossWageCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  cashTipsCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  dueBackAccruedCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  deductionsCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  payoutsReceivedCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  adjustmentsCents: SAFE_INTEGER_SCHEMA,
}).strict().superRefine((month, context) => {
  if (month.totalMinutes !== month.normalMinutes + month.supervisorMinutes) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['totalMinutes'], message: 'Role minutes must sum to total minutes' });
  }
  if (month.totalGrossWageCents !== month.normalGrossWageCents + month.supervisorGrossWageCents) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['totalGrossWageCents'], message: 'Role wages must sum to total wages' });
  }
});

const TAX_YEAR_ANNUAL_SCHEMA = z.object({
  normalMinutes: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  supervisorMinutes: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  totalMinutes: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  normalGrossWageCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  supervisorGrossWageCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  totalGrossWageCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  cashTipsCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  dueBackAccruedCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  deductionsCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  payoutsReceivedCents: NON_NEGATIVE_SAFE_INTEGER_SCHEMA,
  adjustmentsCents: SAFE_INTEGER_SCHEMA,
  yearEndBalanceCents: SAFE_INTEGER_SCHEMA,
}).strict();

const TAX_YEAR_PAYOUT_EVENT_SCHEMA = z.object({
  effectiveOn: ISO_DATE_SCHEMA,
  kind: z.enum(['payout', 'adjustment']),
  amountCents: SAFE_INTEGER_SCHEMA,
  note: z.string().nullable(),
}).strict();

const TAX_YEAR_SUMMARY_SCHEMA: z.ZodType<TaxYearSummary> = z.object({
  year: z.number().int().min(1).max(9999),
  months: z.array(TAX_YEAR_MONTH_SCHEMA),
  annual: TAX_YEAR_ANNUAL_SCHEMA,
  payoutEvents: z.array(TAX_YEAR_PAYOUT_EVENT_SCHEMA),
  firstActiveWorkDate: ISO_DATE_SCHEMA.nullable().optional(),
  firstLedgerDate: ISO_DATE_SCHEMA.nullable().optional(),
}).superRefine((summary, context) => {
  const monthKeys = summary.months.map((point) => point.month);
  if (monthKeys.some((value, index) => index > 0 && monthKeys[index - 1]! >= value)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['months'], message: 'Tax year months must be ordered and unique' });
  }
  const sum = (field: keyof Pick<
    TaxYearSummary['months'][number],
    | 'normalMinutes'
    | 'supervisorMinutes'
    | 'totalMinutes'
    | 'normalGrossWageCents'
    | 'supervisorGrossWageCents'
    | 'totalGrossWageCents'
    | 'cashTipsCents'
    | 'dueBackAccruedCents'
    | 'deductionsCents'
    | 'payoutsReceivedCents'
    | 'adjustmentsCents'
  >) => summary.months.reduce((total, point) => total + BigInt(point[field]), 0n);

  const fields = [
    'normalMinutes',
    'supervisorMinutes',
    'totalMinutes',
    'normalGrossWageCents',
    'supervisorGrossWageCents',
    'totalGrossWageCents',
    'cashTipsCents',
    'dueBackAccruedCents',
    'deductionsCents',
    'payoutsReceivedCents',
    'adjustmentsCents',
  ] as const;

  for (const field of fields) {
    if (sum(field) !== BigInt(summary.annual[field])) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['annual', field], message: `${field} must reconcile with monthly rows` });
    }
  }
});

export async function getTaxYearSummary(filter: { householdId: string; year: number }): Promise<TaxYearSummary> {
  const parsed = TAX_YEAR_FILTER_SCHEMA.safeParse(filter);
  if (!parsed.success) {
    throw new ReportingRepositoryError('invalid-filter', 'Tax year filters are invalid.');
  }

  let result: unknown;
  try {
    result = await supabase.rpc('get_tax_year_summary', {
      p_household_id: parsed.data.householdId,
      p_year: parsed.data.year,
    });
  } catch {
    throw new ReportingRepositoryError('unknown', 'Unable to load the tax year summary. Please refresh.');
  }

  if (!isResult(result)) {
    throw new ReportingRepositoryError('unknown', 'Unable to load the tax year summary. Please refresh.');
  }
  if (result.error !== null) {
    throw new ReportingRepositoryError(
      isDefinitiveRpcError(result.error) ? 'rejected' : 'unknown',
      'Unable to load the tax year summary. Please refresh.',
    );
  }

  const summary = TAX_YEAR_SUMMARY_SCHEMA.safeParse(result.data);
  if (!summary.success) {
    throw new ReportingRepositoryError('unknown', 'Unable to load the tax year summary. Please refresh.');
  }
  return summary.data;
}
