import type { DaySession, PaymentLeg, POSState, Sale, PaymentMethod } from './types';
import type { CustomerCreditPayment } from './customerCredit';
import { dkey, saleBusinessDateKey } from './utils';
import { getCloudShopId } from './cloudSync';
import { getDefaultBranchId } from './branchStock';
import { getEffectiveOpeningFloat, sumEffectiveOpeningFloats } from './openingFloat';

export type TenderTotals = Record<Exclude<PaymentMethod, 'credit'>, number>;

export interface DayEndTotals {
  opening: number;
  grossSales: number;
  refunds: number;
  cashRefunds: number;
  netSales: number;
  cash: number;
  card: number;
  bank: number;
  online_transfer: number;
  mobile: number;
  creditSales: number;
  creditSettled: TenderTotals;
  creditSettledTotal: number;
  expenses: number;
  cashExpenses: number;
  discounts: number;
  expected: number;
  bills: number;
  averageTicket: number;
}

const money = (value: number) => Math.round((Number(value) || 0) * 100) / 100;
const emptyTenders = (): TenderTotals => ({ cash: 0, card: 0, bank: 0, online_transfer: 0, mobile: 0 });
const METHODS = ['cash', 'card', 'bank', 'online_transfer', 'mobile'] as const;

function belongsToSession(
  item: { cashierId?: string; cashierName?: string; by?: string; branchId?: string },
  session?: DaySession,
): boolean {
  if (!session) return true;
  const defaultBranchId = getDefaultBranchId(getCloudShopId()) || 'local-main';
  const effectiveBranch = (branchId?: string) => !branchId || branchId === 'local-main' ? defaultBranchId : branchId;
  if (effectiveBranch((item as { branchId?: string }).branchId) !== effectiveBranch(session.branchId)) return false;
  if (item.cashierId) return item.cashierId === session.cashierId;
  return (item.cashierName || item.by || '') === session.cashierName;
}

function tenderLegs(sale: Sale): PaymentLeg[] {
  const legs = (sale.payments || [])
    .filter(leg => leg.method !== 'credit' && Number.isFinite(leg.amount) && leg.amount > 0)
    .map(leg => ({ ...leg, amount: money(leg.amount) }));

  // A legacy partial-credit bill can have a persisted credit leg for the
  // received-now amount. Filter that leg out above, but do not then lose the
  // actual amountPaid from day-end tender totals. A newer fully-credit bill
  // has amountPaid=0, so this fallback does not count its balance as cash.
  if (!legs.length) {
    const paid = Math.max(0, Number(sale.amountPaid) || 0);
    const received = Math.min(
      Math.max(0, Number(sale.total) || 0),
      paid > 0 ? paid : sale.payment === 'credit' ? 0 : Math.max(0, Number(sale.total) || 0),
    );
    if (received > 0) {
      // Legacy credit bills did not reliably preserve the original tender
      // method; conservatively classify received-now as cash, not credit.
      legs.push({ method: sale.payment === 'credit' ? 'cash' : sale.payment, amount: received });
    }
  }

  // Change is handed back as physical cash. Some split-tender bills persist
  // the gross tender legs, so subtract change from the cash leg before
  // reporting drawer cash (and cash received); never deduct it from card,
  // bank, or mobile tender totals.
  const change = Math.max(0, money(Number(sale.change) || 0));
  if (change > 0) {
    const cashIndex = legs.findIndex(leg => leg.method === 'cash');
    if (cashIndex >= 0) {
      legs[cashIndex] = { ...legs[cashIndex], amount: money(Math.max(0, legs[cashIndex].amount - change)) };
    }
  }
  return legs.filter(leg => leg.amount > 0);
}

function settlementLegs(payment: CustomerCreditPayment): PaymentLeg[] {
  return payment.methods?.length
    ? payment.methods.filter(leg => leg.method !== 'credit' && leg.amount > 0)
    : [{ method: payment.method, amount: payment.amount }];
}

