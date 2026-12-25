export interface CloudShopBindingRecoveryEvidence {
  currentUserId: string;
  currentDeviceId: string;
  deviceRegistrations: readonly unknown[];
  membership: unknown;
  pendingOperationCount: number;
  localState: unknown;
  cloudState: unknown;
  cloudRevision: unknown;
}

export type CloudShopBindingRecoveryDecision =
  | { ok: true; shopId: string; revision: number }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSnapshotState(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const requiredArrays = ['products', 'customers', 'sales', 'purchases', 'expenses', 'exchanges', 'users'];
  return requiredArrays.every(key => Array.isArray(value[key]))
    && isRecord(value.settings)
    && isRecord(value.permissions);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Compare the local POS state with the exact server snapshot after removing
 * device-local authentication and branch settings, just as cloudSync does.
 * Array order is retained because it is meaningful for many POS collections.
 */
function comparableSnapshot(value: unknown): string | null {
  if (!isSnapshotState(value)) return null;
  const settings = value.settings as Record<string, unknown>;
  return canonicalJson({
    ...value,
    users: [],
    sessions: [],
    settings: {
      ...settings,
      branchId: undefined,
      adminPinHash: '',
    },
  });
}

/** Compare a restored Drive snapshot with local POS data without comparing local-only credentials. */
export function areCloudSnapshotStatesEquivalent(left: unknown, right: unknown): boolean {
  const leftSnapshot = comparableSnapshot(left);
  const rightSnapshot = comparableSnapshot(right);
  return Boolean(leftSnapshot && rightSnapshot && leftSnapshot === rightSnapshot);
}

export type VerifiedDriveSnapshotReuseDecision =
  | { ok: true; revision: number }
  | { ok: false; error: string };

/**
 * An existing Cloud snapshot may complete an interrupted Drive recovery only
 * when it is the exact verified Drive state and the restored local state still
 * matches it. This is read-only reuse, never an overwrite or merge.
 */
export function evaluateVerifiedDriveSnapshotReuse(evidence: {
  cloudRevision: unknown;
  cloudState: unknown;
  driveState: unknown;
  localState: unknown;
}): VerifiedDriveSnapshotReuseDecision {
  const revision = Number(evidence.cloudRevision);
  if (!Number.isSafeInteger(revision) || revision < 1) {
    return { ok: false, error: 'The existing Cloud snapshot has no valid recovery revision. No shop binding was changed.' };
  }
  if (!areCloudSnapshotStatesEquivalent(evidence.cloudState, evidence.driveState)) {
    return { ok: false, error: 'A different Cloud snapshot already exists. It was not overwritten; review the Cloud and Drive versions before continuing.' };
  }
  if (!areCloudSnapshotStatesEquivalent(evidence.localState, evidence.driveState)) {
    return { ok: false, error: 'This PC’s local POS data no longer matches the verified Google Drive backup. No Cloud shop binding was changed.' };
  }
  return { ok: true, revision };
}

/**
 * A missing local shop binding may be recovered only from the server-side
 * registration for this exact Windows device and signed-in user. Even then,
 * recovery is allowed only when the registered shop has one active Admin
 * membership, no queued offline writes exist, and the persisted local POS
 * snapshot is identical to the Cloud snapshot. This function is deliberately
 * pure so the safety rules can be covered without touching a live database.
 */
export function evaluateCloudShopBindingRecovery(
  evidence: CloudShopBindingRecoveryEvidence,
): CloudShopBindingRecoveryDecision {
  const userId = evidence.currentUserId.trim();
  const deviceId = evidence.currentDeviceId.trim();
  if (!userId || !deviceId) {
    return { ok: false, error: 'The signed-in Cloud user or Windows device identity could not be verified.' };
  }

  if (evidence.deviceRegistrations.length !== 1) {
    return {
      ok: false,
      error: evidence.deviceRegistrations.length > 1
        ? 'This Windows PC has multiple active Cloud shop registrations. Recovery is paused because the original shop is ambiguous.'
        : 'No active Cloud registration for this Windows PC was found under the signed-in account. No shop binding or local data was changed.',
    };
  }

  const device = evidence.deviceRegistrations[0];
  if (!isRecord(device)
    || device.user_id !== userId
    || device.device_id !== deviceId
    || device.revoked_at !== null
    || typeof device.shop_id !== 'string'
    || !device.shop_id.trim()
    || device.shop_id.length > 100) {
    return { ok: false, error: 'The saved Windows PC registration is invalid or revoked. No shop binding was changed.' };
  }

  const shopId = device.shop_id.trim();
  const membership = evidence.membership;
  if (!isRecord(membership)
    || membership.shop_id !== shopId
    || membership.user_id !== userId
    || membership.active !== true
    || membership.role !== 'admin') {
    return { ok: false, error: 'The registered shop is not confirmed as an active Admin membership for this Cloud account.' };
  }

  if (!Number.isSafeInteger(evidence.pendingOperationCount) || evidence.pendingOperationCount !== 0) {
    return { ok: false, error: 'Pending offline operations exist. They must be reviewed before this PC can reconnect to a Cloud shop.' };
  }

  const revision = Number(evidence.cloudRevision);
  if (!Number.isSafeInteger(revision) || revision < 0) {
    return { ok: false, error: 'The registered Cloud shop has no valid snapshot revision. No local data was changed.' };
  }

  const localSnapshot = comparableSnapshot(evidence.localState);
  const cloudSnapshot = comparableSnapshot(evidence.cloudState);
  if (!localSnapshot || !cloudSnapshot) {
    return { ok: false, error: 'The local POS data or Cloud snapshot could not be validated. No shop binding was changed.' };
  }
  if (localSnapshot !== cloudSnapshot) {
    return {
      ok: false,
      error: 'The original Windows PC registration was found, but this PC’s local POS data differs from the last Cloud snapshot. Cloud sync remains blocked to protect local and Cloud records; a verified data migration is required.',
    };
  }

  return { ok: true, shopId, revision };
}
