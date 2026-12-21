import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { POSState } from '../src/lib/types.ts';
import { getMissingOfflineSaleQueueIds } from '../src/lib/offlineQueueReconciliation.ts';
import { flushSyncQueue, queueWrite } from '../src/lib/offline.ts';
import { syncNormalizedCatalog } from '../src/lib/cloudSync.ts';

import { getCloudActivityState, setCloudActivityScope, withCloudActivity } from '../src/lib/cloudActivity.ts';
import {
  idbAcknowledgeQueue,
  idbApplyRestoreSnapshot,
  idbSaveRecoverySnapshot,
  idbClearQueue,
  idbClearRestoreCheckpoint,
  idbEnqueue,
  idbDeleteMetaValue,
  idbGetMetaValue,
  idbGetMeta,
  idbSetMetaStrict,
  idbSetMeta,
  idbUpdateMetaStrict,
  idbPutMetaValue,
  idbGetCloudSyncMeta,
  idbSetCloudSyncMeta,
  idbGetCloudRecordSyncStatuses,
  idbMarkCloudRecordSynced,
  idbMarkCloudRecordSyncRetry,
  idbAcknowledgeCloudRecordQueue,
  idbListQueue,
  idbLoadRestoreCheckpoint,
  idbLoadRestoreQueueCheckpoint,
  idbLoadState,
  idbSaveRestoreCheckpoint,
  idbReplaceQueue,
  idbRollbackRestoreCheckpoint,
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
  assert.ok(checkpoint);
  assert.equal(checkpoint.counters.bill, original.counters.bill);
  assert.equal(await idbRollbackRestoreCheckpoint(), true);
  assert.equal((await idbLoadState())?.counters.bill, original.counters.bill);
  assert.equal(await idbLoadRestoreCheckpoint(), null);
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


test('restore checkpoint preserves and restores the exact pending offline queue', async () => {
  await idbClearQueue();
  const originalState = { counters: { bill: 41 } } as unknown as POSState;
  const originalQueue = [{
    id: 'sale:restore-queue-1',
    ts: '2026-11-12T10:00:00.000Z',
    type: 'sale_create' as const,
    payload: JSON.stringify({ saleId: 'restore-queue-1', cloudScope: { shopId: 'shop-a', userId: 'user-a' } }),
  }];
  assert.equal(await idbSaveState(originalState), true);
  assert.equal(await idbReplaceQueue(originalQueue), true);
  assert.equal(await idbSaveRestoreCheckpoint(originalState), true);

  const changedQueue = [{
    id: 'purchase-receive:replacement',
    ts: '2026-11-12T10:01:00.000Z',
    type: 'purchase_receive' as const,
    payload: JSON.stringify({ purchaseId: 'replacement' }),
  }];
  assert.equal(await idbReplaceQueue(changedQueue), true);
  assert.deepEqual(await idbListQueue(), changedQueue);
  assert.deepEqual(await idbLoadRestoreQueueCheckpoint(), originalQueue);

  const checkpoint = await idbLoadRestoreQueueCheckpoint();
  assert.ok(checkpoint);
  assert.equal(await idbReplaceQueue(checkpoint), true);
  assert.deepEqual(await idbListQueue(), originalQueue);
  assert.equal(await idbClearRestoreCheckpoint(), true);
  assert.equal(await idbLoadRestoreQueueCheckpoint(), null);
  await idbClearQueue();
  assert.equal(await idbGetMetaValue('recovery_queue_hold'), null);
});


test('restore queue checkpoint read failures are distinct from a missing legacy checkpoint', async () => {
  const state = { counters: { bill: 42 } } as unknown as POSState;
  assert.equal(await idbSaveRestoreCheckpoint(state), true);
  const originalTransaction = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase['transaction']>) {
    const stores = Array.isArray(args[0]) ? args[0] : [args[0]];
    if (stores.includes('app_state')) throw new DOMException('Injected restore queue checkpoint read failure', 'InvalidStateError');
    return originalTransaction.apply(this, args);
  } as IDBDatabase['transaction'];
  try {
    assert.equal(await idbLoadRestoreQueueCheckpoint(), undefined);
  } finally {
    IDBDatabase.prototype.transaction = originalTransaction;
    await idbClearRestoreCheckpoint();
  }
});


