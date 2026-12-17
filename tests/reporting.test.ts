import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDailySalesSummary, buildPaymentMethodSummary, isRevenueBearingSale } from '../src/lib/reporting.ts';
import { buildProfitLossReport } from '../src/lib/profitLossReport.ts';
import { buildSalesProfitForecast } from '../src/lib/salesProfitForecast.ts';
import { businessDateKey, dkey, fmtDateTime, inRange, periodRange, PAYMENT_LABEL, saleBusinessDateKey } from '../src/lib/utils.ts';
import { buildDailyReportSeries } from '../src/lib/dailyReportSeries.ts';
import type { Exchange, Expense, Sale, SaleRefund } from '../src/lib/types.ts';

const makeSale = (overrides: Partial<Sale> = {}): Sale => ({
  id: 'sale-1',
  billNo: 'NFX-001',
  date: '2026-12-01T10:00:00.000Z',
  cashierId: 'cashier-1',
  cashierName: 'Cashier',
  customerName: 'Customer',
  items: [{ productId: 'p1', name: 'Phone', qty: 2, price: 100, cost: 60 }],
  subtotal: 200,
  discount: 0,
  tax: 0,
  total: 200,
  payment: 'cash',
  amountPaid: 200,
  change: 0,
  profit: 80,
  status: 'completed',
  refunds: [],
  ...overrides,
} as Sale);

test('sale report date prefers saved business date and uses the sale or shop timezone for legacy rows', () => {
  const sale = makeSale({
    date: '2026-12-01T22:30:00.000Z',
    businessDate: '2026-12-03',
    businessTimezone: 'America/Los_Angeles',
  });
  assert.equal(saleBusinessDateKey(sale, 'Asia/Colombo'), '2026-12-03');
  assert.equal(saleBusinessDateKey(makeSale({ date: '2026-12-01T22:30:00.000Z' }), 'Asia/Colombo'), '2026-12-02');
  assert.equal(saleBusinessDateKey(makeSale({ date: '2026-12-01T22:30:00.000Z', businessTimezone: 'America/Los_Angeles' }), 'Asia/Colombo'), '2026-12-01');
  assert.equal(saleBusinessDateKey(makeSale({ date: '2026-12-01T22:30:00.000Z', businessTimezone: 'Invalid/Timezone' }), 'Asia/Colombo'), '2026-12-02');
  assert.equal(businessDateKey('2026-12-01', 'America/Los_Angeles'), '2026-12-01');
});

test('daily sales summary uses saved business dates and shop timezone for refund event dates', () => {
  const sale = makeSale({
    date: '2026-12-01T22:30:00.000Z',
    businessDate: '2026-12-02',
    businessTimezone: 'Asia/Colombo',
    refunds: [{ id: 'refund-timezone', date: '2026-12-01T22:30:00.000Z', amount: 25 } as SaleRefund],
  });
  const rows = buildDailySalesSummary([sale], [], '2026-12-02', '2026-12-02', 'Asia/Colombo');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].day, '2026-12-02');
  assert.equal(rows[0].grossSales, 200);
  assert.equal(rows[0].refunds, 25);
  assert.equal(rows[0].netSales, 175);
});

test('sales forecast uses the supplied shop timezone for current-day boundaries', () => {
  const sale = makeSale({
    date: '2026-12-01T22:30:00.000Z',
    businessDate: '2026-12-02',
    businessTimezone: 'Asia/Colombo',
  });
  const forecast = buildSalesProfitForecast([sale], '2026-12-02', '2026-12-02', 'Asia/Colombo');
  assert.equal(forecast.from, '2026-12-02');
  assert.equal(forecast.to, '2026-12-02');
  assert.equal(forecast.billCount, 1);
  assert.equal(forecast.actualSalesExTax, 200);
});

test('daily sales assigns each refund to its recorded refund date', () => {
  const sale = makeSale({
    refunds: [{ id: 'refund-1', date: '2026-12-02T09:00:00.000Z', amount: 35 } as SaleRefund],
  });
  const rows = buildDailySalesSummary([sale], [], '2026-12-01', '2026-12-02');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => [row.day, row.grossSales, row.refunds, row.netSales]), [
    ['2026-12-01', 200, 0, 200],
    ['2026-12-02', 0, 35, -35],
  ]);
  assert.equal(rows[0].bills, 1);
  assert.equal(rows[0].units, 2);
  assert.equal(rows.reduce((sum, row) => sum + row.netSales, 0), 165);
});

