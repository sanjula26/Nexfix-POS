import type { AppUser, Customer, DaySession, Exchange, Expense, HeldSale, Quotation, InventoryUnit, Product, Purchase, PurchaseReturn, RepairJob, ReverseRequest, Sale, Supplier, WarrantyClaim } from './types';
import type { CustomerCreditPayment } from './customerCredit.ts';
import type { SupplierPayment } from './supplierPayments.ts';
import type { InventoryTransaction } from './inventoryLedger.ts';
import { getOpenCreditInvoiceBalance } from './customerCredit.ts';
import { buildDailySalesSummary, isRevenueBearingSale } from './reporting.ts';
import { businessDateKey, DEFAULT_BUSINESS_TIMEZONE, dkey, PAYMENT_LABEL, saleBusinessDateKey } from './utils.ts';

const inRange = (value: string, from: string, to: string, timezone = DEFAULT_BUSINESS_TIMEZONE) => {
  const day = businessDateKey(value, timezone);
  return Boolean(day) && (!from || day >= from) && (!to || day <= to);
};
const safeMoney = (value: number | undefined) => Number.isFinite(value) ? Math.max(0, Number(value)) : 0;
const safeQty = (value: number | undefined) => Number.isFinite(value) ? Math.max(0, Number(value)) : 0;
const hoursBetween = (from: string, to: string): number | null => {
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, Math.round((end - start) / 3600000));
};
const daysBetween = (from: string, to: string, timezone = DEFAULT_BUSINESS_TIMEZONE): number => {
  const startDay = businessDateKey(from, timezone);
  const endDay = businessDateKey(to, timezone);
  if (!startDay || !endDay) return 0;
  // Compare calendar days in UTC so daylight-saving transitions cannot
  // turn a one-day interval into 23 or 25 hours in the local timezone.
  const toUtcDay = (day: string) => Date.UTC(
    Number(day.slice(0, 4)),
    Number(day.slice(5, 7)) - 1,
    Number(day.slice(8, 10)),
  );
  return Math.round((toUtcDay(endDay) - toUtcDay(startDay)) / 86400000);
};

export interface DiscountOverrideReviewRow {
  id: string; billNo: string; date: string; cashierName: string; customerName: string;
  status: string; items: string; overrideLines: number; discountedLines: number;
  lineDiscount: number; billDiscount: number; billTotal: number; recordedRefunds: number;
}

/** Audit view of recorded discount/price-override flags; it does not infer approval. */
export function buildDiscountOverrideRows(sales: readonly Sale[], from: string, to: string, timezone = DEFAULT_BUSINESS_TIMEZONE): DiscountOverrideReviewRow[] {
  return sales.filter(sale => inRange(saleBusinessDateKey(sale, timezone), from, to, timezone)).flatMap(sale => {
    const reviewedItems = sale.items.filter(item => item.priceOverridden || safeMoney(item.discount) > 0);
    const billDiscount = safeMoney(sale.discount);
    if (!reviewedItems.length && billDiscount <= 0) return [];
    const items = reviewedItems.map(item => {
      const flags = [
        item.priceOverridden ? 'price override' : '',
        safeMoney(item.discount) > 0 ? 'line discount Rs ' + safeMoney(item.discount).toFixed(2) : '',
      ].filter(Boolean).join(', ');
      return item.name + ' ×' + safeQty(item.qty) + ' @ Rs ' + safeMoney(item.price).toFixed(2) + ' / cost Rs ' + safeMoney(item.cost).toFixed(2) + ' (' + flags + ')';
    }).join('; ') || 'Bill-level discount only';
    return [{
      id: sale.id,
      billNo: sale.billNo,
      date: sale.date,
      cashierName: sale.cashierName || 'Unassigned cashier',
      customerName: sale.customerName || 'Walk-in customer',
      status: sale.status,
      items,
      overrideLines: reviewedItems.filter(item => item.priceOverridden).length,
      discountedLines: reviewedItems.filter(item => safeMoney(item.discount) > 0).length,
      lineDiscount: reviewedItems.reduce((sum, item) => sum + safeMoney(item.discount), 0),
      billDiscount,
      billTotal: safeMoney(sale.total),
      recordedRefunds: (sale.refunds || []).reduce((sum, refund) => sum + safeMoney(refund.amount), 0),
    }];
  }).sort((a, b) => b.date.localeCompare(a.date) || a.billNo.localeCompare(b.billNo));
}

export interface RepairOperationsRow {
  id: string; jobNo: string; receivedAt: string; customerName: string; device: string;
  imeiOrSerial: string; technicianName: string; status: string; promisedAt: string;
  completedAt: string; deliveredAt: string; elapsedHours: number | null;
  partsCost: number; labourAmount: number;
}
export function buildRepairOperationsRows(repairs: readonly RepairJob[], from: string, to: string, now: string, timezone = DEFAULT_BUSINESS_TIMEZONE): RepairOperationsRow[] {
  return repairs.filter(job => inRange(job.receivedAt, from, to, timezone)).map(job => ({
    id: job.id,
    jobNo: job.jobNo,
    receivedAt: job.receivedAt,
    customerName: job.customerName,
    device: [job.deviceBrand, job.deviceModel, job.deviceType].filter(Boolean).join(' '),
    imeiOrSerial: job.imei || job.serial || '',
    technicianName: job.technicianName || 'Unassigned',
    status: job.status,
    promisedAt: job.promisedAt || '',
    completedAt: job.completedAt || '',
    deliveredAt: job.deliveredAt || '',
    elapsedHours: hoursBetween(job.receivedAt, job.deliveredAt || job.completedAt || now),
    partsCost: job.parts.reduce((sum, part) => sum + safeQty(part.qty) * safeMoney(part.cost), 0),
    labourAmount: safeMoney(job.laborCost),
  })).sort((a,b)=>b.receivedAt.localeCompare(a.receivedAt));
}

export interface WarrantyClaimReportRow {
  id: string; claimNo: string; createdAt: string; customerName: string; productName: string;
  imeiOrSerial: string; issue: string; status: string; closedAt: string; resolution: string;
  daysToClose: number | null; by: string;
}
export function buildWarrantyClaimRows(claims: readonly WarrantyClaim[], from: string, to: string, timezone = DEFAULT_BUSINESS_TIMEZONE): WarrantyClaimReportRow[] {
  return claims.filter(claim=>inRange(claim.createdAt,from,to,timezone)).map(claim=>({
    id:claim.id, claimNo:claim.claimNo, createdAt:claim.createdAt,
    customerName:claim.customerName||'—', productName:claim.productName,
    imeiOrSerial:claim.imeiOrSerial||'', issue:claim.issueDescription,
    status:claim.status, closedAt:claim.closedAt||'', resolution:claim.resolutionNotes||'',
    daysToClose:claim.closedAt?daysBetween(claim.createdAt,claim.closedAt,timezone):null, by:claim.by,
  })).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
}

