import assert from 'node:assert/strict';
import test from 'node:test';
import { createLocalAuthGuard, runLocalAuthAttempt } from '../src/lib/localAuthGuard.ts';

function createStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

test('browser fallback keeps cashier idle-unlock and shared admin attempt scopes separate', () => {
  const storage = createStorage();
  let now = 1_000;
  let id = 0;
  const admin = createLocalAuthGuard(storage, () => now, () => 'admin-' + (++id), 'admin');
  const cashier = createLocalAuthGuard(storage, () => now, () => 'cashier-' + (++id), 'session-unlock:cashier-1');
  for (let i = 0; i < 5; i++) {
    const attempt = admin.begin();
    assert.equal(attempt.ok, true);
    if (attempt.ok) assert.equal(admin.complete(attempt.attemptId, false), true);
    now += 1;
  }
  const adminBlocked = admin.begin();
  const cashierAllowed = cashier.begin();
  assert.equal(adminBlocked.ok, false);
  assert.equal(cashierAllowed.ok, true);
});

test('Electron bridge receives the exact scope and persists both success and failure results', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const calls: unknown[] = [];
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      nexfixDesktop: {
        isDesktop: true,
        beginLocalAuthAttempt: async (scope: string) => {
          calls.push(['begin', scope]);
          return { ok: true, attemptId: 'electron-attempt-1' };
        },
        completeLocalAuthAttempt: async (payload: unknown) => {
          calls.push(['complete', payload]);
          return { ok: true };
        },
      },
    },
  });
  try {
    const result = await runLocalAuthAttempt('session-unlock:cashier-1', async () => false);
    assert.deepEqual(result, { allowed: true, success: false, retryAfterMs: 0 });
    assert.deepEqual(calls, [
      ['begin', 'session-unlock:cashier-1'],
      ['complete', { scope: 'session-unlock:cashier-1', attemptId: 'electron-attempt-1', success: false }],
    ]);
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('a packaged desktop without the persistent IPC bridge fails closed', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { nexfixDesktop: { isDesktop: true } },
  });
  try {
    const result = await runLocalAuthAttempt('admin', () => true);
    assert.equal(result.allowed, false);
    assert.equal(result.success, false);
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('browser local guard fails closed when persistent storage cannot be written', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      localStorage: {
        getItem: () => null,
        setItem: () => { throw new Error('quota exceeded'); },
      },
    },
  });
  try {
    const result = await runLocalAuthAttempt('storage-failure-test', () => true);
    assert.equal(result.allowed, false);
    assert.equal(result.success, false);
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
