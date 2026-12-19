import { useMemo, useState } from 'react';
import { Cpu, Plus, Trash2, Smartphone, ClipboardList, Printer } from 'lucide-react';
import { usePOS } from '../lib/store';
import { Badge, Modal, Field, PageHeading, EmptyState, SearchInput } from '../components/ui';
import SearchableSelect from '../components/SearchableSelect';
import { fmtDate, uid } from '../lib/utils';
import { getDefaultBranchId, getPOSBranchId, hasMultipleCachedBranches } from '../lib/branchStock';
import { getCloudShopId } from '../lib/cloudSync';
import PageBackButton from '../components/PageBackButton';
import type { InventoryUnit, UnitStatus, Product } from '../lib/types';

const STATUS_TONE: Record<UnitStatus, 'emerald'|'slate'|'amber'|'violet'|'rose'> = { in_stock:'emerald', sold:'slate', returned:'amber', reserved:'violet', defective:'rose', in_repair:'amber' };
const STATUS_LABEL: Record<UnitStatus,string> = { in_stock:'In stock', sold:'Sold', returned:'Returned', reserved:'Reserved', defective:'Defective', in_repair:'In repair' };
function escHtml(value: string) { return value.replace(/[&<>"']/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch] || ch)); }

function printWarrantyCard(unit: InventoryUnit, product: Product, shopName: string, sale?: { billNo?: string; customerName?: string }) {
  const months = Math.max(0, Number(product.warrantyMonths) || 0);
  const warrantyText = months > 0 ? months + ' month' + (months === 1 ? '' : 's') : 'Warranty period not configured';
  const identifier = unit.imei || unit.serial || unit.id;
  const rows = [
    ['Product', product.name],
    ['IMEI / Serial', identifier],
    ['Warranty', warrantyText],
    ['Sold date', unit.soldAt ? new Date(unit.soldAt).toLocaleDateString() : '—'],
    ['Bill', sale?.billNo || unit.saleBillNo || '—'],
    ['Customer', sale?.customerName || '—'],
  ].map(([label,value]) => '<div class="row"><span class="label">' + escHtml(label) + '</span><span class="value">' + escHtml(value) + '</span></div>').join('');
  const html = '<!doctype html><html><head><title>Warranty - ' + escHtml(product.name) + '</title><style>@page{size:A6;margin:10mm}body{font-family:Arial,sans-serif;color:#111;margin:0}.card{border:1px solid #222;border-radius:10px;padding:18px}.brand{font-size:20px;font-weight:800}.title{font-size:15px;font-weight:700;margin-top:14px;border-bottom:1px solid #ddd;padding-bottom:8px}.row{display:flex;justify-content:space-between;gap:12px;padding:7px 0;border-bottom:1px solid #eee;font-size:12px}.label{color:#666}.value{font-weight:700;text-align:right}.foot{margin-top:14px;font-size:10px;color:#666;text-align:center}</style></head><body><div class="card"><div class="brand">' + escHtml(shopName) + '</div><div class="title">Warranty Card</div>' + rows + '<div class="foot">Keep this card with your purchase receipt. Warranty terms are subject to shop policy.</div></div><script>window.onload=function(){window.print();}</script></body></html>';
  const win = window.open('', '_blank', 'noopener,noreferrer,width=480,height=700');
  if (!win) return;
  win.document.write(html);
  win.document.close();
}


export default function Units() {
  const { state, saveUnit, saveUnitsBulk, deleteUnit, can } = usePOS();
  const [q,setQ]=useState(''); const [status,setStatus]=useState<string>('all');
  const [editing,setEditing]=useState<InventoryUnit|null>(null); const [isNew,setIsNew]=useState(false);
  const allUnits=state.units||[]; const products=state.products;
  const shopId=getCloudShopId();
  const selectedBranchId=getPOSBranchId(shopId,state.settings.branchId);
  const multipleBranches=hasMultipleCachedBranches(shopId);
  const defaultBranchId=getDefaultBranchId(shopId)||'local-main';
  const effectiveBranch=(branchId?:string)=>!branchId||branchId==='local-main'?defaultBranchId:branchId;
  const branchSelectionReady=!(multipleBranches&&selectedBranchId==='local-main');
  // Without a verified Cloud shop binding, the unit list is local to this PC.
  // Include legacy rows carrying a previous shop branch ID; do not hide them.
  const units=allUnits.filter(unit=>branchSelectionReady&&(!shopId||effectiveBranch(unit.branchId)===effectiveBranch(selectedBranchId)));
  const trackedProducts=useMemo(()=>products.filter(p=>p.trackImei||p.trackSerial),[products]);
  const [bulkOpen,setBulkOpen]=useState(false); const [bulkProductId,setBulkProductId]=useState(''); const [bulkText,setBulkText]=useState(''); const [bulkMsg,setBulkMsg]=useState(''); const [bulkErrors,setBulkErrors]=useState<string[]>([]);
  const openBulk=()=>{setBulkProductId(trackedProducts[0]?.id||'');setBulkText('');setBulkMsg('');setBulkErrors([]);setBulkOpen(true)};
  const rows=useMemo(()=>{ const query=q.trim().toLowerCase(); return units.filter(u=>{ if(status!=='all'&&u.status!==status)return false; if(!query)return true; const p=products.find(x=>x.id===u.productId); return `${p?.name||''} ${u.imei||''} ${u.serial||''}`.toLowerCase().includes(query); }); },[units,products,q,status]);
  return <div className="space-y-6">
     {!shopId&&<div className="rounded-xl border border-amber-300 bg-amber-50 text-amber-900 px-4 py-3 text-sm">Local-only mode: all IMEI/Serial units saved on this PC are shown, including older branch labels. Unit edits stay in this PC’s POS database; they are not sent to a Cloud shop or other POS devices. Separately authorized Google Drive backup may still run under its own Recovery Key and settings.</div>}
    <PageHeading title="Units / IMEI & Serial" sub="Track individual sellable units and warranty status." actions={<div className="flex flex-wrap items-center gap-3 shrink-0"><PageBackButton fallbackTo="/dashboard"/>{can('act:manageStock')&&trackedProducts.length>0&&<><button type="button" className="btn btn-soft !px-4 !py-2.5" disabled={!branchSelectionReady} onClick={openBulk}><ClipboardList size={16}/> Bulk add</button><button type="button" className="btn btn-primary !px-4 !py-2.5 shadow-sm" disabled={!branchSelectionReady} onClick={()=>{setEditing(null);setIsNew(true)}}><Plus size={16}/> Add unit</button></>}</div>}/>
    {!branchSelectionReady&&<div className="rounded-xl border border-amber-300 bg-amber-50 text-amber-900 px-4 py-3 text-sm">This POS is not assigned to an active branch. Ask the shop admin to assign this PC before viewing or adding IMEI/serial units.</div>}
    <div className="grid grid-cols-1 gap-4 md:grid-cols-3"><SearchInput value={q} onChange={setQ} placeholder="Search IMEI, serial or product"/><select className="input" value={status} onChange={e=>setStatus(e.target.value)}><option value="all">All statuses</option>{(Object.keys(STATUS_LABEL) as UnitStatus[]).map(s=><option key={s} value={s}>{STATUS_LABEL[s]}</option>)}</select><div className="rounded-xl border border-line bg-raised px-4 py-3 text-sm text-sub">Showing {rows.length} of {units.length} units</div></div>
    <div className="card overflow-hidden">{rows.length===0?<EmptyState icon={<Smartphone size={28}/>} title="No units found" sub="Add a unit or change the search filter."/>:<div className="divide-y divide-line">{rows.map(u=>{const p=products.find(x=>x.id===u.productId);return <div key={u.id} className="flex items-center justify-between gap-4 px-4 py-3"><div className="min-w-0"><div className="font-medium text-ink">{p?.name||'Unknown product'}</div><div className="text-xs text-sub">{u.imei||u.serial||'No IMEI/serial'} · Added {fmtDate(u.createdAt)}</div>{u.status==='sold'&&<div className="text-[11px] text-sub mt-0.5">Bill: {u.saleBillNo || (u.saleId ? state.sales.find(s=>s.id===u.saleId)?.billNo : '') || '—'} · Customer: {u.saleId ? (state.sales.find(s=>s.id===u.saleId)?.customerName || 'Walk-in customer') : '—'}</div>}{u.note&&<div className="text-[11px] text-faint mt-0.5 truncate">Note: {u.note}</div>}</div><div className="flex items-center gap-2 shrink-0"><Badge tone={STATUS_TONE[u.status]}>{STATUS_LABEL[u.status]}</Badge>{u.status==='sold'&&p&&<button type="button" className="btn-ghost" onClick={()=>printWarrantyCard(u,p,state.settings.shopName,state.sales.find(s=>s.id===u.saleId))} aria-label="Print warranty card" title="Print warranty card"><Printer size={15}/></button>}{can('act:manageStock')&&<button className="btn-ghost" onClick={()=>{setEditing(u);setIsNew(false)}} aria-label="Edit unit"><Cpu size={16}/></button>}{can('act:manageStock')&&can('act:deleteRecords')&&u.status==='in_stock'&&<button className="btn-ghost text-rose-600" onClick={async()=>{if(!window.confirm(`Delete in-stock unit ${u.imei||u.serial||u.id}? This will decrement this branch stock.`))return;const ok=await deleteUnit(u.id);if(!ok)window.alert("Unit deletion was not committed. Check branch selection, permissions and cloud/queue status.");}} aria-label="Delete unit"><Trash2 size={16}/></button>}</div></div>})}</div>}</div>
    <Modal open={bulkOpen} onClose={()=>setBulkOpen(false)} title="Bulk add IMEI / Serial" sub="Paste one identifier per line; use IMEI,SERIAL when both are tracked." wide>
      <BulkUnitEditor product={trackedProducts.find(p=>p.id===bulkProductId)} productId={bulkProductId} setProductId={setBulkProductId} products={trackedProducts} text={bulkText} setText={setBulkText} msg={bulkMsg} errors={bulkErrors} onResult={(result)=>{setBulkMsg(result.msg);setBulkErrors(result.errors)}} onClose={()=>setBulkOpen(false)} saveUnitsBulk={saveUnitsBulk}/>
    </Modal>
    {editing||isNew?<Modal open title={isNew?'Add inventory unit':'Edit inventory unit'} onClose={()=>{setEditing(null);setIsNew(false)}}><UnitEditor value={editing} products={isNew?trackedProducts:products} units={units} isNew={isNew} onSave={async (unit)=>{const p=products.find(x=>x.id===unit.productId);if(!p)return false;if(isNew){const placeholder=units.find(x=>x.productId===p.id&&x.status==='in_stock'&&!!x.purchaseId&&((p.trackImei&&!x.imei)||(p.trackSerial&&!x.serial)));if(placeholder){return await saveUnit({...unit,id:placeholder.id,purchaseId:placeholder.purchaseId,createdAt:placeholder.createdAt,cost:placeholder.cost,expiryDate:placeholder.expiryDate,note:unit.note||placeholder.note});}return await saveUnit(unit);}return await saveUnit(unit);}} onClose={()=>{setEditing(null);setIsNew(false)}}/></Modal>:null}
  </div>;
}

function UnitEditor({value,products,units,isNew,onSave,onClose}:{value:InventoryUnit|null;products:Product[];units:InventoryUnit[];isNew:boolean;onSave:(u:InventoryUnit)=>Promise<boolean>;onClose:()=>void}){
 const [saving,setSaving]=useState(false); const [productId,setProductId]=useState(value?.productId||products[0]?.id||''); const product=products.find(p=>p.id===productId); const [imei,setImei]=useState(value?.imei||''); const [serial,setSerial]=useState(value?.serial||''); const [status,setStatus]=useState<UnitStatus>(value?.status||'in_stock'); const [note,setNote]=useState(value?.note||''); const [error,setError]=useState('');
 const submit=async()=>{
   if(saving)return;
   const product=products.find(p=>p.id===productId);
   if(!product){setError('Select a product.');return;}
   const normalizedImei=imei.trim(); const normalizedSerial=serial.trim();
   if(!product.trackImei&&!product.trackSerial){setError('This product is not configured for IMEI/Serial tracking.');return;}
   if(product.trackImei&&!normalizedImei){setError('IMEI is required for this tracked product.');return;}
   if(product.trackSerial&&!normalizedSerial){setError('Serial number is required for this tracked product.');return;}
   const duplicate=units.some(x=>x.id!==(value?.id||'')&&x.status==='in_stock'&&((normalizedImei&&x.imei===normalizedImei)||(normalizedSerial&&x.serial===normalizedSerial)));
   if(duplicate){setError('That IMEI or serial number is already assigned to another in-stock unit.');return;}
   const unit:InventoryUnit={id:value?.id||uid(),productId:isNew?productId:(value?.productId||productId),imei:normalizedImei||undefined,serial:normalizedSerial||undefined,status:isNew?'in_stock':(value?.status||status),note:note.trim()||undefined,createdAt:value?.createdAt||new Date().toISOString()};
   setError(''); setSaving(true); try { const saved=await onSave(unit); if(saved) onClose(); else setError('Unit was not saved. Check branch selection, permissions and cloud/queue status.'); } catch { setError('Unit was not saved because the cloud operation failed. Please retry.'); } finally { setSaving(false); }
 };
 return <div className="space-y-4"><Field label="Product"><SearchableSelect value={productId} options={products} onChange={v=>{setProductId(v);setError('')}} disabled={!isNew} placeholder="Search product, SKU or barcode…" ariaLabel="Product" getLabel={p=>p.name} getSearchText={p=>[p.name,p.sku,p.barcode,p.brand].filter(Boolean).join(' ')} renderOption={p=><><div className="font-semibold text-ink text-sm">{p.name}</div><div className="text-[11px] text-sub">{[p.sku,p.barcode,p.brand].filter(Boolean).join(' · ')}</div></>} /></Field><div className="grid grid-cols-1 gap-4 md:grid-cols-2">
  <Field label={product?.trackImei ? 'IMEI *' : 'IMEI'} hint={product?.trackImei ? 'Required for this product' : 'Not required'}>
    <input className={`input ${product?.trackImei && !imei.trim() ? 'border-amber-500/40' : ''}`} value={imei} onChange={e=>{setImei(e.target.value);setError('')}} placeholder={product?.trackImei ? 'Enter IMEI' : 'Optional'} />
  </Field>
  <Field label={product?.trackSerial ? 'Serial *' : 'Serial'} hint={product?.trackSerial ? 'Required for this product' : 'Not required'}>
    <input className={`input ${product?.trackSerial && !serial.trim() ? 'border-amber-500/40' : ''}`} value={serial} onChange={e=>{setSerial(e.target.value);setError('')}} placeholder={product?.trackSerial ? 'Enter serial number' : 'Optional'} />
  </Field>
</div>
<div className="rounded-lg bg-violet-500/[0.06] border border-violet-500/15 px-3 py-2 text-xs text-sub">
  {product?.trackImei && product?.trackSerial ? 'This product requires both IMEI and Serial.' : product?.trackImei ? 'This product requires an IMEI.' : product?.trackSerial ? 'This product requires a Serial number.' : 'Select a tracked product.'}
</div><Field label="Status"><select className="input" value={status} onChange={e=>setStatus(e.target.value as UnitStatus)} disabled={isNew||!!value}><option value="in_stock">In stock</option>{(Object.keys(STATUS_LABEL) as UnitStatus[]).filter(s=>s!=='in_stock').map(s=><option key={s} value={s}>{STATUS_LABEL[s]}</option>)}</select>{isNew?<div className="mt-1 text-xs text-sub">New units use an existing received stock unit when one is waiting for its IMEI/serial; otherwise stock increases by 1.</div>:<div className="mt-1 text-xs text-sub">Unit status is changed automatically by sales, returns, repairs and stock workflows.</div>}</Field><Field label="Note"><textarea className="input min-h-24" value={note} onChange={e=>setNote(e.target.value)}/></Field>{error&&<p role="alert" className="text-sm font-medium text-rose-600">{error}</p>}<div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end"><button type="button" className="btn btn-soft w-full !px-5 !py-2.5 sm:w-auto" disabled={saving} onClick={onClose}>Cancel</button><button type="button" className="btn btn-primary w-full !px-5 !py-2.5 sm:w-auto" disabled={saving} onClick={submit}>{saving?'Saving…':'Save'}</button></div></div>;
}

function BulkUnitEditor({product,productId,setProductId,products,text,setText,msg,errors,onResult,onClose,saveUnitsBulk}:{product?:Product;productId:string;setProductId:(v:string)=>void;products:Product[];text:string;setText:(v:string)=>void;msg:string;errors:string[];onResult:(r:{msg:string;errors:string[]})=>void;onClose:()=>void;saveUnitsBulk:(units:InventoryUnit[])=>Promise<{ok:boolean;added:number;errors:string[]}>}){
 const [saving,setSaving]=useState(false);
 const submit=async()=>{
   if(saving)return;
   if(!product){onResult({msg:'Select a tracked product.',errors:[]});return;}
   const lines=text.split(/\r?\n/); const units:InventoryUnit[]=[]; const parseErrors:string[]=[];
   for(let i=0;i<lines.length;i++){
     const raw=lines[i].trim(); if(!raw) continue;
     const parts=raw.split(',').map(x=>x.trim());
     let imei='',serial='';
     if(product.trackImei&&product.trackSerial){
       if(parts.length!==2||!parts[0]||!parts[1]){parseErrors.push('Line '+(i+1)+': expected IMEI,SERIAL');continue;}
       imei=parts[0]; serial=parts[1];
     } else if(product.trackImei){
       if(parts.length!==1||!parts[0]){parseErrors.push('Line '+(i+1)+': expected one IMEI');continue;}
       imei=parts[0];
     } else {
       if(parts.length!==1||!parts[0]){parseErrors.push('Line '+(i+1)+': expected one serial');continue;}
       serial=parts[0];
     }
     units.push({id:uid(),productId,imei:imei||undefined,serial:serial||undefined,status:'in_stock',createdAt:new Date().toISOString()});
   }
   setSaving(true); try {
     const result=await saveUnitsBulk(units);
     const errors=[...parseErrors,...result.errors];
     onResult({msg:result.added+' unit(s) added'+(errors.length?' · '+errors.length+' error(s)':''),errors});
     if(result.added>0) setText('');
   } catch { onResult({msg:'Unit sync failed. Check cloud/queue status and retry.',errors:parseErrors}); }
   finally { setSaving(false); }
 };
 return <div className="space-y-4">
   <Field label="Product"><SearchableSelect value={productId} options={products} onChange={setProductId} placeholder="Search tracked product…" ariaLabel="Bulk product" getLabel={p=>p.name} getSearchText={p=>[p.name,p.sku,p.barcode,p.brand].filter(Boolean).join(' ')} renderOption={p=><><div className="font-semibold text-ink text-sm">{p.name}</div><div className="text-[11px] text-sub">{[p.sku,p.barcode,p.brand].filter(Boolean).join(' · ')} · {p.trackImei&&p.trackSerial?'IMEI + Serial':p.trackImei?'IMEI':'Serial'}</div></>} /></Field>
   <Field label={product?.trackImei&&product?.trackSerial?'IMEI,SERIAL per line':'One IMEI or serial per line'} hint={product?.trackImei&&product?.trackSerial?'Example: 356789012345678,ABC123':'Blank lines are ignored; duplicates are rejected.'}><textarea className="input min-h-[220px] font-mono text-sm" value={text} onChange={e=>setText(e.target.value)} placeholder={product?.trackImei&&product?.trackSerial?'356789012345678,ABC123\n356789012345679,ABC124':'356789012345678\n356789012345679'} /></Field>
   {msg&&<p className="text-sm font-semibold text-emerald-600 dark:text-emerald-400">{msg}</p>}
   {errors.length>0&&<div className="max-h-40 overflow-auto rounded-xl border border-rose-500/25 bg-rose-500/10 p-3 text-xs text-rose-600 dark:text-rose-400"><div className="font-bold mb-1">Errors</div>{errors.map((e,i)=><div key={i}>{e}</div>)}</div>}
   <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end"><button type="button" className="btn btn-soft w-full !px-5 !py-2.5 sm:w-auto" disabled={saving} onClick={onClose}>Close</button><button type="button" className="btn btn-primary w-full !px-5 !py-2.5 sm:w-auto" onClick={submit} disabled={saving||!product||!text.trim()}>{saving?'Saving…':'Add units'}</button></div>
 </div>;
}
