const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  beginLocalAuthAttempt,
  completeLocalAuthAttempt,
  normalizeState,
} = require('../electron/local-auth-guard.cjs');
const { createLocalAuthGuardStore } = require('../electron/local-auth-guard-store.cjs');

function failAttempt(state, now, id) {
  const begun = beginLocalAuthAttempt(state, now, id);
  assert.equal(begun.result.ok, true);
  return completeLocalAuthAttempt(begun.state, id, false, now).state;
}

test('local admin guard applies exponential backoff and caps it at five minutes', () => {
  let state = {};
  for (let i = 1; i <= 5; i++) state = failAttempt(state, 1_000 + i, 'attempt-' + i);
  assert.equal(state.lockedUntil, 16_005);
  const blocked = beginLocalAuthAttempt(state, 2_000, 'attempt-6');
  assert.equal(blocked.result.ok, false);
  assert.equal(blocked.result.retryAfterMs, 14_005);
});

test('a successful credential check clears the persisted attempt history', () => {
  let state = {};
  for (let i = 1; i <= 5; i++) state = failAttempt(state, i, 'attempt-' + i);
  const begin = beginLocalAuthAttempt(state, state.lockedUntil, 'valid');
  assert.equal(begin.result.ok, true);
  const result = completeLocalAuthAttempt(begin.state, 'valid', true, state.lockedUntil);
  assert.deepEqual(result.state, { version: 1, failures: 0, lockedUntil: 0, pending: null });
});

test('concurrent attempts are blocked while a credential verification is pending', () => {
  const first = beginLocalAuthAttempt({}, 5_000, 'first');
  const second = beginLocalAuthAttempt(first.state, 5_001, 'second');
  assert.equal(first.result.ok, true);
  assert.equal(second.result.ok, false);
  assert.equal(second.result.retryAfterMs, 29_999);
});

test('an interrupted verification is counted after its pending lease expires', () => {
  const first = beginLocalAuthAttempt({}, 10_000, 'interrupted');
  const next = beginLocalAuthAttempt(first.state, 40_001, 'retry');
  assert.equal(next.result.ok, true);
  assert.equal(next.state.failures, 1);
  assert.equal(next.state.pending.id, 'retry');
});

test('completion requires the active attempt id and a boolean result', () => {
  const first = beginLocalAuthAttempt({}, 100, 'active');
  assert.deepEqual(completeLocalAuthAttempt(first.state, 'other', true, 101).result, { ok: false });
  assert.deepEqual(completeLocalAuthAttempt(first.state, 'active', 'true', 101).result, { ok: false });
});

test('future and oversized persisted timestamps cannot create an unbounded lockout', () => {
  const now = 10_000;
  const normalized = normalizeState({
    version: 1,
    failures: Number.MAX_SAFE_INTEGER,
    lockedUntil: Number.MAX_SAFE_INTEGER,
    pending: { id: 'future', startedAt: Number.MAX_SAFE_INTEGER },
  }, now);
  assert.equal(normalized.lockedUntil, now + 300_000);
  assert.equal(normalized.pending.startedAt, now - 30_000);
  const next = beginLocalAuthAttempt(normalized, now + 300_000, 'new');
  assert.equal(next.result.ok, true);
  assert.equal(next.state.failures, 1000);
});

test('guard state survives app restart and retains the pending-attempt lease', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexfix-auth-'));
  const filePath = path.join(directory, 'local-auth-guard.json');
  try {
    const firstStore = createLocalAuthGuardStore(filePath);
    const first = beginLocalAuthAttempt(firstStore.read(1_000), 1_000, 'persisted');
    firstStore.write(first.state);
    const restartedStore = createLocalAuthGuardStore(filePath);
    const duringLease = beginLocalAuthAttempt(restartedStore.read(2_000), 2_000, 'second');
    assert.equal(duringLease.result.ok, false);
    assert.equal(duringLease.result.retryAfterMs, 29_000);
    const afterLease = beginLocalAuthAttempt(restartedStore.read(32_000), 32_000, 'second');
    assert.equal(afterLease.result.ok, true);
    assert.equal(afterLease.state.failures, 1);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('corrupt stored JSON fails closed but only for a bounded five-minute period', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexfix-auth-corrupt-'));
  const filePath = path.join(directory, 'local-auth-guard.json');
  try {
    fs.writeFileSync(filePath, '{bad json');
    const store = createLocalAuthGuardStore(filePath);
    const state = store.read(50_000);
    assert.equal(state.failures, 5);
    assert.equal(state.lockedUntil, 350_000);
    const attempt = beginLocalAuthAttempt(state, 50_001, 'blocked');
    assert.equal(attempt.result.ok, false);
    store.write(attempt.state);
    assert.equal(createLocalAuthGuardStore(filePath).read(60_000).lockedUntil, 350_000);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('unwritable guard storage rejects persistence rather than granting access', () => {
  const failingFs = {
    existsSync: () => false,
    readFileSync: () => '',
    mkdirSync: () => { throw new Error('disk unavailable'); },
    writeFileSync: () => { throw new Error('disk unavailable'); },
    renameSync: () => { throw new Error('disk unavailable'); },
  };
  const store = createLocalAuthGuardStore('/unwritable/local-auth-guard.json', failingFs);
  const attempt = beginLocalAuthAttempt(store.read(10_000), 10_000, 'attempt');
  assert.equal(attempt.result.ok, true);
  assert.throws(() => store.write(attempt.state), /disk unavailable/);
});


test('future pending leases in the Electron guard file are treated as corruption, not a permanent lock', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nexfix-auth-future-'));
  const filePath = path.join(directory, 'local-auth-guard.json');
  try {
    fs.writeFileSync(filePath, JSON.stringify({
      version: 1,
      failures: 0,
      lockedUntil: 0,
      pending: { id: 'forged-future-lease', startedAt: 9_999_999 },
    }));
    const store = createLocalAuthGuardStore(filePath);
    const state = store.read(50_000);
    assert.equal(state.failures, 5);
    assert.equal(state.lockedUntil, 350_000);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