test('atomic restore rollback restores POS state and pending queue together', async () => {
  await idbClearQueue();
  const originalState = { counters: { bill: 701 } } as unknown as POSState;
  const changedState = { counters: { bill: 702 } } as unknown as POSState;
  const originalQueue = [{
    id: 'sale:atomic-rollback-original',
    ts: '2026-11-12T11:00:00.000Z',
    type: 'sale_create' as const,
    payload: JSON.stringify({ saleId: 'atomic-rollback-original', cloudScope: { shopId: 'shop-a', userId: 'user-a' } }),
  }];
  const changedQueue = [{
    id: 'purchase-receive:atomic-rollback-changed',
    ts: '2026-11-12T11:01:00.000Z',
    type: 'purchase_receive' as const,
    payload: JSON.stringify({ purchaseId: 'atomic-rollback-changed' }),
  }];

  assert.equal(await idbSaveState(originalState), true);
  assert.equal(await idbReplaceQueue(originalQueue), true);
  assert.equal(await idbSaveRestoreCheckpoint(originalState), true);
  assert.equal(await idbSaveState(changedState), true);
  assert.equal(await idbReplaceQueue(changedQueue), true);

  assert.equal(await idbRollbackRestoreCheckpoint(), true);
  assert.equal((await idbLoadState())?.counters.bill, originalState.counters.bill);
  assert.deepEqual(await idbListQueue(), originalQueue);
  assert.equal(await idbLoadRestoreCheckpoint(), null);
});

test('atomic restore rollback fails closed when its queue checkpoint is missing', async () => {
  await idbClearQueue();
  const checkpointState = { counters: { bill: 711 } } as unknown as POSState;
  const changedState = { counters: { bill: 712 } } as unknown as POSState;
  const checkpointQueue = [{
    id: 'sale:missing-queue-checkpoint',
    ts: '2026-11-12T12:00:00.000Z',
    type: 'sale_create' as const,
    payload: JSON.stringify({ saleId: 'missing-queue-checkpoint' }),
  }];
  const changedQueue = [{
    id: 'purchase-receive:keep-current-on-failed-rollback',
    ts: '2026-11-12T12:01:00.000Z',
    type: 'purchase_receive' as const,
    payload: JSON.stringify({ purchaseId: 'keep-current-on-failed-rollback' }),
  }];

  assert.equal(await idbSaveState(checkpointState), true);
  assert.equal(await idbReplaceQueue(checkpointQueue), true);
  assert.equal(await idbSaveRestoreCheckpoint(checkpointState), true);
  assert.equal(await idbSaveState(changedState), true);
  assert.equal(await idbReplaceQueue(changedQueue), true);

  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('nexfix_pos_db', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open test IndexedDB connection.'));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction('app_state', 'readwrite');
      transaction.objectStore('app_state').delete('restore_checkpoint_queue');
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('Could not remove test queue checkpoint.'));
      transaction.onabort = () => reject(transaction.error || new Error('Test queue checkpoint removal aborted.'));
    });
  } finally {
    database.close();
  }

  assert.equal(await idbRollbackRestoreCheckpoint(), false);
  assert.equal((await idbLoadState())?.counters.bill, changedState.counters.bill);
  assert.deepEqual(await idbListQueue(), changedQueue);
  assert.ok(await idbLoadRestoreCheckpoint(), 'failed rollback must leave the state checkpoint for recovery');
  await idbClearRestoreCheckpoint();
  await idbClearQueue();
});


