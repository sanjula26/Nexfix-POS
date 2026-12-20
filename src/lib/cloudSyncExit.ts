export interface ExitCloudSyncPlan {
  enqueueSnapshot: boolean;
  syncCatalog: boolean;
}

/**
 * Cloud snapshot publishing is Admin-only. Managers also need their normalized
 * catalog changes confirmed before Exit; other roles only drain queued work.
 */
export function getExitCloudSyncPlan(
  cloudRole: string | null | undefined,
  hasPendingSnapshot: boolean,
): ExitCloudSyncPlan {
  return {
    enqueueSnapshot: cloudRole === 'admin' && !hasPendingSnapshot,
    syncCatalog: cloudRole === 'admin' || cloudRole === 'manager',
  };
}
