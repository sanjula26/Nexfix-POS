import assert from 'node:assert/strict';
import test from 'node:test';
import { syncStableExitSnapshot } from '../src/lib/exitSnapshot.ts';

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
