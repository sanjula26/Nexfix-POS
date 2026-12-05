import { runAutomaticPOSOverflowMigration } from '../../src/lib/storageOverflowAutoMigration.ts';
import { migrateIndexedDBToEncryptedPOSFolder } from '../../src/lib/storageOverflowMigration.ts';
import {
  idbClearQueue,
  idbClearRestoreCheckpoint,
  idbEnqueueDetailed,
  idbGetMetaDetailed,
  idbInspectExistingState,
  idbListQueue,
  idbLoadRestoreCheckpoint,
  idbSaveRestoreCheckpointDetailed,
  idbSaveStateDetailed,
  idbSetMetaDetailed,
} from '../../src/lib/db.ts';
import type { POSState } from '../../src/lib/types.ts';
import {
  createDesktopPOSProfile,
  discoverDesktopPOSProfiles,
  getConfiguredPOSOverflowFolder,
  getDesktopPOSMigrationJournal,
  getDesktopPOSProfileStatus,
  lockDesktopPOSProfile,
  readDesktopProfilePayload,
  unlockDesktopPOSProfileWithOS,
  writeDesktopProfilePayload,
} from '../../src/lib/desktopProfileStorage.ts';
import { subscribeToStorageQuotaWarnings } from '../../src/lib/storageOverflowEvents.ts';

const chooseButton = document.getElementById('choose-folder') as HTMLButtonElement;
const profileButton = document.getElementById('create-profile') as HTMLButtonElement;
const injectButton = document.getElementById('inject-quota') as HTMLButtonElement;
const result = document.getElementById('result') as HTMLParagraphElement;
const folderPathElement = document.getElementById('folder-path') as HTMLElement;

const POS_DATABASE = 'nexfix_pos_db';
const POS_STATE_STORE = 'app_state';
let selectedFolder: string | null = null;
let profileReady = false;
let injectionUsed = false;
let quotaEventReceived = false;
let migrationCompleted = false;
let latestStateForMigration: POSState | null = null;
let migrationPromise: Promise<void> | null = null;

subscribeToStorageQuotaWarnings(window, detail => {
  if (detail.reason !== 'quota_exceeded' || migrationPromise) return;
  quotaEventReceived = true;
  result.textContent = 'Real IndexedDB write failure detected. Starting the automatic encrypted-folder migration coordinator…';
  migrationPromise = runAutomaticPOSOverflowMigration({
    getFolder: getConfiguredPOSOverflowFolder,
    discoverProfiles: async root => {
      const found = await discoverDesktopPOSProfiles(root);
      return { available: found.available, duplicates: found.duplicates, invalid: found.invalid };
    },
    getProfileStatus: getDesktopPOSProfileStatus,
    unlockWithOS: unlockDesktopPOSProfileWithOS,
    migrate: async () => {
      const latestState = latestStateForMigration;
      if (!latestState) throw new Error('The QA in-memory latest-state fixture is missing.');
      await migrateIndexedDBToEncryptedPOSFolder(async () => ({
        latestState,
        stateSaved: false,
        queueSaved: false,
        failureKind: 'quota_exceeded',
        release: () => undefined,
      }));
    },
  }).then(async outcome => {
    if (outcome.status === 'migrated') {
      migrationCompleted = true;
      result.textContent = 'PASS: production IndexedDB failure handling triggered automatic migration. All four encrypted domains were verified and the folder-backed database adapter is active.';
      await refreshFolderStatus();
    } else if (outcome.status === 'unlock_required') {
      result.textContent = 'BLOCKED: Windows OS unlock is unavailable. Manual profile unlock is required for ' + outcome.profileDirectory + '.';
    } else {
      throw new Error('The automatic encrypted-folder migration did not complete.');
    }
  }).catch(error => {
    result.textContent = 'Migration QA failed safely: ' + (error instanceof Error ? error.message : 'unknown error');
    throw error;
  });
});

