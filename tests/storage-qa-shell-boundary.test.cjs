'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const qaMain = fs.readFileSync(path.join(root, 'electron/qa/main.cjs'), 'utf8');
const qaRestartHarness = fs.readFileSync(path.join(root, 'scripts/test-storage-qa-packaged-restart.cjs'), 'utf8');
const qaPreload = fs.readFileSync(path.join(root, 'electron/qa/preload.cjs'), 'utf8');
const qaHtml = fs.readFileSync(path.join(root, 'electron/qa/index.html'), 'utf8');
const qaRenderer = fs.readFileSync(path.join(root, 'electron/qa/renderer.ts'), 'utf8');
const qaFolder = fs.readFileSync(path.join(root, 'electron/qa/prepare-qa-folder.cjs'), 'utf8');
const qaBuilder = fs.readFileSync(path.join(root, 'electron-builder.qa.cjs'), 'utf8');
const qaVite = fs.readFileSync(path.join(root, 'vite.config.qa.ts'), 'utf8');
const workflow = fs.readFileSync(path.join(root, '.github/workflows/windows-storage-overflow-qa-shell.yml'), 'utf8');

function withoutComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

test('QA main process keeps isolated identity, sentinel checks and trusted production profile IPC', () => {
  assert.match(qaMain, /app\.setName\(QA_APP_NAME\)/);
  assert.match(qaMain, /app\.setPath\('userData'/);
  assert.match(qaMain, /webRequest\.onBeforeRequest/);
  assert.match(qaMain, /callback\(\{ cancel: true \}\)/);
  assert.match(qaMain, /setPermissionRequestHandler/);
  assert.match(qaMain, /contextIsolation: true/);
  assert.match(qaMain, /nodeIntegration: false/);
  assert.match(qaMain, /sandbox: true/);
  assert.match(qaMain, /webSecurity: true/);
  assert.match(qaMain, /createOverflowFolderManager/);
  assert.match(qaMain, /registerPOSProfileIpc/);
  assert.match(qaMain, /getConfiguredStorageRoot: getFolderPreference/);
  assert.match(qaMain, /markOverflowFolderMigrationPending/);
  assert.match(qaMain, /markOverflowFolderMigrationPending/);
  assert.match(qaMain, /markOverflowFolderPrimary/);
  assert.match(qaMain, /verifyQaFolderSentinel/);
  assert.match(qaMain, /event\?\.sender === mainWindow\.webContents/);
  assert.match(qaMain, /prepareQaFolder/);
  assert.match(qaMain, /--nexfix-qa-process-restart=/);
  assert.match(qaMain, /RUNNER_TEMP/);
  assert.match(qaMain, /executeJavaScript/);
  assert.match(qaMain, /seed-ready\.json/);
  assert.match(qaMain, /resume-result\.json/);
  assert.match(qaMain, /dist', 'index\.html/);
  assert.doesNotMatch(withoutComments(qaMain), /electron-updater|supabase|fetch\s*\(/i);
});

test('QA preload exposes only the profile/storage bridge and QA folder action', () => {
  const executable = withoutComments(qaPreload);
  assert.match(executable, /exposeInMainWorld\('nexfixDesktop'/);
  assert.match(executable, /exposeInMainWorld\('nexfixStorageQA'/);
  assert.match(executable, /getPOSOverflowFolder/);
  assert.match(executable, /createPOSProfile/);
  assert.match(executable, /writePOSProfileData/);
  assert.match(executable, /isDesktop: true/);
  assert.doesNotMatch(executable, /unlockPOSProfileWithPassphrase|unlockPOSProfileWithRecoveryKey|changePOSProfilePassphrase|resetPOSProfilePassphrase|choosePOSStorageRoot/);
  assert.match(executable, /beginPOSStorageMigration/);
  assert.match(executable, /beginPOSStorageMigration/);
  assert.match(executable, /recordPOSMigrationVerification/);
  assert.match(executable, /chooseFolder:\s*\(\)\s*=>\s*ipcRenderer\.invoke/);
  assert.doesNotMatch(executable, /send\s*\(|fetch\s*\(|supabase|electron-updater|autoUpdater/i);
});

test('QA folder helper canonicalizes paths, rejects links, creates a new child and exclusive sentinel', () => {
  assert.match(qaFolder, /fsApi\.realpath/);
  assert.match(qaFolder, /assertNoSymlinkComponents/);
  assert.match(qaFolder, /details\.isSymbolicLink\(\)/);
  assert.match(qaFolder, /mkdtemp/);
  assert.match(qaFolder, /open\(sentinelPath, 'wx'/);
  assert.match(qaFolder, /assertOutsideProtectedPaths/);
});

test('QA renderer uses production encrypted-profile APIs before one-shot isolated quota injection', () => {
  assert.match(qaHtml, /default-src 'none'/);
  assert.match(qaHtml, /script-src 'self'/);
  assert.match(qaHtml, /connect-src 'none'/);
  assert.match(qaHtml, /id="create-profile"/);
  assert.match(qaRenderer, /from '\.\.\/\.\.\/src\/lib\/desktopProfileStorage\.ts'/);
  assert.match(qaRenderer, /createDesktopPOSProfile/);
  assert.match(qaRenderer, /unlockDesktopPOSProfileWithOS/);
  assert.match(qaRenderer, /writeDesktopProfilePayload/);
  assert.match(qaRenderer, /readDesktopProfilePayload/);
  assert.match(qaRenderer, /idbSaveStateDetailed/);
  assert.match(qaRenderer, /migrateIndexedDBToEncryptedPOSFolder/);
  assert.match(qaRenderer, /IDBDatabase\.prototype\.transaction/);
  assert.match(qaRenderer, /new DOMException\([^\n]*QuotaExceededError/);
  assert.match(qaRenderer, /write\.error\.kind !== 'quota_exceeded'/);
  assert.match(qaRenderer, /idbInspectExistingState/);
  assert.match(qaRenderer, /readLegacyIndexedDBState/);
  assert.match(qaRenderer, /subscribeToStorageQuotaWarnings\(window/);
  assert.match(qaRenderer, /injectionUsed/);
  assert.doesNotMatch(qaRenderer, /require\s*\(|process\.|ipcRenderer|fetch\s*\(|supabase|electron-updater/i);
});

test('packaged Electron restart harness kills and relaunches the isolated QA app at durable migration phases', () => {
  assert.match(qaRestartHarness, /Nexfix-Packaged-QA-Restart-/);
  assert.match(qaRestartHarness, /taskkill\.exe/);
  assert.match(qaRestartHarness, /seed-ready\.json/);
  assert.match(qaRestartHarness, /resume-result\.json/);
  assert.match(qaRestartHarness, /snapshotting.*copying.*verifying.*ready_to_cutover.*folder_primary/);
  assert.match(qaMain, /process\.env\.RUNNER_TEMP/);
  assert.match(qaMain, /qa-user-data/);
  assert.match(qaMain, /folder-parent/);
  assert.match(qaMain, /process\.exit/);
});

test('QA builder and Vite config package only reviewed isolated QA and profile runtime assets', () => {
  assert.match(qaBuilder, /'profile-runtime\/\*\*\/\*'/);
  assert.match(qaBuilder, /'dist\/\*\*\/\*'/);
  assert.match(qaVite, /outDir: path\.join\(root, 'electron\/qa\/dist'\)/);
  assert.match(qaVite, /entryFileNames: 'assets\/qa-renderer\.js'/);
});

test('QA Windows workflow builds renderer and isolated package without cloud config or publishing', () => {
  assert.match(workflow, /npm run build:qa:renderer/);
  assert.match(workflow, /storage-qa-profile-runtime-parity\.test\.cjs/);
  assert.match(workflow, /--projectDir "\$env:GITHUB_WORKSPACE\/electron\/qa"/);
  assert.match(workflow, /verify:qa:asar/);
  assert.match(workflow, /test-storage-qa-packaged-restart\.cjs/);
  assert.doesNotMatch(workflow, /upload-artifact|VITE_SUPABASE|SUPABASE_URL|R2|wrangler/i);
});
