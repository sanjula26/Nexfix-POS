import { Printer, Plus, MessageCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toBlob } from 'html-to-image';
import { Modal } from './ui';
import { usePOS } from '../lib/store';
import { fmtRs, fmtDateTime, PAYMENT_LABEL, POINT_VALUE, openWhatsAppLink, normalizeWhatsAppPhone } from '../lib/utils';
import { getReceiptItemTotals, getSaleTermsAndPolicy, isValidReceiptLogoDataUrl } from '../lib/receiptBranding';
import SaleInvoiceSheet from './SaleInvoiceSheet';
import type { Sale } from '../lib/types';

const APP_VERSION = String(import.meta.env.VITE_APP_VERSION || '3.0.1449');

/** Tender rows are money received now; credit is the outstanding balance, never a tender. */
export function getSaleTenderPayments(sale: Sale) {
  const saved = (sale.payments || []).filter(p => p.method !== 'credit' && p.amount > 0);
  if (saved.length) return saved;
  if (sale.payment !== 'credit' && sale.amountPaid > 0) return [{ method: sale.payment, amount: sale.amountPaid }];
  return [];
}

export function ReceiptSheet({ sale, forPrint, hideLogo = false }: { sale: Sale; forPrint?: boolean; hideLogo?: boolean }) {
  const { state } = usePOS(); const st = state.settings;
  const termsAndPolicy = getSaleTermsAndPolicy(sale.termsAndPolicy, st.invoiceTerms);
  const customer = sale.customerId ? state.customers.find(item => item.id === sale.customerId) : undefined;
  return <div className={forPrint ? 'print-area' : 'w-full'} style={{ fontFamily: 'JetBrains Mono, ui-monospace, monospace' }}><div className={`${forPrint ? 'w-[72mm]' : 'w-full'} bg-white text-black p-5 text-[12px] leading-relaxed`}>
    <div className="text-center break-words">{!hideLogo && isValidReceiptLogoDataUrl(st.receiptLogoDataUrl) && <div className="flex justify-center mb-1.5"><img src={st.receiptLogoDataUrl} alt={`${st.shopName} logo`} className="max-w-[34mm] max-h-[16mm] object-contain" /></div>}<div className="font-bold text-[15px] tracking-wide">{st.shopName.toUpperCase()}</div>{st.tagline && <div className="text-[9px] font-semibold">{st.tagline}</div>}{st.address && <div className="text-[10px]">{st.address}</div>}{st.phone && <div className="text-[10px]">Tel: {st.phone}</div>}{st.email && <div className="text-[10px]">{st.email}</div>}{st.taxRegistrationNo && <div className="text-[10px]">Tax Reg. No: {st.taxRegistrationNo}</div>}</div>
    <div className="border-t border-dashed border-black my-3" /><div className="flex justify-between text-[11px]"><span>Bill: <b>{sale.billNo}</b></span></div><div className="flex justify-between text-[11px]"><span>{fmtDateTime(sale.date)}</span><span>Cashier: {sale.cashierName.split(' ')[0]}</span></div><div className="text-[11px]">Customer: {sale.customerName || 'Walk-in customer'}</div>{customer?.phone && <div className="text-[10px]">Phone: {customer.phone}</div>}{customer?.address && <div className="text-[10px]">Address: {customer.address}</div>}{customer?.tin && <div className="text-[10px]">Customer TIN: {customer.tin}</div>}
    {sale.note && <><div className="border-t border-dashed border-black my-3" /><div className="text-[10px]"><span className="font-bold">Note:</span> {sale.note}</div></>}
    <div className="border-t border-dashed border-black my-3" /><table className="w-full text-[11px]"><thead><tr className="text-left"><th className="font-bold pb-1">Item</th><th className="font-bold pb-1 text-center">Qty</th><th className="font-bold pb-1 text-right">Amount</th></tr></thead><tbody>{sale.items.map((it,i)=><tr key={i}><td className="pr-2 py-0.5 align-top">{it.name}<div className="text-[9px] opacity-70">@ {fmtRs(it.price)}{it.discount ? ` · line disc -${fmtRs(it.discount,false)}` : ''}</div>{it.imeis?.length ? <div className="text-[9px] opacity-80">IMEI: {it.imeis.join(', ')}</div> : null}{it.serials?.length ? <div className="text-[9px] opacity-80">S/N: {it.serials.join(', ')}</div> : null}{it.warrantyMonths ? <div className="text-[9px] opacity-80">Warranty: {it.warrantyMonths} mo</div> : null}</td><td className="text-center align-top py-0.5">{it.qty}</td><td className="text-right align-top py-0.5">{(it.price*it.qty-(it.discount||0)).toLocaleString()}</td></tr>)}</tbody></table>
    <div className="border-t border-dashed border-black my-3" /><div className="space-y-0.5 text-[11px]"><div className="flex justify-between"><span>Subtotal</span><span>{sale.items.reduce((a,i)=>a+i.price*i.qty-(i.discount||0),0).toLocaleString('en-US',{minimumFractionDigits:2})}</span></div>{sale.discount>0&&<div className="flex justify-between"><span>Discount</span><span>- {fmtRs(sale.discount,false)}</span></div>}{(sale.tradeIn?.value || 0)>0&&<div className="flex justify-between"><span>Trade-in</span><span>- {fmtRs(sale.tradeIn?.value || 0,false)}</span></div>}{sale.tax>0&&<div className="flex justify-between"><span>Tax</span><span>{fmtRs(sale.tax,false)}</span></div>}{(sale.shipping||0)>0&&<div className="flex justify-between"><span>Delivery / other</span><span>{fmtRs(sale.shipping||0,false)}</span></div>}{(sale.pointsRedeemed||0)>0&&<div className="flex justify-between"><span>Points ({sale.pointsRedeemed} × Rs. {Math.max(0, Number(st.loyaltyPointValue ?? POINT_VALUE))})</span><span>- {fmtRs((sale.pointsRedeemed||0)*Math.max(0, Number(st.loyaltyPointValue ?? POINT_VALUE)),false)}</span></div>}<div className="flex justify-between font-bold text-[14px] pt-1"><span>TOTAL</span><span>{fmtRs(sale.total,false)}</span></div>{getSaleTenderPayments(sale).length>0?getSaleTenderPayments(sale).map((l,i)=><div key={i} className="flex justify-between"><span>Paid ({PAYMENT_LABEL[l.method]})</span><span>{fmtRs(l.amount,false)}</span></div>):<div className="flex justify-between"><span>Paid</span><span>{fmtRs(sale.amountPaid,false)}</span></div>}{sale.change>0&&<div className="flex justify-between"><span>Change</span><span>{fmtRs(sale.change,false)}</span></div>}{sale.total-sale.amountPaid>0.009&&<div className="flex justify-between font-bold"><span>Balance due (Credit)</span><span>{fmtRs(sale.total-sale.amountPaid,false)}</span></div>}{(sale.pointsEarned||0)>0&&<div className="flex justify-between text-[10px]"><span>Loyalty points earned</span><span>+{sale.pointsEarned} pts</span></div>}</div>
    {termsAndPolicy && <><div className="border-t border-dashed border-black my-3" /><div className="text-[9px] leading-snug whitespace-pre-wrap"><b>Terms &amp; Policy:</b> {termsAndPolicy}</div></>}
    <div className="border-t border-dashed border-black my-3" /><div className="text-center text-[10px] space-y-1"><div>{st.receiptFooter}</div><div className="opacity-70">Powered by NEXFIX POS v{APP_VERSION}</div></div>
  </div></div>;
}

