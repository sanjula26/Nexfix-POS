import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const script = await readFile(new URL('../google-apps-script/Code.gs', import.meta.url), 'utf8');
const mirror = await readFile(new URL('../docs/GoogleAppsScript_Code.gs', import.meta.url), 'utf8');
const client = await readFile(new URL('../src/lib/driveSync.ts', import.meta.url), 'utf8');

test('Apps Script mirror stays byte-for-byte identical to deployment source', () => {
  assert.equal(mirror, script);
});

test('Apps Script and desktop client require the same backup API version', () => {
  assert.ok(script.includes("var VERSION = '3.3.3';"));
  assert.ok(client.includes("const EXPECTED_GOOGLE_SCRIPT_VERSION = '3.3.3';"));
});

test('new single-file and multipart restore points include their unique backup id', () => {
  assert.ok(script.includes('function getBackupArtifactStem(partition, dayKey, backupId)'));
  assert.ok(script.includes("getBackupArtifactStem(partition, dayKey, contents.backupId) + '.json'"));
  assert.ok(script.includes("getBackupArtifactStem(partition, dayKey, contents.backupId) + '.manifest.json'"));
});

test('committed artifact verification matches immutable artifact metadata, not only legacy daily filenames', () => {
  const start = script.indexOf('function findCommittedBackupArtifact(');
  const end = script.indexOf('function findRecentCommittedBackupArtifact(', start);
  assert.ok(start >= 0 && end > start);
  const body = script.slice(start, end);
  assert.ok(body.includes("String(meta.backupId || '') !== safeBackupId"));
  assert.ok(body.includes("name.indexOf('.manifest.json') > 0"));
  assert.ok(!body.includes("name === expectedPrefix + '.json'"));
});

test('a successful backup does not delete earlier same-day restore points', () => {
  const start = script.indexOf('function backupStateToDrive(');
  const end = script.indexOf('function backupState(', start);
  assert.ok(start >= 0 && end > start);
  const body = script.slice(start, end);
  assert.ok(!body.includes('trashDailyBackupSet('));
});
