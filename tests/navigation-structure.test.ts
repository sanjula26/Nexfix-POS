import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const layout = readFileSync(new URL('../src/components/AppLayout.tsx', import.meta.url), 'utf8');
const palette = readFileSync(new URL('../src/components/CommandPalette.tsx', import.meta.url), 'utf8');
const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');

const menuPaths = [...layout.matchAll(/\{ to: '([^']+)'/g)].map(match => match[1]);
const palettePaths = [...palette.matchAll(/path: '([^']+)'/g)].map(match => match[1]);
const routePaths = [...app.matchAll(/<Route path="([^"]+)"/g)].map(match => match[1]);

test('every sidebar destination has a registered application route', () => {
  assert.ok(menuPaths.length >= 30, `expected full POS navigation, got ${menuPaths.length} destinations`);
  for (const path of menuPaths) assert.ok(routePaths.includes(path), `missing route for ${path}`);
});

test('every sidebar destination is also searchable from the command palette', () => {
  for (const path of menuPaths) assert.ok(palettePaths.includes(path), `missing quick-search destination for ${path}`);
});

test('navigation keeps the task-based groups and quick access destinations', () => {
  for (const group of ['Overview', 'Billing', 'Inventory', 'Credit', 'Purchasing & GRN', 'Services', 'Reports & Finance', 'Administration', 'Settings']) {
    assert.ok(layout.includes(`'${group}'`), `missing navigation group ${group}`);
  }
  for (const path of ['/pos', '/inventory', '/credit-settle', '/grn', '/reports', '/mobile-dashboard', '/settings']) {
    assert.ok(layout.includes(`to: '${path}'`), `missing quick access destination ${path}`);
  }
});

test('group navigation exposes accessible expanded state and controlled panels', () => {
  assert.match(layout, /aria-expanded=\{isExpanded\}/);
  assert.match(layout, /aria-controls=\{\x60nav-group-/);
  assert.match(layout, /id=\{\x60nav-group-/);
  assert.match(layout, /hidden=\{!isExpanded\}/);
  assert.match(layout, /focus-visible:ring-2/);
});

test('command palette is an accessible modal search dialog with keyboard focus handling', () => {
  assert.match(palette, /role="dialog"/);
  assert.match(palette, /aria-modal="true"/);
  assert.match(palette, /role="combobox"/);
  assert.match(palette, /role="listbox"/);
  assert.match(palette, /role="option"/);
  assert.match(palette, /aria-activedescendant=/);
  assert.match(palette, /aria-controls="command-palette-results"/);
  assert.match(palette, /id="command-palette-results"/);
  assert.match(palette, /aria-selected=\{i === active\}/);
  assert.match(palette, /previousFocusRef/);
  assert.match(palette, /onDialogKeyDown/);
});

test('quick search keeps the same permission gates as protected routes', () => {
  assert.match(palette, /if \(n\.adminOnly && user\?\.role !== 'admin'\) return false/);
  assert.match(palette, /if \(n\.perm && !can\(n\.perm\)\) return false/);
});

test('dynamic product and IMEI search results respect destination permissions', () => {
  assert.match(palette, /if \(query\.length >= 2 && can\('page:pos'\)\)/);
  assert.match(palette, /if \(query\.length >= 6 && can\('page:units'\)\)/);
  assert.match(palette, /findUnitByCode, can\]/);
});

test('quick search supports Sinhala and common transliteration aliases', () => {
  for (const term of ['බිල්', 'තොග', 'ණය', 'භාණ්ඩ ලැබීම්', 'සැකසුම්']) {
    assert.ok(palette.includes(term), `missing Sinhala search alias ${term}`);
  }
});

test('mobile navigation drawer supports Escape, focus containment, and focus return', () => {
  assert.match(layout, /aria-modal="true" aria-label="Navigation menu"/);
  assert.match(layout, /inert=\{mobileOpen \? true : undefined\}/);
  assert.match(layout, /mobileDrawerRef/);
  assert.match(layout, /mobileMenuButtonRef/);
  assert.match(layout, /mobileDrawerWasOpenRef/);
  assert.match(layout, /event\.key === 'Escape'/);
  assert.match(layout, /event\.key !== 'Tab'/);
  assert.match(layout, /trigger\.focus\(\)/);
});


test('Settings is available in Quick Access only through its existing admin-only navigation gate', () => {
  assert.match(layout, /\{ to: '\/settings', label: 'Settings', icon: Settings, group: 'Settings', adminOnly: true \}/);
  assert.match(layout, /\{ to: '\/settings', label: 'Settings' \}/);
  assert.match(layout, /if \(n\.adminOnly\) return user\?\.role === 'admin'/);
  assert.match(layout, /nav: visible\.find\(n => n\.to === item\.to\)/);
});
