import { useQuery } from '@tanstack/react-query';
import { listWageRates } from '../../db/settings';

// Shares the More page's cache key so adding a rate there refreshes the preview.
export function useWageRates(householdId: string) {
  return useQuery({
    queryKey: ['settings', 'wage-rates', householdId],
    queryFn: () => listWageRates(householdId),
  });
}
