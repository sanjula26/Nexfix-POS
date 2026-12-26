/** Durable connectivity helpers and local sync queue. */
import type { InventoryUnit, Product, Purchase } from './types';
import { idbAcknowledgeQueue, idbEnqueue, idbListQueue, idbLoadState, idbGetMetaValue } from './db';
import { getCloudActivityScope } from './cloudActivity';
import { findUnsafeCloudRecordQueueEntry } from './cloudQueueSafety';
import { acknowledgeCloudRecordQueue, isCloudRecordReplayScopeValid, markCloudRecordSyncRetry, notifyCloudRecordSyncChanged } from './cloudRecordSync';
import { getMachineIdentity } from './machine';
import { getClientTimeZone, DEFAULT_BUSINESS_TIMEZONE } from './utils';
import { createNormalizedCatalogSyncCache } from './cloudSyncFingerprint';
import { getMissingOfflineSaleQueueIds } from './offlineQueueReconciliation';
import { completeSaleAtomic, addInventoryUnitsAtomic, adjustBranchStockAtomic, resolveCloudSalesmanId, registerTradeInAtomic, processSaleReturnAtomic, resolveSaleReturnLines, syncStateSnapshot, downloadStateSnapshot, ensureCloudShop, syncNormalizedCatalog, requestSaleReversal, approveSaleReversal, rejectSaleReversal, receivePurchaseAtomic, processRepairDeliveryAtomic } from './cloudSync';

export type Connectivity = 'online' | 'offline' | 'unknown';
export function getConnectivity(): Connectivity { if(typeof navigator==='undefined') return 'unknown'; return navigator.onLine?'online':'offline'; }
export function onConnectivityChange(cb:(status:Connectivity)=>void):()=>void { const up=()=>cb('online'); const down=()=>cb('offline'); window.addEventListener('online',up); window.addEventListener('offline',down); return()=>{window.removeEventListener('online',up);window.removeEventListener('offline',down);}; }

/**
 * Persists a pending local write. While offline, materialize local sales into
 * durable normalized transaction jobs. A sale job is keyed by its stable sale ID,
 * and existing queued sale IDs are checked before writing so repeated local-state
 * persistence does not repeatedly serialize/rewrite the same pending sale jobs.
 */
export async function queueWrite(note?:string, options:{enqueueSnapshot?:boolean;materializeOfflineSales?:boolean}={}):Promise<void>{
  if(options.enqueueSnapshot !== false){
    const queued=await idbEnqueue({type:'state_write',note});
    if(!queued)throw new Error('Local sync storage is unavailable; write was not queued safely.');
  }
  const state=await idbLoadState();
  if(!state) return;
  const recoveryHold = await idbGetMetaValue('recovery_queue_hold');
  if(options.materializeOfflineSales === false || (recoveryHold === true && options.materializeOfflineSales !== true)) return;
  const missingSaleIds=new Set(getMissingOfflineSaleQueueIds(state,await idbListQueue()));
  for(const sale of state.sales){
    // Only replay sales explicitly created offline. Historical/server-confirmed
    // receipts must never be re-attributed to whichever Cloud shop is signed in now.
    if(!missingSaleIds.has(sale.id)) continue;
    const payload={
      // Restored Sales must stay unscoped until the Admin approves each record and its duplicate check.
      cloudScope: recoveryHold === true ? undefined : getCloudActivityScope() || undefined,
      saleId:sale.id,
      input:{
        branchId:sale.branchId || state.settings.branchId || 'local-main',
        customerId:sale.customerId,
        shipping:sale.shipping,
        discount:sale.discount,
        tradeInValue:sale.tradeIn?.value || 0,
        tradeIn: sale.tradeIn?.addToInventory && sale.tradeIn.productId ? {
          unitId: sale.tradeIn.unitId,
          productId: sale.tradeIn.productId,
          value: sale.tradeIn.value,
          imei: sale.tradeIn.imei,
          serial: sale.tradeIn.serial,
        } : undefined,
        taxPct:Math.max(0,sale.subtotal-sale.discount-(sale.tradeIn?.value || 0))>0 ? (sale.tax / Math.max(0,sale.subtotal-sale.discount-(sale.tradeIn?.value || 0))) * 100 : 0,
        pointsRedeemed:sale.pointsRedeemed,
        note:sale.note,
        salesmanId:sale.cashierId,
        lines:sale.items.map(item=>({productId:item.productId,qty:item.qty,discount:item.discount,price:item.price,unitIds:item.unitIds})),
        payment:sale.payment,
        amountPaid:sale.amountPaid,
        payments:sale.payments,
        clientCreatedAt:sale.clientCreatedAt || sale.date,
        clientTimezone:sale.clientTimezone || getClientTimeZone(),
        clientBillNo:sale.timeSource === 'offline_device_unverified' ? (sale.clientBillNo || sale.billNo) : undefined,
        timeSource:sale.timeSource === 'offline_device_unverified' ? 'offline_device_unverified' : 'server_confirmed',
        businessTimezone:sale.businessTimezone || state.settings.businessTimezone || DEFAULT_BUSINESS_TIMEZONE,
        clockAnomalyDetected:sale.clockAnomalyDetected === true,
      },
    };
    const ok=await idbEnqueue({type:'sale_create',id:`sale:${sale.id}`,payload:JSON.stringify(payload)});
    if(!ok)throw new Error('Local sync storage is unavailable; sale was not queued safely.');
  }
  notifyCloudRecordSyncChanged();
}

