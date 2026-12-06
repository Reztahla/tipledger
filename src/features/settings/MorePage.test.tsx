import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  signOut: vi.fn(),
  clearAllDraftRecords: vi.fn(),
  listWageRates: vi.fn(),
  listHouseholdMembers: vi.fn(),
  listAuditEvents: vi.fn(),
  getCanonicalExportDataset: vi.fn(),
  downloadCsv: vi.fn(),
  exportCanonicalCsv: vi.fn(),
}));

vi.mock('./downloadCsv', () => ({ downloadCsv: mocks.downloadCsv }));
vi.mock('./exportCsv', () => ({ exportCanonicalCsv: mocks.exportCanonicalCsv }));

vi.mock('../../app/HouseholdProvider', () => ({
  useHousehold: () => ({
    householdId: '00000000-0000-0000-0000-000000000100',
    role: 'owner',
    userId: '00000000-0000-0000-0000-000000000001',
  }),
}));

vi.mock('../../db/client', () => ({
  supabase: {
    auth: {
      signOut: mocks.signOut,
    },
  },
}));

vi.mock('../../offline/db', () => ({
  clearAllDraftRecords: mocks.clearAllDraftRecords,
}));

vi.mock('../../db/settings', () => ({
  getCanonicalExportDataset: mocks.getCanonicalExportDataset,
  listAuditEvents: mocks.listAuditEvents,
  listHouseholdMembers: mocks.listHouseholdMembers,
  listWageRates: mocks.listWageRates,
}));

vi.mock('../schedule/ScheduleSyncSection', () => ({
  ScheduleSyncSection: () => null,
}));
vi.mock('./ThemeSection', () => ({
  ThemeSection: () => null,
}));
vi.mock('./TaxFilingPack', () => ({
  TaxFilingPack: () => null,
}));

import { recordAuthSession } from '../../auth/sessionGeneration';
import { MorePage } from './MorePage';

const USER_ID = '00000000-0000-0000-0000-000000000001';
const OTHER_USER_ID = '00000000-0000-0000-0000-000000000002';

function renderMorePage(queryClient: QueryClient) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MorePage />
    </QueryClientProvider>,
  );
}

