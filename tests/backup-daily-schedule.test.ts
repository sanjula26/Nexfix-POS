import assert from 'node:assert/strict';
import test from 'node:test';
import { isAutomaticBackupDue } from '../src/lib/backupSchedule.ts';

test('daily schedule runs once when the local calendar date changes, even before 24 hours elapsed', () => {
  const previous = new Date(2026, 11, 19, 23, 59).toISOString();
  const now = new Date(2026, 11, 20, 0, 1).getTime();
  assert.equal(isAutomaticBackupDue(previous, now, 24), true);
});

test('daily schedule does not create a second automatic backup on the same local date', () => {
  const previous = new Date(2026, 11, 20, 8, 0).toISOString();
  const now = new Date(2026, 11, 20, 22, 0).getTime();
  assert.equal(isAutomaticBackupDue(previous, now, 24), false);
});

test('daily schedule is due on first run and safely retries invalid previous timestamps', () => {
  const now = new Date(2026, 11, 20, 9, 0).getTime();
  assert.equal(isAutomaticBackupDue(undefined, now, 24), true);
  assert.equal(isAutomaticBackupDue('not-a-date', now, 24), true);
});

test('OFF disables automatic backups and shorter intervals remain elapsed-time based', () => {
  const previous = new Date(2026, 11, 20, 8, 0).toISOString();
  const now = new Date(2026, 11, 20, 13, 0).getTime();
  assert.equal(isAutomaticBackupDue(previous, now, 0), false);
  assert.equal(isAutomaticBackupDue(previous, now, 6), false);
  assert.equal(isAutomaticBackupDue(previous, now, 5), true);
});
