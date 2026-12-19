import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import type { QueueOp } from '../src/lib/db.ts';
import { getPendingBusinessQueueOperations } from '../src/lib/backupQueueGuard.ts';

test('Drive backup guard ignores snapshot hints but blocks every queued business mutation', () => {
  const ts = '2026-12-19T10:00:00.000Z';
  const operations: QueueOp[] = [
    { id: 'snapshot', ts, type: 'state_write' },
    { id: 'legacy-backup', ts, type: 'backup' },
    { id: 'legacy-custom', ts, type: 'custom', note: 'legacy marker' },
    { id: 'sale', ts, type: 'sale_create', payload: '{}' },
    { id: 'return', ts, type: 'return_create', payload: '{}' },
    { id: 'reverse-request', ts, type: 'sale_reversal_request', payload: '{}' },
    { id: 'reverse-approve', ts, type: 'sale_reversal_approve', payload: '{}' },
    { id: 'reverse-reject', ts, type: 'sale_reversal_reject', payload: '{}' },
    { id: 'purchase', ts, type: 'purchase_receive', payload: '{}' },
    { id: 'repair', ts, type: 'repair_delivery', payload: '{}' },
    { id: 'stock', ts, type: 'branch_stock_adjustment', payload: '{}' },
    { id: 'units-add', ts, type: 'inventory_units_add', payload: '{}' },
    { id: 'unit-delete', ts, type: 'inventory_unit_delete', payload: '{}' },
  ];

  assert.deepEqual(
    getPendingBusinessQueueOperations(operations).map(operation => operation.id),
    ['sale', 'return', 'reverse-request', 'reverse-approve', 'reverse-reject', 'purchase', 'repair', 'stock', 'units-add', 'unit-delete'],
  );
  assert.deepEqual(getPendingBusinessQueueOperations([]), []);
});

test('Drive backup checks pending business operations before and after upload', () => {
  const source = readFileSync(new URL('../src/lib/backup.ts', import.meta.url), 'utf8');
  assert.match(source, /if \(!idbAvailable\(\)\)/);
  assert.match(source, /const pendingBefore = getPendingBusinessQueueOperations\(await idbListQueue\(\)\)/);
  assert.match(source, /if \(pendingBefore\.length\)/);
  assert.match(source, /const pendingAfter = getPendingBusinessQueueOperations\(await idbListQueue\(\)\)/);
  assert.match(source, /if \(pendingAfter\.length\)/);
  assert.match(source, /cloud = false/);
});
