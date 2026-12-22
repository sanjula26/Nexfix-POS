export interface PendingExitBackup {
  version: 1;
  snapshotId: string;
  createdAt: string;
  fileName: string;
  fileSize: number;
  sha256: string;
  cloudPending: boolean;
  drivePending: boolean;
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
    && typeof record.drivePending === 'boolean';
}

export function createPendingExitBackup(input: {
  snapshotId: string;
  createdAt: string;
  fileName: string;
  fileSize: number;
  sha256: string;
  cloudPending?: boolean;
  drivePending?: boolean;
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
  };
  if (!isPendingExitBackup(record)) {
    throw new Error('Offline exit backup receipt is invalid.');
  }
  return record;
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
