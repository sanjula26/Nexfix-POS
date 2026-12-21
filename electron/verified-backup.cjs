'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/**
 * Atomically save a backup beside its destination and verify the final bytes.
 * A previously existing file is restored if the new file fails verification.
 */
async function saveVerifiedFile({ targetPath, content }, dependencies = {}) {
  const fileSystem = dependencies.fileSystem || fs;
  const cryptoModule = dependencies.cryptoModule || crypto;
  if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath) || typeof content !== 'string') {
    throw new Error('Invalid backup save request.');
  }

  const expectedBytes = Buffer.byteLength(content, 'utf8');
  if (expectedBytes <= 0 || expectedBytes > 512 * 1024 * 1024) {
    throw new Error('Backup file size is outside the allowed range.');
  }
  const expectedHash = cryptoModule.createHash('sha256').update(content, 'utf8').digest('hex');
  const resolved = path.resolve(targetPath);
  const tempPath = resolved + '.partial-' + process.pid + '-' + cryptoModule.randomUUID();
  const previousPath = resolved + '.previous-' + process.pid + '-' + cryptoModule.randomUUID();
  let handle = null;
  let movedPrevious = false;
  let movedNewFile = false;

  try {
    handle = await fileSystem.promises.open(tempPath, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;

    if (fileSystem.existsSync(resolved)) {
      const existing = await fileSystem.promises.lstat(resolved);
      if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('The selected backup destination is not a regular file.');
      await fileSystem.promises.rename(resolved, previousPath);
      movedPrevious = true;
    }
    await fileSystem.promises.rename(tempPath, resolved);
    movedNewFile = true;

    const saved = await fileSystem.promises.readFile(resolved);
    const actualHash = cryptoModule.createHash('sha256').update(saved).digest('hex');
    if (saved.length !== expectedBytes || actualHash !== expectedHash) {
      throw new Error('Saved backup read-back verification failed.');
    }

    if (movedPrevious) {
      try { await fileSystem.promises.rm(previousPath, { force: true }); } catch { /* verified new file remains valid */ }
    }
    return { ok: true, bytes: expectedBytes, sha256: expectedHash };
  } catch (error) {
    try { if (handle) await handle.close(); } catch { /* close best-effort */ }
    try { await fileSystem.promises.rm(tempPath, { force: true }); } catch { /* cleanup best-effort */ }

    if (movedPrevious) {
      try {
        if (fileSystem.existsSync(resolved)) await fileSystem.promises.rm(resolved, { force: true });
        await fileSystem.promises.rename(previousPath, resolved);
      } catch (restoreError) {
        throw new Error((error?.message || String(error)) + ' The previous backup could not be restored automatically: ' + (restoreError?.message || String(restoreError)));
      }
    } else if (movedNewFile) {
      try { await fileSystem.promises.rm(resolved, { force: true }); } catch { /* failed new file is never reported as saved */ }
    }
    throw error;
  }
}

module.exports = { saveVerifiedFile };
