import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildHeldSalesRows, buildQuotationConversionRows, buildExchangeRegisterRows,
  buildRepairOperationsRows, buildWarrantyClaimRows, buildWarrantyExpiryRows, getCustomerCreditAgeingBand,
  buildImeiTraceRows, buildDaySessionRows, buildExpenseRows,
  buildCustomerCreditOutstandingRows, buildCustomerCreditCollectionRows, buildCustomerSalesReturnRows, buildCustomerStatementRows, buildSupplierPayableAgeingRows, getSupplierPayableAgeingBand, buildDiscountOverrideRows,
  buildRefundReversalRows,
  buildStockAdjustmentRows,
  buildRepairPartsConsumptionRows, buildSupplierAccountStatementRows, buildSalesPeriodComparison, buildCashierPeriodComparison,
} from '../src/lib/operationsReports.ts';
import type { CustomerCreditPayment } from '../src/lib/customerCredit.ts';
import type { InventoryTransaction } from '../src/lib/inventoryLedger.ts';
import type { AppUser, Customer, DaySession, Exchange, Expense, HeldSale, InventoryUnit, Product, Purchase, PurchaseReturn, Quotation, RepairJob, ReverseRequest, Sale, Supplier, WarrantyClaim } from '../src/lib/types.ts';
import type { SupplierPayment } from '../src/lib/supplierPayments.ts';
import { buildSalesProfitForecast } from '../src/lib/salesProfitForecast.ts';

test('repair operations report calculates elapsed time and recorded parts/labour values without inventing revenue', () => {
  const job = {
    id:'repair-1', jobNo:'REP-001', customerName:'Test Customer', deviceType:'Phone',
    deviceBrand:'Samsung', deviceModel:'A55', imei:'123456789012345',
    parts:[{name:'Screen',qty:2,cost:50}], laborCost:80, status:'delivered',
    receivedAt:'2026-12-01T10:00:00.000Z', deliveredAt:'2026-12-03T10:00:00.000Z',
    technicianName:'Tech One', by:'Admin',
  } as RepairJob;
  const rows = buildRepairOperationsRows([job], '2026-12-01', '2026-12-03', '2026-12-04T00:00:00.000Z');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].elapsedHours, 48);
  assert.equal(rows[0].partsCost, 100);
  assert.equal(rows[0].labourAmount, 80);
  assert.equal(rows[0].imeiOrSerial, '123456789012345');
});

test('warranty expiry and IMEI trace reports use recorded unit dates and identifiers', () => {
  const units = [{
    id:'unit-1', productId:'phone-1', imei:'356000000000001', serial:'SN-1',
    status:'sold', createdAt:'2026-12-01T10:00:00.000Z',
    warrantyExpiresAt:'2026-12-10T00:00:00.000Z', saleBillNo:'NFX-001',
  }, {
    id:'unit-2', productId:'phone-1', status:'in_stock', createdAt:'2026-12-02T10:00:00.000Z',
  }] as InventoryUnit[];
  const products = [{id:'phone-1',name:'Phone X'} as Product];
  const oldExpiredUnit = {
    id:'unit-expired', productId:'phone-1', imei:'356000000000099',
    status:'sold', createdAt:'2026-01-01T10:00:00.000Z',
    warrantyExpiresAt:'2026-08-01T00:00:00.000Z',
  } as InventoryUnit;
  const expiry = buildWarrantyExpiryRows([...units, oldExpiredUnit],products,'','2026-12-31','2026-12-09');
  assert.equal(expiry.length,2);
  assert.equal(expiry.find(row => row.id === 'unit-1')?.daysToExpiry,1);
  assert.ok((expiry.find(row => row.id === 'unit-expired')?.daysToExpiry || 0) < 0);
  assert.equal(expiry.some(row => row.id === 'unit-2'),false);
  const trace = buildImeiTraceRows(units,products,'2026-12-01','2026-12-31');
  assert.equal(trace.length,1);
  assert.equal(trace[0].saleBillNo,'NFX-001');
  assert.equal(trace[0].imei,'356000000000001');
});

test('warranty claims report shows close duration and resolution', () => {
  const claims = [{
    id:'claim-1', claimNo:'WC-001', productName:'Phone X', customerName:'Customer',
    imeiOrSerial:'IMEI-1', issueDescription:'Charging fault', status:'repaired',
    createdAt:'2026-12-01T10:00:00.000Z', closedAt:'2026-12-03T10:00:00.000Z',
    resolutionNotes:'Charging port replaced', by:'Admin',
  }] as WarrantyClaim[];
  const rows = buildWarrantyClaimRows(claims,'2026-12-01','2026-12-31');
  assert.equal(rows[0].daysToClose,2);
  assert.equal(rows[0].resolution,'Charging port replaced');
});

test('day session report uses stored variance or derives it from expected and counted cash', () => {
  const sessions = [{
    id:'session-1', date:'2026-12-01', cashierId:'c1', cashierName:'Cashier One',
    opening:100, expected:1000, closing:980, variance:-20, closed:true,
  }, {
    id:'session-2', date:'2026-12-02', cashierId:'c2', cashierName:'Cashier Two',
    opening:100, expected:500, closing:525, closed:true,
  }] as DaySession[];
  const rows = buildDaySessionRows(sessions,'2026-12-01','2026-12-31');
  assert.equal(rows[0].variance,25);
  assert.equal(rows[1].variance,-20);
});

test('expense detail report filters by recorded date and preserves payment attribution', () => {
  const expenses = [{
    id:'expense-1', date:'2026-12-02', category:'Transport', note:'Supplier pickup',
    amount:1500, by:'Admin', paymentMethod:'cash', branchId:'branch-a',
  }] as Expense[];
  const rows = buildExpenseRows(expenses,'2026-12-01','2026-12-03');
  assert.equal(rows.length,1);
  assert.equal(rows[0].amount,1500);
  assert.equal(rows[0].paymentMethod,'cash');
  assert.equal(rows[0].branchId,'branch-a');
});

