/** Direct Google Drive backup integration for Nexfix POS.
 * POS -> Google Apps Script Web App -> dedicated Google Drive folder.
 * Business-state encryption happens in the browser before anything is uploaded.
 */

import {
  decryptBackupEnvelope,
  encryptBackupState,
  isEncryptedBackupEnvelope,
  sha256Hex,
  ensureRecoveryKey,
} from './backupCrypto';
import { ensureCloudShop, getCloudDriveBackupShopId } from './cloudSync';
import { isValidGoogleBackupManifest, type GoogleBackupManifest } from './backupManifest';
import { withCloudActivity } from './cloudActivity';

const URL_KEY = 'nexfix_google_script_url_v2';
const ENABLED_KEY = 'nexfix_google_sync_enabled';
const BUILT_IN_SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbxnw_0ADWQEKVFN5JF1nwu2ly11mgP2tOiyP0A0EGKvIhNLZfblm_AoPAOpT8Se9RvB/exec';
const EXPECTED_GOOGLE_SCRIPT_VERSION = '3.3.5';
let cachedGoogleHealth: { checkedAt: number; health: GoogleScriptHealth | null } | null = null;
// This is a transport credential, not a frontend secret. Any value compiled
// into an Electron/Vite bundle can be extracted; Apps Script still rejects
// requests that do not present the configured Script Property value.
const BACKUP_API_KEY = (import.meta.env?.VITE_GOOGLE_BACKUP_API_KEY || '').trim();
const SHOP_KEY = 'nexfix_cloud_shop_id';
const DRIVE_SHOP_KEY = 'nexfix_drive_shop_id';
const DRIVE_SHOP_OVERRIDE_KEY = 'nexfix_drive_shop_id_override';
const CLOUD_SAFE_MARKER = '__nexfixCloudSafe';
const SINGLE_LIMIT_BYTES = 1.5 * 1024 * 1024; // 1.5 MB — safer for form POST to Apps Script
const PART_SIZE_BYTES = 6 * 1024 * 1024;
const DRIVE_ARTIFACT_CONFIRMATION_WINDOW_MS = 15 * 60 * 1000;

function isAllowedScriptUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'script.google.com'
      && /^\/macros\/s\/[^/]+\/(?:exec|dev)\/?$/.test(url.pathname);
  } catch { return false; }
}

export function getGoogleScriptUrl(): string {
  return isAllowedScriptUrl(BUILT_IN_SCRIPT_URL) ? BUILT_IN_SCRIPT_URL : '';
}

export function setGoogleScriptUrl(_url: string): void {
  try { localStorage.removeItem(URL_KEY); } catch { /* ignore */ }
}

export function isGoogleSyncEnabled(): boolean {
  return isAllowedScriptUrl(BUILT_IN_SCRIPT_URL) && !!BACKUP_API_KEY;
}

export function setGoogleSyncEnabled(_on: boolean): void {
  try { localStorage.removeItem(ENABLED_KEY); } catch { /* ignore */ }
}

