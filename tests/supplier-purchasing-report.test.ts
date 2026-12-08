import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSupplierPurchasingSummary } from '../src/lib/supplierPurchasingReport.ts';
import type { Purchase, PurchaseReturn } from '../src/lib/types.ts';

const purchase = (overrides: Partial<Purchase> = {}): Purchase => ({
  id: 'po-1', poNo: 'PO-001', date: '2026-12-01', supplierId: 'sup-1',
  supplierName: 'Supplier One', items: [], total: 1000, status: 'received', ...overrides,
});

const purchaseReturn = (overrides: Partial<PurchaseReturn> = {}): PurchaseReturn => ({
  id: 'ret-1', dnNo: 'DN-001', purchaseId: 'po-1', poNo: 'PO-001',
  supplierId: 'sup-1', supplierName: 'Supplier One', date: '2026-12-02',
  items: [], total: 150, reason: 'Damaged', by: 'Admin', ...overrides,
});

test('supplier summary separates received, pending, returns and net received value', () => {
  const rows = buildSupplierPurchasingSummary([
    purchase(),
    purchase({ id: 'po-2', poNo: 'PO-002', status: 'pending', total: 500 }),
    purchase({ id: 'po-3', poNo: 'PO-003', supplierId: 'sup-2', supplierName: 'Supplier Two', total: 250 }),
  ], [purchaseReturn()]);

  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    supplierId: 'sup-1', supplierName: 'Supplier One', purchaseCount: 2,
    receivedCount: 1, pendingCount: 1, receivedValue: 1000, pendingValue: 500,
    returnValue: 150, netReceivedValue: 850,
  });
  assert.equal(rows[1].supplierName, 'Supplier Two');
  assert.equal(rows[1].netReceivedValue, 250);
});

test('returns without a matching purchase remain visible under their supplier', () => {
  const rows = buildSupplierPurchasingSummary([], [purchaseReturn({ supplierId: 'sup-orphan' })]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].returnValue, 150);
  assert.equal(rows[0].netReceivedValue, -150);
});

test('invalid and negative totals do not inflate supplier value', () => {
  const rows = buildSupplierPurchasingSummary([
    purchase({ total: Number.NaN }),
    purchase({ id: 'po-2', total: -500, status: 'pending' }),
  ], [purchaseReturn({ total: Number.POSITIVE_INFINITY })]);
  assert.equal(rows[0].receivedValue, 0);
  assert.equal(rows[0].pendingValue, 0);
  assert.equal(rows[0].returnValue, 0);
});