test('customer credit outstanding report subtracts allocated settlements without claiming due-date aging', () => {
  const sales = [{
    id:'sale-1', billNo:'NFX-001', date:'2026-12-01T10:00:00.000Z',
    customerId:'customer-1', customerName:'Customer One', total:1000, amountPaid:200,
    status:'completed', items:[], cashierId:'c1', cashierName:'Cashier', subtotal:1000,
    discount:0, tax:0, payment:'credit', change:0, profit:200,
  }] as Sale[];
  const payments = [{
    id:'payment-1', customerId:'customer-1', amount:300, method:'cash',
    date:'2026-12-05T10:00:00.000Z', by:'Cashier',
    allocations:[{saleId:'sale-1',billNo:'NFX-001',amount:300}],
  }] as CustomerCreditPayment[];
  const rows = buildCustomerCreditOutstandingRows(sales,payments,'2026-12-01','2026-12-31','2026-12-10');
  assert.equal(rows.length,1);
  assert.equal(rows[0].outstanding,500);
  assert.equal(rows[0].settledAmount,300);
  assert.equal(rows[0].lastCollectionAt,'2026-12-05T10:00:00.000Z');
  assert.equal(rows[0].daysSinceInvoice,9);
});

 
test('customer credit collection history preserves payment dates, invoice allocations and legacy unallocated payments', () => {
  const customers = [{ id: 'customer-1', name: 'Customer One' }];
  const payments = [{
    id: 'payment-2', customerId: 'customer-1', amount: 500, method: 'cash',
    methods: [{ method: 'cash', amount: 300 }, { method: 'card', amount: 200 }],
    date: '2026-12-05T10:00:00.000Z', by: 'Cashier Two', branchId: 'branch-a',
    allocations: [
      { saleId: 'sale-1', billNo: 'NFX-001', amount: 300 },
      { saleId: 'sale-2', billNo: 'NFX-002', amount: 150 },
    ],
  }, {
    id: 'payment-1', customerId: 'customer-1', amount: 100, method: 'online_transfer',
    date: '2026-12-03T10:00:00.000Z', by: 'Admin',
  }] as CustomerCreditPayment[];
  const rows = buildCustomerCreditCollectionRows(payments, customers, '2026-12-01', '2026-12-31');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, 'payment-2');
  assert.equal(rows[0].receiptNo, 'PAYMENT-2');
  assert.equal(rows[0].customerName, 'Customer One');
  assert.equal(rows[0].paymentMethod, 'CASH + CARD');
  assert.equal(rows[0].tenderBreakdown, 'CASH 300.00 + CARD 200.00');
  assert.equal(rows[0].invoiceReferences, 'NFX-001, NFX-002');
  assert.equal(rows[0].allocatedAmount, 450);
  assert.equal(rows[0].unallocatedAmount, 50);
  assert.equal(rows[0].branchId, 'branch-a');
  assert.equal(rows[1].invoiceReferences, 'Unallocated / legacy');
  assert.equal(rows[1].paymentMethod, 'ONLINE TRANSFER');
  assert.equal(rows[1].tenderBreakdown, 'ONLINE TRANSFER 100.00');
  assert.equal(rows[1].unallocatedAmount, 100);
  assert.equal(buildCustomerCreditCollectionRows(payments, customers, '2026-12-04', '2026-12-31').length, 1);
});

test('discount and price override review preserves line and bill discounts without inferring approvals', () => {
  const sales = [{
    id: 'sale-override', billNo: 'NFX-OVR-1', date: '2026-12-08T10:00:00.000Z',
    cashierId: 'cashier-1', cashierName: 'Cashier One', customerName: 'Customer',
    items: [
      { productId: 'p1', name: 'Phone', qty: 1, price: 900, cost: 700, priceOverridden: true, discount: 20 },
      { productId: 'p2', name: 'Case', qty: 2, price: 50, cost: 20 },
    ],
    subtotal: 1000, discount: 15, tax: 0, total: 965, payment: 'cash',
    amountPaid: 965, change: 0, profit: 225, status: 'completed',
    refunds: [{ id: 'refund-1', date: '2026-12-09T09:00:00.000Z', amount: 10 }],
  }, {
    id: 'sale-bill-discount', billNo: 'NFX-OVR-2', date: '2026-12-07T10:00:00.000Z',
    cashierId: 'cashier-2', cashierName: 'Cashier Two', customerName: 'Walk-in',
    items: [{ productId: 'p3', name: 'Mouse', qty: 1, price: 100, cost: 60 }],
    subtotal: 100, discount: 5, tax: 0, total: 95, payment: 'cash',
    amountPaid: 95, change: 0, profit: 40, status: 'refunded',
  }] as Sale[];
  const rows = buildDiscountOverrideRows(sales, '2026-12-01', '2026-12-09');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].billNo, 'NFX-OVR-1');
  assert.equal(rows[0].overrideLines, 1);
  assert.match(rows[0].items, /@ Rs 900\.00 \/ cost Rs 700\.00/);
  assert.match(rows[0].items, /price override/);
  assert.equal(rows[0].discountedLines, 1);
  assert.equal(rows[0].lineDiscount, 20);
  assert.equal(rows[0].billDiscount, 15);
  assert.equal(rows[0].recordedRefunds, 10);
  assert.equal(rows[1].items, 'Bill-level discount only');
  assert.equal(rows[1].status, 'refunded');
  assert.equal(buildDiscountOverrideRows(sales, '2026-12-08', '2026-12-09').length, 1);
});


test('refund and reversal audit separates actual refund tender from reversed bill value', () => {
  const sales = [{
    id: 'sale-refund', billNo: 'NFX-RF-1', date: '2026-12-01T09:00:00.000Z',
    customerName: 'Customer One', total: 1000, status: 'completed',
    refunds: [{
      id: 'refund-1', date: '2026-12-08T10:00:00.000Z', amount: 100,
      cashAmount: 60, creditAmount: 40, method: 'cash', cashierName: 'Cashier One',
      branchId: 'branch-a',
    }],
  }, {
    id: 'sale-reversed', billNo: 'NFX-RV-2', date: '2026-12-02T09:00:00.000Z',
    customerName: 'Customer Two', total: 500, amountPaid: 500, status: 'reversed',
    refunds: [],
  }, {
    id: 'sale-pending', billNo: 'NFX-RV-3', date: '2026-12-03T09:00:00.000Z',
    customerName: 'Customer Three', total: 250, status: 'completed', refunds: [],
  }] as Sale[];
  const requests = [{
    id: 'request-approved', saleId: 'sale-reversed', billNo: 'NFX-RV-2',
    reason: 'Duplicate invoice', requestedBy: 'Cashier Two',
    requestedAt: '2026-12-05T08:00:00.000Z', status: 'approved',
    reviewedBy: 'Admin', reviewedAt: '2026-12-06T08:00:00.000Z',
    reviewNote: 'Verified duplicate',
  }, {
    id: 'request-pending', saleId: 'sale-pending', billNo: 'NFX-RV-3',
    reason: 'Wrong customer', requestedBy: 'Cashier Three',
    requestedAt: '2026-12-09T08:00:00.000Z', status: 'pending',
  }] as ReverseRequest[];
  const rows = buildRefundReversalRows(sales, requests, '2026-12-01', '2026-12-09');
  assert.equal(rows.length, 3);
  const refund = rows.find(row => row.eventType === 'Customer refund');
  assert.ok(refund);
  assert.equal(refund.refundAmount, 100);
  assert.equal(refund.cashAmount, 60);
  assert.equal(refund.creditAmount, 40);
  assert.equal(refund.paymentMethod, 'Cash + customer credit');
  assert.equal(refund.actor, 'Cashier One');
  assert.equal(refund.branchId, 'branch-a');
  const approved = rows.find(row => row.id === 'reversal:request-approved');
  assert.ok(approved);
  assert.equal(approved.billValueReversed, 500);
  assert.equal(approved.refundAmount, 0);
  assert.equal(approved.paymentMethod, 'Not a cash refund');
  assert.equal(approved.requestedBy, 'Cashier Two');
  assert.equal(approved.reviewedBy, 'Admin');
  assert.match(approved.reason, /Duplicate invoice.*Verified duplicate/);
  const pending = rows.find(row => row.id === 'reversal:request-pending');
  assert.ok(pending);
  assert.equal(pending.billValueReversed, 0);
  assert.equal(pending.eventType, 'Bill reversal request · pending');
  assert.equal(buildRefundReversalRows(sales, requests, '2026-12-07', '2026-12-08').length, 1);
});