export function getLocalShopId(): string {
  try {
    const recoveryOverride = (localStorage.getItem(DRIVE_SHOP_OVERRIDE_KEY) || '').trim();
    if (recoveryOverride.length > 0 && recoveryOverride.length <= 100 && SHOP_ID_PATTERN.test(recoveryOverride)) return recoveryOverride;
    // Once a Drive shop identity exists, it is the stable backup partition for
    // this browser. Prefer it over a later/different cloud shop id so the
    // scoped Recovery Key remains paired with the same Drive authorization.
    const existingDriveId = (localStorage.getItem(DRIVE_SHOP_KEY) || '').trim();
    if (existingDriveId.length > 0 && existingDriveId.length <= 100) return existingDriveId;
    const cloudId = (localStorage.getItem(SHOP_KEY) || '').trim();
    if (cloudId.length > 0 && cloudId.length <= 100) return cloudId;

    let driveId = '';
    try {
      if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) driveId = `drive-${crypto.randomUUID()}`;
    } catch { /* ignore */ }
    if (!driveId) driveId = `drive-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    localStorage.setItem(DRIVE_SHOP_KEY, driveId);
    return driveId;
  } catch { return ''; }
}

async function resolveAuthorizedBackupShopId(): Promise<string> {
  // An explicit recovery override is the operator's deliberate instruction to
  // reconnect this PC to an existing Drive shop partition. The server-side
  // SHOP_AUTH proof remains authoritative, so an override cannot access a
  // different shop unless the matching Recovery Key is also supplied.
  const override = (localStorage.getItem(DRIVE_SHOP_OVERRIDE_KEY) || '').trim();
  if (override && SHOP_ID_PATTERN.test(override)) return override;

  // A previously provisioned Drive shop is the stable backup identity.
  // Keep it paired with its local scoped Recovery Key. The server-side
  // SHOP_AUTH proof still rejects an incorrect key or cross-shop identity.
  const existingDriveId = (localStorage.getItem(DRIVE_SHOP_KEY) || '').trim();
  if (existingDriveId && SHOP_ID_PATTERN.test(existingDriveId)) return existingDriveId;

  // New/provisioned installations use the authenticated cloud shop identity.
  const cloud = await ensureCloudShop('Nexfix Shop');
  if (cloud.ok && cloud.shopId) {
    const cloudShopId = String(cloud.shopId).trim();
    const mapping = await getCloudDriveBackupShopId(cloudShopId);
    if (!mapping.ok) throw new Error(mapping.error || 'Cloud-to-Drive shop identity could not be verified.');
    if (mapping.shopId) {
      const savedMapping = setExistingDriveShopId(mapping.shopId, false);
      if (!savedMapping.ok) throw new Error(savedMapping.error || 'Could not save the Cloud-linked Drive Shop ID.');
      return mapping.shopId;
    }
    return cloudShopId;
  }

  const legacy = getLocalShopId();
  if (legacy) return legacy;
  throw new Error(cloud.error || 'Cloud shop membership is not provisioned for this POS.');
}

/** Resolve the canonical Drive shop identity without generating a Recovery Key. */
export async function resolveDriveShopId(): Promise<string> {
  return resolveAuthorizedBackupShopId();
}

export function getDriveShopId(): string {
  try {
    return (
      localStorage.getItem(DRIVE_SHOP_OVERRIDE_KEY)
      || localStorage.getItem(DRIVE_SHOP_KEY)
      || localStorage.getItem(SHOP_KEY)
      || ''
    ).trim();
  } catch { return ''; }
}

export function adoptBackupShopId(input: string): { ok: boolean; error?: string } {
  return setExistingDriveShopId(input, true);
}

const SHOP_ID_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/;

export function setExistingDriveShopId(input: string, recoveryOverride = true): { ok: boolean; error?: string } {
  const value = input.trim();
  if (!value) return { ok: false, error: 'Shop Backup ID is required' };
  if (value.length > 100 || !SHOP_ID_PATTERN.test(value)) {
    return { ok: false, error: 'Shop Backup ID must be 1–100 characters: letters, numbers, dot, underscore, colon, or hyphen.' };
  }
  try {
    const previousDriveId = localStorage.getItem(DRIVE_SHOP_KEY);
    const previousOverrideId = localStorage.getItem(DRIVE_SHOP_OVERRIDE_KEY);
    try {
      localStorage.setItem(DRIVE_SHOP_KEY, value);
      if (recoveryOverride) localStorage.setItem(DRIVE_SHOP_OVERRIDE_KEY, value);
      return { ok: true };
    } catch {
      // localStorage writes are not transactional. If the second key fails,
      // restore the first key so a reconnect cannot leave a half-updated shop ID.
      try {
        if (previousDriveId === null) localStorage.removeItem(DRIVE_SHOP_KEY);
        else localStorage.setItem(DRIVE_SHOP_KEY, previousDriveId);
        if (recoveryOverride) {
          if (previousOverrideId === null) localStorage.removeItem(DRIVE_SHOP_OVERRIDE_KEY);
          else localStorage.setItem(DRIVE_SHOP_OVERRIDE_KEY, previousOverrideId);
        }
      } catch {
        return { ok: false, error: 'Could not save Shop Backup ID, and the previous ID could not be fully restored. Do not start a backup until the shop identity is checked.' };
      }
      return { ok: false, error: 'Could not save Shop Backup ID on this browser. The previous ID was restored.' };
    }
  } catch {
    return { ok: false, error: 'Could not access Shop Backup ID storage on this browser.' };
  }
}

function makeRequestId(): string {
  try {
    if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  } catch { /* ignore */ }
  return `nexfix-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function makeBackupId(): string {
  try {
    if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  } catch { /* ignore */ }
  return `backup-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function sanitizeCloudState(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const state = input as Record<string, unknown>;
  const safeState: Record<string, unknown> = { ...state, users: [] };
  if (state.settings && typeof state.settings === 'object' && !Array.isArray(state.settings)) {
    safeState.settings = { ...(state.settings as Record<string, unknown>), adminPinHash: '' };
  }
  return safeState;
}

export function isCloudSafeBackup(input: unknown): boolean {
  return !!input && typeof input === 'object' && !Array.isArray(input)
    && (input as Record<string, unknown>)[CLOUD_SAFE_MARKER] === true;
}

function getDayKey(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/**
 * Split a JSON string into UTF-8 byte-safe chunks.
 * JavaScript string length is UTF-16 code units, so slicing by character count
 * can exceed the Apps Script Drive part-size limit when the payload contains
 * non-ASCII shop/product/customer text.
 */
function splitUtf8Chunks(value: string, maxBytes: number): string[] {
  const chunks: string[] = [];
  let start = 0;
  let bytes = 0;
  let index = 0;

  while (index < value.length) {
    const codePoint = value.codePointAt(index) ?? 0;
    const width = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    if (bytes > 0 && bytes + width > maxBytes) {
      chunks.push(value.slice(start, index));
      start = index;
      bytes = 0;
    }
    bytes += width;
    index += codePoint > 0xffff ? 2 : 1;
  }

  if (start < value.length) chunks.push(value.slice(start));
  return chunks;
}

interface GoogleBackupPostResult { ok: boolean; error?: string; retryAfterSeconds?: number; }

export interface GoogleScriptHealth { ok: boolean; version?: string; message?: string; }

async function fetchLatestGoogleBackupArtifact(timeoutMs = 10000): Promise<{
  shopId: string;
  shopPartition: string;
  backupId: string;
  exportedAt: string;
} | null> {
  try {
    const shopId = await resolveAuthorizedBackupShopId();
    if (!shopId || !BACKUP_API_KEY) return null;
    const recoveryKey = ensureRecoveryKey(shopId);
    const shopProof = await sha256Hex(`${recoveryKey}:${shopId}`);
    const url = new URL(getGoogleScriptUrl());
    url.searchParams.set('action', 'getLatestBackup');
    url.searchParams.set('shopId', shopId);
    url.searchParams.set('requestId', makeRequestId());
    url.searchParams.set('shopProof', shopProof);
    url.searchParams.set('apiKey', BACKUP_API_KEY);
    const result = await getJsonp<{
      ok?: boolean;
      backup?: {
        timestamp?: unknown;
        shopId?: unknown;
        shopPartition?: unknown;
        backupId?: unknown;
      };
    }>(url, timeoutMs);
    const backup = result?.ok === true ? result.backup : undefined;
    if (!backup || String(backup.shopId || '') !== shopId || typeof backup.shopPartition !== 'string') return null;
    return {
      shopId,
      shopPartition: String(backup.shopPartition),
      backupId: String(backup.backupId || ''),
      exportedAt: String(backup.timestamp || ''),
    };
  } catch (error) {
    console.warn('[Google Backup] latest Drive artifact metadata check failed', error);
    return null;
  }
}

async function verifyRecentGoogleBackup(shopId: string, body: Record<string, unknown>): Promise<boolean> {
  try {
    const url = new URL(getGoogleScriptUrl());
    url.searchParams.set('action', 'verifyBackup');
    url.searchParams.set('shopId', shopId);
    url.searchParams.set('requestId', makeRequestId());
    url.searchParams.set('shopProof', String(body.shopProof || ''));
    url.searchParams.set('backupId', String(body.backupId || ''));
    url.searchParams.set('exportedAt', String(body.exportedAt || ''));
    url.searchParams.set('dayKey', String(body.dayKey || ''));
    if (String(body.partName || '')) url.searchParams.set('partName', String(body.partName));
    url.searchParams.set('apiKey', BACKUP_API_KEY);
    const result = await getJsonp<{ ok?: boolean; action?: string }>(url, 10000);
    if (result?.ok === true && result.action === 'backupState') return true;
  } catch { /* continue */ }

  if (String(body.format || '') === 'encrypted-part') {
    try {
      const url = new URL(getGoogleScriptUrl());
      url.searchParams.set('action', 'hasBackupPart');
      url.searchParams.set('shopId', shopId);
      url.searchParams.set('requestId', makeRequestId());
      url.searchParams.set('shopProof', String(body.shopProof || ''));
      url.searchParams.set('backupId', String(body.backupId || ''));
      url.searchParams.set('partName', String(body.partName || ''));
      url.searchParams.set('apiKey', BACKUP_API_KEY);
      const result = await getJsonp<{ ok?: boolean; exists?: boolean }>(url, 10000);
      if (result?.ok === true && result.exists === true) return true;
    } catch { /* continue */ }
  }

  // Compatibility path for older live deployments: query only the latest
  // shop-scoped artifact metadata. Do NOT use fetchLatestGoogleBackup() here
  // because that path downloads/decrypts the backup and can fail for reasons
  // unrelated to whether the Drive artifact exists.
  const expectedPartition = (await sha256Hex(shopId)).slice(0, 24);
  const attemptAt = typeof body.exportedAt === 'string' ? Date.parse(body.exportedAt) : NaN;
  const attemptBackupId = String(body.backupId || '');
  const attemptDayKey = String(body.dayKey || '');
  for (const timeoutMs of [8000, 15000]) {
    const latest = await fetchLatestGoogleBackupArtifact(timeoutMs);
    if (!latest || latest.shopId !== shopId || latest.shopPartition !== expectedPartition) continue;
    const latestAt = Date.parse(latest.exportedAt);
    const latestBackupId = latest.backupId;
    const latestDayKey = Number.isFinite(latestAt) ? new Date(latestAt).toISOString().slice(0, 10) : '';
    const sameDay = !attemptDayKey || !latestDayKey || latestDayKey === attemptDayKey
      || (Number.isFinite(attemptAt) && Math.abs(latestAt - attemptAt) <= 12 * 60 * 60 * 1000);
    const closeEnough = Number.isFinite(latestAt) && Number.isFinite(attemptAt)
      && latestAt >= attemptAt - DRIVE_ARTIFACT_CONFIRMATION_WINDOW_MS
      && latestAt <= attemptAt + DRIVE_ARTIFACT_CONFIRMATION_WINDOW_MS;
    // Automatic backup IDs are intentionally stable for the whole shop/day.
    // Matching that ID alone could mistake yesterday's earlier same-day file
    // for this upload when an older Apps Script status endpoint is unavailable.
    if (sameDay && closeEnough && (!attemptBackupId || latestBackupId === attemptBackupId)) return true;
  }
  return false;
}

async function confirmDriveArtifact(shopId: string, body: Record<string, unknown>): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await verifyGoogleBackupArtifact(
      shopId,
      String(body.shopProof || ''),
      String(body.backupId || ''),
      String(body.exportedAt || ''),
      String(body.dayKey || ''),
      String(body.partName || ''),
    )) return true;
    if (attempt < 2) await new Promise((resolve) => window.setTimeout(resolve, 1500));
  }
  return verifyRecentGoogleBackup(shopId, body);
}

async function postGoogleBackup(body: Record<string, unknown>, shopId: string, attempt = 0): Promise<GoogleBackupPostResult> {
  const baseUrl = getGoogleScriptUrl();
  if (!baseUrl) return { ok: false, error: 'Central Google Drive backup is not configured.' };
  if (!shopId) return { ok: false, error: 'Shop Backup ID is missing. Set one before backing up to Google Drive.' };
  if (!BACKUP_API_KEY) return { ok: false, error: 'Google Drive backup API key is not configured in this build.' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'Google backup requires an online connection.' };
  const requestId = makeRequestId();
  const payload = { action: 'backupState', shopId, requestId, ...body, apiKey: BACKUP_API_KEY };

  try {
    const iframeName = 'nexfixGoogleBackupFrame_' + Date.now() + '_' + Math.random().toString(36).slice(2);
    const iframe = document.createElement('iframe');
    iframe.name = iframeName;
    iframe.style.display = 'none';
    const form = document.createElement('form');
    form.method = 'POST';
    form.action = baseUrl;
    form.target = iframeName;
    form.style.display = 'none';
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = 'payload';
    input.value = JSON.stringify(payload);
    form.appendChild(input);
    document.body.appendChild(iframe);
    document.body.appendChild(form);
    form.submit();
    window.setTimeout(() => { form.remove(); iframe.remove(); }, 60000);

    // The POST is fire-and-forget, so confirmation gets a generous window.
    // Slow Apps Script/Drive writes are expected; pending/unknown status is not
    // treated as a failure while the confirmation window is still open.
    // Front-load confirmation: warm Apps Script/Drive writes should settle in a few seconds.
    // Pending/network misses are inconclusive until the bounded window expires.
    const confirmationWindowMs = 30000; // 30 seconds: keep manual UX responsive while retaining authenticated final verification
    const deadline = Date.now() + confirmationWindowMs;
    // The status endpoint is intentionally lightweight; poll aggressively so
    // a warm Apps Script/Drive write is normally confirmed within a few seconds.
    let pollDelay = 250;
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      await new Promise((resolve) => window.setTimeout(resolve, Math.min(pollDelay, Math.max(100, remaining))));
      if (Date.now() > deadline) break;
      const status = await getGoogleBackupRequestStatus(
        baseUrl, shopId, requestId, String(body.shopProof || ''),
        String(body.backupId || ''), String(body.exportedAt || ''), String(body.dayKey || ''),
      );
      if (status === true) return { ok: true };
      // If status is pending/unknown or JSONP is temporarily unreadable,
      // directly verify the exact Drive artifact. A successful Drive write is
      // authoritative for the operator-facing result.
      if (status === null && await confirmDriveArtifact(shopId, body)) return { ok: true };
      if (status && typeof status === 'object' && 'ok' in status && status.ok === false) {
        const rateMatch = /retry in about (\d+) seconds/i.exec(status.error || '');
        const retryAfterSeconds = rateMatch ? Math.max(1, Number(rateMatch[1])) : undefined;
        if (retryAfterSeconds && attempt < 1) {
          await new Promise((resolve) => window.setTimeout(resolve, (retryAfterSeconds + 1) * 1000));
          return postGoogleBackup(body, shopId, attempt + 1);
        }
        // A status endpoint error is not enough to declare the upload failed.
        // Older/slow Apps Script deployments can report a generic status error
        // after Drive has already committed the backup. Verify the actual latest
        // shop-scoped backup before surfacing a failure to the operator.
        if (await confirmDriveArtifact(shopId, body)) return { ok: true };
        const statusError = status.error;
        return { ok: false, error: isGenericGoogleBackupError(statusError) ? await explainGenericGoogleBackupError(requestId) : statusError, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
      }
      pollDelay = Math.min(2000, Math.round(pollDelay * 1.35));
    }

    // One final authenticated status read closes the small completion race at the deadline.
    const finalStatus = await getGoogleBackupRequestStatus(
      baseUrl, shopId, requestId, String(body.shopProof || ''),
      String(body.backupId || ''), String(body.exportedAt || ''), String(body.dayKey || ''),
    );
    if (finalStatus === true) return { ok: true };
    if (await confirmDriveArtifact(shopId, body)) return { ok: true };
    if (finalStatus && typeof finalStatus === 'object' && 'ok' in finalStatus && finalStatus.ok === false) {
      const rateMatch = /retry in about (\d+) seconds/i.exec(finalStatus.error || '');
      const retryAfterSeconds = rateMatch ? Math.max(1, Number(rateMatch[1])) : undefined;
      if (retryAfterSeconds && attempt < 1) {
        await new Promise((resolve) => window.setTimeout(resolve, (retryAfterSeconds + 1) * 1000));
        return postGoogleBackup(body, shopId, attempt + 1);
      }
      if (await confirmDriveArtifact(shopId, body)) return { ok: true };
      const finalError = finalStatus.error;
      return { ok: false, error: isGenericGoogleBackupError(finalError) ? await explainGenericGoogleBackupError(requestId) : (finalError || await explainGenericGoogleBackupError(requestId)), ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
    }

    // Last-resort verification is read-only and still authenticated with the
    // same shopProof/apiKey. Accept a recent latest backup for this shop only
    // when its timestamp/backupId corresponds closely to this upload attempt.
    if (await verifyRecentGoogleBackup(shopId, body)) return { ok: true };

    console.error('[Google Backup] confirmation could not be verified', { requestId });
    return { ok: false, error: 'Google Drive backup confirmation timed out. Please check Google Drive and try again.' };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Google Drive backup request failed.';
    console.error('[Google Backup] direct request failed', error);
    return { ok: false, error: message };
  }
}

function isGenericGoogleBackupError(message: string | undefined): boolean {
  const value = String(message || '').trim().toLowerCase();
  return !value || value === 'backup request failed' || value === 'google drive backup request failed.' || value === 'google drive backup failed';
}

async function explainGenericGoogleBackupError(requestId: string): Promise<string> {
  try {
    const health = await getGoogleScriptHealth(true);
    if (health?.version && health.version !== EXPECTED_GOOGLE_SCRIPT_VERSION) {
      return `Google Backup API is outdated (live version ${health.version}; expected ${EXPECTED_GOOGLE_SCRIPT_VERSION}). Redeploy the current google-apps-script/Code.gs.`;
    }
    if (health?.ok === true) {
      return `Google Apps Script returned a generic backup failure (request ${requestId}). The server did not provide a diagnostic; check the Apps Script execution log for this request and verify Drive access.`;
    }
  } catch { /* keep the actionable client-side fallback below */ }
  return `Google Drive backup could not be confirmed (request ${requestId}). Check the Apps Script deployment, Script Property NEXFIX_BACKUP_API_KEY, and Drive access, then retry.`;
}

async function verifyGoogleBackupArtifact(shopId: string, shopProof: string, backupId: string, exportedAt: string, dayKey: string, partName = ''): Promise<boolean> {
  const verify = async (action: 'verifyBackup' | 'verifyRecentBackup'): Promise<boolean> => {
    try {
      const url = new URL(getGoogleScriptUrl());
      url.searchParams.set('action', action);
      url.searchParams.set('shopId', shopId);
      url.searchParams.set('requestId', makeRequestId());
      url.searchParams.set('shopProof', shopProof);
      if (backupId) url.searchParams.set('backupId', backupId);
      if (exportedAt) url.searchParams.set('exportedAt', exportedAt);
      if (dayKey) url.searchParams.set('dayKey', dayKey);
      if (partName && action === 'verifyBackup') url.searchParams.set('partName', partName);
      url.searchParams.set('apiKey', BACKUP_API_KEY);
      const result = await getJsonp<{ ok?: boolean; action?: string }>(url, 4000);
      return result?.ok === true && result.action === 'backupState';
    } catch {
      return false;
    }
  };

  // Exact backupId verification is strongest. The recent artifact verifier is
  // a Drive-only fallback for status-cache races and deployments where the
  // status record was lost after the file was already committed.
  return (backupId ? await verify('verifyBackup') : false) || (await verify('verifyRecentBackup'));
}

async function getGoogleBackupRequestStatus(baseUrl: string, shopId: string, requestId: string, shopProof: string, backupId = '', exportedAt = '', dayKey = ''): Promise<boolean | { ok: false; error: string } | null> {
  return new Promise((resolve) => {
    const callbackName = `__nexfixGoogleBackupStatus_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const script = document.createElement('script');
    let settled = false;
    const finish = (value: boolean | { ok: false; error: string } | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      try { delete (window as unknown as Record<string, unknown>)[callbackName]; } catch { /* ignore */ }
      script.remove();
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), 4000);
    (window as unknown as Record<string, unknown>)[callbackName] = (result: unknown) => {
      if (!result || typeof result !== 'object') return finish(null);
      const data = result as { ok?: boolean; pending?: boolean; status?: string; message?: string; action?: string };
      if (data.ok === true && data.status === 'success' && data.action === 'backupState') return finish(true);
      if (data.status === 'pending' || data.pending === true) return finish(null);
      finish({ ok: false, error: data.message || 'Google Drive backup request failed.' });
    };
    const url = new URL(baseUrl);
    url.searchParams.set('action', 'backupStatus');
    url.searchParams.set('shopId', shopId);
    url.searchParams.set('requestId', requestId);
    url.searchParams.set('shopProof', shopProof);
    if (backupId) url.searchParams.set('backupId', backupId);
    if (exportedAt) url.searchParams.set('exportedAt', exportedAt);
    if (dayKey) url.searchParams.set('dayKey', dayKey);
    url.searchParams.set('apiKey', BACKUP_API_KEY);
    url.searchParams.set('callback', callbackName);
    script.async = true;
    script.src = url.toString();
    script.onerror = () => finish(null);
    document.head.appendChild(script);
  });
}

