import type { Role } from '../../domain/types';

export type ReportFilter = {
  householdId: string;
  startDate: string;
  endDate: string;
  roles: Role[];
};

export type RecentShift = {
  id: string;
  workDate: string;
  roleKind: Role | 'split';
  durationMinutes: number;
  grossWageCents: number;
  totalTipCents: number;
  netRecordedEarningsCents: number;
};

export type RollingEarningsPoint = {
  date: string;
  netRecordedEarningsCents: number;
};

export type ReportSummary = {
  durationMinutes: number;
  normalMinutes: number;
  supervisorMinutes: number;
  grossWageCents: number;
  deductionCents: number;
  netWageCents: number;
  dueBackCents: number;
  cashCents: number;
  totalTipCents: number;
  grossEarningsCents: number;
  netRecordedEarningsCents: number;
  shiftCount: number;
  tipsPerHourCents: number | null;
  grossPerHourCents: number | null;
  outstandingBalanceCents: number;
  recentShift: RecentShift | null;
  rollingEarnings: RollingEarningsPoint[];
};

export type MonthlyEarningsPoint = {
  month: string;
  grossWageCents: number;
  dueBackCents: number;
  cashCents: number;
};

export type RoleHoursPoint = {
  role: Role;
  minutes: number;
};

/** Cumulative net recorded earnings at each actual work date. */
export type CumulativeEarningsPoint = {
  date: string;
  netRecordedEarningsCents: number;
};

export type BestDayPoint = {
  weekday: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  averageEarningsCents: number;
  tipsPerHourCents: number;
};

export type PayoutStatusPoint = {
  date: string;
  accruedCents: number;
  paidCents: number;
  creditCents: number;
  balanceCents: number;
};

/**
 * One server-authoritative allocated shift from the same report snapshot.
 * For a one-role report, the money is the canonical allocation for that role;
 * callers must not attempt to recompute split amounts in the browser.
 */
export type AnalyticsContributingShift = {
  id: string;
  workDate: string;
  roleKind: Role | 'split';
  selectedMinutes: number;
  grossWageCents: number;
  deductionCents: number;
  dueBackCents: number;
  cashCents: number;
  totalTipCents: number;
  netRecordedEarningsCents: number;
};

export type AnalyticsReport = {
  summary: ReportSummary;
  monthlyEarnings: MonthlyEarningsPoint[];
  hoursByRole: RoleHoursPoint[];
  cumulativeEarnings: CumulativeEarningsPoint[];
  bestDays: BestDayPoint[];
  payoutStatus: PayoutStatusPoint[];
  contributingShifts: AnalyticsContributingShift[];
  /** The household's first active shift, regardless of the requested range; absent before the migration. */
  firstActiveWorkDate?: string | null;
};
