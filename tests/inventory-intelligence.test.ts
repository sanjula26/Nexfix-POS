import assert from 'node:assert/strict';
import test from 'node:test';
import { buildInventoryIntelligence } from '../src/lib/inventoryIntelligence.ts';
import type { Exchange, Product, Sale } from '../src/lib/types.ts';
import type { InventoryTransaction } from '../src/lib/inventoryLedger.ts';

const product = (overrides: Partial<Product> = {}): Product => ({
  id: 'p1', name: 'Phone', sku: 'P1', barcode: '', category: 'Phones', brand: 'Brand',
  cost: 100, price: 150, stock: 5, reorderLevel: 1, trackImei: false,
  active: true, createdAt: '2026-01-01T00:00:00.000Z', ...overrides,
});

const sale = (overrides: Partial<Sale> = {}): Sale => ({
  id: 's1', billNo: 'B1', date: '2026-01-10T10:00:00.000Z', cashierId: 'c1',
  cashierName: 'Cashier', customerName: 'Customer', items: [{ productId: 'p1', name: 'Phone', qty: 1, price: 150, cost: 100 }],
  subtotal: 150, discount: 0, tax: 0, total: 150, payment: 'cash', amountPaid: 150,
  change: 0, profit: 50, status: 'completed', ...overrides,
});

const inventoryTransaction = (overrides: Partial<InventoryTransaction> = {}): InventoryTransaction => ({
  id: 'tx-1', type: 'PURCHASE_RECEIVE', productId: 'p1', quantity: 5,
  occurredAt: '2026-02-19T10:00:00.000Z', ...overrides,
});

test('inventory intelligence values positive stock and finds retained last sale date', () => {
  const result = buildInventoryIntelligence(
    [product()],
    [sale()],
    [],
    new Date('2026-02-20T12:00:00.000Z'),
  );
  assert.equal(result.stockUnits, 5);
  assert.equal(result.valuedStockCost, 500);
  assert.equal(result.rows[0].daysSinceLastStockActivity, 41);
  assert.equal(result.deadStock30.length, 1);
  assert.equal(result.deadStock60.length, 0);
});

test('recent GRN receipt resets stock ageing even when the previous sale is older', () => {
  const result = buildInventoryIntelligence(
    [product()],
    [sale()],
    [],
    new Date('2026-02-20T12:00:00.000Z'),
    [inventoryTransaction()],
  );

  assert.equal(result.rows[0].lastStockAddedAt, '2026-02-19T10:00:00.000Z');
  assert.equal(result.rows[0].lastStockAddedType, 'PURCHASE_RECEIVE');
  assert.equal(result.rows[0].daysSinceLastStockActivity, 1);
  assert.equal(result.rows[0].ageSource, 'last-stock-added');
  assert.equal(result.deadStock30.length, 0);
});

test('products with a known stock receipt and no retained sale appear in never-sold', () => {
  const result = buildInventoryIntelligence(
    [product({ id: 'never-sold', name: 'New accessory' })],
    [],
    [],
    new Date('2026-02-20T12:00:00.000Z'),
    [inventoryTransaction({ id: 'tx-never-sold', productId: 'never-sold' })],
  );

  assert.equal(result.neverSold.some(row => row.productId === 'never-sold'), true);
  assert.equal(result.rows[0].lastStockAddedType, 'PURCHASE_RECEIVE');
});

test('negative stock adjustments do not make old stock look newly received', () => {
  const result = buildInventoryIntelligence(
    [product()],
    [sale()],
    [],
    new Date('2026-02-20T12:00:00.000Z'),
    [
      inventoryTransaction({ occurredAt: '2026-01-05T10:00:00.000Z' }),
      inventoryTransaction({ id: 'tx-negative', type: 'STOCK_ADJUSTMENT', quantity: -4, occurredAt: '2026-02-19T10:00:00.000Z' }),
    ],
  );

  assert.equal(result.rows[0].lastStockAddedAt, '2026-01-05T10:00:00.000Z');
  assert.equal(result.rows[0].daysSinceLastStockActivity, 41);
  assert.equal(result.rows[0].ageSource, 'last-sale');
});

test('refunded and reversed sales do not reset stock ageing', () => {
  const result = buildInventoryIntelligence(
    [product()],
    [sale({ status: 'refunded', date: '2026-02-19T10:00:00.000Z' }), sale({ status: 'reversed', date: '2026-02-18T10:00:00.000Z' })],
    [],
    new Date('2026-02-20T12:00:00.000Z'),
  );
  assert.equal(result.rows[0].lastSoldAt, null);
  assert.equal(result.rows[0].ageSource, 'product-created');
});

test('missing or invalid cost is reported as unvalued rather than fabricated', () => {
  const result = buildInventoryIntelligence(
    [product({ cost: Number.NaN }), product({ id: 'p2', stock: 0 })],
    [],
    [],
    new Date('2026-02-20T12:00:00.000Z'),
  );
  assert.equal(result.stockUnits, 5);
  assert.equal(result.valuedStockCost, 0);
  assert.equal(result.unvaluedStockItems, 1);
});

test('unknown product creation date does not invent an ageing duration', () => {
  const result = buildInventoryIntelligence(
    [product({ createdAt: 'invalid-date' })],
    [],
    [],
    new Date('2026-02-20T12:00:00.000Z'),
  );
  assert.equal(result.rows[0].daysSinceLastStockActivity, null);
  assert.equal(result.deadStock180.length, 0);
  assert.equal(result.unvaluedStockItems, 0);
});


