import assert from 'node:assert/strict';
import test from 'node:test';
import { saveVerifiedLocalExitRecovery, syncStableExitSnapshot } from '../src/lib/exitSnapshot.ts';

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


test('offline Exit requires Admin confirmation, verified Recovery Key, encrypted backup and unchanged state', async () => {
  const snapshot = { revision: 1 };
  const order: string[] = [];
  const result = await saveVerifiedLocalExitRecovery(
    async () => { order.push('snapshot'); return snapshot; },
    async () => { order.push('recovery-key'); return { ok: true, verified: true }; },
    async value => { order.push('backup'); assert.equal(value, snapshot); return { local: true, verified: true }; },
    async () => { order.push('admin'); return true; },
    async () => { order.push('confirm-exit'); return true; },
    () => order.push('lock-input'),
  );
  assert.equal(result, snapshot);
  assert.deepEqual(order, ['admin', 'lock-input', 'snapshot', 'recovery-key', 'backup', 'snapshot', 'confirm-exit', 'snapshot']);
});

test('offline Exit stops before creating files when Admin confirmation is cancelled', async () => {
  let files = 0;
  await assert.rejects(
    saveVerifiedLocalExitRecovery(
      async () => ({ revision: 1 }),
      async () => { files += 1; return { ok: true, verified: true }; },
      async () => { files += 1; return { local: true, verified: true }; },
      async () => false,
      async () => true,
    ),
    /Administrator confirmation was cancelled/,
  );
  assert.equal(files, 0);
});

test('offline Exit refuses to close when encrypted backup read-back is not verified', async () => {
  let keyWrites = 0;
  await assert.rejects(
    saveVerifiedLocalExitRecovery(
      async () => ({ revision: 1 }),
      async () => { keyWrites += 1; return { ok: true, verified: true }; },
      async () => ({ local: true, verified: false, error: 'read-back mismatch' }),
      async () => true,
      async () => true,
    ),
    /read-back mismatch/,
  );
  assert.equal(keyWrites, 1);
});

test('offline Exit refuses to create an encrypted backup when Recovery Key file is not verified', async () => {
  let backupWrites = 0;
  await assert.rejects(
    saveVerifiedLocalExitRecovery(
      async () => ({ revision: 1 }),
      async () => ({ ok: false, verified: false, error: 'Recovery Key save cancelled' }),
      async () => { backupWrites += 1; return { local: true, verified: true }; },
      async () => true,
      async () => true,
    ),
    /Recovery Key save cancelled/,
  );
  assert.equal(backupWrites, 0);
});

test('offline Exit refuses a stale local backup if POS state changes during save dialogs', async () => {
  let reads = 0;
  await assert.rejects(
    saveVerifiedLocalExitRecovery(
      async () => ({ revision: ++reads }),
      async () => ({ ok: true, verified: true }),
      async () => ({ local: true, verified: true }),
      async () => true,
      async () => true,
    ),
    /POS data changed/,
  );
});

test('offline Exit remains open when the final Admin Exit confirmation is cancelled', async () => {
  const stable = { revision: 1 };
  await assert.rejects(
    saveVerifiedLocalExitRecovery(
      async () => stable,
      async () => ({ ok: true, verified: true }),
      async () => ({ local: true, verified: true }),
      async () => true,
      async () => false,
    ),
    /Offline Exit was cancelled/,
  );
});

test('offline Exit refuses to close when the durable pending queue changes after backup capture', async () => {
  const stable = { revision: 1 };
  await assert.rejects(
    saveVerifiedLocalExitRecovery(
      async () => stable,
      async () => ({ ok: true, verified: true }),
      async () => ({ local: true, verified: true, verify: async () => false }),
      async () => true,
      async () => true,
    ),
    /pending offline queue changed/,
  );
});

test('offline Exit rechecks the queue after the final confirmation dialog', async () => {
  const stable = { revision: 1 };
  let verifications = 0;
  await assert.rejects(
    saveVerifiedLocalExitRecovery(
      async () => stable,
      async () => ({ ok: true, verified: true }),
      async () => ({
        local: true,
        verified: true,
        verify: async () => ++verifications === 1,
      }),
      async () => true,
      async () => true,
    ),
    /queue changed during the final Exit confirmation/,
  );
  assert.equal(verifications, 2);
});

test('offline Exit rechecks POS state after the final confirmation dialog', async () => {
  const stable = { revision: 1 };
  const changed = { revision: 2 };
  let reads = 0;
  await assert.rejects(
    saveVerifiedLocalExitRecovery(
      async () => (++reads < 3 ? stable : changed),
      async () => ({ ok: true, verified: true }),
      async () => ({ local: true, verified: true }),
      async () => true,
      async () => true,
    ),
    /POS data changed during the final Exit confirmation/,
  );
  assert.equal(reads, 3);
});
