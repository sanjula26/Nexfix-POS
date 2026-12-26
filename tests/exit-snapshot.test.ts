import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { syncStableExitSnapshot } from '../src/lib/exitSnapshot.ts';
import {
  bindPendingExitBackupCloudShop,
  canStartNewExitBackup,
  createPendingExitBackup,
  isExitBackupFullyReconciled,
  isPendingExitBackup,
  markExitBackupDestinationComplete,
  matchesPendingExitBackupShop,
  matchesPendingExitBackupDestinationShop,
} from '../src/lib/offlineExitBackup.ts';

test('exit sync repeats with the newer durable snapshot when state changes during Cloud sync', async () => {
  const first = { revision: 1 };
  const second = { revision: 2 };
  let reads = 0;
  const synced: number[] = [];
  const snapshot = async () => (++reads === 1 ? first : second);
  const result = await syncStableExitSnapshot(snapshot, async value => {
    synced.push(value.revision);
    return { status: 'synced', pending: 0 };
  });

  assert.equal(result, second);
  assert.deepEqual(synced, [1, 2]);
  assert.equal(reads, 3);
});

test('exit sync refuses to continue when state keeps changing across every pass', async () => {
  let revision = 0;
  await assert.rejects(
    syncStableExitSnapshot(
      async () => ({ revision: ++revision }),
      async () => ({ status: 'synced', pending: 0 }),
      2,
    ),
    /changed repeatedly/,
  );
});

test('exit sync stops immediately when Cloud has pending work', async () => {
  let reads = 0;
  let syncs = 0;
  await assert.rejects(
    syncStableExitSnapshot(
      async () => { reads += 1; return { revision: 1 }; },
      async () => { syncs += 1; return { status: 'error', pending: 1, lastError: 'pending write' }; },
    ),
    /pending write/,
  );
  assert.equal(reads, 1);
  assert.equal(syncs, 1);
});

test('exit sync rejects a missing durable snapshot', async () => {
  await assert.rejects(
    syncStableExitSnapshot(async () => null, async () => ({ status: 'synced', pending: 0 })),
    /IndexedDB/,
  );
});


test('offline Exit receipt is accepted only with a verified file identity and valid remote-pending flags', () => {
  const receipt = createPendingExitBackup({
    snapshotId: '9f20a49d-88a3-49b0-8f2c-4cb2c7a9b5e1',
    createdAt: '2026-12-22T03:00:00.000Z',
    fileName: 'nexfix-backup_20261222_0830.json',
    fileSize: 4096,
    sha256: 'a'.repeat(64),
    cloudPending: true,
    drivePending: true,
  });
  assert.equal(isPendingExitBackup(receipt), true);
  assert.equal(isExitBackupFullyReconciled(receipt), false);
  assert.equal(isPendingExitBackup({ ...receipt, sha256: 'bad' }), false);
  assert.equal(isPendingExitBackup({ ...receipt, fileSize: 0 }), false);
  assert.equal(isPendingExitBackup({ ...receipt, cloudPending: 'yes' }), false);
});

test('offline Exit outbox clears each remote destination independently and only completes after both', () => {
  const receipt = createPendingExitBackup({
    snapshotId: '9f20a49d-88a3-49b0-8f2c-4cb2c7a9b5e1',
    createdAt: '2026-12-22T03:00:00.000Z',
    fileName: 'nexfix-backup_20261222_0830.json',
    fileSize: 4096,
    sha256: 'b'.repeat(64),
  });
  const cloudDone = markExitBackupDestinationComplete(receipt, 'cloud');
  assert.equal(cloudDone.cloudPending, false);
  assert.equal(cloudDone.drivePending, true);
  assert.equal(isExitBackupFullyReconciled(cloudDone), false);
  const driveDone = markExitBackupDestinationComplete(cloudDone, 'drive');
  assert.equal(isExitBackupFullyReconciled(driveDone), true);
});


test('offline Exit outbox retries only against the original Cloud and Drive shop identities', () => {
  const pending = createPendingExitBackup({
    snapshotId: '9f20a49d-88a3-49b0-8f2c-4cb2c7a9b5e1',
    createdAt: '2026-12-22T03:00:00.000Z',
    fileName: 'nexfix-backup_20261222_0830.json',
    fileSize: 4096,
    sha256: 'd'.repeat(64),
    cloudPending: true,
    drivePending: true,
    cloudShopId: 'cloud-shop-original',
    driveShopId: 'drive-shop-original',
  });
  assert.equal(matchesPendingExitBackupShop(pending, {
    cloudShopId: 'cloud-shop-original',
    driveShopId: 'drive-shop-original',
  }), true);
  assert.equal(matchesPendingExitBackupShop(pending, {
    cloudShopId: 'cloud-shop-other',
    driveShopId: 'drive-shop-original',
  }), false);
  assert.equal(matchesPendingExitBackupShop(pending, {
    cloudShopId: 'cloud-shop-original',
    driveShopId: 'drive-shop-other',
  }), false);
  assert.equal(matchesPendingExitBackupShop(pending, {
    cloudShopId: null,
    driveShopId: 'drive-shop-original',
  }), false);
});


