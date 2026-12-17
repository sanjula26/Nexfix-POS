import type { RefObject } from 'react';
import { usePOS } from '../lib/store';
import { fmtDateTime, fmtRs, PAYMENT_LABEL, POINT_VALUE } from '../lib/utils';
import type { Sale } from '../lib/types';
import { getReceiptItemTotals, getSaleTermsAndPolicy, isValidReceiptLogoDataUrl } from '../lib/receiptBranding';

export default function SaleInvoiceSheet({ sale, captureRef }: { sale: Sale; captureRef?: RefObject<HTMLDivElement | null> }) {
  const { state } = usePOS();
  const settings = state.settings;
  const customer = sale.customerId ? state.customers.find(item => item.id === sale.customerId) : undefined;
  const itemSubtotal = getReceiptItemTotals(sale.items).subtotal;
  const payments = (sale.payments || []).filter(item => item.method !== 'credit' && item.amount > 0);
  const tenderRows = payments.length ? payments : sale.payment !== 'credit' && sale.amountPaid > 0 ? [{ method: sale.payment, amount: sale.amountPaid }] : [];
  const pointsValue = (sale.pointsRedeemed || 0) * Math.max(0, Number(settings.loyaltyPointValue ?? POINT_VALUE));
  const paid = sale.amountPaid || 0;
  const balance = Math.max(0, sale.total - paid);
  const termsAndPolicy = getSaleTermsAndPolicy(sale.termsAndPolicy, settings.invoiceTerms);
  return <div className="invoice-print-area"><div className="invoice-page" ref={captureRef}>
    <header className="invoice-header">
      <div className="invoice-brand">
        {isValidReceiptLogoDataUrl(settings.receiptLogoDataUrl) ? <img src={settings.receiptLogoDataUrl} alt={settings.shopName + ' logo'} className="invoice-logo" style={{ objectFit: 'contain', background: '#fff', padding: '2mm' }} /> : <div className="invoice-logo">{settings.shopName.slice(0, 2).toUpperCase()}</div>}
        <div><div className="invoice-shop-name">{settings.shopName}</div><div className="invoice-shop-subtitle">{settings.invoiceSubtitle || settings.tagline || 'SALES INVOICE'}</div>{settings.tagline && <div className="invoice-tagline">{settings.tagline}</div>}</div>
      </div>
      <div className="invoice-contact">{settings.address && <div>{settings.address}</div>}{settings.phone && <div>Tel: {settings.phone}</div>}{settings.email && <div>{settings.email}</div>}{settings.taxRegistrationNo && <div>Tax Reg. No: {settings.taxRegistrationNo}</div>}</div>
    </header>
    <div className="invoice-title-row">
      <section className="invoice-customer-card"><div className="invoice-section-title">BILL TO</div><div className="invoice-detail-grid"><span>Customer</span><b>{sale.customerName || 'Walk-in customer'}</b>{customer?.phone && <><span>Phone</span><b>{customer.phone}</b></>}{customer?.address && <><span>Address</span><b>{customer.address}</b></>}{customer?.tin && <><span>Customer TIN</span><b>{customer.tin}</b></>}</div></section>
      <section className="invoice-meta-card"><div className="invoice-section-title">INVOICE DETAILS</div><div className="invoice-meta-grid"><span>Invoice No.</span><b>{sale.billNo}</b><span>Date &amp; Time</span><b>{fmtDateTime(sale.date)}</b><span>Cashier</span><b>{sale.cashierName}</b><span>Status</span><b>{balance > 0.009 ? 'PART PAID / CREDIT' : 'PAID'}</b></div></section>
    </div>
    <div className="invoice-title">{settings.invoiceTitle || 'SALES INVOICE'}</div>
    <table className="invoice-table"><thead><tr><th>#</th><th>Description</th><th>Qty</th><th>Unit Price</th><th>Discount</th><th>Amount</th></tr></thead><tbody>{sale.items.map((item,index)=><tr key={item.productId + '-' + index}><td>{index+1}</td><td><strong>{item.name}</strong>{item.imeis?.length ? <small>IMEI: {item.imeis.join(', ')}</small> : null}{item.serials?.length ? <small>Serial: {item.serials.join(', ')}</small> : null}{item.warrantyMonths ? <small>Warranty: {item.warrantyMonths} month(s)</small> : null}</td><td>{item.qty}</td><td>{fmtRs(item.price)}</td><td>{fmtRs(item.discount || 0)}</td><td>{fmtRs(item.price*item.qty-(item.discount||0))}</td></tr>)}</tbody></table>
    <div className="invoice-summary-row"><section className="invoice-words-box"><div className="invoice-section-title">PAYMENT DETAILS</div><p>{tenderRows.length ? tenderRows.map(row=>PAYMENT_LABEL[row.method] + ': ' + fmtRs(row.amount)).join(' · ') : 'No payment received'}</p>{sale.note && <><div className="invoice-section-title invoice-note-title">NOTE</div><p>{sale.note}</p></>}</section><section className="invoice-total-box"><div><span>Items subtotal</span><b>{fmtRs(itemSubtotal)}</b></div>{sale.discount>0&&<div><span>Bill discount</span><b>- {fmtRs(sale.discount)}</b></div>}{(sale.tradeIn?.value||0)>0&&<div><span>Trade-in</span><b>- {fmtRs(sale.tradeIn?.value||0)}</b></div>}{sale.tax>0&&<div><span>{settings.invoiceTaxLabel||'Tax'}</span><b>{fmtRs(sale.tax)}</b></div>}{(sale.shipping||0)>0&&<div><span>Delivery / other</span><b>{fmtRs(sale.shipping||0)}</b></div>}{pointsValue>0&&<div><span>Points redeemed</span><b>- {fmtRs(pointsValue)}</b></div>}<div className="invoice-grand-total"><span>GRAND TOTAL</span><b>{fmtRs(sale.total)}</b></div><div><span>Paid</span><b>{fmtRs(paid)}</b></div>{sale.change>0&&<div><span>Change</span><b>{fmtRs(sale.change)}</b></div>}{balance>0.009&&<div><span>Balance due</span><b>{fmtRs(balance)}</b></div>}</section></div>
    <div className="invoice-bottom-grid"><section className="invoice-terms"><div className="invoice-section-title">TERMS &amp; CONDITIONS</div><div>{termsAndPolicy || ('Exchange window: ' + settings.exchangeDays + ' day(s), subject to shop policy.')}</div><div>Keep this invoice for warranty and after-sales service.</div></section><section className="invoice-status"><div className={balance>0.009?'invoice-balance':'invoice-paid'}>{balance>0.009?'BALANCE DUE: '+fmtRs(balance):'PAYMENT RECEIVED'}</div></section></div>
    <div className="invoice-signatures"><div><span className="signature-line"/><small>Customer signature</small></div><div><span className="signature-line"/><small>Authorized signature</small></div></div>
    <footer className="invoice-footer"><strong>{settings.invoiceFooter || settings.receiptFooter || 'Thank you for your purchase!'}</strong><span>{settings.phone ? 'Contact: ' + settings.phone : settings.email || settings.shopName}</span></footer>
  </div></div>;
}
