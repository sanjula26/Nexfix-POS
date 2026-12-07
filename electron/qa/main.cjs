'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, dialog, ipcMain, safeStorage, session } = require('electron');
const { prepareQaFolder } = require('./prepare-qa-folder.cjs');
const { createOverflowFolderManager } = require('./profile-runtime/overflow-folder.cjs');
const { registerPOSProfileIpc } = require('./profile-runtime/profile-ipc.cjs');

const QA_APP_NAME = 'Nexfix POS Storage QA';
const QA_USER_DATA_DIRECTORY = 'Nexfix POS Storage QA';
const QA_RESTART_PHASES = new Set([
  'snapshotting', 'copying', 'verifying', 'ready_to_cutover', 'folder_primary',
]);

function isPathInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return Boolean(relative) && relative !== '..' &&
    !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function readQaProcessRestartFixture() {
  // These opt-in environment variables are supplied only by the Windows CI
  // harness. Requiring RUNNER_TEMP below prevents the fixture from redirecting
  // the QA app userData to an arbitrary or production location.
  const mode = process.env.NEXFIX_QA_PROCESS_RESTART;
  if (!mode) return null;
  const phase = process.env.NEXFIX_QA_PROCESS_PHASE;
  const requestedRoot = process.env.NEXFIX_QA_PROCESS_ROOT;
  if (!['seed', 'resume'].includes(mode) || !QA_RESTART_PHASES.has(phase) ||
      typeof requestedRoot !== 'string' || !requestedRoot.trim() ||
      !process.env.RUNNER_TEMP) {
    throw new Error('The packaged QA process-restart fixture arguments are incomplete or invalid.');
  }

  const runnerTemp = fs.realpathSync(process.env.RUNNER_TEMP);
  const root = path.resolve(requestedRoot);
  if (!fs.existsSync(root)) throw new Error('The QA process-restart temp root does not exist.');
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      !isPathInside(runnerTemp, fs.realpathSync(root))) {
    throw new Error('The QA process-restart root must be a normal child directory of RUNNER_TEMP.');
  }
  const canonicalRoot = fs.realpathSync(root);
  const userData = path.join(canonicalRoot, 'qa-user-data');
  const folderParent = path.join(canonicalRoot, 'folder-parent');
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(folderParent, { recursive: true });

  return Object.freeze({
    mode,
    phase,
    root: canonicalRoot,
    userData,
    folderParent,
    readyPath: path.join(canonicalRoot, 'seed-ready.json'),
    resultPath: path.join(canonicalRoot, 'resume-result.json'),
  });
}

const qaProcessRestartFixture = readQaProcessRestartFixture();

// Set a dedicated app name and user-data directory before Electron becomes ready.
// The process-restart fixture gets a unique temp userData directory; normal QA
// runs use the isolated QA app identity. Neither path can point at production data.
app.setName(QA_APP_NAME);
app.setPath('userData', qaProcessRestartFixture
  ? qaProcessRestartFixture.userData
  : path.join(app.getPath('appData'), QA_USER_DATA_DIRECTORY));

let mainWindow = null;
let overflowFolderManager = null;
let profileIpc = null;

function protectedStorageRoots() {
  // Production POS userData is under appData; protecting appData protects it
  // even when the production profile directory has not been created yet.
  const roots = [
    app.getPath('appData'),
    path.dirname(app.getPath('exe')),
    process.env.SystemRoot || process.env.WINDIR,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
  ];
  return [...new Set(roots.filter((entry) => typeof entry === 'string' && entry.trim()))];
}

function verifyQaFolderSentinel(folderPath) {
  const absolute = path.resolve(folderPath);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  for (const segment of absolute.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const details = fs.lstatSync(current);
    if (details.isSymbolicLink()) {
      throw new Error('The saved QA folder contains a symbolic link or reparse point.');
    }
  }
  const canonical = fs.realpathSync(absolute);
  const samePath = process.platform === 'win32'
    ? canonical.toLowerCase() === absolute.toLowerCase()
    : canonical === absolute;
  if (!samePath) throw new Error('The saved QA folder is no longer canonical.');

  const sentinelPath = path.join(canonical, '.nexfix-storage-qa-sentinel');
  const sentinelStat = fs.lstatSync(sentinelPath);
  if (sentinelStat.isSymbolicLink() || !sentinelStat.isFile() || sentinelStat.size > 1024) {
    throw new Error('The disposable QA folder sentinel is missing or unsafe.');
  }
  const sentinel = JSON.parse(fs.readFileSync(sentinelPath, 'utf8'));
  if (!sentinel || sentinel.application !== QA_APP_NAME ||
      sentinel.format !== 1 || sentinel.purpose !== 'disposable-offline-test-data') {
    throw new Error('The selected folder does not contain the expected disposable QA sentinel.');
  }
  return canonical;
}

