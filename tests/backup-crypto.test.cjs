const assert = require('node:assert/strict');
const test = require('node:test');
const { webcrypto } = require('node:crypto');

if (!globalThis.crypto) {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
}

const values = new Map();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(String(key), String(value)); },
    removeItem(key) { values.delete(String(key)); },
  },
});

let backupCrypto;
async function loadBackupCrypto() {
  if (!backupCrypto) backupCrypto = await import('../src/lib/backupCrypto.ts');
  return backupCrypto;
}

test('encrypted Drive backup round-trips with its shop Recovery Key', async () => {
  const { encryptBackupState, decryptBackupEnvelope, isEncryptedBackupEnvelope, getRecoveryKey } = await loadBackupCrypto();
  const state = {
    shopName: 'Nexfix Test Shop',
    products: [{ id: 'p-1', name: 'Test device', description: 'සිංහල පරීක්ෂණය' }],
  };

  const envelope = await encryptBackupState(state, 'shop-crypto-a', 'manual', '2026-11-12T10:00:00.000Z');
  assert.equal(envelope.v, 2);
  assert.equal(isEncryptedBackupEnvelope(envelope), true);
  assert.ok(getRecoveryKey('shop-crypto-a'));
  assert.deepEqual(await decryptBackupEnvelope(envelope), state);
});

test('shop-scoped Recovery Keys cannot decrypt another shop backup', async () => {
  const { encryptBackupState, decryptBackupEnvelope, ensureRecoveryKey, getRecoveryKey } = await loadBackupCrypto();
  const envelope = await encryptBackupState(
    { products: [{ id: 'private-shop-a' }] },
    'shop-crypto-a',
    'auto',
    '2026-11-12T10:01:00.000Z',
  );
  const keyA = getRecoveryKey('shop-crypto-a');
  const keyB = ensureRecoveryKey('shop-crypto-b');
  assert.ok(keyA);
  assert.ok(keyB);
  assert.notEqual(keyA, keyB);

  const relabelled = { ...envelope, shopId: 'shop-crypto-b' };
  await assert.rejects(
    () => decryptBackupEnvelope(relabelled),
    /Recovery Key is wrong or the encrypted backup is corrupted/,
  );
});

test('tampered encrypted backup ciphertext fails closed', async () => {
  const { encryptBackupState, decryptBackupEnvelope } = await loadBackupCrypto();
  const envelope = await encryptBackupState(
    { sales: [{ id: 'sale-tamper-test' }] },
    'shop-crypto-tamper',
    'manual',
    '2026-11-12T10:02:00.000Z',
  );
  const first = envelope.ciphertext[0];
  const tampered = {
    ...envelope,
    ciphertext: (first === 'A' ? 'B' : 'A') + envelope.ciphertext.slice(1),
  };

  await assert.rejects(
    () => decryptBackupEnvelope(tampered),
    /Recovery Key is wrong or the encrypted backup is corrupted/,
  );
});

test('invalid Recovery Key input does not replace the saved shop key', async () => {
  const { ensureRecoveryKey, getRecoveryKey, setRecoveryKey } = await loadBackupCrypto();
  const original = ensureRecoveryKey('shop-crypto-key-check');
  const result = setRecoveryKey('not-a-valid-256-bit-key', 'shop-crypto-key-check');

  assert.equal(result.ok, false);
  assert.equal(getRecoveryKey('shop-crypto-key-check'), original);
});


let portableBackupCrypto;
async function loadPortableBackupCrypto() {
  if (!portableBackupCrypto) portableBackupCrypto = await import('../src/lib/portableBackupCrypto.ts');
  return portableBackupCrypto;
}

test('portable local backup encrypts credential-bearing state and round-trips with its passphrase', async () => {
  const { encryptPortableBackup, decryptPortableBackup, isPortableBackupEnvelope } = await loadPortableBackupCrypto();
  const payload = {
    _meta: { app: 'Nexfix POS', version: 2, exportedAt: '2026-11-30T10:00:00.000Z', kind: 'manual' },
    state: {
      users: [{ id: 'admin-1', password: 'pbkdf2$private-hash' }],
      settings: { adminPinHash: 'pbkdf2$private-pin-hash' },
      products: [{ id: 'p-1', name: 'සිංහල item' }],
    },
  };
  const envelope = await encryptPortableBackup(payload, 'correct horse battery staple', payload._meta.exportedAt);
  const serialized = JSON.stringify(envelope);
  assert.equal(isPortableBackupEnvelope(envelope), true);
  assert.equal(serialized.includes('pbkdf2$private-hash'), false);
  assert.equal(serialized.includes('pbkdf2$private-pin-hash'), false);
  assert.deepEqual(await decryptPortableBackup(envelope, 'correct horse battery staple'), payload);
});

test('portable backup rejects a wrong passphrase and altered authenticated metadata', async () => {
  const { encryptPortableBackup, decryptPortableBackup } = await loadPortableBackupCrypto();
  const envelope = await encryptPortableBackup({ state: { products: [] } }, 'correct horse battery staple');
  await assert.rejects(
    () => decryptPortableBackup(envelope, 'wrong horse battery staple'),
    /passphrase is incorrect or the encrypted backup is damaged/,
  );
  await assert.rejects(
    () => decryptPortableBackup({ ...envelope, exportedAt: '2026-11-29T10:00:00.000Z' }, 'correct horse battery staple'),
    /passphrase is incorrect or the encrypted backup is damaged/,
  );
});

test('portable backup rejects weak passphrases and tampered ciphertext', async () => {
  const { encryptPortableBackup, decryptPortableBackup } = await loadPortableBackupCrypto();
  await assert.rejects(() => encryptPortableBackup({}, 'too-short'), /12–1024 characters/);
  const envelope = await encryptPortableBackup({ products: [{ id: 'p-1' }] }, 'correct horse battery staple');
  const bytes = Buffer.from(envelope.ciphertext, 'base64');
  bytes[0] ^= 1;
  await assert.rejects(
    () => decryptPortableBackup({ ...envelope, ciphertext: bytes.toString('base64') }, 'correct horse battery staple'),
    /passphrase is incorrect or the encrypted backup is damaged/,
  );
});

test('portable backup rejects malformed salt, IV and ciphertext metadata before PBKDF2', async () => {
  const { encryptPortableBackup, isPortableBackupEnvelope, decryptPortableBackup } = await loadPortableBackupCrypto();
  const envelope = await encryptPortableBackup({ products: [] }, 'correct horse battery staple');
  const malformed = [
    { ...envelope, salt: 'A'.repeat(24) },
    { ...envelope, iv: 'A'.repeat(15) },
    { ...envelope, ciphertext: envelope.ciphertext.slice(0, -1) },
    { ...envelope, exportedAt: 'x'.repeat(65) },
  ];
  for (const value of malformed) {
    assert.equal(isPortableBackupEnvelope(value), false);
    await assert.rejects(
      () => decryptPortableBackup(value, 'correct horse battery staple'),
      /Unsupported or invalid encrypted portable backup/,
    );
  }
});

test('portable backup rejects unsupported KDF parameters before deriving a key', async () => {
  const { encryptPortableBackup, decryptPortableBackup } = await loadPortableBackupCrypto();
  const envelope = await encryptPortableBackup({}, 'correct horse battery staple');
  await assert.rejects(
    () => decryptPortableBackup({ ...envelope, iterations: 1 }, 'correct horse battery staple'),
    /Unsupported or invalid encrypted portable backup/,
  );
});