test('stock adjustment register includes only ledger adjustments and tracked-unit deletions without inventing value or reason', () => {
  const transactions = [{
    id: 'adjust-up', type: 'STOCK_ADJUSTMENT', productId: 'p1', quantity: 5,
    occurredAt: '2026-12-08T10:00:00.000Z', by: 'Admin', reason: 'Stock adjustment',
  }, {
    id: 'adjust-down', type: 'STOCK_ADJUSTMENT', productId: 'p1', quantity: -2,
    occurredAt: '2026-12-07T10:00:00.000Z', by: 'Manager', reason: 'Stock adjustment',
  }, {
    id: 'unit-delete', type: 'UNIT_DELETE', productId: 'p2', quantity: -1,
    occurredAt: '2026-12-09T10:00:00.000Z', by: 'Admin', reason: 'Inventory unit deleted',
    referenceId: 'unit-1', unitIds: ['unit-1'],
  }, {
    id: 'sale', type: 'SALE', productId: 'p1', quantity: -4,
    occurredAt: '2026-12-09T11:00:00.000Z', by: 'Cashier',
  }] as InventoryTransaction[];
  const products = [{ id: 'p1', name: 'Phone X' }, { id: 'p2', name: 'Phone Y' }] as Product[];
  const rows = buildStockAdjustmentRows(transactions, products, '2026-12-07', '2026-12-09');
  assert.equal(rows.length, 3);
  assert.equal(rows[0].id, 'unit-delete');
  assert.equal(rows[0].eventType, 'Tracked unit deletion');
  assert.equal(rows[0].quantity, -1);
  assert.equal(rows[0].trackedUnitCount, 1);
  assert.equal(rows[0].reason, 'Inventory unit deleted');
  assert.equal(rows[1].quantity, 5);
  assert.equal(rows[1].direction, 'Stock increased');
  assert.equal(rows[1].reason, 'Not captured at source');
  assert.equal(rows[2].quantity, -2);
  assert.equal(rows[2].direction, 'Stock decreased');
  assert.equal(rows[2].by, 'Manager');
  assert.equal(buildStockAdjustmentRows(transactions, products, '2026-12-08', '2026-12-08').length, 1);
});


test('repair parts report includes only posted inventory-ledger deductions and links job/device/technician', () => {
  const repairs = [{
    id: 'repair-1', jobNo: 'REP-001', customerName: 'Customer One',
    deviceType: 'Phone', deviceBrand: 'Brand', deviceModel: 'Model X',
    imei: '123456789012345', parts: [{ productId: 'part-1', name: 'Charging Port', qty: 1, cost: 250 }],
    technicianName: 'Tech One', status: 'delivered', receivedAt: '2026-12-08T08:00:00.000Z',
  }] as RepairJob[];
  const transactions = [{
    id: 'repair-part-1', type: 'REPAIR_PARTS', productId: 'part-1', quantity: -1,
    occurredAt: '2026-12-09T10:00:00.000Z', by: 'Admin',
    referenceId: 'repair-1', referenceNo: 'REP-001', reason: 'Repair parts consumed on delivery',
  }, {
    id: 'sale-1', type: 'SALE', productId: 'part-1', quantity: -2,
    occurredAt: '2026-12-09T11:00:00.000Z', by: 'Cashier',
  }] as InventoryTransaction[];
  const products = [{ id: 'part-1', name: 'Charging Port SKU' }] as Product[];
  const rows = buildRepairPartsConsumptionRows(repairs, transactions, products, '2026-12-09', '2026-12-09');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].jobNo, 'REP-001');
  assert.equal(rows[0].customerName, 'Customer One');
  assert.equal(rows[0].device, 'Brand Model X Phone');
  assert.equal(rows[0].imeiOrSerial, '123456789012345');
  assert.equal(rows[0].technicianName, 'Tech One');
  assert.equal(rows[0].partName, 'Charging Port');
  assert.equal(rows[0].quantityUsed, 1);
  assert.equal(rows[0].deductedBy, 'Admin');
  assert.equal(rows[0].reference, 'REP-001');
  assert.equal(buildRepairPartsConsumptionRows(repairs, transactions, products, '2026-12-08', '2026-12-08').length, 0);
});


