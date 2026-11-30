const MAX_FAILURES = 5;
const BASE_LOCK_MS = 15_000;
const MAX_LOCK_MS = 300_000;
const PENDING_TTL_MS = 30_000;

function normalizeState(value, now = Date.now()) {
  const source = value && typeof value === 'object' ? value : {};
  const failures = Number.isSafeInteger(source.failures) && source.failures >= 0
    ? Math.min(source.failures, 1000)
    : 0;
  // A damaged or edited timestamp must never create an unbounded lockout.
  const lockedUntil = Number.isFinite(source.lockedUntil) && source.lockedUntil > 0
    ? Math.min(source.lockedUntil, now + MAX_LOCK_MS)
    : 0;
  let pending = null;
  if (source.pending && typeof source.pending.id === 'string'
    && source.pending.id.length > 0 && source.pending.id.length <= 128
    && Number.isSafeInteger(source.pending.startedAt) && source.pending.startedAt >= 0) {
    const startedAt = source.pending.startedAt > now + 5_000
      ? now - PENDING_TTL_MS
      : source.pending.startedAt;
    pending = { id: source.pending.id, startedAt };
  }
  return { version: 1, failures, lockedUntil, pending };
}

function lockDuration(failures) {
  if (failures < MAX_FAILURES) return 0;
  return Math.min(MAX_LOCK_MS, BASE_LOCK_MS * (2 ** Math.min(failures - MAX_FAILURES, 5)));
}

function recordFailure(state, now) {
  const failures = Math.min(state.failures + 1, 1000);
  const duration = lockDuration(failures);
  return { ...state, failures, lockedUntil: duration ? now + duration : 0, pending: null };
}

function beginLocalAuthAttempt(value, now, attemptId) {
  let state = normalizeState(value, now);
  if (state.lockedUntil > now) {
    return { state, result: { ok: false, retryAfterMs: state.lockedUntil - now } };
  }
  if (state.pending) {
    if (now - state.pending.startedAt < PENDING_TTL_MS) {
      return { state, result: { ok: false, retryAfterMs: PENDING_TTL_MS - (now - state.pending.startedAt) } };
    }
    state = recordFailure(state, now);
    if (state.lockedUntil > now) {
      return { state, result: { ok: false, retryAfterMs: state.lockedUntil - now } };
    }
  }
  const id = String(attemptId || '');
  if (!id || id.length > 128) return { state, result: { ok: false, retryAfterMs: BASE_LOCK_MS } };
  state = { ...state, pending: { id, startedAt: now } };
  return { state, result: { ok: true, attemptId: id } };
}

function completeLocalAuthAttempt(value, attemptId, success, now) {
  const state = normalizeState(value, now);
  if (!state.pending || state.pending.id !== attemptId || typeof success !== 'boolean') {
    return { state, result: { ok: false } };
  }
  if (success) {
    return { state: { version: 1, failures: 0, lockedUntil: 0, pending: null }, result: { ok: true } };
  }
  return { state: recordFailure(state, now), result: { ok: true } };
}

module.exports = {
  beginLocalAuthAttempt,
  completeLocalAuthAttempt,
  normalizeState,
  lockDuration,
  PENDING_TTL_MS,
};
