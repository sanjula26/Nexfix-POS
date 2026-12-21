import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { POSState } from '../src/lib/types.ts';
import type { QueueOp } from '../src/lib/db.ts';
import { prepareRestore, rollbackRestore } from '../src/lib/restoreCheckpoint.ts';
import { getCloudActivityState, setCloudActivityScope, withCloudActivity } from '../src/lib/cloudActivity.ts';
import {
  idbAcknowledgeQueue,
  idbClearQueue,
  idbClearRestoreCheckpoint,
  idbEnqueue,
  idbDeleteMetaValue,
  idbGetMetaValue,
  idbGetMeta,
  idbSetMetaStrict,
  idbPutMetaValue,
  idbGetCloudSyncMeta,
  idbSetCloudSyncMeta,
  idbGetCloudRecordSyncStatuses,
  idbMarkCloudRecordSynced,
  idbMarkCloudRecordSyncRetry,
  idbAcknowledgeCloudRecordQueue,
  idbListQueue,
  idbReadRecoverySnapshot,
  idbSaveStateAndQueue,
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

test('IndexedDB persists local GRN working drafts across module reload and deletes only the selected key', async () => {
  const key = 'test_grn_working_draft_recovery_v1';
  const draft = {
    version: 1,
    id: 'draft-recovery-1',
    editingId: null,
    supplierId: 'supplier-1',
    invoiceNo: 'INV-PARTIAL',
    notes: 'Stopped before finishing',
    rows: [{ productId: 'product-1', qty: 3, cost: 120, sellingPrice: 150, updateSellingPrice: false, unitText: 'IMEI-PARTIAL' }],
    savedAt: '2026-12-18T08:00:00.000Z',
    shopKey: 'cloud:shop-a',
    branchId: 'branch-a',
  };

  try {
    assert.equal(await idbPutMetaValue(key, draft), true);
    assert.deepEqual(await idbGetMetaValue(key), draft);

    const reopenedDb = await import(`../src/lib/db.ts?grn-working-draft=${Date.now()}`);
    assert.deepEqual(await reopenedDb.idbGetMetaValue(key), draft);
    assert.equal(await reopenedDb.idbDeleteMetaValue(key), true);
    assert.equal(await idbGetMetaValue(key), null);
  } finally {
    await idbDeleteMetaValue(key);
  }
});

test('IndexedDB GRN recovery read failures are surfaced instead of treated as an empty draft slot', async () => {
  const originalTransaction = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase['transaction']>) {
    const stores = Array.isArray(args[0]) ? args[0] : [args[0]];
    if (stores.includes('meta')) throw new DOMException('Injected GRN metadata read failure', 'InvalidStateError');
    return originalTransaction.apply(this, args);
  } as IDBDatabase['transaction'];

  try {
    await assert.rejects(idbGetMetaValue('test_grn_recovery_read_failure'), /Injected GRN metadata read failure/);
  } finally {
    IDBDatabase.prototype.transaction = originalTransaction;
  }
});


test('cloud sync metadata persists independently per shop and cloud user', async () => {
  const first = {
    lastSuccessAt: '2026-11-27T12:00:00.000Z',
    lastSuccessOperation: 'Cloud sale',
  };
  assert.equal(await idbSetCloudSyncMeta('shop-a', 'cloud-user-a', first), true);
  assert.deepEqual(await idbGetCloudSyncMeta('shop-a', 'cloud-user-a'), first);
  assert.equal(await idbGetCloudSyncMeta('shop-b', 'cloud-user-a'), null);
  assert.equal(await idbGetCloudSyncMeta('shop-a', 'cloud-user-b'), null);
  assert.equal(await idbSetCloudSyncMeta('shop-a', 'cloud-user-a', { ...first, lastSuccessAt: 'invalid' }), false);
  assert.equal((await idbGetCloudSyncMeta('shop-a', 'cloud-user-a'))?.lastSuccessAt, first.lastSuccessAt);
});

test('Cloud record confirmations persist independently per shop and Cloud user', async () => {
  const saleEntry = { confirmedAt: '2026-11-28T04:00:00.000Z', operation: 'Cloud sale' };
  const purchaseEntry = { confirmedAt: '2026-11-28T04:01:00.000Z', operation: 'GRN receive' };

  assert.equal(await idbMarkCloudRecordSynced('record-shop-a', 'record-user-a', 'sale', 'sale-001', 'Cloud sale', saleEntry.confirmedAt), true);
  assert.equal(await idbMarkCloudRecordSynced('record-shop-a', 'record-user-a', 'purchase', 'purchase-001', 'GRN receive', purchaseEntry.confirmedAt), true);
  assert.deepEqual(await idbGetCloudRecordSyncStatuses('record-shop-a', 'record-user-a'), {
    'sale:sale-001': saleEntry,
    'purchase:purchase-001': purchaseEntry,
  });
  assert.deepEqual(await idbGetCloudRecordSyncStatuses('record-shop-b', 'record-user-a'), {});
  assert.deepEqual(await idbGetCloudRecordSyncStatuses('record-shop-a', 'record-user-b'), {});
  assert.equal(await idbMarkCloudRecordSynced('record-shop-a', 'record-user-a', 'sale', '', 'Cloud sale'), false);
  assert.equal(await idbMarkCloudRecordSynced('record-shop-a', 'record-user-a', 'sale', 'sale-001', 'Cloud sale', 'invalid'), false);
});