export interface WarrantyExpiryReportRow {
  id: string; productName: string; imeiOrSerial: string; status: string;
  warrantyExpiresAt: string; daysToExpiry: number; saleBillNo: string; cost: number;
}
export function buildWarrantyExpiryRows(units: readonly InventoryUnit[], products: readonly Product[], from: string, to: string, today: string, timezone = DEFAULT_BUSINESS_TIMEZONE): WarrantyExpiryReportRow[] {
  const productNames = new Map(products.map(product => [product.id, product.name]));
  return units.filter(unit=>Boolean(unit.warrantyExpiresAt)&&inRange(unit.warrantyExpiresAt||'',from,to,timezone)).map(unit=>({
    id:unit.id,
    productName:productNames.get(unit.productId)||'Unknown product',
    imeiOrSerial:[unit.imei,unit.serial].filter(Boolean).join(' / '),
    status:unit.status,
    warrantyExpiresAt:unit.warrantyExpiresAt||'',
    daysToExpiry:daysBetween(today,unit.warrantyExpiresAt||today,timezone),
    saleBillNo:unit.saleBillNo||'',
    cost:safeMoney(unit.cost),
  })).sort((a,b)=>a.warrantyExpiresAt.localeCompare(b.warrantyExpiresAt));
}

export interface ImeiTraceReportRow {
  id: string; productName: string; imei: string; serial: string; status: string;
  purchaseId: string; saleBillNo: string; createdAt: string; soldAt: string;
  warrantyExpiresAt: string; branchId: string;
}
export function buildImeiTraceRows(units: readonly InventoryUnit[], products: readonly Product[], from: string, to: string, timezone = DEFAULT_BUSINESS_TIMEZONE): ImeiTraceReportRow[] {
  const productNames = new Map(products.map(product => [product.id, product.name]));
  return units.filter(unit=>(Boolean(unit.imei)||Boolean(unit.serial))&&inRange(unit.createdAt,from,to,timezone)).map(unit=>({
    id:unit.id, productName:productNames.get(unit.productId)||'Unknown product',
    imei:unit.imei||'', serial:unit.serial||'', status:unit.status, purchaseId:unit.purchaseId||'',
    saleBillNo:unit.saleBillNo||'', createdAt:unit.createdAt, soldAt:unit.soldAt||'',
    warrantyExpiresAt:unit.warrantyExpiresAt||'', branchId:unit.branchId||'',
  })).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
}

export interface DaySessionReportRow {
  id: string; date: string; cashierName: string; opening: number; expected: number | null;
  closing: number | null; variance: number | null; status: string; closedAt: string;
  closedBy: string; branchId: string;
}
export function buildDaySessionRows(sessions: readonly DaySession[], from: string, to: string, timezone = DEFAULT_BUSINESS_TIMEZONE): DaySessionReportRow[] {
  return sessions.filter(session=>inRange(session.date,from,to,timezone)).map(session=>{
    const variance = Number.isFinite(session.variance) ? Number(session.variance) :
      typeof session.closing==='number' && typeof session.expected==='number' ? session.closing-session.expected : null;
    return {
      id:session.id, date:session.date, cashierName:session.cashierName,
      opening:safeMoney(session.opening), expected:typeof session.expected==='number'?session.expected:null,
      closing:typeof session.closing==='number'?session.closing:null, variance,
      status:session.closed?'Closed':'Open', closedAt:session.closedAt||'',
      closedBy:session.closedBy||'', branchId:session.branchId||'',
    };
  }).sort((a,b)=>b.date.localeCompare(a.date));
}

export interface ExpenseReportRow {
  id: string; date: string; category: string; note: string; amount: number;
  paymentMethod: string; by: string; branchId: string;
}
export function buildExpenseRows(expenses: readonly Expense[], from: string, to: string, timezone = DEFAULT_BUSINESS_TIMEZONE): ExpenseReportRow[] {
  return expenses.filter(expense=>inRange(expense.date,from,to,timezone)).map(expense=>({
    id:expense.id, date:expense.date, category:expense.category, note:expense.note,
    amount:safeMoney(expense.amount), paymentMethod:expense.paymentMethod||'Unspecified',
    by:expense.by, branchId:expense.branchId||'',
  })).sort((a,b)=>b.date.localeCompare(a.date));
}

export interface CustomerCreditCollectionRow {
  id: string; receiptNo: string; date: string; customerName: string; amount: number; paymentMethod: string; tenderBreakdown: string;
  invoiceReferences: string; allocatedAmount: number; unallocatedAmount: number;
  collectedBy: string; branchId: string; note: string;
}
export function buildCustomerCreditCollectionRows(
  payments: readonly CustomerCreditPayment[],
  customers: readonly { id: string; name: string }[],
  from: string,
  to: string,
  timezone = DEFAULT_BUSINESS_TIMEZONE,
): CustomerCreditCollectionRow[] {
  const customerNames = new Map(customers.map(customer => [customer.id, customer.name]));
  return payments.filter(payment => inRange(payment.date, from, to, timezone)).map(payment => {
    const allocations = payment.allocations || [];
    const allocatedAmount = allocations.reduce((sum, allocation) => sum + safeMoney(allocation.amount), 0);
    const tenderLegs = payment.methods?.length ? payment.methods : [{ method: payment.method, amount: payment.amount }];
    const methods = [...new Set(tenderLegs.map(leg => PAYMENT_LABEL[leg.method] || leg.method.toUpperCase()))].join(' + ') || PAYMENT_LABEL[payment.method] || payment.method;
    const tenderBreakdown = tenderLegs.map(leg => `${PAYMENT_LABEL[leg.method] || leg.method.toUpperCase()} ${safeMoney(leg.amount).toFixed(2)}`).join(' + ');
    return {
      id: payment.id,
      receiptNo: payment.id.slice(0, 12).toUpperCase(),
      date: payment.date,
      customerName: customerNames.get(payment.customerId) || 'Unknown customer',
      amount: safeMoney(payment.amount),
      paymentMethod: methods || 'Unspecified',
      tenderBreakdown,
      invoiceReferences: allocations.map(allocation => allocation.billNo).filter(Boolean).join(', ') || 'Unallocated / legacy',
      allocatedAmount,
      unallocatedAmount: Math.max(0, Math.round((safeMoney(payment.amount) - allocatedAmount) * 100) / 100),
      collectedBy: payment.by || 'Unassigned',
      branchId: payment.branchId || '',
      note: payment.note || '',
    };
  }).sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
}

export interface CustomerCreditOutstandingRow {
  id: string; billNo: string; invoiceDate: string; customerName: string;
  invoiceTotal: number; amountPaid: number; settledAmount: number;
  outstanding: number; lastCollectionAt: string; daysSinceInvoice: number;
}
export function buildCustomerCreditOutstandingRows(sales: readonly Sale[], payments: readonly CustomerCreditPayment[], from: string, to: string, today: string, timezone = DEFAULT_BUSINESS_TIMEZONE): CustomerCreditOutstandingRow[] {
  return sales.filter(sale=>sale.status==='completed'&&Boolean(sale.customerId)&&inRange(saleBusinessDateKey(sale, timezone),from,to,timezone)).map(sale=>{
    const allocations=payments.flatMap(payment=>(payment.allocations||[]).filter(allocation=>allocation.saleId===sale.id).map(allocation=>({date:payment.date,amount:allocation.amount})));
    const settledAmount=allocations.reduce((sum,allocation)=>sum+safeMoney(allocation.amount),0);
    const outstanding=getOpenCreditInvoiceBalance(sale,payments);
    return {
      id:sale.id, billNo:sale.billNo, invoiceDate:saleBusinessDateKey(sale, timezone) || sale.date, customerName:sale.customerName,
      invoiceTotal:safeMoney(sale.total), amountPaid:safeMoney(sale.amountPaid),
      settledAmount, outstanding,
      lastCollectionAt:allocations.map(item=>item.date).sort().slice(-1)[0]||'',
      daysSinceInvoice:Math.max(0,daysBetween(saleBusinessDateKey(sale, timezone) || sale.date,today,timezone)),
    };
  }).filter(row=>row.outstanding>0.009).sort((a,b)=>b.invoiceDate.localeCompare(a.invoiceDate));
}


