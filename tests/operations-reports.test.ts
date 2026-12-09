import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildRepairOperationsRows, buildWarrantyClaimRows, buildWarrantyExpiryRows,
  buildImeiTraceRows, buildDaySessionRows, buildExpenseRows,
  buildCustomerCreditOutstandingRows, buildCustomerCreditCollectionRows, buildDiscountOverrideRows,
} from '../src/lib/operationsReports.ts';
import type { CustomerCreditPayment } from '../src/lib/customerCredit.ts';
import type { DaySession, Expense, InventoryUnit, Product, RepairJob, Sale, WarrantyClaim } from '../src/lib/types.ts';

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
  const expiry = buildWarrantyExpiryRows(units,products,'2026-12-01','2026-12-31','2026-12-09');
  assert.equal(expiry.length,1);
  assert.equal(expiry[0].daysToExpiry,1);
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
    id: 'payment-1', customerId: 'customer-1', amount: 100, method: 'bank',
    date: '2026-12-03T10:00:00.000Z', by: 'Admin',
  }] as CustomerCreditPayment[];
  const rows = buildCustomerCreditCollectionRows(payments, customers, '2026-12-01', '2026-12-31');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id, 'payment-2');
  assert.equal(rows[0].customerName, 'Customer One');
  assert.equal(rows[0].paymentMethod, 'cash + card');
  assert.equal(rows[0].invoiceReferences, 'NFX-001, NFX-002');
  assert.equal(rows[0].allocatedAmount, 450);
  assert.equal(rows[0].unallocatedAmount, 50);
  assert.equal(rows[0].branchId, 'branch-a');
  assert.equal(rows[1].invoiceReferences, 'Unallocated / legacy');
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