test('retryable Cloud sync failures persist by shop/user and are cleared by a later positive receipt', async () => {
  assert.equal(await idbMarkCloudRecordSyncRetry(
    'retry-shop-a', 'retry-user-a', 'sale', 'retry-sale-001',
    'Offline sale sync', 'Cloud request timed out; record not confirmed',
    '2026-11-28T05:00:00.000Z',
  ), true);
  assert.deepEqual(await idbGetCloudRecordSyncStatuses('retry-shop-a', 'retry-user-a'), {
    'sale:retry-sale-001': {
      status: 'retry',
      attemptedAt: '2026-11-28T05:00:00.000Z',
      operation: 'Offline sale sync',
      error: 'Cloud request timed out; record not confirmed',
    },
  });
  assert.deepEqual(await idbGetCloudRecordSyncStatuses('retry-shop-b', 'retry-user-a'), {});
  assert.deepEqual(await idbGetCloudRecordSyncStatuses('retry-shop-a', 'retry-user-b'), {});

  assert.equal(await idbMarkCloudRecordSynced(
    'retry-shop-a', 'retry-user-a', 'sale', 'retry-sale-001',
    'Offline sale sync', '2026-11-28T05:02:00.000Z',
  ), true);
  assert.deepEqual(await idbGetCloudRecordSyncStatuses('retry-shop-a', 'retry-user-a'), {
    'sale:retry-sale-001': {
      confirmedAt: '2026-11-28T05:02:00.000Z',
      operation: 'Offline sale sync',
    },
  });
});

test('offline sale and GRN queue acknowledgements save Cloud proof and remove only the matching queue entry', async () => {
  assert.equal(await idbEnqueue({
    type: 'sale_create',
    id: 'sale:record-queued-sale',
    payload: JSON.stringify({ saleId: 'record-queued-sale' }),
  }), true);
  assert.equal(await idbEnqueue({
    type: 'purchase_receive',
    id: 'purchase-receive:record-queued-grn',
    payload: JSON.stringify({ purchaseId: 'record-queued-grn' }),
  }), true);
  assert.equal(await idbEnqueue({ type: 'state_write', id: 'record-keep-state' }), true);

  assert.equal(await idbAcknowledgeCloudRecordQueue(
    'record-queue-shop', 'record-queue-user', 'sale', 'record-queued-sale',
    'sale:record-queued-sale', 'Offline sale sync', '2026-11-28T04:02:00.000Z',
  ), true);
  assert.equal(await idbAcknowledgeCloudRecordQueue(
    'record-queue-shop', 'record-queue-user', 'purchase', 'record-queued-grn',
    'purchase-receive:record-queued-grn', 'Offline GRN sync', '2026-11-28T04:03:00.000Z',
  ), true);

  const remaining = (await idbListQueue()).map(item => item.id);
  assert.equal(remaining.includes('sale:record-queued-sale'), false);
  assert.equal(remaining.includes('purchase-receive:record-queued-grn'), false);
  assert.equal(remaining.includes('record-keep-state'), true);
  assert.deepEqual(await idbGetCloudRecordSyncStatuses('record-queue-shop', 'record-queue-user'), {
    'sale:record-queued-sale': { confirmedAt: '2026-11-28T04:02:00.000Z', operation: 'Offline sale sync' },
    'purchase:record-queued-grn': { confirmedAt: '2026-11-28T04:03:00.000Z', operation: 'Offline GRN sync' },
  });
  assert.equal(await idbAcknowledgeCloudRecordQueue(
    'record-queue-shop', 'record-queue-user', 'sale', 'record-queued-sale',
    'sale:another-record', 'Offline sale sync',
  ), false);
});

