import assert from 'node:assert/strict';
import test from 'node:test';
import { clearLocalSessionAfterCredentialRestore } from '../src/lib/restoreSession.ts';
import {
  parseBackup,
  validateBackup,
  validateBackupForRestore,
  MAX_BACKUP_IMPORT_BYTES,
  validateBackupImportFileSizes,
} from '../src/lib/backupValidation.ts';

function validState(): Record<string, unknown> {
  return {
    products: [] as unknown[],
    customers: [] as unknown[],
    suppliers: [] as unknown[],
    sales: [] as unknown[],
    purchases: [] as unknown[],
    expenses: [] as unknown[],
    exchanges: [] as unknown[],
    users: [] as unknown[],
    audit: [] as unknown[],
    held: [] as unknown[],
    sessions: [] as unknown[],
    units: [] as unknown[],
    repairs: [] as unknown[],
    settings: {},
    permissions: {},
    counters: { bill: 0, po: 0, ex: 0, job: 0, quote: 0, claim: 0 },
  };
}

function validEnvelope(state: Record<string, unknown> = validState()) {
  return {
    _meta: {
      app: 'Nexfix POS',
      version: 2,
      exportedAt: '2026-11-12T10:00:00.000Z',
      kind: 'manual',
    },
    state,
  };
}

test('backup validation accepts a valid v2 POS backup', () => {
  assert.equal(validateBackup(validEnvelope()), true);
  const automatic = validEnvelope();
  (automatic._meta as unknown as Record<string, unknown>).kind = 'auto';
  assert.equal(validateBackup(automatic), true);
});

test('backup parsing accepts valid JSON and safely rejects malformed JSON', () => {
  const envelope = validEnvelope();
  assert.deepEqual(parseBackup(JSON.stringify(envelope)), envelope);
  assert.equal(parseBackup('{not-json'), null);
});

test('backup validation rejects unsupported metadata and malformed required collections', () => {
  const wrongVersion = validEnvelope();
  (wrongVersion._meta as unknown as Record<string, unknown>).version = 3;
  assert.equal(validateBackup(wrongVersion), false);

  const missingSales = validEnvelope();
  delete missingSales.state.sales;
  assert.equal(validateBackup(missingSales), false);
});

test('backup validation rejects duplicate record IDs and invalid counters', () => {
  const duplicateIds = validState();
  duplicateIds.products = [{ id: 'product-1' }, { id: 'product-1' }];
  assert.equal(validateBackup(validEnvelope(duplicateIds)), false);

  const invalidCounter = validState();
  (invalidCounter.counters as Record<string, number>).bill = -1;
  assert.equal(validateBackup(validEnvelope(invalidCounter)), false);
});

test('backup validation checks local user credentials, role and timestamp shape', () => {
  const validUser = validState();
  validUser.users = [{
    id: 'user-1',
    name: 'Admin',
    email: 'admin@example.test',
    password: 'pbkdf2-hash-placeholder',
    role: 'admin',
    active: true,
    createdAt: '2026-11-12T10:00:00.000Z',
  }];
  assert.equal(validateBackup(validEnvelope(validUser)), true);

  const invalidUser = validState();
  invalidUser.users = [{
    id: 'user-1',
    name: 'Admin',
    email: 'admin@example.test',
    role: 'owner',
    active: true,
    createdAt: 'not-a-date',
  }];
  assert.equal(validateBackup(validEnvelope(invalidUser)), false);
});

test('backup validation rejects malformed credit-payment and inventory-ledger entries', () => {
  const invalidCredit = validState();
  invalidCredit.customerCreditPayments = [{ id: 'credit-1' }];
  assert.equal(validateBackup(validEnvelope(invalidCredit)), false);

  const invalidLedger = validState();
  invalidLedger.inventoryTransactions = [{ id: 'tx-1' }];
  assert.equal(validateBackup(validEnvelope(invalidLedger)), false);
});

test('restore validation fills optional legacy collections without mutating the input', () => {
  const input = validEnvelope();
  const restored = validateBackupForRestore(input);

  for (const key of [
    'kitItems',
    'quotations',
    'warrantyClaims',
    'purchaseReturns',
    'supplierPayments',
    'customerCreditPayments',
    'inventoryTransactions',
    'grns',
    'reverseRequests',
  ]) {
    assert.deepEqual(restored.state[key], [], `expected ${key} to default to an empty array`);
  }
  assert.equal('kitItems' in input.state, false);
});

test('restore validation refuses invalid backups before restore can start', () => {
  assert.throws(
    () => validateBackupForRestore({ _meta: {}, state: {} }),
    /Invalid or unsupported Nexfix POS backup/,
  );
});


