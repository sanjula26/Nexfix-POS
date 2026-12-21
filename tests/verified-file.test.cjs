'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { saveVerifiedBuffer, sha256 } = require('../electron/verified-file.cjs');

test('verified file writer saves bytes and reports the read-back SHA-256', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nexfix-backup-'));
  try {
    const destination = path.join(directory, 'manual-backup.json');
    const bytes = Buffer.from('encrypted recovery payload', 'utf8');
    const result = await saveVerifiedBuffer(destination, bytes);
    assert.equal(result.verified, true);
    assert.equal(result.size, bytes.length);
    assert.equal(result.sha256, sha256(bytes));
    assert.deepEqual(await fs.readFile(destination), bytes);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('verified file writer preserves the previous file if staging fails', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nexfix-backup-'));
  try {
    const destination = path.join(directory, 'manual-backup.json');
    const previous = Buffer.from('previous valid backup');
    await fs.writeFile(destination, previous);
    await assert.rejects(() => saveVerifiedBuffer(destination, Buffer.alloc(0)), /non-empty Buffer/);
    assert.deepEqual(await fs.readFile(destination), previous);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('verified file writer refuses a missing destination folder', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nexfix-backup-'));
  try {
    await assert.rejects(
      () => saveVerifiedBuffer(path.join(directory, 'missing', 'backup.json'), Buffer.from('payload')),
      /ENOENT/,
    );
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});


test('verified file writer replaces an existing backup only after a successful read-back', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nexfix-backup-'));
  try {
    const destination = path.join(directory, 'manual-backup.json');
    await fs.writeFile(destination, Buffer.from('old backup'));
    const replacement = Buffer.from('new encrypted backup');
    const result = await saveVerifiedBuffer(destination, replacement);
    assert.equal(result.verified, true);
    assert.deepEqual(await fs.readFile(destination), replacement);
    assert.equal(result.sha256, sha256(replacement));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});


test('verified file writer preserves the previous backup if read-back and rollback both fail', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nexfix-backup-'));
  const destination = path.join(directory, 'manual-backup.json');
  const originalReadFile = fs.readFile;
  const originalRename = fs.rename;
  const previous = Buffer.from('previous verified backup');
  try {
    await fs.writeFile(destination, previous);
    fs.readFile = async (file, ...args) => {
      if (path.resolve(String(file)) === path.resolve(destination)) {
        throw new Error('simulated final read-back failure');
      }
      return originalReadFile.call(fs, file, ...args);
    };
    fs.rename = async (from, to) => {
      if (String(from).includes('.previous-') && path.resolve(String(to)) === path.resolve(destination)) {
        throw new Error('simulated rollback failure');
      }
      return originalRename.call(fs, from, to);
    };

    await assert.rejects(
      () => saveVerifiedBuffer(destination, Buffer.from('unverified replacement')),
      error => error instanceof Error
        && error.message.includes('simulated final read-back failure')
        && error.message.includes('.previous-'),
    );
  } finally {
    fs.readFile = originalReadFile;
    fs.rename = originalRename;
  }

  try {
    const entries = await fs.readdir(directory);
    const recoveryName = entries.find(name => name.startsWith('manual-backup.json.previous-'));
    assert.ok(recoveryName, 'the prior verified backup must remain at its recovery path');
    assert.deepEqual(await fs.readFile(path.join(directory, recoveryName)), previous);
    assert.ok(!entries.includes('manual-backup.json'), 'the unverified replacement must not remain at the destination');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