/**
 * Groups open credit invoices by age from invoice date.
 * This is an invoice-age band, not an overdue band: the data model has no due date.
 */
export function getCustomerCreditAgeingBand(daysSinceInvoice: number): string {
  if (!Number.isFinite(daysSinceInvoice) || daysSinceInvoice < 0) return 'Unknown';
  if (daysSinceInvoice <= 30) return '0–30 days';
  if (daysSinceInvoice <= 60) return '31–60 days';
  if (daysSinceInvoice <= 90) return '61–90 days';
  if (daysSinceInvoice <= 120) return '91–120 days';
  return '121+ days';
}


export interface CustomerStatementActivityRow {
  id: string;
  date: string;
  customerId: string;
  customerName: string;
  eventType: 'Invoice' | 'Initial payment' | 'Allocated credit collection' | 'Unallocated credit collection';
  reference: string;
  debit: number;
  credit: number;
  paymentMethod: string;
  recordedBy: string;
  note: string;
}

/**
 * Customer account activity register from saved invoices and settlement records.
 * It intentionally does not calculate an opening/running balance: opening balances,
 * refunds/returns and historical migration completeness are not reliably reconstructable.
 */
export function buildCustomerStatementRows(
  sales: readonly Sale[],
  payments: readonly CustomerCreditPayment[],
  from: string,
  to: string,
  customers: readonly Pick<Customer, 'id' | 'name'>[] = [],
  timezone = DEFAULT_BUSINESS_TIMEZONE,
): CustomerStatementActivityRow[] {
  const rows: CustomerStatementActivityRow[] = [];
  for (const sale of sales) {
    if (sale.status !== 'completed' || !sale.customerId || !inRange(saleBusinessDateKey(sale, timezone), from, to, timezone)) continue;
    rows.push({
      id: sale.id + ':invoice', date: saleBusinessDateKey(sale, timezone) || sale.date, customerId: sale.customerId,
      customerName: sale.customerName || 'Unknown customer', eventType: 'Invoice',
      reference: sale.billNo, debit: safeMoney(sale.total), credit: 0,
      paymentMethod: PAYMENT_LABEL[sale.payment] || sale.payment || 'Unspecified', recordedBy: sale.cashierName || 'Unassigned',
      note: 'Completed POS invoice',
    });
    if (safeMoney(sale.amountPaid) > 0) rows.push({
      id: sale.id + ':initial-payment', date: saleBusinessDateKey(sale, timezone) || sale.date, customerId: sale.customerId,
      customerName: sale.customerName || 'Unknown customer', eventType: 'Initial payment',
      reference: sale.billNo, debit: 0, credit: safeMoney(sale.amountPaid),
      paymentMethod: (sale.payments || []).map(leg => PAYMENT_LABEL[leg.method] || leg.method).filter(Boolean).join(' + ') || PAYMENT_LABEL[sale.payment] || sale.payment || 'Unspecified',
      recordedBy: sale.cashierName || 'Unassigned', note: 'Initial amount recorded on invoice',
    });
  }
  for (const payment of payments) {
    if (!payment.customerId || !inRange(payment.date, from, to, timezone)) continue;
    const allocations = (payment.allocations || []).filter(item => safeMoney(item.amount) > 0);
    for (const allocation of allocations) rows.push({
      id: payment.id + ':' + allocation.saleId, date: payment.date, customerId: payment.customerId,
      customerName: 'Customer ' + payment.customerId, eventType: 'Allocated credit collection',
      reference: allocation.billNo || allocation.saleId, debit: 0, credit: safeMoney(allocation.amount),
      paymentMethod: payment.methods?.map(leg => PAYMENT_LABEL[leg.method] || leg.method).filter(Boolean).join(' + ') || PAYMENT_LABEL[payment.method] || payment.method,
      recordedBy: payment.by || 'Unassigned', note: payment.note || 'Allocated to invoice',
    });
    const allocated = allocations.reduce((sum, item) => sum + safeMoney(item.amount), 0);
    const unallocated = Math.max(0, Math.round((safeMoney(payment.amount) - allocated) * 100) / 100);
    if (unallocated > 0.009 || allocations.length === 0) rows.push({
      id: payment.id + ':unallocated', date: payment.date, customerId: payment.customerId,
      customerName: 'Customer ' + payment.customerId, eventType: 'Unallocated credit collection',
      reference: payment.id.slice(0, 12).toUpperCase(), debit: 0, credit: unallocated > 0.009 ? unallocated : safeMoney(payment.amount),
      paymentMethod: payment.methods?.map(leg => PAYMENT_LABEL[leg.method] || leg.method).filter(Boolean).join(' + ') || PAYMENT_LABEL[payment.method] || payment.method,
      recordedBy: payment.by || 'Unassigned', note: payment.note || 'Legacy / unallocated settlement; not assigned to an invoice',
    });
  }
  const customerNames = new Map<string, string>(customers.map(customer => [customer.id, customer.name]));
  for (const sale of sales) if (sale.customerId && sale.customerName && !customerNames.has(sale.customerId)) customerNames.set(sale.customerId, sale.customerName);
  return rows.map(row => ({ ...row, customerName: customerNames.get(row.customerId) || row.customerName }))
    .sort((a, b) => {
      const eventPriority = (type: string) => type === 'Invoice' ? 0 : type === 'Initial payment' ? 1 : type === 'Allocated credit collection' ? 2 : 3;
      return a.date.localeCompare(b.date) || a.customerName.localeCompare(b.customerName) || a.reference.localeCompare(b.reference) || eventPriority(a.eventType) - eventPriority(b.eventType) || a.id.localeCompare(b.id);
    });
}


export interface SupplierPayableAgeingRow {
  id: string;
  supplierId: string;
  supplierName: string;
  purchaseOrder: string;
  supplierInvoiceNo: string;
  receivedAt: string;
  invoiceTotal: number;
  returnValue: number;
  linkedPayments: number;
  outstanding: number;
  daysSinceReceived: number;
  ageBand: string;
}

/** Groups received supplier invoices by age since GRN receipt, not contractual due date. */
export function getSupplierPayableAgeingBand(daysSinceReceived: number): string {
  if (!Number.isFinite(daysSinceReceived) || daysSinceReceived < 0) return 'Unknown';
  if (daysSinceReceived <= 30) return '0–30 days';
  if (daysSinceReceived <= 60) return '31–60 days';
  if (daysSinceReceived <= 90) return '61–90 days';
  if (daysSinceReceived <= 120) return '91–120 days';
  return '121+ days';
}

/**
 * Invoice-linked payable ageing only. Payments without purchaseId are not guessed
 * against invoices and must be reconciled separately in the supplier account ledger.
 */