test('customer sales and returns profile separates invoice sales, refund events, collections and all-time open credit', () => {
  const sales = [{
    id: 'sale-current', billNo: 'NFX-001', date: '2026-12-03T10:00:00.000Z',
    customerId: 'customer-1', customerName: 'Customer One', total: 1000, amountPaid: 200,
    status: 'completed', items: [{ qty: 2 }], refunds: [],
  }, {
    id: 'sale-exchange', billNo: 'NFX-002', date: '2026-12-04T10:00:00.000Z',
    customerId: 'customer-1', customerName: 'Customer One', total: 400, amountPaid: 400,
    status: 'exchanged', items: [{ qty: 1 }], refunds: [],
  }, {
    id: 'sale-refunded', billNo: 'NFX-OLD', date: '2026-11-20T10:00:00.000Z',
    customerId: 'customer-1', customerName: 'Customer One', total: 300, amountPaid: 300,
    status: 'refunded', items: [{ qty: 1 }],
    refunds: [{ id: 'refund-old', date: '2026-12-08T10:00:00.000Z', amount: 150, cashAmount: 100, creditAmount: 50 }],
  }, {
    id: 'sale-reversed', billNo: 'NFX-REV', date: '2026-12-05T10:00:00.000Z',
    customerId: 'customer-1', customerName: 'Customer One', total: 500, amountPaid: 500,
    status: 'reversed', items: [{ qty: 1 }], refunds: [],
  }, {
    id: 'walk-in', billNo: 'NFX-WALK', date: '2026-12-05T10:00:00.000Z',
    customerName: 'Walk-in customer', total: 200, amountPaid: 200,
    status: 'completed', items: [{ qty: 1 }], refunds: [],
  }] as unknown as Sale[];
  const payments = [{
    id: 'collection-1', customerId: 'customer-1', amount: 100, method: 'cash',
    date: '2026-12-09T10:00:00.000Z',
    allocations: [{ saleId: 'sale-current', billNo: 'NFX-001', amount: 100 }],
  }, {
    id: 'collection-2', customerId: 'customer-1', amount: 50, method: 'bank',
    date: '2026-12-08T10:00:00.000Z',
  }] as CustomerCreditPayment[];
  const customers = [{ id: 'customer-1', name: 'Customer One', phone: '', createdAt: '2026-01-01', creditBalance: 0, loyaltyPoints: 0 }] as Customer[];
  const rows = buildCustomerSalesReturnRows(sales, payments, customers, '2026-12-01', '2026-12-10');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].customerName, 'Customer One');
  assert.equal(rows[0].salesBills, 1);
  assert.equal(rows[0].unitsSold, 2);
  assert.equal(rows[0].grossSales, 1000);
  assert.equal(rows[0].refundEvents, 1);
  assert.equal(rows[0].refundAmount, 150);
  assert.equal(rows[0].netSales, 850);
  assert.equal(rows[0].creditCollections, 150);
  assert.equal(rows[0].currentOutstanding, 700);
  assert.equal(rows[0].lastPurchaseAt, '2026-12-03T10:00:00.000Z');
  assert.equal(rows[0].lastCollectionAt, '2026-12-09T10:00:00.000Z');
});


test('customer credit ageing bands use invoice age boundaries and never imply contractual overdue status', () => {
  assert.equal(getCustomerCreditAgeingBand(0), '0–30 days');
  assert.equal(getCustomerCreditAgeingBand(30), '0–30 days');
  assert.equal(getCustomerCreditAgeingBand(31), '31–60 days');
  assert.equal(getCustomerCreditAgeingBand(60), '31–60 days');
  assert.equal(getCustomerCreditAgeingBand(61), '61–90 days');
  assert.equal(getCustomerCreditAgeingBand(90), '61–90 days');
  assert.equal(getCustomerCreditAgeingBand(91), '91–120 days');
  assert.equal(getCustomerCreditAgeingBand(120), '91–120 days');
  assert.equal(getCustomerCreditAgeingBand(121), '121+ days');
  assert.equal(getCustomerCreditAgeingBand(-1), 'Unknown');
  assert.equal(getCustomerCreditAgeingBand(Number.NaN), 'Unknown');
});


test('customer statement activity separates invoice debits, initial payments, allocations and legacy unallocated collections', () => {
  const sales = [{
    id:'sale-statement-1', billNo:'NFX-ST-001', date:'2026-12-01T10:00:00.000Z',
    customerId:'customer-statement-1', customerName:'Statement Customer', total:1200, amountPaid:200,
    status:'completed', items:[], cashierId:'c1', cashierName:'Cashier', subtotal:1200,
    discount:0, tax:0, payment:'credit', change:0, profit:250,
  }, {
    id:'sale-statement-2', billNo:'NFX-ST-002', date:'2026-12-02T10:00:00.000Z',
    customerId:'customer-statement-1', customerName:'Statement Customer', total:500, amountPaid:0,
    status:'reversed', items:[], cashierId:'c1', cashierName:'Cashier', subtotal:500,
    discount:0, tax:0, payment:'credit', change:0, profit:100,
  }] as Sale[];
  const payments = [{
    id:'payment-statement-1', customerId:'customer-statement-1', amount:700, method:'cash',
    date:'2026-12-05T10:00:00.000Z', by:'Admin',
    allocations:[{saleId:'sale-statement-1',billNo:'NFX-ST-001',amount:500}],
  }, {
    id:'payment-statement-2', customerId:'customer-statement-1', amount:100, method:'bank',
    date:'2026-12-06T10:00:00.000Z', by:'Admin',
  }] as CustomerCreditPayment[];
  const rows = buildCustomerStatementRows(sales,payments,'2026-12-01','2026-12-31',[{id:'customer-statement-1',name:'Statement Customer'}]);
  assert.equal(rows.length,5);
  assert.deepEqual(rows.map(row=>row.eventType),['Invoice','Initial payment','Allocated credit collection','Unallocated credit collection','Unallocated credit collection']);
  assert.deepEqual(rows.map(row=>row.debit),[1200,0,0,0,0]);
  assert.deepEqual(rows.map(row=>row.credit),[0,200,500,200,100]);
  assert.ok(rows.every(row=>row.customerName==='Statement Customer'));
  assert.ok(rows.every(row=>!('balance' in row)), 'statement activity must not invent a running balance');
  assert.equal(buildCustomerStatementRows(sales,payments,'2026-12-01','2026-12-04').length,2);
});


test('supplier payable ageing uses GRN receipt date and only invoice-linked returns and payments', () => {
  const purchases = [{
    id:'purchase-age-1', branchId:'branch-a', poNo:'PO-001', date:'2026-10-20',
    processedAt:'2026-11-01T10:00:00.000Z', supplierId:'supplier-1', supplierName:'Supplier One',
    supplierInvoiceNo:'INV-001', items:[], total:1000, status:'received',
  }, {
    id:'purchase-age-2', poNo:'PO-002', date:'2026-12-01', supplierId:'supplier-1',
    supplierName:'Supplier One', items:[], total:500, status:'received',
  }, {
    id:'purchase-age-3', poNo:'PO-003', date:'2026-12-01', supplierId:'supplier-1',
    supplierName:'Supplier One', items:[], total:700, status:'pending',
  }] as Purchase[];
  const payments = [{
    id:'supplier-pay-1', supplierId:'supplier-1', amount:300, method:'cash',
    date:'2026-11-10', purchaseId:'purchase-age-1', by:'Admin',
  }, {
    id:'supplier-pay-2', supplierId:'supplier-1', amount:500, method:'bank',
    date:'2026-12-02', purchaseId:'purchase-age-2', by:'Admin',
  }, {
    id:'supplier-pay-unlinked', supplierId:'supplier-1', amount:500, method:'bank',
    date:'2026-11-11', by:'Admin',
  }] as SupplierPayment[];
  const returns = [{
    id:'supplier-return-1', dnNo:'DN-001', purchaseId:'purchase-age-1',
    poNo:'PO-001', supplierId:'supplier-1', supplierName:'Supplier One',
    date:'2026-11-12', items:[], total:100, reason:'Damaged', by:'Admin',
  }] as PurchaseReturn[];
  const rows = buildSupplierPayableAgeingRows(purchases,payments,returns,'2026-11-01','2026-12-31','2026-12-15');
  assert.equal(rows.length,1);
  assert.equal(rows[0].purchaseOrder,'PO-001');
  assert.equal(rows[0].receivedAt,'2026-11-01T10:00:00.000Z');
  assert.equal(rows[0].invoiceTotal,1000);
  assert.equal(rows[0].returnValue,100);
  assert.equal(rows[0].linkedPayments,300);
  assert.equal(rows[0].outstanding,600);
  assert.equal(rows[0].daysSinceReceived,44);
  assert.equal(rows[0].ageBand,'31–60 days');
  assert.equal(buildSupplierPayableAgeingRows(purchases,payments,returns,'2026-12-01','2026-12-31','2026-12-15').length,0);
});

