export type CloudRecordQueuePreflightIssue = {
  opId: string;
  recordType: string;
  reason: 'malformed_payload' | 'missing_cloud_scope' | 'cloud_scope_mismatch' | 'cloud_scope_unresolved';
};

type QueueRecordForPreflight = {
  id: string;
  type: string;
  payload?: string;
};

/**
 * Inspect every queued Cloud mutation before any Cloud operation starts.
 * Legacy or malformed rows cannot be safely attributed to the active Cloud
 * identity, so the caller must keep the entire queue untouched and stop flush.
 */
export function findUnsafeCloudRecordQueueEntry(
  ops: readonly QueueRecordForPreflight[],
  expectedScope: { shopId: string; userId: string } | null,
): CloudRecordQueuePreflightIssue | null {
  const cloudScopedQueueTypes = new Set([
    'sale_create', 'purchase_receive', 'return_create',
    'sale_reversal_request', 'sale_reversal_approve', 'sale_reversal_reject',
    'repair_delivery', 'branch_stock_adjustment', 'inventory_units_add', 'inventory_unit_delete',
  ]);
  const recordType = (type: string) => type === 'sale_create' ? 'sale' : type === 'purchase_receive' ? 'purchase' : type;

  for (const op of ops) {
    if (!cloudScopedQueueTypes.has(op.type)) continue;

    let parsed: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(op.payload || '');
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { opId: op.id, recordType: recordType(op.type), reason: 'malformed_payload' };
      }
      parsed = value as Record<string, unknown>;
    } catch {
      return { opId: op.id, recordType: recordType(op.type), reason: 'malformed_payload' };
    }

    const scope = parsed.cloudScope as { shopId?: unknown; userId?: unknown } | undefined;
    const hasScope = typeof scope?.shopId === 'string' && !!scope.shopId.trim()
      && typeof scope?.userId === 'string' && !!scope.userId.trim();
    const saleInput = parsed.input as { lines?: unknown } | undefined;
    const purchaseInput = parsed.input as { deviceId?: unknown; purchase?: unknown } | undefined;
    const payloadShapeValid = op.type === 'sale_create'
      ? typeof parsed.saleId === 'string' && !!parsed.saleId.trim()
        && !!saleInput && typeof saleInput === 'object' && Array.isArray(saleInput.lines)
      : op.type === 'purchase_receive'
        ? typeof parsed.purchaseId === 'string' && !!parsed.purchaseId.trim()
          && !!purchaseInput && typeof purchaseInput === 'object'
          && typeof purchaseInput.deviceId === 'string' && !!purchaseInput.deviceId.trim()
          && !!purchaseInput.purchase && typeof purchaseInput.purchase === 'object'
          && !Array.isArray(purchaseInput.purchase)
        : true;

    if (!payloadShapeValid) {
      return { opId: op.id, recordType: recordType(op.type), reason: 'malformed_payload' };
    }
    if (!hasScope) {
      return { opId: op.id, recordType: recordType(op.type), reason: 'missing_cloud_scope' };
    }
    if (!expectedScope) {
      return { opId: op.id, recordType: recordType(op.type), reason: 'cloud_scope_unresolved' };
    }
    if (scope?.shopId !== expectedScope.shopId || scope?.userId !== expectedScope.userId) {
      return { opId: op.id, recordType: recordType(op.type), reason: 'cloud_scope_mismatch' };
    }
  }
  return null;
}

/** A missing tracked unit is the desired final state for a queued delete retry. */
export function isAlreadyAbsentInventoryUnitError(error: unknown): boolean {
  return typeof error === 'string'
    && error.trim().toLowerCase() === 'inventory unit was not found in this shop';
}
