import { queueWrite } from './offline';
import { runSyncNow, type SyncManagerState } from './syncManager';
import { ensureCloudShop, getCloudShopId, syncNormalizedCatalog } from './cloudSync';
import { idbGetMetaValue, idbListQueue } from './db';
import type { POSState } from './types';
import { getExitCloudSyncPlan } from './cloudSyncExit';

const CLOUD_SYNC_DELAY_MS = 350;
let timer: ReturnType<typeof setTimeout> | null = null;

/**
 * Schedule a durable snapshot write after local persistence has had time to finish.
 * Queueing is gated by the real Supabase session so an unconfigured/local-only
 * installation never accumulates cloud queue records that can never be flushed.
 */
export function scheduleCloudSync(note = 'state_change'): void {
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void (async () => {
      try {
        if (await idbGetMetaValue('recovery_queue_hold') === true) return;
        const shop = await ensureCloudShop('Nexfix Shop');
        // Full-shop snapshots are authorized only for the actual Cloud Admin,
        // not merely a local POS user whose local role happens to be Admin.
        if (!shop.ok || shop.role !== 'admin') return;
        await queueWrite(note);
        await runSyncNow();
      } catch {
        // The normal connectivity/retry path will retry after a durable queue write.
      }
    })();
  }, CLOUD_SYNC_DELAY_MS);
}

/**
 * Exit cannot rely on the delayed background scheduler: it may not have queued
 * the latest snapshot/catalog changes yet. Flush those boundaries explicitly,
 * then drain the durable queue and require a confirmed zero-pending result.
 */
export async function flushCloudSyncForExit(state: POSState, expectedShopId?: string): Promise<SyncManagerState> {
  cancelScheduledCloudSync();
  if (expectedShopId && getCloudShopId() !== expectedShopId) {
    throw new Error('Cloud shop identity changed before Exit sync. The original shop was not modified.');
  }
  if (await idbGetMetaValue('recovery_queue_hold') === true) {
    throw new Error('Recovered Cloud operations are paused for Admin review. Review and resume them in Settings before Cloud sync or Exit.');
  }
  const shop = await ensureCloudShop('Nexfix Shop');
  if (!shop.ok || !shop.shopId) {
    throw new Error(shop.error || 'Cloud shop could not be verified before Exit.');
  }
  if (expectedShopId && shop.shopId !== expectedShopId) {
    throw new Error('Cloud shop returned by the authenticated session does not match the original pending shop.');
  }

  const queued = await idbListQueue();
  const plan = getExitCloudSyncPlan(shop.role, queued.some(operation => operation.type === 'state_write'));

  if (plan.syncCatalog) {
    const catalog = await syncNormalizedCatalog(state, shop.shopId);
    if (!catalog.ok) throw new Error(catalog.error || 'Cloud catalog sync could not be confirmed.');
  }

  // queueWrite always checks for offline-created sales. Avoid adding a
  // duplicate state_write when one is already pending; queue replay reads the
  // latest durable IndexedDB snapshot when it processes that operation.
  await queueWrite('pos_exit', { enqueueSnapshot: plan.enqueueSnapshot });
  const result = await runSyncNow();
  if (result.status !== 'synced' || result.pending !== 0) {
    throw new Error(result.lastError || 'Cloud sync is not fully confirmed. POS is still open; retry Sync and Exit.');
  }
  return result;
}

export function cancelScheduledCloudSync(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
}
