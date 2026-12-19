import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasValidPhoneSalesToken } from '../src/lib/publicApp.ts';

test('secure phone sales token links do not require a desktop POS login', () => {
  const token = 'a'.repeat(43);
  assert.equal(hasValidPhoneSalesToken(`?token=${token}`), true);
  assert.equal(hasValidPhoneSalesToken(`?token=%20${token}%20`), true);
});

test('ordinary machine links and malformed tokens still require normal POS login', () => {
  assert.equal(hasValidPhoneSalesToken('?shop=shop-1&machine=machine-1'), false);
  assert.equal(hasValidPhoneSalesToken('?token=short'), false);
  assert.equal(hasValidPhoneSalesToken(''), false);
});
