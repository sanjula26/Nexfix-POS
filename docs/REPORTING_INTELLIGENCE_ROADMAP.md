# NexFix POS — Reporting Intelligence Roadmap

Status: research-backed implementation plan, reviewed 2026-12-15. This document separates implemented features from candidates that still require source data or acceptance tests. It is not an accounting or tax-compliance certification.

## Reporting principles

1. Prefer posted/recorded transactions and traceable source references over totals reconstructed from current product settings.
2. Every report must state its date basis, included/excluded statuses, and whether values are actual, snapshots, or estimates.
3. Show actuals separately from projections. Forecasts must expose the history window, method, confidence/data sufficiency, and known omissions.
4. Never estimate historical stock, COGS, due dates, tax adjustments, branch ownership, or missing approvals from today's values.
5. Keep detailed reports and exports Admin-only until server-enforced branch isolation is verified (see GitHub Issue #259).
6. Keep native Report Center, XLSX, CSV, JSON, HTML and Print/Save PDF paths working as fallbacks. Crystal Reports must not be a single point of failure for daily POS operations.

## Research reviewed

- Lightspeed Retail X-Series reporting catalogue: sales history/summary, revenue, gross profit, margin, discounts, tax, returns, average sale value, product/customer/brand/supplier/category/staff/outlet dimensions; inventory summary, replenishment, performance, dusty inventory, sell-through and recently-out-of-stock reports.  
  https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534093525915-Basic-and-advanced-reporting-in-Retail-POS-X-Series
- Lightspeed sell-through definitions include closing inventory, units sold per day, sell-through rate and days cover.  
  https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534083755675-Using-the-sell-through-inventory-report
- Lightspeed advanced inventory measure definitions include missed sales only when sufficient in-stock history exists, COGS based on cost at sale time, margin, GMROI, inventory turns and historical start/closing inventory.  
  https://x-series-support.lightspeedhq.com/hc/en-us/articles/36918636674459-Understanding-Insights-and-advanced-reporting
- Microsoft Dynamics 365 Business Central lists inventory transaction detail, inventory availability, inventory valuation and item-age composition reports.  
  https://learn.microsoft.com/en-us/dynamics365/business-central/reports-available-reports
- Business Central analysis reports compare turnover, gross profit, quantities, periods and deviations using posted transactions/value entries, with drill-down to source transactions.  
  https://learn.microsoft.com/en-us/dynamics365/business-central/bi-how-create-analysis-views-reports
- Business Central cash-flow reporting distinguishes cash movement, income/expense, cash cycle and forecasts; forecasts use confirmed sales/purchases, payables and receivables and avoid duplicate orders.  
  https://learn.microsoft.com/en-us/dynamics365/business-central/finance-analyze-cash-flow
- Sri Lanka IRD VAT consolidated Act (up to 2025) describes record-keeping obligations; registered persons must maintain books, vouchers, bank statements, invoices/credit/debit notes and stock records needed to verify tax liability.  
  https://www.ird.gov.lk/en/publications/Value%20Added%20Tax_Acts/VAT_Act_No_14%5BE%5D_2002_%28Consolidation_2025%29.pdf
- Sri Lanka IRD Gazette No. 2500/106 (06 Aug 2026) amends Gazette No. 2481/22 and moves the revised VAT tax-invoice format effective date from 01 Jul 2026 to **01 Oct 2026**; all other matters remain unchanged. The earlier May 2026 circular still mentions July and must be read with the later Gazette.  
  https://www.ird.gov.lk/en/publications/Gazette_Documents/2026_2500_106_E.pdf  
  https://www.ird.gov.lk/en/publications/Gazette_Documents/2026_2481-22_E.pdf

- Lightspeed Retail X-Series sales summary supports custom date ranges, sales/revenue/gross-profit/margin/discount/tax measures, comparison with the same period in the previous year, and XLSX/CSV exports. Its documentation warns that product comparison totals can be misleading when only products sold in both periods are included.  
  https://x-series-support.lightspeedhq.com/hc/en-us/articles/25534089010715-Using-the-sales-summary-report
- Lightspeed individual sales performance reports compare staff sales, COGS, gross profit, margin and tax across date ranges.  
  https://x-series-support.lightspeedhq.com/hc/en-us/articles/25533691932315-Using-the-individual-sales-performance-report
- Microsoft Business Central analysis reports compare turnover, quantities, gross profit and percentage across periods, with drill-down to underlying transactions.  
  https://learn.microsoft.com/en-us/dynamics365/business-central/bi-how-create-analysis-views-reports

## Implemented on PR #320

### Sales & Profit Outlook

- New helper: `src/lib/salesProfitForecast.ts`.
- New Admin-protected detail report: `/reports/view/sales-profit-forecast`.
- Report Center shortcut and `Sales Profit Outlook` workbook sheet.
- Uses a rolling 180-calendar-day baseline in the Report Center workbook; the detail view supports a user-selected history range and defaults to 180 days.
- Uses completed sale records only. Fully exchanged original bills (all original units returned) are excluded; replacement items must be recorded as separate sales. Sales value is the saved bill total less saved sale tax (shipping remains included); recorded gross profit uses the saved sale-level profit.
- Projects 30/60/90 days using calendar-day averages. Confidence is High only with at least 180 days and 30 selling days; Medium with 90 days and 12 selling days; Low with 30 days and 6 selling days; otherwise Insufficient History.
- Explicitly excludes refunded/reversed bills and does not subtract later refund/exchange events from projected profit because returned-item cost/profit adjustments are not reliably stored. It does not forecast operating expenses, tax, future purchases, stockout effects, promotions or seasonality.
- This is a transparent baseline run-rate estimate, not an AI/seasonal model, net-profit forecast or statutory financial statement.

### Sales Period Comparison

- Added `buildSalesPeriodComparison` in `src/lib/operationsReports.ts`.
- Added Admin-only detail route `/reports/view/sales-period-comparison`, Report Center shortcut, Summary metadata and `Sales Period Comparison` XLSX sheet.
- Compares the selected inclusive calendar-day range with the immediately preceding equal-length range. It reports completed-bill gross sales (tax inclusive), recorded refunds/exchange credits, net sales after recorded refunds, completed bill count, units sold, average gross bill value and saved gross profit. Fully exchanged original bills are excluded because all original items were returned; replacement sales are separate.
- Refunds and exchange credits are assigned to their recorded event date; legacy fully-refunded bills without refund records are reconciled on the original bill date using the shared daily sales logic. The previous-period range is displayed explicitly.
- When the prior period is zero, percentage change is shown as `N/A (base is zero)` rather than Infinity or a misleading percentage.
- Recorded gross profit is not adjusted for later refund/exchange cost changes because reliable returned-item cost/profit adjustments are not stored. Net sales are tax-inclusive and can be negative when current-period refunds relate to older bills.
- Compares both the immediately preceding equal-length period and the same calendar dates in the previous year. Year-over-year change is calculated against the prior-year window; the immediately previous period remains visible for short-term trend context.
- Same-period-last-year comparison preserves the selected number of calendar days. When the selected start is 29 February and the prior year is not a leap year, the prior-year window starts on 28 February and extends for the same number of days; this prevents leap-day ranges from collapsing into shorter comparison windows. Refund and exchange event dates follow the same recorded-event-date treatment in all three windows.
- Regression tests cover month-length windows, refund event dates, legacy full-refund fallback, exchange credits, zero-data prior periods, invalid ranges, all-history date inference, prior-year totals and leap-day mapping.

### Staff Performance Comparison

- Added `buildCashierPeriodComparison` in `src/lib/operationsReports.ts` and the Admin-protected detail report `/reports/view/cashier-period-comparison`.
- The Report Center shortcut and `Staff Performance Comparison` XLSX sheet compare saved cashier sales, bill counts, units and recorded gross profit across the selected period, the preceding equal-length period and the same calendar dates in the prior year.
- Sales use the cashier ID/name saved on each bill. Refunds use the saved refund actor and event date; they are not silently assigned to the cashier who created the original bill. Name-only actors map to an ID only when the retained history has exactly one matching ID.
- Exchange credits are attributed only when an exchange cashier ID exists. Credits without that ID and refunds without actor information appear as separate unattributed activity rows. Legacy refunded bills without refund events are not allocated to a staff member.
- Recorded gross profit remains the saved bill profit before subsequent refund cost adjustments. This is an operational comparison, not a wage, commission, fraud or staff-quality judgement; review source bills and refund records before acting on it.
### Supplier Delivery Lead Time

- Added Admin-protected detail report `/reports/view/supplier-delivery-lead-time` and the `Supplier Delivery Lead Time` XLSX sheet.
- Measures calendar days between the saved purchase-order date and actual recorded `processedAt` receipt date; includes per-order detail and supplier average lead time for the selected receipt-date window.
- This is an actual lead-time report, not an on-time-delivery score. The data model does not store promised/expected receipt dates or partial-delivery milestones, so late/on-time classification and full supplier reliability metrics remain unavailable.

### Audit History

- Added Admin-only detail report `/reports/view/audit-history` to the Report Center.
- Uses the existing `POSState.audit` records and selected date range; displays event date/time, user, action, entity and recorded details, newest first.
- Included in the multi-sheet XLSX workbook as `Audit History`; the detail view supports CSV, JSON, HTML and Print / Save PDF.
- Scope is deliberately limited to events actually retained in the POS audit array. It is not a complete reconstruction of every historical action and is not a replacement for server, operating-system or security logs.

## Original owner-requested report catalogue — coverage check

| Originally discussed report | Current implementation / status |
| --- | --- |
| Daily and monthly sales | Date Wise Sales, Sales Period Comparison, daily summaries and date filters. |
| Cashier performance | Cashier Performance and Staff Performance Comparison, including prior-period and prior-year comparisons. |
| Payment breakdown | Payment Breakdown with recorded tender legs. |
| Item-wise profit | Item Wise Profits, Date Wise Profits and sales/profit analytics. |
| Customer outstanding | Customer Credit Outstanding, Credit Ageing, Customer Statement and Credit Collections. |
| Expenses and profit | Expense Detail, Date Wise Profits and sales/profit analytics; net profit is not represented as a complete statutory P&L. |
| Stock valuation | Current Inventory / Item Wise Stock snapshot and stock-cost value. Historical valuation remains blocked by missing complete dated cost/opening-stock history. |
| Stock movement | Inventory Movements and Stock Adjustment Register. |
| GRN history | GRN Reports, GRN And Selling, Purchases GRN and purchase-cost history. |
| Supplier purchases and returns | Supplier Purchase History, Supplier Returns, Supplier Account Statement, Supplier Payable Ageing, purchasing summary and actual Supplier Delivery Lead Time. |
| IMEI / serial tracking | IMEI / Serial Trace and tracked-unit history. |
| Day-end reporting | Day End Reports and Cash Session Reconciliation. |
| Branch / cashier comparison | Cashier comparison is implemented. Branch-level comparison remains blocked by server-enforced branch isolation Issue #259; UI-only filtering is not authorization. |
| Monthly performance | Sales Period Comparison, including same-calendar-period-last-year context. |
| Audit history | Added in this update as an Admin-only report and XLSX sheet; limited to retained POS audit entries. |

The original catalogue is represented in the current Report Center, with the explicit limitations above. It does **not** mean every advanced candidate below is already implemented or that Crystal Reports itself is integrated.

## Next candidates — only after data readiness checks

| Priority | Candidate | Why useful | Data gate before implementation |
| --- | --- | --- | --- |
| High | Dimensional comparison (product/category/brand/supplier/staff) and drill-down | Retail benchmarks support dimensions and drill-down to source transactions. | Same-period-last-year comparison is now implemented. Verify historical category snapshots, stable cashier/product identities and refund treatment before expanding dimensions. |
| High | Tax invoice compliance review / recorded tax summary | Sri Lanka VAT record keeping and the revised invoice format make accurate invoice metadata and audit trail important. | Current Sale has a sale-level tax amount and Customer has an optional TIN field, but Supplier has no TIN field; Settings has a taxRegistrationNo value that still needs a verified 9-digit TIN contract. SaleItem has no saved VAT rate/category or line-level taxable base, SaleRefund has no tax component, and the current bill number is not a dedicated Gazette-format tax-invoice serial. A reliable tax invoice/report therefore still needs explicit supplier/purchaser TIN handling, invoice serial/date, date of supply, VAT-only line selection, net supply value, VAT amount and inclusive total, plus linked credit/debit note and refund tax adjustments. Do not infer these from a single Sale.tax total or label an output as a VAT return/legal compliance report without tax review. |
| High | Inventory sell-through | Shows the proportion of available stock sold during a selected period and helps prioritize replenishment. | Need reliable opening stock at period start, dated receipts, sales, returns and adjustments per branch. Do not substitute today's stock for historical closing stock. |
| High | Historical inventory valuation / COGS reconciliation | Supports stock valuation and accounting reconciliation. | Need a complete dated inventory/value ledger, cost-at-receipt or weighted-average cost history, returns and adjustments. Current product cost × current stock is only a snapshot. |
| Medium | Inventory turns and GMROI | Helps compare stock investment efficiency across products/categories. | Requires COGS and average inventory value for the same period, including opening and closing valuations. Current on-hand values are insufficient. |
| Medium | Missed-sales / stockout opportunity | Estimates sales potentially lost while products were unavailable. | Need reliable stock availability intervals and enough in-stock days for a baseline; mark estimates separately and suppress low-data rows. |
| Medium | Full supplier delivery performance / on-time SLA | Actual order-to-receipt lead time is implemented. | Promised/expected receipt date, partial-delivery milestones and cancellation history are still needed before on-time/late reliability scores can be shown. |
| Medium | Cash-flow outlook | Helps identify future cash shortfalls/surpluses. | Need due dates/payment terms for receivables/payables, recurring expenses, confirmed orders and a cash/bank opening balance. Current invoice-age reports are not due-date ageing. |
| Medium | Branch-level report views | Useful for multi-branch managers. | Blocked until Issue #259 server-enforced branch isolation and negative cross-branch tests are completed. UI-only filtering is not authorization. |

## Sri Lankan tax data guardrails

- Do not assume every NexFix shop is VAT registered. Tax registration and tax-invoice mode must be explicit shop settings.
- Preserve the original sale/invoice values and issue correction documents as linked credit/debit notes rather than silently rewriting historical invoices.
- A recorded `Sale.tax` total alone is not enough to produce a reliable VAT return: the model must preserve applicable tax rate/category and taxable base at the line/document level, customer/supplier registration details where required, tax point/supply date, invoice identity and tax effects of returns/refunds.
- The revised invoice format requires a prominent TAX INVOICE heading; supplier and (where applicable) purchaser TIN/name/address; invoice serial in the prescribed YYMMM_QQQQ_XXXXX structure (up to 40 characters, no spaces); invoice date and date of supply; supply description and quantity; VAT-exclusive supply value, VAT charged and VAT-inclusive total; and payment mode. Gazette 2500/106 moves the effective date to 01 Oct 2026. Confirm the full Gazette specification and applicable exceptions with a qualified Sri Lankan tax professional before claiming compliance.

## Crystal Reports boundary

Crystal Reports remains a separate Windows x64/.NET Framework helper integration, not a browser-side React feature. The native Report Center remains the fallback. Keep runtime/developer installer separate, use allowlisted report IDs and local snapshot data, and verify SAP licensing before distributing templates or viewer functionality. See [CRYSTAL_REPORTS_INTEGRATION.md](./CRYSTAL_REPORTS_INTEGRATION.md).

## Acceptance checklist for each new report

- [ ] Exact source fields and event dates documented.
- [ ] Actual vs snapshot vs estimate clearly labeled.
- [ ] Refunds, exchanges, reversals, returns and opening balances handled or explicitly excluded.
- [ ] Custom date range, All Time, system-start-date and timezone boundaries tested.
- [ ] Branch isolation enforced server-side where applicable.
- [ ] Domain tests cover normal, boundary, missing-data and invalid-data cases.
- [ ] CSV/JSON/HTML/Print and XLSX workbook outputs agree with the same source rows.
- [ ] Windows print and Save-as-PDF layout checked on a shop PC before release.
- [ ] No report introduces a cloud dependency for offline use.


## Owner-requested report usability and Profit & Loss — 2026-12-15

- Added a persistent report-language preference shared by the Report Center and detailed report pages. English is the default; users can switch to Sinhala at any time. The initial Sinhala dictionary covers the Report Center, common report titles, key financial metrics, filters and frequently used column labels. Narrative text and less-common labels in older report views still need a complete translation pass; untranslated text remains in English rather than being hidden or corrupted.
- Added the Admin-only **Profit & Loss Summary** detail report and matching **Profit & Loss Summary** XLSX worksheet. It uses the same shared calculation helper for the on-screen report and workbook.
- Formula: Net Operating Result = POS-recorded sale.profit − saved POS expenses. It shows tax-inclusive bill totals, recorded gross profit, saved operating expenses, net operating result, gross/net margin and daily rows for the selected date range.
- This is an operational report, not a statutory/audited P&L. It excludes costs not entered as POS expenses, payroll not recorded as expenses, depreciation, financing, tax adjustments and later refund cost changes. It does not recalculate historical profit using today's product cost.
- Added unit tests for completed/exchanged/refunded status handling, date filtering, expense-only days and zero-sales margins. The new test is included in the test:domain CI command.
- Excel workbook percentage columns use an explicit percentage number format. Native XLSX remains a multi-sheet Report Center export; detailed report pages continue to offer CSV/JSON/HTML and Print/Save PDF rather than a per-detail XLSX button.


## Report navigation and responsiveness — 2026-12-15

### Easier report discovery

- Reorganized the Report Center shortcuts into seven practical categories: Sales & Billing; Profit & Finance; Inventory & Stock; Purchases & Suppliers; Customers & Credit; Repairs & Warranty; Cash, Security & Audit.
- Added bilingual search by report name, description and category; matches English and the available Sinhala translations. Category chips narrow the list. Collapsible category sections reduce visual clutter.
- Added locally saved star/favourite shortcuts for frequently opened reports. Favourites are stored on the current Windows/POS installation and are not synced between shop PCs.
- Preserved existing route targets and role gates. The 40 detailed `/reports/view/*` routes remain Admin-only while server-enforced branch isolation Issue #259 is unresolved; navigation changes do not widen permissions.

### Large report handling

- Detailed report tables default to 50 visible rows, with 25 / 50 / 100 / 250 row choices and bounded previous/next/first/last navigation.
- Search filtering uses React `useDeferredValue` so result-list rendering can yield to typing; only the visible page rows are localized and placed in the DOM. Full-row localization is deferred until the operator explicitly exports CSV, JSON or HTML.
- CSV, JSON and HTML exports include all currently filtered rows. The built-in Print / Save PDF preview explicitly prints the current page only, so operators are not misled about omitted pages.
- ReportView now skips building the date-filtered sales/purchase arrays for report types that do not use those arrays; this avoids scanning all bills and received purchase orders for unrelated reports such as Audit History, repairs, warranty, credit and stock snapshots.
- The Reports overview reuses memoized expense date-range arrays instead of rebuilding them on every state change.
- Added regression tests for pagination bounds/empty results, seven category integrity, unique shortcut targets and exact one-to-one mapping of the detailed Report Center links to the ReportView cases.

### Performance rationale and acceptance boundaries

- React guidance explains that `useDeferredValue` can keep a controlled input responsive while a slow list render updates at lower priority; it is not a substitute for measuring the work itself: https://react.dev/reference/react/useDeferredValue.
- web.dev recommends keeping main-thread tasks short and optimizing interaction latency. The INP good target is 200 ms or less at the 75th percentile; actual shop-PC performance still needs profiling with realistic local sales, audit and IMEI histories: https://web.dev/articles/optimize-inp and https://web.dev/articles/optimize-long-tasks.
- React's performance guidance recommends windowing for very long lists. This first pass uses 50-row pagination instead of adding a new virtualized-table dependency; if real shop data still produces slow first-page preparation, profile and add row virtualization in a separate tested change: https://legacy.reactjs.org/docs/optimizing-performance.html.
- No numeric load-time improvement is claimed yet: CI checks correctness and Windows packaging, not real operator-perceived load speed. Physical Windows shop-PC profiling is still required.
- English remains the default language. Sinhala translations cover the Report Center, common report labels, navigation, pagination and many workbook headings; long narrative notes and uncommon field values may remain in English where no safe translation has been verified.


### Additional data-supported report — Recorded Tax Summary — 2026-12-15

- Added Admin-only **Recorded Tax Summary** at `/reports/view/recorded-tax-summary` and the matching multi-sheet XLSX workbook tab.
- Uses only the saved `Sale.tax` amount on completed bills within the selected date range. Fully exchanged original bills are excluded; replacement sales are separate. Shows total, daily totals and per-bill recorded tax values.
- Refund/reversed bills are excluded; later refund events do not reduce the original recorded tax value in this view. Because line-level VAT rates/categories, taxable base, TIN-compliance metadata and tax adjustments for credit notes/refunds are not reliably stored, this is explicitly an operational POS snapshot and **not** a VAT return, legal tax invoice compliance report or filing calculation.
- Added regression tests for date-range filtering, completed/exchanged vs refunded/reversed statuses and non-finite tax values.


### Catalogue completion follow-up — Salesman Commission and Future Planning — 2026-12-15

- Added the existing **Salesman Performance & Commission** screen to the Sales & Billing category. This was a discoverability gap, not a new commission calculation; it uses the existing `commissionPct` settings and labels commission as an estimate, not payroll.
- Added an Admin-only **Future Stock & Demand Planning** detail report under Inventory & Stock. It uses the existing evidence-aware `buildFuturePlanning` helper to show current on-hand units, retained completed-sale demand, exchange adjustments, 30/60/90-day run-rate, stock-cover estimate, stockout date, suggested reorder quantity, estimated reorder cash and confidence reason.
- The default history window is 90 calendar days. The report uses a 14-day assumed supplier lead time and a 30-day target cover. These are visible assumptions, not stored supplier promises. It does not infer demand when an item was out of stock; products with no retained sales show insufficient history. Treat the result as a buying aid, not an automated purchase order.
- Latest source-level catalogue verification after these additions: 7 categories, 54 unique shortcut targets, 42 detail routes and 42 detail cases; no missing or orphan detail routes. Existing Salesman Commission route was verified in `App.tsx` and retains its existing Reports permission.
- The detailed-view navigation retains the Admin-only branch-safety boundary. Shortcut additions do not change role permissions or branch data isolation.


### Final catalogue and commission-table follow-up — 2026-12-15

- The Report Center now has **54 unique shortcut targets** across the seven categories. Of these, **42** are detailed `/reports/view/*` routes, with **42** matching `ReportView` cases and no missing/orphan route mappings. The existing `/salesman-commission` page is an additional non-detail shortcut, not counted as one of the 42 detail routes.
- The Salesman Performance & Commission page now uses the shared report language preference and 25/50/100/250-row pagination. Its summary KPI totals and CSV export still cover all filtered sales bills; only the visible table page is paginated. Salesman lookups use a memoized ID map rather than repeated linear user searches per bill.
- The future-planning detail excludes inactive products and non-stock services. It defaults to a 90-calendar-day history; the run-rate uses a 14-day lead-time assumption and 30-day target cover. It exposes low/insufficient-history confidence and does not invent demand during stockout periods.
- New catalogue regression coverage asserts the salesman commission shortcut is connected to its existing App route, that its table uses pagination, and that the future-planning shortcut is present.


### Future Planning date-window accuracy correction — 2026-12-15

- The Future Stock & Demand Planning detail now exposes **History From** only; the history window always ends today. It no longer offers a historical end-date selector that could imply an old stock snapshot exists.
- This matches the available data: demand can be calculated over a selected historical lookback, but on-hand stock is only a current snapshot. Stock cover, estimated stockout date and reorder suggestion therefore refer to current stock as of the report date, not stock at a past `To` date.
- The detail excludes inactive products and service items. Its note states the current-stock limitation, 14-day lead-time assumption and 30-day target stock cover.
- Added a catalogue regression assertion to prevent reintroducing a misleading historical end-date control while using current stock.

## Report responsiveness and final validation follow-up — 2026-12-16

### Report discovery and loading

- The current Report Center catalogue contains seven practical groups and 57 unique shortcuts. There are 45 detailed routes, each with one matching ReportView case and no missing/orphan mapping. Salesman Performance & Commission remains an additional shortcut to its existing permission-protected page.
- Detail views use 25/50/100/250-row pagination and deferred search. The initial detail route defers its heavy dataset preparation and announces a loading state; stale search/date results disable exports and hide Print/PDF until the displayed results match the current filters.
- Added Quotation Conversion & Status (quote creation date with saved sale-note conversion references), Exchange & Return Register (exchange event date), and Held Sales Register (active parked carts; explicitly not abandoned-sale revenue).
- Every detailed report now offers an XLSX workbook containing all filtered rows plus an About sheet with date/search/export metadata. CSV, JSON, HTML and Print / Save PDF include all currently filtered rows; the on-screen table remains paginated. The print-only table is rendered separately so large reports do not force every row into the interactive screen table. Physical shop-printer and PDF page-layout acceptance remains outstanding.
- The Salesman Commission page is also paginated. Staff lookup is indexed by ID and its estimated commission total is memoized so changing pages does not recalculate every bill.
- The favourite/pinned-report list is local to the current POS installation; it is not synced across devices.

### Large-history calculations

- Daily sales analytics now aggregates selected-period and comparison-period bill values once into calendar-day maps. It no longer filters the complete sales array separately for every chart day.
- The daily chart displays the most recent 62 days for readability and render efficiency; the XLSX Daily Summary retains every day in the selected date range, including All Time history.
- Calendar-day counts and generated dates use local calendar-date arithmetic, avoiding daylight-saving shifts from fixed 86,400,000 ms date increments.
- Future demand planning indexes legacy returns by bill and product once instead of scanning every legacy return for every sale. A regression test ensures a legacy return on one bill cannot reduce quantities sold on another bill.
- Report detail joins now build product/supplier indexes once, and unit/warranty, credit collection and repair-parts reports use ID maps instead of repeated per-row array scans.
- Stock XLSX export no longer uses quadratic duplicate scans: positive-stock and zero/negative-stock groups are disjoint by definition. The Report Center date-range memo is keyed to date-bearing data/settings rather than the entire POS state object.
- Report pagination and catalogue integrity tests remain part of test:domain.

### Performance evidence and remaining acceptance

- React useDeferredValue is used to keep input and route transitions responsive; it is not treated as a replacement for optimizing the underlying aggregation. The current detail view renders a loading placeholder on initial route entry while its dataset is prepared.
- Long report lists are bounded in the DOM by pagination. The main chart is bounded to the latest 62 calendar days; exports remain complete and are produced on demand.
- These source changes have correctness/regression coverage, but no numeric Windows-shop-PC load-time or INP improvement is claimed. Measure report open time, typing latency, filter latency and memory with representative large sales/audit/IMEI histories before deciding whether Web Worker processing or virtualized table rows are needed.
- The first current-turn CI attempt failed because Node's strip-types test runner could not resolve an extensionless runtime import from the new daily-series helper. The helper was made self-contained to remove that import. This fix must be verified by a new exact-head CI run; the earlier failure belongs to the previous commit only.

### Safety and release boundary

- The detailed reports continue to use Admin-only access until server-enforced branch isolation Issue #259 is implemented and negative-tested.
- Crystal Reports runtime/helper integration, .rpt templates, licensing acceptance, physical Windows report-print acceptance, code signing, production R2 publication and shop-PC performance profiling remain incomplete.
- No merge, R2 upload, release tag, production EXE publication, production Supabase change or production data write is part of this follow-up.