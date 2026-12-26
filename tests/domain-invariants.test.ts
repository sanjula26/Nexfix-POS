import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { findUnsafeCloudRecordQueueEntry } from '../src/lib/cloudQueueSafety.ts';
import {
  isMissingCloudScopeQueueOperation, isVerifiedDriveCloudRecoveryMarker,
  prepareAdminApprovedRecoveredQueuePayload,
} from '../src/lib/recoveredQueueRecovery.ts';
import { canScheduleCloudSnapshot } from '../src/lib/cloudSnapshotAccess.ts';
import type { POSState } from '../src/lib/types.ts';
import { parseGrnUnitIdentifiers, serializeGrnUnitIdentifiers } from '../src/lib/grnUnitText.ts';
import { buildGrnWorkingDraftScope, isValidGrnWorkingDraft } from '../src/lib/grnWorkingDraft.ts';
import type { QueueOp } from '../src/lib/db.ts';
import { cloudRecordScopeKey, getCloudRecordSyncIssue, getCloudRecordSyncStatus, getPendingCloudRecordKeys, isCloudRecordReplayScopeValid, resetCloudRecordSyncSnapshotForScope, type CloudRecordSyncSnapshot } from '../src/lib/cloudRecordSync.ts';
import { beginCloudActivity, getCloudActivityState, withCloudActivity } from '../src/lib/cloudActivity.ts';
import { deriveCloudSyncPresentation } from '../src/lib/cloudSyncPresentation.ts';
import { createSuccessfulSingleFlightCache } from '../src/lib/successfulSyncCache.ts';
import { clearUpdaterCredentialsForRecovery, isUpdaterAuthorizationError } from '../src/lib/updaterErrors.ts';
import { hasValidCustomerCreditPayment } from '../src/lib/creditPaymentBackupValidation.ts';

import { buildCreditSettlementSyncFingerprint } from '../src/lib/creditSettlementSyncFingerprint.ts';
import { buildNormalizedCatalogSyncFingerprint, buildReceiptBrandingSyncFingerprint, createNormalizedCatalogSyncCache } from '../src/lib/cloudSyncFingerprint.ts';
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
import { isCloudBranchStockScoped, resolvePosAvailableStock } from '../src/lib/posStockScope.ts';
import { areCloudSnapshotStatesEquivalent, evaluateCloudShopBindingRecovery, evaluateVerifiedDriveSnapshotReuse } from '../src/lib/cloudShopBindingRecovery.ts';
import {
  applyBranchStockDeltas,
  cacheBranchStock,
  cacheBranchStockProduct,
  getCachedBranchStock,
  getPOSBranchId,
  isBranchStockCacheReady,
  isLocalMainStockReady,
  shouldReadBranchStockProductFallback,
  invalidateCachedBranchStockProduct,
  isStaleBranchStockConflict,
} from '../src/lib/branchStock.ts';

