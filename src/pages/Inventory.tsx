import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Package, Plus, Pencil, Trash2, Boxes, Banknote, AlertTriangle, Layers,
  Barcode, Tag, Minus, ScanBarcode, ClipboardCheck, PackageCheck, Printer,
} from 'lucide-react';
import { usePOS } from '../lib/store';
import { SearchInput, Badge, Modal, Field, EmptyState } from '../components/ui';
import { fmtRs, fmtNum, uid, fmtDate } from '../lib/utils';
import SearchableSelect from '../components/SearchableSelect';
import type { Product, InventoryUnit } from '../lib/types';
import { buildStockCatalogueRows } from '../lib/stockCatalogue';
import { getCachedBranchStock, getCachedPOSDeviceBranchId, getPOSBranchId, hasCachedBranchStock, hasMultipleCachedBranches, isBranchStockCacheReady, isLocalMainStockReady } from '../lib/branchStock';
import { resolvePosAvailableStock } from '../lib/posStockScope';
import { ensureCloudShop, getCloudShopId, getCloudBranchStockQuantity, refreshCloudBranchStock, resolveCloudBranchId } from '../lib/cloudSync';
import { getExpectedBranchQtyForStockAdjustment, validateBranchStockEdit } from '../lib/branchStockEditor';
import PageBackButton from '../components/PageBackButton';

const FALLBACK_CATEGORIES = ['Smartphones', 'Laptops', 'Tablets', 'Audio', 'Power', 'Accessories', 'Storage', 'Batteries', 'Parts', 'Desktop', 'Other'];

const blankProduct = (lowDefault: number, products: Product[] = []): Product => {
  const usedSkus = new Set(products.map(p => p.sku.trim().toLowerCase()).filter(Boolean));
  const usedBarcodes = new Set(products.map(p => p.barcode.trim()).filter(Boolean));
  let sku = ''; let barcode = '';
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = 'NFX-' + Math.random().toString(36).slice(2, 7).toUpperCase();
    if (!usedSkus.has(candidate.toLowerCase())) { sku = candidate; break; }
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = String(4790000000 + Math.floor(Math.random() * 9999999));
    if (!usedBarcodes.has(candidate)) { barcode = candidate; break; }
  }
  return {
    id: uid(), name: '', sku, barcode,
    category: 'Accessories', brand: '', cost: 0, price: 0, stock: 0,
    reorderLevel: lowDefault, trackImei: false, trackSerial: false, warrantyMonths: 0,
    active: true, createdAt: new Date().toISOString(),
  };
};

