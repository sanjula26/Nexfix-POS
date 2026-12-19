import { useDeferredValue, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  BarChart3, CalendarDays, Download, Banknote, TrendingUp, Trophy,
  ReceiptText, Wallet, CreditCard, Banknote as Bank, Smartphone, Landmark, HandCoins,
  ArrowRight, ArrowDownRight, ArrowUpRight, Minus, GitCompareArrows, CalendarX2,
  PackageCheck, Boxes, AlertTriangle, RotateCcw, ClipboardList, Users, Wrench, ShieldCheck, FileSpreadsheet, Search, Star,
} from 'lucide-react';
import {
  ResponsiveContainer, AreaChart, Area, XAxis, YAxis, Tooltip, CartesianGrid,
  BarChart, Bar, PieChart, Pie, Cell, Legend,
} from 'recharts';
import { usePOS } from '../lib/store';
import ReportPrintButton from '../components/ReportPrintButton';
import PageBackButton from '../components/PageBackButton';
import { Badge, Avatar, EmptyState } from '../components/ui';
import DatePicker from '../components/DatePicker';
import { fmtRs, fmtNum, dkey, downloadFile, periodRange, inRange, PAYMENT_LABEL, PeriodKey, DEFAULT_BUSINESS_TIMEZONE, saleBusinessDateKey } from '../lib/utils';
import { buildInventoryIntelligence } from '../lib/inventoryIntelligence';
import { getEffectiveSystemStartDate } from '../lib/systemStart';
import { buildFuturePlanning } from '../lib/futurePlanning';
import { buildDailyReportSeries } from '../lib/dailyReportSeries';
import { buildSalesProfitForecast } from '../lib/salesProfitForecast';
import { buildPaymentMethodSummary, isRevenueBearingSale } from '../lib/reporting';
import { toCsv } from '../lib/csvExport';
import { buildReportScopeMetadataRows, createReportWorkbookBlob } from '../lib/reportWorkbook';
import { downloadXlsx } from 'excel-bridge';
import { buildPurchaseCostHistoryRows, buildSupplierReturnReportRows, getPurchaseReportDate } from '../lib/grnReports';
import {
  buildRepairOperationsRows, buildRepairPartsConsumptionRows,
  buildWarrantyClaimRows, buildWarrantyExpiryRows, buildImeiTraceRows,
  buildDiscountOverrideRows, buildDaySessionRows, buildExpenseRows,
  buildCustomerCreditCollectionRows, buildCustomerCreditOutstandingRows, buildCustomerStatementRows, buildSupplierPayableAgeingRows, getCustomerCreditAgeingBand,
  buildCustomerSalesReturnRows, buildRefundReversalRows, buildStockAdjustmentRows, buildSupplierAccountStatementRows, buildSalesPeriodComparison, buildCashierPeriodComparison,
  buildQuotationConversionRows, buildExchangeRegisterRows, buildHeldSalesRows,
} from '../lib/operationsReports';
import { buildSupplierPurchasingSummary } from '../lib/supplierPurchasingReport';
import { useReportLanguage, tReport } from '../lib/reportLanguage';
import { buildProfitLossReport } from '../lib/profitLossReport';
import { buildRecordedTaxSummary } from '../lib/recordedTaxReport';

const PRIMARY: { key: PeriodKey; label: string }[] = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'week', label: 'This Week' },
  { key: 'lastweek', label: 'Last Week' },
];
const MORE: { key: PeriodKey; label: string }[] = [
  { key: 'month', label: 'This Month' }, { key: 'lastmonth', label: 'Last Month' },
  { key: 'year', label: 'This Year' }, { key: 'lastyear', label: 'Last Year' },
  { key: 'custom', label: 'Custom' }, { key: 'all', label: 'All Time' },
];

const PAY_ICON: Record<string, React.ElementType> = { cash: Bank, card: CreditCard, bank: Landmark, mobile: Smartphone, credit: HandCoins };
const PIE_COLORS = ['#10b981', '#38bdf8', '#8b5cf6', '#f59e0b', '#f43f5e'];

type CompareMode = 'none' | 'previous' | 'custom' | 'lastmonth' | 'lastyear';

const dateFromBusinessKey = (key: string) => new Date(`${key}T00:00:00.000Z`);
const shiftBusinessKey = (key: string, days = 0, months = 0, years = 0) => {
  const [year, month, day] = key.split('-').map(Number);
  const target = new Date(Date.UTC(year + years, month - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay) + days);
  return `${target.getUTCFullYear()}-${String(target.getUTCMonth() + 1).padStart(2, '0')}-${String(target.getUTCDate()).padStart(2, '0')}`;
};
const safeIso = (value: string) => {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
};

