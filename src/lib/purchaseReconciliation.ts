import type { InventoryUnit, Product, Purchase, POSState } from './types';
import type { QueueOp } from './db';

/**
 * Returns GRN IDs that still have a durable cloud/local recovery operation.
 * Stable queue IDs are preferred; legacy/random queue IDs fall back to payload.
 */
export function getPendingPurchaseReceiveIds(operations: readonly QueueOp[]): Set<string> {
  const pending = new Set<string>();
  for (const operation of operations) {
    if (operation.type !== 'purchase_receive') continue;
    const prefix = 'purchase-receive:';
    let purchaseId = operation.id.startsWith(prefix) ? operation.id.slice(prefix.length) : '';
    if (!purchaseId) {
      try {
        const payload = JSON.parse(operation.payload) as { purchaseId?: unknown };
        if (typeof payload.purchaseId === 'string') purchaseId = payload.purchaseId;
      } catch { /* malformed legacy queue item stays visible but cannot identify a draft */ }
    }
    if (purchaseId) pending.add(purchaseId);
  }
  return pending;
}


export interface PurchaseReceivePlan {
  productStockDelta: Map<string, number>;
  productCost: Map<string, number>;
  trackedUnitCount: Map<string, number>;
}

export interface PurchaseValidationResult {
  ok: boolean;
  error?: string;
}

export interface PurchaseReceivePlanResult extends PurchaseValidationResult {
  plan?: PurchaseReceivePlan;
}

/** Validates explicit IMEI/Serial values before a tracked purchase can be saved or received. */
export function validatePurchaseUnitIdentifiers(
  po: Purchase,
  products: readonly Product[],
  existingUnits: readonly InventoryUnit[] = [],
): PurchaseValidationResult {
  if (!po || !Array.isArray(po.items)) return { ok: false, error: 'GRN items are invalid.' };
  const productById = new Map(products.map(p => [p.id, p]));
  const seenImei = new Set<string>();
  const seenSerial = new Set<string>();
  for (const unit of existingUnits) {
    if (unit.imei?.trim()) seenImei.add(unit.imei.trim().toLowerCase());
    if (unit.serial?.trim()) seenSerial.add(unit.serial.trim().toLowerCase());
  }
  for (const item of po.items) {
    const product = productById.get(item.productId);
    if (!product) return { ok: false, error: (item.name || 'Product') + ': product no longer exists in Inventory.' };
    const trackedImei = !!product.trackImei;
    const trackedSerial = !!product.trackSerial;
    if (!trackedImei && !trackedSerial) {
      if (item.unitIdentifiers?.length) return { ok: false, error: item.name + ': this product is not configured for IMEI/Serial tracking.' };
      continue;
    }
    if (!Array.isArray(item.unitIdentifiers) || item.unitIdentifiers.length !== item.qty) {
      const got = Array.isArray(item.unitIdentifiers) ? item.unitIdentifiers.length : 0;
      const kind = trackedImei && trackedSerial ? 'IMEI and Serial pair' : trackedImei ? 'IMEI' : 'Serial number';
      return { ok: false, error: item.name + ': enter one ' + kind + ' for every unit (expected ' + item.qty + ', got ' + got + ').' };
    }
    for (let index = 0; index < item.unitIdentifiers.length; index++) {
      const raw = item.unitIdentifiers[index] || {};
      const imei = raw.imei?.trim() || '';
      const serial = raw.serial?.trim() || '';
      if (trackedImei && !imei) return { ok: false, error: item.name + ': unit ' + (index + 1) + ' is missing its IMEI.' };
      if (trackedSerial && !serial) return { ok: false, error: item.name + ': unit ' + (index + 1) + ' is missing its Serial number.' };
      if (!trackedImei && imei) return { ok: false, error: item.name + ': IMEI was entered but this product does not track IMEI.' };
      if (!trackedSerial && serial) return { ok: false, error: item.name + ': Serial number was entered but this product does not track Serial.' };
      if (imei) {
        const key = imei.toLowerCase();
        if (seenImei.has(key)) return { ok: false, error: 'IMEI ' + imei + ' already exists in stock.' };
        seenImei.add(key);
      }
      if (serial) {
        const key = serial.toLowerCase();
        if (seenSerial.has(key)) return { ok: false, error: 'Serial ' + serial + ' already exists in stock.' };
        seenSerial.add(key);
      }
    }
  }
  return { ok: true };
}