export default function Inventory() {
  const { state, saveProduct, saveUnitsBulk, deleteProduct, adjustStock, saveGRNDraft, processGRN, can, user, saveCategory, removeCategory, renameCategory } = usePOS() as ReturnType<typeof usePOS> & { renameCategory?: (a: string, b: string) => void };
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [cat, setCat] = useState('all');
  const lowOnly = params.get('low') === '1';
  const [editing, setEditing] = useState<Product | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [branchStockDraftDirty, setBranchStockDraftDirty] = useState(false);
  const [branchStockEditReady, setBranchStockEditReady] = useState(true);
  const [branchStockExpectedQty, setBranchStockExpectedQty] = useState<number | null>(null);
  const [branchStockExpectedBranchId, setBranchStockExpectedBranchId] = useState<string | null>(null);
  const [branchStockExpectedShopId, setBranchStockExpectedShopId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const saveInFlightRef = useRef(false);
  const [deleting, setDeleting] = useState<Product | null>(null);
  const [stockAdj, setStockAdj] = useState<Product | null>(null);
  const [stockAdjBusy, setStockAdjBusy] = useState(false);
  const stockAdjInFlightRef = useRef(false);
  const [restocking, setRestocking] = useState<Product | null>(null);
  const [restockQty, setRestockQty] = useState('1');
  const [restockCost, setRestockCost] = useState('');
  const [restockSupplierId, setRestockSupplierId] = useState('');
  const [updateRestockPrice, setUpdateRestockPrice] = useState(false);
  const [restockSellPrice, setRestockSellPrice] = useState('');
  const [restockUnitText, setRestockUnitText] = useState('');
  const [restockBusy, setRestockBusy] = useState(false);
  const [adjDelta, setAdjDelta] = useState('');
  const [adjReason, setAdjReason] = useState('Restock');
  const [catMgrOpen, setCatMgrOpen] = useState(false);
  const [newCat, setNewCat] = useState('');
  const [renameFrom, setRenameFrom] = useState('');
  const [renameTo, setRenameTo] = useState('');
  const [stockTakeOpen, setStockTakeOpen] = useState(false);
  const [stockTakeBusy, setStockTakeBusy] = useState(false);
  const stockTakeInFlightRef = useRef(false);
  const [stockCounts, setStockCounts] = useState<Record<string, string>>({});
  const [stockTakeReason, setStockTakeReason] = useState('Stock take adjustment');
  const [newUnitText, setNewUnitText] = useState('');
  const [branchStockCacheVersion, setBranchStockCacheVersion] = useState(0);
  const [branchStockLoadedBranchId, setBranchStockLoadedBranchId] = useState('');
  const [branchStockLoadMessage, setBranchStockLoadMessage] = useState('');
  useEffect(() => {
    const refreshCloudBinding = () => {
      setBranchStockLoadedBranchId('');
      setBranchStockLoadMessage('');
      setBranchStockCacheVersion(version => version + 1);
    };
    window.addEventListener('nexfix:cloud-shop-changed', refreshCloudBinding);
    return () => window.removeEventListener('nexfix:cloud-shop-changed', refreshCloudBinding);
  }, []);
  const shopId = getCloudShopId();
  // If the original shop binding is missing, this screen is strictly local-only.
  // Ignore stale branch IDs/caches from the previous Cloud session and show Product.stock.
  const selectedBranchId = shopId ? getPOSBranchId(shopId, state.settings.branchId) : 'local-main';
  const multipleBranches = Boolean(shopId) && hasMultipleCachedBranches(shopId);
  const offline = typeof navigator !== 'undefined' && !navigator.onLine;
  const cachedDeviceBranchId = getCachedPOSDeviceBranchId(shopId) || '';
  const branchStockReady = !shopId || (selectedBranchId === 'local-main'
    ? isLocalMainStockReady(shopId, multipleBranches)
    : isBranchStockCacheReady(selectedBranchId, branchStockLoadedBranchId, hasCachedBranchStock(selectedBranchId), cachedDeviceBranchId, offline));

  // Inventory must hydrate the assigned branch cache itself. The old cache was
  // populated only by Settings or after a stock transaction, so a fresh POS
  // could keep every Adjust Stock action disabled indefinitely.
  useEffect(() => {
    let cancelled = false;
    if (!shopId) return () => { cancelled = true; };
    if (branchStockLoadedBranchId === selectedBranchId && selectedBranchId !== 'local-main' && hasCachedBranchStock(selectedBranchId)) {
      return () => { cancelled = true; };
    }
    void (async () => {
      const shop = await ensureCloudShop();
      if (!shop.ok || !shop.shopId || shop.shopId !== shopId) {
        if (!cancelled) {
          setBranchStockLoadMessage(shop.error || 'Cloud shop could not be verified. Sign in to the correct shop and reopen Inventory.');
          setBranchStockCacheVersion(version => version + 1);
        }
        return;
      }
      const branch = await resolveCloudBranchId(shop.shopId, selectedBranchId);
      if (!branch.ok || !branch.branchId) {
        if (!cancelled) {
          setBranchStockLoadMessage(branch.error || 'This POS is not assigned to an active branch. Ask the shop admin to assign this PC.');
          setBranchStockCacheVersion(version => version + 1);
        }
        return;
      }
      const refreshed = await refreshCloudBranchStock(shop.shopId, branch.branchId);
      if (!cancelled) {
        if (refreshed.ok) {
          setBranchStockLoadedBranchId(branch.branchId);
          setBranchStockLoadMessage('');
        } else {
          setBranchStockLoadMessage(refreshed.error || 'Selected branch stock could not be loaded. Connect online and retry.');
        }
        setBranchStockCacheVersion(version => version + 1);
      }
    })().catch(error => {
      if (!cancelled) {
        setBranchStockLoadMessage(error instanceof Error ? error.message : 'Selected branch stock could not be loaded.');
        setBranchStockCacheVersion(version => version + 1);
      }
    });
    return () => { cancelled = true; };
  }, [shopId, selectedBranchId, branchStockLoadedBranchId]);

  const stockFor = useCallback((product: Product): number | null => {
    if (!shopId) return resolvePosAvailableStock('', selectedBranchId, product.stock, null);
    if (selectedBranchId === 'local-main') return isLocalMainStockReady(shopId, multipleBranches) ? product.stock : null;
    if (!isBranchStockCacheReady(selectedBranchId, branchStockLoadedBranchId, hasCachedBranchStock(selectedBranchId), cachedDeviceBranchId, offline)) return null;
    return resolvePosAvailableStock(shopId, selectedBranchId, product.stock, getCachedBranchStock(selectedBranchId, product.id));
  }, [shopId, selectedBranchId, multipleBranches, branchStockLoadedBranchId, branchStockCacheVersion, cachedDeviceBranchId, offline]);

  const submitStockTake = async () => {
    if (stockTakeInFlightRef.current || !branchStockReady) return;
    stockTakeInFlightRef.current = true;
    setStockTakeBusy(true);
    try {
      let changed = 0;
      for (const product of state.products.filter(p => p.active && !p.trackImei && !p.trackSerial)) {
        const systemQty = stockFor(product);
        const counted = Number(stockCounts[product.id]);
        const delta = Number.isFinite(counted) && systemQty !== null ? Math.round(counted - systemQty) : 0;
        if (delta === 0) continue;
        const ok = await adjustStock(product.id, delta, stockTakeReason.trim() || 'Stock take adjustment', getExpectedBranchQtyForStockAdjustment(shopId, offline, systemQty));
        if (!ok) {
          // Stop on the first rejected adjustment. The store invalidates and
          // refreshes that product's server quantity when the compare-and-set
          // conflict is detected, so reopening Stock Take starts from fresh data.
          setStockTakeOpen(false);
          setStockCounts({});
          setBranchStockCacheVersion(version => version + 1);
          window.alert(`Stock take stopped because an adjustment was rejected. ${changed} earlier adjustment(s) were already committed and were not rolled back. Reopen Stock Take to reload the current branch quantities before continuing.`);
          return;
        }
        changed++;
      }
      setStockTakeOpen(false);
      setStockCounts({});
      if (changed === 0) window.alert('No stock differences to post.');
    } finally {
      stockTakeInFlightRef.current = false;
      setStockTakeBusy(false);
    }
  };

  const submitStockAdjustment = async () => {
    if (!stockAdj || stockAdjInFlightRef.current) return;
    stockAdjInFlightRef.current = true;
    setStockAdjBusy(true);
    try {
      const ok = await adjustStock(stockAdj.id, parseFloat(adjDelta) || 0, adjReason, getExpectedBranchQtyForStockAdjustment(shopId, offline, stockAdj.stock));
      setStockAdj(null);
      setAdjDelta('');
      if (!ok) {
        // Never leave the stale modal quantity available for another attempt.
        setBranchStockCacheVersion(version => version + 1);
        window.alert('Stock adjustment was not committed. Reopen Adjust Stock to load the latest branch quantity before retrying.');
      }
    } finally {
      stockAdjInFlightRef.current = false;
      setStockAdjBusy(false);
    }
  };

  const products = useMemo(() => {
    const q = search.trim().toLowerCase();
    return state.products
      .filter(p =>
        (!q || p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q) || p.barcode.includes(q) || p.brand.toLowerCase().includes(q)) &&
        (cat === 'all' || p.category === cat) &&
        (!lowOnly || (stockFor(p) !== null && (stockFor(p) as number) <= p.reorderLevel)),
      )
      .sort((a, b) => (lowOnly ? (stockFor(a) ?? Number.MAX_SAFE_INTEGER) - (stockFor(b) ?? Number.MAX_SAFE_INTEGER) : a.name.localeCompare(b.name)));
  }, [state.products, search, cat, lowOnly, stockFor]);

  const costHistory = useMemo(() => {
    if (!editing || isNew) return [] as Array<{ date: string; cost: number; qty: number; supplier: string; source: string }>;
    const purchases = (state.purchases || []).filter(po => po.status === 'received')
      .flatMap(po => po.items.filter(item => item.productId === editing.id && Number.isFinite(Number(item.cost)) && item.cost >= 0)
        .map(item => ({ date: po.processedAt || po.date, cost: Number(item.cost), qty: item.qty, supplier: po.supplierName, source: po.poNo || 'Purchase' })));
    const grns = (state.grns || []).filter(grn => grn.status === 'processed')
      .flatMap(grn => grn.items.filter(item => item.productId === editing.id && Number.isFinite(Number(item.costPrice)) && item.costPrice >= 0)
        .map(item => ({ date: grn.processedAt || grn.date, cost: Number(item.costPrice), qty: item.quantity, supplier: grn.supplierName, source: grn.grnNumber || 'GRN' })));
    return [...purchases, ...grns].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 8);
  }, [editing?.id, isNew, state.purchases, state.grns]);

  const categoryOptions = state.settings.categories?.length
    ? state.settings.categories
    : FALLBACK_CATEGORIES;
  const cats = ['all', ...Array.from(new Set([...categoryOptions, ...state.products.map(p => p.category)]))];
  const units = state.products.reduce((a, p) => a + (stockFor(p) ?? 0), 0);
  const catalogueRows = useMemo(() => buildStockCatalogueRows(state.products, product => stockFor(product as Product)), [state.products, stockFor]);
  const value = state.products.reduce((a, p) => a + (stockFor(p) ?? 0) * p.cost, 0);
  const retail = state.products.reduce((a, p) => a + (stockFor(p) ?? 0) * p.price, 0);
  const low = state.products.filter(p => stockFor(p) !== null && (stockFor(p) as number) <= p.reorderLevel).map(p => { const qty = stockFor(p) ?? 0; return { ...p, stock: qty, suggestedReorderQty: Math.max(0, p.reorderLevel * 2 - qty) }; });

  const setProductAttribute = (key: string, value: string) => {
    if (!editing) return;
    const attributes = { ...(editing.attributes || {}) };
    const trimmed = value.trim();
    if (trimmed) attributes[key] = trimmed;
    else delete attributes[key];
    setEditing({ ...editing, attributes: Object.keys(attributes).length ? attributes : undefined });
  };

  const openEditProduct = async (product: Product) => {
    const tracked = !!(product.trackImei || product.trackSerial);
    const branchIdAtOpen = selectedBranchId;
    const shopIdAtOpen = shopId;
    let initialStock = product.stock;
    let stockReady = true;
    if (shopIdAtOpen && !tracked && branchIdAtOpen !== 'local-main') {
      const result = await getCloudBranchStockQuantity(shopIdAtOpen, branchIdAtOpen, product.id);
      if (!result.ok) {
        stockReady = false;
        alert('The selected branch quantity could not be verified. Product details can still be edited, but stock editing is disabled. ' + result.error);
      } else {
        initialStock = result.qty;
      }
    }
    setBranchStockDraftDirty(false);
    setBranchStockEditReady(stockReady);
    setBranchStockExpectedQty(stockReady && shopIdAtOpen && !tracked && branchIdAtOpen !== 'local-main' ? initialStock : null);
    setBranchStockExpectedBranchId(stockReady && shopIdAtOpen && !tracked && branchIdAtOpen !== 'local-main' ? branchIdAtOpen : null);
    setBranchStockExpectedShopId(stockReady && shopIdAtOpen && !tracked && branchIdAtOpen !== 'local-main' ? shopIdAtOpen : null);
    setEditing({ ...product, stock: initialStock });
    setIsNew(false);
  };

  const saveProductChanges = async () => {
    if (!editing || !editing.name.trim()) return;
    const current = isNew ? null : state.products.find(p => p.id === editing.id);
    const currentTracked = !!(current?.trackImei || current?.trackSerial);
    const nextTracked = !!(editing.trackImei || editing.trackSerial);
    const inStockUnits = isNew ? 0 : state.units.filter(u => u.productId === editing.id && u.status === 'in_stock').length;

    const stockForTrackingValidation = !isNew && selectedBranchId !== 'local-main' ? (current?.stock ?? editing.stock) : editing.stock;
    if (nextTracked && stockForTrackingValidation !== inStockUnits) {
      alert(isNew
        ? 'Tracked products must start with stock 0. Receive stock through GRN or add individual units.'
        : `Cannot save this tracked product because stock (${stockForTrackingValidation}) does not match its in-stock units (${inStockUnits}). Reconcile the units first.`);
      return;
    }
    if (currentTracked && !nextTracked && inStockUnits > 0) {
      alert(`Cannot disable IMEI/Serial tracking while ${inStockUnits} unit(s) are still in stock. Sell, return, or otherwise reconcile those units first.`);
      return;
    }

    const duplicateBarcode = editing.barcode.trim();
    if (duplicateBarcode && state.products.some(x => x.id !== editing.id && x.barcode.trim() === duplicateBarcode)) {
      alert(`Barcode ${duplicateBarcode} is already assigned to another product. Please use a unique barcode.`);
      return;
    }

    // For a new tracked product, identifiers entered in this modal are created as
    // normal InventoryUnit records so the Units page is populated immediately.
    if (isNew && nextTracked && newUnitText.trim()) {
      const lines = newUnitText.split(/\r?\n/);
      const newUnits: InventoryUnit[] = [];
      const parseErrors: string[] = [];
      const seenImei = new Set(state.units.map(u => (u.imei || '').trim().toLowerCase()).filter(Boolean));
      const seenSerial = new Set(state.units.map(u => (u.serial || '').trim().toLowerCase()).filter(Boolean));
      for (let i = 0; i < lines.length; i++) {
        const raw = lines[i].trim();
        if (!raw) continue;
        const parts = raw.split(',').map(x => x.trim());
        let imei = '', serial = '';
        if (editing.trackImei && editing.trackSerial) {
          if (parts.length !== 2 || !parts[0] || !parts[1]) {
            parseErrors.push('Line ' + (i + 1) + ': enter IMEI,SERIAL');
            continue;
          }
          imei = parts[0]; serial = parts[1];
        } else if (editing.trackImei) {
          if (parts.length !== 1 || !parts[0]) {
            parseErrors.push('Line ' + (i + 1) + ': enter one IMEI');
            continue;
          }
          imei = parts[0];
        } else {
          if (parts.length !== 1 || !parts[0]) {
            parseErrors.push('Line ' + (i + 1) + ': enter one serial number');
            continue;
          }
          serial = parts[0];
        }
        const imeiKey = imei.toLowerCase();
        const serialKey = serial.toLowerCase();
        if (imei && seenImei.has(imeiKey)) { parseErrors.push('Line ' + (i + 1) + ': IMEI ' + imei + ' already exists.'); continue; }
        if (serial && seenSerial.has(serialKey)) { parseErrors.push('Line ' + (i + 1) + ': Serial ' + serial + ' already exists.'); continue; }
        if (imei) seenImei.add(imeiKey);
        if (serial) seenSerial.add(serialKey);
        newUnits.push({
          id: uid(),
          productId: editing.id,
          imei: imei || undefined,
          serial: serial || undefined,
          status: 'in_stock',
          createdAt: new Date().toISOString(),
        });
      }
      if (parseErrors.length) {
        alert(parseErrors.join('\n'));
        return;
      }
      const savedProduct = await saveProduct({ ...editing, stock: 0 });
      if (!savedProduct) {
        alert('The product could not be saved. Check required fields, permissions, branch selection, or duplicate SKU/barcode.');
        return;
      }
      const result = await saveUnitsBulk(newUnits, [editing]);
      if (!result.ok || result.errors.length) {
        alert(result.errors.length ? result.errors.join('\n') : 'The product was saved, but the unit identifiers could not be added.');
        return;
      }
    } else {
      const branchScopedExisting = Boolean(shopId) && !isNew && selectedBranchId !== 'local-main' && !!current;
      const branchStockEdit = branchScopedExisting && !currentTracked && !nextTracked;
      const shouldApplyBranchStockEdit = branchStockEdit && branchStockDraftDirty;
      const currentBranchStock = shouldApplyBranchStockEdit ? branchStockExpectedQty : null;
      const branchStockValidation = shouldApplyBranchStockEdit
        ? validateBranchStockEdit({
          expectedShopId: branchStockExpectedShopId,
          expectedBranchId: branchStockExpectedBranchId,
          selectedShopId: shopId,
          selectedBranchId,
          expectedQuantity: currentBranchStock,
          nextQuantity: editing.stock,
        })
        : { ok: true as const, delta: 0 };
      if (!branchStockValidation.ok) {
        alert(branchStockValidation.error);
        return;
      }
      const branchStockDelta = shouldApplyBranchStockEdit ? branchStockValidation.delta : 0;
      const productForSave = branchScopedExisting ? { ...editing, stock: current!.stock } : editing;
      const forceZeroStock = isNew && !branchStockReady && !nextTracked && editing.stock > 0;
      const saved = await saveProduct(forceZeroStock ? { ...productForSave, stock: 0 } : productForSave);
      if (!saved) {
        alert('The product could not be saved. Check required fields, permissions, branch selection, or duplicate SKU/barcode.');
        return;
      }
      if (shouldApplyBranchStockEdit && branchStockDelta !== 0) {
        const adjusted = await adjustStock(editing.id, branchStockDelta, 'Inventory product editor stock change', currentBranchStock as number);
        if (!adjusted) {
          // The compare-and-set guard may reject a stale quantity after the
          // server branch quantity changes. Invalidate the baseline so repeated
          // Save clicks cannot resend the same stale expected quantity.
          setBranchStockExpectedQty(null);
          setBranchStockExpectedBranchId(null);
          setBranchStockExpectedShopId(null);
          setBranchStockEditReady(false);
          alert('Product details were saved, but branch stock was not changed. The server quantity changed after this editor was opened. Close and reopen this editor to load the latest branch quantity before trying again.');
          return;
        }
      }
      if (forceZeroStock) alert('Product created successfully. Initial stock was set to 0 because the default branch is unavailable. Connect online, refresh branch data, then adjust stock.');
    }
    setEditing(null);
    setBranchStockDraftDirty(false);
    setBranchStockEditReady(true);
    setBranchStockExpectedQty(null);
    setBranchStockExpectedBranchId(null);
    setBranchStockExpectedShopId(null);
    setNewUnitText('');
  };

  const save = async () => {
    if (saveInFlightRef.current || !editing || !editing.name.trim()) return;
    saveInFlightRef.current = true;
    setSaving(true);
    try {
      await saveProductChanges();
    } finally {
      saveInFlightRef.current = false;
      setSaving(false);
    }
  };

  const num = (v: string) => Number(v.replace(/[^\d.]/g, '')) || 0;

  const openRestock = (product: Product) => {
    setRestocking(product);
    setRestockQty('1');
    setRestockCost(String(product.cost ?? 0));
    setRestockSupplierId(product.supplierId && state.suppliers.some(s => s.id === product.supplierId) ? product.supplierId : (state.suppliers.find(s => String(s.name || '').trim().toLowerCase() === 'auto general')?.id || ''));
    setUpdateRestockPrice(false);
    setRestockSellPrice(String(product.price ?? 0));
    setRestockUnitText('');
  };

  const submitRestock = async () => {
    const product = restocking;
    if (!product || restockBusy) return;
    if (!can('page:purchases')) {
      alert('You need Purchases / GRN permission to receive stock with a supplier and purchase-cost history.');
      return;
    }
    const supplier = state.suppliers.find(s => s.id === restockSupplierId);
    const qty = Number(restockQty);
    const cost = Number(restockCost);
    const sellingPrice = Number(restockSellPrice);
    if (!supplier) { alert('Select a supplier before receiving stock.'); return; }
    if (!Number.isInteger(qty) || qty <= 0) { alert('Quantity must be a positive whole number.'); return; }
    if (!Number.isFinite(cost) || cost < 0) { alert('Unit cost cannot be negative.'); return; }
    if (updateRestockPrice && (!Number.isFinite(sellingPrice) || sellingPrice < 0)) { alert('Selling price is invalid.'); return; }

    let unitIdentifiers: Array<{ imei?: string; serial?: string }> | undefined;
    if (product.trackImei || product.trackSerial) {
      const lines = restockUnitText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      if (lines.length !== qty) {
        alert(`Enter exactly ${qty} IMEI/Serial line(s) for this tracked product.`);
        return;
      }
      unitIdentifiers = [];
      for (let index = 0; index < lines.length; index++) {
        const parts = lines[index].split(',').map(part => part.trim());
        let imei: string | undefined;
        let serial: string | undefined;
        if (product.trackImei && product.trackSerial) {
          if (parts.length !== 2 || !parts[0] || !parts[1]) {
            alert(`Line ${index + 1}: enter IMEI,SERIAL.`);
            return;
          }
          imei = parts[0]; serial = parts[1];
        } else if (product.trackImei) {
          if (parts.length !== 1 || !parts[0]) {
            alert(`Line ${index + 1}: enter one IMEI.`);
            return;
          }
          imei = parts[0];
        } else {
          if (parts.length !== 1 || !parts[0]) {
            alert(`Line ${index + 1}: enter one serial number.`);
            return;
          }
          serial = parts[0];
        }
        unitIdentifiers.push({ ...(imei ? { imei } : {}), ...(serial ? { serial } : {}) });
      }
    }

    setRestockBusy(true);
    let draftCreated = false;
    try {
      const draft = saveGRNDraft({
        supplierId: supplier.id,
        supplierName: supplier.name,
        notes: 'Inventory quick restock for ' + product.name,
        items: [{
          productId: product.id,
          name: product.name,
          qty,
          cost,
          sellingPrice: updateRestockPrice ? sellingPrice : product.price,
          updateSellingPrice: updateRestockPrice,
          ...(unitIdentifiers ? { unitIdentifiers } : {}),
        }],
        total: qty * cost,
      });
      if (!draft.ok || !draft.purchase) {
        alert(draft.error || 'The restock GRN could not be created. Stock was not intentionally changed.');
        return;
      }
      draftCreated = true;
      const received = await processGRN(draft.purchase.id, user?.name || 'Unknown');
      if (!received.ok) {
        setRestocking(null);
        setRestockUnitText('');
        alert((received.error || 'The stock receipt did not complete.') + '\nThe GRN draft was kept. Open Goods Received Notes to review or retry that draft; do not create another receipt for the same delivery until its status is checked.');
        return;
      }
      setRestocking(null);
      setRestockUnitText('');
      alert(`Stock received: ${product.name} +${qty}. Existing stock was retained; the purchase cost was recorded in GRN history.`);
    } catch (error) {
      if (draftCreated) { setRestocking(null); setRestockUnitText(''); }
      alert((error instanceof Error ? error.message : 'The stock receipt could not be completed.') + (draftCreated ? '\nA GRN draft may already exist. Check Goods Received Notes before retrying to avoid duplicate receipts.' : ''));
    } finally {
      setRestockBusy(false);
    }
  };

  return (
    <div>
      <section className="catalog-print-area">
        <header className="catalog-print-header">
          <div><div className="catalog-print-kicker">NEXFIX POS · INVENTORY CATALOGUE</div><h1>{state.settings.shopName || 'Shop'} — Full Stock List</h1><p>Selected POS branch · Generated {new Date().toLocaleString()}</p></div>
          <div className="catalog-print-count">{catalogueRows.length} products</div>
        </header>
        <table><thead><tr><th>#</th><th>Product</th><th>Category</th><th>SKU / Code</th><th>Barcode</th><th>Qty</th><th className="catalog-price">Selling price (Rs.)</th><th>Status</th></tr></thead>
          <tbody>{catalogueRows.map((item, index) => <tr key={item.id}><td>{index + 1}</td><td><strong>{item.name}</strong>{item.brand ? <small>{item.brand}</small> : null}</td><td>{item.category}</td><td>{item.sku || '—'}</td><td>{item.barcode || '—'}</td><td>{item.stock === null ? 'Not verified' : item.stock}</td><td className="catalog-price">{item.sellingPrice.toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td><td>{item.status === 'out-of-stock' ? 'Out of stock' : item.status === 'low-stock' ? 'Low stock' : item.status === 'unavailable' ? 'Not verified' : 'In stock'}</td></tr>)}</tbody>
        </table>
        <footer>Customer-safe price list · Purchase cost and margin are not included · {state.settings.phone || ''}</footer>
      </section>
      {!shopId && <div className="rounded-xl border border-amber-300 bg-amber-50 text-amber-900 px-4 py-3 text-sm mb-4">Local-only mode: quantities below come from this PC’s saved POS data. Product edits and stock changes are not sent to a different Cloud shop or other POS devices. Separately authorized Google Drive backup may still run under its own Recovery Key and backup settings. Restore the original Cloud shop binding or complete a verified migration before multi-PC Cloud Sync resumes.</div>}
      <div className="flex flex-wrap items-start justify-between gap-4 mb-6">
        <div>
          <Badge tone="blue" className="uppercase mb-2"><Layers size={11} /> Stock Control</Badge>
          <h1 className="text-[26px] sm:text-3xl font-extrabold text-ink tracking-tight">Inventory</h1>
          <p className="text-sm text-sub mt-1">
            {fmtNum(state.products.length)} products · {branchStockReady ? fmtNum(units) : '—'} {selectedBranchId === 'local-main' ? 'units' : 'branch units'} · {branchStockReady ? low.length : '—'} low-stock alerts
          </p>
        </div>
        {!branchStockReady && <div className="rounded-xl border border-amber-300 bg-amber-50 text-amber-900 px-4 py-3 text-sm">{branchStockLoadMessage || (multipleBranches && selectedBranchId === 'local-main' ? 'This POS is not assigned to an active branch. Ask the shop admin to assign this PC before editing stock.' : 'Selected branch stock is not loaded. Connect online and reopen Inventory to refresh stock totals and adjustment actions.')}</div>}
        <div className="flex flex-wrap items-center gap-2.5">
          <PageBackButton fallbackTo="/dashboard" />
          <button type="button" className="btn btn-soft" disabled={!branchStockReady || !catalogueRows.length || catalogueRows.some(row => row.stock === null)} title={!branchStockReady ? 'Load and verify the selected branch stock before exporting.' : 'Print the complete active stock catalogue or choose Save as PDF.'} onClick={() => window.print()}><Printer size={15} /> Print / Save stock PDF</button>
          {can('act:manageStock') && (
            <>
              <button type="button" className="btn btn-soft" disabled={!branchStockReady} title={!branchStockReady ? (multipleBranches && selectedBranchId === 'local-main' ? 'This POS is not assigned to an active branch' : 'Load selected branch stock before stock take') : 'Stock take'} onClick={() => { setStockCounts(Object.fromEntries(state.products.filter(p => p.active && !p.trackImei && !p.trackSerial).map(p => [p.id, String(stockFor(p) ?? '')]))); setStockTakeOpen(true); }}>
                <ClipboardCheck size={15} /> Stock take
              </button>
              <button type="button" className="btn btn-soft" onClick={() => setCatMgrOpen(true)}>
                <Layers size={15} /> Categories
              </button>
              <button
                className="btn btn-primary"
                onClick={() => { setBranchStockDraftDirty(false); setBranchStockEditReady(branchStockReady); setBranchStockExpectedQty(null); setBranchStockExpectedBranchId(null); setBranchStockExpectedShopId(null); setEditing(blankProduct(state.settings.lowStockDefault, state.products)); setNewUnitText(''); setIsNew(true); }}
              >
                <Plus size={15} /> Add Product
              </button>
            </>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        {[
          { icon: Package, label: 'Products', value: fmtNum(state.products.length), tint: 'from-sky-500 to-blue-600' },
          { icon: Boxes, label: selectedBranchId === 'local-main' ? 'Units in stock' : 'Branch units', value: branchStockReady ? fmtNum(units) : '—', tint: 'from-violet-500 to-indigo-600' },
          { icon: Banknote, label: 'Stock value (cost)', value: !branchStockReady ? '—' : can('act:viewCost') ? fmtRs(value, false) : 'Rs. ••••••', tint: 'from-emerald-500 to-teal-600' },
          { icon: AlertTriangle, label: 'Low stock', value: branchStockReady ? fmtNum(low.length) : '—', tint: 'from-amber-500 to-orange-600' },
        ].map(s => (
          <div key={s.label} className="card p-4 flex items-center gap-3.5">
            <span className={`w-10 h-10 rounded-xl bg-gradient-to-br ${s.tint} text-white flex items-center justify-center shadow-md shrink-0`}>
              <s.icon size={17} />
            </span>
            <div className="min-w-0">
              <div className="text-[10.5px] font-bold tracking-wider uppercase text-faint">{s.label}</div>
              <div className="num text-lg font-extrabold text-ink truncate">{s.value}</div>
            </div>
          </div>
        ))}
      </div>

      <div className="card p-4 mb-5 flex flex-wrap items-center gap-3">
        <SearchInput value={search} onChange={setSearch} placeholder="Search by name, SKU, barcode, brand..." className="flex-1 min-w-[220px]" />
        <select className="input w-44" value={cat} onChange={e => setCat(e.target.value)}>
          {cats.map(c => <option key={c} value={c}>{c === 'all' ? 'All categories' : c}</option>)}
        </select>
        <button onClick={() => setParams(lowOnly ? {} : { low: '1' })} className={`btn ${lowOnly ? 'btn-primary' : 'btn-soft'}`}>
          <AlertTriangle size={15} /> Low stock only
        </button>
      </div>

      <div className="card mb-4 p-4">
        <div className="text-sm font-bold text-ink mb-2">Low stock reorder hints</div>
        {low.length === 0 ? <div className="text-sm text-sub">No low-stock products.</div> : <div className="flex flex-wrap gap-2">{low.slice(0, 12).map(p => <Badge key={p.id} tone="amber">{p.name}: order {fmtNum(p.suggestedReorderQty)}</Badge>)}</div>}
      </div>

      <div className="card overflow-hidden">
        {filteredEmpty(products.length) ? (
          <EmptyState icon={<Package size={26} />} title="No products found" sub={lowOnly ? 'No low stock items — all healthy' : 'Try a different search'} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[880px]">
              <thead><tr>
                <th className="th">Product</th><th className="th">Category</th>
                {can('act:viewCost') && <th className="th">Cost</th>}
                <th className="th">Price</th><th className="th">Stock</th><th className="th">Suggested reorder</th>
                {can('act:viewCost') && <th className="th">Stock Value</th>}
                {can('act:manageStock') && <th className="th !text-right">Actions</th>}
              </tr></thead>
              <tbody>
                {products.map(p => {
                  const tracked = !!(p.trackImei || p.trackSerial);
                  const currentStock = stockFor(p);
                  return <tr key={p.id} className="hover:bg-raised/40 transition-colors">
                    <td className="td">
                      <div className="font-semibold text-ink">{p.name}</div>
                      <div className="flex items-center gap-2 text-[11px] text-faint mt-0.5">
                        <span className="flex items-center gap-1"><Tag size={10} /> {p.sku}</span>
                        <span className="flex items-center gap-1"><Barcode size={10} /> {p.barcode}</span>
                        {p.trackImei && <Badge tone="violet" className="!text-[9px] !py-0">IMEI</Badge>}
                        {p.trackSerial && <Badge tone="violet" className="!text-[9px] !py-0">SERIAL</Badge>}
                      </div>
                    </td>
                    <td className="td"><Badge tone="slate">{p.category}</Badge></td>
                    {can('act:viewCost') && <td className="td num text-sub">{fmtRs(p.cost)}</td>}
                    <td className="td num font-semibold text-ink">{fmtRs(p.price)}</td>
                    <td className="td">
                      <div className="flex items-center gap-2"><span className={`num font-bold ${currentStock === null ? 'text-sub' : currentStock === 0 ? 'text-rose-500' : currentStock <= p.reorderLevel ? 'text-amber-500' : 'text-ink'}`}>{currentStock === null ? '—' : currentStock}</span>{currentStock !== null && currentStock <= p.reorderLevel && <Badge tone={currentStock === 0 ? 'rose' : 'amber'}>{currentStock === 0 ? 'OUT' : 'LOW'}</Badge>}</div>
                      <div className="w-24 h-1.5 rounded-full bg-raised mt-1.5 overflow-hidden"><div className={`h-full rounded-full ${currentStock === null ? 'bg-slate-300' : currentStock === 0 ? 'bg-rose-500' : currentStock <= p.reorderLevel ? 'bg-amber-500' : 'bg-emerald-500'}`} style={{ width: `${currentStock === null ? 0 : Math.min(100, (currentStock / Math.max(p.reorderLevel * 3, 1)) * 100)}%` }} /></div>
                    </td><td className="td num font-semibold text-sub">{currentStock === null ? '—' : Math.max(0, p.reorderLevel * 2 - currentStock)}</td>
                    {can('act:viewCost') && <td className="td num text-sub">{currentStock === null ? '—' : fmtRs(currentStock * p.cost)}</td>}
                    {can('act:manageStock') && <td className="td"><div className="flex items-center justify-end gap-1">
                      <button className={`icon-btn !w-8 !h-8 ${tracked || !branchStockReady || currentStock === null ? 'opacity-40 cursor-not-allowed' : ''}`} title={!branchStockReady ? (multipleBranches && selectedBranchId === 'local-main' ? 'This POS is not assigned to an active branch' : 'Load selected branch stock first') : currentStock === null ? 'This product branch quantity is not loaded; refresh branch stock first' : tracked ? 'Use GRN or Units for tracked stock' : 'Adjust stock'} disabled={tracked || !branchStockReady || currentStock === null} onClick={() => { setStockAdj({ ...p, stock: currentStock ?? p.stock }); setAdjDelta(''); }}><Boxes size={14} /></button>
                      <button className="icon-btn !w-8 !h-8" title="Edit product details" onClick={() => { void openEditProduct(p); }}><Pencil size={14} /></button>
                      {can('page:purchases') && <button className="icon-btn !w-8 !h-8" title="Receive more stock for this existing product" disabled={!branchStockReady} onClick={() => openRestock(p)}><PackageCheck size={14} /></button>}
                      {can('act:deleteRecords') && <button className="icon-btn !w-8 !h-8 hover:!bg-rose-500/10 hover:!text-rose-500" title="Delete" onClick={() => setDeleting(p)}><Trash2 size={14} /></button>}
                    </div></td>}
                  </tr>;
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {can('act:viewCost') && <div className="mt-4 text-xs text-faint">Retail value of all stock: <b className="text-sub num">{fmtRs(retail)}</b> · Potential margin <b className="text-emerald-500 num">{fmtRs(retail - value)}</b></div>}

      <Modal open={!!editing} onClose={() => { setEditing(null); setBranchStockDraftDirty(false); setBranchStockEditReady(true); setBranchStockExpectedQty(null); setBranchStockExpectedBranchId(null); setBranchStockExpectedShopId(null); }} title={isNew ? 'Add product' : 'Edit product'} sub={isNew ? 'New item in your catalog' : editing?.name} wide
        footer={
          <div className="flex gap-2 justify-end">
            <button type="button" className="btn btn-soft" onClick={() => { setEditing(null); setBranchStockDraftDirty(false); setBranchStockEditReady(true); setBranchStockExpectedQty(null); setBranchStockExpectedBranchId(null); setBranchStockExpectedShopId(null); }}>Cancel</button>
            <button type="button" className="btn btn-primary" onClick={save} disabled={saving || !editing?.name.trim() || (editing && (editing.trackImei || editing.trackSerial) && editing.stock !== (isNew ? 0 : state.units.filter(u => u.productId === editing.id && u.status === 'in_stock').length)) || (editing && !isNew && (state.products.find(p => p.id === editing.id)?.trackImei || state.products.find(p => p.id === editing.id)?.trackSerial) && !(editing.trackImei || editing.trackSerial) && state.units.filter(u => u.productId === editing.id && u.status === 'in_stock').length > 0)}>
              {isNew ? <Plus size={15} /> : <Pencil size={15} />} {saving ? 'Saving…' : isNew ? 'Add product' : 'Save changes'}
            </button>
          </div>
        }
      >
        {editing && (() => {
          const tracked = !!(editing.trackImei || editing.trackSerial);
          const current = isNew ? null : state.products.find(p => p.id === editing.id);
          const currentTracked = !!(current?.trackImei || current?.trackSerial);
          const inStockUnits = isNew ? 0 : state.units.filter(u => u.productId === editing.id && u.status === 'in_stock').length;
          const stockAligned = editing.stock === inStockUnits;
          return <div className="space-y-4">
            <Field label="Product name"><input className="input" value={editing.name} onChange={e => setEditing({ ...editing, name: e.target.value })} placeholder="e.g. Samsung Galaxy A15 5G" /></Field>
            <div className="grid sm:grid-cols-3 gap-4">
              <Field label="SKU / Code"><input className="input num" value={editing.sku} onChange={e => setEditing({ ...editing, sku: e.target.value })} /></Field>
              <Field label="Barcode"><input className="input num" value={editing.barcode} onChange={e => setEditing({ ...editing, barcode: e.target.value })} /></Field>
              <Field label="Brand"><input className="input" value={editing.brand} onChange={e => setEditing({ ...editing, brand: e.target.value })} /></Field>
            </div>
            <div className="grid sm:grid-cols-2 gap-4">
              <Field label="Category"><select className="input" value={editing.category} onChange={e => setEditing({ ...editing, category: e.target.value })}>{categoryOptions.map(c => <option key={c}>{c}</option>)}</select></Field>
              <Field label="Supplier"><SearchableSelect value={editing.supplierId || ''} options={state.suppliers} onChange={v => setEditing({ ...editing, supplierId: v || undefined })} placeholder="Search supplier by name or phone…" ariaLabel="Product supplier" clearable getLabel={s => s.name} getSearchText={s => [s.name,s.phone].filter(Boolean).join(' ')} renderOption={s => <><div className="font-semibold text-ink text-sm">{s.name}</div><div className="text-[11px] text-sub">{s.phone}</div></>} /></Field>
            </div>
            <div className="rounded-xl border border-line bg-raised/40 p-4 space-y-3">
              <div>
                <div className="text-sm font-bold text-ink">Device attributes <span className="text-xs font-normal text-faint">optional</span></div>
                <div className="text-[11px] text-sub mt-0.5">Useful for phone and laptop identification. Existing custom attributes are preserved.</div>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <Field label="Storage"><input className="input" value={String(editing.attributes?.storage ?? '')} onChange={e => setProductAttribute('storage', e.target.value)} placeholder="128GB / 512GB" /></Field>
                <Field label="RAM"><input className="input" value={String(editing.attributes?.ram ?? '')} onChange={e => setProductAttribute('ram', e.target.value)} placeholder="8GB / 16GB" /></Field>
                <Field label="Color"><input className="input" value={String(editing.attributes?.color ?? '')} onChange={e => setProductAttribute('color', e.target.value)} placeholder="Black / Blue" /></Field>
                <Field label="CPU"><input className="input" value={String(editing.attributes?.cpu ?? '')} onChange={e => setProductAttribute('cpu', e.target.value)} placeholder="Core i5 / Ryzen 5" /></Field>
              </div>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
              <Field label="Cost (Rs.)"><input className="input num" value={editing.cost || ''} onChange={e => setEditing({ ...editing, cost: num(e.target.value) })} /></Field>
              <Field label="Sell price (Rs.)"><input className="input num" value={editing.price || ''} onChange={e => setEditing({ ...editing, price: num(e.target.value) })} /></Field>
              <Field label="Stock" hint={tracked ? `Controlled by ${currentTracked ? 'tracked units / GRN' : 'GRN / Units'}` : (!isNew && selectedBranchId !== 'local-main' ? (branchStockEditReady ? 'Sets the selected branch quantity. Use GRN for supplier receipts and purchase-cost history.' : 'Connect online to verify this product quantity before editing stock.') : (!branchStockReady ? (multipleBranches && selectedBranchId === 'local-main' ? 'This POS is not assigned to an active branch. Ask the shop admin to assign this PC before editing stock.' : 'Load the default branch stock before setting initial stock.') : undefined))}><input className="input num" type="number" min={0} step={1} value={editing.stock} disabled={tracked || (!branchStockReady && (isNew || selectedBranchId === 'local-main')) || (!isNew && selectedBranchId !== 'local-main' && !branchStockEditReady)} onChange={e => { setBranchStockDraftDirty(true); setEditing({ ...editing, stock: Math.round(num(e.target.value)) }); }} />{((!branchStockReady && (isNew || selectedBranchId === 'local-main')) || (!isNew && selectedBranchId !== 'local-main' && !branchStockEditReady)) && <div className="mt-1 text-xs text-amber-700">{multipleBranches && selectedBranchId === 'local-main' ? 'This POS is not assigned to an active branch. Ask the shop admin to assign this PC before editing stock.' : 'Connect online and verify branch stock before changing this quantity.'}</div>}{!tracked && !isNew && selectedBranchId !== 'local-main' && <div className="mt-1 text-xs text-sub">Current branch quantity: {branchStockEditReady ? editing.stock : 'not loaded'}. Saving a changed quantity posts an audited stock adjustment; other branches are not changed.</div>}{tracked && <div className={`mt-1 text-xs ${stockAligned ? 'text-emerald-600' : 'text-amber-600'}`}>{isNew ? 'Start at 0; receive stock through GRN or add units.' : `In-stock units: ${inStockUnits}. Stock is ${stockAligned ? 'aligned.' : 'not aligned — reconcile units before enabling/saving tracking.'}`}</div>}</Field>
              <Field label="Low-stock alert at"><input className="input num" value={editing.reorderLevel || ''} onChange={e => setEditing({ ...editing, reorderLevel: Math.round(num(e.target.value)) })} /></Field>
            </div>
            {editing.price > 0 && editing.cost > 0 && <div className="rounded-xl bg-emerald-500/[0.07] border border-emerald-500/20 px-4 py-3 text-sm flex justify-between"><span className="text-sub">Margin per unit</span><span className="num font-bold text-emerald-500">{fmtRs(editing.price - editing.cost)} ({Math.round(((editing.price - editing.cost) / editing.price) * 100)}%)</span></div>}
            {!isNew && <section className="rounded-xl border border-line overflow-hidden">
              <div className="px-4 py-3 bg-raised border-b border-line"><div className="font-semibold text-sm">Recent purchase cost history</div><div className="text-xs text-sub mt-0.5">Actual received Purchase / GRN line costs for this SKU, newest first.</div></div>
              {costHistory.length ? <div className="overflow-x-auto"><table className="table w-full"><thead><tr><th className="th">Date</th><th className="th">Source</th><th className="th">Supplier</th><th className="th text-right">Unit cost</th><th className="th text-right">Qty</th></tr></thead><tbody>{costHistory.map((row,i)=><tr key={row.source+'-'+row.date+'-'+i}><td className="td">{fmtDate(row.date)}</td><td className="td">{row.source}</td><td className="td">{row.supplier || '—'}</td><td className="td text-right num font-semibold">{fmtRs(row.cost)}</td><td className="td text-right num">{row.qty}</td></tr>)}</tbody></table></div> : <div className="p-3 text-sm text-sub">No received purchase / GRN cost history is recorded for this product yet.</div>}
            </section>}
            <div className="grid sm:grid-cols-2 gap-3">
              <label className={`flex items-center gap-3 rounded-xl bg-raised border border-line px-4 py-3 ${!isNew && editing.trackImei !== current?.trackImei && !stockAligned ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}><input type="checkbox" className="accent-violet-600 w-4 h-4" checked={!!editing.trackImei} disabled={!isNew && editing.trackImei !== current?.trackImei && !stockAligned} onChange={e => setEditing({ ...editing, trackImei: e.target.checked })} /><span className="flex items-center gap-2 text-sm text-ink font-medium"><ScanBarcode size={15} className="text-violet-500" /> Track IMEI</span></label>
              <label className={`flex items-center gap-3 rounded-xl bg-raised border border-line px-4 py-3 ${!isNew && editing.trackSerial !== current?.trackSerial && !stockAligned ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}><input type="checkbox" className="accent-violet-600 w-4 h-4" checked={!!editing.trackSerial} disabled={!isNew && editing.trackSerial !== current?.trackSerial && !stockAligned} onChange={e => setEditing({ ...editing, trackSerial: e.target.checked })} /><span className="text-sm text-ink font-medium">Track Serial No.</span></label>
            </div>
            {currentTracked && !tracked && inStockUnits > 0 && <p className="text-xs font-medium text-rose-600">Tracking cannot be disabled while in-stock units remain. Reconcile those units first.</p>}
            {isNew && tracked && (
              <div className="rounded-xl border border-violet-500/25 bg-violet-500/[0.07] p-4 space-y-3 shadow-sm">
                <div>
                  <div className="flex items-center gap-2"><ClipboardCheck size={16} className="text-violet-500" /><div className="text-sm font-bold text-ink">Initial IMEI / Serial numbers</div></div>
                  <p className="text-xs text-sub mt-0.5">
                    Add one unit per line. {editing.trackImei && editing.trackSerial
                      ? 'For both, use IMEI,SERIAL on each line.'
                      : editing.trackImei ? 'Enter one IMEI per line.' : 'Enter one serial number per line.'}
                  </p>
                </div>
                <textarea
                  className="input min-h-[150px] font-mono text-sm bg-raised text-ink"
                  value={newUnitText}
                  onChange={e => setNewUnitText(e.target.value)}
                  placeholder={editing.trackImei && editing.trackSerial
                    ? '356789012345678,ABC123\n356789012345679,ABC124'
                    : editing.trackImei
                      ? '356789012345678\n356789012345679'
                      : 'SN-ABC123\nSN-ABC124'}
                  aria-label="Initial IMEI or serial numbers"
                />
                <p className="text-[11px] text-sub">Optional — you can add identifiers now or later from the Units / IMEI & Serial page or GRN. Blank lines are ignored; duplicate identifiers are rejected.</p>
              </div>
            )}
            <Field label="Warranty (months)" hint="Editable any time in this product. Each new sale snapshots this value, so later product edits do not change that sale's bill."><input className="input num" value={editing.warrantyMonths || ''} onChange={e => setEditing({ ...editing, warrantyMonths: Math.round(num(e.target.value)) || undefined })} placeholder="e.g. 6, 12, 24" /></Field>
            <p className="text-[11px] text-amber-600 dark:text-amber-400">Important: CAA Direction No. 37 requires at least 6 months for applicable electrical/electronic products. Check applicability before setting a shorter period.</p>
            <label className="flex items-center justify-between gap-3 rounded-xl bg-raised border border-line px-4 py-3 cursor-pointer">
              <span><span className="block text-sm font-semibold text-ink">Active in POS</span><span className="block text-xs text-sub mt-0.5">Turn off to hide this product from normal selling lists without deleting its history.</span></span>
              <input type="checkbox" className="accent-violet-600 w-4 h-4 shrink-0" checked={editing.active !== false} onChange={e => setEditing({ ...editing, active: e.target.checked })} />
            </label>
            
          </div>;
        })()}
      </Modal>

      <Modal open={!!restocking} onClose={() => { if (!restockBusy) setRestocking(null); }} title="Receive stock for existing product" sub={restocking?.name} wide>
        {restocking && <div className="space-y-4">
          <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/[0.06] p-3 text-sm text-sub">
            This adds the new quantity to the existing product. It does not create a duplicate item. The received purchase cost is recorded in GRN history; the current product cost updates to this receipt's unit cost.
          </div>
          <div className="grid sm:grid-cols-2 gap-4">
            <Field label="Supplier">
              <select className="input" value={restockSupplierId} onChange={e => setRestockSupplierId(e.target.value)} disabled={restockBusy}>
                <option value="">Select supplier...</option>
                {state.suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </Field>
            <Field label="Quantity to add" hint={restocking.trackImei || restocking.trackSerial ? 'Must match the number of IMEI/Serial entries below.' : 'Added to the current stock balance.'}>
              <input className="input num" type="number" min={1} step={1} value={restockQty} onChange={e => setRestockQty(e.target.value)} disabled={restockBusy} />
            </Field>
            <Field label="New unit cost (Rs.)">
              <input className="input num" type="number" min={0} step="0.01" value={restockCost} onChange={e => setRestockCost(e.target.value)} disabled={restockBusy} />
            </Field>
            <Field label="Update selling price too?">
              <div className="flex items-center gap-3 min-h-10">
                <input type="checkbox" className="accent-violet-600 w-4 h-4" checked={updateRestockPrice} onChange={e => setUpdateRestockPrice(e.target.checked)} disabled={restockBusy} />
                <span className="text-sm text-sub">Keep current price unless checked</span>
              </div>
              {updateRestockPrice && <input className="input num mt-2" type="number" min={0} step="0.01" value={restockSellPrice} onChange={e => setRestockSellPrice(e.target.value)} disabled={restockBusy} />}
            </Field>
          </div>
          {(restocking.trackImei || restocking.trackSerial) && <Field label="IMEI / Serial numbers" hint={restocking.trackImei && restocking.trackSerial ? 'One pair per line: IMEI,SERIAL' : restocking.trackImei ? 'One IMEI per line' : 'One serial number per line'}>
            <textarea className="input min-h-[130px] font-mono text-sm" value={restockUnitText} onChange={e => setRestockUnitText(e.target.value)} placeholder={restocking.trackImei && restocking.trackSerial ? '356789012345678,ABC123' : restocking.trackImei ? '356789012345678' : 'SN-ABC123'} disabled={restockBusy} />
          </Field>}
          <div className="flex items-center justify-between rounded-xl bg-raised border border-line px-4 py-3">
            <span className="text-sm font-semibold text-sub">Receipt total</span>
            <span className="num text-lg font-extrabold text-ink">{fmtRs(Math.max(0, Number(restockQty) || 0) * Math.max(0, Number(restockCost) || 0))}</span>
          </div>
          <div className="flex gap-2 justify-end">
            <button type="button" className="btn btn-soft" onClick={() => setRestocking(null)} disabled={restockBusy}>Cancel</button>
            <button type="button" className="btn btn-primary" onClick={submitRestock} disabled={restockBusy || !branchStockReady || !restockSupplierId || !Number.isInteger(Number(restockQty)) || Number(restockQty) <= 0}>
              <PackageCheck size={15} /> {restockBusy ? 'Receiving…' : 'Receive stock'}
            </button>
          </div>
        </div>}
      </Modal>

      <Modal open={!!deleting} onClose={() => setDeleting(null)} title="Delete product?" sub={deleting?.name}>
        <p className="text-sm text-sub">This removes <b className="text-ink">{deleting?.name}</b> from the catalog. Past bills keep their records.</p>
        <div className="flex gap-2.5 mt-5"><button className="btn btn-danger-soft flex-1" onClick={() => { if (deleting) deleteProduct(deleting.id); setDeleting(null); }}><Trash2 size={15} /> Delete</button><button className="btn btn-soft flex-1" onClick={() => setDeleting(null)}>Keep product</button></div>
      </Modal>

      <Modal open={stockTakeOpen} onClose={() => { if (!stockTakeInFlightRef.current) setStockTakeOpen(false); }} title="Stock take" sub="Compare physical count with system quantity and post adjustments">
        <div className="space-y-4">
          <div className="rounded-xl bg-raised border border-line px-4 py-3 text-sm text-sub">Tracked IMEI/serial stock is excluded here. Reconcile those through Units/GRN.</div>
          <div className="max-h-[55vh] overflow-y-auto rounded-xl border border-line divide-y divide-line">
            {state.products.filter(p => p.active && !p.trackImei && !p.trackSerial).map(p => { const systemQty = stockFor(p); const counted = Number(stockCounts[p.id]); const delta = Number.isFinite(counted) && systemQty !== null ? counted - systemQty : 0; return <div key={p.id} className="p-3 flex items-center gap-3"><div className="min-w-0 flex-1"><div className="font-semibold text-ink truncate">{p.name}</div><div className="text-[11px] text-sub">System {systemQty === null ? '—' : systemQty} · Difference <span className={delta === 0 ? 'text-sub' : delta > 0 ? 'text-emerald-600' : 'text-rose-500'}>{delta > 0 ? '+' : ''}{delta}</span></div></div><input className="input num !w-28" type="number" min={0} value={stockCounts[p.id] ?? ''} disabled={stockTakeBusy || systemQty === null} onChange={e => setStockCounts(s => ({ ...s, [p.id]: e.target.value }))} /></div>; })}
          </div>
          <Field label="Reason"><input className="input" value={stockTakeReason} disabled={stockTakeBusy} onChange={e => setStockTakeReason(e.target.value)} /></Field>
          <div className="flex justify-end gap-2"><button type="button" className="btn btn-soft" disabled={stockTakeBusy} onClick={() => setStockTakeOpen(false)}>Cancel</button><button type="button" className="btn btn-primary" disabled={!branchStockReady || stockTakeBusy} onClick={submitStockTake}>{stockTakeBusy ? 'Posting…' : 'Post adjustments'}</button></div>
        </div>
      </Modal>
      <Modal open={!!stockAdj} onClose={() => { if (!stockAdjInFlightRef.current) setStockAdj(null); }} title="Adjust stock" sub={stockAdj?.name}>
        {stockAdj && <div className="space-y-4">
          <div className="flex items-center justify-between rounded-xl bg-raised border border-line px-4 py-3"><span className="text-sm text-sub">Current stock</span><span className="num text-xl font-extrabold text-ink">{stockAdj.stock}</span></div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Quantity (+/-)"><div className="flex gap-2"><button className="btn btn-soft !px-3" disabled={stockAdjBusy} onClick={() => setAdjDelta(d => String((parseFloat(d) || 0) - 1))}><Minus size={14} /></button><input className="input num text-center" value={adjDelta} disabled={stockAdjBusy} onChange={e => setAdjDelta(e.target.value.replace(/[^\d-]/g, ''))} placeholder="e.g. 10 or -2" /><button className="btn btn-soft !px-3" disabled={stockAdjBusy} onClick={() => setAdjDelta(d => String((parseFloat(d) || 0) + 1))}><Plus size={14} /></button></div></Field>
            <Field label="Reason"><select className="input" value={adjReason} disabled={stockAdjBusy} onChange={e => setAdjReason(e.target.value)}>{['Restock', 'Supplier return', 'Damaged / broken', 'Stock count fix', 'Internal use'].map(r => <option key={r}>{r}</option>)}</select></Field>
          </div>
          {adjDelta && <p className="text-sm text-sub">New stock will be <b className="num text-ink">{Math.max(0, stockAdj.stock + (parseFloat(adjDelta) || 0))}</b></p>}
          <button className="btn btn-primary w-full" disabled={stockAdjBusy || !adjDelta || parseFloat(adjDelta) === 0 || user == null} onClick={submitStockAdjustment}><Boxes size={15} /> {stockAdjBusy ? 'Saving…' : 'Apply adjustment'}</button>
        </div>}
      </Modal>

      <Modal open={catMgrOpen} onClose={() => setCatMgrOpen(false)} title="Manage categories" wide>
        <div className="space-y-4">
          <div className="flex gap-2"><input className="input flex-1" placeholder="New category name" value={newCat} onChange={e => setNewCat(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && newCat.trim()) { saveCategory(newCat); setNewCat(''); } }} /><button type="button" className="btn btn-primary" onClick={() => { if (newCat.trim()) { saveCategory(newCat); setNewCat(''); } }}>Add</button></div>
          <ul className="divide-y divide-line rounded-xl border border-line overflow-hidden max-h-80 overflow-y-auto">{categoryOptions.map(c => <li key={c} className="flex flex-wrap items-center gap-2 px-3 py-2.5 bg-surface">{renameFrom === c ? <><input className="input flex-1" value={renameTo} onChange={e => setRenameTo(e.target.value)} autoFocus /><button type="button" className="btn btn-primary !py-1.5 !px-3 text-xs" onClick={() => { renameCategory?.(c, renameTo); setRenameFrom(''); setRenameTo(''); }}>Save</button><button type="button" className="btn btn-soft !py-1.5 !px-3 text-xs" onClick={() => setRenameFrom('')}>Cancel</button></> : <><span className="flex-1 font-medium text-ink">{c}</span><span className="text-xs text-faint">{state.products.filter(pr => pr.category === c).length} items</span><button type="button" className="btn btn-soft !py-1.5 !px-3 text-xs" onClick={() => { setRenameFrom(c); setRenameTo(c); }}>Rename</button><button type="button" className="btn btn-danger-soft !py-1.5 !px-3 text-xs" onClick={() => { if (state.products.some(pr => pr.category === c)) { alert('Reassign products in this category first, or use Rename.'); return; } removeCategory(c); }}>Remove</button></>}</li>)}</ul>
        </div>
      </Modal>
    </div>
  );
}

function filteredEmpty(n: number) { return n === 0; }

export { fmtDate as _unusedFmtDate };
