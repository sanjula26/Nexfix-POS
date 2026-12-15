import type { Sale } from './types';
import { isRevenueBearingSale } from './reporting.ts';

export type SalesProfitForecastConfidence = 'high' | 'medium' | 'low' | 'insufficient-history';

export interface SalesProfitForecast {
  from: string;
  to: string;
  historyDays: number;
  billCount: number;
  sellingDays: number;
  actualSalesExTax: number;
  actualRecordedProfit: number;
  averageDailySalesExTax: number;
  averageDailyRecordedProfit: number;
  forecast30DaySalesExTax: number;
  forecast60DaySalesExTax: number;
  forecast90DaySalesExTax: number;
  forecast30DayRecordedProfit: number;
  forecast60DayRecordedProfit: number;
  forecast90DayRecordedProfit: number;
  confidence: SalesProfitForecastConfidence;
  confidenceReason: string;
}

const dateKey = (value: string): string => {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return year + '-' + month + '-' + day;
};

const money = (value: number): number =>
  Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;

/**
 * A transparent calendar-day run-rate outlook from saved sale-level values.
 * It is not a seasonal model, a net-profit forecast, or a statutory report.
 */
export function buildSalesProfitForecast(
  sales: readonly Sale[],
  from: string,
  to: string,
): SalesProfitForecast {
  const validSales = sales.filter(sale => isRevenueBearingSale(sale) && dateKey(sale.date));
  const earliestSale = validSales.reduce((earliest, sale) => {
    const day = dateKey(sale.date);
    return !earliest || day < earliest ? day : earliest;
  }, '');
  const today = dateKey(new Date().toISOString());
  const end = to || today;
  const start = from || earliestSale || end;
  const startMs = Date.parse(start + 'T00:00:00');
  const endMs = Date.parse(end + 'T00:00:00');
  const historyDays = Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
    ? Math.floor((endMs - startMs) / 86400000) + 1
    : 0;
  const selected = historyDays > 0
    ? validSales.filter(sale => {
      const day = dateKey(sale.date);
      return day >= start && day <= end;
    })
    : [];
  const actualSalesExTax = money(selected.reduce((sum, sale) => {
    const total = Number.isFinite(sale.total) ? sale.total : 0;
    const tax = Number.isFinite(sale.tax) ? sale.tax : 0;
    return sum + Math.max(0, total - tax);
  }, 0));
  const actualRecordedProfit = money(selected.reduce((sum, sale) =>
    sum + (Number.isFinite(sale.profit) ? sale.profit : 0), 0));
  const sellingDays = new Set(selected.map(sale => dateKey(sale.date))).size;
  const billCount = selected.length;
  const averageDailySalesExTax = historyDays ? actualSalesExTax / historyDays : 0;
  const averageDailyRecordedProfit = historyDays ? actualRecordedProfit / historyDays : 0;
  const confidence: SalesProfitForecastConfidence = historyDays >= 180 && sellingDays >= 30
    ? 'high'
    : historyDays >= 90 && sellingDays >= 12
      ? 'medium'
      : historyDays >= 30 && sellingDays >= 6
        ? 'low'
        : 'insufficient-history';
  const confidenceReason = confidence === 'high'
    ? 'At least 180 calendar days and 30 distinct selling days are available.'
    : confidence === 'medium'
      ? 'At least 90 calendar days and 12 distinct selling days are available.'
      : confidence === 'low'
        ? 'At least 30 calendar days and 6 distinct selling days are available; treat the outlook as indicative.'
        : 'Insufficient recorded history or selling activity for a dependable baseline outlook.';
  return {
    from: start,
    to: end,
    historyDays,
    billCount,
    sellingDays,
    actualSalesExTax,
    actualRecordedProfit,
    averageDailySalesExTax: money(averageDailySalesExTax),
    averageDailyRecordedProfit: money(averageDailyRecordedProfit),
    forecast30DaySalesExTax: money(averageDailySalesExTax * 30),
    forecast60DaySalesExTax: money(averageDailySalesExTax * 60),
    forecast90DaySalesExTax: money(averageDailySalesExTax * 90),
    forecast30DayRecordedProfit: money(averageDailyRecordedProfit * 30),
    forecast60DayRecordedProfit: money(averageDailyRecordedProfit * 60),
    forecast90DayRecordedProfit: money(averageDailyRecordedProfit * 90),
    confidence,
    confidenceReason,
  };
}