describe('MorePage sign-out', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.signOut.mockResolvedValue({ error: null });
    mocks.clearAllDraftRecords.mockResolvedValue('cleared');
    mocks.downloadCsv.mockReturnValue(true);
    mocks.exportCanonicalCsv.mockReturnValue('synthetic,csv\n');
    recordAuthSession('SIGNED_OUT', null);
    recordAuthSession('SIGNED_IN', USER_ID);
    mocks.listWageRates.mockResolvedValue([]);
    mocks.listHouseholdMembers.mockResolvedValue([]);
    mocks.listAuditEvents.mockResolvedValue({ events: [], hasMore: false, nextCursor: null });
  });

  it('groups settings into five open sections without a separate cash tips section', async () => {
    const { container } = renderMorePage(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    const groups = [...container.querySelectorAll('main > details')];
    expect(groups).toHaveLength(5);
    expect(groups.map((group) => group.querySelector('summary > h2')?.textContent)).toEqual([
      'Taxes & exports', 'Schedule & rates', 'Appearance', 'Audit & household', 'Account',
    ]);
    groups.forEach((group) => expect(group).toHaveAttribute('open'));
    expect(screen.queryByRole('heading', { name: 'Cash tips by year' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('heading', { name: 'Account' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Download CSV' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeVisible();
    await waitFor(() => expect(mocks.listWageRates).toHaveBeenCalled());
  });

  it('awaits supabase.auth.signOut, clears query cache, and clears offline drafts', async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(['shifts', '00000000-0000-0000-0000-000000000100'], [{ id: 'shift-1' }]);
    const clearSpy = vi.spyOn(queryClient, 'clear');
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    });
    localStorage.setItem('tipledger.payPeriodAnchor', '2026-08-03');

    renderMorePage(queryClient);

    await user.click(screen.getByRole('button', { name: 'Sign out' }));

    await waitFor(() => expect(mocks.signOut).toHaveBeenCalledOnce());
    await waitFor(() => expect(clearSpy).toHaveBeenCalledOnce());
    await waitFor(() => expect(mocks.clearAllDraftRecords).toHaveBeenCalledOnce());
    expect(localStorage.getItem('tipledger.payPeriodAnchor')).toBeNull();
    vi.unstubAllGlobals();
    expect(
      queryClient.getQueryData(['shifts', '00000000-0000-0000-0000-000000000100']),
    ).toBeUndefined();
  });

  it('shows an alert and keeps local state when sign-out fails', async () => {
    const user = userEvent.setup();
    mocks.signOut.mockResolvedValue({ error: { message: 'Network error' } });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const clearSpy = vi.spyOn(queryClient, 'clear');

    renderMorePage(queryClient);

    await user.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to sign out. Please try again.');
    expect(clearSpy).not.toHaveBeenCalled();
    expect(mocks.clearAllDraftRecords).not.toHaveBeenCalled();
  });

  describe('canonical export', () => {
    const dataset = { shifts: [] };

    function pendingExport() {
      let resolve!: (value: unknown) => void;
      let reject!: (error: Error) => void;
      mocks.getCanonicalExportDataset.mockReturnValue(new Promise((res, rej) => {
        resolve = res;
        reject = rej;
      }));
      return { resolve, reject };
    }

    function renderPage() {
      return renderMorePage(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    }

    async function startExport() {
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Download CSV' }));
      expect(screen.getByRole('button', { name: 'Preparing CSV…' })).toBeDisabled();
      expect(mocks.getCanonicalExportDataset).toHaveBeenCalledOnce();
    }

    it('downloads when the session that asked is still the current one', async () => {
      const pending = pendingExport();
      renderPage();
      await startExport();
      // Re-confirming the same user is not a transition.
      act(() => { recordAuthSession('TOKEN_REFRESHED', USER_ID); });

      await act(async () => pending.resolve(dataset));
      expect(mocks.exportCanonicalCsv).toHaveBeenCalledWith(dataset);
      expect(mocks.downloadCsv).toHaveBeenCalledExactlyOnceWith(
        'synthetic,csv\n', 'tip-ledger-export.csv', { signal: expect.any(AbortSignal) },
      );
      expect(await screen.findByRole('status')).toHaveTextContent('CSV downloaded to this device.');
    });

    it.each([
      ['sign-out', () => recordAuthSession('SIGNED_OUT', null)],
      ['sign-out followed by the same user signing back in', () => {
        recordAuthSession('SIGNED_OUT', null);
        recordAuthSession('SIGNED_IN', USER_ID);
      }],
      ['a switch to another user', () => recordAuthSession('SIGNED_IN', OTHER_USER_ID)],
      ['a session that expired in another tab', () => recordAuthSession('TOKEN_REFRESHED', null)],
    ])('never downloads an export that resolves after %s', async (_name, transition) => {
      const pending = pendingExport();
      renderPage();
      await startExport();

      act(() => { transition(); });
      await act(async () => pending.resolve(dataset));

      expect(mocks.exportCanonicalCsv).not.toHaveBeenCalled();
      expect(mocks.downloadCsv).not.toHaveBeenCalled();
      expect(screen.queryByText('CSV downloaded to this device.')).not.toBeInTheDocument();
    });

    it('never downloads an export that resolves after the page unmounts', async () => {
      const pending = pendingExport();
      const { unmount } = renderPage();
      await startExport();

      unmount();
      await act(async () => pending.resolve(dataset));
      expect(mocks.downloadCsv).not.toHaveBeenCalled();
    });

    it('does not download when the page belongs to a user who is not the active session', async () => {
      act(() => { recordAuthSession('SIGNED_IN', OTHER_USER_ID); });
      mocks.getCanonicalExportDataset.mockResolvedValue(dataset);
      renderPage();
      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Download CSV' }));
      await waitFor(() => expect(mocks.getCanonicalExportDataset).toHaveBeenCalledOnce());
      await act(async () => undefined);
      expect(mocks.downloadCsv).not.toHaveBeenCalled();
    });

    it('reports a failed export for the current session and stays quiet for an ended one', async () => {
      const failing = pendingExport();
      const view = renderPage();
      await startExport();
      await act(async () => failing.reject(new Error('synthetic failure')));
      expect(await screen.findByRole('alert')).toHaveTextContent('Unable to prepare the export.');
      expect(mocks.downloadCsv).not.toHaveBeenCalled();
      view.unmount();

      mocks.getCanonicalExportDataset.mockClear();
      const ended = pendingExport();
      renderPage();
      await startExport();
      act(() => { recordAuthSession('SIGNED_OUT', null); });
      await act(async () => ended.reject(new Error('synthetic failure')));
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('stops its own draft cleanup once a newer session has started', async () => {
    const user = userEvent.setup();
    renderMorePage(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    mocks.signOut.mockImplementation(async () => {
      recordAuthSession('SIGNED_OUT', null);
      return { error: null };
    });

    await user.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(mocks.clearAllDraftRecords).toHaveBeenCalledOnce());
    const { shouldProceed } = mocks.clearAllDraftRecords.mock.calls[0][0] as { shouldProceed: () => boolean };
    expect(shouldProceed()).toBe(true);
    recordAuthSession('SIGNED_IN', OTHER_USER_ID);
    expect(shouldProceed()).toBe(false);
  });

  it('aborts a delayed sign-out purge when another tab has already signed in via shared localStorage', async () => {
    const localMap = new Map<string, string>();
    const memoryLocalStorage: Storage = {
      get length() { return localMap.size; },
      clear: () => { localMap.clear(); },
      getItem: (key: string) => localMap.get(key) ?? null,
      key: (index: number) => [...localMap.keys()][index] ?? null,
      removeItem: (key: string) => { localMap.delete(key); },
      setItem: (key: string, value: string) => { localMap.set(key, String(value)); },
    };
    vi.stubGlobal('localStorage', memoryLocalStorage);
    Object.defineProperty(window, 'localStorage', { configurable: true, value: memoryLocalStorage });
    try {
      const user = userEvent.setup();
      renderMorePage(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
      mocks.signOut.mockImplementation(async () => {
        recordAuthSession('SIGNED_OUT', null);
        return { error: null };
      });

      await user.click(screen.getByRole('button', { name: 'Sign out' }));
      await waitFor(() => expect(mocks.clearAllDraftRecords).toHaveBeenCalledOnce());
      const { shouldProceed } = mocks.clearAllDraftRecords.mock.calls[0][0] as { shouldProceed: () => boolean };
      expect(shouldProceed()).toBe(true);

      // Simulate Tab B signing in before Tab A receives any auth event:
      // Tab A's in-memory generation/userId stay signed-out, while localStorage advances.
      window.localStorage.setItem(
        'tipledger.auth-session-epoch.v1',
        JSON.stringify({ epoch: 99, userId: OTHER_USER_ID }),
      );
      expect(shouldProceed()).toBe(false);

      // Also verify Supabase auth token detection even if an older build signed in without touching epoch.
      window.localStorage.removeItem('tipledger.auth-session-epoch.v1');
      window.localStorage.setItem(
        'sb-local-auth-token',
        JSON.stringify({ access_token: 'tok-from-tab-b', user: { id: OTHER_USER_ID } }),
      );
      expect(shouldProceed()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
