import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('Report Center keeps all seven categories and every shortcut path is unique', () => {
  const source = read('../src/pages/Reports.tsx');
  const start = source.indexOf('  const reportGroups = [');
  const end = source.indexOf('\n  const canOpenReportItem', start);
  assert.ok(start >= 0 && end > start, 'report group block must exist');
  const catalog = source.slice(start, end);
  const categories = [...catalog.matchAll(/title: '([^']+)'/g)].map(match => match[1]);
  const labels = [...catalog.matchAll(/label: '([^']+)'/g)].map(match => match[1]);
  const paths = [...catalog.matchAll(/path: '([^']+)'/g)].map(match => match[1]);
  assert.equal(categories.length, 7);
  assert.equal(labels.length, 57);
  assert.equal(new Set(paths).size, paths.length, 'each shortcut must have a unique target');
  assert.ok(categories.includes('Profit & Finance'));
  assert.ok(categories.includes('Customers & Credit'));
  assert.ok(categories.includes('Purchases & Suppliers'));
  assert.ok(catalog.includes("detail: 'Cash, card, bank, online transfer, mobile and credit payment totals'"), 'Payment Breakdown must advertise Online Transfer');
  const reportLanguage = read('../src/lib/reportLanguage.ts');
  assert.ok(reportLanguage.includes('["ONLINE TRANSFER", "මාර්ගගත බැංකු හුවමාරුව"]'), 'Online Transfer tender must be translated in Sinhala reports');
  assert.ok(catalog.includes("path: '/reports/view/quotation-conversion'"));
  assert.ok(catalog.includes("path: '/reports/view/exchange-register'"));
  assert.ok(read('../src/pages/ReportView.tsx').includes("case 'quotation-conversion':"));
  assert.ok(read('../src/pages/ReportView.tsx').includes("case 'exchange-register':"));
  assert.ok(catalog.includes("path: '/reports/view/held-sales-register'"));
  assert.ok(read('../src/pages/ReportView.tsx').includes("case 'held-sales-register':"));
  assert.ok(read('../src/pages/ReportView.tsx').includes("'audit-history', 'held-sales-register'"), 'held carts should default to all recorded dates so older active holds are not hidden');
  const mainWorkbook = read('../src/pages/Reports.tsx');
  for (const sheet of ['Quotation Conversion & Status', 'Exchange & Return Register', 'Held Sales Register']) {
    assert.ok(mainWorkbook.includes("name: '" + sheet + "'"), 'main multi-sheet XLSX must include ' + sheet);
  }
  assert.ok(mainWorkbook.includes('buildQuotationConversionRows('));
  assert.ok(mainWorkbook.includes('buildExchangeRegisterRows('));
  assert.ok(mainWorkbook.includes('buildHeldSalesRows('));
  assert.ok(mainWorkbook.includes("row.cartDiscountMode === 'pct' ? tReport('Percent', language) : tReport('LKR', language)"), 'held sales discount mode should follow the selected report language');
});

test('every detailed Report Center route maps to a ReportView case, with no orphan detail cases', () => {
  const catalog = read('../src/pages/Reports.tsx');
  const view = read('../src/pages/ReportView.tsx');
  const start = catalog.indexOf('  const reportGroups = [');
  const end = catalog.indexOf('\n  const canOpenReportItem', start);
  const groupBlock = catalog.slice(start, end);
  const routeSlugs = [...groupBlock.matchAll(/path: '\/reports\/view\/([^']+)'/g)].map(match => match[1]).sort();
  const caseSlugs = [...view.matchAll(/case '([^']+)':/g)].map(match => match[1]).sort();
  assert.equal(routeSlugs.length, 45);
  assert.deepEqual(routeSlugs, caseSlugs);
});

test('report filter guidance uses the selected Sinhala or English language', () => {
  const view = read('../src/pages/ReportView.tsx');
  assert.ok(view.includes("tReport('Current snapshot — date range filtering is not available for this report.', language)"));
  assert.ok(view.includes("tReport('Search the currently filtered report rows.', language)"));
});

