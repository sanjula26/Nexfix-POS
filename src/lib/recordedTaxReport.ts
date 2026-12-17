import type { Sale } from './types';
import { DEFAULT_BUSINESS_TIMEZONE, saleBusinessDateKey } from './utils.ts';
import { isRevenueBearingSale } from './reporting.ts';

export interface RecordedTaxBill {
  id: string;
  date: string;
  billNo: string;
  customerName: string;
  cashierName: string;
  billTotal: number;
  recordedTax: number;
}
export interface RecordedTaxDay {
  date: string;
  bills: number;
  billTotal: number;
  recordedTax: number;
}
export interface RecordedTaxSummary {
  bills: number;
  billTotal: number;
  recordedTax: number;
  daily: RecordedTaxDay[];
  rows: RecordedTaxBill[];
}
const finite = (value: number) => Number.isFinite(value) ? value : 0;
const inRange = (date: string, from: string, to: string) => Boolean(date) && (!from || date >= from) && (!to || date <= to);

/** Summarizes only the tax amounts saved on recognized POS sales; it is not a VAT return. */
export function buildRecordedTaxSummary(sales: Sale[], from: string, to: string, timezone = DEFAULT_BUSINESS_TIMEZONE): RecordedTaxSummary {
  const rows = sales
    .filter(sale => isRevenueBearingSale(sale) && inRange(saleBusinessDateKey(sale, timezone), from, to))
    .map(sale => ({
      id: sale.id,
      date: saleBusinessDateKey(sale, timezone),
      billNo: sale.billNo,
      customerName: sale.customerName || 'Walk-in',
      cashierName: sale.cashierName || '—',
      billTotal: finite(sale.total),
      recordedTax: finite(sale.tax),
    }))
    .sort((a, b) => a.date.localeCompare(b.date) || a.billNo.localeCompare(b.billNo));
  const byDay = new Map<string, RecordedTaxDay>();
  rows.forEach(row => {
    const day = byDay.get(row.date) || { date: row.date, bills: 0, billTotal: 0, recordedTax: 0 };
    day.bills += 1;
    day.billTotal += row.billTotal;
    day.recordedTax += row.recordedTax;
    byDay.set(row.date, day);
  });
  const daily = [...byDay.values()];
  return {
    bills: rows.length,
    billTotal: rows.reduce((sum, row) => sum + row.billTotal, 0),
    recordedTax: rows.reduce((sum, row) => sum + row.recordedTax, 0),
    daily,
    rows,
  };
}
