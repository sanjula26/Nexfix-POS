import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { ArrowLeft, LogOut, ReceiptText, WalletCards, Banknote, CreditCard, Smartphone, ChevronDown, ChevronUp, RefreshCw, Search, Download } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { usePOS } from '../lib/store';
import { fmtRs, fmtDateTime, dkey, salePaymentLabel, downloadFile } from '../lib/utils';
import { downloadStateSnapshot, getCloudShopId, setCloudShopId } from '../lib/cloudSync';
import { supabase, supabaseConfigured } from '../lib/supabase';
import type { POSState, Sale } from '../lib/types';
import { getMachineIdentity } from '../lib/machine';
import { filterPhoneSales, type PhoneSalesPaymentFilter, type PhoneSalesStatusFilter } from '../lib/phoneSalesFilters';
import { buildPhoneSalesCsv } from '../lib/phoneSalesExport';
import { getOwnerPhoneSessionToken, clearOwnerPhoneSession } from '../lib/ownerPhoneSession';

function dateKeyInTimeZone(date: Date, timeZone: string): string {
  if (!timeZone) return dkey(date);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const year = parts.find(p => p.type === 'year')?.value || '';
    const month = parts.find(p => p.type === 'month')?.value || '';
    const day = parts.find(p => p.type === 'day')?.value || '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(`${year}-${month}-${day}`)) return `${year}-${month}-${day}`;
  } catch {
    // Fall back to the phone's local timezone when the shared timezone is invalid.
  }
  return dkey(date);
}

function shiftDateKey(value: string, days: number): string {
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return value;
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

type CloudSalesLoaderArgs = {
  shopId: string;
  requestedShopId: string;
  requestedMachineId: string;
  setRemoteError: Dispatch<SetStateAction<string>>;
  setRemoteLoading: Dispatch<SetStateAction<boolean>>;
  setActiveShopId: Dispatch<SetStateAction<string>>;
  setRemoteState: Dispatch<SetStateAction<POSState | null>>;
};

async function loadCloudSalesData({
  shopId,
  requestedShopId,
  requestedMachineId,
  setRemoteError,
  setRemoteLoading,
  setActiveShopId,
  setRemoteState,
}: CloudSalesLoaderArgs): Promise<void> {
    if (!supabaseConfigured || !supabase) {
      setRemoteError('Cloud connection is not configured.');
      return;
    }

    setRemoteLoading(true);
    setRemoteError('');

    try {
      // Refresh must re-resolve the link's shop instead of relying only on the
      // previous localStorage value. This makes the Refresh button reliable on
      // a newly opened/reloaded machine link as well as after the shop ID changes.
      let resolvedShopId = shopId || requestedShopId;

      if (!resolvedShopId && requestedMachineId) {
        const { data: device, error: deviceError } = await supabase
          .from('pos_devices')
          .select('shop_id')
          .eq('device_id', requestedMachineId)
          .maybeSingle();

        if (deviceError || !device?.shop_id) {
          throw new Error('This machine link is not registered to an accessible shop.');
        }

        resolvedShopId = String(device.shop_id);
        if (!(await waitForCloudSession(supabase))) throw new Error('Cloud login is still starting. Please wait a moment and refresh.');
        const { data: authData } = await supabase.auth.getUser();
        const uid = authData.user?.id;
        if (!uid) throw new Error('Login session was not found.');

        const { data: membership, error: membershipError } = await supabase
          .from('shop_memberships')
          .select('shop_id')
          .eq('user_id', uid)
          .eq('shop_id', resolvedShopId)
          .eq('active', true)
          .maybeSingle();

        if (membershipError || !membership) {
          throw new Error('You do not have access to this shop.');
        }
      }

      if (!resolvedShopId) throw new Error('Shop ID could not be resolved.');

      if (!(await waitForCloudSession(supabase))) throw new Error('Cloud login is still starting. Please wait a moment and refresh.');

      if (resolvedShopId !== getCloudShopId()) setCloudShopId(resolvedShopId);
      setActiveShopId(resolvedShopId);

      const snapshot = await downloadStateSnapshot();
      if (!snapshot) {
        setRemoteState(null);
        setRemoteError('Cloud sales snapshot was not found. Check that the POS PC is online and synced.');
      } else {
        setRemoteState(snapshot.state);
      }
    } catch (error) {
      setRemoteState(null);
      setRemoteError(error instanceof Error ? error.message : 'Unable to load cloud sales data.');
    } finally {
      setRemoteLoading(false);
    }

}

type PhoneSalesTrendDay = { date: string; bills: number; completedBills: number; revenue: number };

async function fetchTokenSalesTrend(token: string, endDate: string): Promise<PhoneSalesTrendDay[]> {
  const params = new URLSearchParams({ date: endDate, trend: '7' });
  const response = await fetch(`https://ocmzgamnehwbkuwkjdrr.supabase.co/functions/v1/phone-sales?${params.toString()}`, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
  });
  const data = await response.json().catch(() => null);
  if (response.status === 401) { clearOwnerPhoneSession(); window.location.hash = '#/today?phoneSessionExpired=1'; }
  if (!response.ok || !data?.ok || !Array.isArray(data.trend)) {
    throw new Error(data?.error || 'Unable to load the seven-day sales trend.');
  }
  if (data.trendEndDate !== endDate || data.trend.length !== 7) {
    throw new Error('The server returned a different sales period. Please refresh the selected date.');
  }
  return data.trend as PhoneSalesTrendDay[];
}