test('Report Center date range memo only tracks date-bearing data and system-start settings', () => {
  const reports = read('../src/pages/Reports.tsx');
  assert.ok(reports.includes('const reportSystemStartDate = useMemo('));
  for (const dependency of [
    'state.sales', 'state.purchases', 'state.expenses', 'state.products',
    'state.customers', 'state.suppliers', 'state.units', 'state.repairs',
    'state.warrantyClaims', 'state.purchaseReturns', 'state.grns',
    'state.settings.systemStartDate',
  ]) {
    assert.ok(reports.includes(dependency), 'system start date must refresh when ' + dependency + ' changes');
  }
  assert.ok(reports.includes('[period, custom, reportSystemStartDate, businessTimezone]'));
  assert.ok(!reports.includes('[period, custom, state]'), 'unrelated POS state updates must not invalidate the date range memo');
});

test('other date-filtered pages pass the active shop timezone through their shared date helpers', () => {
  const grn = read('../src/pages/GRNReport.tsx');
  const sales = read('../src/pages/SalesHistory.tsx');
  const dashboard = read('../src/pages/Dashboard.tsx');
  const expenses = read('../src/pages/Expenses.tsx');
  assert.ok(grn.includes('periodRange(period, custom, getEffectiveSystemStartDate(state, state.settings.systemStartDate, undefined, businessTimezone), businessTimezone)'));
  assert.ok(grn.includes('inRange(getPurchaseReportDate(p), [from, to], businessTimezone)'));
  assert.ok(!grn.includes('inRange(getPurchaseReportDate(p), [from, to])'));
  assert.ok(!grn.includes('inRange(row.date, [from, to])'));
  assert.ok(sales.includes('saleBusinessDateKey(s, businessTimezone)'));
  assert.ok(sales.includes('periodRange(range === \'all\' ? \'all\' : range, undefined, getEffectiveSystemStartDate(state, state.settings.systemStartDate, undefined, businessTimezone), businessTimezone)'));
  assert.ok(dashboard.includes('periodRange(\'today\', undefined, undefined, businessTimezone)'));
  assert.ok(!dashboard.includes('periodRange(\'today\')'));
  assert.ok(!dashboard.includes('periodRange(\'week\')'));
  assert.ok(!dashboard.includes('periodRange(\'month\')'));
  assert.ok(dashboard.includes('inRange(saleBusinessDateKey(s, businessTimezone), range, businessTimezone)'));
  assert.ok(expenses.includes('inRange(e.date, periodRange(\'month\', undefined, undefined, businessTimezone), businessTimezone)'));
  assert.ok(expenses.includes('dkey(e.date, businessTimezone)'));
});

test('summary Report Center filters sales by saved business date and passes shop timezone to exports', () => {
  const reports = read('../src/pages/Reports.tsx');
  assert.ok(reports.includes('saleBusinessDateKey(s, businessTimezone) >= rangeDayKey(from)'));
  assert.ok(reports.includes('saleBusinessDateKey(s, businessTimezone) <= rangeDayKey(to)'));
  assert.ok(reports.includes('saleBusinessDateKey(s, businessTimezone) >= rangeDayKey(compareRange[0])'));
  assert.ok(reports.includes('inBusinessRange(e.date, [from, to])'));
  assert.ok(reports.includes('buildProfitLossReport(state.sales || [], state.expenses || [], rangeDayKey(from), rangeDayKey(to), businessTimezone)'));
  assert.ok(reports.includes('buildRecordedTaxSummary(state.sales || [], rangeDayKey(from), rangeDayKey(to), businessTimezone)'));
  assert.ok(reports.includes('buildExchangeRegisterRows(state.exchanges || [], reportFrom, reportTo, businessTimezone)'));
  assert.ok(!reports.includes('s.businessDate || s.date'), 'summary sales filters must use the shared saved-business-date fallback');
});

