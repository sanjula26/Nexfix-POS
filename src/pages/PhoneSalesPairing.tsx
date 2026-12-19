import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { CheckCircle2, Clock3, Loader2, Smartphone, XCircle } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { saveOwnerPhoneSession } from '../lib/ownerPhoneSession';

type PairState = 'starting' | 'claimed' | 'expired' | 'error' | 'paired';

export default function PhoneSalesPairing() {
  const location = useLocation();
  const navigate = useNavigate();
  const [code, setCode] = useState('');
  const [timeZone, setTimeZone] = useState('Asia/Colombo');
  const [verificationCode, setVerificationCode] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [state, setState] = useState<PairState>('starting');
  const [message, setMessage] = useState('Connecting this phone to the shop…');
  const exchanging = useRef(false);

  useEffect(() => {
    let cancelled = false;
    const start = async () => {
      const client = supabase;
      const query = new URLSearchParams(location.search);
      const queryCode = query.get('code')?.trim() || '';
      const queryTimeZone = query.get('tz')?.trim() || '';
      let pairingCode = queryCode;
      let pairingTimeZone = queryTimeZone;
      let pairingExpiry = '';
      if (!pairingTimeZone) { try { pairingTimeZone = sessionStorage.getItem('nexfix_phone_pair_timezone_v1') || ''; } catch { /* storage unavailable */ } }
      try { new Intl.DateTimeFormat('en-US', { timeZone: pairingTimeZone || 'Asia/Colombo' }).format(); } catch { pairingTimeZone = 'Asia/Colombo'; }
      if (!pairingTimeZone) pairingTimeZone = 'Asia/Colombo';
      if (!pairingCode) {
        try {
          pairingCode = sessionStorage.getItem('nexfix_phone_pair_pending_v1') || '';
          pairingExpiry = sessionStorage.getItem('nexfix_phone_pair_expires_v1') || '';
        } catch { /* storage unavailable */ }
      }
      if (pairingCode.length !== 43 || !client) {
        if (!cancelled) {
          setState('error');
          setMessage('This QR request is invalid. Please generate a new QR from the shop POS.');
        }
        return;
      }
      setCode(pairingCode);
      setTimeZone(pairingTimeZone);
      try { sessionStorage.setItem('nexfix_phone_pair_timezone_v1', pairingTimeZone); } catch { /* in-memory flow remains available */ }
      if (queryCode) {
        const ua = navigator.userAgent || '';
        const phoneLabel = /iPhone|iPad/i.test(ua) ? 'iPhone / iPad' : /Android/i.test(ua) ? 'Android phone' : 'Owner phone';
        const { data, error } = await client.functions.invoke('phone-sales-pairing', {
          body: { code: pairingCode, phoneLabel },
          headers: { 'x-nexfix-action': 'pair-claim' },
        });
        if (error || !data?.ok) {
          if (!cancelled) {
            setState('error');
            setMessage(data?.error || error?.message || 'This QR request could not be used.');
          }
          return;
        }
        pairingExpiry = String(data.expiresAt || '');
        setExpiresAt(pairingExpiry);
        setVerificationCode(String(data.verificationCode || ''));
        let pendingStateSaved = false;
        try {
          sessionStorage.setItem('nexfix_phone_pair_pending_v1', pairingCode);
          sessionStorage.setItem('nexfix_phone_pair_expires_v1', pairingExpiry);
          sessionStorage.setItem('nexfix_phone_pair_verification_v1', String(data.verificationCode || ''));
          pendingStateSaved = true;
        } catch { /* keep the short-lived code in the current URL and in-memory state */ }
        if (pendingStateSaved) navigate('/phone-pair', { replace: true });
      }
      if (!queryCode) {
        try {
          const savedCode = sessionStorage.getItem('nexfix_phone_pair_verification_v1') || '';
          if (savedCode) setVerificationCode(savedCode);
          if (pairingExpiry) setExpiresAt(pairingExpiry);
        } catch { /* storage unavailable */ }
      }
      if (!cancelled) {
        setState('claimed');
        setMessage('Phone request received. Please approve it on the shop POS.');
      }
    };
    void start();
    return () => { cancelled = true; };
  }, [location.search, navigate]);

  useEffect(() => {
    const client = supabase;
    if (!code || state !== 'claimed' || !client) return;
    let cancelled = false;
    const poll = async () => {
      const { data, error } = await client.functions.invoke('phone-sales-pairing', {
        body: { code },
        headers: { 'x-nexfix-action': 'pair-status' },
      });
      if (cancelled) return;
      if (expiresAt && Date.now() >= new Date(expiresAt).getTime()) {
        setState('expired');
        setMessage('This QR request has expired. Generate a new QR on the POS.');
        try { sessionStorage.removeItem('nexfix_phone_pair_pending_v1'); sessionStorage.removeItem('nexfix_phone_pair_expires_v1'); sessionStorage.removeItem('nexfix_phone_pair_timezone_v1'); sessionStorage.removeItem('nexfix_phone_pair_verification_v1'); } catch { /* ignore */ }
        return;
      }
      if (error || !data?.ok) return;
      if (data.state === 'expired' || data.state === 'revoked') {
        setState('expired');
        setMessage('This QR request has expired or was cancelled. Generate a new QR on the POS.');
        try { sessionStorage.removeItem('nexfix_phone_pair_pending_v1'); sessionStorage.removeItem('nexfix_phone_pair_expires_v1'); } catch { /* ignore */ }
        return;
      }
      if (data.state !== 'approved' || exchanging.current) return;
      exchanging.current = true;
      setMessage('Approved. Securing this phone session…');
      const { data: exchange, error: exchangeError } = await client.functions.invoke('phone-sales-pairing', {
        body: { code },
        headers: { 'x-nexfix-action': 'pair-exchange' },
      });
      if (cancelled) return;
      if (exchangeError || !exchange?.ok || !saveOwnerPhoneSession(String(exchange.sessionToken || ''), String(exchange.expiresAt || ''))) {
        exchanging.current = false;
        setState('error');
        setMessage(exchange?.error || exchangeError?.message || 'Could not save this phone session. Please scan a new QR.');
        return;
      }
      try { sessionStorage.removeItem('nexfix_phone_pair_pending_v1'); sessionStorage.removeItem('nexfix_phone_pair_expires_v1'); sessionStorage.removeItem('nexfix_phone_pair_timezone_v1'); sessionStorage.removeItem('nexfix_phone_pair_verification_v1'); } catch { /* ignore */ }
      setState('paired');
      setMessage('Phone connected. Opening your read-only sales view…');
      navigate(`/today?tz=${encodeURIComponent(timeZone)}`, { replace: true });
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 5000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [code, state, navigate, timeZone, expiresAt]);

  const success = state === 'paired';
  const failed = state === 'error' || state === 'expired';
  return (
    <main className="min-h-screen grid place-items-center bg-slate-950 px-5 py-10 text-white">
      <section className="w-full max-w-md rounded-3xl border border-white/10 bg-white/[0.06] p-6 text-center shadow-2xl">
        <div className="mx-auto mb-4 grid h-14 w-14 place-items-center rounded-2xl bg-indigo-400/15 text-indigo-200">
          {success ? <CheckCircle2 size={28} /> : failed ? <XCircle size={28} /> : <Smartphone size={28} />}
        </div>
        <h1 className="text-xl font-black">Nexfix Owner Phone</h1>
        <p className="mt-2 text-sm leading-6 text-slate-300">{message}</p>
        {!failed && !success && (
          <div className="mt-6 flex flex-col items-center gap-3 text-xs font-semibold text-indigo-200">
            {verificationCode && <div className="rounded-2xl border border-indigo-300/30 bg-indigo-400/10 px-6 py-3"><div className="text-[10px] uppercase tracking-[0.2em] text-indigo-200/80">Compare with POS code</div><div className="mt-1 font-mono text-3xl font-black tracking-[0.3em] text-white">{verificationCode}</div></div>}
            <div className="flex items-center justify-center gap-2">
            <Loader2 size={16} className="animate-spin" />
            Waiting for POS approval
            </div>
          </div>
        )}
        <p className="mt-6 flex items-center justify-center gap-1.5 text-[11px] text-slate-400"><Clock3 size={13} /> QR requests expire after five minutes.</p>
      </section>
    </main>
  );
}