test('supplier payable ageing bands handle boundaries and invalid values', () => {
  assert.equal(getSupplierPayableAgeingBand(0),'0–30 days');
  assert.equal(getSupplierPayableAgeingBand(30),'0–30 days');
  assert.equal(getSupplierPayableAgeingBand(31),'31–60 days');
  assert.equal(getSupplierPayableAgeingBand(60),'31–60 days');
  assert.equal(getSupplierPayableAgeingBand(61),'61–90 days');
  assert.equal(getSupplierPayableAgeingBand(90),'61–90 days');
  assert.equal(getSupplierPayableAgeingBand(91),'91–120 days');
  assert.equal(getSupplierPayableAgeingBand(120),'91–120 days');
  assert.equal(getSupplierPayableAgeingBand(121),'121+ days');
  assert.equal(getSupplierPayableAgeingBand(-1),'Unknown');
});


test('supplier account statement reconstructs brought-forward and running balances without allocating unlinked payments to invoices', () => {
  const suppliers = [{ id: 'supplier-statement', name: 'Statement Supplier' }] as Supplier[];
  const purchases = [{
    id: 'statement-purchase-1', poNo: 'PO-100', supplierInvoiceNo: 'INV-100',
    date: '2026-11-01', processedAt: '2026-11-02T09:00:00.000Z',
    supplierId: 'supplier-statement', supplierName: 'Statement Supplier',
    items: [], total: 1000, status: 'received', processedBy: 'Admin',
  }, {
    id: 'statement-purchase-pending', poNo: 'PO-PENDING', date: '2026-12-05',
    supplierId: 'supplier-statement', supplierName: 'Statement Supplier',
    items: [], total: 900, status: 'pending',
  }] as Purchase[];
  const payments = [{
    id: 'statement-payment-linked', supplierId: 'supplier-statement', amount: 200,
    method: 'cash', date: '2026-11-10', purchaseId: 'statement-purchase-1', by: 'Cashier',
  }, {
    id: 'statement-payment-unlinked', supplierId: 'supplier-statement', amount: 100,
    method: 'bank', date: '2026-12-06', note: 'Account payment', by: 'Admin',
  }] as SupplierPayment[];
  const returns = [{
    id: 'statement-return', dnNo: 'DN-100', purchaseId: 'statement-purchase-1',
    poNo: 'PO-100', supplierId: 'supplier-statement', supplierName: 'Statement Supplier',
    date: '2026-12-04', items: [], total: 50, reason: 'Damaged', by: 'Admin',
  }] as PurchaseReturn[];
  const rows = buildSupplierAccountStatementRows(suppliers, purchases, payments, returns, '2026-12-01', '2026-12-31');
  assert.deepEqual(rows.map(row => row.eventType), ['Opening Balance', 'Purchase Return', 'Supplier Payment']);
  assert.deepEqual(rows.map(row => row.balance), [800, 750, 650]);
  assert.equal(rows[0].debit, 0);
  assert.equal(rows[0].credit, 0);
  assert.equal(rows[2].reference, 'statement-payment-unlinked');
  assert.equal(rows[2].paymentMethod, 'bank');
  assert.equal(rows[1].reference, 'DN-100');
  assert.equal(rows.some(row => row.reference === 'PO-PENDING'), false);
  const allHistory = buildSupplierAccountStatementRows(suppliers, purchases, payments, returns, '', '2026-11-09');
  assert.equal(allHistory[allHistory.length - 1]?.balance, 1000);
});


test('sales and profit outlook projects calendar-day run rate and confidence from saved bills', () => {
  const sales = Array.from({ length: 30 }, (_, index) => ({
    id: 'forecast-' + index,
    billNo: 'F-' + index,
    date: new Date(2026, 0, 1 + index, 10).toISOString(),
    cashierId: 'cashier',
    cashierName: 'Cashier',
    customerName: 'Customer',
    items: [],
    subtotal: 1000,
    discount: 0,
    tax: 100,
    total: 1100,
    payment: 'cash',
    amountPaid: 1000,
    change: 0,
    profit: 200,
    status: 'completed',
  } as Sale));
  const forecast = buildSalesProfitForecast(sales, '2026-01-01', '2026-06-29');
  assert.equal(forecast.historyDays, 180);
  assert.equal(forecast.billCount, 30);
  assert.equal(forecast.sellingDays, 30);
  assert.equal(forecast.actualSalesExTax, 30000);
  assert.equal(forecast.actualRecordedProfit, 6000);
  assert.equal(forecast.averageDailySalesExTax, 166.67);
  assert.equal(forecast.forecast30DaySalesExTax, 5000);
  assert.equal(forecast.forecast90DayRecordedProfit, 3000);
  assert.equal(forecast.confidence, 'high');
});

test('sales and profit outlook excludes fully exchanged, refunded and reversed bills and flags thin history', () => {
  const base = {
    id: 'base', billNo: 'BASE', date: '2026-01-01T10:00:00.000Z',
    cashierId: 'cashier', cashierName: 'Cashier', customerName: 'Customer',
    items: [], subtotal: 100, discount: 0, tax: 0, total: 100,
    payment: 'cash', amountPaid: 100, change: 0, profit: 20,
  };
  const forecast = buildSalesProfitForecast([
    {...base, status: 'completed'},
    {...base, id: 'exchanged', billNo: 'EX', status: 'exchanged', total: 400, profit: 90},
    {...base, id: 'refunded', billNo: 'REF', status: 'refunded'},
    {...base, id: 'reversed', billNo: 'REV', status: 'reversed'},
  ] as Sale[], '2026-01-01', '2026-01-30');
  assert.equal(forecast.billCount, 1);
  assert.equal(forecast.actualSalesExTax, 100);
  assert.equal(forecast.actualRecordedProfit, 20);
  assert.equal(forecast.confidence, 'insufficient-history');
});

