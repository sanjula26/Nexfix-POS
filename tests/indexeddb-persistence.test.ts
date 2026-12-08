import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { POSState } from '../src/lib/types.ts';
import { reconcilePurchaseReceiveDurably } from '../src/lib/purchaseReconciliation.ts';
import {
  idbAcknowledgeQueue,
  idbClearQueue,
  idbClearRestoreCheckpoint,
  idbEnqueue,
  idbListQueue,
  idbLoadRestoreCheckpoint,
  idbLoadState,
  idbSaveRestoreCheckpoint,
  idbSaveState,
} from '../src/lib/db.ts';

before(async () => {
  assert.ok(typeof indexedDB !== 'undefined', 'Node test runtime must provide IndexedDB');
  await idbClearQueue();
  await idbClearRestoreCheckpoint();
});

after(async () => {
  await idbClearQueue();
  await idbClearRestoreCheckpoint();
});

test('IndexedDB queue commits operations and returns them in timestamp order', async () => {
  assert.equal(await idbEnqueue({
    type: 'state_write',
    id: 'test-state-later',
    ts: '2026-11-12T10:00:02.000Z',
  }), true);
  assert.equal(await idbEnqueue({
    type: 'sale_create',
    id: 'test-sale-earlier',
    ts: '2026-11-12T10:00:01.000Z',
    payload: JSON.stringify({ saleId: 'sale-test-1' }),
  }), true);

  const queued = await idbListQueue();
  assert.deepEqual(
    queued.filter((item) => item.id.startsWith('test-')).map((item) => item.id),
    ['test-sale-earlier', 'test-state-later'],
  );
});

test('IndexedDB acknowledgement removes only acknowledged operations', async () => {
  assert.equal(await idbEnqueue({
    type: 'state_write',
    id: 'test-ack-one',
    ts: '2026-11-12T10:01:00.000Z',
  }), true);
  assert.equal(await idbEnqueue({
    type: 'state_write',
    id: 'test-keep-two',
    ts: '2026-11-12T10:01:01.000Z',
  }), true);

  await idbAcknowledgeQueue(['test-ack-one']);

  const remainingIds = (await idbListQueue()).map((item) => item.id);
  assert.equal(remainingIds.includes('test-ack-one'), false);
  assert.equal(remainingIds.includes('test-keep-two'), true);
});

test('restore checkpoint can recover the previous IndexedDB state after a failed replacement', async () => {
  const original = { counters: { bill: 10 } } as unknown as POSState;
  assert.equal(await idbSaveState(original), true);
  assert.equal(await idbSaveRestoreCheckpoint(original), true);

  const changed = {
    ...original,
    counters: { ...original.counters, bill: original.counters.bill + 1 },
  };
  assert.equal(await idbSaveState(changed), true);
  assert.equal((await idbLoadState())?.counters.bill, changed.counters.bill);

  const checkpoint = await idbLoadRestoreCheckpoint();
  assert.ok(checkpoint);
  assert.equal(checkpoint.counters.bill, original.counters.bill);
  assert.equal(await idbSaveState(checkpoint), true);
  assert.equal((await idbLoadState())?.counters.bill, original.counters.bill);
  assert.equal(await idbClearRestoreCheckpoint(), true);
  assert.equal(await idbLoadRestoreCheckpoint(), null);
});

test('committed queue entries survive a fresh IndexedDB module connection', async () => {
  const operationId = 'test-reopen-queue-operation';
  assert.equal(await idbEnqueue({
    type: 'state_write',
    id: operationId,
    ts: '2026-11-12T10:02:00.000Z',
  }), true);

  const reopenedDb = await import(`../src/lib/db.ts?reopen=${Date.now()}`);
  const reopenedQueue = await reopenedDb.idbListQueue();
  assert.ok(reopenedQueue.some((item) => item.id === operationId));

  await reopenedDb.idbAcknowledgeQueue([operationId]);
  assert.equal((await idbListQueue()).some((item) => item.id === operationId), false);
});