test('encrypted portable backup decrypts into a validated POS restore envelope', async () => {
  const { encryptPortableBackup, decryptPortableBackup } = await import('../src/lib/portableBackupCrypto.ts');
  const state = validState();
  state.users = [{
    id: 'admin-1',
    name: 'Admin',
    email: 'admin@example.test',
    password: 'pbkdf2$portable-user-hash',
    role: 'admin',
    active: true,
    createdAt: '2026-11-12T10:00:00.000Z',
  }];
  state.settings = { adminPinHash: 'pbkdf2$portable-pin-hash' };
  const payload = validEnvelope(state);
  const encrypted = await encryptPortableBackup(payload, 'correct horse battery staple', payload._meta.exportedAt);
  const decrypted = await decryptPortableBackup(encrypted, 'correct horse battery staple');
  const restored = validateBackupForRestore(decrypted);

  assert.deepEqual(restored.state.users, state.users);
  assert.equal(restored.state.settings.adminPinHash, 'pbkdf2$portable-pin-hash');
});

test('authenticated encrypted data with an invalid POS payload is rejected before restore validation completes', async () => {
  const { encryptPortableBackup, decryptPortableBackup } = await import('../src/lib/portableBackupCrypto.ts');
  const encrypted = await encryptPortableBackup({
    _meta: { app: 'Nexfix POS', version: 2, exportedAt: '2026-11-12T10:00:00.000Z', kind: 'manual' },
    state: { products: [], users: [] },
  }, 'correct horse battery staple');
  const decrypted = await decryptPortableBackup(encrypted, 'correct horse battery staple');

  assert.throws(
    () => validateBackupForRestore(decrypted),
    /Invalid or unsupported Nexfix POS backup/,
  );
});

test('full local credential restore clears the previous device session', () => {
  const local = new Map<string, string>([
    ['nexfix_session_v1', JSON.stringify({ userId: 'destination-admin' })],
    ['nexfix_session_started_v1', '12345'],
  ]);
  const session = new Map<string, string>([
    ['nexfix_session_v1', JSON.stringify({ userId: 'destination-admin' })],
    ['nexfix_prev_user', 'destination-admin'],
  ]);
  const fakeStorage = (values: Map<string, string>) => ({
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    clear: () => values.clear(),
    key: (index: number) => Array.from(values.keys())[index] ?? null,
    get length() { return values.size; },
  }) as Storage;
  const localDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const sessionDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const dispatchedEvents: string[] = [];
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: fakeStorage(local) });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: fakeStorage(session) });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    dispatchEvent: (event: Event) => { dispatchedEvents.push(event.type); return true; },
  } });
  try {
    clearLocalSessionAfterCredentialRestore();
    assert.equal(local.has('nexfix_session_v1'), false);
    assert.equal(local.has('nexfix_session_started_v1'), false);
    assert.equal(session.has('nexfix_session_v1'), false);
    assert.equal(session.has('nexfix_prev_user'), false);
    assert.deepEqual(dispatchedEvents, ['nexfix:local-session-revoked']);
  } finally {
    if (localDescriptor) Object.defineProperty(globalThis, 'localStorage', localDescriptor);
    else Reflect.deleteProperty(globalThis, 'localStorage');
    if (sessionDescriptor) Object.defineProperty(globalThis, 'sessionStorage', sessionDescriptor);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
    if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('backup import size guard rejects empty, oversized and aggregate selections before reading', () => {
  assert.throws(() => validateBackupImportFileSizes([]), /Select at least one backup file/);
  assert.throws(() => validateBackupImportFileSizes([{ name: 'empty.json', size: 0 }]), /empty or exceeds/);
  assert.throws(() => validateBackupImportFileSizes([{ name: 'large.json', size: MAX_BACKUP_IMPORT_BYTES + 1 }]), /empty or exceeds/);
  assert.throws(() => validateBackupImportFileSizes([
    { name: 'part-1', size: MAX_BACKUP_IMPORT_BYTES / 2 },
    { name: 'part-2', size: MAX_BACKUP_IMPORT_BYTES / 2 + 1 },
  ]), /total import limit/);
  assert.doesNotThrow(() => validateBackupImportFileSizes([{ name: 'backup.json', size: 1024 }]));
});

test('local credential restore fails closed when the previous session cannot be removed', () => {
  const localDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const sessionDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const events: string[] = [];
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { removeItem: () => { throw new Error('storage blocked'); } },
  });
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: { removeItem: () => {} },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { dispatchEvent: (event: Event) => { events.push(event.type); return true; } },
  });
  try {
    assert.throws(
      () => clearLocalSessionAfterCredentialRestore(),
      /Could not revoke the previous POS session/,
    );
    assert.deepEqual(events, []);
  } finally {
    if (localDescriptor) Object.defineProperty(globalThis, 'localStorage', localDescriptor);
    else Reflect.deleteProperty(globalThis, 'localStorage');
    if (sessionDescriptor) Object.defineProperty(globalThis, 'sessionStorage', sessionDescriptor);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
    if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