export function buildSupplierPayableAgeingRows(
  purchases: readonly Purchase[],
  payments: readonly SupplierPayment[],
  purchaseReturns: readonly PurchaseReturn[],
  from: string,
  to: string,
  today: string,
  timezone = DEFAULT_BUSINESS_TIMEZONE,
): SupplierPayableAgeingRow[] {
  return purchases.filter(purchase => purchase.status === 'received').map(purchase => {
    const receivedAt = purchase.processedAt || purchase.date;
    const returnValue = purchaseReturns.filter(item => item.purchaseId === purchase.id && item.supplierId === purchase.supplierId)
      .reduce((sum, item) => sum + safeMoney(item.total), 0);
    const linkedPayments = payments.filter(payment => payment.purchaseId === purchase.id && payment.supplierId === purchase.supplierId)
      .reduce((sum, payment) => sum + safeMoney(payment.amount), 0);
    const outstanding = Math.max(0, Math.round((safeMoney(purchase.total) - returnValue - linkedPayments) * 100) / 100);
    return {
      id: purchase.id, supplierId: purchase.supplierId, supplierName: purchase.supplierName,
      purchaseOrder: purchase.poNo, supplierInvoiceNo: purchase.supplierInvoiceNo || '',
      receivedAt, invoiceTotal: safeMoney(purchase.total), returnValue, linkedPayments,
      outstanding, daysSinceReceived: Math.max(0, daysBetween(receivedAt, today, timezone)),
      ageBand: getSupplierPayableAgeingBand(Math.max(0, daysBetween(receivedAt, today, timezone))),
    };
  }).filter(row => row.outstanding > 0.009 && inRange(row.receivedAt, from, to, timezone))
    .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || a.supplierName.localeCompare(b.supplierName));
}


export interface CustomerSalesReturnRow {
  id: string;
  customerName: string;
  salesBills: number;
  unitsSold: number;
  grossSales: number;
  refundEvents: number;
  refundAmount: number;
  netSales: number;
  creditCollections: number;
  currentOutstanding: number;
  lastPurchaseAt: string;
  lastCollectionAt: string;
}

/**
 * Customer activity by recorded event date. Current outstanding is an all-time
 * snapshot from completed credit invoices and saved allocations; walk-in sales
 * without a customer ID are intentionally not guessed into customer profiles.
 */
export function buildCustomerSalesReturnRows(
  sales: readonly Sale[],
  payments: readonly CustomerCreditPayment[],
  customers: readonly Pick<Customer, 'id' | 'name'>[],
  from: string,
  to: string,
  timezone = DEFAULT_BUSINESS_TIMEZONE,
): CustomerSalesReturnRow[] {
  type MutableRow = Omit<CustomerSalesReturnRow, 'netSales'>;
  const customerNames = new Map(customers.map(customer => [customer.id, customer.name]));
  const rows = new Map<string, MutableRow>();
  const getRow = (customerId: string, fallbackName: string): MutableRow => {
    const existing = rows.get(customerId);
    if (existing) return existing;
    const created: MutableRow = {
      id: customerId,
      customerName: customerNames.get(customerId) || fallbackName || 'Unknown customer',
      salesBills: 0,
      unitsSold: 0,
      grossSales: 0,
      refundEvents: 0,
      refundAmount: 0,
      creditCollections: 0,
      currentOutstanding: 0,
      lastPurchaseAt: '',
      lastCollectionAt: '',
    };
    rows.set(customerId, created);
    return created;
  };

  for (const sale of sales) {
    if (!sale.customerId) continue;
    const row = getRow(sale.customerId, sale.customerName);
    if (isRevenueBearingSale(sale)) {
      if (inRange(saleBusinessDateKey(sale, timezone), from, to, timezone)) {
        row.salesBills += 1;
        row.unitsSold += sale.items.reduce((sum, item) => sum + safeQty(item.qty), 0);
        row.grossSales += safeMoney(sale.total);
        const saleDay = saleBusinessDateKey(sale, timezone) || sale.date;
        if (!row.lastPurchaseAt || saleDay > row.lastPurchaseAt) row.lastPurchaseAt = saleDay;
      }
    }
    for (const refund of sale.refunds || []) {
      if (!inRange(refund.date, from, to, timezone)) continue;
      row.refundEvents += 1;
      row.refundAmount += safeMoney(refund.amount);
    }
  }

  for (const payment of payments) {
    if (!payment.customerId || !inRange(payment.date, from, to, timezone)) continue;
    const row = getRow(payment.customerId, '');
    row.creditCollections += safeMoney(payment.amount);
    const paymentDay = businessDateKey(payment.date, timezone) || payment.date;
    if (!row.lastCollectionAt || paymentDay > row.lastCollectionAt) row.lastCollectionAt = paymentDay;
  }

  for (const sale of sales) {
    if (!sale.customerId) continue;
    const outstanding = getOpenCreditInvoiceBalance(sale, payments);
    if (outstanding > 0.009) getRow(sale.customerId, sale.customerName).currentOutstanding += outstanding;
  }

  return [...rows.values()]
    .filter(row => row.salesBills > 0 || row.refundEvents > 0 || row.creditCollections > 0 || row.currentOutstanding > 0.009)
    .map(row => ({
      ...row,
      grossSales: Math.round(row.grossSales * 100) / 100,
      refundAmount: Math.round(row.refundAmount * 100) / 100,
      netSales: Math.round((row.grossSales - row.refundAmount) * 100) / 100,
      creditCollections: Math.round(row.creditCollections * 100) / 100,
      currentOutstanding: Math.round(row.currentOutstanding * 100) / 100,
    }))
    .sort((a, b) => b.netSales - a.netSales || a.customerName.localeCompare(b.customerName));
}


export interface RefundReversalReportRow {
  id: string;
  eventDate: string;
  eventType: string;
  billNo: string;
  customerName: string;
  billStatus: string;
  refundAmount: number;
  billValueReversed: number;
  cashAmount: number;
  creditAmount: number;
  paymentMethod: string;
  actor: string;
  requestedBy: string;
  reviewedBy: string;
  reason: string;
  branchId: string;
}

/**
 * Event-level refund and reversal audit. Refund events and approved bill reversals
 * remain separate so a reversed bill value is never misreported as cash refunded.
 */
export function buildRefundReversalRows(
  sales: readonly Sale[],
  requests: readonly ReverseRequest[],
  from: string,
  to: string,
  timezone = DEFAULT_BUSINESS_TIMEZONE,
): RefundReversalReportRow[] {
  const rows: RefundReversalReportRow[] = [];
  // Index reversal requests once; repeatedly filtering the complete request list
  // for every sale made this audit report O(sales × requests) on long histories.
  const requestsBySaleId = new Map<string, ReverseRequest[]>();
  for (const request of requests) {
    const saleRequests = requestsBySaleId.get(request.saleId) || [];
    saleRequests.push(request);
    requestsBySaleId.set(request.saleId, saleRequests);
  }

  for (const sale of sales) {
    for (const refund of sale.refunds || []) {
      if (!inRange(refund.date, from, to, timezone)) continue;
      const amount = safeMoney(refund.amount);
      const cashAmount = Number.isFinite(refund.cashAmount)
        ? safeMoney(refund.cashAmount)
        : refund.method === 'cash' ? amount : 0;
      const creditAmount = Number.isFinite(refund.creditAmount) ? safeMoney(refund.creditAmount) : 0;
      const paymentMethod = cashAmount > 0 && creditAmount > 0
        ? 'Cash + customer credit'
        : cashAmount > 0 ? 'Cash'
        : creditAmount > 0 ? 'Customer credit'
        : refund.method || 'Not recorded';
      rows.push({
        id: 'refund:' + sale.id + ':' + refund.id,
        eventDate: refund.date,
        eventType: 'Customer refund',
        billNo: sale.billNo,
        customerName: sale.customerName || 'Walk-in customer',
        billStatus: sale.status,
        refundAmount: amount,
        billValueReversed: 0,
        cashAmount,
        creditAmount,
        paymentMethod,
        actor: refund.cashierName || refund.by || 'Unassigned',
        requestedBy: '',
        reviewedBy: '',
        reason: '',
        branchId: refund.branchId || sale.branchId || '',
      });
    }

    for (const request of requestsBySaleId.get(sale.id) || []) {
      const eventDate = request.status === 'pending'
        ? request.requestedAt
        : request.reviewedAt || request.requestedAt;
      if (!inRange(eventDate, from, to, timezone)) continue;
      rows.push({
        id: 'reversal:' + request.id,
        eventDate,
        eventType: 'Bill reversal request · ' + request.status,
        billNo: sale.billNo,
        customerName: sale.customerName || 'Walk-in customer',
        billStatus: sale.status,
        refundAmount: 0,
        billValueReversed: request.status === 'approved' && sale.status === 'reversed' ? safeMoney(sale.total) : 0,
        cashAmount: 0,
        creditAmount: 0,
        paymentMethod: 'Not a cash refund',
        actor: request.reviewedBy || request.requestedBy || 'Unassigned',
        requestedBy: request.requestedBy || '',
        reviewedBy: request.reviewedBy || '',
        reason: [request.reason, request.reviewNote ? 'Review: ' + request.reviewNote : ''].filter(Boolean).join(' · '),
        branchId: sale.branchId || '',
      });
    }
  }
  return rows.sort((a, b) => b.eventDate.localeCompare(a.eventDate) || a.id.localeCompare(b.id));
}


