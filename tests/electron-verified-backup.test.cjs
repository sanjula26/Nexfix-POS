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

test('keeps the previous backup at its recovery path if read-back and rollback both fail', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexfix-backup-'));
  const targetPath = path.join(dir, 'backup.json');
  const originalReadFileSync = fs.readFileSync;
  const originalRenameSync = fs.renameSync;
  try {
    fs.writeFileSync(targetPath, 'previous-good-backup');
    fs.readFileSync = function (file, ...args) {
      if (path.resolve(String(file)) === path.resolve(targetPath)) {
        throw new Error('simulated read-back failure');
      }
      return originalReadFileSync.call(this, file, ...args);
    };
    fs.renameSync = function (from, to) {
      if (String(from).includes('.previous-') && path.resolve(String(to)) === path.resolve(targetPath)) {
        throw new Error('simulated rollback failure');
      }
      return originalRenameSync.call(this, from, to);
    };

    assert.throws(
      () => saveVerifiedFile({ targetPath, content: 'replacement-backup' }),
      /simulated read-back failure/i,
    );
  } finally {
    fs.readFileSync = originalReadFileSync;
    fs.renameSync = originalRenameSync;
  }

  try {
    const remaining = fs.readdirSync(dir);
    const recoveryFile = remaining.find(name => name.startsWith('backup.json.previous-'));
    assert.ok(recoveryFile, 'previous verified backup must remain available for manual recovery');
    assert.equal(fs.readFileSync(path.join(dir, recoveryFile), 'utf8'), 'previous-good-backup');
    assert.ok(!remaining.includes('backup.json'), 'unverified replacement must not remain at the destination');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
