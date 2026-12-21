'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { saveVerifiedFile } = require('../electron/verifiedBackupFile.cjs');

test('saves a backup atomically and verifies exact read-back bytes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexfix-backup-'));
  try {
    const targetPath = path.join(dir, 'backup.json');
    const content = JSON.stringify({ state: { sales: [{ id: 'sale-1' }] } });
    const result = saveVerifiedFile({ targetPath, content });
    const readBack = fs.readFileSync(targetPath);
    assert.equal(result.ok, true);
    assert.equal(result.size, Buffer.byteLength(content));
    assert.equal(result.sha256, crypto.createHash('sha256').update(content).digest('hex'));
    assert.equal(readBack.toString('utf8'), content);
    assert.deepEqual(fs.readdirSync(dir), ['backup.json']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preserves an existing backup if a new write cannot be prepared', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexfix-backup-'));
  try {
    const targetPath = path.join(dir, 'backup.json');
    fs.writeFileSync(targetPath, 'previous-good-backup');
    assert.throws(() => saveVerifiedFile({ targetPath, content: '' }), /empty/i);
    assert.equal(fs.readFileSync(targetPath, 'utf8'), 'previous-good-backup');
    assert.deepEqual(fs.readdirSync(dir), ['backup.json']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

