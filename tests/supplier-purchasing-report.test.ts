import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSupplierPurchasingSummary } from '../src/lib/supplierPurchasingReport.ts';
import type { Purchase, PurchaseReturn } from '../src/lib/types.ts';
import type { SupplierPayment } from '../src/lib/supplierPayments.ts';

const purchase = (overrides: Partial<Purchase> = {}): Purchase => ({
  id: 'po-1', poNo: 'PO-001', date: '2026-12-01', supplierId: 'sup-1',
  supplierName: 'Supplier One', items: [], total: 1000, status: 'received', ...overrides,
});

const purchaseReturn = (overrides: Partial<PurchaseReturn> = {}): PurchaseReturn => ({
  id: 'ret-1', dnNo: 'DN-001', purchaseId: 'po-1', poNo: 'PO-001',
  supplierId: 'sup-1', supplierName: 'Supplier One', date: '2026-12-02',
  items: [], total: 150, reason: 'Damaged', by: 'Admin', ...overrides,
});

const payment = (overrides: Partial<SupplierPayment> = {}): SupplierPayment => ({
  id: 'pay-1', supplierId: 'sup-1', amount: 200, method: 'bank',
  date: '2026-12-03', by: 'Admin', ...overrides,
});

test('supplier summary reconciles received purchases, returns and payments separately', () => {
  const rows = buildSupplierPurchasingSummary([
    purchase(),
    purchase({ id: 'po-2', poNo: 'PO-002', status: 'pending', total: 500 }),
    purchase({ id: 'po-3', poNo: 'PO-003', supplierId: 'sup-2', supplierName: 'Supplier Two', total: 250 }),
  ], [purchaseReturn()], [payment()]);

  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    supplierId: 'sup-1', supplierName: 'Supplier One', purchaseCount: 2,
    receivedCount: 1, pendingCount: 1, returnCount: 1, paymentCount: 1,
    receivedValue: 1000, pendingValue: 500, returnValue: 150,
    paymentValue: 200, netPayableMovement: 650,
  });
  assert.equal(rows[1].supplierName, 'Supplier Two');
  assert.equal(rows[1].netPayableMovement, 250);
});

test('orphan returns and payments remain visible under their supplier', () => {
  const rows = buildSupplierPurchasingSummary(
    [],
    [purchaseReturn({ supplierId: 'sup-orphan', supplierName: 'Orphan Supplier' })],
    [payment({ supplierId: 'sup-orphan', amount: 50 })],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].returnValue, 150);
  assert.equal(rows[0].paymentValue, 50);
  assert.equal(rows[0].netPayableMovement, -200);
});

test('invalid, zero and negative totals do not inflate supplier activity', () => {
  const rows = buildSupplierPurchasingSummary([
    purchase({ total: Number.NaN }),
    purchase({ id: 'po-2', total: -500, status: 'pending' }),
  ], [purchaseReturn({ total: Number.POSITIVE_INFINITY })], [
    payment({ amount: Number.NaN }),
    payment({ id: 'pay-2', amount: -10 }),
    payment({ id: 'pay-3', amount: 0 }),
  ]);
  assert.equal(rows[0].receivedValue, 0);
  assert.equal(rows[0].pendingValue, 0);
  assert.equal(rows[0].returnValue, 0);
  assert.equal(rows[0].paymentValue, 0);
});

test('payment-only activity uses the registered supplier name', () => {
  const rows = buildSupplierPurchasingSummary([], [], [payment({ supplierId: 'sup-payment-only' })], [
    { id: 'sup-payment-only', name: 'Payment Only Supplier', phone: '000', createdAt: '2026-01-01' },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].supplierName, 'Payment Only Supplier');
  assert.equal(rows[0].paymentValue, 200);
  assert.equal(rows[0].netPayableMovement, -200);
});

test('net payable movement rounds to cents and excludes pending purchase value', () => {
  const rows = buildSupplierPurchasingSummary([
    purchase({ total: 100.105 }),
    purchase({ id: 'po-pending', status: 'pending', total: 900 }),
  ], [], [payment({ amount: 25.10 })]);
  assert.equal(rows[0].receivedValue, 100.11);
  assert.equal(rows[0].pendingValue, 900);
  assert.equal(rows[0].netPayableMovement, 75.01);
});
