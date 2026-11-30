export interface LocalAuthAttemptResult {
  allowed: boolean;
  success: boolean;
  retryAfterMs: number;
}

interface GuardState {
  version: 1;
  failures: number;
  lockedUntil: number;
  pending: { id: string; startedAt: number } | null;
}

interface GuardStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

type DesktopAuthBridge = {
  isDesktop?: boolean;
  beginLocalAuthAttempt?: (scope: string) => Promise<{ ok: boolean; attemptId?: string; retryAfterMs?: number }>;
  completeLocalAuthAttempt?: (payload: { scope: string; attemptId: string; success: boolean }) => Promise<{ ok: boolean }>;
};

const STORAGE_PREFIX = 'nexfix_local_auth_guard_v1:';
const MAX_FAILURES = 5;
const BASE_LOCK_MS = 15_000;
const MAX_LOCK_MS = 300_000;
const PENDING_TTL_MS = 30_000;
const browserGuards = new Map<string, ReturnType<typeof createLocalAuthGuard>>();

const emptyState = (): GuardState => ({ version: 1, failures: 0, lockedUntil: 0, pending: null });

const lockDuration = (failures: number): number => failures < MAX_FAILURES
  ? 0
  : Math.min(MAX_LOCK_MS, BASE_LOCK_MS * (2 ** Math.min(failures - MAX_FAILURES, 5)));

export const createLocalAuthGuard = (
  storage: GuardStorage,
  now: () => number = () => Date.now(),
  makeId: () => string = () => globalThis.crypto.randomUUID(),
  scope = 'admin',
) => {
  const key = STORAGE_PREFIX + scope;
  const read = (): GuardState => {
    let raw: string | null;
    try { raw = storage.getItem(key); } catch { throw new Error('Local authentication guard storage is unavailable'); }
    if (!raw) return emptyState();
    try {
      const value = JSON.parse(raw) as Partial<GuardState>;
      const time = now();
      if (value.version !== 1 || !Number.isSafeInteger(value.failures) || (value.failures || 0) < 0
        || !Number.isFinite(value.lockedUntil) || (value.lockedUntil || 0) < 0
        || (value.pending !== null && value.pending !== undefined &&
          (typeof value.pending.id !== 'string' || value.pending.id.length < 1 || value.pending.id.length > 128
            || !Number.isSafeInteger(value.pending.startedAt) || value.pending.startedAt < 0 || value.pending.startedAt > time))) {
        throw new Error('Invalid local auth guard state');
      }
      const pending = value.pending
        ? { id: value.pending.id, startedAt: value.pending.startedAt! > time + 5_000 ? time - PENDING_TTL_MS : value.pending.startedAt! }
        : null;
      return {
        version: 1,
        failures: Math.min(value.failures || 0, 1000),
        lockedUntil: Math.min(value.lockedUntil || 0, time + MAX_LOCK_MS),
        pending,
      };
    } catch {
      const locked = { version: 1 as const, failures: MAX_FAILURES, lockedUntil: now() + MAX_LOCK_MS, pending: null };
      try { storage.setItem(key, JSON.stringify(locked)); } catch { throw new Error('Local authentication guard cannot be persisted'); }
      return locked;
    }
  };
  const write = (state: GuardState) => {
    try { storage.setItem(key, JSON.stringify(state)); }
    catch { throw new Error('Local authentication guard cannot be persisted'); }
  };

  return {
    begin() {
      let state = read();
      const time = now();
      if (state.lockedUntil > time) return { ok: false as const, retryAfterMs: state.lockedUntil - time };
      if (state.pending) {
        if (time - state.pending.startedAt < PENDING_TTL_MS) {
          return { ok: false as const, retryAfterMs: PENDING_TTL_MS - (time - state.pending.startedAt) };
        }
        state = { ...state, failures: Math.min(state.failures + 1, 1000), pending: null };
        const duration = lockDuration(state.failures);
        state.lockedUntil = duration ? time + duration : 0;
        if (state.lockedUntil > time) {
          write(state);
          return { ok: false as const, retryAfterMs: state.lockedUntil - time };
        }
      }
      const attemptId = makeId();
      if (!attemptId || attemptId.length > 128) return { ok: false as const, retryAfterMs: BASE_LOCK_MS };
      write({ ...state, pending: { id: attemptId, startedAt: time } });
      return { ok: true as const, attemptId };
    },
    complete(attemptId: string, success: boolean) {
      const state = read();
      if (!state.pending || state.pending.id !== attemptId) return false;
      if (success) write(emptyState());
      else {
        const failures = Math.min(state.failures + 1, 1000);
        const duration = lockDuration(failures);
        write({ version: 1, failures, lockedUntil: duration ? now() + duration : 0, pending: null });
      }
      return true;
    },
  };
};

const getBrowserGuard = (scope: string) => {
  let guard = browserGuards.get(scope);
  if (!guard) {
    if (typeof window === 'undefined' || !window.localStorage) throw new Error('Local authentication guard is unavailable');
    guard = createLocalAuthGuard(window.localStorage, () => Date.now(), () => globalThis.crypto.randomUUID(), scope);
    browserGuards.set(scope, guard);
  }
  return guard;
};

/** Persist a credential attempt in Electron's main process when packaged. */
export const runLocalAuthAttempt = async (
  scope: string,
  verify: () => Promise<boolean> | boolean,
): Promise<LocalAuthAttemptResult> => {
  let attemptId = '';
  let finish: (success: boolean) => Promise<boolean>;
  try {
    const bridge = (window as Window & { nexfixDesktop?: DesktopAuthBridge }).nexfixDesktop;
    if (bridge?.isDesktop) {
      if (!bridge.beginLocalAuthAttempt || !bridge.completeLocalAuthAttempt) {
        return { allowed: false, success: false, retryAfterMs: MAX_LOCK_MS };
      }
      const begun = await bridge.beginLocalAuthAttempt(scope);
      if (!begun?.ok || !begun.attemptId) {
        return { allowed: false, success: false, retryAfterMs: Math.max(1000, begun?.retryAfterMs || 30_000) };
      }
      attemptId = begun.attemptId;
      finish = async success => (await bridge.completeLocalAuthAttempt!({ scope, attemptId, success }))?.ok === true;
    } else {
      const guard = getBrowserGuard(scope);
      const begun = guard.begin();
      if (!begun.ok) return { allowed: false, success: false, retryAfterMs: begun.retryAfterMs };
      attemptId = begun.attemptId;
      finish = async success => guard.complete(attemptId, success);
    }
  } catch {
    return { allowed: false, success: false, retryAfterMs: MAX_LOCK_MS };
  }

  let verified = false;
  try { verified = await verify(); } catch { verified = false; }
  let persisted = false;
  try { persisted = await finish(verified); } catch { persisted = false; }
  return { allowed: persisted, success: persisted && verified, retryAfterMs: persisted ? 0 : MAX_LOCK_MS };
};