function injectOneShotQuotaFailure(latestState: POSState): Promise<void> {
  return (async () => {
    const originalTransaction = IDBDatabase.prototype.transaction;
    let injected = false;
    IDBDatabase.prototype.transaction = function (...args: Parameters<IDBDatabase['transaction']>) {
      const names = Array.isArray(args[0]) ? args[0] : [args[0]];
      if (!injected && args[1] === 'readwrite' && names.some(name => String(name) === POS_STATE_STORE)) {
        injected = true;
        throw new DOMException('Controlled QA-only quota failure; no disk space is consumed.', 'QuotaExceededError');
      }
      return originalTransaction.apply(this, args);
    } as IDBDatabase['transaction'];

    try {
      const write = await idbSaveStateDetailed(latestState);
      if (!injected) throw new Error('The one-shot QA injector did not reach the POS app_state transaction.');
      if (write.ok) throw new Error('The injected QA app_state write unexpectedly committed.');
      if (write.error.kind !== 'quota_exceeded') {
        throw new Error('The POS IndexedDB layer did not classify the injected failure as quota_exceeded.');
      }
    } finally {
      IDBDatabase.prototype.transaction = originalTransaction;
    }
  })();
}

function readLegacyIndexedDBState(): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(POS_DATABASE);
    request.onupgradeneeded = () => {
      try { request.transaction?.abort(); } catch { /* reject through request.onerror */ }
    };
    request.onerror = () => reject(request.error || new Error('Could not reopen the original QA IndexedDB database.'));
    request.onsuccess = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(POS_STATE_STORE)) {
        database.close();
        reject(new Error('The original QA IndexedDB state store is missing.'));
        return;
      }
      let value: unknown = null;
      const transaction = database.transaction(POS_STATE_STORE, 'readonly');
      const rowRequest = transaction.objectStore(POS_STATE_STORE).get('main');
      rowRequest.onsuccess = () => { value = rowRequest.result?.value ?? null; };
      rowRequest.onerror = () => reject(rowRequest.error || new Error('Could not read the preserved QA IndexedDB state.'));
      transaction.oncomplete = () => {
        database.close();
        resolve(value);
      };
      transaction.onerror = () => {
        database.close();
        reject(transaction.error || new Error('Could not verify the preserved QA IndexedDB state.'));
      };
      transaction.onabort = () => {
        database.close();
        reject(transaction.error || new Error('The preserved QA IndexedDB read was aborted.'));
      };
    };
  });
}

function createEphemeralPassphrase(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const passphrase = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  bytes.fill(0);
  return passphrase;
}

async function refreshFolderStatus(): Promise<void> {
  try {
    const folder = await getConfiguredPOSOverflowFolder();
    if (folder.ok && folder.configured && folder.available && folder.folderPath) {
      selectedFolder = folder.folderPath;
      folderPathElement.textContent = selectedFolder;
      chooseButton.disabled = true;
      if (folder.storageMode === 'indexeddb') {
        profileButton.disabled = false;
        result.textContent = 'Disposable QA folder is ready. Next, verify the encrypted profile and Windows OS unlock.';
      } else {
        profileButton.disabled = true;
        injectButton.disabled = true;
        result.textContent = folder.storageMode === 'migration_pending'
          ? 'A previous QA migration is pending recovery. Do not inject another quota event; reconnect and restart the QA shell before continuing.'
          : 'This QA folder is already marked primary. Do not inject another quota event.';
      }
    } else if (folder.storageMode === 'folder_primary' || folder.storageMode === 'migration_pending') {
      chooseButton.disabled = folder.available === true;
      profileButton.disabled = true;
      injectButton.disabled = true;
      result.textContent = folder.error || 'The QA primary folder is unavailable. Choose the same existing QA folder to reconnect it.';
    } else {
      chooseButton.disabled = false;
      profileButton.disabled = true;
      injectButton.disabled = true;
      if (folder.configured) result.textContent = folder.error || 'The saved QA folder is unavailable. Choose a new disposable QA folder.';
    }
  } catch (error) {
    result.textContent = error instanceof Error ? error.message : 'Could not read the QA folder status.';
  }
}

chooseButton.addEventListener('click', async () => {
  chooseButton.disabled = true;
  result.textContent = 'Waiting for folder selection and safety checks…';
  folderPathElement.textContent = '';
  profileReady = false;
  profileButton.disabled = true;
  injectButton.disabled = true;
  try {
    const selection = await window.nexfixStorageQA.chooseFolder();
    if (selection.canceled) {
      result.textContent = 'Folder selection cancelled.';
      return;
    }
    await refreshFolderStatus();
  } catch (error) {
    result.textContent = error instanceof Error ? error.message : 'Folder selection failed safety validation.';
    chooseButton.disabled = false;
  } finally {
    if (!selectedFolder) chooseButton.disabled = false;
  }
});

