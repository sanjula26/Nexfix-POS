import type { Exchange, Product, Sale } from './types';

export type ForecastConfidence = 'high' | 'medium' | 'low' | 'insufficient-history';

const localDateKey = (date: Date): string =>
  date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');

export interface ProductDemandPlan {
  productId: string;
  name: string;
  sku: string;
  category: string;
  brand: string;
  currentStock: number;
  unitCost: number | null;
  stockCostValue: number | null;
  unitsSold: number;
  revenue: number;
  activeSellingDays: number;
  averageUnitsPerDay: number;
  forecast30Days: number;
  forecast60Days: number;
  forecast90Days: number;
  daysOfStockCover: number | null;
  estimatedStockoutDate: string | null;
  suggestedReorderQty: number;
  estimatedCashToReorder: number | null;
  confidence: ForecastConfidence;
  confidenceReason: string;
}

export interface FuturePlanningSummary {
  from: string;
  to: string;
  historyDays: number;
  rows: ProductDemandPlan[];
  likelyStockouts30Days: ProductDemandPlan[];
  likelyStockouts60Days: ProductDemandPlan[];
  noRecentSales: ProductDemandPlan[];
  excessStock: ProductDemandPlan[];
  uncostedReorderItems: ProductDemandPlan[];
}

/**
 * Evidence-aware demand planning from retained completed sales.
 *
 * This is a baseline run-rate forecast, not a seasonal or stockout-adjusted
 * prediction. It deliberately exposes low-confidence/insufficient-history
 * rows and does not infer demand while a product was unavailable.
 */
