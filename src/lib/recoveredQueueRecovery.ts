import type { QueueOp } from './db';
import type { POSState, Purchase, Sale } from './types';
import { DEFAULT_BUSINESS_TIMEZONE } from './utils';

export type VerifiedDriveCloudRecoveryMarker = {
  version: 1;
  shopId: string;
  driveShopId: string;
  revision: number;
  verifiedAt: string;
};

export type RecoveredQueueCloudScope = { shopId: string; userId: string };

export type RecoveredQueueApproval = {
  kind: 'verified_drive_restore_admin_approval';
  approvedByUserId: string;
  approvedAt: string;
  driveShopId: string;
  cloudSnapshotRevision: number;
  previousDeviceId?: string;
};

export function isVerifiedDriveCloudRecoveryMarker(value: unknown): value is VerifiedDriveCloudRecoveryMarker {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const marker = value as Partial<VerifiedDriveCloudRecoveryMarker>;
  return marker.version === 1
    && typeof marker.shopId === 'string' && !!marker.shopId.trim()
    && typeof marker.driveShopId === 'string' && !!marker.driveShopId.trim()
    && Number.isSafeInteger(marker.revision) && Number(marker.revision) > 0
    && typeof marker.verifiedAt === 'string' && Number.isFinite(Date.parse(marker.verifiedAt));
}

export function isMissingCloudScopeQueueOperation(operation: QueueOp): boolean {
  if (operation.type !== 'sale_create' && operation.type !== 'purchase_receive' && operation.type !== 'repair_delivery') return false;
  try {
    const parsed = JSON.parse(operation.payload) as Record<string, unknown>;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && (parsed.cloudScope === undefined || parsed.cloudScope === null);
  } catch {
    return false;
  }
}

function stableJson(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (!input || typeof input !== 'object') return input;
    const record = input as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).filter(key => record[key] !== undefined).sort()
      .map(key => [key, normalize(record[key])]));
  };
  return JSON.stringify(normalize(value)) ?? 'undefined';
}

function expectedOfflineSaleInput(sale: Sale, state: POSState): Record<string, unknown> {
  const taxableBase = Math.max(0, sale.subtotal - sale.discount - (sale.tradeIn?.value || 0));
  const tradeIn = sale.tradeIn?.addToInventory && sale.tradeIn.productId ? {
    unitId: sale.tradeIn.unitId,
    productId: sale.tradeIn.productId,
    value: sale.tradeIn.value,
    imei: sale.tradeIn.imei,
    serial: sale.tradeIn.serial,
  } : undefined;
  return {
    branchId: sale.branchId || state.settings.branchId || 'local-main',
    customerId: sale.customerId,
    shipping: sale.shipping,
    discount: sale.discount,
    tradeInValue: sale.tradeIn?.value || 0,
    tradeIn,
    taxPct: taxableBase > 0 ? (sale.tax / taxableBase) * 100 : 0,
    pointsRedeemed: sale.pointsRedeemed,
    note: sale.note,
    salesmanId: sale.cashierId,
    lines: sale.items.map(item => ({
      productId: item.productId,
      qty: item.qty,
      discount: item.discount,
      price: item.price,
      unitIds: item.unitIds,
    })),
    payment: sale.payment,
    amountPaid: sale.amountPaid,
    payments: sale.payments,
    clientCreatedAt: sale.clientCreatedAt || sale.date,
    clientBillNo: sale.clientBillNo || sale.billNo,
    timeSource: 'offline_device_unverified',
    businessTimezone: sale.businessTimezone || state.settings.businessTimezone || DEFAULT_BUSINESS_TIMEZONE,
    clockAnomalyDetected: sale.clockAnomalyDetected === true,
  };
}

function queuedOfflineSaleInputMatches(sale: Sale, state: POSState, input: Record<string, unknown>): boolean {
  if (sale.timeSource !== 'offline_device_unverified') return false;
  if (typeof input.clientTimezone !== 'string' || !input.clientTimezone.trim()) return false;
  const keys = [
    'branchId', 'customerId', 'shipping', 'discount', 'tradeInValue', 'tradeIn', 'taxPct',
    'pointsRedeemed', 'note', 'salesmanId', 'lines', 'payment', 'amountPaid', 'payments',
    'clientCreatedAt', 'clientBillNo', 'timeSource', 'businessTimezone', 'clockAnomalyDetected',
  ];
  const actual = Object.fromEntries(keys.map(key => [key, input[key]]));
  return stableJson(actual) === stableJson(expectedOfflineSaleInput(sale, state));
}

function purchaseRecoveryFields(purchase: Purchase): Record<string, unknown> {
  return {
    id: purchase.id,
    branchId: purchase.branchId,
    poNo: purchase.poNo,
    date: purchase.date,
    supplierId: purchase.supplierId,
    supplierName: purchase.supplierName,
    items: purchase.items,
    total: purchase.total,
    supplierInvoiceNo: purchase.supplierInvoiceNo,
    notes: purchase.notes,
  };
}

