import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import type { POSState } from '../src/lib/types.ts';
import { clearUpdaterCredentialsForRecovery, isUpdaterAuthorizationError } from '../src/lib/updaterErrors.ts';
import { hasValidCustomerCreditPayment } from '../src/lib/creditPaymentBackupValidation.ts';
import { buildCreditSettlementSyncFingerprint } from '../src/lib/creditSettlementSyncFingerprint.ts';
import { buildNormalizedCatalogSyncFingerprint } from '../src/lib/cloudSyncFingerprint.ts';
import {
  allocateCreditPaymentFIFO,
  getOpenCreditInvoiceBalance,
} from '../src/lib/customerCredit.ts';
import { getCreditPaymentSessionBlockReason, getEffectiveOpeningFloat, parseOpeningFloatInput, sumEffectiveOpeningFloats } from '../src/lib/openingFloat.ts';
import {
  applyInventoryLedger,
  appendInventoryTransaction,
  buildInventoryTransaction,
  isValidInventoryTransaction,
} from '../src/lib/inventoryLedger.ts';
import {
  buildSupplierLedger,
  getSupplierOutstanding,
} from '../src/lib/supplierPayments.ts';
import { getExpectedBranchQtyForStockAdjustment, validateBranchStockEdit } from '../src/lib/branchStockEditor.ts';
import {
  applyBranchStockDeltas,
  cacheBranchStock,
  cacheBranchStockProduct,
  getCachedBranchStock,
  isBranchStockCacheReady,
  isLocalMainStockReady,
  shouldReadBranchStockProductFallback,
  invalidateCachedBranchStockProduct,
  isStaleBranchStockConflict,
} from '../src/lib/branchStock.ts';

test('credit balance excludes allocations for other invoices', () => {
  const sale = {
    id: 'sale-1',
    total: 1000,
    amountPaid: 200,
    status: 'completed',
  };
  const payments = [{
    id: 'payment-1',
    customerId: 'customer-1',
    amount: 100,
    method: 'cash',
    date: '2026-01-01T10:00:00.000Z',
    by: 'cashier-1',
    allocations: [{ saleId: 'sale-other', billNo: 'B-OTHER', amount: 100 }],
  }];

  assert.equal(getOpenCreditInvoiceBalance(sale, payments), 800);
});

test('credit invoice balance subtracts only allocations assigned to that invoice', () => {
  const sale = {
    id: 'sale-1',
    total: 1000,
    amountPaid: 200,
    status: 'completed',
  };
  const payments = [{
    id: 'payment-1',
    customerId: 'customer-1',
    amount: 150,
    method: 'cash',
    date: '2026-01-01T10:00:00.000Z',
    by: 'cashier-1',
    allocations: [{ saleId: 'sale-1', billNo: 'B-001', amount: 125 }],
  }];

  assert.equal(getOpenCreditInvoiceBalance(sale, payments), 675);
});

test('credit payment allocation is FIFO and never exceeds invoice balance', () => {
  const sales = [
    { id: 'sale-2', billNo: 'B-002', customerId: 'customer-1', total: 500, amountPaid: 0, date: '2026-01-02T10:00:00.000Z', status: 'completed' },
    { id: 'sale-1', billNo: 'B-001', customerId: 'customer-1', total: 300, amountPaid: 0, date: '2026-01-01T10:00:00.000Z', status: 'completed' },
  ];

  assert.deepEqual(allocateCreditPaymentFIFO('customer-1', 600, sales, []), [
    { saleId: 'sale-1', billNo: 'B-001', amount: 300 },
    { saleId: 'sale-2', billNo: 'B-002', amount: 300 },
  ]);
  assert.deepEqual(allocateCreditPaymentFIFO('customer-1', 1200, sales, []), [
    { saleId: 'sale-1', billNo: 'B-001', amount: 300 },
    { saleId: 'sale-2', billNo: 'B-002', amount: 500 },
  ]);
});

test('credit FIFO allocation excludes other customers and non-completed invoices and honors prior partial settlements', () => {
  const sales = [
    { id: 'sale-old', billNo: 'B-001', customerId: 'customer-1', total: 100, amountPaid: 0, date: '2026-01-01T10:00:00.000Z', status: 'completed' },
    { id: 'sale-other-customer', billNo: 'B-002', customerId: 'customer-2', total: 900, amountPaid: 0, date: '2026-01-02T10:00:00.000Z', status: 'completed' },
    { id: 'sale-pending', billNo: 'B-003', customerId: 'customer-1', total: 800, amountPaid: 0, date: '2026-01-03T10:00:00.000Z', status: 'pending' },
    { id: 'sale-next', billNo: 'B-004', customerId: 'customer-1', total: 200, amountPaid: 0, date: '2026-01-04T10:00:00.000Z', status: 'completed' },
  ];
  const priorPayments = [{
    id: 'prior-payment',
    customerId: 'customer-1',
    amount: 40,
    method: 'cash',
    date: '2026-01-05T10:00:00.000Z',
    by: 'cashier-1',
    allocations: [{ saleId: 'sale-old', billNo: 'B-001', amount: 40 }],
  }];

  assert.deepEqual(allocateCreditPaymentFIFO('customer-1', 120, sales, priorPayments), [
    { saleId: 'sale-old', billNo: 'B-001', amount: 60 },
    { saleId: 'sale-next', billNo: 'B-004', amount: 60 },
  ]);
});

test('credit settlement sync fingerprint changes when branch attribution changes', () => {
  const customer = [{ id: 'customer-1', name: 'Customer 1', phone: '0771234567', creditBalance: 900 }];
  const payment = {
    id: 'credit-payment-1',
    customerId: 'customer-1',
    cashierId: 'cashier-1',
    amount: 100,
    method: 'cash',
    date: '2026-11-17T05:00:00.000Z',
    branchId: 'branch-a',
    by: 'Cashier',
  };
  const branchA = buildCreditSettlementSyncFingerprint(customer, [payment]);
  const branchB = buildCreditSettlementSyncFingerprint(customer, [{ ...payment, branchId: 'branch-b' }]);
  assert.notEqual(branchA, branchB);
});