export function buildFuturePlanning(
  products: readonly Product[],
  sales: readonly Sale[],
  exchanges: readonly Exchange[] = [],
  asOf: Date = new Date(),
  historyDays = 90,
  leadTimeDays = 14,
  targetCoverDays = 30,
): FuturePlanningSummary {
  const safeDays = Number.isFinite(historyDays) ? Math.max(1, Math.floor(historyDays)) : 90;
  const safeLead = Number.isFinite(leadTimeDays) ? Math.max(0, Math.floor(leadTimeDays)) : 14;
  const safeCover = Number.isFinite(targetCoverDays) ? Math.max(1, Math.floor(targetCoverDays)) : 30;
  const end = new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate(), 23, 59, 59, 999);
  // Use local calendar arithmetic so DST changes do not shift the lookback
  // boundary into an adjacent day or truncate its first day.
  const start = new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate() - (safeDays - 1), 0, 0, 0, 0);
  const startMs = start.getTime();
  const endMs = end.getTime();

  const returnedByLine = new Map<string, number>();
  // Legacy returns have no item index, so index them by bill and product once.
  // This avoids scanning every legacy return for every sale during long history reports.
  const legacyReturnsByBill = new Map<string, Map<string, number>>();
  for (const exchange of exchanges) {
    const returnedAt = Date.parse(exchange.date);
    if (!Number.isFinite(returnedAt) || returnedAt < startMs || returnedAt > endMs) continue;
    for (const item of exchange.items || []) {
      const qty = Number.isFinite(item.qty) && item.qty > 0 ? item.qty : 0;
      if (Number.isInteger(item.itemIdx) && item.itemIdx! >= 0) {
        const lineKey = exchange.billNo + ':i:' + item.itemIdx;
        returnedByLine.set(lineKey, (returnedByLine.get(lineKey) || 0) + qty);
      } else {
        let byProduct = legacyReturnsByBill.get(exchange.billNo);
        if (!byProduct) {
          byProduct = new Map<string, number>();
          legacyReturnsByBill.set(exchange.billNo, byProduct);
        }
        byProduct.set(item.productId, (byProduct.get(item.productId) || 0) + qty);
      }
    }
  }

  const totals = new Map<string, { units: number; revenue: number; sellingDays: Set<string> }>();
  for (const sale of sales) {
    if (sale.status !== 'completed') continue;
    const soldAt = Date.parse(sale.date);
    if (!Number.isFinite(soldAt) || soldAt < startMs || soldAt > endMs) continue;
    const day = localDateKey(new Date(soldAt));
    const remainingLegacyReturns = new Map(legacyReturnsByBill.get(sale.billNo) || []);
    for (let index = 0; index < sale.items.length; index++) {
      const item = sale.items[index];
      if (!item.productId || !Number.isFinite(item.qty) || item.qty <= 0) continue;
      const lineKey = sale.billNo + ':i:' + index;
      const exactReturned = returnedByLine.get(lineKey) || 0;
      const legacyRemaining = remainingLegacyReturns.get(item.productId) || 0;
      const legacyReturned = Math.min(Math.max(0, item.qty - exactReturned), legacyRemaining);
      if (legacyReturned > 0) remainingLegacyReturns.set(item.productId, legacyRemaining - legacyReturned);
      const netQty = Math.max(0, item.qty - exactReturned - legacyReturned);
      if (netQty <= 0) continue;
      const row = totals.get(item.productId) || { units: 0, revenue: 0, sellingDays: new Set<string>() };
      row.units += netQty;
      row.revenue += netQty * (Number.isFinite(item.price) ? item.price : 0);
      row.sellingDays.add(day);
      totals.set(item.productId, row);
    }
  }

  const rows = products.filter(product => product.active).map(product => {
    const total = totals.get(product.id) || { units: 0, revenue: 0, sellingDays: new Set<string>() };
    const average = total.units / safeDays;
    const stock = Number.isFinite(product.stock) ? Math.max(0, product.stock) : 0;
    const validCost = Number.isFinite(product.cost) && product.cost >= 0;
    const unitCost = validCost ? product.cost : null;
    const stockCostValue = unitCost === null ? null : stock * unitCost;
    const daysCover = average > 0 ? stock / average : null;
    const stockout = daysCover === null ? null : new Date(end.getTime() + daysCover * 86400000);
    const reorderTarget = average * (safeLead + safeCover);
    const suggested = Math.max(0, Math.ceil(reorderTarget - stock));
    const sellingDays = total.sellingDays.size;
    const confidence: ForecastConfidence = safeDays < 30 || total.units === 0
      ? 'insufficient-history'
      : safeDays >= 90 && sellingDays >= 12 ? 'high'
        : safeDays >= 60 && sellingDays >= 6 ? 'medium' : 'low';
    const confidenceReason = confidence === 'high'
      ? 'At least 90 days of history and 12 distinct selling days.'
      : confidence === 'medium'
        ? 'At least 60 days of history and 6 distinct selling days.'
        : confidence === 'low'
          ? 'Limited selling activity; treat the run-rate as indicative only.'
          : total.units === 0
            ? 'No retained completed-sale quantity in the selected history.'
            : 'At least 30 days of history are required for this baseline forecast.';
    return {
      productId: product.id, name: product.name, sku: product.sku,
      category: product.category, brand: product.brand,
      currentStock: stock, unitCost, stockCostValue,
      unitsSold: total.units, revenue: total.revenue,
      activeSellingDays: sellingDays, averageUnitsPerDay: average,
      forecast30Days: average * 30, forecast60Days: average * 60,
      forecast90Days: average * 90, daysOfStockCover: daysCover,
      estimatedStockoutDate: stockout && Number.isFinite(stockout.getTime()) ? stockout.toISOString() : null,
      suggestedReorderQty: suggested,
      estimatedCashToReorder: unitCost === null ? null : suggested * unitCost,
      confidence, confidenceReason,
    };
  }).sort((a, b) => b.suggestedReorderQty - a.suggestedReorderQty || b.revenue - a.revenue);

  const inDays = (row: ProductDemandPlan, days: number) =>
    row.daysOfStockCover !== null && row.daysOfStockCover <= days && row.averageUnitsPerDay > 0;
  return {
    from: localDateKey(start), to: localDateKey(end), historyDays: safeDays, rows,
    likelyStockouts30Days: rows.filter(row => inDays(row, 30)),
    likelyStockouts60Days: rows.filter(row => inDays(row, 60)),
    noRecentSales: rows.filter(row => row.unitsSold === 0),
    excessStock: rows.filter(row => row.daysOfStockCover !== null && row.daysOfStockCover > 90),
    uncostedReorderItems: rows.filter(row => row.suggestedReorderQty > 0 && row.unitCost === null),
  };
}
