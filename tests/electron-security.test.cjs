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
  for (const channel of ['app:copy-text', 'app:open-external', 'app:exit', 'app:exit-ready']) {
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

test('pending Auth callback can be consumed once through trusted renderer IPC', () => {
  const marker = "ipcMain.handle('auth:callback:take'";
  const start = mainSource.indexOf(marker);
  assert.notEqual(start, -1, 'Missing pending Auth callback retrieval IPC');
  const handler = mainSource.slice(start, start + 420);
  assert.ok(handler.includes('if(!isTrustedRenderer(event))'), 'callback retrieval must reject untrusted frames');
  assert.ok(handler.includes('const callback=pendingAuthCallback;'));
  assert.ok(handler.includes('pendingAuthCallback=null;'));
  assert.ok(handler.includes('return callback;'));
  assert.ok(mainSource.includes("parsed.hostname === 'staff-auth' ? 'staff' : parsed.hostname === 'auth' ? 'admin' : ''"));
  assert.ok(mainSource.includes('pendingAuthCallback = { code, flowId: flowId || undefined, audience }'));
  const preloadSource = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.cjs'), 'utf8');
  assert.ok(preloadSource.includes("takePendingAuthCallback: () => ipcRenderer.invoke('auth:callback:take')"));
  const settingsSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'Settings.tsx'), 'utf8');
  assert.ok(settingsSource.includes('void desktopApi.takePendingAuthCallback?.()'));
  assert.ok(settingsSource.includes("if (callback.audience !== 'admin' && callback.audience !== 'staff') return;"), 'unknown callback audiences must fail closed');
  assert.ok(settingsSource.includes("if (audience === 'staff')"));
  assert.ok(settingsSource.includes('completeStaffSignIn(code)'));
  assert.ok(settingsSource.includes('const key = `${audience}:${code}`;'));
});

test('Staff Auth uses a separate storage namespace and does not widen Admin key validation', () => {
  const staffAuthSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'staffSupabase.ts'), 'utf8');
  assert.match(staffAuthSource, /nexfix-staff-\$\{projectRef\}-auth-token/);
  assert.match(staffAuthSource, /storageKey: staffSupabaseStorageKey/);
  assert.match(staffAuthSource, /detectSessionInUrl: false/);
  assert.match(mainSource, /nexfix-staff-\[a-z0-9-\]\+-auth-token/);
  assert.match(mainSource, /sb-\[a-z0-9-\]\+-auth-token/);
});

test('Settings exposes the isolated provisioned Staff sign-in, session status and local sign-out flow', () => {
  const settingsSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'Settings.tsx'), 'utf8');
  assert.ok(settingsSource.includes('requestStaffSignInLink(staffSignInEmail)'), 'Settings must use the provisioned-only Staff link helper');
  assert.ok(settingsSource.includes('getStaffSession()'), 'Settings must read the isolated Staff session');
  assert.ok(settingsSource.includes('signOutStaffSession()'), 'Settings must expose local-only Staff sign-out');
  assert.ok(settingsSource.includes('Staff sign-in link (provisioned accounts only)'), 'Settings must clearly label the restricted Staff flow');
  assert.ok(settingsSource.includes('does not grant shop, branch, inventory, sales or updater access'), 'UI must explain that Staff Auth alone grants no operational access');
});

test('Staff email sign-in is provisioned-only and local-signout scoped', () => {
  const staffFlowSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'staffCloudAuth.ts'), 'utf8');
  assert.match(staffFlowSource, /nexfix:\/\/staff-auth\/callback/);
  assert.match(staffFlowSource, /shouldCreateUser: false/);
  assert.match(staffFlowSource, /staffSupabase\.auth\.signInWithOtp/);
  assert.match(staffFlowSource, /staffSupabase\.auth\.exchangeCodeForSession/);
  assert.match(staffFlowSource, /signOut\(\{ scope: 'local' \}\)/);
  assert.doesNotMatch(staffFlowSource, /cloudSync|register_pos_device|desktop-updates|ensureCloudShop/);
});
