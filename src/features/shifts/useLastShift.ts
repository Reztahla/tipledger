import { useQuery } from '@tanstack/react-query';
import { listShiftDetails } from '../../db/shiftQueries';
import { addCalendarDays, edmontonShiftDate } from '../analytics/range';
import { LAST_SHIFT_LOOKBACK_DAYS, lastShiftCopy } from './lastShift';

// Under ['shifts', householdId], so realtime shift changes and saves refresh it.
export function useLastShift(householdId: string, enabled: boolean) {
  const endDate = edmontonShiftDate();
  const startDate = addCalendarDays(endDate, -(LAST_SHIFT_LOOKBACK_DAYS - 1));
  return useQuery({
    queryKey: ['shifts', householdId, 'last-shift', startDate, endDate],
    queryFn: async () => lastShiftCopy(await listShiftDetails({
      householdId,
      startDate,
      endDate,
      roles: [],
      payoutState: 'all',
      provenance: 'all',
      status: 'active',
    })),
    enabled,
  });
}