export async function getGoogleScriptHealth(force = false): Promise<GoogleScriptHealth | null> {
  if (!isGoogleSyncEnabled() || !getGoogleScriptUrl()) return null;
  const now = Date.now();
  if (!force && cachedGoogleHealth && now - cachedGoogleHealth.checkedAt < 300000) return cachedGoogleHealth.health;
  try {
    const url = new URL(getGoogleScriptUrl());
    url.searchParams.set('action', 'ping');
    const result = await getJsonp<GoogleScriptHealth>(url, 8000);
    const health = result?.ok === true ? result : null;
    cachedGoogleHealth = { checkedAt: now, health };
    return health;
  } catch {
    cachedGoogleHealth = { checkedAt: now, health: null };
    return null;
  }
}

async function getGoogleDeploymentError(shopId: string, shopProof: string): Promise<string | undefined> {
  const health = await getGoogleScriptHealth(true);
  if (!health) {
    console.warn('[Google Backup] health probe could not be verified; continuing with the real backup request');
    return undefined;
  }
  if (health.version && health.version !== EXPECTED_GOOGLE_SCRIPT_VERSION) {
    return `Google Backup API is outdated (live version ${health.version}; expected ${EXPECTED_GOOGLE_SCRIPT_VERSION}). Redeploy the current google-apps-script/Code.gs before backing up.`;
  }

  try {
    const url = new URL(getGoogleScriptUrl());
    url.searchParams.set('action', 'diagnostics');
    url.searchParams.set('shopId', shopId);
    url.searchParams.set('shopProof', shopProof);
    url.searchParams.set('apiKey', BACKUP_API_KEY);
    const result = await getJsonp<{
      ok?: boolean;
      status?: string;
      message?: string;
      version?: string;
      driveAccess?: boolean;
      shopAuthorization?: string;
    }>(url, 10000);

    if (!result) return undefined;
    if (result.version && result.version !== EXPECTED_GOOGLE_SCRIPT_VERSION) {
      return `Google Backup API is outdated (live version ${result.version}; expected ${EXPECTED_GOOGLE_SCRIPT_VERSION}). Redeploy the current google-apps-script/Code.gs before backing up.`;
    }
    if (result.ok !== true) {
      const message = String(result.message || 'Google Backup API diagnostics failed.');
      if (/api key mismatch/i.test(message)) {
        return 'Google Backup API key mismatch: the live Apps Script NEXFIX_BACKUP_API_KEY does not match the key compiled into this production build.';
      }
      return message;
    }
    if (result.driveAccess !== true) {
      return 'Google Drive backup is not available: the live Apps Script account cannot access the configured backup root folder.';
    }
    // A new shop has no SHOP_AUTH.json yet; the first real backup is allowed
    // to initialize it. Existing shops are verified read-only here.
    return undefined;
  } catch (error) {
    console.warn('[Google Backup] deployment diagnostics failed; continuing with real backup', error);
    return undefined;
  }
}