test('inventory transaction builder rejects zero quantities and invalid dates', () => {
  const base = {
    id: 'tx-1',
    type: 'SALE',
    productId: 'product-1',
    quantity: -1,
  };

  assert.equal(buildInventoryTransaction({ ...base, quantity: 0 }), null);
  assert.equal(buildInventoryTransaction({ ...base, occurredAt: 'not-a-date' }), null);
  assert.equal(isValidInventoryTransaction(buildInventoryTransaction(base)), true);
});

test('inventory ledger append is idempotent by transaction id', () => {
  const transaction = buildInventoryTransaction({
    id: 'tx-1',
    type: 'SALE',
    productId: 'product-1',
    quantity: -1,
  });
  assert.ok(transaction);

  const once = appendInventoryTransaction([], transaction);
  const twice = appendInventoryTransaction(once, transaction);
  assert.equal(once.length, 1);
  assert.equal(twice.length, 1);
  assert.deepEqual(twice, once, 'a duplicate id must not replace the original ledger record');
});

test('supplier outstanding excludes pending purchases, other suppliers and excess payments', () => {
  const supplier = { id: 'supplier-1', name: 'Supplier 1' };
  const purchases = [
    { id: 'purchase-1', poNo: 'PO-001', date: '2026-01-01T10:00:00.000Z', supplierId: 'supplier-1', supplierName: 'Supplier 1', items: [], total: 1000, status: 'received' },
    { id: 'purchase-2', poNo: 'PO-002', date: '2026-01-02T10:00:00.000Z', supplierId: 'supplier-1', supplierName: 'Supplier 1', items: [], total: 500, status: 'draft' },
    { id: 'purchase-3', poNo: 'PO-003', date: '2026-01-03T10:00:00.000Z', supplierId: 'supplier-2', supplierName: 'Supplier 2', items: [], total: 900, status: 'received' },
  ];
  const payments = [
    { id: 'payment-1', supplierId: 'supplier-1', amount: 250, method: 'cash', date: '2026-01-04T10:00:00.000Z', by: 'admin' },
    { id: 'payment-2', supplierId: 'supplier-1', amount: 1000, method: 'bank', date: '2026-01-05T10:00:00.000Z', by: 'admin' },
  ];
  const returns = [{ id: 'return-1', dnNo: 'DN-001', date: '2026-01-03T10:00:00.000Z', supplierId: 'supplier-1', supplierName: 'Supplier 1', items: [], total: 100 }];

  assert.equal(getSupplierOutstanding(supplier.id, purchases, payments, returns), 0);
});

test('supplier ledger is chronological and calculates running balance', () => {
  const supplier = { id: 'supplier-1', name: 'Supplier 1' };
  const purchases = [{ id: 'purchase-1', poNo: 'PO-001', date: '2026-01-02T10:00:00.000Z', supplierId: 'supplier-1', supplierName: 'Supplier 1', items: [], total: 1000, status: 'received' }];
  const payments = [{ id: 'payment-1', supplierId: 'supplier-1', amount: 250, method: 'cash', date: '2026-01-03T10:00:00.000Z', by: 'admin' }];

  assert.deepEqual(buildSupplierLedger(supplier, purchases, payments), [
    { date: '2026-01-02T10:00:00.000Z', type: 'purchase', reference: 'PO-001', amount: 1000, balance: 1000 },
    { date: '2026-01-03T10:00:00.000Z', type: 'payment', reference: 'payment-1', amount: -250, balance: 750, paymentMethod: 'cash' },
  ]);
});

test('Inventory does not expose stale stock from a previously cached branch', () => {
  assert.equal(isBranchStockCacheReady('branch-a', '', true), false, 'a cache alone is not proof the current Inventory view loaded this branch');
  assert.equal(isBranchStockCacheReady('branch-b', 'branch-a', true), false, 'a different branch cache must not be shown or edited');
  assert.equal(isBranchStockCacheReady('branch-a', 'branch-a', false), false, 'the loaded branch must contain a valid cache');
  assert.equal(isBranchStockCacheReady('branch-a', 'branch-a', true), true, 'the exact branch loaded by this view is ready');
  assert.equal(isBranchStockCacheReady('branch-a', '', true, 'branch-a', true), true, 'a previously server-verified device branch can use its cached quantity offline');
  assert.equal(isBranchStockCacheReady('branch-a', '', true, 'branch-a', false), false, 'online mode must refresh and re-verify the branch before using cached values');
  assert.equal(isBranchStockCacheReady('branch-a', '', true, 'branch-b', true), false, 'offline cache for a different branch must not be used');
});

test('cloud-bound POS cannot use legacy local-main stock before branch resolution', () => {
  assert.equal(isLocalMainStockReady('shop-1', false), false, 'a cloud shop must resolve its branch even when cached branch metadata is not loaded yet');
  assert.equal(isLocalMainStockReady('shop-1', true), false, 'multi-branch cloud shops must never fall back to aggregate stock');
  assert.equal(isLocalMainStockReady('', true), false, 'a multi-branch local cache must not use the local-main sentinel');
  assert.equal(isLocalMainStockReady('', false), true, 'legacy local-only single-branch mode remains available');
});

test('branch stock cache applies valid deltas and rejects negative stock', () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  (globalThis as { localStorage?: typeof storage }).localStorage = storage;

  cacheBranchStock('branch-1', [{ product_id: 'product-1', qty: 10 }]);
  assert.equal(getCachedBranchStock('branch-1', 'product-1'), 10);
  assert.equal(applyBranchStockDeltas('branch-1', { 'product-1': -3 }), true);
  assert.equal(getCachedBranchStock('branch-1', 'product-1'), 7);
  assert.equal(applyBranchStockDeltas('branch-1', { 'product-1': -8 }), false);
  assert.equal(getCachedBranchStock('branch-1', 'product-1'), 7);
});


