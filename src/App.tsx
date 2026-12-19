import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { buildCreditSettlementSyncFingerprint } from './lib/creditSettlementSyncFingerprint';
import { buildReceiptBrandingSyncFingerprint, buildNormalizedCatalogSyncFingerprint } from './lib/cloudSyncFingerprint';
import { canScheduleCloudSnapshot } from './lib/cloudSnapshotAccess';
import { HashRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { AlertTriangle, Download, Loader2, Sparkles } from 'lucide-react';
import { POSProvider, usePOS } from './lib/store';
import { getOwnerPhoneSessionToken } from './lib/ownerPhoneSession';
import { startSyncManager } from './lib/syncManager';
import { scheduleCloudSync, cancelScheduledCloudSync } from './lib/cloudSyncBridge';
import { syncNormalizedCatalog } from './lib/cloudSync';
import { refreshDesktopUpdaterCredentials } from './lib/cloudAuth';
import { clearUpdaterCredentialsForRecovery, isUpdaterAuthorizationError } from './lib/updaterErrors';
import AppLayout from './components/AppLayout';
import Login from './pages/Login';
import ChangePassword from './pages/ChangePassword';

const Dashboard = lazy(() => import('./pages/Dashboard'));
const MobileDashboard = lazy(() => import('./pages/MobileDashboard'));
const POS = lazy(() => import('./pages/POS'));
const Inventory = lazy(() => import('./pages/Inventory'));
const Customers = lazy(() => import('./pages/Customers'));
const Suppliers = lazy(() => import('./pages/Suppliers'));
const SupplierPayments = lazy(() => import('./pages/SupplierPayments'));
const CreditSettle = lazy(() => import('./pages/CreditSettle'));
const CreditStatements = lazy(() => import('./pages/CreditStatements'));
const GRN = lazy(() => import('./pages/GRN'));
const GRNReport = lazy(() => import('./pages/GRNReport'));
const Purchases = lazy(() => import('./pages/Purchases'));
const PurchaseReturn = lazy(() => import('./pages/PurchaseReturn'));
const PurchaseReturnReport = lazy(() => import('./pages/PurchaseReturnReport'));
const CSVImport = lazy(() => import('./pages/CSVImport'));
const SalesHistory = lazy(() => import('./pages/SalesHistory'));
const MobileTodaySales = lazy(() => import('./pages/MobileTodaySales'));
const PhoneSalesPairing = lazy(() => import('./pages/PhoneSalesPairing'));
const Exchanges = lazy(() => import('./pages/Exchanges'));
const Expenses = lazy(() => import('./pages/Expenses'));
const Reports = lazy(() => import('./pages/Reports'));
const ReportView = lazy(() => import('./pages/ReportView'));
const SalesmanCommission = lazy(() => import('./pages/SalesmanCommission'));
const LowStockSuggestions = lazy(() => import('./pages/LowStockSuggestions'));
const PriceTags = lazy(() => import('./pages/PriceTags'));
const Users = lazy(() => import('./pages/Users'));
const CashierBalances = lazy(() => import('./pages/CashierBalances'));
const DayCloseReport = lazy(() => import('./pages/DayCloseReport'));
const Permissions = lazy(() => import('./pages/Permissions'));
const Settings = lazy(() => import('./pages/Settings'));
const Units = lazy(() => import('./pages/Units'));
const Repairs = lazy(() => import('./pages/Repairs'));
const Quotations = lazy(() => import('./pages/Quotations'));
const WarrantyClaims = lazy(() => import('./pages/WarrantyClaims'));
const Kits = lazy(() => import('./pages/Kits'));
const AuditLog = lazy(() => import('./pages/AuditLog'));

function CloudAuthLifecycle() {
  const { user } = usePOS();
  useEffect(() => {
    if (!user) return;
    // Local POS authentication is independent from the one-time cloud account
    // session. Keep the cloud session across local cashier/admin logout and
    // app restarts; explicit Cloud sign-out in Settings remains the sign-out path.
    // Updater authorization belongs to this physical PC, not the local role.
    void refreshDesktopUpdaterCredentials().catch(() => {});
  }, [user]);
  return null;
}

function SessionSecurity() {
  const { user, signOut } = usePOS();
  const previousUserId = useRef<string | null>(user?.id || null);
  useEffect(() => {
    if (!user) { previousUserId.current = null; return; }
    const freshLogin = previousUserId.current === null;
    previousUserId.current = user.id;
    const SESSION_STARTED = 'nexfix_session_started_v1';
    const REMEMBER_LIMIT = 30 * 24 * 60 * 60 * 1000;
    let startedAt = Number(localStorage.getItem(SESSION_STARTED) || 0);
    if (!startedAt || freshLogin) { startedAt = Date.now(); localStorage.setItem(SESSION_STARTED, String(startedAt)); }

    // Inactivity is handled by AppLayout's configurable lock overlay. Do not
    // sign out here: that would override the selected lock time and could
    // close an active POS session instead of simply locking the screen.
    const rememberTimer = window.setTimeout(
      () => signOut(),
      Math.max(5 * 60 * 1000, REMEMBER_LIMIT - Math.max(0, Date.now() - startedAt)),
    );
    return () => window.clearTimeout(rememberTimer);
  }, [user, signOut]);
  return null;
}

function CloudSyncStateBridge() {
  const { state, user, connectivity } = usePOS();
  const stateRef = useRef(state);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  // Do not upload the entire POSState after every local mutation. The legacy
  // snapshot contains sales, products, customers, units, repairs and settings,
  // so syncing it on every product/customer/stock edit can consume the
  // Supabase Free-plan egress quota quickly. Normalized sales/GRN/return
  // operations are already cloud-authoritative; keep the snapshot for the
  // meaningful transaction boundaries that mobile/legacy views need.
  const cloudSnapshotTrigger = useMemo(() => JSON.stringify({
    sales: state.sales.map(s => [s.id, s.status, s.date, s.total]),
    purchases: state.purchases.map(p => [p.id, p.status, p.date]),
    repairs: state.repairs.map(r => [r.id, r.status, r.receivedAt, r.completedAt, r.deliveredAt]),
    // Catalog metadata is also a cloud dependency for cashier sales. Track
    // these fields so admin/manager edits are reconciled before another POS
    // machine tries to transact against the normalized catalog.
    products: state.products.map(p => [p.id, p.name, p.sku, p.barcode, p.cost, p.price, p.reorderLevel, p.trackImei, p.trackSerial, p.trackExpiry, p.warrantyMonths, p.isKit, p.isService, p.active, p.supplierId]),
    creditSettlement: buildCreditSettlementSyncFingerprint(state.customers, state.customerCreditPayments || []),
    suppliers: state.suppliers.map(s => [s.id, s.name, s.contactPerson, s.phone, s.email, s.address]),
    kits: (state.kitItems || []).map(k => [k.id, k.kitProductId, k.componentProductId, k.qty]),
    units: (state.units || []).map(u => [u.id, u.productId, u.imei, u.serial, u.expiryDate, u.status, u.cost]),
    // Logo and bill policy changes are small, intentional snapshot boundaries; they must replicate to this shop's other POS devices.
    receiptBranding: buildReceiptBrandingSyncFingerprint(state.settings),
  }), [state.sales, state.purchases, state.repairs, state.products, state.customers, state.customerCreditPayments, state.suppliers, state.kitItems, state.units, state.settings.shopName, state.settings.tagline, state.settings.address, state.settings.phone, state.settings.email, state.settings.receiptFooter, state.settings.invoiceTitle, state.settings.invoiceSubtitle, state.settings.invoiceTerms, state.settings.invoiceFooter, state.settings.invoiceCurrency, state.settings.invoiceTaxLabel, state.settings.invoiceShowTax, state.settings.taxRegistrationNo, state.settings.invoicePlaceOfSupply, state.settings.receiptLogoDataUrl, state.settings.exchangeDays]);

  const catalogSyncTrigger = useMemo(
    () => buildNormalizedCatalogSyncFingerprint(state),
    [state.products, state.customers, state.suppliers, state.kitItems, state.settings.branchId],
  );
  const lastCatalogSyncKeyRef = useRef<string | null>(null);
  const inFlightCatalogSyncKeyRef = useRef<string | null>(null);
  const userId = user?.id;
  const userRole = user?.role;

  // Snapshot publishing is an Admin-only legacy compatibility path, matching
  // the Supabase RPC/RLS boundary. Cashier and Manager sessions continue using
  // their normalized transaction/catalog sync paths without queuing a snapshot
  // that the server will reject. The server remains the final authority.
  useEffect(() => {
    if (!userId || !canScheduleCloudSnapshot(userRole) || connectivity !== 'online') {
      cancelScheduledCloudSync();
      return;
    }
    scheduleCloudSync();
    return () => cancelScheduledCloudSync();
  }, [cloudSnapshotTrigger, userId, userRole, connectivity]);

  useEffect(() => {
    if (!userId || (userRole !== 'admin' && userRole !== 'manager') || connectivity !== 'online') {
      lastCatalogSyncKeyRef.current = null;
      return;
    }
    const syncKey = `${userId}:${catalogSyncTrigger}`;
    if (lastCatalogSyncKeyRef.current === syncKey) return;

    let cancelled = false;
    let timer: number | undefined;
    let attempts = 0;
    const runCatalogSync = async () => {
      if (cancelled || lastCatalogSyncKeyRef.current === syncKey) return;
      // Serialize catalog reconciliations. If another fingerprint is being
      // reconciled, wait briefly rather than racing an older state over it.
      if (inFlightCatalogSyncKeyRef.current) {
        timer = window.setTimeout(() => void runCatalogSync(), 250);
        return;
      }

      inFlightCatalogSyncKeyRef.current = syncKey;
      let succeeded = false;
      try {
        const result = await syncNormalizedCatalog(stateRef.current);
        succeeded = result.ok;
      } catch {
        // A rejected network request is handled by the same bounded retry path.
      } finally {
        if (inFlightCatalogSyncKeyRef.current === syncKey) {
          inFlightCatalogSyncKeyRef.current = null;
        }
      }

      if (succeeded) {
        // A completed sync is valid for this user/fingerprint even if a
        // render cleanup happened while the request was in flight.
        lastCatalogSyncKeyRef.current = syncKey;
        return;
      }
      if (cancelled) return;

      attempts += 1;
      if (attempts < 3) {
        timer = window.setTimeout(() => void runCatalogSync(), 2000 * 2 ** (attempts - 1));
      }
    };

    timer = window.setTimeout(() => void runCatalogSync(), 500);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [catalogSyncTrigger, userId, userRole, connectivity]);

  return null;
}

function RouteFallback() {
  return <div className="min-h-screen grid place-items-center bg-[#f5f6fb] text-[#17133c] font-semibold">Loading…</div>;
}

function DesktopUpdateNotice() {
  const { user } = usePOS();
  const [update, setUpdate] = useState<{status:'hidden'|'available'|'downloading'|'downloaded'|'error';version?:string;percent?:number;message?:string}>({status:'hidden'});
  const autoCheckStarted = useRef(false);
  const [dismissedUpdateVersion, setDismissedUpdateVersion] = useState<string>(() => {
    try { return sessionStorage.getItem('nexfix_dismissed_update_version') || ''; } catch { return ''; }
  });
  const desktopApi = useMemo(() => (window as Window & {
    nexfixDesktop?: {
      isPackaged?: boolean;
      isPortable?: boolean;
      getUpdateStatus?: () => Promise<{supported?:boolean;authorized?:boolean;available?:boolean;version?:string|null;downloading?:boolean}>;
      clearUpdateCredentials?: () => Promise<unknown>;
      clearCloudUpdaterDeviceToken?: () => Promise<{ok?:boolean;error?:string}>;
      checkForUpdates?: () => Promise<{supported?:boolean;available?:boolean;version?:string|null;error?:string}>;
      downloadAndInstallUpdate?: () => Promise<{supported?:boolean;started?:boolean;error?:string}>;
      onUpdateEvent?: (listener:(event:{type:string;version?:string;percent?:number;message?:string})=>void)=>()=>void;
    };
  }).nexfixDesktop, []);

  useEffect(() => {
    if (!user || !desktopApi?.isPackaged) {
      setUpdate({status:'hidden'});
      return;
    }
    let alive = true;
    const apply = (event:{type:string;version?:string;percent?:number;message?:string}) => {
      if (!alive) return;
      if (event.type === 'available') {
        const version = event.version || '';
        if (version && version === dismissedUpdateVersion) return;
        setUpdate({status:'available',version});
      }
      else if (event.type === 'progress') setUpdate({status:'downloading',percent:Math.max(0,Math.min(100,Number(event.percent||0)))});
      else if (event.type === 'downloaded') setUpdate({status:'downloaded',version:event.version});
      else if (event.type === 'error') setUpdate({status:'error',message:event.message || 'The update service could not be reached.'});
      else if (event.type === 'not-available') setUpdate({status:'hidden'});
    };
    const unsubscribe = desktopApi.onUpdateEvent?.(apply);
    // Check for updates once after this installed PC's durable updater
    // credential is available. This is deliberately a check/notification only:
    // the owner still chooses when to download and install.
    void (async () => {
      try {
        let status = await desktopApi.getUpdateStatus?.();
        if (!alive) return;
        if (!status?.authorized) {
          const authorized = await refreshDesktopUpdaterCredentials().catch(() => false);
          if (!alive || !authorized) return;
          status = await desktopApi.getUpdateStatus?.();
        }
        if (!alive || !status?.authorized || autoCheckStarted.current) return;
        if (status.available) {
          const version = status.version || '';
          if (!version || version !== dismissedUpdateVersion) apply({type:'available',version});
          return;
        }
        autoCheckStarted.current = true;
        let result = await desktopApi.checkForUpdates?.();
        if (result?.error && isUpdaterAuthorizationError(result.error)) {
          const cleared = await clearUpdaterCredentialsForRecovery(
            () => desktopApi.clearUpdateCredentials?.(),
            () => desktopApi.clearCloudUpdaterDeviceToken?.() || Promise.resolve({ok:false,error:'Secure updater token storage is unavailable.'}),
          );
          if (cleared.ok) {
            const reauthorized = await refreshDesktopUpdaterCredentials().catch(() => false);
            if (reauthorized) result = await desktopApi.checkForUpdates?.();
            else result = {...result,error:'This PC needs a valid active Admin shop membership to renew its private update authorization.'};
          } else {
            result = {...result,error:cleared.error || result.error};
          }
        }
        if (!alive || !result) return;
        if (result.error) apply({type:'error',message:result.error});
        else if (result.available && result.version) apply({type:'available',version:result.version});
      } catch {
        // The Settings page retains its explicit manual check and error detail.
      }
    })();
    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, [user, desktopApi, dismissedUpdateVersion]);

  if (!user || !desktopApi?.isPackaged || update.status === 'hidden') return null;

  const dismissUpdate = () => {
    const version = update.version || '';
    if (version) {
      setDismissedUpdateVersion(version);
      try { sessionStorage.setItem('nexfix_dismissed_update_version', version); } catch { /* optional */ }
    }
    setUpdate({status:'hidden'});
  };

  const updateNow = async () => {
    if (desktopApi.isPortable) {
      setUpdate({status:'error',message:'Updates require the installed Setup edition.'});
      return;
    }
    setUpdate(current => ({...current,status:'downloading',percent:0}));
    const result = await desktopApi.downloadAndInstallUpdate?.();
    if (result?.error) setUpdate({status:'error',message:result.error});
  };

  return (
    <div className="fixed right-4 top-4 z-[200] w-[min(420px,calc(100vw-2rem))]">
      <div className="overflow-hidden rounded-2xl border border-cyan-400/35 bg-white/95 shadow-[0_18px_60px_rgba(2,8,23,0.20)] backdrop-blur-xl dark:border-cyan-300/25 dark:bg-[#071225]/95 dark:shadow-[0_18px_60px_rgba(2,8,23,0.60)]">
        <div className="h-1 bg-gradient-to-r from-cyan-400 via-sky-500 to-indigo-500" />
        <div className="p-4">
          {update.status === 'available' && (
            <>
              <div className="flex items-start gap-3">
                <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-cyan-500/10 text-cyan-600 dark:text-cyan-300"><Sparkles size={18} /></div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-black text-[#17133c] dark:text-white">New Nexfix POS update available</p>
                  <p className="mt-1 text-xs text-[#6f7391] dark:text-slate-400">Version {update.version || 'new'} is ready. Update now to keep this POS current.</p>
                </div>
                <button type="button" onClick={dismissUpdate} aria-label="Close update notification" title="Close" className="ml-auto grid h-8 w-8 shrink-0 place-items-center rounded-lg text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-white">
                  ×
                </button>
              </div>
              <button type="button" onClick={() => void updateNow()} className="mt-3 flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-cyan-400 via-sky-500 to-indigo-500 py-2.5 text-xs font-extrabold text-white shadow-[0_10px_24px_rgba(14,165,233,0.22)] transition hover:brightness-110">
                <Download size={15} /> Update now
              </button>
            </>
          )}
          {update.status === 'downloading' && (
            <div>
              <div className="flex items-center gap-2 text-sm font-black text-[#17133c] dark:text-white"><Loader2 size={16} className="animate-spin text-cyan-500" /> Updating Nexfix POS…</div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-slate-200 dark:bg-white/10"><div className="h-full rounded-full bg-gradient-to-r from-cyan-400 via-sky-500 to-indigo-500 transition-all" style={{width:`${update.percent || 0}%`}} /></div>
              <p className="mt-1 text-right text-[11px] font-bold text-slate-500 dark:text-slate-400">{Math.round(update.percent || 0)}%</p>
            </div>
          )}
          {update.status === 'downloaded' && (
            <div className="flex items-center gap-2 text-sm font-black text-[#17133c] dark:text-white"><Loader2 size={16} className="animate-spin text-cyan-500" /> Update downloaded. Restarting…</div>
          )}
          {update.status === 'error' && (
            <div className="flex items-start gap-2.5">
              <AlertTriangle size={17} className="mt-0.5 shrink-0 text-amber-500" />
              <div><p className="text-sm font-bold text-[#17133c] dark:text-white">Update check needs attention</p><p className="mt-1 text-xs text-[#6f7391] dark:text-slate-400">{update.message}</p></div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function PermissionDenied() {
  return (
    <div className="min-h-screen grid place-items-center bg-[#f5f6fb] text-[#17133c] p-6">
      <div className="card max-w-md w-full p-6 text-center">
        <h1 className="text-lg font-extrabold">Access denied</h1>
        <p className="text-sm text-sub mt-2">Your account does not have permission to open this page.</p>
      </div>
    </div>
  );
}

function PermissionProtected({ permission, adminOnly, children }: { permission?: string; adminOnly?: boolean; children: ReactNode }) {
  const { user, can } = usePOS();
  if (!user) return <Navigate to="/login" replace />;
  if (adminOnly && user.role !== 'admin') {
    if (can('page:dashboard')) return <Navigate to="/dashboard" replace />;
    if (can('page:pos')) return <Navigate to="/pos" replace />;
    return <PermissionDenied />;
  }
  if (permission && !can(permission)) {
    if (can('page:dashboard')) return <Navigate to="/dashboard" replace />;
    if (can('page:pos')) return <Navigate to="/pos" replace />;
    return <PermissionDenied />;
  }
  return <>{children}</>;
}


function OwnerPhoneNotPaired() {
  return (
    <main className="min-h-screen grid place-items-center bg-[#f5f6fb] p-5 text-[#17133c]">
      <section className="w-full max-w-md rounded-3xl border border-[#e5e7ef] bg-white p-6 text-center shadow-xl">
        <div className="mx-auto mb-4 grid h-14 w-14 place-items-center rounded-2xl bg-indigo-50 text-indigo-600">
          <span className="text-2xl">📱</span>
        </div>
        <h1 className="text-xl font-black">This phone is not connected</h1>
        <p className="mt-3 text-sm leading-6 text-slate-600">
          Shop POS එකේ Settings → Owner Phone QR Pairing වෙත ගොස් අලුත් QR එකක් සාදා මේ phone එකෙන් scan කරන්න.
        </p>
        <p className="mt-3 text-sm font-bold text-indigo-700">
          මේ phone එකට email හෝ password ඇතුළත් කරන්න අවශ්‍ය නැහැ.
        </p>
        <p className="mt-4 text-xs leading-5 text-slate-500">
          Session එක expire හෝ revoke වී ඇත්නම්, shop ownerගෙන් අලුත් QR එකක් ඉල්ලන්න.
        </p>
      </section>
    </main>
  );
}

function MobileSalesProtected() {
  const { user, ready, can } = usePOS();
  const location = useLocation();
  if (!ready) return <RouteFallback />;
  if (getOwnerPhoneSessionToken()) return <MobileTodaySales />;
  if (!user) return <OwnerPhoneNotPaired />;
  if (user.mustChangePassword) return <Navigate to="/change-password" replace />;
  if (!can('page:sales')) return <Navigate to="/dashboard" replace />;
  return <MobileTodaySales />;
}

function Protected() {
  const { user, ready } = usePOS();
  const location = useLocation();
  if (!ready) return <RouteFallback />;
  if (!user) return <Navigate to="/login" replace />;
  if (user.mustChangePassword && location.pathname !== '/change-password') return <Navigate to="/change-password" replace />;
  return <AppLayout />;
}

function AppRoutes() {
  return (
    <Suspense fallback={<RouteFallback />}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/phone-pair" element={<PhoneSalesPairing />} />
        <Route element={<Protected />}>
          <Route path="/change-password" element={<ChangePassword />} />
        </Route>
        <Route path="/" element={<Navigate to="/dashboard" replace />} />
        <Route path="/today" element={<MobileSalesProtected />} />
        <Route path="/today-links" element={<Navigate to="/settings" replace />} />
        <Route element={<Protected />}>
          <Route path="/dashboard" element={<PermissionProtected permission="page:dashboard"><Dashboard /></PermissionProtected>} />
          <Route path="/mobile-dashboard" element={<PermissionProtected permission="page:dashboard"><MobileDashboard /></PermissionProtected>} />
          <Route path="/pos" element={<PermissionProtected permission="page:pos"><POS /></PermissionProtected>} />
          <Route path="/inventory" element={<PermissionProtected permission="page:inventory"><Inventory /></PermissionProtected>} />
          <Route path="/units" element={<PermissionProtected permission="page:units"><Units /></PermissionProtected>} />
          <Route path="/repairs" element={<PermissionProtected permission="page:repairs"><Repairs /></PermissionProtected>} />
          <Route path="/customers" element={<PermissionProtected permission="page:customers"><Customers /></PermissionProtected>} />
          <Route path="/suppliers" element={<PermissionProtected permission="page:suppliers"><Suppliers /></PermissionProtected>} />
          <Route path="/supplier-payments" element={<PermissionProtected permission="page:suppliers"><SupplierPayments /></PermissionProtected>} />
          <Route path="/credit-settle" element={<PermissionProtected permission="page:customers"><CreditSettle /></PermissionProtected>} />
          <Route path="/credit-statements" element={<PermissionProtected permission="page:customers"><CreditStatements /></PermissionProtected>} />
          <Route path="/purchases" element={<PermissionProtected permission="page:purchases"><Purchases /></PermissionProtected>} />
          <Route path="/grn" element={<PermissionProtected permission="page:purchases"><GRN /></PermissionProtected>} />
          <Route path="/grn-report" element={<PermissionProtected permission="page:purchases"><GRNReport /></PermissionProtected>} />
          <Route path="/purchase-return" element={<PermissionProtected permission="page:purchases"><PurchaseReturn /></PermissionProtected>} />
          <Route path="/purchase-return-report" element={<PermissionProtected adminOnly><PurchaseReturnReport /></PermissionProtected>} />
          <Route path="/csv-import" element={<PermissionProtected adminOnly><CSVImport /></PermissionProtected>} />
          <Route path="/sales" element={<PermissionProtected permission="page:sales"><SalesHistory /></PermissionProtected>} />
          <Route path="/exchanges" element={<PermissionProtected permission="page:exchanges"><Exchanges /></PermissionProtected>} />
          <Route path="/expenses" element={<PermissionProtected permission="page:expenses"><Expenses /></PermissionProtected>} />
          <Route path="/reports" element={<PermissionProtected permission="page:reports"><Reports /></PermissionProtected>} />
          <Route path="/reports/view/:reportType" element={<PermissionProtected adminOnly><ReportView /></PermissionProtected>} />
          <Route path="/salesman-commission" element={<PermissionProtected permission="page:reports"><SalesmanCommission /></PermissionProtected>} />
          <Route path="/low-stock" element={<PermissionProtected permission="page:reports"><LowStockSuggestions /></PermissionProtected>} />
          <Route path="/price-tags" element={<PermissionProtected permission="page:pricetags"><PriceTags /></PermissionProtected>} />
          <Route path="/quotations" element={<PermissionProtected permission="page:pos"><Quotations /></PermissionProtected>} />
          <Route path="/warranty-claims" element={<PermissionProtected permission="page:repairs"><WarrantyClaims /></PermissionProtected>} />
          <Route path="/kits" element={<PermissionProtected permission="page:inventory"><Kits /></PermissionProtected>} />
          <Route path="/audit-log" element={<PermissionProtected adminOnly><AuditLog /></PermissionProtected>} />
          <Route path="/users" element={<PermissionProtected adminOnly><Users /></PermissionProtected>} />
          <Route path="/cashier-balances" element={<PermissionProtected permission="page:pos"><CashierBalances /></PermissionProtected>} />
          <Route path="/day-close-report" element={<PermissionProtected adminOnly><DayCloseReport /></PermissionProtected>} />
          <Route path="/permissions" element={<PermissionProtected adminOnly><Permissions /></PermissionProtected>} />
          <Route path="/settings" element={<PermissionProtected adminOnly><Settings /></PermissionProtected>} />
        </Route>
        <Route path="*" element={<Navigate to="/dashboard" replace />} />
      </Routes>
    </Suspense>
  );
}

export default function App() {
  useEffect(() => startSyncManager(), []);
  return (
    <POSProvider>
      <HashRouter>
        <CloudAuthLifecycle />
        <SessionSecurity />
        <CloudSyncStateBridge />
        <DesktopUpdateNotice />
        <AppRoutes />
      </HashRouter>
    </POSProvider>
  );
}
