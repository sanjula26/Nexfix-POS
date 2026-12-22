import { useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Plus, Trash2, ShoppingCart, Printer, Eye, Copy, X } from 'lucide-react';
import { usePOS } from '../lib/store';
import { Badge, Modal, Field, PageHeading, EmptyState, SearchInput } from '../components/ui';
import { fmtDate, fmtRs, uid } from '../lib/utils';
import type { Quotation, QuotationItem, QuoteStatus, Product } from '../lib/types';
import { isValidReceiptLogoDataUrl } from '../lib/receiptBranding';

const STATUS_TONE: Record<QuoteStatus, 'slate' | 'blue' | 'emerald' | 'rose' | 'amber' | 'violet'> = {
  draft: 'slate', sent: 'blue', accepted: 'emerald', rejected: 'rose', expired: 'amber', converted: 'violet',
};

function esc(value: string) {
  return value.replace(/[&<>\"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch] || ch));
}

function ProductCombobox({ value, products, onSelect, onFreeText }: {
  value: string; products: Product[]; onSelect: (product: Product) => void; onFreeText: (text: string) => void;
}) {
  const [open, setOpen] = useState(false); const [term, setTerm] = useState(value); const [active, setActive] = useState(0);
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => setTerm(value), [value]);
  useEffect(() => { const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); }; document.addEventListener('mousedown', close); return () => document.removeEventListener('mousedown', close); }, []);
  const matches = useMemo(() => { const needle = term.trim().toLowerCase(); return products.filter(p => !needle || [p.name, p.sku, p.barcode].some(v => String(v || '').toLowerCase().includes(needle))).slice(0, 50); }, [products, term]);
  const choose = (product: Product | null) => { setOpen(false); if (product) { setTerm(product.name); onSelect(product); } else { onFreeText(term); } };
  return <div ref={ref} className="relative">
    <input className="input" value={term} placeholder="Type to search products…" onFocus={() => { setOpen(true); setActive(0); }} onChange={e => { const text = e.target.value; setTerm(text); setOpen(true); setActive(0); onFreeText(text); }} onKeyDown={e => { if (!open) return; if (e.key === 'ArrowDown') { e.preventDefault(); setActive(a => Math.min(a + 1, matches.length)); } else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(a => Math.max(a - 1, 0)); } else if (e.key === 'Enter') { e.preventDefault(); choose(active < matches.length ? matches[active] : null); } else if (e.key === 'Escape') { e.preventDefault(); setOpen(false); } }} aria-autocomplete="list" aria-expanded={open} />
    {open && <div className="absolute left-0 right-0 z-30 mt-1 max-h-72 overflow-y-auto rounded-xl border border-line bg-surface shadow-xl">
      <button type="button" className="w-full px-3 py-2 text-left text-sm font-medium hover:bg-raised" onClick={() => choose(null)}>Free-text item</button>
      {matches.map((p, i) => <button type="button" key={p.id} className={'w-full px-3 py-2 text-left text-sm flex items-center justify-between gap-3 ' + (i === active ? 'bg-raised' : 'hover:bg-raised')} onMouseEnter={() => setActive(i)} onClick={() => choose(p)}><span className="min-w-0 truncate"><b>{p.name}</b>{p.sku || p.barcode ? <span className="ml-2 text-xs text-faint">{[p.sku, p.barcode].filter(Boolean).join(' · ')}</span> : null}</span><span className="shrink-0 font-semibold">{fmtRs(Number(p.price) || 0)}</span></button>)}
      {matches.length === 0 && <div className="px-3 py-3 text-sm text-faint">No matching products. Use Free-text item.</div>}
    </div>}
  </div>;
}
export default function Quotations() {
  const { user, logAudit, state, saveQuotations, confirmSensitiveAdmin } = usePOS();
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<Quotation | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [msg, setMsg] = useState('');
  const [preview, setPreview] = useState<{ quote: Quotation; html: string } | null>(null);
  const [previewReady, setPreviewReady] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [logoFallbackNotice, setLogoFallbackNotice] = useState('');
  const previewFrame = useRef<HTMLIFrameElement | null>(null);

  const quotes = state.quotations || [];
  const rows = useMemo(() => {
    const query = q.trim().toLowerCase();
    const now = Date.now();
    return quotes
      .map(quote => {
        // POS records the originating quote number in the completed sale note.
        // Derive conversion state from the authoritative sale list so a quote
        // cannot be converted repeatedly after a successful sale.
        const convertedSale = state.sales.find(s =>
          s.status !== 'refunded'
          && typeof s.note === 'string'
          && s.note.trim() === `From quote ${quote.quoteNo}`,
        );
        if (convertedSale) return { ...quote, status: 'converted' as const, convertedSaleId: convertedSale.id };
        if (quote.validUntil && new Date(quote.validUntil).getTime() < now && (quote.status === 'draft' || quote.status === 'sent')) {
          return { ...quote, status: 'expired' as const };
        }
        return quote;
      })
      .filter(x => !query || x.quoteNo.toLowerCase().includes(query) || x.customerName.toLowerCase().includes(query) || (x.customerPhone || '').includes(query));
  }, [quotes, state.sales, q]);

  const commit = (nextQuotes: Quotation[], nextCounter?: number) => {
    saveQuotations(nextQuotes, nextCounter);
    return true;
  };

  const openNew = () => {
    setEditing({ id: uid(), quoteNo: 'QT-TEMP', customerName: '', customerPhone: '', status: 'draft', items: [{ name: '', qty: 1, price: 0 }], subtotal: 0, discount: 0, tax: 0, total: 0, createdAt: new Date().toISOString(), by: user?.name || 'Staff' });
    setIsNew(true); setMsg('');
  };

  const recalc = (items: QuotationItem[], discount = 0, tax = 0) => {
    const subtotal = items.reduce((s, it) => s + Math.max(0, it.price * it.qty - (it.discount || 0)), 0);
    return { subtotal: Math.round(Math.max(0, subtotal) * 100) / 100, total: Math.round(Math.max(0, subtotal - discount + tax) * 100) / 100 };
  };

  const updateItem = (idx: number, patch: Partial<QuotationItem>) => {
    if (!editing) return;
    const items = editing.items.map((it, i) => i === idx ? { ...it, ...patch } : it);
    const { subtotal, total } = recalc(items, editing.discount, editing.tax);
    setEditing({ ...editing, items, subtotal, total });
  };

  const save = () => {
    if (!editing || !editing.customerName.trim()) return setMsg('Customer name is required');
    if (!editing.items.some(it => it.name.trim() && it.qty > 0 && it.price >= 0)) return setMsg('Add at least one valid quotation item');
    const seq = (state.counters.quote || quotes.length || 0) + 1;
    const quoteNo = isNew ? `QT-${String(seq).padStart(4, '0')}` : editing.quoteNo;
    const customer = state.customers.find(c =>
      (editing.customerPhone || '').trim() && c.phone.replace(/[\s()-]/g, '') === editing.customerPhone!.trim().replace(/[\s()-]/g, '')
      || c.name.trim().toLowerCase() === editing.customerName.trim().toLowerCase(),
    );
    const items = editing.items
      .filter(it => it.name.trim() && it.qty > 0)
      .map(it => ({ ...it, name: it.name.trim(), qty: Math.max(0, Number(it.qty)), price: Math.max(0, Number(it.price)), discount: Math.max(0, Number(it.discount || 0)) }));
    const totals = recalc(items, Math.max(0, Number(editing.discount || 0)), Math.max(0, Number(editing.tax || 0)));
    const saved: Quotation = {
      ...editing,
      quoteNo,
      customerId: customer?.id,
      customerName: editing.customerName.trim(),
      customerPhone: editing.customerPhone?.trim() || undefined,
      items,
      discount: Math.max(0, Number(editing.discount || 0)),
      tax: Math.max(0, Number(editing.tax || 0)),
      ...totals,
    };
    const next = isNew ? [saved, ...quotes] : quotes.map(x => x.id === saved.id ? saved : x);
    if (commit(next, isNew ? seq : undefined)) {
      logAudit(isNew ? 'CREATE' : 'UPDATE', 'Quotation', `${saved.quoteNo} · ${saved.customerName}`);
      setEditing(null); setIsNew(false); setMsg('');
    }
  };

  const convertToSale = (quote: Quotation) => {
    const alreadyConverted = state.sales.find(s =>
      s.status !== 'refunded'
      && typeof s.note === 'string'
      && s.note.trim() === `From quote ${quote.quoteNo}`,
    );
    if (alreadyConverted) {
      setMsg(`${quote.quoteNo} has already been converted to bill ${alreadyConverted.billNo}.`);
      return;
    }
    const sourceItems = quote.items.filter(it => it.name.trim());
    const baseTotal = sourceItems.reduce((sum, it) => sum + Math.max(0, it.price * it.qty - (it.discount || 0)), 0);
    const overallDiscount = Math.min(Math.max(0, quote.discount || 0), baseTotal);
    const afterOverall = Math.max(0, baseTotal - overallDiscount);
    const tax = Math.max(0, quote.tax || 0);
    const effectiveTaxBase = afterOverall > 0 ? afterOverall : 1;
    const posTaxPct = Math.max(0, Number(state.settings.taxDefault || 0));
    const posTaxFactor = 1 + (posTaxPct / 100);
    let allocatedDiscount = 0;
    let allocatedTax = 0;
    const lines = sourceItems.map((it, index) => {
      const lineBase = Math.max(0, it.price * it.qty - (it.discount || 0));
      const discountShare = index === sourceItems.length - 1
        ? Math.max(0, overallDiscount - allocatedDiscount)
        : Math.min(lineBase, Math.round(overallDiscount * (lineBase / Math.max(baseTotal, 1)) * 100) / 100);
      allocatedDiscount += discountShare;
      const net = Math.max(0, lineBase - discountShare);
      const taxShare = index === sourceItems.length - 1
        ? Math.max(0, tax - allocatedTax)
        : Math.round(tax * (net / effectiveTaxBase) * 100) / 100;
      allocatedTax += taxShare;
      const finalAmount = Math.max(0, net + taxShare);
      const qty = Math.max(1, Number(it.qty) || 1);
      // POS applies the shop's default tax after importing a quotation. Convert the final
      // quote amount back to a pre-tax unit price so the POS total stays identical.
      const price = Math.round((finalAmount / qty / posTaxFactor) * 10000) / 10000;
      const product = state.products.find(p => p.name.toLowerCase() === it.name.toLowerCase() || p.id === it.productId);
      return { productId: product?.id || '', name: it.name, qty, price, discount: 0 };
    });
    try {
      sessionStorage.setItem('nexfix_quote_convert', JSON.stringify({
        quoteId: quote.id, quoteNo: quote.quoteNo, customerId: quote.customerId,
        customerName: quote.customerName, customerPhone: quote.customerPhone, lines,
      }));
    } catch { /* ignore */ }
    logAudit('OPEN_TO_POS', 'Quotation', `${quote.quoteNo} → POS`);
    window.location.hash = '#/pos';
  };

  const printQuote = async (quote: Quotation, omitLogo = false): Promise<void> => {
    setMsg('');
    setLogoFallbackNotice(omitLogo ? 'Logo warning: the saved shop logo is invalid or could not display. Administrator approved printing this quotation without the logo.' : '');
    const s = state.settings;
    const title = s.invoiceTitle || 'QUOTATION';
    const subtitle = s.invoiceSubtitle || s.tagline || '';
    const terms = (s.invoiceTerms || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    const money = (n: number) => fmtRs(n);
    const rowsHtml = quote.items.map((it, i) => {
      const lineDiscount = Math.max(0, it.discount || 0);
      const lineTotal = Math.max(0, it.price * it.qty - lineDiscount);
      return `<tr><td>${i + 1}</td><td>${esc(it.name)}</td><td class="num">${it.qty}</td><td class="num">${money(it.price)}</td><td class="num">${lineDiscount ? money(lineDiscount) : '—'}</td><td class="num">${money(lineTotal)}</td></tr>`;
    }).join('');
    const configuredLogo = typeof s.receiptLogoDataUrl === 'string' ? s.receiptLogoDataUrl.trim() : '';
    if (configuredLogo && !isValidReceiptLogoDataUrl(configuredLogo) && !omitLogo) {
      setMsg('The saved shop logo is invalid. An administrator can approve printing this quotation without the logo.');
      if (user?.role !== 'admin') return;
      const approved = await confirmSensitiveAdmin('Print quotation without shop logo after logo error');
      if (!approved) return;
      return printQuote(quote, true);
    }
    const logoHtml = configuredLogo && !omitLogo && isValidReceiptLogoDataUrl(configuredLogo)
      ? `<img class="shop-logo" src="${configuredLogo}" alt="${esc(s.shopName || 'Shop')} logo">`
      : '';
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(quote.quoteNo)} - ${esc(title)}</title>
<style>
@page{size:A4 portrait;margin:12mm}
*{box-sizing:border-box}
:root{color-scheme:light;--ink:#17324d;--muted:#64748b;--brand:#0b5fa5;--accent:#0f9f9a;--line:#d8e3ee;--soft:#eef5fb}
html,body{margin:0;padding:0;background:#fff;color:var(--ink);font-family:Arial,Helvetica,sans-serif;font-size:11px;line-height:1.45;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.page{width:100%;margin:0 auto}
.head{display:flex;align-items:center;justify-content:space-between;gap:16px;border-bottom:3px solid var(--brand);padding:0 0 14px;margin-bottom:16px}
.brand-block{display:flex;align-items:center;gap:13px;min-width:0}
.shop-logo{display:block;width:34mm;height:22mm;max-width:34mm;max-height:22mm;object-fit:contain;flex:0 0 auto;background:#fff;padding:1.5mm}
.brand h1{margin:0;color:var(--ink);font-size:21px;line-height:1.15;font-weight:800;overflow-wrap:anywhere}
.brand p{margin:4px 0 0;color:var(--muted);font-size:10px;overflow-wrap:anywhere}
.meta{text-align:right;min-width:125px}
.meta h2{margin:0 0 7px;color:var(--brand);font-size:19px;letter-spacing:.7px}
.meta div{margin:2px 0;color:var(--muted)}
.status{display:inline-block;margin-top:6px;padding:4px 9px;border-radius:999px;background:#e8f3fb;color:var(--brand);font-size:9px;font-weight:800;text-transform:uppercase;letter-spacing:.5px}
.customer{margin:14px 0 18px;display:grid;grid-template-columns:1fr 1fr;gap:10px}
.box{border:1px solid var(--line);border-radius:7px;padding:10px 12px;background:#f8fbfe;min-width:0}
.box-title{display:block;margin-bottom:5px;color:var(--brand);font-size:9px;font-weight:800;letter-spacing:.8px;text-transform:uppercase}
table{width:100%;border-collapse:collapse;table-layout:fixed}
thead{display:table-header-group}
th{background:#e7f1fa;color:#164b75;text-align:left;font-size:9px;font-weight:800;letter-spacing:.35px;text-transform:uppercase}
th,td{padding:8px 7px;border-bottom:1px solid var(--line);overflow-wrap:anywhere}
tbody tr{break-inside:avoid;page-break-inside:avoid}
tbody tr:nth-child(even){background:#f8fbfe}
.num{text-align:right;white-space:nowrap}
.totals{margin:16px 0 0 auto;width:280px;max-width:100%;break-inside:avoid;page-break-inside:avoid}
.totals div{display:flex;justify-content:space-between;gap:12px;padding:5px 8px;border-bottom:1px solid var(--line)}
.totals .grand{margin-top:5px;padding:10px 9px;border:0;border-radius:6px;background:#e8f3fb;color:var(--brand);font-size:15px;font-weight:800}
.terms{margin-top:20px;padding:11px 12px;border:1px solid var(--line);border-left:3px solid var(--accent);border-radius:5px;background:#fbfdff;break-inside:avoid;page-break-inside:avoid}
.terms h3{margin:0 0 6px;color:var(--brand);font-size:10px;text-transform:uppercase;letter-spacing:.6px}
.terms p{margin:4px 0;white-space:pre-line}
.terms li{margin:4px 0}
.foot{margin-top:24px;padding-top:10px;border-top:1px solid var(--line);text-align:center;color:var(--muted);white-space:pre-line;font-size:9px}
@media print{html,body{background:#fff}thead{display:table-header-group}tr,.box,.terms,.totals{break-inside:avoid;page-break-inside:avoid}}
</style>
</head>
<body>
<div class="page">
  <header class="head">
    <div class="brand-block">
      ${logoHtml}
      <div class="brand">
        <h1>${esc(s.shopName || 'Nexfix POS')}</h1>
        ${subtitle ? `<p>${esc(subtitle)}</p>` : ''}
        ${s.address ? `<p>${esc(s.address)}</p>` : ''}
        ${s.phone || s.email ? `<p>${s.phone ? `Tel: ${esc(s.phone)}` : ''}${s.phone && s.email ? ' · ' : ''}${s.email ? esc(s.email) : ''}</p>` : ''}
        ${s.taxRegistrationNo ? `<p>Tax Reg. No: ${esc(s.taxRegistrationNo)}</p>` : ''}
      </div>
    </div>
    <div class="meta">
      <h2>${esc(title)}</h2>
      <div><b>No:</b> ${esc(quote.quoteNo)}</div>
      <div><b>Date:</b> ${esc(fmtDate(quote.createdAt))}</div>
      ${quote.validUntil ? `<div><b>Valid until:</b> ${esc(fmtDate(quote.validUntil))}</div>` : ''}
      <span class="status">${esc(quote.status)}</span>
    </div>
  </header>
  <section class="customer">
    <div class="box"><span class="box-title">Quotation prepared for</span><b>${esc(quote.customerName)}</b>${quote.customerPhone ? `<div>${esc(quote.customerPhone)}</div>` : ''}</div>
    <div class="box"><span class="box-title">Quotation reference</span><b>${esc(quote.quoteNo)}</b><div>Prepared by: ${esc(quote.by || 'Staff')}</div></div>
  </section>
  <table>
    <thead><tr><th style="width:6%">#</th><th style="width:37%">Description</th><th class="num" style="width:9%">Qty</th><th class="num" style="width:16%">Unit price</th><th class="num" style="width:15%">Discount</th><th class="num" style="width:17%">Amount</th></tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table>
  <section class="totals">
    <div><span>Subtotal</span><b>${money(quote.subtotal)}</b></div>
    ${quote.discount ? `<div><span>Overall discount</span><b>- ${money(quote.discount)}</b></div>` : ''}
    ${s.invoiceShowTax !== false ? `<div><span>${esc(s.invoiceTaxLabel || 'Tax')}</span><b>${money(quote.tax)}</b></div>` : ''}
    <div class="grand"><span>GRAND TOTAL</span><span>${money(quote.total)}</span></div>
  </section>
  ${quote.notes ? `<section class="terms"><h3>Notes / Terms for customer</h3><p>${esc(quote.notes)}</p></section>` : ''}
  ${terms.length ? `<section class="terms"><h3>Terms &amp; Conditions</h3><ul>${terms.map(x => `<li>${esc(x)}</li>`).join('')}</ul></section>` : ''}
  <footer class="foot">${esc(s.invoiceFooter || s.receiptFooter || 'Thank you!')}</footer>
</div>
</body>
</html>`;
    setPreviewReady(false);
    setPreviewError('');
    setPreview({ quote, html });
  };

  const printQuoteWithoutLogo = async () => {
    if (!preview) return;
    const approved = await confirmSensitiveAdmin('Print quotation without shop logo after logo display error');
    if (!approved) return;
    const quote = preview.quote;
    setPreview(null);
    setPreviewReady(false);
    setPreviewError('');
    await printQuote(quote, true);
  };

  return <div className="space-y-4">
    <PageHeading chip="Sales" title="Quotations" sub="Create, customize, edit, print and convert customer quotations" actions={<button type="button" onClick={openNew} className="btn btn-primary"><Plus size={16} /> New Quote</button>} />
    <SearchInput value={q} onChange={setQ} placeholder="Search quote no, customer…" />
    {msg && <div className="text-sm text-rose-600">{msg}</div>}
    {rows.length === 0 ? <EmptyState icon={<FileText size={28} />} title="No quotations yet" sub="Create an estimate before converting it to a sale." /> : <div className="card overflow-hidden"><table className="w-full text-sm"><thead className="bg-raised/60 text-left text-[11px] uppercase tracking-wider text-sub"><tr><th className="px-4 py-3">Quote #</th><th className="px-4 py-3">Customer</th><th className="px-4 py-3">Total</th><th className="px-4 py-3">Status</th><th className="px-4 py-3">Date</th><th className="px-4 py-3" /></tr></thead><tbody>{rows.map(r => <tr key={r.id} className="border-t border-line hover:bg-raised/40 cursor-pointer" onClick={() => { setEditing({ ...r, items: r.items.map(it => ({ ...it })) }); setIsNew(false); setMsg(''); }}><td className="px-4 py-3 font-semibold text-ink">{r.quoteNo}</td><td className="px-4 py-3">{r.customerName}</td><td className="px-4 py-3 num font-medium">{fmtRs(r.total)}</td><td className="px-4 py-3"><Badge tone={STATUS_TONE[r.status]}>{r.status}</Badge></td><td className="px-4 py-3 text-sub">{fmtDate(r.createdAt)}</td><td className="px-4 py-3 text-right" onClick={e => e.stopPropagation()}>
  <button type="button" className="btn btn-soft !py-1.5 !px-3 text-xs" onClick={() => printQuote(r)}><Eye size={14} /> View / Print</button>
  <button type="button" className="btn btn-soft !py-1.5 !px-3 text-xs ml-2" onClick={() => { const copy = { ...r, id: uid(), quoteNo: "QT-TEMP", status: "draft" as const, createdAt: new Date().toISOString(), convertedSaleId: undefined, items: r.items.map(it => ({ ...it })) }; setEditing(copy); setIsNew(true); setMsg(""); }}><Copy size={14} /> Duplicate</button>
  {r.status !== 'converted' && r.status !== 'rejected' && <button type="button" className="btn btn-soft !py-1.5 !px-3 text-xs ml-2" onClick={() => convertToSale(r)}><ShoppingCart size={14} /> To Sale</button>}
</td></tr>)}</tbody></table></div>}
    <Modal open={!!editing} onClose={() => { setEditing(null); setMsg(''); }} title={isNew ? 'New Quotation' : editing?.quoteNo || 'Edit Quotation'} sub="Create a clear customer-ready quotation" xl>
      {editing && <div className="space-y-6">
        <section className="rounded-2xl border border-line bg-raised/20 p-4 sm:p-5">
          <div className="mb-4"><p className="text-[11px] font-extrabold uppercase tracking-[0.16em] text-sub">Customer</p><p className="text-xs text-faint mt-1">Enter the customer details and quotation validity.</p></div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Customer name *"><input className="input" value={editing.customerName} onChange={e => setEditing({ ...editing, customerName: e.target.value })} placeholder="Customer name" /></Field>
            <Field label="Phone"><input className="input" value={editing.customerPhone || ''} onChange={e => setEditing({ ...editing, customerPhone: e.target.value })} placeholder="Phone number" /></Field>
            <Field label="Valid until"><input type="date" className="input" value={editing.validUntil ? editing.validUntil.slice(0, 10) : ''} onChange={e => setEditing({ ...editing, validUntil: e.target.value ? new Date(e.target.value + "T23:59:59").toISOString() : undefined })} /></Field>
            <Field label="Status"><select className="input" value={editing.status} onChange={e => setEditing({ ...editing, status: e.target.value as QuoteStatus })}><option value="draft">Draft</option><option value="sent">Sent</option><option value="accepted">Accepted</option><option value="rejected">Rejected</option><option value="expired">Expired</option></select></Field>
          </div>
        </section>

        <section className="rounded-2xl border border-line overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 bg-raised/30 px-4 py-3 border-b border-line">
            <div><p className="text-[11px] font-extrabold uppercase tracking-[0.16em] text-sub">Line items</p><p className="text-xs text-faint mt-1">Add products from inventory or enter a free-text item.</p></div>
            <button type="button" className="btn btn-soft !py-2" onClick={() => setEditing({ ...editing, items: [...editing.items, { name: '', qty: 1, price: 0 }] })}><Plus size={15} /> Add line</button>
          </div>
          <div className="hidden lg:grid grid-cols-[minmax(190px,1fr)_72px_120px_120px_130px_42px] gap-2 px-4 py-2 bg-raised/20 text-[10px] font-bold uppercase tracking-wider text-sub">
            <span>Item / Description</span><span>Qty</span><span>Unit price</span><span>Line discount</span><span>Line total</span><span />
          </div>
          <div className="divide-y divide-line">
            {editing.items.map((it, idx) => {
              const lineTotal = Math.max(0, it.price * it.qty - (it.discount || 0));
              return <div key={idx} className="grid grid-cols-1 gap-2 p-4 lg:grid-cols-[minmax(190px,1fr)_72px_120px_120px_130px_42px] lg:items-end">
                <Field label="Item / Description"><ProductCombobox value={it.name} products={state.products.filter(p => p.active)} onFreeText={(text) => updateItem(idx, { productId: undefined, name: text })} onSelect={p => updateItem(idx, { productId: p.id, name: p.name, price: Number(p.price) || 0, qty: 1 })} /></Field>
                <Field label="Qty"><input type="number" min="0" className="input num" value={it.qty} onChange={e => updateItem(idx, { qty: Number(e.target.value) || 0 })} /></Field>
                <Field label="Unit price"><input type="number" min="0" step="0.01" className="input num" value={it.price} onChange={e => updateItem(idx, { price: Number(e.target.value) || 0 })} /></Field>
                <Field label="Line discount"><input type="number" min="0" step="0.01" className="input num" value={it.discount || ''} onChange={e => updateItem(idx, { discount: Number(e.target.value) || 0 })} /></Field>
                <Field label="Line total"><div className="input bg-raised/40 font-semibold num">{fmtRs(lineTotal)}</div></Field>
                <button type="button" className="icon-btn text-rose-500 justify-self-end mb-1" onClick={() => { const items = editing.items.filter((_, i) => i !== idx); const { subtotal, total } = recalc(items, editing.discount, editing.tax); setEditing({ ...editing, items, subtotal, total }); }} aria-label="Delete line"><Trash2 size={15} /></button>
              </div>;
            })}
            {editing.items.length === 0 && <div className="p-8 text-center text-sm text-faint">No line items yet. Click “Add line” to begin.</div>}
          </div>
        </section>

        <div className="space-y-6">
          <Field label="Notes / Terms for customer"><textarea className="input min-h-[150px] w-full resize-y" value={editing.notes || ''} onChange={e => setEditing({ ...editing, notes: e.target.value })} placeholder="Payment terms, warranty notes, delivery details, or other information for the customer." /></Field>
          <div className="flex justify-end"><section className="w-full lg:w-[330px] rounded-2xl border border-line bg-raised/20 p-4 sm:p-5">
            <p className="text-[11px] font-extrabold uppercase tracking-[0.16em] text-sub mb-4">Totals</p>
            <div className="space-y-2 text-sm">
              <div className="flex justify-between gap-4"><span className="text-sub">Subtotal</span><span className="font-medium text-ink">{fmtRs(editing.subtotal)}</span></div>
              <div className="flex justify-between gap-4"><span className="text-sub">Overall discount</span><span className="font-medium text-ink">- {fmtRs(editing.discount)}</span></div>
              <div className="flex justify-between gap-4"><span className="text-sub">Tax</span><span className="font-medium text-ink">{fmtRs(editing.tax)}</span></div>
              <div className="border-t border-line pt-3 mt-3 flex justify-between gap-4"><span className="font-bold text-ink">Grand total</span><span className="text-xl font-extrabold text-ink">{fmtRs(editing.total)}</span></div>
            </div>
            <div className="mt-4 space-y-3">
              <Field label="Overall discount"><input type="number" min="0" step="0.01" className="input num" value={editing.discount || ''} onChange={e => { const discount = Number(e.target.value) || 0; const { subtotal, total } = recalc(editing.items, discount, editing.tax); setEditing({ ...editing, discount, subtotal, total }); }} /></Field>
              <Field label="Tax"><input type="number" min="0" step="0.01" className="input num" value={editing.tax || ''} onChange={e => { const tax = Number(e.target.value) || 0; const { subtotal, total } = recalc(editing.items, editing.discount, tax); setEditing({ ...editing, tax, subtotal, total }); }} /></Field>
            </div>
          </section></div>
        </div>

        {msg && <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-medium text-rose-700">{msg}</div>}
        {(!editing.customerName.trim() || !editing.items.some(it => it.name.trim() && it.qty > 0)) && <p className="text-xs text-faint sm:mr-auto">Enter customer name and item descriptions</p>}
        <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 border-t border-line pt-4">
          <button type="button" className="btn btn-soft" onClick={() => setEditing(null)}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={save} disabled={!editing.customerName.trim() || !editing.items.some(it => it.name.trim() && it.qty > 0)}><FileText size={15} /> Save Quotation</button>
        </div>
      </div>}
    </Modal>
    <Modal open={!!preview} onClose={() => { setPreview(null); setPreviewReady(false); setPreviewError(''); setLogoFallbackNotice(''); }} title={preview ? "Quotation " + preview.quote.quoteNo : "Print preview"} sub="Preview the A4 quotation before printing or saving as PDF" wide>
      {preview && <div className="space-y-3">
        {logoFallbackNotice && <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{logoFallbackNotice}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn btn-primary" onClick={() => previewFrame.current?.contentWindow?.print()} disabled={!previewReady || !!previewError}><Printer size={15} /> Print</button>
          <button type="button" className="btn btn-soft" onClick={() => previewFrame.current?.contentWindow?.print()} disabled={!previewReady || !!previewError}><Printer size={15} /> Save as PDF</button>
          <button type="button" className="btn btn-soft" onClick={() => { setPreview(null); setPreviewReady(false); setPreviewError(''); }}><X size={15} /> Close</button>
        </div>
        <div className="rounded-xl border border-line bg-slate-100 p-2"><iframe ref={previewFrame} title="Quotation print preview" srcDoc={preview.html} onLoad={() => {
          const doc = previewFrame.current?.contentDocument;
          const images = Array.from(doc?.images || []);
          setPreviewError('');
          void Promise.all(images.map(image => image.decode())).then(() => setPreviewReady(true)).catch(() => {
            setPreviewReady(false);
            setPreviewError('The shop logo could not be displayed. Re-upload it in Settings, or ask an administrator to print without the logo.');
          });
        }} className="w-full h-[70vh] rounded-lg bg-white border border-line" /></div>
        {previewError && <div className="space-y-2"><p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{previewError}</p>{user?.role === 'admin' && <button type="button" className="btn btn-soft w-full" onClick={() => void printQuoteWithoutLogo()}>Print Without Logo (Admin approval)</button>}</div>}
        <p className="text-xs text-faint text-center">Choose “Save as PDF” in the print dialog. Enable “Background graphics” for the full colour design and turn off “Headers and footers” for a clean page.</p>
      </div>}
    </Modal>
  </div>;
}