export function prepareAdminApprovedRecoveredQueuePayload(args: {
  operation: QueueOp;
  state: POSState;
  scope: RecoveredQueueCloudScope;
  marker: VerifiedDriveCloudRecoveryMarker;
  currentDeviceId: string;
  approvedAt: string;
}): { ok: true; payload: string } | { ok: false; error: string } {
  const { operation, state, scope, marker, currentDeviceId, approvedAt } = args;
  if (!scope.shopId.trim() || !scope.userId.trim()) return { ok: false, error: 'The active Cloud Admin identity is incomplete.' };
  if (!isVerifiedDriveCloudRecoveryMarker(marker) || marker.shopId !== scope.shopId) {
    return { ok: false, error: 'This PC has no verified Drive-to-Cloud recovery marker for the active shop.' };
  }
  if (!currentDeviceId.trim() || currentDeviceId.length > 200) return { ok: false, error: 'The current Windows device identity is unavailable.' };
  if (!Number.isFinite(Date.parse(approvedAt))) return { ok: false, error: 'The Admin approval timestamp is invalid.' };
  if (operation.type !== 'sale_create' && operation.type !== 'purchase_receive' && operation.type !== 'repair_delivery') {
    return { ok: false, error: 'Only offline Sale, processed GRN, and delivered Repair operations can use this recovery approval path.' };
  }

  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(operation.payload);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'The pending operation payload is malformed.' };
    parsed = value as Record<string, unknown>;
  } catch {
    return { ok: false, error: 'The pending operation payload is not valid JSON.' };
  }

  if (parsed.cloudScope !== undefined && parsed.cloudScope !== null) {
    return { ok: false, error: 'This operation already contains Cloud identity data. It cannot be rebound by this recovery action.' };
  }
  if (parsed.recoveryApproval !== undefined) return { ok: false, error: 'This operation already has a recovery approval record.' };

  let previousDeviceId: string | undefined;
  let nextPayload: Record<string, unknown>;

  if (operation.type === 'sale_create') {
    const saleId = typeof parsed.saleId === 'string' ? parsed.saleId.trim() : '';
    const input = parsed.input && typeof parsed.input === 'object' && !Array.isArray(parsed.input)
      ? parsed.input as Record<string, unknown> : null;
    if (!saleId || operation.id !== `sale:${saleId}` || !input || !Array.isArray(input.lines)) {
      return { ok: false, error: 'The pending Sale ID or payload structure is invalid.' };
    }
    const sale = state.sales.find(item => item.id === saleId);
    if (!sale || !queuedOfflineSaleInputMatches(sale, state, input)) {
      return { ok: false, error: 'The queued Sale does not exactly match an offline-created Sale in the restored POS data. Keep it paused for manual review.' };
    }
    nextPayload = { ...parsed, cloudScope: scope };
  } else if (operation.type === 'purchase_receive') {
    const purchaseId = typeof parsed.purchaseId === 'string' ? parsed.purchaseId.trim() : '';
    const input = parsed.input && typeof parsed.input === 'object' && !Array.isArray(parsed.input)
      ? parsed.input as Record<string, unknown> : null;
    const queuedPurchase = input?.purchase && typeof input.purchase === 'object' && !Array.isArray(input.purchase)
      ? input.purchase as Record<string, unknown> : null;
    const deviceId = typeof input?.deviceId === 'string' ? input.deviceId.trim() : '';
    if (!purchaseId || operation.id !== `purchase-receive:${purchaseId}` || !input || !queuedPurchase || !deviceId
      || queuedPurchase.id !== purchaseId || queuedPurchase.status !== 'pending') {
      return { ok: false, error: 'The pending GRN ID or original receive payload is invalid.' };
    }
    const purchase = state.purchases.find(item => item.id === purchaseId);
    if (!purchase || purchase.status !== 'received'
      || stableJson(purchaseRecoveryFields(queuedPurchase as unknown as Purchase)) !== stableJson(purchaseRecoveryFields(purchase))) {
      return { ok: false, error: 'The queued GRN does not match a fully processed GRN in the restored POS data. Keep it paused for manual review.' };
    }
    previousDeviceId = deviceId;
    nextPayload = {
      ...parsed,
      cloudScope: scope,
      input: { ...input, deviceId: currentDeviceId },
    };
  } else {
    const repairId = typeof parsed.repairId === 'string' ? parsed.repairId.trim() : '';
    const queuedRepair = parsed.repair && typeof parsed.repair === 'object' && !Array.isArray(parsed.repair)
      ? parsed.repair as Record<string, unknown> : null;
    const deviceId = typeof parsed.deviceId === 'string' ? parsed.deviceId.trim() : '';
    if (!repairId || operation.id !== `repair-delivery:${repairId}` || !queuedRepair || !deviceId
      || queuedRepair.id !== repairId || queuedRepair.status !== 'delivered'
      || typeof queuedRepair.partsDeductedAt !== 'string' || !Number.isFinite(Date.parse(queuedRepair.partsDeductedAt))) {
      return { ok: false, error: 'The pending Repair ID or delivery payload is invalid.' };
    }
    const repair = state.repairs.find(item => item.id === repairId);
    if (!repair || repair.status !== 'delivered' || !repair.partsDeductedAt
      || stableJson(queuedRepair) !== stableJson(repair)) {
      return { ok: false, error: 'The queued Repair delivery does not exactly match a delivered Repair in the restored POS data. Keep it paused for manual review.' };
    }
    previousDeviceId = deviceId;
    nextPayload = { ...parsed, cloudScope: scope, deviceId: currentDeviceId };
  }

  const recoveryApproval: RecoveredQueueApproval = {
    kind: 'verified_drive_restore_admin_approval',
    approvedByUserId: scope.userId,
    approvedAt,
    driveShopId: marker.driveShopId,
    cloudSnapshotRevision: marker.revision,
    ...(previousDeviceId ? { previousDeviceId } : {}),
  };
  return { ok: true, payload: JSON.stringify({ ...nextPayload, recoveryApproval }) };
}
