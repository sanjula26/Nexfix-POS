import assert from 'node:assert/strict';
import test from 'node:test';
import { buildFuturePlanning } from '../src/lib/futurePlanning.ts';
import type { Exchange, Product, Sale } from '../src/lib/types.ts';

const product = (overrides: Partial<Product> = {}): Product => ({
  id: 'p1', name: 'Laptop Charger', sku: 'CH-1', barcode: '', category: 'Accessories',
  brand: 'Nex', cost: 1000, price: 1500, stock: 10, reorderLevel: 2,
  trackImei: false, active: true, createdAt: '2026-01-01T00:00:00.000Z', ...overrides,
});

const sale = (overrides: Partial<Sale> = {}): Sale => ({
  id: 's1', billNo: 'B1', date: '2026-12-01T10:00:00.000Z',
  cashierId: 'c1', cashierName: 'Cashier', customerName: 'Customer',
  items: [{ productId: 'p1', name: 'Laptop Charger', qty: 3, price: 1500, cost: 1000 }],
  subtotal: 4500, discount: 0, tax: 0, total: 4500, payment: 'cash',
  amountPaid: 4500, change: 0, profit: 1500, status: 'completed', ...overrides,
});

test('forecasts 30/60/90 day demand from calendar-day average and suggests target cover', () => {
  const result = buildFuturePlanning(
    [product({ stock: 2 })],
    [sale({ date: '2026-12-01T10:00:00.000Z' }), sale({ id: 's2', billNo: 'B2', date: '2026-12-10T10:00:00.000Z' })],
    [],
    new Date('2026-12-15T12:00:00.000Z'),
    90, 14, 30,
  );
  const row = result.rows[0];
  assert.equal(row.unitsSold, 6);
  assert.equal(row.averageUnitsPerDay, 6 / 90);
  assert.equal(row.forecast30Days, 2);
  assert.equal(row.forecast60Days, 4);
  assert.equal(row.forecast90Days, 6);
  assert.equal(row.suggestedReorderQty, 1);
  assert.equal(row.estimatedCashToReorder, 1000);
  assert.equal(row.confidence, 'low');
});

test('excludes refunded/reversed sales and nets returned quantities from completed bills', () => {
  const exchange = {
    id: 'ex1', exNo: 'EX1', date: '2026-12-12T10:00:00.000Z', billNo: 'B1',
    customerName: 'Customer', reason: 'Return',
    items: [{ productId: 'p1', name: 'Laptop Charger', qty: 2, amount: 3000, itemIdx: 0 }],
    refund: 0, additional: 0, by: 'Admin',
  } as Exchange;
  const result = buildFuturePlanning(
    [product()],
    [
      sale(),
      sale({ id: 's2', billNo: 'B2', status: 'refunded', date: '2026-12-13T10:00:00.000Z' }),
      sale({ id: 's3', billNo: 'B3', status: 'reversed', date: '2026-12-14T10:00:00.000Z' }),
    ],
    [exchange],
    new Date('2026-12-15T12:00:00.000Z'),
    90,
  );
  assert.equal(result.rows[0].unitsSold, 1);
  assert.equal(result.rows[0].revenue, 1500);
});

test('does not invent stockout dates when there is no observed demand', () => {
  const result = buildFuturePlanning(
    [product({ id: 'never', stock: 8 })], [], [], new Date('2026-12-15T12:00:00.000Z'), 90,
  );
  assert.equal(result.rows[0].daysOfStockCover, null);
  assert.equal(result.rows[0].estimatedStockoutDate, null);
  assert.equal(result.rows[0].confidence, 'insufficient-history');
  assert.equal(result.noRecentSales.length, 1);
});

test('missing product cost is not presented as a cash purchase estimate', () => {
  const result = buildFuturePlanning(
    [product({ cost: Number.NaN, stock: 0 })],
    Array.from({ length: 12 }, (_, index) => sale({
      id: 's' + index, billNo: 'B' + index,
      date: new Date(Date.UTC(2026, 9, index + 1, 10)).toISOString(),
    })),
    [], new Date('2026-12-15T12:00:00.000Z'), 90,
  );
  assert.equal(result.rows[0].estimatedCashToReorder, null);
  assert.equal(result.uncostedReorderItems.length, 1);
});

