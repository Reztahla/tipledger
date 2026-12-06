import { z } from 'zod';
import { supabase } from './client';

export type UUID = string;

export type HouseholdChange = {
  entityType: string;
  entityId: UUID;
  version: number;
};

const entityType = z.string().min(1);
const entityId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const version = z.number().int().positive();
const HouseholdChangeSchema = z.union([
  z.strictObject({ entityType, id: entityId, version }).transform((event) => ({
    entityType: event.entityType, entityId: event.id, version: event.version,
  })),
  z.strictObject({ entityType, entity_id: entityId, version }).transform((event) => ({
    entityType: event.entityType, entityId: event.entity_id, version: event.version,
  })),
  z.strictObject({ entity_type: entityType, entity_id: entityId, version }).transform((event) => ({
    entityType: event.entity_type, entityId: event.entity_id, version: event.version,
  })),
]);

export function subscribeHouseholdChanges(
  householdId: UUID,
  onChange: (change: HouseholdChange) => void,
  onReconnect?: () => void,
): () => void {
  let disconnected = false;
  let active = true;
  const channel = supabase
    .channel(`household:${householdId}`, { config: { private: true } })
    .on('broadcast', { event: 'entity_changed' }, (message) => {
      const parsed = HouseholdChangeSchema.safeParse(message.payload);

      if (!active || !parsed.success) {
        return;
      }

      onChange(parsed.data);
    })
    .subscribe((status) => {
      if (!active) return;
      if (status === 'SUBSCRIBED') {
        if (disconnected) {
          disconnected = false;
          onReconnect?.();
        }
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        disconnected = true;
      }
    });

  return () => {
    active = false;
    void supabase.removeChannel(channel);
  };
}
