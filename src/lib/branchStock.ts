import { getMachineIdentity } from './machine.ts';

export interface BranchStockRow { productId: string; qty: number }

/**
 * A queued transaction is bound to the branch that was selected when it was
 * created. A replay must not silently substitute the device's current branch.
 * The legacy local-main sentinel remains valid only for an unambiguous
 * single-active-branch shop.
 */
export function isQueuedOperationBranchValid(
  queuedBranchId: string | null | undefined,
  assignedBranchId: string,
  activeBranchCount: number,
): boolean {
  const queued = typeof queuedBranchId === 'string' ? queuedBranchId.trim() : '';
  const assigned = typeof assignedBranchId === 'string' ? assignedBranchId.trim() : '';
  if (!queued || !assigned || !Number.isSafeInteger(activeBranchCount) || activeBranchCount < 1) return false;
  if (activeBranchCount === 1) return queued === 'local-main' || queued === assigned;
  return queued !== 'local-main' && queued === assigned;
}


function storage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

function key(branchId: string): string {
  return `nexfix_branch_stock_v1:${branchId}`;
}

/** Cache only the selected branch's server-authoritative stock for offline POS checks. */
export function cacheBranchStock(branchId: string, rows: Array<{ product_id: string; qty: number | string }>): void {
  if (!branchId || branchId === 'local-main') return;
  const values: Record<string, number> = {};
  for (const row of rows) {
    const qty = Number(row.qty);
    if (row.product_id && Number.isFinite(qty) && qty >= 0) values[row.product_id] = qty;
  }
  try { storage()?.setItem(key(branchId), JSON.stringify({ updatedAt: new Date().toISOString(), values })); } catch { /* offline cache is best-effort */ }
}

/** Merge one server-verified product quantity without replacing other cached products. */
export function cacheBranchStockProduct(branchId: string, productId: string, qty: number): boolean {
  if (!branchId || branchId === 'local-main' || !productId || !Number.isSafeInteger(qty) || qty < 0) return false;
  try {
    const s = storage();
    if (!s) return false;
    const parsed = JSON.parse(s.getItem(key(branchId)) || 'null') as { values?: Record<string, number> } | null;
    const values = parsed?.values && typeof parsed.values === 'object' && !Array.isArray(parsed.values)
      ? { ...parsed.values }
      : {};
    values[productId] = qty;
    s.setItem(key(branchId), JSON.stringify({ updatedAt: new Date().toISOString(), values }));
    return true;
  } catch { return false; }
}

export function getCachedBranchStock(branchId: string, productId: string): number | null {
  if (!branchId || branchId === 'local-main') return null;
  try {
    const parsed = JSON.parse(storage()?.getItem(key(branchId)) || 'null') as { values?: Record<string, number> } | null;
    if (!parsed?.values || !Object.prototype.hasOwnProperty.call(parsed.values, productId)) return null;
    const qty = Number(parsed.values[productId]);
    return Number.isFinite(qty) && qty >= 0 ? qty : null;
  } catch { return null; }
}

export function hasCachedBranchStock(branchId: string): boolean {
  if (!branchId || branchId === 'local-main') return false;
  try {
    const parsed = JSON.parse(storage()?.getItem(key(branchId)) || 'null') as { values?: Record<string, number> } | null;
    return !!parsed?.values && typeof parsed.values === 'object';
  } catch { return false; }
}

/** Apply signed quantity deltas after local transactions; negative result is rejected. */
export function applyBranchStockDeltas(branchId: string, deltas: Record<string, number>): boolean {
  if (!branchId || branchId === 'local-main') return false;
  try {
    const s = storage();
    const parsed = JSON.parse(s?.getItem(key(branchId)) || 'null') as { updatedAt?: string; values?: Record<string, number> } | null;
    if (!s || !parsed?.values) return false;
    const next = { ...parsed.values };
    for (const [productId, delta] of Object.entries(deltas)) {
      const current = Number(next[productId] ?? 0);
      const amount = Number(delta);
      if (!Number.isFinite(amount) || current + amount < -0.0001) return false;
      next[productId] = Math.max(0, Math.round((current + amount) * 100) / 100);
    }
    s.setItem(key(branchId), JSON.stringify({ updatedAt: new Date().toISOString(), values: next }));
    return true;
  } catch { return false; }
}

export function cacheDefaultBranchId(shopId: string, branchId: string): void {
  if (!shopId || !branchId) return;
  try { storage()?.setItem(`nexfix_default_branch_v1:${shopId}`, branchId); } catch { /* optional cache */ }
}