test('credit settlement sync fingerprint changes when balance or payment history changes', () => {
  const customers = [{
    id: 'customer-1',
    name: 'Customer 1',
    phone: '0771234567',
    creditLimit: 5000,
    creditBalance: 1000,
  }];
  const before = buildCreditSettlementSyncFingerprint(customers, []);
  const balanceChanged = buildCreditSettlementSyncFingerprint(
    [{ ...customers[0], creditBalance: 900 }],
    [],
  );
  const paymentAdded = buildCreditSettlementSyncFingerprint(
    [{ ...customers[0], creditBalance: 900 }],
    [{
      id: 'credit-payment-1',
      customerId: 'customer-1',
      cashierId: 'cashier-1',
      amount: 100,
      method: 'cash',
      date: '2026-11-10T10:00:00.000Z',
      balanceBefore: 1000,
      balanceAfter: 900,
      branchId: 'branch-1',
      by: 'Cashier',
      allocations: [{ saleId: 'sale-1', billNo: 'NFX-001', amount: 100 }],
    }],
  );

  assert.notEqual(balanceChanged, before);
  assert.notEqual(paymentAdded, balanceChanged);
});


test('backup validation accepts valid and legacy customer credit payments', () => {
  const valid = {
    id: 'credit-payment-1', customerId: 'customer-1', by: 'Cashier',
    date: '2026-11-10T10:00:00.000Z', amount: 100, method: 'cash',
    balanceBefore: 500, balanceAfter: 400,
    allocations: [{ saleId: 'sale-1', billNo: 'NFX-001', amount: 100 }],
  };
  assert.equal(hasValidCustomerCreditPayment(valid), true);
  const legacy = { id: 'legacy-payment', customerId: 'customer-1', by: 'Cashier', date: '2026-11-10', amount: 50, method: 'bank' };
  assert.equal(hasValidCustomerCreditPayment(legacy), true);
});

test('backup validation rejects malformed or financially inconsistent credit payments', () => {
  const base = {
    id: 'credit-payment-1', customerId: 'customer-1', by: 'Cashier',
    date: '2026-11-10T10:00:00.000Z', amount: 100, method: 'cash',
    balanceBefore: 500, balanceAfter: 400,
  };
  assert.equal(hasValidCustomerCreditPayment({ ...base, amount: -1 }), false);
  assert.equal(hasValidCustomerCreditPayment({ ...base, balanceAfter: 450 }), false);
  assert.equal(hasValidCustomerCreditPayment({ ...base, methods: [{ method: 'cash', amount: 40 }] }), false);
  assert.equal(hasValidCustomerCreditPayment({ ...base, allocations: [{ saleId: 'sale-1', billNo: 'NFX-001', amount: 110 }] }), false);
  assert.equal(hasValidCustomerCreditPayment({ ...base, method: 'credit' }), false);
});

test('branch stock single-row cache refresh preserves other cached products', () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  (globalThis as { localStorage?: typeof storage }).localStorage = storage;

  cacheBranchStock('branch-1', [{ product_id: 'product-1', qty: 5 }]);
  assert.equal(cacheBranchStockProduct('branch-1', 'product-2', 9), true);
  assert.equal(getCachedBranchStock('branch-1', 'product-1'), 5);
  assert.equal(getCachedBranchStock('branch-1', 'product-2'), 9);
  assert.equal(cacheBranchStockProduct('branch-1', 'product-3', -1), false);
});

test('unconfirmed or legacy-unconfirmed opening float contributes zero to drawer cash', () => {
  assert.equal(getEffectiveOpeningFloat({ opening: 2500, openingConfirmed: false }), 0);
  assert.equal(getEffectiveOpeningFloat({ opening: 2500 }), 0);
  assert.equal(getEffectiveOpeningFloat({ opening: 0, openingConfirmed: false }), 0);
});

test('unconfirmed opening float does not block credit collection in an open cashier session', () => {
  assert.equal(getCreditPaymentSessionBlockReason({ closed: false, openingConfirmed: false }), '');
  assert.equal(getCreditPaymentSessionBlockReason({ closed: false, openingConfirmed: true }), '');
  assert.equal(getCreditPaymentSessionBlockReason({ closed: true, openingConfirmed: false }), "Today's cashier drawer is already closed. Credit payments cannot be collected in a closed session.");
  assert.equal(getCreditPaymentSessionBlockReason(undefined), "Open a cashier drawer session for today first. Go to Cashier Balance Report and open today's session.");
});

test('confirmed opening float remains included in drawer cash', () => {
  assert.equal(getEffectiveOpeningFloat({ opening: 2500, openingConfirmed: true }), 2500);
  assert.equal(getEffectiveOpeningFloat({ opening: -20, openingConfirmed: true }), 0);
  assert.equal(getEffectiveOpeningFloat({ opening: Number.POSITIVE_INFINITY, openingConfirmed: true }), 0);
  assert.equal(getEffectiveOpeningFloat({ opening: Number.NaN, openingConfirmed: true }), 0);
});

test('whole-day opening total includes only explicitly confirmed cashier floats', () => {
  assert.equal(sumEffectiveOpeningFloats([
    { opening: 500, openingConfirmed: true },
    { opening: 1200, openingConfirmed: false },
    { opening: 2500 },
  ]), 500);
});

test('blank opening float starts an unconfirmed zero-float session', () => {
  assert.deepEqual(parseOpeningFloatInput(''), { opening: 0, confirmed: false });
  assert.deepEqual(parseOpeningFloatInput('   '), { opening: 0, confirmed: false });
});

test('explicit zero or positive opening float is confirmed and rounded to cents', () => {
  assert.deepEqual(parseOpeningFloatInput('0'), { opening: 0, confirmed: true });
  assert.deepEqual(parseOpeningFloatInput('125.678'), { opening: 125.68, confirmed: true });
});

test('invalid or negative opening float is rejected', () => {
  assert.equal(parseOpeningFloatInput('-1'), null);
  assert.equal(parseOpeningFloatInput('not-a-number'), null);
  assert.equal(parseOpeningFloatInput('Infinity'), null);
});

