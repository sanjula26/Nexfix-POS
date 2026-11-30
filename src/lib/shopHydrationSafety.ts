export interface ShopHydrationQueueResult {
  synced: boolean;
  conflict: boolean;
  blockedQueueScope?: boolean;
  pendingTransactions?: boolean;
}

/** A remote snapshot may replace local state only after every pre-existing queue item is confirmed. */
export function canHydrateShopSnapshotAfterQueueSync(
  pendingBefore: number,
  pendingAfter: number,
  result?: ShopHydrationQueueResult,
): boolean {
  if (!Number.isSafeInteger(pendingBefore) || pendingBefore < 0
    || !Number.isSafeInteger(pendingAfter) || pendingAfter < 0) return false;
  if (pendingBefore === 0) return true;
  return pendingAfter === 0
    && result?.synced === true
    && result.conflict !== true
    && result.blockedQueueScope !== true
    && result.pendingTransactions !== true;
}