test('legacy fully-refunded bills without refund events are reconciled on bill date', () => {
  const sale = makeSale({ status: 'refunded', total: 120, refunds: [] });
  const rows = buildDailySalesSummary([sale], [], '2026-12-01', '2026-12-01');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].grossSales, 120);
  assert.equal(rows[0].refunds, 120);
  assert.equal(rows[0].netSales, 0);
  assert.equal(rows[0].bills, 0);
});

test('exchange refunds are assigned to the exchange date', () => {
  const exchange = { id: 'exchange-1', date: '2026-12-03T11:00:00.000Z', refund: 50 } as Exchange;
  const rows = buildDailySalesSummary([], [exchange], '2026-12-03', '2026-12-03');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].refunds, 50);
  assert.equal(rows[0].netSales, -50);
});

test('revenue summaries include completed bills only and exclude fully exchanged, refunded and reversed bills', () => {
  assert.equal(isRevenueBearingSale(makeSale({ status: 'completed' })), true);
  assert.equal(isRevenueBearingSale(makeSale({ status: 'exchanged' })), false);
  assert.equal(isRevenueBearingSale(makeSale({ status: 'refunded' })), false);
  assert.equal(isRevenueBearingSale(makeSale({ status: 'reversed' })), false);
});


test('fully exchanged original bills are excluded while exchange refunds and replacement sales retain their event dates', () => {
  const exchangedSale = makeSale({ status: 'exchanged' });
  const exchangeRefund = {
    id: 'exchange-refund', exNo: 'EX-001', date: '2026-12-02T09:00:00.000Z',
    billNo: exchangedSale.billNo, customerName: exchangedSale.customerName, reason: 'Full return',
    items: [{ productId: 'p1', name: 'Phone', qty: 2, amount: 200 }],
    refund: 200, additional: 0, by: 'Admin',
  } as Exchange;
  const refundRows = buildDailySalesSummary([exchangedSale], [exchangeRefund], '2026-12-01', '2026-12-02');
  assert.deepEqual(refundRows.map(row => [row.day, row.grossSales, row.refunds, row.netSales, row.bills, row.units]), [
    ['2026-12-02', 0, 200, -200, 0, 0],
  ]);
  const replacementSale = makeSale({
    id: 'replacement-sale', billNo: 'NFX-002', date: '2026-12-03T10:00:00.000Z',
    total: 150, subtotal: 150, items: [{ productId: 'p2', name: 'Replacement Phone', qty: 1, price: 150, cost: 90 }], profit: 60,
  });
  const replacementRows = buildDailySalesSummary(
    [exchangedSale, replacementSale], [{ ...exchangeRefund, refund: 0 } as Exchange], '2026-12-01', '2026-12-03',
  );
  assert.deepEqual(replacementRows.map(row => [row.day, row.grossSales, row.refunds, row.netSales, row.bills, row.units]), [
    ['2026-12-03', 150, 0, 150, 1, 1],
  ]);
});


test('invalid date values cannot leak into all-history sales or profit-and-loss reports', () => {
  assert.equal(dkey('not-a-valid-date'), '');
  assert.equal(dkey(new Date(Number.NaN)), '');

  const invalidSale = makeSale({
    date: 'not-a-valid-date',
    refunds: [{ id: 'bad-refund', date: 'not-a-valid-date', amount: 75 } as SaleRefund],
  });
  const invalidExchange = { id: 'bad-exchange', date: 'not-a-valid-date', refund: 50 } as Exchange;
  assert.deepEqual(buildDailySalesSummary([invalidSale], [invalidExchange], '', ''), []);

  const invalidExpense = { id: 'bad-expense', date: 'not-a-valid-date', amount: 25 } as Expense;
  const profitLoss = buildProfitLossReport([invalidSale], [invalidExpense], '', '');
  assert.deepEqual(profitLoss.daily, []);
  assert.equal(profitLoss.bills, 0);
  assert.equal(profitLoss.sales, 0);
  assert.equal(profitLoss.expenses, 0);
});