profileButton.addEventListener('click', async () => {
  if (!selectedFolder) return;
  profileButton.disabled = true;
  result.textContent = 'Creating or unlocking the disposable encrypted QA profile…';
  let profileDirectory = '';
  try {
    const folder = await getConfiguredPOSOverflowFolder();
    if (!folder.ok || !folder.available || !folder.folderPath || folder.storageMode !== 'indexeddb') {
      throw new Error(folder.error || 'The QA folder is not available for an IndexedDB-to-folder migration test.');
    }

    const discovery = await discoverDesktopPOSProfiles(folder.folderPath);
    if (discovery.duplicates.length > 0 || discovery.invalid.length > 0 || discovery.available.length > 1) {
      throw new Error('The QA folder has duplicate, invalid or multiple profiles. Refusing an ambiguous test.');
    }

    let profileId = '';
    if (discovery.available.length === 1) {
      const existing = discovery.available[0];
      profileDirectory = existing.directory;
      profileId = existing.profileId;
      const status = await getDesktopPOSProfileStatus();
      if (status.unlocked && status.profile?.directory !== profileDirectory) {
        await lockDesktopPOSProfile();
      }
      const current = await getDesktopPOSProfileStatus();
      if (!current.unlocked) await unlockDesktopPOSProfileWithOS(profileDirectory);
    } else {
      const passphrase = createEphemeralPassphrase();
      const created = await createDesktopPOSProfile({
        storageRoot: folder.folderPath,
        directoryName: 'Nexfix-Storage-QA-Profile',
        label: 'Disposable Storage QA Profile',
        passphrase,
      });
      profileDirectory = created.profile.directory;
      profileId = created.profile.profileId;
      // The recovery key is deliberately discarded; it is never displayed or saved.
      void created.recoveryKey;
    }

    const sample = JSON.stringify({
      kind: 'nexfix-storage-qa-encrypted-profile-roundtrip',
      runId: crypto.randomUUID(),
      fixture: { invoiceId: 'QA-ONLY-001', total: 1250, currency: 'LKR' },
    });
    await writeDesktopProfilePayload('app_state', sample);
    const firstRead = await readDesktopProfilePayload('app_state');
    if (firstRead !== sample) throw new Error('Encrypted profile write/read-back verification failed.');

    await lockDesktopPOSProfile();
    await unlockDesktopPOSProfileWithOS(profileDirectory);
    const osUnlockedRead = await readDesktopProfilePayload('app_state');
    if (osUnlockedRead !== sample) throw new Error('Windows OS unlock did not restore the encrypted QA profile payload.');
    // Keep the disposable QA profile unlocked so the transaction-boundary
    // quota failure can exercise the real IndexedDB error classifier and event.
    profileReady = true;
    injectButton.disabled = false;
    result.textContent = 'PASS: encrypted profile round-trip and Windows OS unlock verified for QA profile ' + profileId + '. Recovery key was not displayed or saved.';
  } catch (error) {
    try { await lockDesktopPOSProfile(); } catch { /* keep the QA profile locked after a failed test */ }
    result.textContent = 'Encrypted profile QA failed: ' + (error instanceof Error ? error.message : 'unknown error');
  } finally {
    profileButton.disabled = profileReady;
  }
});