test('daily analytics chart is windowed while the workbook retains the full daily range', () => {
  const reports = read('../src/pages/Reports.tsx');
  const series = read('../src/lib/dailyReportSeries.ts');
  assert.ok(reports.includes('const dailyChart = useMemo(() => daily.slice(-62), [daily])'));
  assert.ok(reports.includes('<AreaChart data={dailyChart}'));
  assert.ok(reports.includes('rows: daily.map('), 'XLSX daily summary must include all selected dates');
  assert.ok(series.includes('const currentByDay = aggregate(sales)'));
  assert.ok(series.includes("from './utils.ts'"), 'daily helper must reuse the shared timezone-safe date-key implementation');
  assert.ok(series.includes('const asOfKey = businessDateKey(asOf, timezone)'), 'daily chart must stop at the current shop business day');
  assert.ok(series.includes('currentKey > asOfKey'), 'daily chart must not show future business dates');
  assert.ok(series.includes('new Date(Date.UTC(year, month - 1, day + index))'), 'daily chart must use host-timezone-independent calendar-day arithmetic');
  assert.ok(!series.includes('sales.filter('), 'daily aggregation must not rescan all sales for every day');
});

test('report detail lookups use indexed product and supplier maps instead of repeated full-array searches', () => {
  const view = read('../src/pages/ReportView.tsx');
  assert.ok(view.includes('const getProduct = (id: string)'));
  assert.ok(view.includes('const getSupplier = (id: string)'));
  assert.ok(view.includes('getProduct(item.productId)?.category'));
  assert.ok(view.includes('getSupplier(product?.supplierId||\'\')?.name'));
  assert.ok(!view.includes('state.products.find('), 'detail reports must not linearly scan products for every transaction row');
  assert.ok(!view.includes('state.suppliers.find('), 'detail reports must not linearly scan suppliers for every transaction row');
});

test('quotation and exchange reports keep Sinhala translations for titles and supporting labels', () => {
  const language = read('../src/lib/reportLanguage.ts');
  for (const term of [
    'Quotation Conversion & Status',
    'Quotation lifecycle grouped by quotation creation date, including converted bill references.',
    'Quote No',
    'Exchange & Return Register',
    'Returned Items',
    'Additional Amount',
    'Created',
    'Tax',
    'DRAFT',
    'SENT',
    'ACCEPTED',
    'REJECTED',
    'EXPIRED',
    'CONVERTED',
    'Subtotal (LKR)',
    'Discount (LKR)',
    'Tax (LKR)',
    'Cash Refund (LKR)',
    'Additional Amount (LKR)',
    'Line Value Before Cart Adjustments (LKR)',
    'Shipping (LKR)',
    'Salesman Commission',
    'Credit Due',
  ]) {
    assert.ok(language.includes(term), 'Sinhala report dictionary must include: ' + term);
  }
  const view = read('../src/pages/ReportView.tsx');
  assert.ok(view.includes('state.quotations,state.held,state.users,today'), 'quotation changes must invalidate the memoized detail dataset');
  assert.ok(view.includes('state.exchanges,state.expenses'), 'exchange report must track the saved exchange data');
});

test('detail report Print / Save PDF includes every filtered row while the screen stays paginated', () => {
  const view = read('../src/pages/ReportView.tsx');
  const styles = read('../src/index.css');
  assert.ok(view.includes('report-print-all-rows'));
  assert.ok(view.includes('const [isPrintReady, setIsPrintReady] = useState(false);'));
  assert.ok(view.includes('window.requestAnimationFrame(() => window.print())'));
  assert.ok(view.includes('{isPrintReady && <div className="report-print-all-rows">'));
  assert.ok(view.includes('onClick={() => setIsPrintReady(true)}'));
  const printButton = read('../src/components/ReportPrintButton.tsx');
  assert.ok(printButton.includes('onClick={onClick || (() => window.print())}'));
  assert.ok(view.includes('{filtered.map(row=>'));
  assert.ok(view.includes('Print all filtered rows / Save PDF'));
  assert.ok(view.includes('Exports and Print / Save PDF include all filtered rows'));
  assert.ok(styles.includes('.report-print-current-page { display: none !important; }'));
  assert.ok(styles.includes('.report-print-all-rows { display: block !important; }'));
  assert.ok(styles.includes('.report-print thead { display: table-header-group; }'));
});

