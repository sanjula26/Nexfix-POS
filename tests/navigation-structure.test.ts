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
  for (const path of ['/pos', '/inventory', '/credit-settle', '/grn', '/reports']) {
    assert.ok(layout.includes(`to: '${path}'`), `missing quick access destination ${path}`);
  }
});
