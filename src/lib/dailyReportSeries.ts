import { businessDateKey, DEFAULT_BUSINESS_TIMEZONE, saleBusinessDateKey } from './utils.ts';
const reportDayKey = (value: string | Date): string => businessDateKey(value, 'UTC');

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
  timezone = DEFAULT_BUSINESS_TIMEZONE,
): DailyReportSeriesRow[] {
  const safeDayCount = Number.isFinite(dayCount) && dayCount > 0
    ? Math.max(1, Math.floor(dayCount))
    : 1;
  const aggregate = (rows: readonly DailyReportSourceRow[]) => {
    const byDay = new Map<string, { revenue: number; profit: number }>();
    for (const sale of rows) {
      const key = saleBusinessDateKey(sale, timezone);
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
  const asOfKey = businessDateKey(asOf, timezone);
  const fromKey = reportDayKey(from);
  const [year, month, day] = fromKey.split('-').map(Number);
  const compareStart = compareRange ? reportDayKey(compareRange[0]) : '';
  const [compareYear, compareMonth, compareDate] = compareStart.split('-').map(Number);
  const compareEnd = compareRange ? reportDayKey(compareRange[1]) : '';

  for (let index = 0; index < safeDayCount; index++) {
    const currentDate = new Date(Date.UTC(year, month - 1, day + index));
    const currentKey = reportDayKey(currentDate);
    if (!currentKey || currentKey > asOfKey) break;
    const current = currentByDay.get(currentKey);
    let compareRevenue: number | null = null;
    let compareProfit: number | null = null;
    if (compareRange) {
      const compareDay = new Date(Date.UTC(compareYear, compareMonth - 1, compareDate + index));
      const compareKey = reportDayKey(compareDay);
      if (compareKey && compareKey <= compareEnd) {
        const compare = compareByDay.get(compareKey);
        compareRevenue = compare?.revenue ?? 0;
        compareProfit = compare?.profit ?? 0;
      }
    }
    out.push({
      d: currentDate.toLocaleDateString('en-GB', { timeZone: 'UTC', day: '2-digit', month: 'short' }),
      revenue: current?.revenue ?? 0,
      profit: current?.profit ?? 0,
      compareRevenue,
      compareProfit,
    });
  }
  return out;
}
