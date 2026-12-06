import { useCallback, useMemo, useState } from 'react';
import type { Role } from '../../domain/types';
import { currentMonthRange, type DateRange } from './range';
import type { ReportFilter } from './types';

function isPlainDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) {
    return false;
  }
  const days = month === 2
    ? ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28)
    : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return day <= days;
}

export function hasValidReportRange(filter: Pick<ReportFilter, 'startDate' | 'endDate'>): boolean {
  return isPlainDate(filter.startDate) && isPlainDate(filter.endDate) && filter.startDate <= filter.endDate;
}

export function useReportFilters(householdId: string, now = new Date()) {
  const initialRange = useMemo(() => currentMonthRange(now), [now]);
  const [filter, setFilter] = useState<ReportFilter>(() => ({
    householdId,
    ...initialRange,
    roles: [],
  }));

  const setStartDate = useCallback((startDate: string) => {
    setFilter((current) => ({ ...current, householdId, startDate }));
  }, [householdId]);

  const setEndDate = useCallback((endDate: string) => {
    setFilter((current) => ({ ...current, householdId, endDate }));
  }, [householdId]);

  const setRange = useCallback((range: DateRange) => {
    setFilter((current) => ({ ...current, householdId, ...range }));
  }, [householdId]);

  const toggleRole = useCallback((role: Role) => {
    setFilter((current) => {
      const roles = current.roles.includes(role)
        ? current.roles.filter((existing) => existing !== role)
        : [...current.roles, role].sort() as Role[];
      return { ...current, householdId, roles };
    });
  }, [householdId]);

  const setRoles = useCallback((roles: Role[]) => {
    const uniqueRoles = [...new Set(roles)].sort() as Role[];
    setFilter((current) => ({ ...current, householdId, roles: uniqueRoles }));
  }, [householdId]);

  return { filter: { ...filter, householdId }, setStartDate, setEndDate, setRange, toggleRole, setRoles };
}
