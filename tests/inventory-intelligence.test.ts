import assert from 'node:assert/strict';
import test from 'node:test';
import { buildInventoryIntelligence } from '../src/lib/inventoryIntelligence.ts';
import type { Product, Sale } from '../src/lib/types.ts';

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

test('inventory intelligence values positive stock and finds retained last sale date', () => {
  const result = buildInventoryIntelligence(
    [product()],
    [sale()],
    new Date('2026-02-20T12:00:00.000Z'),
  );
  assert.equal(result.stockUnits, 5);
  assert.equal(result.valuedStockCost, 500);
  assert.equal(result.rows[0].daysSinceLastSale, 41);
  assert.equal(result.deadStock30.length, 1);
  assert.equal(result.deadStock60.length, 0);
});

test('refunded and reversed sales do not reset stock ageing', () => {
  const result = buildInventoryIntelligence(
    [product()],
    [sale({ status: 'refunded', date: '2026-02-19T10:00:00.000Z' }), sale({ status: 'reversed', date: '2026-02-18T10:00:00.000Z' })],
    new Date('2026-02-20T12:00:00.000Z'),
  );
  assert.equal(result.rows[0].lastSoldAt, null);
  assert.equal(result.rows[0].ageSource, 'product-created');
});

test('missing or invalid cost is reported as unvalued rather than fabricated', () => {
  const result = buildInventoryIntelligence(
    [product({ cost: Number.NaN }), product({ id: 'p2', stock: 0 })],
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
    new Date('2026-02-20T12:00:00.000Z'),
  );
  assert.equal(result.rows[0].daysSinceLastSale, null);
  assert.equal(result.deadStock180.length, 0);
  assert.equal(result.unvaluedStockItems, 0);
});
