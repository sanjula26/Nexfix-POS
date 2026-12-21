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
  saveVerifiedBackupFile?: (payload: { fileName: string; contentBase64: string }) => Promise<VerifiedDesktopFileResult>;
};

function toBase64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

/** Save through Electron's native dialog and require a verified read-back result. */
export async function saveVerifiedDesktopFile(fileName: string, content: string): Promise<VerifiedDesktopFileResult> {
  const bridge = (window as Window & { nexfixDesktop?: DesktopFileBridge }).nexfixDesktop;
  if (!bridge?.saveVerifiedBackupFile) {
    return { ok: false, error: 'Verified file saving is available only in the Nexfix desktop app.' };
  }
  try {
    const result = await bridge.saveVerifiedBackupFile({ fileName, contentBase64: toBase64(content) });
    if (!result?.ok || result.verified !== true) {
      return { ok: false, canceled: result?.canceled === true, error: result?.error || (result?.canceled ? 'Save cancelled.' : 'Backup file verification failed.') };
    }
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not save the verified file.' };
  }
}