function ledgerState(overrides: Record<string, unknown> = {}): POSState {
  return {
    products: [],
    sales: [],
    purchases: [],
    exchanges: [],
    kitItems: [],
    purchaseReturns: [],
    repairs: [],
    units: [],
    inventoryTransactions: [],
    ...overrides,
  } as unknown as POSState;
}

test('inventory ledger state builder records a new sale as a negative stock movement', () => {
  const previous = ledgerState();
  const next = ledgerState({
    sales: [{
      id: 'sale-1',
      billNo: 'NFX-001',
      items: [{ productId: 'product-1', qty: 2, unitIds: ['unit-1', 'unit-2'] }],
    }],
  });

  const updated = applyInventoryLedger(previous, next, 'SALE', 'Cashier');

  assert.equal(updated.inventoryTransactions?.length, 1);
  assert.deepEqual(updated.inventoryTransactions?.[0], {
    id: 'inv:sale:sale-1:product-1',
    type: 'SALE',
    productId: 'product-1',
    quantity: -2,
    referenceId: 'sale-1',
    referenceNo: 'NFX-001',
    unitIds: ['unit-1', 'unit-2'],
    occurredAt: updated.inventoryTransactions?.[0].occurredAt,
    by: 'Cashier',
  });
});

test('inventory ledger state builder records only a pending-to-received purchase transition', () => {
  const previous = ledgerState({
    purchases: [{
      id: 'purchase-1',
      poNo: 'GRN-001',
      status: 'pending',
      items: [{ productId: 'product-1', qty: 5 }],
    }],
  });
  const next = ledgerState({
    purchases: [{
      id: 'purchase-1',
      poNo: 'GRN-001',
      status: 'received',
      items: [{ productId: 'product-1', qty: 5 }],
    }],
  });

  const updated = applyInventoryLedger(previous, next, 'PURCHASE_RECEIVE', 'Admin');

  assert.equal(updated.inventoryTransactions?.length, 1);
  assert.equal(updated.inventoryTransactions?.[0].type, 'PURCHASE_RECEIVE');
  assert.equal(updated.inventoryTransactions?.[0].quantity, 5);
  assert.equal(updated.inventoryTransactions?.[0].referenceId, 'purchase-1');
  assert.equal(updated.inventoryTransactions?.[0].by, 'Admin');

  const unchanged = applyInventoryLedger(previous, updated, 'PURCHASE_RECEIVE', 'Admin');
  assert.equal(unchanged.inventoryTransactions?.length, 1);
});

test('updater reauthorization clears both native credentials before retrying', async () => {
  const calls: string[] = [];
  const result = await clearUpdaterCredentialsForRecovery(
    async () => { calls.push('active'); return { ok: true }; },
    async () => { calls.push('device'); return { ok: true }; },
  );
  assert.deepEqual(calls, ['active', 'device']);
  assert.deepEqual(result, { ok: true });
});

test('updater reauthorization stops when active credential clearing fails', async () => {
  let deviceClearCalled = false;
  const result = await clearUpdaterCredentialsForRecovery(
    async () => ({ ok: false, error: 'IPC failed' }),
    async () => { deviceClearCalled = true; return { ok: true }; },
  );
  assert.equal(result.ok, false);
  assert.equal(deviceClearCalled, false);
});

test('updater reauthorization reports device-token storage failures', async () => {
  const result = await clearUpdaterCredentialsForRecovery(
    async () => ({ ok: true }),
    async () => ({ ok: false, error: 'Secure storage failed' }),
  );
  assert.deepEqual(result, { ok: false, error: 'Secure storage failed' });
});

test('updater reauthorization handles rejected native clear operations', async () => {
  const result = await clearUpdaterCredentialsForRecovery(
    async () => { throw new Error('Native IPC unavailable'); },
    async () => ({ ok: true }),
  );
  assert.deepEqual(result, { ok: false, error: 'Native IPC unavailable' });
});

test('updater authorization recovery recognizes HTTP 401 responses', () => {
  assert.equal(isUpdaterAuthorizationError('HTTP 401 Unauthorized'), true);
  assert.equal(isUpdaterAuthorizationError('Request failed with status 401'), true);
});

test('updater authorization recovery recognizes explicit device-token failures', () => {
  assert.equal(isUpdaterAuthorizationError('Invalid updater device credential'), true);
  assert.equal(isUpdaterAuthorizationError('This device is not authorized for private updates'), true);
  assert.equal(isUpdaterAuthorizationError('POS device is registered to a different cloud account'), true);
});

test('updater authorization recovery does not match unrelated or partial status codes', () => {
  assert.equal(isUpdaterAuthorizationError('HTTP 500 Internal Server Error'), false);
  assert.equal(isUpdaterAuthorizationError('HTTP 1401 Internal Error'), false);
  assert.equal(isUpdaterAuthorizationError('network timeout'), false);
});


test('normalized catalog sync fingerprint ignores operational stock and credit-balance changes', () => {
  const base = {
    products: [{ id: 'product-1', name: 'Laptop', price: 100, cost: 80, stock: 4, attributes: { color: 'black' } }],
    customers: [{ id: 'customer-1', name: 'Customer', phone: '0771234567', creditLimit: 500, creditBalance: 40 }],
    suppliers: [{ id: 'supplier-1', name: 'Supplier', phone: '0777654321' }],
    kitItems: [{ id: 'kit-1', kitProductId: 'product-1', componentProductId: 'product-2', qty: 1 }],
    settings: { branchId: 'branch-a' },
  } as unknown as POSState;
  const baseline = buildNormalizedCatalogSyncFingerprint(base);
  const operationalOnly = {
    ...base,
    products: base.products.map(product => ({ ...product, stock: 50 })),
    customers: base.customers.map(customer => ({ ...customer, creditBalance: 10 })),
  };
  assert.equal(buildNormalizedCatalogSyncFingerprint(operationalOnly), baseline);
});

