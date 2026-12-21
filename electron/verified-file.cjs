'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Save a recovery artifact beside its destination, fsync it, verify it before
 * replacement, then read the final path back and verify it again.
 */
async function saveVerifiedBuffer(targetPath, bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 1) throw new TypeError('Backup content must be a non-empty Buffer.');
  if (bytes.length > 256 * 1024 * 1024) throw new Error('Backup file exceeds the 256 MB safety limit.');

  const destination = path.resolve(targetPath);
  const directory = path.dirname(destination);
  const suffix = process.pid + '-' + crypto.randomUUID();
  const temporary = destination + '.partial-' + suffix;
  const previous = destination + '.previous-' + suffix;
  const expectedHash = sha256(bytes);
  let handle = null;
  let previousMoved = false;
  let newFileMoved = false;

  try {
    await fs.promises.access(directory);
    handle = await fs.promises.open(temporary, 'wx', 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;

    const staged = await fs.promises.readFile(temporary);
    if (staged.length !== bytes.length || sha256(staged) !== expectedHash) {
      throw new Error('Backup temporary-file verification failed.');
    }

    try {
      await fs.promises.rename(destination, previous);
      previousMoved = true;
    } catch (error) {
      if (error && error.code !== 'ENOENT') throw error;
    }

    await fs.promises.rename(temporary, destination);
    newFileMoved = true;
    const finalBytes = await fs.promises.readFile(destination);
    if (finalBytes.length !== bytes.length || sha256(finalBytes) !== expectedHash) {
      throw new Error('Saved backup read-back verification failed.');
    }

    if (previousMoved) await fs.promises.rm(previous, { force: true }).catch(() => {});
    return { fileName: path.basename(destination), size: finalBytes.length, sha256: expectedHash, verified: true };
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await fs.promises.rm(temporary, { force: true }).catch(() => {});
    let rollbackError;
    if (previousMoved) {
      if (newFileMoved) {
        try { await fs.promises.rm(destination, { force: true }); } catch (cleanupError) { rollbackError = cleanupError; }
      }
      try {
        await fs.promises.rename(previous, destination);
      } catch (restoreError) {
        rollbackError = restoreError;
      }
      if (rollbackError) {
        const originalMessage = error instanceof Error ? error.message : String(error);
        const rollbackMessage = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        throw new Error(`${originalMessage} The previous verified backup is preserved at "${previous}" because automatic rollback failed: ${rollbackMessage}`, { cause: error });
      }
    } else if (newFileMoved) {
      try {
        await fs.promises.rm(destination, { force: true });
      } catch (cleanupError) {
        const originalMessage = error instanceof Error ? error.message : String(error);
        const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        throw new Error(`${originalMessage} The unverified replacement could not be removed from "${destination}": ${cleanupMessage}`, { cause: error });
      }
    }
    throw error;
  }
}

module.exports = { saveVerifiedBuffer, sha256 };