export async function queueBranchStockAdjustment(input:{shopId?:string;branchId:string;deviceId:string;productId:string;delta:number;note:string;adjustmentId:string;baseProduct?:Product}):Promise<void>{
  const queued=await idbEnqueue({type:'branch_stock_adjustment',id:`branch-adjust:${input.adjustmentId}`,payload:JSON.stringify({...input,cloudScope:getCloudActivityScope()||undefined})});
  if(!queued)throw new Error('Local sync storage is unavailable; stock adjustment was not queued safely.');
}
export async function queueInventoryUnitsAdd(input:{shopId?:string;branchId:string;deviceId:string;units:InventoryUnit[];newUnitIds:string[];operationId:string}):Promise<void>{
  const queued=await idbEnqueue({type:'inventory_units_add',id:`inventory-units:${input.operationId}`,payload:JSON.stringify({...input,cloudScope:getCloudActivityScope()||undefined})});
  if(!queued)throw new Error('Local sync storage is unavailable; tracked units were not queued safely.');
}
export async function queueInventoryUnitDelete(input:{shopId?:string;branchId:string;deviceId:string;unit:InventoryUnit;operationId:string}):Promise<void>{
  const queued=await idbEnqueue({type:'inventory_unit_delete',id:`inventory-unit-delete:${input.operationId}`,payload:JSON.stringify({...input,cloudScope:getCloudActivityScope()||undefined})});
  if(!queued)throw new Error('Local sync storage is unavailable; tracked-unit deletion was not queued safely.');
}
export async function queueRepairDelivery(repairId:string,repair:unknown,deviceId:string):Promise<void>{const queued=await idbEnqueue({type:'repair_delivery',id:`repair-delivery:${repairId}`,payload:JSON.stringify({repairId,repair,deviceId,cloudScope:getCloudActivityScope()||undefined})});if(!queued)throw new Error('Local sync storage is unavailable; repair delivery was not queued safely.');}
export async function queuePurchaseReceive(purchaseId:string,input:{deviceId:string;purchase:unknown}):Promise<void>{const queued=await idbEnqueue({type:'purchase_receive',id:`purchase-receive:${purchaseId}`,payload:JSON.stringify({purchaseId,input,cloudScope:getCloudActivityScope()||undefined})});if(!queued)throw new Error('Local sync storage is unavailable; GRN was not queued safely.');notifyCloudRecordSyncChanged();}
export async function queueSaleCreate(saleId:string,input:unknown):Promise<void>{const queued=await idbEnqueue({type:'sale_create',id:`sale:${saleId}`,payload:JSON.stringify({saleId,input,cloudScope:getCloudActivityScope()||undefined})});if(!queued)throw new Error('Local sync storage is unavailable; sale was not queued safely.');notifyCloudRecordSyncChanged();}
export async function queueReturnCreate(returnId:string,input:{saleId:string;reason:string;mode:'refund'|'replace';paymentMethod?:string;lines:Array<{product_id:string;qty:number;unit_ids?:string[]}>}):Promise<void>{const queued=await idbEnqueue({type:'return_create',id:`return:${returnId}`,payload:JSON.stringify({returnId,input,cloudScope:getCloudActivityScope()||undefined})});if(!queued)throw new Error('Local sync storage is unavailable; return was not queued safely.');}
export async function queueSaleReversalRequest(requestId:string,input:{saleId:string;reason:string}):Promise<void>{const queued=await idbEnqueue({type:'sale_reversal_request',id:`sale-reversal-request:${requestId}`,payload:JSON.stringify({requestId,input,cloudScope:getCloudActivityScope()||undefined})});if(!queued)throw new Error('Local sync storage is unavailable; reversal request was not queued safely.');}
export async function queueSaleReversalApproval(requestId:string):Promise<void>{const queued=await idbEnqueue({type:'sale_reversal_approve',id:`sale-reversal-approve:${requestId}`,payload:JSON.stringify({requestId,cloudScope:getCloudActivityScope()||undefined})});if(!queued)throw new Error('Local sync storage is unavailable; reversal approval was not queued safely.');}
export async function queueSaleReversalRejection(requestId:string,note?:string):Promise<void>{const queued=await idbEnqueue({type:'sale_reversal_reject',id:`sale-reversal-reject:${requestId}`,payload:JSON.stringify({requestId,note,cloudScope:getCloudActivityScope()||undefined})});if(!queued)throw new Error('Local sync storage is unavailable; reversal rejection was not queued safely.');}
export async function getPendingSyncOperations(){return idbListQueue();}