test('sales and profit outlook uses earliest retained sale for an all-history range', () => {
  const sale = {
    id: 'all', billNo: 'ALL', date: '2026-01-10T10:00:00.000Z',
    cashierId: 'cashier', cashierName: 'Cashier', customerName: 'Customer',
    items: [], subtotal: 500, discount: 0, tax: 0, total: 500,
    payment: 'cash', amountPaid: 500, change: 0, profit: 75, status: 'completed',
  } as Sale;
  const forecast = buildSalesProfitForecast([sale], '', '2026-01-20');
  assert.equal(forecast.from, '2026-01-10');
  assert.equal(forecast.to, '2026-01-20');
  assert.equal(forecast.historyDays, 11);
  assert.equal(forecast.actualSalesExTax, 500);
});


test('sales period comparison uses equal calendar windows and records refunds on event dates', () => {
  const base = {
    cashierId: 'cashier', cashierName: 'Cashier', customerName: 'Customer',
    items: [], subtotal: 1000, discount: 0, tax: 0, total: 1000,
    payment: 'cash', amountPaid: 1000, change: 0, profit: 100,
  };
  const sales = [
    {
      ...base, id: 'current-sale', billNo: 'CUR-001', date: '2026-01-10T10:00:00.000Z',
      subtotal: 1000, tax: 100, total: 1100, profit: 300,
      items: [{ productId: 'p1', name: 'Phone', qty: 2, price: 500, cost: 350 }],
      refunds: [{ id: 'current-refund', date: '2026-01-20T10:00:00.000Z', amount: 100 }],
      status: 'completed',
    },
    {
      ...base, id: 'previous-sale', billNo: 'PREV-001', date: '2025-12-10T10:00:00.000Z',
      subtotal: 500, tax: 50, total: 550, profit: 100,
      items: [{ productId: 'p1', name: 'Phone', qty: 1, price: 500, cost: 400 }],
      refunds: [{ id: 'previous-refund', date: '2025-12-15T10:00:00.000Z', amount: 50 }],
      status: 'completed',
    },
    {
      ...base, id: 'legacy-refunded', billNo: 'REF-001', date: '2026-01-05T10:00:00.000Z',
      total: 500, status: 'refunded', refunds: [],
    },
    {
      ...base, id: 'same-period-last-year', billNo: 'LY-001', date: '2025-01-15T10:00:00.000Z',
      subtotal: 700, tax: 0, total: 700, profit: 140, status: 'completed',
      items: [{ productId: 'p1', name: 'Phone', qty: 3, price: 700, cost: 560 }],
    },
  ] as Sale[];
  const exchanges = [{
    id: 'exchange-1', exNo: 'EX-001', date: '2026-01-22T10:00:00.000Z',
    billNo: 'CUR-001', customerName: 'Customer', reason: 'Return',
    items: [], refund: 50, additional: 0, by: 'Admin',
  }] as Exchange[];

  const result = buildSalesPeriodComparison(sales, exchanges, '2026-01-01', '2026-01-31');
  assert.ok(result);
  assert.equal(result.periodDays, 31);
  assert.equal(result.previousFrom, '2025-12-01');
  assert.equal(result.previousTo, '2025-12-31');
  assert.equal(result.previousYearFrom, '2025-01-01');
  assert.equal(result.previousYearTo, '2025-01-31');
  assert.deepEqual(result.current, {
    grossBillSales: 1100, refunds: 650, netSales: 450,
    bills: 1, units: 2, averageGrossBillValue: 1100, recordedGrossProfit: 300,
  });
  assert.deepEqual(result.previous, {
    grossBillSales: 550, refunds: 50, netSales: 500,
    bills: 1, units: 1, averageGrossBillValue: 550, recordedGrossProfit: 100,
  });
  assert.deepEqual(result.previousYear, {
    grossBillSales: 700, refunds: 0, netSales: 700,
    bills: 1, units: 3, averageGrossBillValue: 700, recordedGrossProfit: 140,
  });
});

test('sales and cashier period comparisons use saved shop business dates and shop-local refund dates', () => {
  const sale = {
    id: 'shop-timezone-sale', billNo: 'TZ-001',
    date: '2026-12-01T22:30:00.000Z',
    businessDate: '2026-12-02', businessTimezone: 'Asia/Colombo',
    cashierId: 'cashier-tz', cashierName: 'Timezone Cashier', customerName: 'Customer',
    items: [{ productId: 'p1', name: 'Phone', qty: 1, price: 1000, cost: 700 }],
    subtotal: 1000, discount: 0, tax: 0, total: 1000,
    payment: 'cash', amountPaid: 1000, change: 0, profit: 300,
    status: 'completed',
    refunds: [{ id: 'tz-refund', date: '2026-12-01T22:45:00.000Z', amount: 100, cashierId: 'cashier-tz', cashierName: 'Timezone Cashier' }],
  } as Sale;
  const salesResult = buildSalesPeriodComparison([sale], [], '2026-12-02', '2026-12-02', 'Asia/Colombo');
  assert.ok(salesResult);
  assert.equal(salesResult.current.grossBillSales, 1000);
  assert.equal(salesResult.current.refunds, 100);
  assert.equal(salesResult.current.netSales, 900);

  const cashierResult = buildCashierPeriodComparison([sale], [], '2026-12-02', '2026-12-02', 'Asia/Colombo');
  assert.ok(cashierResult);
  const cashier = cashierResult.rows.find(row => row.id === 'cashier-id:cashier-tz');
  assert.ok(cashier);
  assert.equal(cashier.current.grossBillSales, 1000);
  assert.equal(cashier.current.refundsRecorded, 100);
});

test('sales period comparison rejects invalid ranges and derives the all-history start from saved events', () => {
  const sale = {
    id: 'all-period', billNo: 'ALL-001', date: '2026-01-10T10:00:00.000Z',
    cashierId: 'cashier', cashierName: 'Cashier', customerName: 'Customer',
    items: [], subtotal: 100, discount: 0, tax: 0, total: 100,
    payment: 'cash', amountPaid: 100, change: 0, profit: 20, status: 'completed',
  } as Sale;
  assert.equal(buildSalesPeriodComparison([sale], [], '2026-01-31', '2026-01-01'), null);
  const allHistory = buildSalesPeriodComparison([sale], [], '', '2026-01-20');
  assert.ok(allHistory);
  assert.equal(allHistory.currentFrom, '2026-01-10');
  assert.equal(allHistory.currentTo, '2026-01-20');
  assert.equal(allHistory.periodDays, 11);
  assert.equal(allHistory.previousFrom, '2025-12-30');
  assert.equal(allHistory.previousTo, '2026-01-09');
  assert.equal(allHistory.previousYearFrom, '2025-01-10');
  assert.equal(allHistory.previousYearTo, '2025-01-20');
});

