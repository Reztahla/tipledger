import { ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import type { Session } from '@supabase/supabase-js';
import { BrandLockup } from '../ui/Icons';
import { TransientState } from '../ui/RouteIllustration';
import { supabase } from '../db/client';
import { clearPayPeriodAnchor } from '../features/analytics/range';
import { clearAllDraftRecords } from '../offline/db';
import { clearForeignDraftRecords } from '../offline/shiftDraft';
import { IosInstallHint } from './IosInstallHint';
import { LoginForm } from './LoginForm';
import {
  authSessionIdFromToken,
  currentAuthGeneration,
  currentCrossTabAuthEpoch,
  isCrossTabSignedOutAt,
  recordAuthSession,
} from './sessionGeneration';
import { reconcilePendingPayoutStorage } from './pendingPayoutStorage';
import { clearPendingShiftStorage, reconcilePendingShiftStorage } from './pendingShiftStorage';
import { clearShiftEditReviews, reconcileShiftEditReviews } from './shiftEditReviewStorage';

type AuthGateProps = {
  children: (userId: string) => ReactNode;
};

/**
 * Reconciling the drafts stored in this browser with the resolved session:
 * all of them erased when signed out, other accounts' erased when signed in.
 * Nothing else renders until it is 'idle'.
 */
type Cleanup = 'idle' | 'clearing' | 'failed';

type CleanupTarget = { userId: string | null; signingOut: boolean };

export function AuthGate({ children }: AuthGateProps) {
  const queryClient = useContext(QueryClientContext);
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [loadFailed, setLoadFailed] = useState(false);
  const [cleanup, setCleanup] = useState<Cleanup>('idle');
  const [signingOut, setSigningOut] = useState(false);
  const mounted = useRef(false);
  const latestCleanup = useRef(0);
  const cleanupTarget = useRef<CleanupTarget>({ userId: null, signingOut: false });
  const cleanupQueue = useRef<Promise<unknown>>(Promise.resolve());

  const startCleanup = useCallback((target: CleanupTarget) => {
    // Bound to the generation it starts in. If a newer session begins first,
    // it stops before its next destructive step, and only the latest cleanup
    // decides what the gate shows. Each one starts after the one before it
    // has settled.
    const generation = currentAuthGeneration();
    const crossTabEpoch = currentCrossTabAuthEpoch();
    const run = (latestCleanup.current += 1);
    const options = {
      shouldProceed: () => (
        currentAuthGeneration() === generation
        && (target.userId !== null || isCrossTabSignedOutAt(crossTabEpoch))
      ),
    };
    cleanupTarget.current = target;
    if (target.userId === null) {
      clearPayPeriodAnchor();
    }
    setSigningOut(target.signingOut);
    setCleanup('clearing');
    const { userId } = target;
    const result = cleanupQueue.current
      .then(() => (userId === null ? clearAllDraftRecords(options) : clearForeignDraftRecords(userId, options)))
      .then(() => 'idle' as const, () => 'failed' as const);
    cleanupQueue.current = result;
    void result.then((next) => {
      if (mounted.current && latestCleanup.current === run) {
        setCleanup(next);
      }
    });
  }, []);

  useEffect(() => {
    mounted.current = true;
    let active = true;
    let receivedAuthEvent = false;
    let resolved = false;
    const { data } = supabase.auth.onAuthStateChange((event, nextSession) => {
      // An initial null session can be emitted when a startup token refresh
      // fails offline even though refresh credentials remain stored; wait for
      // getSession() to confirm there was no error before erasing drafts.
      if (event === 'INITIAL_SESSION' && nextSession === null) {
        return;
      }
      const transition = recordAuthSession(event, nextSession?.user.id ?? null, authSessionIdFromToken(nextSession?.access_token));
      reconcilePendingPayoutStorage();
      const endedSession = event === 'SIGNED_OUT' || (transition.changed && transition.previousUserId !== null);
      if (endedSession) {
        clearPendingShiftStorage();
        clearShiftEditReviews();
        queryClient?.clear();
        clearPayPeriodAnchor();
      } else {
        reconcilePendingShiftStorage();
        reconcileShiftEditReviews();
      }
      if (!active) {
        return;
      }
      // Every newly resolved session, signed in or not, is reconciled with
      // the drafts in this browser before anything renders for it.
      if (endedSession || transition.changed || !resolved) {
        startCleanup({ userId: transition.userId, signingOut: endedSession });
      }
      resolved = true;
      receivedAuthEvent = true;
      setLoadFailed(false);
      setSession(event === 'SIGNED_OUT' ? null : nextSession);
    });

    void supabase.auth
      .getSession()
      .then(({ data: sessionData, error }) => {
        if (!active || receivedAuthEvent) {
          return;
        }

        if (error) {
          setSession(null);
          setLoadFailed(true);
          return;
        }

        const transition = recordAuthSession(
          'INITIAL_SESSION',
          sessionData.session?.user.id ?? null,
          authSessionIdFromToken(sessionData.session?.access_token),
        );
        reconcilePendingPayoutStorage();
        if (transition.changed && transition.previousUserId !== null) {
          clearPendingShiftStorage();
          clearShiftEditReviews();
        } else {
          reconcilePendingShiftStorage();
          reconcileShiftEditReviews();
        }
        resolved = true;
        startCleanup({ userId: transition.userId, signingOut: false });
        setLoadFailed(false);
        setSession(sessionData.session);
      })
      .catch(() => {
        if (active && !receivedAuthEvent) {
          setSession(null);
          setLoadFailed(true);
        }
      });

    return () => {
      active = false;
      mounted.current = false;
      data.subscription.unsubscribe();
    };
  }, [queryClient, startCleanup]);

  if (cleanup === 'clearing') {
    return (
      <main className="auth-gate">
        <BrandLockup />
        <TransientState kind="loading">
          <p role="status">{signingOut ? 'Signing out…' : 'Loading secure access…'}</p>
        </TransientState>
      </main>
    );
  }

  if (cleanup === 'failed') {
    return (
      <main className="auth-gate">
        <BrandLockup />
        <TransientState kind="error">
          <p role="alert">Unable to clear drafts saved on this device.</p>
          <button className="button-secondary" onClick={() => startCleanup(cleanupTarget.current)} type="button">Try again</button>
        </TransientState>
      </main>
    );
  }

  if (session === undefined) {
    return (
      <main className="auth-gate">
        <BrandLockup />
        <TransientState kind="loading">
          <p role="status">Loading secure access…</p>
        </TransientState>
      </main>
    );
  }

  if (loadFailed) {
    return (
      <main className="auth-gate">
        <BrandLockup />
        <TransientState kind="error">
          <p role="alert">Unable to confirm your session. Refresh to try again.</p>
        </TransientState>
      </main>
    );
  }

  if (!session) {
    return (
      <main className="auth-gate auth-gate--sign-in">
        <div className="auth-hero">
          <BrandLockup size={44} />
          <h1>Sign in</h1>
        </div>
        <section aria-label="Sign-in form" className="auth-card">
          <LoginForm />
          <IosInstallHint />
        </section>
      </main>
    );
  }

  return <>{children(session.user.id)}</>;
}