let flushInFlight: Promise<{flushed:number;pending:number;synced:boolean;conflict:boolean}> | null = null;
let flushInFlightAllowRecoveredResume = false;

/** Legacy queue rows lack the original cloud user. Re-verify the same authenticated
 * membership after the positive write and record the receipt under that uploader,
 * never by guessing which user created the old local record. */
async function reverifyLegacyReceiptScope(
  expectedScope: { shopId: string; userId: string } | null,
): Promise<{ shopId: string; userId: string } | null> {
  if (!expectedScope?.shopId || !expectedScope.userId) return null;
  const current = await ensureCloudShop('Nexfix Shop');
  if (!current.ok || !current.shopId || !current.userId ||
      current.shopId !== expectedScope.shopId || current.userId !== expectedScope.userId) return null;
  return { shopId: current.shopId, userId: current.userId };
}

function isCurrentQueuedCloudScopeValid(
  queuedScope: { shopId?: string; userId?: string } | null | undefined,
  shop: { ok: boolean; shopId?: string; userId?: string },
): boolean {
  if (!shop.ok || !shop.shopId || !shop.userId) return false;
  const verifiedScope = { shopId: shop.shopId, userId: shop.userId };
  return isCloudRecordReplayScopeValid(queuedScope, verifiedScope, getCloudActivityScope());
}

