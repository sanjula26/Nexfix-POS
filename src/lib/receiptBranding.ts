/** Small, shop-scoped logo data URL validation for receipt branding. */
export const MAX_RECEIPT_LOGO_DATA_URL_LENGTH = 180 * 1024;

export function isValidReceiptLogoDataUrl(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_RECEIPT_LOGO_DATA_URL_LENGTH
    && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(value);
}

export function getReceiptItemTotals(items: ReadonlyArray<{ price: number; qty: number; discount?: number }>) {
  const grossTotal = items.reduce((sum, item) => sum + Math.max(0, Number(item.price) || 0) * Math.max(0, Number(item.qty) || 0), 0);
  const lineDiscountTotal = items.reduce((sum, item) => sum + Math.max(0, Number(item.discount) || 0), 0);
  return { grossTotal, lineDiscountTotal, subtotal: Math.max(0, grossTotal - lineDiscountTotal) };
}

/** Snapshot a valid, positive product warranty duration onto the sale line. */
export function normalizeWarrantyMonths(value: unknown): number | undefined {
  const months = Number(value);
  return Number.isInteger(months) && months > 0 ? months : undefined;
}

/** Prefer the warranty stored on the committed sale item; only fall back for legacy responses that omit the field. */
export function getCommittedSaleWarrantyMonths(saleItemValue: unknown, productFallback: unknown): number | undefined {
  return normalizeWarrantyMonths(saleItemValue !== undefined ? saleItemValue : productFallback);
}

/** Keep an explicitly empty sale-time policy empty; use current settings only for legacy sales without a snapshot. */
export function getSaleTermsAndPolicy(saleSnapshot: unknown, currentSettings: unknown): string {
  const value = saleSnapshot !== undefined ? saleSnapshot : currentSettings;
  return typeof value === 'string' ? value.trim() : '';
}
