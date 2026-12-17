import type { Exchange, PaymentMethod, Sale } from './types';
import { businessDateKey, DEFAULT_BUSINESS_TIMEZONE, saleBusinessDateKey } from './utils.ts';

/** True only for bill statuses that contribute to recognized sales revenue. */
export function isRevenueBearingSale(sale: Pick<Sale, 'status'>): boolean {
  return sale.status === 'completed';
}

export interface PaymentMethodSummary {
  method: PaymentMethod;
  transactions: number;
  amount: number;
}

/** Aggregate the actual tender legs; legacy bills without legs fall back to the saved bill payment. */
export function buildPaymentMethodSummary(sales: readonly Sale[]): PaymentMethodSummary[] {
  const totals = new Map<PaymentMethod, PaymentMethodSummary>();
  for (const sale of sales) {
    const legs = sale.payments?.length
      ? sale.payments
      : [{ method: sale.payment, amount: sale.total }];
    for (const leg of legs) {
      const current = totals.get(leg.method) ?? { method: leg.method, transactions: 0, amount: 0 };
      const value = Number(leg.amount);
      current.transactions += 1;
      if (Number.isFinite(value)) current.amount += value;
      totals.set(leg.method, current);
    }
  }
  return [...totals.values()].sort((a, b) => b.amount - a.amount || a.method.localeCompare(b.method));
}

export interface DailySalesSummary {
  day: string;
  bills: number;
  units: number;
  grossSales: number;
  refunds: number;
  netSales: number;
  recordedProfit: number;
}

const amount = (value: unknown) => Math.max(0, Number(value) || 0);
const inRange = (day: string, from: string, to: string) =>
  (!from || day >= from) && (!to || day <= to);

/**
 * Builds daily sales using the date of each sale and the date of each refund.
 * Legacy fully-refunded bills without refund events are reconciled on the
 * original bill date, matching the POS day-end compatibility behavior.
 */
export function buildDailySalesSummary(
  sales: Sale[],
  exchanges: Exchange[],
  from: string,
  to: string,
  timezone = DEFAULT_BUSINESS_TIMEZONE,
): DailySalesSummary[] {
  const days = new Map<string, DailySalesSummary>();
  const getDay = (day: string) => {
    const existing = days.get(day);
    if (existing) return existing;
    const created: DailySalesSummary = {
      day, bills: 0, units: 0, grossSales: 0, refunds: 0, netSales: 0, recordedProfit: 0,
    };
    days.set(day, created);
    return created;
  };

  for (const sale of sales) {
    const saleDay = saleBusinessDateKey(sale, timezone);
    // Fully exchanged bills have all original items returned; replacements are separate sales.
    const includedStatus = sale.status === 'completed' || sale.status === 'refunded';
    if (saleDay && includedStatus && inRange(saleDay, from, to)) {
      const row = getDay(saleDay);
      row.grossSales += amount(sale.total);
      if (sale.status === 'completed') {
        row.bills += 1;
        row.units += sale.items.reduce((sum, item) => sum + amount(item.qty), 0);
        row.recordedProfit += Number(sale.profit) || 0;
      } else if (!(sale.refunds || []).length) {
        // Older fully-refunded bills may not have a separate refund event.
        row.refunds += amount(sale.total);
      }
    }

    for (const refund of sale.refunds || []) {
      const refundDay = businessDateKey(refund.date, timezone);
      if (refundDay && inRange(refundDay, from, to)) getDay(refundDay).refunds += amount(refund.amount);
    }
  }

  for (const exchange of exchanges) {
    const refund = amount(exchange.refund);
    if (refund <= 0) continue;
    const refundDay = businessDateKey(exchange.date, timezone);
    if (refundDay && inRange(refundDay, from, to)) getDay(refundDay).refunds += refund;
  }

  return [...days.values()]
    .map(row => ({ ...row, netSales: row.grossSales - row.refunds }))
    .sort((a, b) => a.day.localeCompare(b.day));
}