/** Flush normalized transactions first, then legacy snapshot writes. */
export function flushSyncQueue(allowRecoveredResume = false):Promise<{flushed:number;pending:number;synced:boolean;conflict:boolean}>{
  if (flushInFlight) {
    const activeFlush = flushInFlight;
    // An explicit Admin resume must not be swallowed by a normal flush that
    // started while the recovery hold was active. Wait for it, then retry once
    // with the Admin-approved flag; ordinary callers still share the in-flight work.
    if (allowRecoveredResume && !flushInFlightAllowRecoveredResume) {
      return activeFlush.then(
        () => flushSyncQueue(true),
        () => flushSyncQueue(true),
      );
    }
    return activeFlush;
  }
  flushInFlightAllowRecoveredResume = allowRecoveredResume;
  flushInFlight=(async()=>{
    const ops=await idbListQueue();
    const recoveredQueueHold = await idbGetMetaValue('recovery_queue_hold');
    if (recoveredQueueHold === true && !allowRecoveredResume && ops.length > 0) {
      // Restored queue entries may already have been committed by another POS installation.
      // Keep them local until an administrator explicitly reviews and resumes.
      return { flushed: 0, pending: ops.length, synced: false, conflict: true };
    }
    const preflightIssue = findUnsafeCloudRecordQueueEntry(ops, getCloudActivityScope());
    if (preflightIssue) {
      if (typeof window !== 'undefined') window.setTimeout(() => window.alert(
        preflightIssue.reason === 'cloud_scope_unresolved'
          ? 'Nexfix POS: The original Cloud shop binding is not verified on this PC yet. Pending operations were kept locally; no Cloud records or snapshot were uploaded. Finish the verified original-shop recovery before syncing.'
          : preflightIssue.reason === 'missing_cloud_scope'
            ? 'Nexfix POS: A pending Cloud operation has no saved original Cloud identity. The entire sync queue was kept on this PC; no Cloud records or snapshot were uploaded. This record needs a safe recovery review before syncing.'
            : preflightIssue.reason === 'malformed_payload'
              ? 'Nexfix POS: A pending Cloud operation has damaged or incomplete data. The entire sync queue was kept on this PC; no Cloud records or snapshot were uploaded. This record needs a safe recovery review before syncing.'
              : 'Nexfix POS: A pending Cloud operation belongs to a different Cloud account/shop. The entire sync queue was kept on this PC; no Cloud records or snapshot were uploaded. Sign in to the original Cloud account/shop before syncing.'
      ), 0);
      return { flushed: 0, pending: ops.length, synced: false, conflict: true };
    }
    let flushed=0;
    let blockedLegacyCloudRecord = false;
    let blockedUnsafeInventoryDelete = false;
    const acknowledged:string[]=[];
    const state=await idbLoadState();
    const catalogSyncCache = createNormalizedCatalogSyncCache<Awaited<ReturnType<typeof syncNormalizedCatalog>>>();
    const syncCatalogOnce = async (
      catalogState: Parameters<typeof syncNormalizedCatalog>[0],
      shopId: string,
    ) => {
      const cached = catalogSyncCache.get(shopId, catalogState);
      if (cached) return cached;
      const result = await syncNormalizedCatalog(catalogState, shopId, { allowDuringRecovery: allowRecoveredResume });
      catalogSyncCache.remember(shopId, catalogState, result);
      return result;
    };

    for(const op of ops){
      if(op.type==='inventory_unit_delete'){
        // This operation currently requires two separate Cloud RPCs (re-add then delete).
        // A crash between them can resurrect a unit, so never replay it automatically.
        blockedUnsafeInventoryDelete = true;
        break;
      }
      if(op.type==='inventory_units_add'){
        try{
          const parsed=JSON.parse(op.payload) as {shopId?:string;branchId:string;deviceId:string;units:InventoryUnit[];newUnitIds:string[];operationId:string;cloudScope?:{shopId?:string;userId?:string}};
          const shop=await ensureCloudShop('Nexfix Shop');
          if(!shop.ok || !shop.shopId) break; if(!isCurrentQueuedCloudScopeValid(parsed.cloudScope,shop)) break;
          if(state){
            const newIds=new Set(parsed.newUnitIds||[]);
            const additions=new Map<string,number>();
            for(const unit of parsed.units||[]) if(newIds.has(unit.id)) additions.set(unit.productId,(additions.get(unit.productId)||0)+1);
            const bootstrapState={...state,units:[],products:state.products.map(product=>({...product,stock:Math.max(0,product.stock-(additions.get(product.id)||0))}))};
            const catalog=await syncCatalogOnce(bootstrapState,shop.shopId);
            if(!catalog.ok) break;
          }
          if(!isCurrentQueuedCloudScopeValid(parsed.cloudScope,shop)) break;
          const result=await addInventoryUnitsAtomic({...parsed,shopId:shop.shopId});
          if(!result.ok) break;
          acknowledged.push(op.id); flushed++;
          continue;
        }catch{break;}
      }
      if(op.type==='branch_stock_adjustment'){
        try{
          const parsed=JSON.parse(op.payload) as {shopId?:string;branchId:string;deviceId:string;productId:string;delta:number;note:string;adjustmentId:string;baseProduct?:Product;cloudScope?:{shopId?:string;userId?:string}};
          const shop=await ensureCloudShop('Nexfix Shop');
          if(!shop.ok || !shop.shopId) break; if(!isCurrentQueuedCloudScopeValid(parsed.cloudScope,shop)) break;
          if(parsed.baseProduct && state){
            const hasBaseProduct=state.products.some(product=>product.id===parsed.baseProduct!.id); const bootstrapState={...state,products:hasBaseProduct?state.products.map(product=>product.id===parsed.baseProduct!.id?parsed.baseProduct!:product):[...state.products,parsed.baseProduct!]};
            const catalog=await syncCatalogOnce(bootstrapState,shop.shopId);
            if(!catalog.ok) break;
          }
          if(!isCurrentQueuedCloudScopeValid(parsed.cloudScope,shop)) break;
          const result=await adjustBranchStockAtomic({...parsed,shopId:shop.shopId});
          if(!result.ok && result.error?.includes('Product is not synced to this cloud shop yet') && state){
            if(!isCurrentQueuedCloudScopeValid(parsed.cloudScope,shop)) break;
            const catalog=await syncCatalogOnce(state,shop.shopId);
            if(!catalog.ok) break;
            // Catalog bootstrap already includes this local product's final stock.
            acknowledged.push(op.id); flushed++;
            continue;
          }
          if(!result.ok) break;
          acknowledged.push(op.id); flushed++;
          continue;
        }catch{break;}
      }

      if(op.type==='sale_create'){
        type ParsedSaleQueue = {
          cloudScope?: { shopId?: string; userId?: string };
          saleId: string;
          input: {
            branchId?: string; customerId?: string; shipping?: number; discount: number; tradeInValue?: number;
            tradeIn?: { unitId?: string; productId: string; value: number; imei?: string; serial?: string };
            taxPct: number; pointsRedeemed?: number; note?: string; salesmanId?: string;
            clientCreatedAt?: string; clientTimezone?: string; clientBillNo?: string;
            timeSource?: 'server_confirmed'|'offline_device_unverified'|'legacy_server_recorded';
            clockAnomalyDetected?: boolean;
            lines: Array<{ productId: string; qty: number; discount?: number; price?: number; unitIds?: string[] }>;
            payment: 'cash'|'card'|'bank'|'online_transfer'|'mobile'|'credit'; amountPaid: number;
            payments?: Array<{ method: 'cash'|'card'|'bank'|'online_transfer'|'mobile'|'credit'; amount: number }>;
          };
        };
        let parsed: ParsedSaleQueue;
        try { parsed = JSON.parse(op.payload) as ParsedSaleQueue; } catch { break; }
        if (!parsed.cloudScope?.shopId?.trim() || !parsed.cloudScope.userId?.trim()) {
          // Older queue rows have no provable originating Cloud identity. Keep them local;
          // never replay them into whichever shop happens to be signed in now.
          blockedLegacyCloudRecord = true;
          break;
        }
        const markRetry = async (reason: unknown) => {
          if (!parsed.cloudScope?.shopId || !parsed.cloudScope.userId) return;
          await markCloudRecordSyncRetry('sale', parsed.saleId, 'Offline sale sync', reason,
            { shopId: parsed.cloudScope.shopId, userId: parsed.cloudScope.userId });
        };
        try {
          const shop = await ensureCloudShop('Nexfix Shop');
          if (!shop.ok || !shop.shopId) { await markRetry(shop.error || 'Cloud shop access could not be verified.'); break; }
          const verifiedScope = shop.userId ? { shopId: shop.shopId, userId: shop.userId } : null;
          const activeScopeBeforeCatalog = getCloudActivityScope();
          if (parsed.cloudScope && !isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeCatalog)) {
            await markRetry('The Cloud account or shop changed. Sign in to the original account before replay; no Cloud write was started.');
            break;
          }
          if (state) {
            const catalog = await syncCatalogOnce(state, shop.shopId);
            if (!catalog.ok && catalog.error !== 'Catalog sync requires admin or manager access') {
              await markRetry(catalog.error || 'Product/customer data could not be prepared for Cloud sync.');
              break;
            }
          }
          const payments = (parsed.input.payments && parsed.input.payments.length)
            ? parsed.input.payments.filter(payment => payment.amount > 0).map(payment => ({ method: payment.method, amount: payment.amount }))
            : [{ method: parsed.input.payment, amount: parsed.input.amountPaid }];
          const localSalesman = parsed.input.salesmanId && state
            ? state.users.find(user => user.id === parsed.input.salesmanId && user.active) : undefined;
          const cloudSalesmanId = await resolveCloudSalesmanId(shop.shopId, localSalesman);
          const localSale = state?.sales.find(sale => sale.id === parsed.saleId);
          const clientCreatedAt = parsed.input.clientCreatedAt || localSale?.clientCreatedAt || localSale?.date;
          const recordedTimeSource = parsed.input.timeSource || localSale?.timeSource;
          const timeSource = recordedTimeSource === 'server_confirmed' ? 'server_confirmed' : 'offline_device_unverified';
          if (timeSource === 'offline_device_unverified' && !clientCreatedAt) break;
          const activeScopeBeforeSale = getCloudActivityScope();
          if (parsed.cloudScope && !isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeSale)) {
            await markRetry('The Cloud account or shop changed before the sale write; no Sale was sent to the new account.');
            break;
          }
          const result = await completeSaleAtomic({
            shopId: shop.shopId,
            branchId: parsed.input.branchId || state?.settings.branchId || 'local-main',
            deviceId: getMachineIdentity().id,
            saleId: parsed.saleId,
            customerId: parsed.input.customerId,
            shipping: parsed.input.shipping,
            discount: parsed.input.discount + (parsed.input.tradeInValue || 0),
            taxPct: parsed.input.taxPct,
            pointsRedeemed: parsed.input.pointsRedeemed,
            note: parsed.input.note,
            salesmanId: cloudSalesmanId,
            clientCreatedAt,
            clientTimezone: parsed.input.clientTimezone || localSale?.clientTimezone || getClientTimeZone(),
            clientBillNo: timeSource === 'offline_device_unverified' ? (parsed.input.clientBillNo || localSale?.clientBillNo || localSale?.billNo) : undefined,
            timeSource,
            clockAnomalyDetected: parsed.input.clockAnomalyDetected === true || localSale?.clockAnomalyDetected === true,
            lines: parsed.input.lines.map(line => ({
              product_id: line.productId, qty: line.qty, discount: line.discount, price: line.price, unit_ids: line.unitIds,
            })),
            payments,
          });
          if (!result.ok) { await markRetry(result.error || 'Cloud did not confirm this sale. The same sale ID will be retried safely.'); break; }
          if (parsed.input.tradeIn?.productId && parsed.input.tradeIn.unitId) {
            const activeScopeBeforeTradeIn = getCloudActivityScope();
            if (parsed.cloudScope && !isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeTradeIn)) {
              await markRetry('The Cloud account or shop changed before trade-in reconciliation; the queue was kept.');
              break;
            }
            const tradeIn = await registerTradeInAtomic({
              shopId: shop.shopId, saleId: parsed.saleId, unitId: parsed.input.tradeIn.unitId,
              productId: parsed.input.tradeIn.productId, value: parsed.input.tradeIn.value,
              imei: parsed.input.tradeIn.imei, serial: parsed.input.tradeIn.serial,
            });
            if (!tradeIn.ok) { await markRetry(tradeIn.error || 'The Cloud sale was accepted, but its trade-in write needs retry.'); break; }
          }
          const activeScope = getCloudActivityScope();
          if (parsed.cloudScope && !isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScope)) {
            await markRetry('The Cloud account or shop changed during sync. Sign in to the original account and retry.');
            break;
          }
          const receiptScope = parsed.cloudScope ? activeScope : await reverifyLegacyReceiptScope(verifiedScope);
          if (!receiptScope) {
            const reason = 'Cloud accepted the sale, but shop/user verification changed before this PC could save its receipt. The queue was kept; sign in to the original shop and retry.';
            if (verifiedScope) await markCloudRecordSyncRetry('sale', parsed.saleId, 'Offline sale sync', reason, verifiedScope);
            break;
          }
          const saved = await acknowledgeCloudRecordQueue(receiptScope, 'sale', parsed.saleId, op.id, 'Offline sale sync');
          if (!saved) {
            const reason = 'Cloud accepted the sale, but this PC could not save its receipt. The queue was kept for retry.';
            if (parsed.cloudScope) await markRetry(reason);
            else await markCloudRecordSyncRetry('sale', parsed.saleId, 'Offline sale sync', reason, receiptScope);
            break;
          }
          flushed++; continue;
        } catch (error) { await markRetry(error); break; }
      }

      if(op.type==='purchase_receive'){
        type ParsedPurchaseQueue = {
          cloudScope?: { shopId?: string; userId?: string };
          purchaseId: string;
          input: { deviceId: string; purchase: Purchase };
        };
        let parsed: ParsedPurchaseQueue;
        try { parsed = JSON.parse(op.payload) as ParsedPurchaseQueue; } catch { break; }
        if (!parsed.cloudScope?.shopId?.trim() || !parsed.cloudScope.userId?.trim()) {
          // Older queue rows have no provable originating Cloud identity. Keep them local;
          // never replay them into whichever shop happens to be signed in now.
          blockedLegacyCloudRecord = true;
          break;
        }
        const markRetry = async (reason: unknown) => {
          if (!parsed.cloudScope?.shopId || !parsed.cloudScope.userId) return;
          await markCloudRecordSyncRetry('purchase', parsed.purchaseId, 'Offline GRN sync', reason,
            { shopId: parsed.cloudScope.shopId, userId: parsed.cloudScope.userId });
        };
        try {
          const shop = await ensureCloudShop('Nexfix Shop');
          if (!shop.ok || !shop.shopId) { await markRetry(shop.error || 'Cloud shop access could not be verified.'); break; }
          const verifiedScope = shop.userId ? { shopId: shop.shopId, userId: shop.userId } : null;
          const activeScopeBeforeCatalog = getCloudActivityScope();
          if (parsed.cloudScope && !isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeCatalog)) {
            await markRetry('The Cloud account or shop changed. Sign in to the original account before replay; no Cloud write was started.');
            break;
          }
          const catalogState = state || undefined;
          if (catalogState) {
            const catalog = await syncCatalogOnce(catalogState, shop.shopId);
            if (!catalog.ok && catalog.error !== 'Catalog sync requires admin or manager access') {
              await markRetry(catalog.error || 'Product/supplier data could not be prepared for GRN sync.');
              break;
            }
          }
          const activeScopeBeforeReceive = getCloudActivityScope();
          if (parsed.cloudScope && !isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeReceive)) {
            await markRetry('The Cloud account or shop changed before the GRN write; no GRN was sent to the new account.');
            break;
          }
          const result = await receivePurchaseAtomic({
            shopId: shop.shopId,
            branchId: parsed.input.purchase.branchId || state?.settings.branchId || 'local-main',
            deviceId: parsed.input.deviceId, purchaseId: parsed.purchaseId, purchase: parsed.input.purchase,
          });
          if (!result.ok) { await markRetry(result.error || 'Cloud did not confirm this GRN. The same GRN ID will be retried safely.'); break; }
          const activeScope = getCloudActivityScope();
          if (parsed.cloudScope && !isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScope)) {
            await markRetry('The Cloud account or shop changed during sync. Sign in to the original account and retry.');
            break;
          }
          const receiptScope = parsed.cloudScope ? activeScope : await reverifyLegacyReceiptScope(verifiedScope);
          if (!receiptScope) {
            const reason = 'Cloud accepted the GRN, but shop/user verification changed before this PC could save its receipt. The queue was kept; sign in to the original shop and retry.';
            if (verifiedScope) await markCloudRecordSyncRetry('purchase', parsed.purchaseId, 'Offline GRN sync', reason, verifiedScope);
            break;
          }
          const saved = await acknowledgeCloudRecordQueue(receiptScope, 'purchase', parsed.purchaseId, op.id, 'Offline GRN sync');
          if (!saved) {
            const reason = 'Cloud accepted the GRN, but this PC could not save its receipt. The queue was kept for retry.';
            if (parsed.cloudScope) await markRetry(reason);
            else await markCloudRecordSyncRetry('purchase', parsed.purchaseId, 'Offline GRN sync', reason, receiptScope);
            break;
          }
          flushed++; continue;
        } catch (error) { await markRetry(error); break; }
      }

      if(op.type==='repair_delivery'){
        try{
          const parsed=JSON.parse(op.payload) as {repairId:string;repair:unknown;deviceId:string;cloudScope?:{shopId?:string;userId?:string}};
          const shop=await ensureCloudShop('Nexfix Shop');
          if(!shop.ok || !shop.shopId) break; if(!isCurrentQueuedCloudScopeValid(parsed.cloudScope,shop)) break;
          const result=await processRepairDeliveryAtomic({shopId:shop.shopId,repairId:parsed.repairId,deviceId:parsed.deviceId,repair:parsed.repair});
          if(!result.ok) break;
          acknowledged.push(op.id); flushed++;
          continue;
        }catch{break;}
      }

      if(op.type==='sale_reversal_request'){
        try{
          const parsed=JSON.parse(op.payload) as {requestId:string;input:{saleId:string;reason:string};cloudScope?:{shopId?:string;userId?:string}};
          const shop=await ensureCloudShop('Nexfix Shop');
          if(!shop.ok || !shop.shopId) break; if(!isCurrentQueuedCloudScopeValid(parsed.cloudScope,shop)) break;
          const result=await requestSaleReversal({shopId:shop.shopId,requestId:parsed.requestId,saleId:parsed.input.saleId,reason:parsed.input.reason});
          if(!result.ok) break;
          acknowledged.push(op.id); flushed++;
          continue;
        }catch{break;}
      }

      if(op.type==='sale_reversal_approve'){
        try{
          const parsed=JSON.parse(op.payload) as {requestId:string;cloudScope?:{shopId?:string;userId?:string}};
          const shop=await ensureCloudShop('Nexfix Shop');
          if(!shop.ok || !shop.shopId) break; if(!isCurrentQueuedCloudScopeValid(parsed.cloudScope,shop)) break;
          const result=await approveSaleReversal({shopId:shop.shopId,requestId:parsed.requestId});
          if(!result.ok) break;
          acknowledged.push(op.id); flushed++;
          continue;
        }catch{break;}
      }

      if(op.type==='sale_reversal_reject'){
        try{
          const parsed=JSON.parse(op.payload) as {requestId:string;note?:string;cloudScope?:{shopId?:string;userId?:string}};
          const shop=await ensureCloudShop('Nexfix Shop');
          if(!shop.ok || !shop.shopId) break; if(!isCurrentQueuedCloudScopeValid(parsed.cloudScope,shop)) break;
          const result=await rejectSaleReversal({shopId:shop.shopId,requestId:parsed.requestId,note:parsed.note});
          if(!result.ok) break;
          acknowledged.push(op.id); flushed++;
          continue;
        }catch{break;}
      }

      if(op.type==='return_create'){
        try{
          const parsed=JSON.parse(op.payload) as {returnId:string;input:{saleId:string;reason:string;mode:'refund'|'replace';paymentMethod?:string;lines:Array<{product_id:string;qty:number;unit_ids?:string[]}>};cloudScope?:{shopId?:string;userId?:string}};
          const shop=await ensureCloudShop('Nexfix Shop');
          if(!shop.ok || !shop.shopId) break; if(!isCurrentQueuedCloudScopeValid(parsed.cloudScope,shop)) break;
          const resolved=await resolveSaleReturnLines({shopId:shop.shopId,saleId:parsed.input.saleId,lines:parsed.input.lines});
          if(!resolved.ok || !resolved.lines) break;
          if(!isCurrentQueuedCloudScopeValid(parsed.cloudScope,shop)) break;
          const result=await processSaleReturnAtomic({shopId:shop.shopId,returnId:parsed.returnId,saleId:parsed.input.saleId,reason:parsed.input.reason,mode:parsed.input.mode,paymentMethod:parsed.input.paymentMethod,lines:resolved.lines});
          if(!result.ok) break;
          acknowledged.push(op.id); flushed++;
          continue;
        }catch{break;}
      }
    }

    if(acknowledged.length) await idbAcknowledgeQueue(acknowledged);
    const remaining=await idbListQueue();
    if (blockedLegacyCloudRecord) {
      if (typeof window !== 'undefined') window.setTimeout(() => window.alert(
        'Nexfix POS: A pending Cloud operation has no saved original Cloud shop and user identity. It was kept safely on this PC and was NOT sent to the currently signed-in shop. Sign in to the original Cloud account or contact support to review the pending record.'
      ), 0);
      return { flushed, pending: remaining.length, synced: false, conflict: true };
    }
    if (blockedUnsafeInventoryDelete) {
      return { flushed, pending: remaining.length, synced: false, conflict: true };
    }
    const latestState=await idbLoadState();
    if(!latestState) return {flushed,pending:remaining.length,synced:false,conflict:false};
    const snapshotOps=remaining.filter(op=>op.type==='state_write' || op.type==='backup' || op.type==='custom');
    const snapshotShop=await ensureCloudShop('Nexfix Shop');
    if(!snapshotShop.ok || !snapshotShop.shopId){
      return {flushed,pending:remaining.length,synced:false,conflict:false};
    }
    if(snapshotShop.role !== 'admin'){
      // Legacy state_write entries are only snapshot scheduling hints, not
      // transaction records. Drop those obsolete hints for non-Admin Cloud
      // memberships so they cannot create an endless permission-denied retry.
      // Keep backup/custom entries intact for a future verified Cloud Admin.
      const obsoleteStateMarkers=snapshotOps.filter(op=>op.type==='state_write');
      if(obsoleteStateMarkers.length) await idbAcknowledgeQueue(obsoleteStateMarkers.map(op=>op.id));
      const after=await idbListQueue();
      return {flushed:flushed+obsoleteStateMarkers.length,pending:after.length,synced:after.length===0,conflict:false};
    }

    // Bootstrap the cloud snapshot even when the durable queue is empty.
    // This is important for a freshly connected POS: otherwise the first
    // successful startup could report "synced" without ever publishing the
    // existing local state, leaving read-only/mobile cloud views empty.
    // Never overwrite an existing cloud snapshot here; normal queued writes
    // continue to use the revision/conflict protocol below.
    if(!snapshotOps.length){
      const shop=snapshotShop;
      const remote=await downloadStateSnapshot();
      if(!remote){
        const initial=await syncStateSnapshot(latestState);
        if(initial.status==='synced') return {flushed,pending:remaining.length,synced:true,conflict:false};
        if(initial.status==='conflict') return {flushed,pending:remaining.length,synced:false,conflict:true};
        return {flushed,pending:remaining.length,synced:false,conflict:false};
      }
      return {flushed,pending:remaining.length,synced:true,conflict:false};
    }

    const result=await syncStateSnapshot(latestState);
    if(result.status==='synced'){
      const ids=snapshotOps.map(op=>op.id);
      await idbAcknowledgeQueue(ids);
      const after=await idbListQueue();
      return {flushed:flushed+ids.length,pending:after.length,synced:true,conflict:false};
    }
    if(result.status==='conflict' && typeof window !== 'undefined'){
      window.setTimeout(() => {
        window.alert('Nexfix POS: The Cloud snapshot was changed by another POS session or installation. Your local data was NOT overwritten. Pending sync items were kept safe. Review the Cloud/local data before trying Sync again.');
      }, 0);
    }
    return {flushed,pending:remaining.length,synced:false,conflict:result.status==='conflict'};
  })().finally(()=>{flushInFlight=null;flushInFlightAllowRecoveredResume=false;});
  return flushInFlight;
}

