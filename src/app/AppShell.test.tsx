import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { act } from 'react';
import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type AuthListener = (event: AuthChangeEvent, session: Session | null) => void;
type MembershipRow = { household_id: string; role: string };

const authSubscription = vi.hoisted(() => ({ unsubscribe: vi.fn() }));
const membershipQuery = vi.hoisted(() => ({
  select: vi.fn(),
  eq: vi.fn(),
  in: vi.fn(),
  order: vi.fn(),
  limit: vi.fn(),
}));
const supabase = vi.hoisted(() => ({
  auth: {
    getSession: vi.fn(),
    onAuthStateChange: vi.fn(),
  },
  from: vi.fn(),
}));
const realtime = vi.hoisted(() => ({
  subscribeHouseholdChanges: vi.fn(),
}));

vi.mock('../db/client', () => ({ supabase }));
vi.mock('../db/realtime', () => realtime);

import { App } from './App';
import { HouseholdProvider, useHousehold } from './HouseholdProvider';

const householdId = '00000000-0000-0000-0000-000000000100';
const signedInSession = {
  user: { id: '00000000-0000-0000-0000-000000000001' },
} as unknown as Session;

function HouseholdProbe() {
  const household = useHousehold();
  return <output>{`${household.householdId}:${household.role}`}</output>;
}

