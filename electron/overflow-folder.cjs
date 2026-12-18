'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { readProfileManifest } = require('./storage-profile.cjs');

const CONFIG_VERSION = 2;
const CONFIG_FILE = 'overflow-folder.json';
const PRIMARY_MARKER_FILE = 'nexfix-pos-primary-storage.json';

function validateWindowsVolumeInfo(volumeInfo, expectedDeviceId) {
  if (!volumeInfo || typeof volumeInfo !== 'object' || Array.isArray(volumeInfo)) {
    throw new Error('Nexfix could not verify the selected Windows drive. Choose a local NTFS drive.');
  }
  const deviceId = typeof volumeInfo.DeviceID === 'string' ? volumeInfo.DeviceID.trim().toUpperCase() : '';
  const expected = typeof expectedDeviceId === 'string' ? expectedDeviceId.trim().toUpperCase() : '';
  const driveType = Number(volumeInfo.DriveType);
  const fileSystem = typeof volumeInfo.FileSystem === 'string' ? volumeInfo.FileSystem.trim().toUpperCase() : '';
  if (!deviceId || !expected || deviceId !== expected) {
    throw new Error('Nexfix could not verify the selected Windows drive identity. Reconnect the drive and try again.');
  }
  if (![2, 3].includes(driveType)) {
    throw new Error('Network, optical and unsupported drive types are not supported for POS storage. Choose a local drive or attached external drive.');
  }
  if (fileSystem !== 'NTFS') {
    throw new Error('POS storage folders require an NTFS drive. exFAT, FAT32 and other file systems are not supported.');
  }
  return { deviceId, driveType, fileSystem };
}

function inspectWindowsVolume(deviceId, options = {}) {
  const query = options.queryVolume || ((executable, args, commandOptions) =>
    execFileSync(executable, args, commandOptions));
  const expectedDeviceId = String(deviceId || '').trim().toUpperCase();
  if (!/^[A-Z]:$/.test(expectedDeviceId)) {
    throw new Error('Nexfix could not identify the selected Windows drive. Choose a local NTFS drive.');
  }
  const script = String.raw`$ErrorActionPreference = 'Stop'
$volume = Get-CimInstance -ClassName Win32_LogicalDisk -Filter ("DeviceID='" + $env:NEXFIX_STORAGE_VOLUME_ROOT + "'")
if ($null -eq $volume) { throw 'Selected drive was not found.' }
[pscustomobject]@{ DeviceID = [string]$volume.DeviceID; DriveType = [int]$volume.DriveType; FileSystem = [string]$volume.FileSystem } | ConvertTo-Json -Compress`;
  let output;
  try {
    output = query('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      script,
    ], {
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
      env: { ...process.env, NEXFIX_STORAGE_VOLUME_ROOT: expectedDeviceId },
    });
  } catch {
    throw new Error('Nexfix could not verify the selected Windows drive type and file system. POS storage was not changed.');
  }
  let volumeInfo;
  try {
    volumeInfo = JSON.parse(String(output || '').replace(/^\\uFEFF/, '').trim());
  } catch {
    throw new Error('Nexfix received invalid Windows drive information. POS storage was not changed.');
  }
  return validateWindowsVolumeInfo(volumeInfo, expectedDeviceId);
}

function validateFolder(folderPath, options = {}) {
  const fsApi = options.fsApi || fs;
  const pathApi = options.pathApi || path;
  if (typeof folderPath !== 'string' || !folderPath.trim()) {
    throw new Error('Choose a folder for future POS storage overflow.');
  }
  const selectedPath = folderPath.trim();
  if (/^(?:\\\\\\?\\UNC\\|\\\\[^\\]+\\[^\\]+)/i.test(selectedPath)) {
    throw new Error('Network folders are not supported for POS overflow storage. Choose an internal drive or attached external drive.');
  }
  const requested = pathApi.resolve(selectedPath);
  let stat;
  try {
    stat = fsApi.lstatSync(requested);
  } catch {
    throw new Error('The selected folder is unavailable. Connect the drive or choose another folder.');
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('Choose an existing normal folder, not a file or shortcut.');
  }

  const canonical = fsApi.realpathSync(requested);
  const canonicalStat = fsApi.lstatSync(canonical);
  if (canonicalStat.isSymbolicLink() || !canonicalStat.isDirectory()) {
    throw new Error('The selected location is not a safe normal folder.');
  }
  const root = pathApi.parse(canonical).root;
  if (canonical.toLowerCase() === root.toLowerCase()) {
    throw new Error('Choose a folder inside the drive, not the drive root itself.');
  }
  if ((options.platform || process.platform) === 'win32') {
    inspectWindowsVolume(root, { queryVolume: options.queryVolume });
  }

  const probePath = pathApi.join(canonical, '.nexfix-write-check-' + crypto.randomBytes(8).toString('hex'));
  let descriptor;
  try {
    descriptor = fsApi.openSync(probePath, 'wx', 0o600);
    fsApi.writeSync(descriptor, 'Nexfix POS storage folder check');
    fsApi.fsyncSync(descriptor);
  } catch {
    throw new Error('Nexfix cannot write to the selected folder. Check its permissions or choose another folder.');
  } finally {
    if (descriptor !== undefined) {
      try { fsApi.closeSync(descriptor); } catch {}
    }
    try { fsApi.unlinkSync(probePath); } catch {}
  }
  return canonical;
}

