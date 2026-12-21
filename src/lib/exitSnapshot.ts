export interface PendingSafeExitBackup {
  snapshotId: string;
  fileName: string;
  sha256: string;
  shopId: string;
  createdAt: string;
  queueCount: number;
  folderPath: string;
  locationKind: 'selected-folder' | 'app-data-fallback';
  sameVolume: boolean;
  cloudPending: boolean;
  drivePending: boolean;
  lastError?: string;
  lastAttemptAt?: string;
}

export interface ExitSyncResult {
  status: string;
  pending: number;
  lastError?: string | null;
}

/**
 * Sync a durable POS snapshot, then verify that the state did not change while
 * the network operation was running. If it changed, sync the newer snapshot.
 * Never report exit-ready while changes keep arriving.
 */
export async function syncStableExitSnapshot<T extends object>(
  getSnapshot: () => Promise<T | null>,
  syncSnapshot: (snapshot: T) => Promise<ExitSyncResult>,
  maxPasses = 2,
): Promise<T> {
  if (!Number.isInteger(maxPasses) || maxPasses < 1 || maxPasses > 5) {
    throw new Error('Exit snapshot retry limit is invalid.');
  }

  let snapshot = await getSnapshot();
  if (!snapshot) {
    throw new Error('The latest POS data could not be confirmed in IndexedDB on this PC. POS is still open.');
  }

  for (let pass = 0; pass < maxPasses; pass += 1) {
    const result = await syncSnapshot(snapshot);
    if (result.status !== 'synced' || result.pending !== 0) {
      throw new Error(result.lastError || 'Cloud sync is not fully confirmed. POS is still open; retry Sync and Exit.');
    }

    const latest = await getSnapshot();
    if (!latest) {
      throw new Error('The latest POS data could not be confirmed in IndexedDB after Cloud sync. POS is still open.');
    }
    if (latest === snapshot) return snapshot;

    if (pass === maxPasses - 1) {
      throw new Error('POS data changed repeatedly while Cloud sync was running. Keep the POS open and retry Exit after changes stop.');
    }
    snapshot = latest;
  }

  throw new Error('POS data changed during Cloud sync. Keep the POS open and retry Exit.');
}
