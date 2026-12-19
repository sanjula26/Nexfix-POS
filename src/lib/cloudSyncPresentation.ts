export type CloudSyncStatus = 'idle' | 'offline' | 'syncing' | 'retrying' | 'synced' | 'conflict' | 'error';
export type CloudConnectivity = 'online' | 'offline' | 'unknown';

export interface CloudSyncPresentationInput {
  activeTransfers: number;
  lastError: string | null;
  lastSuccessAt: number | null;
  lastSuccessOperation: string | null;
  operations: string[];
  pending: number;
  syncStatus: CloudSyncStatus;
  connectivity: CloudConnectivity;
  hasCloudScope: boolean;
}

export interface CloudSyncPresentation {
  phase: 'syncing' | 'retrying' | 'synced' | 'unsynced';
  badgeLabel: 'Sending' | 'Retrying' | 'Synced' | 'Conflict' | 'Issue' | 'Pending' | 'Offline' | 'Not connected' | 'Not synced';
  statusLabel: string;
  title: string;
}

/** Green means confirmed completion; an active upload is never shown as synced. */
export function deriveCloudSyncPresentation(input: CloudSyncPresentationInput): CloudSyncPresentation {
  const active = input.activeTransfers > 0 || input.syncStatus === 'syncing';
  const hasIssue = input.syncStatus === 'conflict' || input.syncStatus === 'error' || input.syncStatus === 'retrying' || Boolean(input.lastError);
  const hasConfirmedSuccess = Number.isFinite(input.lastSuccessAt);
  const synced = Boolean(
    input.hasCloudScope &&
    !active &&
    !hasIssue &&
    input.syncStatus !== 'offline' &&
    input.connectivity === 'online' &&
    input.pending === 0 &&
    hasConfirmedSuccess,
  );

  if (active) {
    const operation = input.operations.filter(Boolean).join(', ') || 'POS data';
    return {
      phase: 'syncing',
      badgeLabel: 'Sending',
      statusLabel: 'Sending data to cloud',
      title: `Sending data to cloud: ${operation}. Waiting for server confirmation.`,
    };
  }
  if (synced) {
    const operation = input.lastSuccessOperation || 'Cloud sync';
    return {
      phase: 'synced',
      badgeLabel: 'Synced',
      statusLabel: 'All pending changes are confirmed in the cloud',
      title: `No pending updates — last successful transfer: ${operation}`,
    };
  }
  if (!input.hasCloudScope) {
    return {
      phase: 'unsynced',
      badgeLabel: 'Not connected',
      statusLabel: 'A verified Cloud shop binding is required before data can sync',
      title: 'This PC has no verified Cloud shop binding. Local POS data remains on this PC; Cloud sign-in or Windows updater authorization alone does not reconnect the original POS shop.',
    };
  }
  if (input.syncStatus === 'conflict') {
    return {
      phase: 'unsynced',
      badgeLabel: 'Conflict',
      statusLabel: 'A sync conflict needs review',
      title: `Cloud sync conflict — ${input.pending} update(s) need attention`,
    };
  }
  if (input.syncStatus === 'retrying') {
    return {
      phase: 'retrying',
      badgeLabel: 'Retrying',
      statusLabel: 'Cloud sync failed — automatic retry is scheduled',
      title: `Cloud sync will retry automatically: ${input.lastError || 'temporary network issue'}`,
    };
  }
  if (hasIssue) {
    return {
      phase: 'unsynced',
      badgeLabel: 'Issue',
      statusLabel: 'A cloud operation needs attention',
      title: `Cloud operation needs attention: ${input.lastError || 'Sync failed'}`,
    };
  }
  if (input.pending > 0) {
    return {
      phase: 'unsynced',
      badgeLabel: 'Pending',
      statusLabel: 'Device queue has updates waiting for Cloud confirmation',
      title: `${input.pending} update(s) remain in this PC's device-wide queue. It may include work belonging to another Cloud shop/account.`,
    };
  }
  if (input.connectivity === 'offline' || input.syncStatus === 'offline') {
    return {
      phase: 'unsynced',
      badgeLabel: 'Offline',
      statusLabel: 'Offline — no cloud transfer is active',
      title: `Offline — ${input.pending} update(s) remain in this PC's device-wide queue. Some may belong to another Cloud shop/account.`,
    };
  }
  if (input.connectivity === 'unknown') {
    return {
      phase: 'unsynced',
      badgeLabel: 'Not synced',
      statusLabel: 'Cloud connection status is not available',
      title: 'Cloud connection status is unknown; no completed transfer can be confirmed.',
    };
  }
  return {
    phase: 'unsynced',
    badgeLabel: 'Not synced',
    statusLabel: 'No confirmed cloud sync is recorded yet',
    title: 'No data is being sent to the cloud and no completed transfer is confirmed.',
  };
}
