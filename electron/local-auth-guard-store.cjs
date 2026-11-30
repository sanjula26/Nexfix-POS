const fs = require('node:fs');
const path = require('node:path');

const MAX_LOCK_MS = 300_000;

function isValidStoredState(value, now = Date.now()) {
  if (!value || typeof value !== 'object' || value.version !== 1
    || !Number.isSafeInteger(value.failures) || value.failures < 0
    || !Number.isFinite(value.lockedUntil) || value.lockedUntil < 0) return false;
  if (value.pending !== null && value.pending !== undefined) {
    if (!value.pending || typeof value.pending.id !== 'string'
      || value.pending.id.length < 1 || value.pending.id.length > 128
      || !Number.isSafeInteger(value.pending.startedAt) || value.pending.startedAt < 0 || value.pending.startedAt > now) return false;
  }
  return true;
}

function createLocalAuthGuardStore(filePath, fsImpl = fs) {
  return {
    read(now = Date.now()) {
      try {
        if (!fsImpl.existsSync(filePath)) return {};
        const value = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
        if (!isValidStoredState(value, now)) throw new Error('Invalid local authentication guard state');
        return value;
      } catch {
        // Corrupt or unreadable persisted state must fail closed for a bounded period.
        return { version: 1, failures: 5, lockedUntil: now + MAX_LOCK_MS, pending: null };
      }
    },
    write(value) {
      const directory = path.dirname(filePath);
      fsImpl.mkdirSync(directory, { recursive: true });
      const temporaryPath = filePath + '.tmp';
      fsImpl.writeFileSync(temporaryPath, JSON.stringify(value), { encoding: 'utf8', mode: 0o600 });
      fsImpl.renameSync(temporaryPath, filePath);
    },
  };
}

module.exports = { createLocalAuthGuardStore, isValidStoredState, MAX_LOCK_MS };
