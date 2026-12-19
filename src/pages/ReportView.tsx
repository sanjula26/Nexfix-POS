import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import { Download, FileBarChart } from 'lucide-react';
import { usePOS } from '../lib/store';
import { EmptyState, PageHeading, SearchInput } from '../components/ui';
import { businessDateKey, DEFAULT_BUSINESS_TIMEZONE, downloadFile, fmtRs, PAYMENT_LABEL, saleBusinessDateKey } from '../lib/utils';
import { getEffectiveSystemStartDate } from '../lib/systemStart';
import { useReportLanguage, tReport } from '../lib/reportLanguage';
import { paginateReportRows } from '../lib/reportPagination';
import ReportPrintButton from '../components/ReportPrintButton';
import PageBackButton from '../components/PageBackButton';
import { toCsv } from '../lib/csvExport';
import { buildReportScopeMetadataRows, createReportWorkbookBlob, normalizeReportRowsForExcel } from '../lib/reportWorkbook';
import { createCrystalReportRequest, type CrystalReportRequest } from '../lib/crystalReport';
import { downloadXlsx } from 'excel-bridge';
import { buildDailySalesSummary, buildPaymentMethodSummary, isRevenueBearingSale } from '../lib/reporting';
import { buildSalesProfitForecast } from '../lib/salesProfitForecast';
import { buildFuturePlanning } from '../lib/futurePlanning';
import { buildProfitLossReport } from '../lib/profitLossReport';
import { buildRecordedTaxSummary } from '../lib/recordedTaxReport';
import {
  buildRepairOperationsRows, buildWarrantyClaimRows, buildWarrantyExpiryRows,
  buildImeiTraceRows, buildDaySessionRows, buildExpenseRows,
  buildCustomerCreditOutstandingRows, buildCustomerCreditCollectionRows, buildCustomerSalesReturnRows, buildCustomerStatementRows, buildDiscountOverrideRows,
  buildRefundReversalRows,
  buildStockAdjustmentRows,
  buildHeldSalesRows, buildQuotationConversionRows, buildExchangeRegisterRows,
  buildRepairPartsConsumptionRows, getCustomerCreditAgeingBand, buildSupplierPayableAgeingRows, buildSupplierAccountStatementRows, buildSalesPeriodComparison, buildCashierPeriodComparison,
} from '../lib/operationsReports';

type Cell = string | number;
type ReportRow = { id: string; values: Cell[] };
type Dataset = { title: string; description: string; columns: string[]; rows: ReportRow[]; note?: string };
const htmlEscape = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character] || character));
const money = (value: number) => fmtRs(Number.isFinite(value) ? value : 0);
const shiftDateKey = (key: string, days: number): string => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return '';
  const [year, month, day] = key.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
};
const getReportDateDefaults = (reportType: string, now: Date, systemStartDate: string, timezone: string) => {
  const today = businessDateKey(now, timezone);
  const allHistory = ['warranty-claims', 'warranty-expiry', 'imei-serial-trace', 'customer-credit-outstanding', 'customer-credit-collections', 'customer-credit-ageing', 'customer-statement', 'supplier-payable-ageing', 'supplier-account-statement', 'audit-history', 'held-sales-register'].includes(reportType);
  const extendedHistory = reportType === 'sales-profit-forecast';
  const planningHistory = reportType === 'future-planning';
  const futureWindow = reportType === 'warranty-expiry';
  return {
    from: allHistory ? systemStartDate : shiftDateKey(today, -(extendedHistory ? 179 : planningHistory ? 89 : 29)),
    to: futureWindow ? shiftDateKey(today, 30) : today,
  };
};
const REPORT_TYPES_USING_FILTERED_SALES = new Set([
  'item-wise-sales', 'item-sales-date-range', 'item-wise-profits', 'cashier-wise-sales',
  'payment-breakdown', 'sales-by-hour', 'date-wise-profits', 'member-wise-sales',
  'category-wise-sales', 'supplier-wise-sales', 'grn-selling',
]);
const REPORT_TYPES_USING_RECEIVED_PURCHASES = new Set(['grn-selling', 'supplier-purchase-history']);

const inDateRange = (value: string, from: string, to: string, timezone = DEFAULT_BUSINESS_TIMEZONE) => {
  const day = businessDateKey(value, timezone);
  return Boolean(day) && (!from || day >= from) && (!to || day <= to);
};

/** Plain-language definitions are shown only when a report contains the related metric. */
const buildReportGlossary = (dataset: Dataset): { term: string; meaning: string }[] => {
  const context = [dataset.title, dataset.description, ...dataset.columns, dataset.note || ''].join(' ').toLowerCase();
  const definitions: { matches: RegExp; term: string; meaning: string }[] = [
    { matches: /sales value|gross sales|net sales|revenue/, term: 'Sales value', meaning: 'The sales amount included by this report. Check the report description and note for which bill statuses and dates are counted.' },
    { matches: /gross profit|recorded profit|profit/, term: 'Profit', meaning: 'POS-recorded gross profit before shop operating expenses and tax. It is not the same as net profit.' },
    { matches: /on hand|stock cost value|stock retail value|current stock/, term: 'On-hand stock', meaning: 'The quantity currently recorded in POS. Stock values use current product cost or selling price, not a historical stock snapshot.' },
    { matches: /refund|reversal|return/, term: 'Refunds and reversals', meaning: 'Refund amounts come from saved refund records. A bill reversal or exchange adjustment is a different event and is not automatically cash refunded.' },
    { matches: /outstanding|allocated settlements|credit balance/, term: 'Outstanding balance', meaning: 'The remaining customer amount after saved payment allocations. Read the report note to see whether this is a current all-time snapshot or selected-period activity.' },
    { matches: /days since invoice/, term: 'Days since invoice', meaning: 'Elapsed calendar days from the invoice date. It is not an overdue-days calculation because a contractual due date is not stored.' },
    { matches: /variance|expected cash|closing cash/, term: 'Cash variance', meaning: 'Counted closing cash minus expected cash. A positive value is over the expected amount; a negative value is short.' },
    { matches: /turnaround|elapsed hours|completed at|delivered at/, term: 'Repair turnaround', meaning: 'Elapsed time from repair intake to the recorded completion or delivery time. It is not proof that a promised service deadline was met.' },
    { matches: /warranty expires|warranty expiry/, term: 'Warranty expiry', meaning: 'Based on the expiry date saved on the tracked device unit. Missing unit expiry dates are not inferred from product-level warranty settings.' },
    { matches: /imei|serial/, term: 'IMEI / serial', meaning: 'A device identifier stored against an individual tracked unit. It helps trace that unit, but this view may not include every historical event.' },
  ];
  return definitions.filter(definition => definition.matches.test(context))
    .slice(0, 6)
    .map(({ term, meaning }) => ({ term, meaning }));
};