test('legacy restore checkpoint rolls back state without changing the existing queue', async () => {
  await idbClearQueue();
  const previousState = { counters: { bill: 801 } } as unknown as POSState;
  const currentState = { counters: { bill: 802 } } as unknown as POSState;
  const existingQueue = [{
    id: 'sale:legacy-queue-preserved',
    ts: '2026-11-12T13:00:00.000Z',
    type: 'sale_create' as const,
    payload: JSON.stringify({ saleId: 'legacy-queue-preserved' }),
  }];
  assert.equal(await idbSaveState(currentState), true);
  assert.equal(await idbReplaceQueue(existingQueue), true);

  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('nexfix_pos_db', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Could not open legacy checkpoint test database.'));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction('app_state', 'readwrite');
      const store = transaction.objectStore('app_state');
      store.put({ key: 'restore_checkpoint', value: previousState, updatedAt: '2026-11-12T12:59:00.000Z' });
      store.delete('restore_checkpoint_queue');
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('Could not create legacy checkpoint.'));
      transaction.onabort = () => reject(transaction.error || new Error('Legacy checkpoint transaction aborted.'));
    });
  } finally {
    database.close();
  }

  assert.equal(await idbRollbackRestoreCheckpoint(), true);
  assert.equal((await idbLoadState())?.counters.bill, previousState.counters.bill);
  assert.deepEqual(await idbListQueue(), existingQueue);
  await idbClearQueue();
});


test('restore applies POS state and queue and clears checkpoint in one committed operation', async () => {
  await idbClearQueue();
  const previousState = { counters: { bill: 801 } } as unknown as POSState;
  const restoredState = { counters: { bill: 802 } } as unknown as POSState;
  const previousQueue = [{
    id: 'sale:atomic-restore-before',
    ts: '2026-11-12T13:00:00.000Z',
    type: 'sale_create' as const,
    payload: JSON.stringify({ saleId: 'atomic-restore-before' }),
  }];
  const restoredQueue = [{
    id: 'purchase-receive:atomic-restore-after',
    ts: '2026-11-12T13:01:00.000Z',
    type: 'purchase_receive' as const,
    payload: JSON.stringify({ purchaseId: 'atomic-restore-after' }),
  }];

  assert.equal(await idbSaveState(previousState), true);
  assert.equal(await idbReplaceQueue(previousQueue), true);
  assert.equal(await idbSaveRestoreCheckpoint(previousState), true);
  assert.equal(await idbApplyRestoreSnapshot(restoredState, restoredQueue), true);
  assert.equal(await idbGetMetaValue('recovery_queue_hold'), true);
  assert.equal((await idbLoadState())?.counters.bill, restoredState.counters.bill);
  assert.deepEqual(await idbListQueue(), restoredQueue);
  assert.equal(await idbLoadRestoreCheckpoint(), null);
  assert.equal(await idbLoadRestoreQueueCheckpoint(), null);
  await idbClearQueue();
});


test('atomic restore commit saves POS state, replaces queue, and clears checkpoint together', async () => {
  await idbClearQueue();
  const beforeState = { counters: { bill: 901 } } as unknown as POSState;
  const restoredState = { counters: { bill: 902 } } as unknown as POSState;
  const beforeQueue = [{
    id: 'sale:before-restore-commit',
    ts: '2026-11-12T14:00:00.000Z',
    type: 'sale_create' as const,
    payload: JSON.stringify({ saleId: 'before-restore-commit' }),
  }];
  const restoredQueue = [{
    id: 'purchase-receive:restored-package',
    ts: '2026-11-12T14:01:00.000Z',
    type: 'purchase_receive' as const,
    payload: JSON.stringify({ purchaseId: 'restored-package' }),
  }];

  assert.equal(await idbSaveState(beforeState), true);
  assert.equal(await idbReplaceQueue(beforeQueue), true);
  assert.equal(await idbSaveRestoreCheckpoint(beforeState), true);
  assert.equal(await idbApplyRestoreSnapshot(restoredState, restoredQueue), true);
  assert.equal((await idbLoadState())?.counters.bill, restoredState.counters.bill);
  assert.deepEqual(await idbListQueue(), restoredQueue);
  assert.equal(await idbLoadRestoreCheckpoint(), null);
  assert.equal(await idbLoadRestoreQueueCheckpoint(), null);
  await idbClearQueue();
});


