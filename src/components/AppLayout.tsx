import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { motion, AnimatePresence } from 'framer-motion';
import {
  LayoutGrid, ShoppingCart, Package, Users, Truck, ClipboardList, ReceiptText,
  ArrowLeftRight, Wallet, BarChart3, Tags, ShieldCheck, UserCog,
  Landmark, KeyRound, ScrollText, Settings, LogOut, Globe, Sparkles, Eye,
  EyeOff, Wifi, Activity, Bell, Sun, Moon, Menu, X, Lock, LockKeyhole,
  Loader2, AlertCircle, ShieldAlert, Wrench, Cpu, Search, FileText, RefreshCw, CheckCircle2, ChevronDown, ChevronRight, Cloud, CloudCheck, CloudUpload,
} from 'lucide-react';
import { usePOS } from '../lib/store';
import { fmtNum } from '../lib/utils';
import { downloadBackup } from '../lib/backup';
import { getLocalShopId, getGoogleScriptUrl, isGoogleSyncEnabled } from '../lib/driveSync';
import { getRecoveryKey, hasRecoveryKey, sha256Hex } from '../lib/backupCrypto';
import { Avatar, Modal } from './ui';
import CommandPalette from './CommandPalette';
import { getCloudActivityState, getCloudActivityScope, subscribeCloudActivity, setCloudActivityScope } from '../lib/cloudActivity';
import { deriveCloudSyncPresentation } from '../lib/cloudSyncPresentation';
import { getSyncManagerState, subscribeSyncManager, runSyncNow } from '../lib/syncManager';
import { getCloudShopId } from '../lib/cloudSync';
import { flushCloudSyncForExit } from '../lib/cloudSyncBridge';
import { supabase } from '../lib/supabase';
import { idbGetMeta, idbListQueue, idbSaveRecoverySnapshot, idbSetMetaStrict, idbUpdateMetaStrict } from '../lib/db';
import { getPendingBusinessQueueOperations } from '../lib/backupQueueGuard';
import { syncStableExitSnapshot } from '../lib/exitSnapshot';

const SAFE_EXIT_CLOUD_TIMEOUT_MS = 20_000;
const SAFE_EXIT_DRIVE_TIMEOUT_MS = 30_000;

function withSafeExitTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(label + ' timed out. The verified local recovery fallback will be used.')), timeoutMs);
    promise.then(
      value => { clearTimeout(timeout); resolve(value); },
      error => { clearTimeout(timeout); reject(error); },
    );
  });
}

interface NavDef {
  to: string; label: string; icon: React.ElementType; perm?: string; group: string; adminOnly?: boolean; badge?: boolean;
}

const NAV: NavDef[] = [
  { to: '/dashboard', label: 'Dashboard', icon: LayoutGrid, perm: 'page:dashboard', group: 'Overview' },
  { to: '/mobile-dashboard', label: 'Mobile Dashboard', icon: LayoutGrid, perm: 'page:dashboard', group: 'Overview' },
  { to: '/pos', label: 'POS / Sales', icon: ShoppingCart, perm: 'page:pos', group: 'Billing' },
  { to: '/today', label: 'Mobile Sales', icon: ShoppingCart, perm: 'page:sales', group: 'Billing' },
  { to: '/quotations', label: 'Quotations', icon: FileText, perm: 'page:pos', group: 'Billing' },
  { to: '/sales', label: 'Sales History', icon: ReceiptText, perm: 'page:sales', group: 'Billing' },
  { to: '/exchanges', label: 'Exchanges', icon: ArrowLeftRight, perm: 'page:exchanges', group: 'Billing' },
  { to: '/inventory', label: 'Inventory', icon: Package, perm: 'page:inventory', group: 'Inventory' },
  { to: '/kits', label: 'Kits / BOM', icon: Package, perm: 'page:inventory', group: 'Inventory' },
  { to: '/units', label: 'IMEI / Serial', icon: Cpu, perm: 'page:units', group: 'Inventory' },
  { to: '/low-stock', label: 'Low Stock / Reorder', icon: Package, perm: 'page:reports', group: 'Inventory' },
  { to: '/price-tags', label: 'Price Tags', icon: Tags, perm: 'page:pricetags', group: 'Inventory' },
  { to: '/customers', label: 'Customers', icon: Users, perm: 'page:customers', group: 'Credit' },
  { to: '/credit-settle', label: 'Credit Settle', icon: Landmark, perm: 'page:customers', group: 'Credit' },
  { to: '/credit-statements', label: 'Credit Statements', icon: ReceiptText, perm: 'page:customers', group: 'Credit' },
  { to: '/suppliers', label: 'Suppliers', icon: Truck, perm: 'page:suppliers', group: 'Purchasing & GRN' },
  { to: '/supplier-payments', label: 'Supplier Payments', icon: Wallet, perm: 'page:suppliers', group: 'Purchasing & GRN' },
  { to: '/purchases', label: 'Purchases', icon: ClipboardList, perm: 'page:purchases', group: 'Purchasing & GRN' },
  { to: '/grn', label: 'Goods Received Notes', icon: ClipboardList, perm: 'page:purchases', group: 'Purchasing & GRN' },
  { to: '/grn-report', label: 'GRN Report', icon: FileText, perm: 'page:purchases', group: 'Purchasing & GRN' },
  { to: '/purchase-return', label: 'Purchase Return', icon: ArrowLeftRight, perm: 'page:purchases', group: 'Purchasing & GRN' },
  { to: '/purchase-return-report', label: 'Purchase Return Report', icon: FileText, group: 'Purchasing & GRN', adminOnly: true },
  { to: '/repairs', label: 'Repairs', icon: Wrench, perm: 'page:repairs', group: 'Services' },
  { to: '/warranty-claims', label: 'Warranty Claims', icon: ShieldCheck, perm: 'page:repairs', group: 'Services' },
  { to: '/expenses', label: 'Expenses', icon: Wallet, perm: 'page:expenses', group: 'Reports & Finance' },
  { to: '/reports', label: 'Reports', icon: BarChart3, perm: 'page:reports', group: 'Reports & Finance' },
  { to: '/salesman-commission', label: 'Salesman Commission', icon: Users, perm: 'page:reports', group: 'Reports & Finance' },
  { to: '/cashier-balances', label: 'Cashier Balance Report', icon: Landmark, perm: 'page:pos', group: 'Reports & Finance' },
  { to: '/day-close-report', label: 'Day Close Report', icon: BarChart3, group: 'Reports & Finance', adminOnly: true },
  { to: '/users', label: 'Users', icon: UserCog, group: 'Administration', adminOnly: true },
  { to: '/permissions', label: 'Permissions', icon: KeyRound, group: 'Administration', adminOnly: true },
  { to: '/audit-log', label: 'Audit Log', icon: ScrollText, group: 'Administration', adminOnly: true },
  { to: '/csv-import', label: 'CSV Import', icon: FileText, group: 'Administration', adminOnly: true },
  { to: '/today-links', label: 'Today Sales Links', icon: FileText, group: 'Administration', adminOnly: true },
  { to: '/settings', label: 'Settings', icon: Settings, group: 'Settings', adminOnly: true },
];

const NAV_GROUPS = [
  'Overview', 'Billing', 'Inventory', 'Credit', 'Purchasing & GRN',
  'Services', 'Reports & Finance', 'Administration', 'Settings',
] as const;

const QUICK_ACCESS = [
  { to: '/pos', label: 'POS' },
  { to: '/inventory', label: 'Stock' },
  { to: '/credit-settle', label: 'Credit' },
  { to: '/grn', label: 'GRN' },
  { to: '/reports', label: 'Reports' },
  { to: '/settings', label: 'Settings' },
];

const TITLES: [RegExp, string][] = [
  [/^\/$/, 'Dashboard'], [/^\/mobile/, 'Mobile Dashboard'], [/^\/pos/, 'Point of Sale'], [/^\/inventory/, 'Inventory'],
  [/^\/kits/, 'Kits / BOM'], [/^\/units/, 'IMEI / Serial Units'], [/^\/repairs/, 'Repairs / Service'],
  [/^\/quotations/, 'Quotations'], [/^\/warranty-claims/, 'Warranty Claims'], [/^\/customers/, 'Customers'],
  [/^\/suppliers/, 'Suppliers'], [/^\/supplier-payments/, 'Supplier Payments'], [/^\/credit-statements/, 'Customer Credit Statements'], [/^\/grn-report/, 'GRN Report'],
  [/^\/grn/, 'Goods Received Notes'], [/^\/purchase-return/, 'Purchase Return'], [/^\/purchases/, 'Purchases'],
  [/^\/csv-import/, 'CSV Import'], [/^\/sales/, 'Sales History'], [/^\/exchanges/, 'Exchanges / Returns'], [/^\/expenses/, 'Expenses'],
  [/^\/salesman-commission/, 'Salesman Commission'], [/^\/low-stock/, 'Low Stock / Reorder'], [/^\/reports/, 'Reports & Analytics'], [/^\/price-tags/, 'Price Tags'],
  [/^\/users/, 'Users'], [/^\/cashier-balances/, 'Cashier Balance Report'], [/^\/permissions/, 'Permissions'],
  [/^\/audit-log/, 'Audit Log'], [/^\/settings/, 'Settings'],
];

