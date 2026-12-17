import type { Purchase, PurchaseReturn, Supplier } from './types.ts';
import type { SupplierPayment } from './supplierPayments.ts';

export interface SupplierPurchasingSummaryRow {
  supplierId: string;
  supplierName: string;
  purchaseCount: number;
  receivedCount: number;
  pendingCount: number;
  returnCount: number;
  paymentCount: number;
  receivedValue: number;
  pendingValue: number;
  returnValue: number;
  paymentValue: number;
  /** Change in supplier payable during this date range; not the closing balance. */
  netPayableMovement: number;
}

const money = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

/** Read-only shop-wide supplier activity for the supplied, already date-filtered local records. */
export function buildSupplierPurchasingSummary(
  purchases: readonly Purchase[],
  returns: readonly PurchaseReturn[] = [],
  payments: readonly SupplierPayment[] = [],
  suppliers: readonly Supplier[] = [],
): SupplierPurchasingSummaryRow[] {
  const supplierNameById = new Map(suppliers.map(supplier => [supplier.id, supplier.name]));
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
        returnCount: 0,
        paymentCount: 0,
        receivedValue: 0,
        pendingValue: 0,
        returnValue: 0,
        paymentValue: 0,
        netPayableMovement: 0,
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
    if (!Number.isFinite(purchaseReturn.total) || purchaseReturn.total <= 0) continue;
    row.returnCount += 1;
    row.returnValue += purchaseReturn.total;
  }

  for (const payment of payments) {
    if (!Number.isFinite(payment.amount) || payment.amount <= 0) continue;
    const row = getRow(payment.supplierId, supplierNameById.get(payment.supplierId) || '');
    row.paymentCount += 1;
    row.paymentValue += payment.amount;
  }

  for (const row of bySupplier.values()) {
    row.receivedValue = money(row.receivedValue);
    row.pendingValue = money(row.pendingValue);
    row.returnValue = money(row.returnValue);
    row.paymentValue = money(row.paymentValue);
    row.netPayableMovement = money(row.receivedValue - row.returnValue - row.paymentValue);
  }
  return [...bySupplier.values()].sort((a, b) =>
    (b.receivedValue + b.pendingValue) - (a.receivedValue + a.pendingValue) ||
    a.supplierName.localeCompare(b.supplierName),
  );
}
