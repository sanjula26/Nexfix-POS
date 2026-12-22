/**
 * Auto + Manual backup helpers for Nexfix POS.
 * Local encrypted recovery files work offline; cloud backup is optional when configured.
 */

import type { POSState } from './types';
import type { QueueOp } from './db';
import { idbAvailable, idbGetMeta, idbListQueue, idbSaveRecoverySnapshot, idbSetMeta } from './db';
import { getPendingBusinessQueueOperations } from './backupQueueGuard';
import { dkey } from './utils';
import { encryptBackupState, hasRecoveryKey, sha256Hex } from './backupCrypto';
import { saveVerifiedDesktopFile } from './desktopFile';
import { backupStateToGoogle, getGoogleScriptUrl, getLocalShopId, hasExplicitDriveShopRecoveryOverride, isGoogleSyncEnabled } from './driveSync';
import { validateBackup, type BackupEnvelope } from './backupValidation';
import { getAutoBackupRetryMarker, isAutomaticBackupDue, shouldRefuseMissingRecoveryKey } from './backupSchedule';
export { parseBackup, validateBackup, validateBackupForRestore, type BackupEnvelope } from './backupValidation';

export function buildBackupFilename(prefix = 'nexfix-backup'): string {
  const d = new Date();
  const stamp = `${dkey(d)}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  return `${prefix}_${stamp}.json`;
}

export interface BackupOptions { download?: boolean; cloud?: boolean; recoveryQueue?: readonly QueueOp[]; }

export interface BackupResult { local: boolean; cloud: boolean; verified?: boolean; size?: number; sha256?: string; pendingQueueCount?: number; queueSha256?: string; warning?: string; error?: string; }

export async function markAutoBackupPendingForRetry(reason?: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const meta = await idbGetMeta();
    const retryMarker = getAutoBackupRetryMarker(meta.pendingAutoBackupAt, new Date().toISOString());
    await idbSetMeta({
      ...(reason ? { lastCloudBackupError: reason } : {}),
      pendingAutoBackupAt: retryMarker,
    });
    const verifiedMeta = await idbGetMeta();
    if (verifiedMeta.pendingAutoBackupAt !== retryMarker) {
      return { ok: false, error: 'The Drive retry marker could not be verified in local storage. Use Settings > Backup now after reopening.' };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not persist the Drive retry marker.' };
  }
}

function pendingCloudOperationMessage(count: number): string {
  return `Google Drive backup is waiting for ${count} pending Cloud operation(s). Keep this PC online and run Sync; the backup will retry after those operations are confirmed.`;
}

export async function downloadBackup(state: POSState, kind: 'manual' | 'auto' = 'manual', options: BackupOptions = {}): Promise<BackupResult> {
  // Automatic/reconnect backups are cloud-only. A local JSON file is an explicit manual action.
  const wantDownload = kind === 'manual' && options.download !== false;
  const wantCloud = options.cloud !== false && isGoogleSyncEnabled();
  const shopIdAtStart = getLocalShopId();
  const metaAtStart = await idbGetMeta();
  if (shopIdAtStart && shouldRefuseMissingRecoveryKey(
    hasRecoveryKey(shopIdAtStart),
    hasExplicitDriveShopRecoveryOverride(),
    Boolean(metaAtStart.lastManualBackupAt || metaAtStart.lastAutoBackupAt || metaAtStart.lastCloudBackupAt),
  )) {
    return {
      local: false,
      cloud: false,
      error: 'This shop already has a recovery identity or backup history, but this PC has no matching Recovery Key. Import the original RECOVERY_KEY.txt. Refusing to generate a replacement key that cannot decrypt older backups.',
    };
  }
  let local = false;
  let cloud = false;
  let errorMessage: string | undefined;
  let warning: string | undefined;
  let pendingQueueCount = 0;
  let queueSha256: string | undefined;
  const exportedAt = new Date().toISOString();
  const payload: BackupEnvelope = { _meta: { app: 'Nexfix POS', version: 2, exportedAt, kind }, state };
  let verified = false;
  let size: number | undefined;
  let sha256: string | undefined;
  if (wantDownload) {
    try {
      const shopId = getLocalShopId();
      if (!shopId) throw new Error('Shop Backup ID is not available. Manual backup was stopped.');
      if (!idbAvailable()) throw new Error('IndexedDB is not available. The full local recovery package could not be read.');
      const pendingQueue = options.recoveryQueue ?? await idbSaveRecoverySnapshot(state, 'strict');
      if (!pendingQueue) throw new Error('POS state and pending queue could not be captured together. Manual backup was stopped.');
      if (pendingQueue.length > 10000) throw new Error('Too many pending offline operations for one recovery package. Sync or review the queue first.');
      const queueEncoder = new TextEncoder();
      const queuePayloadBytes = pendingQueue.reduce((total, operation) => total + queueEncoder.encode(JSON.stringify(operation)).byteLength, 0);
      if (queuePayloadBytes > 64 * 1024 * 1024) throw new Error('Pending offline queue is too large for one manual recovery file. Sync or review the queue first.');
      pendingQueueCount = pendingQueue.length;
      queueSha256 = await sha256Hex(JSON.stringify(pendingQueue));
      const recoveryPackage: BackupEnvelope = {
        ...payload,
        _recovery: { version: 1, queue: [...pendingQueue] },
      };
      if (!validateBackup(recoveryPackage)) throw new Error('The POS data or pending offline queue failed recovery-package validation. No backup file was created.');
      // Keep the established v3 encrypted-backup wrapper so existing Nexfix
      // importers can identify the format; the encrypted payload now contains
      // both POSState and the exact durable pending queue snapshot.
      const encrypted = await encryptBackupState(recoveryPackage, shopId, 'manual', exportedAt);
      const filePayload = {
        _meta: {
          app: 'Nexfix POS',
          version: 3,
          exportedAt,
          kind: 'manual',
          encrypted: true,
          format: 'nexfix-encrypted-manual-backup',
          queueIncluded: true,
          queueVersion: 1,
          pendingQueueCount,
        },
        payload: encrypted,
      };
      const saved = await saveVerifiedDesktopFile(buildBackupFilename('nexfix-backup'), JSON.stringify(filePayload, null, 2), 'backup');
      if (!saved.ok || saved.verified !== true) {
        throw new Error(saved.error || 'Encrypted backup was not saved and verified.');
      }
      local = true;
      verified = true;
      size = saved.size;
      sha256 = saved.sha256;
      if (pendingQueueCount > 0) {
        warning = `This encrypted backup includes ${pendingQueueCount} pending offline operation(s). After restoring on another PC, an Admin must review the old PC and Cloud records before resuming the queue.`;
      }
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : 'Encrypted backup could not be saved and verified.';
    }
  }
  if (wantCloud && typeof navigator !== 'undefined' && navigator.onLine) {
    try {
      // The POSState backup does not contain the durable IndexedDB transaction queue.
      // Never mark Drive as current while a normalized Cloud mutation is still pending.
      if (!idbAvailable()) {
        errorMessage = 'Google Drive backup is paused because IndexedDB queue status cannot be verified on this PC.';
      } else {
        const pendingBefore = getPendingBusinessQueueOperations(await idbListQueue());
        if (pendingBefore.length) {
          errorMessage = pendingCloudOperationMessage(pendingBefore.length);
        } else {
          const result = await runCloudBackupSerialized(state, kind);
          cloud = result.ok;
          if (!result.ok) {
            const rawError = result.error || 'Google Drive backup failed';
            errorMessage = rawError.toLowerCase().includes('rate limit')
              ? 'Google backup is temporarily busy. Please retry shortly.'
              : rawError;
          } else {
            // Catch a transaction queued while the upload was in progress. The
            // uploaded artifact remains a valid point-in-time backup, but it is
            // not reported as the latest complete backup until the queue clears.
            const pendingAfter = getPendingBusinessQueueOperations(await idbListQueue());
            if (pendingAfter.length) {
              cloud = false;
              errorMessage = pendingCloudOperationMessage(pendingAfter.length);
            }
          }
          if (!result.ok) console.error('[Google Backup] cloud backup failed:', errorMessage);
        }
      }
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : 'Google Drive backup failed';
      console.error('[Google Backup] cloud backup failed:', errorMessage);
      cloud = false;
    }
  }
  const successful = local || cloud;
  if (kind === 'auto') {
    const meta = await idbGetMeta();
    if (cloud) {
      // Automatic success is cloud-authoritative: only a confirmed Drive write
      // advances the auto schedule and clears its durable retry state.
      const now = new Date().toISOString();
      await idbSetMeta({
        lastAutoBackupAt: now,
        lastCloudBackupAt: now,
        lastCloudBackupError: undefined,
        backupCount: (meta.backupCount || 0) + 1,
        pendingAutoBackupAt: undefined,
        nextAutoBackupRetryAt: undefined,
        autoBackupFailureCount: 0,
      });
    } else if (errorMessage) {
      // Never advance lastAutoBackupAt on a failed cloud upload. Persist a
      // retry marker even when this upload was initiated by Safe Exit rather
      // than by the scheduler; the next launch/reconnect must retry Drive.
      const retry = await markAutoBackupPendingForRetry(errorMessage);
      if (!retry.ok) errorMessage += ' ' + (retry.error || 'The Drive retry marker could not be verified locally.');
    }
  } else if (successful) {
    const now = new Date().toISOString();
    const meta = await idbGetMeta();
    await idbSetMeta({
      lastManualBackupAt: now,
      backupCount: (meta.backupCount || 0) + 1,
      ...(cloud ? {
        lastCloudBackupAt: now,
        lastCloudBackupError: undefined,
        pendingAutoBackupAt: undefined,
        nextAutoBackupRetryAt: undefined,
        autoBackupFailureCount: 0,
      } : (errorMessage ? { lastCloudBackupError: errorMessage } : {})),
    });
  }
  return { local, cloud, ...(verified ? { verified, size, sha256 } : {}), ...(pendingQueueCount ? { pendingQueueCount } : {}), ...(queueSha256 ? { queueSha256 } : {}), ...(warning ? { warning } : {}), ...(errorMessage ? { error: errorMessage } : {}) };
}

type GoogleBackupReason = 'settings' | 'sale' | 'interval' | 'manual';

let cloudBackupQueue: Promise<void> = Promise.resolve();

async function runCloudBackupSerialized(
  state: POSState,
  kind: 'manual' | 'auto',
): Promise<{ ok: boolean; error?: string }> {
  const previous = cloudBackupQueue;
  let release!: () => void;
  cloudBackupQueue = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    return await backupStateToGoogle(state, kind);
  } finally {
    release();
  }
}

// Automatic Google backups are interval-driven by startAutoBackup().


/**
 * Event-driven Google backup scheduler.
 * - Coalesces bursts for 30s.
 * - Never lets a continuous stream of state changes postpone a backup forever:
 *   maximum queue age is 90s.
 * - Failed uploads stay queued and retry after 15s.
 * - The latest full POS state is read only when the upload starts.
 */
export function scheduleGoogleBackup(
  _getState: () => POSState,
  _reason: GoogleBackupReason,
): void {
  // Automatic Google backups are interval-driven by startAutoBackup().
  // State changes may wake the app, but they must not bypass the operator's
  // selected 15m/30m/1h/... interval and create surprise cloud uploads.
  // Keep this function as a compatibility hook for existing callers.
}

export function startAutoBackup(getState: () => POSState, onBackup?: (at: string) => void | Promise<void>): () => void {
  let running = false;
  const RETRY_DELAY_MS = 60_000;
  const tick = async (force = false) => {
    if (running) return;
    try {
      const meta = await idbGetMeta();
      const now = Date.now();
      const online = typeof navigator === 'undefined' || navigator.onLine;
      const intervalHours = Number(meta.autoBackupHours) || 0;
      if (intervalHours <= 0) return;
      // A configured Google backup is the only successful destination for an automatic backup.
      // If no script URL is configured, leave the scheduler idle rather than creating a
      // permanent pending failure that cannot succeed until configuration changes.
      const cloudRequired = isGoogleSyncEnabled() && !!getGoogleScriptUrl();
      if (!cloudRequired) return;

      const due = isAutomaticBackupDue(meta.lastAutoBackupAt, now, intervalHours);
      const pending = Boolean(meta.pendingAutoBackupAt);
      const retryAt = meta.nextAutoBackupRetryAt ? new Date(meta.nextAutoBackupRetryAt).getTime() : 0;
      if (!force && !due && !pending) return;
      if (!force && pending && retryAt > now) return;

      // Persist the pending marker before the network operation. This survives tab/browser
      // restarts and ensures a failed upload is retried instead of being silently lost.
      if (!pending) {
        await idbSetMeta({ pendingAutoBackupAt: new Date().toISOString(), autoBackupFailureCount: 0 });
      }
      if (!online) return;

      running = true;
      const result = await downloadBackup(getState(), 'auto', { download: false, cloud: true });
      if (result.cloud) {
        await onBackup?.(new Date().toISOString());
        return;
      }

      const latest = await idbGetMeta();
      const failures = (latest.autoBackupFailureCount || 0) + 1;
      await idbSetMeta({
        pendingAutoBackupAt: latest.pendingAutoBackupAt || new Date().toISOString(),
        nextAutoBackupRetryAt: new Date(Date.now() + RETRY_DELAY_MS).toISOString(),
        autoBackupFailureCount: failures,
      });
      await onBackup?.(new Date().toISOString());
    } catch {
      // Keep the durable pending marker; the next retry tick will attempt the upload again.
      try {
        const meta = await idbGetMeta();
        await idbSetMeta({
          pendingAutoBackupAt: meta.pendingAutoBackupAt || new Date().toISOString(),
          nextAutoBackupRetryAt: new Date(Date.now() + RETRY_DELAY_MS).toISOString(),
          autoBackupFailureCount: (meta.autoBackupFailureCount || 0) + 1,
        });
        await onBackup?.(new Date().toISOString());
      } catch { /* metadata is best-effort */ }
    } finally { running = false; }
  };
  // Re-check the normal due/pending rules after reconnect; do not force
  // an immediate upload when the configured interval has not elapsed.
  const onOnline = () => { void tick(false); };
  window.addEventListener('online', onOnline);
  const t0 = window.setTimeout(() => { void tick(false); }, 5_000);
  const interval = window.setInterval(() => { void tick(false); }, 15_000);
  return () => { window.removeEventListener('online', onOnline); clearTimeout(t0); clearInterval(interval); };
}