describe('application shell', () => {
  let authListener: AuthListener | undefined;
  let membershipUserId = '';
  let membershipsByUser: Record<string, MembershipRow[]>;

  beforeEach(() => {
    vi.clearAllMocks();
    authListener = undefined;
    membershipUserId = '';
    membershipsByUser = {};
    membershipQuery.select.mockReturnValue(membershipQuery);
    membershipQuery.eq.mockImplementation((column: string, value: string) => {
      if (column === 'user_id') {
        membershipUserId = value;
      }
      return membershipQuery;
    });
    membershipQuery.in.mockReturnValue(membershipQuery);
    membershipQuery.order.mockReturnValue(membershipQuery);
    membershipQuery.limit.mockImplementation(() => Promise.resolve({
      data: membershipsByUser[membershipUserId] ?? [],
      error: null,
    }));
    supabase.from.mockReturnValue(membershipQuery);
    supabase.auth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    supabase.auth.onAuthStateChange.mockImplementation((listener: AuthListener) => {
      authListener = listener;
      return { data: { subscription: authSubscription } };
    });
    realtime.subscribeHouseholdChanges.mockReturnValue(vi.fn());
    window.history.replaceState({}, '', '/');
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('shows only the sign-in gate to signed-out visitors', async () => {
    render(<App />);

    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });

  it('resolves a signed-in member into the five-route household shell', async () => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: signedInSession }, error: null });
    membershipQuery.limit.mockResolvedValue({
      data: [{ household_id: householdId, role: 'owner' }],
      error: null,
    });

    render(<App />);

    expect(await screen.findByRole('heading', { name: 'Home' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Home' })).toHaveAttribute('href', '/');
    expect(screen.getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Calendar' })).toHaveAttribute('href', '/calendar');
    expect(screen.getByRole('link', { name: 'Calendar' })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('navigation', { name: 'Primary' }).querySelectorAll('svg.nav-icon')).toHaveLength(5);
    expect(screen.getByRole('link', { name: 'Analytics' })).toHaveAttribute('href', '/analytics');
    expect(screen.getByRole('link', { name: 'Payouts' })).toHaveAttribute('href', '/payouts');
    expect(screen.getByRole('link', { name: 'More' })).toHaveAttribute('href', '/more');
  });

  it('resolves one eligible editor even when a viewer membership also exists', async () => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: signedInSession }, error: null });
    membershipQuery.limit.mockResolvedValue({
      data: [{ household_id: householdId, role: 'editor' }],
      error: null,
    });

    render(<App />);

    expect(await screen.findByRole('heading', { name: 'Home' })).toBeVisible();
    expect(membershipQuery.in).toHaveBeenCalledWith('role', ['owner', 'editor']);
  });

  it('shows a deterministic access error instead of inventing a household', async () => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: signedInSession }, error: null });

    render(<App />);

    expect(
      await screen.findByText('Access unavailable. Your account is not linked to a TipLedger household.'),
    ).toBeVisible();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });

  it.each([
    ['has no eligible membership', []],
    ['only has a viewer membership returned defensively', [{ household_id: householdId, role: 'viewer' }]],
    [
      'has multiple eligible memberships',
      [
        { household_id: householdId, role: 'owner' },
        { household_id: '00000000-0000-0000-0000-000000000101', role: 'editor' },
      ],
    ],
  ] as Array<[string, MembershipRow[]]>)('shows deterministic access denial when the account %s', async (_case, data) => {
    supabase.auth.getSession.mockResolvedValue({ data: { session: signedInSession }, error: null });
    membershipQuery.limit.mockResolvedValue({ data, error: null });

    render(<App />);

    expect(
      await screen.findByText('Access unavailable. Your account is not linked to a TipLedger household.'),
    ).toBeVisible();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  });

  it('tears down the previous household subscription after sign-out and resolves the next signed-in user', async () => {
    const secondUserId = '00000000-0000-0000-0000-000000000002';
    const secondHouseholdId = '00000000-0000-0000-0000-000000000200';
    const secondSession = { user: { id: secondUserId } } as unknown as Session;
    const firstUnsubscribe = vi.fn();
    const secondUnsubscribe = vi.fn();
    membershipsByUser = {
      [signedInSession.user.id]: [{ household_id: householdId, role: 'owner' }],
      [secondUserId]: [{ household_id: secondHouseholdId, role: 'editor' }],
    };
    supabase.auth.getSession.mockResolvedValue({ data: { session: signedInSession }, error: null });
    realtime.subscribeHouseholdChanges.mockImplementation((id: string) => (
      id === householdId ? firstUnsubscribe : secondUnsubscribe
    ));

    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Home' })).toBeVisible();
    await waitFor(() => expect(realtime.subscribeHouseholdChanges).toHaveBeenCalledWith(householdId, expect.any(Function), expect.any(Function)));

    act(() => authListener?.('SIGNED_OUT', null));
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible();
    expect(firstUnsubscribe).toHaveBeenCalledOnce();

    act(() => authListener?.('SIGNED_IN', secondSession));
    expect(await screen.findByRole('heading', { name: 'Home' })).toBeVisible();
    await waitFor(() => expect(membershipQuery.eq).toHaveBeenCalledWith('user_id', secondUserId));
    expect(realtime.subscribeHouseholdChanges).toHaveBeenCalledWith(secondHouseholdId, expect.any(Function), expect.any(Function));
  });

  it('invalidates only the affected household queries after a shift event', async () => {
    membershipQuery.limit.mockResolvedValue({
      data: [{ household_id: householdId, role: 'editor' }],
      error: null,
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');
    const otherShiftKey = ['shift', householdId, '00000000-0000-0000-0000-000000000201'];
    queryClient.setQueryData(otherShiftKey, { cached: true });
    let onChange: ((change: { entityType: string; entityId: string; version: number }) => void) | undefined;
    realtime.subscribeHouseholdChanges.mockImplementation(
      (_id: string, callback: (change: { entityType: string; entityId: string; version: number }) => void) => {
      onChange = callback;
      return vi.fn();
      },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <HouseholdProvider userId={signedInSession.user.id}>
          <HouseholdProbe />
        </HouseholdProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(`${householdId}:editor`)).toBeVisible();
    act(() => onChange?.({ entityType: 'shift', entityId: '00000000-0000-0000-0000-000000000200', version: 4 }));

    await waitFor(() => expect(invalidateQueries).toHaveBeenCalledTimes(8));
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['shifts', householdId] });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['planned-shifts', householdId] });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['home-report', householdId] });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['home-week-due-back', householdId] });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['analytics', householdId] });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['payouts', householdId] });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['shift', householdId, '00000000-0000-0000-0000-000000000200'] });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['settings', 'audit', householdId] });
    expect(invalidateQueries).not.toHaveBeenCalledWith({ queryKey: ['membership', householdId] });
    expect(queryClient.getQueryState(otherShiftKey)?.isInvalidated).toBe(false);
  });

  it('refetches active queries for the current household on realtime reconnect', async () => {
    membershipQuery.limit.mockResolvedValue({ data: [{ household_id: householdId, role: 'editor' }], error: null });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const currentQuery = vi.fn().mockResolvedValue('current');
    const auditQuery = vi.fn().mockResolvedValue('audit');
    const otherHouseholdQuery = vi.fn().mockResolvedValue('other');
    const inactiveQuery = vi.fn().mockResolvedValue('inactive');

    function ActiveQueries() {
      const current = useQuery({ queryKey: ['payouts', householdId], queryFn: currentQuery });
      const audit = useQuery({ queryKey: ['settings', 'audit', householdId], queryFn: auditQuery });
      const other = useQuery({ queryKey: ['payouts', 'another-household'], queryFn: otherHouseholdQuery });
      return <output>{[current.data, audit.data, other.data].join(' ')}</output>;
    }

    await queryClient.fetchQuery({ queryKey: ['analytics', householdId], queryFn: inactiveQuery });
    render(
      <QueryClientProvider client={queryClient}>
        <HouseholdProvider userId={signedInSession.user.id}><ActiveQueries /></HouseholdProvider>
      </QueryClientProvider>,
    );
    await screen.findByText('current audit other');
    act(() => realtime.subscribeHouseholdChanges.mock.calls[0][2]());
    await waitFor(() => expect(currentQuery).toHaveBeenCalledTimes(2));
    expect(auditQuery).toHaveBeenCalledTimes(2);
    expect(otherHouseholdQuery).toHaveBeenCalledOnce();
    expect(inactiveQuery).toHaveBeenCalledOnce();
  });

  it.each([1, 2, 3])('invalidates ledger-dependent caches for a ledger broadcast at version %i', async (version) => {
    membershipQuery.limit.mockResolvedValue({
      data: [{ household_id: householdId, role: 'editor' }],
      error: null,
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const affectedKeys = [
      ['payouts', householdId],
      ['payouts', householdId, 'allocations'],
      ['home-report', householdId, '2026-08-01', '2026-08-31', []],
      ['home-week-due-back', householdId, '2026-08-03', '2026-08-09'],
      ['analytics', householdId, '2026-08-01', '2026-08-31', []],
      ['analytics', householdId, 'tax-year-summary', 2026],
      ['shifts', householdId, { payoutState: 'unpaid' }],
      ['shift', householdId, '00000000-0000-0000-0000-000000000200'],
      ['settings', 'audit', householdId, 'ledger_transaction', 'all'],
    ];
    const unaffectedKeys = [
      ['payouts', '00000000-0000-0000-0000-000000000999', 'allocations'],
      ['settings', 'wage-rates', householdId],
      ['planned-shifts', householdId],
    ];
    for (const key of [...affectedKeys, ...unaffectedKeys]) {
      queryClient.setQueryData(key, { cached: true });
    }

    render(
      <QueryClientProvider client={queryClient}>
        <HouseholdProvider userId={signedInSession.user.id}>
          <HouseholdProbe />
        </HouseholdProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText(`${householdId}:editor`)).toBeVisible();
    await waitFor(() => expect(realtime.subscribeHouseholdChanges).toHaveBeenCalledWith(householdId, expect.any(Function), expect.any(Function)));
    const onChange = realtime.subscribeHouseholdChanges.mock.calls[0][1];
    act(() => onChange({ entityType: 'ledger_transaction', entityId: '00000000-0000-0000-0000-000000000300', version }));

    for (const key of affectedKeys) {
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    }
    for (const key of unaffectedKeys) {
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
    }

    const invalidateQueries = vi.spyOn(queryClient, 'invalidateQueries');
    act(() => onChange({ entityType: 'unknown', entityId: '00000000-0000-0000-0000-000000000300', version }));
    expect(invalidateQueries).not.toHaveBeenCalled();
    queryClient.clear();
  });
});
