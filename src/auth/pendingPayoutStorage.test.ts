import { afterEach, expect, it } from 'vitest';
import type { LedgerCommand } from '../domain/types';
import { forgetPendingPayout, readPendingPayout, reconcilePendingPayoutStorage, rememberPendingPayout } from './pendingPayoutStorage';
import { authSessionIdFromToken, recordAuthSession } from './sessionGeneration';

const userId = '00000000-0000-0000-0000-000000000001';
const command: LedgerCommand = {
  householdId: '00000000-0000-0000-0000-000000000100',
  idempotencyKey: '00000000-0000-0000-0000-000000000200',
  kind: 'payout',
  effectiveDate: '2026-08-06',
  signedAmountCents: -3000,
  reason: '',
};

afterEach(() => {
  recordAuthSession('SIGNED_OUT', null);
  reconcilePendingPayoutStorage();
});

it('keeps the pending command when Supabase refreshes the existing session', () => {
  const payload = btoa(JSON.stringify({ session_id: 'session-a' })).replace(/=+$/, '');
  const sessionId = authSessionIdFromToken(`header.${payload}.signature`);
  expect(sessionId).toBe('session-a');
  const original = recordAuthSession('SIGNED_IN', userId, sessionId);
  rememberPendingPayout(command);

  expect(recordAuthSession('TOKEN_REFRESHED', userId, sessionId)).toMatchObject({
    changed: false,
    generation: original.generation,
  });
  reconcilePendingPayoutStorage();
  expect(readPendingPayout()).toEqual(command);

  forgetPendingPayout('other-key');
  expect(readPendingPayout()).toEqual(command);
  forgetPendingPayout(command.idempotencyKey);
  expect(readPendingPayout()).toBeUndefined();
});

it('drops the previous session command even when the new session is for the same user', () => {
  recordAuthSession('SIGNED_IN', userId, 'session-a');
  rememberPendingPayout(command);
  expect(recordAuthSession('SIGNED_IN', userId, 'session-b').changed).toBe(true);
  expect(readPendingPayout()).toBeUndefined();
  reconcilePendingPayoutStorage();

  recordAuthSession('SIGNED_IN', userId, 'session-a');
  expect(readPendingPayout()).toBeUndefined();
});
