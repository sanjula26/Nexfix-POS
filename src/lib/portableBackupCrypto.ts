/**
 * Passphrase-encrypted portable local backups.
 *
 * This format is deliberately separate from Google Drive's shop Recovery Key
 * format. The complete manual backup (including local accounts) is encrypted
 * with a user-controlled passphrase before it is written to disk.
 */
const FORMAT = 'nexfix-portable-backup';
const VERSION = 1;
const ITERATIONS = 600_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const MIN_PASSPHRASE_LENGTH = 12;
const MAX_PASSPHRASE_LENGTH = 1024;
const MAX_ENVELOPE_BYTES = 512 * 1024 * 1024;
const SALT_BASE64_PATTERN = /^[A-Za-z0-9+/]{22}==$/;
const IV_BASE64_PATTERN = /^[A-Za-z0-9+/]{16}$/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export interface PortableBackupEnvelope {
  format: typeof FORMAT;
  version: typeof VERSION;
  alg: 'AES-256-GCM';
  kdf: 'PBKDF2-SHA-256';
  iterations: typeof ITERATIONS;
  salt: string;
  iv: string;
  ciphertext: string;
  exportedAt: string;
}

function assertCrypto(): void {
  if (typeof crypto === 'undefined' || !crypto.subtle || !crypto.getRandomValues) {
    throw new Error('This device does not support secure portable backups.');
  }
}

function asBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
  if (!BASE64_PATTERN.test(value)) {
    throw new Error('Portable backup metadata is invalid.');
  }
  const binary = atob(value);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

function validatePassphrase(passphrase: string): void {
  if (typeof passphrase !== 'string'
    || passphrase.length < MIN_PASSPHRASE_LENGTH
    || passphrase.length > MAX_PASSPHRASE_LENGTH) {
    throw new Error('Backup passphrase must be 12–1024 characters.');
  }
}

function additionalData(exportedAt: string): Uint8Array {
  return new TextEncoder().encode(JSON.stringify([
    FORMAT, VERSION, 'AES-256-GCM', 'PBKDF2-SHA-256', ITERATIONS, exportedAt,
  ]));
}

async function deriveKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw', asBuffer(new TextEncoder().encode(passphrase)), 'PBKDF2', false, ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: asBuffer(salt), iterations: ITERATIONS, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export function isPortableBackupEnvelope(input: unknown): input is PortableBackupEnvelope {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const value = input as Record<string, unknown>;
  return value.format === FORMAT
    && value.version === VERSION
    && value.alg === 'AES-256-GCM'
    && value.kdf === 'PBKDF2-SHA-256'
    && value.iterations === ITERATIONS
    && typeof value.salt === 'string'
    && SALT_BASE64_PATTERN.test(value.salt)
    && typeof value.iv === 'string'
    && IV_BASE64_PATTERN.test(value.iv)
    && typeof value.ciphertext === 'string'
    && value.ciphertext.length >= 24
    && value.ciphertext.length <= MAX_ENVELOPE_BYTES
    && value.ciphertext.length % 4 === 0
    && typeof value.exportedAt === 'string'
    && value.exportedAt.length <= 64
    && Number.isFinite(Date.parse(value.exportedAt));
}

export async function encryptPortableBackup(
  payload: unknown,
  passphrase: string,
  exportedAt = new Date().toISOString(),
): Promise<PortableBackupEnvelope> {
  assertCrypto();
  validatePassphrase(passphrase);
  if (!Number.isFinite(Date.parse(exportedAt))) throw new Error('Backup export timestamp is invalid.');
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveKey(passphrase, salt);
  const serialized = JSON.stringify(payload);
  if (typeof serialized !== 'string') throw new Error('Backup data could not be serialized.');
  const plaintext = new TextEncoder().encode(serialized);
  const encodedCiphertextLength = Math.ceil((plaintext.byteLength + 16) / 3) * 4;
  if (encodedCiphertextLength > MAX_ENVELOPE_BYTES) {
    throw new Error('Backup is too large for the encrypted portable backup format.');
  }
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: asBuffer(iv), additionalData: asBuffer(additionalData(exportedAt)), tagLength: 128 },
    key,
    asBuffer(plaintext),
  );
  return {
    format: FORMAT,
    version: VERSION,
    alg: 'AES-256-GCM',
    kdf: 'PBKDF2-SHA-256',
    iterations: ITERATIONS,
    salt: toBase64(salt),
    iv: toBase64(iv),
    ciphertext: toBase64(new Uint8Array(ciphertext)),
    exportedAt,
  };
}

export async function decryptPortableBackup(
  input: unknown,
  passphrase: string,
): Promise<unknown> {
  assertCrypto();
  validatePassphrase(passphrase);
  if (!isPortableBackupEnvelope(input)) throw new Error('Unsupported or invalid encrypted portable backup.');
  try {
    const salt = fromBase64(input.salt);
    const iv = fromBase64(input.iv);
    const ciphertext = fromBase64(input.ciphertext);
    if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES || ciphertext.length < 16) {
      throw new Error('invalid encrypted backup bytes');
    }
    const key = await deriveKey(passphrase, salt);
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: asBuffer(iv), additionalData: asBuffer(additionalData(input.exportedAt)), tagLength: 128 },
      key,
      asBuffer(ciphertext),
    );
    return JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    throw new Error('Backup passphrase is incorrect or the encrypted backup is damaged. Restore was not performed.');
  }
}
