import { queueWrite } from './offline';
import { runSyncNow } from './syncManager';
import { ensureCloudShop } from './cloudSync';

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

export function cancelScheduledCloudSync(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
}