export function buildWhatsAppText(sale: Sale, shop: { shopName: string; tagline?: string; address?: string; phone: string; email: string; taxRegistrationNo?: string; receiptFooter?: string; invoiceTerms?: string }): string {
  const lines: string[] = [];
  const money = (value: number) => `Rs. ${Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
  const itemTotals = getReceiptItemTotals(sale.items);
  const lineDiscountTotal = itemTotals.lineDiscountTotal;
  const payments = getSaleTenderPayments(sale);

  lines.push(`*${shop.shopName}*`);
  if (shop.tagline) lines.push(shop.tagline);
  if (shop.address) lines.push(shop.address);
  if (shop.phone) lines.push(`Tel: ${shop.phone}`);
  if (shop.email) lines.push(`Email: ${shop.email}`);
  if (shop.taxRegistrationNo) lines.push(`Tax Reg. No: ${shop.taxRegistrationNo}`);
  lines.push('');
  lines.push('*SALES RECEIPT*');
  lines.push(`Bill No: ${sale.billNo}`);
  lines.push(`Date: ${fmtDateTime(sale.date)}`);
  lines.push(`Customer: ${sale.customerName || 'Walk-in customer'}`);
  lines.push(`Cashier: ${sale.cashierName.split(' ')[0]}`);
  lines.push('--------------------------------');

  sale.items.forEach(item => {
    const gross = item.price * item.qty;
    const discount = item.discount || 0;
    const amount = gross - discount;
    lines.push(`• ${item.name}`);
    lines.push(`  ${item.qty} × ${money(item.price)} = ${money(gross)}`);
    if (discount > 0) lines.push(`  Item discount: -${money(discount)}`);
    lines.push(`  *Line total: ${money(amount)}*`);
    if (item.warrantyMonths) lines.push(`  Warranty: ${item.warrantyMonths} month(s)`);
    if (item.imeis?.length) lines.push(`  IMEI: ${item.imeis.join(', ')}`);
    if (item.serials?.length) lines.push(`  Serial: ${item.serials.join(', ')}`);
  });

  lines.push('--------------------------------');
  lines.push(`Gross items: ${money(sale.subtotal + lineDiscountTotal)}`);
  if (lineDiscountTotal > 0) lines.push(`Item discounts: -${money(lineDiscountTotal)}`);
  lines.push(`Subtotal: ${money(sale.subtotal)}`);
  if ((sale.discount || 0) > 0) lines.push(`Bill discount: -${money(sale.discount)}`);

  if ((sale.tradeIn?.value || 0) > 0) {
    lines.push(`Trade-in: - ${money(sale.tradeIn?.value || 0)}`);
  }
  if ((sale.tax || 0) > 0) {
    lines.push(`Tax: ${money(sale.tax)}`);
  }
  if ((sale.shipping || 0) > 0) {
    lines.push(`Delivery / other: ${money(sale.shipping || 0)}`);
  }
  if ((sale.pointsRedeemed || 0) > 0) {
    lines.push(`Points redeemed: ${sale.pointsRedeemed}`);
  }

  lines.push(`*TOTAL: ${money(sale.total)}*`);
  if (payments.length) {
    payments.forEach(payment => {
      lines.push(`Paid (${PAYMENT_LABEL[payment.method]}): ${money(payment.amount)}`);
    });
  } else {
    lines.push(`Paid: ${money(sale.amountPaid)}`);
  }
  if (sale.change > 0) lines.push(`Change: ${money(sale.change)}`);
  if (sale.total - sale.amountPaid > 0.009) {
    lines.push(`Balance due (Credit): ${money(sale.total - sale.amountPaid)}`);
  }

  if (sale.note) lines.push(`Note: ${sale.note}`);
  const termsAndPolicy = getSaleTermsAndPolicy(sale.termsAndPolicy, shop.invoiceTerms);
  if (termsAndPolicy) {
    lines.push('');
    lines.push('*TERMS & POLICY*');
    lines.push(termsAndPolicy);
  }
  lines.push('--------------------------------');
  lines.push('Thank you for shopping with us!');
  if (shop.receiptFooter) lines.push(shop.receiptFooter);

  return lines.join('\n');
}
export default function ReceiptModal({ sale, preferredWhatsAppPhone, onClose, onNewSale }:{sale:Sale|null;preferredWhatsAppPhone?:string;onClose:()=>void;onNewSale?:()=>void;}){
  const { state, user, confirmSensitiveAdmin } = usePOS();
  const [printWithoutLogo,setPrintWithoutLogo]=useState(false);
  const [whatsappOpen,setWhatsappOpen]=useState(false);
  const [whatsappPhone,setWhatsappPhone]=useState('');
  const [shareMessage,setShareMessage]=useState('');
  const [brandedBillFile,setBrandedBillFile]=useState<File|null>(null);
  const [sharePreparing,setSharePreparing]=useState(false);
  const [logoLoadError,setLogoLoadError]=useState('');
  const configuredLogo=typeof state.settings.receiptLogoDataUrl==='string'&&state.settings.receiptLogoDataUrl.trim().length>0;
  const logoConfigError=configuredLogo&&!isValidReceiptLogoDataUrl(state.settings.receiptLogoDataUrl);
  const logoError=printWithoutLogo?'':logoConfigError?'The saved shop logo is invalid. Please upload it again in Settings.':logoLoadError;
  const invoiceCaptureRef=useRef<HTMLDivElement>(null);
  useEffect(()=>setPrintWithoutLogo(false),[sale?.id]);
  useEffect(()=>{
    if(!sale){setBrandedBillFile(null);return;}
    let active=true;
    setBrandedBillFile(null);
    setSharePreparing(true);
    setShareMessage('');
    setLogoLoadError('');
    if(!printWithoutLogo&&configuredLogo&&!isValidReceiptLogoDataUrl(state.settings.receiptLogoDataUrl)){
      setSharePreparing(false);
      setShareMessage('The saved shop logo is invalid. Please upload it again in Settings.');
      return;
    }
    const timer=window.setTimeout(()=>{
      const node=invoiceCaptureRef.current;
      if(!node){if(active){setSharePreparing(false);setShareMessage('Could not prepare the branded bill image.');}return;}
      void (async()=>{
        // Wait for the shop logo and any other invoice images before capturing the WhatsApp bill.
        try { await Promise.all(Array.from(node.querySelectorAll('img')).map(image=>image.decode())); }
        catch { throw new Error('SHOP_LOGO_DECODE_FAILED'); }
        if(!active)return;
        const blob=await toBlob(node,{pixelRatio:2,backgroundColor:'#ffffff'});
        if(!active)return;
        if(!blob)throw new Error('Image generation returned no file.');
        setBrandedBillFile(new File([blob],`${sale.billNo.replace(/[^A-Za-z0-9_-]/g,'_')}.png`,{type:'image/png'}));
      })().catch(error=>{
        if(active){
          const logoDecodeFailed=!printWithoutLogo&&configuredLogo&&error instanceof Error&&error.message==='SHOP_LOGO_DECODE_FAILED';
          const message=logoDecodeFailed?'The shop logo could not be loaded. Re-upload it in Settings, or ask an administrator to print without the logo.':error instanceof Error?`Could not create bill image: ${error.message}`:'Could not create bill image.';
          if(logoDecodeFailed)setLogoLoadError(message);
          setShareMessage(message);
        }
      }).finally(()=>{if(active)setSharePreparing(false);});
    },0);
    return()=>{active=false;window.clearTimeout(timer);};
  },[sale,state.settings,printWithoutLogo]);
  if(!sale)return null;
  const customer=sale.customerId?state.customers.find(c=>c.id===sale.customerId):undefined;
  const openWhatsApp=()=>{
    const phone=normalizeWhatsAppPhone(preferredWhatsAppPhone||customer?.phone||'');
    if(phone.length>=9&&phone.length<=15){
      openWhatsAppLink(phone,buildWhatsAppText(sale,state.settings));
      return;
    }
    setWhatsappPhone(preferredWhatsAppPhone||customer?.phone||'');
    setWhatsappOpen(true);
  };
  const sendWhatsApp=()=>{
    const phone=normalizeWhatsAppPhone(whatsappPhone);
    if(phone.length<9||phone.length>15)return;
    openWhatsAppLink(phone,buildWhatsAppText(sale,state.settings));
    setWhatsappOpen(false);
  };
  const allowPrintWithoutLogo=async()=>{
    const approved=await confirmSensitiveAdmin('Print or share receipt without shop logo after logo error');
    if(!approved)return;
    setPrintWithoutLogo(true);
    setShareMessage('Administrator approved printing and sharing this receipt without the shop logo.');
  };
  const printInvoice=(paper:'A4'|'A5')=>{
    if(sharePreparing){setShareMessage('Please wait while the bill logo is checked.');return;}
    if(logoError){setShareMessage(logoError);return;}
    document.body.classList.add('printing-invoice');
    document.body.classList.toggle('printing-invoice-a5',paper==='A5');
    let fallback=0;
    const cleanup=()=>{window.clearTimeout(fallback);document.body.classList.remove('printing-invoice','printing-invoice-a5');};
    window.addEventListener('afterprint',cleanup,{once:true});
    fallback=window.setTimeout(cleanup,60000);
    window.print();
  };
  const shareBrandedBill=()=>{
    if(logoError){setShareMessage(logoError);return;}
    if(!brandedBillFile){setShareMessage(sharePreparing?'Branded bill image is still preparing…':'Branded bill image is not ready. Close and reopen this receipt to try again.');return;}
    const text=buildWhatsAppText(sale,state.settings);
    if(typeof navigator.share==='function'&&typeof navigator.canShare==='function'&&navigator.canShare({files:[brandedBillFile]})){
      void navigator.share({files:[brandedBillFile],title:`${state.settings.shopName} - ${sale.billNo}`,text}).then(()=>{
        setShareMessage('Share sheet opened. Choose WhatsApp to send the branded bill image.');
      }).catch(error=>{
        setShareMessage(error instanceof Error&&error.name==='AbortError'?'Sharing cancelled.':error instanceof Error?`Could not share branded bill: ${error.message}`:'Could not share branded bill.');
      });
    }else{
      const url=URL.createObjectURL(brandedBillFile);const link=document.createElement('a');link.href=url;link.download=brandedBillFile.name;document.body.appendChild(link);link.click();link.remove();window.setTimeout(()=>URL.revokeObjectURL(url),1000);
      setShareMessage('Branded bill image saved. Attach that image in WhatsApp; use WhatsApp text receipt for the formatted text message.');
    }
  };
  return <><Modal open={!!sale} onClose={onClose} title="Sale completed" sub={`Bill ${sale.billNo} saved to sales history`}>
    <div className="bg-raised rounded-2xl p-4 max-h-[46vh] overflow-y-auto border border-line"><ReceiptSheet sale={sale} hideLogo={printWithoutLogo}/></div>
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 mt-5">
      <button className="btn btn-primary min-h-11 w-full justify-center whitespace-normal text-center leading-tight" disabled={sharePreparing||!!logoError} onClick={()=>window.print()}><Printer size={15}/> Print 80mm</button>
      <button type="button" className="btn btn-soft min-h-11 w-full justify-center whitespace-normal text-center leading-tight" disabled={sharePreparing||!!logoError} onClick={()=>printInvoice('A4')}><Printer size={15}/> A4 / Save PDF</button>
      <button type="button" className="btn btn-soft min-h-11 w-full justify-center whitespace-normal text-center leading-tight" disabled={sharePreparing||!!logoError} onClick={()=>printInvoice('A5')}><Printer size={15}/> A5 / Save PDF</button>
      <button type="button" className="btn btn-soft min-h-11 w-full sm:col-span-2 min-w-0 justify-center gap-2 whitespace-normal text-center leading-tight" disabled={!!logoError||sharePreparing||!brandedBillFile} onClick={shareBrandedBill}><MessageCircle size={15} className="shrink-0"/> <span className="min-w-0 break-words text-center">{sharePreparing?'Preparing image…':'WhatsApp bill image'}</span></button>
      <button type="button" className="btn min-h-11 w-full sm:col-span-2 min-w-0 justify-center gap-2 whitespace-normal text-center leading-tight !text-white" onClick={openWhatsApp} style={{background:'linear-gradient(135deg,#25d366,#128c7e)',boxShadow:'0 8px 20px -6px rgba(18,140,126,.5)'}}><MessageCircle size={15} className="shrink-0"/> <span className="min-w-0 break-words text-center">WhatsApp text receipt</span></button>
      <button className="btn btn-soft min-h-11 w-full justify-center whitespace-normal text-center leading-tight" onClick={()=>{onClose();onNewSale?.();}}><Plus size={15}/> New sale</button>
    </div>
    <p className="text-[11px] text-sub mt-2">WhatsApp bill image opens the device share sheet (choose WhatsApp). WhatsApp text receipt opens a pre-filled text message.</p>
    {logoError && <div className="mt-2 space-y-2"><p className="text-xs text-rose-600" role="alert">{logoError}</p>{user?.role==='admin' && <button type="button" className="btn btn-soft w-full" disabled={sharePreparing} onClick={()=>void allowPrintWithoutLogo()}>Print / Share Without Logo (Admin approval)</button>}</div>}
    {printWithoutLogo && <p className="text-xs text-amber-700 mt-2" role="status">Logo warning: the saved shop logo is invalid or could not load. Administrator approved printing and sharing this receipt without the logo.</p>}
    {!logoError&&shareMessage && <p className="text-xs text-sub mt-2" role="status">{shareMessage}</p>}
  </Modal>
  <Modal open={whatsappOpen} onClose={()=>setWhatsappOpen(false)} title="Send bill via WhatsApp" sub={sale.billNo}>
    <div className="space-y-4">
      <div className="text-sm text-sub">Enter the customer's WhatsApp number. It is used only to open WhatsApp for this bill.</div>
      <input className="input w-full" type="tel" inputMode="tel" autoFocus value={whatsappPhone} onChange={e=>setWhatsappPhone(e.target.value)} placeholder="e.g. 0771234567 or +94771234567" onKeyDown={e=>{if(e.key==='Enter')sendWhatsApp();}} />
      <div className="flex gap-2">
        <button type="button" className="btn btn-soft flex-1" onClick={()=>setWhatsappOpen(false)}>Cancel</button>
        <button type="button" className="btn !text-white flex-1" disabled={normalizeWhatsAppPhone(whatsappPhone).length<9||normalizeWhatsAppPhone(whatsappPhone).length>15} onClick={sendWhatsApp} style={{background:'linear-gradient(135deg,#25d366,#128c7e)'}}><MessageCircle size={15}/> Send on WhatsApp</button>
      </div>
    </div>
  </Modal>
  <ReceiptSheet sale={sale} forPrint hideLogo={printWithoutLogo}/><SaleInvoiceSheet sale={sale} captureRef={invoiceCaptureRef} hideLogo={printWithoutLogo}/></>;
}
