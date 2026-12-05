import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  DesktopPOSMigrationJournal,
  DesktopPOSMigrationPurpose,
} from '../src/lib/desktopProfileStorage.ts';
import {
  verifyAndActivatePrimaryProfile,
  type PrimaryProfileRecoveryDependencies,
} from '../src/lib/storagePrimaryRecovery.ts';

const profileId = 'd9d6f0e1-5b2d-4e21-9e72-0cce0d8c7a10';
const directory = 'D:\\\\Nexfix-QA\\\\profile-01';
const purposes: DesktopPOSMigrationPurpose[] = [
  'app_state',
  'sync_queue',
  'meta',
  'restore_checkpoint',
];

const payloads: Record<DesktopPOSMigrationPurpose, string> = {
  app_state: JSON.stringify({ products: [], users: [], sales: [{ id: 'QA-1', total: 1250 }] }),
  sync_queue: JSON.stringify([{ id: 'queue-1', ts: '2026-12-05T00:00:00.000Z', type: 'sale_create', payload: '{}' }]),
  meta: JSON.stringify({ autoBackupHours: 6, backupCount: 1 }),
  restore_checkpoint: 'null',
};

async function sha256Hex(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function makeJournal(
  phase: DesktopPOSMigrationJournal['phase'] = 'ready_to_cutover',
  source: Record<DesktopPOSMigrationPurpose, string> = payloads,
): Promise<DesktopPOSMigrationJournal> {
  const entries = {} as DesktopPOSMigrationJournal['entries'];
  for (const purpose of purposes) {
    const serialized = source[purpose];
    entries[purpose] = {
      status: 'verified',
      revision: 1,
      bytes: new TextEncoder().encode(serialized).byteLength,
      sha256: await sha256Hex(serialized),
    };
  }
  return {
    version: 1,
    migrationId: 'b46e64ce-15a3-4f3c-9b1d-3ec3e18ad92f',
    profileId,
    phase,
    updatedAt: '2026-12-05T00:00:00.000Z',
    entries,
  };
}

function harness(options: {
  phase?: DesktopPOSMigrationJournal['phase'];
  statusProfileId?: string;
  unlocked?: boolean;
  directory?: string;
  journal?: DesktopPOSMigrationJournal | null;
  source?: Record<DesktopPOSMigrationPurpose, string>;
} = {}) {
  const source = options.source ?? payloads;
  let journalPromise: Promise<DesktopPOSMigrationJournal | null> =
    Object.prototype.hasOwnProperty.call(options, 'journal')
      ? Promise.resolve(options.journal ?? null)
      : makeJournal(options.phase ?? 'ready_to_cutover', source);
  let transitions = 0;
  let activations = 0;
  const reads: DesktopPOSMigrationPurpose[] = [];
  const dependencies: PrimaryProfileRecoveryDependencies = {
    getProfileStatus: async () => ({
      unlocked: options.unlocked ?? true,
      profile: {
        profileId: options.statusProfileId ?? profileId,
        directory: options.directory ?? directory,
      },
    }),
    getJournal: async () => journalPromise,
    readPayload: async purpose => {
      reads.push(purpose);
      return source[purpose] ?? null;
    },
    transitionToReadyToCutover: async () => {
      const current = await journalPromise;
      if (!current) throw new Error('No migration journal.');
      const updated: DesktopPOSMigrationJournal = { ...current, phase: 'ready_to_cutover' };
      journalPromise = Promise.resolve(updated);
      return updated;
    },
    transitionToFolderPrimary: async () => {
      transitions += 1;
      const current = await journalPromise;
      if (!current) throw new Error('No migration journal.');
      const updated: DesktopPOSMigrationJournal = { ...current, phase: 'folder_primary' };
      journalPromise = Promise.resolve(updated);
      return updated;
    },
    activatePrimary: () => { activations += 1; },
  };
  return {
    dependencies,
    reads,
    get transitions() { return transitions; },
    get activations() { return activations; },
  };
}

test('restart from a committed folder marker and ready_to_cutover journal verifies all four files, completes journal, then activates adapter', async () => {
  const h = harness({ phase: 'ready_to_cutover' });
  await verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies);
  assert.deepEqual(h.reads, purposes);
  assert.equal(h.transitions, 1);
  assert.equal(h.activations, 1);
});

test('restart from verifying when all four domains were durably verified completes cutover before adapter activation', async () => {
  const h = harness({ phase: 'verifying' });
  await verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies);
  assert.deepEqual(h.reads, purposes);
  assert.equal(h.transitions, 1);
  assert.equal(h.activations, 1);
});

test('does not resume a verifying journal when even one domain is not verified', async () => {
  const journal = await makeJournal('verifying');
  const incomplete = {
    ...journal,
    entries: {
      ...journal.entries,
      restore_checkpoint: { ...journal.entries.restore_checkpoint, status: 'copied' as const },
    },
  };
  const h = harness({ journal: incomplete });
  await assert.rejects(
    verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies),
    /interrupted before all data was verified/,
  );
  assert.deepEqual(h.reads, []);
  assert.equal(h.transitions, 0);
  assert.equal(h.activations, 0);
});

