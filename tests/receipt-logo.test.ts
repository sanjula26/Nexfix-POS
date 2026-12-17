import assert from 'node:assert/strict';
import test from 'node:test';
import { isValidReceiptLogoDataUrl, MAX_RECEIPT_LOGO_DATA_URL_LENGTH } from '../src/lib/receiptBranding.ts';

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
