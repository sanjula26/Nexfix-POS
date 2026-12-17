import assert from 'node:assert/strict';
import test from 'node:test';
import { ExcelReader } from 'excel-bridge';
import { buildReportScopeMetadataRows, createReportWorkbookBlob, normalizeReportRowsForExcel } from '../src/lib/reportWorkbook.ts';

test('report workbook contains formatted, filterable multi-sheet XLSX data', async () => {
  const blob = createReportWorkbookBlob([
    {
      name: 'Sales',
      headers: ['Bill No', 'Date', 'Customer', 'Total (LKR)'],
      rows: [
        ['NFX-001', new Date('2026-12-01T10:30:00.000Z'), 'Customer One', 1250.5],
        ['NFX-002', new Date('2026-12-02T11:15:00.000Z'), 'Customer Two', -50],
      ],
      dateColumns: [1],
      moneyColumns: [3],
    },
    {
      name: 'Inventory',
      headers: ['Product', 'Stock', 'Last Stock Added'],
      rows: [['Phone X', 4, new Date('2026-12-02T09:00:00.000Z')]],
      dateColumns: [2],
      numberColumns: [1],
    },
  ]);

  assert.equal(blob.type, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const workbook = new ExcelReader().parseFromBuffer(new Uint8Array(await blob.arrayBuffer()));
  assert.deepEqual(workbook.sheets.map(sheet => sheet.name), ['Sales', 'Inventory']);

  const sales = workbook.sheets[0];
  assert.equal(sales.data[1][0].value, 'NFX-001');
  assert.equal(sales.data[1][2].value, 'Customer One');
  assert.equal(sales.data[1][3].value, 1250.5);
  assert.equal(sales.styles['0-0']?.bold, true);
  assert.ok(sales.styles['0-0']?.background);
  assert.equal(sales.freezePane?.row, 1);
  assert.equal(sales.autoFilter?.range, 'A1:D3');
  assert.equal(sales.styles['1-1']?.numberFormat, 'yyyy-mm-dd hh:mm');
  assert.equal(sales.styles['1-3']?.numberFormat, '#,##0.00;[Red](#,##0.00)');

  const inventory = workbook.sheets[1];
  assert.equal(inventory.data[1][1].value, 4);
  assert.equal(inventory.autoFilter?.range, 'A1:C2');
});

test('formula-looking customer text is written as a literal string, not a formula', async () => {
  const blob = createReportWorkbookBlob([{
    name: 'Sales',
    headers: ['Customer'],
    rows: [['=HYPERLINK("https://example.invalid","open")']],
  }]);
  const workbook = new ExcelReader().parseFromBuffer(new Uint8Array(await blob.arrayBuffer()));
  const cell = workbook.sheets[0].data[1][0];

  assert.equal(cell.type, 'string');
  assert.equal(cell.value, '=HYPERLINK("https://example.invalid","open")');
  assert.equal(cell.formula, undefined);
});

test('invalid workbook dimensions and non-finite numbers fail clearly', () => {
  assert.throws(() => createReportWorkbookBlob([]), /At least one report sheet/);
  assert.throws(() => createReportWorkbookBlob([{ name: 'Empty', headers: [], rows: [] }]), /at least one column/);
  assert.throws(() => createReportWorkbookBlob([{
    name: 'Too Wide',
    headers: ['A'],
    rows: [['A', 'B']],
  }]), /wider than its header/);
  assert.throws(() => createReportWorkbookBlob([{
    name: 'Bad Number',
    headers: ['Amount'],
    rows: [[Number.NaN]],
  }]), /NaN/);
});


test('detail report XLSX normalization stores formatted money and grouped quantities as numeric cells', async () => {
  const rows = normalizeReportRowsForExcel(
    [['Rs. 1,234.50', 'Rs. -50.00', '1,200', 'Not priced', '12.50%', Number.POSITIVE_INFINITY]],
    [0, 1],
    [2],
  );

  assert.deepEqual(rows, [[1234.5, -50, 1200, 'Not priced', '12.50%', '']]);

  // Verify the final XLSX cells, not only the intermediate normalization helper.
  const blob = createReportWorkbookBlob([{
    name: 'Report',
    headers: ['Total (LKR)', 'Refund (LKR)', 'Quantity', 'Status', 'Margin', 'Invalid Number'],
    rows,
    moneyColumns: [0, 1],
    numberColumns: [2],
  }]);
  const workbook = new ExcelReader().parseFromBuffer(new Uint8Array(await blob.arrayBuffer()));
  const sheet = workbook.sheets[0];
  assert.equal(typeof sheet.data[1][0].value, 'number');
  assert.equal(sheet.data[1][0].value, 1234.5);
  assert.equal(typeof sheet.data[1][1].value, 'number');
  assert.equal(sheet.data[1][1].value, -50);
  assert.equal(typeof sheet.data[1][2].value, 'number');
  assert.equal(sheet.data[1][2].value, 1200);
  assert.equal(sheet.data[1][3].value, 'Not priced');
  assert.equal(sheet.data[1][4].value, '12.50%');
  assert.equal(sheet.styles['1-0']?.numberFormat, '#,##0.00;[Red](#,##0.00)');
});

test('detail report percentage strings become numeric Excel percentages', async () => {
  const rows = normalizeReportRowsForExcel(
    [['12.50%', '-5%', 'N/A (base is zero)']],
    [],
    [],
    [0, 1],
  );
  assert.deepEqual(rows, [[0.125, -0.05, 'N/A (base is zero)']]);
  assert.deepEqual(normalizeReportRowsForExcel([[18]], [], [], [0]), [[18]], 'numeric tax percentages are stored as percentage points and must not be divided twice');

  const blob = createReportWorkbookBlob([{
    name: 'Margins',
    headers: ['Gross Margin %', 'YoY Change %', 'Comparison'],
    rows,
    percentColumns: [0, 1],
  }]);
  const workbook = new ExcelReader().parseFromBuffer(new Uint8Array(await blob.arrayBuffer()));
  const sheet = workbook.sheets[0];
  assert.equal(sheet.data[1][0].value, 0.125);
  assert.equal(sheet.data[1][1].value, -0.05);
  assert.equal(sheet.data[1][2].value, 'N/A (base is zero)');
  assert.equal(sheet.styles['1-0']?.numberFormat, '0.00%');
  assert.equal(sheet.styles['1-1']?.numberFormat, '0.00%');
});


test('detail report date strings become real Excel dates while labels remain text', async () => {
  const rows = normalizeReportRowsForExcel(
    [['01 Dec 2026', '16/12/2026, 14:30:00', 'Selected period', '—', '31 Feb 2026']],
    [],
    [],
    [],
    [0, 1, 2, 3, 4],
  );
  assert.ok(rows[0][0] instanceof Date);
  assert.equal((rows[0][0] as Date).getFullYear(), 2026);
  assert.equal((rows[0][0] as Date).getMonth(), 11);
  assert.equal((rows[0][0] as Date).getDate(), 1);
  assert.ok(rows[0][1] instanceof Date);
  assert.equal((rows[0][1] as Date).getHours(), 14);
  assert.equal((rows[0][1] as Date).getMinutes(), 30);
  assert.equal(rows[0][2], 'Selected period');
  assert.equal(rows[0][3], '—');
  assert.equal(rows[0][4], '31 Feb 2026');

  const blob = createReportWorkbookBlob([{
    name: 'Dates',
    headers: ['Date', 'Date & Time', 'Period', 'Empty', 'Invalid Date'],
    rows,
    dateColumns: [0, 1, 2, 3, 4],
  }]);
  const workbook = new ExcelReader().parseFromBuffer(new Uint8Array(await blob.arrayBuffer()));
  const sheet = workbook.sheets[0];
  assert.equal(sheet.data[1][0].type, 'date');
  assert.equal(sheet.data[1][1].type, 'date');
  assert.equal(sheet.data[1][2].value, 'Selected period');
  assert.equal(sheet.data[1][3].value, '—');
  assert.equal(sheet.data[1][4].value, '31 Feb 2026');
  assert.equal(sheet.styles['1-0']?.numberFormat, 'yyyy-mm-dd hh:mm');
  assert.equal(sheet.styles['1-1']?.numberFormat, 'yyyy-mm-dd hh:mm');
});

test('report scope metadata identifies the shop, configured branch and business timezone', () => {
  assert.deepEqual(buildReportScopeMetadataRows({
    shopName: 'NexFix Main',
    branchId: 'branch-colombo-01',
    businessTimezone: 'Asia/Colombo',
  }), [
    ['Shop', 'NexFix Main'],
    ['Configured branch ID', 'branch-colombo-01'],
    ['Business timezone', 'Asia/Colombo'],
  ]);
  assert.deepEqual(buildReportScopeMetadataRows({ shopName: '  ', branchId: '', businessTimezone: '' }), [
    ['Shop', 'Shop name not configured'],
    ['Configured branch ID', 'Not set / local default'],
    ['Business timezone', 'Asia/Colombo'],
  ]);
});