test('normalized catalog sync fingerprint changes for catalog metadata, customer details, suppliers, kits, and branch changes', () => {
  const base = {
    products: [{ id: 'product-1', name: 'Laptop', price: 100, cost: 80, stock: 4, attributes: { color: 'black' } }],
    customers: [{ id: 'customer-1', name: 'Customer', phone: '0771234567', creditLimit: 500, creditBalance: 40 }],
    suppliers: [{ id: 'supplier-1', name: 'Supplier', phone: '0777654321' }],
    kitItems: [{ id: 'kit-1', kitProductId: 'product-1', componentProductId: 'product-2', qty: 1 }],
    settings: { branchId: 'branch-a' },
  } as unknown as POSState;
  const baseline = buildNormalizedCatalogSyncFingerprint(base);
  assert.notEqual(buildNormalizedCatalogSyncFingerprint({ ...base, products: base.products.map(product => ({ ...product, price: 120 })) }), baseline);
  assert.notEqual(buildNormalizedCatalogSyncFingerprint({ ...base, customers: base.customers.map(customer => ({ ...customer, name: 'Updated customer' })) }), baseline);
  assert.notEqual(buildNormalizedCatalogSyncFingerprint({ ...base, suppliers: base.suppliers.map(supplier => ({ ...supplier, phone: '0711111111' })) }), baseline);
  assert.notEqual(buildNormalizedCatalogSyncFingerprint({ ...base, kitItems: base.kitItems?.map(item => ({ ...item, qty: 2 })) }), baseline);
  assert.notEqual(buildNormalizedCatalogSyncFingerprint({ ...base, settings: { branchId: 'branch-b' } }), baseline);
});


test('catalog sync retry budget is not reset by unrelated POS state updates', () => {
  const appSource = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.ok(appSource.includes('const stateRef = useRef(state);'));
  assert.match(appSource, /useEffect\(\(\) => \{\s*stateRef\.current = state;\s*\}, \[state\]\);/);
  assert.ok(appSource.includes('syncNormalizedCatalog(stateRef.current)'));
  assert.ok(appSource.includes('}, [catalogSyncTrigger, userId, userRole, connectivity]);'));
  assert.ok(!appSource.includes('}, [catalogSyncTrigger, userId, userRole, connectivity, state]);'));
});


test('branch stock editor accepts a verified quantity increase and decrease', () => {
  const base = {
    expectedShopId: 'shop-a',
    expectedBranchId: 'branch-a',
    selectedShopId: 'shop-a',
    selectedBranchId: 'branch-a',
    expectedQuantity: 50,
  };
  assert.deepEqual(validateBranchStockEdit({ ...base, nextQuantity: 55 }), { ok: true, delta: 5 });
  assert.deepEqual(validateBranchStockEdit({ ...base, nextQuantity: 42 }), { ok: true, delta: -8 });
  assert.deepEqual(validateBranchStockEdit({ ...base, nextQuantity: 50 }), { ok: true, delta: 0 });
});

test('branch stock editor rejects a changed shop or branch baseline', () => {
  const base = {
    expectedShopId: 'shop-a',
    expectedBranchId: 'branch-a',
    selectedShopId: 'shop-a',
    selectedBranchId: 'branch-a',
    expectedQuantity: 50,
    nextQuantity: 55,
  };
  assert.equal(validateBranchStockEdit({ ...base, selectedBranchId: 'branch-b' }).ok, false);
  assert.equal(validateBranchStockEdit({ ...base, selectedShopId: 'shop-b' }).ok, false);
});

test('branch stock editor rejects missing, negative, fractional, and unsafe quantities', () => {
  const base = {
    expectedShopId: 'shop-a',
    expectedBranchId: 'branch-a',
    selectedShopId: 'shop-a',
    selectedBranchId: 'branch-a',
    nextQuantity: 55,
  };
  assert.equal(validateBranchStockEdit({ ...base, expectedQuantity: null }).ok, false);
  assert.equal(validateBranchStockEdit({ ...base, expectedQuantity: -1 }).ok, false);
  assert.equal(validateBranchStockEdit({ ...base, expectedQuantity: 1.5 }).ok, false);
  assert.equal(validateBranchStockEdit({ ...base, expectedQuantity: Number.MAX_SAFE_INTEGER }).ok, false);
  assert.equal(validateBranchStockEdit({ ...base, expectedQuantity: 50, nextQuantity: -1 }).ok, false);
  assert.equal(validateBranchStockEdit({ ...base, expectedQuantity: 50, nextQuantity: 1.5 }).ok, false);
});

test('branch stock editor rejects oversized or invalid adjustment limits', () => {
  const base = {
    expectedShopId: 'shop-a',
    expectedBranchId: 'branch-a',
    selectedShopId: 'shop-a',
    selectedBranchId: 'branch-a',
    expectedQuantity: 0,
    nextQuantity: 1_000_001,
  };
  assert.equal(validateBranchStockEdit(base).ok, false);
  assert.equal(validateBranchStockEdit({ ...base, maxDelta: -1, nextQuantity: 1 }).ok, false);
  assert.equal(validateBranchStockEdit({ ...base, maxDelta: 1.5, nextQuantity: 1 }).ok, false);
});


test('branch stock refresh falls back to an authoritative product read only when the full branch refresh fails', () => {
  assert.equal(shouldReadBranchStockProductFallback(true), false);
  assert.equal(shouldReadBranchStockProductFallback(false), true);
});


test('stale branch stock conflict invalidates only the affected cached product', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  const fakeStorage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => { values.set(name, String(value)); },
    removeItem: (name: string) => { values.delete(name); },
    clear: () => { values.clear(); },
    key: (index: number) => Array.from(values.keys())[index] ?? null,
    get length() { return values.size; },
  } as Storage;
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: fakeStorage });
  try {
    cacheBranchStock('branch-a', [
      { product_id: 'product-a', qty: 4 },
      { product_id: 'product-b', qty: 8 },
    ]);
    assert.equal(getCachedBranchStock('branch-a', 'product-a'), 4);
    assert.equal(invalidateCachedBranchStockProduct('branch-a', 'product-a'), true);
    assert.equal(getCachedBranchStock('branch-a', 'product-a'), null);
    assert.equal(getCachedBranchStock('branch-a', 'product-b'), 8);
    assert.equal(isStaleBranchStockConflict('Stock changed on another POS (expected 4, current 50.00).'), true);
    assert.equal(isStaleBranchStockConflict('permission denied'), false);
    assert.equal(isStaleBranchStockConflict(null), false);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});