test('failed Cloud confirmation persistence leaves the offline queue item untouched', async () => {
  const queueId = 'purchase-receive:record-meta-failure';
  assert.equal(await idbEnqueue({
    type: 'purchase_receive',
    id: queueId,
    payload: JSON.stringify({ purchaseId: 'record-meta-failure' }),
  }), true);

  const originalTransaction = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase['transaction']>) {
    const stores = Array.isArray(args[0]) ? args[0] : [args[0]];
    if (stores.includes('sync_queue') && stores.includes('meta')) {
      throw new DOMException('Injected confirmation transaction failure', 'InvalidStateError');
    }
    return originalTransaction.apply(this, args);
  } as IDBDatabase['transaction'];

  try {
    assert.equal(await idbAcknowledgeCloudRecordQueue(
      'record-failure-shop', 'record-failure-user', 'purchase', 'record-meta-failure',
      queueId, 'Offline GRN sync',
    ), false);
  } finally {
    IDBDatabase.prototype.transaction = originalTransaction;
  }

  assert.ok((await idbListQueue()).some(item => item.id === queueId));
  assert.deepEqual(await idbGetCloudRecordSyncStatuses('record-failure-shop', 'record-failure-user'), {});
});

test('cloud activity restores only the active cloud user/shop and persists successful transfers', async () => {
  try {
    await setCloudActivityScope({ shopId: 'shop-scope-a', userId: 'cloud-user-a' });
    assert.equal(getCloudActivityState().lastSuccessAt, null);
    const result = await withCloudActivity('GRN receive', async () => ({ ok: true }), value => value.ok);
    assert.deepEqual(result, { ok: true });
    const persisted = await idbGetCloudSyncMeta('shop-scope-a', 'cloud-user-a');
    assert.ok(persisted);
    assert.equal(persisted?.lastSuccessOperation, 'GRN receive');
    assert.ok(Number.isFinite(Date.parse(persisted!.lastSuccessAt)));

    await setCloudActivityScope({ shopId: 'shop-scope-b', userId: 'cloud-user-a' });
    assert.equal(getCloudActivityState().lastSuccessAt, null);
    await setCloudActivityScope({ shopId: 'shop-scope-a', userId: 'cloud-user-b' });
    assert.equal(getCloudActivityState().lastSuccessAt, null);
    await setCloudActivityScope({ shopId: 'shop-scope-a', userId: 'cloud-user-a' });
    assert.equal(getCloudActivityState().lastSuccessOperation, 'GRN receive');
    assert.ok(getCloudActivityState().lastSuccessAt);
  } finally {
    await setCloudActivityScope(null);
  }
});

test('an active transfer from the previous shop is not shown in the new shop status', async () => {
  await setCloudActivityScope({ shopId: 'shop-active-old', userId: 'cloud-user-a' });
  let finishTransfer!: () => void;
  const pending = withCloudActivity('Old shop sale', () => new Promise(resolve => { finishTransfer = () => resolve('old-sale-confirmed'); }));
  await Promise.resolve();
  assert.equal(getCloudActivityState().active, 1);
  assert.deepEqual(getCloudActivityState().operations, ['Old shop sale']);

  await setCloudActivityScope({ shopId: 'shop-active-new', userId: 'cloud-user-a' });
  assert.equal(getCloudActivityState().active, 0);
  assert.deepEqual(getCloudActivityState().operations, []);
  finishTransfer();
  assert.equal(await pending, 'old-sale-confirmed');
  assert.equal(getCloudActivityState().active, 0);
  await setCloudActivityScope(null);
});

test('a failed cloud request from the previous shop does not contaminate the new shop status', async () => {
  await setCloudActivityScope({ shopId: 'shop-old', userId: 'cloud-user-a' });
  let rejectRequest!: (error: Error) => void;
  const pending = withCloudActivity('Cloud sale', () => new Promise((_resolve, reject) => { rejectRequest = reject; }));
  await Promise.resolve();
  await setCloudActivityScope({ shopId: 'shop-new', userId: 'cloud-user-a' });
  rejectRequest(new Error('old shop network error'));
  await assert.rejects(pending, /old shop network error/);
  assert.equal(getCloudActivityState().lastError, null);
  await setCloudActivityScope(null);
});

test('cloud sync metadata write failure does not block a successful business operation', async () => {
  await setCloudActivityScope({ shopId: 'shop-meta-failure', userId: 'cloud-user-a' });
  const originalTransaction = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase['transaction']>) {
    const stores = Array.isArray(args[0]) ? args[0] : [args[0]];
    if (stores.includes('meta')) throw new DOMException('Injected metadata write failure', 'InvalidStateError');
    return originalTransaction.apply(this, args);
  } as IDBDatabase['transaction'];
  try {
    assert.equal(await withCloudActivity('Cloud sale', async () => 'sale-committed'), 'sale-committed');
    await new Promise(resolve => setTimeout(resolve, 0));
  } finally {
    IDBDatabase.prototype.transaction = originalTransaction;
    await setCloudActivityScope(null);
  }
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
  assert.ok(checkpoint && 'state' in checkpoint);
  assert.equal(checkpoint.state.counters.bill, original.counters.bill);
  assert.equal(await idbSaveStateAndQueue(checkpoint.state, checkpoint.queue), true);
  assert.equal((await idbLoadState())?.counters.bill, original.counters.bill);
  assert.equal(await idbClearRestoreCheckpoint(), true);
  assert.equal(await idbLoadRestoreCheckpoint(), null);
});