export async function backupStateToGoogle(state: unknown, kind: 'manual' | 'auto' = 'manual', expectedShopId?: string): Promise<{ ok: boolean; error?: string }> {
  const result = await withCloudActivity('Google Drive backup', async () => {
  if (!isGoogleSyncEnabled() || !getGoogleScriptUrl()) return { ok: false, error: 'Central Google Drive backup is not configured.' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'Google backup requires an online connection.' };
  let shopId = '';
  try {
    shopId = await resolveAuthorizedBackupShopId();
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'The active cloud shop could not be verified for Google Drive backup.' };
  }
  if (!shopId) return { ok: false, error: 'The active shop identity is missing. Cloud shop membership is required for production Google Drive backup.' };
  if (expectedShopId && shopId !== expectedShopId) return { ok: false, error: 'The authorized Google Drive shop does not match the original pending backup shop. No file was uploaded.' };

  try {
    const source = state && typeof state === 'object' && !Array.isArray(state)
      ? state as Record<string, unknown>
      : {};
    const businessState = source.state && typeof source.state === 'object' && !Array.isArray(source.state)
      ? source.state
      : state;
    const safeState = sanitizeCloudState(businessState);
    const exportedAt = new Date().toISOString();
    const recoveryKey = ensureRecoveryKey(shopId);
    const shopProof = await sha256Hex(`${recoveryKey}:${shopId}`);
    const deploymentError = await getGoogleDeploymentError(shopId, shopProof);
    if (deploymentError) return { ok: false, error: deploymentError };
    const envelope = await encryptBackupState(safeState, shopId, kind, exportedAt);
    const serialized = JSON.stringify(envelope);
    const totalBytes = utf8Bytes(serialized);
    const dayKey = getDayKey();
    // One shop-scoped encrypted auto-backup artifact per local calendar day.
    // Retries and repeated exits update the same Drive file instead of creating
    // duplicate daily restore points. Manual exports remain independent.
    const backupId = kind === 'auto'
      ? `AUTO-${(await sha256Hex(shopId)).slice(0, 24)}-${dayKey}`
      : makeBackupId();
    const businessRecord = safeState && typeof safeState === 'object' && !Array.isArray(safeState) ? safeState as Record<string, unknown> : {};
    const settings = businessRecord.settings && typeof businessRecord.settings === 'object' && !Array.isArray(businessRecord.settings)
      ? businessRecord.settings as Record<string, unknown>
      : {};
    const shopName = String(settings.shopName || 'Shop');
    const shopMetadata = {
      shopName,
      shopPhone: String(settings.phone || ''),
      shopEmail: String(settings.email || ''),
      shopAddress: String(settings.address || ''),
      shopTagline: String(settings.tagline || ''),
      taxRegistrationNo: String(settings.taxRegistrationNo || ''),
      invoicePlaceOfSupply: String(settings.invoicePlaceOfSupply || ''),
      invoiceTitle: String(settings.invoiceTitle || ''),
      invoiceSubtitle: String(settings.invoiceSubtitle || ''),
      invoiceCurrency: String(settings.invoiceCurrency || ''),
      invoiceTaxLabel: String(settings.invoiceTaxLabel || ''),
      invoiceTerms: String(settings.invoiceTerms || ''),
      invoiceFooter: String(settings.invoiceFooter || ''),
      receiptFooter: String(settings.receiptFooter || ''),
      taxDefault: Number(settings.taxDefault) || 0,
      lowStockDefault: Number(settings.lowStockDefault) || 0,
      exchangeDays: Number(settings.exchangeDays) || 0,
      openingFloat: Number(settings.openingFloat) || 0,
      whatsappReceipts: settings.whatsappReceipts === true,
      shopBackupId: shopId,
      shopPartition: (await sha256Hex(shopId)).slice(0, 24),
    };

    if (totalBytes <= SINGLE_LIMIT_BYTES) {
      return await postGoogleBackup({
        format: 'encrypted-single',
        dayKey,
        exportedAt,
        state: serialized,
        kind,
        ...shopMetadata,
        recoveryKey,
        shopProof,
        backupId,
      }, shopId);
    }

    const chunks = splitUtf8Chunks(serialized, PART_SIZE_BYTES);
    const totalParts = chunks.length;
    const sha256 = await sha256Hex(serialized);
    const partition = (await sha256Hex(shopId)).slice(0, 24);
    const partNames: string[] = [];
    // Isolate each upload attempt: two PCs backing up the same shop/day must
    // never overwrite each other's in-flight multipart chunks. The final
    // manifest still uses the stable daily backupId and is committed last.
    const uploadId = makeRequestId();

    for (let index = 0; index < totalParts; index += 1) {
      const partName = `NEXFIX_${partition}_${dayKey}.upload-${uploadId}.part${String(index + 1).padStart(3, '0')}`;
      partNames.push(partName);
      const chunk = chunks[index];
      const ok = await postGoogleBackup({
        format: 'encrypted-part',
        dayKey,
        backupId,
        partIndex: index + 1,
        totalParts,
        partName,
        totalBytes,
        sha256,
        chunk,
        exportedAt,
        encrypted: true,
        kind,
        ...shopMetadata,
        recoveryKey,
        shopProof,
      }, shopId);
      if (!ok.ok) {
        console.error('[Google Backup] multipart upload failed at part', index + 1, ok.error);
        return ok;
      }
    }

    return await postGoogleBackup({
      format: 'encrypted-manifest',
      dayKey,
      backupId,
      totalParts,
      totalBytes,
      partSize: PART_SIZE_BYTES,
      partNames,
      sha256,
      exportedAt,
      kind,
      encrypted: true,
      ...shopMetadata,
      recoveryKey,
      shopProof,
    }, shopId);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Google Drive encryption/upload failed.';
    console.error('[Google Backup] encryption/upload failed', error);
    return { ok: false, error: message };
  }

  }, result => result.ok);
  return result;
}

