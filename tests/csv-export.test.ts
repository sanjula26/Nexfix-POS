import assert from 'node:assert/strict';
import test from 'node:test';
import { toCsv, toCsvCell } from '../src/lib/csvExport.ts';

test('CSV cells quote delimiters and neutralize formula-leading text', () => {
  assert.equal(toCsvCell('=1+1'), "\"'=1+1\"");
  assert.equal(toCsvCell('  @SUM(A1:A2)'), "\"'  @SUM(A1:A2)\"");
  assert.equal(toCsvCell('A,"B"'), '"A,""B"""');
  assert.equal(toCsvCell(-125.5), '"-125.5"');
});

test('CSV documents include UTF-8 BOM and CRLF rows', () => {
  const csv = toCsv([
    ['Customer', 'Amount'],
    ['+cmd', 1250],
    ['Normal customer', -50],
  ]);
  const expected = '\uFEFF' + '"Customer","Amount"\r\n"\'+cmd","1250"\r\n"Normal customer","-50"';
  assert.equal(csv, expected);
});
