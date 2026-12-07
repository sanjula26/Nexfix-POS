import type { Product, Sale } from './types';

export interface InventoryIntelligenceRow {
  productId: string;
  name: string;
  sku: string;
  category: string;
  brand: string;
  stock: number;
  unitCost: number | null;
  stockCostValue: number | null;
  lastSoldAt: string | null;
  daysSinceLastSale: number | null;
  ageSource: 'last-sale' | 'product-created' | 'unknown';
}

export interface InventoryIntelligenceSummary {
  stockUnits: number;
  valuedStockCost: number;
  unvaluedStockItems: number;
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
  asOf: Date = new Date(),
): InventoryIntelligenceSummary {
  const lastSoldByProduct = new Map<string, number>();
  for (const sale of sales) {
    if (sale.status !== 'completed' || !Number.isFinite(Date.parse(sale.date))) continue;
    const soldAt = Date.parse(sale.date);
    for (const item of sale.items) {
      if (!item.productId || !(item.qty > 0)) continue;
      const previous = lastSoldByProduct.get(item.productId);
      if (previous === undefined || soldAt > previous) lastSoldByProduct.set(item.productId, soldAt);
    }
  }

  const rows = products
    .filter(product => Number.isFinite(product.stock) && product.stock > 0)
    .map(product => {
      const lastSold = lastSoldByProduct.get(product.id);
      const created = Date.parse(product.createdAt);
      const hasCreated = Number.isFinite(created);
      const ageBase = lastSold ?? (hasCreated ? created : null);
      const days = ageBase === null ? null : Math.max(0, Math.floor((asOf.getTime() - ageBase) / 86400000));
      const validCost = Number.isFinite(product.cost) && product.cost >= 0;
      return {
        productId: product.id,
        name: product.name,
        sku: product.sku,
        category: product.category,
        brand: product.brand,
        stock: product.stock,
        unitCost: validCost ? product.cost : null,
        stockCostValue: validCost ? product.stock * product.cost : null,
        lastSoldAt: lastSold === undefined ? null : new Date(lastSold).toISOString(),
        daysSinceLastSale: days,
        ageSource: lastSold !== undefined ? 'last-sale' as const : hasCreated ? 'product-created' as const : 'unknown' as const,
      };
    })
    .sort((a, b) => (b.daysSinceLastSale ?? -1) - (a.daysSinceLastSale ?? -1));

  const aged = (days: number) => rows.filter(row => row.daysSinceLastSale !== null && row.daysSinceLastSale >= days);
  const neverSold = rows.filter(row => row.lastSoldAt === null && row.ageSource === 'product-created');
  return {
    stockUnits: rows.reduce((sum, row) => sum + row.stock, 0),
    valuedStockCost: rows.reduce((sum, row) => sum + (row.stockCostValue ?? 0), 0),
    unvaluedStockItems: rows.filter(row => row.stockCostValue === null).length,
    deadStock30: aged(30),
    deadStock60: aged(60),
    deadStock90: aged(90),
    deadStock180: aged(180),
    neverSold,
    rows,
  };
}
