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


export interface VerifiedLocalBackupResult {
  local?: boolean;
  verified?: boolean;
  ok?: boolean;
  error?: string;
  verify?: () => Promise<boolean>;
}

/**
 * Offline Exit is permitted only after an Admin confirms, an encrypted local
 * backup and its separate Recovery Key are both saved/read-back verified, and
 * the durable POS snapshot is unchanged after the save dialogs.
 */
export async function saveVerifiedLocalExitRecovery<T extends object>(
  getSnapshot: () => Promise<T | null>,
  saveRecoveryKey: () => Promise<VerifiedLocalBackupResult>,
  saveBackup: (snapshot: T) => Promise<VerifiedLocalBackupResult>,
  confirmAdmin: () => Promise<boolean>,
  confirmExit: () => Promise<boolean>,
  onAdminConfirmed?: () => void,
): Promise<T> {
  if (!(await confirmAdmin())) {
    throw new Error('Offline Exit requires local Admin confirmation. Sign in as Admin or ask the Admin to confirm. POS is still open.');
  }
  onAdminConfirmed?.();

  const snapshot = await getSnapshot();
  if (!snapshot) {
    throw new Error('The latest POS data could not be saved locally. POS is still open.');
  }

  // Save the key first. If power is lost after the encrypted backup is
  // written, its matching Recovery Key must already exist outside this PC.
  const key = await saveRecoveryKey();
  if (key.ok !== true || key.verified !== true) {
    throw new Error(key.error || 'RECOVERY_KEY.txt was not saved and verified. POS is still open.');
  }

  const backup = await saveBackup(snapshot);
  if (backup.local !== true || backup.verified !== true) {
    throw new Error(backup.error || 'Encrypted local recovery backup was not saved and verified. POS is still open.');
  }

  if (backup.verify && !(await backup.verify())) {
    throw new Error('The pending offline queue changed while the Recovery Key was being saved. Keep POS open and retry Exit.');
  }

  const latest = await getSnapshot();
  if (!latest || latest !== snapshot) {
    throw new Error('POS data changed while the local recovery files were being saved. Keep POS open and retry Exit.');
  }

  if (!(await confirmExit())) {
    throw new Error('Offline Exit was cancelled. The verified recovery files were saved, but POS remains open.');
  }

  // The confirmation dialog can remain open while background Cloud work runs.
  // Recheck both state and queue immediately before allowing Electron to quit.
  if (backup.verify && !(await backup.verify())) {
    throw new Error('The pending offline queue changed during the final Exit confirmation. Keep POS open and retry Exit.');
  }
  const finalSnapshot = await getSnapshot();
  if (!finalSnapshot || finalSnapshot !== snapshot) {
    throw new Error('POS data changed during the final Exit confirmation. Keep POS open and retry Exit.');
  }

  return snapshot;
}
