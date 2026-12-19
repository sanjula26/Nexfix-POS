import type { QueueOp } from './db';

/**
 * These queue entries only request a legacy full-state snapshot. They do not
 * represent an independent business transaction and are already represented
 * by the POSState payload. All other queue types carry mutations/commands that
 * must be confirmed before a Drive backup can be called fully current.
 */
export function getPendingBusinessQueueOperations(operations: readonly QueueOp[]): QueueOp[] {
  return operations.filter(operation =>
    operation.type !== 'state_write' &&
    operation.type !== 'backup' &&
    operation.type !== 'custom'
  );
}
