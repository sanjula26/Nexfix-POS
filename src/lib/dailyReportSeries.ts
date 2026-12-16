import { saleBusinessDateKey } from './utils.ts';
const reportDayKey = (value: string | Date): string => {
  const date = typeof value === 'string' ? new Date(value) : value;
  if (!Number.isFinite(date.getTime())) return '';
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
};

export interface DailyReportSourceRow {
  date: string;
  total: number;
  profit: number;
}

export interface DailyReportSeriesRow {
  d: string;
  revenue: number;
  profit: number;
  compareRevenue: number | null;
  compareProfit: number | null;
}

/**
 * Aggregate transaction rows once by calendar day, then build the full selected
 * period. Chart callers can window the returned series separately while exports
 * retain every day. This avoids filtering the full sales array once per day.
 */
export function buildDailyReportSeries(
  sales: readonly DailyReportSourceRow[],
  compareSales: readonly DailyReportSourceRow[],
  from: Date,
  dayCount: number,
  compareRange: readonly [Date, Date] | null,
  asOf: Date,
): DailyReportSeriesRow[] {
  const safeDayCount = Number.isFinite(dayCount) && dayCount > 0
    ? Math.max(1, Math.floor(dayCount))
    : 1;
  const aggregate = (rows: readonly DailyReportSourceRow[]) => {
    const byDay = new Map<string, { revenue: number; profit: number }>();
    for (const sale of rows) {
      const key = saleBusinessDateKey(sale);
      if (!key) continue;
      const current = byDay.get(key) || { revenue: 0, profit: 0 };
      current.revenue += Number.isFinite(sale.total) ? sale.total : 0;
      current.profit += Number.isFinite(sale.profit) ? sale.profit : 0;
      byDay.set(key, current);
    }
    return byDay;
  };
  const currentByDay = aggregate(sales);
  const compareByDay = aggregate(compareSales);
  const out: DailyReportSeriesRow[] = [];
  const asOfDay = new Date(asOf.getFullYear(), asOf.getMonth(), asOf.getDate());

  for (let index = 0; index < safeDayCount; index++) {
    const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + index);
    if (day > asOfDay) break;
    const current = currentByDay.get(reportDayKey(day));
    let compareRevenue: number | null = null;
    let compareProfit: number | null = null;
    if (compareRange) {
      const compareDay = new Date(compareRange[0].getFullYear(), compareRange[0].getMonth(), compareRange[0].getDate() + index);
      if (compareDay <= compareRange[1]) {
        const compare = compareByDay.get(reportDayKey(compareDay));
        compareRevenue = compare?.revenue ?? 0;
        compareProfit = compare?.profit ?? 0;
      }
    }
    out.push({
      d: day.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }),
      revenue: current?.revenue ?? 0,
      profit: current?.profit ?? 0,
      compareRevenue,
      compareProfit,
    });
  }
  return out;
}
