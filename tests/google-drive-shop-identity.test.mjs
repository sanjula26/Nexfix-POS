import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const script = await readFile(new URL('../google-apps-script/Code.gs', import.meta.url), 'utf8');
const mirror = await readFile(new URL('../docs/GoogleAppsScript_Code.gs', import.meta.url), 'utf8');
const client = await readFile(new URL('../src/lib/driveSync.ts', import.meta.url), 'utf8');

function iterator(items) {
  let index = 0;
  return { hasNext: () => index < items.length, next: () => items[index++] };
}
function makeFile(name, record) {
  return { getName: () => name, getBlob: () => ({ getDataAsString: () => JSON.stringify(record) }) };
}
function makeFolder(name, authRecord, metadataRecord, infoText = '') {
  const auth = authRecord ? [makeFile('SHOP_AUTH.json', authRecord)] : [];
  const metadata = metadataRecord ? [makeFile('shop.json', metadataRecord)] : [];
  const info = infoText ? [{ getBlob: () => ({ getDataAsString: () => infoText }) }] : [];
  return {
    getName: () => name,
    getFilesByName: fileName => iterator(fileName === 'SHOP_AUTH.json' ? auth : fileName === 'shop.json' ? metadata : fileName === 'SHOP_INFO.txt' ? info : []),
  };
}
function loadResolver(folders) {
  const sandbox = { console, Date, JSON, Math, String, Number, Array, Object, RegExp };
  vm.runInNewContext(script, sandbox);
  sandbox.shopPartitionKey = id => 'partition-' + id;
  sandbox.getRootBackupFolder = () => ({ getFolders: () => iterator(folders) });
  return sandbox;
}

test('deployment script and documentation mirror are byte-for-byte identical', () => {
  assert.equal(mirror, script);
});

test('a manually renamed shop folder is resolved by immutable SHOP_AUTH identity', () => {
  const folder = makeFolder('renamed-by-owner-or-shop-name-change', {
    shopId: 'shop-alpha', shopPartition: 'partition-shop-alpha', proofDigest: 'not-used-here',
  });
  const sandbox = loadResolver([folder]);
  assert.equal(sandbox.findShopBackupFolder('shop-alpha'), folder);
});

test('duplicate folders for the same Shop ID fail closed instead of choosing the first', () => {
  const auth = { shopId: 'shop-alpha', shopPartition: 'partition-shop-alpha' };
  const sandbox = loadResolver([makeFolder('one', auth), makeFolder('two', auth)]);
  assert.throws(() => sandbox.findShopBackupFolder('shop-alpha'), /More than one Google Drive folder/);
});

test('a renamed legacy folder is resolved by shop.json Shop Backup ID', () => {
  const folder = makeFolder('manually-renamed-folder', null, {
    shopBackupId: 'shop-alpha', shopPartition: 'partition-shop-alpha',
  });
  const sandbox = loadResolver([folder]);
  assert.equal(sandbox.findShopBackupFolder('shop-alpha'), folder);
});

test('a renamed folder can still be found from SHOP_INFO.txt when older shop.json is missing', () => {
  const folder = makeFolder('renamed-shop-folder', null, null, 'Shop Backup ID: shop-alpha\\n');
  const sandbox = loadResolver([folder]);
  assert.equal(sandbox.findShopBackupFolder('shop-alpha'), folder);
});

test('conflicting SHOP_AUTH and shop.json identities fail closed', () => {
  const folder = makeFolder('renamed-folder', {
    shopId: 'shop-alpha', shopPartition: 'partition-shop-alpha',
  }, {
    shopId: 'shop-beta', shopPartition: 'partition-shop-beta',
  });
  const sandbox = loadResolver([folder]);
  assert.throws(() => sandbox.findShopBackupFolder('shop-alpha'), /identify different shops/);
});

test('a different shop identity is never selected by another shop folder name', () => {
  const other = makeFolder('Shop_partition-shop-beta - Beta', {
    shopId: 'shop-beta', shopPartition: 'partition-shop-beta',
  });
  const sandbox = loadResolver([other]);
  assert.equal(sandbox.findShopBackupFolder('shop-alpha'), null);
});

