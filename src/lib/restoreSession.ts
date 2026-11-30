const SESSION_KEY = 'nexfix_session_v1';

/**
 * A full local restore replaces the device's user list and Admin PIN.
 * Revoke the destination device's previous local session after the new state
 * is durably committed so an overlapping user ID cannot keep the old session.
 */
export function clearLocalSessionAfterCredentialRestore(): void {
  try {
    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem('nexfix_session_started_v1');
  } catch { /* storage may be unavailable in tests or restricted contexts */ }
  try {
    sessionStorage.removeItem(SESSION_KEY);
    sessionStorage.removeItem('nexfix_prev_user');
  } catch { /* storage may be unavailable in tests or restricted contexts */ }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('nexfix:local-session-revoked'));
  }
}