test('each detailed report exports all filtered rows to a real XLSX workbook', () => {
  const view = read('../src/pages/ReportView.tsx');
  assert.ok(view.includes("import { buildReportScopeMetadataRows, createReportWorkbookBlob, normalizeReportRowsForExcel } from '../lib/reportWorkbook'"), 'detail reports must use the shared XLSX writer, normalize formatted numeric cells and attach shop scope metadata');
  assert.ok(view.includes("import { downloadXlsx } from 'excel-bridge'"), 'detail reports must download a real XLSX file');
  assert.ok(view.includes('const exportExcel = () =>'));
  assert.ok(view.includes('normalizeReportRowsForExcel(translateRowsForExport(), moneyColumns, numberColumns, percentColumns, dateColumns)'), 'detail XLSX must export formatted currency, grouped numeric strings, percentages and dates as native Excel values');
  assert.ok(view.includes('const percentColumns = formatHeaders'), 'percentage columns must be detected from untranslated source labels');
  assert.ok(view.includes('percentColumns,') , 'percentage columns must receive Excel percentage formatting');
  assert.ok(view.includes('const dateColumns = formatHeaders'), 'date columns must be detected from untranslated source labels');
  assert.ok(view.includes('dateColumns,') , 'date columns must receive Excel date formatting');
  assert.ok(view.includes('estimated stockout date'), 'forecast stockout dates must be recognized');
  assert.ok(view.includes('held at'), 'held-sale timestamps must be recognized');
  assert.ok(view.includes('last purchase(?: \\(range\\))?'), 'supplier purchase dates must be recognized');
  assert.ok(view.includes('last collection(?: \\(range\\))?'), 'customer collection dates must be recognized');

  assert.ok(view.includes('(?:' + String.fromCharCode(92) + 'd{1,3}'), 'percentage detection regex must match numeric digits, not a literal backslash');
  assert.ok(!view.includes(String.fromCharCode(92).repeat(2) + 'd{1,3}'), 'percentage detection must not double-escape digit classes');
  assert.ok(view.includes('const translateRowsForExport = () => filtered.map('), 'XLSX must read all filtered rows, not only the current page');
  const normalized = view.replace(/\s+/g, ' ');
  assert.ok(normalized.includes("name: 'Report', headers, rows, moneyColumns, numberColumns, percentColumns, dateColumns,"), 'XLSX sheet must receive the full row array and every detected column format');
  assert.ok(view.includes("name: 'About'"), 'XLSX must include report date/filter metadata');
  assert.ok(view.includes('onClick={exportExcel} disabled={!filtered.length || isResultsStale}'));
  assert.ok(view.includes('setXlsxError'), 'XLSX failures must be shown to the user instead of silently failing');
  assert.ok(view.includes('const formatHeaders = dataset.columns'), 'numeric format detection must use untranslated source labels');
  assert.ok(view.includes('const headers = displayDataset.columns'), 'visible XLSX headings must still follow the selected report language');
  assert.ok(view.includes('const moneyColumns = formatHeaders'), 'Sinhala XLSX exports must keep currency formatting');
  assert.ok(view.includes('const numberColumns = formatHeaders'), 'Sinhala XLSX exports must keep quantity formatting');
});

test('unit, credit collection and repair-parts reports use indexed joins for large histories', () => {
  const helpers = read('../src/lib/operationsReports.ts');
  assert.ok(helpers.includes('const productNames = new Map(products.map('), 'unit reports should index product names once');
  assert.ok(helpers.includes('const customerNames = new Map(customers.map('), 'credit collections should index customer names once');
  assert.ok(helpers.includes('const repairPartsByJob = new Map<string, Map<string, string>>()'), 'repair report should index parts by job and product');
  assert.ok(!helpers.includes('products.find('), 'unit reports must not scan the products list for every tracked unit');
  assert.ok(!helpers.includes('customers.find('), 'credit collections must not scan customers for every payment');
  assert.ok(!helpers.includes('job?.parts.find('), 'repair reports must not scan job parts for every ledger transaction');
});

