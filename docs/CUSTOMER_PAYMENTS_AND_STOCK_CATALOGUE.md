# Customer Payments, e-Billing and Stock Catalogue

Owner-approved scope for PR #320. This work is being added alongside the native Report Center. Crystal Reports / Visual Studio work remains deferred until native reporting is complete and accepted.

## Existing repository behavior confirmed

- `src/pages/CreditSettle.tsx` records full or partial credit collections, supports single and split Cash/Card tenders, allocates payments to selected invoices or FIFO, prints a thermal credit-payment receipt, and opens WhatsApp with a prefilled text receipt.
- Recent credit collections already support date/customer/bill search, reprint, and resend WhatsApp. Receipt lookup by the displayed payment-receipt identifier is now included.
- `src/pages/SalesHistory.tsx` already searches sales by bill number and provides bill view, receipt reprint and WhatsApp text.
- WhatsApp actions open a prefilled chat/message. They do not confirm that a message was sent and do not attach a PDF automatically.

## Implemented in this increment

- A4 credit-payment receipt with shop/customer details, receipt number, date/time, cashier, original bill allocation(s), previous outstanding, tender breakdown, payment total, remaining balance and paid-in-full status. The print dialog can print or save the receipt as PDF.
- Recent credit collections can be searched by the payment receipt ID as well as customer, address, phone and original bill number; the visible receipt number is shown in the history.
- The Report Center XLSX now includes the receipt number and tender amounts in Customer Credit Collections, plus a separate customer-safe Customer Price List sheet (selling price only; no cost/margin).
- A customer-safe full stock catalogue can be printed or saved as an A4 PDF. It uses the currently selected POS branch quantities, includes active physical stock items including zero-stock products, and shows product name, brand, category, SKU, barcode, selling price, quantity and stock status.
- Stock catalogue export is disabled while selected-branch stock is unverified. Cost and margin are deliberately omitted from this customer-safe price list.
- Added unit tests for catalogue inclusion/exclusion, stock status, unavailable branch quantities and purchase-cost non-disclosure. The test is added to the domain CI command.

## WhatsApp delivery boundary

- The current offline-first approach uses WhatsApp click-to-chat with a clear, itemized message. The user reviews and presses Send.
- A PDF can be saved from the A4 print dialog and attached manually in WhatsApp.
- Automatic PDF attachment through the WhatsApp Business Platform is a separate integration: Meta's document-message flow requires a document upload/media ID or a reachable document URL and a configured Business Platform sender. Do not make local invoices public or introduce cloud credentials solely for this feature. Any future direct API integration needs an explicit owner decision, privacy review, consent and secure credential handling.
- Never claim a WhatsApp message was delivered merely because the chat was opened.

## Recommended next additions after this first increment

### Credit collection / e-Bill
- A dedicated receipt number format that is unique across offline devices; keep the full immutable payment ID as the canonical lookup key.
- Search/retrieve by original e-Bill number and payment receipt number, with view, thermal reprint, A4 PDF, WhatsApp message and customer statement actions.
- Customer payment statement with opening balance, each invoice, each allocation, each collection, tender method, running balance and closing balance.
- 30/60/90/120+ day receivable ageing, oldest open bill, unapplied legacy collection warnings and customer credit-limit warnings.
- Admin/manager-approved payment reversal with reason, audit event and linked reversal receipt. Never delete a posted collection or silently rewrite allocations.
- Receipt register report: receipt number, customer, original bill(s), cashier, branch, date/time, tender split, amount, previous balance and remaining balance.
- Optional QR code on e-Bills/receipts that resolves to a locally searchable bill/receipt identifier. Do not expose private customer data in a public QR URL.

### Stock catalogue / inventory exports
- Customer Price List PDF (selling price only) and internal Stock Valuation PDF (cost, retail value and margin only for roles with the existing cost-view permission).
- Stock Take Sheet PDF grouped by category with blank physical-count and variance columns; it must not post adjustments.
- Filters for branch, category, brand, SKU/barcode, in-stock/low/out-of-stock, and optional inactive/service inclusion.
- Optional Excel/CSV export with the same filter and selected-branch semantics.
- Show generated-at timestamp and selected branch; do not show a numeric stock quantity when the branch cache is not verified.
- Separate customer-facing price list from internal valuation. Never leak cost, supplier purchase price, or margin in customer exports.

### Report Center integration
- Add credit receipt register and collection-by-method reports.
- Ensure collection totals reconcile to cashier/day-end sessions and do not double-count original credit sales as new revenue.
- Add stock catalogue/price-list snapshot and internal stock valuation exports with role gating.
- Preserve current-vs-historical labels: current stock is an as-of snapshot, not a historical quantity unless inventory movement history can reconstruct it.

## Acceptance checks

- Partial payment, full payment, FIFO across multiple invoices, selected-invoice payment, split tenders, overpayment rejection and repeated-click protection.
- Receipt reprint/search by receipt number; original bill lookup by exact bill number; old records with missing balance snapshots display a clear unavailable label.
- Thermal print and A4 Save-as-PDF layout show the same recorded amounts and allocation data.
- WhatsApp message has receipt number, bill allocation(s), tender breakdown and remaining balance; the UI clearly says the operator must review/send it.
- Stock catalogue includes all active physical products including out-of-stock, uses verified selected-branch quantity, never substitutes unknown quantity with zero, and contains no cost/margin.
- Run targeted unit tests, POS CI, security audit, Windows Desktop Build No Publish and Windows Desktop QA No Publish. Physical Windows printer/PDF acceptance remains a separate manual gate.

## Research references

- Meta WhatsApp Business Platform overview: https://developers.facebook.com/documentation/business-messaging/whatsapp/overview
- WhatsApp click-to-chat help: https://faq.whatsapp.com/5913398998672934/
- WhatsApp Business document-message reference (document upload or hosted URL): https://whatsapp.github.io/WhatsApp-Nodejs-SDK/api-reference/messages/document/
- Sevo POS receipts guide (print, PDF, WhatsApp/e-receipt and reprint): https://erp.sevo.lk/help/pos-receipts/
- POSEx Sri Lanka credit sales and collections workflow: https://posex.lk/help
- TestPOS stock export examples (stock-take sheet, customer price list, full stock and stock report): https://docs.testpos.co.ke/stock/inventory/
- BLiNX POS stock filters and exports (branch, category, stock level, expiry, CSV/Excel): https://docs.ecommerce.blinx.lk/en/pos/stock/
- BLiNX product catalogue fields and CSV/Excel/PDF/Print options: https://docs.ecommerce.blinx.lk/en/pos/products/
- SwiftPOS Sri Lanka credit-customer workflow (numbered receipts, allocations, ageing and statements): https://swiftpos.lk/blog/manage-credit-customers-sri-lanka
