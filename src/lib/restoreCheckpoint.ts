import type { POSState } from './types.ts';
import {
  idbClearRestoreCheckpoint,
  idbLoadRestoreCheckpoint,
  idbSaveRestoreCheckpoint,
  idbSaveState,
  idbSaveStateAndQueue,
  type QueueOp,
} from './db.ts';

/** Create a durable state+queue checkpoint before any restore replacement. */
export async function prepareRestore(current: POSState, queue: QueueOp[] = []): Promise<void> {
  const saved = await idbSaveRestoreCheckpoint(current, queue);
  if (!saved) throw new Error('Could not create restore checkpoint. Restore cancelled.');
}

/** Restore the previous state and queue atomically, then clear the checkpoint. */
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
