import type { POSState, Settings } from './types';

type NormalizedCatalogSyncState = Pick<POSState, 'products' | 'customers' | 'suppliers' | 'kitItems' | 'settings'>;

/**
 * Fingerprint only data that requires normalized catalog reconciliation.
 * Operational stock/balance changes use dedicated transaction paths, and
 * tracked-unit create/delete uses atomic RPCs or the offline replay queue.
 * This prevents each sale or credit settlement from re-uploading the catalog.
 */
export function buildNormalizedCatalogSyncFingerprint(state: NormalizedCatalogSyncState): string {
  return JSON.stringify({
    branchId: state.settings.branchId || '',
    products: state.products.map(product => [
      product.id, product.name, product.sku, product.barcode, product.cost,
      product.price, product.reorderLevel, product.trackImei, product.trackSerial,
      product.trackExpiry, product.warrantyMonths, product.isKit, product.isService,
      product.active, product.supplierId, product.attributes,
    ]),
    customers: state.customers.map(customer => [
      customer.id, customer.name, customer.phone, customer.email, customer.nic,
      customer.address, customer.creditLimit,
    ]),
    suppliers: state.suppliers.map(supplier => [
      supplier.id, supplier.name, supplier.contactPerson, supplier.phone,
      supplier.email, supplier.address,
    ]),
    kits: (state.kitItems || []).map(item => [
      item.id, item.kitProductId, item.componentProductId, item.qty,
    ]),
  });
}


export type NormalizedCatalogSyncResult = {
  ok: boolean;
  error?: string;
  customerIdMap?: Record<string, string>;
};

/**
 * Memoize equivalent catalog reconciliations within one offline queue flush.
 * Transient failures are deliberately not cached so the next queued operation
 * can retry; the expected admin-only skip is stable for the current session.
 */
export function createNormalizedCatalogSyncCache<Result extends NormalizedCatalogSyncResult>() {
  const entries = new Map<string, Result>();
  const keyFor = (shopId: string, state: NormalizedCatalogSyncState) =>
    `${shopId}:${buildNormalizedCatalogSyncFingerprint(state)}`;

  return {
    get(shopId: string, state: NormalizedCatalogSyncState): Result | undefined {
      return entries.get(keyFor(shopId, state));
    },
    remember(shopId: string, state: NormalizedCatalogSyncState, result: Result): void {
      if (result.ok || result.error === 'Catalog sync requires admin or manager access') {
        entries.set(keyFor(shopId, state), result);
      }
    },
  };
}

/** Fingerprint only the shop branding and bill-template settings that must reach other POS devices. */
export function buildReceiptBrandingSyncFingerprint(settings: Pick<Settings,
  'shopName' | 'tagline' | 'address' | 'phone' | 'email' | 'receiptFooter' |
  'invoiceTitle' | 'invoiceSubtitle' | 'invoiceTerms' | 'invoiceFooter' |
  'invoiceCurrency' | 'invoiceTaxLabel' | 'invoiceShowTax' | 'taxRegistrationNo' |
  'invoicePlaceOfSupply' | 'receiptLogoDataUrl' | 'exchangeDays'
>): string {
  return JSON.stringify([
    settings.shopName, settings.tagline, settings.address, settings.phone, settings.email,
    settings.receiptFooter, settings.invoiceTitle, settings.invoiceSubtitle, settings.invoiceTerms,
    settings.invoiceFooter, settings.invoiceCurrency, settings.invoiceTaxLabel, settings.invoiceShowTax,
    settings.taxRegistrationNo, settings.invoicePlaceOfSupply, settings.receiptLogoDataUrl, settings.exchangeDays,
  ]);
}
