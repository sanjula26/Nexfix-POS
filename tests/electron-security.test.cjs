const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { createNavigationGuard } = require('../electron/navigation-security.cjs');
const { writeBufferFully } = require('../electron/write-buffer.cjs');
const {
  normalizeUpdaterDeviceCredential,
  parseStoredUpdaterDeviceCredential,
  buildUpdaterRequestHeaders,
  saveEncryptedUpdaterCredential,
  loadEncryptedUpdaterCredential,
  clearEncryptedUpdaterCredential,
} = require('../electron/updater-credentials.cjs');

const mainSource = fs.readFileSync(
  path.join(__dirname, '..', 'electron', 'main.cjs'),
  'utf8',
);

const backupSource = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'lib', 'backup.ts'),
  'utf8',
);

const offlineSource = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'lib', 'offline.ts'),
  'utf8',
);

const appLayoutSource = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'components', 'AppLayout.tsx'),
  'utf8',
);

const crystalHelperSource = fs.readFileSync(
  path.join(__dirname, '..', 'crystal-helper', 'Program.cs'),
  'utf8',
);

test('packaged navigation trusts only the exact renderer entrypoint', () => {
  const rendererPath = path.resolve('/nexfix-test/app/dist/index.html');
  const isAllowedNavigation = createNavigationGuard({
    isDev: false,
    devUrl: 'http://localhost:5173/',
    rendererPath,
  });

  assert.equal(isAllowedNavigation(pathToFileURL(rendererPath).href), true);
  assert.equal(
    isAllowedNavigation(pathToFileURL(path.resolve('/nexfix-test/app/other.html')).href),
    false,
  );
  assert.equal(isAllowedNavigation('file:///etc/passwd'), false);
  assert.equal(isAllowedNavigation('https://example.com/'), false);
});

test('development navigation is limited to the configured origin', () => {
  const isAllowedNavigation = createNavigationGuard({
    isDev: true,
    devUrl: 'http://localhost:5173/',
    rendererPath: '/unused-in-development/index.html',
  });

  assert.equal(isAllowedNavigation('http://localhost:5173/settings'), true);
  assert.equal(isAllowedNavigation('http://localhost:5174/'), false);
  assert.equal(isAllowedNavigation('https://localhost:5173/'), false);
  assert.equal(isAllowedNavigation('http://user@localhost:5173/'), false);
});

test('Electron keeps the renderer sandboxed and isolated', () => {
  assert.match(
    mainSource,
    /webPreferences:\{[^}]*contextIsolation:true[^}]*nodeIntegration:false[^}]*sandbox:true[^}]*webSecurity:true\}/,
  );
});

test('privileged clipboard, external-open and exit IPC handlers reject untrusted frames', () => {
  for (const channel of ['app:copy-text', 'app:open-external', 'app:exit', 'app:exit-ready', 'backup:save-verified']) {
    const marker = `ipcMain.handle('${channel}'`;
    const start = mainSource.indexOf(marker);
    assert.notEqual(start, -1, `Missing IPC handler: ${channel}`);
    assert.match(
      mainSource.slice(start, start + 500),
      /isTrustedRenderer\(event\)/,
      `${channel} must verify the trusted main-frame URL`,
    );
  }
});






test('offline Safe Exit requires Admin approval, a verified encrypted local snapshot, and durable Cloud/Drive outbox', () => {
  assert.ok(appLayoutSource.includes('confirmSensitiveAdmin('));
  assert.ok(appLayoutSource.includes('saveVerifiedBackupFile'));
  assert.ok(appLayoutSource.includes('encryptBackupState(recoveryPackage'));
  assert.ok(appLayoutSource.includes('saved.sha256 !== expectedHash'));
  assert.ok(appLayoutSource.includes('saved.size !== expectedSize'));
  assert.ok(appLayoutSource.includes('idbSetMetaStrict'));
  assert.ok(appLayoutSource.includes('pendingOfflineExitSnapshot'));
  assert.ok(appLayoutSource.includes('recoveryKeyExportedShopId'));
  assert.ok(appLayoutSource.includes('beforeHash !== afterHash'));
  assert.ok(appLayoutSource.includes('if (!backupConfirmed) window.alert(failure)'));
});

test('restored branch-scoped queue writes use the currently authorized PC device', () => {
  const replayCalls = [
    'deviceId:getMachineIdentity().id,units:[parsed.unit]',
    'deviceId:getMachineIdentity().id,unitId:parsed.unit.id',
    'addInventoryUnitsAtomic({...parsed,shopId:shop.shopId,deviceId:getMachineIdentity().id})',
    'adjustBranchStockAtomic({...parsed,shopId:shop.shopId,deviceId:getMachineIdentity().id})',
    'deviceId: getMachineIdentity().id, purchaseId: parsed.purchaseId',
    'deviceId:getMachineIdentity().id,repair:parsed.repair',
  ];
  for (const call of replayCalls) assert.ok(offlineSource.includes(call), call);
  assert.ok(offlineSource.includes('isCurrentQueuedCloudScopeValid(parsed.cloudScope,shop)'));
});

