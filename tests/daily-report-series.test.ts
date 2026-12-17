import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDailyReportSeries } from '../src/lib/dailyReportSeries.ts';

const localDay = (year:number, month:number, day:number) => new Date(year, month, day);
const isoAt = (year:number, month:number, day:number, hour=10) =>
  new Date(year, month, day, hour).toISOString();

test('aggregates each selected and comparison period once by calendar day', () => {
  const result = buildDailyReportSeries(
    [
      { date: isoAt(2026, 11, 1), total: 100, profit: 20 },
      { date: isoAt(2026, 11, 1, 14), total: 50, profit: 10 },
      { date: isoAt(2026, 11, 3), total: 200, profit: 60 },
    ],
    [
      { date: isoAt(2026, 10, 1), total: 80, profit: 15 },
      { date: isoAt(2026, 10, 2), total: 40, profit: 5 },
    ],
    localDay(2026, 11, 1),
    4,
    [localDay(2026, 10, 1), new Date(2026, 10, 4, 23, 59, 59, 999)],
    new Date(2026, 11, 3, 12),
  );

  assert.equal(result.length, 3);
  assert.deepEqual(result.map(row => [row.revenue, row.profit]), [[150, 30], [0, 0], [200, 60]]);
  assert.deepEqual(result.map(row => [row.compareRevenue, row.compareProfit]), [[80, 15], [40, 5], [0, 0]]);
});

test('keeps the full All Time daily series so the chart can select its latest 62 days', () => {
  const start = localDay(2026, 0, 1);
  const count = 400;
  const lastDay = new Date(start.getFullYear(), start.getMonth(), start.getDate() + count - 1);
  const result = buildDailyReportSeries(
    [{ date: lastDay.toISOString(), total: 999, profit: 99 }],
    [],
    start,
    count,
    null,
    new Date(lastDay.getFullYear(), lastDay.getMonth(), lastDay.getDate(), 23, 59, 59, 999),
  );

  assert.equal(result.length, count);
  assert.equal(result.at(-1)?.revenue, 999);
  assert.equal(result.slice(-62).length, 62);
});

test('does not create daily rows after the report as-of date or count invalid transaction dates', () => {
  const result = buildDailyReportSeries(
    [
      { date: isoAt(2026, 11, 20), total: 100, profit: 20 },
      { date: 'not-a-date', total: 999, profit: 999 },
    ],
    [],
    localDay(2026, 11, 19),
    7,
    null,
    new Date(2026, 11, 20, 12),
  );
  assert.equal(result.length, 2);
  assert.equal(result[1].revenue, 100);
});
