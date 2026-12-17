import assert from 'node:assert/strict';
import test from 'node:test';
import { getReceiptItemTotals, isValidReceiptLogoDataUrl, MAX_RECEIPT_LOGO_DATA_URL_LENGTH, getCommittedSaleWarrantyMonths, getSaleTermsAndPolicy, normalizeWarrantyMonths } from '../src/lib/receiptBranding.ts';
import { hasLocalBusinessData } from '../src/lib/shopBindingSafety.ts';

test('receipt logo accepts supported image data URLs within the size cap', () => {
  assert.equal(isValidReceiptLogoDataUrl('data:image/png;base64,AAAA'), true);
  assert.equal(isValidReceiptLogoDataUrl('data:image/jpeg;base64,AAAA'), true);
  assert.equal(isValidReceiptLogoDataUrl('data:image/webp;base64,AAAA'), true);
});

test('receipt logo rejects remote URLs, malformed data, unsupported formats and oversized payloads', () => {
  assert.equal(isValidReceiptLogoDataUrl('https://example.com/logo.png'), false);
  assert.equal(isValidReceiptLogoDataUrl('data:image/svg+xml;base64,AAAA'), false);
  assert.equal(isValidReceiptLogoDataUrl('data:image/png;base64,not base64'), false);
  assert.equal(isValidReceiptLogoDataUrl('data:image/png;base64,' + 'A'.repeat(MAX_RECEIPT_LOGO_DATA_URL_LENGTH)), false);
  assert.equal(isValidReceiptLogoDataUrl(null), false);
});

test('receipt item totals reconcile gross amount, line discounts and net subtotal', () => {
  const totals = getReceiptItemTotals([
    { price: 1000, qty: 2, discount: 100 },
    { price: 500, qty: 1 },
  ]);
  assert.deepEqual(totals, { grossTotal: 2500, lineDiscountTotal: 100, subtotal: 2400 });
});

test('product warranty is normalized and snapshotted only when it is a positive whole number of months', () => {
  assert.equal(normalizeWarrantyMonths(6), 6);
  assert.equal(normalizeWarrantyMonths('12'), 12);
  assert.equal(normalizeWarrantyMonths(0), undefined);
  assert.equal(normalizeWarrantyMonths(-1), undefined);
  assert.equal(normalizeWarrantyMonths(1.5), undefined);
  assert.equal(normalizeWarrantyMonths(undefined), undefined);
});

test('committed sale item warranty wins over later product changes, including explicit no-warranty snapshots', () => {
  assert.equal(getCommittedSaleWarrantyMonths(6, 12), 6);
  assert.equal(getCommittedSaleWarrantyMonths(null, 12), undefined);
  assert.equal(getCommittedSaleWarrantyMonths(undefined, 12), 12);
});


test('sale-time terms snapshot preserves an intentional blank policy and only falls back for legacy sales', () => {
  assert.equal(getSaleTermsAndPolicy('  Original terms  ', 'New terms'), 'Original terms');
  assert.equal(getSaleTermsAndPolicy('', 'New terms'), '');
  assert.equal(getSaleTermsAndPolicy(undefined, 'Current terms'), 'Current terms');
  assert.equal(getSaleTermsAndPolicy(null, 'Current terms'), '');
});


test('custom receipt branding is treated as local business data during first cloud-shop binding', () => {
  const clean = {
    products: [], customers: [], suppliers: [], sales: [], purchases: [], expenses: [], exchanges: [], purchaseReturns: [], held: [], sessions: [], units: [], repairs: [], kitItems: [], quotations: [], warrantyClaims: [], inventoryTransactions: [], supplierPayments: [], customerCreditPayments: [], grns: [], reverseRequests: [],
    counters: { bill: 0, po: 0, ex: 0, job: 0, quote: 0, claim: 0, grn: 0, dn: 0 },
    settings: { shopName: 'Nexfix Solution', tagline: '', address: '', phone: '', email: '', receiptFooter: '', taxDefault: 0, lowStockDefault: 5, exchangeDays: 3, openingFloat: 10000, loyaltyPointsPerRs: 0.001, loyaltyPointValue: 20, taxRegistrationNo: '', invoicePlaceOfSupply: '', invoiceTitle: 'INVOICE', invoiceSubtitle: 'COMPUTER & PHONE SHOP', invoiceCurrency: 'Rs.', invoiceTaxLabel: 'Tax', invoiceTerms: 'Warranty and return conditions are subject to the shop policy.\\nKeep this invoice for warranty and future reference.', invoiceFooter: 'Thank you for your purchase!', invoiceShowTax: true, receiptLogoDataUrl: '' },
  };
  assert.equal(hasLocalBusinessData(clean), false);
  assert.equal(hasLocalBusinessData({ ...clean, settings: { ...clean.settings, receiptLogoDataUrl: 'data:image/png;base64,AAAA' } }), true);
  assert.equal(hasLocalBusinessData({ ...clean, settings: { ...clean.settings, invoiceTerms: 'Custom shop warranty terms' } }), true);
});