/** Builds a deterministic receive plan and returns the exact validation error. */
export function buildPurchaseReceivePlan(po: Purchase, products: readonly Product[]): PurchaseReceivePlanResult {
  if (!po || !po.id) return { ok: false, error: 'GRN is invalid.' };
  if (!po.supplierId || !po.supplierName?.trim()) return { ok: false, error: 'Select a supplier.' };
  if (!Array.isArray(po.items) || po.items.length === 0) return { ok: false, error: 'Add at least one product line.' };
  if (!Number.isFinite(po.total) || po.total < 0) return { ok: false, error: 'GRN total is invalid.' };

  const productById = new Map(products.map(p => [p.id, p]));
  const productStockDelta = new Map<string, number>();
  const productCost = new Map<string, number>();
  const trackedUnitCount = new Map<string, number>();
  let calculatedTotal = 0;
  for (const item of po.items) {
    const product = productById.get(item.productId);
    if (!product) return { ok: false, error: (item.name || 'Product') + ': product no longer exists in Inventory.' };
    if (!Number.isFinite(item.qty) || !Number.isInteger(item.qty) || item.qty <= 0) return { ok: false, error: 'Quantity must be a positive whole number.' };
    if (!Number.isFinite(item.cost) || item.cost < 0) return { ok: false, error: item.name + ': cost cannot be negative.' };
    if (productStockDelta.has(item.productId)) return { ok: false, error: 'This product appears more than once in the GRN.' };
    if (item.updateSellingPrice && (!Number.isFinite(item.sellingPrice) || (item.sellingPrice ?? 0) < 0)) return { ok: false, error: item.name + ': selling price is invalid.' };
    const lineTotal = item.qty * item.cost;
    if (!Number.isFinite(lineTotal) || lineTotal < 0) return { ok: false, error: item.name + ': line total is invalid.' };
    calculatedTotal += lineTotal;
    if (!Number.isFinite(calculatedTotal)) return { ok: false, error: 'GRN total is too large.' };
    productStockDelta.set(item.productId, item.qty);
    productCost.set(item.productId, item.cost);
    if (product.trackImei || product.trackSerial) trackedUnitCount.set(item.productId, item.qty);
  }
  if (Math.abs(calculatedTotal - po.total) > 0.01) return { ok: false, error: 'GRN total mismatch: expected ' + calculatedTotal.toFixed(2) + ', got ' + po.total.toFixed(2) + '.' };
  return { ok: true, plan: { productStockDelta, productCost, trackedUnitCount } };
}

/**
 * Purchase-scoped units are safe to identify for reconciliation only when
 * their purchaseId matches exactly. This intentionally does not delete units.
 */
export function getPurchaseUnits(units: readonly InventoryUnit[], purchaseId: string): InventoryUnit[] {
  return units.filter(u => u.purchaseId === purchaseId);
}

/** Received purchase orders must not be destructively deleted. */
export function canDeletePurchase(po: Purchase): boolean {
  return po.status === 'pending';
}


export interface PurchaseReceiveStateResult {
  ok: boolean;
  state: POSState;
  error?: string;
  alreadyReceived?: boolean;
}

/**
 * Pure, idempotent local GRN state transition.
 * Callers must provide stable unit IDs and a timestamp before scheduling a
 * React state updater; this function intentionally performs no I/O or mutation.
 */
