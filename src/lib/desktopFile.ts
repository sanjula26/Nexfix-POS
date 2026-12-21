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
