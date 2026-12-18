export type CloudSyncIndicatorTone = 'sending' | 'retrying' | 'synced' | 'not-synced';

/** Green requires confirmed completion; retrying is distinct from both sending and failure. */
export function getCloudSyncIndicatorTone(active: boolean, complete: boolean, retrying = false): CloudSyncIndicatorTone {
  if (active) return 'sending';
  if (retrying) return 'retrying';
  return complete ? 'synced' : 'not-synced';
}