test('only completed sales inside the selected date window contribute', () => {
  const result = buildFuturePlanning(
    [product()],
    [
      sale({ date: '2026-09-01T10:00:00.000Z' }),
      sale({ id: 's2', billNo: 'B2', date: '2026-12-14T10:00:00.000Z' }),
    ],
    [], new Date('2026-12-15T12:00:00.000Z'), 30,
  );
  assert.equal(result.rows[0].unitsSold, 3);
  assert.equal(result.rows[0].confidence, 'low');
});

test('allocates legacy exchange returns once across duplicate product lines', () => {
  const legacyExchange = {
    id: 'ex-legacy', exNo: 'EX-LEGACY', date: '2026-12-12T10:00:00.000Z', billNo: 'B-DUP',
    customerName: 'Customer', reason: 'Legacy return without item index',
    items: [{ productId: 'p1', name: 'Laptop Charger', qty: 3, amount: 4500 }],
    refund: 0, additional: 0, by: 'Admin',
  } as Exchange;
  const duplicateLineSale = sale({
    billNo: 'B-DUP',
    items: [
      { productId: 'p1', name: 'Laptop Charger', qty: 2, price: 1500, cost: 1000 },
      { productId: 'p1', name: 'Laptop Charger', qty: 2, price: 1500, cost: 1000 },
    ],
  });
  const result = buildFuturePlanning(
    [product()], [duplicateLineSale], [legacyExchange],
    new Date('2026-12-15T12:00:00.000Z'), 90,
  );
  assert.equal(result.rows[0].unitsSold, 1);
});

test('legacy returns are isolated by bill when the same product appears in many sales', () => {
  const legacyExchange = {
    id: 'ex-legacy-b1', exNo: 'EX-B1', date: '2026-12-12T10:00:00.000Z', billNo: 'B1',
    customerName: 'Customer', reason: 'Legacy return without item index',
    items: [{ productId: 'p1', name: 'Laptop Charger', qty: 1, amount: 1500 }],
    refund: 0, additional: 0, by: 'Admin',
  } as Exchange;
  const result = buildFuturePlanning(
    [product()],
    [
      sale({ id: 's1', billNo: 'B1', items: [{ productId: 'p1', name: 'Laptop Charger', qty: 2, price: 1500, cost: 1000 }] }),
      sale({ id: 's2', billNo: 'B2', items: [{ productId: 'p1', name: 'Laptop Charger', qty: 2, price: 1500, cost: 1000 }] }),
    ],
    [legacyExchange],
    new Date('2026-12-15T12:00:00.000Z'),
    90,
  );
  assert.equal(result.rows[0].unitsSold, 3);
  assert.equal(result.rows[0].revenue, 4500);
});

test('uses shop-local calendar dates for the history window and selling-day confidence', () => {
  const previousTimeZone = process.env.TZ;
  process.env.TZ = 'Asia/Colombo';
  try {
    const result = buildFuturePlanning(
      [product()],
      [
        sale({ date: '2026-12-01T18:00:00.000Z' }),
        sale({ id: 's2', billNo: 'B2', date: '2026-12-01T20:00:00.000Z' }),
      ],
      [],
      new Date('2026-12-15T12:00:00.000Z'),
      90,
    );
    assert.equal(result.from, '2026-09-17');
    assert.equal(result.to, '2026-12-15');
    assert.equal(result.rows[0].activeSellingDays, 2);
  } finally {
    if (previousTimeZone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimeZone;
  }
});

test('future planning uses saved sale business dates independently of the Windows PC timezone', () => {
  const result = buildFuturePlanning(
    [product()],
    [sale({
      date: '2026-12-01T22:30:00.000Z',
      businessDate: '2026-12-02',
      businessTimezone: 'Asia/Colombo',
    })],
    [],
    new Date('2026-12-01T22:30:00.000Z'),
    1,
    14,
    30,
    'Asia/Colombo',
  );
  assert.equal(result.from, '2026-12-02');
  assert.equal(result.to, '2026-12-02');
  assert.equal(result.rows[0].unitsSold, 3);
});

test('includes all sales on the first calendar day of the lookback window', () => {
  const asOf = new Date('2026-12-15T12:00:00.000Z');
  const result = buildFuturePlanning(
    [product()],
    [sale({ date: '2026-09-17T10:00:00.000Z' })],
    [],
    asOf,
    90,
  );
  assert.equal(result.from.slice(0, 10), '2026-09-17');
  assert.equal(result.rows[0].unitsSold, 3);
});
