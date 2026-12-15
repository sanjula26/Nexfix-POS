import test from 'node:test';
import assert from 'node:assert/strict';
import { buildProfitLossReport } from '../src/lib/profitLossReport.ts';

const sale = (id:string,date:string,total:number,profit:number,status:'completed'|'refunded'|'reversed'|'exchanged'='completed') => ({
  id,branchId:'main',billNo:id,date,cashierId:'c1',cashierName:'Cashier',customerName:'Walk-in',items:[],
  subtotal:total,discount:0,tax:0,total,payment:'cash' as const,amountPaid:total,change:0,profit,status,
});

test('builds period profit and loss from recognized sales and recorded expenses',()=>{
  const report=buildProfitLossReport(
    [sale('a','2026-12-01T10:00:00.000Z',1000,250),sale('b','2026-12-01T11:00:00.000Z',500,100),sale('c','2026-12-02T10:00:00.000Z',800,200,'exchanged'),sale('d','2026-12-02T12:00:00.000Z',700,300,'refunded')],
    [{id:'e1',date:'2026-12-01T12:00:00.000Z',category:'Rent',note:'Rent',amount:80,by:'Admin'},{id:'e2',date:'2026-12-03T12:00:00.000Z',category:'Power',note:'Power',amount:20,by:'Admin'}],
    '2026-12-01','2026-12-02',
  );
  assert.equal(report.bills,3);
  assert.equal(report.sales,2300);
  assert.equal(report.grossProfit,550);
  assert.equal(report.expenses,80);
  assert.equal(report.netOperatingResult,470);
  assert.equal(report.daily.length,2);
  assert.equal(report.daily[0].expenses,80);
  assert.equal(report.grossMarginPct,23.91);
});

test('keeps expense-only days and returns null margins when there are no sales',()=>{
  const report=buildProfitLossReport([], [{id:'e',date:'2026-12-04',category:'Rent',note:'',amount:50,by:'Admin'}], '2026-12-01','2026-12-05');
  assert.equal(report.daily.length,1);
  assert.equal(report.netOperatingResult,-50);
  assert.equal(report.grossMarginPct,null);
  assert.equal(report.netMarginPct,null);
});