function getFolderPreference() {
  if (!overflowFolderManager) {
    return { ok: false, configured: false, available: false, folderPath: null, storageMode: 'unknown' };
  }
  const preference = overflowFolderManager.getPreference();
  if (preference.ok === true && preference.available === true && preference.folderPath) {
    try {
      verifyQaFolderSentinel(preference.folderPath);
    } catch (error) {
      return {
        ...preference,
        ok: false,
        available: false,
        folderPath: null,
        error: error instanceof Error ? error.message : 'The disposable QA folder failed sentinel validation.',
      };
    }
  }
  return preference;
}

function isTrustedQaRenderer(event) {
  const frame = event?.senderFrame;
  return Boolean(
    mainWindow &&
    !mainWindow.isDestroyed() &&
    event?.sender === mainWindow.webContents &&
    frame &&
    frame === event.sender.mainFrame &&
    typeof frame.url === 'string' &&
    frame.url.startsWith('file://') &&
    frame.url === mainWindow.webContents.getURL(),
  );
}

function createQaDialogAdapter() {
  return {
    showOpenDialog: async (parent, options = {}) => {
      if (qaProcessRestartFixture && qaProcessRestartFixture.mode === 'seed') {
        const prepared = await prepareQaFolder({
          selectedPath: qaProcessRestartFixture.folderParent,
          protectedRoots: protectedStorageRoots(),
        });
        return { canceled: false, filePaths: [prepared.folderPath] };
      }
      const selection = await dialog.showOpenDialog(parent || undefined, {
        ...options,
        title: 'Choose a parent folder for disposable Nexfix Storage QA data',
        buttonLabel: 'Create disposable QA folder',
        properties: ['openDirectory'],
      });
      if (selection.canceled || selection.filePaths?.length !== 1) {
        return { canceled: true, filePaths: [] };
      }

      const current = overflowFolderManager?.getPreference();
      if (current?.storageMode === 'folder_primary') {
        const reconnectPath = fs.realpathSync(selection.filePaths[0]);
        verifyQaFolderSentinel(reconnectPath);
        return { canceled: false, filePaths: [reconnectPath] };
      }

      const prepared = await prepareQaFolder({
        selectedPath: selection.filePaths[0],
        protectedRoots: protectedStorageRoots(),
      });
      return { canceled: false, filePaths: [prepared.folderPath] };
    },
  };
}

function registerQaStorageIpc() {
  const qaDialog = createQaDialogAdapter();
  overflowFolderManager = createOverflowFolderManager({ app, dialog: qaDialog, BrowserWindow });

  const chooseFolder = async (event) => {
    if (!isTrustedQaRenderer(event)) return { ok: false, error: 'Untrusted QA renderer.' };
    const current = getFolderPreference();
    if (current.configured && current.available) return { ...current, canceled: false };
    if (current.storageMode === 'folder_primary' && current.available) return current;
    const selected = await overflowFolderManager.chooseFolder();
    if (selected.ok && selected.available && selected.folderPath) {
      verifyQaFolderSentinel(selected.folderPath);
    }
    return selected;
  };

  ipcMain.handle('pos-overflow-folder:get', async (event) => {
    if (!isTrustedQaRenderer(event)) return { ok: false, error: 'Untrusted QA renderer.' };
    return getFolderPreference();
  });
  ipcMain.handle('pos-overflow-folder:choose', chooseFolder);

  profileIpc = registerPOSProfileIpc({
    ipcMain,
    dialog: qaDialog,
    BrowserWindow,
    safeStorage,
    isTrustedRenderer: isTrustedQaRenderer,
    getConfiguredStorageRoot: getFolderPreference,
    markOverflowFolderMigrationPending: (directory, profileId) => overflowFolderManager.markMigrationPending(directory, profileId),
    markOverflowFolderPrimary: (directory, profileId) => overflowFolderManager.markPrimary(directory, profileId),
    markOverflowFolderIndexedDBPrimary: (profileId) => overflowFolderManager.markIndexedDBPrimary(profileId),
  });
}

function writeQaFixtureResult(destination, value) {
  const temporaryPath = destination + '.' + process.pid + '.tmp';
  let descriptor;
  try {
    descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
    fs.writeFileSync(descriptor, JSON.stringify(value), 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporaryPath, destination);
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch {}
    }
    try { fs.unlinkSync(temporaryPath); } catch {}
  }
}

