import type {
  DesktopPOSMigrationJournal,
  DesktopPOSMigrationPurpose,
} from './desktopProfileStorage.ts';

export type PrimaryProfileFolderStatus = {
  profileId?: string | null;
};

export type PrimaryProfileSessionStatus = {
  unlocked: boolean;
  profile?: {
    profileId?: string;
    directory?: string;
  };
};

export type PrimaryProfileRecoveryDependencies = {
  getProfileStatus: () => Promise<PrimaryProfileSessionStatus>;
  getJournal: () => Promise<DesktopPOSMigrationJournal | null>;
  readPayload: (purpose: DesktopPOSMigrationPurpose) => Promise<string | null>;
  transitionToReadyToCutover: () => Promise<DesktopPOSMigrationJournal>;
  transitionToFolderPrimary: () => Promise<DesktopPOSMigrationJournal>;
  activatePrimary: () => void;
};

const PRIMARY_PROFILE_PURPOSES: readonly DesktopPOSMigrationPurpose[] = [
  'app_state',
  'sync_queue',
  'meta',
  'restore_checkpoint',
];

function isPOSState(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const state = value as Record<string, unknown>;
  return Array.isArray(state.products) &&
    Array.isArray(state.users) &&
    Array.isArray(state.sales);
}

function isValidPayloadShape(purpose: DesktopPOSMigrationPurpose, value: unknown): boolean {
  switch (purpose) {
    case 'app_state':
      return isPOSState(value);
    case 'sync_queue':
      return Array.isArray(value);
    case 'meta': {
      if (!value || typeof value !== 'object') return false;
      const metadata = value as Record<string, unknown>;
      return Number.isFinite(metadata.autoBackupHours) &&
        Number.isFinite(metadata.backupCount);
    }
    case 'restore_checkpoint':
      return value === null || isPOSState(value);
    default:
      return false;
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Reconcile the durable folder-primary marker with the encrypted migration journal.
 *
 * This is the startup/restart gate: the renderer must not activate the folder-backed
 * POS adapter until the unlocked profile matches the configured pointer, all four
 * encrypted payloads match their verified journal metadata and schemas, and the
 * durable journal is in folder_primary/ready_to_cutover or is in verifying with
 * all four domains durably verified.
 */
export async function verifyAndActivatePrimaryProfile(
  status: PrimaryProfileFolderStatus,
  directory: string,
  dependencies: PrimaryProfileRecoveryDependencies,
): Promise<void> {
  const active = await dependencies.getProfileStatus();
  if (!active.unlocked ||
      active.profile?.profileId !== status.profileId ||
      active.profile?.directory !== directory) {
    throw new Error('The unlocked encrypted profile does not match the configured primary POS profile.');
  }

  let journal = await dependencies.getJournal();
  if (!journal || journal.profileId !== status.profileId) {
    throw new Error('The primary POS profile has no matching migration journal.');
  }
  const fullyVerifiedDuringVerifying = journal.phase === 'verifying' &&
    PRIMARY_PROFILE_PURPOSES.every(purpose => journal!.entries[purpose]?.status === 'verified');
  if (journal.phase !== 'ready_to_cutover' && journal.phase !== 'folder_primary' &&
      !fullyVerifiedDuringVerifying) {
    throw new Error('The primary POS migration was interrupted before all data was verified. Do not use an older IndexedDB copy.');
  }

  for (const purpose of PRIMARY_PROFILE_PURPOSES) {
    const entry = journal.entries[purpose];
    if (!entry || entry.status !== 'verified' ||
        !entry.sha256 || !Number.isFinite(entry.bytes) ||
        !Number.isFinite(entry.revision)) {
      throw new Error(`The primary POS ${purpose} data has no completed verification record.`);
    }

    const serialized = await dependencies.readPayload(purpose);
    if (serialized === null) {
      throw new Error(`The primary POS ${purpose} file is missing.`);
    }

    const bytes = new TextEncoder().encode(serialized).byteLength;
    const sha256 = await sha256Hex(serialized);
    if (bytes !== entry.bytes || sha256 !== entry.sha256) {
      throw new Error(`The primary POS ${purpose} data failed its integrity check.`);
    }

    let value: unknown;
    try {
      value = JSON.parse(serialized);
    } catch {
      throw new Error(`The primary POS ${purpose} file contains invalid JSON.`);
    }
    if (!isValidPayloadShape(purpose, value)) {
      const labels: Record<DesktopPOSMigrationPurpose, string> = {
        app_state: 'state',
        sync_queue: 'offline queue',
        meta: 'backup metadata',
        restore_checkpoint: 'restore checkpoint',
      };
      throw new Error(`The primary POS ${labels[purpose]} file has an unsupported data shape.`);
    }
  }

  if (journal.phase === 'verifying') {
    journal = await dependencies.transitionToReadyToCutover();
    if (journal.profileId !== status.profileId || journal.phase !== 'ready_to_cutover') {
      throw new Error('The encrypted POS verification phase could not be durably completed.');
    }
  }
  if (journal.phase === 'ready_to_cutover') {
    journal = await dependencies.transitionToFolderPrimary();
  }
  if (journal.profileId !== status.profileId) {
    throw new Error('The primary POS migration journal changed profile identity during recovery.');
  }
  if (journal.phase !== 'folder_primary') {
    throw new Error('The encrypted POS profile did not complete its primary-storage cutover.');
  }

  // This is deliberately last: no caller may switch reads/writes until all
  // durable payload and journal checks have passed.
  dependencies.activatePrimary();
}