export function applyPurchaseReceiveToState(
  state: POSState,
  purchaseId: string,
  branchId: string,
  processorName: string | undefined,
  receivedAt: string,
  unitIdsByProduct: Readonly<Record<string, readonly string[]>>,
): PurchaseReceiveStateResult {
  const purchase = state.purchases.find(item => item.id === purchaseId);
  if (!purchase) return { ok: false, state, error: 'GRN draft was not found.' };
  if (purchase.status === 'received') return { ok: true, state, alreadyReceived: true };
  if (purchase.status !== 'pending') return { ok: false, state, error: 'This GRN is no longer a pending draft.' };

  const planResult = buildPurchaseReceivePlan(purchase, state.products);
  if (!planResult.ok || !planResult.plan) {
    return { ok: false, state, error: planResult.error || 'GRN validation failed before processing.' };
  }
  const unitResult = validatePurchaseUnitIdentifiers(purchase, state.products, state.units || []);
  if (!unitResult.ok) return { ok: false, state, error: unitResult.error || 'IMEI/Serial validation failed before processing.' };

  const newUnits: InventoryUnit[] = [];
  const products = state.products.map(product => {
    const delta = planResult.plan!.productStockDelta.get(product.id);
    if (delta === undefined) return product;
    const cost = planResult.plan!.productCost.get(product.id);
    const trackedQty = planResult.plan!.trackedUnitCount.get(product.id) || 0;
    const purchaseItem = purchase.items.find(item => item.productId === product.id);
    if (trackedQty > 0 && (product.trackImei || product.trackSerial)) {
      const identifiers = purchaseItem?.unitIdentifiers || [];
      const stableIds = unitIdsByProduct[product.id] || [];
      if (stableIds.length !== identifiers.length) return product;
      for (let index = 0; index < identifiers.length; index++) {
        const identifier = identifiers[index];
        newUnits.push({
          id: stableIds[index], productId: product.id, branchId,
          imei: product.trackImei ? identifier.imei?.trim() : undefined,
          serial: product.trackSerial ? identifier.serial?.trim() : undefined,
          status: 'in_stock', purchaseId: purchase.id, cost,
          expiryDate: purchaseItem?.expiryDate, note: 'From ' + purchase.poNo, createdAt: receivedAt,
        } as InventoryUnit);
      }
    }
    const sellingPrice = purchaseItem?.updateSellingPrice ? purchaseItem.sellingPrice : undefined;
    return {
      ...product,
      stock: product.stock + delta,
      ...(cost !== undefined ? { cost } : {}),
      ...(sellingPrice !== undefined ? { price: Math.round(sellingPrice * 100) / 100 } : {}),
    };
  });

  const hasMissingTrackedIds = purchase.items.some(item => {
    const product = state.products.find(candidate => candidate.id === item.productId);
    return !!(product?.trackImei || product?.trackSerial)
      && (unitIdsByProduct[item.productId] || []).length !== (item.unitIdentifiers || []).length;
  });
  if (hasMissingTrackedIds) {
    return { ok: false, state, error: 'Stable tracked-unit identifiers are missing; GRN was not applied locally.' };
  }

  return {
    ok: true,
    state: {
      ...state,
      purchases: state.purchases.map(item => item.id === purchaseId
        ? { ...item, branchId, status: 'received' as const, ...(processorName ? { processedAt: receivedAt, processedBy: processorName } : {}) }
        : item),
      products,
      units: [...newUnits, ...(state.units || [])],
    },
  };
}


export interface DurablePurchaseReceiveResult {
  ok: boolean;
  state?: POSState;
  error?: string;
  alreadyReceived?: boolean;
}

/**
 * Reconcile a cloud-confirmed GRN against the latest durable local snapshot.
 * The caller must only invoke this after the idempotent cloud receive succeeds.
 * A failed local save is never treated as complete, so its durable queue marker
 * can remain pending and retry this same transition after restart.
 */
export async function reconcilePurchaseReceiveDurably(input: {
  loadState: () => Promise<POSState | null>;
  saveState: (state: POSState) => Promise<boolean>;
  purchaseId: string;
  branchId: string;
  processorName?: string;
  receivedAt: string;
  unitIdsByProduct: Readonly<Record<string, readonly string[]>>;
}): Promise<DurablePurchaseReceiveResult> {
  let durableState: POSState | null;
  try {
    durableState = await input.loadState();
  } catch {
    return { ok: false, error: 'Unable to load the last durable POS state for GRN recovery.' };
  }
  if (!durableState) {
    return { ok: false, error: 'The last durable POS state is unavailable for GRN recovery.' };
  }

  const localReceive = applyPurchaseReceiveToState(
    durableState,
    input.purchaseId,
    input.branchId,
    input.processorName,
    input.receivedAt,
    input.unitIdsByProduct,
  );
  if (!localReceive.ok) {
    return { ok: false, state: durableState, error: localReceive.error || 'GRN local reconciliation failed.' };
  }
  if (!localReceive.alreadyReceived) {
    let saved = false;
    try {
      saved = await input.saveState(localReceive.state);
    } catch {
      saved = false;
    }
    if (!saved) {
      return { ok: false, state: durableState, error: 'GRN cloud receive is confirmed but local IndexedDB reconciliation is not durable yet.' };
    }
  }

  return {
    ok: true,
    state: localReceive.state,
    alreadyReceived: localReceive.alreadyReceived,
  };
}