export interface StockAdjustmentReportRow {
  id: string;
  date: string;
  productId: string;
  productName: string;
  eventType: string;
  quantity: number;
  direction: string;
  reference: string;
  by: string;
  reason: string;
  trackedUnitCount: number;
}

/**
 * Read-only register of explicit stock adjustments and tracked-unit deletions.
 * It intentionally does not estimate historical value from today's product cost.
 */
export function buildStockAdjustmentRows(
  transactions: readonly InventoryTransaction[],
  products: readonly Product[],
  from: string,
  to: string,
  timezone = DEFAULT_BUSINESS_TIMEZONE,
): StockAdjustmentReportRow[] {
  const productNames = new Map(products.map(product => [product.id, product.name]));
  return transactions
    .filter(tx => (tx.type === 'STOCK_ADJUSTMENT' || tx.type === 'UNIT_DELETE') && inRange(tx.occurredAt, from, to, timezone))
    .map(tx => ({
      id: tx.id,
      date: tx.occurredAt,
      productId: tx.productId,
      productName: productNames.get(tx.productId) || 'Unknown product',
      eventType: tx.type === 'UNIT_DELETE' ? 'Tracked unit deletion' : 'Stock adjustment',
      quantity: Number.isFinite(tx.quantity) ? tx.quantity : 0,
      direction: tx.quantity > 0 ? 'Stock increased' : 'Stock decreased',
      reference: tx.referenceNo || tx.referenceId || '',
      by: tx.by || 'Unassigned',
      reason: tx.reason && tx.reason !== 'Stock adjustment' ? tx.reason : 'Not captured at source',
      trackedUnitCount: tx.unitIds?.length || 0,
    }))
    .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
}


export interface RepairPartsConsumptionRow {
  id: string;
  date: string;
  jobNo: string;
  customerName: string;
  device: string;
  imeiOrSerial: string;
  technicianName: string;
  partName: string;
  productId: string;
  quantityUsed: number;
  deductedBy: string;
  reference: string;
}

/** Actual repair-part stock deductions only; planned/unposted parts are excluded. */
export function buildRepairPartsConsumptionRows(
  repairs: readonly RepairJob[],
  transactions: readonly InventoryTransaction[],
  products: readonly Product[],
  from: string,
  to: string,
  timezone = DEFAULT_BUSINESS_TIMEZONE,
): RepairPartsConsumptionRow[] {
  const repairById = new Map(repairs.map(repair => [repair.id, repair]));
  const productNames = new Map(products.map(product => [product.id, product.name]));
  const repairPartsByJob = new Map<string, Map<string, string>>();
  for (const repair of repairs) {
    const partsByProduct = new Map<string, string>();
    for (const part of repair.parts) {
      if (part.productId && !partsByProduct.has(part.productId)) {
        partsByProduct.set(part.productId, part.name);
      }
    }
    repairPartsByJob.set(repair.id, partsByProduct);
  }
  return transactions
    .filter(tx => tx.type === 'REPAIR_PARTS' && inRange(tx.occurredAt, from, to, timezone))
    .map(tx => {
      const job = tx.referenceId ? repairById.get(tx.referenceId) : undefined;
      const partName = tx.referenceId ? repairPartsByJob.get(tx.referenceId)?.get(tx.productId) : undefined;
      return {
        id: tx.id,
        date: tx.occurredAt,
        jobNo: job?.jobNo || tx.referenceNo || 'Unlinked repair job',
        customerName: job?.customerName || '—',
        device: job ? [job.deviceBrand, job.deviceModel, job.deviceType].filter(Boolean).join(' ') : '—',
        imeiOrSerial: job?.imei || job?.serial || '',
        technicianName: job?.technicianName || 'Unassigned',
        partName: partName || productNames.get(tx.productId) || 'Unknown part',
        productId: tx.productId,
        quantityUsed: Math.abs(tx.quantity),
        deductedBy: tx.by || 'Unassigned',
        reference: tx.referenceNo || tx.referenceId || '',
      };
    })
    .sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
}


export interface SupplierAccountStatementRow {
  id: string;
  supplierId: string;
  supplierName: string;
  date: string;
  eventType: 'Opening Balance' | 'GRN Purchase' | 'Purchase Return' | 'Supplier Payment';
  reference: string;
  debit: number;
  credit: number;
  balance: number;
  paymentMethod: string;
  recordedBy: string;
  note: string;
}

