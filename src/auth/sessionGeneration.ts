/**
 * The browser's current auth session, as a generation counter plus the active
 * user. Work started under one session compares against it before acting on a
 * result, and can register an AbortController to be aborted when it ends.
 */
let generation = 0;
let activeUserId: string | null = null;
let activeSessionId: string | null = null;
const inFlight = new Set<AbortController>();
const CROSS_TAB_AUTH_EPOCH_KEY = 'tipledger.auth-session-epoch.v1';

type CrossTabAuthState = {
  epoch: number;
  userId: string | null;
};

function readCrossTabAuthState(): CrossTabAuthState | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(CROSS_TAB_AUTH_EPOCH_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CrossTabAuthState> | null;
    if (
      !parsed
      || typeof parsed.epoch !== 'number'
      || !Number.isInteger(parsed.epoch)
      || parsed.epoch < 0
      || (parsed.userId !== null && typeof parsed.userId !== 'string')
    ) {
      return null;
    }
    return { epoch: parsed.epoch, userId: parsed.userId };
  } catch {
    return null;
  }
}

function writeCrossTabAuthState(userId: string | null): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    const current = readCrossTabAuthState();
    const nextEpoch = (current?.epoch ?? 0) + 1;
    window.localStorage.setItem(
      CROSS_TAB_AUTH_EPOCH_KEY,
      JSON.stringify({ epoch: nextEpoch, userId }),
    );
  } catch {
    // Storage may be unavailable in restricted contexts; tab-local generation still guards.
  }
}

function hasStoredSupabaseAuthSession(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index);
      if (!key || !key.startsWith('sb-') || !key.endsWith('-auth-token')) continue;
      const raw = window.localStorage.getItem(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as { access_token?: unknown; user?: { id?: unknown } } | null;
      if (
        parsed
        && typeof parsed.access_token === 'string'
        && parsed.access_token.length > 0
        && typeof parsed.user?.id === 'string'
        && parsed.user.id.length > 0
      ) {
        return true;
      }
    }
  } catch {
    // Fail closed if storage cannot be parsed as empty.
  }
  return false;
}

export type AuthTransition = {
  generation: number;
  previousUserId: string | null;
  userId: string | null;
  /** True when this event ended the previous session. */
  changed: boolean;
};

/**
 * Records an auth event. A sign-out (this tab's, another tab's, or an expired
 * session), account change, or a new session for the same account starts a
 * new generation and aborts everything
 * registered. An event that re-confirms the same user, such as a token refresh
 * or the sign-in Supabase re-emits when a tab regains focus, does not.
 */
export function recordAuthSession(event: string, userId: string | null, sessionId?: string | null): AuthTransition {
  const previousUserId = activeUserId;
  const changed = event === 'SIGNED_OUT' || userId !== previousUserId
    || (activeSessionId !== null && sessionId != null && sessionId !== activeSessionId);
  if (sessionId !== undefined || changed) {
    activeSessionId = event === 'SIGNED_OUT' || userId === null ? null : sessionId ?? null;
  }
  if (changed) {
    generation += 1;
    activeUserId = event === 'SIGNED_OUT' ? null : userId;
    writeCrossTabAuthState(activeUserId);
    const controllers = [...inFlight];
    inFlight.clear();
    for (const controller of controllers) {
      controller.abort();
    }
  } else if (
    activeUserId === null
    && !hasStoredSupabaseAuthSession()
    && readCrossTabAuthState()?.userId !== null
  ) {
    // Cold signed-out startup where a previous session left a signed-in epoch
    // in localStorage after the Supabase token was removed externally.
    writeCrossTabAuthState(null);
  }
  return { generation, previousUserId, userId: activeUserId, changed };
}

export function currentCrossTabAuthEpoch(): number {
  return readCrossTabAuthState()?.epoch ?? 0;
}

/**
 * Synchronously checks cross-tab storage to confirm no other tab has signed in
 * (or advanced the origin's auth epoch) since `expectedEpoch` was captured.
 */
export function isCrossTabSignedOutAt(expectedEpoch: number): boolean {
  if (hasStoredSupabaseAuthSession()) return false;
  const state = readCrossTabAuthState();
  if (!state) return expectedEpoch === 0;
  return state.epoch === expectedEpoch && state.userId === null;
}

export function currentAuthGeneration(): number {
  return generation;
}

export function currentAuthUserId(): string | null {
  return activeUserId;
}

export function currentAuthSessionId(): string | null {
  return activeSessionId;
}

/** Reads the stable session claim from the access token Supabase supplied. */
export function authSessionIdFromToken(token: string | undefined): string | null {
  const payload = token?.split('.')[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(globalThis.atob(payload.replaceAll('-', '+').replaceAll('_', '/'))) as { session_id?: unknown } | null;
    return typeof claims?.session_id === 'string' && claims.session_id ? claims.session_id : null;
  } catch {
    return null;
  }
}

/** Whether `userId` is signed in and no auth transition has happened since `startGeneration`. */
export function isCurrentAuthSession(startGeneration: number, userId: string | null): boolean {
  return userId !== null && startGeneration === generation && userId === activeUserId;
}

/** Aborts `controller` on the next auth transition. Returns a function that stops tracking it. */
export function registerInFlight(controller: AbortController): () => void {
  inFlight.add(controller);
  return () => {
    inFlight.delete(controller);
  };
}
