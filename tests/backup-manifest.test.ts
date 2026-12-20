import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  isValidGoogleBackupManifest,
  MAX_GOOGLE_BACKUP_BYTES,
  MAX_GOOGLE_BACKUP_PARTS,
} from '../src/lib/backupManifest.ts';

function validManifest() {
  return {
    backupId: 'backup_20261112_123456',
    totalBytes: 12,
    totalParts: 2,
    partNames: [
      'NEXFIX_0123456789abcdef01234567_2026-11-12.part001',
      'NEXFIX_0123456789abcdef01234567_2026-11-12.part002',
    ],
    sha256: 'a'.repeat(64),
    exportedAt: '2026-11-12T10:00:00.000Z',
  };
}

test('accepts a correctly shaped sequential multipart manifest', () => {
  assert.equal(isValidGoogleBackupManifest(validManifest()), true);
});

test('rejects missing or malformed part-name arrays before downloads', () => {
  const missing = validManifest();
  delete missing.partNames;
  assert.equal(isValidGoogleBackupManifest(missing), false);
  assert.equal(isValidGoogleBackupManifest({ ...validManifest(), partNames: 'not-an-array' }), false);
});

test('rejects duplicate, reordered, mixed-prefix and path-like part names', () => {
  const duplicate = validManifest();
  duplicate.partNames[1] = duplicate.partNames[0];
  assert.equal(isValidGoogleBackupManifest(duplicate), false);

  const reordered = validManifest();
  reordered.partNames.reverse();
  assert.equal(isValidGoogleBackupManifest(reordered), false);

  const mixedPrefix = validManifest();
  mixedPrefix.partNames[1] = 'NEXFIX_aaaaaaaaaaaaaaaaaaaaaaaa_2026-11-12.part002';
  assert.equal(isValidGoogleBackupManifest(mixedPrefix), false);

  const pathLike = validManifest();
  pathLike.partNames[0] = 'NEXFIX_0123456789abcdef01234567_../../private.part001';
  assert.equal(isValidGoogleBackupManifest(pathLike), false);
});

test('rejects unsafe byte counts and excessive part counts', () => {
  assert.equal(isValidGoogleBackupManifest({ ...validManifest(), totalBytes: 0 }), false);
  assert.equal(isValidGoogleBackupManifest({ ...validManifest(), totalBytes: Number.MAX_SAFE_INTEGER + 1 }), false);
  assert.equal(isValidGoogleBackupManifest({ ...validManifest(), totalBytes: MAX_GOOGLE_BACKUP_BYTES + 1 }), false);
  assert.equal(isValidGoogleBackupManifest({ ...validManifest(), totalParts: MAX_GOOGLE_BACKUP_PARTS + 1 }), false);
  assert.equal(isValidGoogleBackupManifest({ ...validManifest(), totalParts: 13 }), false);
});

test('rejects invalid backup id, digest and export timestamp', () => {
  assert.equal(isValidGoogleBackupManifest({ ...validManifest(), backupId: '../bad' }), false);
  assert.equal(isValidGoogleBackupManifest({ ...validManifest(), sha256: 'not-a-hash' }), false);
  assert.equal(isValidGoogleBackupManifest({ ...validManifest(), exportedAt: 'not-a-date' }), false);
});

test('rejects null, arrays and non-object manifests', () => {
  assert.equal(isValidGoogleBackupManifest(null), false);
  assert.equal(isValidGoogleBackupManifest([]), false);
  assert.equal(isValidGoogleBackupManifest('manifest'), false);
});


test('Google Apps Script diagnostics responds through the renderer JSONP callback', () => {
  const source = readFileSync(new URL('../google-apps-script/Code.gs', import.meta.url), 'utf8');
  const start = source.indexOf("if (p.action === 'diagnostics')");
  const end = source.indexOf("if (p.action === 'updateShopMetadata')", start);
  assert.ok(start >= 0 && end > start, 'diagnostics handler must exist before updateShopMetadata');
  const handler = source.slice(start, end);
  assert.match(source, /function jsonpOrJson\(payload, callback\)/);
  assert.match(handler, /jsonpOrJson\(unauthorized\('Unauthorized: API key mismatch'\),\s*p\.callback\)/);
  assert.match(handler, /jsonpOrJson\(ok\(diagnostics\),\s*p\.callback\)/);
  assert.match(handler, /jsonpOrJson\(fail\(diagnosticError\),\s*p\.callback\)/);
});


test('Google Apps Script restore errors use JSONP for the renderer callback', () => {
  const source = readFileSync(new URL('../google-apps-script/Code.gs', import.meta.url), 'utf8');
  for (const action of ['getLatestBackup', 'getBackupPart', 'hasBackupPart', 'verifyBackup', 'verifyRecentBackup']) {
    const start = source.indexOf(`if (p.action === '${action}')`);
    assert.ok(start >= 0, `${action} handler must exist`);
    const next = source.indexOf("\n  if (p.action ===", start + 1);
    const handler = source.slice(start, next < 0 ? undefined : next);
    assert.match(handler, /jsonpOrJson\(unauthorized\('Unauthorized: API key mismatch'\),\s*p\.callback\)/,
      `${action} API-key errors must reach JSONP clients`);
    if (['getLatestBackup', 'getBackupPart'].includes(action)) {
      assert.match(handler, /jsonpOrJson\(unauthorized\('Unauthorized'\),\s*p\.callback\)/,
        `${action} shop-proof errors must reach JSONP clients`);
    }
  }
});

test('Google Drive client and Apps Script deployment versions stay aligned', () => {
  const server = readFileSync(new URL('../google-apps-script/Code.gs', import.meta.url), 'utf8');
  const client = readFileSync(new URL('../src/lib/driveSync.ts', import.meta.url), 'utf8');
  const serverVersion = /var VERSION = '([^']+)'/.exec(server)?.[1];
  const clientVersion = /const EXPECTED_GOOGLE_SCRIPT_VERSION = '([^']+)'/.exec(client)?.[1];
  assert.ok(serverVersion, 'Apps Script must declare its API version');
  assert.ok(clientVersion, 'POS client must declare its expected API version');
  assert.equal(serverVersion, '3.3.4');
  assert.equal(clientVersion, serverVersion, 'POS and Apps Script versions must match');
});
