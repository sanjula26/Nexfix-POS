/**
 * Auto + Manual backup helpers for Nexfix POS.
 * Local manual backups are encrypted and verified by Electron; cloud backup is optional when configured.
 */

import type { POSState } from './types';
import { idbAvailable, idbGetMeta, idbListQueue, idbReadRecoverySnapshot, idbSetMeta, idbSetMetaStrict } from './db';
import { encryptBackupState, sha256Hex } from './backupCrypto';
import { getPendingBusinessQueueOperations } from './backupQueueGuard';
import { countUnscopedBusinessQueueOperations, createRecoveryPackage } from './recoveryPackage';
import { dkey } from './utils';
import { backupStateToGoogle, getGoogleScriptUrl, getLocalShopId, isGoogleSyncEnabled } from './driveSync';
import { isAutomaticBackupDue } from './backupSchedule';
export { parseBackup, validateBackup, validateBackupForRestore, type BackupEnvelope } from './backupValidation';

export function buildBackupFilename(prefix = 'nexfix-backup'): string {
  const d = new Date();
  const stamp = `${dkey(d)}_${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  return `${prefix}_${stamp}.json`;
}

export interface BackupOptions { download?: boolean; cloud?: boolean; }

export interface BackupResult { local: boolean; cloud: boolean; error?: string; warning?: string; pendingQueueCount?: number; }

function pendingCloudOperationMessage(count: number): string {
  return `Google Drive backup is waiting for ${count} pending Cloud operation(s). Keep this PC online and run Sync; the backup will retry after those operations are confirmed.`;
}

export async function downloadBackup(state: POSState, kind: 'manual' | 'auto' = 'manual', options: BackupOptions = {}): Promise<BackupResult> {
  // Automatic/reconnect backups are cloud-only. A local JSON file is an explicit manual action.
  const wantDownload = kind === 'manual' && options.download !== false;
  const wantCloud = options.cloud !== false && isGoogleSyncEnabled();
  let local = false;
  let cloud = false;
  let errorMessage: string | undefined;
  let warning: string | undefined;
  let pendingQueueCount: number | undefined;
  if (wantDownload) {
    try {
      if (!idbAvailable()) throw new Error('IndexedDB is unavailable. The backup cannot verify this PC’s pending sync queue.');
      const durableSnapshot = await idbReadRecoverySnapshot();
      if (!durableSnapshot || JSON.stringify(durableSnapshot.state) !== JSON.stringify(state)) {
        throw new Error('The latest POS state and sync queue could not be captured as one consistent IndexedDB snapshot. Retry the manual backup.');
      }
      const queueSnapshot = durableSnapshot.queue;
      const pending = getPendingBusinessQueueOperations(queueSnapshot);
      pendingQueueCount = pending.length;
      const unscopedQueueCount = countUnscopedBusinessQueueOperations(queueSnapshot);
      const shopId = getLocalShopId();
      if (!shopId) throw new Error('Shop Backup ID is missing. Reconnect this PC to the correct shop before exporting an encrypted backup.');
      const exportedAt = new Date().toISOString();
      const recoveryPackage = createRecoveryPackage(durableSnapshot.state, queueSnapshot, shopId, exportedAt);
      const encrypted = await encryptBackupState(recoveryPackage, shopId, 'manual', exportedAt);
      const filePayload = {
        _meta: {
          app: 'Nexfix POS',
          version: 3,
          exportedAt,
          kind: 'manual',
          encrypted: true,
          format: 'nexfix-recovery-package-v1',
          queueIncluded: true,
          pendingQueueCount,
        },
        payload: encrypted,
      };
      const serialized = JSON.stringify(filePayload, null, 2);
      const desktop = (window as Window & {
        nexfixDesktop?: {
          saveVerifiedBackupFile?: (input: { kind: 'backup'; fileName: string; content: string }) => Promise<{
            ok?: boolean; canceled?: boolean; size?: number; sha256?: string; error?: string;
          }>;
        };
      }).nexfixDesktop;
      if (!desktop?.saveVerifiedBackupFile) {
        throw new Error('Verified backup export requires the Nexfix Windows desktop app. No file was downloaded.');
      }
      const saved = await desktop.saveVerifiedBackupFile({
        kind: 'backup',
        fileName: buildBackupFilename('nexfix-backup'),
        content: serialized,
      });
      if (saved.canceled) throw new Error('Backup save was cancelled. No backup was recorded.');
      const expectedSize = new TextEncoder().encode(serialized).byteLength;
      const expectedHash = await sha256Hex(serialized);
      if (saved.ok !== true || saved.size !== expectedSize || saved.sha256 !== expectedHash) {
        throw new Error(saved.error || 'Saved backup did not pass size and SHA-256 read-back verification.');
      }
      local = true;
      warning = pendingQueueCount > 0
        ? `Included ${pendingQueueCount} pending Cloud operation(s) with their original IDs. ${unscopedQueueCount} legacy operation(s) lack a verified original Cloud shop/user scope and will remain blocked for manual review; scoped operations replay only after current device/branch authorization.`
        : 'The complete local sync queue is included; no pending business Cloud operations were found at snapshot time.';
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
      // Never advance lastAutoBackupAt on a failed cloud upload. The scheduler
      // owns retry timing and will keep the pending marker alive.
      await idbSetMeta({ lastCloudBackupError: errorMessage });
    }
  } else if (successful || (wantCloud && errorMessage)) {
    const now = new Date().toISOString();
    const meta = await idbGetMeta();
    await idbSetMeta({
      ...(local ? { lastManualBackupAt: now } : {}),
      ...(successful ? { backupCount: (meta.backupCount || 0) + 1 } : {}),
      ...(cloud ? { lastCloudBackupAt: now, lastCloudBackupError: undefined } : (wantCloud && errorMessage ? { lastCloudBackupError: errorMessage } : {})),
    });
  }
  if (cloud) {
    try {
      const currentMeta = await idbGetMeta();
      const pendingExit = currentMeta.pendingOfflineExitSnapshot;
      if (pendingExit) {
        const updated = { ...pendingExit, pendingDrive: false, lastError: undefined };
        await idbSetMetaStrict({
          pendingOfflineExitSnapshot: updated.pendingCloud ? updated : undefined,
        });
      }
    } catch {
      // Drive upload is confirmed independently; retain the outbox if its local status update fails.
    }
  }
  return { local, cloud, ...(errorMessage ? { error: errorMessage } : {}), ...(warning ? { warning } : {}), ...(pendingQueueCount !== undefined ? { pendingQueueCount } : {}) };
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