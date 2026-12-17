import type { Expense, Sale } from './types';
import { businessDateKey, DEFAULT_BUSINESS_TIMEZONE, saleBusinessDateKey } from './utils.ts';
import { isRevenueBearingSale } from './reporting.ts';

export interface ProfitLossRow {
  day: string;
  bills: number;
  sales: number;
  grossProfit: number;
  expenses: number;
  netOperatingResult: number;
  grossMarginPct: number | null;
  netMarginPct: number | null;
}
export interface ProfitLossReport {
  bills: number;
  sales: number;
  grossProfit: number;
  expenses: number;
  netOperatingResult: number;
  grossMarginPct: number | null;
  netMarginPct: number | null;
  daily: ProfitLossRow[];
}
const finite = (value: number) => Number.isFinite(value) ? value : 0;
const inRange = (day: string, from: string, to: string) => (!from || day >= from) && (!to || day <= to);
const margin = (value: number, sales: number) => sales > 0 ? Math.round(value / sales * 10000) / 100 : null;

/** Operational P&L based only on POS-recorded bill profit and saved expenses. */
export function buildProfitLossReport(sales: Sale[], expenses: Expense[], from: string, to: string, timezone = DEFAULT_BUSINESS_TIMEZONE): ProfitLossReport {
  const byDay = new Map<string, { bills: number; sales: number; grossProfit: number; expenses: number }>();
  const getDay = (day: string) => {
    const row = byDay.get(day);
    if (row) return row;
    const created = { bills: 0, sales: 0, grossProfit: 0, expenses: 0 };
    byDay.set(day, created);
    return created;
  };
  for (const sale of sales) {
    const day = saleBusinessDateKey(sale, timezone);
    if (!day || !isRevenueBearingSale(sale) || !inRange(day, from, to)) continue;
    const row = getDay(day);
    row.bills += 1;
    row.sales += finite(sale.total);
    row.grossProfit += finite(sale.profit);
  }
  for (const expense of expenses) {
    const day = businessDateKey(expense.date, timezone);
    if (!day || !inRange(day, from, to)) continue;
    getDay(day).expenses += finite(expense.amount);
  }
  const daily = [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([day, row]) => ({
    day, ...row, netOperatingResult: row.grossProfit - row.expenses,
    grossMarginPct: margin(row.grossProfit, row.sales),
    netMarginPct: margin(row.grossProfit - row.expenses, row.sales),
  }));
  const bills = daily.reduce((sum, row) => sum + row.bills, 0);
  const salesTotal = daily.reduce((sum, row) => sum + row.sales, 0);
  const grossProfit = daily.reduce((sum, row) => sum + row.grossProfit, 0);
  const expenseTotal = daily.reduce((sum, row) => sum + row.expenses, 0);
  return {
    bills, sales: salesTotal, grossProfit, expenses: expenseTotal,
    netOperatingResult: grossProfit - expenseTotal,
    grossMarginPct: margin(grossProfit, salesTotal),
    netMarginPct: margin(grossProfit - expenseTotal, salesTotal),
    daily,
  };
}
