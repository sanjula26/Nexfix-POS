import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { POSState } from '../src/lib/types.ts';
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
