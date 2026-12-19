import { getCloudRecordSyncIssue, getCloudRecordSyncStatus, useCloudRecordSyncSnapshot } from '../lib/cloudRecordSync';
import { useMemo, useState } from 'react';
import { ClipboardList, Download, PackageCheck, Clock4 } from 'lucide-react';
import ReportPrintButton from '../components/ReportPrintButton';
import PageBackButton from '../components/PageBackButton';
import { usePOS } from '../lib/store';
import { Badge, EmptyState, PageHeading, SearchInput } from '../components/ui';
import { DEFAULT_BUSINESS_TIMEZONE, dkey, downloadFile, fmtDate, fmtRs, inRange, periodRange, shiftBusinessDateKey, type PeriodKey } from '../lib/utils';
import { buildSupplierPurchasingSummary } from '../lib/supplierPurchasingReport';
import { getEffectiveSystemStartDate } from '../lib/systemStart';
import { buildPurchaseCostHistoryRows, buildSupplierReturnReportRows, getPurchaseReportDate } from '../lib/grnReports';
import { toCsv } from '../lib/csvExport';

const PERIODS: Array<{ key: PeriodKey; label: string }> = [
  { key: 'today', label: 'Today' },
  { key: 'week', label: 'This Week' },
  { key: 'month', label: 'This Month' },
  { key: 'year', label: 'This Year' },
  { key: 'all', label: 'All Time' },
];

