/** Minimum interval between last_used_at telemetry writes for a valid Phone Sales token. */
export const PHONE_SALES_TOKEN_ACTIVITY_INTERVAL_MS = 15 * 60 * 1000;

/**
 * last_used_at is informational telemetry only. Missing or invalid timestamps
 * are refreshed once; recent timestamps avoid a write on every page request.
 */
export function shouldRefreshPhoneSalesTokenActivity(
  lastUsedAt: string | null | undefined,
  now = Date.now(),
): boolean {
  if (!lastUsedAt) return true;
  const previous = Date.parse(lastUsedAt);
  if (!Number.isFinite(previous)) return true;
  return now - previous >= PHONE_SALES_TOKEN_ACTIVITY_INTERVAL_MS;
}
