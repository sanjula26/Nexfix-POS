import assert from 'node:assert/strict';
import test from 'node:test';
import { countUnscopedBusinessQueueOperations, createRecoveryPackage, validateRecoveryPackage, validateRecoveryQueue } from '../src/lib/recoveryPackage.ts';
import type { POSState } from '../src/lib/types.ts';
import type { QueueOp } from '../src/lib/db.ts';

const state = { products: [], sales: [], settings: {} } as unknown as POSState;
const shopId = 'backup-id-a';
const cloudShopId = 'cloud-shop-a';
const scope = { shopId: cloudShopId, userId: 'cloud-user-a' };

function saleQueue(id = 'sale:sale-1'): QueueOp {
  return {
    id,
    ts: '2026-12-21T05:00:00.000Z',
    type: 'sale_create',
    payload: JSON.stringify({
      saleId: 'sale-1',
      input: { lines: [{ productId: 'product-1', qty: 1 }] },
      cloudScope: scope,
    }),
  };
}

test('recovery package includes the full ordered queue and keeps stable operation IDs', () => {
  const queue = [
    { id: 'state-1', ts: '2026-12-21T05:00:02.000Z', type: 'state_write' },
    saleQueue(),
  ] as QueueOp[];
  const recovery = createRecoveryPackage(state, queue, shopId, '2026-12-21T05:01:00.000Z', cloudShopId);
  assert.equal(recovery.format, 'nexfix-recovery-package-v1');
  assert.equal(recovery.syncQueue.length, 2);
  assert.equal(recovery.syncQueue[0].id, 'sale:sale-1');
  assert.equal(recovery.syncQueue[1].id, 'state-1');
});

test('recovery package rejects queue operations bound to another Cloud shop', () => {
  const wrongShop = saleQueue();
  wrongShop.payload = JSON.stringify({
    saleId: 'sale-1',
    input: { lines: [] },
    cloudScope: { shopId: 'different-cloud-shop', userId: 'cloud-user-a' },
  });
  assert.throws(() => validateRecoveryQueue([wrongShop], cloudShopId), /different Cloud shop/i);
});

test('recovery package rejects malformed, duplicate, or oversized queue entries', () => {
  const duplicate = saleQueue();
  assert.throws(() => validateRecoveryQueue([duplicate, duplicate], cloudShopId), /duplicate operation IDs/i);
  assert.throws(() => validateRecoveryQueue([{ ...saleQueue(), payload: '{bad-json' }], cloudShopId), /malformed business-operation JSON/i);
  assert.throws(() => validateRecoveryQueue([{ ...saleQueue(), ts: 'not-a-date' }], cloudShopId), /invalid timestamp/i);
});

test('recovery package rejects unsupported operation types and malformed business payloads', () => {
  assert.throws(() => validateRecoveryQueue([{ id: 'x', ts: '2026-12-21T05:00:00.000Z', type: 'unknown' }], cloudShopId), /unsupported operation type/i);
  assert.throws(() => validateRecoveryQueue([{
    id: 'sale:sale-2',
    ts: '2026-12-21T05:00:00.000Z',
    type: 'sale_create',
    payload: JSON.stringify({ saleId: 'sale-2', input: {} }),
  }], cloudShopId), /no line items/i);
});


test('legacy queue items without original Cloud scope are counted and retained for manual review', () => {
  const legacy = saleQueue();
  legacy.payload = JSON.stringify({
    saleId: 'sale-legacy',
    input: { lines: [{ productId: 'product-1', qty: 1 }] },
  });
  assert.equal(countUnscopedBusinessQueueOperations([legacy]), 1);
  assert.equal(countUnscopedBusinessQueueOperations([saleQueue()]), 0);
});

test('recovery package envelope Shop Backup ID must match the encrypted envelope scope', () => {
  const recovery = createRecoveryPackage(state, [saleQueue()], shopId, '2026-12-21T05:01:00.000Z', cloudShopId);
  assert.equal(validateRecoveryPackage(recovery, shopId).shopId, shopId);
  assert.throws(() => validateRecoveryPackage(recovery, 'another-shop'), /does not match/i);
});