test('date-only report keys preserve their calendar day across timezones', () => {
  const previousTimezone = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    assert.equal(dkey('2026-12-01'), '2026-12-01');
    // Timestamp values are converted using the fixed shop timezone, not Windows timezone.
    assert.equal(dkey('2026-12-01T00:30:00.000Z'), '2026-12-01');
    assert.equal(fmtDateTime('2026-12-01T00:30:00.000Z'), '01 Dec 2026 · 06:00');
    const [todayStart, todayEnd] = periodRange('today');
    assert.equal(dkey(todayStart), dkey(new Date()));
    assert.equal(dkey(todayEnd), dkey(new Date()));
    assert.equal(dkey('2026-02-30'), '');
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  }
});


test('persisted shop business date takes precedence in daily report summaries', () => {
  const sale = makeSale({
    date: '2026-12-01T18:30:00.000Z',
    businessDate: '2026-12-02',
    businessTimezone: 'Asia/Colombo',
    timeSource: 'offline_device_unverified',
  });
  const rows = buildDailySalesSummary([sale], [], '2026-12-02', '2026-12-02');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].day, '2026-12-02');
  assert.equal(rows[0].bills, 1);
});

test('sales-profit forecast preserves date-only sales on the selected calendar day across timezones', () => {
  const previousTimezone = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    const forecast = buildSalesProfitForecast(
      [makeSale({ date: '2026-12-01' })],
      '2026-12-01',
      '2026-12-01',
    );
    assert.equal(forecast.from, '2026-12-01');
    assert.equal(forecast.to, '2026-12-01');
    assert.equal(forecast.historyDays, 1);
    assert.equal(forecast.billCount, 1);
    assert.equal(forecast.sellingDays, 1);
    assert.equal(forecast.actualSalesExTax, 200);
    assert.equal(forecast.actualRecordedProfit, 80);
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  }
});


test('payment method summary uses actual single and split tender legs, with legacy fallback only when legs are absent', () => {
  const rows = buildPaymentMethodSummary([
    makeSale({
      id: 'partial-cash', total: 1000, amountPaid: 400, payment: 'cash',
      payments: [{ method: 'cash', amount: 400 }],
    }),
    makeSale({
      id: 'split-payment', total: 1000, amountPaid: 1000, payment: 'cash',
      payments: [{ method: 'cash', amount: 600 }, { method: 'card', amount: 400 }],
    }),
    makeSale({
      id: 'online-transfer', total: 750, amountPaid: 750, payment: 'online_transfer',
      payments: [{ method: 'online_transfer', amount: 750 }],
    }),
    makeSale({ id: 'legacy-cash', total: 250, amountPaid: 250, payment: 'cash', payments: undefined }),
  ]);

  assert.deepEqual(rows, [
    { method: 'cash', transactions: 3, amount: 1250 },
    { method: 'online_transfer', transactions: 1, amount: 750 },
    { method: 'card', transactions: 1, amount: 400 },
  ]);
  assert.equal(PAYMENT_LABEL.online_transfer, 'ONLINE TRANSFER');
});


test('summary dashboard date windows use the selected shop timezone, not the Windows host timezone', () => {
  const previousTimezone = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    const now = new Date('2026-12-17T02:00:00.000Z');
    const shopToday = businessDateKey(now, 'Asia/Colombo');
    const laToday = businessDateKey(now, 'America/Los_Angeles');
    const [shopStart, shopEnd] = periodRange('today', undefined, undefined, 'Asia/Colombo');
    const [laStart, laEnd] = periodRange('today', undefined, undefined, 'America/Los_Angeles');
    assert.equal(shopStart.toISOString().slice(0, 10), shopToday);
    assert.equal(shopEnd.toISOString().slice(0, 10), shopToday);
    assert.equal(laStart.toISOString().slice(0, 10), laToday);
    assert.equal(laEnd.toISOString().slice(0, 10), laToday);
    assert.equal(inRange('2026-12-17T02:00:00.000Z', [laStart, laEnd], 'America/Los_Angeles'), true);
    assert.equal(inRange('2026-12-17T02:00:00.000Z', [shopStart, shopEnd], 'Asia/Colombo'), true);
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  }
});

test('daily summary chart groups saved business dates and UTC calendar boundaries consistently', () => {
  const sale = makeSale({
    date: '2026-12-02T00:30:00.000Z',
    businessDate: '2026-12-01',
    businessTimezone: 'America/Los_Angeles',
  });
  const rows = buildDailyReportSeries(
    [sale], [], new Date('2026-12-01T00:00:00.000Z'), 1, null,
    new Date('2026-12-02T12:00:00.000Z'), 'America/Los_Angeles',
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].revenue, 200);
  assert.equal(rows[0].d, '01 Dec');
});
