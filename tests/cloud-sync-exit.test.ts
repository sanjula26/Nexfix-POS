import assert from 'node:assert/strict';
import test from 'node:test';
import { getExitCloudSyncPlan } from '../src/lib/cloudSyncExit.ts';

test('Cloud Admin exit queues the latest snapshot and reconciles the catalog', () => {
  assert.deepEqual(getExitCloudSyncPlan('admin', false), {
    enqueueSnapshot: true,
    syncCatalog: true,
  });
});

test('Cloud Admin exit reuses an already-pending snapshot because queue replay reads latest IndexedDB state', () => {
  assert.deepEqual(getExitCloudSyncPlan('admin', true), {
    enqueueSnapshot: false,
    syncCatalog: true,
  });
});

test('Cloud Manager exit reconciles catalog but does not publish the admin-only snapshot', () => {
  assert.deepEqual(getExitCloudSyncPlan('manager', false), {
    enqueueSnapshot: false,
    syncCatalog: true,
  });
});

test('other Cloud roles only drain already-authorized queued operations', () => {
  assert.deepEqual(getExitCloudSyncPlan('cashier', false), {
    enqueueSnapshot: false,
    syncCatalog: false,
  });
});
