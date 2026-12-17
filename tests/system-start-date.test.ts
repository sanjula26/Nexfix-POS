import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveSystemStartDate, getEffectiveSystemStartDate, isValidDateKey } from '../src/lib/systemStart.ts';
import { dkey, inRange, periodRange } from '../src/lib/utils.ts';

test('system start date uses the earliest valid business record across report domains', () => {
  const result = deriveSystemStartDate({
    sales: [{ date: '2026-02-10T08:00:00.000Z' }],
    purchases: [{ date: '2026-01-15' }],
    products: [{ createdAt: '2025-12-31T12:00:00.000Z' }],
    repairs: [{ receivedAt: '2026-01-04T09:00:00.000Z' }],
    grns: [{ date: '2026-01-02' }],
  });
  assert.equal(result, '2025-12-31');
});

test('system start date prefers saved sale business dates and applies the shop timezone to legacy sales', () => {
  const result = deriveSystemStartDate({
    sales: [
      { date: '2026-12-01T22:30:00.000Z', businessDate: '2026-12-03', businessTimezone: 'America/Los_Angeles' },
      { date: '2026-12-01T22:30:00.000Z', businessTimezone: 'Asia/Colombo' },
    ],
  }, new Date('2026-12-10T12:00:00.000Z'), 'Asia/Colombo');
  assert.equal(result, '2026-12-02');
});

test('system start date ignores invalid values and uses a deterministic fallback', () => {
  const fallback = new Date(2026, 11, 15, 12, 0, 0);
  assert.equal(deriveSystemStartDate({ sales: [{ date: 'not-a-date' }], products: [{ createdAt: '2026-02-30' }] }, fallback), '2026-12-15');
});

test('effective reporting start includes newly imported history but does not move forward after deletion', () => {
  const persisted = '2026-01-01';
  assert.equal(getEffectiveSystemStartDate({ sales: [{ date: '2025-06-10T09:00:00.000Z' }] }, persisted), '2025-06-10');
  assert.equal(getEffectiveSystemStartDate({ sales: [{ date: '2026-05-10T09:00:00.000Z' }] }, persisted), persisted);
  assert.equal(getEffectiveSystemStartDate({}, persisted), persisted);
});

test('date-key validation rejects malformed and impossible dates', () => {
  assert.equal(isValidDateKey('2026-12-15'), true);
  assert.equal(isValidDateKey('2026-02-30'), false);
  assert.equal(isValidDateKey('15-12-2026'), false);
});

test('All Time period starts at the persisted shop reporting start date', () => {
  const [from, to] = periodRange('all', undefined, '2025-04-09');
  assert.equal(dkey(from), '2025-04-09');
  assert.equal(dkey(to), dkey(new Date()));
});

test('Custom range with a blank start date begins at the shop start and ends on the chosen day', () => {
  const [from, to] = periodRange('custom', { from: '', to: '2026-02-10' }, '2025-04-09');
  assert.equal(dkey(from), '2025-04-09');
  assert.equal(dkey(to), '2026-02-10');
  assert.equal(inRange('2026-02-10T18:29:59.999Z', [from, to]), true);
  assert.equal(inRange('2026-02-11T00:00:00.000Z', [from, to]), false);
});

test('All Time without a stored start date safely falls back to today, not a hard-coded year', () => {
  const today = dkey(new Date());
  const [from] = periodRange('all');
  assert.equal(dkey(from), today);
});