export async function syncShopMetadataToGoogleDrive(state: unknown): Promise<{ ok: boolean; error?: string }> {
  return withCloudActivity('Google Drive metadata', async () => {
    if (!isGoogleSyncEnabled() || !getGoogleScriptUrl()) return { ok: false, error: 'Central Google Drive backup is not configured.' };
    if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'Google Drive requires an online connection.' };

    try {
      const shopId = await resolveAuthorizedBackupShopId();
      const recoveryKey = ensureRecoveryKey(shopId);
      const shopProof = await sha256Hex(`${recoveryKey}:${shopId}`);
      const source = state && typeof state === 'object' && !Array.isArray(state) ? state as Record<string, unknown> : {};
      const settings = source.settings && typeof source.settings === 'object' && !Array.isArray(source.settings)
        ? source.settings as Record<string, unknown>
        : {};
      const cloudMembership = await ensureCloudShop(String(settings.shopName || 'Nexfix Shop'));
      const cloudShopId = cloudMembership.ok && cloudMembership.shopId ? cloudMembership.shopId : '';
      const metadata = {
        shopName: String(settings.shopName || 'Shop'),
        shopPhone: String(settings.phone || ''),
        shopEmail: String(settings.email || ''),
        shopAddress: String(settings.address || ''),
        shopTagline: String(settings.tagline || ''),
        taxRegistrationNo: String(settings.taxRegistrationNo || ''),
        invoicePlaceOfSupply: String(settings.invoicePlaceOfSupply || ''),
        invoiceTitle: String(settings.invoiceTitle || ''),
        invoiceSubtitle: String(settings.invoiceSubtitle || ''),
        invoiceCurrency: String(settings.invoiceCurrency || ''),
        invoiceTaxLabel: String(settings.invoiceTaxLabel || ''),
        invoiceTerms: String(settings.invoiceTerms || ''),
        invoiceFooter: String(settings.invoiceFooter || ''),
        receiptFooter: String(settings.receiptFooter || ''),
        taxDefault: Number(settings.taxDefault) || 0,
        lowStockDefault: Number(settings.lowStockDefault) || 0,
        exchangeDays: Number(settings.exchangeDays) || 0,
        openingFloat: Number(settings.openingFloat) || 0,
        whatsappReceipts: settings.whatsappReceipts === true,
        cloudShopId: String(cloudShopId || ''),
        shopBackupId: shopId,
        shopPartition: (await sha256Hex(shopId)).slice(0, 24),
      };
      const requestId = makeRequestId();
      const payload = { action: 'updateShopMetadata', shopId, requestId, shopProof, recoveryKey, metadata, apiKey: BACKUP_API_KEY };

      // Use the same simple form POST transport as encrypted backups. The
      // Recovery Key is never placed in a GET URL, JSONP query, or referrer.
      const iframeName = 'nexfixGoogleMetadataFrame_' + Date.now() + '_' + Math.random().toString(36).slice(2);
      const iframe = document.createElement('iframe');
      iframe.name = iframeName;
      iframe.style.display = 'none';
      const form = document.createElement('form');
      form.method = 'POST';
      form.action = getGoogleScriptUrl();
      form.target = iframeName;
      form.style.display = 'none';
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = 'payload';
      input.value = JSON.stringify(payload);
      form.appendChild(input);
      document.body.appendChild(iframe);
      document.body.appendChild(form);
      form.submit();
      window.setTimeout(() => { form.remove(); iframe.remove(); }, 60000);

      let lastError = 'Google Drive shop metadata update could not be confirmed.';
      for (let attempt = 0; attempt < 24; attempt += 1) {
        if (attempt > 0) await new Promise(resolve => window.setTimeout(resolve, 500));
        try {
          const url = new URL(getGoogleScriptUrl());
          url.searchParams.set('action', 'verifyShopMetadata');
          url.searchParams.set('shopId', shopId);
          url.searchParams.set('requestId', requestId);
          url.searchParams.set('apiKey', BACKUP_API_KEY);
          const result = await getJsonp<{ ok?: boolean; action?: string; requestId?: string; message?: string }>(url, 5000);
          if (result?.ok === true && result.action === 'verifyShopMetadata' && result.requestId === requestId) {
            return { ok: true };
          }
          if (result?.message) lastError = String(result.message);
        } catch (error) {
          lastError = error instanceof Error ? error.message : lastError;
        }
      }
      return { ok: false, error: lastError };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Google Drive shop details could not be updated.';
      console.error('[Google Backup] shop metadata sync failed', error);
      return { ok: false, error: message };
    }
  }, result => result.ok);
}

