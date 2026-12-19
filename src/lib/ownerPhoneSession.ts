const OWNER_PHONE_SESSION_KEY = 'nexfix_owner_phone_session_v1';

type OwnerPhoneSession = { token?: string; expiresAt?: string };

export function getOwnerPhoneSessionToken(): string {
  try {
    const raw = localStorage.getItem(OWNER_PHONE_SESSION_KEY);
    if (!raw) return '';
    const saved = JSON.parse(raw) as OwnerPhoneSession;
    const expiresAt = saved.expiresAt ? new Date(saved.expiresAt).getTime() : 0;
    if (!saved.token || saved.token.length !== 43 || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      localStorage.removeItem(OWNER_PHONE_SESSION_KEY);
      return '';
    }
    return saved.token;
  } catch {
    return '';
  }
}

export function saveOwnerPhoneSession(token: string, expiresAt: string): boolean {
  if (token.length !== 43 || !Number.isFinite(new Date(expiresAt).getTime())) return false;
  try {
    localStorage.setItem(OWNER_PHONE_SESSION_KEY, JSON.stringify({ token, expiresAt }));
    return true;
  } catch {
    return false;
  }
}

export function clearOwnerPhoneSession(): void {
  try { localStorage.removeItem(OWNER_PHONE_SESSION_KEY); } catch { /* storage may be unavailable */ }
}