test('commission and future-planning screens are discoverable and keep pagination', () => {
  const catalog = read('../src/pages/Reports.tsx');
  const app = read('../src/App.tsx');
  const commissionPage = read('../src/pages/SalesmanCommission.tsx');
  assert.ok(catalog.includes("path: '/salesman-commission'"));
  assert.ok(app.includes('path="/salesman-commission"'));
  assert.ok(commissionPage.includes('paginateReportRows'));
  assert.ok(commissionPage.includes('pageData.rows.map'));
  assert.ok(commissionPage.includes('useReportLanguage'));
  assert.ok(commissionPage.includes('...rows.map(s=>[s.billNo'), 'CSV must export all filtered bills, not only the visible page');
  assert.ok(commissionPage.includes(".filter(s => s.status === 'completed')"), 'fully exchanged original bills must not be counted as commissionable sales');
  assert.ok(commissionPage.includes('const exportExcel = () =>'));
  assert.ok(commissionPage.includes("name: tReport('Salesman Commission', language)"));
  assert.ok(commissionPage.includes('rows: rows.map(s => {'), 'commission XLSX must export all filtered rows, not only the current page');
  assert.ok(commissionPage.includes("import { createReportWorkbookBlob } from '../lib/reportWorkbook'"));
  assert.ok(commissionPage.includes("import { downloadXlsx } from 'excel-bridge'"));
  assert.ok(commissionPage.includes('staffById'), 'commission lookups must use the indexed staff map');
  assert.ok(catalog.includes("path: '/reports/view/future-planning'"));
  const view = read('../src/pages/ReportView.tsx');
  assert.ok(view.includes('const toMs = new Date(today + \'T23:59:59.999\').getTime()'));
  assert.ok(view.includes('!isPlanningHistory && <label'), 'future planning must not offer a historical end date when only current stock is available');
  assert.ok(view.includes('!isPlanningHistory && <button type="button"'), 'future planning must not expose a misleading All Time preset');
  assert.ok(view.includes('const isResultsStale = isDatasetUpdating || search !== deferredSearch'));
  assert.ok(view.includes('disabled={!filtered.length || isResultsStale}'), 'exports must not run against stale search results');
  assert.ok(view.includes("useDeferredValue(reportType, '')"), 'new detail views must render a loading state before full row preparation');
  assert.ok(view.includes('role="status"'), 'initial report data preparation must be announced accessibly');
  const commission = read('../src/pages/SalesmanCommission.tsx');
  assert.ok(commission.includes('const commission = useMemo('), 'commission totals must not recalculate on every page change');
  const reports = read('../src/pages/Reports.tsx');
  assert.ok(reports.includes('dailyDayCount'), 'daily charts and exports must use calendar-day counts');
  const planning = read('../src/lib/futurePlanning.ts');
  assert.ok(planning.includes('const endDay = businessDateKey(asOf, timezone)'), 'demand history must use the shop-local calendar date');
  assert.ok(planning.includes('const startDay = shiftDateKey(endDay, -(safeDays - 1))'), 'demand history must include complete shop-local calendar days');
});