type PhoneSalesCursor = { date: string; id: string };

async function loadTokenSalesData(
  token: string,
  date: string,
  timeZone: string,
  setSales: Dispatch<SetStateAction<Sale[] | null>>,
  setError: Dispatch<SetStateAction<string>>,
  setLoading: Dispatch<SetStateAction<boolean>>,
  cursor: PhoneSalesCursor | null = null,
  append = false,
  setCursor?: Dispatch<SetStateAction<PhoneSalesCursor | null>>,
  setHasMore?: Dispatch<SetStateAction<boolean>>,
): Promise<void> {
  if (!token) return;
  setLoading(true);
  setError('');
  try {
    const params = new URLSearchParams({ date, tz: timeZone, limit: '200' });
    if (cursor) {
      params.set('cursorDate', cursor.date);
      params.set('cursorId', cursor.id);
    }
    const response = await fetch(`https://ocmzgamnehwbkuwkjdrr.supabase.co/functions/v1/phone-sales?${params.toString()}`, { headers: { Accept: 'application/json', Authorization: `Bearer ${token}` } });
    const data = await response.json().catch(() => null);
    if (response.status === 401) { clearOwnerPhoneSession(); window.location.hash = '#/today'; }
    if (!response.ok || !data?.ok) throw new Error(data?.error || 'This owner phone session is not authorized.');
    const incoming = Array.isArray(data.sales) ? data.sales as Sale[] : [];
    setSales(current => {
      if (!append) return incoming;
      const merged = new Map((current || []).map(sale => [sale.id, sale]));
      for (const sale of incoming) merged.set(sale.id, sale);
      return Array.from(merged.values()).sort((a, b) => +new Date(b.date) - +new Date(a.date));
    });
    setCursor?.(data.nextCursor && typeof data.nextCursor.date === 'string' && typeof data.nextCursor.id === 'string'
      ? { date: data.nextCursor.date, id: data.nextCursor.id }
      : null);
    setHasMore?.(data.hasMore === true);
  } catch (error) {
    if (!append) setSales(null);
    setError(error instanceof Error ? error.message : 'Unable to load authorized phone sales.');
  } finally {
    setLoading(false);
  }
}

async function waitForCloudSession(client: NonNullable<typeof supabase>): Promise<boolean> {
  for (let attempt = 0; attempt < 24; attempt += 1) {
    const { data } = await client.auth.getSession();
    if (data.session) return true;
    await new Promise(resolve => window.setTimeout(resolve, 250));
  }
  return false;
}