function createOverflowFolderManager(options = {}) {
  const app = options.app;
  const dialog = options.dialog;
  const BrowserWindow = options.BrowserWindow;
  const fsApi = options.fsApi || fs;
  const pathApi = options.pathApi || path;
  if (!app || typeof app.getPath !== 'function' || !dialog || !BrowserWindow) {
    throw new Error('Overflow folder manager requires Electron app, dialog and BrowserWindow.');
  }

  const configPath = pathApi.join(app.getPath('userData'), 'nexfix-storage', CONFIG_FILE);

  function readConfig() {
    if (!fsApi.existsSync(configPath)) return null;
    const saved = JSON.parse(fsApi.readFileSync(configPath, 'utf8'));
    if (!saved || typeof saved.folderPath !== 'string' || !saved.folderPath.trim() ||
        ![1, CONFIG_VERSION].includes(saved.version)) {
      throw new Error('The saved POS overflow-folder preference is invalid.');
    }
    if (saved.version === 1) {
      return {
        version: CONFIG_VERSION,
        folderPath: saved.folderPath,
        storageMode: 'indexeddb',
        profileDirectoryName: null,
        profileId: null,
      };
    }
    const storageMode = saved.storageMode;
    if (!['indexeddb', 'migration_pending', 'folder_primary'].includes(storageMode)) {
      throw new Error('The saved POS storage mode is invalid; storage startup must be repaired.');
    }
    const profileDirectoryName = saved.profileDirectoryName ?? null;
    const profileId = saved.profileId ?? null;
    if (['migration_pending', 'folder_primary'].includes(storageMode) &&
        (typeof profileDirectoryName !== 'string' || !profileDirectoryName ||
         pathApi.isAbsolute(profileDirectoryName) || profileDirectoryName === '.' ||
         profileDirectoryName === '..' || profileDirectoryName.includes(pathApi.sep) ||
         typeof profileId !== 'string' || !/^[0-9a-f-]{36}$/i.test(profileId))) {
      throw new Error('The primary POS profile pointer is invalid; storage startup must be repaired.');
    }
    return { version: CONFIG_VERSION, folderPath: saved.folderPath, storageMode, profileDirectoryName, profileId };
  }

  function saveConfig(config) {
    const directory = pathApi.dirname(configPath);
    fsApi.mkdirSync(directory, { recursive: true });
    const temporaryPath = configPath + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    let descriptor;
    try {
      const payload = JSON.stringify({
        version: CONFIG_VERSION,
        folderPath: config.folderPath,
        storageMode: config.storageMode || 'indexeddb',
        profileDirectoryName: ['migration_pending', 'folder_primary'].includes(config.storageMode) ? config.profileDirectoryName : null,
        profileId: ['migration_pending', 'folder_primary'].includes(config.storageMode) ? config.profileId : null,
      });
      descriptor = fsApi.openSync(temporaryPath, 'wx', 0o600);
      fsApi.writeFileSync(descriptor, payload, 'utf8');
      fsApi.fsyncSync(descriptor);
      fsApi.closeSync(descriptor);
      descriptor = undefined;
      try { fsApi.chmodSync(temporaryPath, 0o600); } catch {}
      fsApi.renameSync(temporaryPath, configPath);
      // Best effort: flush the containing directory entry after the atomic
      // rename. Some Windows filesystems do not permit opening directories.
      let directoryDescriptor;
      try {
        directoryDescriptor = fsApi.openSync(directory, 'r');
        fsApi.fsyncSync(directoryDescriptor);
      } catch {
        // File contents were fsync'ed above; directory fsync is platform-dependent.
      } finally {
        if (directoryDescriptor !== undefined) {
          try { fsApi.closeSync(directoryDescriptor); } catch {}
        }
      }
    } finally {
      if (descriptor !== undefined) {
        try { fsApi.closeSync(descriptor); } catch {}
      }
      try { fsApi.unlinkSync(temporaryPath); } catch {}
    }
  }

  function readPrimaryMarker(root) {
    const markerPath = pathApi.join(root, PRIMARY_MARKER_FILE);
    if (!fsApi.existsSync(markerPath)) return null;
    const stat = fsApi.lstatSync(markerPath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 4096) {
      throw new Error('The primary POS storage marker is not a safe regular file.');
    }
    let marker;
    try { marker = JSON.parse(fsApi.readFileSync(markerPath, 'utf8')); }
    catch { throw new Error('The primary POS storage marker is unreadable or invalid.'); }
    if (!marker || marker.version !== 1 || marker.storageMode !== 'folder_primary' ||
        typeof marker.profileDirectoryName !== 'string' || !marker.profileDirectoryName ||
        pathApi.isAbsolute(marker.profileDirectoryName) || marker.profileDirectoryName === '.' ||
        marker.profileDirectoryName === '..' || marker.profileDirectoryName.includes(pathApi.sep) ||
        typeof marker.profileId !== 'string' || !/^[0-9a-f-]{36}$/i.test(marker.profileId)) {
      throw new Error('The primary POS storage marker is invalid; refusing an IndexedDB fallback.');
    }
    return marker;
  }

  function writePrimaryMarker(root, profileDirectoryName, profileId) {
    const markerPath = pathApi.join(root, PRIMARY_MARKER_FILE);
    const temporaryPath = markerPath + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    const payload = JSON.stringify({
      version: 1,
      storageMode: 'folder_primary',
      profileDirectoryName,
      profileId,
    });
    let descriptor;
    try {
      descriptor = fsApi.openSync(temporaryPath, 'wx', 0o600);
      fsApi.writeFileSync(descriptor, payload, 'utf8');
      fsApi.fsyncSync(descriptor);
      fsApi.closeSync(descriptor);
      descriptor = undefined;
      try { fsApi.chmodSync(temporaryPath, 0o600); } catch {}
      fsApi.renameSync(temporaryPath, markerPath);
    } finally {
      if (descriptor !== undefined) {
        try { fsApi.closeSync(descriptor); } catch {}
      }
      try { fsApi.unlinkSync(temporaryPath); } catch {}
    }
  }

  function removePrimaryMarker(root, profileId) {
    const marker = readPrimaryMarker(root);
    if (!marker || marker.profileId !== profileId) {
      throw new Error('The primary POS storage marker changed; refusing an unsafe rollback.');
    }
    fsApi.unlinkSync(pathApi.join(root, PRIMARY_MARKER_FILE));
  }

  function assertPrimaryProfileAtRoot(root, profileDirectoryName, profileId) {
    const profileDirectory = pathApi.join(root, profileDirectoryName);
    let stat;
    try { stat = fsApi.lstatSync(profileDirectory); }
    catch { throw new Error('The selected folder does not contain the configured primary POS profile.'); }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('The selected folder does not contain the configured primary POS profile.');
    }
    const canonicalProfileDirectory = fsApi.realpathSync(profileDirectory);
    const relative = pathApi.relative(root, canonicalProfileDirectory);
    if (relative !== profileDirectoryName) {
      throw new Error('The primary POS profile must remain directly inside the selected storage folder.');
    }
    const manifest = readProfileManifest(canonicalProfileDirectory);
    if (manifest.profileId !== profileId) {
      throw new Error('The selected folder contains a different POS profile; the primary data folder cannot be changed.');
    }
    return canonicalProfileDirectory;
  }

  function assertSafePrimaryFolderRebind(current, selectedRoot) {
    if (!current || !['migration_pending', 'folder_primary'].includes(current.storageMode)) return;
    let originalStat;
    try {
      originalStat = fsApi.lstatSync(current.folderPath);
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return;
      throw new Error('The original POS storage folder cannot be safely checked. Keep POS closed and reconnect the original drive before selecting another folder.');
    }
    if (originalStat.isSymbolicLink() || !originalStat.isDirectory()) {
      throw new Error('The configured original POS storage path is not a normal folder. Keep POS closed and verify the original drive.');
    }
    let originalRoot;
    try {
      originalRoot = fsApi.realpathSync(current.folderPath);
    } catch {
      throw new Error('The original POS storage folder still exists but its location cannot be verified. Reconnect that drive before selecting another folder.');
    }
    const sameFolder = process.platform === 'win32'
      ? originalRoot.toLowerCase() === selectedRoot.toLowerCase()
      : originalRoot === selectedRoot;
    if (!sameFolder) {
      throw new Error('The original primary POS storage folder is still available. Reconnect that exact folder; selecting another copy could open stale shop data. Use a verified storage migration for a deliberate move.');
    }
  }

  function getPreference() {
    let config;
    try {
      config = readConfig();
    } catch (error) {
      return {
        ok: false, configured: true, available: false, folderPath: null,
        storageMode: 'unknown', profileDirectoryName: null, profileId: null, profileDirectory: null,
        error: error instanceof Error ? error.message : 'The saved POS storage configuration is invalid.',
      };
    }
    if (!config) {
      return {
        ok: true, configured: false, available: false, folderPath: null,
        storageMode: 'indexeddb', profileDirectoryName: null, profileId: null, profileDirectory: null,
      };
    }
    const base = {
      ok: true,
      configured: true,
      storageMode: config.storageMode,
      profileDirectoryName: config.profileDirectoryName,
      profileId: config.profileId,
    };
    let canonical;
    try {
      canonical = validateFolder(config.folderPath, { fsApi, pathApi });
    } catch (error) {
      return {
        ...base,
        available: false,
        folderPath: null,
        profileDirectory: ['migration_pending', 'folder_primary'].includes(config.storageMode)
          ? pathApi.join(config.folderPath, config.profileDirectoryName)
          : null,
        error: error instanceof Error ? error.message : 'The saved overflow folder is unavailable.',
      };
    }
    try {
      const marker = readPrimaryMarker(canonical);
      if (config.storageMode === 'folder_primary') {
        if (marker && (marker.profileDirectoryName !== config.profileDirectoryName || marker.profileId !== config.profileId)) {
          throw new Error('The primary POS storage marker points to a different profile.');
        }
        const profileDirectory = assertPrimaryProfileAtRoot(canonical, config.profileDirectoryName, config.profileId);
        if (!marker) writePrimaryMarker(canonical, config.profileDirectoryName, config.profileId);
        return { ...base, available: true, folderPath: canonical, profileDirectory };
      }
      if (config.storageMode === 'migration_pending') {
        if (marker) {
          throw new Error('The migration-pending pointer conflicts with an existing primary marker. POS startup is blocked until storage is reconciled.');
        }
        const profileDirectory = assertPrimaryProfileAtRoot(canonical, config.profileDirectoryName, config.profileId);
        return { ...base, available: true, folderPath: canonical, profileDirectory };
      }
      if (marker) {
        const profileDirectory = assertPrimaryProfileAtRoot(canonical, marker.profileDirectoryName, marker.profileId);
        saveConfig({
          folderPath: canonical,
          storageMode: 'folder_primary',
          profileDirectoryName: marker.profileDirectoryName,
          profileId: marker.profileId,
        });
        return {
          ok: true, configured: true, storageMode: 'folder_primary',
          profileDirectoryName: marker.profileDirectoryName, profileId: marker.profileId,
          available: true, folderPath: canonical, profileDirectory,
        };
      }
      return { ...base, available: true, folderPath: canonical, profileDirectory: null };
    } catch (error) {
      return {
        ...base,
        storageMode: ['migration_pending', 'folder_primary'].includes(config.storageMode) ? config.storageMode : 'unknown',
        available: false,
        folderPath: null,
        profileDirectory: ['migration_pending', 'folder_primary'].includes(config.storageMode)
          ? pathApi.join(config.folderPath, config.profileDirectoryName)
          : null,
        error: error instanceof Error ? error.message : 'The saved POS storage pointer could not be verified.',
      };
    }
  }

  async function chooseFolder() {
    let current = null;
    let configReadError = null;
    try {
      current = readConfig();
    } catch (error) {
      configReadError = error;
    }
    const window = BrowserWindow.getAllWindows()[0];
    const result = await dialog.showOpenDialog(window || undefined, {
      title: configReadError
        ? 'Recover the existing Nexfix POS primary storage folder'
        : ['migration_pending', 'folder_primary'].includes(current?.storageMode)
          ? 'Reconnect the original Nexfix POS storage folder'
          : 'Choose Nexfix POS overflow storage folder',
      buttonLabel: 'Use this folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths?.[0]) {
      return { ok: true, canceled: true, ...getPreference() };
    }
    const folderPath = validateFolder(result.filePaths[0], { fsApi, pathApi });
    const marker = readPrimaryMarker(folderPath);
    if (configReadError) {
      // A corrupt local pointer cannot tell us whether IndexedDB or a folder is
      // authoritative. Recover only when the owner explicitly selects a folder
      // whose portable marker and encrypted profile manifest agree.
      if (!marker) {
        throw new Error('The saved POS storage configuration is damaged. The selected folder has no verified primary-profile marker, so Nexfix cannot safely restore the storage location or switch to IndexedDB. Choose the original encrypted primary folder or contact support.');
      }
      assertPrimaryProfileAtRoot(folderPath, marker.profileDirectoryName, marker.profileId);
      saveConfig({
        folderPath,
        storageMode: 'folder_primary',
        profileDirectoryName: marker.profileDirectoryName,
        profileId: marker.profileId,
      });
      return { ok: true, canceled: false, ...getPreference() };
    }
    if (['migration_pending', 'folder_primary'].includes(current?.storageMode) || marker) {
      const profileDirectoryName = ['migration_pending', 'folder_primary'].includes(current?.storageMode)
        ? current.profileDirectoryName
        : marker.profileDirectoryName;
      const profileId = ['migration_pending', 'folder_primary'].includes(current?.storageMode)
        ? current.profileId
        : marker.profileId;
      assertPrimaryProfileAtRoot(folderPath, profileDirectoryName, profileId);
      assertSafePrimaryFolderRebind(current, folderPath);
      if (current?.storageMode === 'migration_pending') {
        if (marker) throw new Error('The migration-pending folder unexpectedly contains a primary marker. POS remains blocked.');
        saveConfig({ folderPath, storageMode: 'migration_pending', profileDirectoryName, profileId });
      } else {
        if (!marker) writePrimaryMarker(folderPath, profileDirectoryName, profileId);
        saveConfig({ folderPath, storageMode: 'folder_primary', profileDirectoryName, profileId });
      }
    } else {
      saveConfig({ folderPath, storageMode: 'indexeddb' });
    }
    return { ok: true, canceled: false, ...getPreference() };
  }

  function markPrimary(profileDirectory, profileId) {
    const current = readConfig();
    if (!current?.folderPath) throw new Error('Choose the POS overflow folder before marking it primary.');
    if (['migration_pending', 'folder_primary'].includes(current.storageMode) &&
        (current.profileId !== profileId ||
         (current.profileDirectoryName && pathApi.basename(profileDirectory) !== current.profileDirectoryName))) {
      throw new Error('A different POS profile is already configured for storage migration.');
    }
    const root = validateFolder(current.folderPath, { fsApi, pathApi });
    const stat = fsApi.lstatSync(profileDirectory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('The POS profile directory is not a normal folder.');
    }
    const canonicalProfileDirectory = fsApi.realpathSync(profileDirectory);
    const relative = pathApi.relative(root, canonicalProfileDirectory);
    if (!relative || relative.startsWith('..') || pathApi.isAbsolute(relative) ||
        relative.includes(pathApi.sep)) {
      throw new Error('The primary POS profile must be a direct child of the selected overflow folder.');
    }
    const manifest = readProfileManifest(canonicalProfileDirectory);
    if (manifest.profileId !== profileId) throw new Error('The POS profile identity does not match the selected profile.');
    const existingMarker = readPrimaryMarker(root);
    if (existingMarker &&
        (existingMarker.profileId !== profileId || existingMarker.profileDirectoryName !== relative)) {
      throw new Error('A different POS profile is already marked as primary in this folder.');
    }
    // Persist the local fail-closed pointer first. If the process crashes
    // before the portable marker is written, startup still blocks on the
    // primary mode and can recreate the marker from the verified manifest.
    saveConfig({
      folderPath: root,
      storageMode: 'folder_primary',
      profileDirectoryName: relative,
      profileId,
    });
    if (!existingMarker) writePrimaryMarker(root, relative, profileId);
    return getPreference();
  }

  function markMigrationPending(profileDirectory, profileId) {
    const current = readConfig();
    if (!current?.folderPath) throw new Error('Choose the POS overflow folder before starting storage migration.');
    if (current.storageMode === 'folder_primary') {
      throw new Error('The encrypted folder is already the primary POS storage.');
    }
    if (current.storageMode === 'migration_pending' &&
        (current.profileId !== profileId || pathApi.basename(profileDirectory) !== current.profileDirectoryName)) {
      throw new Error('A different POS profile already has a pending storage migration.');
    }
    if (current.storageMode !== 'indexeddb' && current.storageMode !== 'migration_pending') {
      throw new Error('The POS storage pointer is not safe for migration.');
    }
    const root = validateFolder(current.folderPath, { fsApi, pathApi });
    const stat = fsApi.lstatSync(profileDirectory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('The POS profile directory is not a normal folder.');
    }
    const canonicalProfileDirectory = fsApi.realpathSync(profileDirectory);
    const relative = pathApi.relative(root, canonicalProfileDirectory);
    if (!relative || relative.startsWith('..') || pathApi.isAbsolute(relative) ||
        relative.includes(pathApi.sep)) {
      throw new Error('The pending POS profile must be a direct child of the selected overflow folder.');
    }
    const manifest = readProfileManifest(canonicalProfileDirectory);
    if (manifest.profileId !== profileId) {
      throw new Error('The POS profile identity does not match the pending storage profile.');
    }
    const marker = readPrimaryMarker(root);
    if (marker) {
      throw new Error('A primary POS marker already exists; refusing to begin a second migration.');
    }
    saveConfig({
      folderPath: root,
      storageMode: 'migration_pending',
      profileDirectoryName: relative,
      profileId,
    });
    return getPreference();
  }

  function markIndexedDBPrimary(profileId) {
    const current = readConfig();
    if (!current?.folderPath) throw new Error('The POS storage folder pointer is unavailable; refusing an unsafe rollback.');
    if (current.storageMode === 'indexeddb') return getPreference();
    if (current.storageMode === 'migration_pending') {
      throw new Error('POS migration has started; refusing to reopen the older IndexedDB copy.');
    }
    if (current.storageMode !== 'folder_primary' || current.profileId !== profileId) {
      throw new Error('The POS profile pointer changed; refusing an unsafe rollback.');
    }
    const root = validateFolder(current.folderPath, { fsApi, pathApi });
    const marker = readPrimaryMarker(root);
    if (marker && marker.profileId !== profileId) {
      throw new Error('The primary POS marker changed; refusing an unsafe rollback.');
    }
    if (current.storageMode === 'migration_pending' && marker) {
      throw new Error('The pending POS storage folder unexpectedly contains a primary marker; refusing an unsafe rollback.');
    }
    saveConfig({ folderPath: root, storageMode: 'indexeddb' });
    if (marker) removePrimaryMarker(root, profileId);
    return getPreference();
  }

  return { getPreference, chooseFolder, markPrimary, markMigrationPending, markIndexedDBPrimary, configPath };
}

function registerOverflowFolderIpc(options = {}) {
  const { ipcMain, isTrustedRenderer } = options;
  if (!ipcMain || typeof isTrustedRenderer !== 'function') {
    throw new Error('Overflow folder IPC requires IPC and trusted-renderer validation.');
  }
  const manager = createOverflowFolderManager(options);
  const register = (channel, handler) => {
    ipcMain.handle(channel, async (event) => {
      if (!isTrustedRenderer(event)) return { ok: false, error: 'Untrusted renderer.' };
      try {
        return await handler();
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : 'Overflow folder operation failed.' };
      }
    });
  };
  register('pos-overflow-folder:get', () => manager.getPreference());
  register('pos-overflow-folder:choose', () => manager.chooseFolder());
  return manager;
}

module.exports = {
  CONFIG_VERSION,
  CONFIG_FILE,
  PRIMARY_MARKER_FILE,
  validateWindowsVolumeInfo,
  inspectWindowsVolume,
  validateFolder,
  createOverflowFolderManager,
  registerOverflowFolderIpc,
};