test('IndexedDB queue read failures are surfaced instead of treated as an empty queue', async () => {
  const reopenedDb = await import(`../src/lib/db.ts?queue-read-failure=${Date.now()}`);
  const originalTransaction = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase['transaction']>) {
    if (args[0] === 'sync_queue') throw new DOMException('Injected queue read failure', 'InvalidStateError');
    return originalTransaction.apply(this, args);
  } as IDBDatabase['transaction'];

  try {
    await assert.rejects(reopenedDb.idbListQueue(), /Injected queue read failure/);
  } finally {
    IDBDatabase.prototype.transaction = originalTransaction;
  }
});


test('GRN recovery queue preserves the original timestamp and tracked-unit IDs after reconnect', async () => {
  const operationId = 'test-grn-recovery-metadata';
  const payload = {
    purchaseId: 'purchase-grn-recovery',
    input: {
      deviceId: 'device-test',
      purchase: { id: 'purchase-grn-recovery', poNo: 'GRN-RECOVERY-1', status: 'pending' },
      receivedAt: '2026-12-08T01:00:00.000Z',
      unitIdsByProduct: { 'tracked-phone': ['unit-stable-1', 'unit-stable-2'] },
    },
  };
  assert.equal(await idbEnqueue({
    type: 'purchase_receive',
    id: operationId,
    payload: JSON.stringify(payload),
  }), true);

  const reopenedDb = await import(`../src/lib/db.ts?grn-recovery-metadata=${Date.now()}`);
  const queued = (await reopenedDb.idbListQueue()).find((item) => item.id === operationId);
  assert.ok(queued);
  assert.deepEqual(JSON.parse(queued.payload), payload);

  await reopenedDb.idbAcknowledgeQueue([operationId]);
  assert.equal((await idbListQueue()).some((item) => item.id === operationId), false);
});

test('GRN recovery marker survives a failed IndexedDB state save and can be reconciled later', async () => {
  const operationId = 'test-grn-recovery-after-save-failure';
  const payload = {
    purchaseId: 'purchase-grn-save-failure',
    input: {
      deviceId: 'device-test',
      purchase: { id: 'purchase-grn-save-failure', poNo: 'GRN-RECOVERY-2', status: 'pending' },
      receivedAt: '2026-12-08T01:05:00.000Z',
      unitIdsByProduct: { 'tracked-phone': ['unit-stable-failure-1'] },
    },
  };
  assert.equal(await idbEnqueue({
    type: 'purchase_receive',
    id: operationId,
    payload: JSON.stringify(payload),
  }), true);

  const receivedState = {
    counters: { grn: 2 },
    purchases: [{ id: 'purchase-grn-save-failure', poNo: 'GRN-RECOVERY-2', status: 'received' }],
  } as unknown as POSState;
  const originalTransaction = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase['transaction']>) {
    const names = typeof args[0] === 'string' ? [args[0]] : Array.from(args[0] as DOMStringList);
    if (names.includes('app_state') && args[1] === 'readwrite') {
      throw new DOMException('Injected GRN state save failure', 'QuotaExceededError');
    }
    return originalTransaction.apply(this, args);
  } as IDBDatabase['transaction'];

  try {
    assert.equal(await idbSaveState(receivedState), false);
  } finally {
    IDBDatabase.prototype.transaction = originalTransaction;
  }

  assert.ok((await idbListQueue()).some((item) => item.id === operationId));
  assert.equal(await idbSaveState(receivedState), true);
  assert.equal((await idbLoadState())?.purchases[0]?.status, 'received');
  await idbAcknowledgeQueue([operationId]);
  assert.equal((await idbListQueue()).some((item) => item.id === operationId), false);
});


