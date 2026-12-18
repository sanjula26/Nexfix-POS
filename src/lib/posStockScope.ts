/**
 * Resolve stock scope without ever treating a cloud branch cache as local truth.
 *
 * When a PC has local POS data but its original Cloud shop binding is absent,
 * local stock remains usable for local-only transactions. The unverified branch
 * cache is deliberately ignored; all cloud writes remain blocked until the
 * original shop binding is restored or a verified migration is completed.
 */
export function isCloudBranchStockScoped(
  shopId: string | null | undefined,
  branchId: string | null | undefined,
): boolean {
  return Boolean(shopId?.trim()) && Boolean(branchId?.trim()) && branchId !== 'local-main';
}

/**
 * Cloud-bound branch stock must come from that exact branch's verified cache.
 * An unbound/local-only PC uses its own persisted Product.stock value and must
 * never borrow a branch cache that cannot be tied to a verified Cloud shop.
 */
export function resolvePosAvailableStock(
  shopId: string | null | undefined,
  branchId: string | null | undefined,
  localStock: number,
  cachedBranchStock: number | null | undefined,
): number | null {
  if (!Number.isFinite(localStock) || localStock < 0) return null;
  if (!isCloudBranchStockScoped(shopId, branchId)) return localStock;
  if (cachedBranchStock === null || cachedBranchStock === undefined
    || !Number.isFinite(cachedBranchStock) || cachedBranchStock < 0) return null;
  return cachedBranchStock;
}
