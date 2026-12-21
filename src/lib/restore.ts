import type { POSState } from './types';
import { idbClearRestoreCheckpoint, idbLoadRestoreCheckpoint, idbReadRecoverySnapshot, idbSaveRestoreCheckpoint, idbSaveState, idbSaveStateAndQueue, type QueueOp } from './db';
import { validateBackupForRestore, type BackupEnvelope } from './backup';
import { isCloudSafeBackup } from './driveSync';

const SESSION_KEY = 'nexfix_session_v1';

type LocalSession = { userId?: string };

function currentUserRole(state: POSState): string | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY) || sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const session = JSON.parse(raw) as LocalSession;
    if (!session.userId) return null;
    return state.users.find(user => user.id === session.userId && user.active)?.role || null;
  } catch {
    return null;
  }
}

function requireAdminRestoreAccess(state: POSState): void {
  if (currentUserRole(state) !== 'admin') {
    throw new Error('Only an active admin can restore POS data.');
  }
}

export async function prepareRestore(current: POSState, queue: QueueOp[] = []): Promise<void> {
  const saved = await idbSaveRestoreCheckpoint(current, queue);
  if (!saved) throw new Error('Could not create restore checkpoint. Restore cancelled.');
}

export async function rollbackRestore(): Promise<boolean> {
  const checkpoint = await idbLoadRestoreCheckpoint();
  if (!checkpoint) return false;
  const value = checkpoint as unknown as { state?: POSState; queue?: QueueOp[] };
  const restored = Array.isArray(value.queue) && value.state
    ? await idbSaveStateAndQueue(value.state, value.queue, 'strict')
    : await idbSaveState(checkpoint as POSState, 'strict');
  if (!restored) return false;
  return idbClearRestoreCheckpoint();
}

export async function restoreBackup(input: unknown): Promise<BackupEnvelope> {
  return validateBackupForRestore(input);
}

function isBackupEnvelope(input: unknown): input is BackupEnvelope {
  return !!input && typeof input === 'object' && '_meta' in input && 'state' in input;
}

function asRestoreEnvelope(input: unknown): BackupEnvelope {
  if (isCloudSafeBackup(input)) {
    const cloud = input as { state?: unknown };
    return {
      _meta: {
        app: 'Nexfix POS',
        version: 2,
        exportedAt: new Date().toISOString(),
        kind: 'manual',
      },
      state: cloud.state as POSState,
    };
  }
  if (isBackupEnvelope(input)) return input;
  return {
    _meta: {
      app: 'Nexfix POS',
      version: 2,
      exportedAt: new Date().toISOString(),
      kind: 'manual',
    },
    state: input as POSState,
  };
}

function restoreLocalAuthentication(current: POSState, restored: POSState): POSState {
  return {
    ...restored,
    // User credentials are device-local authentication data, never business
    // backup data. Keep the complete current user set and the current admin PIN.
    users: current.users,
    settings: {
      ...restored.settings,
      adminPinHash: current.settings.adminPinHash,
    },
  };
}

/**
 * Validate and apply a backup as one guarded local restore flow.
 * Restore is an admin-only destructive operation. A checkpoint is created
 * before any state replacement. If the new state cannot be persisted, the
 * previous state is restored from that checkpoint.
 *
 * Google backups deliberately contain no local user records or authentication
 * secrets. A cloud restore therefore cannot create, modify, erase or replace
 * device credentials.
 */
export async function applyBackupRestore(
  current: POSState,
  input: unknown,
  recoveryQueue?: QueueOp[],
): Promise<POSState> {
  requireAdminRestoreAccess(current);
  const snapshot = await idbReadRecoverySnapshot();
  if (!snapshot) throw new Error('Could not capture the current POS state and sync queue. Restore was cancelled safely.');
  const cloudSafe = isCloudSafeBackup(input);
  const backup = await restoreBackup(asRestoreEnvelope(input));
  const nextState = cloudSafe ? restoreLocalAuthentication(current, backup.state) : backup.state;
  await prepareRestore(snapshot.state, snapshot.queue);
  try {
    const queueToRestore = recoveryQueue ?? snapshot.queue;
    const saved = await idbSaveStateAndQueue(nextState, queueToRestore, 'strict');
    if (!saved) throw new Error('Could not atomically persist restored POS data and pending sync queue.');
    const checkpointCleared = await idbClearRestoreCheckpoint();
    if (!checkpointCleared) throw new Error('Could not clear the restore safety checkpoint.');
    return nextState;
  } catch (error) {
    const rolledBack = await rollbackRestore();
    if (!rolledBack) {
      throw new Error('Restore failed and automatic rollback of POS data and sync queue could not be completed.', { cause: error });
    }
    throw error;
  }
}

export async function completeRestore(): Promise<void> {
  const cleared = await idbClearRestoreCheckpoint();
  if (!cleared) throw new Error('Could not clear the restore safety checkpoint.');
}