/** Reconstructs supplier account activity; opening balances use recorded events only. */
export function buildSupplierAccountStatementRows(
  suppliers: readonly Supplier[],
  purchases: readonly Purchase[],
  payments: readonly SupplierPayment[],
  purchaseReturns: readonly PurchaseReturn[],
  from: string,
  to: string,
  timezone = DEFAULT_BUSINESS_TIMEZONE,
): SupplierAccountStatementRow[] {
  type Event = Omit<SupplierAccountStatementRow, 'balance'> & { priority: number };
  const names = new Map<string, string>();
  suppliers.forEach(supplier => names.set(supplier.id, supplier.name || supplier.id));
  purchases.forEach(purchase => { if (!names.has(purchase.supplierId)) names.set(purchase.supplierId, purchase.supplierName || purchase.supplierId); });
  purchaseReturns.forEach(item => { if (!names.has(item.supplierId)) names.set(item.supplierId, item.supplierName || item.supplierId); });
  payments.forEach(payment => { if (!names.has(payment.supplierId)) names.set(payment.supplierId, payment.supplierId); });

  const eventsBySupplier = new Map<string, Event[]>();
  const add = (event: Event) => {
    const list = eventsBySupplier.get(event.supplierId) || [];
    list.push(event);
    eventsBySupplier.set(event.supplierId, list);
  };
  purchases.forEach(purchase => {
    if (purchase.status !== 'received' || !Number.isFinite(purchase.total) || purchase.total < 0) return;
    const date = purchase.processedAt || purchase.date;
    if (!businessDateKey(date, timezone)) return;
    add({
      id: 'purchase:' + purchase.id, supplierId: purchase.supplierId,
      supplierName: names.get(purchase.supplierId) || purchase.supplierName,
      date, eventType: 'GRN Purchase', reference: purchase.supplierInvoiceNo || purchase.poNo,
      debit: safeMoney(purchase.total), credit: 0, paymentMethod: '',
      recordedBy: purchase.processedBy || '', note: purchase.notes || '', priority: 0,
    });
  });
  purchaseReturns.forEach(item => {
    if (!Number.isFinite(item.total) || item.total <= 0 || !businessDateKey(item.date, timezone)) return;
    add({
      id: 'return:' + item.id, supplierId: item.supplierId,
      supplierName: names.get(item.supplierId) || item.supplierName,
      date: item.date, eventType: 'Purchase Return', reference: item.dnNo || item.poNo,
      debit: 0, credit: safeMoney(item.total), paymentMethod: '',
      recordedBy: item.by || '', note: item.reason || '', priority: 1,
    });
  });
  payments.forEach(payment => {
    if (!Number.isFinite(payment.amount) || payment.amount <= 0 || !businessDateKey(payment.date, timezone)) return;
    add({
      id: 'payment:' + payment.id, supplierId: payment.supplierId,
      supplierName: names.get(payment.supplierId) || payment.supplierId,
      date: payment.date, eventType: 'Supplier Payment',
      reference: payment.purchaseId || payment.id,
      debit: 0, credit: safeMoney(payment.amount), paymentMethod: payment.method || '',
      recordedBy: payment.by || '', note: payment.note || '', priority: 2,
    });
  });

  const output: SupplierAccountStatementRow[] = [];
  [...names.entries()].sort((a, b) => a[1].localeCompare(b[1])).forEach(([supplierId, supplierName]) => {
    const events = (eventsBySupplier.get(supplierId) || []).sort((a, b) =>
      businessDateKey(a.date, timezone).localeCompare(businessDateKey(b.date, timezone)) || a.priority - b.priority || a.reference.localeCompare(b.reference) || a.id.localeCompare(b.id));
    const opening = from
      ? events.filter(event => businessDateKey(event.date, timezone) < from).reduce((sum, event) => sum + event.debit - event.credit, 0)
      : 0;
    const periodEvents = events.filter(event => inRange(event.date, from, to, timezone));
    if (!periodEvents.length && Math.abs(opening) < 0.005) return;
    let balance = Math.round(opening * 100) / 100;
    if (from) output.push({
      id: 'opening:' + supplierId, supplierId, supplierName, date: from,
      eventType: 'Opening Balance', reference: 'Brought forward',
      debit: 0, credit: 0, balance, paymentMethod: '', recordedBy: '', note: '',
    });
    periodEvents.forEach(event => {
      balance = Math.round((balance + event.debit - event.credit) * 100) / 100;
      const { priority: _priority, ...row } = event;
      output.push({ ...row, balance });
    });
  });
  return output;
}


export interface SalesPeriodTotals {
  grossBillSales: number;
  refunds: number;
  netSales: number;
  bills: number;
  units: number;
  averageGrossBillValue: number;
  recordedGrossProfit: number;
}

export interface SalesPeriodComparison {
  currentFrom: string;
  currentTo: string;
  previousFrom: string;
  previousTo: string;
  previousYearFrom: string;
  previousYearTo: string;
  periodDays: number;
  current: SalesPeriodTotals;
  previous: SalesPeriodTotals;
  previousYear: SalesPeriodTotals;
}

const validReportDay = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
};

const shiftReportDay = (value: string, amount: number): string => {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + amount));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
};

const shiftReportYear = (value: string, amount: number): string => {
  const [year, month, day] = value.split('-').map(Number);
  const targetYear = year + amount;
  const date = new Date(Date.UTC(targetYear, month - 1, day));
  // Clamp 29 February to 28 February when the target year is not a leap year.
  if (date.getUTCMonth() !== month - 1) date.setUTCDate(0);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
};

const reportDayDistance = (start: string, end: string): number => {
  const [sy, sm, sd] = start.split('-').map(Number);
  const [ey, em, ed] = end.split('-').map(Number);
  return Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86400000);
};

/**
 * Compares the selected calendar window with the immediately preceding window
 * of equal length. Refunds are grouped by their recorded event date; saved sale
 * profit is shown before later refund/return cost adjustments.
 */
export function buildSalesPeriodComparison(
  sales: readonly Sale[],
  exchanges: readonly Exchange[],
  from: string,
  to: string,
  timezone = DEFAULT_BUSINESS_TIMEZONE,
): SalesPeriodComparison | null {
  const eventDays = [
    ...sales.flatMap(sale => [saleBusinessDateKey(sale, timezone), ...(sale.refunds || []).map(refund => businessDateKey(refund.date, timezone))]),
    ...exchanges.map(exchange => businessDateKey(exchange.date, timezone)),
  ].filter(validReportDay);
  if (!eventDays.length && (!validReportDay(from) || !validReportDay(to))) return null;

  const currentFrom = from ? businessDateKey(from, timezone) : eventDays.sort()[0];
  const currentTo = to ? businessDateKey(to, timezone) : [...eventDays].sort().at(-1) || '';
  if (!validReportDay(currentFrom) || !validReportDay(currentTo) || currentFrom > currentTo) return null;

  const periodDays = reportDayDistance(currentFrom, currentTo) + 1;
  if (!Number.isFinite(periodDays) || periodDays < 1 || periodDays > 36600) return null;
  const previousTo = shiftReportDay(currentFrom, -1);
  const previousFrom = shiftReportDay(previousTo, -(periodDays - 1));
  const previousYearFrom = shiftReportYear(currentFrom, -1);
  // Keep the prior-year comparison window the same number of calendar days.
  // This avoids collapsing a Feb 28–29 leap-year range into a single day.
  const previousYearTo = shiftReportDay(previousYearFrom, periodDays - 1);

  const summarize = (start: string, end: string): SalesPeriodTotals => {
    const daily = buildDailySalesSummary(sales as Sale[], exchanges as Exchange[], start, end, timezone);
    const refunds = daily.reduce((sum, row) => sum + row.refunds, 0);
    const recognized = sales.filter(sale => isRevenueBearingSale(sale) && inRange(saleBusinessDateKey(sale, timezone), start, end, timezone));
    const grossBillSales = recognized.reduce((sum, sale) => sum + safeMoney(sale.total), 0);
    const bills = recognized.length;
    const units = recognized.reduce((sum, sale) => sum + sale.items.reduce((qty, item) => qty + safeQty(item.qty), 0), 0);
    const recordedGrossProfit = recognized.reduce((sum, sale) => sum + (Number.isFinite(sale.profit) ? sale.profit : 0), 0);
    return {
      grossBillSales: Math.round(grossBillSales * 100) / 100,
      refunds: Math.round(refunds * 100) / 100,
      netSales: Math.round((grossBillSales - refunds) * 100) / 100,
      bills,
      units,
      averageGrossBillValue: bills ? Math.round((grossBillSales / bills) * 100) / 100 : 0,
      recordedGrossProfit: Math.round(recordedGrossProfit * 100) / 100,
    };
  };

  return {
    currentFrom, currentTo, previousFrom, previousTo, previousYearFrom, previousYearTo, periodDays,
    current: summarize(currentFrom, currentTo),
    previous: summarize(previousFrom, previousTo),
    previousYear: summarize(previousYearFrom, previousYearTo),
  };
}