test('verified Drive recovery permits Admin scope approval only for an exact restored offline Sale', () => {
  const state = {
    settings: { branchId: 'branch-1', businessTimezone: 'Asia/Colombo' },
    sales: [{
      id: 'sale-1', branchId: 'branch-1', billNo: 'NFX-001', date: '2026-12-22T10:00:00.000Z',
      timeSource: 'offline_device_unverified', cashierId: 'cashier-local', subtotal: 100, discount: 0,
      tax: 0, payment: 'cash', amountPaid: 100, shipping: 0, items: [
        { productId: 'product-1', qty: 1, price: 100, discount: 0, unitIds: [] },
      ],
    }],
    purchases: [],
  } as unknown as POSState;
  const operation: QueueOp = {
    id: 'sale:sale-1', ts: '2026-12-22T10:01:00.000Z', type: 'sale_create',
    payload: JSON.stringify({
      saleId: 'sale-1',
      input: {
        branchId: 'branch-1', discount: 0, tradeInValue: 0, taxPct: 0, salesmanId: 'cashier-local',
        lines: [{ productId: 'product-1', qty: 1, discount: 0, price: 100, unitIds: [] }],
        payment: 'cash', amountPaid: 100, payments: undefined, shipping: 0,
        clientCreatedAt: '2026-12-22T10:00:00.000Z', clientTimezone: 'Asia/Colombo',
        clientBillNo: 'NFX-001', timeSource: 'offline_device_unverified',
        businessTimezone: 'Asia/Colombo', clockAnomalyDetected: false,
      },
    }),
  };
  const marker = { version: 1 as const, shopId: 'cloud-shop-1', driveShopId: 'drive-shop-1', revision: 4, verifiedAt: '2026-12-22T10:02:00.000Z' };
  assert.equal(isVerifiedDriveCloudRecoveryMarker(marker), true);
  assert.equal(isMissingCloudScopeQueueOperation(operation), true);
  const result = prepareAdminApprovedRecoveredQueuePayload({
    operation, state, scope: { shopId: 'cloud-shop-1', userId: 'admin-user-1' },
    marker, currentDeviceId: 'new-windows-device', approvedAt: '2026-12-22T10:03:00.000Z',
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const payload = JSON.parse(result.payload);
  assert.deepEqual(payload.cloudScope, { shopId: 'cloud-shop-1', userId: 'admin-user-1' });
  assert.equal(payload.recoveryApproval.kind, 'verified_drive_restore_admin_approval');
  assert.equal(payload.recoveryApproval.approvedByUserId, 'admin-user-1');

  const mismatchedState = {
    ...state,
    sales: [{ ...state.sales[0], items: [{ productId: 'different-product', qty: 1, price: 100 }] }],
  } as unknown as POSState;
  const mismatch = prepareAdminApprovedRecoveredQueuePayload({
    operation, state: mismatchedState, scope: { shopId: 'cloud-shop-1', userId: 'admin-user-1' },
    marker, currentDeviceId: 'new-windows-device', approvedAt: '2026-12-22T10:03:00.000Z',
  });
  assert.equal(mismatch.ok, false);
});

test('verified Drive recovery rebinds a processed GRN to the new registered Windows device only', () => {
  const purchase = {
    id: 'purchase-1', branchId: 'branch-2', poNo: 'GRN-0001', date: '2026-12-22T09:00:00.000Z',
    supplierId: 'supplier-1', supplierName: 'Supplier', items: [
      { productId: 'product-1', name: 'SSD', qty: 2, cost: 1000, expiryDate: undefined, unitIdentifiers: [] },
    ], total: 2000, status: 'received' as const,
  };
  const state = {
    settings: { branchId: 'branch-2', businessTimezone: 'Asia/Colombo' },
    sales: [], purchases: [purchase],
  } as unknown as POSState;
  const operation: QueueOp = {
    id: 'purchase-receive:purchase-1', ts: '2026-12-22T09:02:00.000Z', type: 'purchase_receive',
    payload: JSON.stringify({
      purchaseId: 'purchase-1',
      input: { deviceId: 'old-windows-device', purchase: { ...purchase, status: 'pending' } },
    }),
  };
  const marker = { version: 1 as const, shopId: 'cloud-shop-1', driveShopId: 'drive-shop-1', revision: 4, verifiedAt: '2026-12-22T10:02:00.000Z' };
  const result = prepareAdminApprovedRecoveredQueuePayload({
    operation, state, scope: { shopId: 'cloud-shop-1', userId: 'admin-user-1' },
    marker, currentDeviceId: 'new-windows-device', approvedAt: '2026-12-22T10:03:00.000Z',
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const payload = JSON.parse(result.payload);
  assert.equal(payload.input.deviceId, 'new-windows-device');
  assert.equal(payload.recoveryApproval.previousDeviceId, 'old-windows-device');
  assert.deepEqual(payload.cloudScope, { shopId: 'cloud-shop-1', userId: 'admin-user-1' });

  const pendingState = { ...state, purchases: [{ ...purchase, status: 'pending' }] } as unknown as POSState;
  const unsafe = prepareAdminApprovedRecoveredQueuePayload({
    operation, state: pendingState, scope: { shopId: 'cloud-shop-1', userId: 'admin-user-1' },
    marker, currentDeviceId: 'new-windows-device', approvedAt: '2026-12-22T10:03:00.000Z',
  });
  assert.equal(unsafe.ok, false);
});

test('recovered queue approval rejects an existing or partial Cloud scope and requires the verified Drive marker', () => {
  const state = { settings: {}, sales: [], purchases: [] } as unknown as POSState;
  const marker = { version: 1 as const, shopId: 'cloud-shop-1', driveShopId: 'drive-shop-1', revision: 2, verifiedAt: '2026-12-22T10:02:00.000Z' };
  const operation: QueueOp = {
    id: 'sale:sale-1', ts: '2026-12-22T10:01:00.000Z', type: 'sale_create',
    payload: JSON.stringify({ saleId: 'sale-1', cloudScope: { shopId: 'other-shop' }, input: { lines: [] } }),
  };
  const result = prepareAdminApprovedRecoveredQueuePayload({
    operation, state, scope: { shopId: 'cloud-shop-1', userId: 'admin-user-1' },
    marker, currentDeviceId: 'new-device', approvedAt: '2026-12-22T10:03:00.000Z',
  });
  assert.equal(result.ok, false);
  assert.equal(isMissingCloudScopeQueueOperation(operation), false);
  assert.equal(isVerifiedDriveCloudRecoveryMarker({ ...marker, revision: 0 }), false);
});

test('backup restore queues its snapshot marker without automatically assigning Cloud scope to missing offline Sales', () => {
  const offlineSource = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');
  const settingsSource = readFileSync(new URL('../src/pages/Settings.tsx', import.meta.url), 'utf8');
  const queueStart = offlineSource.indexOf('export async function queueWrite(');
  const materializeGuard = offlineSource.indexOf('options.materializeOfflineSales === false', queueStart);
  const saleMaterialization = offlineSource.indexOf('getMissingOfflineSaleQueueIds(state', queueStart);
  assert.ok(queueStart >= 0 && materializeGuard > queueStart && saleMaterialization > materializeGuard,
    'restored backup queue markers must not silently assign the current Cloud identity to missing offline sales');
  assert.ok(offlineSource.includes('recoveryHold === true && options.materializeOfflineSales !== true'));
  assert.ok(offlineSource.includes('cloudScope: recoveryHold === true ? undefined : getCloudActivityScope() || undefined'),
    'Sales materialized during explicit recovery reconciliation must remain unscoped until per-record Admin approval');
  assert.ok(settingsSource.includes("queueWrite('recovered_queue_reconcile', { enqueueSnapshot: false, materializeOfflineSales: true })"));
  assert.ok(settingsSource.includes("queueWrite('backup_restore', { materializeOfflineSales: false })"));
  assert.ok(settingsSource.includes("queueWrite('google_backup_restore', { materializeOfflineSales: false })"));
  assert.ok(settingsSource.includes('approveRecoveredQueueOperation(op)'));
  assert.ok(settingsSource.includes('verifyDriveRecoveryAdminContext'));
  assert.ok(settingsSource.includes(".eq('user_id', scope.userId).eq('active', true).limit(2)"));
  assert.ok(settingsSource.includes(".eq('user_id', scope.userId).eq('device_id', deviceId).is('revoked_at', null).limit(2)"));
  assert.ok(settingsSource.includes('const needsDriveRecoveryProof = initialQueue.some(operation =>'));
  assert.ok(settingsSource.includes('Restored POS snapshot changes are still held.'));
});

test('recovered queue payload updates use an IndexedDB compare-and-set transaction', () => {
  const source = readFileSync(new URL('../src/lib/db.ts', import.meta.url), 'utf8');
  const start = source.indexOf('export async function idbUpdateQueuePayload(');
  const end = source.indexOf('export async function idbListQueue()', start);
  const update = source.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(update.includes('current.payload !== expectedPayload'));
  assert.ok(update.includes('current.type !== expectedType'));
  assert.ok(update.includes('tx.abort()'));
  assert.ok(update.includes("'strict'"));
});

test('Cloud queue preflight blocks malformed or unscoped Sale/GRN before any flush work', () => {
  const scope = { shopId: 'shop-a', userId: 'user-a' };
  const validSale = {
    id: 'sale:valid', type: 'sale_create',
    payload: JSON.stringify({ saleId: 'sale-1', cloudScope: scope, input: { lines: [] } }),
  };
  const validGrn = {
    id: 'purchase-receive:valid', type: 'purchase_receive',
    payload: JSON.stringify({ purchaseId: 'purchase-1', cloudScope: scope, input: { deviceId: 'device-1', purchase: {} } }),
  };
  assert.equal(findUnsafeCloudRecordQueueEntry([validSale, validGrn], scope), null);
  assert.deepEqual(
    findUnsafeCloudRecordQueueEntry([validSale], null),
    { opId: 'sale:valid', recordType: 'sale', reason: 'cloud_scope_unresolved' },
  );
  assert.deepEqual(
    findUnsafeCloudRecordQueueEntry([
      validSale,
      { id: 'sale:legacy', type: 'sale_create', payload: JSON.stringify({ saleId: 'sale-old', input: { lines: [] } }) },
    ], scope),
    { opId: 'sale:legacy', recordType: 'sale', reason: 'missing_cloud_scope' },
  );
  assert.deepEqual(
    findUnsafeCloudRecordQueueEntry([
      validSale,
      { id: 'purchase-receive:legacy', type: 'purchase_receive', payload: '{bad-json' },
    ], scope),
    { opId: 'purchase-receive:legacy', recordType: 'purchase', reason: 'malformed_payload' },
  );
  assert.deepEqual(
    findUnsafeCloudRecordQueueEntry([
      { id: 'sale:malformed', type: 'sale_create', payload: JSON.stringify({ saleId: 'sale-bad', cloudScope: scope, input: {} }) },
    ], scope),
    { opId: 'sale:malformed', recordType: 'sale', reason: 'malformed_payload' },
  );
  assert.deepEqual(
    findUnsafeCloudRecordQueueEntry([validSale], { shopId: 'shop-b', userId: 'user-a' }),
    { opId: 'sale:valid', recordType: 'sale', reason: 'cloud_scope_mismatch' },
  );
  assert.deepEqual(
    findUnsafeCloudRecordQueueEntry([{
      id: 'purchase-receive:array', type: 'purchase_receive',
      payload: JSON.stringify({ purchaseId: 'purchase-array', cloudScope: scope, input: { deviceId: 'device-1', purchase: [] } }),
    }], scope),
    { opId: 'purchase-receive:array', recordType: 'purchase', reason: 'malformed_payload' },
  );
});



test('offline replay re-verifies the queued Cloud scope after resolving the shop', () => {
  const offlineSource = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');
  const replayHandlers = [
    ['inventory_units_add', 2], ['branch_stock_adjustment', 3],
    ['repair_delivery', 1], ['sale_reversal_request', 1], ['sale_reversal_approve', 1],
    ['sale_reversal_reject', 1], ['return_create', 2],
  ] as const;
  for (const [type, expectedChecks] of replayHandlers) {
    const start = offlineSource.indexOf(`if(op.type==='${type}')`);
    assert.ok(start >= 0, `missing replay handler for ${type}`);
    const next = offlineSource.indexOf("if(op.type==='", start + 1);
    const body = offlineSource.slice(start, next < 0 ? undefined : next);
    const actualChecks = body.split('isCurrentQueuedCloudScopeValid(parsed.cloudScope,shop)').length - 1;
    assert.equal(actualChecks, expectedChecks,
      `${type} must re-check the queued Cloud identity immediately before each Cloud mutation`);
  }
  const assertGuardBefore = (type: string, write: string) => {
    const start = offlineSource.indexOf(`if(op.type==='${type}')`);
    const next = offlineSource.indexOf("if(op.type==='", start + 1);
    const body = offlineSource.slice(start, next < 0 ? undefined : next);
    const writeIndex = body.indexOf(write);
    const guardIndex = body.lastIndexOf('isCurrentQueuedCloudScopeValid(parsed.cloudScope,shop)', writeIndex);
    assert.ok(writeIndex >= 0 && guardIndex >= 0 && guardIndex < writeIndex,
      `${type} must re-check identity before ${write}`);
  };
  const deleteHandlerStart = offlineSource.indexOf("if(op.type==='inventory_unit_delete')");
  const deleteHandlerEnd = offlineSource.indexOf("if(op.type==='", deleteHandlerStart + 1);
  const deleteHandler = offlineSource.slice(deleteHandlerStart, deleteHandlerEnd);
  assert.ok(deleteHandler.includes('blockedUnsafeInventoryDelete = true') && deleteHandler.includes('break;'),
    'tracked-unit deletion must be quarantined before any Cloud mutation');
  assert.ok(!deleteHandler.includes('addInventoryUnitsAtomic(') && !deleteHandler.includes('deleteInventoryUnitAtomic('),
    'quarantined tracked-unit deletion must not use the unsafe two-RPC replay path');
  for (const [type, write] of [
    ['inventory_units_add', 'addInventoryUnitsAtomic('],
    ['branch_stock_adjustment', 'adjustBranchStockAtomic('],
    ['branch_stock_adjustment', 'syncCatalogOnce(state,shop.shopId)'],
    ['repair_delivery', 'processRepairDeliveryAtomic('],
    ['sale_reversal_request', 'requestSaleReversal('],
    ['sale_reversal_approve', 'approveSaleReversal('],
    ['sale_reversal_reject', 'rejectSaleReversal('],
    ['return_create', 'resolveSaleReturnLines('],
    ['return_create', 'processSaleReturnAtomic('],
  ] as const) assertGuardBefore(type, write);
});

test('all queued Cloud mutations require the original shop and user scope before replay', () => {
  const scope = { shopId: 'shop-a', userId: 'user-a' };
  const cloudTypes = [
    'return_create', 'sale_reversal_request', 'sale_reversal_approve',
    'sale_reversal_reject', 'repair_delivery', 'branch_stock_adjustment',
    'inventory_units_add', 'inventory_unit_delete',
  ];
  const offlineSource = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');
  for (const producer of [
    'queueBranchStockAdjustment', 'queueInventoryUnitsAdd', 'queueInventoryUnitDelete',
    'queueRepairDelivery', 'queueReturnCreate', 'queueSaleReversalRequest',
    'queueSaleReversalApproval', 'queueSaleReversalRejection',
  ]) {
    const start = offlineSource.indexOf(`export async function ${producer}`);
    const next = offlineSource.indexOf('export async function ', start + 1);
    const body = offlineSource.slice(start, next < 0 ? undefined : next);
    assert.ok(start >= 0 && body.includes('cloudScope:getCloudActivityScope()||undefined'),
      `${producer} must preserve the original Cloud shop/user scope`);
  }
  const scoped = cloudTypes.map((type, index) => ({
    id: `op:${index}`, type, payload: JSON.stringify({ cloudScope: scope }),
  }));
  assert.equal(findUnsafeCloudRecordQueueEntry(scoped, scope), null);
  assert.deepEqual(
    findUnsafeCloudRecordQueueEntry([
      ...scoped,
      { id: 'op:legacy', type: 'repair_delivery', payload: JSON.stringify({ repairId: 'repair-1' }) },
    ], scope),
    { opId: 'op:legacy', recordType: 'repair_delivery', reason: 'missing_cloud_scope' },
  );
  assert.deepEqual(
    findUnsafeCloudRecordQueueEntry(scoped, { shopId: 'shop-b', userId: 'user-a' }),
    { opId: 'op:0', recordType: 'return_create', reason: 'cloud_scope_mismatch' },
  );
});

test('offline flush runs whole-queue safety preflight before loading state or calling Cloud', () => {
  const source = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');
  const preflight = source.indexOf('findUnsafeCloudRecordQueueEntry(ops, getCloudActivityScope())');
  const stateLoad = source.indexOf('const state=await idbLoadState()', source.indexOf('export function flushSyncQueue'));
  const loop = source.indexOf('for(const op of ops)', source.indexOf('export function flushSyncQueue'));
  assert.ok(preflight >= 0 && stateLoad > preflight && loop > preflight,
    'the full queue must be checked before state processing or the first queue operation');
  assert.ok(source.includes('The original Cloud shop binding is not verified on this PC yet'),
    'an unresolved Cloud binding must not be mislabeled as a malformed or cross-shop queue');
  assert.ok(source.includes('A pending Cloud operation belongs to a different Cloud account/shop'),
    'a verified but different Cloud scope must still be blocked explicitly');
});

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

test('POS branch resolution ignores stale configured branches without a Cloud shop binding', () => {
  assert.equal(getPOSBranchId('', 'branch-from-previous-shop'), 'local-main');
  assert.equal(getPOSBranchId('   ', 'branch-from-previous-shop'), 'local-main');
  assert.equal(getPOSBranchId('shop-1', 'branch-1'), 'branch-1');
});

test('unbound local POS uses its own stock and never borrows stale Cloud branch cache', () => {
  assert.equal(isCloudBranchStockScoped('', 'branch-old'), false);
  assert.equal(isCloudBranchStockScoped(null, 'branch-old'), false);
  assert.equal(isCloudBranchStockScoped('shop-1', 'local-main'), false);
  assert.equal(isCloudBranchStockScoped('shop-1', 'branch-1'), true);

  // Old cached Cloud branch quantity is deliberately ignored when the original
  // shop binding is missing: local Product.stock remains the only local source.
  assert.equal(resolvePosAvailableStock('', 'branch-old', 12, 2), 12);
  assert.equal(resolvePosAvailableStock(undefined, 'branch-old', 12, 0), 12);
});

test('Cloud-bound POS requires the exact verified branch stock cache', () => {
  assert.equal(resolvePosAvailableStock('shop-1', 'branch-1', 12, 7), 7);
  assert.equal(resolvePosAvailableStock('shop-1', 'branch-1', 12, null), null);
  assert.equal(resolvePosAvailableStock('shop-1', 'branch-1', 12, undefined), null);
  assert.equal(resolvePosAvailableStock('shop-1', 'branch-1', 12, -1), null);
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


test('receipt branding fingerprint triggers a shop snapshot for logo and policy changes only', () => {
  const base = { shopName: 'Shop A', tagline: 'Computers', address: 'Main Street', phone: '0771234567', email: 'shop@example.com', receiptFooter: 'Thank you', invoiceTitle: 'SALES INVOICE', invoiceSubtitle: 'COMPUTER SHOP', invoiceTerms: 'Warranty terms', invoiceFooter: 'Visit again', invoiceCurrency: 'Rs.', invoiceTaxLabel: 'VAT', invoiceShowTax: false, taxRegistrationNo: '', invoicePlaceOfSupply: '', receiptLogoDataUrl: 'data:image/png;base64,AAAA', exchangeDays: 7, adminPinHash: 'not-synced-here', openingFloat: 1000 } as unknown as import('../src/lib/types.ts').Settings;
  const baseline = buildReceiptBrandingSyncFingerprint(base);
  assert.notEqual(buildReceiptBrandingSyncFingerprint({ ...base, receiptLogoDataUrl: 'data:image/png;base64,BBBB' }), baseline);
  assert.notEqual(buildReceiptBrandingSyncFingerprint({ ...base, invoiceTerms: 'Updated warranty and return policy' }), baseline);
  assert.notEqual(buildReceiptBrandingSyncFingerprint({ ...base, shopName: 'Shop B' }), baseline);
  assert.equal(buildReceiptBrandingSyncFingerprint({ ...base, adminPinHash: 'different-secret', openingFloat: 2000 }), baseline);
});

test('offline queue catalog sync cache skips duplicate state but retries transient failures', async () => {
  const base = {
    products: [{ id: 'product-1', name: 'Laptop', price: 100, cost: 80, stock: 4 }],
    customers: [{ id: 'customer-1', name: 'Customer', phone: '0771234567', creditLimit: 500 }],
    suppliers: [{ id: 'supplier-1', name: 'Supplier', phone: '0777654321' }],
    kitItems: [],
    settings: { branchId: 'branch-a' },
  } as unknown as POSState;
  const cache = createNormalizedCatalogSyncCache<{ ok: boolean; error?: string }>();
  cache.remember('shop-a', base, { ok: true });
  assert.deepEqual(cache.get('shop-a', base), { ok: true });
  assert.equal(cache.get('shop-b', base), undefined);

  const changed = { ...base, products: base.products.map(product => ({ ...product, price: 120 })) };
  assert.equal(cache.get('shop-a', changed), undefined);

  cache.remember('shop-a', changed, { ok: false, error: 'network timeout' });
  assert.equal(cache.get('shop-a', changed), undefined);
  cache.remember('shop-a', changed, { ok: false, error: 'Catalog sync requires admin or manager access' });
  assert.equal(cache.get('shop-a', changed)?.error, 'Catalog sync requires admin or manager access');
});





function makeCloudShopBindingRecoveryEvidence(overrides: Record<string, unknown> = {}) {
  const localState = {
    products: [{ id: 'product-1', stock: 5 }],
    customers: [],
    sales: [],
    purchases: [],
    expenses: [],
    exchanges: [],
    users: [{ id: 'local-admin' }],
    sessions: [{ id: 'session-1' }],
    settings: { shopName: 'Nexfix Solution', branchId: 'branch-local', adminPinHash: 'local-only-hash' },
    permissions: {},
  };
  const cloudState = {
    ...localState,
    users: [],
    sessions: [],
    settings: { ...localState.settings, branchId: undefined, adminPinHash: '' },
  };
  return {
    currentUserId: 'cloud-admin-1',
    currentDeviceId: 'windows-device-1',
    deviceRegistrations: [{
      shop_id: 'shop-original-1',
      user_id: 'cloud-admin-1',
      device_id: 'windows-device-1',
      revoked_at: null,
    }],
    membership: {
      shop_id: 'shop-original-1',
      user_id: 'cloud-admin-1',
      role: 'admin',
      active: true,
    },
    pendingOperationCount: 0,
    localState,
    cloudState,
    cloudRevision: 7,
    ...overrides,
  };
}

test('Cloud shop binding recovery accepts only the same active Admin device and identical snapshots', () => {
  const evidence = makeCloudShopBindingRecoveryEvidence();
  assert.deepEqual(evaluateCloudShopBindingRecovery({
    currentUserId: evidence.currentUserId as string,
    currentDeviceId: evidence.currentDeviceId as string,
    deviceRegistrations: evidence.deviceRegistrations as unknown[],
    membership: evidence.membership,
    pendingOperationCount: evidence.pendingOperationCount as number,
    localState: evidence.localState,
    cloudState: evidence.cloudState,
    cloudRevision: evidence.cloudRevision,
  }), { ok: true, shopId: 'shop-original-1', revision: 7 });
});

test('Cloud shop binding recovery fails closed for missing or ambiguous device registrations', () => {
  const evidence = makeCloudShopBindingRecoveryEvidence();
  const common = {
    currentUserId: evidence.currentUserId as string,
    currentDeviceId: evidence.currentDeviceId as string,
    membership: evidence.membership,
    pendingOperationCount: evidence.pendingOperationCount as number,
    localState: evidence.localState,
    cloudState: evidence.cloudState,
    cloudRevision: evidence.cloudRevision,
  };
  const missing = evaluateCloudShopBindingRecovery({ ...common, deviceRegistrations: [] });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.error, /No active Cloud registration/);

  const duplicate = evaluateCloudShopBindingRecovery({
    ...common,
    deviceRegistrations: [
      ...(evidence.deviceRegistrations as unknown[]),
      ...(evidence.deviceRegistrations as unknown[]),
    ],
  });
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.match(duplicate.error, /multiple active Cloud shop registrations/);
});

test('Cloud shop binding recovery rejects revoked devices, non-admin membership, and pending queue items', () => {
  const evidence = makeCloudShopBindingRecoveryEvidence();
  const common = {
    currentUserId: evidence.currentUserId as string,
    currentDeviceId: evidence.currentDeviceId as string,
    deviceRegistrations: evidence.deviceRegistrations as unknown[],
    localState: evidence.localState,
    cloudState: evidence.cloudState,
    cloudRevision: evidence.cloudRevision,
  };
  const revoked = evaluateCloudShopBindingRecovery({
    ...common,
    deviceRegistrations: [{ ...(evidence.deviceRegistrations as Array<Record<string, unknown>>)[0], revoked_at: '2026-12-01T00:00:00Z' }],
    membership: evidence.membership,
    pendingOperationCount: 0,
  });
  assert.equal(revoked.ok, false);

  const manager = evaluateCloudShopBindingRecovery({
    ...common,
    membership: { ...(evidence.membership as Record<string, unknown>), role: 'manager' },
    pendingOperationCount: 0,
  });
  assert.equal(manager.ok, false);
  if (!manager.ok) assert.match(manager.error, /active Admin membership/);

  const pending = evaluateCloudShopBindingRecovery({
    ...common,
    membership: evidence.membership,
    pendingOperationCount: 1,
  });
  assert.equal(pending.ok, false);
  if (!pending.ok) assert.match(pending.error, /Pending offline operations/);
});

test('Cloud shop binding recovery refuses local data that differs from the Cloud snapshot or invalid revisions', () => {
  const evidence = makeCloudShopBindingRecoveryEvidence();
  const common = {
    currentUserId: evidence.currentUserId as string,
    currentDeviceId: evidence.currentDeviceId as string,
    deviceRegistrations: evidence.deviceRegistrations as unknown[],
    membership: evidence.membership,
    pendingOperationCount: 0,
    cloudState: evidence.cloudState,
    cloudRevision: evidence.cloudRevision,
  };
  const changedLocal = structuredClone(evidence.localState) as { products: Array<{ id: string; stock: number }> };
  changedLocal.products[0].stock = 4;
  const mismatch = evaluateCloudShopBindingRecovery({ ...common, localState: changedLocal });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.match(mismatch.error, /local POS data differs/);

  const invalidRevision = evaluateCloudShopBindingRecovery({
    ...common,
    localState: evidence.localState,
    cloudRevision: -1,
  });
  assert.equal(invalidRevision.ok, false);
  if (!invalidRevision.ok) assert.match(invalidRevision.error, /snapshot revision/);
});

test('Cloud shop binding recovery is gated by server device proof and does not overwrite local state', () => {
  const cloudSource = readFileSync(new URL('../src/lib/cloudSync.ts', import.meta.url), 'utf8');
  assert.ok(cloudSource.includes(".from('pos_devices')"));
  assert.ok(cloudSource.includes(".eq('device_id', currentDeviceId)"));
  assert.ok(cloudSource.includes(".eq('user_id', sessionData.session.user.id)"));
  assert.ok(cloudSource.includes(".is('revoked_at', null)"));
  assert.ok(cloudSource.includes('evaluateCloudShopBindingRecovery({'));
  assert.ok(cloudSource.includes('pendingOperationCount: pendingOperations.length'));
  assert.ok(cloudSource.includes('local.setItem(REV_KEY, String(finalDecision.revision))'));
  assert.ok(cloudSource.includes('local.setItem(hydratedKey, \'1\')'));
  assert.ok(cloudSource.includes('setCloudShopId(decision.shopId)'));

  const switcherSource = readFileSync(new URL('../src/components/ShopSwitcher.tsx', import.meta.url), 'utf8');
  assert.ok(switcherSource.includes("window.addEventListener('nexfix:cloud-shop-changed', refreshBinding)"));
  assert.ok(switcherSource.includes('isShopHydrated(activeShop.id)'));

  const inventorySource = readFileSync(new URL('../src/pages/Inventory.tsx', import.meta.url), 'utf8');
  assert.ok(inventorySource.includes("window.addEventListener('nexfix:cloud-shop-changed', refreshCloudBinding)"));
});

test('private updater authorization resolves one active Admin membership without binding Cloud POS data', () => {
  const authSource = readFileSync(new URL('../src/lib/cloudAuth.ts', import.meta.url), 'utf8');
  const resolverStart = authSource.indexOf('async function resolveUpdaterShopMembership');
  const resolverEnd = authSource.indexOf('// Local POS login stays authoritative', resolverStart);
  assert.ok(resolverStart >= 0 && resolverEnd > resolverStart, 'read-only updater membership resolver should exist');
  const resolver = authSource.slice(resolverStart, resolverEnd);
  assert.ok(resolver.includes("from('shop_memberships')"));
  assert.ok(resolver.includes(".eq('active', true)"));
  assert.ok(resolver.includes("membership.role !== 'admin'"));
  assert.ok(resolver.includes('getCloudShopId()'));
  assert.ok(!resolver.includes('setCloudShopId('), 'updater lookup must not bind the local POS shop');

  const refreshStart = authSource.indexOf('async function refreshDesktopUpdaterCredentialsInternal');
  const refreshEnd = authSource.indexOf('let updaterRefreshPromise', refreshStart);
  const refresh = authSource.slice(refreshStart, refreshEnd);
  assert.ok(refresh.includes('resolveUpdaterShopMembership()'));
  assert.ok(!refresh.includes('ensureCloudShop('));

  const provisionStart = authSource.indexOf('export async function provisionCloudUpdaterAccount');
  const provisionEnd = authSource.indexOf('if (supabase)', provisionStart);
  const provision = authSource.slice(provisionStart, provisionEnd);
  assert.ok(provision.includes('resolveUpdaterShopMembership()'));
  assert.ok(provision.includes('signInToCloudForUpdater(normalizedEmail, password)'));
  assert.ok(!provision.includes('ensureCloudShop('));
  assert.ok(!provision.includes('setCloudShopId('));
  assert.ok(authSource.includes('async function signInToCloudForUpdater'));
  const updaterSignInStart = authSource.indexOf('async function signInToCloudForUpdater');
  const updaterSignInEnd = authSource.indexOf('// Local POS login stays authoritative', updaterSignInStart);
  const updaterSignIn = authSource.slice(updaterSignInStart, updaterSignInEnd);
  assert.ok(updaterSignIn.includes('signInWithPassword'));
  assert.ok(updaterSignIn.includes('verifyCloudSessionPersistence'));
  assert.ok(!updaterSignIn.includes('ensureCloudShop('));
  assert.ok(!updaterSignIn.includes('setCloudShopId('));
});

test('verified Drive snapshot comparison ignores only local authentication and branch-only fields', () => {
  const local = {
    products: [], customers: [], sales: [], purchases: [], expenses: [], exchanges: [],
    users: [{ id: 'local-admin' }], sessions: [{ id: 'local-session' }],
    settings: { shopName: 'Nexfix', branchId: 'local-branch', adminPinHash: 'local-hash', phone: '0110000000' },
    permissions: { admin: true },
  };
  const drive = {
    ...local,
    users: [],
    sessions: [],
    settings: { ...local.settings, branchId: 'backup-branch', adminPinHash: '' },
  };
  assert.equal(areCloudSnapshotStatesEquivalent(local, drive), true);
  assert.equal(areCloudSnapshotStatesEquivalent(local, { ...drive, sales: [{ id: 'different-sale' }] }), false);
  assert.equal(areCloudSnapshotStatesEquivalent(local, { ...drive, settings: { shopName: 'Other shop' } }), false);
});

test('unmapped Drive backups are linked only after an exact shop-name match and compare-and-set', () => {
  const cloudSource = readFileSync(new URL('../src/lib/cloudSync.ts', import.meta.url), 'utf8');
  const start = cloudSource.indexOf('async function ensureCloudDriveBackupShopMapping(');
  const end = cloudSource.indexOf('export interface CloudDriveSnapshotRecoveryResult', start);
  const mapping = cloudSource.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(mapping.includes('normalizeName(currentShop.name) !== backupShopName'));
  assert.ok(mapping.includes('No mapping or snapshot was created'));
  assert.ok(mapping.includes(".eq('settings', currentShop.settings)"));
  assert.ok(mapping.includes('A different Drive backup mapping appeared during recovery'));
  assert.ok(mapping.includes('drive_backup_shop_id: driveShopId'));
});

test('recovered queue approval blocks a newer Cloud snapshot that differs from restored local data', () => {
  const settingsSource = readFileSync(new URL('../src/pages/Settings.tsx', import.meta.url), 'utf8');
  const start = settingsSource.indexOf('const verifyDriveRecoveryAdminContext');
  const end = settingsSource.indexOf('const verifyRecoveredSaleHasNoCloudDuplicate', start);
  const verify = settingsSource.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(verify.includes(".select('revision,state')"));
  assert.ok(verify.includes('Number(snapshot.data.revision) > markerValue.revision'));
  assert.ok(verify.includes('areCloudSnapshotStatesEquivalent(snapshot.data.state, localState)'));
  assert.ok(verify.includes('Cloud snapshot changed after Drive recovery'));
});

test('Drive snapshot recovery requires exact shop mapping, active Admin/device proof and safe snapshot reuse', () => {
  const cloudSource = readFileSync(new URL('../src/lib/cloudSync.ts', import.meta.url), 'utf8');
  const start = cloudSource.indexOf('export async function seedCloudSnapshotFromVerifiedDriveBackup(');
  const end = cloudSource.indexOf('export async function syncCloudShopMetadata(', start);
  const recovery = cloudSource.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(recovery.includes("from('shop_memberships')"));
  assert.ok(recovery.includes("from('pos_devices')"));
  assert.ok(recovery.includes("from('pos_state_snapshots')"));
  assert.ok(recovery.includes('getCloudDriveBackupShopId(shopId)'));
  assert.ok(recovery.includes('areCloudSnapshotStatesEquivalent'));
  assert.ok(recovery.includes('expectedRevision: 0'));
  assert.ok(recovery.includes('evaluateVerifiedDriveSnapshotReuse'));
  const existingSnapshotBranch = recovery.indexOf('if (latestSnapshot.data)');
  const existingSnapshotCheck = recovery.indexOf('evaluateVerifiedDriveSnapshotReuse', existingSnapshotBranch);
  const existingSnapshotMapping = recovery.indexOf('verifyDriveMapping()', existingSnapshotBranch);
  assert.ok(existingSnapshotBranch >= 0 && existingSnapshotCheck > existingSnapshotBranch
    && existingSnapshotMapping > existingSnapshotCheck,
    'An existing snapshot must match the verified Drive state before the Drive mapping is updated');
  assert.ok(!recovery.includes('idbAcknowledgeQueue'));
  assert.ok(!recovery.includes('idbEnqueue'));
  const settingsSource = readFileSync(new URL('../src/pages/Settings.tsx', import.meta.url), 'utf8');
  assert.ok(settingsSource.includes('confirmSensitiveAdmin(\'Link the verified Google Drive backup to this Cloud shop and create the first Cloud snapshot\')'));
  const recoverStart = settingsSource.indexOf('const recoverCloudSnapshotFromDrive');
  const queueHold = settingsSource.indexOf("idbPutMetaValue('recovery_queue_hold', true)", recoverStart);
  const queueWait = settingsSource.indexOf('await flushOfflineQueue()', queueHold);
  const seed = settingsSource.indexOf('seedCloudSnapshotFromVerifiedDriveBackup(latest.shopId, latest.state)', recoverStart);
  assert.ok(recoverStart >= 0 && queueHold > recoverStart && queueWait > queueHold && seed > queueWait,
    'Drive-to-Cloud snapshot recovery must pause the recovered queue and wait for an in-flight flush before seeding Cloud');
  assert.ok(settingsSource.includes('pending local operation(s) remain queued and paused for Admin review'),
    'Drive-to-Cloud recovery must keep queued operations for explicit Admin review');
});

test('Cloud password sign-in succeeds independently when verified shop binding recovery is pending', () => {
  const authSource = readFileSync(new URL('../src/lib/cloudAuth.ts', import.meta.url), 'utf8');
  const start = authSource.indexOf('export async function signInToCloud(');
  const end = authSource.indexOf('/**', start);
  const signIn = authSource.slice(start, end < 0 ? undefined : end);
  assert.ok(signIn.includes('verifyCloudSessionPersistence'));
  assert.ok(signIn.includes("from('shop_memberships')"));
  assert.ok(signIn.includes('bindingPending: true'));
  assert.ok(signIn.includes('POS Cloud Sync remains blocked until the original shop is safely recovered'));
  const settingsSource = readFileSync(new URL('../src/pages/Settings.tsx', import.meta.url), 'utf8');
  assert.ok(settingsSource.includes('if (result.bindingPending)'));
  assert.ok(settingsSource.includes('Google Drive restore remains available'));
});

test('Google Drive restore surfaces deployment and authorization failures instead of reporting no backup', () => {
  const driveSource = readFileSync(new URL('../src/lib/driveSync.ts', import.meta.url), 'utf8');
  const start = driveSource.indexOf('export async function fetchLatestGoogleBackup(');
  const end = driveSource.indexOf('export async function getGoogleBackupSecurityStatus', start);
  const restore = driveSource.slice(start, end);
  assert.ok(restore.includes('getGoogleScriptHealth(true)'));
  assert.ok(restore.includes('EXPECTED_GOOGLE_SCRIPT_VERSION'));
  assert.ok(restore.includes('resolveAuthorizedBackupShopId()'));
  assert.ok(restore.includes('if (result.ok !== true)'));
  assert.ok(restore.includes('result.message'));
  assert.ok(restore.includes('Could not read backup part'));
});

test('POS Google Drive client and bundled Apps Script use the same API version', () => {
  const driveSource = readFileSync(new URL('../src/lib/driveSync.ts', import.meta.url), 'utf8');
  const appsScriptSource = readFileSync(new URL('../google-apps-script/Code.gs', import.meta.url), 'utf8');
  const appsScriptMirror = readFileSync(new URL('../docs/GoogleAppsScript_Code.gs', import.meta.url), 'utf8');
  const clientVersion = driveSource.match(/const EXPECTED_GOOGLE_SCRIPT_VERSION = '([^']+)'/)?.[1];
  const serverVersion = appsScriptSource.match(/var VERSION = '([^']+)'/)?.[1];
  assert.ok(clientVersion, 'POS client must declare its expected Google Backup API version');
  assert.ok(serverVersion, 'bundled Apps Script must declare its API version');
  assert.equal(appsScriptMirror, appsScriptSource, 'documentation mirror must remain byte-for-byte identical to the deployment source');
  assert.equal(clientVersion, serverVersion, 'POS client and deployed Apps Script source must use the same API version');
});

test('installed POS checks for updates once after device authorization is ready', () => {
  const appSource = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.ok(appSource.includes('const autoCheckStarted = useRef(false);'));
  assert.ok(appSource.includes('await desktopApi.getUpdateStatus?.()'));
  assert.ok(appSource.includes('await refreshDesktopUpdaterCredentials()'));
  assert.ok(appSource.includes('if (!alive || !status?.authorized || autoCheckStarted.current) return;'));
  assert.ok(appSource.includes('let result = await desktopApi.checkForUpdates?.();'));
  assert.ok(appSource.includes('isUpdaterAuthorizationError(result.error)'));
  assert.ok(appSource.includes('clearUpdaterCredentialsForRecovery('));
  assert.ok(appSource.includes('autoCheckStarted.current = true;'));
});

test('completed-sale receipt actions use a responsive two-column layout', () => {
  const receiptSource = readFileSync(new URL('../src/components/ReceiptModal.tsx', import.meta.url), 'utf8');
  assert.ok(receiptSource.includes('grid grid-cols-1 sm:grid-cols-2 gap-2.5 mt-5'));
  assert.ok(receiptSource.includes('WhatsApp bill image'));
  assert.ok(receiptSource.includes('WhatsApp text receipt'));
  assert.ok(!receiptSource.includes('flex flex-col sm:flex-row gap-2.5 mt-5'));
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


test('successful catalog sync results are reused for an unchanged key', async () => {
  const cache = createSuccessfulSingleFlightCache<{ ok: boolean; value: number }>();
  let calls = 0;
  const action = async () => ({ ok: true, value: ++calls });
  assert.deepEqual(await cache.run('shop:user:branch:fingerprint-a', action), { ok: true, value: 1 });
  assert.deepEqual(await cache.run('shop:user:branch:fingerprint-a', action), { ok: true, value: 1 });
  assert.equal(calls, 1);
});

test('concurrent catalog sync callers share one in-flight request', async () => {
  const cache = createSuccessfulSingleFlightCache<{ ok: boolean; value: number }>();
  let calls = 0;
  let release!: (value: { ok: boolean; value: number }) => void;
  const action = () => {
    calls += 1;
    return new Promise<{ ok: boolean; value: number }>(resolve => { release = resolve; });
  };
  const first = cache.run('same-key', action);
  const second = cache.run('same-key', action);
  await Promise.resolve();
  assert.equal(calls, 1);
  release({ ok: true, value: 7 });
  assert.deepEqual(await Promise.all([first, second]), [
    { ok: true, value: 7 },
    { ok: true, value: 7 },
  ]);
});

test('failed catalog sync results are not cached and can be retried', async () => {
  const cache = createSuccessfulSingleFlightCache<{ ok: boolean; value: number }>();
  let calls = 0;
  const action = async () => ({ ok: ++calls > 1, value: calls });
  assert.deepEqual(await cache.run('retry-key', action), { ok: false, value: 1 });
  assert.deepEqual(await cache.run('retry-key', action), { ok: true, value: 2 });
  assert.deepEqual(await cache.run('retry-key', action), { ok: true, value: 2 });
  assert.equal(calls, 2);
});

test('catalog sync cache separates shops, users, branches and changed fingerprints', async () => {
  const cache = createSuccessfulSingleFlightCache<{ ok: boolean; value: number }>();
  let calls = 0;
  const action = async () => ({ ok: true, value: ++calls });
  const keys = [
    'shop-a:user:branch-a:fingerprint-a',
    'shop-b:user:branch-a:fingerprint-a',
    'shop-a:other-user:branch-a:fingerprint-a',
    'shop-a:user:branch-b:fingerprint-a',
    'shop-a:user:branch-a:fingerprint-b',
  ];
  for (const key of keys) await cache.run(key, action);
  assert.equal(calls, keys.length);
});


test('per-record Cloud receipts use the authenticated shop membership user, not a stale UI scope', () => {
  const cloudSyncSource = readFileSync(new URL('../src/lib/cloudSync.ts', import.meta.url), 'utf8');
  const storeSource = readFileSync(new URL('../src/lib/store.tsx', import.meta.url), 'utf8');
  const offlineSource = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');

  assert.ok(cloudSyncSource.includes('userId?: string'));
  assert.ok(cloudSyncSource.split('userId: sessionData.session.user.id').length - 1 >= 2, 'Cloud sale/receipt paths must retain the authenticated membership user; device-based recovery may also read it');
  assert.ok(storeSource.includes("shop.userId ? { shopId: cloudShopId, userId: shop.userId } : null"));
  assert.ok(storeSource.includes("shop.userId ? { shopId: shop.shopId, userId: shop.userId } : null"));
  assert.ok(offlineSource.includes("isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeCatalog)"));
  assert.ok(!storeSource.includes('getCloudActivityScope'));
});

test('per-record Cloud receipt snapshots clear stale statuses immediately when the Cloud scope changes', () => {
  const shopAUserA = cloudRecordScopeKey({ shopId: 'shop-a', userId: 'user-a' });
  const shopBUserA = cloudRecordScopeKey({ shopId: 'shop-b', userId: 'user-a' });
  const shopBUserB = cloudRecordScopeKey({ shopId: 'shop-b', userId: 'user-b' });

  assert.notEqual(shopAUserA, shopBUserA);
  assert.notEqual(shopBUserA, shopBUserB);
  assert.equal(
    cloudRecordScopeKey({ shopId: ' shop-a ', userId: ' user-a ' }),
    shopAUserA,
  );

  const switched = resetCloudRecordSyncSnapshotForScope(shopAUserA, shopBUserA);
  assert.ok(switched, 'changing shop must discard the prior receipt snapshot immediately');
  assert.equal(switched.ready, false);
  assert.equal(getCloudRecordSyncStatus(switched, 'sale', 'same-local-sale-id'), 'checking');
  assert.deepEqual(Object.keys(switched.confirmed), []);
  assert.equal(switched.pending.size, 0);

  assert.equal(
    resetCloudRecordSyncSnapshotForScope(shopBUserA, shopBUserA),
    null,
    'ordinary refreshes within the same Cloud identity must retain the loaded snapshot',
  );

  const signedOut = resetCloudRecordSyncSnapshotForScope(shopBUserA, null);
  assert.ok(signedOut);
  assert.equal(signedOut.ready, true);
  assert.equal(getCloudRecordSyncStatus(signedOut, 'sale', 'same-local-sale-id'), 'unknown');

  const source = readFileSync(new URL('../src/lib/cloudRecordSync.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('const resetSnapshot = resetCloudRecordSyncSnapshotForScope(scopeKeyRef.current, nextScopeKey);'));
  assert.ok(source.includes('if (resetSnapshot) setSnapshot(resetSnapshot);'));
});

test('per-record Cloud retry status is distinct from waiting, synced and unverified', () => {
  const snapshot: CloudRecordSyncSnapshot = {
    ready: true,
    confirmed: {
      'sale:sale-retry': {
        status: 'retry',
        attemptedAt: '2026-11-28T05:00:00.000Z',
        operation: 'Offline sale sync',
        error: 'Cloud request timed out',
      },
      'sale:sale-confirmed': {
        confirmedAt: '2026-11-28T04:59:00.000Z',
        operation: 'Cloud sale',
      },
    },
    pending: new Set(['sale:sale-retry', 'sale:sale-waiting']),
  };
  assert.equal(getCloudRecordSyncStatus(snapshot, 'sale', 'sale-retry'), 'retry');
  assert.equal(getCloudRecordSyncIssue(snapshot, 'sale', 'sale-retry'), 'Cloud request timed out');
  assert.equal(getCloudRecordSyncStatus(snapshot, 'sale', 'sale-waiting'), 'pending');
  assert.equal(getCloudRecordSyncStatus(snapshot, 'sale', 'sale-confirmed'), 'synced');
  assert.equal(getCloudRecordSyncStatus(snapshot, 'sale', 'sale-unknown'), 'unknown');
  assert.equal(getCloudRecordSyncStatus({ ...snapshot, ready: false }, 'sale', 'sale-unknown'), 'checking');
});

test('per-record Cloud pending markers never leak across shops or Cloud users', () => {
  const queue: QueueOp[] = [
    { id: 'sale:sale-a', ts: '2026-11-28T04:00:00.000Z', type: 'sale_create', payload: JSON.stringify({ cloudScope: { shopId: 'shop-a', userId: 'user-a' } }) },
    { id: 'purchase-receive:purchase-a', ts: '2026-11-28T04:01:00.000Z', type: 'purchase_receive', payload: JSON.stringify({ cloudScope: { shopId: 'shop-a', userId: 'user-a' } }) },
    { id: 'sale:sale-other-user', ts: '2026-11-28T04:02:00.000Z', type: 'sale_create', payload: JSON.stringify({ cloudScope: { shopId: 'shop-a', userId: 'user-b' } }) },
    { id: 'sale:sale-other-shop', ts: '2026-11-28T04:03:00.000Z', type: 'sale_create', payload: JSON.stringify({ cloudScope: { shopId: 'shop-b', userId: 'user-a' } }) },
    { id: 'sale:sale-legacy', ts: '2026-11-28T04:04:00.000Z', type: 'sale_create', payload: JSON.stringify({ saleId: 'sale-legacy' }) },
  ];

  assert.deepEqual(
    [...getPendingCloudRecordKeys(queue, { shopId: 'shop-a', userId: 'user-a' })],
    ['sale:sale-a', 'purchase:purchase-a'],
  );
  assert.deepEqual(
    [...getPendingCloudRecordKeys(queue, { shopId: 'shop-a', userId: 'user-b' })],
    ['sale:sale-other-user'],
  );
  assert.deepEqual(
    [...getPendingCloudRecordKeys(queue, { shopId: 'shop-b', userId: 'user-a' })],
    ['sale:sale-other-shop'],
  );
});

test('cloud activity indicator tracks overlapping uploads and clears when each completes', () => {
  const finishSale = beginCloudActivity('Cloud sale');
  const finishCatalog = beginCloudActivity('Catalog data');
  assert.equal(getCloudActivityState().active, 2);
  assert.deepEqual(getCloudActivityState().operations, ['Cloud sale', 'Catalog data']);
  finishSale();
  finishSale();
  assert.equal(getCloudActivityState().active, 1);
  finishCatalog();
  assert.deepEqual(getCloudActivityState(), { active: 0, operations: [], startedAt: null, lastError: null, lastSuccessAt: null, lastSuccessOperation: null });
});

test('cloud activity wrapper clears the indicator after success and failure', async () => {
  assert.equal(await withCloudActivity('No-op check', async () => false, result => result), false);
  assert.equal(getCloudActivityState().lastSuccessAt, null);
  await withCloudActivity('Stock adjustment', async () => ({ ok: false, error: 'server rejected stock change' }), result => result.ok);
  assert.equal(getCloudActivityState().lastError, 'server rejected stock change');
  assert.equal(await withCloudActivity('POS data', async () => 42), 42);
  const successfulState = getCloudActivityState();
  assert.equal(successfulState.active, 0);
  assert.equal(successfulState.lastError, null);
  assert.equal(typeof successfulState.lastSuccessAt, 'number');
  assert.equal(successfulState.lastSuccessOperation, 'POS data');
  await assert.rejects(
    withCloudActivity('POS data', async () => { throw new Error('network failure'); }),
    /network failure/,
  );
  const failedState = getCloudActivityState();
  assert.equal(failedState.active, 0);
  assert.equal(failedState.lastError, 'network failure');
  assert.equal(failedState.lastSuccessAt, successfulState.lastSuccessAt);
  assert.equal(failedState.lastSuccessOperation, successfulState.lastSuccessOperation);
});

test('cloud sync details explain local queue, confirmed transfers, issues and safe retry', () => {
  const layoutSource = readFileSync(new URL('../src/components/AppLayout.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(layoutSource.includes('aria-expanded={cloudDetailsOpen}'));
  assert.ok(layoutSource.includes('aria-controls="nexfix-cloud-sync-details"'));
  const cloudStatusSource = readFileSync(new URL('../src/lib/cloudSyncPresentation.ts', import.meta.url), 'utf8');
  assert.ok(cloudStatusSource.includes('Device queue has updates waiting for Cloud confirmation'));
  assert.ok(layoutSource.includes('Waiting on this PC'));
  assert.ok(layoutSource.includes('This is the full local queue on this PC, not only the currently selected Cloud shop.'));
  assert.ok(layoutSource.includes('sign in to its original account before retrying'));
  assert.ok(layoutSource.includes('The queue is kept and is never reassigned.'));
  assert.ok(layoutSource.includes('Last successful transfer'));
  assert.ok(layoutSource.includes('Latest issue:'));
  assert.ok(layoutSource.includes('The Internet indicator does not guarantee the cloud server is reachable.'));
  assert.ok(layoutSource.includes('onClick={() => { void runSyncNow(); }}'));
  assert.ok(layoutSource.includes("syncManagerState.status !== 'conflict'"));
  assert.ok(layoutSource.includes("connectivity === 'online'"));
});


test('customer sync and online bill-reversal RPC writes are tracked by the Cloud activity indicator', () => {
  const storeSource = readFileSync(new URL('../src/lib/store.tsx', import.meta.url), 'utf8');

  const saleStart = storeSource.indexOf('const completeSaleCloud =');
  const saleEnd = storeSource.indexOf('const refundSale =', saleStart);
  assert.ok(saleStart >= 0 && saleEnd > saleStart);
  const saleHandler = storeSource.slice(saleStart, saleEnd);
  assert.ok(saleHandler.includes("withCloudActivity('Customer data', () => ensureCloudCustomerForSale("));

  const reversalSections = [
    {
      start: 'const requestBillReverse =',
      end: 'const approveBillReverse =',
      operation: "withCloudActivity('Bill reversal request', () => requestSaleReversal(",
    },
    {
      start: 'const approveBillReverse =',
      end: 'const rejectBillReverse =',
      operation: "withCloudActivity('Bill reversal approval', () => approveSaleReversal(",
    },
    {
      start: 'const rejectBillReverse =',
      end: '/* ---------------- held sales ---------------- */',
      operation: "withCloudActivity('Bill reversal rejection', () => rejectSaleReversal(",
    },
  ];

  for (const section of reversalSections) {
    const start = storeSource.indexOf(section.start);
    const end = storeSource.indexOf(section.end, start);
    assert.ok(start >= 0 && end > start, section.start + ' handler should be present');
    const handler = storeSource.slice(start, end);
    assert.ok(handler.includes(section.operation), section.start + ' Cloud RPC must be tracked');
    assert.ok(handler.includes('result => result.ok'), section.start + ' must use the explicit server success result');
  }
});

test('cloud sale activity highlights only the atomic sale and trade-in writes', () => {
  const storeSource = readFileSync(new URL('../src/lib/store.tsx', import.meta.url), 'utf8');
  const start = storeSource.indexOf('const completeSaleCloud =');
  const end = storeSource.indexOf('const refundSale =', start);
  assert.ok(start >= 0 && end > start, 'cloud sale handler should be present');
  const saleHandler = storeSource.slice(start, end);

  assert.ok(saleHandler.includes("withCloudActivity('Cloud sale', () => completeSaleAtomic("));
  assert.ok(saleHandler.includes("withCloudActivity('Trade-in unit', () => registerTradeInAtomic("));
  assert.ok(!saleHandler.includes("withCloudActivity('Cloud sale', execute"));
  assert.ok(!saleHandler.includes('cloudSaleCommitted'));
  assert.ok(saleHandler.indexOf("withCloudActivity('Trade-in unit'") < saleHandler.indexOf("markCloudRecordSynced('sale'"), 'bill receipt must wait until the optional trade-in Cloud write succeeds');
});

test('first online Sale and GRN publish the verified Cloud scope before tracking the atomic write', () => {
  const storeSource = readFileSync(new URL('../src/lib/store.tsx', import.meta.url), 'utf8');
  const saleStart = storeSource.indexOf('const completeSaleCloud =');
  const saleEnd = storeSource.indexOf('const refundSale =', saleStart);
  const receiveStart = storeSource.indexOf('const receivePurchase =');
  const receiveEnd = storeSource.indexOf('const processGRN =', receiveStart);
  assert.ok(saleStart >= 0 && saleEnd > saleStart);
  assert.ok(receiveStart >= 0 && receiveEnd > receiveStart);
  const saleHandler = storeSource.slice(saleStart, saleEnd);
  const receiveHandler = storeSource.slice(receiveStart, receiveEnd);
  const saleScope = saleHandler.indexOf('if (cloudRecordScope) void setCloudActivityScope(cloudRecordScope);');
  const saleWrite = saleHandler.indexOf("withCloudActivity('Cloud sale', () => completeSaleAtomic(");
  const grnScope = receiveHandler.indexOf('if (cloudRecordScope) void setCloudActivityScope(cloudRecordScope);');
  const grnCatalogWrite = receiveHandler.indexOf('syncNormalizedCatalog(stateRef.current, shop.shopId)');
  const grnWrite = receiveHandler.indexOf("withCloudActivity('GRN receive', () => receivePurchaseAtomic(");
  assert.ok(saleScope >= 0 && saleScope < saleWrite, 'verified Sale scope must be published before its atomic Cloud write');
  assert.ok(grnScope >= 0 && grnScope < grnCatalogWrite, 'verified GRN scope must be published before catalog Cloud writes');
  assert.ok(grnScope < grnWrite, 'verified GRN scope must be published before its atomic Cloud write');
  assert.ok(storeSource.includes("import { setCloudActivityScope, withCloudActivity } from './cloudActivity';"));
});


test('legacy Sale and GRN replay receipts are saved only under a reverified current Cloud member', () => {
  const offlineSource = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');
  assert.ok(offlineSource.includes('async function reverifyLegacyReceiptScope('));
  assert.ok(offlineSource.includes('current.shopId !== expectedScope.shopId || current.userId !== expectedScope.userId'));

  const saleStart = offlineSource.indexOf("if(op.type==='sale_create')");
  const purchaseStart = offlineSource.indexOf("if(op.type==='purchase_receive')");
  const repairStart = offlineSource.indexOf("if(op.type==='repair_delivery')");
  assert.ok(saleStart >= 0 && purchaseStart > saleStart && repairStart > purchaseStart);
  const saleReplay = offlineSource.slice(saleStart, purchaseStart);
  const purchaseReplay = offlineSource.slice(purchaseStart, repairStart);

  const assertLegacyReceipt = (source: string, kind: 'sale' | 'purchase', id: 'saleId' | 'purchaseId', operation: string) => {
    const accepted = source.indexOf('if (!result.ok)');
    const reverified = source.indexOf('await reverifyLegacyReceiptScope(verifiedScope)');
    const receipt = source.indexOf(`acknowledgeCloudRecordQueue(`);
    assert.ok(accepted >= 0 && reverified > accepted, `${kind} receipt scope must be reverified only after positive server acknowledgement`);
    assert.ok(receipt > reverified, `${kind} acknowledgement must use the reverified uploader scope`);
    assert.ok(source.includes(`const receiptScope = parsed.cloudScope`));
    const missingReceiptScope = source.indexOf('if (!receiptScope) {');
    assert.ok(missingReceiptScope > reverified, `${kind} must handle failed post-write scope re-verification`);
    assert.ok(source.includes(`await markCloudRecordSyncRetry('${kind}', parsed.${id}, '${operation}', reason, verifiedScope);`),
      `${kind} must record RETRY against the pre-write verified uploader scope, not a newly active account`);
    assert.ok(source.includes(`await markCloudRecordSyncRetry('${kind}', parsed.${id}, '${operation}'`));
    assert.ok(!source.includes('idbAcknowledgeQueue([op.id])'), `${kind} must not delete a legacy row without saving its receipt`);
  };

  assertLegacyReceipt(saleReplay, 'sale', 'saleId', 'Offline sale sync');
  assertLegacyReceipt(purchaseReplay, 'purchase', 'purchaseId', 'Offline GRN sync');
});

test('queued Sale and GRN replay requires the original verified Cloud shop/user before any Cloud write', () => {
  const queued = { shopId: 'shop-original', userId: 'cloud-user-original' };
  const verified = { ...queued };
  const active = { ...queued };
  assert.equal(isCloudRecordReplayScopeValid(queued, verified, active), true);
  assert.equal(isCloudRecordReplayScopeValid(queued, { shopId: 'shop-other', userId: queued.userId }, active), false);
  assert.equal(isCloudRecordReplayScopeValid(queued, { shopId: queued.shopId, userId: 'cloud-user-other' }, active), false);
  assert.equal(isCloudRecordReplayScopeValid(queued, verified, { shopId: 'shop-other', userId: queued.userId }), false);
  assert.equal(isCloudRecordReplayScopeValid(queued, verified, { shopId: queued.shopId, userId: 'cloud-user-other' }), false);
  assert.equal(isCloudRecordReplayScopeValid(queued, null, active), false);
  assert.equal(isCloudRecordReplayScopeValid(undefined, verified, active), false);

  const offlineSource = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');
  const saleStart = offlineSource.indexOf("if(op.type==='sale_create')");
  const purchaseStart = offlineSource.indexOf("if(op.type==='purchase_receive')");
  const repairStart = offlineSource.indexOf("if(op.type==='repair_delivery')");
  assert.ok(saleStart >= 0 && purchaseStart > saleStart && repairStart > purchaseStart);
  const saleReplay = offlineSource.slice(saleStart, purchaseStart);
  const purchaseReplay = offlineSource.slice(purchaseStart, repairStart);
  const assertBefore = (source: string, guard: string, write: string) => {
    const guardIndex = source.indexOf(guard);
    const writeIndex = source.indexOf(write);
    assert.ok(guardIndex >= 0, `missing pre-write identity guard: ${guard}`);
    assert.ok(writeIndex >= 0, `missing Cloud write: ${write}`);
    assert.ok(guardIndex < writeIndex, `identity guard must run before Cloud write: ${write}`);
  };
  assertBefore(saleReplay, 'isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeCatalog)', 'syncCatalogOnce(state, shop.shopId)');
  assertBefore(saleReplay, 'isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeSale)', 'completeSaleAtomic({');
  assertBefore(saleReplay, 'isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeTradeIn)', 'registerTradeInAtomic({');
  assertBefore(purchaseReplay, 'isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeCatalog)', 'syncCatalogOnce(catalogState, shop.shopId)');
  assertBefore(purchaseReplay, 'isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeReceive)', 'receivePurchaseAtomic({');
});


test('cloud sync retrying state is distinct from active transfer and confirmed completion', () => {
  const common = {
    activeTransfers: 0,
    lastError: 'temporary network failure',
    lastSuccessAt: null,
    lastSuccessOperation: null,
    operations: [],
    pending: 2,
    connectivity: 'online' as const,
    hasCloudScope: true,
  };
  const retrying = deriveCloudSyncPresentation({ ...common, syncStatus: 'retrying' });
  assert.equal(retrying.phase, 'retrying');
  assert.equal(retrying.badgeLabel, 'Retrying');
  assert.match(retrying.statusLabel, /automatic retry is scheduled/i);

  const failed = deriveCloudSyncPresentation({ ...common, syncStatus: 'error' });
  assert.equal(failed.badgeLabel, 'Issue');

  const sending = deriveCloudSyncPresentation({ ...common, activeTransfers: 1, syncStatus: 'syncing' });
  assert.equal(sending.badgeLabel, 'Sending');
});

test('sync manager publishes retrying only while a retry timer is scheduled and clears it on manual retry', () => {
  const syncManagerSource = readFileSync(new URL('../src/lib/syncManager.ts', import.meta.url), 'utf8').replace(/\\r\\n/g, '\\n');
  assert.ok(syncManagerSource.includes("| 'retrying'"));
  assert.ok(syncManagerSource.includes("publish({ ...state, status: 'retrying' })"));
  assert.match(syncManagerSource, /if \(retryTimer !== null\) \{\s*clearTimeout\(retryTimer\);\s*retryTimer = null;/);
});

test('sync manager schedules bounded retries when queue flush leaves operations pending', () => {
  const syncManagerSource = readFileSync(new URL('../src/lib/syncManager.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const confirmed = "else if (result.synced && result.pending === 0)";
  const pending = "else if (result.pending > 0)";
  const pendingBranchEnd = syncManagerSource.indexOf("\n    } else {", syncManagerSource.indexOf(pending));
  const pendingBranch = syncManagerSource.slice(syncManagerSource.indexOf(pending), pendingBranchEnd);
  assert.ok(syncManagerSource.includes(confirmed), 'zero-pending successful flush must be confirmed');
  assert.ok(pendingBranch.includes("status: 'error'"), 'remaining queued work must not be marked synced');
  assert.ok(pendingBranch.includes('scheduleRetry();'), 'remaining queued work must schedule automatic retry');
  assert.ok(pendingBranch.indexOf("status: 'error'") < pendingBranch.indexOf('scheduleRetry();'));
});

test('cloud sync conflicts take precedence over pending labels and disable retry actions', () => {
  const layoutSource = readFileSync(new URL('../src/components/AppLayout.tsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

  assert.ok(layoutSource.includes("const showRetryCloudSync = syncManagerState.status !== 'conflict'\n    && (syncManagerState.pending > 0 || syncManagerState.status === 'error' || syncManagerState.status === 'retrying');"));
  const cloudStatusSource = readFileSync(new URL('../src/lib/cloudSyncPresentation.ts', import.meta.url), 'utf8');
  assert.ok(layoutSource.includes('const cloudSyncPresentation = deriveCloudSyncPresentation({'));
  const conflictBranch = "if (input.syncStatus === 'conflict')";
  const pendingBranch = 'if (input.pending > 0)';
  assert.ok(cloudStatusSource.includes(conflictBranch), 'conflict state must be handled explicitly');
  assert.ok(cloudStatusSource.indexOf(conflictBranch) < cloudStatusSource.indexOf(pendingBranch), 'conflict must take precedence over pending labels');
  assert.ok(cloudStatusSource.includes('Cloud sync conflict'), 'conflict title must be present');
});

test('offline sale sync parser accepts Online Transfer tender legs', () => {
  const offlineSource = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');
  assert.ok(offlineSource.includes("payment: 'cash'|'card'|'bank'|'online_transfer'|'mobile'|'credit'"));
  assert.ok(offlineSource.includes("method: 'cash'|'card'|'bank'|'online_transfer'|'mobile'|'credit'"));
});

test('legacy queued Sale and GRN without original Cloud identity are blocked before remote writes', () => {
  const offlineSource = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');
  const saleBlock = offlineSource.indexOf("if(op.type==='sale_create'){");
  const saleGuard = offlineSource.indexOf('if (!parsed.cloudScope?.shopId?.trim() || !parsed.cloudScope.userId?.trim())', saleBlock);
  const saleWrite = offlineSource.indexOf('const result = await completeSaleAtomic({', saleBlock);
  const grnBlock = offlineSource.indexOf("if(op.type==='purchase_receive'){");
  const grnGuard = offlineSource.indexOf('if (!parsed.cloudScope?.shopId?.trim() || !parsed.cloudScope.userId?.trim())', grnBlock);
  const grnWrite = offlineSource.indexOf('const result = await receivePurchaseAtomic({', grnBlock);

  assert.ok(saleGuard > saleBlock && saleGuard < saleWrite, 'Sale identity guard must run before the Cloud Sale RPC');
  assert.ok(grnGuard > grnBlock && grnGuard < grnWrite, 'GRN identity guard must run before the Cloud receive RPC');
  assert.ok(offlineSource.includes('blockedLegacyCloudRecord = true;'));
  assert.ok(offlineSource.includes('pending: remaining.length, synced: false, conflict: true'));
});

test('queueWrite materializes only explicitly offline-created sales, never historical confirmed receipts', () => {
  const offlineSource = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');
  const queueStart = offlineSource.indexOf('export async function queueWrite');
  const queueEnd = offlineSource.indexOf('export async function queueBranchStockAdjustment', queueStart);
  assert.ok(queueStart >= 0 && queueEnd > queueStart);
  const queueWriteSource = offlineSource.slice(queueStart, queueEnd);
  const loop = queueWriteSource.indexOf('for(const sale of state.sales)');
  const reconciliationCall = queueWriteSource.indexOf('getMissingOfflineSaleQueueIds(state,await idbListQueue())');
  const missingQueueGuard = queueWriteSource.indexOf('if(!missingSaleIds.has(sale.id)) continue;', loop);
  const helperSource = readFileSync(new URL('../src/lib/offlineQueueReconciliation.ts', import.meta.url), 'utf8');
  const offlineOnlyGuard = helperSource.indexOf("sale.timeSource === 'offline_device_unverified'");
  const payload = queueWriteSource.indexOf('const payload={', loop);
  const enqueue = queueWriteSource.indexOf("type:'sale_create'", loop);
  assert.ok(reconciliationCall >= 0 && loop >= 0 && missingQueueGuard > loop && offlineOnlyGuard >= 0
    && payload > missingQueueGuard && enqueue > payload,
    'only explicitly offline-created sales may become individual Cloud replay jobs');
  assert.ok(queueWriteSource.includes('cloudScope: recoveryHold === true ? undefined : getCloudActivityScope() || undefined'),
    'ordinary offline Sales retain their active Cloud identity, but restored Sales stay unscoped while the recovery hold is active');
});

test('GRN IMEI/Serial text round-trips one real line per tracked unit', () => {
  const units = [
    { imei: '860000000000001', serial: 'SERIAL-001' },
    { imei: '860000000000002', serial: 'SERIAL-002' },
  ];
  const text = serializeGrnUnitIdentifiers(units);
  assert.equal(text, '860000000000001,SERIAL-001\n860000000000002,SERIAL-002');
  assert.deepEqual(parseGrnUnitIdentifiers(text, { trackImei: true, trackSerial: true }), units);
  assert.equal(text.split(/\r?\n/).length, 2);
});

test('GRN tracked identifier text supports IMEI-only, Serial-only and empty lines', () => {
  assert.deepEqual(
    parseGrnUnitIdentifiers('860000000000003\n\n860000000000004', { trackImei: true, trackSerial: false }),
    [{ imei: '860000000000003' }, { imei: '860000000000004' }],
  );
  assert.deepEqual(
    parseGrnUnitIdentifiers('SERIAL-A, REV 2\r\nSERIAL-B', { trackImei: false, trackSerial: true }),
    [{ serial: 'SERIAL-A, REV 2' }, { serial: 'SERIAL-B' }],
  );
});

test('GRN edit and validation-reopen paths all use real-line serialization', () => {
  const grnSource = readFileSync(new URL('../src/pages/GRN.tsx', import.meta.url), 'utf8');
  assert.equal((grnSource.match(/serializeGrnUnitIdentifiers\(i\.unitIdentifiers\)/g) || []).length, 3);
  assert.match(grnSource, /parseGrnUnitIdentifiers\(r\.unitText/);
});

test('GRN working draft keys are isolated by Cloud shop and actual POS branch', () => {
  const shopA = buildGrnWorkingDraftScope('cloud-shop-a', 'Shop A', 'branch-a');
  const shopB = buildGrnWorkingDraftScope('cloud-shop-b', 'Shop A', 'branch-a');
  const branchB = buildGrnWorkingDraftScope('cloud-shop-a', 'Shop A', 'branch-b');
  assert.notEqual(shopA.key, shopB.key);
  assert.notEqual(shopA.key, branchB.key);
  assert.equal(shopA.shopKey, 'cloud:cloud-shop-a');

  const localOne = buildGrnWorkingDraftScope('', '  Main   Shop  ', 'local-main');
  const localTwo = buildGrnWorkingDraftScope('', 'main shop', 'local-main');
  assert.equal(localOne.key, localTwo.key);
  assert.notEqual(localOne.key, buildGrnWorkingDraftScope('', 'Main Shop', 'branch-b').key);
});

test('GRN recovery accepts complete partial-entry drafts but rejects malformed records', () => {
  const draft = {
    version: 1 as const,
    id: 'draft-1',
    editingId: null,
    supplierId: 'supplier-1',
    invoiceNo: 'INV-PARTIAL',
    notes: 'Work not yet received',
    rows: [{
      productId: 'product-1',
      qty: 2,
      cost: 120,
      sellingPrice: 150,
      updateSellingPrice: false,
      unitText: 'IMEI-ONE\\n',
    }],
    savedAt: '2026-12-18T10:00:00.000Z',
    shopKey: 'cloud:shop-a',
    branchId: 'branch-a',
  };
  assert.equal(isValidGrnWorkingDraft(draft), true);
  assert.equal(isValidGrnWorkingDraft({ ...draft, version: 2 }), false);
  assert.equal(isValidGrnWorkingDraft({ ...draft, rows: [{ ...draft.rows[0], qty: Number.NaN }] }), false);
  assert.equal(isValidGrnWorkingDraft({ ...draft, savedAt: 'not-a-date' }), false);
});

test('GRN UI keeps unfinished forms local, scoped and unprocessed until explicit confirmation', () => {
  const source = readFileSync(new URL('../src/pages/GRN.tsx', import.meta.url), 'utf8');
  assert.match(source, /getPOSBranchId\(cloudShopId, settingsRef\.current\.branchId\)/);
  assert.match(source, /idbGetMetaValue<unknown>\(scope\.key\)/);
  assert.match(source, /setTimeout\(\(\) => \{/);
  assert.match(source, /Save & Close/);
  assert.match(source, /Stock has not been changed/);
  assert.match(source, /idbDeleteMetaValue\(workingDraftScope\.key\)/);
  assert.ok(source.includes('if (allowRecoveredResume && !flushInFlightAllowRecoveredResume) {') && source.includes('return activeFlush.then(() => flushSyncQueue(true));'));
});


test('unbound local POS sale stays on this PC and bypasses Cloud shop binding', () => {
  const storeSource = readFileSync(new URL('../src/lib/store.tsx', import.meta.url), 'utf8');
  const start = storeSource.indexOf('const completeSaleCloud =');
  const end = storeSource.indexOf('const refundSale =', start);
  assert.ok(start >= 0 && end > start, 'cloud sale handler should be present');
  const saleHandler = storeSource.slice(start, end);

  const localOnlyStart = saleHandler.indexOf('if (!getCloudShopId())');
  const offlineFallbackStart = saleHandler.indexOf("if (typeof navigator !== 'undefined' && !navigator.onLine)", localOnlyStart);
  const cloudResolution = saleHandler.indexOf("const shop = await ensureCloudShop('Nexfix Shop')");
  assert.ok(localOnlyStart >= 0, 'missing original shop binding must be handled explicitly');
  assert.ok(offlineFallbackStart > localOnlyStart, 'unbound local-only handling must run before the ordinary offline fallback');
  assert.ok(cloudResolution > offlineFallbackStart, 'Cloud shop resolution must happen only after the unbound local-only branch');

  const localOnlyBranch = saleHandler.slice(localOnlyStart, offlineFallbackStart);
  assert.ok(localOnlyBranch.includes("assertOpenSessionForBranch('local-main')"), 'local-only sale must validate the local cashier session');
  assert.ok(localOnlyBranch.includes('const localSale = completeSale(input)'), 'local-only sale must use the local sale transaction');
  assert.ok(localOnlyBranch.includes('return localSale'), 'successful local-only sale must return without entering Cloud checkout');
  assert.ok(localOnlyBranch.includes('POS Cloud shop sync remains blocked'), 'the local-only result must explain that multi-PC Cloud sync remains blocked');
  assert.ok(!localOnlyBranch.includes('ensureCloudShop('), 'unbound local-only sale must not attempt automatic Cloud-shop binding');
  assert.ok(!localOnlyBranch.includes('completeSaleAtomic('), 'unbound local-only sale must not send an atomic Cloud sale');
});


test('completed-sale WhatsApp actions use the full row and wrap without clipping', () => {
  const receiptSource = readFileSync(new URL('../src/components/ReceiptModal.tsx', import.meta.url), 'utf8');
  assert.ok(receiptSource.includes('sm:col-span-2 min-w-0 justify-center gap-2 whitespace-normal'));
  assert.ok(receiptSource.includes('<span className="min-w-0 break-words text-center">{sharePreparing?'));
  assert.ok(receiptSource.includes('<span className="min-w-0 break-words text-center">WhatsApp text receipt</span>'));
});

test('report screens provide history-aware Back navigation with a Reports fallback', () => {
  const backSource = readFileSync(new URL('../src/components/PageBackButton.tsx', import.meta.url), 'utf8');
  assert.ok(backSource.includes('window.history.state?.idx'));
  assert.ok(backSource.includes('navigate(-1)'));
  assert.ok(backSource.includes("fallbackTo = '/reports'"));
  assert.ok(backSource.includes('navigate(fallbackTo, { replace: true })'));

  const grnReportSource = readFileSync(new URL('../src/pages/GRNReport.tsx', import.meta.url), 'utf8');
  assert.ok(grnReportSource.includes('PageBackButton fallbackTo="/grn"'));
  const cashierBalancesSource = readFileSync(new URL('../src/pages/CashierBalances.tsx', import.meta.url), 'utf8');
  assert.ok(cashierBalancesSource.includes('PageBackButton fallbackTo="/pos"'));

  const reportScreens = [
    '../src/pages/Reports.tsx',
    '../src/pages/ReportView.tsx',
    '../src/pages/GRNReport.tsx',
    '../src/pages/PurchaseReturnReport.tsx',
    '../src/pages/SalesmanCommission.tsx',
    '../src/pages/LowStockSuggestions.tsx',
    '../src/pages/DayCloseReport.tsx',
    '../src/pages/CashierBalances.tsx',
    '../src/pages/SalesHistory.tsx',
    '../src/pages/Exchanges.tsx',
    '../src/pages/Expenses.tsx',
    '../src/pages/Inventory.tsx',
    '../src/pages/Units.tsx',
    '../src/pages/SupplierPayments.tsx',
    '../src/pages/CreditStatements.tsx',
    '../src/pages/AuditLog.tsx',
  ];
  for (const path of reportScreens) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8');
    assert.ok(source.includes('PageBackButton'), `${path} should expose a Back button`);
  }
});

test('legacy full-shop snapshot scheduling is restricted to Admin local sessions', () => {
  assert.equal(canScheduleCloudSnapshot('admin'), true);
  assert.equal(canScheduleCloudSnapshot('manager'), false);
  assert.equal(canScheduleCloudSnapshot('cashier'), false);
  assert.equal(canScheduleCloudSnapshot(undefined), false);
  assert.equal(canScheduleCloudSnapshot(null), false);
});


test('offline local persistence materializes normalized sales without creating a legacy full-state snapshot marker', () => {
  const storeSource = readFileSync(new URL('../src/lib/store.tsx', import.meta.url), 'utf8');
  const offlineSource = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');
  const bridgeSource = readFileSync(new URL('../src/lib/cloudSyncBridge.ts', import.meta.url), 'utf8');
  assert.match(storeSource, /queueWrite\('state_write_offline',\s*\{\s*enqueueSnapshot:\s*false\s*\}\)/);
  assert.match(offlineSource, /options:\s*\{\s*enqueueSnapshot\?:\s*boolean;\s*materializeOfflineSales\?:\s*boolean\s*\}/);
  assert.match(offlineSource, /if\(options\.enqueueSnapshot !== false\)/);
  assert.match(bridgeSource, /shop\.role !== 'admin'/);
  assert.match(bridgeSource, /await queueWrite\(note\)/);
});


test('offline snapshot replay is gated by the verified Cloud Admin role and clears obsolete state markers for other roles', () => {
  const offlineSource = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');
  assert.match(offlineSource, /const snapshotShop=await ensureCloudShop\('Nexfix Shop'\)/);
  assert.match(offlineSource, /if\(snapshotShop\.role !== 'admin'\)/);
  assert.match(offlineSource, /snapshotOps\.filter\(op=>op\.type==='state_write'\)/);
  assert.match(offlineSource, /await idbAcknowledgeQueue\(obsoleteStateMarkers\.map\(op=>op\.id\)\)/);
  assert.match(offlineSource, /const shop=snapshotShop/);
});


test('Safe Exit blocks Cloud catalog and queue work while recovered operations require Admin review', () => {
  const bridgeSource = readFileSync(new URL('../src/lib/cloudSyncBridge.ts', import.meta.url), 'utf8');
  const catalogSource = readFileSync(new URL('../src/lib/cloudSync.ts', import.meta.url), 'utf8');
  const exitStart = bridgeSource.indexOf('export async function flushCloudSyncForExit');
  const exitHold = bridgeSource.indexOf("if (await idbGetMetaValue('recovery_queue_hold') === true)", exitStart);
  const exitShop = bridgeSource.indexOf("const shop = await ensureCloudShop('Nexfix Shop')", exitStart);
  assert.ok(exitStart >= 0 && exitHold > exitStart && exitShop > exitHold,
    'Safe Exit must stop before any Cloud write while the recovered queue is held');
  assert.ok(catalogSource.includes("if (await idbGetMetaValue('recovery_queue_hold') === true && !options.allowDuringRecovery)"),
    'direct normalized catalog sync must also honor the recovery hold');
  const offlineSource = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');
  assert.ok(offlineSource.includes('flushSyncQueue(allowRecoveredResume = false)'),
    'queue replay must require an explicit recovery-resume argument while the hold is active');
  assert.ok(offlineSource.includes('syncNormalizedCatalog(catalogState, shopId, { allowDuringRecovery: allowRecoveredResume })'),
    'only the explicit recovered queue replay may upload the final catalog snapshot');
});


test('manual backup reconciles offline sales before capturing the atomic recovery snapshot', () => {
  const storeSource = readFileSync(new URL('../src/lib/store.tsx', import.meta.url), 'utf8');
  const backupStart = storeSource.indexOf('const runManualBackup');
  const reconcile = storeSource.indexOf("queueWrite('manual_backup_reconcile', { enqueueSnapshot: false })", backupStart);
  const capture = storeSource.indexOf("idbSaveRecoverySnapshot(snapshot, 'strict')", backupStart);
  assert.ok(backupStart >= 0 && reconcile > backupStart && capture > reconcile,
    'manual backup must materialize missing offline sale jobs before capturing state + queue');
  assert.ok(storeSource.includes('stateRef.current !== snapshot'),
    'manual backup must reject a stale in-memory state snapshot');
});

test('restore pauses Cloud sync and locks POS input before replacing local data', () => {
  const settingsSource = readFileSync(new URL('../src/pages/Settings.tsx', import.meta.url), 'utf8');
  const hold = settingsSource.indexOf("idbPutMetaValue('recovery_queue_hold', true)");
  const apply = settingsSource.indexOf('await applyBackupRestore(state, restoreInput)');
  assert.ok(hold >= 0 && apply > hold,
    'Cloud sync must be held before restore checkpoint and state replacement');
  assert.ok(settingsSource.includes('if (root) root.inert = true'),
    'POS input must be locked during restore to prevent concurrent edits');
});


test('recovered queue review exposes only operation type and ID and quarantines tracked-unit deletion', () => {
  const settingsSource = readFileSync(new URL('../src/pages/Settings.tsx', import.meta.url), 'utf8');
  const offlineSource = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');
  assert.ok(settingsSource.includes('Read-only operation summary (type and ID only; payloads are hidden)'));
  assert.ok(settingsSource.includes('idbAcknowledgeQueue([op.id])'),
    'tracked-unit deletion can only be removed through the explicit Admin manual-reconciliation action');
  assert.ok(settingsSource.includes("op.type === 'inventory_unit_delete'"));
  const resumeStart = settingsSource.indexOf('const resumeRecoveredQueue');
  const quarantineCheck = settingsSource.indexOf("queue.filter(op => op.type === 'inventory_unit_delete')", resumeStart);
  const explicitFlush = settingsSource.indexOf('flushOfflineQueue(true)', resumeStart);
  assert.ok(resumeStart >= 0 && quarantineCheck > resumeStart && explicitFlush > quarantineCheck,
    'Admin replay must stop for tracked-unit deletions before starting the one-shot queue flush');
  assert.ok(offlineSource.includes('blockedUnsafeInventoryDelete'),
    'queue replay must stop before the non-atomic tracked-unit deletion RPC sequence');
});


test('manual Recovery Key stays scoped to the local Shop Backup ID when Cloud mapping is unavailable', () => {
  const settingsSource = readFileSync(new URL('../src/pages/Settings.tsx', import.meta.url), 'utf8');
  assert.ok(settingsSource.includes('const localShopId = getLocalShopId();'),
    'manual backup must retain its local Shop Backup ID as the Recovery Key scope');
  assert.ok(settingsSource.includes('setRecoveryScope(localShopId);'),
    'Cloud-to-Drive lookup failure must fall back to the local manual-backup scope');
  assert.ok(settingsSource.includes('disabled={!recoveryScope || !hasRecoveryKey(recoveryScope)}'),
    'RECOVERY_KEY.txt export must not require Cloud-to-Drive mapping readiness');
});


test('verified Drive recovery reuses only an identical existing Cloud snapshot after an interrupted first write', () => {
  const evidence = makeCloudShopBindingRecoveryEvidence();
  const accepted = evaluateVerifiedDriveSnapshotReuse({
    cloudRevision: evidence.cloudRevision,
    cloudState: evidence.cloudState,
    driveState: evidence.localState,
    localState: evidence.localState,
  });
  assert.deepEqual(accepted, { ok: true, revision: 7 });

  const differentCloud = structuredClone(evidence.cloudState) as { products: Array<{ id: string; stock: number }> };
  differentCloud.products[0].stock = 6;
  const conflict = evaluateVerifiedDriveSnapshotReuse({
    cloudRevision: 7,
    cloudState: differentCloud,
    driveState: evidence.localState,
    localState: evidence.localState,
  });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) assert.match(conflict.error, /different Cloud snapshot/);

  const differentLocal = structuredClone(evidence.localState) as { products: Array<{ id: string; stock: number }> };
  differentLocal.products[0].stock = 4;
  const localMismatch = evaluateVerifiedDriveSnapshotReuse({
    cloudRevision: 7,
    cloudState: evidence.cloudState,
    driveState: evidence.localState,
    localState: differentLocal,
  });
  assert.equal(localMismatch.ok, false);
  if (!localMismatch.ok) assert.match(localMismatch.error, /local POS data no longer matches/);

  const invalidRevision = evaluateVerifiedDriveSnapshotReuse({
    cloudRevision: 0,
    cloudState: evidence.cloudState,
    driveState: evidence.localState,
    localState: evidence.localState,
  });
  assert.equal(invalidRevision.ok, false);
  if (!invalidRevision.ok) assert.match(invalidRevision.error, /valid recovery revision/);
});
 
test('recovery queue hold blocks background replay until explicit Admin resume', () => {
  const offlineSource = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');
  const flushStart = offlineSource.indexOf('export function flushSyncQueue(allowRecoveredResume = false)');
  const queueRead = offlineSource.indexOf('const ops=await idbListQueue();', flushStart);
  const holdRead = offlineSource.indexOf("const recoveredQueueHold = await idbGetMetaValue('recovery_queue_hold');", queueRead);
  const holdGuard = offlineSource.indexOf('if (recoveredQueueHold === true && !allowRecoveredResume && ops.length > 0)', holdRead);
  const preflight = offlineSource.indexOf('const preflightIssue', holdGuard);
  const replay = offlineSource.indexOf('for(const op of ops)', preflight);
  const holdReturn = offlineSource.indexOf('return { flushed: 0, pending: ops.length, synced: false, conflict: true };', holdGuard);
  assert.ok(flushStart >= 0 && queueRead > flushStart && holdRead > queueRead && holdGuard > holdRead,
    'queue replay must read the durable recovery hold before processing operations');
  assert.ok(holdReturn > holdGuard && holdReturn < preflight && preflight < replay,
    'a held recovered queue must return without preflight or replay until explicit Admin resume');
});


test('recovered offline Sales check Cloud for the original bill number before Admin approval is saved', () => {
  const settingsSource = readFileSync(new URL('../src/pages/Settings.tsx', import.meta.url), 'utf8');
  const start = settingsSource.indexOf('const verifyRecoveredSaleHasNoCloudDuplicate = async');
  const end = settingsSource.indexOf('const approveRecoveredQueueOperation = async', start);
  const guard = settingsSource.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(guard.includes(".eq('shop_id', shopId).eq('branch_id', originalBranch.id).eq('client_bill_no', clientBillNo)"));
  assert.ok(guard.includes(".eq('shop_id', shopId).eq('bill_no', clientBillNo)"));
  assert.ok(guard.includes('if (offlineBillMatches.error || cloudBillMatches.error)'));
  assert.ok(guard.includes('row.id !== saleId'));
  assert.ok(guard.includes('Possible duplicate detected'));
  assert.ok(guard.includes('localState.sales.filter(sale => sale.id !== saleId'));
  assert.ok(guard.includes("if (other.type !== 'sale_create' || other.id === operation.id) return false;"));
  assert.ok(guard.includes('Possible local duplicate detected'));
  assert.ok(guard.includes('Possible queued duplicate detected'));
  assert.ok(guard.includes("resolveCloudBranchId(shopId, originalBranchId)"));
  assert.ok(guard.includes(".eq('shop_id', shopId).eq('branch_id', originalBranch.id)"));
  assert.ok(guard.includes(".eq('shop_id', shopId).eq('bill_no', clientBillNo)"));
  assert.ok(guard.includes("sameOriginalBranch(sale.branchId || localState.settings.branchId || 'local-main')"));
  assert.ok(guard.includes('sameOriginalBranch(queuedBranchId)'));
  const firstCheck = settingsSource.indexOf('await verifyRecoveredSaleHasNoCloudDuplicate(operation, context.shopId)');
  const secondCheck = settingsSource.indexOf('await verifyRecoveredSaleHasNoCloudDuplicate(latestOperation, latestContext.shopId)');
  const approvalSave = settingsSource.indexOf('idbUpdateQueuePayload(operation.id');
  assert.ok(firstCheck > end && firstCheck < settingsSource.indexOf('confirmSensitiveAdmin', firstCheck));
  assert.ok(secondCheck > firstCheck && secondCheck < approvalSave,
    'Cloud duplicate status must be rechecked immediately before the compare-and-set queue update');
  const resumeStart = settingsSource.indexOf('const resumeRecoveredQueue = async');
  const resumeEnd = settingsSource.indexOf('const markRecoveredDeleteResolved = async', resumeStart);
  const resume = settingsSource.slice(resumeStart, resumeEnd);
  assert.ok(resume.includes('verifyRecoveredSaleHasNoCloudDuplicate(operation, scope.shopId, true)'));
  const inert = resume.indexOf('if (root) root.inert = true;');
  const finalDuplicateCheck = resume.lastIndexOf('verifyRecoveredSaleHasNoCloudDuplicate(operation, scope.shopId, true)');
  const flush = resume.indexOf('flushOfflineQueue(true)');
  assert.ok(inert >= 0 && finalDuplicateCheck > inert && finalDuplicateCheck < flush,
    'POS input must be frozen during the final Cloud duplicate check before queue replay');
});


test('an explicit recovered queue resume waits for an in-flight normal flush and retries with Admin approval', () => {
  const source = readFileSync(new URL('../src/lib/offline.ts', import.meta.url), 'utf8');
  assert.ok(source.includes('let flushInFlightAllowRecoveredResume = false;'));
  assert.match(source, /if \(allowRecoveredResume && !flushInFlightAllowRecoveredResume\) \{\\s*return activeFlush\.then\(\(\) => flushSyncQueue\(true\)\);/);
  assert.ok(source.includes('flushInFlightAllowRecoveredResume = allowRecoveredResume;'));
  assert.ok(source.includes('flushInFlightAllowRecoveredResume=false;'));
});
