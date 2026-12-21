import type { POSState } from './types';
import type { QueueOp } from './db';

/**
 * Find offline-created sales that still need their idempotent sale_create
 * operation materialized in IndexedDB. Historical/server-confirmed sales are
 * intentionally excluded so they cannot be attributed to a different shop.
 */
export function getMissingOfflineSaleQueueIds(state: POSState, queue: readonly QueueOp[]): string[] {
  const existingSaleIds = new Set(
    queue
      .filter(operation => operation.type === 'sale_create')
      .map(operation => operation.id.startsWith('sale:') ? operation.id.slice('sale:'.length) : ''),
  );
  return state.sales
    .filter(sale => sale.timeSource === 'offline_device_unverified' && !existingSaleIds.has(sale.id))
    .map(sale => sale.id);
}