injectButton.addEventListener('click', async () => {
  if (!selectedFolder || !profileReady || injectionUsed) return;
  injectionUsed = true;
  injectButton.disabled = true;
  const runId = crypto.randomUUID();
  result.textContent = 'Preparing the QA POS IndexedDB data domains and injecting one transaction-boundary quota failure…';

  try {
    await idbClearQueue();
    await idbClearRestoreCheckpoint();

    const baselineState = {
      products: [],
      users: [],
      sales: [],
      customers: [],
    } as unknown as POSState;
    const latestState = {
      ...baselineState,
      sales: [{ id: 'QA-SALE-' + runId, total: 1250, billNo: 'QA-' + runId }],
    } as unknown as POSState;
    const checkpoint = {
      ...baselineState,
      sales: [{ id: 'QA-CHECKPOINT-' + runId, total: 500 }],
    } as unknown as POSState;

    const baselineSaved = await idbSaveStateDetailed(baselineState);
    if (!baselineSaved.ok) throw new Error('Could not seed the QA IndexedDB baseline state: ' + baselineSaved.error.message);
    const checkpointSaved = await idbSaveRestoreCheckpointDetailed(checkpoint);
    if (!checkpointSaved.ok) throw new Error('Could not seed the QA restore checkpoint: ' + checkpointSaved.error.message);
    const queueSaved = await idbEnqueueDetailed({
      type: 'sale_create',
      id: 'qa-queue-' + runId,
      ts: new Date().toISOString(),
      payload: JSON.stringify({ saleId: 'QA-SALE-' + runId }),
    });
    if (!queueSaved.ok) throw new Error('Could not seed the QA offline queue: ' + queueSaved.error.message);
    const metaSaved = await idbSetMetaDetailed({
      autoBackupHours: 6,
      backupCount: 1,
      lastManualBackupAt: 'QA-' + runId,
    });
    if (!metaSaved.ok) throw new Error('Could not seed the QA backup metadata: ' + metaSaved.error.message);

    latestStateForMigration = latestState;
    await injectOneShotQuotaFailure(latestState);
    if (!quotaEventReceived || !migrationPromise) {
      throw new Error('The real IndexedDB error classifier did not dispatch the shared quota-warning event.');
    }
    await migrationPromise;
    if (!migrationCompleted) throw new Error('The automatic migration coordinator did not complete.');

    // The production migration adapter must now read the just-migrated
    // encrypted data, not the old IndexedDB snapshot.
    const migratedState = await idbInspectExistingState();
    if (migratedState.status !== 'present' ||
        JSON.stringify(migratedState.state) !== JSON.stringify(latestState)) {
      throw new Error(migratedState.status === 'present'
        ? 'The folder-backed database adapter did not return the latest in-memory POS state.'
        : 'The folder-backed database adapter could not inspect the migrated POS state: ' +
          (migratedState.status === 'invalid_state' || migratedState.status === 'unavailable'
            ? migratedState.reason
            : migratedState.status));
    }
    const migratedQueue = await idbListQueue();
    if (!migratedQueue.some(entry => entry.id === 'qa-queue-' + runId) ||
        !migratedQueue.some(entry => entry.type === 'state_write')) {
      throw new Error('The encrypted offline queue did not preserve the sale operation and add its recovery state marker.');
    }
    const migratedMeta = await idbGetMetaDetailed();
    if (!migratedMeta.ok || migratedMeta.value.lastManualBackupAt !== 'QA-' + runId) {
      throw new Error('The folder-backed database adapter did not return the migrated backup metadata.');
    }
    const migratedCheckpoint = await idbLoadRestoreCheckpoint();
    if (!migratedCheckpoint || migratedCheckpoint.sales?.[0]?.id !== 'QA-CHECKPOINT-' + runId) {
      throw new Error('The folder-backed database adapter did not return the migrated restore checkpoint.');
    }
    const completedJournal = await getDesktopPOSMigrationJournal();
    if (!completedJournal || completedJournal.phase !== 'folder_primary' ||
        Object.values(completedJournal.entries).some(entry => entry.status !== 'verified')) {
      throw new Error('The encrypted QA migration journal is not fully verified and folder-primary.');
    }

    // Confirm the original IndexedDB row was not cleared or replaced: the
    // failed write left the pre-migration baseline intact as the source copy.
    const preservedSource = await readLegacyIndexedDBState();
    if (!preservedSource || JSON.stringify(preservedSource) !== JSON.stringify(baselineState)) {
      throw new Error('The original IndexedDB state was changed or removed during encrypted-folder migration.');
    }
    result.textContent = 'PASS: a genuine QuotaExceededError from the QA POS IndexedDB write path triggered automatic migration. All four encrypted domains and SHA-256 journal records were verified; the folder-backed adapter returns the latest state, queue, metadata and checkpoint; the original IndexedDB source remains intact.';
  } catch (error) {
    result.textContent = 'QA test failed: ' + (error instanceof Error ? error.message : 'unknown error');
  }
});

void refreshFolderStatus();
