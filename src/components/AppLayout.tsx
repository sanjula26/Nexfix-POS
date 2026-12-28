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
import { getDriveShopId, getLocalShopId, getGoogleScriptUrl, isGoogleSyncEnabled } from '../lib/driveSync';
import { hasRecoveryKey, hasRecoveryKeyExportProof } from '../lib/backupCrypto';
import { Avatar, Modal } from './ui';
import CommandPalette from './CommandPalette';
import { getCloudActivityState, getCloudActivityScope, subscribeCloudActivity, setCloudActivityScope } from '../lib/cloudActivity';
import { deriveCloudSyncPresentation } from '../lib/cloudSyncPresentation';
import { getSyncManagerState, subscribeSyncManager, runSyncNow } from '../lib/syncManager';
import { ensureCloudShop, getCloudShopId } from '../lib/cloudSync';
import { cancelScheduledCloudSync, flushCloudSyncForExit } from '../lib/cloudSyncBridge';
import { supabase } from '../lib/supabase';
import { idbDeleteMetaValue, idbGetMeta, idbGetMetaValue, idbListQueue, idbPutMetaValue } from '../lib/db';
import { syncStableExitSnapshot } from '../lib/exitSnapshot';
import {
  bindPendingExitBackupCloudShop,
  canStartNewExitBackup,
  createPendingExitBackup,
  isExitBackupFullyReconciled,
  isPendingExitBackup,
  markExitBackupDestinationComplete,
  matchesPendingExitBackupDestinationShop,
  type PendingExitBackup,
} from '../lib/offlineExitBackup';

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
            <Sparkles size={10} className="text-violet-400" /> POS &middot; {import.meta.env.VITE_APP_VERSION ? `v${import.meta.env.VITE_APP_VERSION}` : 'Development'}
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
  const { user, viewingAs, state, toggleTheme, dark, adminPrompt, connectivity, ready, flushLocalPersistence, refreshPOS, unlockSession, sensitiveAdminPrompt, resolveSensitiveAdmin, cancelSensitiveAdmin, confirmSensitiveAdmin } = usePOS();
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
  const [pendingExitBackup, setPendingExitBackup] = useState<PendingExitBackup | null>(null);
  const [pendingExitBackupInvalid, setPendingExitBackupInvalid] = useState(false);
  const lastActivityRef = useRef(Date.now());
  const pendingExitBackupRetryRef = useRef(false);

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
          if (typeof navigator === 'undefined' || !navigator.onLine) {
            throw new Error('Internet is unavailable. A verified encrypted local recovery backup and fresh Admin confirmation are required for offline Exit.');
          }
          if (!supabase) throw new Error('Cloud service is not configured. POS is still open.');
          const auth = await supabase.auth.getSession();
          if (auth.error || !auth.data.session || !getCloudShopId()) {
            throw new Error('Cloud sign-in or shop binding is not ready. POS is still open; sign in and retry Exit.');
          }

          // Do not trust the React state captured when this listener was
          // registered. Sync a durable snapshot and retry if it changes mid-sync.
          const exitSnapshot = await syncStableExitSnapshot(
            flushLocalPersistence,
            flushCloudSyncForExit,
          );

          const shopId = getLocalShopId();
          if (!isGoogleSyncEnabled() || !getGoogleScriptUrl() || !shopId || !hasRecoveryKey(shopId)) {
            throw new Error('Google Drive backup is not configured or the shop Recovery Key is unavailable. POS is still open; resolve Backup settings first.');
          }
          const backupStartedAt = Date.now();
          const drive = await downloadBackup(exitSnapshot, 'auto', { download: false, cloud: true });
          if (!drive.cloud) {
            throw new Error(drive.error || 'Google Drive did not confirm the encrypted backup. POS is still open; retry Backup.');
          }
          const meta = await idbGetMeta();
          const confirmedAt = Date.parse(meta.lastAutoBackupAt || '');
          if (!Number.isFinite(confirmedAt) || confirmedAt < backupStartedAt - 5000) {
            throw new Error('Google Drive upload returned, but its local success marker was not updated. POS is still open.');
          }
          // A write during the Drive upload means the uploaded point-in-time
          // artifact is no longer the latest local state. Do not close; the next
          // Exit retry will update the same daily artifact with the newer state.
          document.documentElement.inert = true;
          exitInputLocked = true;
          const afterDriveSnapshot = await flushLocalPersistence();
          if (!afterDriveSnapshot || afterDriveSnapshot !== exitSnapshot) {
            throw new Error('POS data changed while Google Drive backup was running. The POS is still open; retry Exit to back up the latest changes.');
          }
          backupConfirmed = true;
        } catch (error) {
          failure = error instanceof Error ? error.message : failure;
          // The online path may have frozen the UI before its final snapshot
          // check. Restore it before asking the local Admin to approve offline recovery.
          if (exitInputLocked) {
            document.documentElement.inert = false;
            exitInputLocked = false;
          }
          try {
            if (!ready) throw new Error('POS data is not ready for a local recovery backup.');
            const adminConfirmed = await confirmSensitiveAdmin('offline Safe Exit with verified encrypted local recovery backup');
            if (!adminConfirmed) throw new Error('Offline Exit was not approved by a local Admin. POS is still open.');
            cancelScheduledCloudSync();
            const shopId = getLocalShopId();
            if (!shopId || !hasRecoveryKey(shopId)) {
              throw new Error('The shop Recovery Key is not available. Export or restore the correct Recovery Key in Settings before offline Exit.');
            }
            if (!(await hasRecoveryKeyExportProof(shopId))) {
              throw new Error('Export and verify RECOVERY_KEY.txt in Settings before offline Exit. The encrypted local backup must have a separately saved Recovery Key to be recoverable after this PC is lost.');
            }

            // This implementation intentionally has one durable outbox slot.
            // Never replace an older unresolved receipt with a newer Exit receipt.
            const existingOutbox = await idbGetMetaValue<unknown>('pending_exit_backup');
            if (!canStartNewExitBackup(existingOutbox)) {
              throw new Error('A previous offline recovery backup still has Cloud/Drive work pending or its retry record needs review. Resolve that record in Settings before creating another offline Exit backup; the existing recovery record was preserved.');
            }
            if (existingOutbox !== null && !(await idbDeleteMetaValue('pending_exit_backup', 'strict'))) {
              throw new Error('The previous completed recovery record could not be cleared safely. POS is still open; retry after local storage is available.');
            }

            const localSnapshot = await flushLocalPersistence();
            if (!localSnapshot) throw new Error('Latest POS data could not be saved to IndexedDB. POS is still open.');
            const queueBefore = await idbListQueue();
            document.documentElement.inert = true;
            exitInputLocked = true;
            const localBackup = await downloadBackup(localSnapshot, 'manual', { download: true, cloud: false });
            if (!localBackup.local || localBackup.verified !== true || !localBackup.fileName
              || !localBackup.size || !localBackup.sha256) {
              throw new Error(localBackup.error || 'Encrypted local recovery backup was not saved and verified. POS is still open.');
            }
            const latestSnapshot = await flushLocalPersistence();
            const queueAfter = await idbListQueue();
            if (!latestSnapshot || latestSnapshot !== localSnapshot || JSON.stringify(queueBefore) !== JSON.stringify(queueAfter)) {
              throw new Error('POS data or pending offline operations changed while the local backup was being saved. Keep POS open and retry Safe Exit.');
            }

            const pending = createPendingExitBackup({
              snapshotId: crypto.randomUUID(),
              createdAt: new Date().toISOString(),
              fileName: localBackup.fileName,
              fileSize: localBackup.size,
              sha256: localBackup.sha256,
              cloudPending: Boolean(supabase),
              drivePending: Boolean(isGoogleSyncEnabled() && getGoogleScriptUrl() && shopId),
              cloudShopId: getCloudShopId() || null,
              driveShopId: getDriveShopId() || shopId || null,
            });
            if (!isExitBackupFullyReconciled(pending) && !(await idbPutMetaValue('pending_exit_backup', pending, 'strict'))) {
              throw new Error('The encrypted local backup was verified, but the Cloud/Drive retry record could not be saved. POS is still open; retry Safe Exit.');
            }
            if (isExitBackupFullyReconciled(pending)) {
              await idbDeleteMetaValue('pending_exit_backup', 'strict');
            }
            setPendingExitBackup(isExitBackupFullyReconciled(pending) ? null : pending);
            setPendingExitBackupInvalid(false);
            backupConfirmed = true;
            failure = '';
          } catch (localError) {
            const localMessage = localError instanceof Error ? localError.message : 'Local recovery backup failed.';
            failure = `${failure} Offline recovery: ${localMessage}`;
          }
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
              ? `POS exit confirmation failed: ${error.message}. Keep the POS open and retry Exit.`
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
    if (!ready) return;
    let active = true;
    void idbGetMetaValue<unknown>('pending_exit_backup')
      .then(value => {
        if (!active) return;
        setPendingExitBackup(isPendingExitBackup(value) ? value : null);
        setPendingExitBackupInvalid(value !== null && !isPendingExitBackup(value));
      })
      .catch(() => {
        // A failed status read must not be presented as a confirmed empty outbox.
        if (active) setPendingExitBackupInvalid(true);
      });
    return () => { active = false; };
  }, [ready]);

  // When the POS reconnects after an approved offline Exit, reconcile the exact
  // pending destinations. Never clear the durable outbox until Cloud and Drive
  // independently confirm success.
  useEffect(() => {
    if (!ready || user?.role !== 'admin') return;
    let disposed = false;
    const retryPendingExitBackup = async () => {
      if (disposed || pendingExitBackupRetryRef.current || typeof navigator === 'undefined' || !navigator.onLine) return;
      pendingExitBackupRetryRef.current = true;
      try {
        const stored = await idbGetMetaValue<unknown>('pending_exit_backup');
        if (!isPendingExitBackup(stored)) {
          setPendingExitBackup(null);
          setPendingExitBackupInvalid(stored !== null);
          return;
        }
        let pending = stored;
        setPendingExitBackup(pending);
        setPendingExitBackupInvalid(false);
        // A Safe Exit taken before Cloud identity was available leaves this
        // destination unbound. Resolve the active shop through the existing
        // device/membership checks, then require both local Admin approval and
        // an explicit confirmation of the exact Cloud Shop ID before binding.
        // Never guess from the Drive Shop ID or silently send data cross-shop.
        if (pending.cloudPending && !pending.cloudShopId) {
          try {
            const cloud = await ensureCloudShop('Nexfix Shop');
            if (!cloud.ok || !cloud.shopId || cloud.role !== 'admin') {
              throw new Error(cloud.error || 'A verified Cloud Admin shop is required before retrying this backup.');
            }
            const adminApproved = await confirmSensitiveAdmin(
              `bind this pending offline recovery backup to Cloud shop ${cloud.shopId}`,
            );
            if (!adminApproved) throw new Error('Cloud shop binding was not approved by a local Admin.');
            const explicitlyApproved = window.confirm(
              `This offline recovery record has no original Cloud shop ID. Bind it to the verified Cloud shop ${cloud.shopId}? Continue only if this is the same original shop. A different shop must not receive this backup.`,
            );
            if (!explicitlyApproved) throw new Error('Cloud shop binding was cancelled.');
            const bound = bindPendingExitBackupCloudShop(pending, cloud.shopId);
            if (!bound) throw new Error('The pending Cloud shop binding could not be prepared safely.');
            if (!(await idbPutMetaValue('pending_exit_backup', bound, 'strict'))) {
              throw new Error('The verified Cloud shop binding could not be saved durably. Cloud retry remains pending.');
            }
            pending = bound;
            setPendingExitBackup(pending);
          } catch {
            // Keep Cloud pending, but still attempt the independently scoped Drive destination.
          }
        }
        const currentShopIds = {
          cloudShopId: getCloudShopId() || null,
          driveShopId: getDriveShopId() || getLocalShopId() || null,
        };
        setPendingExitBackup(pending);
        setPendingExitBackupInvalid(false);
        // Cloud and Drive are separate destinations. A missing or changed Cloud
        // binding must not prevent a correctly bound Drive retry (and vice versa).
        if (pending.cloudPending && matchesPendingExitBackupDestinationShop(pending, 'cloud', currentShopIds)) {
          try {
            const snapshot = await flushLocalPersistence();
            if (!snapshot) throw new Error('Latest POS snapshot is unavailable for Cloud retry.');
            await flushCloudSyncForExit(snapshot);
            pending = markExitBackupDestinationComplete(pending, 'cloud');
            if (!(await idbPutMetaValue('pending_exit_backup', pending))) return;
            setPendingExitBackup(pending);
          } catch {
            // Keep Cloud pending, but still attempt the independently scoped Drive destination.
          }
        }
        if (pending.drivePending && matchesPendingExitBackupDestinationShop(pending, 'drive', currentShopIds)) {
          try {
            const snapshot = await flushLocalPersistence();
            if (!snapshot) throw new Error('Latest POS snapshot is unavailable for Drive retry.');
            const drive = await downloadBackup(snapshot, 'auto', { download: false, cloud: true });
            if (!drive.cloud) throw new Error(drive.error || 'Google Drive backup is still pending.');
            pending = markExitBackupDestinationComplete(pending, 'drive');
            if (!(await idbPutMetaValue('pending_exit_backup', pending))) return;
            setPendingExitBackup(pending);
          } catch {
            // Keep Drive pending until its own confirmed upload succeeds.
          }
        }
        if (isExitBackupFullyReconciled(pending)) {
          // Keep the visible, fully-confirmed receipt until its durable deletion succeeds.
          if (await idbDeleteMetaValue('pending_exit_backup', 'strict')) {
            setPendingExitBackup(null);
            setPendingExitBackupInvalid(false);
          } else {
            setPendingExitBackup(pending);
          }
        }
      } catch {
        // Keep the outbox record. The next online event or app launch retries it.
      } finally {
        pendingExitBackupRetryRef.current = false;
      }
    };
    const handleWake = () => { void retryPendingExitBackup(); };
    window.addEventListener('online', handleWake);
    window.addEventListener('focus', handleWake);
    void retryPendingExitBackup();
    return () => {
      disposed = true;
      window.removeEventListener('online', handleWake);
      window.removeEventListener('focus', handleWake);
    };
  }, [ready, user?.role, flushLocalPersistence, location.pathname, connectivity, confirmSensitiveAdmin]);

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
          {(pendingExitBackup || pendingExitBackupInvalid) && (
            <span
              className="hidden lg:inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[10px] font-bold text-amber-700 dark:text-amber-300"
              title={pendingExitBackupInvalid ? 'The saved offline recovery status could not be read. Check Settings and do not assume Cloud/Drive retry is complete.' : `Verified local recovery file ${pendingExitBackup?.fileName}; ${pendingExitBackup?.cloudPending ? (pendingExitBackup?.cloudShopId ? 'Cloud pending' : 'Cloud shop needs Admin confirmation') : 'Cloud confirmed'}; ${pendingExitBackup?.drivePending ? 'Google Drive pending' : 'Google Drive confirmed'}.`}
              aria-live="polite"
            >
              <CloudUpload size={12} />
              {pendingExitBackupInvalid ? 'Recovery status needs review' : pendingExitBackup?.cloudPending && !pendingExitBackup?.cloudShopId
                ? 'Cloud link needed'
                : pendingExitBackup?.cloudPending && pendingExitBackup?.drivePending
                  ? 'Cloud + Drive pending'
                  : pendingExitBackup?.cloudPending ? 'Cloud pending' : 'Drive pending'}
            </span>
          )}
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