export async function registerServiceWorker():Promise<boolean>{
  if(typeof window==='undefined' || typeof navigator==='undefined') return false;
  const isElectronRuntime =
    window.location.protocol === 'file:' ||
    navigator.userAgent.toLowerCase().includes('electron') ||
    Boolean((window as Window & {nexfixDesktop?: unknown}).nexfixDesktop);
  if(isElectronRuntime) return false;
  if(!('serviceWorker' in navigator)) return false;
  try {
    const baseUrl = import.meta.env.BASE_URL || '/';
    const base = new URL(baseUrl, window.location.origin);
    const serviceWorkerUrl = new URL('sw.js', base);
    const reg = await navigator.serviceWorker.register(serviceWorkerUrl, {
      scope: base.pathname,
      updateViaCache: 'none',
    });
    const announceUpdate = () => {
      window.dispatchEvent(new Event('nexfix:app-update-ready'));
    };
    if (reg.waiting && navigator.serviceWorker.controller) announceUpdate();
    reg.addEventListener('updatefound', () => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state === 'installed' && navigator.serviceWorker.controller) announceUpdate();
      });
    });
    void reg.update().catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/** Activate a waiting web update only after the user chooses to reload. */
export async function activateWaitingServiceWorker(): Promise<boolean> {
  if (typeof window === 'undefined' || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return false;
  try {
    const baseUrl = import.meta.env.BASE_URL || '/';
    const scope = new URL(baseUrl, window.location.origin).href;
    const registration = await navigator.serviceWorker.getRegistration(scope);
    const waiting = registration?.waiting;
    if (!waiting) return false;

    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (activated: boolean) => {
        if (settled) return;
        settled = true;
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
        if (activated) window.location.reload();
        resolve(activated);
      };
      const onControllerChange = () => finish(true);
      navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
      window.setTimeout(() => finish(false), 10000);
      waiting.postMessage({ type: 'USER_ACCEPTED_UPDATE' });
    });
  } catch {
    return false;
  }
}