export default function MobileTodaySales() {
  const { state, signOut, verifyAdminPin } = usePOS();
  const navigate = useNavigate();
  const location = useLocation();
  const query = new URLSearchParams(location.search);
  const requestedToken = getOwnerPhoneSessionToken();
  const requestedShopId = query.get('shop')?.trim() || '';
  const requestedMachineId = query.get('machine')?.trim() || '';
  const requestedTimeZone = query.get('tz')?.trim() || '';
  const [activeShopId, setActiveShopId] = useState(getCloudShopId());
  const [tokenSales, setTokenSales] = useState<Sale[] | null>(requestedToken ? [] : null);
  const [tokenCursor, setTokenCursor] = useState<PhoneSalesCursor | null>(null);
  const [tokenHasMore, setTokenHasMore] = useState(false);
  const [tokenLoadingMore, setTokenLoadingMore] = useState(false);
  const [tokenTrend, setTokenTrend] = useState<PhoneSalesTrendDay[] | null>(null);
  const [trendLoading, setTrendLoading] = useState(false);
  const [trendError, setTrendError] = useState('');
  const [trendRefreshKey, setTrendRefreshKey] = useState(0);
  const [shopReady, setShopReady] = useState(requestedToken ? true : (!requestedMachineId && (!requestedShopId || requestedShopId === getCloudShopId())));
  const [shopError, setShopError] = useState('');
  const [remoteState, setRemoteState] = useState<POSState | null>(null);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [remoteError, setRemoteError] = useState('');
  const [pin, setPin] = useState('');
  const [pinError, setPinError] = useState('');
  const [pinVerified, setPinVerified] = useState(!!requestedToken);
  const [openId, setOpenId] = useState<string | null>(null);
  const today = dateKeyInTimeZone(new Date(), requestedTimeZone);
  const requestedDate = query.get('date')?.trim() || '';
  const validRequestedDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) && requestedDate <= today ? requestedDate : today;
  const initialView: 'today' | 'past' = query.get('view') === 'past' || validRequestedDate !== today ? 'past' : 'today';
  const [viewMode, setViewMode] = useState<'today' | 'past'>(initialView);
  const [selectedDate, setSelectedDate] = useState(validRequestedDate);
  const [salesSearch, setSalesSearch] = useState('');
  const [paymentFilter, setPaymentFilter] = useState<PhoneSalesPaymentFilter>('all');
  const [statusFilter, setStatusFilter] = useState<PhoneSalesStatusFilter>('all');

  const previousDate = () => {
    return shiftDateKey(today, -1);
  };

  const selectToday = () => {
    setViewMode('today');
    setSelectedDate(today);
  };

  const selectPast = () => {
    setViewMode('past');
    setSelectedDate(current => current === today ? previousDate() : current);
  };

  useEffect(() => {
    let cancelled = false;
    const alignShop = async () => {
      if (requestedToken) { if (!cancelled) setShopReady(true); return; }
      if (requestedMachineId && !requestedShopId) return;
      if (!requestedShopId || requestedShopId === getCloudShopId()) {
        if (!cancelled) setShopReady(true);
        return;
      }
      if (!supabaseConfigured || !supabase) {
        if (!cancelled) { setShopError('Cloud connection is required to resolve this machine link.'); setShopReady(false); }
        return;
      }
      const client = supabase;
      if (!client) {
        if (!cancelled) { setShopError('Cloud connection is required to resolve this shop.'); setShopReady(false); }
        return;
      }
      if (!(await waitForCloudSession(client))) {
        if (!cancelled) { setShopError('Cloud login is still starting. Please wait a moment and refresh.'); setShopReady(false); }
        return;
      }
      const { data: authData } = await client.auth.getUser();
      const uid = authData.user?.id;
      if (!uid) {
        if (!cancelled) { setShopError('Login session was not found.'); setShopReady(false); }
        return;
      }
      const { data: membership, error } = await client
        .from('shop_memberships')
        .select('shop_id')
        .eq('user_id', uid)
        .eq('shop_id', requestedShopId)
        .eq('active', true)
        .maybeSingle();
      if (error || !membership) {
        if (!cancelled) { setShopError('You do not have access to this shop.'); setShopReady(false); }
        return;
      }
      setCloudShopId(requestedShopId);
      setActiveShopId(requestedShopId);
      setShopReady(true);
    };
    void alignShop();
    return () => { cancelled = true; };
  }, [requestedToken, requestedShopId, requestedMachineId]);

  useEffect(() => {
    if (requestedToken || requestedShopId || !requestedMachineId || !supabaseConfigured || !supabase) return;
    let cancelled = false;
    const client = supabase;
    if (!client) return;
    const resolveMachineShop = async () => {
      const { data, error } = await client
        .from('pos_devices')
        .select('shop_id')
        .eq('device_id', requestedMachineId)
        .maybeSingle();
      if (cancelled) return;
      if (error || !data?.shop_id) {
        setShopError('This machine link is not registered to an accessible shop.');
        setShopReady(false);
        return;
      }
      // A machine id is not an authorization grant. Verify the logged-in user
      // is an active member of the shop before accepting the machine link.
      const resolvedShopId = String(data.shop_id);
      if (!(await waitForCloudSession(client))) {
        setShopError('Cloud login is still starting. Please wait a moment and refresh.');
        setShopReady(false);
        return;
      }
      const { data: authData } = await client.auth.getUser();
      const uid = authData.user?.id;
      if (!uid) {
        setShopError('Login session was not found.');
        setShopReady(false);
        return;
      }
      const { data: membership, error: membershipError } = await client
        .from('shop_memberships')
        .select('shop_id')
        .eq('user_id', uid)
        .eq('shop_id', resolvedShopId)
        .eq('active', true)
        .maybeSingle();
      if (membershipError || !membership) {
        setShopError('You do not have access to this shop.');
        setShopReady(false);
        return;
      }
      setCloudShopId(resolvedShopId);
      setActiveShopId(resolvedShopId);
      setShopReady(true);
    };
    void resolveMachineShop();
    return () => { cancelled = true; };
  }, [requestedToken, requestedShopId, requestedMachineId]);

  const shopId = activeShopId;
  const machine = getMachineIdentity();
  const machineId = requestedMachineId || machine.id;
  useEffect(() => {
    if (!requestedToken) {
      setTokenTrend(null);
      setTrendError('');
      return;
    }
    let cancelled = false;
    setTokenTrend(null);
    setTrendLoading(true);
    setTrendError('');
    void fetchTokenSalesTrend(requestedToken, selectedDate)
      .then(trend => { if (!cancelled) setTokenTrend(trend); })
      .catch(error => {
        if (!cancelled) {
          setTokenTrend(null);
          setTrendError(error instanceof Error ? error.message : 'Unable to load the seven-day sales trend.');
        }
      })
      .finally(() => { if (!cancelled) setTrendLoading(false); });
    return () => { cancelled = true; };
  }, [requestedToken, selectedDate, trendRefreshKey]);

  useEffect(() => {
    if (!requestedToken) return;
    setTokenCursor(null);
    setTokenHasMore(false);
    void loadTokenSalesData(
      requestedToken,
      selectedDate,
      requestedTimeZone,
      setTokenSales,
      setRemoteError,
      setRemoteLoading,
      null,
      false,
      setTokenCursor,
      setTokenHasMore,
    );
  }, [requestedToken, selectedDate, requestedTimeZone]);

  const submitPin = () => {
    const value = pin.trim();
    if (!value) { setPinError('Enter the Admin PIN.'); return; }
    if (!verifyAdminPin(value, 'Today sales')) { setPinError('Incorrect Admin PIN.'); return; }
    setPinError('');
    setPinVerified(true);
    setPin('');
  };



  const refreshCloudSales = () => {
    if (requestedToken) {
      setTrendRefreshKey(current => current + 1);
      setTokenCursor(null);
      setTokenHasMore(false);
      void loadTokenSalesData(requestedToken, selectedDate, requestedTimeZone, setTokenSales, setRemoteError, setRemoteLoading, null, false, setTokenCursor, setTokenHasMore);
      return;
    }
    void loadCloudSalesData({
      shopId,
      requestedShopId,
      requestedMachineId,
      setRemoteError,
      setRemoteLoading,
      setActiveShopId,
      setRemoteState,
    });
  };


  const cloudMode = !requestedToken && !!shopId && supabaseConfigured && !!supabase;
  const usingCloud = requestedToken ? tokenSales !== null : cloudMode && !!remoteState;
  const cloudUnavailable = !requestedToken && cloudMode && !remoteState;
  const sales = useMemo(
    () => requestedToken ? (tokenSales || []) : (cloudMode ? (remoteState?.sales || []) : state.sales)
      .filter(s => dateKeyInTimeZone(new Date(s.date), requestedTimeZone) === selectedDate && s.machineId === machineId)
      .sort((a, b) => +new Date(b.date) - +new Date(a.date)),
    [requestedToken, tokenSales, cloudMode, remoteState?.sales, state.sales, selectedDate, machineId, requestedTimeZone],
  );

  const visibleSales = useMemo(
    () => filterPhoneSales(sales, salesSearch, paymentFilter, statusFilter),
    [sales, salesSearch, paymentFilter, statusFilter],
  );
  const hasSalesFilters = salesSearch.trim().length > 0 || paymentFilter !== 'all' || statusFilter !== 'all';
  const exportSalesCsv = () => {
    if (!visibleSales.length) return;
    downloadFile(
      `nexfix-phone-sales-${selectedDate}.csv`,
      buildPhoneSalesCsv(visibleSales),
      'text/csv;charset=utf-8',
    );
  };

  const completed = sales.filter(s => s.status !== 'refunded' && s.status !== 'reversed');
  const revenue = completed.reduce((sum, s) => sum + s.total, 0);
  const tenderTotal = (sale: Sale, method: string) => sale.payments?.length
    ? sale.payments.filter(p => p.method === method).reduce((sum, p) => sum + p.amount, 0)
    : sale.payment === method ? sale.total : 0;
  const cash = completed.reduce((sum, s) => sum + tenderTotal(s, 'cash'), 0);
  const card = completed.reduce((sum, s) => sum + tenderTotal(s, 'card'), 0);

  const paymentIcon = (payment: string) => payment === 'cash' ? <Banknote size={15} /> : payment === 'card' ? <CreditCard size={15} /> : <Smartphone size={15} />;

  if (!shopReady) {
    return (
      <main className="min-h-screen bg-base p-5 text-ink">
        <div className="mx-auto max-w-xl card p-5">
          <h1 className="text-lg font-black">Shop link</h1>
          <p className="mt-2 text-sm text-sub">{shopError || 'Resolving shop…'}</p>
          <button type="button" onClick={() => navigate('/login')} className="mt-4 min-h-11 rounded-xl bg-violet-600 px-4 text-sm font-bold text-white">Login</button>
        </div>
      </main>
    );
  }

  if (!requestedToken && !pinVerified) {
    return (
      <main className="min-h-screen bg-base p-5 text-ink">
        <div className="mx-auto mt-16 max-w-sm card p-6">
          <h1 className="text-xl font-black">Today’s Sales</h1>
          <p className="mt-2 text-sm leading-relaxed text-sub">After login, the Admin PIN is required to view this read-only sales page.</p>
          <label className="mt-5 block text-xs font-bold text-sub">Admin PIN</label>
          <input className="mt-2 min-h-12 w-full rounded-xl border border-line bg-raised text-ink px-4 text-lg tracking-[0.3em] outline-none focus:border-violet-500" type="password" inputMode="numeric" autoComplete="off" value={pin} onChange={e => { setPin(e.target.value); setPinError(''); }} onKeyDown={e => { if (e.key === 'Enter') submitPin(); }} autoFocus />
          {pinError && <p className="mt-2 text-xs font-bold text-rose-600">{pinError}</p>}
          <button type="button" onClick={submitPin} className="mt-4 min-h-12 w-full rounded-xl bg-violet-600 px-4 text-sm font-bold text-white">Unlock today’s sales</button>
          <button type="button" onClick={() => { signOut(); navigate('/login'); }} className="mt-2 min-h-11 w-full rounded-xl border border-line bg-raised px-4 text-sm font-bold text-ink">Logout</button>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-base text-ink">
      <div className="mx-auto w-full max-w-xl px-4 py-4 sm:px-6">
        <header className="sticky top-0 z-10 -mx-4 mb-4 flex items-center justify-between border-b border-line bg-base/95 px-4 py-3 backdrop-blur sm:-mx-6 sm:px-6">
          <button type="button" onClick={() => navigate('/pos')} className="inline-flex min-h-11 items-center gap-2 rounded-xl px-2 text-sm font-bold text-ink">
            <ArrowLeft size={18} /> Back
          </button>
          <div className="text-center">
            <div className="text-sm font-extrabold">{viewMode === 'today' ? 'Today’s sales' : 'Past sales'}</div>
            <div className="text-[11px] text-sub">{selectedDate === today ? 'Today' : new Date(`${selectedDate}T00:00:00`).toLocaleDateString()}</div>
          </div>
          {requestedToken ? <button type="button" onClick={() => { clearOwnerPhoneSession(); navigate('/today?phoneSessionExpired=1', { replace: true }); }} className="inline-flex min-h-11 items-center gap-2 rounded-xl px-2 text-sm font-bold text-ink" aria-label="Disconnect this phone">Disconnect</button> : <button type="button" onClick={() => { signOut(); navigate('/login'); }} className="inline-flex min-h-11 items-center gap-2 rounded-xl px-2 text-sm font-bold text-ink" aria-label="Log out"><LogOut size={17} /> <span className="hidden xs:inline">Logout</span></button>}
        </header>



        <section className="mb-4 rounded-2xl card p-4">
          <div className="text-xs font-bold uppercase tracking-wide text-sub">Sales period</div>
          <div className="mt-2 grid grid-cols-2 gap-2 rounded-xl border border-line bg-raised p-1.5">
            <button type="button" onClick={selectToday} className={`min-h-11 rounded-lg px-3 text-xs font-extrabold transition ${viewMode === 'today' ? 'bg-violet-600 text-white shadow-sm' : 'text-sub hover:text-ink'}`}>Today</button>
            <button type="button" onClick={selectPast} className={`min-h-11 rounded-lg px-3 text-xs font-extrabold transition ${viewMode === 'past' ? 'bg-violet-600 text-white shadow-sm' : 'text-sub hover:text-ink'}`}>Past Sales</button>
          </div>
          {viewMode === 'past' && (
            <div className="mt-3">
              <label className="block text-xs font-bold text-sub" htmlFor="today-sales-date">Select past date</label>
              <input id="today-sales-date" type="date" value={selectedDate} max={today} onChange={e => setSelectedDate(e.target.value || previousDate())} className="mt-2 min-h-11 w-full rounded-xl border border-line bg-raised px-3 text-sm font-bold text-ink outline-none focus:border-violet-500" />
            </div>
          )}
          <p className="mt-2 text-[11px] text-sub">Choose Today for the current day's sales, or Past Sales to select any previous date. Future dates are not allowed.</p>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-xs font-bold uppercase tracking-wide text-sub">Data source</div>
              <div className="mt-1 text-sm font-extrabold">{requestedToken ? 'Owner-approved phone session' : usingCloud ? 'Cloud-synced shop data' : cloudUnavailable ? 'Cloud data unavailable' : 'Local data'}</div>
            </div>
            <div className="flex items-center gap-2">
              <button type="button" onClick={exportSalesCsv} disabled={!visibleSales.length} className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-line bg-raised px-3 text-xs font-bold text-ink disabled:opacity-50">
                <Download size={14} /> Export CSV
              </button>
              <button type="button" onClick={refreshCloudSales} disabled={remoteLoading} className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-line bg-raised px-3 text-xs font-bold text-ink disabled:opacity-50">
                <RefreshCw size={14} className={remoteLoading ? 'animate-spin' : ''} /> Refresh
              </button>
            </div>
          </div>
          {visibleSales.length > 0 && <p className="mt-2 text-[11px] text-sub">CSV export includes {visibleSales.length} visible loaded bill(s), respecting the current search and filters.</p>}
          {remoteError && <p className="mt-2 text-xs leading-relaxed text-amber-700">{remoteError}</p>}
          {cloudUnavailable && <p className="mt-2 text-[11px] leading-relaxed text-sub">Cloud mode is enabled, so local PC data is not substituted for the shop snapshot.</p>}
          {requestedToken && <p className="mt-2 text-[11px] leading-relaxed text-sub">This phone is paired by the shop owner. Sales access is read-only and can be revoked from POS Settings.</p>}
        </section>

        <div className="mb-2 text-xs font-bold uppercase tracking-wide text-sub">Daily summary</div>
        <section className="grid grid-cols-2 gap-3">
          <div className="col-span-2 rounded-2xl bg-violet-600 p-5 text-white shadow-lg">
            <div className="flex items-center gap-2 text-sm font-semibold opacity-90"><WalletCards size={18} /> Total revenue</div>
            <div className="mt-2 text-3xl font-black tracking-tight">{fmtRs(revenue)}</div>
            <div className="mt-1 text-xs opacity-80">{completed.length} completed bill{completed.length === 1 ? '' : 's'}</div>
          </div>
          <div className="rounded-2xl card p-4">
            <div className="text-xs font-bold uppercase tracking-wide text-sub">Bills</div>
            <div className="mt-1 text-2xl font-black">{sales.length}</div>
          </div>
          <div className="rounded-2xl card p-4">
            <div className="text-xs font-bold uppercase tracking-wide text-sub">Cash / Card</div>
            <div className="mt-1 text-base font-extrabold">{fmtRs(cash)} / {fmtRs(card)}</div>
          </div>
        </section>

        {requestedToken && (
          <section className="mt-5 rounded-2xl card p-4" aria-labelledby="phone-sales-trend-title">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="phone-sales-trend-title" className="text-base font-extrabold">Last 7 days</h2>
                <p className="mt-1 text-[11px] text-sub">Daily completed sales revenue · ending {selectedDate}</p>
              </div>
              {trendLoading && <span className="text-xs text-sub" role="status">Loading…</span>}
            </div>
            {trendError && <p className="mt-3 text-xs leading-relaxed text-amber-700">{trendError}</p>}
            {!trendError && tokenTrend && (
              <>
                <div className="mt-4 grid grid-cols-7 items-end gap-2" role="img" aria-label="Seven-day sales revenue bar chart">
                  {tokenTrend.map(day => {
                    const maxRevenue = Math.max(1, ...tokenTrend.map(item => item.revenue));
                    const barHeight = day.revenue > 0 ? Math.max(8, (day.revenue / maxRevenue) * 100) : 0;
                    return (
                      <div key={day.date} className="min-w-0 text-center">
                        <div className="flex h-28 items-end justify-center rounded-lg bg-raised px-1">
                          <div className="w-full rounded-t-md bg-violet-600" style={{ height: `${barHeight}%` }} />
                        </div>
                        <div className="mt-2 text-[10px] font-bold text-ink">{new Date(`${day.date}T12:00:00`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}</div>
                        <div className="mt-1 text-[9px] text-sub">{day.bills} bills</div>
                      </div>
                    );
                  })}
                </div>
                <div className="mt-4 space-y-2 border-t border-line pt-3">
                  {tokenTrend.map(day => (
                    <div key={day.date} className="flex items-center justify-between gap-3 text-xs">
                      <span className="text-sub">{new Date(`${day.date}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short' })}</span>
                      <span className="font-bold text-ink">{fmtRs(day.revenue)} <span className="font-normal text-sub">· {day.completedBills} completed</span></span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </section>
        )}

        <section className="mt-5 rounded-2xl card p-4">
          <div className="flex items-center gap-2 text-base font-extrabold"><Search size={18} /> Find bills</div>
          <label htmlFor="phone-sales-search" className="mt-3 block text-xs font-bold text-sub">Bill number, customer, cashier or item</label>
          <input
            id="phone-sales-search"
            type="search"
            value={salesSearch}
            onChange={event => setSalesSearch(event.target.value)}
            placeholder="Search loaded sales…"
            className="mt-2 min-h-11 w-full rounded-xl border border-line bg-raised px-3 text-sm text-ink outline-none focus:border-violet-500"
          />
          <div className="mt-3 grid grid-cols-2 gap-2">
            <div>
              <label htmlFor="phone-sales-payment-filter" className="block text-xs font-bold text-sub">Payment</label>
              <select
                id="phone-sales-payment-filter"
                value={paymentFilter}
                onChange={event => setPaymentFilter(event.target.value as PhoneSalesPaymentFilter)}
                className="mt-2 min-h-11 w-full rounded-xl border border-line bg-raised px-2 text-xs font-bold text-ink outline-none focus:border-violet-500"
              >
                <option value="all">All methods</option>
                <option value="cash">Cash</option>
                <option value="card">Card</option>
                <option value="bank">Bank</option>
                <option value="online_transfer">Online transfer</option>
                <option value="mobile">Mobile</option>
                <option value="credit">Credit</option>
              </select>
            </div>
            <div>
              <label htmlFor="phone-sales-status-filter" className="block text-xs font-bold text-sub">Bill status</label>
              <select
                id="phone-sales-status-filter"
                value={statusFilter}
                onChange={event => setStatusFilter(event.target.value as PhoneSalesStatusFilter)}
                className="mt-2 min-h-11 w-full rounded-xl border border-line bg-raised px-2 text-xs font-bold text-ink outline-none focus:border-violet-500"
              >
                <option value="all">All statuses</option>
                <option value="completed">Completed</option>
                <option value="refunded">Refunded</option>
                <option value="reversed">Reversed</option>
                <option value="exchanged">Exchanged</option>
              </select>
            </div>
          </div>
          <div className="mt-3 flex items-center justify-between gap-3">
            <p className="text-[11px] text-sub">Search applies to bills already loaded for this date.</p>
            {hasSalesFilters && (
              <button
                type="button"
                onClick={() => { setSalesSearch(''); setPaymentFilter('all'); setStatusFilter('all'); }}
                className="min-h-11 shrink-0 rounded-lg px-2 text-xs font-bold text-violet-700"
              >
                Clear filters
              </button>
            )}
          </div>
        </section>

        <section className="mt-5">
          <div className="mb-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-base font-extrabold"><ReceiptText size={18} /> {selectedDate === today ? 'Today’s bills' : 'Sales for selected date'}</div>
            <span className="text-xs font-semibold text-sub" aria-live="polite">{visibleSales.length} / {sales.length}</span>
          </div>
          {sales.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-line bg-raised p-8 text-center text-sm text-sub">No sales recorded for the selected date.</div>
          ) : visibleSales.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-line bg-raised p-8 text-center text-sm text-sub">
              No bills match these filters.
              <button type="button" onClick={() => { setSalesSearch(''); setPaymentFilter('all'); setStatusFilter('all'); }} className="mt-3 block min-h-11 w-full rounded-lg font-bold text-violet-700">Clear filters</button>
            </div>
          ) : (
            <div className="space-y-3">
              {visibleSales.map(sale => {
                const open = openId === sale.id;
                return (
                  <button key={sale.id} type="button" onClick={() => setOpenId(open ? null : sale.id)} className="w-full card p-4 text-left active:scale-[.99]">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="text-base font-extrabold">{sale.billNo}</div>
                        <div className="mt-1 text-xs text-sub">{fmtDateTime(sale.date)} · {sale.cashierName}</div>
                      </div>
                      <div className="text-right">
                        <div className="text-lg font-black">{fmtRs(sale.total)}</div>
                        <div className="mt-1 inline-flex items-center gap-1 text-xs font-bold text-violet-600">{paymentIcon(sale.payment)} {salePaymentLabel(sale)}</div>
                      </div>
                    </div>
                    <div className="mt-3 flex items-center justify-between border-t border-line pt-3 text-xs text-sub">
                      <span>{sale.items.reduce((sum, item) => sum + item.qty, 0)} item{sale.items.reduce((sum, item) => sum + item.qty, 0) === 1 ? '' : 's'}</span>
                      <span className="inline-flex items-center gap-1 font-bold text-ink">{open ? 'Hide items' : 'View items'} {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}</span>
                    </div>
                    {open && (
                      <div className="mt-3 space-y-2 border-t border-line pt-3">
                        {sale.items.map((item, index) => (
                          <div key={index} className="flex justify-between gap-3 text-sm">
                            <span className="min-w-0 truncate">{item.name} × {item.qty}</span>
                            <span className="shrink-0 font-bold">{fmtRs(item.price * item.qty - (item.discount || 0))}</span>
                          </div>
                        ))}
                        {sale.status !== 'completed' && <div className="text-xs font-bold text-rose-600">Status: {sale.status.toUpperCase()}</div>}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )}
          {requestedToken && tokenHasMore && (
            <button
              type="button"
              onClick={() => {
                if (!tokenCursor || tokenLoadingMore || remoteLoading) return;
                setTokenLoadingMore(true);
                void loadTokenSalesData(
                  requestedToken,
                  selectedDate,
                  requestedTimeZone,
                  setTokenSales,
                  setRemoteError,
                  setTokenLoadingMore,
                  tokenCursor,
                  true,
                  setTokenCursor,
                  setTokenHasMore,
                );
              }}
              disabled={!tokenCursor || tokenLoadingMore || remoteLoading}
              className="mt-4 min-h-11 w-full rounded-xl border border-line bg-raised px-4 text-sm font-extrabold text-ink disabled:opacity-50"
            >
              {tokenLoadingMore ? 'Loading older sales…' : 'Load older sales'}
            </button>
          )}
        </section>

        <p className="pb-6 pt-5 text-center text-[11px] leading-relaxed text-sub">
          Read-only view. Billing and inventory remain on the PC POS. Cloud mode reads the shop’s authenticated cloud snapshot; local fallback data is not treated as the PC’s live data.
        </p>
      </div>
    </main>
  );
}