export interface CashierPeriodTotals {
  grossBillSales: number;
  bills: number;
  units: number;
  recordedGrossProfit: number;
  refundsRecorded: number;
  refundEvents: number;
}

export interface CashierPeriodComparisonRow {
  id: string;
  name: string;
  current: CashierPeriodTotals;
  previous: CashierPeriodTotals;
  previousYear: CashierPeriodTotals;
}

export interface CashierPeriodComparison {
  currentFrom: string;
  currentTo: string;
  previousFrom: string;
  previousTo: string;
  previousYearFrom: string;
  previousYearTo: string;
  periodDays: number;
  rows: CashierPeriodComparisonRow[];
}

/**
 * Compares saved cashier sales with equal-length previous and prior-year windows.
 * Refunds follow the saved refund actor and event date; they are never reassigned
 * to the original bill cashier when the actor is missing.
 */
export function buildCashierPeriodComparison(
  sales: readonly Sale[],
  exchanges: readonly Exchange[],
  from: string,
  to: string,
  timezone = DEFAULT_BUSINESS_TIMEZONE,
): CashierPeriodComparison | null {
  const eventDays = [
    ...sales.flatMap(sale => [saleBusinessDateKey(sale, timezone), ...(sale.refunds || []).map(refund => businessDateKey(refund.date, timezone))]),
    ...exchanges.map(exchange => businessDateKey(exchange.date, timezone)),
  ].filter(validReportDay);
  if (!eventDays.length && (!validReportDay(from) || !validReportDay(to))) return null;

  const sortedEventDays = [...eventDays].sort();
  const currentFrom = from ? businessDateKey(from, timezone) : sortedEventDays[0] || '';
  const currentTo = to ? businessDateKey(to, timezone) : sortedEventDays.at(-1) || '';
  if (!validReportDay(currentFrom) || !validReportDay(currentTo) || currentFrom > currentTo) return null;

  const periodDays = reportDayDistance(currentFrom, currentTo) + 1;
  if (!Number.isFinite(periodDays) || periodDays < 1 || periodDays > 36600) return null;
  const previousTo = shiftReportDay(currentFrom, -1);
  const previousFrom = shiftReportDay(previousTo, -(periodDays - 1));
  const previousYearFrom = shiftReportYear(currentFrom, -1);
  const previousYearTo = shiftReportDay(previousYearFrom, periodDays - 1);

  // Use IDs whenever they exist. A name-only event is linked to an ID only when
  // that name has exactly one known ID in retained sale history.
  const idsByName = new Map<string, Set<string>>();
  const latestNameById = new Map<string, string>();
  [...sales].sort((a, b) => b.date.localeCompare(a.date)).forEach(sale => {
    const id = (sale.cashierId || '').trim();
    const name = (sale.cashierName || '').trim();
    if (!id || !name) return;
    const normalized = name.toLocaleLowerCase();
    const ids = idsByName.get(normalized) || new Set<string>();
    ids.add(id);
    idsByName.set(normalized, ids);
    if (!latestNameById.has(id)) latestNameById.set(id, name);
  });

  const resolveCashierKey = (id?: string, name?: string): string | null => {
    const cleanId = (id || '').trim();
    if (cleanId) return 'cashier-id:' + cleanId;
    const cleanName = (name || '').trim();
    if (!cleanName) return null;
    const ids = idsByName.get(cleanName.toLocaleLowerCase());
    if (ids?.size === 1) return 'cashier-id:' + [...ids][0];
    return 'cashier-name:' + cleanName.toLocaleLowerCase();
  };

  const emptyTotals = (): CashierPeriodTotals => ({
    grossBillSales: 0, bills: 0, units: 0, recordedGrossProfit: 0,
    refundsRecorded: 0, refundEvents: 0,
  });
  const rows = new Map<string, CashierPeriodComparisonRow>();
  const ensureRow = (id: string, name: string): CashierPeriodComparisonRow => {
    const existing = rows.get(id);
    if (existing) {
      if (name && (existing.name === 'Unassigned cashier sales' || existing.name.startsWith('Cashier '))) {
        existing.name = name;
      }
      return existing;
    }
    const row = {
      id, name: name || 'Unassigned activity',
      current: emptyTotals(), previous: emptyTotals(), previousYear: emptyTotals(),
    };
    rows.set(id, row);
    return row;
  };

  const summarize = (start: string, end: string, period: 'current' | 'previous' | 'previousYear') => {
    sales.forEach(sale => {
      if (isRevenueBearingSale(sale) && inRange(saleBusinessDateKey(sale, timezone), start, end, timezone)) {
        const key = resolveCashierKey(sale.cashierId, sale.cashierName) || 'unassigned-cashier-sales';
        const name = (sale.cashierName || '').trim()
          || (sale.cashierId ? 'Cashier ' + sale.cashierId : 'Unassigned cashier sales');
        const totals = ensureRow(key, name)[period];
        totals.grossBillSales += safeMoney(sale.total);
        totals.bills += 1;
        totals.units += sale.items.reduce((sum, item) => sum + safeQty(item.qty), 0);
        totals.recordedGrossProfit += Number.isFinite(sale.profit) ? sale.profit : 0;
      }

      (sale.refunds || []).forEach(refund => {
        if (!inRange(refund.date, start, end, timezone)) return;
        const refundActor = (refund.by || '').trim();
        const key = resolveCashierKey(refund.cashierId, refund.cashierName)
          || (refundActor
            ? 'refund-actor:' + refundActor.toLocaleLowerCase()
            : 'unattributed-refunds');
        const name = (refund.cashierName || '').trim()
          || (refund.cashierId ? latestNameById.get(refund.cashierId) || 'Cashier ' + refund.cashierId : '')
          || (refundActor ? 'Refund recorded by: ' + refundActor : 'Unattributed refunds');
        const totals = ensureRow(key, name)[period];
        totals.refundsRecorded += safeMoney(refund.amount);
        totals.refundEvents += 1;
      });
    });

    exchanges.forEach(exchange => {
      if (!inRange(exchange.date, start, end, timezone) || safeMoney(exchange.refund) <= 0) return;
      const cashierId = (exchange.cashierId || '').trim();
      const key = cashierId ? 'cashier-id:' + cashierId : 'unattributed-exchange-credits';
      const name = cashierId
        ? latestNameById.get(cashierId) || 'Cashier ' + cashierId
        : 'Unattributed exchange credits';
      const totals = ensureRow(key, name)[period];
      totals.refundsRecorded += safeMoney(exchange.refund);
      totals.refundEvents += 1;
    });
  };

  summarize(currentFrom, currentTo, 'current');
  summarize(previousFrom, previousTo, 'previous');
  summarize(previousYearFrom, previousYearTo, 'previousYear');

  const roundTotals = (totals: CashierPeriodTotals): CashierPeriodTotals => ({
    ...totals,
    grossBillSales: Math.round(totals.grossBillSales * 100) / 100,
    recordedGrossProfit: Math.round(totals.recordedGrossProfit * 100) / 100,
    refundsRecorded: Math.round(totals.refundsRecorded * 100) / 100,
  });
  const comparisonRows = [...rows.values()].map(row => ({
    ...row,
    current: roundTotals(row.current),
    previous: roundTotals(row.previous),
    previousYear: roundTotals(row.previousYear),
  })).sort((a, b) =>
    b.current.grossBillSales - a.current.grossBillSales
    || b.previous.grossBillSales - a.previous.grossBillSales
    || b.previousYear.grossBillSales - a.previousYear.grossBillSales
    || a.name.localeCompare(b.name)
  );

  return {
    currentFrom, currentTo, previousFrom, previousTo, previousYearFrom, previousYearTo,
    periodDays, rows: comparisonRows,
  };
}

