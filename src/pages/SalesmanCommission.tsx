import { useMemo, useState } from 'react';
import { Download, FileSpreadsheet, Users } from 'lucide-react';
import { usePOS } from '../lib/store';
import { Badge, EmptyState, PageHeading } from '../components/ui';
import { dkey, downloadFile, fmtRs, fmtDate, saleBusinessDateKey } from '../lib/utils';
import { paginateReportRows } from '../lib/reportPagination';
import { useReportLanguage, tReport } from '../lib/reportLanguage';
import { createReportWorkbookBlob } from '../lib/reportWorkbook';
import { downloadXlsx } from 'excel-bridge';
import PageBackButton from '../components/PageBackButton';

type SalesmanSale = { id:string; billNo:string; date:string; status:string; salesmanId?:string; cashierId?:string; subtotal:number; discount:number; items?:Array<{ discount?:number }>; total:number; amountPaid:number; profit?:number; payment:string };
const num = (n: unknown) => Number.isFinite(Number(n)) ? Number(n) : 0;
const discountForSale = (sale: SalesmanSale) => num(sale.discount) + (sale.items || []).reduce((sum, item) => sum + num(item.discount), 0);
const csv = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;

export default function SalesmanCommission() {
  const { state, user } = usePOS();
  const { language, setLanguage } = useReportLanguage();
  const [from, setFrom] = useState(dkey(new Date(Date.now()-29*86400000)));
  const [to, setTo] = useState(dkey(new Date()));
  const [salesman, setSalesman] = useState('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const staff = useMemo(() => state.users.filter(u => u.active).slice().sort((a,b)=>a.name.localeCompare(b.name)), [state.users]);
  const staffById = useMemo(() => new Map(staff.map(person => [person.id, person])), [staff]);
  const rows = useMemo(() => (state.sales as SalesmanSale[])
    // Fully exchanged original bills are returned items, not a commissionable sale.
    // Any replacement transaction is recorded as its own completed bill.
    .filter(s => s.status === 'completed')
    .filter(s => saleBusinessDateKey(s) >= from && saleBusinessDateKey(s) <= to)
    .filter(s => salesman === 'all' ? Boolean(s.salesmanId || s.cashierId) : (s.salesmanId || s.cashierId) === salesman)
    .sort((a,b)=>b.date.localeCompare(a.date)), [state.sales, from, to, salesman]);
  const pageData = useMemo(() => paginateReportRows(rows, page, pageSize), [rows, page, pageSize]);
  const total = useMemo(() => rows.reduce((a,s)=>({
    bills:a.bills+1, gross:a.gross+num(s.subtotal), discounts:a.discounts+discountForSale(s),
    net:a.net+num(s.total), profit:a.profit+num(s.profit),
    credit:a.credit+Math.max(0,num(s.total)-num(s.amountPaid)), collected:a.collected+Math.min(Math.max(0,num(s.total)),num(s.amountPaid)),
  }), {bills:0,gross:0,discounts:0,net:0,profit:0,credit:0,collected:0}), [rows]);
  const selectedUser = staffById.get(salesman);
  const commissionPct = num(selectedUser?.commissionPct);
  const commission = useMemo(() => rows.reduce((sum,s)=>sum+num(s.total)*num(staffById.get(s.salesmanId || s.cashierId || '')?.commissionPct)/100,0), [rows, staffById]);
  const exportCsv = () => {
    const data = [
      ['Bill no','Date','Salesman','Gross','Discount','Net','Profit','Credit due','Collected','Commission %','Commission'].map(label=>tReport(label,language)),
      ...rows.map(s=>[s.billNo,fmtDate(s.date),staffById.get(s.salesmanId || s.cashierId || '')?.name||'Unassigned',num(s.subtotal),discountForSale(s),num(s.total),num(s.profit),Math.max(0,num(s.total)-num(s.amountPaid)),Math.min(Math.max(0,num(s.total)),num(s.amountPaid)),num(staffById.get(s.salesmanId || s.cashierId || '')?.commissionPct),num(s.total)*num(staffById.get(s.salesmanId || s.cashierId || '')?.commissionPct)/100])
    ];
    downloadFile(`nexfix-salesman-commission-${from}-to-${to}.csv`,data.map(row=>row.map(csv).join(',')).join('\n'),'text/csv;charset=utf-8');
  };
  const exportExcel = () => {
    const headers = ['Bill No','Date','Salesman','Gross','Discount','Net','Profit','Credit Due','Collected','Commission %','Commission']
      .map(label => tReport(label, language));
    const workbook = createReportWorkbookBlob([
      {
        name: tReport('Salesman Commission', language),
        headers,
        rows: rows.map(s => {
          const staffer = staffById.get(s.salesmanId || s.cashierId || '');
          const pct = num(staffer?.commissionPct);
          return [
            s.billNo, new Date(saleBusinessDateKey(s) + 'T00:00:00.000Z'), staffer?.name || 'Unassigned',
            num(s.subtotal), discountForSale(s), num(s.total), num(s.profit),
            Math.max(0, num(s.total) - num(s.amountPaid)),
            Math.min(Math.max(0, num(s.total)), num(s.amountPaid)),
            pct, num(s.total) * pct / 100,
          ];
        }),
        dateColumns: [1],
        moneyColumns: [3, 4, 5, 6, 7, 8, 10],
        numberColumns: [9],
      },
      {
        name: 'Summary',
        headers: ['Metric','Value','Unit'].map(label => tReport(label, language)),
        rows: [
          [tReport('From date', language), from, ''],
          [tReport('To date', language), to, ''],
          [tReport('Salesman', language), salesman === 'all' ? tReport('All assigned salesmen', language) : selectedUser?.name || 'Unknown', ''],
          [tReport('Bills', language), total.bills, 'Bills'],
          [tReport('Gross sales', language), total.gross, 'LKR'],
          [tReport('Discounts', language), total.discounts, 'LKR'],
          [tReport('Net sales', language), total.net, 'LKR'],
          [tReport('Profit (if recorded)', language), total.profit, 'LKR'],
          [tReport('Credit due created', language), total.credit, 'LKR'],
          [tReport('Paid at sale', language), total.collected, 'LKR'],
          [tReport('Estimated commission', language), commission, 'LKR'],
        ],
      },
    ]);
    downloadXlsx(workbook, `nexfix-salesman-commission-${from}-to-${to}.xlsx`);
  };
  return <div className="space-y-5">
    <PageHeading chip={tReport("Reports",language)} chipTone="blue" title={tReport("Salesman Performance & Commission",language)} sub={tReport("Read-only sales analytics grouped by the salesman recorded on each bill.",language)} actions={<div className="flex flex-wrap items-center gap-2"><PageBackButton /><div className="inline-flex rounded-lg border border-line p-1" aria-label="Report language"><button type="button" className={"px-2 py-1 text-xs rounded "+(language==="en"?"bg-violet-600 text-white":"text-sub")} onClick={()=>setLanguage("en")}>English</button><button type="button" className={"px-2 py-1 text-xs rounded "+(language==="si"?"bg-violet-600 text-white":"text-sub")} onClick={()=>setLanguage("si")}>සිංහල</button></div><button className="btn btn-primary" onClick={exportCsv} disabled={!rows.length}><Download size={15}/> {tReport("Export CSV",language)}</button><button className="btn btn-outline" onClick={exportExcel} disabled={!rows.length}><FileSpreadsheet size={15}/> {tReport("Export Excel",language)}</button></div>}/>
    {user?.role !== 'admin' && <div className="rounded-xl border border-amber-400/40 bg-amber-400/10 p-3 text-sm">{tReport('Report access follows the existing Reports permission. Commission rates are read from user settings and are not payroll calculations.',language)}</div>}
    <div className="card p-4 grid grid-cols-1 sm:grid-cols-3 gap-3">
      <label className="text-sm font-semibold">{tReport('From date',language)}<input type="date" className="input mt-1" value={from} max={to} onChange={e=>{setFrom(e.target.value);setPage(1);}}/></label>
      <label className="text-sm font-semibold">{tReport('To date',language)}<input type="date" className="input mt-1" value={to} min={from} onChange={e=>{setTo(e.target.value);setPage(1);}}/></label>
      <label className="text-sm font-semibold">{tReport('Salesman',language)}<select className="input mt-1" value={salesman} onChange={e=>{setSalesman(e.target.value);setPage(1);}}><option value="all">{tReport("All assigned salesmen",language)}</option>{staff.map(s=><option key={s.id} value={s.id}>{s.name} ({s.role})</option>)}</select></label>
    </div>
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
      {[[tReport('Bills',language),String(total.bills)],[tReport('Gross sales',language),fmtRs(total.gross)],[tReport('Discounts',language),fmtRs(total.discounts)],[tReport('Net sales',language),fmtRs(total.net)],[tReport('Profit (if recorded)',language),fmtRs(total.profit)],[tReport('Credit due created',language),fmtRs(total.credit)],[tReport('Paid at sale',language),fmtRs(total.collected)],[tReport('Estimated commission',language),fmtRs(commission)]].map(([label,value])=><div className="card p-4" key={label}><div className="text-xs text-sub">{label}</div><div className="text-xl font-extrabold num mt-1">{value}</div></div>)}
    </div>
    <div className="card overflow-hidden">
      <div className="p-4 border-b border-line flex items-center justify-between gap-3"><div><h2 className="font-bold">{tReport("Sales bills",language)}</h2><p className="text-xs text-sub mt-1">{from} {tReport('to',language)} {to} · {rows.length} {tReport('bill(s)',language)}</p></div>{salesman!=='all' && <Badge tone="violet">{commissionPct}% {tReport("commission rate",language)}</Badge>}</div>
      {rows.length ? <div className="overflow-x-auto"><table className="table w-full"><thead><tr><th className="th">{tReport('Bill / Date',language)}</th><th className="th">{tReport('Salesman',language)}</th><th className="th text-right">{tReport('Gross',language)}</th><th className="th text-right">{tReport('Discount',language)}</th><th className="th text-right">{tReport('Net',language)}</th><th className="th text-right">{tReport('Profit',language)}</th><th className="th text-right">{tReport('Credit due',language)}</th><th className="th text-right">{tReport('Paid',language)}</th><th className="th text-right">{tReport('Commission',language)}</th></tr></thead><tbody>{pageData.rows.map(s=>{const staffer=staffById.get(s.salesmanId || s.cashierId || '');const pct=num(staffer?.commissionPct);return <tr key={s.id}><td className="td"><div className="font-semibold">{s.billNo}</div><div className="text-xs text-sub">{fmtDate(s.date)}</div></td><td className="td">{staffer?.name||<span className="text-faint">Unassigned</span>}</td><td className="td text-right num">{fmtRs(num(s.subtotal))}</td><td className="td text-right num">{fmtRs(discountForSale(s))}</td><td className="td text-right font-semibold num">{fmtRs(num(s.total))}</td><td className="td text-right num">{fmtRs(num(s.profit))}</td><td className="td text-right num">{fmtRs(Math.max(0,num(s.total)-num(s.amountPaid)))}</td><td className="td text-right num">{fmtRs(Math.min(Math.max(0,num(s.total)),num(s.amountPaid)))}</td><td className="td text-right num">{pct?fmtRs(num(s.total)*pct/100):'—'}</td></tr>})}</tbody></table></div> : <div className="p-6"><EmptyState icon={<Users size={25}/>} title={tReport("No salesman bills in this range",language)} sub={tReport("Check the date range or select another salesman. Older bills use their saved staff attribution as a fallback.",language)}/></div>}
      {rows.length > 0 && <div className="border-t border-line p-3 flex flex-wrap justify-between items-center gap-3 no-print">
        <div className="flex flex-wrap items-center gap-3 text-xs text-sub">
          <span>{tReport('Showing',language)} {pageData.startIndex+1}–{pageData.endIndex} {tReport('of',language)} {rows.length} {tReport('bill(s)',language)}</span>
          <label className="flex items-center gap-2">Rows per page
            <select className="input py-1 text-xs" value={pageSize} onChange={event=>{setPageSize(Number(event.target.value));setPage(1);}}>
              {[25,50,100,250].map(size=><option key={size} value={size}>{size}</option>)}
            </select>
          </label>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" className="btn btn-outline text-xs" onClick={()=>setPage(1)} disabled={pageData.page<=1}>{tReport('First',language)}</button>
          <button type="button" className="btn btn-outline text-xs" onClick={()=>setPage(current=>Math.max(1,current-1))} disabled={pageData.page<=1}>{tReport('Previous',language)}</button>
          <span className="text-xs text-sub">{tReport('Page',language)} {pageData.page} {tReport('of',language)} {pageData.pageCount}</span>
          <button type="button" className="btn btn-outline text-xs" onClick={()=>setPage(current=>Math.min(pageData.pageCount,current+1))} disabled={pageData.page>=pageData.pageCount}>{tReport('Next',language)}</button>
          <button type="button" className="btn btn-outline text-xs" onClick={()=>setPage(pageData.pageCount)} disabled={pageData.page>=pageData.pageCount}>{tReport('Last',language)}</button>
        </div>
      </div>}
      
    </div>
    <p className="text-xs text-sub">{tReport("Commission is an estimate calculated as bill net total × the selected user’s commission percentage. A 0% or missing rate shows no per-bill commission. This report does not change sales or staff settings.",language)}</p>
  </div>;
}