async function runQaProcessRestartFixture(window) {
  const fixture = qaProcessRestartFixture;
  if (!fixture || !window || window.isDestroyed()) return;
  const passphrase = 'Nexfix-QA-Process-Restart-2026';
  const scriptInput = {
    mode: fixture.mode,
    phase: fixture.phase,
    folderPath: fixture.folderParent,
    ready: fixture.readyPath,
    seedResult: null,
  };
  if (fixture.mode === 'resume') {
    const seed = JSON.parse(fs.readFileSync(fixture.readyPath, 'utf8'));
    if (!seed || seed.ok !== true || seed.phase !== fixture.phase ||
        typeof seed.folderPath !== 'string' || typeof seed.profileId !== 'string' ||
        typeof seed.recoveryKey !== 'string' || !seed.recoveryKey) {
      throw new Error('The seed process did not leave a valid durable restart checkpoint.');
    }
    // Keep the disposable recovery secret in the isolated QA main process.
    // Never expose it through contextBridge or pass it into renderer JavaScript.
    if (!profileIpc?.session) throw new Error('The isolated QA profile session is unavailable.');
    const discovered = profileIpc.session.discover(seed.folderPath);
    const profile = discovered.available.find(item => item.profileId === seed.profileId);
    if (!profile) throw new Error('The original encrypted profile was not rediscovered after restart.');
    let unlockMethod = 'os';
    let osUnlockError = '';
    let osRebindPending = false;
    try {
      await profileIpc.session.unlockWithOS(profile.directory);
    } catch (error) {
      osUnlockError = error instanceof Error ? error.message : 'Windows OS unlock was unavailable after restart.';
      const recovery = await profileIpc.session.unlockWithRecoveryKey(profile.directory, seed.recoveryKey);
      osRebindPending = recovery.osRebindPending === true;
      unlockMethod = 'recovery-key';
    }
    scriptInput.seedResult = { profileId: seed.profileId };
    scriptInput.unlockMethod = unlockMethod;
    scriptInput.osUnlockError = osUnlockError;
    scriptInput.osRebindPending = osRebindPending;
  }
  const embedded = JSON.stringify({ ...scriptInput, passphrase });
  const output = await window.webContents.executeJavaScript(
    `(async () => {
      const fixture = ${embedded};
      const desktop = window.nexfixDesktop;
      const qa = window.nexfixStorageQA;
      const fail = message => { throw new Error(message); };
      const requireOk = (value, label) => {
        if (!value || value.ok !== true) fail(label + ': ' + (value?.error || 'operation failed'));
        return value;
      };
      const purposes = ['app_state', 'sync_queue', 'meta', 'restore_checkpoint'];
      const details = { revision: 1, bytes: 12, sha256: 'a'.repeat(64) };

      if (fixture.mode === 'seed') {
        const selected = requireOk(await qa.chooseFolder(), 'select disposable QA folder');
        if (!selected.available || !selected.folderPath) fail('Disposable QA folder was not made available.');
        const created = requireOk(await desktop.createPOSProfile({
          storageRoot: selected.folderPath,
          directoryName: 'Process Restart ' + fixture.phase,
          label: 'Disposable packaged restart profile',
          passphrase: fixture.passphrase,
        }), 'create encrypted QA profile');
        const started = requireOk(await desktop.beginPOSStorageMigration(), 'begin migration');
        if (started.journal?.phase !== 'snapshotting') fail('Migration journal did not start in snapshotting phase.');

        if (fixture.phase !== 'snapshotting') {
          requireOk(await desktop.transitionPOSStorageMigration('copying'), 'enter copying phase');
          const copyCount = fixture.phase === 'copying' ? 1 : purposes.length;
          for (const purpose of purposes.slice(0, copyCount)) {
            requireOk(await desktop.recordPOSMigrationCopy(purpose, details), 'record copy ' + purpose);
          }
        }
        if (fixture.phase === 'verifying' || fixture.phase === 'ready_to_cutover' || fixture.phase === 'folder_primary') {
          requireOk(await desktop.transitionPOSStorageMigration('verifying'), 'enter verifying phase');
          const verifiedCount = fixture.phase === 'verifying' ? 1 : purposes.length;
          for (const purpose of purposes.slice(0, verifiedCount)) {
            requireOk(await desktop.recordPOSMigrationVerification(purpose, details), 'record verification ' + purpose);
          }
        }
        if (fixture.phase === 'ready_to_cutover' || fixture.phase === 'folder_primary') {
          requireOk(await desktop.transitionPOSStorageMigration('ready_to_cutover'), 'enter ready_to_cutover phase');
        }
        if (fixture.phase === 'folder_primary') {
          requireOk(await desktop.transitionPOSStorageMigration('folder_primary'), 'commit folder-primary marker');
        }

        const folder = requireOk(await desktop.getPOSOverflowFolder(), 'read local overflow pointer');
        const journal = requireOk(await desktop.getPOSMigrationJournal(), 'read encrypted migration journal');
        const expectedMode = fixture.phase === 'folder_primary' ? 'folder_primary' : 'migration_pending';
        if (folder.storageMode !== expectedMode || journal.journal?.phase !== fixture.phase) {
          fail('The local pointer and encrypted journal did not reach the requested crash phase.');
        }
        return {
          ok: true,
          phase: fixture.phase,
          folderPath: folder.folderPath,
          profileId: created.profile.profileId,
          recoveryKey: created.recoveryKey,
          storageMode: folder.storageMode,
          journalPhase: journal.journal.phase,
        };
      }

      const folder = requireOk(await desktop.getPOSOverflowFolder(), 'read local overflow pointer after relaunch');
      const expectedMode = fixture.phase === 'folder_primary' ? 'folder_primary' : 'migration_pending';
      if (!folder.available || folder.storageMode !== expectedMode || !folder.folderPath) {
        fail('The local storage pointer was not preserved across packaged process restart.');
      }
      const profiles = requireOk(await desktop.discoverPOSProfiles(folder.folderPath), 'rediscover encrypted profile');
      const profile = profiles.available.find(item => item.profileId === fixture.seedResult.profileId);
      if (!profile) fail('The original encrypted profile was not rediscovered.');
      const unlocked = requireOk(await desktop.getPOSProfileStatus(), 'read unlocked profile after relaunch');
      if (!unlocked.unlocked || unlocked.profile?.profileId !== fixture.seedResult.profileId) {
        fail('The isolated main process did not unlock the original encrypted profile.');
      }
      const unlockMethod = fixture.unlockMethod;
      const osUnlockError = fixture.osUnlockError || '';
      const journal = requireOk(await desktop.getPOSMigrationJournal(), 'read migration journal after relaunch');
      if (journal.journal?.phase !== fixture.phase || journal.journal?.profileId !== fixture.seedResult.profileId) {
        fail('The encrypted migration journal did not survive packaged process restart unchanged.');
      }
      const retry = await desktop.beginPOSStorageMigration();
      if (!retry || retry.ok !== false) fail('Restart unexpectedly started a fresh migration from old IndexedDB state.');
      const afterRetry = requireOk(await desktop.getPOSMigrationJournal(), 're-read journal after blocked retry');
      if (JSON.stringify(afterRetry.journal) !== JSON.stringify(journal.journal)) {
        fail('The blocked retry overwrote the interrupted migration journal.');
      }
      const finalFolder = requireOk(await desktop.getPOSOverflowFolder(), 're-read local pointer after blocked retry');
      if (finalFolder.storageMode !== expectedMode) fail('The blocked retry changed the local storage pointer.');
      return {
        ok: true,
        phase: fixture.phase,
        localMode: finalFolder.storageMode,
        journalPreserved: true,
        freshBeginRejected: true,
        unlockMethod,
        osRebindPending: fixture.osRebindPending === true,
        ...(osUnlockError ? { osUnlockError } : {}),
      };
    })()`,
    true,
  );

  if (!output || output.ok !== true) {
    throw new Error(output?.error || 'Packaged QA process-restart verification returned an invalid result.');
  }
  if (fixture.mode === 'seed') {
    writeQaFixtureResult(fixture.readyPath, output);
    return;
  }
  writeQaFixtureResult(fixture.resultPath, output);
  app.exit(0);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 760,
    minHeight: 580,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#f5f7fa',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  mainWindow.once('ready-to-show', () => {
    if (!qaProcessRestartFixture) mainWindow?.show();
  });
  mainWindow.on('closed', () => { mainWindow = null; });

  // Load only the local QA shell. No production renderer or remote URL is used.
  if (qaProcessRestartFixture) {
    mainWindow.webContents.once('did-finish-load', () => {
      void runQaProcessRestartFixture(mainWindow).catch(error => {
        writeQaFixtureResult(qaProcessRestartFixture.resultPath, {
          ok: false,
          error: error instanceof Error ? error.message : 'Packaged QA process-restart fixture failed.',
        });
        app.exit(1);
      });
    });
  }
  mainWindow.loadFile(path.join(__dirname, 'dist', 'index.html'));
}

app.whenReady().then(() => {
  const defaultSession = session.defaultSession;
  defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  defaultSession.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (_details, callback) => callback({ cancel: true }),
  );

  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.on('will-attach-webview', (event) => event.preventDefault());
  });

  registerQaStorageIpc();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch(() => {
  app.exit(1);
});

app.on('before-quit', () => {
  try { profileIpc?.lock(); } catch { /* QA shutdown remains fail-closed. */ }
});
app.on('window-all-closed', () => app.quit());