test('sales period comparison preserves the window length when a leap-day range maps to a non-leap year', () => {
  const sales = [
    {
      id: 'leap-day', billNo: 'LEAP-001', date: '2024-02-29T10:00:00.000Z',
      cashierId: 'cashier', cashierName: 'Cashier', customerName: 'Customer',
      items: [], subtotal: 100, discount: 0, tax: 0, total: 100,
      payment: 'cash', amountPaid: 100, change: 0, profit: 20, status: 'completed',
    },
    {
      id: 'prior-feb', billNo: 'PRIOR-028', date: '2023-02-28T10:00:00.000Z',
      cashierId: 'cashier', cashierName: 'Cashier', customerName: 'Customer',
      items: [], subtotal: 100, discount: 0, tax: 0, total: 100,
      payment: 'cash', amountPaid: 100, change: 0, profit: 20, status: 'completed',
    },
    {
      id: 'prior-mar', billNo: 'PRIOR-001', date: '2023-03-01T10:00:00.000Z',
      cashierId: 'cashier', cashierName: 'Cashier', customerName: 'Customer',
      items: [], subtotal: 200, discount: 0, tax: 0, total: 200,
      payment: 'cash', amountPaid: 200, change: 0, profit: 40, status: 'completed',
    },
  ] as Sale[];
  const result = buildSalesPeriodComparison(sales, [], '2024-02-28', '2024-02-29');
  assert.ok(result);
  assert.equal(result.previousYearFrom, '2023-02-28');
  assert.equal(result.previousYearTo, '2023-03-01');
  assert.equal(result.previousYear.bills, 2);
  assert.equal(result.previousYear.grossBillSales, 300);
});


test('cashier period comparison uses saved cashier identity and attributes refunds to the recorded actor', () => {
  const base = {
    customerName: 'Customer', items: [{ productId: 'p1', name: 'Phone', qty: 2, price: 500, cost: 300 }],
    subtotal: 1000, discount: 0, tax: 0, total: 1000, payment: 'cash',
    amountPaid: 1000, change: 0, profit: 400,
  };
  const sales = [
    {
      ...base, id: 'sale-current-a', billNo: 'CUR-A', date: '2026-01-10T10:00:00.000Z',
      cashierId: 'cashier-a', cashierName: 'Alex',
      refunds: [
        { id: 'refund-by-b', date: '2026-01-15T10:00:00.000Z', amount: 75, cashierId: 'cashier-b', cashierName: 'Bea' },
        { id: 'refund-unattributed', date: '2026-01-16T10:00:00.000Z', amount: 50 },
      ],
      status: 'completed',
    },
    {
      ...base, id: 'sale-previous-b', billNo: 'PREV-B', date: '2025-12-10T10:00:00.000Z',
      cashierId: 'cashier-b', cashierName: 'Bea', total: 500, profit: 100,
      items: [{ productId: 'p1', name: 'Phone', qty: 1, price: 500, cost: 400 }],
      refunds: [], status: 'completed',
    },
    {
      ...base, id: 'sale-last-year-a', billNo: 'LY-A', date: '2025-01-10T10:00:00.000Z',
      cashierId: 'cashier-a', cashierName: 'Alex (renamed)', total: 2000, profit: 600,
      refunds: [], status: 'completed',
    },
    {
      ...base, id: 'sale-refunded', billNo: 'REF-C', date: '2026-01-11T10:00:00.000Z',
      cashierId: 'cashier-c', cashierName: 'Chris', total: 300, status: 'refunded',
      refunds: [], profit: 10,
    },
  ] as Sale[];
  const exchanges = [{
    id: 'exchange-current-a', exNo: 'EX-A', date: '2026-01-20T10:00:00.000Z',
    billNo: 'CUR-A', customerName: 'Customer', reason: 'Return', items: [],
    refund: 25, additional: 0, by: 'Alex', cashierId: 'cashier-a',
  }] as Exchange[];

  const result = buildCashierPeriodComparison(sales, exchanges, '2026-01-01', '2026-01-31');
  assert.ok(result);
  assert.equal(result.previousFrom, '2025-12-01');
  assert.equal(result.previousTo, '2025-12-31');
  assert.equal(result.previousYearFrom, '2025-01-01');
  assert.equal(result.previousYearTo, '2025-01-31');

  const alex = result.rows.find(row => row.id === 'cashier-id:cashier-a');
  assert.ok(alex);
  assert.equal(alex.name, 'Alex');
  assert.equal(alex.current.grossBillSales, 1000);
  assert.equal(alex.current.bills, 1);
  assert.equal(alex.current.units, 2);
  assert.equal(alex.current.recordedGrossProfit, 400);
  assert.equal(alex.current.refundsRecorded, 25);
  assert.equal(alex.previousYear.grossBillSales, 2000);

  const bea = result.rows.find(row => row.id === 'cashier-id:cashier-b');
  assert.ok(bea);
  assert.equal(bea.current.grossBillSales, 0);
  assert.equal(bea.current.refundsRecorded, 75);
  assert.equal(bea.previous.grossBillSales, 500);

  const unattributed = result.rows.find(row => row.id === 'unattributed-refunds');
  assert.ok(unattributed);
  assert.equal(unattributed.current.refundsRecorded, 50);
  assert.equal(unattributed.current.refundEvents, 1);
  assert.equal(result.rows.some(row => row.id === 'cashier-id:cashier-c'), false);
});

test('cashier period comparison resolves unique name-only refund actors and validates date windows', () => {
  const sale = {
    id: 'cashier-name-only', billNo: 'NAME-001', date: '2026-04-10T10:00:00.000Z',
    cashierId: 'cashier-unique', cashierName: 'Taylor', customerName: 'Customer',
    items: [], subtotal: 100, discount: 0, tax: 0, total: 100,
    payment: 'cash', amountPaid: 100, change: 0, profit: 20, status: 'completed',
    refunds: [{ id: 'name-only-refund', date: '2026-04-11T10:00:00.000Z', amount: 10, cashierName: 'Taylor' }],
  } as Sale;
  const result = buildCashierPeriodComparison([sale], [], '', '2026-04-30');
  assert.ok(result);
  assert.equal(result.currentFrom, '2026-04-10');
  assert.equal(result.currentTo, '2026-04-30');
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].current.refundsRecorded, 10);
  assert.equal(buildCashierPeriodComparison([sale], [], '2026-05-01', '2026-04-01'), null);
  assert.deepEqual(buildCashierPeriodComparison([], [], '2026-04-01', '2026-04-30')?.rows, []);
});


