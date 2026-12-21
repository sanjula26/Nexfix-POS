import type { POSState } from './types';
import type { QueueOp } from './db';

/**
 * Find offline-created sales that still need their idempotent sale_create
 * operation materialized in IndexedDB. Historical/server-confirmed sales are
 * intentionally excluded so they cannot be attributed to a different shop.
 */
export function getMissingOfflineSaleQueueIds(state: POSState, queue: readonly QueueOp[]): string[] {
  const existingSaleIds = new Set(
    queue.flatMap(operation => {
      if (operation.type !== 'sale_create' || !operation.id.startsWith('sale:')) return [];
      const saleId = operation.id.slice('sale:'.length);
      try {
        const payload = JSON.parse(operation.payload) as { saleId?: unknown };
        return payload.saleId === saleId ? [saleId] : [];
      } catch {
        return [];
      }
    }),
  );
  return state.sales
    .filter(sale => sale.timeSource === 'offline_device_unverified' && !existingSaleIds.has(sale.id))
    .map(sale => sale.id);
}
