import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterPhoneSales } from '../src/lib/phoneSalesFilters.ts';
import { buildPhoneSalesCsv } from '../src/lib/phoneSalesExport.ts';
import type { Sale } from '../src/lib/types.ts';

function makeSale(overrides: Partial<Sale> = {}): Sale {
  return {
    id: 'sale-1',
    billNo: 'NFX-1001',
    date: '2026-12-19T08:30:00.000Z',
    cashierId: 'cashier-1',
    cashierName: 'Kasun',
    customerName: 'Nimal Perera',
    items: [{ productId: 'p-1', name: 'Samsung A15', qty: 1, price: 50000, cost: 42000 }],
    subtotal: 50000,
    discount: 0,
    tax: 0,
    total: 50000,
    payment: 'cash',
    amountPaid: 50000,
    change: 0,
    profit: 8000,
    status: 'completed',
    ...overrides,
  };
}

test('phone sales search matches bill number, customer, cashier and item names', () => {
  const sales = [
    makeSale(),
    makeSale({ id: 'sale-2', billNo: 'NFX-1002', cashierName: 'Amal', customerName: 'Saman', items: [{ productId: 'p-2', name: 'iPhone 13', qty: 1, price: 100000, cost: 90000 }] }),
  ];

  assert.deepEqual(filterPhoneSales(sales, 'nfx-1001').map((sale) => sale.id), ['sale-1']);
  assert.deepEqual(filterPhoneSales(sales, 'nimal').map((sale) => sale.id), ['sale-1']);
  assert.deepEqual(filterPhoneSales(sales, 'amal').map((sale) => sale.id), ['sale-2']);
  assert.deepEqual(filterPhoneSales(sales, 'iphone 13').map((sale) => sale.id), ['sale-2']);
});

test('payment filter matches any leg of split payments and legacy single payments', () => {
  const sales = [
    makeSale({ id: 'split', payment: 'cash', payments: [{ method: 'cash', amount: 20000 }, { method: 'card', amount: 30000 }] }),
    makeSale({ id: 'credit', payment: 'credit', payments: undefined }),
  ];

  assert.deepEqual(filterPhoneSales(sales, '', 'cash').map((sale) => sale.id), ['split']);
  assert.deepEqual(filterPhoneSales(sales, '', 'card').map((sale) => sale.id), ['split']);
  assert.deepEqual(filterPhoneSales(sales, '', 'credit').map((sale) => sale.id), ['credit']);
});

test('status filter distinguishes completed, refunded, reversed and exchanged bills', () => {
  const sales = [
    makeSale({ id: 'completed', status: 'completed' }),
    makeSale({ id: 'refunded', status: 'refunded' }),
    makeSale({ id: 'reversed', status: 'reversed' }),
    makeSale({ id: 'exchanged', status: 'exchanged' }),
  ];

  assert.deepEqual(filterPhoneSales(sales, '', 'all', 'refunded').map((sale) => sale.id), ['refunded']);
  assert.deepEqual(filterPhoneSales(sales, '', 'all', 'reversed').map((sale) => sale.id), ['reversed']);
  assert.deepEqual(filterPhoneSales(sales, '', 'all', 'exchanged').map((sale) => sale.id), ['exchanged']);
});

test('combined filters narrow results without mutating the source list', () => {
  const sales = [
    makeSale({ id: 'match', billNo: 'NFX-2201', payment: 'card', status: 'completed' }),
    makeSale({ id: 'wrong-payment', billNo: 'NFX-2202', payment: 'cash', status: 'completed' }),
    makeSale({ id: 'wrong-status', billNo: 'NFX-2203', payment: 'card', status: 'refunded' }),
  ];

  const result = filterPhoneSales(sales, 'nfx-22', 'card', 'completed');
  assert.deepEqual(result.map((sale) => sale.id), ['match']);
  assert.equal(sales.length, 3);
  assert.deepEqual(filterPhoneSales(sales, '   ').map((sale) => sale.id), ['match', 'wrong-payment', 'wrong-status']);
});


test('phone sales CSV quotes fields, preserves numeric totals and includes UTF-8 BOM', () => {
  const sale = makeSale({
    billNo: 'NFX,"1001"',
    customerName: 'Nimal, Perera',
    items: [{ productId: 'p-1', name: 'Samsung A15', qty: 2, price: 50000, cost: 42000 }],
  });
  const csv = buildPhoneSalesCsv([sale]);
  assert.ok(csv.startsWith('\uFEFF"Bill number"'));
  assert.match(csv, /"NFX,""1001"""/);
  assert.match(csv, /"Nimal, Perera"/);
  assert.match(csv, /"Samsung A15 × 2"/);
  assert.match(csv, /,50000,0,0,50000,50000,0$/);
});

test('phone sales CSV neutralizes spreadsheet formula prefixes in untrusted text fields', () => {
  const csv = buildPhoneSalesCsv([
    makeSale({ customerName: '=1+1' }),
    makeSale({ id: 'sale-2', customerName: '+SUM(A1:A2)' }),
    makeSale({ id: 'sale-3', cashierName: '-cmd' }),
    makeSale({ id: 'sale-4', items: [{ productId: 'p-4', name: '@SUM(1,1)', qty: 1, price: 1, cost: 1 }] }),
    makeSale({ id: 'sale-5', customerName: '＝1+1' }),
    makeSale({ id: 'sale-6', customerName: '  =1+1' }),
  ]);

  assert.match(csv, /"\t=1\+1"/);
  assert.match(csv, /"\t\+SUM\(A1:A2\)"/);
  assert.match(csv, /"\t-cmd"/);
  assert.match(csv, /"\t@SUM\(1,1\) × 1"/);
  assert.match(csv, /"\t＝1\+1"/);
  assert.match(csv, /"\t {2}=1\+1"/);
});

test('phone sales CSV does not mutate source sales', () => {
  const sale = makeSale({ customerName: '=unsafe' });
  const before = structuredClone(sale);
  buildPhoneSalesCsv([sale]);
  assert.deepEqual(sale, before);
});


import { buildPhoneSalesTrend } from '../supabase/functions/phone-sales/trend.ts';

test('seven-day phone sales trend includes empty dates and excludes refunded/reversed revenue', () => {
  const trend = buildPhoneSalesTrend([
    { business_date: '2026-12-19', total: 1200, status: 'completed' },
    { business_date: '2026-12-19', total: 300, status: 'refunded' },
    { business_date: '2026-12-18', total: 800, status: 'exchanged' },
    { business_date: '2026-12-18', total: 500, status: 'reversed' },
    { business_date: '2026-12-12', total: 999, status: 'completed' },
  ], '2026-12-19');

  assert.deepEqual(trend.map(day => day.date), [
    '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-16',
    '2026-12-17', '2026-12-18', '2026-12-19',
  ]);
  assert.equal(trend[0].bills, 0);
  assert.equal(trend[5].bills, 2);
  assert.equal(trend[5].completedBills, 1);
  assert.equal(trend[5].revenue, 800);
  assert.equal(trend[6].bills, 2);
  assert.equal(trend[6].completedBills, 1);
  assert.equal(trend[6].revenue, 1200);
});

test('seven-day phone sales trend rejects invalid end dates', () => {
  assert.throws(() => buildPhoneSalesTrend([], '2026-02-30'), /valid end date/);
});