test('manual recovery snapshot durably captures POS state and queue together', async () => {
  await idbClearQueue();
  const state = { counters: { bill: 901 } } as unknown as POSState;
  const queue = [{
    id: 'sale:manual-recovery-snapshot',
    ts: '2026-11-12T14:00:00.000Z',
    type: 'sale_create' as const,
    payload: JSON.stringify({ saleId: 'manual-recovery-snapshot', cloudScope: { shopId: 'shop-a', userId: 'user-a' } }),
  }];
  assert.equal(await idbReplaceQueue(queue), true);
  const capturedQueue = await idbSaveRecoverySnapshot(state, 'strict');
  assert.deepEqual(capturedQueue, queue);
  assert.equal((await idbLoadState())?.counters.bill, state.counters.bill);
  assert.deepEqual(await idbListQueue(), queue);
  await idbClearQueue();
});


test('manual recovery reconciliation identifies missing offline sale jobs before atomic snapshot capture', async () => {
  await idbClearQueue();
  const sale = {
    id: 'offline-sale-missing-queue-row',
    timeSource: 'offline_device_unverified',
    branchId: 'branch-a',
    customerId: 'customer-a',
    shipping: 0,
    discount: 0,
    tradeIn: null,
    tax: 0,
    subtotal: 1250,
    pointsRedeemed: 0,
    note: 'offline sale recovery test',
    cashierId: 'cashier-a',
    items: [{ productId: 'product-a', qty: 1, discount: 0, price: 1250, unitIds: [] }],
    payment: 'cash',
    amountPaid: 1250,
    payments: [{ method: 'cash', amount: 1250 }],
    clientCreatedAt: '2026-12-21T04:00:00.000Z',
    date: '2026-12-21T04:00:00.000Z',
    clientBillNo: 'NFX-OFFLINE-001',
    businessTimezone: 'Asia/Colombo',
    clockAnomalyDetected: false,
  };
  const historicalSale = { ...sale, id: 'historical-sale', timeSource: 'server_confirmed' };
  const state = {
    settings: { branchId: 'branch-a', businessTimezone: 'Asia/Colombo' },
    sales: [sale, historicalSale],
  } as unknown as POSState;

  assert.equal(await idbSaveState(state, 'strict'), true);
  assert.deepEqual(await idbListQueue(), []);
  assert.deepEqual(getMissingOfflineSaleQueueIds(state, []), [sale.id]);

  const queued = {
    id: 'sale:' + sale.id,
    ts: '2026-12-21T04:01:00.000Z',
    type: 'sale_create' as const,
    payload: JSON.stringify({ saleId: sale.id, cloudScope: { shopId: 'shop-a', userId: 'user-a' } }),
  };
  assert.equal(await idbEnqueue(queued), true);
  const currentQueue = await idbListQueue();
  assert.deepEqual(getMissingOfflineSaleQueueIds(state, currentQueue), [], 'existing sale_create must not be duplicated');

  const capturedQueue = await idbSaveRecoverySnapshot(state, 'strict');
  assert.deepEqual(capturedQueue, currentQueue);
  assert.equal((capturedQueue || []).some(operation => operation.id === 'sale:' + sale.id), true);
  await idbClearQueue();
});