/** Shared calculation used by the live drawer and historical day-close report. */
export function calculateDayEndTotals(
  state: POSState,
  date: string,
  session?: DaySession,
): DayEndTotals {
  const billedSales = state.sales.filter(sale =>
    saleBusinessDateKey(sale) === date &&
    belongsToSession(sale, session) &&
    (sale.status === 'completed' || sale.status === 'exchanged' || sale.status === 'refunded'),
  );
  const sales = billedSales.filter(sale => sale.status === 'completed' || sale.status === 'exchanged');
  const grossSales = billedSales.reduce((sum, sale) => sum + Math.max(0, Number(sale.total) || 0), 0);
  const discounts = billedSales.reduce((sum, sale) =>
    sum + Math.max(0, Number(sale.discount) || 0)
      + sale.items.reduce((items, item) => items + Math.max(0, Number(item.discount) || 0), 0), 0);
  const tenders = emptyTenders();
  let creditSales = 0;
  // Count the original tender on a bill even if fully refunded later the same day;
  // the separate refund event then subtracts the money actually returned.
  for (const sale of billedSales) {
    for (const leg of tenderLegs(sale)) {
      if (METHODS.includes(leg.method as typeof METHODS[number])) {
        tenders[leg.method as keyof TenderTotals] += Math.max(0, Number(leg.amount) || 0);
      }
    }
  }
  for (const sale of sales) {
    creditSales += Math.max(0, (Number(sale.total) || 0) - (Number(sale.amountPaid) || 0));
  }

  const allRefundEvents = state.sales.flatMap(sale => (sale.refunds || [])
    // Older refund events did not store a branch; inherit the original sale's
    // branch so a legacy refund is not incorrectly assigned to today's branch.
    .map(refund => ({ ...refund, branchId: refund.branchId || sale.branchId }))
    .filter(refund => dkey(refund.date) === date && belongsToSession(refund, session))
    .map(refund => ({ amount: Math.max(0, Number(refund.amount) || 0), cashAmount: refund.cashAmount == null ? undefined : Math.max(0, Number(refund.cashAmount) || 0), method: refund.method || 'cash' })));
  // Compatibility for pre-upgrade records, which had no refund timestamp/event.
  for (const sale of state.sales) {
    if (sale.status !== 'refunded' || (sale.refunds || []).length || saleBusinessDateKey(sale) !== date) continue;
    if (session && !belongsToSession(sale, session)) continue;
    allRefundEvents.push({ amount: Math.max(0, Number(sale.total) || 0), cashAmount: Math.max(0, Number(sale.total) || 0), method: 'cash' });
  }
  // Exchanges are dated independently from the original bill. The existing
  // model does not store an exchange tender method, so refunds are treated as cash.
  for (const exchange of state.exchanges || []) {
    if (dkey(exchange.date) !== date || !belongsToSession(exchange, session)) continue;
    if (Number(exchange.refund) > 0) allRefundEvents.push({ amount: Number(exchange.refund), cashAmount: Number(exchange.refund), method: 'cash' });
  }
  const refunds = allRefundEvents.reduce((sum, refund) => sum + refund.amount, 0);
  const cashRefunds = allRefundEvents.reduce((sum, refund) => sum + (refund.method === 'cash' ? (refund.cashAmount ?? refund.amount) : 0), 0);

  const creditSettled = emptyTenders();
  const creditPayments = (state.customerCreditPayments || []).filter(payment =>
    dkey(payment.date) === date && belongsToSession(payment, session),
  );
  for (const payment of creditPayments) {
    for (const leg of settlementLegs(payment)) {
      if (METHODS.includes(leg.method as typeof METHODS[number])) {
        creditSettled[leg.method as keyof TenderTotals] += Math.max(0, Number(leg.amount) || 0);
      }
    }
  }
  const creditSettledTotal = METHODS.reduce((sum, method) => sum + creditSettled[method], 0);

  const expenses = (state.expenses || []).filter(expense =>
    dkey(expense.date) === date && belongsToSession(expense, session),
  );
  const expenseTotal = expenses.reduce((sum, expense) => sum + Math.max(0, Number(expense.amount) || 0), 0);
  const cashExpenses = expenses
    .filter(expense => (expense.paymentMethod || 'cash') === 'cash')
    .reduce((sum, expense) => sum + Math.max(0, Number(expense.amount) || 0), 0);
  const daySessions = state.sessions.filter(item => item.date === date);
  const opening = session
    ? getEffectiveOpeningFloat(session)
    : sumEffectiveOpeningFloats(daySessions);
  const cash = money(tenders.cash);
  const expected = money(opening + cash + creditSettled.cash - cashRefunds - cashExpenses);

  return {
    opening: money(opening),
    grossSales: money(grossSales),
    refunds: money(refunds),
    cashRefunds: money(cashRefunds),
    netSales: money(grossSales - refunds),
    cash,
    card: money(tenders.card),
    bank: money(tenders.bank),
    online_transfer: money(tenders.online_transfer),
    mobile: money(tenders.mobile),
    creditSales: money(creditSales),
    creditSettled: {
      cash: money(creditSettled.cash),
      card: money(creditSettled.card),
      bank: money(creditSettled.bank),
      online_transfer: money(creditSettled.online_transfer),
      mobile: money(creditSettled.mobile),
    },
    creditSettledTotal: money(creditSettledTotal),
    expenses: money(expenseTotal),
    cashExpenses: money(cashExpenses),
    discounts: money(discounts),
    expected,
    bills: sales.length,
    averageTicket: sales.length ? money(sales.reduce((sum, sale) => sum + Math.max(0, Number(sale.total) || 0), 0) / sales.length) : 0,
  };
}
