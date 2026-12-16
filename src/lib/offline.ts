/** Durable connectivity helpers and local sync queue. */
import type { InventoryUnit, Product, Purchase, ReverseRequest } from './types';
import { idbAcknowledgeQueue, idbEnqueue, idbListQueue, idbLoadState, idbGetCloudRecordSyncStatuses, type QueueOp } from './db';
import { getCloudActivityScope } from './cloudActivity';
import { acknowledgeCloudRecordQueue, cloudRecordScopeKey, cloudRecordSyncKey, hasCloudRecordScope, isCloudRecordReplayScopeValid, markCloudRecordSyncRetry, notifyCloudRecordSyncChanged } from './cloudRecordSync';
import { getMachineIdentity } from './machine';
import { completeSaleAtomic, addInventoryUnitsAtomic, deleteInventoryUnitAtomic, adjustBranchStockAtomic, resolveCloudSalesmanId, registerTradeInAtomic, processSaleReturnAtomic, resolveSaleReturnLines, syncStateSnapshot, downloadStateSnapshot, ensureCloudShop, syncNormalizedCatalog, requestSaleReversal, approveSaleReversal, rejectSaleReversal, receivePurchaseAtomic, processRepairDeliveryAtomic, resolveCloudBranchId } from './cloudSync';

export type Connectivity = 'online' | 'offline' | 'unknown';
export function getConnectivity(): Connectivity { if(typeof navigator==='undefined') return 'unknown'; return navigator.onLine?'online':'offline'; }
export function onConnectivityChange(cb:(status:Connectivity)=>void):()=>void { const up=()=>cb('online'); const down=()=>cb('offline'); window.addEventListener('online',up); window.addEventListener('offline',down); return()=>{window.removeEventListener('online',up);window.removeEventListener('offline',down);}; }

/**
 * Persists a pending local write. While offline, materialize local sales into
 * durable normalized transaction jobs. A sale job is keyed by its stable sale ID,
 * and existing queued sale IDs are checked before writing so repeated local-state
 * persistence does not repeatedly serialize/rewrite the same pending sale jobs.
 */
/**
 * Device-scoped offline mutations must only replay on the POS that created
 * them. A persisted device ID is provenance, not a transferable capability.
 * Missing/changed machine identity leaves the durable queue blocked for Admin
 * reconciliation instead of letting another PC reuse the saved branch scope.
 */
function hasCurrentQueueOriginDevice(deviceId: unknown): boolean {
  const origin = typeof deviceId === 'string' ? deviceId.trim() : '';
  return Boolean(origin) && origin === getMachineIdentity().id;
}

function getQueuedSnapshotCloudScope(op: QueueOp): { shopId?: string; userId?: string } | null {
  if (!('payload' in op) || typeof op.payload !== 'string') return null;
  try {
    const parsed = JSON.parse(op.payload) as { cloudScope?: unknown };
    if (!parsed.cloudScope || typeof parsed.cloudScope !== 'object' || Array.isArray(parsed.cloudScope)) return null;
    return parsed.cloudScope as { shopId?: string; userId?: string };
  } catch {
    return null;
  }
}

function isQueuedBranchMismatch(reason: unknown): boolean {
  const message = reason instanceof Error ? reason.message : String(reason || '');
  return message.includes('Queued transaction branch no longer matches')
    || message.includes('not assigned to an active branch')
    || message.includes('No active branch is configured')
    || message.includes('No active branch exists for this shop');
}

