import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const script = await readFile(new URL('../google-apps-script/Code.gs', import.meta.url), 'utf8');
const mirror = await readFile(new URL('../docs/GoogleAppsScript_Code.gs', import.meta.url), 'utf8');
const client = await readFile(new URL('../src/lib/driveSync.ts', import.meta.url), 'utf8');
const deploymentGuide = await readFile(new URL('../docs/google-apps-script.md', import.meta.url), 'utf8');
const apiKeyGuide = await readFile(new URL('../docs/google-apps-script-api-key.md', import.meta.url), 'utf8');
const productionGuide = await readFile(new URL('../docs/GOOGLE_DRIVE_BACKUP_PRODUCTION_DEPLOYMENT.md', import.meta.url), 'utf8');

test('Apps Script mirror stays byte-for-byte identical to deployment source', () => {
  assert.equal(mirror, script);
});

test('Apps Script and desktop client require the same backup API version', () => {
  assert.ok(script.includes("var VERSION = '3.3.5';"));
  assert.ok(client.includes("const EXPECTED_GOOGLE_SCRIPT_VERSION = '3.3.5';"));
});

test('operator deployment documentation stays aligned with the current server/client version gate', () => {
  assert.match(deploymentGuide, /Current repository server version: \*\*3\.3\.5\*\*/);
  assert.match(deploymentGuide, /Current POS client version gate: \*\*3\.3\.5\*\*/);
  assert.doesNotMatch(deploymentGuide, /3\.3\.2/);
  assert.match(productionGuide, /Current server version: \*\*3\.3\.5\*\*/);
  assert.match(productionGuide, /Current POS client version gate: \*\*3\.3\.5\*\*/);
  assert.doesNotMatch(productionGuide, /3\.3\.2/);
});

test('API-key documentation names the exact current transport setting and rejects obsolete setup guidance', () => {
  assert.match(script, /var BACKUP_API_KEY_PROPERTY = 'NEXFIX_BACKUP_API_KEY'/);
  assert.match(client, /VITE_GOOGLE_BACKUP_API_KEY/);
  assert.match(apiKeyGuide, /NEXFIX_BACKUP_API_KEY/);
  assert.match(apiKeyGuide, /VITE_GOOGLE_BACKUP_API_KEY/);
  assert.match(apiKeyGuide, /transport gate, not a true secret/);
  assert.doesNotMatch(apiKeyGuide, /integration no longer uses a client API key/);
  assert.doesNotMatch(apiKeyGuide, /Do \*\*not\*\* create `NEXFIX_API_KEY`/);
  assert.match(productionGuide, /NEXFIX_BACKUP_API_KEY/);
  assert.match(productionGuide, /VITE_GOOGLE_BACKUP_API_KEY/);
  assert.match(productionGuide, /not a true secret/);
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

test('concurrent same-day multipart uploads use unique per-attempt chunk filenames', () => {
  assert.match(client, /const uploadId = makeRequestId\(\)/);
  assert.match(client, /\.upload-\$\{uploadId\}\.part/);
  assert.match(script, /function upsertMultipartPart\(/);
  assert.match(script, /findMultipartPart\(backupFolder, partNames\[i\], contents\.backupId\)/);
});

test('daily artifact commits are serialized and older same-day retries cannot overwrite newer backups', () => {
  assert.match(script, /function doPost\(e\)[\s\S]*?lock\.waitLock\(30000\)[\s\S]*?backupStateToDrive\(contents, shopId\)/);
  assert.match(script, /assertDailyBackupIsFresh\(backupFolder, shopId, dayKey, manifest\.exportedAt, manifest\.backupId\)/);
  assert.match(script, /upsertDailyFile\(backupFolder, manifestName, manifestText\)/);
  assert.match(script, /latest\.exportedAtMillis > incomingMillis/);
  assert.doesNotMatch(script, /latest\.backupId && String\(latest\.backupId\) === String\(incomingBackupId \|\| ''\)\) return/);
});

test('legacy Drive confirmation requires a fresh timestamp even when daily backup IDs are stable', () => {
  const start = client.indexOf('async function verifyRecentGoogleBackup(');
  const end = client.indexOf('async function confirmDriveArtifact(', start);
  assert.ok(start >= 0 && end > start);
  const body = client.slice(start, end);
  assert.match(body, /const closeEnough = Number\.isFinite\(latestAt\)[\s\S]*?latestAt <= attemptAt \+ DRIVE_ARTIFACT_CONFIRMATION_WINDOW_MS/);
  assert.match(body, /if \(sameDay && closeEnough && \(!attemptBackupId \|\| latestBackupId === attemptBackupId\)\) return true/);
  assert.doesNotMatch(body, /if \(sameDay && \(\(attemptBackupId && latestBackupId === attemptBackupId\) \|\| closeEnough\)\) return true/);
});

test('exact Apps Script part verification accepts attempt-isolated multipart filenames', () => {
  const start = script.indexOf('function findCommittedBackupArtifact(');
  const end = script.indexOf('function findRecentCommittedBackupArtifact(', start);
  assert.ok(start >= 0 && end > start);
  const body = script.slice(start, end);
  assert.ok(body.includes("&& !/^\\.upload-[A-Za-z0-9._:-]{1,100}\\.part\\d{3}$/.test(partSuffix)"));
  assert.match(client, /\.upload-\$\{uploadId\}\.part/);
});
