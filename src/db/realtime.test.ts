import { beforeEach, describe, expect, it, vi } from 'vitest';

const channel = vi.hoisted(() => ({
  on: vi.fn(),
  subscribe: vi.fn(),
  listener: undefined as unknown as (message: { payload: unknown }) => void,
}));

const supabase = vi.hoisted(() => ({
  channel: vi.fn(),
  removeChannel: vi.fn(),
}));

vi.mock('./client', () => ({ supabase }));

import { subscribeHouseholdChanges } from './realtime';

describe('subscribeHouseholdChanges', () => {
  const householdId = '00000000-0000-0000-0000-000000000100';
  const shiftId = '00000000-0000-0000-0000-000000000200';

  beforeEach(() => {
    vi.clearAllMocks();
    channel.on.mockImplementation(
      (_type: string, _filter: unknown, listener: (message: { payload: unknown }) => void) => {
      channel.listener = listener;
      return channel;
      },
    );
    channel.subscribe.mockReturnValue(channel);
    supabase.channel.mockReturnValue(channel);
    supabase.removeChannel.mockResolvedValue('ok');
  });

  it('uses the household private topic and removes it when unsubscribed', () => {
    const unsubscribe = subscribeHouseholdChanges(householdId, vi.fn());

    expect(supabase.channel).toHaveBeenCalledWith(`household:${householdId}`, {
      config: { private: true },
    });
    expect(channel.on).toHaveBeenCalledWith(
      'broadcast',
      { event: 'entity_changed' },
      expect.any(Function),
    );

    unsubscribe();

    expect(supabase.removeChannel).toHaveBeenCalledWith(channel);
  });

  it('forwards only a valid minimal entity change payload', () => {
    const onChange = vi.fn();
    subscribeHouseholdChanges(householdId, onChange);

    channel.listener({
      payload: { entityType: 'shift', id: shiftId, version: 4 },
    });
    channel.listener({
      payload: { entityType: 'shift', id: shiftId, version: '4', amountCents: 100 },
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({
      entityType: 'shift',
      entityId: shiftId,
      version: 4,
    });
  });

  it('normalizes entity_id and signals a reconnect only after a failed or closed subscription', () => {
    const onChange = vi.fn();
    const onReconnect = vi.fn();
    const unsubscribe = subscribeHouseholdChanges(householdId, onChange, onReconnect);
    const status = channel.subscribe.mock.calls[0][0];
    status('SUBSCRIBED');
    expect(onReconnect).not.toHaveBeenCalled();
    channel.listener({ payload: { entity_type: 'shift', entity_id: shiftId, version: 5 } });
    expect(onChange).toHaveBeenCalledWith({ entityType: 'shift', entityId: shiftId, version: 5 });
    channel.listener({ payload: { entityType: 'shift', entity_id: shiftId, version: 6 } });
    expect(onChange).toHaveBeenLastCalledWith({ entityType: 'shift', entityId: shiftId, version: 6 });
    status('CHANNEL_ERROR');
    status('TIMED_OUT');
    status('SUBSCRIBED');
    status('SUBSCRIBED');
    expect(onReconnect).toHaveBeenCalledOnce();
    unsubscribe();
    status('CLOSED');
    status('SUBSCRIBED');
    expect(onReconnect).toHaveBeenCalledOnce();
  });
});