export async function queueWrite(note?:string):Promise<void>{
  const cloudScope = getCloudActivityScope();
  const scopeKey = cloudScope
    ? `${encodeURIComponent(cloudScope.shopId)}:${encodeURIComponent(cloudScope.userId)}`
    : 'unscoped';
  const queued=await idbEnqueue({
    type:'state_write',
    id:`state-write:${scopeKey}`,
    note,
    payload:JSON.stringify({cloudScope:cloudScope||undefined}),
  });
  if(!queued)throw new Error('Local sync storage is unavailable; write was not queued safely.');
  const state=await idbLoadState();
  if(!state) return;
  const queuedSaleOps = new Map(
    (await idbListQueue())
      .filter((op): op is Extract<QueueOp, { type: 'sale_create' }> => op.type === 'sale_create')
      .map(op => [op.id.slice('sale:'.length), op] as const),
  );
  const receiptReads = new Map<string, Promise<Awaited<ReturnType<typeof idbGetCloudRecordSyncStatuses>>>>();
  for(const sale of state.sales){
    // Only sales created under a known Cloud shop/user scope may be turned into
    // Cloud transaction jobs. Legacy/unscoped history is not attributed to the
    // currently signed-in account.
    if (!hasCloudRecordScope(sale.cloudScope)) continue;
    const scope = sale.cloudScope;
    const scopeKey = cloudRecordScopeKey(scope);
    if (!scopeKey) continue;
    let receiptRead = receiptReads.get(scopeKey);
    if (!receiptRead) {
      receiptRead = idbGetCloudRecordSyncStatuses(scope.shopId, scope.userId);
      receiptReads.set(scopeKey, receiptRead);
    }
    const receipts = await receiptRead;
    const receipt = receipts[cloudRecordSyncKey('sale', sale.id)];
    const existing = queuedSaleOps.get(sale.id);
    if (receipt?.confirmedAt && receipt.status !== 'retry') {
      // A positive per-record Cloud receipt is authoritative. If a stale queue
      // row survived an older non-atomic acknowledgement, remove it atomically.
      if (existing && isCloudRecordReplayScopeValid(getQueuedSnapshotCloudScope(existing), scope, scope)) {
        await acknowledgeCloudRecordQueue(scope, 'sale', sale.id, existing.id, 'Previously confirmed Cloud sale');
      }
      continue;
    }
    if (existing) continue;
    if (!sale.machineId) {
      await markCloudRecordSyncRetry(
        'sale',
        sale.id,
        'Offline sale sync',
        'The original POS device ID is missing. This sale remains local and needs Admin reconciliation before Cloud sync.',
        scope,
      );
      continue;
    }
    const payload={
      cloudScope: scope,
      saleId:sale.id,
      input:{
        branchId:sale.branchId || 'local-main',
        deviceId:sale.machineId,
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
export async function queueRepairDelivery(repairId:string,repair:unknown,deviceId:string,branchId:string):Promise<void>{if(!branchId)throw new Error('Repair delivery needs a verified branch before it can be queued safely.');const queued=await idbEnqueue({type:'repair_delivery',id:`repair-delivery:${repairId}`,payload:JSON.stringify({repairId,repair,deviceId,branchId,cloudScope:getCloudActivityScope()||undefined})});if(!queued)throw new Error('Local sync storage is unavailable; repair delivery was not queued safely.');}
export async function queuePurchaseReceive(purchaseId:string,input:{deviceId:string;purchase:unknown}):Promise<void>{const queued=await idbEnqueue({type:'purchase_receive',id:`purchase-receive:${purchaseId}`,payload:JSON.stringify({purchaseId,input,cloudScope:getCloudActivityScope()||undefined})});if(!queued)throw new Error('Local sync storage is unavailable; GRN was not queued safely.');notifyCloudRecordSyncChanged();}
export async function queueSaleCreate(saleId:string,input:unknown):Promise<void>{const queued=await idbEnqueue({type:'sale_create',id:`sale:${saleId}`,payload:JSON.stringify({saleId,input,cloudScope:getCloudActivityScope()||undefined})});if(!queued)throw new Error('Local sync storage is unavailable; sale was not queued safely.');notifyCloudRecordSyncChanged();}
export async function queueReturnCreate(returnId:string,input:{saleId:string;reason:string;mode:'refund'|'replace';paymentMethod?:string;lines:Array<{product_id:string;qty:number;unit_ids?:string[]}>}):Promise<void>{const queued=await idbEnqueue({type:'return_create',id:`return:${returnId}`,payload:JSON.stringify({returnId,input:{...input,deviceId:getMachineIdentity().id},cloudScope:getCloudActivityScope()||undefined})});if(!queued)throw new Error('Local sync storage is unavailable; return was not queued safely.');}
export async function queueSaleReversalRequest(requestId:string,input:{saleId:string;reason:string;branchId:string;billNo?:string;requestedBy?:string;requestedAt?:string},request?:ReverseRequest):Promise<void>{const queued=await idbEnqueue({type:'sale_reversal_request',id:`sale-reversal-request:${requestId}`,payload:JSON.stringify({requestId,input:{...input,deviceId:getMachineIdentity().id},request,cloudScope:getCloudActivityScope()||undefined})});if(!queued)throw new Error('Local sync storage is unavailable; reversal request was not queued safely.');}
export async function queueSaleReversalApproval(requestId:string,request?:ReverseRequest):Promise<void>{const queued=await idbEnqueue({type:'sale_reversal_approve',id:`sale-reversal-approve:${requestId}`,payload:JSON.stringify({requestId,request,cloudScope:getCloudActivityScope()||undefined})});if(!queued)throw new Error('Local sync storage is unavailable; reversal approval was not queued safely.');}
export async function queueSaleReversalRejection(requestId:string,note?:string,request?:ReverseRequest):Promise<void>{const queued=await idbEnqueue({type:'sale_reversal_reject',id:`sale-reversal-reject:${requestId}`,payload:JSON.stringify({requestId,note,request,cloudScope:getCloudActivityScope()||undefined})});if(!queued)throw new Error('Local sync storage is unavailable; reversal rejection was not queued safely.');}
export async function getPendingSyncOperations(){return idbListQueue();}

let flushInFlight: Promise<{flushed:number;pending:number;synced:boolean;conflict:boolean}> | null = null;

/** Flush normalized transactions first, then legacy snapshot writes. */
export function flushSyncQueue():Promise<{flushed:number;pending:number;synced:boolean;conflict:boolean;blockedQueueScope?:boolean;pendingTransactions?:boolean}>{
  if(flushInFlight) return flushInFlight;
  flushInFlight=(async()=>{
    const ops=await idbListQueue();
    let flushed=0;
    const acknowledged:string[]=[];
    let blockedUnsafeScopedTransactionReplay = false;
    const state=await idbLoadState();

    for(const op of ops){
      if(op.type==='inventory_unit_delete'){
        try{
          const parsed=JSON.parse(op.payload) as {shopId?:string;branchId:string;deviceId:string;unit:InventoryUnit;operationId:string;cloudScope?:{shopId?:string;userId?:string}};
          if (!hasCloudRecordScope(parsed.cloudScope) ||
              (parsed.shopId && parsed.shopId !== parsed.cloudScope.shopId) ||
              !isCloudRecordReplayScopeValid(parsed.cloudScope, parsed.cloudScope, getCloudActivityScope())) {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          if (!hasCurrentQueueOriginDevice(parsed.deviceId)) {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const shop=await ensureCloudShop('Nexfix Shop');
          if(!shop.ok || !shop.shopId) break;
          const verifiedScope=shop.userId?{shopId:shop.shopId,userId:shop.userId}:null;
          if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          if(state){
            const catalog=await syncNormalizedCatalog({...state,units:[]},shop.shopId,parsed.branchId);
            if(!catalog.ok) { if(isQueuedBranchMismatch(catalog.error)) blockedUnsafeScopedTransactionReplay = true; break; }
          }
          if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const restored=await addInventoryUnitsAtomic({shopId:shop.shopId,branchId:parsed.branchId,deviceId:parsed.deviceId,units:[parsed.unit],requireExactBranch:true});
          if(!restored.ok) { if(isQueuedBranchMismatch(restored.error)) blockedUnsafeScopedTransactionReplay = true; break; }
          if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const deleted=await deleteInventoryUnitAtomic({shopId:shop.shopId,branchId:parsed.branchId,deviceId:parsed.deviceId,unitId:parsed.unit.id,requireExactBranch:true});
          if(!deleted.ok) { if(isQueuedBranchMismatch(deleted.error)) blockedUnsafeScopedTransactionReplay = true; break; }
          acknowledged.push(op.id); flushed++;
          continue;
        }catch{break;}
      }
      if(op.type==='inventory_units_add'){
        try{
          const parsed=JSON.parse(op.payload) as {shopId?:string;branchId:string;deviceId:string;units:InventoryUnit[];newUnitIds:string[];operationId:string;cloudScope?:{shopId?:string;userId?:string}};
          if (!hasCloudRecordScope(parsed.cloudScope) ||
              (parsed.shopId && parsed.shopId !== parsed.cloudScope.shopId) ||
              !isCloudRecordReplayScopeValid(parsed.cloudScope, parsed.cloudScope, getCloudActivityScope())) {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          if (!hasCurrentQueueOriginDevice(parsed.deviceId)) {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const shop=await ensureCloudShop('Nexfix Shop');
          if(!shop.ok || !shop.shopId) break;
          const verifiedScope=shop.userId?{shopId:shop.shopId,userId:shop.userId}:null;
          if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          if(state){
            const newIds=new Set(parsed.newUnitIds||[]);
            const additions=new Map<string,number>();
            for(const unit of parsed.units||[]) if(newIds.has(unit.id)) additions.set(unit.productId,(additions.get(unit.productId)||0)+1);
            const bootstrapState={...state,units:[],products:state.products.map(product=>({...product,stock:Math.max(0,product.stock-(additions.get(product.id)||0))}))};
            const catalog=await syncNormalizedCatalog(bootstrapState,shop.shopId,parsed.branchId);
            if(!catalog.ok) { if(isQueuedBranchMismatch(catalog.error)) blockedUnsafeScopedTransactionReplay = true; break; }
          }
          if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const result=await addInventoryUnitsAtomic({...parsed,shopId:shop.shopId,requireExactBranch:true});
          if(!result.ok) { if(isQueuedBranchMismatch(result.error)) blockedUnsafeScopedTransactionReplay = true; break; }
          acknowledged.push(op.id); flushed++;
          continue;
        }catch{break;}
      }
      if(op.type==='branch_stock_adjustment'){
        try{
          const parsed=JSON.parse(op.payload) as {shopId?:string;branchId:string;deviceId:string;productId:string;delta:number;note:string;adjustmentId:string;baseProduct?:Product;cloudScope?:{shopId?:string;userId?:string}};
          if (!hasCloudRecordScope(parsed.cloudScope) ||
              (parsed.shopId && parsed.shopId !== parsed.cloudScope.shopId) ||
              !isCloudRecordReplayScopeValid(parsed.cloudScope, parsed.cloudScope, getCloudActivityScope())) {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          if (!hasCurrentQueueOriginDevice(parsed.deviceId)) {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const shop=await ensureCloudShop('Nexfix Shop');
          if(!shop.ok || !shop.shopId) break;
          const verifiedScope=shop.userId?{shopId:shop.shopId,userId:shop.userId}:null;
          if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          if(parsed.baseProduct && state){
            const hasBaseProduct=state.products.some(product=>product.id===parsed.baseProduct!.id); const bootstrapState={...state,products:hasBaseProduct?state.products.map(product=>product.id===parsed.baseProduct!.id?parsed.baseProduct!:product):[...state.products,parsed.baseProduct!]};
            const catalog=await syncNormalizedCatalog(bootstrapState,shop.shopId,parsed.branchId);
            if(!catalog.ok) { if(isQueuedBranchMismatch(catalog.error)) blockedUnsafeScopedTransactionReplay = true; break; }
          }
          if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const result=await adjustBranchStockAtomic({...parsed,shopId:shop.shopId,requireExactBranch:true});
          if(!result.ok && result.error?.includes('Product is not synced to this cloud shop yet') && state){
            if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
              blockedUnsafeScopedTransactionReplay = true;
              break;
            }
            const catalog=await syncNormalizedCatalog(state,shop.shopId,parsed.branchId);
            if(!catalog.ok) { if(isQueuedBranchMismatch(catalog.error)) blockedUnsafeScopedTransactionReplay = true; break; }
            // Catalog bootstrap already includes this local product's final stock.
            acknowledged.push(op.id); flushed++;
            continue;
          }
          if(!result.ok) { if(isQueuedBranchMismatch(result.error)) blockedUnsafeScopedTransactionReplay = true; break; }
          acknowledged.push(op.id); flushed++;
          continue;
        }catch{break;}
      }

      if(op.type==='sale_create'){
        type ParsedSaleQueue = {
          cloudScope?: { shopId?: string; userId?: string };
          saleId: string;
          input: {
            branchId?: string; deviceId?: string; customerId?: string; shipping?: number; discount: number; tradeInValue?: number;
            tradeIn?: { unitId?: string; productId: string; value: number; imei?: string; serial?: string };
            taxPct: number; pointsRedeemed?: number; note?: string; salesmanId?: string;
            lines: Array<{ productId: string; qty: number; discount?: number; price?: number; unitIds?: string[] }>;
            payment: 'cash'|'card'|'bank'|'mobile'|'credit'; amountPaid: number;
            payments?: Array<{ method: 'cash'|'card'|'bank'|'mobile'|'credit'; amount: number }>;
          };
        };
        let parsed: ParsedSaleQueue;
        try { parsed = JSON.parse(op.payload) as ParsedSaleQueue; } catch { break; }
        // Historical Sale jobs did not store their original Cloud shop/user.
        // Keep those rows local until an explicit reconciliation can bind them.
        if (!hasCloudRecordScope(parsed.cloudScope)) {
          blockedUnsafeScopedTransactionReplay = true;
          break;
        }
        const markRetry = async (reason: unknown) => {
          if (!parsed.cloudScope?.shopId || !parsed.cloudScope.userId) return;
          await markCloudRecordSyncRetry(
            'sale', parsed.saleId, 'Offline sale sync', reason,
            { shopId: parsed.cloudScope.shopId, userId: parsed.cloudScope.userId },
          );
        };
        // Catalog sync runs before the atomic sale RPC and can write shop data.
        // Require the originating device to still be this PC before any replay
        // preparation, otherwise a replaced/reassigned PC could prepare the sale
        // under a different device context.
        const originDeviceId = parsed.input.deviceId?.trim();
        if (!originDeviceId || originDeviceId !== getMachineIdentity().id) {
          blockedUnsafeScopedTransactionReplay = true;
          await markRetry('The original POS device ID is missing or does not match this PC. The queued sale was retained; no Cloud catalog or sale write was started.');
          break;
        }
        try {
          const shop = await ensureCloudShop('Nexfix Shop');
          if (!shop.ok || !shop.shopId) {
            await markRetry(shop.error || 'Cloud shop access could not be verified.');
            break;
          }
          const verifiedScope = shop.userId ? { shopId: shop.shopId, userId: shop.userId } : null;
          const activeScopeBeforeCatalog = getCloudActivityScope();
          if (!isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeCatalog)) {
            blockedUnsafeScopedTransactionReplay = true;
            await markRetry('The Cloud account or shop changed. Sign in to the original account before replay; no Cloud write was started.');
            break;
          }
          const queuedBranchId = parsed.input.branchId || 'local-main';
          if (state) {
            const catalog = await syncNormalizedCatalog(state, shop.shopId, queuedBranchId);
            if (!catalog.ok && catalog.error !== 'Catalog sync requires admin or manager access') {
              if (isQueuedBranchMismatch(catalog.error)) blockedUnsafeScopedTransactionReplay = true;
              await markRetry(catalog.error || 'Product/customer data could not be prepared for Cloud sync.');
              break;
            }
          }
          const payments = (parsed.input.payments && parsed.input.payments.length)
            ? parsed.input.payments.filter(payment => payment.amount > 0).map(payment => ({ method: payment.method, amount: payment.amount }))
            : [{ method: parsed.input.payment, amount: parsed.input.amountPaid }];
          const localSalesman = parsed.input.salesmanId && state
            ? state.users.find(user => user.id === parsed.input.salesmanId && user.active)
            : undefined;
          const cloudSalesmanId = await resolveCloudSalesmanId(shop.shopId, localSalesman);
          const activeScopeBeforeSale = getCloudActivityScope();
          if (!isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeSale)) {
            blockedUnsafeScopedTransactionReplay = true;
            await markRetry('The Cloud account or shop changed before the sale write; no Sale was sent to the new account.');
            break;
          }
          const result = await completeSaleAtomic({
            shopId: shop.shopId,
            branchId: queuedBranchId,
            requireExactBranch: true,
            deviceId: originDeviceId,
            saleId: parsed.saleId,
            customerId: parsed.input.customerId,
            shipping: parsed.input.shipping,
            discount: parsed.input.discount + (parsed.input.tradeInValue || 0),
            taxPct: parsed.input.taxPct,
            pointsRedeemed: parsed.input.pointsRedeemed,
            note: parsed.input.note,
            salesmanId: cloudSalesmanId,
            lines: parsed.input.lines.map(line => ({
              product_id: line.productId, qty: line.qty, discount: line.discount, price: line.price, unit_ids: line.unitIds,
            })),
            payments,
          });
          if (!result.ok) {
            if (isQueuedBranchMismatch(result.error)) blockedUnsafeScopedTransactionReplay = true;
            await markRetry(result.error || 'Cloud did not confirm this sale. The same sale ID will be retried safely.');
            break;
          }
          if (parsed.input.tradeIn?.productId && parsed.input.tradeIn.unitId) {
            const activeScopeBeforeTradeIn = getCloudActivityScope();
            if (!isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeTradeIn)) {
              blockedUnsafeScopedTransactionReplay = true;
              await markRetry('The Cloud account or shop changed before trade-in reconciliation; the queue was kept.');
              break;
            }
            const tradeIn = await registerTradeInAtomic({
              shopId: shop.shopId,
              saleId: parsed.saleId,
              unitId: parsed.input.tradeIn.unitId,
              productId: parsed.input.tradeIn.productId,
              value: parsed.input.tradeIn.value,
              deviceId: originDeviceId,
              imei: parsed.input.tradeIn.imei,
              serial: parsed.input.tradeIn.serial,
            });
            if (!tradeIn.ok) {
              await markRetry(tradeIn.error || 'The Cloud sale was accepted, but its trade-in write needs retry.');
              break;
            }
          }
          const activeScope = getCloudActivityScope();
          if (!isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScope)) {
            blockedUnsafeScopedTransactionReplay = true;
            await markRetry('The Cloud account or shop changed during sync. Sign in to the original account and retry.');
            break;
          }
          const receiptScope = activeScope;
          if (!receiptScope) {
            const reason = 'Cloud accepted the sale, but shop/user verification changed before this PC could save its receipt. The queue was kept; sign in to the original shop and retry.';
            if (verifiedScope) {
              await markCloudRecordSyncRetry('sale', parsed.saleId, 'Offline sale sync', reason, verifiedScope);
            }
            break;
          }
          const saved = await acknowledgeCloudRecordQueue(
            receiptScope, 'sale', parsed.saleId, op.id, 'Offline sale sync',
          );
          if (!saved) {
            const reason = 'Cloud accepted the sale, but this PC could not save its receipt. The queue was kept for retry.';
            await markRetry(reason);
            break;
          }
          flushed++;
          continue;
        } catch (error) {
          await markRetry(error);
          break;
        }
      }

      if(op.type==='purchase_receive'){
        type ParsedPurchaseQueue = {
          cloudScope?: { shopId?: string; userId?: string };
          purchaseId: string;
          input: { deviceId: string; purchase: Purchase };
        };
        let parsed: ParsedPurchaseQueue;
        try { parsed = JSON.parse(op.payload) as ParsedPurchaseQueue; } catch { break; }
        // Historical GRN jobs did not store their original Cloud shop/user.
        // Keep those rows local until an explicit reconciliation can bind them.
        if (!hasCloudRecordScope(parsed.cloudScope)) {
          blockedUnsafeScopedTransactionReplay = true;
          break;
        }
        const markRetry = async (reason: unknown) => {
          if (!parsed.cloudScope?.shopId || !parsed.cloudScope.userId) return;
          await markCloudRecordSyncRetry(
            'purchase', parsed.purchaseId, 'Offline GRN sync', reason,
            { shopId: parsed.cloudScope.shopId, userId: parsed.cloudScope.userId },
          );
        };
        try {
          if (!hasCurrentQueueOriginDevice(parsed.input.deviceId)) {
            blockedUnsafeScopedTransactionReplay = true;
            await markRetry('The original POS device ID is missing or does not match this PC. The queued GRN was retained; no Cloud catalog or GRN write was started.');
            break;
          }
          const shop = await ensureCloudShop('Nexfix Shop');
          if (!shop.ok || !shop.shopId) {
            await markRetry(shop.error || 'Cloud shop access could not be verified.');
            break;
          }
          const verifiedScope = shop.userId ? { shopId: shop.shopId, userId: shop.userId } : null;
          const activeScopeBeforeCatalog = getCloudActivityScope();
          if (!isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeCatalog)) {
            blockedUnsafeScopedTransactionReplay = true;
            await markRetry('The Cloud account or shop changed. Sign in to the original account before replay; no Cloud write was started.');
            break;
          }
          const queuedBranchId = parsed.input.purchase.branchId || 'local-main';
          const catalogState = state || undefined;
          if (catalogState) {
            const catalog = await syncNormalizedCatalog(catalogState, shop.shopId, queuedBranchId);
            if (!catalog.ok && catalog.error !== 'Catalog sync requires admin or manager access') {
              if (isQueuedBranchMismatch(catalog.error)) blockedUnsafeScopedTransactionReplay = true;
              await markRetry(catalog.error || 'Product/supplier data could not be prepared for GRN sync.');
              break;
            }
          }
          const activeScopeBeforeReceive = getCloudActivityScope();
          if (!isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScopeBeforeReceive)) {
            blockedUnsafeScopedTransactionReplay = true;
            await markRetry('The Cloud account or shop changed before the GRN write; no GRN was sent to the new account.');
            break;
          }
          const result = await receivePurchaseAtomic({
            shopId: shop.shopId,
            branchId: queuedBranchId,
            requireExactBranch: true,
            deviceId: parsed.input.deviceId,
            purchaseId: parsed.purchaseId,
            purchase: parsed.input.purchase,
          });
          if (!result.ok) {
            if (isQueuedBranchMismatch(result.error)) blockedUnsafeScopedTransactionReplay = true;
            await markRetry(result.error || 'Cloud did not confirm this GRN. The same GRN ID will be retried safely.');
            break;
          }
          const activeScope = getCloudActivityScope();
          if (!isCloudRecordReplayScopeValid(parsed.cloudScope, verifiedScope, activeScope)) {
            blockedUnsafeScopedTransactionReplay = true;
            await markRetry('The Cloud account or shop changed during sync. Sign in to the original account and retry.');
            break;
          }
          const receiptScope = activeScope;
          if (!receiptScope) {
            const reason = 'Cloud accepted the GRN, but shop/user verification changed before this PC could save its receipt. The queue was kept; sign in to the original shop and retry.';
            if (verifiedScope) {
              await markCloudRecordSyncRetry('purchase', parsed.purchaseId, 'Offline GRN sync', reason, verifiedScope);
            }
            break;
          }
          const saved = await acknowledgeCloudRecordQueue(
            receiptScope, 'purchase', parsed.purchaseId, op.id, 'Offline GRN sync',
          );
          if (!saved) {
            const reason = 'Cloud accepted the GRN, but this PC could not save its receipt. The queue was kept for retry.';
            await markRetry(reason);
            break;
          }
          flushed++;
          continue;
        } catch (error) {
          await markRetry(error);
          break;
        }
      }

      if(op.type==='repair_delivery'){
        try{
          const parsed=JSON.parse(op.payload) as {repairId:string;repair:unknown;deviceId:string;branchId?:string;cloudScope?:{shopId?:string;userId?:string}};
          if (!hasCloudRecordScope(parsed.cloudScope) ||
              !isCloudRecordReplayScopeValid(parsed.cloudScope,parsed.cloudScope,getCloudActivityScope())) {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          if (!hasCurrentQueueOriginDevice(parsed.deviceId)) {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const shop=await ensureCloudShop('Nexfix Shop');
          if(!shop.ok || !shop.shopId) break;
          const verifiedScope=shop.userId?{shopId:shop.shopId,userId:shop.userId}:null;
          if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const queuedBranchId = parsed.branchId || 'local-main';
          if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const result=await processRepairDeliveryAtomic({
            shopId:shop.shopId,repairId:parsed.repairId,deviceId:parsed.deviceId,
            branchId:queuedBranchId,requireExactBranch:true,repair:parsed.repair,
          });
          if(!result.ok) { if(isQueuedBranchMismatch(result.error)) blockedUnsafeScopedTransactionReplay = true; break; }
          acknowledged.push(op.id); flushed++;
          continue;
        }catch{break;}
      }

      if(op.type==='sale_reversal_request'){
        try{
          const parsed=JSON.parse(op.payload) as {requestId:string;input:{saleId:string;reason:string;branchId?:string;deviceId?:string};cloudScope?:{shopId?:string;userId?:string}};
          if (!hasCloudRecordScope(parsed.cloudScope) ||
              !isCloudRecordReplayScopeValid(parsed.cloudScope,parsed.cloudScope,getCloudActivityScope())) {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const originDeviceId = parsed.input.deviceId?.trim();
          if (originDeviceId && !hasCurrentQueueOriginDevice(originDeviceId)) {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const shop=await ensureCloudShop('Nexfix Shop');
          if(!shop.ok || !shop.shopId) break;
          const verifiedScope=shop.userId?{shopId:shop.shopId,userId:shop.userId}:null;
          if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          // The queued branch is historical provenance. Never remap an offline
          // reversal request to the PC's current branch after reassignment.
          if (!parsed.input.branchId || parsed.input.branchId === 'local-main') {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const assignedBranch = await resolveCloudBranchId(shop.shopId, parsed.input.branchId, true, originDeviceId || undefined);
          if (!assignedBranch.ok || assignedBranch.branchId !== parsed.input.branchId) {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const result=await requestSaleReversal({shopId:shop.shopId,requestId:parsed.requestId,saleId:parsed.input.saleId,reason:parsed.input.reason,deviceId:originDeviceId || undefined});
          if(!result.ok) break;
          acknowledged.push(op.id); flushed++;
          continue;
        }catch{break;}
      }

      if(op.type==='sale_reversal_approve'){
        try{
          const parsed=JSON.parse(op.payload) as {requestId:string;cloudScope?:{shopId?:string;userId?:string}};
          if (!hasCloudRecordScope(parsed.cloudScope) ||
              !isCloudRecordReplayScopeValid(parsed.cloudScope,parsed.cloudScope,getCloudActivityScope())) {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const shop=await ensureCloudShop('Nexfix Shop');
          if(!shop.ok || !shop.shopId) break;
          const verifiedScope=shop.userId?{shopId:shop.shopId,userId:shop.userId}:null;
          if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const result=await approveSaleReversal({shopId:shop.shopId,requestId:parsed.requestId});
          if(!result.ok) break;
          acknowledged.push(op.id); flushed++;
          continue;
        }catch{break;}
      }

      if(op.type==='sale_reversal_reject'){
        try{
          const parsed=JSON.parse(op.payload) as {requestId:string;note?:string;cloudScope?:{shopId?:string;userId?:string}};
          if (!hasCloudRecordScope(parsed.cloudScope) ||
              !isCloudRecordReplayScopeValid(parsed.cloudScope,parsed.cloudScope,getCloudActivityScope())) {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const shop=await ensureCloudShop('Nexfix Shop');
          if(!shop.ok || !shop.shopId) break;
          const verifiedScope=shop.userId?{shopId:shop.shopId,userId:shop.userId}:null;
          if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const result=await rejectSaleReversal({shopId:shop.shopId,requestId:parsed.requestId,note:parsed.note});
          if(!result.ok) break;
          acknowledged.push(op.id); flushed++;
          continue;
        }catch{break;}
      }

      if(op.type==='return_create'){
        try{
          const parsed=JSON.parse(op.payload) as {returnId:string;input:{saleId:string;deviceId?:string;reason:string;mode:'refund'|'replace';paymentMethod?:string;lines:Array<{product_id:string;qty:number;unit_ids?:string[]}>};cloudScope?:{shopId?:string;userId?:string}};
          if (!hasCloudRecordScope(parsed.cloudScope) ||
              !isCloudRecordReplayScopeValid(parsed.cloudScope,parsed.cloudScope,getCloudActivityScope())) {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          // New return queue rows retain their originating POS device. Older
          // rows lack that field; keep them compatible but let the server-side
          // sale-branch/device guard decide whether the current PC can replay.
          const originDeviceId = parsed.input.deviceId?.trim();
          if (originDeviceId && !hasCurrentQueueOriginDevice(originDeviceId)) {
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const shop=await ensureCloudShop('Nexfix Shop');
          if(!shop.ok || !shop.shopId) break;
          const verifiedScope=shop.userId?{shopId:shop.shopId,userId:shop.userId}:null;
          if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const resolved=await resolveSaleReturnLines({shopId:shop.shopId,saleId:parsed.input.saleId,deviceId:originDeviceId || undefined,lines:parsed.input.lines});
          if(!resolved.ok || !resolved.lines) break;
          if(!isCloudRecordReplayScopeValid(parsed.cloudScope,verifiedScope,getCloudActivityScope())){
            blockedUnsafeScopedTransactionReplay = true;
            break;
          }
          const result=await processSaleReturnAtomic({shopId:shop.shopId,returnId:parsed.returnId,saleId:parsed.input.saleId,reason:parsed.input.reason,mode:parsed.input.mode,paymentMethod:parsed.input.paymentMethod,deviceId:originDeviceId || undefined,lines:resolved.lines});
          if(!result.ok) break;
          acknowledged.push(op.id); flushed++;
          continue;
        }catch{break;}
      }
    }

    if(acknowledged.length) await idbAcknowledgeQueue(acknowledged);
    const remaining=await idbListQueue();
    const latestState=await idbLoadState();
    if(!latestState) return {flushed,pending:remaining.length,synced:false,conflict:false};
    const snapshotOps=remaining.filter(op=>op.type==='state_write' || op.type==='backup' || op.type==='custom');
    // A queued full-state snapshot is bound to the Cloud shop/user that existed
    // when the offline write was recorded. Legacy rows without that identity
    // stay local; never upload them to whichever account is active at retry time.
    const snapshotScopeBlocked = snapshotOps.some(op => {
      const queuedScope = getQueuedSnapshotCloudScope(op);
      return !hasCloudRecordScope(queuedScope)
        || !isCloudRecordReplayScopeValid(queuedScope, queuedScope, getCloudActivityScope());
    });
    if (snapshotScopeBlocked) {
      return {
        flushed,
        pending: remaining.length,
        synced: false,
        conflict: false,
        blockedQueueScope: true,
      };
    }
    // Business transaction queue rows must be positively acknowledged before
    // the full-state snapshot can publish. Otherwise an unconfirmed Sale, GRN,
    // stock, repair or return could be copied into the currently active shop.
    const pendingTransactions = remaining.some(op =>
      op.type !== 'state_write' && op.type !== 'backup' && op.type !== 'custom'
    );
    if (blockedUnsafeScopedTransactionReplay || pendingTransactions) {
      return {
        flushed,
        pending: remaining.length,
        synced: false,
        conflict: false,
        blockedQueueScope: blockedUnsafeScopedTransactionReplay || undefined,
        pendingTransactions: true,
      };
    }

    // Bootstrap the cloud snapshot even when the durable queue is empty.
    // This is important for a freshly connected POS: otherwise the first
    // successful startup could report "synced" without ever publishing the
    // existing local state, leaving read-only/mobile cloud views empty.
    // Never overwrite an existing cloud snapshot here; normal queued writes
    // continue to use the revision/conflict protocol below.
    if(!snapshotOps.length){
      const shop=await ensureCloudShop('Nexfix Shop');
      if(!shop.ok || !shop.shopId){
        return {flushed,pending:remaining.length,synced:false,conflict:false};
      }
      const remote=await downloadStateSnapshot();
      if(!remote){
        const initial=await syncStateSnapshot(latestState);
        if(initial.status==='synced') return {flushed,pending:remaining.length,synced:true,conflict:false};
        if(initial.status==='conflict') return {flushed,pending:remaining.length,synced:false,conflict:true};
        return {flushed,pending:remaining.length,synced:false,conflict:false};
      }
      return {flushed,pending:remaining.length,synced:true,conflict:false};
    }

    const snapshotShop = await ensureCloudShop('Nexfix Shop');
    if (!snapshotShop.ok || !snapshotShop.shopId || !snapshotShop.userId) {
      return {flushed,pending:remaining.length,synced:false,conflict:false};
    }
    const verifiedSnapshotScope = { shopId: snapshotShop.shopId, userId: snapshotShop.userId };
    if (snapshotOps.some(op => {
      const queuedScope = getQueuedSnapshotCloudScope(op);
      return !hasCloudRecordScope(queuedScope)
        || !isCloudRecordReplayScopeValid(queuedScope, verifiedSnapshotScope, getCloudActivityScope());
    })) {
      return {
        flushed,
        pending: remaining.length,
        synced: false,
        conflict: false,
        blockedQueueScope: true,
      };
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
        window.alert('Nexfix POS: Another PC has changed the cloud snapshot. Your local data was NOT overwritten. Pending sync items were kept safe. Review the cloud/local data before trying Sync again.');
      }, 0);
    }
    return {flushed,pending:remaining.length,synced:false,conflict:result.status==='conflict'};
  })().finally(()=>{flushInFlight=null;});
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
    const serviceWorkerUrl = new URL('sw.js', new URL(baseUrl, window.location.origin));
    const scope = new URL(baseUrl, window.location.origin).pathname;
    const reg = await navigator.serviceWorker.register(serviceWorkerUrl, { scope });
    if(reg.waiting) reg.waiting.postMessage({type:'SKIP_WAITING'});
    return true;
  } catch {
    return false;
  }
}