test('restored pending queue is held for Admin review and an empty recovery queue clears the hold', async () => {
  await idbClearQueue();
  await idbDeleteMetaValue('recovery_queue_hold');
  const state = { counters: { bill: 903 } } as unknown as POSState;
  const recoveredQueue = [{
    id: 'sale:recovered-queue-hold',
    ts: '2026-12-21T15:00:00.000Z',
    type: 'sale_create' as const,
    payload: JSON.stringify({ saleId: 'recovered-queue-hold', cloudScope: { shopId: 'shop-a', userId: 'user-a' } }),
  }];

  assert.equal(await idbApplyRestoreSnapshot(state, recoveredQueue), true);
  assert.equal(await idbGetMetaValue('recovery_queue_hold'), true);
  assert.deepEqual(await idbListQueue(), recoveredQueue);

  assert.equal(await idbApplyRestoreSnapshot(state, []), true);
  assert.equal(await idbGetMetaValue('recovery_queue_hold'), null);
  assert.deepEqual(await idbListQueue(), []);

  const legacyOfflineState = {
    sales: [{ id: 'legacy-offline-sale', timeSource: 'offline_device_unverified' }],
  } as unknown as POSState;
  assert.equal(await idbApplyRestoreSnapshot(legacyOfflineState), true);
  assert.equal(await idbGetMetaValue('recovery_queue_hold'), true,
    'legacy backup with offline sales must be held even when it contains no queue');
});


test('legacy backup restore preserves and holds an existing pending queue for Admin review', async () => {
  await idbClearQueue();
  await idbDeleteMetaValue('recovery_queue_hold');
  const state = { counters: { bill: 904 } } as unknown as POSState;
  const existingQueue = [{
    id: 'sale:legacy-restore-existing-queue',
    ts: '2026-12-21T15:10:00.000Z',
    type: 'sale_create' as const,
    payload: JSON.stringify({ saleId: 'legacy-restore-existing-queue', cloudScope: { shopId: 'shop-a', userId: 'user-a' } }),
  }];
  assert.equal(await idbEnqueue(existingQueue[0]), true);

  // Legacy plaintext / Cloud backups have no queue field; preserve, but never auto-replay it.
  assert.equal(await idbApplyRestoreSnapshot(state, undefined), true);
  assert.deepEqual(await idbListQueue(), existingQueue);
  assert.equal(await idbGetMetaValue('recovery_queue_hold'), true);
  await idbClearQueue();
});

test('normalized Cloud catalog sync is blocked while recovered queue requires review', async () => {
  await idbPutMetaValue('recovery_queue_hold', true);
  try {
    const result = await syncNormalizedCatalog({} as POSState, 'shop-a');
    assert.equal(result.ok, false);
    assert.match(result.error || '', /paused until an Admin reviews the recovered pending operations/i);
  } finally {
    await idbDeleteMetaValue('recovery_queue_hold');
  }
});


test('restoring an empty recovery queue clears an old recovery hold', async () => {
  await idbClearQueue();
  await idbPutMetaValue('recovery_queue_hold', true);
  const state = { counters: { bill: 961 } } as unknown as POSState;
  assert.equal(await idbApplyRestoreSnapshot(state, []), true);
  assert.equal(await idbGetMetaValue('recovery_queue_hold'), null);
  assert.deepEqual(await idbListQueue(), []);
});


test('tracked-unit deletion queue operations are quarantined from automatic and Admin replay', async () => {
  await idbClearQueue();
  await idbPutMetaValue('recovery_queue_hold', true);
  await setCloudActivityScope({ shopId: 'shop-test', userId: 'user-test' });
  const op = {
    id: 'inventory-unit-delete:recovery-test',
    ts: new Date().toISOString(),
    type: 'inventory_unit_delete' as const,
    payload: JSON.stringify({
      shopId: 'shop-test',
      branchId: 'branch-test',
      deviceId: 'device-test',
      unit: { id: 'unit-test', productId: 'product-test' },
      operationId: 'recovery-test',
      cloudScope: { shopId: 'shop-test', userId: 'user-test' },
    }),
  };
  try {
    assert.equal(await idbEnqueue(op), true);
    const result = await flushSyncQueue(true);
    assert.equal(result.flushed, 0);
    assert.equal(result.pending, 1);
    assert.equal(result.conflict, true);
    assert.deepEqual((await idbListQueue()).map(item => item.id), [op.id]);
  } finally {
    await setCloudActivityScope(null);
    await idbClearQueue();
  }
});