test('strict backup metadata persists the offline-exit outbox and Recovery Key export scope', async () => {
  const pending = {
    snapshotId: 'snapshot-test-1',
    savedAt: '2026-12-21T06:30:00.000Z',
    fileName: 'nexfix-exit-recovery_test.json',
    sha256: 'a'.repeat(64),
    shopId: 'backup-shop-test',
    pendingCloud: true,
    pendingDrive: true,
    pendingQueueCount: 2,
    unscopedQueueCount: 1,
  };
  await idbSetMetaStrict({
    pendingOfflineExitSnapshot: pending,
    recoveryKeyExportedAt: '2026-12-21T06:00:00.000Z',
    recoveryKeyExportedShopId: 'backup-shop-test',
  });
  const meta = await idbGetMeta();
  assert.equal(meta.pendingOfflineExitSnapshot?.snapshotId, pending.snapshotId);
  assert.equal(meta.pendingOfflineExitSnapshot?.pendingCloud, true);
  assert.equal(meta.pendingOfflineExitSnapshot?.pendingDrive, true);
  assert.equal(meta.recoveryKeyExportedShopId, 'backup-shop-test');
  await idbSetMetaStrict({
    pendingOfflineExitSnapshot: undefined,
    recoveryKeyExportedAt: undefined,
    recoveryKeyExportedShopId: undefined,
  });
});

test('restore rollback returns both POS state and the original pending sync queue', async () => {
  const original = { counters: { bill: 201 } } as unknown as POSState;
  const originalQueue = [
    { id: 'rollback-state', ts: '2026-12-21T06:00:00.000Z', type: 'state_write' },
    { id: 'rollback-sale', ts: '2026-12-21T06:01:00.000Z', type: 'sale_create', payload: JSON.stringify({ saleId: 'sale-201' }) },
  ] as QueueOp[];
  assert.equal(await idbSaveStateAndQueue(original, originalQueue), true);
  const snapshot = await idbReadRecoverySnapshot();
  assert.ok(snapshot);
  await prepareRestore(snapshot.state, snapshot.queue);

  const replacement = { counters: { bill: 202 } } as unknown as POSState;
  assert.equal(await idbSaveStateAndQueue(replacement, []), true);
  assert.equal(await rollbackRestore(), true);

  const restored = await idbReadRecoverySnapshot();
  assert.ok(restored);
  assert.equal(restored.state.counters.bill, 201);
  assert.deepEqual(restored.queue.map(item => item.id), ['rollback-state', 'rollback-sale']);
  await idbClearQueue();
});

test('recovery snapshot reads state and queue together and restores both atomically', async () => {
  const original = { counters: { bill: 120 } } as unknown as POSState;
  const queue = [
    { id: 'recovery-queue-sale', ts: '2026-12-21T05:02:00.000Z', type: 'sale_create', payload: JSON.stringify({ saleId: 'sale-120' }) },
    { id: 'recovery-queue-state', ts: '2026-12-21T05:01:00.000Z', type: 'state_write' },
  ] as const;
  assert.equal(await idbSaveStateAndQueue(original, [...queue]), true);
  const snapshot = await idbReadRecoverySnapshot();
  assert.ok(snapshot);
  assert.equal(snapshot.state.counters.bill, 120);
  assert.deepEqual(snapshot.queue.map(item => item.id), ['recovery-queue-state', 'recovery-queue-sale']);

  assert.equal(await idbSaveRestoreCheckpoint(snapshot.state, snapshot.queue), true);
  const changed = { ...original, counters: { bill: 121 } } as unknown as POSState;
  assert.equal(await idbSaveStateAndQueue(changed, []), true);
  assert.equal((await idbListQueue()).length, 0);

  const checkpoint = await idbLoadRestoreCheckpoint();
  assert.ok(checkpoint && 'state' in checkpoint);
  assert.equal(checkpoint.state.counters.bill, 120);
  assert.deepEqual(checkpoint.queue.map(item => item.id), ['recovery-queue-state', 'recovery-queue-sale']);
  assert.equal(await idbSaveStateAndQueue(checkpoint.state, checkpoint.queue), true);
  assert.equal((await idbReadRecoverySnapshot())?.state.counters.bill, 120);
  assert.equal((await idbListQueue()).length, 2);
  await idbClearQueue();
  await idbClearRestoreCheckpoint();
});

test('critical exit save accepts strict IndexedDB durability and can be read back', async () => {
  const critical = { counters: { bill: 901 } } as unknown as POSState;
  assert.equal(await idbSaveState(critical, 'strict'), true);
  assert.equal((await idbLoadState())?.counters.bill, 901);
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