test('restart after folder_primary journal commit re-verifies files and activates adapter without a second cutover', async () => {
  const h = harness({ phase: 'folder_primary' });
  await verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies);
  assert.deepEqual(h.reads, purposes);
  assert.equal(h.transitions, 0);
  assert.equal(h.activations, 1);
});

test('does not activate when the encrypted profile is locked or does not match the configured pointer', async t => {
  await t.test('locked profile', async () => {
    const h = harness({ unlocked: false });
    await assert.rejects(
      verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies),
      /does not match the configured primary/,
    );
    assert.equal(h.activations, 0);
  });
  await t.test('wrong profile identity', async () => {
    const h = harness({ statusProfileId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
    await assert.rejects(
      verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies),
      /does not match the configured primary/,
    );
    assert.equal(h.activations, 0);
  });
  await t.test('wrong profile directory', async () => {
    const h = harness({ directory: 'D:\\\\Other\\\\profile' });
    await assert.rejects(
      verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies),
      /does not match the configured primary/,
    );
    assert.equal(h.activations, 0);
  });
});

test('blocks an interrupted journal phase before reading or activating stale storage', async () => {
  const h = harness({ phase: 'copying' });
  await assert.rejects(
    verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies),
    /interrupted before all data was verified/,
  );
  assert.deepEqual(h.reads, []);
  assert.equal(h.transitions, 0);
  assert.equal(h.activations, 0);
});

test('blocks a missing journal instead of falling back to IndexedDB', async () => {
  const h = harness({ journal: null });
  await assert.rejects(
    verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies),
    /no matching migration journal/,
  );
  assert.equal(h.activations, 0);
});

test('rejects a folder-primary transition response for a different profile', async () => {
  const journal = await makeJournal();
  const h = harness({ journal });
  h.dependencies.transitionToFolderPrimary = async () => ({
    ...journal,
    phase: 'folder_primary',
    profileId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  });
  await assert.rejects(
    verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies),
    /journal changed profile identity/,
  );
  assert.equal(h.activations, 0);
});

test('does not activate the adapter when durable folder-primary transition fails', async () => {
  const h = harness({ phase: 'ready_to_cutover' });
  h.dependencies.transitionToFolderPrimary = async () => {
    throw new Error('injected durable cutover failure');
  };
  await assert.rejects(
    verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies),
    /injected durable cutover failure/,
  );
  assert.equal(h.transitions, 0);
  assert.equal(h.activations, 0);
});

test('blocks a profile-id mismatch in the durable journal', async () => {
  const journal = await makeJournal();
  const h = harness({ journal: { ...journal, profileId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } });
  await assert.rejects(
    verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies),
    /no matching migration journal/,
  );
  assert.equal(h.activations, 0);
});

test('blocks missing or hash-mismatched encrypted payloads before cutover and activation', async t => {
  await t.test('missing payload', async () => {
    const source = { ...payloads, meta: null as unknown as string };
    const h = harness({ source });
    await assert.rejects(
      verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies),
      /POS meta file is missing/,
    );
    assert.equal(h.transitions, 0);
    assert.equal(h.activations, 0);
  });
  await t.test('modified payload', async () => {
    const journal = await makeJournal();
    const source = { ...payloads, meta: JSON.stringify({ autoBackupHours: 12, backupCount: 1 }) };
    const h = harness({ journal, source });
    await assert.rejects(
      verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies),
      /failed its integrity check/,
    );
    assert.equal(h.transitions, 0);
    assert.equal(h.activations, 0);
  });
});

test('blocks payload schema errors even when the durable digest matches', async t => {
  const badShapes: Array<{ purpose: DesktopPOSMigrationPurpose; value: string }> = [
    { purpose: 'app_state', value: JSON.stringify({ products: [], users: [] }) },
    { purpose: 'sync_queue', value: JSON.stringify({ queue: [] }) },
    { purpose: 'meta', value: JSON.stringify({ autoBackupHours: '6', backupCount: 1 }) },
    { purpose: 'restore_checkpoint', value: JSON.stringify({ products: [], users: [] }) },
  ];
  for (const scenario of badShapes) {
    await t.test(scenario.purpose, async () => {
      const source = { ...payloads, [scenario.purpose]: scenario.value };
      const journal = await makeJournal('ready_to_cutover', source);
      const h = harness({ journal, source });
      await assert.rejects(
        verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies),
        /unsupported data shape/,
      );
      assert.equal(h.transitions, 0);
      assert.equal(h.activations, 0);
    });
  }
});

test('blocks incomplete per-domain verification metadata before activating adapter', async () => {
  const journal = await makeJournal();
  const broken = {
    ...journal,
    entries: { ...journal.entries, sync_queue: { status: 'copied', revision: 1, bytes: 10, sha256: 'a'.repeat(64) } },
  };
  const h = harness({ journal: broken });
  await assert.rejects(
    verifyAndActivatePrimaryProfile({ profileId }, directory, h.dependencies),
    /no completed verification record/,
  );
  assert.equal(h.activations, 0);
});