test('Safe Exit outbox metadata is durably committed and preserves Recovery Key verification', async () => {
  const exportedAt = '2026-12-21T09:00:00.000Z';
  const pending = {
    snapshotId: 'safe-exit-snapshot-test',
    savedAt: exportedAt,
    fileName: 'nexfix-exit-recovery_test.json',
    sha256: 'a'.repeat(64),
    shopId: 'shop-safe-exit-test',
    pendingCloud: true,
    pendingDrive: true,
    pendingQueueCount: 2,
  };
  await Promise.all([
    idbSetMeta({ lastAutoBackupAt: exportedAt }),
    idbSetMetaStrict({
      recoveryKeyExportedAt: exportedAt,
      recoveryKeyExportedShopId: 'shop-safe-exit-test',
      recoveryKeyExportedHash: 'b'.repeat(64),
      pendingOfflineExitSnapshot: pending,
    }),
  ]);
  await idbUpdateMetaStrict(current => ({
    ...current,
    pendingOfflineExitSnapshot: {
      ...current.pendingOfflineExitSnapshot!,
      cloudShopId: 'cloud-shop-safe-exit-test',
    },
  }));
  const meta = await idbGetMeta();
  assert.equal(meta.pendingOfflineExitSnapshot?.snapshotId, pending.snapshotId);
  assert.equal(meta.pendingOfflineExitSnapshot?.cloudShopId, 'cloud-shop-safe-exit-test');
  assert.equal(meta.lastAutoBackupAt, exportedAt);
  assert.equal(meta.pendingOfflineExitSnapshot?.pendingCloud, true);
  assert.equal(meta.pendingOfflineExitSnapshot?.pendingDrive, true);
  assert.equal(meta.recoveryKeyExportedAt, exportedAt);
  assert.equal(meta.recoveryKeyExportedShopId, 'shop-safe-exit-test');
  assert.equal(meta.recoveryKeyExportedHash, 'b'.repeat(64));
  await idbSetMetaStrict({
    pendingOfflineExitSnapshot: undefined,
    pendingAutoBackupAt: undefined,
    nextAutoBackupRetryAt: undefined,
    recoveryKeyExportedAt: undefined,
    recoveryKeyExportedShopId: undefined,
    recoveryKeyExportedHash: undefined,
  });
});


test('strict metadata updater aborts without writing when its update callback rejects', async () => {
  const before = await idbGetMeta();
  await assert.rejects(() => idbUpdateMetaStrict(() => {
    throw new Error('reject metadata update');
  }));
  const after = await idbGetMeta();
  assert.deepEqual(after.pendingOfflineExitSnapshot, before.pendingOfflineExitSnapshot);
});


test('restore rollback restores the previous recovered-queue safety hold atomically', async () => {
  const originalState = await idbLoadState();
  assert.ok(originalState, 'a local POS state must exist for restore rollback testing');
  const originalHold = await idbGetMetaValue('recovery_queue_hold');
  await idbClearRestoreCheckpoint();

  await idbDeleteMetaValue('recovery_queue_hold');
  assert.equal(await idbSaveRestoreCheckpoint(originalState), true);
  await idbPutMetaValue('recovery_queue_hold', true);
  assert.equal(await idbRollbackRestoreCheckpoint(), true);
  assert.equal(await idbGetMetaValue('recovery_queue_hold'), null);

  await idbPutMetaValue('recovery_queue_hold', true);
  assert.equal(await idbSaveRestoreCheckpoint(originalState), true);
  await idbDeleteMetaValue('recovery_queue_hold');
  assert.equal(await idbRollbackRestoreCheckpoint(), true);
  assert.equal(await idbGetMetaValue('recovery_queue_hold'), true);

  await idbClearRestoreCheckpoint();
  if (originalHold === true) await idbPutMetaValue('recovery_queue_hold', true);
  else await idbDeleteMetaValue('recovery_queue_hold');
});
