import assert from 'node:assert/strict';
import test from 'node:test';
import { createLocalAuthGuard, runLocalAuthAttempt } from '../src/lib/localAuthGuard.ts';
import { hashPin, hashPassword, verifyPassword, isLegacyPasswordHash, isPasswordHash } from '../src/lib/utils.ts';

function createHarness() {
  let raw: string | null = null;
  let time = 1_000;
  let id = 0;
  const storage = {
    getItem: (key: string) => key === 'nexfix_local_auth_guard_v1' ? raw : null,
    setItem: (key: string, value: string) => { if (key === 'nexfix_local_auth_guard_v1') raw = value; },
  };
  return {
    guard: createLocalAuthGuard(storage, () => time, () => 'attempt-' + (++id)),
    setTime: (next: number) => { time = next; },
    getRaw: () => raw,
    setRaw: (next: string | null) => { raw = next; },
  };
}

test('local auth guard applies exponential lockout after five failed attempts', () => {
  const h = createHarness();
  for (let i = 0; i < 5; i++) {
    const attempt = h.guard.begin();
    assert.equal(attempt.ok, true);
    if (attempt.ok) assert.equal(h.guard.complete(attempt.attemptId, false), true);
  }
  const blocked = h.guard.begin();
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.retryAfterMs, 15_000);
});

test('successful verification resets the persisted failure counter', () => {
  const h = createHarness();
  for (let i = 0; i < 5; i++) {
    const attempt = h.guard.begin();
    if (attempt.ok) h.guard.complete(attempt.attemptId, false);
  }
  h.setTime(16_000);
  const valid = h.guard.begin();
  assert.equal(valid.ok, true);
  if (valid.ok) h.guard.complete(valid.attemptId, true);
  const next = h.guard.begin();
  assert.equal(next.ok, true);
  assert.match(h.getRaw() || '', /"failures":0/);
});

test('a second concurrent prompt cannot start while a verification is pending', () => {
  const h = createHarness();
  const first = h.guard.begin();
  const second = h.guard.begin();
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.retryAfterMs, 30_000);
});

test('a pending verification from before reload is counted after its lease expires', () => {
  const h = createHarness();
  const first = h.guard.begin();
  assert.equal(first.ok, true);
  h.setTime(31_001);
  const second = h.guard.begin();
  assert.equal(second.ok, true);
  assert.match(h.getRaw() || '', /"failures":1/);
});

test('browser guard rejects forged future lockouts and pending leases with a bounded repair lock', () => {
  const h = createHarness();
  h.setRaw(JSON.stringify({
    version: 1,
    failures: 5,
    lockedUntil: Number.MAX_SAFE_INTEGER,
    pending: { id: 'future', startedAt: 9_999_999 },
  }));
  const blocked = h.guard.begin();
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.retryAfterMs, 300_000);
  const repaired = JSON.parse(h.getRaw() || '{}');
  assert.equal(repaired.lockedUntil, 301_000);
  assert.equal(repaired.pending, null);
});

test('corrupt browser guard state fails closed instead of resetting attempts', () => {
  const h = createHarness();
  h.setRaw('{broken');
  const blocked = h.guard.begin();
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.retryAfterMs, 300_000);
});



test('Admin and cashier idle-unlock guards keep independent persistent failure counters', () => {
  const values = new Map<string, string>();
  let now = 10_000;
  let id = 0;
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  const nextId = () => 'scoped-attempt-' + (++id);
  const admin = createLocalAuthGuard(storage, () => now, nextId, 'nexfix_local_auth_guard_v1');
  const cashier = createLocalAuthGuard(storage, () => now, nextId, 'nexfix_local_auth_guard_v1_cashier-unlock');

  for (let i = 0; i < 5; i++) {
    const attempt = cashier.begin();
    assert.equal(attempt.ok, true);
    if (attempt.ok) assert.equal(cashier.complete(attempt.attemptId, false), true);
  }
  const cashierBlocked = cashier.begin();
  assert.equal(cashierBlocked.ok, false);
  if (!cashierBlocked.ok) assert.equal(cashierBlocked.retryAfterMs, 15_000);

  // Five failed cashier-session attempts must not consume the Admin budget.
  const adminAllowed = admin.begin();
  assert.equal(adminAllowed.ok, true);
  if (adminAllowed.ok) admin.complete(adminAllowed.attemptId, true);
  const cashierStillBlocked = cashier.begin();
  assert.equal(cashierStillBlocked.ok, false);

  // The original Admin storage key is retained for backward compatibility.
  assert.equal(values.has('nexfix_local_auth_guard_v1'), true);
  assert.equal(values.has('nexfix_local_auth_guard_v1_cashier-unlock'), true);
  now += 15_000;
  const cashierAfterCooldown = cashier.begin();
  assert.equal(cashierAfterCooldown.ok, true);
});


