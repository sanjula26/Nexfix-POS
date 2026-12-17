import { useEffect, useMemo, useState, useCallback, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Search, LayoutGrid, ShoppingCart, Package, Cpu, Wrench, Users, Truck,
  ClipboardList, ReceiptText, ArrowLeftRight, Wallet, BarChart3, Tags,
  Settings, ScrollText, UserCog, X, Landmark, KeyRound, ShieldCheck, FileText,
} from 'lucide-react';
import { usePOS } from '../lib/store';

type Item = {
  id: string;
  label: string;
  hint?: string;
  path?: string;
  icon: React.ElementType;
  perm?: string;
  adminOnly?: boolean;
  keywords?: string;
};

const NAV_ITEMS: Item[] = [
  { id: 'dash', label: 'Dashboard', path: '/dashboard', hint: 'Overview', icon: LayoutGrid, perm: 'page:dashboard', keywords: 'home overview මුල් පිටුව' },
  { id: 'mobile-dashboard', label: 'Mobile Dashboard', path: '/mobile-dashboard', hint: 'Overview', icon: LayoutGrid, perm: 'page:dashboard', keywords: 'mobile phone dashboard summary' },
  { id: 'pos', label: 'POS / Sales', path: '/pos', hint: 'Billing', icon: ShoppingCart, perm: 'page:pos', keywords: 'bill billing biling checkout invoice sell බිල් බිල්පත් විකුණුම්' },
  { id: 'today', label: 'Mobile Sales', path: '/today', hint: 'Billing', icon: ShoppingCart, perm: 'page:sales', keywords: 'today mobile sales' },
  { id: 'quotations', label: 'Quotations', path: '/quotations', hint: 'Billing', icon: FileText, perm: 'page:pos', keywords: 'quote estimate' },
  { id: 'sales', label: 'Sales History', path: '/sales', hint: 'Billing', icon: ReceiptText, perm: 'page:sales', keywords: 'invoice bills receipts history' },
  { id: 'exchanges', label: 'Exchanges', path: '/exchanges', hint: 'Billing', icon: ArrowLeftRight, perm: 'page:exchanges', keywords: 'returns refund exchange' },
  { id: 'inv', label: 'Inventory', path: '/inventory', hint: 'Inventory', icon: Package, perm: 'page:inventory', keywords: 'products stock sku items තොග බඩු භාණ්ඩ' },
  { id: 'kits', label: 'Kits / BOM', path: '/kits', hint: 'Inventory', icon: Package, perm: 'page:inventory', keywords: 'kit bundle bill of materials' },
  { id: 'units', label: 'IMEI / Serial Units', path: '/units', hint: 'Inventory', icon: Cpu, perm: 'page:units', keywords: 'imei serial traceability' },
  { id: 'low-stock', label: 'Low Stock / Reorder', path: '/low-stock', hint: 'Inventory', icon: Package, perm: 'page:reports', keywords: 'reorder minimum stock' },
  { id: 'tags', label: 'Price Tags', path: '/price-tags', hint: 'Inventory', icon: Tags, perm: 'page:pricetags', keywords: 'barcode label print' },
  { id: 'customers', label: 'Customers', path: '/customers', hint: 'Credit', icon: Users, perm: 'page:customers', keywords: 'customer debtor' },
  { id: 'credit-settle', label: 'Credit Settle', path: '/credit-settle', hint: 'Credit', icon: Landmark, perm: 'page:customers', keywords: 'credit payment settle outstanding balance ණය ගෙවීම් ණය පියවීම' },
  { id: 'credit-statements', label: 'Credit Statements', path: '/credit-statements', hint: 'Credit', icon: ReceiptText, perm: 'page:customers', keywords: 'customer statement ledger due' },
  { id: 'suppliers', label: 'Suppliers', path: '/suppliers', hint: 'Purchasing & GRN', icon: Truck, perm: 'page:suppliers', keywords: 'vendor supplier' },
  { id: 'supplier-payments', label: 'Supplier Payments', path: '/supplier-payments', hint: 'Purchasing & GRN', icon: Wallet, perm: 'page:suppliers', keywords: 'supplier due payment' },
  { id: 'purchases', label: 'Purchases', path: '/purchases', hint: 'Purchasing & GRN', icon: ClipboardList, perm: 'page:purchases', keywords: 'purchase order' },
  { id: 'grn', label: 'Goods Received Notes', path: '/grn', hint: 'Purchasing & GRN', icon: ClipboardList, perm: 'page:purchases', keywords: 'goods received note stock receive grn භාණ්ඩ ලැබීම් බඩු ලැබීම්' },
  { id: 'grn-report', label: 'GRN Report', path: '/grn-report', hint: 'Purchasing & GRN', icon: FileText, perm: 'page:purchases', keywords: 'goods received report' },
  { id: 'purchase-return', label: 'Purchase Return', path: '/purchase-return', hint: 'Purchasing & GRN', icon: ArrowLeftRight, perm: 'page:purchases', keywords: 'supplier return' },
  { id: 'purchase-return-report', label: 'Purchase Return Report', path: '/purchase-return-report', hint: 'Purchasing & GRN', icon: FileText, adminOnly: true, keywords: 'purchase return report' },
  { id: 'repairs', label: 'Repairs', path: '/repairs', hint: 'Services', icon: Wrench, perm: 'page:repairs', keywords: 'service job fix' },
  { id: 'warranty', label: 'Warranty Claims', path: '/warranty-claims', hint: 'Services', icon: ShieldCheck, perm: 'page:repairs', keywords: 'warranty claim' },
  { id: 'expenses', label: 'Expenses', path: '/expenses', hint: 'Reports & Finance', icon: Wallet, perm: 'page:expenses', keywords: 'cost expense' },
  { id: 'reports', label: 'Reports', path: '/reports', hint: 'Reports & Finance', icon: BarChart3, perm: 'page:reports', keywords: 'analytics profit sales stock report center' },
  { id: 'commission', label: 'Salesman Commission', path: '/salesman-commission', hint: 'Reports & Finance', icon: Users, perm: 'page:reports', keywords: 'commission staff' },
  { id: 'cashier-balances', label: 'Cashier Balance Report', path: '/cashier-balances', hint: 'Reports & Finance', icon: Landmark, perm: 'page:pos', keywords: 'cashier cash balance' },
  { id: 'day-close', label: 'Day Close Report', path: '/day-close-report', hint: 'Reports & Finance', icon: BarChart3, adminOnly: true, keywords: 'closing z report daily close' },
  { id: 'users', label: 'Users', path: '/users', hint: 'Administration', icon: UserCog, adminOnly: true, keywords: 'staff accounts employees' },
  { id: 'permissions', label: 'Permissions', path: '/permissions', hint: 'Administration', icon: KeyRound, adminOnly: true, keywords: 'roles access rights' },
  { id: 'audit', label: 'Audit Log', path: '/audit-log', hint: 'Administration', icon: ScrollText, adminOnly: true, keywords: 'activity history security' },
  { id: 'csv-import', label: 'CSV Import', path: '/csv-import', hint: 'Administration', icon: FileText, adminOnly: true, keywords: 'import excel spreadsheet' },
  { id: 'today-links', label: 'Today Sales Links', path: '/today-links', hint: 'Administration', icon: FileText, adminOnly: true, keywords: 'mobile today sales share links' },
  { id: 'settings', label: 'Settings', path: '/settings', hint: 'Settings', icon: Settings, adminOnly: true, keywords: 'configuration preferences backup සැකසුම් settings' },
];

