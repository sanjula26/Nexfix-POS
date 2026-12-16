import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRecordedTaxSummary } from '../src/lib/recordedTaxReport.ts';

const sale = (id:string,date:string,total:number,tax:number,status:'completed'|'refunded'|'reversed'|'exchanged'='completed') => ({
  id,billNo:id,date,cashierId:'c1',cashierName:'Cashier',customerName:'Walk-in',items:[],
  subtotal:total-tax,discount:0,tax,total,payment:'cash' as const,amountPaid:total,change:0,profit:0,status,
});

test('summarizes only recorded tax on completed bills by day',()=>{
  const report=buildRecordedTaxSummary([
    sale('A','2026-12-01T10:00:00.000Z',1120,120),
    sale('B','2026-12-01T11:00:00.000Z',560,60),
    sale('C','2026-12-02T10:00:00.000Z',2240,240,'exchanged'),
    sale('D','2026-12-02T12:00:00.000Z',1120,120,'refunded'),
    sale('E','2026-12-03T12:00:00.000Z',1120,120,'reversed'),
  ],'2026-12-01','2026-12-02');
  assert.equal(report.bills,2);
  assert.equal(report.billTotal,1680);
  assert.equal(report.recordedTax,180);
  assert.equal(report.daily.length,1);
  assert.deepEqual(report.daily.map(row=>row.recordedTax),[180]);
  assert.equal(report.rows.length,2);
});

test('respects an empty date window and safely treats non-finite recorded tax as zero',()=>{
  const row=sale('A','2026-12-01',100,Number.NaN);
  const report=buildRecordedTaxSummary([row],'2026-12-02','2026-12-03');
  assert.equal(report.bills,0);
  assert.equal(report.recordedTax,0);
  assert.equal(report.rows.length,0);
});

test('excludes invalid sale dates from all-history recorded tax totals',()=>{
  const report=buildRecordedTaxSummary([
    sale('VALID','2026-12-01T10:00:00.000Z',1120,120),
    sale('INVALID','not-a-date',9999,999),
  ],'','');
  assert.equal(report.bills,1);
  assert.equal(report.billTotal,1120);
  assert.equal(report.recordedTax,120);
  assert.deepEqual(report.rows.map(row=>row.billNo),['VALID']);
});