test('async sensitive admin re-auth is invalidated on logout and role switch', () => {
  const storeSource = readFileSync(new URL('../src/lib/store.tsx', import.meta.url), 'utf8');

  assert.ok(storeSource.includes('const clearSensitiveAdminAuthorization = useCallback(() => {'));
  const clearStart = storeSource.indexOf('const clearSensitiveAdminAuthorization = useCallback(() => {');
  const clearEnd = storeSource.indexOf('  }, []);', clearStart);
  assert.ok(clearEnd > clearStart);
  const clearBody = storeSource.slice(clearStart, clearEnd);
  assert.ok(clearBody.includes('sensitiveAuthRef.current = null;'));
  assert.ok(clearBody.includes('resolver(false);'));
  assert.ok(clearBody.includes('sensitiveAdminResolverRef.current = null;'));
  assert.ok(clearBody.includes('setSensitiveAdminPrompt(null);'));

  const sensitiveConfirmStart = storeSource.indexOf('const confirmSensitiveAdmin = useCallback(');
  const sensitiveConfirmEnd = storeSource.indexOf('const resolveSensitiveAdmin =', sensitiveConfirmStart);
  assert.ok(sensitiveConfirmStart >= 0 && sensitiveConfirmEnd > sensitiveConfirmStart);
  assert.ok(storeSource.slice(sensitiveConfirmStart, sensitiveConfirmEnd).includes('sessionRef.current?.userId !== user.id'));

  const verifyPinStart = storeSource.indexOf('const verifyAdminPin = useCallback(');
  const verifyPinEnd = storeSource.indexOf('const unlockSession =', verifyPinStart);
  assert.ok(storeSource.slice(verifyPinStart, verifyPinEnd).includes('sessionRef.current?.userId !== actor.id'));

  const roleSwitchStart = storeSource.indexOf('const switchRole = useCallback(');
  const roleSwitchEnd = storeSource.indexOf('const changeAdminPin = useCallback(', roleSwitchStart);
  assert.ok(storeSource.slice(roleSwitchStart, roleSwitchEnd).includes('sessionRef.current?.userId !== initiatingUser.id'));
  const signOutStart = storeSource.indexOf('const signOut = useCallback(');
  const signOutEnd = storeSource.indexOf('// Role switches create a real authenticated session', signOutStart);
  assert.ok(signOutStart >= 0 && signOutEnd > signOutStart);
  assert.ok(storeSource.slice(signOutStart, signOutEnd).includes('clearSensitiveAdminAuthorization();'));

  const unlockStart = storeSource.indexOf('const unlockSession = useCallback(');
  const unlockEnd = storeSource.indexOf('const sensitiveAuthRef =', unlockStart);
  assert.ok(unlockStart >= 0 && unlockEnd > unlockStart);
  assert.ok(storeSource.slice(unlockStart, unlockEnd).includes('sessionRef.current?.userId !== initiatingUser.id'));

  const roleSwitchStart2 = storeSource.indexOf('const switchRole = useCallback(');
  const roleSwitchEnd2 = storeSource.indexOf('const changeAdminPin = useCallback(', roleSwitchStart2);
  assert.ok(roleSwitchStart2 >= 0 && roleSwitchEnd2 > roleSwitchStart2);
  const roleSwitchSource = storeSource.slice(roleSwitchStart2, roleSwitchEnd2);
  assert.ok(roleSwitchSource.includes('clearSensitiveAdminAuthorization();'));
  assert.ok(roleSwitchSource.includes('sessionRef.current?.userId !== initiatingUser.id'));

  const changePinStart = storeSource.indexOf('const changeAdminPin = useCallback(');
  const changePinEnd = storeSource.indexOf('/* ---------------- products ---------------- */', changePinStart);
  assert.ok(changePinStart >= 0 && changePinEnd > changePinStart);
  assert.ok(storeSource.slice(changePinStart, changePinEnd).includes('sessionRef.current?.userId !== adminSnapshot.id'));
});


test('initial Admin setup is serialized and rechecks account state after async PBKDF2', () => {
  const storeSource = readFileSync(new URL('../src/lib/store.tsx', import.meta.url), 'utf8');
  const start = storeSource.indexOf('const createInitialAdmin = useCallback(async');
  const end = storeSource.indexOf('const changePassword = useCallback(', start);
  assert.ok(start >= 0 && end > start);
  const setup = storeSource.slice(start, end);

  assert.ok(setup.includes('runWithAsyncLock(initialAdminSetupLockRef'));
  const firstEmptyCheck = setup.indexOf("if ((stateRef.current.users || []).length > 0)");
  const pinHash = setup.indexOf('const initialAdminPinHash = await hashPasswordAsync(next)');
  const finalEmptyCheck = setup.indexOf("if ((stateRef.current.users || []).length > 0)", firstEmptyCheck + 1);
  const commit = setup.indexOf('const nextState =', pinHash);

  assert.ok(firstEmptyCheck >= 0);
  assert.ok(pinHash > firstEmptyCheck);
  assert.ok(finalEmptyCheck > pinHash);
  assert.ok(commit > finalEmptyCheck);
  assert.ok(setup.slice(finalEmptyCheck, commit).includes("Administrator setup is already complete"));
});