test('offline Exit retries Drive independently when the original Cloud shop is unavailable or changed', () => {
  const pending = createPendingExitBackup({
    snapshotId: '9f20a49d-88a3-49b0-8f2c-4cb2c7a9b5e1',
    createdAt: '2026-12-22T03:00:00.000Z',
    fileName: 'nexfix-backup_20261222_0830.json',
    fileSize: 4096,
    sha256: 'e'.repeat(64),
    cloudPending: true,
    drivePending: true,
    cloudShopId: null,
    driveShopId: 'drive-shop-original',
  });
  const current = { cloudShopId: 'cloud-shop-other', driveShopId: 'drive-shop-original' };
  assert.equal(matchesPendingExitBackupDestinationShop(pending, 'cloud', current), false);
  assert.equal(matchesPendingExitBackupDestinationShop(pending, 'drive', current), true);
  assert.equal(matchesPendingExitBackupDestinationShop(pending, 'drive', {
    cloudShopId: null,
    driveShopId: 'drive-shop-other',
  }), false);

  const driveOnly = createPendingExitBackup({
    snapshotId: '9f20a49d-88a3-49b0-8f2c-4cb2c7a9b5e1',
    createdAt: '2026-12-22T03:00:00.000Z',
    fileName: 'nexfix-backup_20261222_0830.json',
    fileSize: 4096,
    sha256: 'f'.repeat(64),
    cloudPending: false,
    drivePending: true,
    cloudShopId: null,
    driveShopId: 'drive-shop-original',
  });
  assert.equal(matchesPendingExitBackupShop(driveOnly, {
    cloudShopId: null,
    driveShopId: 'drive-shop-original',
  }), true);
});


test('pending Cloud shop can be bound only when it was missing and still requires retry', () => {
  const pending = createPendingExitBackup({
    snapshotId: '9f20a49d-88a3-49b0-8f2c-4cb2c7a9b5e1',
    createdAt: '2026-12-22T03:00:00.000Z',
    fileName: 'nexfix-backup_20261222_0830.json',
    fileSize: 4096,
    sha256: 'a'.repeat(64),
    cloudPending: true,
    drivePending: false,
    cloudShopId: null,
    driveShopId: null,
  });
  assert.equal(bindPendingExitBackupCloudShop(pending, ''), null);
  assert.equal(bindPendingExitBackupCloudShop(pending, 'cloud-shop-confirmed')?.cloudShopId, 'cloud-shop-confirmed');
  assert.equal(bindPendingExitBackupCloudShop({ ...pending, cloudShopId: 'already-bound' }, 'other-shop'), null);
  assert.equal(bindPendingExitBackupCloudShop({ ...pending, cloudPending: false }, 'other-shop'), null);
});


test('a single-slot offline Exit outbox never overwrites pending or malformed recovery work', () => {
  assert.equal(canStartNewExitBackup(null), true);
  const pending = createPendingExitBackup({
    snapshotId: '9f20a49d-88a3-49b0-8f2c-4cb2c7a9b5e1',
    createdAt: '2026-12-22T03:00:00.000Z',
    fileName: 'nexfix-backup_20261222_0830.json',
    fileSize: 4096,
    sha256: 'a'.repeat(64),
    cloudPending: true,
    drivePending: false,
    cloudShopId: 'shop-original',
    driveShopId: null,
  });
  assert.equal(canStartNewExitBackup(pending), false);
  assert.equal(canStartNewExitBackup({ ...pending, cloudPending: false }), true);
  assert.equal(canStartNewExitBackup({ ...pending, sha256: 'invalid' }), false);
});


const appLayoutSource = readFileSync(new URL('../src/components/AppLayout.tsx', import.meta.url), 'utf8');

test('missing Cloud identity on an offline Exit receipt requires verified Cloud Admin and explicit local Admin approval before binding', () => {
  const start = appLayoutSource.indexOf('if (pending.cloudPending && !pending.cloudShopId)');
  const end = appLayoutSource.indexOf('const currentShopIds', start);
  assert.ok(start >= 0 && end > start, 'Cloud identity binding must run before destination matching');
  const body = appLayoutSource.slice(start, end);
  assert.match(body, /ensureCloudShop\\('Nexfix Shop'\\)/);
  assert.match(body, /cloud\\.role !== 'admin'/);
  assert.match(body, /confirmSensitiveAdmin/);
  assert.match(body, /window\\.confirm/);
  assert.match(body, /bindPendingExitBackupCloudShop/);
  assert.match(body, /idbPutMetaValue\\('pending_exit_backup', bound, 'strict'\\)/);
});
