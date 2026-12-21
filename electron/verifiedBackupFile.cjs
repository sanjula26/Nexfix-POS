'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/**
 * Atomically save a user-selected backup file and verify the bytes read back.
 * The caller must obtain targetPath from Electron's native save dialog.
 */
function saveVerifiedFile({ targetPath, content }) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) throw new Error('A destination file is required.');
  if (typeof content !== 'string') throw new Error('Backup content must be text.');
  const bytes = Buffer.from(content, 'utf8');
  if (!bytes.length) throw new Error('Backup content is empty.');
  if (bytes.length > 250 * 1024 * 1024) throw new Error('Backup file is too large to save safely (maximum 250 MB).');

  const destination = path.resolve(targetPath);
  const suffix = `.partial-${process.pid}-${crypto.randomUUID()}`;
  const tempPath = destination + suffix;
  const previousPath = destination + `.previous-${process.pid}-${crypto.randomUUID()}`;
  const expectedHash = crypto.createHash('sha256').update(bytes).digest('hex');
  let movedPrevious = false;
  let committed = false;

  try {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const fd = fs.openSync(tempPath, 'wx', 0o600);
    try {
      let offset = 0;
      while (offset < bytes.length) offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    if (fs.existsSync(destination)) {
      fs.renameSync(destination, previousPath);
      movedPrevious = true;
    }
    fs.renameSync(tempPath, destination);
    committed = true;

    const readBack = fs.readFileSync(destination);
    const actualHash = crypto.createHash('sha256').update(readBack).digest('hex');
    if (readBack.length !== bytes.length || actualHash !== expectedHash) {
      throw new Error('Saved backup read-back verification failed.');
    }

    if (movedPrevious) {
      fs.rmSync(previousPath, { force: true });
      movedPrevious = false;
    }
    return { ok: true, size: readBack.length, sha256: actualHash };
  } catch (error) {
    if (committed) {
      try { fs.rmSync(destination, { force: true }); } catch {}
    }
    if (movedPrevious) {
      try {
        if (fs.existsSync(previousPath)) {
          fs.renameSync(previousPath, destination);
          movedPrevious = false;
        }
      } catch {
        // Preserve the previous backup at its recovery path if restoration fails.
      }
    }
    throw error;
  } finally {
    try { fs.rmSync(tempPath, { force: true }); } catch {}
    // Never delete previousPath here: if rollback failed it is the only
    // remaining copy of the user's prior verified backup.
  }
}

module.exports = { saveVerifiedFile };
