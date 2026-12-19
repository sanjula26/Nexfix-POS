import { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, Clock3, Copy, Loader2, QrCode, RefreshCw, ShieldCheck, Smartphone, XCircle } from 'lucide-react';
import { supabase, supabaseConfigured } from '../lib/supabase';
import { copyText } from '../lib/publicApp';

type PhonePairing = {
  id: string;
  state: string;
  label: string;
  verificationCode: string;
  createdAt: string;
  expiresAt: string;
  approvedAt: string | null;
  sessionExpiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
};
type QrRequest = { pairingId: string; expiresAt: string; pairUrl: string; qrDataUrl: string; verificationCode: string };

export default function OwnerPhonePairingPanel({
  shopId,
  hasAdminPin,
  confirmSensitiveAdmin,
}: {
  shopId: string;
  hasAdminPin: boolean;
  confirmSensitiveAdmin: (reason: string) => Promise<boolean>;
}) {
  const [qr, setQr] = useState<QrRequest | null>(null);
  const [phones, setPhones] = useState<PhonePairing[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  const refreshPhones = useCallback(async () => {
    if (!supabase || !supabaseConfigured || !shopId) return;
    const { data, error } = await supabase.functions.invoke('phone-sales-pairing', {
      body: { shopId },
      headers: { 'x-nexfix-action': 'pair-list' },
    });
    if (!error && data?.ok && Array.isArray(data.phones)) {
      setPhones(data.phones as PhonePairing[]);
    }
  }, [shopId]);

  useEffect(() => {
    void refreshPhones();
    if (!qr) return;
    const stopAt = new Date(qr.expiresAt).getTime() + 60_000;
    const timer = window.setInterval(() => {
      if (Date.now() >= stopAt) {
        window.clearInterval(timer);
        return;
      }
      void refreshPhones();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [refreshPhones, refreshKey, qr]);

  const generateQr = async () => {
    if (busy || !supabase || !supabaseConfigured || !shopId || !hasAdminPin) return;
    if (!(await confirmSensitiveAdmin('owner phone pairing QR generation'))) {
      setMessage('QR generation cancelled. Admin PIN was not confirmed.');
      return;
    }
    setBusy(true);
    setMessage('Generating a new five-minute QR request…');
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Colombo';
      const { data, error } = await supabase.functions.invoke('phone-sales-pairing', {
        body: { shopId, timeZone },
        headers: { 'x-nexfix-action': 'pair-create' },
      });
      if (error || !data?.ok || typeof data.qrDataUrl !== 'string' || typeof data.pairUrl !== 'string' || typeof data.verificationCode !== 'string') {
        throw new Error(data?.error || error?.message || 'Could not generate the QR request.');
      }
      setQr({
        pairingId: String(data.pairingId),
        expiresAt: String(data.expiresAt),
        pairUrl: String(data.pairUrl),
        qrDataUrl: String(data.qrDataUrl),
        verificationCode: String(data.verificationCode),
      });
      setMessage('New QR created. Any previous pending QR request for this shop is now invalid.');
      setRefreshKey(value => value + 1);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not generate the QR request.');
    } finally {
      setBusy(false);
    }
  };

  const approvePhone = async (phone: PhonePairing) => {
    if (busy || !supabase || !hasAdminPin) return;
    if (!(await confirmSensitiveAdmin('owner phone pairing approval'))) {
      setMessage('Phone approval cancelled. Admin PIN was not confirmed.');
      return;
    }
    setBusy(true);
    try {
      const { data, error } = await supabase.functions.invoke('phone-sales-pairing', {
        body: { pairingId: phone.id },
        headers: { 'x-nexfix-action': 'pair-approve' },
      });
      if (error || !data?.ok) throw new Error(data?.error || error?.message || 'Could not approve this phone.');
      setMessage(`${phone.label} approved. The phone will connect automatically.`);
      setRefreshKey(value => value + 1);
      await refreshPhones();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not approve this phone.');
    } finally {
      setBusy(false);
    }
  };

  const revokePhone = async (phone: PhonePairing) => {
    if (busy || !supabase) return;
    if (!(await confirmSensitiveAdmin('owner phone pairing revocation'))) {
      setMessage('Phone revocation cancelled. Admin PIN was not confirmed.');
      return;
    }
    setBusy(true);
    try {
      const { data, error } = await supabase.functions.invoke('phone-sales-pairing', {
        body: { pairingId: phone.id },
        headers: { 'x-nexfix-action': 'pair-revoke' },
      });
      if (error || !data?.ok) throw new Error(data?.error || error?.message || 'Could not revoke this phone.');
      setMessage(`${phone.label} disconnected. Its phone session can no longer read sales.`);
      setRefreshKey(value => value + 1);
      await refreshPhones();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not revoke this phone.');
    } finally {
      setBusy(false);
    }
  };

  const copyPairUrl = async () => {
    if (!qr?.pairUrl) return;
    const copied = await copyText(qr.pairUrl);
    setMessage(copied ? 'Temporary pairing link copied. It still requires approval on the shop POS.' : 'Copy failed. Please scan the QR code instead.');
  };

  const visiblePhones = phones.filter(phone => phone.state !== 'revoked');
  const pendingPhones = visiblePhones.filter(phone => phone.state === 'claimed' && new Date(phone.expiresAt).getTime() > Date.now());
  const activePhones = visiblePhones.filter(phone => phone.state === 'paired' && (!phone.sessionExpiresAt || new Date(phone.sessionExpiresAt).getTime() > Date.now()));
  const waitingPhones = visiblePhones.filter(phone => (phone.state === 'pending' || phone.state === 'approved') && new Date(phone.expiresAt).getTime() > Date.now());

  return (
    <section className="mb-5 rounded-2xl border border-violet-500/20 bg-violet-500/[0.06] p-4">
      <div className="flex items-center gap-2 text-sm font-black text-ink">
        <span className="grid h-8 w-8 place-items-center rounded-lg bg-violet-500/10 text-violet-500"><QrCode size={16} /></span>
        Owner Phone — QR Pairing
      </div>
      <p className="mt-2 text-xs leading-relaxed text-sub">
        Phone එකෙන් QR scan කළාට Sales පෙන්වන්නේ නැහැ. මේ POS එකේ Admin PIN එකෙන් approve කළාට පසුව පමණක් read-only access ලැබෙනවා.
      </p>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => void generateQr()} disabled={busy || !shopId || !supabaseConfigured || !hasAdminPin} className="btn btn-primary min-h-11">
          {busy ? <Loader2 size={15} className="animate-spin" /> : <QrCode size={15} />}
          Generate New QR
        </button>
        <button type="button" onClick={() => setRefreshKey(value => value + 1)} disabled={busy} className="btn btn-soft min-h-11">
          <RefreshCw size={15} /> Refresh phones
        </button>
      </div>
      {!shopId && <p className="mt-2 text-xs font-semibold text-amber-600">Cloud shop is not connected on this POS yet.</p>}
      {!hasAdminPin && <p className="mt-2 text-xs font-semibold text-amber-600">Set an Admin PIN in the Security settings before pairing or revoking owner phones.</p>}
      {qr && (
        <div className="mt-4 flex flex-col items-center gap-3 rounded-2xl border border-line bg-base p-4 sm:flex-row sm:items-start">
          <img src={qr.qrDataUrl} alt="Temporary owner phone pairing QR code" width={220} height={220} className="h-[220px] w-[220px] rounded-xl bg-white p-2" />
          <div className="min-w-0 flex-1 text-center sm:text-left">
            <div className="flex items-center justify-center gap-2 text-sm font-bold text-ink sm:justify-start"><Clock3 size={15} /> QR expires</div>
            <div className="mt-3 text-xs font-bold text-sub">Compare this code with the phone screen</div>
            <div className="mt-1 font-mono text-2xl font-black tracking-[0.25em] text-violet-600">{qr.verificationCode}</div>
            <p className="mt-1 text-xs text-sub">{new Date(qr.expiresAt).toLocaleString()}</p>
            <p className="mt-3 text-xs leading-relaxed text-sub">Phone එකෙන් camera එක open කරලා මේ QR එක scan කරන්න. Expire වුණොත් නැවත Generate New QR ඔබන්න. අලුත් QR එකක් හදන විට පරණ pending QR එක අවලංගු වෙනවා.</p>
            <button type="button" onClick={() => void copyPairUrl()} className="btn btn-soft mt-3 min-h-10"><Copy size={14} /> Copy temporary link</button>
          </div>
        </div>
      )}
      {message && <p role="status" className={`mt-3 text-xs font-semibold ${/cancelled|failed|could not|not connected|error/i.test(message) ? 'text-rose-500' : 'text-emerald-600'}`}>{message}</p>}
      {pendingPhones.length > 0 && (
        <div className="mt-4 rounded-xl border border-amber-500/25 bg-amber-500/[0.06] p-3">
          <div className="mb-2 flex items-center gap-2 text-xs font-black text-ink"><Smartphone size={15} /> Waiting for owner approval</div>
          {pendingPhones.map(phone => (
            <div key={phone.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-line py-3 first:border-0">
              <div><div className="text-sm font-bold text-ink">{phone.label}</div><div className="text-[11px] text-sub">Scanned {new Date(phone.createdAt).toLocaleString()}</div><div className="mt-1 text-xs font-bold text-violet-600">Check code: <span className="font-mono text-sm tracking-widest">{phone.verificationCode}</span></div></div>
              <div className="flex gap-2">
                <button type="button" disabled={busy} onClick={() => void approvePhone(phone)} className="btn btn-primary min-h-10"><ShieldCheck size={14} /> Approve</button>
                <button type="button" disabled={busy} onClick={() => void revokePhone(phone)} className="btn btn-danger-soft min-h-10"><XCircle size={14} /> Reject</button>
              </div>
            </div>
          ))}
        </div>
      )}
      {waitingPhones.filter(phone => phone.state !== 'pending' || new Date(phone.expiresAt).getTime() > Date.now()).map(phone => (
        <div key={phone.id} className="mt-2 text-[11px] text-sub">{phone.state === 'approved' ? 'Approved — phone is completing connection…' : 'QR request is waiting to be scanned.'}</div>
      ))}
      <div className="mt-4">
        <div className="mb-2 flex items-center gap-2 text-xs font-black text-ink"><CheckCircle2 size={15} /> Paired phones ({activePhones.length})</div>
        {activePhones.length === 0 ? <p className="text-xs text-sub">No phones are paired yet.</p> : activePhones.map(phone => (
          <div key={phone.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-line py-3">
            <div className="min-w-0"><div className="text-sm font-bold text-ink">{phone.label}</div><div className="text-[11px] text-sub">Expires {phone.sessionExpiresAt ? new Date(phone.sessionExpiresAt).toLocaleString() : '—'}{phone.lastUsedAt ? ` · Last used ${new Date(phone.lastUsedAt).toLocaleString()}` : ''}</div></div>
            <button type="button" disabled={busy} onClick={() => void revokePhone(phone)} className="btn btn-danger-soft min-h-10"><XCircle size={14} /> Revoke</button>
          </div>
        ))}
      </div>
      <p className="mt-3 text-[11px] leading-relaxed text-sub">Phone session එක දින 30කින් expire වෙනවා. Lost phone එකක් නම් මෙතැනින් Revoke කරන්න. QR/link එක පමණක් තිබීමෙන් Sales access ලැබෙන්නේ නැහැ.</p>
    </section>
  );
}