export interface QuotationConversionReportRow {
  id: string;
  quoteNo: string;
  createdAt: string;
  validUntil: string;
  customerName: string;
  customerPhone: string;
  status: string;
  lineCount: number;
  unitsQuoted: number;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  convertedBillNo: string;
  convertedAt: string;
  createdBy: string;
}

/**
 * Quotation lifecycle by the quotation's creation date. Conversion follows the
 * same saved sale-note marker used by Quotations.tsx, including conversions
 * completed after the selected quotation-creation window.
 */
export function buildQuotationConversionRows(
  quotations: readonly Quotation[],
  sales: readonly Sale[],
  from: string,
  to: string,
  asOf: Date = new Date(),
  timezone = DEFAULT_BUSINESS_TIMEZONE,
): QuotationConversionReportRow[] {
  const convertedSaleByQuoteNo = new Map<string, Sale>();
  const marker = 'From quote ';
  for (const sale of sales) {
    if (sale.status === 'refunded' || typeof sale.note !== 'string') continue;
    const note = sale.note.trim();
    if (!note.startsWith(marker)) continue;
    const quoteNo = note.slice(marker.length);
    if (quoteNo && !convertedSaleByQuoteNo.has(quoteNo)) {
      convertedSaleByQuoteNo.set(quoteNo, sale);
    }
  }

  return quotations
    .filter(quote => inRange(quote.createdAt, from, to, timezone))
    .map(quote => {
      const convertedSale = convertedSaleByQuoteNo.get(quote.quoteNo);
      const validUntilTime = quote.validUntil ? Date.parse(quote.validUntil) : Number.NaN;
      const expired = !convertedSale
        && (quote.status === 'draft' || quote.status === 'sent')
        && Number.isFinite(validUntilTime)
        && validUntilTime < asOf.getTime();
      return {
        id: quote.id,
        quoteNo: quote.quoteNo,
        createdAt: quote.createdAt,
        validUntil: quote.validUntil || '',
        customerName: quote.customerName,
        customerPhone: quote.customerPhone || '',
        status: convertedSale ? 'converted' : expired ? 'expired' : quote.status,
        lineCount: quote.items.length,
        unitsQuoted: quote.items.reduce((sum, item) => sum + safeQty(item.qty), 0),
        subtotal: safeMoney(quote.subtotal),
        discount: safeMoney(quote.discount),
        tax: safeMoney(quote.tax),
        total: safeMoney(quote.total),
        convertedBillNo: convertedSale?.billNo || '',
        convertedAt: convertedSale?.date || '',
        createdBy: quote.by,
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.quoteNo.localeCompare(b.quoteNo));
}

export interface HeldSalesReportRow {
  id: string;
  heldAt: string;
  holdLabel: string;
  customerName: string;
  salesmanName: string;
  itemCount: number;
  unitsHeld: number;
  linesDescription: string;
  lineValueBeforeCartAdjustments: number | null;
  cartDiscount: number;
  cartDiscountMode: 'rs' | 'pct';
  taxPct: number;
  shipping: number;
  ageHours: number | null;
}

/**
 * Current held-sale queue by hold creation date. This is not an abandoned-sale
 * or missed-revenue report: held carts remain active until resumed or deleted.
 */
export function buildHeldSalesRows(
  heldSales: readonly HeldSale[],
  products: readonly Pick<Product, 'id' | 'name'>[],
  customers: readonly Pick<Customer, 'id' | 'name'>[],
  users: readonly Pick<AppUser, 'id' | 'name'>[],
  from: string,
  to: string,
  asOf: Date = new Date(),
  timezone = DEFAULT_BUSINESS_TIMEZONE,
): HeldSalesReportRow[] {
  const productNames = new Map(products.map(product => [product.id, product.name]));
  const customerNames = new Map(customers.map(customer => [customer.id, customer.name]));
  const salesmanNames = new Map(users.map(user => [user.id, user.name]));

  return heldSales
    .filter(held => inRange(held.heldAt, from, to, timezone))
    .map(held => {
      const lines = held.lines || [];
      const allPricesKnown = lines.every(line => Number.isFinite(line.price));
      const lineValue = allPricesKnown
        ? lines.reduce((sum, line) => sum + Math.max(0, Number(line.price) * safeQty(line.qty) - safeMoney(line.discount)), 0)
        : null;
      const heldAtMs = Date.parse(held.heldAt);
      const ageHours = Number.isFinite(heldAtMs)
        ? Math.max(0, Math.floor((asOf.getTime() - heldAtMs) / 3600000))
        : null;
      return {
        id: held.id,
        heldAt: held.heldAt,
        holdLabel: held.label || 'Held sale',
        customerName: held.customerId ? customerNames.get(held.customerId) || 'Unknown customer' : 'Walk-in / not selected',
        salesmanName: held.salesmanId ? salesmanNames.get(held.salesmanId) || 'Unknown salesman' : 'Not assigned',
        itemCount: lines.length,
        unitsHeld: lines.reduce((sum, line) => sum + safeQty(line.qty), 0),
        linesDescription: lines.map(line =>
          (productNames.get(line.productId) || 'Unknown product') + ' × ' + safeQty(line.qty),
        ).join(', '),
        lineValueBeforeCartAdjustments: lineValue === null ? null : Math.round(lineValue * 100) / 100,
        cartDiscount: safeMoney(held.discount),
        cartDiscountMode: (held.discountMode === 'pct' ? 'pct' : 'rs') as 'rs' | 'pct',
        taxPct: safeMoney(held.taxPct),
        shipping: safeMoney(held.shipping),
        ageHours,
      };
    })
    .sort((a, b) => b.heldAt.localeCompare(a.heldAt) || a.holdLabel.localeCompare(b.holdLabel));
}

export interface ExchangeRegisterReportRow {
  id: string;
  exchangeNo: string;
  date: string;
  billNo: string;
  customerName: string;
  reason: string;
  returnedItems: string;
  returnedUnits: number;
  cashRefund: number;
  additionalAmount: number;
  recordedBy: string;
  cashierId: string;
  branchId: string;
}

/** Event-date exchange register; refund and additional collection stay separate. */
export function buildExchangeRegisterRows(
  exchanges: readonly Exchange[],
  from: string,
  to: string,
  timezone = DEFAULT_BUSINESS_TIMEZONE,
): ExchangeRegisterReportRow[] {
  return exchanges
    .filter(exchange => inRange(exchange.date, from, to, timezone))
    .map(exchange => ({
      id: exchange.id,
      exchangeNo: exchange.exNo,
      date: exchange.date,
      billNo: exchange.billNo,
      customerName: exchange.customerName || 'Walk-in customer',
      reason: exchange.reason || '',
      returnedItems: (exchange.items || [])
        .map(item => item.name + ' × ' + safeQty(item.qty))
        .join(', '),
      returnedUnits: (exchange.items || []).reduce((sum, item) => sum + safeQty(item.qty), 0),
      cashRefund: safeMoney(exchange.refund),
      additionalAmount: safeMoney(exchange.additional),
      recordedBy: exchange.by || '',
      cashierId: exchange.cashierId || '',
      branchId: exchange.branchId || '',
    }))
    .sort((a, b) => b.date.localeCompare(a.date) || b.exchangeNo.localeCompare(a.exchangeNo));
}

