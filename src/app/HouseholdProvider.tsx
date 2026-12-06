import { ReactNode, createContext, useContext, useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase } from '../db/client';
import { shiftDetail } from '../db/shiftQueries';
import { subscribeHouseholdChanges, type HouseholdChange } from '../db/realtime';
import { TransientState } from '../ui/RouteIllustration';

/* eslint-disable react-refresh/only-export-components */

type Household = {
  householdId: string;
  role: 'owner' | 'editor';
  userId: string;
};

type HouseholdMembership = Omit<Household, 'userId'>;

type HouseholdProviderProps = {
  children: ReactNode;
  userId: string;
};

class HouseholdAccessError extends Error {}

const HouseholdContext = createContext<Household | null>(null);

const householdQueryKeys = {
  shift: (householdId: string, entityId: string) => [
    ['shifts', householdId],
    ['home-report', householdId],
    ['home-week-due-back', householdId],
    ['analytics', householdId],
    ['payouts', householdId],
    ['planned-shifts', householdId],
    shiftDetail(householdId, entityId),
    ['settings', 'audit', householdId],
  ],
  ledger_transaction: (householdId: string) => [
    ['payouts', householdId],
    ['home-report', householdId],
    ['home-week-due-back', householdId],
    ['analytics', householdId],
    ['shifts', householdId],
    ['shift', householdId],
    ['settings', 'audit', householdId],
  ],
};

async function resolveHousehold(userId: string): Promise<HouseholdMembership> {
  const { data, error } = await supabase
    .from('household_members')
    .select('household_id, role')
    .eq('user_id', userId)
    .in('role', ['owner', 'editor'])
    .order('created_at', { ascending: true })
    .limit(2);

  if (error) {
    throw new Error('Unable to resolve household access.');
  }

  if (data.length !== 1) {
    throw new HouseholdAccessError('A signed-in account must have exactly one household membership.');
  }

  const membership = data[0];
  if (membership.role !== 'owner' && membership.role !== 'editor') {
    throw new HouseholdAccessError('The household membership does not grant application access.');
  }

  return { householdId: membership.household_id, role: membership.role };
}

function invalidateAffectedQueries(
  change: HouseholdChange,
  householdId: string,
  invalidateQueries: (filters: { queryKey: readonly string[] }) => Promise<void>,
) {
  const keys = change.entityType === 'shift' ? householdQueryKeys.shift(householdId, change.entityId)
    : change.entityType === 'ledger_transaction' ? householdQueryKeys.ledger_transaction(householdId) : [];
  keys.forEach((queryKey) => {
    void invalidateQueries({ queryKey });
  });
}

export function HouseholdProvider({ children, userId }: HouseholdProviderProps) {
  const queryClient = useQueryClient();
  const membership = useQuery({
    queryKey: ['membership', userId],
    queryFn: () => resolveHousehold(userId),
  });
  const householdId = membership.data?.householdId;

  useEffect(() => {
    if (!householdId) return;

    return subscribeHouseholdChanges(householdId, (change) => {
      invalidateAffectedQueries(change, householdId, queryClient.invalidateQueries.bind(queryClient));
    }, () => {
      void queryClient.refetchQueries({
        type: 'active',
        predicate: ({ queryKey }) => (queryKey[0] === 'settings' ? queryKey[2] : queryKey[1]) === householdId
          && queryKey[0] !== 'membership',
      });
    });
  }, [householdId, queryClient]);

  if (membership.isPending) {
    return (
      <main className="auth-gate">
        <TransientState kind="loading">
          <p role="status">Loading your household…</p>
        </TransientState>
      </main>
    );
  }

  if (membership.isError) {
    const message = membership.error instanceof HouseholdAccessError
      ? 'Access unavailable. Your account is not linked to a TipLedger household.'
      : 'Unable to resolve household access. Please try again.';
    return (
      <main className="auth-gate">
        <TransientState kind="error">
          <p role="alert">{message}</p>
        </TransientState>
      </main>
    );
  }

  return <HouseholdContext.Provider value={{ ...membership.data, userId }}>{children}</HouseholdContext.Provider>;
}

export function useHousehold(): Household {
  const household = useContext(HouseholdContext);

  if (!household) {
    throw new Error('useHousehold must be used inside HouseholdProvider.');
  }

  return household;
}
