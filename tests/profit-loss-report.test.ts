import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProfitLossReport } from '../src/lib/profitLossReport.ts';

const sale = (id:string,date:string,total:number,profit:number,status:'completed'|'refunded'|'reversed'|'exchanged'='completed', extra: { businessDate?: string; businessTimezone?: string } = {}) => ({
  id,branchId:'main',billNo:id,date,cashierId:'c1',cashierName:'Cashier',customerName:'Walk-in',items:[],
  subtotal:total,discount:0,tax:0,total,payment:'cash' as const,amountPaid:total,change:0,profit,status,
  ...extra,
});

test('excludes fully exchanged and refunded original bills from recognized profit and recorded expenses',()=>{
  const report=buildProfitLossReport(
    [sale('a','2026-12-01T10:00:00.000Z',1000,250),sale('b','2026-12-01T11:00:00.000Z',500,100),sale('c','2026-12-02T10:00:00.000Z',800,200,'exchanged'),sale('d','2026-12-02T12:00:00.000Z',700,300,'refunded')],
    [{id:'e1',date:'2026-12-01T12:00:00.000Z',category:'Rent',note:'Rent',amount:80,by:'Admin'},{id:'e2',date:'2026-12-03T12:00:00.000Z',category:'Power',note:'Power',amount:20,by:'Admin'}],
    '2026-12-01','2026-12-02',
  );
  assert.equal(report.bills,2);
  assert.equal(report.sales,1500);
  assert.equal(report.grossProfit,350);
  assert.equal(report.expenses,80);
  assert.equal(report.netOperatingResult,270);
  assert.equal(report.daily.length,1);
  assert.equal(report.daily[0].expenses,80);
  assert.equal(report.grossMarginPct,23.33);
});

test('profit and loss groups sales and expenses by the shop business timezone', () => {
  const report = buildProfitLossReport(
    [sale('shop-timezone', '2026-12-01T22:30:00.000Z', 1000, 250, 'completed', { businessDate: '2026-12-02', businessTimezone: 'Asia/Colombo' })],
    [{ id: 'timezone-expense', date: '2026-12-01T22:30:00.000Z', category: 'Rent', note: 'Rent', amount: 80, by: 'Admin' }],
    '2026-12-02',
    '2026-12-02',
    'Asia/Colombo',
  );
  assert.equal(report.bills, 1);
  assert.equal(report.sales, 1000);
  assert.equal(report.expenses, 80);
  assert.equal(report.daily[0].day, '2026-12-02');
});

test('keeps expense-only days and returns null margins when there are no sales',()=>{
  const report=buildProfitLossReport([], [{id:'e',date:'2026-12-04',category:'Rent',note:'',amount:50,by:'Admin'}], '2026-12-01','2026-12-05');
  assert.equal(report.daily.length,1);
  assert.equal(report.netOperatingResult,-50);
  assert.equal(report.grossMarginPct,null);
  assert.equal(report.netMarginPct,null);
});