export default function GRNReport() {
  const { state, user } = usePOS();
  const cloudSync = useCloudRecordSyncSnapshot();
  const businessTimezone = state.settings.businessTimezone || DEFAULT_BUSINESS_TIMEZONE;
  const rangeDayKey = (value: Date) => value.toISOString().slice(0, 10);
  const [period, setPeriod] = useState<PeriodKey>('month');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<'all' | 'pending' | 'received'>('all');
  const [custom, setCustom] = useState(() => {
    const today = dkey(new Date(), businessTimezone);
    return { from: shiftBusinessDateKey(today, -29), to: today };
  });
  const [from, to] = useMemo(() => periodRange(period, custom, getEffectiveSystemStartDate(state, state.settings.systemStartDate, undefined, businessTimezone), businessTimezone), [period, custom, state, businessTimezone]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return [...state.purchases]
      .filter(p => inRange(getPurchaseReportDate(p), [from, to], businessTimezone))
      .filter(p => status === 'all' || p.status === status)
      .filter(p => !q || p.poNo.toLowerCase().includes(q) || p.supplierName.toLowerCase().includes(q) || (p.supplierInvoiceNo || '').toLowerCase().includes(q))
      .sort((a, b) => +new Date(getPurchaseReportDate(b)) - +new Date(getPurchaseReportDate(a)));
  }, [from, search, state.purchases, status, to, businessTimezone]);

  const received = rows.filter(p => p.status === 'received');
  const pending = rows.filter(p => p.status === 'pending');
  const supplierSummary = useMemo(() => user?.role === 'admin'
    ? buildSupplierPurchasingSummary(
      state.purchases.filter(p => inRange(getPurchaseReportDate(p), [from, to], businessTimezone)),
      (state.purchaseReturns || []).filter(r => inRange(r.date, [from, to], businessTimezone)),
      (state.supplierPayments || []).filter(p => inRange(p.date, [from, to], businessTimezone)),
      state.suppliers,
    )
    : [], [from, state.purchaseReturns, state.purchases, state.supplierPayments, state.suppliers, to, user?.role, businessTimezone]);

  const costRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return buildPurchaseCostHistoryRows(state.purchases, state.purchaseReturns || [])
      .filter(row => inRange(row.date, [from, to], businessTimezone))
      .filter(row => !q || [row.productName, row.productId, row.poNo, row.supplierName, row.supplierInvoiceNo].some(value => value.toLowerCase().includes(q)))
      .sort((a, b) => +new Date(b.date) - +new Date(a.date));
  }, [from, search, state.purchaseReturns, state.purchases, to, businessTimezone]);

  const returnRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return buildSupplierReturnReportRows(state.purchaseReturns || [])
      .filter(row => inRange(row.date, [from, to], businessTimezone))
      .filter(row => !q || [row.dnNo, row.poNo, row.supplierName, row.productName, row.productId, row.reason, row.by].some(value => value.toLowerCase().includes(q)))
      .sort((a, b) => +new Date(b.date) - +new Date(a.date));
  }, [from, search, state.purchaseReturns, to, businessTimezone]);

  const purchaseQty = costRows.reduce((sum, row) => sum + row.purchaseQty, 0);
  const returnedQty = costRows.reduce((sum, row) => sum + row.returnedQty, 0);
  const netQty = costRows.reduce((sum, row) => sum + row.netQty, 0);
  const netCostValue = costRows.reduce((sum, row) => sum + row.netValue, 0);
  const debitNotes = new Set(returnRows.map(row => row.returnId)).size;
  const debitValue = returnRows.reduce((sum, row) => sum + row.total, 0);
  const debitQty = returnRows.reduce((sum, row) => sum + row.qty, 0);
  const receivedValue = received.reduce((sum, p) => sum + Math.max(0, p.total), 0);
  const pendingValue = pending.reduce((sum, p) => sum + Math.max(0, p.total), 0);

  const exportSupplierSummaryCsv = () => {
    const lines = [
      ['Supplier', 'PO count', 'Received count', 'Pending count', 'Return count', 'Payment count', 'Received value', 'Pending value', 'Returns', 'Payments', 'Net payable movement (period only)'],
      ...supplierSummary.map(row => [
        row.supplierName, row.purchaseCount, row.receivedCount, row.pendingCount,
        row.returnCount, row.paymentCount, row.receivedValue.toFixed(2),
        row.pendingValue.toFixed(2), row.returnValue.toFixed(2),
        row.paymentValue.toFixed(2), row.netPayableMovement.toFixed(2),
      ]),
    ];
    downloadFile(`Supplier-Purchasing-Summary-${rangeDayKey(from)}-to-${rangeDayKey(to)}.csv`, toCsv(lines), 'text/csv;charset=utf-8');
  };

  const exportPurchaseCostCsv = () => {
    const lines = [
      ['Date', 'GRN No', 'Supplier', 'Supplier Invoice', 'Product', 'Product ID', 'Purchased Qty', 'Returned Qty', 'Net Qty', 'Unit Cost', 'Purchase Value', 'Return Value', 'Net Cost Value'],
      ...costRows.map(row => [row.date, row.poNo, row.supplierName, row.supplierInvoiceNo, row.productName, row.productId, row.purchaseQty, row.returnedQty, row.netQty, row.unitCost.toFixed(2), row.purchaseValue.toFixed(2), row.returnedValue.toFixed(2), row.netValue.toFixed(2)]),
    ];
    downloadFile(`Purchase-Cost-History-${dkey(from)}-to-${dkey(to)}.csv`, toCsv(lines), 'text/csv;charset=utf-8');
  };

  const exportSupplierReturnsCsv = () => {
    const lines = [
      ['Debit Note No', 'Date', 'Supplier', 'Source GRN', 'Product', 'Product ID', 'Qty', 'Unit Cost', 'Line Total', 'Reason', 'Created By'],
      ...returnRows.map(row => [row.dnNo, row.date, row.supplierName, row.poNo, row.productName, row.productId, row.qty, row.unitCost.toFixed(2), row.total.toFixed(2), row.reason, row.by]),
    ];
    downloadFile(`Supplier-Return-Detail-${dkey(from)}-to-${dkey(to)}.csv`, toCsv(lines), 'text/csv;charset=utf-8');
  };

  const exportCsv = () => {
    const lines = [
      ['GRN/PO No', 'Received / PO Date', 'Supplier', 'Supplier Invoice', 'Items', 'Total', 'Status'],
      ...rows.map(p => [p.poNo, getPurchaseReportDate(p), p.supplierName, p.supplierInvoiceNo || '', p.items.map(i => `${i.name} x${i.qty}`).join(' | '), p.total.toFixed(2), p.status]),
    ];
    downloadFile(`GRN-Report-${dkey(from)}-to-${dkey(to)}.csv`, toCsv(lines), 'text/csv;charset=utf-8');
  };

  return (
    <div className="report-print">
      <PageHeading chip="Procurement" chipTone="violet" title="GRN / Receiving Report" sub={`${rows.length} purchase/receiving records in the selected period`} actions={<div className="flex flex-wrap gap-2"><PageBackButton fallbackTo="/grn" />{user?.role === 'admin' && <ReportPrintButton />}<button className="btn btn-outline" onClick={exportCsv}><Download size={14} /> Export CSV</button></div>} />
      <div className="flex flex-wrap gap-2 mb-5 no-print">
        {PERIODS.map(p => <button key={p.key} className={`btn !text-xs ${period === p.key ? 'btn-primary' : 'btn-soft'}`} onClick={() => setPeriod(p.key)}>{p.label}</button>)}
        <button className={`btn !text-xs ${period === 'custom' ? 'btn-primary' : 'btn-soft'}`} onClick={() => setPeriod('custom')}>Custom</button>
        {period === 'custom' && <><input className="input !w-auto !py-1.5 text-xs" type="date" value={custom.from} onChange={e => setCustom(c => ({ ...c, from: e.target.value }))} /><input className="input !w-auto !py-1.5 text-xs" type="date" value={custom.to} onChange={e => setCustom(c => ({ ...c, to: e.target.value }))} /></>}
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-5">
        <div className="card p-4"><div className="text-[10px] font-bold uppercase tracking-wider text-faint">Received GRNs</div><div className="num text-xl font-extrabold text-emerald-600 mt-1">{received.length}</div><div className="text-xs text-sub mt-1">{fmtRs(receivedValue)}</div></div>
        <div className="card p-4"><div className="text-[10px] font-bold uppercase tracking-wider text-faint">Pending POs</div><div className="num text-xl font-extrabold text-amber-600 mt-1">{pending.length}</div><div className="text-xs text-sub mt-1">{fmtRs(pendingValue)}</div></div>
        <div className="card p-4"><div className="text-[10px] font-bold uppercase tracking-wider text-faint">Total records</div><div className="num text-xl font-extrabold text-ink mt-1">{rows.length}</div><div className="text-xs text-sub mt-1">{rows.reduce((n, p) => n + p.items.reduce((a, i) => a + i.qty, 0), 0)} units on lines</div></div>
      </div>
      {user?.role === 'admin' && <section className="card p-4 mb-5">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div>
            <h2 className="font-extrabold text-ink">Supplier Purchasing Summary</h2>
            <p className="text-xs text-sub">Local Admin view · shop-wide purchase records · selected date range</p>
          </div>
          <div className="flex items-center gap-2">
            <Badge tone="violet">{supplierSummary.length} suppliers</Badge>
            <button className="btn btn-outline !text-xs" onClick={exportSupplierSummaryCsv}><Download size={13} /> Export supplier CSV</button>
          </div>
        </div>
        {supplierSummary.length === 0 ? <p className="text-sm text-faint">No supplier activity in this period.</p> : <div className="overflow-x-auto">
          <table className="w-full min-w-[760px]"><thead><tr>
            <th className="th">Supplier</th><th className="th">POs</th><th className="th">Received</th>
            <th className="th">Pending</th><th className="th">Returns</th><th className="th">Payments</th><th className="th !text-right">Net payable movement</th>
          </tr></thead><tbody>{supplierSummary.map(row => <tr key={row.supplierId}>
            <td className="td font-semibold">{row.supplierName}</td>
            <td className="td num">{row.purchaseCount}</td>
            <td className="td num">{fmtRs(row.receivedValue)}</td>
            <td className="td num">{fmtRs(row.pendingValue)}</td>
            <td className="td num">{fmtRs(row.returnValue)}</td>
            <td className="td num">{fmtRs(row.paymentValue)}</td>
            <td className="td num font-bold text-right">{fmtRs(row.netPayableMovement)}</td>
          </tr>)}</tbody></table>
        </div>}
        <p className="text-[11px] text-faint mt-3">Net payable movement = received PO value − recorded purchase returns − recorded supplier payments in this date range. Pending POs are shown separately and excluded. This is period movement, not the opening/closing supplier balance. Purchase/return/payment records are not branch-attributed, so this shop-wide view is local-Admin-only.</p>
      </section>}
      {user?.role === 'admin' && <>
        <section className="card p-4 mb-5">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div><h2 className="font-extrabold text-ink">Purchase Cost History</h2><p className="text-xs text-sub">Processed GRN item costs, less recorded supplier returns · local Admin · shop-wide</p></div>
            <button className="btn btn-outline !text-xs no-print" onClick={exportPurchaseCostCsv}><Download size={13} /> Export cost CSV</button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-4">
            <div className="rounded-xl bg-raised p-3"><div className="text-xs text-sub">Received quantity</div><div className="num text-xl font-extrabold">{purchaseQty}</div></div>
            <div className="rounded-xl bg-raised p-3"><div className="text-xs text-sub">Returned quantity</div><div className="num text-xl font-extrabold text-rose-600">{returnedQty}</div></div>
            <div className="rounded-xl bg-raised p-3"><div className="text-xs text-sub">Net purchase cost</div><div className="num text-xl font-extrabold">{fmtRs(netCostValue)}</div><div className="text-[11px] text-sub">{netQty} units after recorded returns</div></div>
          </div>
          {costRows.length === 0 ? <p className="text-sm text-faint">No processed GRN item costs match the selected filters.</p> : <div className="overflow-x-auto"><table className="w-full min-w-[1050px]"><thead><tr>
            <th className="th">Received date</th><th className="th">Product</th><th className="th">GRN</th><th className="th">Supplier / Invoice</th><th className="th text-right">Received</th><th className="th text-right">Returned</th><th className="th text-right">Net Qty</th><th className="th text-right">Unit Cost</th><th className="th text-right">Net Cost</th>
          </tr></thead><tbody>{costRows.map(row => <tr key={row.id}>
            <td className="td text-xs text-sub">{fmtDate(row.date)}</td><td className="td font-semibold">{row.productName}<div className="text-[10px] text-sub">{row.productId}</div></td>
            <td className="td font-bold text-violet-500">{row.poNo}</td><td className="td text-xs text-sub">{row.supplierName}<div className="text-[10px]">{row.supplierInvoiceNo || 'No invoice ref'}</div></td>
            <td className="td num text-right">{row.purchaseQty}</td><td className="td num text-right text-rose-600">{row.returnedQty}</td><td className="td num text-right font-bold">{row.netQty}</td><td className="td num text-right">{fmtRs(row.unitCost)}</td><td className="td num text-right font-bold">{fmtRs(row.netValue)}</td>
          </tr>)}</tbody></table></div>}
          <p className="text-[11px] text-faint mt-3">Only processed GRNs are included. Return quantities are matched to their source GRN item index; pending purchase orders are excluded.</p>
        </section>
        <section className="card p-4 mb-5">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div><h2 className="font-extrabold text-ink">Supplier Return / Debit Note Detail</h2><p className="text-xs text-sub">One row per returned product line · source GRN and audit details</p></div>
            <button className="btn btn-outline !text-xs no-print" onClick={exportSupplierReturnsCsv}><Download size={13} /> Export returns CSV</button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-4">
            <div className="rounded-xl bg-raised p-3"><div className="text-xs text-sub">Debit notes</div><div className="num text-xl font-extrabold">{debitNotes}</div></div>
            <div className="rounded-xl bg-raised p-3"><div className="text-xs text-sub">Returned quantity</div><div className="num text-xl font-extrabold text-rose-600">{debitQty}</div></div>
            <div className="rounded-xl bg-raised p-3"><div className="text-xs text-sub">Debit value</div><div className="num text-xl font-extrabold text-rose-600">{fmtRs(debitValue)}</div></div>
          </div>
          {returnRows.length === 0 ? <p className="text-sm text-faint">No supplier debit-note lines match the selected filters.</p> : <div className="overflow-x-auto"><table className="w-full min-w-[1050px]"><thead><tr>
            <th className="th">Debit Note</th><th className="th">Date</th><th className="th">Supplier</th><th className="th">Source GRN</th><th className="th">Product</th><th className="th text-right">Qty</th><th className="th text-right">Unit Cost</th><th className="th text-right">Line Total</th><th className="th">Reason / By</th>
          </tr></thead><tbody>{returnRows.map(row => <tr key={row.id}>
            <td className="td font-bold text-rose-600">{row.dnNo}</td><td className="td text-xs text-sub">{fmtDate(row.date)}</td><td className="td font-semibold">{row.supplierName}</td><td className="td font-bold text-violet-500">{row.poNo}</td>
            <td className="td text-xs text-sub">{row.productName}<div className="text-[10px]">{row.productId}</div></td><td className="td num text-right">{row.qty}</td><td className="td num text-right">{fmtRs(row.unitCost)}</td><td className="td num text-right font-bold">{fmtRs(row.total)}</td><td className="td text-xs text-sub">{row.reason}<div className="text-[10px]">By: {row.by}</div></td>
          </tr>)}</tbody></table></div>}
          <p className="text-[11px] text-faint mt-3">This is a read-only report. It does not create supplier returns or change stock.</p>
        </section>
      </>}
      <div className="card overflow-hidden">
        <div className="p-4 border-b border-line flex flex-wrap gap-3 items-center">
          <SearchInput value={search} onChange={setSearch} placeholder="Search GRN/PO, supplier or invoice..." className="max-w-md flex-1" />
          <div className="flex gap-1.5">{(['all', 'pending', 'received'] as const).map(s => <button key={s} className={`btn !text-xs ${status === s ? 'btn-primary' : 'btn-soft'}`} onClick={() => setStatus(s)}>{s === 'all' ? 'All' : s === 'received' ? 'Received' : 'Pending'}</button>)}</div>
        </div>
        {rows.length === 0 ? <EmptyState icon={<ClipboardList size={26} />} title="No receiving records" sub="No purchase/GRN records match the selected filters." /> : <div className="overflow-x-auto"><table className="w-full min-w-[900px]"><thead><tr><th className="th">GRN / PO</th><th className="th">Received / PO Date</th><th className="th">Supplier</th><th className="th">Invoice</th><th className="th">Items</th><th className="th">Status</th><th className="th">Cloud</th><th className="th !text-right">Total</th></tr></thead><tbody>{rows.map(p => <tr key={p.id} className="hover:bg-raised/40"><td className="td font-bold text-violet-500">{p.poNo}</td><td className="td text-xs text-sub">{fmtDate(getPurchaseReportDate(p))}</td><td className="td font-semibold">{p.supplierName}</td><td className="td text-xs text-sub">{p.supplierInvoiceNo || '—'}</td><td className="td text-xs text-sub">{p.items.map(i => `${i.name} ×${i.qty}`).join(', ')}</td><td className="td"><Badge tone={p.status === 'received' ? 'emerald' : 'amber'}>{p.status === 'received' ? <PackageCheck size={11} /> : <Clock4 size={11} />}{p.status.toUpperCase()}</Badge></td><td className="td">{p.status === 'received' ? (
          getCloudRecordSyncStatus(cloudSync, 'purchase', p.id) === 'synced' ? <Badge tone="emerald">CLOUD OK</Badge> :
          getCloudRecordSyncStatus(cloudSync, 'purchase', p.id) === 'retry' ? <span title={getCloudRecordSyncIssue(cloudSync, 'purchase', p.id) || 'Cloud sync needs retry.'}><Badge tone="rose">RETRY</Badge></span> :
          getCloudRecordSyncStatus(cloudSync, 'purchase', p.id) === 'pending' ? <Badge tone="amber">WAITING</Badge> :
          getCloudRecordSyncStatus(cloudSync, 'purchase', p.id) === 'checking' ? <Badge tone="slate">CHECKING</Badge> :
          <Badge tone="slate">UNVERIFIED</Badge>
        ) : <span className="text-faint">—</span>}</td><td className="td num font-bold text-right">{fmtRs(p.total)}</td></tr>)}</tbody></table></div>}
      </div>
    </div>
  );
}
