import type { LedgerCommand } from '../domain/types';
import { currentAuthSessionId } from './sessionGeneration';

const STORAGE_KEY = 'tipledger.pending-payout.v1';

type StoredPayout = { sessionId: string; command: unknown };

function storedPayout(): StoredPayout | undefined {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw) as StoredPayout | undefined;
  } catch {
    // The current form can still retry when browser storage is unavailable.
  }
}

export function reconcilePendingPayoutStorage(): void {
  try {
    const sessionId = currentAuthSessionId();
    if (!sessionId || storedPayout()?.sessionId !== sessionId) {
      window.sessionStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // A stored payout is readable only by the matching auth session.
  }
}

export function readPendingPayout(): unknown {
  const sessionId = currentAuthSessionId();
  const saved = storedPayout();
  if (sessionId && saved?.sessionId === sessionId) return saved.command;
}

export function rememberPendingPayout(command: LedgerCommand): void {
  const sessionId = currentAuthSessionId();
  if (!sessionId) return;
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ sessionId, command }));
  } catch {
    // The form retains the command in memory for this attempt.
  }
}

export function forgetPendingPayout(idempotencyKey: string): void {
  const command = readPendingPayout() as { idempotencyKey?: string } | null | undefined;
  if (command?.idempotencyKey !== idempotencyKey) return;
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Browser storage can become unavailable during a request.
  }
}
