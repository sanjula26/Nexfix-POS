import type { Exchange, Product, Sale } from './types';

export interface InventoryIntelligenceRow {
  productId: string;
  name: string;
  sku: string;
  category: string;
  brand: string;
  stock: number;
  reorderLevel: number;
  minimumReorderGap: number;
  unitCost: number | null;
  stockCostValue: number | null;
  lastSoldAt: string | null;
  lastReturnedAt: string | null;
  daysSinceLastStockActivity: number | null;
  ageSource: 'last-sale' | 'last-return' | 'product-created' | 'unknown';
}

export interface InventoryIntelligenceSummary {
  stockUnits: number;
  valuedStockCost: number;
  unvaluedStockItems: number;
  lowStock: InventoryIntelligenceRow[];
  outOfStock: InventoryIntelligenceRow[];
  deadStock30: InventoryIntelligenceRow[];
  deadStock60: InventoryIntelligenceRow[];
  deadStock90: InventoryIntelligenceRow[];
  deadStock180: InventoryIntelligenceRow[];
  neverSold: InventoryIntelligenceRow[];
  rows: InventoryIntelligenceRow[];
}

/**
 * Read-only stock ageing based on current on-hand quantities and retained sales.
 * It deliberately does not estimate average inventory, turnover or GMROI:
 * those require a complete historical stock valuation ledger/snapshots.
 */
export function buildInventoryIntelligence(
  products: readonly Product[],
  sales: readonly Sale[],
  exchanges: readonly Exchange[] = [],
  asOf: Date = new Date(),
): InventoryIntelligenceSummary {
  // Exchange records retain the original bill number and item index. A partial
  // return leaves the original bill completed, so subtract returned quantities
  // per original sale line before deciding whether that product was still sold.
  const returnedByBillLine = new Map<string, number>();
  const returnedByBillProduct = new Map<string, number>();
  for (const exchange of exchanges) {
    for (const item of exchange.items || []) {
      const productKey = exchange.billNo + ':p:' + item.productId;
      returnedByBillProduct.set(productKey, (returnedByBillProduct.get(productKey) || 0) + Math.max(0, Number(item.qty) || 0));
      if (Number.isInteger(item.itemIdx) && item.itemIdx! >= 0) {
        const lineKey = exchange.billNo + ':i:' + item.itemIdx;
        returnedByBillLine.set(lineKey, (returnedByBillLine.get(lineKey) || 0) + Math.max(0, Number(item.qty) || 0));
      }
    }
  }

  const lastReturnedByProduct = new Map<string, number>();
  for (const exchange of exchanges) {
    const returnedAt = Date.parse(exchange.date);
    if (!Number.isFinite(returnedAt)) continue;
    for (const item of exchange.items || []) {
      if (!item.productId || !Number.isFinite(item.qty) || item.qty <= 0) continue;
      const previous = lastReturnedByProduct.get(item.productId);
      if (previous === undefined || returnedAt > previous) lastReturnedByProduct.set(item.productId, returnedAt);
    }
  }

  const lastSoldByProduct = new Map<string, number>();
  for (const sale of sales) {
    if (sale.status !== 'completed' || !Number.isFinite(Date.parse(sale.date))) continue;
    const soldAt = Date.parse(sale.date);
    for (let itemIdx = 0; itemIdx < sale.items.length; itemIdx++) {
      const item = sale.items[itemIdx];
      if (!item.productId || !(item.qty > 0)) continue;
      const lineKey = sale.billNo + ':i:' + itemIdx;
      const productKey = sale.billNo + ':p:' + item.productId;
      const returnedQty = returnedByBillLine.has(lineKey)
        ? returnedByBillLine.get(lineKey) || 0
        : returnedByBillProduct.get(productKey) || 0;
      if (Math.max(0, item.qty - returnedQty) <= 0) continue;
      const previous = lastSoldByProduct.get(item.productId);
      if (previous === undefined || soldAt > previous) lastSoldByProduct.set(item.productId, soldAt);
    }
  }

  const allRows = products
    .filter(product => Number.isFinite(product.stock))
    .map(product => {
      const lastSold = lastSoldByProduct.get(product.id);
      const lastReturned = lastReturnedByProduct.get(product.id);
      const created = Date.parse(product.createdAt);
      const hasCreated = Number.isFinite(created);
      const latestStockActivity = Math.max(lastSold ?? Number.NEGATIVE_INFINITY, lastReturned ?? Number.NEGATIVE_INFINITY);
      const hasStockActivity = Number.isFinite(latestStockActivity);
      const ageBase = hasStockActivity ? latestStockActivity : hasCreated ? created : null;
      const daysSinceStockActivity = ageBase === null ? null : Math.max(0, Math.floor((asOf.getTime() - ageBase) / 86400000));
      const ageSource = hasStockActivity
        ? lastSold !== undefined && lastSold >= (lastReturned ?? Number.NEGATIVE_INFINITY) ? 'last-sale' as const : 'last-return' as const
        : hasCreated ? 'product-created' as const : 'unknown' as const;
      const validCost = Number.isFinite(product.cost) && product.cost >= 0;
      const reorderLevel = Number.isFinite(product.reorderLevel) && product.reorderLevel > 0 ? product.reorderLevel : 0;
      const stockCostValue = product.stock > 0 && validCost ? product.stock * product.cost : null;
      return {
        productId: product.id,
        name: product.name,
        sku: product.sku,
        category: product.category,
        brand: product.brand,
        stock: product.stock,
        reorderLevel,
        minimumReorderGap: Math.max(0, reorderLevel - Math.max(0, product.stock)),
        unitCost: product.stock > 0 && validCost ? product.cost : null,
        stockCostValue: Number.isFinite(stockCostValue) ? stockCostValue : null,
        lastSoldAt: lastSold === undefined ? null : new Date(lastSold).toISOString(),
        lastReturnedAt: lastReturned === undefined ? null : new Date(lastReturned).toISOString(),
        daysSinceLastStockActivity: daysSinceStockActivity,
        ageSource,
      };
    });

  const rows = allRows
    .filter(row => row.stock > 0)
    .sort((a, b) => (b.daysSinceLastStockActivity ?? -1) - (a.daysSinceLastStockActivity ?? -1));
  const activeProductIds = new Set(products.filter(product => product.active).map(product => product.id));
  const lowStock = allRows
    .filter(row => activeProductIds.has(row.productId) && row.reorderLevel > 0 && row.stock > 0 && row.stock <= row.reorderLevel)
    .sort((a, b) => a.stock - b.stock);
  const outOfStock = allRows
    .filter(row => activeProductIds.has(row.productId) && row.reorderLevel > 0 && row.stock <= 0)
    .sort((a, b) => a.stock - b.stock);

  const aged = (days: number) => rows.filter(row => row.daysSinceLastStockActivity !== null && row.daysSinceLastStockActivity >= days);
  const neverSold = rows.filter(row => row.lastSoldAt === null && row.lastReturnedAt === null && row.ageSource === 'product-created');
  return {
    stockUnits: rows.reduce((sum, row) => sum + row.stock, 0),
    valuedStockCost: rows.reduce((sum, row) => sum + (row.stockCostValue ?? 0), 0),
    unvaluedStockItems: rows.filter(row => row.stockCostValue === null).length,
    lowStock,
    outOfStock,
    deadStock30: aged(30),
    deadStock60: aged(60),
    deadStock90: aged(90),
    deadStock180: aged(180),
    neverSold,
    rows,
  };
}