test('legacy name-only folders remain discoverable for Recovery-Key-gated migration', () => {
  const legacy = makeFolder('Shop_partition-shop-alpha - Legacy Shop', null);
  const sandbox = loadResolver([legacy]);
  assert.equal(sandbox.findShopBackupFolder('shop-alpha'), legacy);
});

test('backup lookup, restore, multipart part reads and verification all use the stable shop folder resolver', () => {
  for (const fn of ['latestDriveBackup', 'getBackupPart', 'hasBackupPart', 'findCommittedBackupArtifact', 'findRecentCommittedBackupArtifact']) {
    const start = script.indexOf('function ' + fn + '(');
    assert.ok(start >= 0, fn + ' exists');
    const next = script.indexOf('\nfunction ', start + 10);
    const body = script.slice(start, next < 0 ? script.length : next);
    assert.ok(body.includes('findShopBackupFolder('), fn + ' must resolve the folder by Shop ID');
  }
});

test('shop metadata stores both stable IDs and the Drive folder ID in shop and recovery files', () => {
  assert.match(script, /driveFolderId: folder\.getId\(\)/);
  assert.match(script, /cloudShopId: metadataText\(metadata\.cloudShopId/);
  assert.equal((script.match(/Cloud Shop ID:/g) || []).length, 2);
  assert.match(script, /Metadata Request ID:/);
  assert.match(script, /Duplicate shop metadata files found/);
  assert.match(script, /contents\.action === 'updateShopMetadata'/);
  const metadataStart = script.indexOf('function updateShopMetadataFromPayload(');
  const metadataEnd = script.indexOf('function backupStateToDrive(', metadataStart);
  assert.ok(metadataStart >= 0 && metadataEnd > metadataStart);
  assert.match(script.slice(metadataStart, metadataEnd), /getShopBackupSubfolder\(shopFolder, true\)/);
  const legacyGetStart = script.indexOf("if (p.action === 'updateShopMetadata')");
  const verifyStart = script.indexOf("if (p.action === 'verifyShopMetadata')", legacyGetStart);
  assert.ok(legacyGetStart >= 0 && verifyStart > legacyGetStart);
  assert.doesNotMatch(script.slice(legacyGetStart, verifyStart), /p\.recoveryKey/);
  assert.match(script.slice(legacyGetStart, verifyStart), /require POST/);
  assert.match(script, /updateShopMetadataFromPayload\(contents, shopId, requestId\)/);
  assert.match(script, /shopAuthDigest\(sha256HexText\(keyMatch\[1\] \+ ':' \+ verifyShopId\)\)/);
  const verifyActionStart = script.indexOf("if (p.action === 'verifyShopMetadata')");
  const verifyEnd = script.indexOf("if (p.action === 'backupStatus')", verifyActionStart);
  assert.ok(verifyActionStart >= 0 && verifyEnd > verifyActionStart);
  assert.doesNotMatch(script.slice(verifyActionStart, verifyEnd), /p\.shopProof/);
  assert.match(script, /metadataRequestId: metadata\.metadataRequestId \? String\(metadata\.metadataRequestId\) : String\(previousMetadata\.metadataRequestId \|\| ''\)/);
  assert.match(script, /sha256HexText\(keyMatch\[1\] \+ ':' \+ verifyShopId\)/);
  assert.match(client, /getCloudDriveBackupShopId\(cloudShopId\)/);
});

test('new POS metadata sync sends the Recovery Key only in a POST payload and verifies the commit', () => {
  const start = client.indexOf('export async function syncShopMetadataToGoogleDrive(');
  const end = client.indexOf('export async function syncToGoogleDrive(', start);
  assert.ok(start >= 0 && end > start);
  const body = client.slice(start, end);
  assert.match(body, /form\.method = 'POST'/);
  assert.match(body, /recoveryKey/);
  assert.match(body, /action', 'verifyShopMetadata'/);
  assert.doesNotMatch(body, /searchParams\.set\(['"]recoveryKey/);
});
