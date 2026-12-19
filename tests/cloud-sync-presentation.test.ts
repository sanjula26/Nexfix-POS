import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveCloudSyncPresentation } from '../src/lib/cloudSyncPresentation.ts';

const base = {
  activeTransfers: 0,
  lastError: null,
  lastSuccessAt: 1_796_000_000_000,
  lastSuccessOperation: 'POS snapshot',
  operations: [],
  pending: 0,
  syncStatus: 'synced' as const,
  connectivity: 'online' as const,
  hasCloudScope: true,
};

test('shows green-ready Synced only after confirmed completion with an empty queue', () => {
  const result = deriveCloudSyncPresentation(base);
  assert.equal(result.phase, 'synced');
  assert.equal(result.badgeLabel, 'Synced');
  assert.match(result.statusLabel, /confirmed in the cloud/i);
});

test('an active cloud transfer is Sending, never Synced', () => {
  const result = deriveCloudSyncPresentation({
    ...base,
    activeTransfers: 1,
    operations: ['Sale'],
    syncStatus: 'syncing',
  });
  assert.equal(result.phase, 'syncing');
  assert.equal(result.badgeLabel, 'Sending');
  assert.match(result.title, /Waiting for server confirmation/);
});

test('pending local writes remain unsynced even when an earlier transfer succeeded', () => {
  const result = deriveCloudSyncPresentation({ ...base, pending: 2, syncStatus: 'idle' });
  assert.equal(result.phase, 'unsynced');
  assert.equal(result.badgeLabel, 'Pending');
  assert.match(result.title, /this PC's device-wide queue/i);
});

test('offline state is not green even when a previous transfer succeeded', () => {
  const result = deriveCloudSyncPresentation({ ...base, connectivity: 'offline', syncStatus: 'offline' });
  assert.equal(result.phase, 'unsynced');
  assert.equal(result.badgeLabel, 'Offline');
});

test('a stale synced status cannot show green without an authenticated cloud scope', () => {
  const result = deriveCloudSyncPresentation({ ...base, hasCloudScope: false });
  assert.equal(result.phase, 'unsynced');
  assert.equal(result.badgeLabel, 'Not connected');
});

test('conflicts and errors remain unsynced', () => {
  for (const syncStatus of ['conflict', 'error'] as const) {
    const result = deriveCloudSyncPresentation({ ...base, syncStatus });
    assert.equal(result.phase, 'unsynced');
    assert.notEqual(result.badgeLabel, 'Synced');
  }
});

test('no prior confirmed transfer is not shown as synced', () => {
  const result = deriveCloudSyncPresentation({
    ...base,
    lastSuccessAt: null,
    syncStatus: 'idle',
  });
  assert.equal(result.phase, 'unsynced');
  assert.equal(result.badgeLabel, 'Not synced');
});

test('a new cloud identity cannot inherit the previous identity synced badge', () => {
  const result = deriveCloudSyncPresentation({
    ...base,
    lastSuccessAt: null,
    syncStatus: 'synced',
    hasCloudScope: true,
  });
  assert.equal(result.phase, 'unsynced');
  assert.equal(result.badgeLabel, 'Not synced');
});

test('a scheduled retry never appears Synced after an earlier successful transfer', () => {
  const result = deriveCloudSyncPresentation({ ...base, syncStatus: 'retrying', lastError: null });
  assert.equal(result.phase, 'retrying');
  assert.equal(result.badgeLabel, 'Retrying');
  assert.match(result.statusLabel, /automatic retry is scheduled/i);
});

test('an offline sync-manager state cannot appear Synced from stale browser connectivity', () => {
  const result = deriveCloudSyncPresentation({ ...base, connectivity: 'online', syncStatus: 'offline' });
  assert.equal(result.phase, 'unsynced');
  assert.equal(result.badgeLabel, 'Offline');
});

test('unknown connectivity never reports a confirmed cloud sync', () => {
  const result = deriveCloudSyncPresentation({
    ...base,
    connectivity: 'unknown',
    syncStatus: 'idle',
  });
  assert.equal(result.phase, 'unsynced');
  assert.equal(result.badgeLabel, 'Not synced');
  assert.match(result.statusLabel, /not available/i);
});
