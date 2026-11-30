export type CloudSyncIndicatorTone = 'sending' | 'synced' | 'not-synced';

/** Show green only after a confirmed transfer with no outstanding queue or error. */
export function getCloudSyncIndicatorTone(active: boolean, complete: boolean): CloudSyncIndicatorTone {
  if (active) return 'sending';
  return complete ? 'synced' : 'not-synced';
}