test('all report titles, descriptions, shortcut labels and column headings have Sinhala translations', () => {
  const language = read('../src/lib/reportLanguage.ts');
  const view = read('../src/pages/ReportView.tsx');
  const catalog = read('../src/pages/Reports.tsx');

  const dictionaryStart = language.indexOf('Object.fromEntries([');
  const dictionaryEnd = language.indexOf(']) as Record<string, string>', dictionaryStart);
  assert.ok(dictionaryStart >= 0 && dictionaryEnd > dictionaryStart, 'Sinhala dictionary must exist');
  const dictionaryLines = language
    .slice(dictionaryStart, dictionaryEnd)
    .split('\n')
    .filter(line => line.trim().startsWith('['));
  const translationKeys = new Set(dictionaryLines.map(line => {
    const entry = JSON.parse(line.trim().replace(/,$/, '')) as [string, string];
    return entry[0];
  }));
  const required = new Set<string>();

  for (const match of view.matchAll(/title:\s*'([^'\n]+)'/g)) required.add(match[1]);
  for (const match of view.matchAll(/description:\s*'([^'\n]+)'/g)) required.add(match[1]);
  for (const match of view.matchAll(/description:\s*tReport\('([^']+)'/g)) required.add(match[1]);
  for (const match of view.matchAll(/tReport\('([^']+)'/g)) required.add(match[1]);
  for (const match of catalog.matchAll(/tReport\('([^']+)'/g)) required.add(match[1]);
  for (const match of view.matchAll(/note:\s*'([^'\n]+)'/g)) required.add(match[1]);

  const glossaryStart = view.indexOf('const definitions:');
  const glossaryEnd = view.indexOf('return definitions.filter', glossaryStart);
  assert.ok(glossaryStart >= 0 && glossaryEnd > glossaryStart, 'report glossary definitions must exist');
  const glossaryBlock = view.slice(glossaryStart, glossaryEnd);
  for (const match of glossaryBlock.matchAll(/(?:term|meaning):\s*'([^']+)'/g)) required.add(match[1]);

  const groupStart = catalog.indexOf('  const reportGroups = [');
  const groupEnd = catalog.indexOf('\n  const canOpenReportItem', groupStart);
  assert.ok(groupStart >= 0 && groupEnd > groupStart, 'Report Center groups must exist');
  const groupBlock = catalog.slice(groupStart, groupEnd);
  for (const match of groupBlock.matchAll(/title:\s*'([^'\n]+)'/g)) required.add(match[1]);
  for (const match of groupBlock.matchAll(/description:\s*'([^'\n]+)'/g)) required.add(match[1]);
  for (const match of groupBlock.matchAll(/label:\s*'([^'\n]+)'/g)) required.add(match[1]);
  for (const match of groupBlock.matchAll(/detail:\s*'([^'\n]+)'/g)) required.add(match[1]);

  for (const match of view.matchAll(/columns:\s*\[([\s\S]*?)\]/g)) {
    for (const column of match[1].matchAll(/'((?:[^'\\]|\\.)*)'/g)) {
      const value = column[1].split("\\'").join("'");
      const isPlaceholder = value.startsWith('{') && value.endsWith('}');
      if (value !== ')' && !value.endsWith('(') && !isPlaceholder) required.add(value);
    }
  }

  const missing = [...required].filter(value => !translationKeys.has(value));
  assert.deepEqual(missing, [], 'every Report Center title, description, note, glossary entry, shortcut and static column label must have a Sinhala translation');
});


test('detailed report all-time ranges begin at the effective shop system start date', () => {
  const view = read('../src/pages/ReportView.tsx');
  assert.ok(view.includes("import { getEffectiveSystemStartDate } from '../lib/systemStart'"));
  assert.ok(view.includes('const reportSystemStartDate = useMemo(() => getEffectiveSystemStartDate({'));
  assert.ok(view.includes('state.settings.systemStartDate'));
  assert.ok(view.includes('getReportDateDefaults(reportType, reportNow, reportSystemStartDate, businessTimezone)'));
  assert.ok(view.includes('from: allHistory ? systemStartDate :'));
  assert.ok(view.includes("? reportSystemStartDate"));
  for (const dependency of [
    'state.sales', 'state.purchases', 'state.expenses', 'state.products',
    'state.customers', 'state.suppliers', 'state.units', 'state.repairs',
    'state.warrantyClaims', 'state.purchaseReturns', 'state.grns',
    'state.settings.systemStartDate',
  ]) {
    assert.ok(view.includes(dependency), 'detail report system start must refresh when ' + dependency + ' changes');
  }
});