test('manual backup encrypts the complete state and sync queue and verifies native file bytes before success', () => {
  const start = backupSource.indexOf('if (wantDownload) {');
  const end = backupSource.indexOf('if (wantCloud', start);
  assert.ok(start >= 0 && end > start);
  const localExport = backupSource.slice(start, end);
  assert.ok(localExport.includes('idbReadRecoverySnapshot()'));
  assert.ok(localExport.includes('createRecoveryPackage(durableSnapshot.state, queueSnapshot, shopId, exportedAt)'));
  assert.ok(localExport.includes("encryptBackupState(recoveryPackage, shopId, 'manual', exportedAt)"));
  assert.ok(localExport.includes('saveVerifiedBackupFile'));
  assert.ok(localExport.includes('saved.sha256 !== expectedHash'));
  assert.ok(localExport.includes('queueIncluded: true'));
  assert.equal(localExport.includes('downloadFile('), false);

  const metadata = backupSource.slice(backupSource.indexOf('const successful = local || cloud'));
  assert.ok(metadata.includes('successful || (wantCloud && errorMessage)'));
  assert.ok(metadata.includes('...(local ? { lastManualBackupAt: now } : {})'));
});

test('verified backup IPC uses a native save dialog and verifies renderer requests', () => {
  const marker = "ipcMain.handle('backup:save-verified'";
  const start = mainSource.indexOf(marker);
  assert.notEqual(start, -1);
  const handler = mainSource.slice(start, start + 2200);
  assert.ok(handler.includes('isTrustedRenderer(event)'));
  assert.ok(handler.includes('dialog.showSaveDialog'));
  assert.ok(handler.includes('saveVerifiedFile({targetPath:chosen.filePath,content})'));
  assert.ok(handler.includes("Buffer.byteLength(content,'utf8')"));
  assert.ok(handler.includes("kind!=='backup'&&kind!=='recovery-key'"));
});

test('private updater writes every streamed installer byte despite partial file writes', async () => {
  const source = Buffer.from('nexfix-installer-bytes');
  const output = Buffer.alloc(source.length);
  let calls = 0;
  const handle = {
    async write(buffer, offset, length, position) {
      const bytesWritten = Math.min(3, length);
      buffer.copy(output, position, offset, offset + bytesWritten);
      calls += 1;
      return { bytesWritten };
    },
  };

  assert.equal(await writeBufferFully(handle, source, 0), source.length);
  assert.equal(output.toString(), source.toString());
  assert.ok(calls > 1, 'test handle should simulate partial writes');
  assert.match(mainSource, /writeBufferFully\(handle, buffer, total\)/);
});

test('private updater aborts when the installer file handle makes no write progress', async () => {
  const handle = { async write() { return { bytesWritten: 0 }; } };
  await assert.rejects(
    writeBufferFully(handle, Buffer.from('installer'), 0),
    /did not make forward progress/,
  );
});

test('updater device credential validation trims values and rejects missing, short or oversized credentials', () => {
  const token = 'a'.repeat(64);
  assert.deepEqual(normalizeUpdaterDeviceCredential({ token: ` ${token} `, deviceId: ' device-1 ' }), {
    token,
    deviceId: 'device-1',
  });
  assert.equal(normalizeUpdaterDeviceCredential({ token: 'short', deviceId: 'device-1' }), null);
  assert.equal(normalizeUpdaterDeviceCredential({ token: 'a'.repeat(513), deviceId: 'device-1' }), null);
  assert.equal(normalizeUpdaterDeviceCredential({ token, deviceId: '' }), null);
  assert.equal(normalizeUpdaterDeviceCredential({ token, deviceId: 'd'.repeat(201) }), null);
});

test('encrypted updater credential survives save/load and preserves unrelated secure recovery fields', () => {
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(`encrypted:${value}`),
    decryptString: value => Buffer.from(value).toString().replace(/^encrypted:/, ''),
  };
  const token = 'b'.repeat(64);
  const saved = saveEncryptedUpdaterCredential(
    { token, deviceId: 'device-2' },
    safeStorage,
    { version: 1, cloudUpdaterRecovery: 'keep-this-encrypted-value' },
  );
  assert.equal(saved.ok, true);
  assert.equal(saved.record.cloudUpdaterRecovery, 'keep-this-encrypted-value');
  assert.equal(saved.record.version, 2);
  const loaded = loadEncryptedUpdaterCredential(saved.record, safeStorage);
  assert.deepEqual(loaded, { ok: true, found: true, token, deviceId: 'device-2' });
  assert.equal(JSON.stringify(saved.record).includes(token), false, 'plaintext token must not be persisted');
});

