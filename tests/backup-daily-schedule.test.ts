import assert from 'node:assert/strict';
import test from 'node:test';
import { getAutoBackupRetryMarker, isAutomaticBackupDue, shouldRefuseMissingRecoveryKey } from '../src/lib/backupSchedule.ts';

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


test('failed Safe Exit Drive upload creates a durable retry marker when none exists', () => {
  const failedAt = '2026-12-22T01:00:00.000Z';
  assert.equal(getAutoBackupRetryMarker(undefined, failedAt), failedAt);
});

test('failed Drive retry preserves the original pending marker instead of resetting its age', () => {
  const pending = '2026-12-21T20:00:00.000Z';
  assert.equal(getAutoBackupRetryMarker(pending, '2026-12-22T01:00:00.000Z'), pending);
});

test('invalid retry timestamps are rejected and an invalid prior marker is replaced', () => {
  assert.equal(getAutoBackupRetryMarker('invalid', '2026-12-22T01:00:00.000Z'), '2026-12-22T01:00:00.000Z');
  assert.throws(() => getAutoBackupRetryMarker(undefined, 'invalid'), /failure time is invalid/);
});


test('a missing Recovery Key is not regenerated for an explicitly reconnected shop', () => {
  assert.equal(shouldRefuseMissingRecoveryKey(false, true, false), true);
});

test('a missing Recovery Key is not regenerated when this PC has backup history', () => {
  assert.equal(shouldRefuseMissingRecoveryKey(false, false, true), true);
});

test('a valid existing Recovery Key or a new shop without history may proceed', () => {
  assert.equal(shouldRefuseMissingRecoveryKey(true, true, true), false);
  assert.equal(shouldRefuseMissingRecoveryKey(false, false, false), false);
});
