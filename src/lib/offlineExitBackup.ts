export interface PendingExitBackup {
  version: 1;
  snapshotId: string;
  createdAt: string;
  fileName: string;
  fileSize: number;
  sha256: string;
  cloudPending: boolean;
  drivePending: boolean;
  cloudShopId: string | null;
  driveShopId: string | null;
}

export function isPendingExitBackup(value: unknown): value is PendingExitBackup {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.version === 1
    && typeof record.snapshotId === 'string'
    && /^[a-f0-9-]{16,64}$/i.test(record.snapshotId)
    && typeof record.createdAt === 'string'
    && Number.isFinite(Date.parse(record.createdAt))
    && typeof record.fileName === 'string'
    && record.fileName.length > 0
    && record.fileName.length <= 180
    && Number.isSafeInteger(record.fileSize)
    && (record.fileSize as number) > 0
    && typeof record.sha256 === 'string'
    && /^[a-f0-9]{64}$/i.test(record.sha256)
    && typeof record.cloudPending === 'boolean'
    && typeof record.drivePending === 'boolean'
    && (record.cloudShopId === null || (typeof record.cloudShopId === 'string' && record.cloudShopId.length > 0 && record.cloudShopId.length <= 128))
    && (record.driveShopId === null || (typeof record.driveShopId === 'string' && record.driveShopId.length > 0 && record.driveShopId.length <= 128));
}

export function createPendingExitBackup(input: {
  snapshotId: string;
  createdAt: string;
  fileName: string;
  fileSize: number;
  sha256: string;
  cloudPending?: boolean;
  drivePending?: boolean;
  cloudShopId?: string | null;
  driveShopId?: string | null;
}): PendingExitBackup {
  const record: PendingExitBackup = {
    version: 1,
    snapshotId: input.snapshotId,
    createdAt: input.createdAt,
    fileName: input.fileName,
    fileSize: input.fileSize,
    sha256: input.sha256,
    cloudPending: input.cloudPending ?? true,
    drivePending: input.drivePending ?? true,
    cloudShopId: input.cloudShopId ?? null,
    driveShopId: input.driveShopId ?? null,
  };
  if (!isPendingExitBackup(record)) {
    throw new Error('Offline exit backup receipt is invalid.');
  }
  return record;
}

/** Bind a previously unknown Cloud destination only after explicit Admin confirmation. */
export function bindPendingExitBackupCloudShop(
  pending: PendingExitBackup,
  cloudShopId: string,
): PendingExitBackup | null {
  const id = String(cloudShopId || '').trim();
  if (!pending.cloudPending || pending.cloudShopId !== null || !id || id.length > 128) return null;
  return { ...pending, cloudShopId: id };
}

export function markExitBackupDestinationComplete(
  pending: PendingExitBackup,
  destination: 'cloud' | 'drive',
): PendingExitBackup {
  return destination === 'cloud'
    ? { ...pending, cloudPending: false }
    : { ...pending, drivePending: false };
}

export function isExitBackupFullyReconciled(pending: PendingExitBackup): boolean {
  return !pending.cloudPending && !pending.drivePending;
}

/** A single-slot outbox must never overwrite unresolved or unreadable recovery work. */
export function canStartNewExitBackup(existing: unknown): boolean {
  return existing === null || (isPendingExitBackup(existing) && isExitBackupFullyReconciled(existing));
}
export function matchesPendingExitBackupDestinationShop(
  pending: PendingExitBackup,
  destination: 'cloud' | 'drive',
  current: { cloudShopId: string | null; driveShopId: string | null },
): boolean {
  if (destination === 'cloud') {
    return !pending.cloudPending || Boolean(
      pending.cloudShopId && current.cloudShopId && pending.cloudShopId === current.cloudShopId,
    );
  }
  return !pending.drivePending || Boolean(
    pending.driveShopId && current.driveShopId && pending.driveShopId === current.driveShopId,
  );
}

export function matchesPendingExitBackupShop(
  pending: PendingExitBackup,
  current: { cloudShopId: string | null; driveShopId: string | null },
): boolean {
  return matchesPendingExitBackupDestinationShop(pending, 'cloud', current)
    && matchesPendingExitBackupDestinationShop(pending, 'drive', current);
}