test('GRN durable reconciliation survives a real IndexedDB save failure and fresh module reconnect', async () => {
  const purchaseId = 'purchase-grn-indexeddb-recovery';
  const operationId = `purchase-receive:${purchaseId}`;
  const initial = {
    products: [{
      id: 'tracked-phone', name: 'Phone', sku: 'PHONE-RECOVERY', barcode: 'PHONE-RECOVERY',
      category: 'Phones', brand: 'Test', cost: 10, price: 20, stock: 1,
      reorderLevel: 0, trackImei: true, active: true, createdAt: '2026-01-01T00:00:00.000Z',
    }],
    purchases: [{
      id: purchaseId, poNo: 'GRN-INDEXEDDB-RECOVERY', status: 'pending',
      supplierId: 'supplier-1', supplierName: 'Supplier',
      items: [{
        productId: 'tracked-phone', name: 'Phone', qty: 2, cost: 15,
        unitIdentifiers: [{ imei: 'IMEI-IDB-A' }, { imei: 'IMEI-IDB-B' }],
      }],
      total: 30,
    }],
    units: [],
  } as unknown as POSState;
  const receivedAt = '2026-12-08T02:00:00.000Z';
  const unitIdsByProduct = { 'tracked-phone': ['unit-idb-a', 'unit-idb-b'] };
  assert.equal(await idbSaveState(initial), true);
  assert.equal(await idbEnqueue({
    type: 'purchase_receive',
    id: operationId,
    payload: JSON.stringify({
      purchaseId,
      input: { deviceId: 'device-test', purchase: initial.purchases[0], receivedAt, unitIdsByProduct },
    }),
  }), true);

  const originalTransaction = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase['transaction']>) {
    const names = typeof args[0] === 'string' ? [args[0]] : Array.from(args[0] as DOMStringList);
    if (names.includes('app_state') && args[1] === 'readwrite') {
      throw new DOMException('Injected durable GRN save failure', 'QuotaExceededError');
    }
    return originalTransaction.apply(this, args);
  } as IDBDatabase['transaction'];

  let failed;
  try {
    failed = await reconcilePurchaseReceiveDurably({
      loadState: idbLoadState,
      saveState: idbSaveState,
      purchaseId,
      branchId: 'branch-test',
      processorName: 'Admin',
      receivedAt,
      unitIdsByProduct,
    });
  } finally {
    IDBDatabase.prototype.transaction = originalTransaction;
  }

  assert.equal(failed.ok, false);
  assert.match(failed.error || '', /not durable yet/);
  assert.equal((await idbLoadState())?.purchases[0]?.status, 'pending');
  assert.equal((await idbLoadState())?.products[0]?.stock, 1);
  assert.ok((await idbListQueue()).some((item) => item.id === operationId));

  // A fresh DB module connection represents the app reopening against the same durable database.
  const reopenedDb = await import(`../src/lib/db.ts?grn-indexeddb-recovery=${Date.now()}`);
  const recovered = await reconcilePurchaseReceiveDurably({
    loadState: reopenedDb.idbLoadState,
    saveState: reopenedDb.idbSaveState,
    purchaseId,
    branchId: 'branch-test',
    processorName: 'Admin',
    receivedAt,
    unitIdsByProduct,
  });

  assert.equal(recovered.ok, true);
  assert.equal(recovered.state?.purchases[0]?.status, 'received');
  assert.equal(recovered.state?.products[0]?.stock, 3);
  assert.deepEqual(recovered.state?.units.map((unit) => unit.id).sort(), ['unit-idb-a', 'unit-idb-b']);

  const duplicateReplay = await reconcilePurchaseReceiveDurably({
    loadState: reopenedDb.idbLoadState,
    saveState: reopenedDb.idbSaveState,
    purchaseId,
    branchId: 'branch-test',
    processorName: 'Admin',
    receivedAt,
    unitIdsByProduct,
  });
  assert.equal(duplicateReplay.ok, true);
  assert.equal(duplicateReplay.alreadyReceived, true);
  assert.equal(duplicateReplay.state?.products[0]?.stock, 3);
  assert.deepEqual(duplicateReplay.state?.units.map((unit) => unit.id).sort(), ['unit-idb-a', 'unit-idb-b']);

  await reopenedDb.idbAcknowledgeQueue([operationId]);
  assert.equal((await reopenedDb.idbListQueue()).some((item) => item.id === operationId), false);
});