test('updater credential load fails closed for unavailable secure storage and corrupt ciphertext', () => {
  assert.deepEqual(loadEncryptedUpdaterCredential({}, { isEncryptionAvailable: () => false }), {
    ok: false,
    error: 'OS secure storage is unavailable',
  });
  const safeStorage = {
    isEncryptionAvailable: () => true,
    decryptString: () => { throw new Error('bad ciphertext'); },
  };
  assert.deepEqual(loadEncryptedUpdaterCredential({ cloudUpdaterDeviceToken: 'corrupt' }, safeStorage), {
    ok: false,
    error: 'Stored Windows updater authorization could not be opened',
  });
});

test('legacy token-only updater records load for renderer migration but cannot restore without a device id', () => {
  const token = 'c'.repeat(64);
  const safeStorage = {
    isEncryptionAvailable: () => true,
    decryptString: () => token,
  };
  assert.deepEqual(loadEncryptedUpdaterCredential({ cloudUpdaterDeviceToken: 'legacy' }, safeStorage), {
    ok: true,
    found: true,
    token,
    deviceId: '',
  });
  assert.equal(parseStoredUpdaterDeviceCredential('short'), null);
});

test('updater request headers bind the token to the device and never fall back to public URLs', () => {
  const token = 'd'.repeat(64);
  assert.deepEqual(buildUpdaterRequestHeaders(token, 'device-3', 'device'), {
    'X-Nexfix-Update-Token': token,
    'X-Nexfix-Device': 'device-3',
    'Cache-Control': 'no-cache',
  });
  assert.deepEqual(buildUpdaterRequestHeaders('opaque-bearer', 'device-3', 'bearer'), {
    Authorization: 'Bearer opaque-bearer',
    'X-Nexfix-Device': 'device-3',
    'Cache-Control': 'no-cache',
  });
  assert.equal(buildUpdaterRequestHeaders('', 'device-3', 'device'), null);
  assert.match(mainSource, /UPDATE_FEED_URL = 'https:\/\/ocmzgamnehwbkuwkjdrr\.supabase\.co\/functions\/v1\/desktop-updates'/);
});

test('clearing updater credentials preserves the separate cloud recovery credential', () => {
  const cleared = clearEncryptedUpdaterCredential({
    version: 2,
    cloudUpdaterDeviceToken: 'encrypted-device-token',
    cloudUpdaterDeviceTokenVersion: 1,
    cloudUpdaterRecovery: 'encrypted-cloud-recovery',
  });
  assert.deepEqual(cleared, {
    version: 2,
    cloudUpdaterRecovery: 'encrypted-cloud-recovery',
  });
});




test('Crystal bridge IPC handlers reject untrusted renderers and do not expose arbitrary paths', () => {
  for (const channel of ['crystal:status', 'crystal:export', 'crystal:preview']) {
    const marker = "ipcMain.handle('" + channel + "'";
    const start = mainSource.indexOf(marker);
    assert.notEqual(start, -1, 'Missing Crystal IPC handler: ' + channel);
    assert.match(mainSource.slice(start, start + 500), /isTrustedRenderer\(event\)/);
  }
  assert.match(mainSource, /dialog\.showSaveDialog/);
  assert.match(crystalHelperSource, /CrystalReportViewer/);
  assert.match(crystalHelperSource, /ExportToDisk/);
  assert.match(crystalHelperSource, /Application\.Run\(form\)/);
  assert.match(crystalHelperSource, /defaultTemplate/);
  assert.match(crystalHelperSource, /CRYSTAL_RUNTIME_TOO_OLD/);
  assert.match(crystalHelperSource, /minimumRuntimeVersion = GetString\(item, "minimumRuntimeVersion", 32\)/);
  assert.match(crystalHelperSource, /MeetsTemplateRuntimeVersion\(runtimeFileVersion, defaultMinimumVersion, minimumRuntimeVersion\)/);
  assert.match(crystalHelperSource, /MeetsTemplateRuntimeVersion\(GetRuntimeFileVersion\(\), GetString\(manifest, "minimumRuntimeVersion", 32\), minimumRuntimeVersion\)/);
  assert.match(crystalHelperSource, /manifest baseline always applies/);
  assert.match(mainSource, /availableReportIds\.includes\('\*'\)/);
  assert.match(mainSource, /Object\.prototype\.hasOwnProperty\.call\(formats, format\)/);
  assert.match(mainSource, /getCrystalTemplatesDirectory\(\)/);
  assert.match(mainSource, /did not create a valid ' \+ selectedFormat\.label \+ ' file/);
  assert.match(mainSource, /Crystal ' \+ selectedFormat\.label \+ ' export failed/);
  assert.doesNotMatch(mainSource, /valid PDF file|Crystal PDF export failed/);
  assert.doesNotMatch(mainSource, /payload\.templatesDirectory|payload\.outputPath|payload\.connectionString|payload\.sql/);
});

test('Crystal helper runs out of process with a bounded timeout and one active render', () => {
  assert.match(mainSource, /spawn\(helperPath, \[\]/);
  assert.match(mainSource, /CRYSTAL_HELPER_TIMEOUT_MS = 90 \* 1000/);
  assert.match(mainSource, /let crystalRenderActive = false/);
  assert.match(mainSource, /A Crystal report is already being generated/);
});
