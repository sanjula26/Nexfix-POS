import test from 'node:test';
import assert from 'node:assert/strict';
import { paginateReportRows } from '../src/lib/reportPagination.ts';

test('paginates large reports and returns only the requested visible rows', () => {
  const source = Array.from({ length: 135 }, (_, index) => index + 1);
  const page = paginateReportRows(source, 2, 50);
  assert.equal(page.page, 2);
  assert.equal(page.pageCount, 3);
  assert.equal(page.startIndex, 50);
  assert.equal(page.endIndex, 100);
  assert.deepEqual(page.rows, source.slice(50, 100));
  assert.equal(source.length, 135);
});

test('clamps page numbers to the available range after a search reduces the results', () => {
  const page = paginateReportRows(['one', 'two', 'three'], 99, 2);
  assert.equal(page.page, 2);
  assert.equal(page.pageCount, 2);
  assert.deepEqual(page.rows, ['three']);
});

test('handles empty reports and invalid page settings safely', () => {
  const page = paginateReportRows([], Number.NaN, 0);
  assert.equal(page.page, 1);
  assert.equal(page.pageSize, 50);
  assert.equal(page.pageCount, 1);
  assert.equal(page.startIndex, 0);
  assert.equal(page.endIndex, 0);
  assert.deepEqual(page.rows, []);
});

test('does not allow negative or fractional page numbers to produce invalid offsets', () => {
  const page = paginateReportRows([1, 2, 3, 4], -4.8, 2.9);
  assert.equal(page.page, 1);
  assert.equal(page.pageSize, 2);
  assert.deepEqual(page.rows, [1, 2]);
});