export default function CommandPalette() {
  const { can, user, state, findUnitByCode } = usePOS();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const openPalette = useCallback(() => {
    const activeElement = document.activeElement;
    previousFocusRef.current = activeElement instanceof HTMLElement ? activeElement : null;
    setOpen(true);
    setQ('');
  }, []);

  const visibleNav = useMemo(() => {
    return NAV_ITEMS.filter(n => {
      if (n.adminOnly && user?.role !== 'admin') return false;
      if (n.perm && !can(n.perm)) return false;
      return true;
    });
  }, [can, user]);

  const results = useMemo(() => {
    const query = q.trim().toLowerCase();
    const items: Item[] = [];

    // Nav
    visibleNav.forEach(n => {
      if (!query || n.label.toLowerCase().includes(query) || (n.keywords || '').includes(query)) {
        items.push(n);
      }
    });

    // Products (limit)
    if (query.length >= 2 && can('page:pos')) {
      state.products
        .filter(p => p.active && (
          p.name.toLowerCase().includes(query) ||
          p.sku.toLowerCase().includes(query) ||
          p.barcode.includes(query) ||
          p.brand.toLowerCase().includes(query)
        ))
        .slice(0, 8)
        .forEach(p => {
          items.push({
            id: `p-${p.id}`,
            label: p.name,
            hint: `${p.sku} · stock ${p.stock}`,
            path: '/pos',
            icon: Package,
            keywords: p.barcode,
          });
        });
    }

    // IMEI / serial lookup
    if (query.length >= 6 && can('page:units')) {
      const unit = findUnitByCode?.(query);
      if (unit) {
        const prod = state.products.find(p => p.id === unit.productId);
        items.unshift({
          id: `u-${unit.id}`,
          label: unit.imei || unit.serial || unit.id,
          hint: `${prod?.name || 'Unit'} · ${unit.status}`,
          path: '/units',
          icon: Cpu,
        });
      }
    }

    return items.slice(0, 20);
  }, [q, visibleNav, state.products, state.units, findUnitByCode, can]);

  useEffect(() => { setActive(0); }, [q, open]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (open) setOpen(false);
        else openPalette();
      }
      if (e.key === 'Escape' && open) {
        e.preventDefault();
        setOpen(false);
      }
    };
    const onOpen = () => openPalette();
    window.addEventListener('keydown', onKey);
    window.addEventListener('nexfix:open-palette', onOpen as EventListener);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('nexfix:open-palette', onOpen as EventListener);
    };
  }, [open, openPalette]);

  useEffect(() => {
    if (open) return;
    const previous = previousFocusRef.current;
    if (previous?.isConnected) previous.focus();
    previousFocusRef.current = null;
  }, [open]);

  const onDialogKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
      'input:not([disabled]), button:not([disabled])',
    );
    if (!focusable?.length) return;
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

  const go = useCallback((item: Item) => {
    if (item.path) navigate(item.path);
    setOpen(false);
    setQ('');
  }, [navigate]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActive(i => Math.min(i + 1, Math.max(0, results.length - 1)));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActive(i => Math.max(i - 1, 0));
      } else if (e.key === 'Enter' && results[active]) {
        e.preventDefault();
        go(results[active]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, results, active, go]);

  if (!open || !user) return null;

  return (
    <div className="fixed inset-0 z-[100] flex items-start justify-center pt-[12vh] px-4">
      <div className="absolute inset-0 bg-black/50 backdrop-blur-sm" onClick={() => setOpen(false)} />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Search pages and products"
        onKeyDown={onDialogKeyDown}
        className="relative w-full max-w-lg rounded-2xl border border-line bg-surface shadow-2xl overflow-hidden"
      >
        <div className="flex items-center gap-2.5 px-4 border-b border-line">
          <Search size={16} className="text-faint shrink-0" />
          <input
            autoFocus
            className="flex-1 bg-transparent py-3.5 text-sm text-ink outline-none placeholder:text-faint"
            role="combobox"
            aria-label="Search pages, products, IMEI and serial numbers"
            aria-controls="command-palette-results"
            aria-expanded={open}
            aria-activedescendant={results[active] ? `command-result-${results[active].id}` : undefined}
            aria-autocomplete="list"
            placeholder="Search pages, products, IMEI… (Ctrl+K)"
            value={q}
            onChange={e => setQ(e.target.value)}
          />
          <button type="button" className="icon-btn !w-8 !h-8" onClick={() => setOpen(false)} aria-label="Close">
            <X size={14} />
          </button>
        </div>
        {results.length === 0 ? (
          <>
            <div id="command-palette-results" role="listbox" aria-label="Search results" className="max-h-[50vh] overflow-y-auto py-2" />
            <div role="status" aria-live="polite" className="px-4 py-8 text-center text-sm text-faint">No matches</div>
          </>
        ) : (
          <div id="command-palette-results" role="listbox" aria-label="Search results" className="max-h-[50vh] overflow-y-auto py-2">
            {results.map((item, i) => (
              <div
                key={item.id}
                id={`command-result-${item.id}`}
                role="option"
                aria-selected={i === active}
                className={`w-full flex items-center gap-3 px-4 py-2.5 text-left transition-colors cursor-pointer ${
                  i === active ? 'bg-violet-500/10 text-ink' : 'text-sub hover:bg-raised'
                }`}
                onMouseDown={event => event.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => go(item)}
              >
                <span className="w-8 h-8 rounded-lg bg-raised border border-line flex items-center justify-center shrink-0">
                  <item.icon size={15} className="text-violet-500" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold text-ink truncate">{item.label}</span>
                  {item.hint && <span className="block text-[11px] text-faint truncate">{item.hint}</span>}
                </span>
                {item.path && <span className="text-[10px] text-faint font-mono hidden sm:inline">{item.path}</span>}
              </div>
            ))}
          </div>
        )}
        <div className="px-4 py-2 border-t border-line text-[10px] text-faint flex gap-3">
          <span>↑↓ navigate</span>
          <span>↵ open</span>
          <span>esc close</span>
        </div>
      </div>
    </div>
  );
}
