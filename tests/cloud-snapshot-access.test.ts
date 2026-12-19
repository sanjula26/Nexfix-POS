import assert from 'node:assert/strict';
import test from 'node:test';
import { canScheduleCloudSnapshot } from '../src/lib/cloudSnapshotAccess.ts';

test('allows the legacy full-shop snapshot scheduler for Admin only', () => {
  assert.equal(canScheduleCloudSnapshot('admin'), true);
  assert.equal(canScheduleCloudSnapshot('manager'), false);
  assert.equal(canScheduleCloudSnapshot('cashier'), false);
  assert.equal(canScheduleCloudSnapshot(undefined), false);
  assert.equal(canScheduleCloudSnapshot(null), false);
});