test('staff account saves await PBKDF2 and report success only after the current Admin and target are revalidated', () => {
  const storeSource = readFileSync(new URL('../src/lib/store.tsx', import.meta.url), 'utf8');
  const usersSource = readFileSync(new URL('../src/pages/Users.tsx', import.meta.url), 'utf8');
  const credentialSource = readFileSync(new URL('../src/lib/userCredentialState.ts', import.meta.url), 'utf8');

  const storeStart = storeSource.indexOf('const saveUser = useCallback(async');
  const storeEnd = storeSource.indexOf('const toggleUserActive =', storeStart);
  assert.ok(storeStart >= 0 && storeEnd > storeStart);
  const saveHandler = storeSource.slice(storeStart, storeEnd);
  assert.ok(saveHandler.includes('await hashPasswordAsync(suppliedPassword)'));
  assert.ok(saveHandler.includes('await confirmSensitiveAdmin('));
  assert.ok(saveHandler.includes('sessionRef.current?.userId !== adminSnapshot.id'));
  assert.ok(saveHandler.includes('saveManagedUserIfCurrent(stateRef.current'));
  assert.ok(saveHandler.includes('setState(current => saveManagedUserIfCurrent(current'));
  assert.ok(saveHandler.includes('return { ok: true };'));

  const pageStart = usersSource.indexOf('const save = async () => {');
  const pageEnd = usersSource.indexOf('  return (', pageStart);
  assert.ok(pageStart >= 0 && pageEnd > pageStart);
  const pageSave = usersSource.slice(pageStart, pageEnd);
  assert.ok(pageSave.includes('const result = await saveUser(toSave);'));
  assert.ok(pageSave.indexOf('if (!result.ok)') < pageSave.indexOf("setFormOk(isNew ? 'User created'"));
  assert.ok(usersSource.includes('saving ? \'Saving…\''));
  assert.ok(usersSource.includes('disabled={saving}'));

  assert.ok(credentialSource.includes('currentAdmin.password !== adminSnapshot.password'));
  assert.ok(credentialSource.includes('currentTarget.password !== targetSnapshot.password'));
  assert.ok(credentialSource.includes('state.users.some(user => user.id !== nextUser.id'));
  assert.ok(saveHandler.includes('const leavesActiveAdmin = stateRef.current.users.some('));
  assert.ok(saveHandler.includes('At least one active Admin account must remain.'));
  assert.ok(credentialSource.includes("if (!nextUsers.some(user => user.role === 'admin' && user.active)) return null;"));

  const toggleStart = storeSource.indexOf('const toggleUserActive = useCallback');
  const deleteStart = storeSource.indexOf('const deleteUser = useCallback', toggleStart);
  const adminEnd = storeSource.indexOf('/* ---------------- admin ---------------- */', deleteStart);
  assert.ok(toggleStart >= 0 && deleteStart > toggleStart && adminEnd > deleteStart);
  const toggleHandler = storeSource.slice(toggleStart, deleteStart);
  const deleteHandler = storeSource.slice(deleteStart, adminEnd);
  assert.ok(toggleHandler.includes('setManagedUserActiveIfCurrent(stateRef.current'));
  assert.ok(toggleHandler.includes('sessionRef.current?.userId !== adminSnapshot.id'));
  assert.ok(toggleHandler.includes('targetSnapshot.id === adminSnapshot.id'));
  assert.ok(deleteHandler.includes('deleteManagedUserIfCurrent(stateRef.current'));
  assert.ok(deleteHandler.includes('sessionRef.current?.userId !== adminSnapshot.id'));
  assert.ok(deleteHandler.includes('targetSnapshot.id === adminSnapshot.id'));
  assert.ok(credentialSource.includes('if (!nextUsers.some(user => user.role === \'admin\' && user.active)) return null;'));
  assert.ok(credentialSource.includes('targetSnapshot.id === adminSnapshot.id) return null;'));
});

test('managed password change and POS reset enforce sensitive Admin confirmation in the store', () => {
  const storeSource = readFileSync(new URL('../src/lib/store.tsx', import.meta.url), 'utf8');
  const settingsSource = readFileSync(new URL('../src/pages/Settings.tsx', import.meta.url), 'utf8');

  const managedStart = storeSource.indexOf('const changeManagedPassword = useCallback(async');
  const managedEnd = storeSource.indexOf('const signOut = useCallback', managedStart);
  assert.ok(managedStart >= 0 && managedEnd > managedStart);
  const managedHandler = storeSource.slice(managedStart, managedEnd);
  assert.ok(managedHandler.includes("await confirmSensitiveAdmin('managed account password change')"));
  assert.ok(managedHandler.includes('sessionRef.current?.userId !== adminSnapshot.id'));

  const resetStart = storeSource.indexOf('const resetData = useCallback(async');
  const resetEnd = storeSource.indexOf('const refreshPOS = useCallback', resetStart);
  assert.ok(resetStart >= 0 && resetEnd > resetStart);
  const resetHandler = storeSource.slice(resetStart, resetEnd);
  assert.ok(resetHandler.includes("await confirmSensitiveAdmin('clear local POS data')"));
  assert.ok(resetHandler.includes('sessionRef.current?.userId !== adminSnapshot.id'));
  assert.ok(resetHandler.includes('latestAdmin.password !== adminSnapshot.password'));
  assert.ok(resetHandler.includes('return true;'));

  const managedUiStart = settingsSource.indexOf('const submitManagedPassword = async () => {');
  const managedUiEnd = settingsSource.indexOf('const submitPin = async () => {', managedUiStart);
  assert.ok(managedUiStart >= 0 && managedUiEnd > managedUiStart);
  assert.ok(settingsSource.slice(managedUiStart, managedUiEnd).includes('await changeManagedPassword('));
  assert.equal(settingsSource.slice(managedUiStart, managedUiEnd).includes('confirmSensitiveAdmin('), false);

  assert.match(settingsSource, /if \(await resetData\(\)\) setConfirmReset\(false\)/);

  const settingsStart = storeSource.indexOf('const updateSettings = useCallback(');
  const settingsEnd = storeSource.indexOf('const closeSession = useCallback', settingsStart);
  assert.ok(settingsStart >= 0 && settingsEnd > settingsStart);
  const settingsHandler = storeSource.slice(settingsStart, settingsEnd);
  assert.ok(settingsHandler.includes("Object.prototype.hasOwnProperty.call(patch, 'adminPinHash')"));
  assert.ok(settingsHandler.includes('Blocked direct Admin PIN hash update'));
  assert.ok(settingsHandler.includes('use the guarded PIN change flow'));
});



