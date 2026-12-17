import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PHONE_SALES_TOKEN_ACTIVITY_INTERVAL_MS,
  shouldRefreshPhoneSalesTokenActivity,
} from '../supabase/functions/_shared/phone-sales-token-activity.ts';

test('refreshes missing or invalid Phone Sales token activity timestamps', () => {
  assert.equal(shouldRefreshPhoneSalesTokenActivity(null, 1_000), true);
  assert.equal(shouldRefreshPhoneSalesTokenActivity(undefined, 1_000), true);
  assert.equal(shouldRefreshPhoneSalesTokenActivity('not-a-date', 1_000), true);
});

test('does not refresh a Phone Sales token activity timestamp inside the interval', () => {
  const now = Date.parse('2026-12-17T00:15:00.000Z');
  const recent = new Date(now - PHONE_SALES_TOKEN_ACTIVITY_INTERVAL_MS + 1).toISOString();
  assert.equal(shouldRefreshPhoneSalesTokenActivity(recent, now), false);
});

test('refreshes a Phone Sales token activity timestamp at or beyond the interval', () => {
  const now = Date.parse('2026-12-17T00:15:00.000Z');
  const boundary = new Date(now - PHONE_SALES_TOKEN_ACTIVITY_INTERVAL_MS).toISOString();
  const older = new Date(now - PHONE_SALES_TOKEN_ACTIVITY_INTERVAL_MS - 1).toISOString();
  assert.equal(shouldRefreshPhoneSalesTokenActivity(boundary, now), true);
  assert.equal(shouldRefreshPhoneSalesTokenActivity(older, now), true);
});

test('future timestamps do not cause repeated activity writes', () => {
  const now = Date.parse('2026-12-17T00:15:00.000Z');
  const future = new Date(now + 60_000).toISOString();
  assert.equal(shouldRefreshPhoneSalesTokenActivity(future, now), false);
});