test('legacy admin PIN hashes verify for migration and new PIN hashes use salted PBKDF2', async () => {
  const legacy = hashPin('old-admin-pin-123');
  assert.equal(isLegacyPasswordHash(legacy), true);
  assert.equal(verifyPassword('old-admin-pin-123', legacy), true);
  const migrated = hashPassword('new-admin-pin-123');
  assert.equal(isPasswordHash(migrated), true);
  assert.equal(isLegacyPasswordHash(migrated), false);
  assert.equal(verifyPassword('new-admin-pin-123', migrated), true);
  assert.equal(verifyPassword('wrong-admin-pin', migrated), false);
});


test('packaged Electron authentication fails closed instead of falling back when its IPC bridge is incomplete', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  let verificationCalled = false;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { nexfixDesktop: { isDesktop: true } },
  });
  try {
    const result = await runLocalAuthAttempt(() => {
      verificationCalled = true;
      return true;
    });
    assert.deepEqual(result, { allowed: false, success: false, retryAfterMs: 300_000 });
    assert.equal(verificationCalled, false, 'credential verification must not start without the persistent Electron guard');
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});


test('two cashier accounts have independent browser-side lockout counters', () => {
  const values = new Map<string, string>();
  let now = 20_000;
  let id = 0;
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  const nextId = () => 'per-cashier-' + (++id);
  const firstCashier = createLocalAuthGuard(storage, () => now, nextId, 'nexfix_local_auth_guard_v1_cashier-unlock:cashier-1');
  const secondCashier = createLocalAuthGuard(storage, () => now, nextId, 'nexfix_local_auth_guard_v1_cashier-unlock:cashier-2');

  for (let i = 0; i < 5; i++) {
    const attempt = firstCashier.begin();
    assert.equal(attempt.ok, true);
    if (attempt.ok) assert.equal(firstCashier.complete(attempt.attemptId, false), true);
  }
  const blockedFirst = firstCashier.begin();
  const allowedSecond = secondCashier.begin();
  assert.equal(blockedFirst.ok, false);
  assert.equal(allowedSecond.ok, true);
  assert.equal(values.has('nexfix_local_auth_guard_v1_cashier-unlock:cashier-1'), true);
  assert.equal(values.has('nexfix_local_auth_guard_v1_cashier-unlock:cashier-2'), true);
  now += 15_000;
  assert.equal(firstCashier.begin().ok, true);
});


test('Admin credential fallback shares the same persistent budget across different cashier sessions', () => {
  const values = new Map<string, string>();
  const now = 30_000;
  let id = 0;
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  const nextId = () => 'shared-admin-' + (++id);
  const fallbackFromCashierOne = createLocalAuthGuard(storage, () => now, nextId, 'nexfix_local_auth_guard_v1');
  const fallbackFromCashierTwo = createLocalAuthGuard(storage, () => now, nextId, 'nexfix_local_auth_guard_v1');

  for (let i = 0; i < 5; i++) {
    const attempt = fallbackFromCashierOne.begin();
    assert.equal(attempt.ok, true);
    if (attempt.ok) assert.equal(fallbackFromCashierOne.complete(attempt.attemptId, false), true);
  }
  const blockedFromSecondCashier = fallbackFromCashierTwo.begin();
  assert.equal(blockedFromSecondCashier.ok, false);
  if (!blockedFromSecondCashier.ok) assert.equal(blockedFromSecondCashier.retryAfterMs, 15_000);
  assert.equal(values.has('nexfix_local_auth_guard_v1'), true, 'all Admin fallback attempts must share the Admin storage key');
});