test('cashier idle-unlock keeps own-password and Admin fallback within one per-cashier attempt budget', () => {
  const storeSource = readFileSync(new URL('../src/lib/store.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const start = storeSource.indexOf('const unlockSession = useCallback(async (credential: string)');
  const end = storeSource.indexOf('const sensitiveAuthRef =', start);
  assert.ok(start >= 0 && end > start);
  const unlock = storeSource.slice(start, end);
  assert.ok(unlock.includes('const unlockScope: LocalAuthAttemptScope = current.role ==='), 'unlock uses a typed shared-Admin or per-Cashier scope');
  assert.ok(unlock.includes("`cashier-unlock:${initiatingUser.id}`"), 'cashier prompts use the cashier-specific scope');
  assert.equal((unlock.match(/runLocalAuthAttempt\(/g) || []).length, 1, 'one prompt must consume exactly one attempt');
  assert.ok(unlock.includes('ownPasswordOk'), 'Cashier own-password is checked inside the same attempt');
  assert.ok(unlock.includes('findActiveAdminByCredential'), 'Admin fallback is checked inside the same attempt');
  assert.ok(unlock.includes('verifyPasswordWithLegacyUpgrade'), 'legacy Admin PIN fallback remains supported');
  assert.ok(unlock.includes('}, unlockScope);'));
  assert.ok(unlock.includes("const current = stateRef.current.users.find(u => u.id === user.id)"));

  const verifyStart = storeSource.indexOf('const verifyAdminPin = useCallback(');
  const unlockStart = storeSource.indexOf('const unlockSession = useCallback(', verifyStart);
  assert.ok(verifyStart >= 0 && unlockStart > verifyStart);
  assert.ok(storeSource.slice(verifyStart, unlockStart).includes("user.role === 'admin' ? 'admin' : `cashier-unlock:${user.id}`"), 'cashier PIN prompts stay out of the shared Admin budget');

  const switchStart = storeSource.indexOf('const switchRole = useCallback(');
  const changePinStart = storeSource.indexOf('const changeAdminPin = useCallback(', switchStart);
  assert.ok(switchStart >= 0 && changePinStart > switchStart);
  const switchRole = storeSource.slice(switchStart, changePinStart);
  assert.ok(switchRole.includes("`cashier-unlock:${initiatingUser.id}`"), 'Cashier-to-Admin elevation uses the cashier-specific scope');
  assert.ok(!switchRole.includes("}, 'admin');"), 'Cashier-originated elevation must not consume the shared Admin budget');
  assert.ok(switchRole.includes("const SWITCH_RATE_KEY = 'nexfix_role_switch_guard_v1'"));
  const guardSource = readFileSync(new URL('../src/lib/localAuthGuard.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(guardSource.includes("const storageKeyForScope = (scope: LocalAuthAttemptScope): string => scope === 'admin'"));
  assert.ok(guardSource.includes('const browserGuards = new Map<LocalAuthAttemptScope'));
});


test('Settings Admin PIN change uses its store-level guarded current credential once without a duplicate confirmation modal', () => {
  const settingsSource = readFileSync(new URL('../src/pages/Settings.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const storeSource = readFileSync(new URL('../src/lib/store.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const submitStart = settingsSource.indexOf('const submitPin = async () => {');
  const submitEnd = settingsSource.indexOf('const onImport =', submitStart);
  assert.ok(submitStart >= 0 && submitEnd > submitStart);
  const submit = settingsSource.slice(submitStart, submitEnd);
  assert.ok(submit.includes('await changeAdminPin(pinCur, pinNew)'));
  assert.ok(!submit.includes('confirmSensitiveAdmin('));
  assert.ok(submit.includes('if (pinBusy) return;'));
  assert.ok(submit.includes('finally {\n      setPinBusy(false);'));
  assert.ok(settingsSource.includes('disabled={pinBusy || !pinNew || !pinConfirm || !pinCur}'));

  const changeStart = storeSource.indexOf('const changeAdminPin = useCallback(');
  const changeEnd = storeSource.indexOf('/* ---------------- products ---------------- */', changeStart);
  assert.ok(changeStart >= 0 && changeEnd > changeStart);
  const change = storeSource.slice(changeStart, changeEnd);
  assert.ok(change.includes('runLocalAuthAttempt(async () =>'));
  assert.ok(change.includes('verifyPasswordWithLegacyUpgrade(currentSecret, storedPinHash)'));
  assert.ok(change.includes('verifyPasswordAsync(currentSecret, adminSnapshot.password)'));
  assert.ok(change.includes('sessionRef.current?.userId !== adminSnapshot.id'));
});


test('stock adjustment uses compare-and-set for verified online cloud quantities only', () => {
  assert.equal(getExpectedBranchQtyForStockAdjustment('shop-1', false, 12), 12);
  assert.equal(getExpectedBranchQtyForStockAdjustment('shop-1', true, 12), undefined);
  assert.equal(getExpectedBranchQtyForStockAdjustment('', false, 12), undefined);
  // Invalid online cloud baselines fail closed instead of selecting the legacy non-CAS RPC.
  assert.equal(getExpectedBranchQtyForStockAdjustment('shop-1', false, null), -1);
  assert.equal(getExpectedBranchQtyForStockAdjustment('shop-1', false, -1), -1);
  assert.equal(getExpectedBranchQtyForStockAdjustment('shop-1', false, 1.5), -1);
});

test('Adjust Stock and Stock Take pass verified online quantities to the store', () => {
  const inventorySource = readFileSync(new URL('../src/pages/Inventory.tsx', import.meta.url), 'utf8');
  assert.match(inventorySource, /adjustStock\(product\.id, delta, stockTakeReason\.trim\(\) \|\| 'Stock take adjustment', getExpectedBranchQtyForStockAdjustment\(shopId, offline, systemQty\)\)/);
  assert.match(inventorySource, /adjustStock\(stockAdj\.id, parseFloat\(adjDelta\) \|\| 0, adjReason, getExpectedBranchQtyForStockAdjustment\(shopId, offline, stockAdj\.stock\)\)/);
  assert.ok(inventorySource.includes('earlier adjustment(s) were already committed and were not rolled back'));
});