test('quotation conversion report filters by quote creation date and recognizes later saved sale conversion', () => {
  const quotations = [
    {
      id:'q1', quoteNo:'QT-0001', customerName:'Customer One', customerPhone:'0770000000',
      status:'sent', items:[{name:'Phone',qty:2,price:100}], subtotal:200, discount:10, tax:0,
      total:190, validUntil:'2026-12-31', createdAt:'2026-12-01T09:00:00.000Z', by:'Admin',
    },
    {
      id:'q2', quoteNo:'QT-0002', customerName:'Customer Two', status:'draft',
      items:[{name:'Cable',qty:3,price:50}], subtotal:150, discount:0, tax:0, total:150,
      validUntil:'2026-12-10', createdAt:'2026-12-02T09:00:00.000Z', by:'Cashier',
    },
    {
      id:'q3', quoteNo:'QT-0003', customerName:'Outside Range', status:'accepted',
      items:[], subtotal:0, discount:0, tax:0, total:0,
      createdAt:'2026-11-30T09:00:00.000Z', by:'Admin',
    },
  ] as Quotation[];
  const sales = [
    {id:'s1',billNo:'NFX-0001',date:'2026-12-05T10:00:00.000Z',status:'completed',note:'From quote QT-0001'} as Sale,
    {id:'s2',billNo:'NFX-0002',date:'2026-12-06T10:00:00.000Z',status:'refunded',note:'From quote QT-0002'} as Sale,
  ];
  const rows = buildQuotationConversionRows(
    quotations, sales, '2026-12-01', '2026-12-02', new Date('2026-12-15T12:00:00.000Z'),
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => row.quoteNo), ['QT-0002','QT-0001']);
  assert.equal(rows[1].status, 'converted');
  assert.equal(rows[1].convertedBillNo, 'NFX-0001');
  assert.equal(rows[1].convertedAt, '2026-12-05T10:00:00.000Z');
  assert.equal(rows[1].unitsQuoted, 2);
  assert.equal(rows[1].total, 190);
  assert.equal(rows[0].status, 'expired');
  assert.equal(rows[0].convertedBillNo, '');
});

test('exchange register filters by exchange event date and keeps refund separate from additional collection', () => {
  const exchanges = [
    {
      id:'ex1', exNo:'EX-0001', date:'2026-12-02T10:00:00.000Z', billNo:'NFX-0100',
      customerName:'Customer A', reason:'Wrong model',
      items:[{productId:'p1',name:'Phone',qty:1,amount:1000},{productId:'p2',name:'Case',qty:2,amount:100}],
      refund:250, additional:500, by:'Admin', cashierId:'c1', branchId:'b1',
    },
    {
      id:'ex2', exNo:'EX-0002', date:'2026-11-30T10:00:00.000Z', billNo:'NFX-0099',
      customerName:'Customer B', reason:'', items:[], refund:0, additional:0, by:'Cashier',
    },
  ] as Exchange[];
  const rows = buildExchangeRegisterRows(exchanges, '2026-12-01', '2026-12-03');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].exchangeNo, 'EX-0001');
  assert.equal(rows[0].returnedUnits, 3);
  assert.equal(rows[0].returnedItems, 'Phone × 1, Case × 2');
  assert.equal(rows[0].cashRefund, 250);
  assert.equal(rows[0].additionalAmount, 500);
  assert.equal(rows[0].branchId, 'b1');
});


test('held sales register reports current parked carts without mislabelling them as abandoned revenue', () => {
  const held = [
    {
      id:'hold-1', label:'Held · 3 item(s)', heldAt:'2026-12-15T08:00:00.000Z',
      customerId:'c1', lines:[
        {productId:'p1',qty:2,price:100,discount:5},
        {productId:'p2',qty:1,price:50,discount:0},
      ],
      discount:10, discountMode:'rs', taxPct:15, shipping:100,
      salesmanId:'staff-1',
    },
    {
      id:'hold-2', label:'Unpriced cart', heldAt:'2026-11-30T08:00:00.000Z',
      lines:[{productId:'p1',qty:1}],
      discount:0, taxPct:0,
    },
  ] as HeldSale[];
  const rows = buildHeldSalesRows(
    held,
    [{id:'p1',name:'Phone X'},{id:'p2',name:'Case'}] as Product[],
    [{id:'c1',name:'Customer One'}] as Customer[],
    [{id:'staff-1',name:'Salesman One'}] as AppUser[],
    '2026-12-01',
    '2026-12-31',
    new Date('2026-12-16T10:00:00.000Z'),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'hold-1');
  assert.equal(rows[0].customerName, 'Customer One');
  assert.equal(rows[0].salesmanName, 'Salesman One');
  assert.equal(rows[0].itemCount, 2);
  assert.equal(rows[0].unitsHeld, 3);
  assert.equal(rows[0].linesDescription, 'Phone X × 2, Case × 1');
  assert.equal(rows[0].lineValueBeforeCartAdjustments, 245);
  assert.equal(rows[0].cartDiscount, 10);
  assert.equal(rows[0].cartDiscountMode, 'rs');
  assert.equal(rows[0].taxPct, 15);
  assert.equal(rows[0].shipping, 100);
  assert.equal(rows[0].ageHours, 26);
});

test('held sales register leaves estimated line value blank when saved item price is missing', () => {
  const rows = buildHeldSalesRows(
    [{
      id:'hold-unpriced', label:'Unpriced', heldAt:'2026-12-15T08:00:00.000Z',
      lines:[{productId:'p1',qty:1}], discount:0, taxPct:0,
    }] as HeldSale[],
    [{id:'p1',name:'Phone X'}] as Product[],
    [], [],
    '', '',
    new Date('2026-12-16T08:00:00.000Z'),
  );
  assert.equal(rows[0].lineValueBeforeCartAdjustments, null);
});


test('warranty calendar-day durations remain correct across daylight-saving transitions', () => {
  const previousTimezone = process.env.TZ;
  process.env.TZ = 'America/Los_Angeles';
  try {
    const claims = [{
      id: 'dst-claim', claimNo: 'WC-DST', productName: 'Phone X',
      customerName: 'Customer', imeiOrSerial: 'IMEI-DST',
      issueDescription: 'Test', status: 'closed',
      createdAt: '2026-03-08', closedAt: '2026-03-09',
      resolutionNotes: 'Resolved', by: 'Admin',
    }] as WarrantyClaim[];
    const claimRows = buildWarrantyClaimRows(claims, '2026-03-08', '2026-03-09');
    assert.equal(claimRows.length, 1);
    assert.equal(claimRows[0].daysToClose, 1);

    const units = [{
      id: 'dst-unit', productId: 'dst-product', status: 'sold',
      createdAt: '2026-03-01', warrantyExpiresAt: '2026-03-09',
    }] as InventoryUnit[];
    const expiryRows = buildWarrantyExpiryRows(
      units,
      [{ id: 'dst-product', name: 'Phone X' } as Product],
      '2026-03-09',
      '2026-03-09',
      '2026-03-08',
    );
    assert.equal(expiryRows.length, 1);
    assert.equal(expiryRows[0].daysToExpiry, 1);
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  }
});