export default function Reports() {
  const { state, user, can } = usePOS();
  const businessTimezone = state.settings.businessTimezone || DEFAULT_BUSINESS_TIMEZONE;
  const reportDayKey = (value: Date | string) => dkey(value, businessTimezone);
  const rangeDayKey = (value: Date) => value.toISOString().slice(0, 10);
  const inBusinessRange = (value: string, range: [Date, Date]) => inRange(value, range, businessTimezone);
  const { language, setLanguage } = useReportLanguage();
  const navigate = useNavigate();
  const [period, setPeriod] = useState<PeriodKey>('week');
  const [reportNow] = useState(() => new Date());
  const [custom, setCustom] = useState({ from: shiftBusinessKey(reportDayKey(reportNow), -6), to: reportDayKey(reportNow) });
  const [compareMode, setCompareMode] = useState<CompareMode>('previous');
  const [compareFrom, setCompareFrom] = useState('');
  const [compareTo, setCompareTo] = useState('');
  const [chartMetric, setChartMetric] = useState<'revenue' | 'profit'>('revenue');
  const [xlsxError, setXlsxError] = useState('');
  const [planningHistoryDays, setPlanningHistoryDays] = useState(90);
  const [planningLeadDays, setPlanningLeadDays] = useState(14);
  const [planningCoverDays, setPlanningCoverDays] = useState(30);

  const reportSystemStartDate = useMemo(() => getEffectiveSystemStartDate({
    sales: state.sales,
    purchases: state.purchases,
    expenses: state.expenses,
    products: state.products,
    customers: state.customers,
    suppliers: state.suppliers,
    units: state.units,
    repairs: state.repairs,
    warrantyClaims: state.warrantyClaims,
    purchaseReturns: state.purchaseReturns,
    grns: state.grns,
  }, state.settings.systemStartDate, undefined, businessTimezone), [
    state.sales, state.purchases, state.expenses, state.products, state.customers,
    state.suppliers, state.units, state.repairs, state.warrantyClaims,
    state.purchaseReturns, state.grns, state.settings.systemStartDate, businessTimezone,
  ]);
  const [from, to] = useMemo(
    () => periodRange(period, custom, reportSystemStartDate, businessTimezone),
    [period, custom, reportSystemStartDate, businessTimezone],
  );
  const inventoryInsights = useMemo(() => buildInventoryIntelligence(state.products, state.sales, state.exchanges || [], new Date(), state.inventoryTransactions || []), [state.products, state.sales, state.exchanges, state.inventoryTransactions]);
  const futurePlanning = useMemo(() => buildFuturePlanning(
    state.products, state.sales, state.exchanges || [], reportNow,
    planningHistoryDays, planningLeadDays, planningCoverDays, businessTimezone,
  ), [state.products, state.sales, state.exchanges, reportNow, planningHistoryDays, planningLeadDays, planningCoverDays, businessTimezone]);
  const salesProfitOutlook = useMemo(() => buildSalesProfitForecast(
    state.sales || [], shiftBusinessKey(reportDayKey(reportNow), -179), reportDayKey(reportNow), businessTimezone,
  ), [state.sales, reportNow, businessTimezone]);
  const salesPeriodComparison = useMemo(() => buildSalesPeriodComparison(
    state.sales || [], state.exchanges || [], rangeDayKey(from), rangeDayKey(to), businessTimezone,
  ), [state.sales, state.exchanges, from, to, businessTimezone]);
  const cashierPeriodComparison = useMemo(() => buildCashierPeriodComparison(
    state.sales || [], state.exchanges || [], rangeDayKey(from), rangeDayKey(to), businessTimezone,
  ), [state.sales, state.exchanges, from, to, businessTimezone]);
  const dailyDayCount = Math.max(1, Math.floor((Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate()) - Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate())) / 86400000) + 1);

  const shiftRange = (start: Date, end: Date, months = 0, years = 0): [Date, Date] => [
    dateFromBusinessKey(shiftBusinessKey(rangeDayKey(start), 0, months, years)),
    dateFromBusinessKey(shiftBusinessKey(rangeDayKey(end), 0, months, years)),
  ];
  const compareRange = useMemo((): [Date, Date] | null => {
    if (period === 'all' || compareMode === 'none') return null;
    if (compareMode === 'previous') {
      const fromKey = rangeDayKey(from), toKey = rangeDayKey(to);
      const durationDays = Math.round((Date.parse(toKey + 'T00:00:00Z') - Date.parse(fromKey + 'T00:00:00Z')) / 86400000) + 1;
      const previousTo = shiftBusinessKey(fromKey, -1);
      const previousFrom = shiftBusinessKey(previousTo, -(durationDays - 1));
      return [dateFromBusinessKey(previousFrom), dateFromBusinessKey(previousTo)];
    }
    if (compareMode === 'lastmonth') return shiftRange(from, to, -1);
    if (compareMode === 'lastyear') return shiftRange(from, to, 0, -1);
    if (!compareFrom || !compareTo) return null;
    const cf = dateFromBusinessKey(compareFrom);
    const ct = dateFromBusinessKey(compareTo);
    return cf <= ct ? [cf, ct] : [ct, cf];
  }, [compareMode, compareFrom, compareTo, from, to, period]);

  const quickLabel = (k: PeriodKey) => [...PRIMARY, ...MORE].find(q => q.key === k)?.label || k;

  /* ---------- datasets ---------- */
  const salesA = useMemo(
    () => state.sales.filter(s => isRevenueBearingSale(s) && saleBusinessDateKey(s, businessTimezone) >= rangeDayKey(from) && saleBusinessDateKey(s, businessTimezone) <= rangeDayKey(to)),
    [state.sales, from, to, businessTimezone],
  );
  const salesB = useMemo(
    () => (compareRange ? state.sales.filter(s => isRevenueBearingSale(s) && saleBusinessDateKey(s, businessTimezone) >= rangeDayKey(compareRange[0]) && saleBusinessDateKey(s, businessTimezone) <= rangeDayKey(compareRange[1])) : []),
    [state.sales, compareRange, businessTimezone],
  );
  const expensesA = useMemo(() => state.expenses.filter(e => inBusinessRange(e.date, [from, to])), [state.expenses, from, to, businessTimezone]);
  const expensesB = useMemo(() => compareRange ? state.expenses.filter(e => inBusinessRange(e.date, compareRange)) : [], [state.expenses, compareRange, businessTimezone]);

  const kpi = (rows: typeof salesA) => ({
    revenue: rows.reduce((a, s) => a + s.total, 0),
    profit: rows.reduce((a, s) => a + s.profit, 0),
    bills: rows.length,
  });
  const A = kpi(salesA);
  const B = kpi(salesB);
  const expA = expensesA.reduce((a, e) => a + e.amount, 0);
  const expB = expensesB.reduce((a, e) => a + e.amount, 0);
  const netA = A.profit - expA;
  const netB = B.profit - expB;
  const comparing = compareRange !== null;
  const delta = (a: number, b: number) => (b === 0 ? (a === 0 ? 0 : null) : Math.round(((a - b) / Math.abs(b)) * 100));
  const diff = (a: number, b: number) => a - b;
  const durationDays = (r: [Date, Date]) => Math.max(1, Math.round((r[1].getTime() - r[0].getTime() + 1) / 86400000));
  const durationA = durationDays([from, to]);
  const durationB = compareRange ? durationDays(compareRange) : 0;

  /* One-pass daily aggregation; workbook keeps the full period while the chart windows its latest 62 days. */
  const daily = useMemo(
    () => buildDailyReportSeries(
      salesA, salesB, from, dailyDayCount, compareRange, reportNow, businessTimezone,
    ),
    [salesA, salesB, from, dailyDayCount, compareRange, reportNow, businessTimezone],
  );
  const dailyChart = useMemo(() => daily.slice(-62), [daily]);

  const topProducts = useMemo(() => {
    const m = new Map<string, { name: string; qty: number; revenue: number }>();
    salesA.forEach(s => s.items.forEach(it => {
      const e = m.get(it.productId) || { name: it.name, qty: 0, revenue: 0 };
      e.qty += it.qty; e.revenue += it.qty * it.price - (it.discount || 0);
      m.set(it.productId, e);
    }));
    return [...m.values()].sort((a, b) => b.revenue - a.revenue).slice(0, 6)
      .map(x => ({ ...x, name: x.name.length > 18 ? x.name.slice(0, 17) + '…' : x.name }));
  }, [salesA]);

  const paySplit = useMemo(() => buildPaymentMethodSummary(salesA)
    .map(row => ({ name: PAYMENT_LABEL[row.method] || row.method.toUpperCase(), value: Math.round(row.amount) })), [salesA]);

  // PHASE1_MACHINE_REPORTS_V1
  const machineRows = useMemo(() => {
    const m = new Map<string, { id: string; name: string; bills: number; revenue: number; profit: number }>();
    salesA.forEach(s => {
      const id = s.machineId || 'LEGACY';
      const name = s.machineName || 'Legacy / Unassigned';
      const e = m.get(id) || { id, name, bills: 0, revenue: 0, profit: 0 };
      e.bills += 1; e.revenue += s.total; e.profit += s.profit;
      m.set(id, e);
    });
    return [...m.values()].sort((a, b) => b.revenue - a.revenue);
  }, [salesA]);

  const cashierRows = useMemo(() => {
    const m = new Map<string, { name: string; bills: number; revenue: number; profit: number }>();
    salesA.forEach(s => {
      const e = m.get(s.cashierId) || { name: s.cashierName, bills: 0, revenue: 0, profit: 0 };
      e.bills++; e.revenue += s.total; e.profit += s.profit;
      m.set(s.cashierId, e);
    });
    return [...m.values()].sort((a, b) => b.revenue - a.revenue);
  }, [salesA]);

  const exportCsv = () => {
    const rows = [
      ['Bill No', 'Business Date', 'Sale Event Time (UTC)', 'Server Received At (UTC)', 'Time Source', 'Clock Anomaly Detected', 'Original Local Bill No', 'Customer', 'Cashier', 'Items', 'Payment', 'Status', 'Total', 'Profit'],
      ...salesA.map(s => [
        s.billNo, saleBusinessDateKey(s, businessTimezone), safeIso(s.date), s.serverReceivedAt || '',
        s.timeSource || 'legacy_time_source_unknown', s.clockAnomalyDetected ? 'YES' : 'NO', s.clientBillNo || '', s.customerName, s.cashierName,
        s.items.reduce((a, i) => a + i.qty, 0), s.payments && s.payments.length > 1 ? 'SPLIT' : s.payment,
        s.status, s.total.toFixed(2), s.profit.toFixed(2),
      ]),
    ];
    downloadFile(`nexfix-sales-${rangeDayKey(from)}_to_${rangeDayKey(to)}.csv`, toCsv(rows), 'text/csv;charset=utf-8');
  };

  const tipStyle = {
    background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 12,
    fontSize: 12, color: 'var(--ink)', boxShadow: '0 8px 24px rgba(23,19,60,.12)',
  } as const;
  const fmtTip = (v: unknown) => fmtRs(Number(v ?? 0), false);

  const cards = [
    { label: 'Revenue', a: A.revenue, b: B.revenue, icon: Banknote, tint: 'from-emerald-400 to-teal-500' },
    { label: 'Gross Profit', a: A.profit, b: B.profit, icon: TrendingUp, tint: 'from-violet-500 to-purple-600' },
    { label: 'Bills', a: A.bills, b: B.bills, icon: ReceiptText, tint: 'from-sky-400 to-blue-600', plain: true },
    { label: 'Expenses', a: expA, b: expB, icon: CreditCard, tint: 'from-rose-400 to-pink-500' },
    { label: 'Net', a: netA, b: netB, icon: Wallet, tint: 'from-amber-400 to-orange-500' },
    { label: 'Average bill', a: A.bills ? A.revenue / A.bills : 0, b: B.bills ? B.revenue / B.bills : 0, icon: ReceiptText, tint: 'from-cyan-400 to-sky-500' },
  ];

  const rangeText = `${rangeDayKey(from)} → ${rangeDayKey(to)}`;
  const compareText = compareRange ? `${rangeDayKey(compareRange[0])} → ${rangeDayKey(compareRange[1])}` : '';
  const compareLabel = compareMode === 'previous' ? 'Previous period' : compareMode === 'lastmonth' ? 'Same period last month' : compareMode === 'lastyear' ? 'Same period last year' : 'Custom range';
  const customRangeError = period === 'custom' && custom.from > custom.to;
  const customCompareError = compareMode === 'custom' && compareFrom && compareTo && compareFrom > compareTo;

  const exportExcel = () => {
    setXlsxError('');
    try {
      const excelDate = (value?: string | null) => {
        if (!value) return null;
        const parsed = new Date(value);
        return Number.isFinite(parsed.getTime()) ? parsed : value;
      };
      const safeNumber = (value: number) => Number.isFinite(value) ? value : 0;
      const profitLossReport = buildProfitLossReport(state.sales || [], state.expenses || [], rangeDayKey(from), rangeDayKey(to), businessTimezone);
      const recordedTaxReport = buildRecordedTaxSummary(state.sales || [], rangeDayKey(from), rangeDayKey(to), businessTimezone);
      const profitLossRows=[['TOTAL','Selected period',profitLossReport.bills,profitLossReport.sales,profitLossReport.grossProfit,profitLossReport.expenses,profitLossReport.netOperatingResult,profitLossReport.grossMarginPct===null?null:profitLossReport.grossMarginPct/100,profitLossReport.netMarginPct===null?null:profitLossReport.netMarginPct/100],...profitLossReport.daily.map(row=>['DAILY',excelDate(row.day),row.bills,row.sales,row.grossProfit,row.expenses,row.netOperatingResult,row.grossMarginPct===null?null:row.grossMarginPct/100,row.netMarginPct===null?null:row.netMarginPct/100])];
      const paymentSummary = buildPaymentMethodSummary(salesA);

      const productTotals = new Map<string, { name: string; qty: number; revenue: number }>();
      salesA.forEach(sale => sale.items.forEach(item => {
        const current = productTotals.get(item.productId) || { name: item.name, qty: 0, revenue: 0 };
        current.qty += safeNumber(item.qty);
        current.revenue += safeNumber(item.qty * item.price - (item.discount || 0));
        productTotals.set(item.productId, current);
      }));

      const purchaseRows = state.purchases
        .filter(purchase => inBusinessRange(getPurchaseReportDate(purchase), [from, to]))
        .flatMap(purchase => purchase.items.map(item => [
          purchase.poNo, excelDate(getPurchaseReportDate(purchase)), purchase.supplierName,
          purchase.supplierInvoiceNo || '', purchase.status, item.name, safeNumber(item.qty), safeNumber(item.cost),
          safeNumber(item.qty * item.cost), purchase.processedBy || '',
        ]));
      const purchaseCostRows = buildPurchaseCostHistoryRows(state.purchases, state.purchaseReturns || [])
        .filter(row => inBusinessRange(row.date, [from, to]))
        .map(row => [
          row.poNo, excelDate(row.date), row.supplierName, row.supplierInvoiceNo,
          row.productName, row.purchaseQty, row.returnedQty, row.netQty,
          row.unitCost, row.netValue,
        ]);
      const supplierReturnRows = buildSupplierReturnReportRows(state.purchaseReturns || [])
        .filter(row => inBusinessRange(row.date, [from, to]))
        .map(row => [
          row.dnNo, excelDate(row.date), row.supplierName, row.poNo, row.productName,
          row.qty, row.unitCost, row.total, row.reason, row.by,
        ]);

      // These stock groups are disjoint by quantity sign; avoid an O(products²) duplicate scan during XLSX export.
      const stockRows = [...inventoryInsights.rows, ...inventoryInsights.outOfStock]
        .map(row => [
          row.name, row.sku, row.category, row.brand, row.stock, row.reorderLevel,
          row.unitCost ?? null, row.stockCostValue ?? null, excelDate(row.lastSoldAt),
          excelDate(row.lastReturnedAt), excelDate(row.lastStockAddedAt),
          row.lastStockAddedType || '', row.daysSinceLastStockActivity ?? null, row.ageSource,
        ]);
      const reorderRows = [...inventoryInsights.outOfStock, ...inventoryInsights.lowStock]
        .map(row => [
          row.name, row.sku, row.category, row.stock, row.reorderLevel,
          row.minimumReorderGap, row.unitCost ?? null, row.stockCostValue ?? null,
        ]);
      const reportFrom = rangeDayKey(from);
      const reportTo = rangeDayKey(to);
      const quotationRows = buildQuotationConversionRows(
        state.quotations || [], state.sales || [], reportFrom, reportTo, reportNow, businessTimezone,
      );
      const exchangeRegisterRows = buildExchangeRegisterRows(state.exchanges || [], reportFrom, reportTo, businessTimezone);
      const heldSalesRows = buildHeldSalesRows(
        state.held || [], state.products || [], state.customers || [], state.users || [],
        reportFrom, reportTo, reportNow, businessTimezone,
      );
      const discountRows = buildDiscountOverrideRows(state.sales || [], reportFrom, reportTo, businessTimezone);
      const sessionRows = buildDaySessionRows(state.sessions || [], reportFrom, reportTo, businessTimezone);
      const expenseRows = buildExpenseRows(state.expenses || [], reportFrom, reportTo, businessTimezone);
      const creditCollectionRows = buildCustomerCreditCollectionRows(state.customerCreditPayments || [], state.customers || [], reportFrom, reportTo, businessTimezone);
      const creditOutstandingRows = buildCustomerCreditOutstandingRows(state.sales || [], state.customerCreditPayments || [], reportFrom, reportTo, reportDayKey(new Date()), businessTimezone);
      const customerStatementRows = buildCustomerStatementRows(state.sales || [], state.customerCreditPayments || [], reportFrom, reportTo, state.customers || [], businessTimezone);
      const supplierPayableAgeingRows = buildSupplierPayableAgeingRows(state.purchases || [], state.supplierPayments || [], state.purchaseReturns || [], reportFrom, reportTo, reportDayKey(new Date()), businessTimezone);
      const supplierAccountStatementRows = buildSupplierAccountStatementRows(state.suppliers || [], state.purchases || [], state.supplierPayments || [], state.purchaseReturns || [], reportFrom, reportTo, businessTimezone);
      const customerProfileRows = buildCustomerSalesReturnRows(state.sales || [], state.customerCreditPayments || [], state.customers || [], reportFrom, reportTo, businessTimezone);
      const refundAuditRows = buildRefundReversalRows(state.sales || [], state.reverseRequests || [], reportFrom, reportTo, businessTimezone);
      const auditHistoryRows = (state.audit || [])
        .filter(entry => Number.isFinite(new Date(entry.time).getTime()) && inBusinessRange(entry.time, [from, to]))
        .sort((a, b) => b.time.localeCompare(a.time) || b.id.localeCompare(a.id));
      const supplierDeliveryRows = (state.purchases || [])
        .filter(purchase => purchase.status === 'received' && purchase.processedAt)
        .map(purchase => {
          const orderDate = reportDayKey(purchase.date);
          const receivedDate = reportDayKey(purchase.processedAt || '');
          const orderTime = Date.parse(orderDate);
          const receivedTime = Date.parse(receivedDate);
          return { purchase, orderDate, receivedDate, leadDays: Number.isFinite(orderTime) && Number.isFinite(receivedTime) ? Math.round((receivedTime - orderTime) / 86400000) : -1 };
        })
        .filter(row => row.leadDays >= 0 && inBusinessRange(row.receivedDate, [from, to]));
      const supplierDeliveryStats = new Map<string, { totalDays: number; orders: number }>();
      supplierDeliveryRows.forEach(row => {
        const key = row.purchase.supplierId || row.purchase.supplierName || 'unknown';
        const current = supplierDeliveryStats.get(key) || { totalDays: 0, orders: 0 };
        current.totalDays += row.leadDays; current.orders += 1; supplierDeliveryStats.set(key, current);
      });
      const stockAdjustmentRows = buildStockAdjustmentRows(state.inventoryTransactions || [], state.products || [], reportFrom, reportTo, businessTimezone);
      const supplierSummaryRows = buildSupplierPurchasingSummary(
        state.purchases.filter(purchase => inBusinessRange(getPurchaseReportDate(purchase), [from, to])),
        (state.purchaseReturns || []).filter(item => inBusinessRange(item.date, [from, to])),
        (state.supplierPayments || []).filter(payment => inBusinessRange(payment.date, [from, to])),
        state.suppliers || [],
      );
      const planningAlertRows = [
        ...futurePlanning.likelyStockouts30Days.map(row => ({ alert: 'Likely stockout within 30 days', row })),
        ...futurePlanning.noRecentSales.map(row => ({ alert: 'No recent sales in forecast history', row })),
        ...futurePlanning.excessStock.map(row => ({ alert: 'More than 90 days of stock cover', row })),
        ...futurePlanning.uncostedReorderItems.map(row => ({ alert: 'Reorder suggested but unit cost is missing', row })),
      ];

      const sheets = [
        {
          name: 'Summary',
          headers: ['Metric', 'Value', 'Unit'],
          rows: [
            ['Reporting period', rangeText, ''],
            ...buildReportScopeMetadataRows(state.settings).map(([label, value]) => [label, value, '']),
            ['Comparison period', compareText || 'Not selected', ''],
            ['Sales period comparison window', salesPeriodComparison ? salesPeriodComparison.periodDays : 'Not available', 'Calendar days'],
            ['Sales period comparison current', salesPeriodComparison ? salesPeriodComparison.currentFrom + ' to ' + salesPeriodComparison.currentTo : 'Not available', ''],
            ['Sales period comparison previous', salesPeriodComparison ? salesPeriodComparison.previousFrom + ' to ' + salesPeriodComparison.previousTo : 'Not available', ''],
            ['Sales scope', 'Completed bills only; fully exchanged original bills are excluded and replacement sales are separate.', ''],
            ['Exchange note', 'Exchange and replacement-sale accounting follows the existing POS report logic; confirm the shop accounting policy before treating this as a statutory total.', ''],
            ['Revenue', safeNumber(A.revenue), 'LKR'],
            ['Recorded gross profit', safeNumber(A.profit), 'LKR'],
            ['Expenses', safeNumber(expA), 'LKR'],
            ['Net after expenses', safeNumber(netA), 'LKR'],
            ['Bill count', A.bills, 'Bills'],
            ['Average bill', A.bills ? safeNumber(A.revenue / A.bills) : 0, 'LKR'],
            ['Current stock units', inventoryInsights.stockUnits, 'Units'],
            ['Current stock cost value', safeNumber(inventoryInsights.valuedStockCost), 'LKR'],
            ['Current unvalued stock items', inventoryInsights.unvaluedStockItems, 'Items'],
            ['Inventory note', 'Inventory sheet is a current snapshot, not a historical period-end balance.', ''],
            ['Profit note', 'Net after expenses = recorded gross profit less recorded expenses; not a statutory accounting profit.', ''],
            ['Sales outlook history days', salesProfitOutlook.historyDays, 'Days'],
            ['Sales outlook bills', salesProfitOutlook.billCount, 'Bills'],
            ['Sales outlook selling days', salesProfitOutlook.sellingDays, 'Days'],
            ['Sales outlook confidence', salesProfitOutlook.confidence, ''],
            ['Sales outlook confidence reason', salesProfitOutlook.confidenceReason, ''],
            ['Forecast sales ex tax — next 30 days', salesProfitOutlook.forecast30DaySalesExTax, 'LKR'],
            ['Forecast sales ex tax — next 60 days', salesProfitOutlook.forecast60DaySalesExTax, 'LKR'],
            ['Forecast sales ex tax — next 90 days', salesProfitOutlook.forecast90DaySalesExTax, 'LKR'],
            ['Forecast recorded gross profit — next 30 days', salesProfitOutlook.forecast30DayRecordedProfit, 'LKR'],
            ['Forecast recorded gross profit — next 60 days', salesProfitOutlook.forecast60DayRecordedProfit, 'LKR'],
            ['Forecast recorded gross profit — next 90 days', salesProfitOutlook.forecast90DayRecordedProfit, 'LKR'],
          ],
          numberColumns: [1],
        },
        {
          name: 'Sales',
          headers: ['Bill No', 'Business Date', 'Sale Event Time (UTC)', 'Server Received At (UTC)', 'Time Source', 'Clock Anomaly Detected', 'Original Local Bill No', 'Customer', 'Cashier', 'Items', 'Payment', 'Status', 'Total (LKR)', 'Recorded Profit (LKR)'],
          rows: salesA.map(sale => [
            sale.billNo, excelDate(saleBusinessDateKey(sale, businessTimezone)), safeIso(sale.date), sale.serverReceivedAt || '',
            sale.timeSource || 'legacy_time_source_unknown', sale.clockAnomalyDetected ? 'YES' : 'NO', sale.clientBillNo || '', sale.customerName, sale.cashierName,
            sale.items.reduce((sum, item) => sum + safeNumber(item.qty), 0),
            sale.payments && sale.payments.length > 1 ? 'SPLIT' : sale.payment,
            sale.status, safeNumber(sale.total), safeNumber(sale.profit),
          ]),
          dateColumns: [1], moneyColumns: [12, 13], numberColumns: [9],
        },
        {
          name: 'Daily Summary',
          headers: ['Day', 'Revenue (LKR)', 'Recorded Profit (LKR)', 'Compare Revenue (LKR)', 'Compare Profit (LKR)'],
          rows: daily.map(row => [row.d, safeNumber(row.revenue), safeNumber(row.profit), row.compareRevenue === null ? null : safeNumber(row.compareRevenue), row.compareProfit === null ? null : safeNumber(row.compareProfit)]),
          moneyColumns: [1, 2, 3, 4],
        },
        {
          name: 'Profit & Loss Summary',
          headers: ['Section','Date','Bills','Sales (Bill Total) (LKR)','Recorded Gross Profit (LKR)','Operating Expenses (LKR)','Net Operating Result (LKR)','Gross Margin %','Net Margin %'],
          rows: profitLossRows,
          dateColumns: [1], numberColumns: [2], moneyColumns: [3,4,5,6], percentColumns: [7,8],
        },
        {
          name: 'Recorded Tax Summary',
          headers: ['Section','Date','Bill No','Customer','Cashier','Bills','Bill Total (LKR)','Recorded Tax (LKR)'],
          rows: [
            ['TOTAL','Selected period','','','',recordedTaxReport.bills,recordedTaxReport.billTotal,recordedTaxReport.recordedTax],
            ...recordedTaxReport.daily.map(row=>['DAILY',excelDate(row.date),'','','',row.bills,row.billTotal,row.recordedTax]),
            ...recordedTaxReport.rows.map(row=>['BILL',excelDate(row.date),row.billNo,row.customerName,row.cashierName,1,row.billTotal,row.recordedTax]),
          ],
          dateColumns: [1], numberColumns: [5], moneyColumns: [6,7],
        },
        {
          name: 'Expenses',
          headers: ['Date', 'Category', 'Description', 'Payment Method', 'Recorded By', 'Amount (LKR)'],
          rows: expensesA.map(expense => [
            excelDate(expense.date), expense.category, expense.note, expense.paymentMethod || '',
            expense.by, safeNumber(expense.amount),
          ]),
          dateColumns: [0], moneyColumns: [5],
        },
        {
          name: 'Top Products',
          headers: ['Product', 'Quantity Sold', 'Sales Value (LKR)'],
          rows: [...productTotals.values()].sort((a, b) => b.revenue - a.revenue)
            .map(row => [row.name, safeNumber(row.qty), safeNumber(row.revenue)]),
          numberColumns: [1], moneyColumns: [2],
        },
        {
          name: 'Cashier Performance',
          headers: ['Cashier', 'Bills', 'Revenue (LKR)', 'Recorded Profit (LKR)'],
          rows: cashierRows.map(row => [row.name, row.bills, safeNumber(row.revenue), safeNumber(row.profit)]),
          numberColumns: [1], moneyColumns: [2, 3],
        },
        {
          name: 'Machine Performance',
          headers: ['Machine ID', 'Machine', 'Bills', 'Revenue (LKR)', 'Recorded Profit (LKR)'],
          rows: machineRows.map(row => [row.id, row.name, row.bills, safeNumber(row.revenue), safeNumber(row.profit)]),
          numberColumns: [2], moneyColumns: [3, 4],
        },
        {
          name: 'Payment Breakdown',
          headers: ['Payment Method', 'Amount (LKR)'],
          rows: paymentSummary.map(row => [PAYMENT_LABEL[row.method] || row.method.toUpperCase(), safeNumber(row.amount)]),
          moneyColumns: [1],
        },
        {
          name: 'Customer Price List',
          headers: ['Product', 'SKU / Code', 'Barcode', 'Category', 'Brand', 'Selling Price (LKR)'],
          rows: state.products.filter(product => product.active !== false && !product.isService)
            .sort((a, b) => (a.category || '').localeCompare(b.category || '') || a.name.localeCompare(b.name))
            .map(product => [product.name, product.sku || '', product.barcode || '', product.category || '', product.brand || '', safeNumber(product.price)]),
          moneyColumns: [5],
        },
        {
          name: 'Current Inventory',
          headers: ['Product', 'SKU', 'Category', 'Brand', 'Stock', 'Reorder Level', 'Unit Cost (LKR)', 'Stock Cost Value (LKR)', 'Last Sold', 'Last Returned', 'Last Stock Added', 'Stock Addition Type', 'Days Since Activity', 'Age Basis'],
          rows: stockRows,
          dateColumns: [8, 9, 10], numberColumns: [4, 5, 12], moneyColumns: [6, 7],
        },
        {
          name: 'Reorder Watch',
          headers: ['Product', 'SKU', 'Category', 'Current Stock', 'Reorder Level', 'Minimum Gap', 'Unit Cost (LKR)', 'Stock Cost Value (LKR)'],
          rows: reorderRows,
          numberColumns: [3, 4, 5], moneyColumns: [6, 7],
        },
        {
          name: 'Purchases GRN',
          headers: ['PO No', 'Report Date', 'Supplier', 'Supplier Invoice', 'Status', 'Product', 'Received / Ordered Qty', 'Unit Cost (LKR)', 'Line Value (LKR)', 'Processed By'],
          rows: purchaseRows,
          dateColumns: [1], numberColumns: [6], moneyColumns: [7, 8],
        },
        {
          name: 'Purchase Cost History',
          headers: ['PO No', 'Received Date', 'Supplier', 'Supplier Invoice', 'Product', 'Purchased Qty', 'Returned Qty', 'Net Qty', 'Unit Cost (LKR)', 'Net Value (LKR)'],
          rows: purchaseCostRows,
          dateColumns: [1], numberColumns: [5, 6, 7], moneyColumns: [8, 9],
        },
        {
          name: 'Supplier Returns',
          headers: ['Debit Note', 'Date', 'Supplier', 'PO No', 'Product', 'Returned Qty', 'Unit Cost (LKR)', 'Return Value (LKR)', 'Reason', 'Recorded By'],
          rows: supplierReturnRows,
          dateColumns: [1], numberColumns: [5], moneyColumns: [6, 7],
        },
        {
          name: 'Sales Profit Outlook',
          headers: ['Metric', 'Actual (180d)', 'Average / Calendar Day', 'Next 30 Days', 'Next 60 Days', 'Next 90 Days', 'Confidence'],
          rows: [
            ['Bill Total ex Tax (LKR)', salesProfitOutlook.actualSalesExTax, salesProfitOutlook.averageDailySalesExTax, salesProfitOutlook.forecast30DaySalesExTax, salesProfitOutlook.forecast60DaySalesExTax, salesProfitOutlook.forecast90DaySalesExTax, salesProfitOutlook.confidence],
            ['Recorded Gross Profit (LKR)', salesProfitOutlook.actualRecordedProfit, salesProfitOutlook.averageDailyRecordedProfit, salesProfitOutlook.forecast30DayRecordedProfit, salesProfitOutlook.forecast60DayRecordedProfit, salesProfitOutlook.forecast90DayRecordedProfit, salesProfitOutlook.confidence],
          ],
          moneyColumns: [1, 2, 3, 4, 5],
        },
        {
          name: 'Sales Period Comparison',
          headers: ['Metric', 'Selected Period', 'Previous Equal-Length Period', 'Same Period Last Year', 'YoY Change', 'YoY Change %'],
          rows: salesPeriodComparison ? [
            ['Gross bill sales (tax inclusive)', salesPeriodComparison.current.grossBillSales, salesPeriodComparison.previous.grossBillSales, salesPeriodComparison.previousYear.grossBillSales, salesPeriodComparison.current.grossBillSales - salesPeriodComparison.previousYear.grossBillSales, salesPeriodComparison.previousYear.grossBillSales === 0 ? 'N/A (base is zero)' : ((salesPeriodComparison.current.grossBillSales - salesPeriodComparison.previousYear.grossBillSales) / Math.abs(salesPeriodComparison.previousYear.grossBillSales) * 100).toFixed(1) + '%'],
            ['Recorded refunds / exchange credits', salesPeriodComparison.current.refunds, salesPeriodComparison.previous.refunds, salesPeriodComparison.previousYear.refunds, salesPeriodComparison.current.refunds - salesPeriodComparison.previousYear.refunds, salesPeriodComparison.previousYear.refunds === 0 ? 'N/A (base is zero)' : ((salesPeriodComparison.current.refunds - salesPeriodComparison.previousYear.refunds) / Math.abs(salesPeriodComparison.previousYear.refunds) * 100).toFixed(1) + '%'],
            ['Net sales after recorded refunds (tax inclusive)', salesPeriodComparison.current.netSales, salesPeriodComparison.previous.netSales, salesPeriodComparison.previousYear.netSales, salesPeriodComparison.current.netSales - salesPeriodComparison.previousYear.netSales, salesPeriodComparison.previousYear.netSales === 0 ? 'N/A (base is zero)' : ((salesPeriodComparison.current.netSales - salesPeriodComparison.previousYear.netSales) / Math.abs(salesPeriodComparison.previousYear.netSales) * 100).toFixed(1) + '%'],
            ['Average gross bill value', salesPeriodComparison.current.averageGrossBillValue, salesPeriodComparison.previous.averageGrossBillValue, salesPeriodComparison.previousYear.averageGrossBillValue, salesPeriodComparison.current.averageGrossBillValue - salesPeriodComparison.previousYear.averageGrossBillValue, salesPeriodComparison.previousYear.averageGrossBillValue === 0 ? 'N/A (base is zero)' : ((salesPeriodComparison.current.averageGrossBillValue - salesPeriodComparison.previousYear.averageGrossBillValue) / Math.abs(salesPeriodComparison.previousYear.averageGrossBillValue) * 100).toFixed(1) + '%'],
            ['Recorded gross profit before refund cost adjustments', salesPeriodComparison.current.recordedGrossProfit, salesPeriodComparison.previous.recordedGrossProfit, salesPeriodComparison.previousYear.recordedGrossProfit, salesPeriodComparison.current.recordedGrossProfit - salesPeriodComparison.previousYear.recordedGrossProfit, salesPeriodComparison.previousYear.recordedGrossProfit === 0 ? 'N/A (base is zero)' : ((salesPeriodComparison.current.recordedGrossProfit - salesPeriodComparison.previousYear.recordedGrossProfit) / Math.abs(salesPeriodComparison.previousYear.recordedGrossProfit) * 100).toFixed(1) + '%'],
          ] : [['No comparable recorded sales history', '', '', '', '', '']],
          moneyColumns: [1, 2, 3, 4],
        },
        {
          name: 'Sales Volume Comparison',
          headers: ['Metric', 'Selected Period', 'Previous Equal-Length Period', 'Same Period Last Year', 'YoY Change', 'YoY Change %'],
          rows: salesPeriodComparison ? [
            ['Completed bills', salesPeriodComparison.current.bills, salesPeriodComparison.previous.bills, salesPeriodComparison.previousYear.bills, salesPeriodComparison.current.bills - salesPeriodComparison.previousYear.bills, salesPeriodComparison.previousYear.bills === 0 ? 'N/A (base is zero)' : ((salesPeriodComparison.current.bills - salesPeriodComparison.previousYear.bills) / Math.abs(salesPeriodComparison.previousYear.bills) * 100).toFixed(1) + '%'],
            ['Units sold', salesPeriodComparison.current.units, salesPeriodComparison.previous.units, salesPeriodComparison.previousYear.units, salesPeriodComparison.current.units - salesPeriodComparison.previousYear.units, salesPeriodComparison.previousYear.units === 0 ? 'N/A (base is zero)' : ((salesPeriodComparison.current.units - salesPeriodComparison.previousYear.units) / Math.abs(salesPeriodComparison.previousYear.units) * 100).toFixed(1) + '%'],
          ] : [['No comparable recorded sales history', '', '', '', '', '']],
          numberColumns: [1, 2, 3, 4],
        },
        {
          name: 'Staff Performance Comparison',
          headers: [
            'Cashier / Activity', 'Selected Sales (LKR)', 'Selected Bills', 'Selected Units',
            'Selected Recorded Gross Profit (LKR)', 'Selected Refunds / Exchange Credits (LKR)', 'Selected Return Events',
            'Previous Sales (LKR)', 'Previous Bills', 'Previous Units', 'Previous Recorded Gross Profit (LKR)',
            'Same Period Last Year Sales (LKR)', 'Last Year Bills', 'Last Year Units', 'Last Year Recorded Gross Profit (LKR)',
            'YoY Sales Change (LKR)', 'YoY Sales Change %',
          ],
          rows: cashierPeriodComparison?.rows.length ? cashierPeriodComparison.rows.map(row => {
            const change = row.current.grossBillSales - row.previousYear.grossBillSales;
            const changePct = row.previousYear.grossBillSales === 0
              ? 'N/A (base is zero)'
              : (change / Math.abs(row.previousYear.grossBillSales) * 100).toFixed(1) + '%';
            return [
              row.name, row.current.grossBillSales, row.current.bills, row.current.units,
              row.current.recordedGrossProfit, row.current.refundsRecorded, row.current.refundEvents,
              row.previous.grossBillSales, row.previous.bills, row.previous.units, row.previous.recordedGrossProfit,
              row.previousYear.grossBillSales, row.previousYear.bills, row.previousYear.units, row.previousYear.recordedGrossProfit,
              change, changePct,
            ];
          }) : [['No cashier or refund activity in the selected comparison windows', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '', '']],
          numberColumns: [2, 3, 6, 8, 9, 12, 13],
          moneyColumns: [1, 4, 5, 7, 10, 11, 14, 15],
        },
        {
          name: 'Demand Planning',
          headers: ['Product', 'SKU', 'Category', 'Brand', 'Current Stock', 'Units Sold In History', 'History Days', 'Active Selling Days', 'Avg Units / Day', 'Forecast 30d', 'Forecast 60d', 'Forecast 90d', 'Stock Cover Days', 'Estimated Stockout Date', 'Suggested Reorder Qty', 'Unit Cost (LKR)', 'Stock Cost Value (LKR)', 'Estimated Reorder Cash (LKR)', 'Confidence', 'Confidence Reason'],
          rows: futurePlanning.rows.map(row => [row.name, row.sku, row.category, row.brand, row.currentStock, row.unitsSold, futurePlanning.historyDays, row.activeSellingDays, row.averageUnitsPerDay, row.forecast30Days, row.forecast60Days, row.forecast90Days, row.daysOfStockCover, excelDate(row.estimatedStockoutDate), row.suggestedReorderQty, row.unitCost, row.stockCostValue, row.estimatedCashToReorder, row.confidence, row.confidenceReason]),
          dateColumns: [13], numberColumns: [4, 5, 6, 7, 8, 9, 10, 11, 12, 14], moneyColumns: [15, 16, 17],
        },
        {
          name: 'Repair Operations',
          headers: ['Job No', 'Received', 'Customer', 'Device', 'IMEI / Serial', 'Technician', 'Status', 'Promised', 'Completed', 'Delivered', 'Elapsed Hours', 'Parts Cost (LKR)', 'Recorded Labour (LKR)'],
          rows: buildRepairOperationsRows(state.repairs || [], rangeDayKey(from), rangeDayKey(to), new Date().toISOString(), businessTimezone).map(row => [row.jobNo, excelDate(row.receivedAt), row.customerName, row.device, row.imeiOrSerial, row.technicianName, row.status, excelDate(row.promisedAt), excelDate(row.completedAt), excelDate(row.deliveredAt), row.elapsedHours, safeNumber(row.partsCost), safeNumber(row.labourAmount)]),
          dateColumns: [1, 7, 8, 9], numberColumns: [10], moneyColumns: [11, 12],
        },
        {
          name: 'Repair Parts Consumption',
          headers: ['Deduction Date', 'Job No', 'Customer', 'Device', 'IMEI / Serial', 'Technician', 'Part', 'Product ID', 'Quantity Used', 'Deducted By', 'Stock Reference'],
          rows: buildRepairPartsConsumptionRows(state.repairs || [], state.inventoryTransactions || [], state.products || [], rangeDayKey(from), rangeDayKey(to), businessTimezone).map(row => [excelDate(row.date), row.jobNo, row.customerName, row.device, row.imeiOrSerial, row.technicianName, row.partName, row.productId, row.quantityUsed, row.deductedBy, row.reference]),
          dateColumns: [0], numberColumns: [8],
        },
        {
          name: 'Warranty Claims',
          headers: ['Claim No', 'Created', 'Customer', 'Product', 'IMEI / Serial', 'Issue', 'Status', 'Closed', 'Days To Close', 'Resolution', 'Created By'],
          rows: buildWarrantyClaimRows(state.warrantyClaims || [], rangeDayKey(from), rangeDayKey(to), businessTimezone).map(row => [row.claimNo, excelDate(row.createdAt), row.customerName, row.productName, row.imeiOrSerial, row.issue, row.status, excelDate(row.closedAt), row.daysToClose, row.resolution, row.by]),
          dateColumns: [1, 7], numberColumns: [8],
        },
        {
          name: 'Warranty Expiry',
          headers: ['Product', 'IMEI / Serial', 'Unit Status', 'Warranty Expires', 'Days To Expiry', 'Expiry Classification', 'Sale Bill', 'Recorded Unit Cost (LKR)'],
          rows: buildWarrantyExpiryRows(state.units || [], state.products || [], rangeDayKey(from), rangeDayKey(to), reportDayKey(new Date()), businessTimezone).map(row => [row.productName, row.imeiOrSerial || row.id, row.status, excelDate(row.warrantyExpiresAt), row.daysToExpiry, row.daysToExpiry < 0 ? 'Expired' : row.daysToExpiry === 0 ? 'Expires today' : 'Upcoming', row.saleBillNo, safeNumber(row.cost)]),
          dateColumns: [3], numberColumns: [4], moneyColumns: [7],
        },
        {
          name: 'IMEI Serial Trace',
          headers: ['Product', 'IMEI', 'Serial', 'Unit Status', 'Purchase Ref', 'Sale Bill', 'Added', 'Sold', 'Warranty Expires', 'Branch Ref'],
          rows: buildImeiTraceRows(state.units || [], state.products || [], reportFrom, reportTo, businessTimezone).map(row => [row.productName, row.imei, row.serial, row.status, row.purchaseId, row.saleBillNo, excelDate(row.createdAt), excelDate(row.soldAt), excelDate(row.warrantyExpiresAt), row.branchId]),
          dateColumns: [6, 7, 8],
        },
        {
          name: 'Discount Override Review',
          headers: ['Date', 'Bill No', 'Cashier', 'Customer', 'Status', 'Reviewed Items', 'Override Lines', 'Discounted Lines', 'Line Discount (LKR)', 'Bill Discount (LKR)', 'Bill Total (LKR)', 'Recorded Refunds (LKR)'],
          rows: discountRows.map(row => [excelDate(row.date), row.billNo, row.cashierName, row.customerName, row.status, row.items, row.overrideLines, row.discountedLines, row.lineDiscount, row.billDiscount, row.billTotal, row.recordedRefunds]),
          dateColumns: [0], numberColumns: [6, 7], moneyColumns: [8, 9, 10, 11],
        },
        {
          name: 'Day Session Reconciliation',
          headers: ['Date', 'Cashier', 'Opening Float (LKR)', 'Expected Cash (LKR)', 'Counted Closing (LKR)', 'Variance (LKR)', 'Status', 'Closed At', 'Closed By', 'Branch Ref'],
          rows: sessionRows.map(row => [excelDate(row.date), row.cashierName, row.opening, row.expected, row.closing, row.variance, row.status, excelDate(row.closedAt), row.closedBy, row.branchId]),
          dateColumns: [0, 7], moneyColumns: [2, 3, 4, 5],
        },
        {
          name: 'Expense Detail',
          headers: ['Date', 'Category', 'Description', 'Amount (LKR)', 'Payment Method', 'Recorded By', 'Branch Ref'],
          rows: expenseRows.map(row => [excelDate(row.date), row.category, row.note, row.amount, row.paymentMethod, row.by, row.branchId]),
          dateColumns: [0], moneyColumns: [3],
        },
        {
          name: 'Customer Credit Collections',
          headers: ['Receipt No', 'Collection Date', 'Customer', 'Collected (LKR)', 'Tender Breakdown', 'Invoice References', 'Allocated (LKR)', 'Unallocated (LKR)', 'Collected By', 'Branch Ref', 'Note'],
          rows: creditCollectionRows.map(row => [row.receiptNo, excelDate(row.date), row.customerName, row.amount, row.tenderBreakdown, row.invoiceReferences, row.allocatedAmount, row.unallocatedAmount, row.collectedBy, row.branchId, row.note]),
          dateColumns: [1], moneyColumns: [3, 6, 7],
        },
        {
          name: 'Credit Outstanding',
          headers: ['Invoice', 'Invoice Date', 'Customer', 'Invoice Total (LKR)', 'Initially Paid (LKR)', 'Allocated Settlements (LKR)', 'Outstanding (LKR)', 'Last Collection', 'Days Since Invoice'],
          rows: creditOutstandingRows.map(row => [row.billNo, excelDate(row.invoiceDate), row.customerName, row.invoiceTotal, row.amountPaid, row.settledAmount, row.outstanding, excelDate(row.lastCollectionAt), row.daysSinceInvoice]),
          dateColumns: [1, 7], numberColumns: [8], moneyColumns: [3, 4, 5, 6],
        },
        {
          name: 'Credit Ageing',
          headers: ['Age Band', 'Days Since Invoice', 'Invoice', 'Invoice Date', 'Customer', 'Invoice Total (LKR)', 'Initially Paid (LKR)', 'Allocated Settlements (LKR)', 'Outstanding (LKR)', 'Last Collection'],
          rows: creditOutstandingRows.map(row => [getCustomerCreditAgeingBand(row.daysSinceInvoice), row.daysSinceInvoice, row.billNo, excelDate(row.invoiceDate), row.customerName, row.invoiceTotal, row.amountPaid, row.settledAmount, row.outstanding, excelDate(row.lastCollectionAt)]),
          dateColumns: [3, 9], numberColumns: [1], moneyColumns: [5, 6, 7, 8],
        },
        {
          name: 'Customer Statement',
          headers: ['Date', 'Customer', 'Event', 'Reference', 'Debit (LKR)', 'Credit (LKR)', 'Payment Method', 'Recorded By', 'Note'],
          rows: customerStatementRows.map(row => [excelDate(row.date), row.customerName, row.eventType, row.reference, row.debit, row.credit, row.paymentMethod, row.recordedBy, row.note]),
          dateColumns: [0], moneyColumns: [4, 5],
        },
        {
          name: 'Supplier Account Statement',
          headers: ['Date', 'Supplier', 'Event', 'Reference', 'Debit (LKR)', 'Credit (LKR)', 'Running Balance (LKR)', 'Payment Method', 'Recorded By', 'Note'],
          rows: supplierAccountStatementRows.map(row => [excelDate(row.date), row.supplierName, row.eventType, row.reference, row.debit, row.credit, row.balance, row.paymentMethod, row.recordedBy, row.note]),
          dateColumns: [0], moneyColumns: [4, 5, 6],
        },
        {
          name: 'Supplier Payable Ageing',
          headers: ['Age Band', 'Days Since GRN Receipt', 'Supplier', 'PO / GRN Reference', 'Supplier Invoice', 'Received Date', 'Invoice Total (LKR)', 'Linked Returns (LKR)', 'Linked Payments (LKR)', 'Outstanding (LKR)'],
          rows: supplierPayableAgeingRows.map(row => [row.ageBand, row.daysSinceReceived, row.supplierName, row.purchaseOrder, row.supplierInvoiceNo, excelDate(row.receivedAt), row.invoiceTotal, row.returnValue, row.linkedPayments, row.outstanding]),
          dateColumns: [5], numberColumns: [1], moneyColumns: [6, 7, 8, 9],
        },
        {
          name: 'Customer Sales Returns',
          headers: ['Customer', 'Sales Bills', 'Units Sold', 'Gross Sales (LKR)', 'Refund Events', 'Refund Amount (LKR)', 'Net Sales (LKR)', 'Credit Collections (LKR)', 'Current Outstanding (LKR)', 'Last Purchase', 'Last Collection'],
          rows: customerProfileRows.map(row => [row.customerName, row.salesBills, row.unitsSold, row.grossSales, row.refundEvents, row.refundAmount, row.netSales, row.creditCollections, row.currentOutstanding, excelDate(row.lastPurchaseAt), excelDate(row.lastCollectionAt)]),
          dateColumns: [9, 10], numberColumns: [1, 2, 4], moneyColumns: [3, 5, 6, 7, 8],
        },
        {
          name: 'Refund Reversal Audit',
          headers: ['Event Date', 'Event Type', 'Bill No', 'Customer', 'Bill Status', 'Refund (LKR)', 'Bill Value Reversed (LKR)', 'Cash Refund (LKR)', 'Credit Adjustment (LKR)', 'Payment Method', 'Actor', 'Requested By', 'Reviewed By', 'Reason', 'Branch Ref'],
          rows: refundAuditRows.map(row => [excelDate(row.eventDate), row.eventType, row.billNo, row.customerName, row.billStatus, row.refundAmount, row.billValueReversed, row.cashAmount, row.creditAmount, row.paymentMethod, row.actor, row.requestedBy, row.reviewedBy, row.reason, row.branchId]),
          dateColumns: [0], moneyColumns: [5, 6, 7, 8],
        },
        {
          name: 'Audit History',
          headers: ['Date & Time', 'User', 'Action', 'Entity', 'Details'],
          rows: auditHistoryRows.map(entry => [excelDate(entry.time), entry.user || '', entry.action || '', entry.entity || '', entry.details || '']),
          dateColumns: [0],
        },
        {
          name: 'Stock Adjustment Register',
          headers: ['Date', 'Product', 'Product ID', 'Event Type', 'Signed Quantity', 'Direction', 'Reference', 'Recorded By', 'Reason', 'Tracked Units'],
          rows: stockAdjustmentRows.map(row => [excelDate(row.date), row.productName, row.productId, row.eventType, row.quantity, row.direction, row.reference, row.by, row.reason, row.trackedUnitCount]),
          dateColumns: [0], numberColumns: [4, 9],
        },
        {
          name: 'Supplier Delivery Lead Time',
          headers: ['Supplier', 'PO Number', 'Supplier Invoice', 'PO Date', 'Received Date', 'Lead Days', 'Supplier Average Lead Days', 'Received Items', 'Received Value (LKR)', 'Processed By'],
          rows: supplierDeliveryRows.map(row => {
            const key = row.purchase.supplierId || row.purchase.supplierName || 'unknown';
            const stats = supplierDeliveryStats.get(key) || { totalDays: 0, orders: 0 };
            return [row.purchase.supplierName, row.purchase.poNo, row.purchase.supplierInvoiceNo || '', excelDate(row.orderDate), excelDate(row.receivedDate), row.leadDays, stats.orders ? Math.round((stats.totalDays / stats.orders) * 10) / 10 : 0, row.purchase.items.reduce((sum, item) => sum + (Number(item.qty) || 0), 0), row.purchase.total, row.purchase.processedBy || ''];
          }),
          dateColumns: [3, 4], numberColumns: [5, 6, 7], moneyColumns: [8],
        },
        {
          name: 'Supplier Purchasing Summary',
          headers: ['Supplier', 'Purchases', 'Received GRNs', 'Pending POs', 'Returns', 'Payments', 'Received Value (LKR)', 'Pending Value (LKR)', 'Return Value (LKR)', 'Payments (LKR)', 'Net Payable Movement (LKR)'],
          rows: supplierSummaryRows.map(row => [row.supplierName, row.purchaseCount, row.receivedCount, row.pendingCount, row.returnCount, row.paymentCount, row.receivedValue, row.pendingValue, row.returnValue, row.paymentValue, row.netPayableMovement]),
          numberColumns: [1, 2, 3, 4, 5], moneyColumns: [6, 7, 8, 9, 10],
        },
        {
          name: 'Quotation Conversion & Status',
          headers: ['Quote No', 'Created', 'Valid Until', 'Customer', 'Phone', 'Status', 'Lines', 'Units Quoted', 'Subtotal (LKR)', 'Discount (LKR)', 'Tax (LKR)', 'Total (LKR)', 'Converted Bill', 'Converted Sale Date', 'Created By'],
          rows: quotationRows.map(row => [
            row.quoteNo, excelDate(row.createdAt), excelDate(row.validUntil), row.customerName,
            row.customerPhone || '', tReport(row.status.toUpperCase(), language), row.lineCount, row.unitsQuoted,
            safeNumber(row.subtotal), safeNumber(row.discount), safeNumber(row.tax), safeNumber(row.total),
            row.convertedBillNo || '', excelDate(row.convertedAt), row.createdBy || '',
          ]),
          dateColumns: [1, 2, 13], numberColumns: [6, 7], moneyColumns: [8, 9, 10, 11],
        },
        {
          name: 'Exchange & Return Register',
          headers: ['Exchange No', 'Event Date', 'Original Bill', 'Customer', 'Reason', 'Returned Items', 'Returned Units', 'Cash Refund (LKR)', 'Additional Amount (LKR)', 'Recorded By', 'Cashier ID', 'Branch ID'],
          rows: exchangeRegisterRows.map(row => [
            row.exchangeNo, excelDate(row.date), row.billNo, row.customerName, row.reason,
            row.returnedItems, row.returnedUnits, safeNumber(row.cashRefund), safeNumber(row.additionalAmount),
            row.recordedBy, row.cashierId, row.branchId,
          ]),
          dateColumns: [1], numberColumns: [6], moneyColumns: [7, 8],
        },
        {
          name: 'Held Sales Register',
          headers: ['Held At', 'Hold Label', 'Customer', 'Salesman', 'Items', 'Units Held', 'Item Lines', 'Line Value Before Cart Adjustments (LKR)', 'Cart Discount', 'Discount Mode', 'Tax %', 'Shipping (LKR)', 'Hold Age (Hours)'],
          rows: heldSalesRows.map(row => [
            excelDate(row.heldAt), row.holdLabel, row.customerName, row.salesmanName,
            row.itemCount, row.unitsHeld, row.linesDescription || '',
            row.lineValueBeforeCartAdjustments === null ? null : safeNumber(row.lineValueBeforeCartAdjustments),
            row.cartDiscountMode === 'pct' ? row.cartDiscount + '%' : safeNumber(row.cartDiscount),
            row.cartDiscountMode === 'pct' ? tReport('Percent', language) : tReport('LKR', language),
            safeNumber(row.taxPct), safeNumber(row.shipping), row.ageHours,
          ]),
          dateColumns: [0], numberColumns: [4, 5, 10, 12], moneyColumns: [7, 8, 11],
        },
        {
          name: 'Future Planning Alerts',
          headers: ['Alert', 'Product', 'SKU', 'Category', 'Current Stock', 'Units Sold', 'Stock Cover Days', 'Suggested Reorder Qty', 'Unit Cost (LKR)', 'Estimated Reorder Cash (LKR)', 'Confidence', 'Confidence Reason'],
          rows: planningAlertRows.map(({ alert, row }) => [alert, row.name, row.sku, row.category, row.currentStock, row.unitsSold, row.daysOfStockCover, row.suggestedReorderQty, row.unitCost, row.estimatedCashToReorder, row.confidence, row.confidenceReason]),
          numberColumns: [4, 5, 6, 7], moneyColumns: [8, 9],
        },
      ];

      const outputSheets = language === 'si' ? sheets.map(sheet => ({ ...sheet, name: tReport(sheet.name, language), headers: sheet.headers.map(header => tReport(header, language)) })) : sheets;
      const blob = createReportWorkbookBlob(outputSheets);
      downloadXlsx(blob, `nexfix-report-${rangeDayKey(from)}_to_${rangeDayKey(to)}.xlsx`);
    } catch (error) {
      console.error('[Nexfix Reports] Excel export failed:', error);
      setXlsxError('Excel export could not be completed. Please use CSV or Print / Save PDF for now.');
    }
  };

  const reportGroups = [
    { title: 'Sales & Billing', description: 'Sales by date, product, bill, cashier, payment method and customer returns', items: [
      { label: 'Date Wise Sales', detail: 'Daily sales totals for a selected date range', path: '/reports/view/date-wise-sales', permission: 'page:reports', icon: CalendarDays },
      { label: 'Sales Period Comparison', detail: 'Compare sales, refunds, bills, units and recorded gross profit with the previous equal-length period', path: '/reports/view/sales-period-comparison', permission: 'page:reports', icon: GitCompareArrows },
      { label: 'Item Wise Sales', detail: 'Quantity, sales value and cost by product', path: '/reports/view/item-wise-sales', permission: 'page:reports', icon: PackageCheck },
      { label: 'Item Sales (Date Range)', detail: 'Product sales between selected dates', path: '/reports/view/item-sales-date-range', permission: 'page:reports', icon: CalendarDays },
      { label: 'Category Wise Sales', detail: 'Sales totals grouped by product category', path: '/reports/view/category-wise-sales', permission: 'page:reports', icon: Boxes },
      { label: 'Cashier Performance', detail: 'Bills, units, sales and recorded profit by cashier', path: '/reports/view/cashier-wise-sales', permission: 'page:reports', icon: Users },
      { label: 'Staff Performance Comparison', detail: 'Compare cashier sales, recorded profit and refund activity year over year', path: '/reports/view/cashier-period-comparison', permission: 'page:reports', icon: GitCompareArrows },
      { label: 'Payment Breakdown', detail: 'Cash, card, bank, online transfer, mobile and credit payment totals', path: '/reports/view/payment-breakdown', permission: 'page:reports', icon: Wallet },
      { label: 'Sales by Hour', detail: 'Find the busiest hours using completed bills', path: '/reports/view/sales-by-hour', permission: 'page:reports', icon: CalendarDays },
      { label: 'Quotation Conversion & Status', detail: 'Track quote values, validity, status and converted invoice references by quote date', path: '/reports/view/quotation-conversion', permission: 'page:reports', icon: FileSpreadsheet },
      { label: 'Held Sales Register', detail: 'Review active parked carts, their items, customer, estimated line value and age', path: '/reports/view/held-sales-register', permission: 'page:reports', icon: ClipboardList },
      { label: 'Exchange & Return Register', detail: 'Review exchange events, returned quantities, refunds and any recorded additional amounts by event date', path: '/reports/view/exchange-register', permission: 'page:reports', icon: RotateCcw },
      { label: 'Invoice Wise Sales', detail: 'Search bills, view invoices and reprint receipts', path: '/sales', permission: 'page:sales', icon: ReceiptText },
      { label: 'Returns', detail: 'Review customer exchanges and return history', path: '/exchanges', permission: 'page:exchanges', icon: RotateCcw },
    ]},
    { title: 'Profit & Finance', description: 'Gross profit, operating expenses, net operating result and financial snapshots', items: [
      { label: 'Item Wise Profits', detail: 'Gross profit grouped by product', path: '/reports/view/item-wise-profits', permission: 'page:reports', icon: TrendingUp },
      { label: 'Date Wise Profits', detail: 'Recorded profit grouped by sale date', path: '/reports/view/date-wise-profits', permission: 'page:reports', icon: CalendarDays },
      { label: 'Profit & Loss Summary', detail: 'Recorded gross profit less recorded shop expenses, with daily breakdown', path: '/reports/view/profit-and-loss', permission: 'page:reports', icon: Wallet },
      { label: 'Recorded Tax Summary', detail: 'Saved tax amounts by bill and date; operational summary, not a VAT return', path: '/reports/view/recorded-tax-summary', permission: 'page:reports', icon: ReceiptText },
      { label: 'Sales & Profit Analytics', detail: 'Charts and trends for the selected reporting period', path: '#analytics', permission: 'page:reports', icon: TrendingUp, current: true },
      { label: 'Sales & Profit Outlook', detail: '30/60/90-day baseline bill-total (ex tax) and recorded gross-profit outlook from 180 days of sales history', path: '/reports/view/sales-profit-forecast', permission: 'page:reports', icon: TrendingUp },
      { label: 'Salesman Performance & Commission', detail: 'Bill-wise salesman sales, saved commission rates and estimated commission; not payroll', path: '/salesman-commission', permission: 'page:reports', icon: Users },
      { label: 'Balance Sheet Overview', detail: 'Limited POS balance snapshot — not a full accounting statement', path: '/reports/view/balance-overview', permission: 'page:reports', icon: Landmark },
      { label: 'Expenses Report', detail: 'Review expenses, categories and payment methods', path: '/expenses', permission: 'page:expenses', icon: CreditCard },
      { label: 'Expense Detail', detail: 'Expense records by category, method, staff and branch', path: '/reports/view/expense-detail', permission: 'page:reports', icon: CreditCard },
    ]},
    { title: 'Inventory & Stock', description: 'Current quantities, low stock, expiry, stock movement and tracked units', items: [
      { label: 'Stock Balance', detail: 'Current products, quantities and stock values', path: '/inventory', permission: 'page:inventory', icon: Boxes },
      { label: 'Item Wise Stock', detail: 'Stock quantity and value for each product', path: '/reports/view/item-wise-stock', permission: 'page:reports', icon: PackageCheck },
      { label: 'Expired Items', detail: 'Tracked units whose recorded expiry date has passed', path: '/reports/view/expired-items', permission: 'page:reports', icon: AlertTriangle },
      { label: 'Low Stock Items', detail: 'Products at or below their reorder level', path: '/low-stock', permission: 'page:reports', icon: AlertTriangle },
      { label: 'Future Stock & Demand Planning', detail: '30/60/90-day demand run-rate, stock cover, reorder suggestions and confidence', path: '/reports/view/future-planning', permission: 'page:reports', icon: TrendingUp },
      { label: 'Item Tracking', detail: 'Find IMEI, serial number and tracked unit status', path: '/units', permission: 'page:units', icon: Smartphone },
      { label: 'Stock Movement History', detail: 'Receipts, sales, returns and manual stock adjustments', path: '/reports/view/inventory-movements', permission: 'page:inventory', icon: ClipboardList },
      { label: 'Stock Adjustment Register', detail: 'Signed manual stock changes and tracked-unit deletions from the immutable ledger', path: '/reports/view/stock-adjustment-register', permission: 'page:reports', icon: ClipboardList },
    ]},
    { title: 'Purchases & Suppliers', description: 'GRNs, supplier purchases, returns, payments and delivery lead times', items: [
      { label: 'GRN Reports', detail: 'Received and pending goods-received records', path: '/grn-report', permission: 'page:purchases', icon: ClipboardList },
      { label: 'GRN And Selling Reports', detail: 'Compare received quantities, sold quantities and current stock', path: '/reports/view/grn-selling', permission: 'page:reports', icon: GitCompareArrows },
      { label: 'Supplier Wise Sales', detail: 'Sales and gross profit grouped by product supplier', path: '/reports/view/supplier-wise-sales', permission: 'page:reports', icon: HandCoins },
      { label: 'Supplier Purchase History', detail: 'Received GRNs, purchased quantities and recorded payments', path: '/reports/view/supplier-purchase-history', permission: 'page:purchases', icon: HandCoins },
      { label: 'Supplier Delivery Lead Time', detail: 'Actual days from purchase order to recorded receipt; no promised-date SLA', path: '/reports/view/supplier-delivery-lead-time', permission: 'page:purchases', icon: CalendarDays },
      { label: 'Supplier Payable Ageing', detail: 'Open received invoices by GRN age using invoice-linked returns and payments', path: '/reports/view/supplier-payable-ageing', permission: 'page:purchases', icon: CalendarX2 },
      { label: 'Supplier Account Statement', detail: 'Opening balance, GRN purchases, returns, payments and running balance', path: '/reports/view/supplier-account-statement', permission: 'page:purchases', icon: FileSpreadsheet },
      { label: 'Supplier Returns', detail: 'Debit notes and goods returned to suppliers', path: '/purchase-return-report', permission: 'page:purchases', icon: RotateCcw },
      { label: 'Supplier Payments', detail: 'Supplier payments and outstanding balances', path: '/supplier-payments', permission: 'page:suppliers', icon: Wallet },
    ]},
    { title: 'Customers & Credit', description: 'Customer sales, outstanding credit, collections and account statements', items: [
      { label: 'Member Wise Sales', detail: 'Sales grouped by customer or walk-in member', path: '/reports/view/member-wise-sales', permission: 'page:reports', icon: Users },
      { label: 'Customer Credit Outstanding', detail: 'Open credit invoices after recorded settlement allocations', path: '/reports/view/customer-credit-outstanding', permission: 'page:reports', icon: Wallet },
      { label: 'Customer Credit Ageing', detail: 'Outstanding invoices grouped by days since invoice (not contractual overdue days)', path: '/reports/view/customer-credit-ageing', permission: 'page:reports', icon: CalendarX2 },
      { label: 'Customer Account Statement', detail: 'Chronological invoice and credit-collection activity; search by customer or bill', path: '/reports/view/customer-statement', permission: 'page:reports', icon: FileSpreadsheet },
      { label: 'Customer Credit Collections', detail: 'Collection history, payment methods, linked invoices and collectors', path: '/reports/view/customer-credit-collections', permission: 'page:reports', icon: HandCoins },
      { label: 'Customer Sales & Returns Profile', detail: 'Customer sales, refunds, credit collections and current outstanding', path: '/reports/view/customer-sales-returns', permission: 'page:reports', icon: Users },
    ]},
    { title: 'Repairs & Warranty', description: 'Repair jobs, parts usage, warranty claims and device history', items: [
      { label: 'Repair Operations', detail: 'Job status, technician, device trace and turnaround time', path: '/reports/view/repair-operations', permission: 'page:reports', icon: Wrench },
      { label: 'Repair Parts Consumption', detail: 'Actual stock deductions by repair job, device, IMEI and technician', path: '/reports/view/repair-parts-consumption', permission: 'page:reports', icon: Wrench },
      { label: 'Warranty Claims', detail: 'Claim history, resolution and closure time', path: '/reports/view/warranty-claims', permission: 'page:reports', icon: ShieldCheck },
      { label: 'Warranty Expiry', detail: 'Tracked units with upcoming or expired warranty dates', path: '/reports/view/warranty-expiry', permission: 'page:reports', icon: ShieldCheck },
      { label: 'IMEI / Serial Trace', detail: 'Device unit history from receipt through sale and warranty', path: '/reports/view/imei-serial-trace', permission: 'page:reports', icon: Smartphone },
    ]},
    { title: 'Cash, Security & Audit', description: 'Cashier close, approvals, refund review and recorded POS activity', items: [
      { label: 'Day End Reports', detail: 'Cashier sign-offs and tender breakdown', path: '/day-close-report', permission: 'page:reports', adminOnly: true, icon: ReceiptText },
      { label: 'Cash Session Reconciliation', detail: 'Opening float, expected cash, closing cash and variance', path: '/reports/view/day-end-reconciliation', permission: 'page:reports', icon: ClipboardList },
      { label: 'Discount & Price Override Review', detail: 'Review bill discounts, line discounts and recorded price overrides by cashier', path: '/reports/view/discount-override-review', permission: 'page:reports', icon: ShieldCheck },
      { label: 'Refund & Reversal Audit', detail: 'Refund events, reversal requests, bill value, cash/credit split and reviewer trail', path: '/reports/view/refund-reversal-audit', permission: 'page:reports', icon: ShieldCheck },
      { label: 'Audit History', detail: 'Recorded POS actions by date, user, action and entity', path: '/reports/view/audit-history', permission: 'page:reports', icon: ShieldCheck },
    ]},
  ];

  const canOpenReportItem = (item: (typeof reportGroups)[number]['items'][number]) => {
    const adminOnlyView = ('adminOnly' in item && item.adminOnly) || item.path.startsWith('/reports/view/');
    return adminOnlyView ? user?.role === 'admin' : can(item.permission || 'page:reports');
  };

  const [reportSearch, setReportSearch] = useState('');
  const deferredReportSearch = useDeferredValue(reportSearch);
  const [activeReportCategory, setActiveReportCategory] = useState('All Reports');
  const [favoriteReports, setFavoriteReports] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem('nexfix_report_favorites_v1') || '[]');
      return Array.isArray(saved) ? saved.filter((value): value is string => typeof value === 'string').slice(0, 100) : [];
    } catch { return []; }
  });
  const toggleFavorite = (path: string) => setFavoriteReports(current => {
    const next = current.includes(path) ? current.filter(value => value !== path) : [...current, path].slice(-100);
    try { localStorage.setItem('nexfix_report_favorites_v1', JSON.stringify(next)); } catch { /* local storage may be unavailable */ }
    return next;
  });
  const availableReportGroups = reportGroups.map(group => ({
    ...group,
    items: group.items.filter(canOpenReportItem),
  })).filter(group => group.items.length > 0);
  const query = deferredReportSearch.trim().toLocaleLowerCase();
  const visibleReportGroups = availableReportGroups
    .filter(group => activeReportCategory === 'All Reports' || group.title === activeReportCategory)
    .map(group => ({
      ...group,
      items: group.items.filter(item => !query || [
        item.label, tReport(item.label, 'si'), item.detail, tReport(item.detail, 'si'),
        group.title, tReport(group.title, 'si'),
      ].join(' ').toLocaleLowerCase().includes(query)),
    }))
    .filter(group => group.items.length > 0);
  const favoriteItems = availableReportGroups.flatMap(group => group.items)
    .filter(item => favoriteReports.includes(item.path));
  const availableReportCount = availableReportGroups.reduce((sum, group) => sum + group.items.length, 0);
  const renderReportCard = (item: (typeof reportGroups)[number]['items'][number]) => {
    const Icon = item.icon;
    const favorite = favoriteReports.includes(item.path);
    return (
      <div key={item.path} className="flex items-stretch gap-1 rounded-xl border border-line bg-raised/60 p-1 transition-colors hover:border-violet-500/50">
        <button type="button" onClick={() => ('current' in item && item.current) ? document.getElementById('reports-analytics')?.scrollIntoView({ behavior: 'smooth', block: 'start' }) : navigate(item.path)}
          className="group flex min-w-0 flex-1 items-center gap-3 rounded-lg p-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-violet-500/10 text-violet-600"><Icon size={19} /></span>
          <span className="min-w-0 flex-1"><span className="block text-sm font-bold text-ink">{tReport(item.label, language)}</span><span className="mt-1 block text-xs leading-relaxed text-sub">{tReport(item.detail, language)}</span></span>
          <ArrowRight size={16} className="shrink-0 text-faint transition-transform group-hover:translate-x-1" />
        </button>
        <button type="button" onClick={() => toggleFavorite(item.path)} aria-pressed={favorite}
          aria-label={(favorite ? 'Remove favorite: ' : 'Add favorite: ') + item.label}
          title={favorite ? 'Remove from favorites' : 'Add to favorites'}
          className="self-center rounded-lg p-2 text-amber-500 hover:bg-amber-500/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500">
          <Star size={17} fill={favorite ? 'currentColor' : 'none'} />
        </button>
      </div>
    );
  };

  return (
    <div className="report-print">
      <div className="flex flex-wrap items-start justify-between gap-4 mb-6">
        <div>
          <Badge tone="violet" className="uppercase mb-2"><BarChart3 size={11} /> Analytics</Badge>
          <h1 className="text-[26px] sm:text-3xl font-extrabold text-ink tracking-tight">{tReport('Reports & Analytics', language)}</h1>
          <p className="text-sm text-sub mt-1">Sales, profit, inventory insights with date picker</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <PageBackButton fallbackTo="/dashboard" />
          <div className="inline-flex rounded-lg border border-line p-1" aria-label="Report language"><button type="button" className={'px-2 py-1 text-xs rounded ' + (language === 'en' ? 'bg-violet-600 text-white' : 'text-sub')} onClick={() => setLanguage('en')}>English</button><button type="button" className={'px-2 py-1 text-xs rounded ' + (language === 'si' ? 'bg-violet-600 text-white' : 'text-sub')} onClick={() => setLanguage('si')}>සිංහල</button></div>
          <ReportPrintButton />
          <button className="btn btn-outline-emerald bg-surface" onClick={exportCsv}>
            <Download size={15} /> Export CSV
          </button>
          {user?.role === 'admin' && (
            <button className="btn btn-outline bg-surface" onClick={exportExcel} disabled={customRangeError || Boolean(customCompareError)}>
              <FileSpreadsheet size={15} /> Export Excel
            </button>
          )}
        </div>
      </div>
      {xlsxError && <p className="text-xs text-red-500 mb-3" role="alert">{xlsxError}</p>}

      {user?.role === 'admin' && (
        <section className="card p-5 mb-6 no-print" aria-label="Report Center">
          <div className="flex flex-wrap items-end justify-between gap-2 mb-4">
            <div><h2 className="text-lg font-extrabold text-ink">{tReport('Report Center', language)}</h2><p className="text-sm text-sub mt-1">{tReport('Choose a section to open the report or business records you need.', language)}</p></div>
            <Badge tone="blue">{availableReportCount} {tReport('available report links', language)}</Badge>
          </div>
          <label className="relative mb-4 block">
            <Search size={17} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
            <input value={reportSearch} onChange={event => setReportSearch(event.target.value)} placeholder={tReport('Search reports by name, topic or keyword...', language)}
              aria-label={tReport('Search reports by name, topic or keyword...', language)}
              className="input w-full pl-10 pr-10" />
            {reportSearch && <button type="button" onClick={() => setReportSearch('')} aria-label="Clear report search" className="absolute right-3 top-1/2 -translate-y-1/2 text-faint hover:text-ink">×</button>}
          </label>
          <div className="flex flex-wrap gap-2 mb-5" aria-label="Report categories">
            <button type="button" onClick={() => setActiveReportCategory('All Reports')} aria-pressed={activeReportCategory === 'All Reports'}
              className={'rounded-full border px-3 py-1.5 text-xs font-semibold ' + (activeReportCategory === 'All Reports' ? 'border-violet-500 bg-violet-500/10 text-violet-700' : 'border-line text-sub')}>
              {tReport('All Reports', language)} · {availableReportCount}
            </button>
            {availableReportGroups.map(group => (
              <button key={group.title} type="button" onClick={() => setActiveReportCategory(group.title)} aria-pressed={activeReportCategory === group.title}
                className={'rounded-full border px-3 py-1.5 text-xs font-semibold ' + (activeReportCategory === group.title ? 'border-violet-500 bg-violet-500/10 text-violet-700' : 'border-line text-sub')}>
                {tReport(group.title, language)} · {group.items.length}
              </button>
            ))}
          </div>
          {favoriteItems.length > 0 && !deferredReportSearch && activeReportCategory === 'All Reports' && (
            <section className="mb-5 rounded-xl border border-amber-400/40 bg-amber-400/5 p-4">
              <div className="mb-3 flex items-center gap-2"><Star size={16} className="text-amber-500" fill="currentColor" /><h3 className="text-sm font-bold text-ink">{tReport('Pinned Reports', language)}</h3><span className="text-xs text-faint">({favoriteItems.length})</span></div>
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2">{favoriteItems.map(renderReportCard)}</div>
            </section>
          )}
          <div className="space-y-3">
            {visibleReportGroups.map(group => (
              <details key={group.title} open={Boolean(deferredReportSearch) || activeReportCategory === group.title}
                className="rounded-xl border border-line p-3">
                <summary className="flex cursor-pointer list-none items-center gap-3 rounded-lg px-2 py-2 hover:bg-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500">
                  <span className="min-w-0 flex-1"><span className="block text-sm font-extrabold text-ink">{tReport(group.title, language)}</span><span className="mt-0.5 block text-xs text-sub">{tReport(group.description, language)}</span></span>
                  <Badge>{group.items.length} {tReport('reports', language)}</Badge>
                </summary>
                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2 pt-3">{group.items.map(renderReportCard)}</div>
              </details>
            ))}
            {visibleReportGroups.length === 0 && <div className="rounded-xl border border-dashed border-line p-6 text-center text-sm text-sub">{tReport('No reports match your search.', language)}</div>}
          </div>
          <p className="mt-4 text-xs text-sub">Detailed report views are Admin-only until server-enforced branch-level report isolation is verified.</p>
        </section>
      )}

      {/* ============ machine performance ============ */}
      <div className={machineRows.length > 0 ? 'card p-5 mb-6' : 'card px-5 py-3 mb-6'}>
        {machineRows.length === 0 ? (
          <div className="flex items-center justify-between gap-3 text-sm">
            <span className="font-semibold text-ink">Machine Performance</span>
            <span className="text-xs text-faint">No machine sales in this period.</span>
          </div>
        ) : (
          <>
            <div className="flex items-center justify-between gap-3 mb-4">
              <div>
                <h2 className="text-base font-extrabold text-ink">Machine Performance</h2>
                <p className="text-xs text-sub mt-1">Sales, income and gross profit by POS terminal</p>
              </div>
              <Badge tone="blue">{machineRows.length} machine{machineRows.length === 1 ? '' : 's'}</Badge>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[620px] text-sm">
                <thead><tr className="text-left text-[10px] uppercase tracking-wider text-faint border-b border-line">
                  <th className="py-2 pr-3">Machine</th><th className="py-2 pr-3">Bills</th><th className="py-2 pr-3">Sales / Income</th><th className="py-2">Gross Profit</th>
                </tr></thead>
                <tbody>{machineRows.map(row => (
                  <tr key={row.id} className="border-b border-line last:border-0">
                    <td className="py-3 pr-3"><div className="font-bold text-ink">{row.name}</div><div className="text-[10px] text-faint num">{row.id}</div></td>
                    <td className="py-3 pr-3 num">{fmtNum(row.bills)}</td>
                    <td className="py-3 pr-3 num font-semibold">{fmtRs(row.revenue)}</td>
                    <td className="py-3 num font-semibold text-emerald-600">{fmtRs(row.profit)}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          </>
        )}
      </div>

      <div id="reports-analytics" className="scroll-mt-4" />
      {/* ============ date filter + compare panel ============ */}
      <div className="card p-5 mb-6">
        {/* primary quick tabs */}
        <span className="block text-[10px] font-extrabold tracking-[0.14em] text-faint uppercase mb-2.5 flex items-center gap-1.5">
          <CalendarDays size={12} /> Quick Period
        </span>
        <div className="inline-flex flex-wrap gap-1 bg-raised border border-line rounded-2xl p-1 mb-3">
          {PRIMARY.map(q => (
            <button
              key={q.key}
              onClick={() => setPeriod(q.key)}
              className={`px-4 sm:px-5 py-2 rounded-xl text-[13px] font-bold transition-all ${
                period === q.key ? 'bg-violet-600 text-white shadow-md shadow-violet-600/30' : 'text-sub hover:text-ink'
              }`}
            >
              {q.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          {MORE.map(q => (
            <button
              key={q.key}
              onClick={() => setPeriod(q.key)}
              className={`px-3.5 py-1.5 rounded-xl text-[12px] font-semibold transition-all border ${
                period === q.key ? 'bg-violet-600 text-white border-violet-600 shadow-md shadow-violet-600/25' : 'bg-raised text-sub border-line hover:text-ink'
              }`}
            >
              {q.label}
            </button>
          ))}
        </div>

        {period === 'custom' && (
          <div className="flex flex-wrap items-end gap-3 mt-4">
            <div>
              <span className="block text-[10px] font-bold tracking-wider uppercase text-sub mb-1.5">From</span>
              <DatePicker value={custom.from} onChange={v => v && setCustom(c => ({ ...c, from: v }))} />
            </div>
            <ArrowRight size={15} className="text-faint mb-3" />
            <div>
              <span className="block text-[10px] font-bold tracking-wider uppercase text-sub mb-1.5">To</span>
              <DatePicker value={custom.to} onChange={v => v && setCustom(c => ({ ...c, to: v }))} />
            </div>
            {customRangeError && <p className="w-full text-[11px] text-rose-600">From date is after To date; the displayed range is normalized.</p>}
          </div>
        )}

        {/* compare with */}
        <div className="mt-5 pt-4 border-t border-line">
          <span className="block text-[10px] font-extrabold tracking-[0.14em] text-faint uppercase mb-2.5 flex items-center gap-1.5">
            <GitCompareArrows size={12} /> Compare With
          </span>
          {period === 'all' ? (
            <p className="text-[11.5px] text-faint">Comparison is disabled for All Time because it has no fixed duration.</p>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                {([
                  { k: 'none', label: 'Off' },
                  { k: 'previous', label: 'Previous period' },
                  { k: 'lastmonth', label: 'Same period last month' },
                  { k: 'lastyear', label: 'Same period last year' },
                  { k: 'custom', label: 'Custom range' },
                ] as { k: CompareMode; label: string }[]).map(o => (
                  <button key={o.k} onClick={() => setCompareMode(o.k)}
                    className={`px-3.5 py-1.5 rounded-xl text-[12px] font-semibold transition-all border ${compareMode === o.k ? 'bg-sky-500 text-white border-sky-500 shadow-md shadow-sky-500/25' : 'bg-raised text-sub border-line hover:text-ink'}`}>
                    {o.label}
                  </button>
                ))}
              </div>
              {compareMode === 'custom' && (
                <div className="flex flex-wrap items-end gap-3 mt-3.5">
                  <div><span className="block text-[10px] font-bold tracking-wider uppercase text-sub mb-1.5">Compare from</span><DatePicker value={compareFrom} onChange={setCompareFrom} label="mm/dd/yyyy" /></div>
                  <ArrowRight size={15} className="text-faint mb-3" />
                  <div><span className="block text-[10px] font-bold tracking-wider uppercase text-sub mb-1.5">Compare to</span><DatePicker value={compareTo} onChange={setCompareTo} label="mm/dd/yyyy" /></div>
                  {customCompareError && <p className="w-full text-[11px] text-rose-600">Compare From is after Compare To; the range is normalized.</p>}
                </div>
              )}
            </>
          )}

          {/* showing strip */}
          <div className="sticky top-0 z-20 -mx-5 px-5 py-3 mt-4 border-y border-line bg-surface/95 backdrop-blur text-[12px]">
            <div className="flex flex-wrap gap-x-6 gap-y-1.5">
              <span><b className="text-violet-600">A:</b> {quickLabel(period)} · <span className="num">{rangeText}</span> · {businessTimezone} · {durationA} day{durationA === 1 ? '' : 's'}</span>
              {compareRange && <span><b className="text-sky-600">B:</b> {compareLabel} · <span className="num">{compareText}</span> · {durationB} day{durationB === 1 ? '' : 's'}</span>}
            </div>
          </div>
        </div>
      </div>

      {/* ============ empty / data ============ */}
      {salesA.length === 0 ? (
        <div className="card mb-6">
          <EmptyState
            icon={<CalendarX2 size={26} />}
            title="No data available for the selected period"
            sub="Try another quick filter, or pick a different range — sales will appear here as soon as they exist in this window."
          />
        </div>
      ) : null}

      {/* KPI cards with comparison deltas */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4 mb-5">
        {cards.map(c => {
          const d = comparing && c.b !== null ? delta(c.a, c.b) : null;
          const absoluteDiff = comparing && c.b !== null ? diff(c.a, c.b) : null;
          return (
            <div key={c.label} className="card p-5">
              <div className="flex items-start justify-between">
                <div className="kpi-label text-sub">{c.label}</div>
                <span className={`w-9 h-9 rounded-xl bg-gradient-to-br ${c.tint} text-white flex items-center justify-center shadow-md`}>
                  <c.icon size={16} />
                </span>
              </div>
              <div className="num text-[22px] font-extrabold text-ink mt-2">
                {c.plain ? fmtNum(c.a) : fmtRs(c.a)}
              </div>
              {comparing && c.b !== null && (
                <div className="mt-1.5">
                  <div className="text-[9px] uppercase tracking-wider text-faint font-bold">Period B</div>
                  <div className="num text-[18px] font-extrabold text-sky-600">{c.plain ? fmtNum(c.b) : fmtRs(c.b)}</div>
                  <div className="flex flex-wrap items-center gap-1.5 mt-1">
                    <Badge tone={d === null ? 'slate' : d > 0 ? 'emerald' : d < 0 ? 'rose' : 'slate'} className="num !text-[10px]">{d === null ? 'N/A' : <>{d > 0 ? <ArrowUpRight size={10} /> : d < 0 ? <ArrowDownRight size={10} /> : <Minus size={10} />}{d > 0 ? '+' : ''}{d}%</>}</Badge>
                    <span className="text-[10.5px] text-faint num">Δ {c.plain ? fmtNum(absoluteDiff!) : fmtRs(absoluteDiff!, false)}</span>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* side-by-side period summary */}
      {comparing && (
        <div className="grid grid-cols-1 md:grid-cols-[1fr_auto_1fr] gap-3 items-stretch mb-5">
          <PeriodCard
            dot="bg-violet-500" name={`${quickLabel(period)} · selected`} range={rangeText}
            revenue={A.revenue} profit={A.profit} bills={A.bills} tone="violet"
            empty={salesA.length === 0}
          />
          <div className="hidden md:flex flex-col items-center justify-center px-2">
            <span className="w-9 h-9 rounded-xl bg-raised border border-line flex items-center justify-center text-faint"><GitCompareArrows size={16} /></span>
            {(() => {
              const d = delta(A.revenue, B.revenue);
              return <Badge tone={d === null ? 'slate' : d >= 0 ? 'emerald' : 'rose'} className="num mt-2">
                {d === null ? 'N/A' : `${d >= 0 ? '+' : ''}${d}%`}
              </Badge>;
            })()}
          </div>
          <PeriodCard
            dot="bg-sky-500" name={compareMode === 'previous' ? 'Previous period' : 'Custom period'} range={compareText}
            revenue={B.revenue} profit={B.profit} bills={B.bills} tone="blue"
            empty={salesB.length === 0}
          />
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-5 mb-5">
        {/* revenue trend */}
        <div className="card p-5 xl:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
            <h3 className="font-bold text-ink">Daily Comparison</h3>
            <div className="flex items-center gap-3 text-[10.5px] font-semibold text-sub">
              <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm bg-violet-500" /> Revenue</span>
              <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm bg-emerald-500" /> Profit</span>
              {comparing && <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded-sm bg-sky-400" /> Compare dashed</span>}
            </div>
          </div>
          <div className="flex gap-2 mb-2"><button onClick={() => setChartMetric('revenue')} className={`px-2.5 py-1 rounded-lg text-[10px] font-bold border ${chartMetric === 'revenue' ? 'bg-violet-600 text-white border-violet-600' : 'bg-raised text-sub border-line'}`}>Revenue</button><button onClick={() => setChartMetric('profit')} className={`px-2.5 py-1 rounded-lg text-[10px] font-bold border ${chartMetric === 'profit' ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-raised text-sub border-line'}`}>Profit</button></div><p className="text-xs text-faint mb-4">Daily performance across selected period</p>
          {salesA.length === 0 ? (
            <p className="text-sm text-faint text-center py-20">No data available for the selected period</p>
          ) : (
            <div className="h-[260px]">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={dailyChart} margin={{ left: 4, right: 8, top: 4 }}>
                  <defs>
                    <linearGradient id="rev" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#8b5cf6" stopOpacity={0.35} />
                      <stop offset="100%" stopColor="#8b5cf6" stopOpacity={0.02} />
                    </linearGradient>
                    <linearGradient id="pro" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#10b981" stopOpacity={0.3} />
                      <stop offset="100%" stopColor="#10b981" stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 6" stroke="rgba(130,135,170,0.22)" vertical={false} />
                  <XAxis dataKey="d" tick={{ fontSize: 10, fill: '#9397b8' }} tickLine={false} axisLine={false} interval="preserveStartEnd" />
                  <YAxis tick={{ fontSize: 10, fill: '#9397b8' }} tickLine={false} axisLine={false} width={54}
                    tickFormatter={v => (v >= 1000 ? `${Math.round(v / 1000)}k` : String(v))} />
                  <Tooltip contentStyle={tipStyle} formatter={fmtTip} />
                  {comparing && (
                    <Area type="monotone" dataKey={chartMetric === 'revenue' ? 'compareRevenue' : 'compareProfit'} stroke="#38bdf8" strokeWidth={2} strokeDasharray="6 4" fill="transparent" name={`B ${chartMetric === 'revenue' ? 'Revenue' : 'Profit'}`} />
                  )}
                  <Area type="monotone" dataKey={chartMetric} stroke={chartMetric === 'revenue' ? '#8b5cf6' : '#10b981'} strokeWidth={2.4} fill={chartMetric === 'revenue' ? 'url(#rev)' : 'url(#pro)'} name={`A ${chartMetric === 'revenue' ? 'Revenue' : 'Profit'}`} />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        {/* payment split */}
        <div className="card p-5">
          <h3 className="font-bold text-ink mb-1">Payment Methods</h3>
          <p className="text-xs text-faint mb-2">Share of revenue · selected period</p>
          {paySplit.length === 0 ? (
            <p className="text-sm text-faint text-center py-16">No data available for the selected period</p>
          ) : (
            <>
              <div className="h-[220px]">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie data={paySplit} dataKey="value" nameKey="name" innerRadius={52} outerRadius={78} paddingAngle={3} strokeWidth={0}>
                      {paySplit.map((_, i) => <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />)}
                    </Pie>
                    <Tooltip contentStyle={tipStyle} formatter={fmtTip} />
                    <Legend iconSize={8} formatter={(v: string) => <span style={{ fontSize: 11, color: '#9397b8' }}>{v}</span>} />
                  </PieChart>
                </ResponsiveContainer>
              </div>
              <div className="space-y-1.5 mt-2">
                {paySplit.map((p, i) => {
                  const Icon = PAY_ICON[p.name.toLowerCase()] || Bank;
                  return (
                    <div key={p.name} className="flex items-center justify-between text-[12px]">
                      <span className="flex items-center gap-2 text-sub font-medium">
                        <span className="w-2 h-2 rounded-full" style={{ background: PIE_COLORS[i % PIE_COLORS.length] }} />
                        <Icon size={12} className="text-faint" /> {p.name}
                      </span>
                      <span className="num font-bold text-ink">{fmtRs(p.value, false)}</span>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>

      {comparing && (
        <div className="card p-5 mb-5 overflow-x-auto">
          <h3 className="font-bold text-ink mb-3">Period Comparison</h3>
          <table className="w-full min-w-[680px] text-sm"><thead><tr className="text-left text-[10px] uppercase tracking-wider text-faint border-b border-line"><th className="py-2">Metric</th><th className="py-2">Period A</th><th className="py-2">Period B</th><th className="py-2">Diff</th><th className="py-2">%</th></tr></thead>
            <tbody>{[['Revenue',A.revenue,B.revenue],['Profit',A.profit,B.profit],['Bills',A.bills,B.bills],['Expenses',expA,expB],['Net',netA,netB],['Avg bill',A.bills?A.revenue/A.bills:0,B.bills?B.revenue/B.bills:0]].map(([label,a,b]) => <tr key={label as string} className="border-b border-line last:border-0"><td className="py-2.5 font-semibold">{label as string}</td><td className="py-2.5 num">{label === 'Bills' ? fmtNum(a as number) : fmtRs(a as number,false)}</td><td className="py-2.5 num">{label === 'Bills' ? fmtNum(b as number) : fmtRs(b as number,false)}</td><td className="py-2.5 num">{fmtRs(diff(a as number,b as number),false)}</td><td className="py-2.5 num">{delta(a as number,b as number) === null ? 'N/A' : delta(a as number,b as number)+'%'}</td></tr>)}</tbody>
          </table>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-5">
        {/* top products */}
        <div className="card p-5 xl:col-span-2">
          <h3 className="font-bold text-ink mb-1 flex items-center gap-2"><Trophy size={15} className="text-amber-500" /> Top Selling Products</h3>
          <p className="text-xs text-faint mb-4">By revenue in selected period</p>
          {topProducts.length === 0 ? (
            <p className="text-sm text-faint text-center py-12">No data available for the selected period</p>
          ) : (
            <div className="h-[240px]">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={topProducts} layout="vertical" margin={{ left: 4, right: 20 }}>
                  <CartesianGrid strokeDasharray="3 6" stroke="rgba(130,135,170,0.22)" horizontal={false} />
                  <XAxis type="number" tick={{ fontSize: 10, fill: '#9397b8' }} tickLine={false} axisLine={false}
                    tickFormatter={v => (v >= 1000 ? `${Math.round(v / 1000)}k` : String(v))} />
                  <YAxis type="category" dataKey="name" width={130} tick={{ fontSize: 11, fill: '#9397b8' }} tickLine={false} axisLine={false} />
                  <Tooltip contentStyle={tipStyle} formatter={fmtTip} />
                  <Bar dataKey="revenue" fill="#8b5cf6" radius={[0, 8, 8, 0]} barSize={18} name="Revenue" />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        {/* cashier performance */}
        <div className="card overflow-hidden">
          <div className="px-5 pt-5 pb-3">
            <h3 className="font-bold text-ink">Cashier Performance</h3>
            <p className="text-xs text-faint mt-0.5">Selected period</p>
          </div>
          <table className="w-full">
            <thead>
              <tr><th className="th">Cashier</th><th className="th">Bills</th><th className="th !text-right">Revenue</th></tr>
            </thead>
            <tbody>
              {cashierRows.map((c, i) => (
                <tr key={c.name} className="hover:bg-raised/40">
                  <td className="td">
                    <span className="inline-flex items-center gap-2">
                      <Avatar name={c.name} size={26} />
                      <span className="text-[13px] font-semibold">{c.name}</span>
                      {i === 0 && <Badge tone="amber">TOP</Badge>}
                    </span>
                  </td>
                  <td className="td num">{c.bills}</td>
                  <td className="td num font-bold text-right">{fmtRs(c.revenue, false)}</td>
                </tr>
              ))}
              {cashierRows.length === 0 && (
                <tr><td className="td text-center text-faint" colSpan={3}>No sales in period</td></tr>
              )}
            </tbody>
          </table>
        </div>
      {user?.role === 'admin' && <div className="card p-5 mt-5">
        <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
          <div>
            <h3 className="font-bold text-ink">Future Demand & Purchase Planning</h3>
            <p className="text-xs text-faint mt-1">Forecast uses completed sales retained in local POS history. Estimates only — review before buying.</p>
          </div>
          <div className="flex flex-wrap gap-2 text-xs">
            <label className="flex items-center gap-2">History
              <select className="input input-sm" value={planningHistoryDays} onChange={e => setPlanningHistoryDays(Number(e.target.value))}>
                <option value={30}>30 days</option><option value={60}>60 days</option><option value={90}>90 days</option><option value={180}>180 days</option>
              </select>
            </label>
            <label className="flex items-center gap-2">Supplier lead time
              <input className="input input-sm w-16" type="number" min="0" max="365" value={planningLeadDays} onChange={e => setPlanningLeadDays(Math.max(0, Math.min(365, Number(e.target.value) || 0)))} />
            </label>
            <label className="flex items-center gap-2">Target cover
              <input className="input input-sm w-16" type="number" min="1" max="365" value={planningCoverDays} onChange={e => setPlanningCoverDays(Math.max(1, Math.min(365, Number(e.target.value) || 1)))} />
            </label>
          </div>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
          <div className="rounded-xl bg-raised p-3"><div className="text-xs text-faint">Risk: stockout ≤ 30d</div><div className="num text-lg font-extrabold text-ink">{fmtNum(futurePlanning.likelyStockouts30Days.length)}</div></div>
          <div className="rounded-xl bg-raised p-3"><div className="text-xs text-faint">Suggested reorder lines</div><div className="num text-lg font-extrabold text-ink">{fmtNum(futurePlanning.rows.filter(row => row.suggestedReorderQty > 0).length)}</div></div>
          <div className="rounded-xl bg-raised p-3"><div className="text-xs text-faint">No sales in selected history</div><div className="num text-lg font-extrabold text-ink">{fmtNum(futurePlanning.noRecentSales.length)}</div></div>
          <div className="rounded-xl bg-raised p-3"><div className="text-xs text-faint">Excess cover (&gt;90d)</div><div className="num text-lg font-extrabold text-ink">{fmtNum(futurePlanning.excessStock.length)}</div></div>
        </div>
        <p className="text-[11px] text-faint mb-3">From {futurePlanning.from.slice(0, 10)} to {futurePlanning.to.slice(0, 10)} · 30/60/90-day demand is a calendar-day run-rate estimate, not an AI prediction. Reorder = estimated demand for lead time + target cover minus current stock. Pending purchase orders, pack sizes, seasonality and stockout-suppressed sales are not yet included. Confidence reflects history length and selling-day count, not validated forecast accuracy. Stock value uses current product cost; missing costs remain blank. This is not an automatic purchase order.</p>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1050px] text-sm">
            <thead><tr className="text-left text-[10px] uppercase tracking-wider text-faint border-b border-line"><th className="py-2">Product</th><th className="py-2 text-right">Stock</th><th className="py-2 text-right">Sold</th><th className="py-2 text-right">Forecast 30d</th><th className="py-2 text-right">Cover days</th><th className="py-2 text-right">Reorder qty</th><th className="py-2 text-right">Reorder cash</th><th className="py-2">Confidence</th></tr></thead>
            <tbody>
              {futurePlanning.rows.filter(row => row.suggestedReorderQty > 0 || row.daysOfStockCover !== null && row.daysOfStockCover > 90 || row.unitsSold === 0).slice(0, 50).map(row => <tr key={row.productId} className="border-b border-line last:border-0"><td className="py-2"><div className="font-semibold">{row.name}</div><div className="text-[11px] text-sub">{row.sku || row.category}</div></td><td className="py-2 text-right num">{fmtNum(row.currentStock)}</td><td className="py-2 text-right num">{fmtNum(row.unitsSold)}</td><td className="py-2 text-right num">{fmtNum(row.forecast30Days)}</td><td className="py-2 text-right num">{row.daysOfStockCover === null ? '—' : fmtNum(row.daysOfStockCover)}</td><td className="py-2 text-right num font-semibold">{fmtNum(row.suggestedReorderQty)}</td><td className="py-2 text-right num">{row.estimatedCashToReorder === null ? 'Uncosted' : fmtRs(row.estimatedCashToReorder, false)}</td><td className="py-2 text-xs">{row.confidence}</td></tr>)}
              {futurePlanning.rows.every(row => row.suggestedReorderQty === 0 && (row.daysOfStockCover === null || row.daysOfStockCover <= 90) && row.unitsSold > 0) && <tr><td className="py-5 text-center text-faint" colSpan={8}>No reorder or excess-stock alerts from the selected history.</td></tr>}
              {futurePlanning.rows.length === 0 && <tr><td className="py-5 text-center text-faint" colSpan={8}>No active products available.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>}
      {user?.role === 'admin' && <div className="card p-5 mt-5">
        <div className="flex flex-wrap items-start justify-between gap-3 mb-4">
          <div>
            <h3 className="font-bold text-ink">Inventory Intelligence</h3>
            <p className="text-xs text-faint mt-1">Local Admin view · shop-wide product stock field, not a branch-level stock report</p>
          </div>
          <button className="btn btn-outline-emerald bg-surface" onClick={() => {
            const rows = [
              ['Product', 'SKU', 'Category', 'Brand', 'Current Stock', 'Unit Cost', 'Stock Cost Value', 'Last Sold At', 'Last Returned At', 'Last Stock Added At', 'Stock Addition Type', 'Days Since Stock Activity', 'Age Basis'],
              ...inventoryInsights.rows.map(row => [row.name, row.sku, row.category, row.brand, row.stock, row.unitCost ?? '', row.stockCostValue ?? '', row.lastSoldAt ?? '', row.lastReturnedAt ?? '', row.lastStockAddedAt ?? '', row.lastStockAddedType ?? '', row.daysSinceLastStockActivity ?? '', row.ageSource]),
            ];
            downloadFile('nexfix-inventory-intelligence.csv', toCsv(rows), 'text/csv;charset=utf-8');
          }}>
            <Download size={14} /> Export Stock Analysis
          </button>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3 mb-4">
          <div className="rounded-xl bg-raised p-3"><div className="text-xs text-faint">Stock Units</div><div className="num text-lg font-extrabold text-ink">{fmtNum(inventoryInsights.stockUnits)}</div></div>
          <div className="rounded-xl bg-raised p-3"><div className="text-xs text-faint">Stock Cost Value*</div><div className="num text-lg font-extrabold text-ink">{fmtRs(inventoryInsights.valuedStockCost, false)}</div></div>
          <div className="rounded-xl bg-raised p-3"><div className="text-xs text-faint">No stock activity ≥ 90 days</div><div className="num text-lg font-extrabold text-ink">{fmtNum(inventoryInsights.deadStock90.length)}</div></div>
          <div className="rounded-xl bg-raised p-3"><div className="text-xs text-faint">Never sold (known age)</div><div className="num text-lg font-extrabold text-ink">{fmtNum(inventoryInsights.neverSold.length)}</div></div>
          <div className="rounded-xl bg-raised p-3"><div className="text-xs text-faint">Out of stock</div><div className="num text-lg font-extrabold text-ink">{fmtNum(inventoryInsights.outOfStock.length)}</div></div>
          <div className="rounded-xl bg-raised p-3"><div className="text-xs text-faint">Below reorder level</div><div className="num text-lg font-extrabold text-ink">{fmtNum(inventoryInsights.lowStock.length)}</div></div>
        </div>
        {(inventoryInsights.outOfStock.length > 0 || inventoryInsights.lowStock.length > 0) && (
          <div className="mb-5">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <h4 className="text-sm font-bold text-ink">Reorder Watch</h4>
              <button className="btn btn-outline !text-xs" onClick={() => {
                const rows = [
                  ['Product', 'SKU', 'Current Stock', 'Reorder Level', 'Minimum Gap to Reorder Level'],
                  ...[...inventoryInsights.outOfStock, ...inventoryInsights.lowStock].map(row => [row.name, row.sku, row.stock, row.reorderLevel, row.minimumReorderGap]),
                ];
                downloadFile('nexfix-reorder-watch.csv', toCsv(rows), 'text/csv;charset=utf-8');
              }}>
                <Download size={13} /> Export Reorder Watch
              </button>
            </div>
            <p className="text-[11px] text-faint mb-2">Minimum gap shows units needed to reach the configured reorder level. It is not a demand forecast or final purchase quantity.</p>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[620px] text-sm">
                <thead><tr className="text-left text-[10px] uppercase tracking-wider text-faint border-b border-line"><th className="py-2">Product</th><th className="py-2">SKU</th><th className="py-2 text-right">Current Stock</th><th className="py-2 text-right">Reorder Level</th><th className="py-2 text-right">Minimum Gap</th></tr></thead>
                <tbody>
                  {[...inventoryInsights.outOfStock, ...inventoryInsights.lowStock].map(row => <tr key={row.productId} className="border-b border-line last:border-0"><td className="py-2 font-semibold">{row.name}</td><td className="py-2 text-sub">{row.sku || '—'}</td><td className="py-2 text-right num">{fmtNum(row.stock)}</td><td className="py-2 text-right num">{fmtNum(row.reorderLevel)}</td><td className="py-2 text-right num font-semibold">{fmtNum(row.minimumReorderGap)}</td></tr>)}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {inventoryInsights.unvaluedStockItems > 0 && <p className="text-xs text-amber-700 mb-3">{inventoryInsights.unvaluedStockItems} stocked item(s) have missing/invalid cost and are excluded from the stock cost total.</p>}
        <p className="text-[11px] text-faint mb-3">*Current product quantity × current product cost; not a historical valuation. Ageing uses the latest retained completed sale, customer return or positive stock addition (for example a GRN receipt, reversal, trade-in or positive adjustment). Products with no recorded movement use creation date as a proxy; incomplete older ledger history can make an item appear older than it is. Branch-level stock is intentionally not inferred from this shop-wide field while Issue #259 remains open.</p>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[620px] text-sm">
            <thead><tr className="text-left text-[10px] uppercase tracking-wider text-faint border-b border-line"><th className="py-2">Product</th><th className="py-2">SKU</th><th className="py-2 text-right">Stock</th><th className="py-2 text-right">Cost Value</th><th className="py-2">Last Stock Added</th><th className="py-2 text-right">Days Since Stock Activity</th></tr></thead>
            <tbody>
              {inventoryInsights.rows.filter(row => row.daysSinceLastStockActivity !== null && row.daysSinceLastStockActivity >= 30).slice(0, 20).map(row => <tr key={row.productId} className="border-b border-line last:border-0"><td className="py-2 font-semibold">{row.name}</td><td className="py-2 text-sub">{row.sku || '—'}</td><td className="py-2 text-right num">{fmtNum(row.stock)}</td><td className="py-2 text-right num">{row.stockCostValue === null ? 'Unvalued' : fmtRs(row.stockCostValue, false)}</td><td className="py-2 text-[11px] text-sub">{row.lastStockAddedAt ? `${new Date(row.lastStockAddedAt).toLocaleDateString()} · ${row.lastStockAddedType}` : '—'}</td><td className="py-2 text-right num">{row.daysSinceLastStockActivity}d</td></tr>)}
              {inventoryInsights.rows.filter(row => row.daysSinceLastStockActivity !== null && row.daysSinceLastStockActivity >= 30).length === 0 && <tr><td className="py-5 text-center text-faint" colSpan={6}>No stock ageing beyond 30 days in retained records</td></tr>}
            </tbody>
          </table>
        </div>
      </div>}
      </div>
    </div>
  );
}

function PeriodCard({ dot, name, range, revenue, profit, bills, tone, empty }: {
  dot: string; name: string; range: string; revenue: number; profit: number; bills: number;
  tone: 'violet' | 'blue'; empty: boolean;
}) {
  return (
    <div className={`card p-5 border-l-4 ${tone === 'violet' ? '!border-l-violet-500' : '!border-l-sky-500'}`}>
      <div className="flex items-center gap-2 mb-3">
        <span className={`w-2 h-2 rounded-full ${dot}`} />
        <span className="text-[13px] font-bold text-ink">{name}</span>
        <span className="text-[11px] text-faint num ml-auto">{range}</span>
      </div>
      {empty ? (
        <p className="text-[13px] text-faint py-3 text-center">No data available for this period</p>
      ) : (
        <div className="grid grid-cols-3 gap-2">
          {[
            ['Revenue', fmtRs(revenue, false)],
            ['Profit', fmtRs(profit, false)],
            ['Bills', fmtNum(bills)],
          ].map(([l, v]) => (
            <div key={l as string}>
              <div className="text-[9.5px] font-extrabold tracking-wider uppercase text-faint">{l}</div>
              <div className="num text-[15px] font-extrabold text-ink mt-0.5">{v}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
