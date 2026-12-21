import { sha256Hex } from './backupCrypto';

type VerifiedDesktopFileResult = {
  ok: boolean;
  canceled?: boolean;
  verified?: boolean;
  fileName?: string;
  size?: number;
  sha256?: string;
  error?: string;
};

type DesktopFileBridge = {
  saveVerifiedBackupFile?: (payload: {
    kind: 'backup' | 'recovery-key';
    fileName: string;
    content: string;
  }) => Promise<{
    ok?: boolean;
    canceled?: boolean;
    name?: string;
    size?: number;
    sha256?: string;
    error?: string;
  }>;
};

/** Save through Electron's native dialog and independently verify the host read-back result. */
export async function saveVerifiedDesktopFile(
  fileName: string,
  content: string,
  kind: 'backup' | 'recovery-key' = 'backup',
): Promise<VerifiedDesktopFileResult> {
  const bridge = (window as Window & { nexfixDesktop?: DesktopFileBridge }).nexfixDesktop;
  if (!bridge?.saveVerifiedBackupFile) {
    return { ok: false, error: 'Verified file saving is available only in the Nexfix desktop app.' };
  }
  try {
    const expectedSize = new TextEncoder().encode(content).byteLength;
    const expectedHash = await sha256Hex(content);
    const result = await bridge.saveVerifiedBackupFile({ kind, fileName, content });
    if (result?.canceled) return { ok: false, canceled: true, error: 'Save cancelled.' };
    if (!result?.ok || result.size !== expectedSize || result.sha256 !== expectedHash) {
      return { ok: false, error: result?.error || 'The saved file did not match the encrypted content. Do not use it.' };
    }
    return {
      ok: true,
      verified: true,
      fileName: result.name || fileName,
      size: result.size,
      sha256: result.sha256,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not save the verified file.' };
  }
}

export type SafeExitFolderInfo = {
  ok: boolean;
  folderPath: string | null;
  available: boolean;
  sameVolume: boolean | null;
  canceled?: boolean;
  error?: string;
};

type SafeExitFileResult = {
  ok?: boolean;
  verified?: boolean;
  name?: string;
  size?: number;
  sha256?: string;
  filePath?: string;
  folderPath?: string;
  locationKind?: 'selected-folder' | 'app-data-fallback';
  sameVolume?: boolean;
  warning?: string;
  error?: string;
};

type SafeExitDesktopBridge = DesktopFileBridge & {
  getSafeExitBackupFolder?: () => Promise<SafeExitFolderInfo>;
  chooseSafeExitBackupFolder?: () => Promise<SafeExitFolderInfo>;
  saveSafeExitBackupFile?: (payload: { fileName: string; content: string }) => Promise<SafeExitFileResult>;
};

function getSafeExitBridge(): SafeExitDesktopBridge | undefined {
  return typeof window === 'undefined'
    ? undefined
    : (window as Window & { nexfixDesktop?: SafeExitDesktopBridge }).nexfixDesktop;
}

export async function getSafeExitBackupFolder(): Promise<SafeExitFolderInfo> {
  const bridge = getSafeExitBridge();
  if (!bridge?.getSafeExitBackupFolder) {
    return { ok: false, folderPath: null, available: false, sameVolume: null, error: 'Local recovery folder settings are available only in the Nexfix desktop app.' };
  }
  try {
    return await bridge.getSafeExitBackupFolder();
  } catch (error) {
    return { ok: false, folderPath: null, available: false, sameVolume: null, error: error instanceof Error ? error.message : 'Could not read the recovery folder setting.' };
  }
}

export async function chooseSafeExitBackupFolder(): Promise<SafeExitFolderInfo> {
  const bridge = getSafeExitBridge();
  if (!bridge?.chooseSafeExitBackupFolder) {
    return { ok: false, folderPath: null, available: false, sameVolume: null, error: 'Folder selection is available only in the Nexfix desktop app.' };
  }
  try {
    return await bridge.chooseSafeExitBackupFolder();
  } catch (error) {
    return { ok: false, folderPath: null, available: false, sameVolume: null, error: error instanceof Error ? error.message : 'Could not choose a recovery folder.' };
  }
}

/** Save an encrypted Safe Exit snapshot to the main-process-selected folder and verify its exact bytes. */
export async function saveVerifiedSafeExitFile(fileName: string, content: string): Promise<SafeExitFileResult> {
  const bridge = getSafeExitBridge();
  if (!bridge?.saveSafeExitBackupFile) {
    return { ok: false, error: 'Local recovery saving is available only in the Nexfix desktop app.' };
  }
  try {
    const expectedSize = new TextEncoder().encode(content).byteLength;
    const expectedHash = await sha256Hex(content);
    const result = await bridge.saveSafeExitBackupFile({ fileName, content });
    if (!result?.ok || result.verified !== true || result.size !== expectedSize || result.sha256 !== expectedHash) {
      return { ok: false, error: result?.error || 'The local recovery file did not pass read-back verification.' };
    }
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Local recovery file could not be saved and verified.' };
  }
}