function Clock() {
  const [now, setNow] = useState(new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  const date = now.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short' });
  const time = now.toLocaleTimeString('en-GB');
  return (
    <span className="hidden md:inline-flex items-center gap-2 text-xs font-medium text-sub bg-raised border border-line rounded-full px-3.5 py-1.5 num">
      <Activity size={13} className="text-violet-500" />
      {date}
      <span className="text-faint">·</span>
      <span className="text-ink font-semibold">{time}</span>
    </span>
  );
}

function Sidebar({ onNavigate, id }: { onNavigate?: () => void; id?: string }) {
  const { user, viewingAs, can, switchRole, signOut, state, setAdminPrompt } = usePOS();
  const navigate = useNavigate();
  const location = useLocation();
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>(() => NAV_GROUPS.filter(name => name !== 'Overview' && name !== 'Billing').slice());
  const lowStock = state.products.filter(p => p.active && p.stock <= p.reorderLevel).length;
  const pendingReverseCount = (state.reverseRequests || []).filter(r => r.status === 'pending').length;

  const visible = NAV.filter(n => {
    if (n.adminOnly) return user?.role === 'admin';
    if (!n.perm) return true;
    return can(n.perm);
  });
  const groups = NAV_GROUPS.map(name => ({
    name, items: visible.filter(v => v.group === name),
  })).filter(g => g.items.length > 0);
  const quickAccess = QUICK_ACCESS.map(item => ({
    ...item, nav: visible.find(n => n.to === item.to),
  })).filter(item => item.nav);
  const activeGroup = groups.find(g => g.items.some(item =>
    location.pathname === item.to || location.pathname.startsWith(`${item.to}/`)
  ))?.name;

  useEffect(() => {
    if (activeGroup) setCollapsedGroups(current => current.filter(name => name !== activeGroup));
  }, [activeGroup]);

  return (
    <aside
      className="flex flex-col h-full w-[270px] shrink-0 text-white print:hidden"
      style={{ background: 'linear-gradient(180deg, #1a1440 0%, #0d0a24 100%)' }}
    >
      <div className="flex items-center gap-3 px-5 pt-5 pb-4">
        <div className="relative">
          <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-violet-500 via-indigo-500 to-sky-400 flex items-center justify-center shadow-lg shadow-violet-900/50">
            <Globe size={21} strokeWidth={2.2} />
          </div>
          <span className="absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full bg-emerald-400 border-[2.5px] border-[#17123c]" />
        </div>
        <div>
          <div className="font-display font-extrabold text-[17px] tracking-wide leading-none">NEXFIX</div>
          <div className="flex items-center gap-1 text-[10px] font-semibold tracking-[0.14em] text-[#8f93bd] mt-1.5">
            <Sparkles size={10} className="text-violet-400" /> POS &middot; V3.1
          </div>
        </div>
      </div>

      <nav className="flex-1 overflow-y-auto sidebar-scroll px-3 pb-4" aria-label="Main navigation">
        <button
          type="button"
          onClick={() => window.dispatchEvent(new Event('nexfix:open-palette'))}
          className="mb-3 flex w-full items-center gap-2 rounded-xl border border-white/10 bg-white/[0.06] px-3 py-2.5 text-left text-xs font-semibold text-[#c6c9e7] transition-colors hover:bg-white/[0.11] hover:text-white focus:outline-none focus:ring-2 focus:ring-violet-300/60"
          aria-label="Search pages and products (Ctrl+K)"
        >
          <Search size={15} className="shrink-0 text-[#a5a9d4]" />
          <span className="flex-1">Find a page or item</span>
          <kbd className="rounded border border-white/10 bg-black/20 px-1.5 py-0.5 text-[9px] text-[#a5a9d4]">Ctrl K</kbd>
        </button>

        {quickAccess.length > 0 && (
          <section className="mb-4" aria-label="Quick access">
            <div className="px-3 pb-2 text-[10px] font-bold uppercase tracking-[0.16em] text-[#7f83ad]">Quick access</div>
            <div className="grid grid-cols-2 gap-1.5">
              {quickAccess.map(({ to, label, nav }) => (
                <NavLink
                  key={to}
                  to={to}
                  onClick={onNavigate}
                  title={nav?.label}
                  className={({ isActive }) => `flex min-h-9 items-center gap-2 rounded-lg border px-2.5 py-2 text-[11px] font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-violet-300/60 ${isActive ? 'border-violet-300/40 bg-violet-500/25 text-white' : 'border-white/[0.06] bg-white/[0.04] text-[#b9bce0] hover:bg-white/[0.10] hover:text-white'}`}
                >
                  {nav?.icon && <nav.icon size={14} className="shrink-0 text-violet-300" />}
                  <span className="truncate">{label}</span>
                </NavLink>
              ))}
            </div>
          </section>
        )}

        {groups.map(g => {
          const isExpanded = !collapsedGroups.includes(g.name);
          return (
            <section key={g.name} className="mb-1.5">
              <button
                type="button"
                onClick={() => setCollapsedGroups(current =>
                  current.includes(g.name) ? current.filter(name => name !== g.name) : [...current, g.name]
                )}
                aria-expanded={isExpanded}
                aria-controls={`nav-group-${g.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
                className="flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left transition-colors hover:bg-white/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300/60"
              >
                {isExpanded ? <ChevronDown size={14} className="shrink-0 text-violet-300" /> : <ChevronRight size={14} className="shrink-0 text-[#8f93bd]" />}
                <span className="flex-1 text-[10px] font-bold uppercase tracking-[0.14em] text-[#9da2ca]">{g.name}</span>
                <span className="rounded-full bg-white/[0.07] px-1.5 py-0.5 text-[9px] font-semibold text-[#9da2ca]">{g.items.length}</span>
                {g.name === 'Administration' && (
                  <span className="text-[9px] font-bold bg-amber-400/15 text-amber-400 border border-amber-400/30 rounded px-1.5 py-0.5 tracking-wider">ADMIN</span>
                )}
              </button>
              <div
                id={`nav-group-${g.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`}
                hidden={!isExpanded}
                className="space-y-1 pb-1"
              >
                  {g.items.map(item => (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      end={item.to === '/'}
                      onClick={onNavigate}
                      className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}
                    >
                      {({ isActive }) => (
                        <>
                          <span className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 transition-colors ${
                            isActive ? 'bg-gradient-to-br from-violet-500 to-indigo-600 text-white shadow-md shadow-violet-950/60' : 'bg-white/[0.06] text-[#9aa0cd]'
                          }`}>
                            <item.icon size={16} strokeWidth={2.1} />
                          </span>
                          <span className="flex-1 truncate">{item.label}</span>
                          {item.to === '/inventory' && lowStock > 0 && (
                            <span className="text-[10px] font-bold bg-amber-400/15 text-amber-400 rounded-full px-1.5 py-0.5 num">{lowStock}</span>
                          )}
                          {item.to === '/sales' && pendingReverseCount > 0 && (
                            <span className="text-[10px] font-extrabold bg-amber-400 text-[#17123c] rounded-full min-w-5 h-5 px-1.5 flex items-center justify-center num shadow-sm" title="Pending bill reverse approvals">
                              {pendingReverseCount > 99 ? '99+' : pendingReverseCount}
                            </span>
                          )}
                          {isActive && <span className="w-1.5 h-1.5 rounded-full bg-violet-300 shrink-0" />}
                        </>
                      )}
                    </NavLink>
                  ))}
              </div>
            </section>
          );
        })}
      </nav>

      <div className="px-3 pb-3 space-y-3">
        <div className="grid grid-cols-2 gap-2 bg-black/25 rounded-xl p-1.5 border border-white/[0.06]">
          {(['admin', 'cashier'] as const).map(r => {
            const locked = r === 'admin' && viewingAs === 'cashier';
            return (
              <button
                key={r}
                onClick={() => {
                  if ((r === 'admin' && viewingAs === 'cashier') || (r === 'cashier' && viewingAs === 'admin')) {
                    setAdminPrompt(true);
                  }
                }}
                className={`relative flex items-center justify-center gap-1.5 rounded-lg py-2 text-[11px] font-bold tracking-wider uppercase transition-all ${
                  viewingAs === r
                    ? r === 'admin'
                      ? 'bg-gradient-to-r from-violet-600 to-indigo-600 text-white shadow-md shadow-violet-950/50'
                      : 'bg-gradient-to-r from-emerald-500 to-teal-600 text-white shadow-md shadow-emerald-950/50'
                    : locked
                      ? 'text-[#c9a48a] hover:text-amber-300'
                      : 'text-[#8f93bd] hover:text-white'
                }`}
                title={locked ? 'Admin view is password protected' : undefined}
              >
                {viewingAs === r ? <Eye size={12} /> : locked ? <Lock size={12} /> : <EyeOff size={12} />}
                {r}
                {locked && (
                  <span className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-amber-400 text-[#17123c] flex items-center justify-center shadow">
                    <Lock size={9} strokeWidth={3} />
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="bg-black/30 border border-white/[0.07] rounded-2xl p-3.5">
          <div className="flex items-center gap-3">
            <Avatar name={user?.name || 'U'} size={38} />
            <div className="min-w-0">
              <div className="text-[13px] font-bold text-white truncate">{user?.name}</div>
              <div className="text-[11px] text-[#8f93bd] truncate">{user?.email}</div>
            </div>
          </div>
          <div className="mt-2.5">
            <span className={`badge ${viewingAs === 'admin'
              ? 'bg-violet-500/15 text-violet-300 border border-violet-400/30'
              : 'bg-emerald-500/15 text-emerald-300 border border-emerald-400/30'}`}>
              <ShieldCheck size={11} /> {viewingAs.toUpperCase()}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={() => { signOut(true); navigate('/login'); }}
            className="min-w-0 rounded-xl border border-emerald-300/40 bg-gradient-to-r from-emerald-400 via-emerald-500 to-emerald-700 px-2 py-2.5 text-white shadow-md shadow-emerald-950/25 transition-all duration-150 hover:brightness-105 hover:border-emerald-200/80 hover:shadow-lg active:brightness-95 focus:outline-none focus:ring-2 focus:ring-emerald-300/60"
            title="Sign out of the current POS account"
          >
            <LogOut size={15} strokeWidth={2.5} className="mx-auto" />
            <span className="mt-1.5 block text-[10px] font-black tracking-[0.08em]">SIGN OUT</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const desktop = (window as Window & { nexfixDesktop?: { exitApp?: () => Promise<boolean> } }).nexfixDesktop;
              if (desktop?.exitApp) void desktop.exitApp();
              else window.close();
            }}
            className="min-w-0 rounded-xl border border-red-400/40 bg-gradient-to-r from-red-400 via-red-500 to-red-700 px-2 py-2.5 text-white shadow-md shadow-red-950/25 transition-all duration-150 hover:brightness-105 hover:border-red-300/80 hover:shadow-lg active:brightness-95 focus:outline-none focus:ring-2 focus:ring-red-300/70"
            title="Close Nexfix POS"
          >
            <X size={15} strokeWidth={2.5} className="mx-auto" />
            <span className="mt-1.5 block text-[10px] font-black tracking-[0.08em]">EXIT POS</span>
          </button>
        </div>
      </div>
    </aside>
  );
}

const MAX_ATTEMPTS = 3;
const LOCKOUT_SECS = 30;
const IDLE_SECS = 30;

function AdminUnlockModal() {
  const { adminPrompt, setAdminPrompt, switchRole, logAudit, user } = usePOS();
  const [pin, setPin] = useState('');
  const [cashierEmail, setCashierEmail] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [error, setError] = useState('');
  const [attempts, setAttempts] = useState(0);
  const [busy, setBusy] = useState(false);
  const [shakeKey, setShakeKey] = useState(0);
  const [lockUntil, setLockUntil] = useState<number | null>(null);
  const [now, setNow] = useState(() => new Date().getTime());
  const idleRef = useRef<number | undefined>(undefined);

  const lockSecsLeft = lockUntil ? Math.max(0, Math.ceil((lockUntil - now) / 1000)) : 0;

  const reset = useCallback(() => {
    setPin(''); setCashierEmail(''); setError(''); setAttempts(0); setBusy(false); setLockUntil(null); setShowPin(false);
  }, []);

  const close = useCallback((reason?: 'timeout') => {
    if (reason === 'timeout') {
      logAudit('TIMEOUT', 'Auth', user?.role === 'admin' ? 'Cashier sign-in prompt timed out — stayed in ADMIN mode' : 'Admin unlock prompt timed out — stayed in CASHIER mode');
    }
    setAdminPrompt(false);
  }, [logAudit, setAdminPrompt, user?.role]);

  useEffect(() => {
    if (!adminPrompt) { reset(); return; }
    const tick = setInterval(() => setNow(Date.now()), 500);
    idleRef.current = window.setTimeout(() => close('timeout'), IDLE_SECS * 1000);
    return () => { clearInterval(tick); if (idleRef.current) clearTimeout(idleRef.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adminPrompt]);

  const armIdle = () => {
    if (idleRef.current) clearTimeout(idleRef.current);
    idleRef.current = window.setTimeout(() => close('timeout'), IDLE_SECS * 1000);
  };

  useEffect(() => {
    if (lockUntil && lockSecsLeft === 0) { setLockUntil(null); setError(''); }
  }, [lockSecsLeft, lockUntil]);

  const tryUnlock = async () => {
    if (!pin || busy || lockSecsLeft > 0) return;
    setBusy(true); setError('');
    try {
      const res = user?.role === 'admin'
          ? await switchRole('cashier', pin, cashierEmail)
          : await switchRole('admin', pin);
      if (res.ok) { setAdminPrompt(false); return; }
      armIdle();
      const n = attempts + 1;
      setShakeKey(k => k + 1);
      setPin('');
      if (n >= MAX_ATTEMPTS) {
        setAttempts(0);
        setLockUntil(Date.now() + LOCKOUT_SECS * 1000);
        logAudit('LOCKOUT', 'Auth', `${user?.role === 'admin' ? 'CASHIER sign-in' : 'ADMIN unlock'} locked ${LOCKOUT_SECS}s after ${MAX_ATTEMPTS} failed attempts`);
        setError('Too many failed attempts');
      } else {
        setAttempts(n);
        setError(res.error || (user?.role === 'admin' ? 'Incorrect cashier email or password' : 'Incorrect admin unlock credential'));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={adminPrompt}
      onClose={() => close()}
      title={user?.role === 'admin' ? 'Cashier sign-in required' : 'Admin access required'}
      sub={user?.role === 'admin' ? 'Authenticate the cashier account before switching the active POS session' : 'The ADMIN role is password protected'}
      locked
    >
      <motion.div
        key={shakeKey}
        animate={shakeKey ? { x: [0, -9, 9, -6, 6, 0] } : { x: 0 }}
        transition={{ duration: 0.4 }}
      >
        <div className="flex items-center gap-3.5 rounded-2xl bg-violet-500/[0.07] border border-violet-500/20 p-4 mb-4">
          <span className="w-12 h-12 rounded-2xl bg-gradient-to-br from-violet-500 to-indigo-600 text-white flex items-center justify-center shadow-lg shadow-violet-600/30 shrink-0">
            <LockKeyhole size={20} />
          </span>
          <div>
            <p className="text-[13px] font-bold text-ink">{user?.role === 'admin' ? 'Sign in as Cashier' : 'Confirm Admin Access'}</p>
            <p className="text-[11.5px] text-sub mt-0.5">
              {user?.role === 'admin' ? <>The administrator session stays active until the cashier credentials are verified. All attempts are recorded in the audit log.</> : <>Cashier access is <b className="text-violet-500">suspended</b> while this prompt is open. All attempts are recorded in the audit log.</>}
            </p>
          </div>
        </div>

        <div className="space-y-3.5">
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-[11px] font-bold tracking-wider uppercase text-sub">{user?.role === 'admin' ? 'Cashier email and password' : 'Admin unlock PIN or admin login password'}</span>
              <span className="flex items-center gap-1" title={`${MAX_ATTEMPTS} attempts before a ${LOCKOUT_SECS}s lockout`}>
                {[0, 1, 2].map(i => (
                  <span key={i} className={`w-2 h-2 rounded-full transition-colors ${i < attempts ? 'bg-rose-500' : 'bg-line'}`} />
                ))}
                <span className="text-[9.5px] text-faint font-semibold ml-1">{attempts}/{MAX_ATTEMPTS}</span>
              </span>
            </div>
            <div className="relative">
              <Lock size={15} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-faint pointer-events-none" />
              {user?.role === 'admin' && (
                <input
                  type="text"
                  inputMode="email"
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  className="input pl-9 pr-3 !py-3 mb-2"
                  placeholder="Cashier email"
                  value={cashierEmail}
                  autoFocus
                  disabled={lockSecsLeft > 0}
                  onChange={e => { setCashierEmail(e.target.value); setError(''); armIdle(); }}
                />
              )}
              <input
                type={showPin ? 'text' : 'password'}
                className="input pl-9 pr-10 !py-3 font-mono tracking-widest"
                placeholder={user?.role === 'admin' ? 'Cashier password' : 'Admin unlock PIN or password'}
                value={pin}
                autoFocus={user?.role !== 'admin'}
                disabled={lockSecsLeft > 0}
                onChange={e => { setPin(e.target.value); setError(''); armIdle(); }}
                onKeyDown={e => { if (e.key === 'Enter') tryUnlock(); }}
              />             <button type="button" onClick={() => setShowPin(s => !s)} className="absolute right-3 top-1/2 -translate-y-1/2 text-faint hover:text-ink" disabled={lockSecsLeft > 0}>
                {showPin ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </div>
          </div>

          <AnimatePresence mode="wait">
            {lockSecsLeft > 0 ? (
              <motion.div key="lockout" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="flex items-center gap-2 rounded-xl bg-rose-500/10 border border-rose-500/25 px-3.5 py-2.5 text-[13px] font-semibold text-rose-500">
                <ShieldAlert size={15} /> Locked — try again in <span className="num font-extrabold">{lockSecsLeft}s</span>
              </motion.div>
            ) : error ? (
              <motion.p key="err" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="flex items-center gap-1.5 text-[13px] font-semibold text-rose-500">
                <AlertCircle size={14} /> {error} — staying in CASHIER mode{attempts > 0 ? ` (${MAX_ATTEMPTS - attempts} attempt${MAX_ATTEMPTS - attempts === 1 ? '' : 's'} left)` : ''}
              </motion.p>
            ) : null}
          </AnimatePresence>

          <div className="flex gap-2.5 pt-1">
            <button className="btn btn-primary flex-1 !py-3" onClick={tryUnlock} disabled={!pin || busy || lockSecsLeft > 0 || (user?.role === 'admin' && !cashierEmail.trim())}>
              {busy ? <Loader2 size={16} className="animate-spin" /> : <ShieldCheck size={16} />}
              Confirm Password
            </button>
            <button className="btn btn-soft" onClick={() => close()}>Cancel</button>
          </div>
          <p className="text-[10.5px] text-faint text-center">{user?.role === 'admin' ? 'Enter the active cashier account email and password.' : 'No default admin unlock credential is shipped. Use the administrator password initially, then set a separate PIN in Settings.'}</p>
        </div>
      </motion.div>
    </Modal>
  );
}

export default function AppLayout() {
  const { user, viewingAs, state, toggleTheme, dark, adminPrompt, connectivity, ready, flushLocalPersistence, refreshPOS, refreshBackupMeta, unlockSession, sensitiveAdminPrompt, resolveSensitiveAdmin, cancelSensitiveAdmin, confirmSensitiveAdmin } = usePOS();
  const location = useLocation();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);
  const mobileDrawerRef = useRef<HTMLDivElement | null>(null);
  const mobileMenuButtonRef = useRef<HTMLButtonElement | null>(null);
  const mobileDrawerWasOpenRef = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshDone, setRefreshDone] = useState(false);
  const [sessionLocked, setSessionLocked] = useState(false);
  const [unlockCredential, setUnlockCredential] = useState('');
  const [unlockError, setUnlockError] = useState('');
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [unlockAttempts, setUnlockAttempts] = useState(0);
  const [unlockLockedUntil, setUnlockLockedUntil] = useState(0);
  const [unlockNow, setUnlockNow] = useState(() => new Date().getTime());
  const [sensitiveCredential, setSensitiveCredential] = useState('');
  const [sensitiveError, setSensitiveError] = useState('');
  const [sensitiveBusy, setSensitiveBusy] = useState(false);
  const [cloudActivity, setCloudActivity] = useState(getCloudActivityState);
  const [syncManagerState, setSyncManagerState] = useState(getSyncManagerState);
  const [cloudDetailsOpen, setCloudDetailsOpen] = useState(false);
  const lastActivityRef = useRef(Date.now());

  const title = TITLES.find(([re]) => re.test(location.pathname))?.[1] || 'Dashboard';
  const lowStock = useMemo(
    () => state.products.filter(p => p.active && p.stock <= p.reorderLevel),
    [state.products],
  );
  const pendingReverseCount = useMemo(
    () => (state.reverseRequests || []).filter(r => r.status === 'pending').length,
    [state.reverseRequests],
  );

  const cloudScope = getCloudActivityScope();
  const cloudSyncPresentation = deriveCloudSyncPresentation({
    activeTransfers: cloudActivity.active,
    lastError: cloudActivity.lastError || syncManagerState.lastError,
    lastSuccessAt: cloudActivity.lastSuccessAt,
    lastSuccessOperation: cloudActivity.lastSuccessOperation,
    operations: cloudActivity.operations,
    pending: syncManagerState.pending,
    syncStatus: syncManagerState.status,
    connectivity,
    hasCloudScope: Boolean(cloudScope),
  });
  const cloudSyncActive = cloudSyncPresentation.phase === 'syncing';
  const cloudSyncComplete = cloudSyncPresentation.phase === 'synced';
  const cloudSyncBadgeTone = cloudSyncComplete ? 'synced' : cloudSyncActive ? 'syncing' : syncManagerState.status === 'retrying' ? 'retrying' : 'unsynced';
  const cloudSyncBadgeLabel = cloudSyncPresentation.badgeLabel;
  const cloudStatusLabel = cloudSyncPresentation.statusLabel;
  const cloudSyncTitle = cloudSyncPresentation.title;
  const cloudLastSuccessAt = cloudActivity.lastSuccessAt
    ? new Date(cloudActivity.lastSuccessAt).toLocaleString()
    : null;
  const cloudLastIssue = cloudActivity.lastError || syncManagerState.lastError;
  const showRetryCloudSync = syncManagerState.status !== 'conflict'
    && (syncManagerState.pending > 0 || syncManagerState.status === 'error' || syncManagerState.status === 'retrying');
  const canRetryCloudSync = connectivity === 'online'
    && syncManagerState.status !== 'conflict'
    && syncManagerState.status !== 'syncing'
    && !cloudSyncActive
    && showRetryCloudSync;

  useEffect(() => {
    const stopActivity = subscribeCloudActivity(setCloudActivity);
    const stopSyncManager = subscribeSyncManager(setSyncManagerState);
    let active = true;
    let authChangeVersion = 0;
    const applyCloudUser = (userId: string | null) => {
      const shopId = getCloudShopId();
      void setCloudActivityScope(shopId && userId ? { shopId, userId } : null);
    };
    const refreshScope = () => {
      if (!supabase) { applyCloudUser(null); return; }
      const requestVersion = authChangeVersion;
      void supabase.auth.getSession().then(({ data, error }) => {
        if (active && requestVersion === authChangeVersion) applyCloudUser(error ? null : data.session?.user.id || null);
      }).catch(() => { if (active && requestVersion === authChangeVersion) applyCloudUser(null); });
    };
    const authListener = supabase?.auth.onAuthStateChange((_event, session) => {
      authChangeVersion += 1;
      applyCloudUser(session?.user.id || null);
    });
    window.addEventListener('nexfix:cloud-shop-changed', refreshScope);
    refreshScope();
    return () => {
      active = false;
      window.removeEventListener('nexfix:cloud-shop-changed', refreshScope);
      authListener?.data.subscription.unsubscribe();
      stopActivity();
      stopSyncManager();
      void setCloudActivityScope(null);
    };
  }, []);

  useEffect(() => {
    if (!cloudDetailsOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setCloudDetailsOpen(false);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [cloudDetailsOpen]);


  useEffect(() => { setMobileOpen(false); }, [location.pathname]);
  useEffect(() => {
    if (!mobileOpen) {
      if (mobileDrawerWasOpenRef.current) {
        mobileDrawerWasOpenRef.current = false;
        const trigger = mobileMenuButtonRef.current;
        if (trigger?.isConnected && trigger.getClientRects().length > 0) trigger.focus();
      }
      return;
    }

    mobileDrawerWasOpenRef.current = true;
    const drawer = mobileDrawerRef.current;
    const getFocusable = () => Array.from(
      drawer?.querySelectorAll<HTMLElement>('a[href], button:not([disabled])') || [],
    ).filter(element => element.getClientRects().length > 0);
    getFocusable()[0]?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMobileOpen(false);
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = getFocusable();
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileOpen]);
  const retryingExitBackupRef = useRef(false);

  const retryPendingExitBackup = useCallback(async () => {
    if (!ready || !user || typeof navigator === 'undefined' || !navigator.onLine || retryingExitBackupRef.current) return;
    retryingExitBackupRef.current = true;
    try {
      const meta = await idbGetMeta();
      const pending = meta.pendingOfflineExitSnapshot;
      if (!pending) return;
      let pendingCloud = pending.pendingCloud;
      let pendingDrive = pending.pendingDrive;
      let cloudRetryConfirmed = false;
      let driveRetryConfirmed = false;
      let lastError = '';
      // Both remote retries must use one immutable POS snapshot; if it changes, keep both services pending.
      const retrySnapshot = await flushLocalPersistence();
      if (!retrySnapshot) throw new Error('The current POS state could not be verified before retrying pending backups.');

      if (pendingCloud && !supabase) lastError = 'Cloud service is not configured for the pending retry.';
      if (pendingDrive && (!isGoogleSyncEnabled() || !getGoogleScriptUrl()
        || getLocalShopId() !== pending.shopId || !hasRecoveryKey(pending.shopId))) {
        lastError = [lastError, 'Google Drive is not configured or the original shop Recovery Key is unavailable.'].filter(Boolean).join(' | ');
      }

      if (pendingCloud && (!pending.cloudShopId || getCloudShopId() !== pending.cloudShopId)) {
        lastError = 'Cloud retry paused: the original shop identity cannot be verified. Sign in to the original Cloud shop; no backup was sent to another shop.';
      } else if (pendingCloud && supabase) {
        try {
          const auth = await supabase.auth.getSession();
          if (!auth.error && auth.data.session && getCloudShopId() === pending.cloudShopId) {
            const sync = await withSafeExitTimeout(flushCloudSyncForExit(retrySnapshot, pending.cloudShopId), SAFE_EXIT_CLOUD_TIMEOUT_MS, 'Cloud backup retry');
            if (getCloudShopId() !== pending.cloudShopId) throw new Error('Cloud shop changed during retry. The pending backup remains paused to prevent cross-shop upload.');
            const queue = await idbListQueue();
            if (sync.status === 'synced' && sync.pending === 0 && queue.length === 0) {
              pendingCloud = false;
              cloudRetryConfirmed = true;
            }
            else lastError = sync.lastError || 'Cloud has not confirmed the pending offline-exit backup yet.';
          } else {
            lastError = auth.error?.message || 'Cloud sign-in or shop binding is not ready for the pending retry.';
          }
        } catch (error) {
          lastError = error instanceof Error ? error.message : 'Cloud pending backup retry failed.';
        }
      }

      if (pendingDrive && isGoogleSyncEnabled() && getGoogleScriptUrl()
        && getLocalShopId() === pending.shopId && hasRecoveryKey(pending.shopId)) {
        try {
          const drive = await withSafeExitTimeout(downloadBackup(retrySnapshot, 'auto', { download: false, cloud: true, expectedShopId: pending.shopId }), SAFE_EXIT_DRIVE_TIMEOUT_MS, 'Google Drive backup retry');
          if (getLocalShopId() !== pending.shopId) throw new Error('Drive shop identity changed during retry. The pending backup remains paused.');
          if (drive.cloud) {
            pendingDrive = false;
            driveRetryConfirmed = true;
          }
          else lastError = [lastError, drive.error || 'Google Drive has not confirmed the pending offline-exit backup yet.'].filter(Boolean).join(' | ');
        } catch (error) {
          lastError = [lastError, error instanceof Error ? error.message : 'Google Drive pending backup retry failed.'].filter(Boolean).join(' | ');
        }
      }

      const afterRetrySnapshot = await flushLocalPersistence();
      const afterRetryQueue = await idbListQueue();
      if (!afterRetrySnapshot || afterRetrySnapshot !== retrySnapshot || afterRetryQueue.length > 0) {
        pendingCloud = true;
        pendingDrive = true;
        lastError = 'POS data or pending operations changed during backup retry. Both online backups remain pending.';
      }
      if (cloudRetryConfirmed && getCloudShopId() !== pending.cloudShopId) {
        pendingCloud = true;
        lastError = [lastError, 'Cloud shop changed after upload confirmation. Cloud backup remains pending for the original shop.'].filter(Boolean).join(' | ');
      }
      if (driveRetryConfirmed && getLocalShopId() !== pending.shopId) {
        pendingDrive = true;
        lastError = [lastError, 'Drive shop identity changed after upload confirmation; switch back to the original shop before retrying.'].filter(Boolean).join(' | ');
      }
      if (pendingCloud && pending.cloudShopId && getCloudShopId() !== pending.cloudShopId) {
        lastError = [lastError, 'Cloud shop changed during retry. Cloud backup remains pending for the original shop.'].filter(Boolean).join(' | ');
      }
      if (pendingDrive && getLocalShopId() !== pending.shopId) {
        lastError = [lastError, 'Drive shop identity changed; switch back to the original shop before retrying.'].filter(Boolean).join(' | ');
      }

      // Merge inside one IndexedDB transaction so an Admin's concurrent
      // Cloud-shop binding or a newer Safe Exit snapshot cannot be overwritten.
      await idbUpdateMetaStrict(current => {
        const latestPending = current.pendingOfflineExitSnapshot;
        if (!latestPending || latestPending.snapshotId !== pending.snapshotId) return current;
        if (!pendingCloud && !pendingDrive) {
          return { ...current, pendingOfflineExitSnapshot: undefined };
        }
        return {
          ...current,
          pendingOfflineExitSnapshot: {
            ...latestPending,
            pendingCloud,
            pendingDrive,
            lastAttemptAt: new Date().toISOString(),
            ...(lastError ? { lastError } : {}),
          },
        };
      });
      await refreshBackupMeta();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Pending offline-exit backup retry failed.';
      try {
        const meta = await idbGetMeta();
        const pending = meta.pendingOfflineExitSnapshot;
        if (pending) {
          await idbSetMetaStrict({
            pendingOfflineExitSnapshot: {
              ...pending,
              lastAttemptAt: new Date().toISOString(),
              lastError: message,
            },
          });
          await refreshBackupMeta();
        }
      } catch { /* keep the durable outbox untouched when its store is unavailable */ }
    } finally {
      retryingExitBackupRef.current = false;
    }
  }, [ready, user?.id, connectivity, flushLocalPersistence, refreshBackupMeta]);

  useEffect(() => {
    void retryPendingExitBackup();
    const onOnline = () => { void retryPendingExitBackup(); };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [retryPendingExitBackup]);

  useEffect(() => {
    const desktop = (window as Window & {
      nexfixDesktop?: {
        onExitRequest?: (listener: () => void) => () => void;
        exitBackupReady?: (backupConfirmed: boolean) => Promise<unknown>;
        cancelExitBackup?: () => Promise<unknown>;
      };
    }).nexfixDesktop;
    if (!desktop?.onExitRequest || !desktop.exitBackupReady) return;
    return desktop.onExitRequest(() => {
      void (async () => {
        let backupConfirmed = false;
        let exitInputLocked = false;
        let failure = 'POS exit was cancelled because backup could not be confirmed.';
        try {
          if (!ready) throw new Error('POS data is still loading from local storage. Wait until the POS is ready, then retry Exit.');
          const online = typeof navigator !== 'undefined' && navigator.onLine;
          const shopId = getLocalShopId();
          const cloudShopIdAtStart = getCloudShopId();
          const recoveryKeyAvailable = Boolean(shopId && hasRecoveryKey(shopId));
          const recoveryMeta = await idbGetMeta();
          const activeRecoveryKey = shopId ? getRecoveryKey(shopId) : null;
          const recoveryKeyExported = Boolean(
            shopId && activeRecoveryKey
            && recoveryMeta.recoveryKeyExportedShopId === shopId
            && recoveryMeta.recoveryKeyExportedAt
            && Number.isFinite(Date.parse(recoveryMeta.recoveryKeyExportedAt))
            && recoveryMeta.recoveryKeyExportedHash
            && await sha256Hex(activeRecoveryKey) === recoveryMeta.recoveryKeyExportedHash,
          );
          // Freeze POS input while remote backups are running so the active shop cannot be switched mid-upload.
          document.documentElement.inert = true;
          exitInputLocked = true;

          let cloudConfirmed = false;
          let driveConfirmed = false;
          let cloudFailure = online ? 'Cloud sign-in or shop binding is not ready.' : 'Internet connection is offline.';
          let driveFailure = online ? 'Google Drive backup is not configured or did not confirm.' : 'Internet connection is offline.';
          let exitSnapshot: typeof state | null = null;
          let driveSnapshot: typeof state | null = null;

          if (online && supabase && cloudShopIdAtStart) {
            try {
              const auth = await supabase.auth.getSession();
              if (!auth.error && auth.data.session && getCloudShopId() === cloudShopIdAtStart) {
                exitSnapshot = await withSafeExitTimeout(syncStableExitSnapshot(
                  flushLocalPersistence,
                  snapshot => flushCloudSyncForExit(snapshot, cloudShopIdAtStart),
                ), SAFE_EXIT_CLOUD_TIMEOUT_MS, 'Cloud Safe Exit backup');
                if (getCloudShopId() !== cloudShopIdAtStart) throw new Error('Cloud shop changed during Safe Exit. Cloud confirmation is not valid for the original shop.');
                cloudConfirmed = true;
                cloudFailure = '';
              } else if (auth.error) cloudFailure = auth.error.message || 'Cloud session could not be verified.';
              else cloudFailure = 'Original Cloud shop identity is not selected or changed during Safe Exit.';
            } catch (error) {
              cloudFailure = error instanceof Error ? error.message : 'Cloud sync could not be confirmed.';
            }
          } else if (!supabase) cloudFailure = 'Cloud service is not configured.';
          else if (online && !cloudShopIdAtStart) cloudFailure = 'Original Cloud shop identity is unavailable.';

          if (online && isGoogleSyncEnabled() && getGoogleScriptUrl() && shopId && recoveryKeyAvailable) {
            try {
              if (getLocalShopId() !== shopId) throw new Error('Drive shop identity changed during Safe Exit. Switch back to the original shop before retrying.');
              const stateForDrive = exitSnapshot || await flushLocalPersistence();
              if (!stateForDrive) throw new Error('Latest POS state could not be saved locally before Google Drive backup.');
              driveSnapshot = stateForDrive;
              const backupStartedAt = Date.now();
              const drive = await withSafeExitTimeout(downloadBackup(stateForDrive, 'auto', { download: false, cloud: true, expectedShopId: shopId }), SAFE_EXIT_DRIVE_TIMEOUT_MS, 'Google Drive Safe Exit backup');
              if (!drive.cloud) throw new Error(drive.error || 'Google Drive did not confirm the encrypted backup.');
              if (getLocalShopId() !== shopId) throw new Error('Drive shop identity changed during upload. The confirmation is not valid for the original shop.');
              const meta = await idbGetMeta();
              const confirmedAt = Date.parse(meta.lastAutoBackupAt || '');
              if (!Number.isFinite(confirmedAt) || confirmedAt < backupStartedAt - 5000) {
                throw new Error('Google Drive upload returned, but its local success marker was not updated.');
              }
              driveConfirmed = true;
              driveFailure = '';
            } catch (error) {
              driveFailure = error instanceof Error ? error.message : 'Google Drive backup could not be confirmed.';
            }
          } else if (!online) driveFailure = 'Internet connection is offline.';
          else if (!recoveryKeyAvailable) driveFailure = 'The shop Recovery Key is unavailable.';

          if (cloudConfirmed && getCloudShopId() !== cloudShopIdAtStart) {
            cloudConfirmed = false;
            cloudFailure = 'Cloud shop identity changed during backup; retry is required for the original shop.';
          }
          if (driveConfirmed && getLocalShopId() !== shopId) {
            driveConfirmed = false;
            driveFailure = 'Drive shop identity changed during backup; retry is required for the original shop.';
          }
          const latestStateBeforeDecision = await flushLocalPersistence();
          const queueBeforeDecision = await idbListQueue();
          if (!latestStateBeforeDecision) throw new Error('The latest POS state could not be verified before Safe Exit.');
          if (cloudConfirmed && exitSnapshot && latestStateBeforeDecision !== exitSnapshot) {
            cloudConfirmed = false;
            cloudFailure = 'POS data changed after Cloud confirmation; Cloud backup must be retried.';
          }
          if (driveConfirmed && driveSnapshot && latestStateBeforeDecision !== driveSnapshot) {
            driveConfirmed = false;
            driveFailure = 'POS data changed after Google Drive confirmation; Drive backup must be retried.';
          }
          if (cloudConfirmed && queueBeforeDecision.length > 0) {
            cloudConfirmed = false;
            cloudFailure = 'Pending POS operations appeared after Cloud confirmation.';
          }
          if (driveConfirmed && getPendingBusinessQueueOperations(queueBeforeDecision).length > 0) {
            driveConfirmed = false;
            driveFailure = 'Pending business operations appeared after Google Drive confirmation.';
          }

          if (cloudConfirmed && driveConfirmed && exitSnapshot) {
            document.documentElement.inert = true;
            exitInputLocked = true;
            const afterState = await flushLocalPersistence();
            const afterQueue = await idbListQueue();
            if (!afterState || JSON.stringify(afterState) !== JSON.stringify(exitSnapshot) || afterQueue.length !== 0) {
              throw new Error('POS data or pending queue changed while Cloud/Drive backup was running. The POS is still open; retry Exit.');
            }
            // A fresh, confirmed pair of backups supersedes an older pending outbox
            // only when both saved shop identities match this exact exit.
            try {
              await idbUpdateMetaStrict(current => {
                const previousPending = current.pendingOfflineExitSnapshot;
                if (previousPending?.shopId === shopId && previousPending.cloudShopId === cloudShopIdAtStart) {
                  return { ...current, pendingOfflineExitSnapshot: undefined };
                }
                return current;
              });
              await refreshBackupMeta();
            } catch (error) {
              console.warn('[Safe Exit] Confirmed backups succeeded, but an older pending retry marker could not be cleared:', error);
            }
            backupConfirmed = true;
          } else {
            const previewState = await flushLocalPersistence();
            if (!previewState) throw new Error('The latest POS state could not be saved in IndexedDB. Keep the POS open and retry.');
            const previewQueue = await idbSaveRecoverySnapshot(previewState, 'strict');
            const previewStateAfter = await flushLocalPersistence();
            const previewQueueAfter = await idbListQueue();
            if (!previewQueue || !previewStateAfter
              || JSON.stringify(previewStateAfter) !== JSON.stringify(previewState)
              || JSON.stringify(previewQueueAfter) !== JSON.stringify(previewQueue)) {
              throw new Error('The latest POS state and sync queue could not be confirmed in IndexedDB. Keep the POS open and retry.');
            }

            if (!shopId || !recoveryKeyAvailable || !recoveryKeyExported) {
              throw new Error('Cloud and Google Drive did not both confirm. Offline Safe Exit requires an available shop Recovery Key and a previously read-back-verified RECOVERY_KEY.txt export. Export the key in Settings, then retry Exit.');
            }
            const pendingCount = getPendingBusinessQueueOperations(previewQueue).length;
            const details = [
              cloudFailure ? 'Cloud: ' + cloudFailure : '',
              driveFailure ? 'Google Drive: ' + driveFailure : '',
            ].filter(Boolean).join(' | ');
            // The Admin confirmation is a DOM modal, so temporarily re-enable the UI for that decision.
            document.documentElement.inert = false;
            exitInputLocked = false;
            const approved = await confirmSensitiveAdmin(
              'Cloud and Google Drive backup could not both be confirmed (' + details + '). Save a verified encrypted local recovery file and close POS? Pending business operations: ' + pendingCount + '.',
            );
            if (!approved) throw new Error('Admin did not confirm offline Safe Exit. POS remains open.');

            document.documentElement.inert = true;
            exitInputLocked = true;
            const latestState = await flushLocalPersistence();
            if (!latestState) throw new Error('The latest POS state could not be saved in IndexedDB.');
            const localQueue = await idbSaveRecoverySnapshot(latestState, 'strict');
            const stateAfterCapture = await flushLocalPersistence();
            const queueAfterCapture = await idbListQueue();
            if (!localQueue || !stateAfterCapture
              || JSON.stringify(stateAfterCapture) !== JSON.stringify(latestState)
              || JSON.stringify(queueAfterCapture) !== JSON.stringify(localQueue)) {
              throw new Error('POS data or sync queue changed during offline-exit preparation. Keep the POS open and retry.');
            }

            if (getLocalShopId() !== shopId) throw new Error('Shop Backup ID changed before local recovery save. Reconnect the original shop and retry.');
            const localBackup = await downloadBackup(latestState, 'manual', {
              download: true,
              cloud: false,
              recoveryQueue: localQueue,
            });
            if (!localBackup.local || localBackup.verified !== true
              || !localBackup.fileName || !localBackup.sha256 || !localBackup.size) {
              throw new Error(localBackup.error || 'Verified encrypted local recovery backup was not saved. POS remains open.');
            }

            if (getLocalShopId() !== shopId) throw new Error('Shop Backup ID changed while saving the local recovery file. The file cannot be confirmed for the original shop.');
            const afterSaveState = await flushLocalPersistence();
            const afterSaveQueue = await idbListQueue();
            if (!afterSaveState || JSON.stringify(afterSaveState) !== JSON.stringify(latestState)
              || JSON.stringify(afterSaveQueue) !== JSON.stringify(localQueue)) {
              throw new Error('POS data or sync queue changed while saving the local recovery file. POS remains open; retry Safe Exit.');
            }

            const savedAt = new Date().toISOString();
            await idbSetMetaStrict({
              pendingOfflineExitSnapshot: {
                snapshotId: crypto.randomUUID(),
                savedAt,
                fileName: localBackup.fileName,
                sha256: localBackup.sha256,
                shopId,
                cloudShopId: cloudShopIdAtStart || undefined,
                pendingCloud: !cloudConfirmed,
                pendingDrive: !driveConfirmed,
                pendingQueueCount: localQueue.length,
                lastError: [cloudFailure, driveFailure].filter(Boolean).join(' | ') || undefined,
              },
            });
            backupConfirmed = true;
          }
        } catch (error) {
          failure = error instanceof Error ? error.message : failure;
        } finally {
          try {
            const accepted = await desktop.exitBackupReady?.(backupConfirmed);
            if (accepted === false) {
              backupConfirmed = false;
              failure = 'The main process did not accept the POS exit confirmation. Keep the POS open and retry Exit.';
              try { await desktop.cancelExitBackup?.(); } catch { /* main process may already be unavailable */ }
            }
          } catch (error) {
            backupConfirmed = false;
            failure = error instanceof Error
              ? 'POS exit confirmation failed: ' + error.message + '. Keep the POS open and retry Exit.'
              : 'POS exit confirmation failed. Keep the POS open and retry Exit.';
            try { await desktop.cancelExitBackup?.(); } catch { /* main process may already be unavailable */ }
          }
          if (exitInputLocked && !backupConfirmed) document.documentElement.inert = false;
          if (!backupConfirmed) window.alert(failure);
        }
      })();
    });
  }, [ready, flushLocalPersistence, confirmSensitiveAdmin]);

  useEffect(() => {
    lastActivityRef.current = Date.now();
    setSessionLocked(false);
    setUnlockCredential('');
    setUnlockError('');
    setUnlockAttempts(0);
    setUnlockLockedUntil(0);
  }, [user?.id]);

  useEffect(() => {
    if (!user || state.settings.securityIdleLockEnabled === false) return;
    lastActivityRef.current = Date.now();
    const configured = Number(state.settings.securityIdleMinutes);
    const minutes = Number.isFinite(configured) ? Math.min(1440, Math.max(1, configured)) : 10;
    const timeoutMs = minutes * 60 * 1000;
    const markActivity = () => { if (!sessionLocked) lastActivityRef.current = Date.now(); };
    const events = ['pointerdown', 'keydown', 'touchstart', 'mousemove', 'wheel'];
    events.forEach(event => window.addEventListener(event, markActivity, { passive: true }));
    const timer = window.setInterval(() => {
      if (!sessionLocked && Date.now() - lastActivityRef.current >= timeoutMs) {
        setSessionLocked(true);
        setUnlockCredential('');
        setUnlockError('');
      }
    }, 1000);
    return () => {
      events.forEach(event => window.removeEventListener(event, markActivity));
      window.clearInterval(timer);
    };
  }, [user?.id, state.settings.securityIdleLockEnabled, state.settings.securityIdleMinutes, sessionLocked]);

  const unlockSecondsLeft = Math.max(0, Math.ceil((unlockLockedUntil - unlockNow) / 1000));

  useEffect(() => {
    if (!unlockLockedUntil) return;
    const timer = window.setInterval(() => setUnlockNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [unlockLockedUntil]);

  useEffect(() => {
    if (unlockLockedUntil && unlockSecondsLeft === 0) {
      setUnlockLockedUntil(0);
      setUnlockAttempts(0);
      setUnlockError('');
    }
  }, [unlockLockedUntil, unlockSecondsLeft]);

  const handleUnlock = () => {
    if (unlockBusy || !unlockCredential || unlockSecondsLeft > 0) return;
    setUnlockBusy(true);
    setUnlockError('');
    try {
      if (unlockSession(unlockCredential)) {
        setSessionLocked(false);
        setUnlockCredential('');
        setUnlockAttempts(0);
        setUnlockLockedUntil(0);
        lastActivityRef.current = Date.now();
      } else {
        const nextAttempts = unlockAttempts + 1;
        setUnlockCredential('');
        if (nextAttempts >= 3) {
          setUnlockAttempts(0);
          setUnlockLockedUntil(Date.now() + 30_000);
          setUnlockError('Too many failed unlock attempts. Try again in 30 seconds.');
        } else {
          setUnlockAttempts(nextAttempts);
          setUnlockError('Incorrect password or admin unlock password.');
        }
      }
    } finally { setUnlockBusy(false); }
  };

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshDone(false);
    try {
      await refreshPOS();
      setRefreshDone(true);
      window.setTimeout(() => setRefreshDone(false), 1400);
    } finally {
      window.setTimeout(() => setRefreshing(false), 450);
    }
  };

  if (!user) return null;

  return (
    <div className="flex h-screen overflow-hidden bg-base">
      <div inert={sessionLocked ? true : undefined} aria-hidden={sessionLocked} className={sessionLocked ? 'pointer-events-none select-none blur-[5px] saturate-[0.65]' : 'contents'}>
      <div
        inert={adminPrompt ? true : undefined}
        aria-hidden={adminPrompt}
        className={`flex h-full w-full transition-all duration-300 ${adminPrompt ? 'pointer-events-none select-none blur-[6px] saturate-[0.65] scale-[0.992] opacity-70' : ''}`}
      >
      <div className="hidden lg:block h-full" inert={mobileOpen ? true : undefined} aria-hidden={mobileOpen}><Sidebar /></div>
      {mobileOpen && (
        <div className="lg:hidden fixed inset-0 z-50 flex" role="dialog" aria-modal="true" aria-label="Navigation menu">
          <button type="button" tabIndex={-1} aria-hidden="true" className="absolute inset-0 bg-black/60" onClick={() => setMobileOpen(false)} aria-label="Close navigation menu" />
          <div ref={mobileDrawerRef} className="relative h-full">
            <Sidebar id="mobile-navigation-drawer" onNavigate={() => setMobileOpen(false)} />
            <button type="button" className="absolute top-4 -right-11 icon-btn !bg-black/40 !text-white" onClick={() => setMobileOpen(false)} aria-label="Close navigation menu" title="Close navigation menu"><X size={18} /></button>
          </div>
        </div>
      )}

      <div className="flex-1 flex flex-col min-w-0" inert={mobileOpen ? true : undefined} aria-hidden={mobileOpen}>
        <header className="shrink-0 h-16 bg-surface/85 backdrop-blur border-b border-line flex items-center gap-3 px-4 sm:px-6 z-20 print:hidden">
          <button ref={mobileMenuButtonRef} type="button" className="icon-btn lg:hidden" onClick={() => setMobileOpen(true)} aria-label="Menu" aria-haspopup="dialog" aria-expanded={mobileOpen} aria-controls={mobileOpen ? 'mobile-navigation-drawer' : undefined}><Menu size={18} /></button>
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-1 h-6 rounded-full bg-gradient-to-b from-violet-500 to-indigo-500" />
            <h1 className="font-display font-extrabold text-[15px] sm:text-[17px] text-ink truncate tracking-tight">{title}</h1>
          </div>
          <span className={`hidden sm:inline-flex badge ${viewingAs === 'admin' ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/30' : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30'}`}>
            <Eye size={11} /> VIEWING AS {viewingAs.toUpperCase()} <span className="w-px h-3 bg-current opacity-30" /> <EyeOff size={11} className="opacity-60" />
          </span>
          <div className="flex-1" />
          <span className={`hidden sm:inline-flex badge border ${connectivity === 'online' ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/25' : 'bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/25'}`}>
            <Wifi size={11} /> {connectivity === 'online' ? 'Online' : 'Offline'} <span className={`w-1.5 h-1.5 rounded-full ${connectivity === 'online' ? 'bg-emerald-500 blink' : 'bg-rose-500'}`} />
          </span>
          <div className="relative">
            <button
              type="button"
              aria-expanded={cloudDetailsOpen}
              aria-controls="nexfix-cloud-sync-details"
              aria-label={`${cloudSyncTitle}. Open cloud sync details`}
              onClick={() => setCloudDetailsOpen(open => !open)}
              className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-violet-500/50 ${cloudSyncBadgeTone === 'synced' ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' : cloudSyncBadgeTone === 'syncing' ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300' : cloudSyncBadgeTone === 'retrying' ? 'border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300' : 'border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-400'}`}
              title={cloudSyncTitle}
            >
              {cloudSyncActive ? <CloudUpload size={15} className="animate-pulse" /> : cloudSyncBadgeTone === 'retrying' ? <RefreshCw size={15} /> : cloudSyncComplete ? <CloudCheck size={15} /> : <Cloud size={15} />}
              <span className={`h-1.5 w-1.5 rounded-full ${cloudSyncBadgeTone === 'synced' ? 'bg-emerald-500' : cloudSyncBadgeTone === 'syncing' ? 'bg-amber-500 animate-pulse' : cloudSyncBadgeTone === 'retrying' ? 'bg-violet-500' : 'bg-rose-500'}`} />
              <span className="hidden md:inline">{cloudSyncBadgeLabel}</span>
              {syncManagerState.pending > 0 && <span className="num">{syncManagerState.pending}</span>}
            </button>
            {cloudDetailsOpen && (
              <div
                id="nexfix-cloud-sync-details"
                role="region"
                aria-label="Cloud sync details"
                className="absolute right-0 top-full z-50 mt-2 w-[min(22rem,calc(100vw-2rem))] rounded-2xl border border-line bg-surface p-4 text-ink shadow-2xl"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2 text-sm font-bold">
                    <Cloud size={16} /> Cloud sync details
                  </div>
                  <button type="button" className="icon-btn !h-7 !w-7" aria-label="Close cloud sync details" onClick={() => setCloudDetailsOpen(false)}>
                    <X size={14} />
                  </button>
                </div>
                <p className="mt-3 text-xs font-semibold text-ink" aria-live="polite">{cloudStatusLabel}</p>
                <dl className="mt-3 space-y-2.5 text-[11px]">
                  <div className="flex items-start justify-between gap-4">
                    <dt className="text-sub">Internet</dt>
                    <dd className="text-right font-semibold">{connectivity === 'online' ? 'Online (network detected)' : 'Offline'}</dd>
                  </div>
                  <div className="flex items-start justify-between gap-4">
                    <dt className="text-sub">Active transfer</dt>
                    <dd className="text-right font-semibold">{cloudSyncActive ? cloudActivity.operations.join(', ') || 'POS data' : 'None'}</dd>
                  </div>
                  <div className="flex items-start justify-between gap-4">
                    <dt className="text-sub">Waiting on this PC</dt>
                    <dd className="text-right font-semibold">{syncManagerState.pending}</dd>
                  </div>
                  {syncManagerState.pending > 0 && (
                    <div className="rounded-lg bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-700 dark:text-amber-300">
                      This is the full local queue on this PC, not only the currently selected Cloud shop. If an item belongs to another Cloud account/shop, sign in to its original account before retrying. The queue is kept and is never reassigned.
                    </div>
                  )}
                  <div className="flex items-start justify-between gap-4">
                    <dt className="text-sub">Last successful transfer</dt>
                    <dd className="max-w-[65%] text-right font-semibold">{cloudLastSuccessAt ? <>{cloudActivity.lastSuccessOperation || 'Cloud sync'} · {cloudLastSuccessAt}</> : 'No confirmed transfer recorded'}</dd>
                  </div>
                  {cloudLastIssue && (
                    <div className="rounded-lg bg-rose-500/10 px-2.5 py-2 text-[11px] text-rose-700 dark:text-rose-300">
                      <b>Latest issue:</b> {cloudLastIssue}
                    </div>
                  )}
                  {syncManagerState.status === 'conflict' && (
                    <div className="rounded-lg bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-700 dark:text-amber-300">
                      Conflict protection kept local changes safe. Review the conflicting data before retrying.
                    </div>
                  )}
                </dl>
                <div className="mt-4 flex items-center justify-between gap-3">
                  <span className="text-[10px] text-sub">The Internet indicator does not guarantee the cloud server is reachable.</span>
                  {showRetryCloudSync ? (
                    <button
                      type="button"
                      disabled={!canRetryCloudSync}
                      onClick={() => { void runSyncNow(); }}
                      className="shrink-0 rounded-lg border border-violet-500/30 bg-violet-500/10 px-3 py-2 text-[11px] font-bold text-violet-700 transition-colors hover:bg-violet-500/15 disabled:cursor-not-allowed disabled:opacity-40 dark:text-violet-300"
                    >
                      {syncManagerState.status === 'syncing' || cloudSyncActive ? 'Sending…' : syncManagerState.status === 'retrying' ? 'Retry now' : 'Retry sync'}
                    </button>
                  ) : syncManagerState.status === 'conflict' ? (
                    <span className="text-[10px] font-semibold text-amber-600 dark:text-amber-300">Review conflict first</span>
                  ) : cloudLastIssue ? (
                    <span className="text-[10px] text-sub">Retry the original action after checking the connection</span>
                  ) : (
                    <span className="text-[10px] text-sub">No retry needed</span>
                  )}
                </div>
              </div>
            )}
          </div>
          {!ready && <span className="hidden sm:inline-flex badge bg-amber-500/10 text-amber-600 border border-amber-500/25">Loading storage…</span>}
          <Clock />
          <button onClick={() => navigate('/inventory?low=1')} className={`badge !py-1.5 !px-3 transition-all hover:brightness-110 cursor-pointer ${lowStock.length > 0 ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/30' : 'bg-raised text-faint border border-line'}`} title={lowStock.length ? 'View low stock items' : 'All products well stocked'}>
            <Bell size={12} /><span className="num">{lowStock.length > 0 ? `${fmtNum(lowStock.length)} low-stock` : 'stock OK'}</span>
          </button>
          {user.role === 'admin' && pendingReverseCount > 0 && (
            <button
              type="button"
              onClick={() => navigate('/sales')}
              className="relative inline-flex items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-1.5 text-[11px] font-extrabold text-amber-700 dark:text-amber-300 hover:bg-amber-500/15 transition-colors"
              title="Review pending bill reverse approvals"
            >
              <ShieldCheck size={13} />
              <span>Reverse approvals</span>
              <span className="min-w-5 h-5 px-1.5 rounded-full bg-amber-500 text-white flex items-center justify-center num shadow-sm">
                {pendingReverseCount > 99 ? '99+' : pendingReverseCount}
              </span>
            </button>
          )}
          <button type="button" className="icon-btn border !border-line bg-raised" onClick={handleRefresh} aria-label="Refresh POS" title={refreshing ? 'Refreshing POS…' : refreshDone ? 'POS refreshed' : 'Refresh POS data'} disabled={refreshing}>
            {refreshDone ? <CheckCircle2 size={16} /> : <RefreshCw size={16} className={refreshing ? 'animate-spin' : ''} />}
          </button>
          <button type="button" className="hidden sm:inline-flex items-center gap-1.5 rounded-xl border border-line bg-raised px-2.5 py-1.5 text-[11px] font-semibold text-sub hover:text-ink transition-colors" title="Command palette (Ctrl+K)" onClick={() => window.dispatchEvent(new Event('nexfix:open-palette'))}>
            <Search size={13} /><span className="hidden md:inline">Search</span><kbd className="text-[9px] font-mono opacity-70 border border-line rounded px-1">⌘K</kbd>
          </button>
          <button className="icon-btn border !border-line bg-raised" onClick={toggleTheme} aria-label="Toggle theme">{dark ? <Sun size={16} /> : <Moon size={16} />}</button>
        </header>

        <main className="flex-1 overflow-y-auto">
          <div key={location.pathname} className="page-enter px-4 sm:px-6 xl:px-8 py-6 max-w-[1500px] mx-auto"><Outlet /></div>
        </main>
      </div>
      </div>
      </div>
      {sessionLocked && (
        <div className="fixed inset-0 z-[100] grid place-items-center bg-black/65 backdrop-blur-md p-5">
          <form onSubmit={(e) => { e.preventDefault(); handleUnlock(); }} className="w-full max-w-md rounded-3xl border border-line bg-surface p-7 shadow-2xl">
            <div className="mx-auto mb-4 grid h-14 w-14 place-items-center rounded-2xl bg-violet-500/10 text-violet-500"><LockKeyhole size={25} /></div>
            <h2 className="text-center text-xl font-black text-ink">POS locked</h2>
            <p className="mt-2 text-center text-sm text-sub">The POS was locked after inactivity. Your current sale and offline work remain open.</p>
            <label className="mt-6 block"><span className="mb-2 block text-[10px] font-bold tracking-[0.18em] text-sub">PIN / PASSWORD</span>
              <input autoFocus type="password" value={unlockCredential} onChange={e => { setUnlockCredential(e.target.value); setUnlockError(''); }} className="input w-full" autoComplete="current-password" placeholder="Your password or admin unlock PIN" disabled={unlockSecondsLeft > 0} />
            </label>
            {unlockError && <div className="mt-3 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-600 dark:text-rose-300">{unlockError}</div>}
            <button type="submit" disabled={unlockBusy || !unlockCredential || unlockSecondsLeft > 0} className="mt-5 w-full rounded-xl bg-gradient-to-r from-violet-600 to-indigo-600 px-4 py-3 text-sm font-extrabold text-white disabled:opacity-50">{unlockBusy ? 'Unlocking…' : unlockSecondsLeft > 0 ? `Locked — ${unlockSecondsLeft}s` : 'Unlock POS'}</button>
          </form>
        </div>
      )}
      <Modal
        open={sensitiveAdminPrompt !== null}
        onClose={() => { if (!sensitiveBusy) { setSensitiveCredential(''); setSensitiveError(''); cancelSensitiveAdmin(); } }}
        title="Administrator confirmation required"
        sub={sensitiveAdminPrompt ? `Confirm: ${sensitiveAdminPrompt.reason}` : undefined}
        locked
      >
        <form onSubmit={async e => {
          e.preventDefault();
          if (sensitiveBusy || !sensitiveCredential) return;
          setSensitiveBusy(true);
          setSensitiveError('');
          try {
            const accepted = resolveSensitiveAdmin(sensitiveCredential);
            if (!accepted) {
              setSensitiveCredential('');
              setSensitiveError(/^owner phone pairing/i.test(sensitiveAdminPrompt?.reason || '') ? 'Incorrect Admin PIN.' : 'Incorrect administrator password or PIN.');
              return;
            }
            setSensitiveCredential('');
          } finally {
            setSensitiveBusy(false);
          }
        }}>
          <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 px-3.5 py-3 text-sm text-amber-700 dark:text-amber-300">
            {/^owner phone pairing/i.test(sensitiveAdminPrompt?.reason || '') ? 'Enter the local Admin PIN on this POS to continue. Your PIN is not sent to the phone or cloud.' : 'This sensitive action requires a fresh administrator credential. Your POS session will remain active.'}
          </div>
          <label className="mt-4 block">
            <span className="mb-2 block text-[10px] font-bold tracking-[0.18em] text-sub">{/^owner phone pairing/i.test(sensitiveAdminPrompt?.reason || '') ? 'ADMIN PIN REQUIRED' : 'ADMIN PASSWORD OR UNLOCK PIN'}</span>
            <input
              autoFocus
              type="password"
              value={sensitiveCredential}
              onChange={e => { setSensitiveCredential(e.target.value); setSensitiveError(''); }}
              className="input w-full"
              autoComplete="current-password"
              placeholder={/^owner phone pairing/i.test(sensitiveAdminPrompt?.reason || '') ? 'Enter Admin PIN' : 'Enter admin login password or unlock PIN'}
              disabled={sensitiveBusy}
            />
          </label>
          {sensitiveError && <div className="mt-3 rounded-xl border border-rose-400/30 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-600 dark:text-rose-300">{sensitiveError}</div>}
          <div className="flex gap-2.5 mt-5">
            <button type="submit" className="btn btn-primary flex-1" disabled={sensitiveBusy || !sensitiveCredential}>
              {sensitiveBusy ? 'Checking…' : /^owner phone pairing/i.test(sensitiveAdminPrompt?.reason || '') ? 'Confirm Admin PIN' : 'Confirm administrator'}
            </button>
            <button type="button" className="btn btn-soft" disabled={sensitiveBusy} onClick={() => { setSensitiveCredential(''); setSensitiveError(''); cancelSensitiveAdmin(); }}>
              Cancel
            </button>
          </div>
        </form>
      </Modal>
      <AdminUnlockModal />
      <CommandPalette />
    </div>
  );
}
