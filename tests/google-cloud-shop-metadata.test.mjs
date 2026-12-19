import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const cloud = await readFile(new URL('../src/lib/cloudSync.ts', import.meta.url), 'utf8');
const store = await readFile(new URL('../src/lib/store.tsx', import.meta.url), 'utf8');
const security = await readFile(new URL('../supabase/migrations/001_production_security.sql', import.meta.url), 'utf8');
const timezone = await readFile(new URL('../supabase/migrations/20261217013015_add_sale_time_integrity.sql', import.meta.url), 'utf8');
const drive = await readFile(new URL('../src/lib/driveSync.ts', import.meta.url), 'utf8');
const settingsPage = await readFile(new URL('../src/pages/Settings.tsx', import.meta.url), 'utf8');
const schema = await readFile(new URL('../supabase/schema.sql', import.meta.url), 'utf8');

test('Cloud shop metadata updates require an active admin/manager membership', () => {
  const start = cloud.indexOf('export async function syncCloudShopMetadata(');
  const end = cloud.indexOf('\nexport async function adjustBranchStockAtomic(', start);
  assert.ok(start >= 0 && end > start);
  const body = cloud.slice(start, end);
  assert.match(body, /from\('shop_memberships'\)/);
  assert.match(body, /membership\.role !== 'admin' && membership\.role !== 'manager'/);
  assert.match(body, /from\('shops'\)\s*\.update\(updates\)/);
  assert.match(body, /\.eq\('id', resolved\.shopId\)/);
  assert.match(body, /\.select\('id,name/);
  assert.match(body, /read-back verification did not match/);
});

test('Cloud shop metadata maps POS business details to existing shop columns only', () => {
  const start = cloud.indexOf('export async function syncCloudShopMetadata(');
  const end = cloud.indexOf('\nexport async function adjustBranchStockAtomic(', start);
  const body = cloud.slice(start, end);
  for (const field of ['name:', 'tagline:', 'address:', 'phone:', 'email:', 'receipt_footer:', 'tax_rate:', 'low_stock_default:', 'exchange_days:', 'repair_warranty_days:', 'loyalty_earn_div:', 'loyalty_point_value:', 'business_timezone:']) {
    assert.ok(body.includes(field), 'missing mapping ' + field);
  }
  assert.doesNotMatch(body, /service_role|SUPABASE_SERVICE_ROLE_KEY/);
  assert.doesNotMatch(body, /syncStateSnapshot\(/);
});

test('shop metadata sync runs after admin settings saves and on reconnect', () => {
  assert.match(store, /syncCloudShopMetadata\(nextState, getDriveShopId\(\)\)/);
  assert.match(store, /syncCloudShopMetadata\(stateRef\.current, getDriveShopId\(\)\)/);
});

test('database RLS allows shop-row updates only through active admin/manager policy', () => {
  assert.match(security, /create or replace function public\.is_shop_admin/);
  assert.match(security, /create policy "shop admin update" on public\.shops/);
  assert.match(security, /with check \(is_shop_admin\(id\)\)/);
  assert.match(timezone, /add column if not exists business_timezone/);
});

test('Cloud stores a reverse mapping from Cloud Shop ID to the stable Drive Shop Backup ID', () => {
  const mappingStart = cloud.indexOf('export async function getCloudDriveBackupShopId(');
  const mappingEnd = cloud.indexOf('export async function syncCloudShopMetadata(', mappingStart);
  assert.ok(mappingStart >= 0 && mappingEnd > mappingStart);
  const reader = cloud.slice(mappingStart, mappingEnd);
  assert.match(reader, /from\('shops'\)\.select\('settings'\)/);
  assert.match(reader, /nexfix_pos/);
  assert.match(reader, /drive_backup_shop_id/);
  assert.match(reader, /return \{ ok: false, error:/);
  const writerStart = mappingEnd;
  const writerEnd = cloud.indexOf('\nexport async function adjustBranchStockAtomic(', writerStart);
  const writer = cloud.slice(writerStart, writerEnd);
  assert.match(writer, /drive_backup_shop_id: cleanDriveShopId/);
  assert.match(writer, /settings: mergedShopSettings/);
  assert.match(writer, /\.select\([^\n]*settings/);
  assert.doesNotMatch(writer, /recoveryKey|RECOVERY_KEY/);
});

test('replacement PCs resolve the saved Drive ID only after Cloud shop membership is verified', () => {
  const start = drive.indexOf('async function resolveAuthorizedBackupShopId(');
  const end = drive.indexOf('\nexport function getDriveShopId(', start);
  assert.ok(start >= 0 && end > start);
  const body = drive.slice(start, end);
  assert.match(body, /ensureCloudShop\('Nexfix Shop'\)/);
  assert.match(body, /getCloudDriveBackupShopId\(cloudShopId\)/);
  assert.match(body, /if \(!mapping\.ok\) throw new Error/);
  assert.match(body, /setExistingDriveShopId\(mapping\.shopId, false\)/);
});

test('Settings resolves the mapped Drive identity before exposing the Recovery Key or Restore action', () => {
  assert.match(settingsPage, /resolveDriveShopId\(\)\.then/);
  assert.match(settingsPage, /setRecoveryScope\(id \|\| ''\)/);
  assert.match(settingsPage, /if \(!recoveryScopeReady\) return setGMsg/);
  assert.match(settingsPage, /disabled=\{!gEnabled \|\| !recoveryScopeReady/);
  assert.match(settingsPage, /setRecoveryScopeReady\(false\)/);
});

test('Drive identity mapping uses the existing shops.settings JSON column, not a new database table or column', () => {
  assert.match(schema, /settings jsonb default '\{\}'::jsonb/);
  assert.match(cloud, /drive_backup_shop_id/);
});
