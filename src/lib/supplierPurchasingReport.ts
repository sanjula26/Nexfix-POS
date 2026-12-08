import type { Purchase, PurchaseReturn } from './types.ts';

export interface SupplierPurchasingSummaryRow {
  supplierId: string;
  supplierName: string;
  purchaseCount: number;
  receivedCount: number;
  pendingCount: number;
  receivedValue: number;
  pendingValue: number;
  returnValue: number;
  netReceivedValue: number;
}

/** Read-only supplier totals for the supplied, already date-filtered local records. */
export function buildSupplierPurchasingSummary(
  purchases: readonly Purchase[],
  returns: readonly PurchaseReturn[] = [],
): SupplierPurchasingSummaryRow[] {
  const bySupplier = new Map<string, SupplierPurchasingSummaryRow>();
  const getRow = (supplierId: string, supplierName: string) => {
    const key = supplierId || supplierName.trim().toLowerCase() || 'unknown';
    let row = bySupplier.get(key);
    if (!row) {
      row = {
        supplierId: key,
        supplierName: supplierName || 'Unknown supplier',
        purchaseCount: 0,
        receivedCount: 0,
        pendingCount: 0,
        receivedValue: 0,
        pendingValue: 0,
        returnValue: 0,
        netReceivedValue: 0,
      };
      bySupplier.set(key, row);
    }
    return row;
  };

  for (const purchase of purchases) {
    const row = getRow(purchase.supplierId, purchase.supplierName);
    row.purchaseCount += 1;
    if (purchase.status === 'received') {
      row.receivedCount += 1;
      if (Number.isFinite(purchase.total)) row.receivedValue += Math.max(0, purchase.total);
    } else {
      row.pendingCount += 1;
      if (Number.isFinite(purchase.total)) row.pendingValue += Math.max(0, purchase.total);
    }
  }

  for (const purchaseReturn of returns) {
    const row = getRow(purchaseReturn.supplierId, purchaseReturn.supplierName);
    if (Number.isFinite(purchaseReturn.total)) row.returnValue += Math.max(0, purchaseReturn.total);
  }

  for (const row of bySupplier.values()) row.netReceivedValue = row.receivedValue - row.returnValue;
  return [...bySupplier.values()].sort((a, b) => b.receivedValue + b.pendingValue - (a.receivedValue + a.pendingValue));
}
