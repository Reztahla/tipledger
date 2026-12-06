import { beforeEach, describe, expect, it, vi } from 'vitest';

const supabase = vi.hoisted(() => ({ rpc: vi.fn() }));

vi.mock('./client', () => ({ supabase }));

import {
  SettingsRepositoryError,
  createWageRate,
  getCanonicalExportDataset,
  listAuditEvents,
  listHouseholdMembers,
  listWageRates,
} from './settings';

const householdId = '00000000-0000-0000-0000-000000000100';
const idempotencyKey = '00000000-0000-0000-0000-000000000900';

const wageRate = {
  id: '00000000-0000-0000-0000-000000000401',
  householdId,
  role: 'normal',
  rateCentsPerHour: 1_100,
  effectiveFrom: '2099-01-01',
  effectiveTo: null,
  createdAt: '2026-08-08T20:00:00.000Z',
};

describe('settings repository', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates future rates only through the atomic create_wage_rate RPC', async () => {
    supabase.rpc.mockResolvedValue({ data: wageRate, error: null });

    await expect(createWageRate({
      householdId,
      role: 'normal',
      rateCentsPerHour: 1_100,
      effectiveFrom: '2099-01-01',
      effectiveTo: null,
      idempotencyKey,
    })).resolves.toEqual(wageRate);

    expect(supabase.rpc).toHaveBeenCalledWith('create_wage_rate', {
      p_command: {
        householdId,
        role: 'normal',
        rateCentsPerHour: 1_100,
        effectiveFrom: '2099-01-01',
        effectiveTo: null,
        idempotencyKey,
      },
    });
  });

  it.each([
    ['a historical effective date', { effectiveFrom: '2026-08-08' }],
    ['a malformed rate', { rateCentsPerHour: 11.5 }],
    ['an end before the start', { effectiveTo: '2098-12-31' }],
  ])('rejects %s before contacting the server', async (_case, invalid) => {
    await expect(createWageRate({
      householdId,
      role: 'normal',
      rateCentsPerHour: 1_100,
      effectiveFrom: '2099-01-01',
      effectiveTo: null,
      idempotencyKey,
      ...invalid,
    })).rejects.toMatchObject({ kind: 'invalid-command' });
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it('rejects malformed RPC containers instead of treating a partial rate as authoritative', async () => {
    supabase.rpc.mockResolvedValue({ data: { id: wageRate.id }, error: null });

    await expect(createWageRate({
      householdId,
      role: 'normal',
      rateCentsPerHour: 1_100,
      effectiveFrom: '2099-01-01',
      effectiveTo: null,
      idempotencyKey,
    })).rejects.toEqual(new SettingsRepositoryError('unknown', 'Unable to confirm that this wage rate was saved. Please retry.'));
  });

  it('reads only server-filtered household member identities and roles', async () => {
    const members = [
      { userId: '00000000-0000-0000-0000-000000000001', displayName: 'TipLedger Owner', role: 'owner' },
      { userId: '00000000-0000-0000-0000-000000000002', displayName: 'TipLedger Editor', role: 'editor' },
    ];
    supabase.rpc.mockResolvedValue({ data: members, error: null });

    await expect(listHouseholdMembers(householdId)).resolves.toEqual(members);
    expect(supabase.rpc).toHaveBeenCalledWith('list_household_members', { p_household_id: householdId });
  });

  it('reads a strict keyset audit page from the scoped RPC', async () => {
    supabase.rpc.mockResolvedValue({
      data: {
        events: [{
        id: '00000000-0000-0000-0000-000000000601',
        entityType: 'shift',
        entityId: '00000000-0000-0000-0000-000000000401',
        operation: 'update',
        beforeState: { note: 'before' },
        afterState: { note: 'after' },
        actor: { id: '00000000-0000-0000-0000-000000000001', displayName: 'TipLedger Owner' },
        createdAt: '2026-08-08T20:00:00.000Z',
        reason: null,
        }],
        nextCursor: {
          createdAt: '2026-08-08T20:00:00.000Z',
          id: '00000000-0000-0000-0000-000000000601',
        },
        hasMore: true,
      },
      error: null,
    });

    await expect(listAuditEvents({ householdId, entityTypes: ['shift'], operations: ['update'] }))
      .resolves.toEqual({
        events: [{
          id: '00000000-0000-0000-0000-000000000601',
          entityType: 'shift',
          entityId: '00000000-0000-0000-0000-000000000401',
          operation: 'update',
          beforeState: { note: 'before' },
          afterState: { note: 'after' },
          actor: { id: '00000000-0000-0000-0000-000000000001', displayName: 'TipLedger Owner' },
          createdAt: '2026-08-08T20:00:00.000Z',
          reason: null,
        }],
        nextCursor: {
          createdAt: '2026-08-08T20:00:00.000Z',
          id: '00000000-0000-0000-0000-000000000601',
        },
        hasMore: true,
      });
    expect(supabase.rpc).toHaveBeenCalledWith('list_audit_events', {
      p_entity_types: ['shift'],
      p_household_id: householdId,
      p_limit: 100,
      p_operations: ['update'],
    });
  });

  it('rejects malformed audit cursors and RPC containers rather than accepting an ambiguous page', async () => {
    supabase.rpc.mockResolvedValue({
      data: {
        events: [],
        nextCursor: { createdAt: '2026-08-08T20:00:00.000Z', id: '00000000-0000-0000-0000-000000000601' },
        hasMore: false,
      },
      error: null,
    });

    await expect(listAuditEvents({ householdId }))
      .rejects.toEqual(new SettingsRepositoryError('unknown', 'Unable to load audit history. Please refresh.'));

    supabase.rpc.mockResolvedValue({
      data: { events: [], nextCursor: null, hasMore: false },
    });
    await expect(listAuditEvents({ householdId }))
      .rejects.toEqual(new SettingsRepositoryError('unknown', 'Unable to load audit history. Please refresh.'));
  });

  it('uses one server-authoritative export dataset and rejects private-source-shaped payloads', async () => {
    supabase.rpc.mockResolvedValue({
      data: {
        householdId,
        shifts: [],
        ledgerTransactions: [],
        sourcePath: '/private/notes.md',
      },
      error: null,
    });

    await expect(getCanonicalExportDataset(householdId)).rejects.toEqual(
      new SettingsRepositoryError('unknown', 'Unable to prepare the export. Please refresh and try again.'),
    );
    expect(supabase.rpc).toHaveBeenCalledWith('get_canonical_export_dataset', { p_household_id: householdId });
  });

  it('does not accept table-shaped rate reads in place of the scoped rate RPC', async () => {
    supabase.rpc.mockResolvedValue({ data: [wageRate], error: null });

    await expect(listWageRates(householdId)).resolves.toEqual([wageRate]);
    expect(supabase.rpc).toHaveBeenCalledWith('list_wage_rates', { p_household_id: householdId });
  });
});
