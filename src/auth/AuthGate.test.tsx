import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup as cleanupRender, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { act } from 'react';
import type { AuthChangeEvent, Session } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type AuthListener = (event: AuthChangeEvent, session: Session | null) => void;

const subscription = vi.hoisted(() => ({ unsubscribe: vi.fn() }));
const auth = vi.hoisted(() => ({
  getSession: vi.fn(),
  onAuthStateChange: vi.fn(),
}));
const clearAllDraftRecords = vi.hoisted(() => vi.fn());
const clearForeignDraftRecords = vi.hoisted(() => vi.fn());

vi.mock('../db/client', () => ({ supabase: { auth } }));
vi.mock('../offline/db', () => ({ clearAllDraftRecords }));
vi.mock('../offline/shiftDraft', () => ({ clearForeignDraftRecords }));

import { AuthGate } from './AuthGate';
import { currentAuthUserId, isCurrentAuthSession, currentAuthGeneration } from './sessionGeneration';

const signedInSession = {
  user: { id: '00000000-0000-0000-0000-000000000001' },
} as unknown as Session;
const otherSession = {
  user: { id: '00000000-0000-0000-0000-000000000002' },
} as unknown as Session;

type CleanupOptions = { shouldProceed: () => boolean };

function deferred<T = 'cleared' | 'superseded'>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('AuthGate', () => {
  let authListener: AuthListener | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    authListener = undefined;
    clearAllDraftRecords.mockReset().mockResolvedValue('cleared');
    clearForeignDraftRecords.mockReset().mockResolvedValue('cleared');
    auth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    auth.onAuthStateChange.mockImplementation((listener: AuthListener) => {
      authListener = listener;
      return { data: { subscription } };
    });
  });

  const child = 'Authenticated user: 00000000-0000-0000-0000-000000000001';
  const otherChild = 'Authenticated user: 00000000-0000-0000-0000-000000000002';

  /** Boots signed out, signs the first user in, then forgets the boot's own cleanup calls. */
  async function renderSignedIn(ui = <AuthGate>{(userId) => <p>Authenticated user: {userId}</p>}</AuthGate>) {
    render(ui);
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible();
    act(() => authListener?.('SIGNED_IN', signedInSession));
    expect(await screen.findByText(child)).toBeVisible();
    clearAllDraftRecords.mockClear();
    clearForeignDraftRecords.mockClear();
  }

  it('resolves an initial session error into the safe access alert', async () => {
    auth.getSession.mockResolvedValue({
      data: { session: null },
      error: { message: 'session lookup failed' },
    });

    render(<AuthGate>{(userId) => <p>Authenticated user: {userId}</p>}</AuthGate>);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Unable to confirm your session. Refresh to try again.',
    );
    expect(screen.queryByText('Loading secure access…')).not.toBeInTheDocument();
  });

  it('recovers from a stale initial failure when a later auth event supplies a session', async () => {
    let resolveInitialSession!: (result: { data: { session: Session | null }; error: { message: string } | null }) => void;
    auth.getSession.mockReturnValue(
      new Promise((resolve) => {
        resolveInitialSession = resolve;
      }),
    );

    render(<AuthGate>{(userId) => <p>Authenticated user: {userId}</p>}</AuthGate>);
    await waitFor(() => expect(auth.onAuthStateChange).toHaveBeenCalledOnce());

    act(() => authListener?.('SIGNED_IN', signedInSession));
    expect(await screen.findByText('Authenticated user: 00000000-0000-0000-0000-000000000001')).toBeVisible();

    await act(async () => {
      resolveInitialSession({
        data: { session: null },
        error: { message: 'initial request was stale' },
      });
    });

    expect(screen.getByText('Authenticated user: 00000000-0000-0000-0000-000000000001')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('clears a prior failure on later sign-in and sign-out events', async () => {
    auth.getSession.mockResolvedValue({
      data: { session: null },
      error: { message: 'session lookup failed' },
    });

    render(<AuthGate>{(userId) => <p>Authenticated user: {userId}</p>}</AuthGate>);
    expect(await screen.findByRole('alert')).toBeVisible();

    act(() => authListener?.('TOKEN_REFRESHED', signedInSession));
    expect(await screen.findByText('Authenticated user: 00000000-0000-0000-0000-000000000001')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    act(() => authListener?.('SIGNED_OUT', null));
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible();
    expect(clearAllDraftRecords).toHaveBeenCalledOnce();
  });

  it('clears the TanStack Query cache and offline drafts on SIGNED_OUT', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(['shifts', 'household-1'], [{ id: 'shift-1' }]);
    const clearSpy = vi.spyOn(queryClient, 'clear');

    await renderSignedIn(
      <QueryClientProvider client={queryClient}>
        <AuthGate>{(userId) => <p>Authenticated user: {userId}</p>}</AuthGate>
      </QueryClientProvider>,
    );
    queryClient.setQueryData(['shifts', 'household-1'], [{ id: 'shift-1' }]);
    clearSpy.mockClear();
    sessionStorage.setItem('tipledger.shift-edit-review.v1', '{}');

    act(() => authListener?.('SIGNED_OUT', null));
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible();
    expect(clearSpy).toHaveBeenCalledOnce();
    expect(queryClient.getQueryData(['shifts', 'household-1'])).toBeUndefined();
    expect(clearAllDraftRecords).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem('tipledger.shift-edit-review.v1')).toBeNull();
  });

  it('removes the stored pay period anchor on SIGNED_OUT before the sign-in screen mounts', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    });
    await renderSignedIn();
    localStorage.setItem('tipledger.payPeriodAnchor', '2026-08-03');
    localStorage.setItem('tipledger.theme', 'silver');
    expect(localStorage.getItem('tipledger.payPeriodAnchor')).toBe('2026-08-03');

    // Checked synchronously, inside the same auth event, before any re-render.
    authListener?.('SIGNED_OUT', null);
    expect(localStorage.getItem('tipledger.payPeriodAnchor')).toBeNull();
    expect(localStorage.getItem('tipledger.theme')).toBe('silver');
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible();
    vi.unstubAllGlobals();
  });

  describe('sign-out cleanup', () => {
    it('unmounts the signed-in screen at once and holds the sign-in form until the drafts are erased', async () => {
      const cleanup = deferred();
      await renderSignedIn();
      clearAllDraftRecords.mockReturnValue(cleanup.promise);

      act(() => authListener?.('SIGNED_OUT', null));
      expect(screen.queryByText(child)).not.toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent('Signing out…');
      await waitFor(() => expect(clearAllDraftRecords).toHaveBeenCalledOnce());

      // Still held however long the erasure takes.
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
      expect(screen.queryByRole('heading', { name: 'Sign in' })).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Sign-in form')).not.toBeInTheDocument();

      await act(async () => cleanup.resolve('cleared'));
      expect(screen.getByRole('heading', { name: 'Sign in' })).toBeVisible();
      expect(screen.getByLabelText('Sign-in form')).toBeVisible();
    });

    it('shows a warning with a retry when the drafts could not be erased, and signs in only after a retry succeeds', async () => {
      const user = userEvent.setup();
      await renderSignedIn();
      clearAllDraftRecords.mockRejectedValueOnce(new Error('draft_cleanup_failed'));

      act(() => authListener?.('SIGNED_OUT', null));
      expect(await screen.findByRole('alert')).toHaveTextContent('Unable to clear drafts saved on this device.');
      expect(screen.queryByRole('heading', { name: 'Sign in' })).not.toBeInTheDocument();
      expect(screen.queryByText(child)).not.toBeInTheDocument();

      clearAllDraftRecords.mockRejectedValueOnce(new Error('draft_cleanup_failed'));
      await user.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByRole('alert')).toBeVisible();
      expect(screen.queryByRole('heading', { name: 'Sign in' })).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(clearAllDraftRecords).toHaveBeenCalledTimes(3);
    });

    it('stops a slow older cleanup once a newer user signs in, and shows that user only after it settles', async () => {
      const cleanup = deferred();
      await renderSignedIn();
      clearAllDraftRecords.mockReturnValue(cleanup.promise);

      act(() => authListener?.('SIGNED_OUT', null));
      await waitFor(() => expect(clearAllDraftRecords).toHaveBeenCalledOnce());
      const { shouldProceed } = clearAllDraftRecords.mock.calls[0][0] as CleanupOptions;
      expect(shouldProceed()).toBe(true);

      act(() => authListener?.('SIGNED_IN', otherSession));
      // The older cleanup may no longer erase anything.
      expect(shouldProceed()).toBe(false);
      expect(screen.queryByText(otherChild)).not.toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent('Loading secure access…');

      // The new user's own reconciliation waits for the older cleanup to settle.
      expect(clearForeignDraftRecords).not.toHaveBeenCalled();

      await act(async () => cleanup.resolve('superseded'));
      expect(await screen.findByText(otherChild)).toBeVisible();
      // No full erasure runs against the new user's drafts: only other accounts' are removed.
      expect(clearAllDraftRecords).toHaveBeenCalledOnce();
      expect(clearForeignDraftRecords).toHaveBeenCalledOnce();
      expect(clearForeignDraftRecords.mock.calls[0][0]).toBe(otherSession.user.id);
      expect(isCurrentAuthSession(currentAuthGeneration(), otherSession.user.id)).toBe(true);
    });

    it('lets only the latest cleanup decide when sign-outs overlap', async () => {
      const first = deferred();
      const second = deferred();
      await renderSignedIn();
      clearAllDraftRecords.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

      act(() => authListener?.('SIGNED_OUT', null));
      await act(async () => { await Promise.resolve(); });
      act(() => authListener?.('SIGNED_OUT', null));
      // The second waits its turn behind the first.
      expect(clearAllDraftRecords).toHaveBeenCalledOnce();
      expect((clearAllDraftRecords.mock.calls[0][0] as CleanupOptions).shouldProceed()).toBe(false);

      await act(async () => first.resolve('superseded'));
      expect(screen.queryByRole('heading', { name: 'Sign in' })).not.toBeInTheDocument();
      expect(clearAllDraftRecords).toHaveBeenCalledTimes(2);
      expect((clearAllDraftRecords.mock.calls[1][0] as CleanupOptions).shouldProceed()).toBe(true);
      await act(async () => second.resolve('cleared'));
      expect(screen.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    });

    it('treats a direct switch to another user as a sign-out of the first', async () => {
      const cleanup = deferred();
      await renderSignedIn();
      clearAllDraftRecords.mockReturnValue(cleanup.promise);

      clearForeignDraftRecords.mockReturnValue(cleanup.promise);
      sessionStorage.setItem('tipledger.shift-edit-review.v1', '{}');
      act(() => authListener?.('SIGNED_IN', otherSession));
      expect(sessionStorage.getItem('tipledger.shift-edit-review.v1')).toBeNull();
      expect(screen.queryByText(child)).not.toBeInTheDocument();
      expect(screen.queryByText(otherChild)).not.toBeInTheDocument();
      await waitFor(() => expect(clearForeignDraftRecords).toHaveBeenCalledOnce());
      expect(clearForeignDraftRecords.mock.calls[0][0]).toBe(otherSession.user.id);
      expect((clearForeignDraftRecords.mock.calls[0][1] as CleanupOptions).shouldProceed()).toBe(true);
      expect(clearAllDraftRecords).not.toHaveBeenCalled();

      await act(async () => cleanup.resolve('cleared'));
      expect(screen.getByText(otherChild)).toBeVisible();
    });

    it('does not start a cleanup when the same user is re-confirmed', async () => {
      await renderSignedIn();
      act(() => authListener?.('TOKEN_REFRESHED', signedInSession));
      act(() => authListener?.('SIGNED_IN', signedInSession));
      expect(screen.getByText(child)).toBeVisible();
      expect(clearAllDraftRecords).not.toHaveBeenCalled();
      expect(clearForeignDraftRecords).not.toHaveBeenCalled();
      expect(currentAuthUserId()).toBe(signedInSession.user.id);
    });

    it('records the session found at load', async () => {
      auth.getSession.mockResolvedValue({ data: { session: otherSession }, error: null });
      render(<AuthGate>{(userId) => <p>Authenticated user: {userId}</p>}</AuthGate>);
      expect(await screen.findByText(otherChild)).toBeVisible();
      expect(currentAuthUserId()).toBe(otherSession.user.id);
    });
  });

  describe('draft reconciliation on every session resolution', () => {
    function renderGate() {
      render(<AuthGate>{(userId) => <p>Authenticated user: {userId}</p>}</AuthGate>);
    }

    it('erases residual drafts on a cold boot with no session before the sign-in form renders', async () => {
      const cleanup = deferred();
      clearAllDraftRecords.mockReturnValue(cleanup.promise);
      vi.stubGlobal('localStorage', { removeItem: vi.fn() });
      renderGate();

      await waitFor(() => expect(clearAllDraftRecords).toHaveBeenCalledOnce());
      expect(localStorage.removeItem).toHaveBeenCalledWith('tipledger.payPeriodAnchor');
      vi.unstubAllGlobals();
      expect(screen.getByRole('status')).toHaveTextContent('Loading secure access…');
      expect(screen.queryByLabelText('Sign-in form')).not.toBeInTheDocument();

      await act(async () => cleanup.resolve('cleared'));
      expect(screen.getByLabelText('Sign-in form')).toBeVisible();
      expect(clearForeignDraftRecords).not.toHaveBeenCalled();
    });

    it('erases residual drafts once an initial null session is confirmed without error', async () => {
      const sessionLookup = deferred<{ data: { session: Session | null }; error: Error | null }>();
      auth.getSession.mockReturnValue(sessionLookup.promise);
      const cleanup = deferred();
      clearAllDraftRecords.mockReturnValue(cleanup.promise);
      renderGate();
      await waitFor(() => expect(auth.onAuthStateChange).toHaveBeenCalledOnce());

      // A null INITIAL_SESSION event alone is inconclusive until getSession settles.
      act(() => authListener?.('INITIAL_SESSION', null));
      expect(clearAllDraftRecords).not.toHaveBeenCalled();
      expect(screen.queryByLabelText('Sign-in form')).not.toBeInTheDocument();

      await act(async () => sessionLookup.resolve({ data: { session: null }, error: null }));
      await waitFor(() => expect(clearAllDraftRecords).toHaveBeenCalledOnce());
      expect(screen.queryByLabelText('Sign-in form')).not.toBeInTheDocument();

      await act(async () => cleanup.resolve('cleared'));
      expect(screen.getByLabelText('Sign-in form')).toBeVisible();
    });

    it('preserves local drafts when offline startup emits a null initial session and getSession fails, then recovers on reconnect', async () => {
      const sessionLookup = deferred<{ data: { session: Session | null }; error: Error | null }>();
      auth.getSession.mockReturnValue(sessionLookup.promise);
      const removeItem = vi.fn();
      vi.stubGlobal('localStorage', { removeItem });
      renderGate();
      await waitFor(() => expect(auth.onAuthStateChange).toHaveBeenCalledOnce());

      act(() => authListener?.('INITIAL_SESSION', null));
      await act(async () =>
        sessionLookup.resolve({ data: { session: null }, error: new Error('AuthRetryableFetchError') }),
      );

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Unable to confirm your session. Refresh to try again.',
      );
      expect(screen.queryByLabelText('Sign-in form')).not.toBeInTheDocument();
      expect(clearAllDraftRecords).not.toHaveBeenCalled();
      expect(clearForeignDraftRecords).not.toHaveBeenCalled();
      expect(removeItem).not.toHaveBeenCalled();
      vi.unstubAllGlobals();

      // Reconnecting refreshes the session and keeps this account's unsaved drafts.
      act(() => authListener?.('TOKEN_REFRESHED', signedInSession));
      expect(await screen.findByText(child)).toBeVisible();
      expect(clearAllDraftRecords).not.toHaveBeenCalled();
      expect(clearForeignDraftRecords).toHaveBeenCalledOnce();
      expect(clearForeignDraftRecords.mock.calls[0][0]).toBe(signedInSession.user.id);
    });

    it('keeps the sign-in form blocked across a reload while the erasure keeps failing', async () => {
      const user = userEvent.setup();
      clearAllDraftRecords.mockRejectedValue(new Error('draft_cleanup_failed'));
      await renderSignedInThenFail();

      // A full reload: a new gate boots with no session and erases again.
      cleanupRender();
      clearAllDraftRecords.mockClear();
      renderGate();
      expect(await screen.findByRole('alert')).toHaveTextContent('Unable to clear drafts saved on this device.');
      expect(clearAllDraftRecords).toHaveBeenCalledOnce();
      expect(screen.queryByLabelText('Sign-in form')).not.toBeInTheDocument();

      clearAllDraftRecords.mockResolvedValue('cleared');
      await user.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByLabelText('Sign-in form')).toBeVisible();

      async function renderSignedInThenFail() {
        auth.getSession.mockResolvedValueOnce({ data: { session: signedInSession }, error: null });
        renderGate();
        expect(await screen.findByText(child)).toBeVisible();
        act(() => authListener?.('SIGNED_OUT', null));
        expect(await screen.findByRole('alert')).toHaveTextContent('Unable to clear drafts saved on this device.');
        expect(screen.queryByLabelText('Sign-in form')).not.toBeInTheDocument();
      }
    });

    it('purges other accounts\' drafts on a cold boot with a session before the app renders', async () => {
      auth.getSession.mockResolvedValue({ data: { session: otherSession }, error: null });
      const cleanup = deferred();
      clearForeignDraftRecords.mockReturnValue(cleanup.promise);
      renderGate();

      await waitFor(() => expect(clearForeignDraftRecords).toHaveBeenCalledOnce());
      expect(clearForeignDraftRecords.mock.calls[0][0]).toBe(otherSession.user.id);
      expect(screen.getByRole('status')).toHaveTextContent('Loading secure access…');
      expect(screen.queryByText(otherChild)).not.toBeInTheDocument();

      await act(async () => cleanup.resolve('cleared'));
      expect(screen.getByText(otherChild)).toBeVisible();
      expect(clearAllDraftRecords).not.toHaveBeenCalled();
    });

    it('blocks the app with a retry while other accounts\' drafts cannot be purged', async () => {
      const user = userEvent.setup();
      auth.getSession.mockResolvedValue({ data: { session: otherSession }, error: null });
      clearForeignDraftRecords.mockRejectedValueOnce(new Error('draft_cleanup_failed'));
      renderGate();

      expect(await screen.findByRole('alert')).toHaveTextContent('Unable to clear drafts saved on this device.');
      expect(screen.queryByText(otherChild)).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByText(otherChild)).toBeVisible();
      expect(clearForeignDraftRecords).toHaveBeenCalledTimes(2);
      expect(clearAllDraftRecords).not.toHaveBeenCalled();
    });
  });

  it('unsubscribes from auth changes on unmount', async () => {
    const { unmount } = render(<AuthGate>{() => <p>Authenticated</p>}</AuthGate>);
    await waitFor(() => expect(auth.onAuthStateChange).toHaveBeenCalledOnce());

    unmount();

    expect(subscription.unsubscribe).toHaveBeenCalledOnce();
  });
});
