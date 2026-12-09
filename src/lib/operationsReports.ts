import type { DaySession, Expense, InventoryUnit, Product, RepairJob, Sale, WarrantyClaim } from './types';
import type { CustomerCreditPayment } from './customerCredit.ts';
import { getOpenCreditInvoiceBalance } from './customerCredit.ts';
import { dkey } from './utils.ts';

const inRange = (value: string, from: string, to: string) => {
  const day = dkey(value);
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
const daysBetween = (from: string, to: string): number => {
  const start = new Date(dkey(from) + 'T00:00:00').getTime();
  const end = new Date(dkey(to) + 'T00:00:00').getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
  return Math.floor((end - start) / 86400000);
};

export interface DiscountOverrideReviewRow {
  id: string; billNo: string; date: string; cashierName: string; customerName: string;
  status: string; items: string; overrideLines: number; discountedLines: number;
  lineDiscount: number; billDiscount: number; billTotal: number; recordedRefunds: number;
}

/** Audit view of recorded discount/price-override flags; it does not infer approval. */
export function buildDiscountOverrideRows(sales: readonly Sale[], from: string, to: string): DiscountOverrideReviewRow[] {
  return sales.filter(sale => inRange(sale.date, from, to)).flatMap(sale => {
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
export function buildRepairOperationsRows(repairs: readonly RepairJob[], from: string, to: string, now: string): RepairOperationsRow[] {
  return repairs.filter(job => inRange(job.receivedAt, from, to)).map(job => ({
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
export function buildWarrantyClaimRows(claims: readonly WarrantyClaim[], from: string, to: string): WarrantyClaimReportRow[] {
  return claims.filter(claim=>inRange(claim.createdAt,from,to)).map(claim=>({
    id:claim.id, claimNo:claim.claimNo, createdAt:claim.createdAt,
    customerName:claim.customerName||'—', productName:claim.productName,
    imeiOrSerial:claim.imeiOrSerial||'', issue:claim.issueDescription,
    status:claim.status, closedAt:claim.closedAt||'', resolution:claim.resolutionNotes||'',
    daysToClose:claim.closedAt?daysBetween(claim.createdAt,claim.closedAt):null, by:claim.by,
  })).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
}

export interface WarrantyExpiryReportRow {
  id: string; productName: string; imeiOrSerial: string; status: string;
  warrantyExpiresAt: string; daysToExpiry: number; saleBillNo: string; cost: number;
}
export function buildWarrantyExpiryRows(units: readonly InventoryUnit[], products: readonly Product[], from: string, to: string, today: string): WarrantyExpiryReportRow[] {
  return units.filter(unit=>Boolean(unit.warrantyExpiresAt)&&inRange(unit.warrantyExpiresAt||'',from,to)).map(unit=>({
    id:unit.id,
    productName:products.find(product=>product.id===unit.productId)?.name||'Unknown product',
    imeiOrSerial:[unit.imei,unit.serial].filter(Boolean).join(' / '),
    status:unit.status,
    warrantyExpiresAt:unit.warrantyExpiresAt||'',
    daysToExpiry:daysBetween(today,unit.warrantyExpiresAt||today),
    saleBillNo:unit.saleBillNo||'',
    cost:safeMoney(unit.cost),
  })).sort((a,b)=>a.warrantyExpiresAt.localeCompare(b.warrantyExpiresAt));
}

export interface ImeiTraceReportRow {
  id: string; productName: string; imei: string; serial: string; status: string;
  purchaseId: string; saleBillNo: string; createdAt: string; soldAt: string;
  warrantyExpiresAt: string; branchId: string;
}
export function buildImeiTraceRows(units: readonly InventoryUnit[], products: readonly Product[], from: string, to: string): ImeiTraceReportRow[] {
  return units.filter(unit=>(Boolean(unit.imei)||Boolean(unit.serial))&&inRange(unit.createdAt,from,to)).map(unit=>({
    id:unit.id, productName:products.find(product=>product.id===unit.productId)?.name||'Unknown product',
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
export function buildDaySessionRows(sessions: readonly DaySession[], from: string, to: string): DaySessionReportRow[] {
  return sessions.filter(session=>inRange(session.date,from,to)).map(session=>{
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
export function buildExpenseRows(expenses: readonly Expense[], from: string, to: string): ExpenseReportRow[] {
  return expenses.filter(expense=>inRange(expense.date,from,to)).map(expense=>({
    id:expense.id, date:expense.date, category:expense.category, note:expense.note,
    amount:safeMoney(expense.amount), paymentMethod:expense.paymentMethod||'Unspecified',
    by:expense.by, branchId:expense.branchId||'',
  })).sort((a,b)=>b.date.localeCompare(a.date));
}

export interface CustomerCreditCollectionRow {
  id: string; date: string; customerName: string; amount: number; paymentMethod: string;
  invoiceReferences: string; allocatedAmount: number; unallocatedAmount: number;
  collectedBy: string; branchId: string; note: string;
}
export function buildCustomerCreditCollectionRows(
  payments: readonly CustomerCreditPayment[],
  customers: readonly { id: string; name: string }[],
  from: string,
  to: string,
): CustomerCreditCollectionRow[] {
  return payments.filter(payment => inRange(payment.date, from, to)).map(payment => {
    const allocations = payment.allocations || [];
    const allocatedAmount = allocations.reduce((sum, allocation) => sum + safeMoney(allocation.amount), 0);
    const methods = payment.methods?.length
      ? [...new Set(payment.methods.map(leg => leg.method))].join(' + ')
      : payment.method;
    return {
      id: payment.id,
      date: payment.date,
      customerName: customers.find(customer => customer.id === payment.customerId)?.name || 'Unknown customer',
      amount: safeMoney(payment.amount),
      paymentMethod: methods || 'Unspecified',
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
export function buildCustomerCreditOutstandingRows(sales: readonly Sale[], payments: readonly CustomerCreditPayment[], from: string, to: string, today: string): CustomerCreditOutstandingRow[] {
  return sales.filter(sale=>sale.status==='completed'&&Boolean(sale.customerId)&&inRange(sale.date,from,to)).map(sale=>{
    const allocations=payments.flatMap(payment=>(payment.allocations||[]).filter(allocation=>allocation.saleId===sale.id).map(allocation=>({date:payment.date,amount:allocation.amount})));
    const settledAmount=allocations.reduce((sum,allocation)=>sum+safeMoney(allocation.amount),0);
    const outstanding=getOpenCreditInvoiceBalance(sale,payments);
    return {
      id:sale.id, billNo:sale.billNo, invoiceDate:sale.date, customerName:sale.customerName,
      invoiceTotal:safeMoney(sale.total), amountPaid:safeMoney(sale.amountPaid),
      settledAmount, outstanding,
      lastCollectionAt:allocations.map(item=>item.date).sort().slice(-1)[0]||'',
      daysSinceInvoice:Math.max(0,daysBetween(sale.date,today)),
    };
  }).filter(row=>row.outstanding>0.009).sort((a,b)=>b.invoiceDate.localeCompare(a.invoiceDate));
}