export default function ReportView() {
  const { reportType = '' } = useParams();
  const { state } = usePOS();
  const configuredTimezone = state.settings.businessTimezone || DEFAULT_BUSINESS_TIMEZONE;
  const businessTimezone = businessDateKey(new Date(), configuredTimezone) ? configuredTimezone : DEFAULT_BUSINESS_TIMEZONE;
  const reportDayKey = (value: Date | string) => businessDateKey(value, businessTimezone);
  const dateText = (value: string) => {
    if (!value) return '—';
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
    const date = dateOnly ? new Date(`${value}T00:00:00.000Z`) : new Date(value);
    if (!Number.isFinite(date.getTime())) return '';
    return new Intl.DateTimeFormat('en-GB', { timeZone: dateOnly ? 'UTC' : businessTimezone, day: '2-digit', month: 'short', year: 'numeric' }).format(date);
  };
  const { language, setLanguage } = useReportLanguage();
  const [reportNow] = useState(() => new Date());
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [xlsxError, setXlsxError] = useState('');
  const [isPrintReady, setIsPrintReady] = useState(false);
  const [crystalStatus, setCrystalStatus] = useState<{
    supported?: boolean; helperAvailable?: boolean; runtimeAvailable?: boolean;
    engineAssemblyVersion?: string | null; engineFileVersion?: string | null; availableReportIds?: string[]; error?: string;
  } | null>(null);
  const [crystalBusy, setCrystalBusy] = useState(false);
  const [crystalMessage, setCrystalMessage] = useState('');

  useEffect(() => {
    const desktop = (window as Window & {
      nexfixDesktop?: { getCrystalStatus?: () => Promise<{
        supported?: boolean; helperAvailable?: boolean; runtimeAvailable?: boolean;
        engineAssemblyVersion?: string | null; engineFileVersion?: string | null; availableReportIds?: string[]; error?: string;
      }> };
    }).nexfixDesktop;
    if (!desktop?.getCrystalStatus) {
      setCrystalStatus({ supported: false, helperAvailable: false, runtimeAvailable: false, availableReportIds: [], error: 'Crystal Reports is available in the Windows desktop build only.' });
      return;
    }
    let active = true;
    void desktop.getCrystalStatus().then(result => {
      if (active) setCrystalStatus(result);
    }).catch(error => {
      if (active) setCrystalStatus({ supported: true, helperAvailable: false, runtimeAvailable: false, availableReportIds: [], error: error instanceof Error ? error.message : 'Crystal Reports status check failed.' });
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!isPrintReady) return;
    const finishPrint = () => setIsPrintReady(false);
    window.addEventListener('afterprint', finishPrint, { once: true });
    const frame = window.requestAnimationFrame(() => window.print());
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('afterprint', finishPrint);
    };
  }, [isPrintReady]);
  const today = reportDayKey(reportNow);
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
  }, state.settings.systemStartDate, reportNow, businessTimezone), [
    state.sales, state.purchases, state.expenses, state.products, state.customers,
    state.suppliers, state.units, state.repairs, state.warrantyClaims,
    state.purchaseReturns, state.grns, state.settings.systemStartDate, reportNow, businessTimezone,
  ]);
  const isPlanningHistory = reportType === 'future-planning';
  const isCurrentSnapshot = ['item-wise-stock', 'expired-items', 'balance-overview'].includes(reportType);
  const [filters, setFilters] = useState(() => ({
    reportType,
    businessTimezone,
    ...getReportDateDefaults(reportType, reportNow, reportSystemStartDate, businessTimezone),
    search: '',
  }));

  // Reset filters only when the route's report type changes. This guarded render-time
  // update avoids a cascading effect render and keeps each report's default window in sync.
  if (filters.reportType !== reportType || filters.businessTimezone !== businessTimezone) {
    setPage(1);
    setPageSize(50);
    setFilters({ reportType, businessTimezone, ...getReportDateDefaults(reportType, reportNow, reportSystemStartDate, businessTimezone), search: '' });
  }

  const { from, to, search } = filters;
  const deferredSearch = useDeferredValue(search);
  const deferredReportType = useDeferredValue(reportType, '');
  const deferredFrom = useDeferredValue(from);
  const deferredTo = useDeferredValue(to);
  const isDatasetUpdating = deferredReportType !== reportType || deferredFrom !== from || deferredTo !== to;
  const isResultsStale = isDatasetUpdating || search !== deferredSearch;
  const isChangingReport = deferredReportType !== reportType;
  const setFrom = (value: string) => { setPage(1); setFilters(current => ({ ...current, from: value })); };
  const setTo = (value: string) => { setPage(1); setFilters(current => ({ ...current, to: value })); };
  const setSearch = (value: string) => { setPage(1); setFilters(current => ({ ...current, search: value })); };
  const exportPeriod = isCurrentSnapshot ? 'current-snapshot' : (from || 'all') + '-to-' + (to || 'all');
  const applyDatePreset = (preset: '7d' | '30d' | '90d' | 'month' | 'all') => {
    setPage(1);
    const now = new Date();
    const currentDay = reportDayKey(now);
    const start = preset === 'all'
      ? reportSystemStartDate
      : preset === 'month'
        ? `${currentDay.slice(0, 7)}-01`
        : shiftDateKey(currentDay, -(Number(preset.replace('d', '')) - 1));
    setFrom(start);
    setTo(currentDay);
  };

  const dataset = useMemo<Dataset>(() => {
    const reportType = deferredReportType;
    const from = deferredFrom;
    const to = deferredTo;
    // Only build date-filtered transaction arrays for report types that consume them.
    // Many reports use their own domain helpers or snapshots and should not scan every bill/PO.
    const sales = REPORT_TYPES_USING_FILTERED_SALES.has(reportType)
      ? state.sales.filter(sale => isRevenueBearingSale(sale) && inDateRange(saleBusinessDateKey(sale, businessTimezone), from, to))
      : [];
    const purchases = REPORT_TYPES_USING_RECEIVED_PURCHASES.has(reportType)
      ? state.purchases.filter(purchase => purchase.status === 'received' && inDateRange(businessDateKey(purchase.processedAt || purchase.date, businessTimezone), from, to))
      : [];
    // Build lookup indexes lazily: item-level reports must not scan full arrays
    // once for every sale, GRN, tracked unit, payment or movement row.
    let productById: Map<string, (typeof state.products)[number]> | undefined;
    let supplierById: Map<string, (typeof state.suppliers)[number]> | undefined;
    const getProduct = (id: string) => {
      productById ??= new Map(state.products.map(product => [product.id, product]));
      return productById.get(id);
    };
    const getSupplier = (id: string) => {
      supplierById ??= new Map(state.suppliers.map(supplier => [supplier.id, supplier]));
      return supplierById.get(id);
    };
    const groupedItems = () => {
      const map = new Map<string, { name: string; qty: number; revenue: number; cost: number; profit: number }>();
      sales.forEach(sale => sale.items.forEach(item => {
        const key = item.productId || item.name;
        const current = map.get(key) || { name: item.name, qty: 0, revenue: 0, cost: 0, profit: 0 };
        const revenue = item.qty * item.price - (item.discount || 0);
        const cost = item.qty * item.cost;
        current.qty += item.qty; current.revenue += revenue; current.cost += cost; current.profit += revenue - cost;
        map.set(key, current);
      }));
      return [...map.entries()].map(([id, value]) => ({ id, ...value }));
    };

    switch (reportType) {
      case 'cashier-period-comparison': {
        const comparison = buildCashierPeriodComparison(state.sales || [], state.exchanges || [], from, to, businessTimezone);
        if (!comparison) return {
          title: 'Staff Performance Comparison',
          description: 'Compare cashier sales and recorded refund activity across equal-length date windows.',
          note: 'Choose a valid date range with recorded transaction history.',
          columns: ['Status'],
          rows: [{ id: 'empty', values: ['No comparable period is available for the selected dates.'] }],
        };
        const currentLabel = dateText(comparison.currentFrom) + ' – ' + dateText(comparison.currentTo);
        const previousLabel = dateText(comparison.previousFrom) + ' – ' + dateText(comparison.previousTo);
        const previousYearLabel = dateText(comparison.previousYearFrom) + ' – ' + dateText(comparison.previousYearTo);
        return {
          title: 'Staff Performance Comparison',
          description: tReport('Compare cashier sales for {current} with the immediately preceding equal-length period ({previous}) and same calendar dates last year ({previousYear}).', language).replace('{current}', currentLabel).replace('{previous}', previousLabel).replace('{previousYear}', previousYearLabel),
          note: 'Sales are grouped by the cashier ID/name saved on each bill. Refunds are shown against the saved refund cashier/actor and refund event date; they are not reassigned to the original bill cashier. Exchange credits are attributed only when an exchange cashier ID was saved; otherwise they appear separately as unattributed. Legacy refunded bills without refund events are not assigned to staff. Recorded gross profit is the saved bill profit and is not reduced for later refund cost adjustments. Name-only identities are linked to an ID only when that name maps to one unique ID in retained sales.',
          columns: [
            'Cashier / Activity',
            'Selected Sales', 'Selected Bills', 'Selected Units', 'Selected Recorded Gross Profit',
            'Selected Refunds / Exchange Credits', 'Selected Return Events',
            'Previous Sales', 'Previous Bills', 'Previous Units', 'Previous Recorded Gross Profit',
            'Same Period Last Year Sales', 'Last Year Bills', 'Last Year Units', 'Last Year Recorded Gross Profit',
            'YoY Sales Change', 'YoY Sales Change %',
          ],
          rows: comparison.rows.length ? comparison.rows.map(row => {
            const difference = Math.round((row.current.grossBillSales - row.previousYear.grossBillSales) * 100) / 100;
            const percent = row.previousYear.grossBillSales === 0
              ? 'N/A (base is zero)'
              : (difference / Math.abs(row.previousYear.grossBillSales) * 100).toFixed(1) + '%';
            return {
              id: row.id,
              values: [
                row.name,
                money(row.current.grossBillSales), row.current.bills, row.current.units, money(row.current.recordedGrossProfit),
                money(row.current.refundsRecorded), row.current.refundEvents,
                money(row.previous.grossBillSales), row.previous.bills, row.previous.units, money(row.previous.recordedGrossProfit),
                money(row.previousYear.grossBillSales), row.previousYear.bills, row.previousYear.units, money(row.previousYear.recordedGrossProfit),
                money(difference), percent,
              ],
            };
          }) : [{ id: 'no-activity', values: ['No cashier or refund activity in the selected, previous or prior-year windows.'] }],
        };
      }
      case 'sales-period-comparison': {
        const comparison = buildSalesPeriodComparison(state.sales || [], state.exchanges || [], from, to, businessTimezone);
        if (!comparison) return {
          title: 'Sales Period Comparison',
          description: 'Compare the selected date range with the immediately preceding equal-length calendar period.',
          note: 'Choose a valid date range with at least one recorded sale, refund or exchange event.',
          columns: ['Status'],
          rows: [{ id: 'empty', values: ['No comparable period is available for the selected dates.'] }],
        };
        const currentLabel = dateText(comparison.currentFrom) + ' – ' + dateText(comparison.currentTo);
        const previousLabel = dateText(comparison.previousFrom) + ' – ' + dateText(comparison.previousTo);
        const previousYearLabel = dateText(comparison.previousYearFrom) + ' – ' + dateText(comparison.previousYearTo);
        const metrics: { id: string; label: string; current: number; previous: number; previousYear: number; unit: 'money' | 'count' }[] = [
          { id: 'gross-sales', label: 'Gross bill sales (tax inclusive)', current: comparison.current.grossBillSales, previous: comparison.previous.grossBillSales, previousYear: comparison.previousYear.grossBillSales, unit: 'money' },
          { id: 'refunds', label: 'Recorded refunds / exchange credits', current: comparison.current.refunds, previous: comparison.previous.refunds, previousYear: comparison.previousYear.refunds, unit: 'money' },
          { id: 'net-sales', label: 'Net sales after recorded refunds (tax inclusive)', current: comparison.current.netSales, previous: comparison.previous.netSales, previousYear: comparison.previousYear.netSales, unit: 'money' },
          { id: 'bills', label: 'Completed bills', current: comparison.current.bills, previous: comparison.previous.bills, previousYear: comparison.previousYear.bills, unit: 'count' },
          { id: 'units', label: 'Units sold', current: comparison.current.units, previous: comparison.previous.units, previousYear: comparison.previousYear.units, unit: 'count' },
          { id: 'average-bill', label: 'Average gross bill value', current: comparison.current.averageGrossBillValue, previous: comparison.previous.averageGrossBillValue, previousYear: comparison.previousYear.averageGrossBillValue, unit: 'money' },
          { id: 'profit', label: 'Recorded gross profit before refund cost adjustments', current: comparison.current.recordedGrossProfit, previous: comparison.previous.recordedGrossProfit, previousYear: comparison.previousYear.recordedGrossProfit, unit: 'money' },
        ];
        return {
          title: 'Sales Period Comparison',
          description: tReport('Compare {current} with the immediately preceding period ({previous}) and same calendar dates last year ({previousYear}).', language).replace('{current}', currentLabel).replace('{previous}', previousLabel).replace('{previousYear}', previousYearLabel),
          note: 'Gross bill sales include completed bills only and are tax inclusive. Fully exchanged original bills are excluded because all original items were returned; any replacement is a separate sale. Refunds are grouped by refund event date, and recorded cash exchange refunds are included. Legacy fully-refunded bills without refund events are reconciled on the original bill date. Net sales can be negative when refunds in this period relate to earlier sales. Recorded gross profit is saved bill profit and is not reduced by later partial-refund or partial-exchange cost adjustments. The same-period-last-year comparison preserves the selected window length; when a range includes 29 February in a leap year, its prior-year window starts on 28 February and extends by the same number of calendar days.',
          columns: ['Metric', tReport('Selected Period ({range})', language).replace('{range}', currentLabel), tReport('Previous Period ({range})', language).replace('{range}', previousLabel), tReport('Same Period Last Year ({range})', language).replace('{range}', previousYearLabel), 'YoY Change', 'YoY Change %'],
          rows: metrics.map(metric => {
            const difference = Math.round((metric.current - metric.previousYear) * 100) / 100;
            const percent = metric.previousYear === 0 ? 'N/A (base is zero)' : (difference / Math.abs(metric.previousYear) * 100).toFixed(1) + '%';
            return {
              id: metric.id,
              values: [
                metric.label,
                metric.unit === 'money' ? money(metric.current) : metric.current,
                metric.unit === 'money' ? money(metric.previous) : metric.previous,
                metric.unit === 'money' ? money(metric.previousYear) : metric.previousYear,
                metric.unit === 'money' ? money(difference) : difference,
                percent,
              ],
            };
          }),
        };
      }
      case 'sales-profit-forecast': {
        const forecast = buildSalesProfitForecast(state.sales || [], from, to, businessTimezone);
        return {
          title: 'Sales & Profit Outlook',
          description: 'A transparent 30/60/90-day calendar-day run-rate projection based on recorded sales in the selected history period.',
          note: 'This is a baseline estimate, not a seasonal or AI prediction. It uses completed bills and their saved sale totals / recorded gross profit; fully exchanged, refunded and reversed original bills are excluded because returned items are not a sale (replacement items must be processed as a separate sale). Later partial-refund and partial-exchange events are not deducted from forecast profit because the POS does not store a reliable returned-item cost/profit adjustment. Operating expenses, future purchases, tax, stockout effects, promotions and seasonal patterns are not forecast. Use a longer history and review the confidence label before making buying or staffing decisions.',
          columns: ['Metric','Actual in Selected History','Average / Calendar Day','Next 30 Days','Next 60 Days','Next 90 Days','Confidence'],
          rows: [
            {id:'revenue',values:['Recorded bill total excluding tax (shipping included)',money(forecast.actualSalesExTax),money(forecast.averageDailySalesExTax),money(forecast.forecast30DaySalesExTax),money(forecast.forecast60DaySalesExTax),money(forecast.forecast90DaySalesExTax),forecast.confidence]},
            {id:'profit',values:['Recorded gross profit',money(forecast.actualRecordedProfit),money(forecast.averageDailyRecordedProfit),money(forecast.forecast30DayRecordedProfit),money(forecast.forecast60DayRecordedProfit),money(forecast.forecast90DayRecordedProfit),forecast.confidence]},
            {id:'bills',values:['Completed bills',forecast.billCount,forecast.historyDays ? Math.round(forecast.billCount / forecast.historyDays * 100) / 100 : 0,'—','—','—',forecast.confidence]},
            {id:'days',values:['Distinct selling days',forecast.sellingDays,'—','—','—','—',forecast.confidence]},
            {id:'history',values:['History calendar days',forecast.historyDays,'—','—','—','—',forecast.confidence]},
            {id:'confidence-reason',values:['Confidence reason',forecast.confidenceReason,'—','—','—','—',forecast.confidence]},
          ],
        };
      }
      case 'date-wise-sales': {
        const daily = buildDailySalesSummary(state.sales, state.exchanges || [], from, to, businessTimezone);
        return {
          title: 'Date Wise Sales Report',
          description: 'Gross bills and refunds are assigned to their recorded dates. Recorded profit is the POS value before refund cost adjustments.',
          columns: ['Date', 'Bills', 'Units Sold', 'Gross Sales', 'Refunds', 'Net Sales', 'Recorded Profit'],
          rows: daily.map(row => ({
            id: row.day,
            values: [dateText(row.day), row.bills, row.units, money(row.grossSales), money(row.refunds), money(row.netSales), money(row.recordedProfit)],
          })),
        };
      }
      case 'item-wise-sales':
      case 'item-sales-date-range':
      case 'item-wise-profits': {
        const items = groupedItems().sort((a,b)=>reportType==='item-wise-profits'?b.profit-a.profit:b.revenue-a.revenue);
        return { title: reportType === 'item-wise-profits' ? 'Item Wise Profit Report' : reportType === 'item-sales-date-range' ? 'Item Sales — Date Range Report' : 'Item Wise Sales Report', description: 'Product-level totals calculated from completed sale lines. Fully exchanged original bills are excluded; replacement items are recorded as separate sales. Discounts recorded on each line are deducted from sales value.', note: 'Sales Value and Line Gross Profit reflect item-line amounts after line discounts. They exclude bill-level discounts, loyalty value redeemed, trade-in value, shipping and tax; they are not the bill’s final net sales or the recorded sale.profit total.', columns: ['Item','Quantity Sold','Sales Value','Cost Value','Line Gross Profit'], rows: items.map(item=>({id:item.id,values:[item.name,item.qty,money(item.revenue),money(item.cost),money(item.profit)]})) };
      }
      case 'discount-override-review': {
        const rows = buildDiscountOverrideRows(state.sales || [], from, to, businessTimezone);
        return {
          title: 'Discount & Price Override Review',
          description: 'Recorded bill/line discounts and sale price-override flags by bill and cashier, including the original bill status.',
          note: 'Price-override flags show that the recorded sale price differed from the product price at sale time. No approver is inferred because the sale record has no structured approval field. Line discounts and bill discounts are displayed separately; recorded refunds are shown for review.',
          columns: ['Date','Bill','Cashier','Customer','Bill Status','Reviewed Items','Override Lines','Discounted Lines','Line Discount','Bill Discount','Bill Total','Recorded Refunds'],
          rows: rows.map(row=>({id:row.id,values:[dateText(row.date),row.billNo,row.cashierName,row.customerName,row.status.toUpperCase(),row.items,row.overrideLines,row.discountedLines,money(row.lineDiscount),money(row.billDiscount),money(row.billTotal),money(row.recordedRefunds)]})),
        };
      }
      case 'refund-reversal-audit': {
        const rows = buildRefundReversalRows(state.sales || [], state.reverseRequests || [], from, to, businessTimezone);
        return {
          title: 'Refund & Reversal Audit Register',
          description: 'A dated audit trail of customer refund events and bill-reversal requests, including who requested or reviewed each reversal.',
          note: 'Refund Amount / Cash Refund / Credit Adjustment come only from saved refund events. An approved bill reversal is shown separately as Bill Value Reversed; it is not counted as cash refunded. Exchange adjustments are not added to refund totals. Older reversed bills without a saved reversal request have no reliable reversal timestamp and are not included.',
          columns: ['Event Date','Event Type','Bill','Customer','Bill Status','Refund Amount','Bill Value Reversed','Cash Refund','Credit Adjustment','Payment Method','Actor','Requested By','Reviewed By','Reason','Branch Ref'],
          rows: rows.map(row=>({id:row.id,values:[dateText(row.eventDate),row.eventType,row.billNo,row.customerName,row.billStatus.toUpperCase(),money(row.refundAmount),money(row.billValueReversed),money(row.cashAmount),money(row.creditAmount),row.paymentMethod,row.actor||'—',row.requestedBy||'—',row.reviewedBy||'—',row.reason||'—',row.branchId||'—']})),
        };
      }
      case 'audit-history': {
        const rows = (state.audit || [])
          .filter(entry => Number.isFinite(new Date(entry.time).getTime()) && inDateRange(entry.time, from, to, businessTimezone))
          .sort((a, b) => b.time.localeCompare(a.time) || b.id.localeCompare(a.id));
        return {
          title: 'Audit History',
          description: 'Recorded POS audit events for the selected date range, newest first.',
          note: 'This report shows only events written to the POS audit log. It is not a complete reconstruction of every historical action or a substitute for server/security logs. Details are shown as recorded and should be reviewed by an administrator.',
          columns: ['Date & Time', 'User', 'Action', 'Entity', 'Details'],
          rows: rows.map(entry => ({
            id: entry.id,
            values: [new Intl.DateTimeFormat('en-GB', { timeZone: businessTimezone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(entry.time)), entry.user || '—', entry.action || '—', entry.entity || '—', entry.details || '—'],
          })),
        };
      }
      case 'cashier-wise-sales': {
        const map = new Map<string, { name: string; bills: number; units: number; sales: number; profit: number }>();
        sales.forEach(sale => {
          const key = sale.cashierId || sale.cashierName || 'unknown';
          const row = map.get(key) || { name: sale.cashierName || 'Unassigned cashier', bills: 0, units: 0, sales: 0, profit: 0 };
          row.bills += 1;
          row.units += sale.items.reduce((sum, item) => sum + item.qty, 0);
          row.sales += sale.total;
          row.profit += sale.profit;
          map.set(key, row);
        });
        return { title: 'Cashier Performance Report', description: 'Completed sales grouped by the cashier recorded on each bill.', columns: ['Cashier', 'Bills', 'Units Sold', 'Sales Value', 'Recorded Profit'], rows: [...map.entries()].sort((a,b)=>b[1].sales-a[1].sales).map(([id,v])=>({id,values:[v.name,v.bills,v.units,money(v.sales),money(v.profit)]})) };
      }
      case 'payment-breakdown': {
        const rows = buildPaymentMethodSummary(sales);
        return { title: 'Payment Method Breakdown', description: 'Recorded tender amounts from completed bills. Fully exchanged original bills are excluded; replacement sales are separate transactions. Split payments are separated by payment leg.', columns: ['Payment Method', 'Payment Legs', 'Recorded Amount'], rows: rows.map(row => ({ id: row.method, values: [PAYMENT_LABEL[row.method] || row.method.toUpperCase(), row.transactions, money(row.amount)] })) };
      }
      case 'sales-by-hour': {
        const map = new Map<number, { bills: number; sales: number; units: number }>();
        sales.forEach(sale => {
          const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: businessTimezone, hour: '2-digit', hourCycle: 'h23' }).format(new Date(sale.date)));
          const row = map.get(hour) || { bills: 0, sales: 0, units: 0 };
          row.bills += 1; row.sales += sale.total;
          row.units += sale.items.reduce((sum,item)=>sum+item.qty,0);
          map.set(hour,row);
        });
        return { title: 'Sales by Hour Report', description: 'Completed sales grouped by the local hour recorded on each bill.', columns: ['Hour', 'Bills', 'Units Sold', 'Sales Value'], rows: [...map.entries()].sort((a,b)=>a[0]-b[0]).map(([hour,v])=>({id:String(hour),values:[String(hour).padStart(2,'0')+':00 – '+String((hour+1)%24).padStart(2,'0')+':00',v.bills,v.units,money(v.sales)]})) };
      }
      case 'profit-and-loss': {
        const report = buildProfitLossReport(state.sales || [], state.expenses || [], from, to, businessTimezone);
        const moneyPct = (value: number | null) => value === null ? '—' : value.toFixed(2) + '%';
        return {
          title: 'Profit & Loss Summary',
          description: 'Period summary of recorded bill sales, POS-recorded gross profit, recorded operating expenses and the resulting operating profit.',
          note: 'Net operating result = saved sale.profit minus saved POS expenses. Sales use the saved bill total (tax-inclusive). This operational report excludes unrecorded costs, payroll not entered as expenses, depreciation, financing, tax adjustments and later refund cost changes. It is not a statutory or audited profit-and-loss statement. Gross profit is the POS-recorded sale profit; it is not recomputed from current product cost.',
          columns: ['Section', 'Date', 'Bills', 'Sales (Bill Total)', 'Recorded Gross Profit', 'Operating Expenses', 'Net Operating Result', 'Gross Margin %', 'Net Margin %'],
          rows: [
            { id: 'total', values: ['Total', 'Selected period', report.bills, money(report.sales), money(report.grossProfit), money(report.expenses), money(report.netOperatingResult), moneyPct(report.grossMarginPct), moneyPct(report.netMarginPct)] },
            ...report.daily.map(row => ({ id: row.day, values: ['Daily', dateText(row.day), row.bills, money(row.sales), money(row.grossProfit), money(row.expenses), money(row.netOperatingResult), moneyPct(row.grossMarginPct), moneyPct(row.netMarginPct)] })),
          ],
        };
      }
      case 'future-planning': {
        const selectedFrom = from || shiftDateKey(reportDayKey(reportNow), -89);
        const fromMs = new Date(selectedFrom + 'T00:00:00').getTime();
        const toMs = new Date(today + 'T23:59:59.999').getTime();
        const historyDays = Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs >= fromMs
          ? Math.max(1, Math.min(3650, Math.floor((toMs - fromMs) / 86400000) + 1))
          : 90;
        const plan = buildFuturePlanning((state.products || []).filter(product => product.active && !product.isService), state.sales || [], state.exchanges || [], reportNow, historyDays, 14, 30, businessTimezone);
        return {
          title: 'Future Stock & Demand Planning',
          description: 'Evidence-aware 30/60/90-day product demand and reorder planning from retained completed sales.',
          note: 'This is a calendar-day run-rate estimate, not an AI/seasonal forecast. The history window ends today; only the selected History From date changes the lookback length. Stock quantities are the current on-hand snapshot, not historical stock on the selected start date. The report uses retained completed-sale quantities and recorded exchanges, and does not infer demand while an item was out of stock. Stock cover and reorder quantity are estimates using the current on-hand quantity, a 14-day lead-time assumption and a 30-day target cover. Confidence must be reviewed before buying. Products with no recent sales are shown separately as insufficient history rather than assigned invented demand.',
          columns: ['Product','SKU','Category','Current Stock','Units Sold','Selling Days','Average Units / Day','Forecast 30 Days','Forecast 60 Days','Forecast 90 Days','Stock Cover Days','Estimated Stockout Date','Suggested Reorder Qty','Estimated Reorder Cash','Confidence','Confidence Reason'],
          rows: plan.rows.map(row => ({
            id: row.productId,
            values: [
              row.name, row.sku || '—', row.category || '—', row.currentStock, row.unitsSold,
              row.activeSellingDays, row.averageUnitsPerDay.toFixed(2),
              row.forecast30Days.toFixed(1), row.forecast60Days.toFixed(1), row.forecast90Days.toFixed(1),
              row.daysOfStockCover === null ? '—' : row.daysOfStockCover.toFixed(1),
              row.estimatedStockoutDate ? dateText(row.estimatedStockoutDate) : '—',
              row.suggestedReorderQty, row.estimatedCashToReorder === null ? 'Not costed' : money(row.estimatedCashToReorder),
              row.confidence, row.confidenceReason,
            ],
          })),
        };
      }
      case 'recorded-tax-summary': {
        const report = buildRecordedTaxSummary(state.sales || [], from, to, businessTimezone);
        return {
          title: 'Recorded Tax Summary',
          description: 'A date-range summary of the tax amounts saved on completed POS bills. Fully exchanged original bills are excluded; replacement sales are recorded separately.',
          note: 'This report totals only the Sale.tax values stored on recognized sales. It does not calculate line-level taxable supplies, tax rates, TIN compliance, credit-note/refund tax adjustments or a VAT return. Refunded and reversed bills are excluded; later refunds against older bills do not reduce the originally recorded tax value here. Use this as an operational POS summary only, not for statutory filing.',
          columns: ['Section', 'Date', 'Bill No', 'Customer', 'Cashier', 'Bills', 'Bill Total', 'Recorded Tax'],
          rows: [
            { id: 'total', values: ['Total', 'Selected period', '—', '—', '—', report.bills, money(report.billTotal), money(report.recordedTax)] },
            ...report.daily.map(row => ({ id: 'day-' + row.date, values: ['Daily', dateText(row.date), '—', '—', '—', row.bills, money(row.billTotal), money(row.recordedTax)] })),
            ...report.rows.map(row => ({ id: row.id, values: ['Bill', dateText(row.date), row.billNo, row.customerName, row.cashierName, 1, money(row.billTotal), money(row.recordedTax)] })),
          ],
        };
      }
      case 'held-sales-register': {
        const rows = buildHeldSalesRows(
          state.held || [], state.products || [], state.customers || [], state.users || [],
          from, to, reportNow, businessTimezone,
        );
        return {
          title: 'Held Sales Register',
          description: 'Current parked POS carts that are still available to resume, grouped by the date they were held.',
          note: 'This is an active held-cart queue, not an abandoned-sale or missed-revenue report. Resumed or deleted carts are removed from the queue. Line value is before cart-level discount, tax, shipping, loyalty redemption and trade-in adjustments. HeldSale does not store branch ID or a completed payment confirmation, so this report cannot provide branch attribution or booked revenue.',
          columns: ['Held At','Hold Label','Customer','Salesman','Items','Units Held','Item Lines','Line Value Before Cart Adjustments','Cart Discount','Discount Mode','Tax %','Shipping','Hold Age (Hours)'],
          rows: rows.map(row => ({ id: row.id, values: [
            dateText(row.heldAt), row.holdLabel, row.customerName, row.salesmanName,
            row.itemCount, row.unitsHeld, row.linesDescription || '—',
            row.lineValueBeforeCartAdjustments === null ? 'Not priced' : money(row.lineValueBeforeCartAdjustments),
            row.cartDiscountMode === 'pct' ? row.cartDiscount + '%' : money(row.cartDiscount),
            row.cartDiscountMode === 'pct' ? 'Percent' : 'LKR',
            row.taxPct, money(row.shipping), row.ageHours ?? '—',
          ] })),
        };
      }
      case 'quotation-conversion': {
        const rows = buildQuotationConversionRows(
          state.quotations || [], state.sales || [], from, to, reportNow, businessTimezone,
        );
        return {
          title: 'Quotation Conversion & Status',
          description: 'Quotation lifecycle grouped by quotation creation date, including converted bill references.',
          note: 'Conversion is matched from the saved “From quote [quote number]” note on the POS sale. Converted bills may occur after the selected quote-creation date range. Draft/sent quotations past their saved validity date are shown as expired.',
          columns: ['Quote No','Created','Valid Until','Customer','Phone','Status','Lines','Units Quoted','Subtotal','Discount','Tax','Total','Converted Bill','Converted Sale Date','Created By'],
          rows: rows.map(row => ({ id: row.id, values: [
            row.quoteNo, dateText(row.createdAt), dateText(row.validUntil), row.customerName,
            row.customerPhone || '—', row.status.toUpperCase(), row.lineCount, row.unitsQuoted,
            money(row.subtotal), money(row.discount), money(row.tax), money(row.total),
            row.convertedBillNo || '—', dateText(row.convertedAt), row.createdBy || '—',
          ] })),
        };
      }
      case 'exchange-register': {
        const rows = buildExchangeRegisterRows(state.exchanges || [], from, to, businessTimezone);
        return {
          title: 'Exchange & Return Register',
          description: 'A date-filtered register of recorded customer exchange/return events, returned item quantities, refunds and any recorded additional amount.',
          note: 'Refund and additional amount are displayed as separately stored exchange fields; the additional amount is not evidence that a payment was settled. This register does not infer replacement-item cost or profit.',
          columns: ['Exchange No','Event Date','Original Bill','Customer','Reason','Returned Items','Returned Units','Cash Refund','Additional Amount','Recorded By','Cashier ID','Branch ID'],
          rows: rows.map(row => ({ id: row.id, values: [
            row.exchangeNo, dateText(row.date), row.billNo, row.customerName, row.reason || '—',
            row.returnedItems || '—', row.returnedUnits, money(row.cashRefund), money(row.additionalAmount),
            row.recordedBy || '—', row.cashierId || '—', row.branchId || '—',
          ] })),
        };
      }
      case 'date-wise-profits': {
        const map = new Map<string,{sales:number;profit:number;bills:number}>();
        sales.forEach(sale=>{const day=saleBusinessDateKey(sale, businessTimezone);const v=map.get(day)||{sales:0,profit:0,bills:0};v.sales+=sale.total;v.profit+=sale.profit;v.bills+=1;map.set(day,v);});
        return { title:'Date Wise Profit Report',description:'Recorded sale profit grouped by bill date. Completed bills are included; fully exchanged original bills are excluded.',columns:['Date','Bills','Sales Value','Recorded Profit'],rows:[...map.entries()].sort((a,b)=>a[0].localeCompare(b[0])).map(([day,v])=>({id:day,values:[dateText(day),v.bills,money(v.sales),money(v.profit)]})) };
      }
      case 'member-wise-sales': {
        const map=new Map<string,{name:string;bills:number;units:number;sales:number}>();
        sales.forEach(sale=>{const key=sale.customerId||sale.customerName||'walk-in';const v=map.get(key)||{name:sale.customerName||'Walk-in customer',bills:0,units:0,sales:0};v.bills+=1;v.units+=sale.items.reduce((sum,item)=>sum+item.qty,0);v.sales+=sale.total;map.set(key,v);});
        return {title:'Member Wise Sales Report',description:'Sales grouped by the customer/member recorded on completed bills. Fully exchanged original bills are excluded.',columns:['Customer / Member','Bills','Units','Sales Value'],rows:[...map.entries()].sort((a,b)=>b[1].sales-a[1].sales).map(([id,v])=>({id,values:[v.name,v.bills,v.units,money(v.sales)]}))};
      }
      case 'category-wise-sales': {
        const map=new Map<string,{qty:number;sales:number;profit:number}>();
        sales.forEach(sale=>sale.items.forEach(item=>{const category=getProduct(item.productId)?.category||'Uncategorised';const v=map.get(category)||{qty:0,sales:0,profit:0};v.qty+=item.qty;v.sales+=item.qty*item.price-(item.discount||0);v.profit+=item.qty*(item.price-item.cost)-(item.discount||0);map.set(category,v);}));
        return {title:'Category Wise Sales Report',description:'Completed sale lines grouped by the current product category. Fully exchanged original bills are excluded; replacement sales are separate.',note:'Sales Value and Line Gross Profit reflect item-line amounts after line discounts. They exclude bill-level discounts, loyalty value redeemed, trade-in value, shipping and tax; they are not the bill’s final net sales or the recorded sale.profit total.',columns:['Category','Units Sold','Sales Value','Line Gross Profit'],rows:[...map.entries()].sort((a,b)=>b[1].sales-a[1].sales).map(([id,v])=>({id,values:[id,v.qty,money(v.sales),money(v.profit)]}))};
      }
      case 'supplier-delivery-lead-time': {
        const received = (state.purchases || [])
          .filter(purchase => purchase.status === 'received' && purchase.processedAt)
          .map(purchase => {
            const orderDay = businessDateKey(purchase.date, businessTimezone);
            const receivedDay = businessDateKey(purchase.processedAt || '', businessTimezone);
            const orderTime = Date.parse(orderDay);
            const receivedTime = Date.parse(receivedDay);
            return {
              purchase,
              orderDay,
              receivedDay,
              leadDays: Number.isFinite(orderTime) && Number.isFinite(receivedTime)
                ? Math.round((receivedTime - orderTime) / 86400000)
                : -1,
            };
          })
          .filter(row => row.leadDays >= 0 && inDateRange(row.receivedDay, from, to, businessTimezone))
          .sort((a, b) => b.receivedDay.localeCompare(a.receivedDay) || a.purchase.poNo.localeCompare(b.purchase.poNo));
        const supplierStats = new Map<string, { totalDays: number; orders: number }>();
        received.forEach(row => {
          const key = row.purchase.supplierId || row.purchase.supplierName || 'unknown';
          const current = supplierStats.get(key) || { totalDays: 0, orders: 0 };
          current.totalDays += row.leadDays;
          current.orders += 1;
          supplierStats.set(key, current);
        });
        return {
          title: 'Supplier Delivery Lead Time',
          description: 'Actual calendar days from purchase-order date to recorded receipt date, grouped by supplier.',
          note: 'This report measures recorded receipt lead time only. NexFix does not currently store a promised/expected delivery date, so it cannot classify deliveries as on-time/late or certify supplier reliability. Orders with missing or invalid receipt dates, or receipt dates before the PO date, are excluded.',
          columns: ['Supplier', 'PO Number', 'Supplier Invoice', 'PO Date', 'Received Date', 'Lead Days', 'Supplier Average Lead Days', 'Received Items', 'Received Value', 'Processed By'],
          rows: received.map(row => {
            const key = row.purchase.supplierId || row.purchase.supplierName || 'unknown';
            const stats = supplierStats.get(key) || { totalDays: 0, orders: 0 };
            return {
              id: row.purchase.id,
              values: [
                row.purchase.supplierName,
                row.purchase.poNo,
                row.purchase.supplierInvoiceNo || '—',
                dateText(row.orderDay),
                dateText(row.receivedDay),
                row.leadDays,
                stats.orders ? Math.round((stats.totalDays / stats.orders) * 10) / 10 : 0,
                row.purchase.items.reduce((sum, item) => sum + (Number(item.qty) || 0), 0),
                money(row.purchase.total),
                row.purchase.processedBy || '—',
              ],
            };
          }),
        };
      }
      case 'supplier-wise-sales': {
        const map=new Map<string,{qty:number;sales:number;profit:number}>();
        sales.forEach(sale=>sale.items.forEach(item=>{const product=getProduct(item.productId);const supplier=getSupplier(product?.supplierId||'')?.name||'Unassigned supplier';const v=map.get(supplier)||{qty:0,sales:0,profit:0};v.qty+=item.qty;v.sales+=item.qty*item.price-(item.discount||0);v.profit+=item.qty*(item.price-item.cost)-(item.discount||0);map.set(supplier,v);}));
        return {title:'Supplier Wise Sales Report',description:'Completed sales grouped by each product’s assigned supplier. Fully exchanged original bills are excluded; replacement sales are separate. This is sales value of those products, not supplier payment history.',note:'Sales Value and Line Gross Profit reflect item-line amounts after line discounts. They exclude bill-level discounts, loyalty value redeemed, trade-in value, shipping and tax; they are not the bill’s final net sales or the recorded sale.profit total.',columns:['Supplier','Units Sold','Sales Value','Line Gross Profit'],rows:[...map.entries()].sort((a,b)=>b[1].sales-a[1].sales).map(([id,v])=>({id,values:[id,v.qty,money(v.sales),money(v.profit)]}))};
      }
      case 'item-wise-stock': {
        const products=state.products.filter(p=>p.active&&!p.isService).sort((a,b)=>a.name.localeCompare(b.name));
        return {title:'Item Wise Stock Report',description:'Current stock by product. Values use the product’s current recorded cost and selling price.',note:'Current on-hand snapshot only; historical stock quantities and values cannot be reconstructed from the available records.',columns:['Item','SKU','Category','On Hand','Unit Cost','Stock Cost Value','Selling Price','Stock Retail Value'],rows:products.map(p=>({id:p.id,values:[p.name,p.sku,p.category,p.stock,money(p.cost),money(p.stock*p.cost),money(p.price),money(p.stock*p.price)]}))};
      }
      case 'expired-items': {
        const expired=(state.units||[]).filter(unit=>unit.status==='in_stock'&&unit.expiryDate&&businessDateKey(unit.expiryDate, businessTimezone)<today).sort((a,b)=>(a.expiryDate||'').localeCompare(b.expiryDate||''));
        return {title:'Expired Items Report',description:'Tracked individual units currently in stock whose recorded expiry date has passed. Untracked batch expiry is not included.',note:'Current snapshot of tracked units in stock; the selected date range does not change current unit status.',columns:['Product','IMEI / Serial','Expiry Date','Current Status','Cost'],rows:expired.map(unit=>({id:unit.id,values:[getProduct(unit.productId)?.name||'Unknown product',[unit.imei,unit.serial].filter(Boolean).join(' / ')||unit.id,dateText(unit.expiryDate||''),unit.status,money(unit.cost||0)]}))};
      }
      case 'grn-selling': {
        const map=new Map<string,{name:string;received:number;purchaseCost:number;sold:number;salesValue:number;stock:number}>();
        purchases.forEach(purchase=>purchase.items.forEach(item=>{const v=map.get(item.productId)||{name:item.name,received:0,purchaseCost:0,sold:0,salesValue:0,stock:getProduct(item.productId)?.stock||0};v.received+=item.qty;v.purchaseCost+=item.qty*item.cost;map.set(item.productId,v);}));
        sales.forEach(sale=>sale.items.forEach(item=>{const v=map.get(item.productId)||{name:item.name,received:0,purchaseCost:0,sold:0,salesValue:0,stock:getProduct(item.productId)?.stock||0};v.sold+=item.qty;v.salesValue+=item.qty*item.price-(item.discount||0);map.set(item.productId,v);}));
        return {title:'GRN And Selling Report',description:'Compares received purchase quantities and completed sale quantities for the selected period, alongside current stock. Fully exchanged original bills are excluded; replacement sales are separate.',columns:['Item','Received Qty','Purchase Cost','Sold Qty','Sales Value','Current Stock'],rows:[...map.entries()].sort((a,b)=>a[1].name.localeCompare(b[1].name)).map(([id,v])=>({id,values:[v.name,v.received,money(v.purchaseCost),v.sold,money(v.salesValue),v.stock]}))};
      }
      case 'inventory-movements': {
        const movements = (state.inventoryTransactions || []).filter(tx => inDateRange(tx.occurredAt, from, to, businessTimezone)).sort((a,b)=>b.occurredAt.localeCompare(a.occurredAt));
        return { title: 'Inventory Movement History', description: 'Recorded stock receipts, sales, returns, adjustments and other inventory movements. Quantities are signed: positive adds stock and negative removes stock.', columns: ['Date & Time','Product','Movement','Quantity','Reference','Processed By','Reason'], rows: movements.map(tx=>({id:tx.id,values:[dateText(tx.occurredAt)+' '+new Intl.DateTimeFormat('en-GB', { timeZone: businessTimezone, timeStyle: 'short' }).format(new Date(tx.occurredAt)),getProduct(tx.productId)?.name||'Unknown product',tx.type,tx.quantity,tx.referenceNo||tx.referenceId||'—',tx.by||'—',tx.reason||'—']})) };
      }
      case 'stock-adjustment-register': {
        const rows = buildStockAdjustmentRows(state.inventoryTransactions || [], state.products || [], from, to, businessTimezone);
        return {
          title: 'Stock Adjustment & Unit Deletion Register',
          description: 'A dated register of manual stock increases/decreases and tracked inventory-unit deletions, using the immutable inventory ledger.',
          note: 'Only STOCK_ADJUSTMENT and UNIT_DELETE ledger events are included; receipts, sales, refunds, exchanges and supplier returns are kept separate. The current ledger does not store a historical unit-cost snapshot or a structured reason for manual adjustments, so this report shows signed quantities only and labels generic reasons as Not captured at source. It is not yet a monetary shrinkage valuation.',
          columns: ['Date & Time','Product','Event Type','Signed Quantity','Direction','Reference','Recorded By','Reason','Tracked Units'],
          rows: rows.map(row=>({id:row.id,values:[dateText(row.date)+' '+new Intl.DateTimeFormat('en-GB', { timeZone: businessTimezone, timeStyle: 'short' }).format(new Date(row.date)),row.productName,row.eventType,row.quantity,row.direction,row.reference||'—',row.by,row.reason,row.trackedUnitCount||'—']})),
        };
      }
      case 'supplier-purchase-history': {
        const map = new Map<string,{name:string;grns:number;units:number;value:number;returns:number;payments:number}>();
        const getRow = (id:string,name:string) => {
          const row=map.get(id)||{name,grns:0,units:0,value:0,returns:0,payments:0};
          map.set(id,row);
          return row;
        };
        purchases.forEach(purchase=>{
          const row=getRow(purchase.supplierId||purchase.supplierName,purchase.supplierName);
          row.grns+=1;
          row.units+=purchase.items.reduce((sum,item)=>sum+item.qty,0);
          row.value+=purchase.total;
        });
        (state.purchaseReturns||[]).filter(item=>inDateRange(item.date,from,to,businessTimezone)).forEach(item=>{
          getRow(item.supplierId,item.supplierName).returns+=item.total;
        });
        (state.supplierPayments||[]).filter(payment=>inDateRange(payment.date,from,to,businessTimezone)).forEach(payment=>{
          const supplier=getSupplier(payment.supplierId);
          getRow(payment.supplierId,supplier?.name||'Unknown supplier').payments+=payment.amount;
        });
        return {
          title:'Supplier Purchase Summary',
          description:'Received GRNs, supplier returns and payments recorded within the selected period. Payment totals are not automatically allocated to individual invoices.',
          columns:['Supplier','Received GRNs','Units Received','Purchase Value','Supplier Returns','Payments Recorded','Net Payable Movement'],
          rows:[...map.entries()].sort((a,b)=>(b[1].value-b[1].returns-b[1].payments)-(a[1].value-a[1].returns-a[1].payments)).map(([id,v])=>({id,values:[v.name,v.grns,v.units,money(v.value),money(v.returns),money(v.payments),money(v.value-v.returns-v.payments)]})),
        };
      }
      case 'balance-overview': {
        const stockValue=state.products.filter(p=>p.active&&!p.isService).reduce((sum,p)=>sum+p.stock*p.cost,0);
        const receivables=state.customers.reduce((sum,c)=>sum+Math.max(0,c.creditBalance),0);
        const receivedPurchases=state.purchases.filter(p=>p.status==='received').reduce((sum,p)=>sum+p.total,0);
        const supplierReturns=(state.purchaseReturns||[]).reduce((sum,item)=>sum+Math.max(0,item.total),0);
        const supplierPayments=(state.supplierPayments||[]).reduce((sum,p)=>sum+p.amount,0);
        const payables=Math.round((receivedPurchases-supplierReturns-supplierPayments)*100)/100;
        return {title:'Balance Overview',description:'Limited operational snapshot from recorded POS data; this is not a complete statutory balance sheet.',note:'Current operational snapshot, not a historical balance report. It excludes cash and bank balances, fixed assets, loans, taxes, opening balances and other accounting adjustments. Do not use it as a formal financial statement.',columns:['Balance Component','Recorded Amount','Basis'],rows:[{id:'stock',values:['Inventory at cost',money(stockValue),'Current product stock × current unit cost']},{id:'receivables',values:['Customer credit balances',money(receivables),'Sum of positive customer credit balances']},{id:'payables',values:['Net supplier balance',money(payables),'Received purchases less recorded supplier returns and payments; negative can indicate supplier credit; opening balances may be missing']}]};
      }
      case 'repair-operations': {
        const rows = buildRepairOperationsRows(state.repairs || [], from, to, new Date().toISOString(), businessTimezone);
        return {
          title: 'Repair Operations & Turnaround Report',
          description: 'Repair jobs grouped by intake date with technician, status, device trace and elapsed time.',
          note: 'The current repair record stores parts and a labour amount but does not define a separate customer charge/revenue field. This report therefore does not calculate repair revenue or profit.',
          columns: ['Job No','Received','Customer','Device','IMEI / Serial','Technician','Status','Promised','Completed','Delivered','Elapsed Hours','Parts Cost','Recorded Labour Amount'],
          rows: rows.map(row=>({id:row.id,values:[row.jobNo,dateText(row.receivedAt),row.customerName,row.device,row.imeiOrSerial||'—',row.technicianName,row.status.toUpperCase(),dateText(row.promisedAt),dateText(row.completedAt),dateText(row.deliveredAt),row.elapsedHours??'—',money(row.partsCost),money(row.labourAmount)]})),
        };
      }
      case 'repair-parts-consumption': {
        const rows = buildRepairPartsConsumptionRows(state.repairs || [], state.inventoryTransactions || [], state.products || [], from, to, businessTimezone);
        return {
          title: 'Repair Parts Consumption Report',
          description: 'Parts actually deducted from stock for delivered repair jobs, linked to the job, device, technician and ledger reference.',
          note: 'Only recorded REPAIR_PARTS inventory-ledger events are included; planned or unposted parts are excluded. The ledger does not retain a historical part-cost snapshot, so this report does not estimate parts cost or repair profit.',
          columns: ['Deduction Date','Job No','Customer','Device','IMEI / Serial','Technician','Part','Quantity Used','Deducted By','Stock Reference'],
          rows: rows.map(row=>({id:row.id,values:[dateText(row.date),row.jobNo,row.customerName,row.device,row.imeiOrSerial||'—',row.technicianName,row.partName,row.quantityUsed,row.deductedBy,row.reference||'—']})),
        };
      }
      case 'warranty-claims': {
        const rows = buildWarrantyClaimRows(state.warrantyClaims || [], from, to, businessTimezone);
        return {
          title: 'Warranty Claims History',
          description: 'Warranty claims by created date, including device identifier, status, resolution and closure time.',
          columns: ['Claim No','Created','Customer','Product','IMEI / Serial','Issue','Status','Closed','Days to Close','Resolution','Created By'],
          rows: rows.map(row=>({id:row.id,values:[row.claimNo,dateText(row.createdAt),row.customerName,row.productName,row.imeiOrSerial||'—',row.issue,row.status.toUpperCase(),dateText(row.closedAt),row.daysToClose??'Open',row.resolution||'—',row.by]})),
        };
      }
      case 'warranty-expiry': {
        const rows = buildWarrantyExpiryRows(state.units || [], state.products, from, to, today, businessTimezone);
        return {
          title: 'Warranty Expiry Report',
          description: 'Tracked units with a recorded warranty expiry date in the selected range.',
          note: 'Only unit records with warrantyExpiresAt are included. Product-level warranty months without a saved unit expiry date are not inferred.',
          columns: ['Product','IMEI / Serial','Unit Status','Warranty Expires','Days to Expiry','Sale Bill','Recorded Unit Cost'],
          rows: rows.map(row=>({id:row.id,values:[row.productName,row.imeiOrSerial||row.id,row.status.toUpperCase(),dateText(row.warrantyExpiresAt),row.daysToExpiry<0?Math.abs(row.daysToExpiry)+' days expired':row.daysToExpiry+' days',row.saleBillNo||'—',money(row.cost)]})),
        };
      }
      case 'imei-serial-trace': {
        const rows = buildImeiTraceRows(state.units || [], state.products, from, to, businessTimezone);
        return {
          title: 'IMEI / Serial Device Trace Report',
          description: 'Tracked device-unit records with purchase, sale, current status and warranty references.',
          note: 'This is the current unit-record trace, not a complete event audit. Use Stock Movement History for retained inventory ledger events.',
          columns: ['Product','IMEI','Serial','Status','Purchase Ref','Sale Bill','Added','Sold','Warranty Expires','Branch Ref'],
          rows: rows.map(row=>({id:row.id,values:[row.productName,row.imei||'—',row.serial||'—',row.status.toUpperCase(),row.purchaseId||'—',row.saleBillNo||'—',dateText(row.createdAt),dateText(row.soldAt),dateText(row.warrantyExpiresAt),row.branchId||'—']})),
        };
      }
      case 'day-end-reconciliation': {
        const rows = buildDaySessionRows(state.sessions || [], from, to, businessTimezone);
        return {
          title: 'Day-End Cash Session Reconciliation',
          description: 'Cashier sessions with recorded opening float, expected cash, counted closing cash and variance.',
          note: 'Variance is taken from the saved session or derived as closing minus expected when both values exist. Open sessions have no final counted amount.',
          columns: ['Date','Cashier','Opening Float','Expected Cash','Counted Closing','Variance','Session Status','Closed At','Closed By','Branch Ref'],
          rows: rows.map(row=>({id:row.id,values:[dateText(row.date),row.cashierName,money(row.opening),row.expected===null?'—':money(row.expected),row.closing===null?'—':money(row.closing),row.variance===null?'—':money(row.variance),row.status,dateText(row.closedAt),row.closedBy||'—',row.branchId||'—']})),
        };
      }
      case 'expense-detail': {
        const rows = buildExpenseRows(state.expenses || [], from, to, businessTimezone);
        return {
          title: 'Expense Detail Report',
          description: 'Recorded expenses by date, category, payment method, staff member and branch reference.',
          columns: ['Date','Category','Description','Amount','Payment Method','Recorded By','Branch Ref'],
          rows: rows.map(row=>({id:row.id,values:[dateText(row.date),row.category,row.note||'—',money(row.amount),row.paymentMethod,row.by,row.branchId||'—']})),
        };
      }
      case 'customer-sales-returns': {
        const rows = buildCustomerSalesReturnRows(state.sales || [], state.customerCreditPayments || [], state.customers || [], from, to, businessTimezone);
        return {
          title: 'Customer Sales & Returns Profile',
          description: 'Registered-customer sales, recorded refunds and credit collections for the selected dates, with current open credit shown separately.',
          note: 'Selected dates filter sales, refund events and credit collections. Current outstanding is an all-time snapshot from completed credit invoices after saved allocations. Credit collections include saved legacy/unallocated customer settlements. Walk-in sales without a customer ID are excluded; exchange adjustments are not treated as refund events.',
          columns: ['Customer','Sales Bills','Units Sold','Gross Sales','Refund Events','Refund Amount','Net Sales','Credit Collections','Current Outstanding','Last Purchase (Range)','Last Collection (Range)'],
          rows: rows.map(row=>({id:row.id,values:[row.customerName,row.salesBills,row.unitsSold,money(row.grossSales),row.refundEvents,money(row.refundAmount),money(row.netSales),money(row.creditCollections),money(row.currentOutstanding),dateText(row.lastPurchaseAt),dateText(row.lastCollectionAt)]})),
        };
      }
      case 'customer-credit-collections': {
        const rows = buildCustomerCreditCollectionRows(state.customerCreditPayments || [], state.customers || [], from, to, businessTimezone);
        return {
          title: 'Customer Credit Collection History',
          description: 'Recorded customer credit settlements with payment method, linked invoices, collector and branch reference.',
          note: 'Rows show saved collection records. Unallocated / legacy entries are kept visible; they are not silently assigned to invoices.',
          columns: ['Collection Date','Customer','Collected Amount','Payment Method','Invoice References','Allocated Amount','Unallocated Amount','Collected By','Branch Ref','Note'],
          rows: rows.map(row=>({id:row.id,values:[dateText(row.date),row.customerName,money(row.amount),row.paymentMethod,row.invoiceReferences,money(row.allocatedAmount),money(row.unallocatedAmount),row.collectedBy,row.branchId||'—',row.note||'—']})),
        };
      }
      case 'supplier-account-statement': {
        const rows = buildSupplierAccountStatementRows(state.suppliers || [], state.purchases || [], state.supplierPayments || [], state.purchaseReturns || [], from, to, businessTimezone);
        return {
          title: 'Supplier Account Statement',
          description: 'Supplier-wise chronological activity with brought-forward balance, GRN purchases, purchase returns, payments and running balance.',
          note: 'Opening balances are reconstructed only from saved received purchases, returns and payments before the selected start date. Manually imported supplier opening balances are not stored in the current data model and are excluded. All supplier payments are shown as account credits, including payments without a purchase link; they are not assigned to a specific invoice. Pending purchase orders are excluded. Negative balances indicate recorded supplier credit.',
          columns: ['Date','Supplier','Event','Reference','Debit (LKR)','Credit (LKR)','Running Balance (LKR)','Payment Method','Recorded By','Note'],
          rows: rows.map(row=>({id:row.id,values:[dateText(row.date),row.supplierName,row.eventType,row.reference,money(row.debit),money(row.credit),money(row.balance),row.paymentMethod||'—',row.recordedBy||'—',row.note||'—']})),
        };
      }
      case 'supplier-payable-ageing': {
        const rows = buildSupplierPayableAgeingRows(state.purchases || [], state.supplierPayments || [], state.purchaseReturns || [], from, to, today, businessTimezone);
        return {
          title: 'Supplier Payable Ageing by GRN Receipt Date',
          description: 'Open received supplier invoices grouped by age since GRN receipt, using only returns and payments linked to each purchase.',
          note: 'Age bands measure days since the recorded GRN receipt date, not days overdue. Contractual supplier due dates are not stored. Payments without a purchase/invoice link are not allocated to individual invoices and are excluded from this invoice-level ageing; reconcile them in the supplier account ledger. Pending purchase orders are excluded.',
          columns: ['Age Band','Days Since Receipt','Supplier','PO / GRN Reference','Supplier Invoice','Received Date','Invoice Total','Linked Returns','Linked Payments','Outstanding'],
          rows: rows.map(row=>({id:row.id,values:[row.ageBand,row.daysSinceReceived,row.supplierName,row.purchaseOrder,row.supplierInvoiceNo||'—',dateText(row.receivedAt),money(row.invoiceTotal),money(row.returnValue),money(row.linkedPayments),money(row.outstanding)]})),
        };
      }
      case 'customer-statement': {
        const rows = buildCustomerStatementRows(state.sales || [], state.customerCreditPayments || [], from, to, state.customers || [], businessTimezone);
        return {
          title: 'Customer Account Activity Statement',
          description: 'Chronological customer invoice and credit-collection activity for the selected period. Search by customer name or invoice number.',
          note: 'This is an activity statement, not a reconstructed opening/running balance. It includes completed customer invoices, the initially recorded payment, allocated credit collections and unallocated/legacy collections. Refunds, returns, exchanges and imported opening balances are not included in this activity ledger; verify those separately before using it as a complete customer account balance.',
          columns: ['Date','Customer','Event','Reference','Debit','Credit','Payment Method','Recorded By','Note'],
          rows: rows.map(row=>({id:row.id,values:[dateText(row.date),row.customerName,row.eventType,row.reference,money(row.debit),money(row.credit),row.paymentMethod,row.recordedBy,row.note]})),
        };
      }
      case 'customer-credit-outstanding': {
        const rows = buildCustomerCreditOutstandingRows(state.sales || [], state.customerCreditPayments || [], from, to, today, businessTimezone);
        return {
          title: 'Customer Credit Outstanding by Invoice',
          description: 'Open invoice balances after recorded payment allocations, grouped by customer and bill.',
          note: 'Days since invoice is shown for reference only. The current data model has no contractual due date, so this report does not label invoices overdue or create aging buckets.',
          columns: ['Invoice','Invoice Date','Customer','Invoice Total','Initially Paid','Allocated Settlements','Outstanding','Last Collection','Days Since Invoice'],
          rows: rows.map(row=>({id:row.id,values:[row.billNo,dateText(row.invoiceDate),row.customerName,money(row.invoiceTotal),money(row.amountPaid),money(row.settledAmount),money(row.outstanding),dateText(row.lastCollectionAt),row.daysSinceInvoice]})),
        };
      }
      case 'customer-credit-ageing': {
        const rows = buildCustomerCreditOutstandingRows(state.sales || [], state.customerCreditPayments || [], from, to, today, businessTimezone);
        return {
          title: 'Customer Credit Ageing by Invoice Date',
          description: 'Open customer credit balances grouped into age bands calculated from each invoice date.',
          note: 'Age bands measure days since invoice, not days overdue. NexFix does not currently store contractual due dates, so this report must not be used as a legal overdue/penalty calculation. Only invoices with a remaining outstanding balance are included.',
          columns: ['Age Band','Days Since Invoice','Invoice','Invoice Date','Customer','Invoice Total','Initially Paid','Allocated Settlements','Outstanding','Last Collection'],
          rows: rows.map(row=>({id:row.id,values:[getCustomerCreditAgeingBand(row.daysSinceInvoice),row.daysSinceInvoice,row.billNo,dateText(row.invoiceDate),row.customerName,money(row.invoiceTotal),money(row.amountPaid),money(row.settledAmount),money(row.outstanding),dateText(row.lastCollectionAt)]})),
        };
      }
      default:
        return {title:'Report not found',description:'Choose a report from the Report Center.',columns:['Status'],rows:[]};
    }
  }, [deferredFrom,deferredTo,deferredReportType,state.customers,state.customerCreditPayments,state.exchanges,state.expenses,state.inventoryTransactions,state.products,state.purchaseReturns,state.purchases,state.repairs,state.reverseRequests,state.audit,state.sales,state.sessions,state.supplierPayments,state.suppliers,state.units,state.warrantyClaims,state.quotations,state.held,state.users,today,businessTimezone]);

  const displayDataset = useMemo<Dataset>(() => ({
    ...dataset,
    title: tReport(dataset.title, language),
    description: tReport(dataset.description, language),
    columns: dataset.columns.map(column => tReport(column, language)),
    note: dataset.note ? tReport(dataset.note, language) : undefined,
    rows: dataset.rows,
  }), [dataset, language]);
  const filtered = useMemo(() => {
    const q = deferredSearch.trim().toLocaleLowerCase();
    if (!q) return dataset.rows;
    return dataset.rows.filter(row => row.values.some(value => {
      const raw = String(value).toLocaleLowerCase();
      const localized = language === 'si' ? tReport(String(value), language).toLocaleLowerCase() : raw;
      return raw.includes(q) || localized.includes(q);
    }));
  }, [dataset.rows, deferredSearch, language]);
  const pageData = useMemo(() => paginateReportRows(filtered, page, pageSize), [filtered, page, pageSize]);
  const displayRows = useMemo(() => pageData.rows.map(row => ({
    ...row,
    values: row.values.map(value => typeof value === 'string' ? tReport(value, language) : value),
  })), [pageData.rows, language]);
  const translateRowsForExport = () => filtered.map(row => row.values.map(value => typeof value === 'string' ? tReport(value, language) : value));
  const glossary = buildReportGlossary(dataset);
  const displayGlossary = glossary.map(item => ({
    term: tReport(item.term, language),
    meaning: tReport(item.meaning, language),
  }));
  const headingTitle = isChangingReport ? tReport('Preparing report...', language) : displayDataset.title;
  const headingDescription = isChangingReport ? tReport('Loading selected report data...', language) : displayDataset.description;
  const exportExcel = () => {
    setXlsxError('');
    try {
      const headers = displayDataset.columns;
      // Keep the visible headings bilingual, but classify column formats from the
      // stable English source labels so Sinhala exports retain numeric/currency formats.
      const formatHeaders = dataset.columns;
      const moneyColumns = formatHeaders
        .map((header, index) => ({ header: header.toLowerCase(), index }))
        .filter(({ header }) =>
          /amount|sales value|gross sales|net sales|profit|unit cost|stock cost|stock retail|price|refund|discount|tax|outstanding|payment|cash|balance|payable|receivable|commission|labour|labor|bill total|invoice total|purchase value/.test(header)
          && !/qty|quantity|units|days|count|bills|hours|percent|%/.test(header),
        )
        .map(({ index }) => index);
      const numberColumns = formatHeaders
        .map((header, index) => ({ header: header.toLowerCase(), index }))
        .filter(({ header }) => /qty|quantity|units|bills|count|days|hours|lines|items|lead/.test(header))
        .map(({ index }) => index);
      const percentColumns = formatHeaders
        .map((header, index) => ({ header: header.toLowerCase(), index }))
        .filter(({ header, index }) =>
          /percent|%|margin|rate/.test(header)
          && dataset.rows.some(row => typeof row.values[index] === 'string' && /^-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%$/.test(row.values[index].trim())),
        )
        .map(({ index }) => index);
      const dateColumns = formatHeaders
        .map((header, index) => ({ header: header.toLowerCase().trim(), index }))
        .filter(({ header }) =>
          /^(date(?: & time)?|event date|deduction date|collection date|invoice date|sale date|po date|received(?: at| date)?|created(?: at)?|held at|valid until|converted sale date|estimated stockout date|added|sold|promised|completed|delivered|closed(?: at)?|warranty expires|expiry date|last purchase(?: \(range\))?|last collection(?: \(range\))?)$/.test(header),
        )
        .map(({ index }) => index);
      const rows = normalizeReportRowsForExcel(translateRowsForExport(), moneyColumns, numberColumns, percentColumns, dateColumns);
      const dateRange = isCurrentSnapshot
        ? 'Current snapshot'
        : (from || 'All recorded dates') + ' to ' + (to || 'No end date');
      const workbook = createReportWorkbookBlob([
        {
          name: 'Report',
          headers,
          rows,
          moneyColumns,
          numberColumns,
          percentColumns,
          dateColumns,
        },
        {
          name: 'About',
          headers: ['Field', 'Value'],
          rows: [
            ['Report', displayDataset.title],
            ...buildReportScopeMetadataRows(state.settings),
            ['Description', displayDataset.description],
            ['Date range', dateRange],
            ['Search filter', deferredSearch.trim() || 'All rows'],
            ['Exported rows', filtered.length],
            ['Generated at', new Date().toISOString()],
            ['Important note', displayDataset.note || ''],
          ],
        },
      ]);
      downloadXlsx(workbook, 'NexFix-' + reportType + '-' + exportPeriod + '.xlsx');
    } catch (error) {
      setXlsxError(error instanceof Error
        ? 'Excel export failed: ' + error.message
        : 'Excel export could not be completed. Please use CSV or Print / Save PDF for now.');
    }
  };

  const buildCrystalRequest = () => {
    const dateRange = isCurrentSnapshot
      ? 'Current snapshot'
      : (from || 'All recorded dates') + ' to ' + (to || 'No end date');
    return createCrystalReportRequest({
      reportId: reportType,
      title: displayDataset.title,
      description: displayDataset.description,
      shopName: state.settings.shopName || 'Shop name not configured',
      branchName: state.settings.branchId || 'Main / local branch',
      businessTimezone,
      dateRange,
      searchFilter: deferredSearch.trim() || 'All rows',
      importantNote: displayDataset.note || '',
      generatedAt: new Date().toISOString(),
      language,
      columns: displayDataset.columns,
      rows: translateRowsForExport(),
    });
  };

  const exportCrystalFormat = async (format: 'pdf' | 'xls' | 'rtf' | 'doc') => {
    setCrystalMessage('');
    const desktop = (window as Window & {
      nexfixDesktop?: {
        exportCrystalReport?: (payload: CrystalReportRequest & { format: 'pdf' | 'xls' | 'rtf' | 'doc' }) => Promise<{ ok?: boolean; cancelled?: boolean; fileName?: string; error?: string }>;
      };
    }).nexfixDesktop;
    if (!desktop?.exportCrystalReport) {
      setCrystalMessage('Crystal export is available only in the Windows desktop app.');
      return;
    }
    setCrystalBusy(true);
    try {
      const result = await desktop.exportCrystalReport({ ...buildCrystalRequest(), format });
      if (result?.ok) setCrystalMessage('Crystal file saved: ' + (result.fileName || format.toUpperCase()));
      else if (!result?.cancelled) setCrystalMessage(result?.error || 'Crystal export could not be completed.');
    } catch (error) {
      setCrystalMessage(error instanceof Error ? error.message : 'Crystal export could not be completed.');
    } finally {
      setCrystalBusy(false);
    }
  };

  const openCrystalViewer = async () => {
    setCrystalMessage('');
    const desktop = (window as Window & {
      nexfixDesktop?: {
        openCrystalViewer?: (payload: CrystalReportRequest & { title: string }) => Promise<{ ok?: boolean; closed?: boolean; error?: string }>;
      };
    }).nexfixDesktop;
    if (!desktop?.openCrystalViewer) {
      setCrystalMessage('Crystal Viewer is available only in the Windows desktop app.');
      return;
    }
    setCrystalBusy(true);
    try {
      const result = await desktop.openCrystalViewer({ ...buildCrystalRequest(), title: displayDataset.title });
      if (result?.ok) setCrystalMessage('Crystal Viewer closed.');
      else setCrystalMessage(result?.error || 'Crystal Viewer could not be opened.');
    } catch (error) {
      setCrystalMessage(error instanceof Error ? error.message : 'Crystal Viewer could not be opened.');
    } finally {
      setCrystalBusy(false);
    }
  };

  const exportCsv=()=>{
    const exportRows = translateRowsForExport();
    downloadFile('NexFix-'+reportType+'-'+exportPeriod+'.csv',toCsv([displayDataset.columns,...exportRows]),'text/csv;charset=utf-8');
  };
  const exportJson=()=>{
    const exportRows = translateRowsForExport();
    downloadFile('NexFix-'+reportType+'-'+exportPeriod+'.json',JSON.stringify({
      metadata:{report:displayDataset.title,shop:state.settings.shopName||'Shop name not configured',branchId:state.settings.branchId||null,businessTimezone:businessTimezone,description:displayDataset.description,note:displayDataset.note||null,glossary:displayGlossary,reportType,dateRange:isCurrentSnapshot?null:{from:from||null,to:to||null},snapshot:isCurrentSnapshot,generatedAt:new Date().toISOString(),search:deferredSearch.trim()||null,rowCount:filtered.length},
      columns:displayDataset.columns,
      rows:exportRows.map(values=>Object.fromEntries(displayDataset.columns.map((column,index)=>[column,values[index]??null]))),
    },null,2),'application/json;charset=utf-8');
  };
  const exportHtml=()=>{
    const exportRows = translateRowsForExport();
    const filename='NexFix-'+reportType+'-'+exportPeriod;
    const header=displayDataset.columns.map(column=>'<th>'+htmlEscape(column)+'</th>').join('');
    const body=exportRows.map(values=>'<tr>'+values.map(value=>'<td>'+htmlEscape(value)+'</td>').join('')+'</tr>').join('');
    const note=displayDataset.note?'<p class="note">'+htmlEscape(displayDataset.note)+'</p>':'';
    const shopScope='Shop: '+htmlEscape(state.settings.shopName||'Shop name not configured')+' · Branch: '+htmlEscape(state.settings.branchId||'Not set / local default')+' · Timezone: '+htmlEscape(businessTimezone);
    const guide=displayGlossary.length?'<section class="guide"><h2>'+htmlEscape(tReport('How to read this report',language))+'</h2><ul>'+displayGlossary.map(item=>'<li><strong>'+htmlEscape(item.term)+':</strong> '+htmlEscape(item.meaning)+'</li>').join('')+'</ul></section>':'';
    const content='<!doctype html><html lang="'+(language==='si'?'si':'en')+'"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+htmlEscape(displayDataset.title)+'</title><style>body{font:14px Arial,sans-serif;margin:24px;color:#20242b}h1{font-size:22px}p{color:#555}.note{padding:12px;background:#fff8e6;border-left:4px solid #d99a22}.meta{margin:16px 0;padding:12px;background:#f4f6f8;border-radius:8px}.guide{margin:16px 0;padding:12px;background:#f4f6f8;border-radius:8px}.guide h2{font-size:16px}.guide li{margin:6px 0}table{border-collapse:collapse;width:100%;font-size:12px}th,td{border:1px solid #d8dde3;padding:8px;text-align:left;vertical-align:top}th{background:#eef1f5}tr:nth-child(even){background:#fafbfc}@media print{body{margin:8mm}table{font-size:10px}}</style></head><body><h1>'+htmlEscape(displayDataset.title)+'</h1><p>'+htmlEscape(displayDataset.description)+'</p>'+note+guide+'<div class="meta">'+shopScope+'<br>'+(isCurrentSnapshot?'Current snapshot · Date range not applicable':'Date range: '+htmlEscape(from||'All recorded dates')+' to '+htmlEscape(to||'No end date'))+' · Rows: '+filtered.length+' · Generated: '+htmlEscape(new Date().toLocaleString())+'</div><table><thead><tr>'+header+'</tr></thead><tbody>'+body+'</tbody></table></body></html>';
    downloadFile(filename+'.html',content,'text/html;charset=utf-8');
  };

  return (
    <div className="report-print">
      <PageHeading chip={tReport("Reports",language)} chipTone="violet" title={headingTitle} sub={headingDescription} actions={<div className="flex flex-wrap gap-2"><PageBackButton /><div className="inline-flex rounded-lg border border-line p-1" aria-label="Report language"><button type="button" className={"px-2 py-1 text-xs rounded "+(language==="en"?"bg-violet-600 text-white":"text-sub")} onClick={()=>setLanguage("en")}>English</button><button type="button" className={"px-2 py-1 text-xs rounded "+(language==="si"?"bg-violet-600 text-white":"text-sub")} onClick={()=>setLanguage("si")}>සිංහල</button></div>{!isResultsStale ? <ReportPrintButton label={tReport("Print all filtered rows / Save PDF",language)} onClick={() => setIsPrintReady(true)}/> : <span className="px-2 py-2 text-xs text-sub" aria-live="polite">{tReport("Updating results...",language)}</span>}{(crystalStatus?.availableReportIds?.includes(reportType) || crystalStatus?.availableReportIds?.includes('*')) && <>
          <button className="btn btn-outline" onClick={openCrystalViewer} disabled={!filtered.length || isResultsStale || crystalBusy || displayDataset.columns.length > 32 || filtered.length > 25000} title="Open the Crystal viewer with page navigation, print and export tools"><FileBarChart size={14}/> {crystalBusy ? 'Crystal…' : 'Crystal Viewer'}</button>
          <button className="btn btn-outline" onClick={() => exportCrystalFormat('pdf')} disabled={!filtered.length || isResultsStale || crystalBusy || displayDataset.columns.length > 32 || filtered.length > 25000}><Download size={14}/> Crystal PDF</button>
          <button className="btn btn-outline" onClick={() => exportCrystalFormat('xls')} disabled={!filtered.length || isResultsStale || crystalBusy || displayDataset.columns.length > 32 || filtered.length > 25000}><Download size={14}/> Crystal Excel</button>
        </>}<button className="btn btn-outline" onClick={exportExcel} disabled={!filtered.length || isResultsStale}><Download size={14}/> {tReport("Excel (.xlsx)",language)}</button><button className="btn btn-outline" onClick={exportCsv} disabled={!filtered.length || isResultsStale}><Download size={14}/> {tReport("CSV (opens in Excel)",language)}</button><button className="btn btn-outline" onClick={exportJson} disabled={!filtered.length || isResultsStale}><Download size={14}/> JSON</button><button className="btn btn-outline" onClick={exportHtml} disabled={!filtered.length || isResultsStale}><Download size={14}/> HTML</button></div>}/>
      {crystalStatus && <div className="card p-3 mb-4 text-xs text-sub" role="status">
        <strong className="text-main">Crystal Reports:</strong>{' '}
        {crystalStatus.helperAvailable
          ? crystalStatus.runtimeAvailable
            ? 'SAP Crystal x64 runtime detected' + (crystalStatus.engineFileVersion || crystalStatus.engineAssemblyVersion ? ' (' + (crystalStatus.engineFileVersion || crystalStatus.engineAssemblyVersion) + ')' : '')
            : 'Bridge found, but the SAP Crystal x64 .NET runtime was not detected'
          : (crystalStatus.error || 'Crystal bridge is not available in this build')}
        {crystalStatus.runtimeAvailable && (!crystalStatus.availableReportIds || crystalStatus.availableReportIds.length === 0)
          ? ' · No reviewed .rpt templates are installed yet. Native Excel, CSV and Print / PDF remain available.'
          : ''}
      </div>}
      {crystalMessage && <div className="mb-4 rounded-lg border border-violet-500/30 bg-violet-500/5 px-3 py-2 text-sm text-violet-700" role="status">{crystalMessage}</div>}
      {xlsxError && <div className="mb-4 rounded-lg border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-sm text-rose-600" role="alert">{xlsxError}</div>}
      {!isCurrentSnapshot && <div className="card p-4 mb-5 flex flex-wrap items-end gap-3 no-print">
        <label className="text-xs font-semibold text-sub">{tReport(isPlanningHistory ? "History from" : "From date",language)}<input type="date" className="input mt-1" value={from} max={to} onChange={event=>setFrom(event.target.value)}/></label>
        {!isPlanningHistory && <label className="text-xs font-semibold text-sub">{tReport("To date",language)}<input type="date" className="input mt-1" value={to} min={from} onChange={event=>setTo(event.target.value)}/></label>}
        <div className="flex flex-wrap gap-1.5">
          <button type="button" className="btn btn-outline text-xs" onClick={()=>applyDatePreset('7d')}>{tReport("7 days",language)}</button>
          <button type="button" className="btn btn-outline text-xs" onClick={()=>applyDatePreset('30d')}>{tReport("30 days",language)}</button>
          <button type="button" className="btn btn-outline text-xs" onClick={()=>applyDatePreset('90d')}>{tReport("90 days",language)}</button>
          <button type="button" className="btn btn-outline text-xs" onClick={()=>applyDatePreset('month')}>{tReport("This month",language)}</button>
          {!isPlanningHistory && <button type="button" className="btn btn-outline text-xs" onClick={()=>applyDatePreset('all')}>{tReport("All time",language)}</button>}
        </div>

      </div>}
      <div className="card p-3 mb-5 text-sm text-sub">{isCurrentSnapshot ? tReport('Current snapshot — date range filtering is not available for this report.', language) : tReport('Search the currently filtered report rows.', language)}</div>
      <div className="mb-5 no-print"><SearchInput value={search} onChange={setSearch} placeholder={tReport("Search this report...",language)}/></div>
      {displayDataset.note && <div className="card p-4 mb-5 border-amber-400/40 text-sm text-amber-800">{displayDataset.note}</div>}
      {displayGlossary.length > 0 && <details className="card p-4 mb-5 no-print">
        <summary className="cursor-pointer text-sm font-bold text-ink">{tReport("How to read this report",language)}</summary>
        <dl className="mt-3 grid gap-3 sm:grid-cols-2">
          {displayGlossary.map(item => <div key={item.term}><dt className="text-xs font-bold text-ink">{item.term}</dt><dd className="mt-1 text-xs text-sub">{item.meaning}</dd></div>)}
        </dl>
      </details>}
      <div className={'card overflow-hidden transition-opacity report-print-current-page ' + (isResultsStale ? 'opacity-60' : '')} aria-busy={isResultsStale}>
        {isDatasetUpdating
          ? <div className="p-8 text-center text-sm text-sub" role="status" aria-live="polite">{tReport('Loading selected report data...',language)}</div>
          : filtered.length===0
            ? <div className="p-6"><EmptyState icon={<FileBarChart size={25}/>} title={tReport("No report rows found",language)} sub={tReport("Try another date range or search term.",language)}/></div>
            : <div className="overflow-x-auto"><table className="w-full min-w-[760px]"><thead><tr>{displayDataset.columns.map(column=><th className="th" key={column}>{column}</th>)}</tr></thead><tbody>{displayRows.map(row=><tr key={row.id}>{row.values.map((value,index)=><td className={index===0?'td font-semibold':'td'} key={index}>{value}</td>)}</tr>)}</tbody></table></div>}
      </div>
      {isPrintReady && <div className="report-print-all-rows">
        <table className="w-full min-w-[760px]">
          <thead><tr>{displayDataset.columns.map(column=><th className="th" key={column}>{column}</th>)}</tr></thead>
          <tbody>{filtered.map(row=><tr key={row.id}>{row.values.map((value,index)=><td className={index===0?'td font-semibold':'td'} key={index}>{typeof value === 'string' ? tReport(value, language) : value}</td>)}</tr>)}</tbody>
        </table>
      </div>}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3 no-print">
        <div className="flex flex-wrap items-center gap-3 text-xs text-sub">
          <span>{tReport('Showing',language)} {filtered.length ? pageData.startIndex + 1 : 0} {tReport('to',language)} {pageData.endIndex} {tReport('of',language)} {filtered.length} {tReport('rows',language)}</span>
          <label className="flex items-center gap-2">{tReport('Rows per page',language)}
            <select className="input py-1 text-xs" value={pageSize} onChange={event=>{setPageSize(Number(event.target.value));setPage(1);}}>
              {[25,50,100,250].map(size=><option key={size} value={size}>{size}</option>)}
            </select>
          </label>
          {(search !== deferredSearch || isDatasetUpdating) && <span aria-live="polite">{tReport(isDatasetUpdating ? 'Loading selected report data...' : 'Updating results...',language)}</span>}
        </div>
        <div className="flex items-center gap-2">
          <button type="button" className="btn btn-outline text-xs" onClick={()=>setPage(1)} disabled={pageData.page<=1}>{tReport('First',language)}</button>
          <button type="button" className="btn btn-outline text-xs" onClick={()=>setPage(current=>Math.max(1,current-1))} disabled={pageData.page<=1}>{tReport('Previous',language)}</button>
          <span className="text-xs font-semibold text-sub">{tReport('Page',language)} {pageData.page} {tReport('of',language)} {pageData.pageCount}</span>
          <button type="button" className="btn btn-outline text-xs" onClick={()=>setPage(current=>Math.min(pageData.pageCount,current+1))} disabled={pageData.page>=pageData.pageCount}>{tReport('Next',language)}</button>
          <button type="button" className="btn btn-outline text-xs" onClick={()=>setPage(pageData.pageCount)} disabled={pageData.page>=pageData.pageCount}>{tReport('Last',language)}</button>
        </div>
      </div>
      <p className="mt-2 text-xs text-sub">{tReport('Exports and Print / Save PDF include all filtered rows; the on-screen table shows the current page.',language)} · {tReport('Based on the currently stored POS records.',language)}</p>
    </div>
  );
}