test('reorder watch separates active out-of-stock and below-minimum products', () => {
  const result = buildInventoryIntelligence(
    [
      product({ id: 'zero', stock: 0, reorderLevel: 4 }),
      product({ id: 'negative', stock: -2, reorderLevel: 5 }),
      product({ id: 'low', stock: 2, reorderLevel: 5 }),
      product({ id: 'at-minimum', stock: 5, reorderLevel: 5 }),
      product({ id: 'healthy', stock: 6, reorderLevel: 5 }),
      product({ id: 'inactive', stock: 0, reorderLevel: 8, active: false }),
      product({ id: 'no-reorder-level', stock: 0, reorderLevel: 0 }),
    ],
    [],
    [],
    new Date('2026-02-20T12:00:00.000Z'),
  );

  assert.deepEqual(result.outOfStock.map(row => row.productId), ['negative', 'zero']);
  assert.deepEqual(result.lowStock.map(row => row.productId), ['low', 'at-minimum']);
  assert.equal(result.outOfStock.find(row => row.productId === 'negative')?.minimumReorderGap, 5);
  assert.equal(result.lowStock.find(row => row.productId === 'low')?.minimumReorderGap, 3);
  assert.equal(result.lowStock.find(row => row.productId === 'at-minimum')?.minimumReorderGap, 0);

  // The export combines these categories directly, so they must remain disjoint.
  assert.ok(result.rows.every(row => row.stock > 0));
  assert.ok(result.outOfStock.every(row => row.stock <= 0));
  assert.ok(result.lowStock.every(row => row.stock > 0));
  const stockIds = [...result.rows, ...result.outOfStock].map(row => row.productId);
  const reorderIds = [...result.outOfStock, ...result.lowStock].map(row => row.productId);
  assert.equal(new Set(stockIds).size, stockIds.length);
  assert.equal(new Set(reorderIds).size, reorderIds.length);
});

test('reorder watch ignores invalid reorder levels and inactive products', () => {
  const result = buildInventoryIntelligence(
    [
      product({ id: 'invalid-level', stock: 0, reorderLevel: Number.NaN }),
      product({ id: 'inactive-low', stock: 1, reorderLevel: 4, active: false }),
    ],
    [],
    [],
    new Date('2026-02-20T12:00:00.000Z'),
  );

  assert.equal(result.outOfStock.length, 0);
  assert.equal(result.lowStock.length, 0);
});


test('partial exchange removes fully returned product lines from last-sale ageing', () => {
  const exchangedSale = sale({
    items: [
      { productId: 'p1', name: 'Phone', qty: 1, price: 150, cost: 100 },
      { productId: 'p2', name: 'Charger', qty: 1, price: 30, cost: 10 },
    ],
  });
  const exchange = {
    id: 'ex-1', exNo: 'EX-0001', date: '2026-02-19T10:00:00.000Z',
    billNo: 'B1', customerName: 'Customer', reason: 'Defective item',
    items: [{ productId: 'p1', name: 'Phone', qty: 1, amount: 150, itemIdx: 0 }],
    refund: 0, additional: 0, by: 'Admin',
  } as Exchange;
  const result = buildInventoryIntelligence(
    [product({ stock: 1 }), product({ id: 'p2', name: 'Charger', stock: 1, cost: 10 })],
    [exchangedSale],
    [exchange],
    new Date('2026-02-20T12:00:00.000Z'),
  );

  const returnedPhone = result.rows.find(row => row.productId === 'p1');
  const retainedChargerSale = result.rows.find(row => row.productId === 'p2');
  assert.equal(returnedPhone?.lastSoldAt, null);
  assert.equal(returnedPhone?.lastReturnedAt, '2026-02-19T10:00:00.000Z');
  assert.equal(returnedPhone?.daysSinceLastStockActivity, 1);
  assert.equal(returnedPhone?.ageSource, 'last-return');
  assert.equal(retainedChargerSale?.lastSoldAt, '2026-01-10T10:00:00.000Z');
  assert.equal(retainedChargerSale?.ageSource, 'last-sale');
  assert.equal(result.neverSold.some(row => row.productId === 'p1'), false);
  assert.equal(result.deadStock30.some(row => row.productId === 'p1'), false);
});

test('partially returned product line still records a sale when some quantity remains sold', () => {
  const partialSale = sale({
    items: [{ productId: 'p1', name: 'Phone', qty: 2, price: 150, cost: 100 }],
  });
  const exchange = {
    id: 'ex-2', exNo: 'EX-0002', date: '2026-01-20T10:00:00.000Z',
    billNo: 'B1', customerName: 'Customer', reason: 'Partial return',
    items: [{ productId: 'p1', name: 'Phone', qty: 1, amount: 150, itemIdx: 0 }],
    refund: 0, additional: 0, by: 'Admin',
  } as Exchange;
  const result = buildInventoryIntelligence(
    [product({ stock: 1 })],
    [partialSale],
    [exchange],
    new Date('2026-02-20T12:00:00.000Z'),
  );
  assert.equal(result.rows[0].lastSoldAt, '2026-01-10T10:00:00.000Z');
  assert.equal(result.rows[0].lastReturnedAt, '2026-01-20T10:00:00.000Z');
  assert.equal(result.rows[0].daysSinceLastStockActivity, 31);
  assert.equal(result.rows[0].ageSource, 'last-return');
});
