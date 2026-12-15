import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStockCatalogueRows } from '../src/lib/stockCatalogue.ts';

test('stock catalogue includes active stock items, including zero quantity, and excludes inactive products and services', () => {
  const products = [
    { id: 'b', name: 'Cable', sku: 'C-1', barcode: '123', category: 'Accessories', price: 500, cost: 100, reorderLevel: 2, active: true },
    { id: 'a', name: 'Adapter', sku: 'A-1', barcode: '456', category: 'Accessories', price: 1000, cost: 400, reorderLevel: 1, active: true },
    { id: 'off', name: 'Old item', sku: 'O-1', barcode: '', category: 'Other', price: 10, active: false },
    { id: 'service', name: 'Repair', sku: 'S-1', barcode: '', category: 'Service', price: 0, active: true, isService: true },
  ];
  const quantities = new Map([['a', 0], ['b', 2]]);
  const rows = buildStockCatalogueRows(products, product => quantities.get(product.id) ?? null);
  assert.deepEqual(rows.map(row => row.id), ['a', 'b']);
  assert.equal(rows[0].status, 'out-of-stock');
  assert.equal(rows[1].status, 'low-stock');
  assert.equal(rows[0].sellingPrice, 1000);
  assert.equal('cost' in rows[0], false);
});

test('stock catalogue marks unverified branch quantity as unavailable instead of showing zero', () => {
  const rows = buildStockCatalogueRows([
    { id: 'x', name: 'Phone', sku: 'X', barcode: '', price: 50000, active: true },
  ], () => null);
  assert.equal(rows[0].stock, null);
  assert.equal(rows[0].status, 'unavailable');
});
