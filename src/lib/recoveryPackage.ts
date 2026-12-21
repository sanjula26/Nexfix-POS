import type { QueueOp } from './db';
import type { POSState } from './types';

export const RECOVERY_PACKAGE_FORMAT = 'nexfix-recovery-package-v1' as const;
const MAX_QUEUE_ITEMS = 10_000;
const MAX_QUEUE_PAYLOAD_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_QUEUE_BYTES = 200 * 1024 * 1024;

export interface RecoveryPackageV1 {
  format: typeof RECOVERY_PACKAGE_FORMAT;
  version: 1;
  shopId: string;
  cloudShopId?: string;
  exportedAt: string;
  state: POSState;
  syncQueue: QueueOp[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function requiredString(value: Record<string, unknown>, key: string, max = 200): string {
  const result = value[key];
  if (typeof result !== 'string' || !result.trim() || result.length > max) {
    throw new Error(`Recovery queue entry has an invalid ${key}.`);
  }
  return result;
}

function requiredRecord(value: Record<string, unknown>, key: string): Record<string, unknown> {
  const result = value[key];
  if (!isRecord(result)) throw new Error(`Recovery queue entry has an invalid ${key}.`);
  return result;
}

function requiredArray(value: Record<string, unknown>, key: string): unknown[] {
  const result = value[key];
  if (!Array.isArray(result)) throw new Error(`Recovery queue entry has an invalid ${key}.`);
  return result;
}

function validateBusinessPayload(type: string, payloadText: string, expectedCloudShopId?: string): string | undefined {
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(payloadText);
    if (!isRecord(parsed)) throw new Error();
    payload = parsed;
  } catch {
    throw new Error('Recovery queue contains malformed business-operation JSON.');
  }

  const scope = payload.cloudScope;
  if (scope !== undefined && !isRecord(scope)) {
    throw new Error('Recovery queue contains a malformed original Cloud identity.');
  }
  const scopeShopId = scope && isRecord(scope) && typeof scope.shopId === 'string' ? scope.shopId.trim() : '';
  const scopeUserId = scope && isRecord(scope) && typeof scope.userId === 'string' ? scope.userId.trim() : '';
  if (scopeShopId && expectedCloudShopId && scopeShopId !== expectedCloudShopId) {
    throw new Error('Recovery queue contains an operation from a different Cloud shop. Restore was cancelled.');
  }
  // Incomplete legacy scopes are preserved but counted as unscoped and will be
  // blocked by the queue preflight until an administrator reviews them.
  const cloudShopId = scopeShopId || undefined;

  if (type === 'sale_create') {
    requiredString(payload, 'saleId');
    if (!Array.isArray(requiredRecord(payload, 'input').lines)) throw new Error('Recovery sale queue has no line items.');
  } else if (type === 'return_create') {
    requiredString(payload, 'returnId');
    const input = requiredRecord(payload, 'input');
    requiredString(input, 'saleId');
    requiredArray(input, 'lines');
  } else if (type === 'sale_reversal_request') {
    requiredString(payload, 'requestId');
    const input = requiredRecord(payload, 'input');
    requiredString(input, 'saleId');
    requiredString(input, 'reason', 500);
  } else if (type === 'sale_reversal_approve' || type === 'sale_reversal_reject') {
    requiredString(payload, 'requestId');
  } else if (type === 'purchase_receive') {
    requiredString(payload, 'purchaseId');
    requiredRecord(requiredRecord(payload, 'input'), 'purchase');
  } else if (type === 'repair_delivery') {
    requiredString(payload, 'repairId');
    requiredRecord(payload, 'repair');
  } else if (type === 'branch_stock_adjustment') {
    requiredString(payload, 'adjustmentId');
    requiredString(payload, 'branchId');
    requiredString(payload, 'productId');
    if (typeof payload.delta !== 'number' || !Number.isFinite(payload.delta)) {
      throw new Error('Recovery stock adjustment has an invalid quantity.');
    }
  } else if (type === 'inventory_units_add') {
    requiredString(payload, 'operationId');
    requiredString(payload, 'branchId');
    requiredArray(payload, 'units');
    requiredArray(payload, 'newUnitIds');
  } else if (type === 'inventory_unit_delete') {
    requiredString(payload, 'operationId');
    requiredString(payload, 'branchId');
    const unit = requiredRecord(payload, 'unit');
    requiredString(unit, 'id');
  }
  return cloudShopId;
}

export function validateRecoveryQueue(input: unknown, expectedCloudShopId?: string): QueueOp[] {
  if (!Array.isArray(input) || input.length > MAX_QUEUE_ITEMS) {
    throw new Error('Recovery queue is invalid or exceeds the 10,000-operation safety limit.');
  }

  const ids = new Set<string>();
  let totalPayloadBytes = 0;
  let inferredCloudShopId = expectedCloudShopId || '';
  const result: QueueOp[] = [];

  for (const raw of input) {
    if (!isRecord(raw)) throw new Error('Recovery queue contains an invalid operation.');
    const id = requiredString(raw, 'id');
    if (ids.has(id)) throw new Error('Recovery queue contains duplicate operation IDs.');
    ids.add(id);

    const ts = requiredString(raw, 'ts', 40);
    if (!Number.isFinite(Date.parse(ts))) throw new Error('Recovery queue contains an invalid timestamp.');
    const type = requiredString(raw, 'type', 40);
    const allowed = new Set([
      'state_write', 'backup', 'custom', 'sale_create', 'return_create',
      'sale_reversal_request', 'sale_reversal_approve', 'sale_reversal_reject',
      'purchase_receive', 'repair_delivery', 'branch_stock_adjustment',
      'inventory_units_add', 'inventory_unit_delete',
    ]);
    if (!allowed.has(type)) throw new Error('Recovery queue contains an unsupported operation type.');

    if (type === 'state_write' || type === 'backup') {
      if (raw.note !== undefined && (typeof raw.note !== 'string' || raw.note.length > 200)) {
        throw new Error('Recovery queue contains an invalid operation note.');
      }
      result.push({ id, ts, type, ...(typeof raw.note === 'string' ? { note: raw.note } : {}) } as QueueOp);
      continue;
    }

    if (type === 'custom') {
      const note = requiredString(raw, 'note');
      if (raw.payload !== undefined && typeof raw.payload !== 'string') throw new Error('Recovery queue contains an invalid custom payload.');
      const payload = typeof raw.payload === 'string' ? raw.payload : undefined;
      if (payload) {
        const size = new TextEncoder().encode(payload).byteLength;
        totalPayloadBytes += size;
        if (size > MAX_QUEUE_PAYLOAD_BYTES || totalPayloadBytes > MAX_TOTAL_QUEUE_BYTES) {
          throw new Error('Recovery queue exceeds the backup size safety limit.');
        }
      }
      result.push({ id, ts, type, note, ...(payload !== undefined ? { payload } : {}) });
      continue;
    }

    const payload = requiredString(raw, 'payload', MAX_QUEUE_PAYLOAD_BYTES);
    const size = new TextEncoder().encode(payload).byteLength;
    totalPayloadBytes += size;
    if (size > MAX_QUEUE_PAYLOAD_BYTES || totalPayloadBytes > MAX_TOTAL_QUEUE_BYTES) {
      throw new Error('Recovery queue exceeds the backup size safety limit.');
    }
    const entryCloudShopId = validateBusinessPayload(type, payload, inferredCloudShopId || undefined);
    if (entryCloudShopId) {
      if (inferredCloudShopId && inferredCloudShopId !== entryCloudShopId) {
        throw new Error('Recovery queue contains operations from multiple Cloud shops.');
      }
      inferredCloudShopId = entryCloudShopId;
    }
    result.push({ id, ts, type, payload } as QueueOp);
  }

  return result.sort((a, b) => a.ts.localeCompare(b.ts));
}

export function countUnscopedBusinessQueueOperations(queue: QueueOp[]): number {
  const businessTypes = new Set([
    'sale_create', 'return_create', 'sale_reversal_request',
    'sale_reversal_approve', 'sale_reversal_reject', 'purchase_receive',
    'repair_delivery', 'branch_stock_adjustment', 'inventory_units_add',
    'inventory_unit_delete',
  ]);
  return queue.filter(operation => {
    if (!businessTypes.has(operation.type)) return false;
    try {
      const payload = JSON.parse(operation.payload || '') as { cloudScope?: { shopId?: string; userId?: string } };
      return !payload.cloudScope?.shopId?.trim() || !payload.cloudScope?.userId?.trim();
    } catch {
      return true;
    }
  }).length;
}

export function isRecoveryPackage(input: unknown): input is RecoveryPackageV1 {
  return isRecord(input)
    && input.format === RECOVERY_PACKAGE_FORMAT
    && input.version === 1
    && typeof input.shopId === 'string'
    && typeof input.exportedAt === 'string'
    && isRecord(input.state)
    && Array.isArray(input.syncQueue);
}

export function validateRecoveryPackage(input: unknown, expectedShopId?: string): RecoveryPackageV1 {
  if (!isRecoveryPackage(input)) throw new Error('Encrypted backup does not contain a supported recovery package.');
  if (!input.shopId.trim() || input.shopId.length > 100 || !Number.isFinite(Date.parse(input.exportedAt))
    || (input.cloudShopId !== undefined && (typeof input.cloudShopId !== 'string' || !input.cloudShopId.trim() || input.cloudShopId.length > 100))) {
    throw new Error('Recovery package metadata is invalid.');
  }
  if (expectedShopId && input.shopId !== expectedShopId) {
    throw new Error('Encrypted recovery package Shop Backup ID does not match its envelope.');
  }
  return {
    format: RECOVERY_PACKAGE_FORMAT,
    version: 1,
    shopId: input.shopId,
    ...(typeof input.cloudShopId === 'string' ? { cloudShopId: input.cloudShopId } : {}),
    exportedAt: input.exportedAt,
    state: input.state,
    syncQueue: validateRecoveryQueue(input.syncQueue, typeof input.cloudShopId === 'string' ? input.cloudShopId : undefined),
  };
}

export function createRecoveryPackage(
  state: POSState,
  queue: QueueOp[],
  shopId: string,
  exportedAt: string,
  cloudShopId?: string,
): RecoveryPackageV1 {
  return validateRecoveryPackage({
    format: RECOVERY_PACKAGE_FORMAT,
    version: 1,
    shopId,
    ...(cloudShopId ? { cloudShopId } : {}),
    exportedAt,
    state,
    syncQueue: queue,
  }, shopId);
}