export async function syncToGoogleDrive(_tableName: string, _dataRows: unknown[]): Promise<boolean> {
  return false;
}

export async function fetchFromGoogleDrive(_tableName: string): Promise<unknown[]> {
  return [];
}

interface LatestGoogleBackup {
  state: unknown;
  backedUpAt?: string;
  kind?: string;
  shopId?: string;
  shopPartition?: string;
  shopName?: string;
  backupId?: string;
  encrypted?: boolean;
  multipart?: boolean;
  manifest?: GoogleBackupManifest;
}

function getJsonp<T>(url: URL, timeoutMs = 30000): Promise<T | null> {
  return new Promise((resolve) => {
    const callbackName = `__nexfixGoogleBackup_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const script = document.createElement('script');
    const cleanup = () => {
      try { delete (window as unknown as Record<string, unknown>)[callbackName]; } catch { /* ignore */ }
      script.remove();
    };
    const timer = window.setTimeout(() => { cleanup(); resolve(null); }, timeoutMs);
    (window as unknown as Record<string, unknown>)[callbackName] = (result: T) => {
      window.clearTimeout(timer);
      cleanup();
      resolve(result);
    };
    url.searchParams.set('callback', callbackName);
    script.async = true;
    script.src = url.toString();
    script.onerror = () => { window.clearTimeout(timer); cleanup(); resolve(null); };
    document.head.appendChild(script);
  });
}

export async function fetchLatestGoogleBackup(timeoutMs = 30000): Promise<LatestGoogleBackup | null> {
  if (!isGoogleSyncEnabled() || !getGoogleScriptUrl()) return null;
  // Check the live deployment version before reading a recovery artifact.
  // A known-old deployment must not be mistaken for an empty Drive folder.
  const health = await getGoogleScriptHealth(true);
  if (health?.version && health.version !== EXPECTED_GOOGLE_SCRIPT_VERSION) {
    throw new Error(`Google Backup API is outdated (live version ${health.version}; expected ${EXPECTED_GOOGLE_SCRIPT_VERSION}). Redeploy the current google-apps-script/Code.gs before restoring.`);
  }

  const shopId = await resolveAuthorizedBackupShopId();
  if (!shopId) return null;

  try {
    const recoveryKey = ensureRecoveryKey(shopId);
    const shopProof = await sha256Hex(`${recoveryKey}:${shopId}`);
    const url = new URL(getGoogleScriptUrl());
    url.searchParams.set('action', 'getLatestBackup');
    url.searchParams.set('shopId', shopId);
    url.searchParams.set('requestId', makeRequestId());
    url.searchParams.set('shopProof', shopProof);
    url.searchParams.set('apiKey', BACKUP_API_KEY);
    const result = await getJsonp<{
      ok?: boolean;
      backup?: {
        state?: unknown;
        timestamp?: unknown;
        backupType?: unknown;
        shopId?: unknown;
        shopPartition?: unknown;
        shopName?: unknown;
        backupId?: unknown;
        encrypted?: unknown;
        multipart?: unknown;
        manifest?: LatestGoogleBackup['manifest'];
      };
      status?: string;
      message?: string;
      version?: string;
    }>(url, timeoutMs);
    if (!result) throw new Error('Google Drive did not return a response. Check the internet connection and Apps Script deployment.');
    if (result.version && result.version !== EXPECTED_GOOGLE_SCRIPT_VERSION) {
      throw new Error(`Google Backup API is outdated (live version ${result.version}; expected ${EXPECTED_GOOGLE_SCRIPT_VERSION}). Redeploy the current google-apps-script/Code.gs before restoring.`);
    }
    if (result.ok !== true) {
      const serverMessage = String(result.message || '');
      if (result.status === 'unauthorized') {
        throw new Error(/api key mismatch/i.test(serverMessage)
          ? 'Google Backup API key mismatch: the production Windows build and Apps Script NEXFIX_BACKUP_API_KEY do not match.'
          : 'Google Drive rejected the Shop Backup ID or Recovery Key. Re-import the original RECOVERY_KEY.txt; do not generate a new key.');
      }
      throw new Error(serverMessage || 'Google Drive could not read the latest backup.');
    }
    if (!result.backup) return null;
    const backup = result.backup;
    if (typeof backup.shopId !== 'string' || typeof backup.shopPartition !== 'string') return null;
    if (backup.shopId !== shopId) throw new Error('Restore refused: Google backup belongs to a different shop.');

    let rawPayload = '';
    if (backup.multipart && backup.manifest) {
      const manifest = backup.manifest;
      if (!isValidGoogleBackupManifest(manifest)) {
        throw new Error('Invalid multipart backup manifest. Restore was not performed.');
      }
      const chunks: string[] = [];
      for (let index = 0; index < manifest.totalParts; index += 1) {
        const partUrl = new URL(getGoogleScriptUrl());
        partUrl.searchParams.set('action', 'getBackupPart');
        partUrl.searchParams.set('shopId', shopId);
        partUrl.searchParams.set('requestId', makeRequestId());
        partUrl.searchParams.set('shopProof', shopProof);
        partUrl.searchParams.set('apiKey', BACKUP_API_KEY);
        partUrl.searchParams.set('backupId', manifest.backupId);
        partUrl.searchParams.set('partName', manifest.partNames[index]);
        const part = await getJsonp<{ ok?: boolean; status?: string; chunk?: unknown; message?: string }>(partUrl, 30000);
        if (!part || part.ok !== true || typeof part.chunk !== 'string') {
          const partMessage = String(part?.message || '');
          throw new Error(part?.status === 'unauthorized'
            ? 'Google Drive refused access to a backup part. Verify the original Shop Backup ID and Recovery Key.'
            : partMessage || `Could not read backup part ${index + 1}. Verify the Apps Script deployment.`);
        }
        chunks.push(part.chunk);
      }
      rawPayload = chunks.join('');
      if (utf8Bytes(rawPayload) !== manifest.totalBytes) throw new Error('Multipart backup size verification failed.');
      if (await sha256Hex(rawPayload) !== manifest.sha256) throw new Error('Multipart backup integrity check failed. Restore was not performed.');
    } else {
      if (typeof backup.state !== 'string') return null;
      rawPayload = backup.state;
    }

    let parsed: unknown;
    try { parsed = JSON.parse(rawPayload); } catch { throw new Error('Backup payload is not valid JSON.'); }

    if (backup.encrypted || isEncryptedBackupEnvelope(parsed)) {
      if (!isEncryptedBackupEnvelope(parsed)) throw new Error('Encrypted backup metadata is invalid.');
      if (parsed.shopId !== shopId) throw new Error('Restore refused: encrypted backup belongs to a different shop.');
      const decrypted = await decryptBackupEnvelope(parsed);
      if (!decrypted || typeof decrypted !== 'object' || Array.isArray(decrypted)) throw new Error('Decrypted backup state is invalid.');
      return {
        state: { [CLOUD_SAFE_MARKER]: true, state: decrypted },
        backedUpAt: typeof backup.timestamp === 'string' ? backup.timestamp : undefined,
        kind: backup.backupType === 'manual' || backup.backupType === 'auto' ? backup.backupType : undefined,
        shopId,
        shopPartition: backup.shopPartition,
        shopName: typeof backup.shopName === 'string' ? backup.shopName : undefined,
        backupId: typeof backup.backupId === 'string' ? backup.backupId : undefined,
        encrypted: true,
        multipart: !!backup.multipart,
        manifest: backup.manifest,
      };
    }

    // Backward compatibility: old small plaintext snapshots are still accepted,
    // then restored through the existing cloud-safe path (local credentials remain local).
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Legacy backup payload is invalid.');
    return {
      state: { [CLOUD_SAFE_MARKER]: true, state: parsed },
      backedUpAt: typeof backup.timestamp === 'string' ? backup.timestamp : undefined,
      kind: backup.backupType === 'manual' || backup.backupType === 'auto' ? backup.backupType : undefined,
      shopId,
      shopPartition: backup.shopPartition,
      shopName: typeof backup.shopName === 'string' ? backup.shopName : undefined,
      backupId: typeof backup.backupId === 'string' ? backup.backupId : undefined,
      encrypted: false,
      multipart: false,
    };
  } catch (error) {
    console.error('[Google Backup] restore read failed', error);
    throw error;
  }
}

export async function getGoogleBackupSecurityStatus(): Promise<{ encrypted: boolean; passphraseRequired: boolean }> {
  return { encrypted: true, passphraseRequired: false };
}