export function getDefaultBranchId(shopId: string): string | null {
  if (!shopId) return null;
  try { return storage()?.getItem(`nexfix_default_branch_v1:${shopId}`) || null; } catch { return null; }
}

/** Cache the server-resolved branch for this exact shop and desktop identity. */
export function cachePOSDeviceBranchId(shopId: string, branchId: string): void {
  if (!shopId || !branchId) return;
  try {
    const deviceId = getMachineIdentity().id;
    storage()?.setItem(`nexfix_device_branch_v1:${shopId}:${deviceId}`, branchId);
  } catch { /* the server remains authoritative when local caching is unavailable */ }
}

export function getCachedPOSDeviceBranchId(shopId: string): string | null {
  if (!shopId) return null;
  try {
    const deviceId = getMachineIdentity().id;
    return storage()?.getItem(`nexfix_device_branch_v1:${shopId}:${deviceId}`) || null;
  } catch { return null; }
}

export function clearCachedPOSDeviceBranchId(shopId: string): void {
  if (!shopId) return;
  try {
    const deviceId = getMachineIdentity().id;
    storage()?.removeItem(`nexfix_device_branch_v1:${shopId}:${deviceId}`);
  } catch { /* optional cache cleanup */ }
}

export function hasMultipleCachedBranches(shopId: string): boolean {
  if (!shopId) return false;
  try {
    const parsed = JSON.parse(storage()?.getItem(`nexfix_branches_v1:${shopId}`) || '[]') as Array<{ active?: boolean }>;
    return Array.isArray(parsed) && parsed.filter(branch => branch.active !== false).length > 1;
  } catch { return false; }
}

/** Do not display or edit a cached quantity until this Inventory view loaded that exact branch. */
export function isBranchStockCacheReady(
  selectedBranchId: string,
  loadedBranchId: string,
  hasCachedStock: boolean,
  cachedDeviceBranchId = '',
  offline = false,
): boolean {
  if (!selectedBranchId || selectedBranchId === 'local-main' || !hasCachedStock) return false;
  const loadedThisView = selectedBranchId === loadedBranchId;
  const previouslyVerifiedOfflineBranch = offline && selectedBranchId === cachedDeviceBranchId;
  return loadedThisView || previouslyVerifiedOfflineBranch;
}

/** A cloud-bound POS must resolve its server branch before treating legacy local-main stock as safe. */
export function isLocalMainStockReady(shopId: string, multipleBranches: boolean): boolean {
  return !shopId && !multipleBranches;
}

/** Resolve the branch used by the single-branch POS UI without requiring a Settings selector. */
export function getPOSBranchId(shopId: string, configuredBranchId?: string | null): string {
  // Once resolved online, the device's server-side branch assignment is the
  // source of truth even if the old local Settings value is stale.
  const cachedDeviceBranchId = getCachedPOSDeviceBranchId(shopId);
  if (cachedDeviceBranchId) return cachedDeviceBranchId;
  const configured = String(configuredBranchId || '').trim();
  if (configured && configured !== 'local-main') return configured;
  // A multi-branch shop must never silently route an unassigned POS to Main.
  if (hasMultipleCachedBranches(shopId)) return 'local-main';
  return getDefaultBranchId(shopId) || 'local-main';
}


/** Use a single-product server read only when the full branch refresh fails. */
export function shouldReadBranchStockProductFallback(fullBranchRefreshSucceeded: boolean): boolean {
  return !fullBranchRefreshSucceeded;
}


/** Remove one stale cached quantity so the UI cannot retry it if server refresh fails. */
export function invalidateCachedBranchStockProduct(branchId: string, productId: string): boolean {
  if (!branchId || branchId === 'local-main' || !productId) return false;
  try {
    const s = storage();
    if (!s) return false;
    const parsed = JSON.parse(s.getItem(key(branchId)) || 'null') as { values?: Record<string, number> } | null;
    if (!parsed?.values || typeof parsed.values !== 'object' || Array.isArray(parsed.values)) return false;
    const values = { ...parsed.values };
    delete values[productId];
    s.setItem(key(branchId), JSON.stringify({ updatedAt: new Date().toISOString(), values }));
    return true;
  } catch { return false; }
}

/** Identify only the server compare-and-set stale-quantity rejection. */
export function isStaleBranchStockConflict(error: string | null | undefined): boolean {
  return typeof error === 'string' && error.toLowerCase().includes('stock changed on another pos');
}
