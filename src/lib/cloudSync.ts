import type { InventoryUnit, POSState, Purchase } from './types';
import { idbGetMetaValue, idbListQueue, idbLoadState, idbPutMetaValue, type QueueOp } from './db';
import { type VerifiedDriveCloudRecoveryMarker } from './recoveredQueueRecovery';
import { hasLocalBusinessData, hasStoredLocalBusinessData } from './shopBindingSafety';
import { restoreCloudSession, supabase, supabaseConfigured } from './supabase';
import { getMachineIdentity } from './machine';
import { cacheBranchStock, cacheBranchStockProduct, cacheDefaultBranchId, cachePOSDeviceBranchId, clearCachedPOSDeviceBranchId } from './branchStock';
import { normalizeWhatsAppPhone } from './utils';
import { buildBranchStockAdjustmentRpcRequest } from './branchStockRpc';
import { buildNormalizedCatalogSyncFingerprint } from './cloudSyncFingerprint';
import { createSuccessfulSingleFlightCache } from './successfulSyncCache';
import { withCloudActivity } from './cloudActivity';
import { areCloudSnapshotStatesEquivalent, evaluateCloudShopBindingRecovery, evaluateVerifiedDriveSnapshotReuse } from './cloudShopBindingRecovery';

const normalizedCatalogSyncCache = createSuccessfulSingleFlightCache<{ ok: boolean; error?: string; customerIdMap?: Record<string, string> }>(8);

const DEVICE_KEY = 'nexfix_device_id';
const SHOP_KEY = 'nexfix_cloud_shop_id';
const REV_KEY = 'nexfix_cloud_revision';
const HYDRATED_PREFIX = 'nexfix_shop_hydrated_v1:';
const MAX_SHOP_ID_LENGTH = 100;
const MAX_DEVICE_ID_LENGTH = 200;
let fallbackDeviceId: string | null = null;

function storage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

function sanitizeCloudSnapshotState(state: POSState): POSState {
  return {
    ...state,
    users: [],
    sessions: [],
    settings: {
      ...state.settings,
      branchId: undefined, // branch assignment is device-local, never replicated through shop snapshots
      adminPinHash: '',
    },
  };
}

function deviceId(): string {
  const machineId = getMachineIdentity().id;
  if (machineId) return machineId;
  const s = storage();
  try {
    const existing = s?.getItem(DEVICE_KEY)?.trim();
    if (existing && existing.length <= MAX_DEVICE_ID_LENGTH) return existing;
    const id = crypto.randomUUID?.() || `device-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    s?.setItem(DEVICE_KEY, id);
    return id;
  } catch {
    if (!fallbackDeviceId) fallbackDeviceId = `device-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return fallbackDeviceId;
  }
}

export function getCloudShopId(): string {
  try {
    const id = (storage()?.getItem(SHOP_KEY) || import.meta.env?.VITE_SUPABASE_SHOP_ID || '').trim();
    return id.length <= MAX_SHOP_ID_LENGTH ? id : '';
  } catch { return ''; }
}

export function setCloudShopId(id: string): void {
  const normalized = id.trim();
  if (!normalized || normalized.length > MAX_SHOP_ID_LENGTH) return;
  const changed = getCloudShopId() !== normalized;
  try { storage()?.setItem(SHOP_KEY, normalized); } catch { /* ignore */ }
  if (changed && typeof window !== 'undefined') {
    window.dispatchEvent(new Event('nexfix:cloud-shop-changed'));
  }
}

/** Resolve an explicitly provisioned active shop membership for the authenticated user. */
export async function ensureCloudShop(shopName = 'Nexfix Shop'): Promise<{ ok: boolean; shopId?: string; userId?: string; role?: string; error?: string }> {
  void shopName;
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud authentication is not configured' };
  // Restore first, then read back the session. Retry once because Electron's
  // secure-storage IPC and Supabase token refresh can complete just after the
  // first getSession() call. Never concatenate the same auth error twice.
  let restored = await restoreCloudSession();
  let sessionResult = await supabase.auth.getSession();
  for (let attempt = 0; attempt < 1 && !sessionResult.error && !sessionResult.data.session && !restored.error; attempt += 1) {
    restored = await restoreCloudSession();
    sessionResult = await supabase.auth.getSession();
  }
  const { data: sessionData, error: sessionError } = sessionResult;
  if (sessionError) return { ok: false, error: sessionError.message };
  if (!sessionData.session || (sessionData.session.expires_at && sessionData.session.expires_at * 1000 <= Date.now())) {
    if (restored.error && !/Cloud sign-in required once in Settings\.?/i.test(restored.error)) {
      return { ok: false, error: restored.error };
    }
    return { ok: false, error: 'Cloud sign-in required once in Settings.' };
  }

  const cached = getCloudShopId();
  if (cached) {
    const { data, error: cachedMembershipError } = await supabase
      .from('shop_memberships')
      .select('shop_id,role')
      .eq('shop_id', cached)
      .eq('user_id', sessionData.session.user.id)
      .eq('active', true)
      .maybeSingle();
    if (cachedMembershipError) return { ok: false, error: cachedMembershipError.message };
    if (data?.shop_id) return { ok: true, shopId: data.shop_id, userId: sessionData.session.user.id, role: data.role };
    // Never silently bind an existing local POS dataset and pending offline
    // writes to another shop when the signed-in cloud account changes.
    return {
      ok: false,
      error: 'This PC is already bound to a different cloud shop. For safety, cloud sync is blocked; sign in with the original shop account. To use a different account, use a separate Windows profile or POS installation until an explicit rebind flow is available.',
    };
  }

  // A missing binding on a used PC may be restored only from the server-side
  // registration for this exact Windows device and signed-in account. The
  // recovery helper also requires an Admin membership, an empty offline queue,
  // and a byte-for-byte-equivalent sanitized Cloud snapshot. It never migrates
  // or uploads local-only records.
  const localState = await idbLoadState();
  if (!localState) {
    return { ok: false, error: 'Could not safely inspect local POS data. Cloud-shop binding was not changed; retry after local storage is available.' };
  }
  if (hasLocalBusinessData(localState) || hasStoredLocalBusinessData()) {
    const currentDeviceId = deviceId();
    if (!currentDeviceId) {
      return { ok: false, error: 'The Windows device identity is unavailable. Cloud shop recovery is blocked; local data was not changed.' };
    }
    const { data: deviceRegistrations, error: deviceError } = await supabase
      .from('pos_devices')
      .select('shop_id,user_id,device_id,revoked_at')
      .eq('device_id', currentDeviceId)
      .eq('user_id', sessionData.session.user.id)
      .is('revoked_at', null)
      .limit(2);
    if (deviceError) {
      return { ok: false, error: `Could not verify this Windows PC’s original Cloud registration: ${deviceError.message}` };
    }

    const registeredShopId = deviceRegistrations?.length === 1
      ? String(deviceRegistrations[0].shop_id || '').trim()
      : '';
    let membership: unknown = null;
    let cloudState: unknown = null;
    let cloudRevision: unknown = null;
    if (registeredShopId) {
      const [membershipResult, snapshotResult] = await Promise.all([
        supabase.from('shop_memberships')
          .select('shop_id,user_id,role,active')
          .eq('shop_id', registeredShopId)
          .eq('user_id', sessionData.session.user.id)
          .eq('active', true)
          .maybeSingle(),
        supabase.from('pos_state_snapshots')
          .select('state,revision')
          .eq('shop_id', registeredShopId)
          .maybeSingle(),
      ]);
      if (membershipResult.error) {
        return { ok: false, error: `Could not verify the registered Cloud shop membership: ${membershipResult.error.message}` };
      }
      if (snapshotResult.error) {
        return { ok: false, error: `Could not verify the registered Cloud shop snapshot: ${snapshotResult.error.message}` };
      }
      membership = membershipResult.data;
      cloudState = snapshotResult.data?.state;
      cloudRevision = snapshotResult.data?.revision;
    }

    let pendingOperations;
    try {
      pendingOperations = await idbListQueue();
    } catch {
      return { ok: false, error: 'Could not inspect pending offline operations. Cloud shop recovery is blocked; local data was not changed.' };
    }
    const decision = evaluateCloudShopBindingRecovery({
      currentUserId: sessionData.session.user.id,
      currentDeviceId,
      deviceRegistrations: deviceRegistrations || [],
      membership,
      pendingOperationCount: pendingOperations.length,
      localState,
      cloudState,
      cloudRevision,
    });
    if (!decision.ok) return decision;

    // Re-read the full proof immediately before persisting the binding. This
    // narrows the race window if another local write, another POS sync, a role
    // change, or device revocation occurs during the initial verification.
    let latestLocalState: POSState | null;
    let latestQueue: QueueOp[];
    try {
      [latestLocalState, latestQueue] = await Promise.all([idbLoadState(), idbListQueue()]);
    } catch {
      return { ok: false, error: 'The final local recovery check could not be completed. The Cloud shop binding was not changed.' };
    }
    if (!latestLocalState) {
      return { ok: false, error: 'The latest local POS data could not be re-read. The Cloud shop binding was not changed.' };
    }
    if (latestQueue.length !== 0) {
      return { ok: false, error: 'A pending offline operation appeared during recovery. Cloud sync remains blocked until it is reviewed.' };
    }

    const [latestDevices, latestMembership, latestSnapshot] = await Promise.all([
      supabase.from('pos_devices')
        .select('shop_id,user_id,device_id,revoked_at')
        .eq('device_id', currentDeviceId)
        .eq('user_id', sessionData.session.user.id)
        .is('revoked_at', null)
        .limit(2),
      supabase.from('shop_memberships')
        .select('shop_id,user_id,role,active')
        .eq('shop_id', decision.shopId)
        .eq('user_id', sessionData.session.user.id)
        .eq('active', true)
        .maybeSingle(),
      supabase.from('pos_state_snapshots')
        .select('state,revision')
        .eq('shop_id', decision.shopId)
        .maybeSingle(),
    ]);
    if (latestDevices.error || latestMembership.error || latestSnapshot.error) {
      return {
        ok: false,
        error: 'The final Cloud device, membership, or snapshot verification failed. The Cloud shop binding was not changed.',
      };
    }
    const finalDecision = evaluateCloudShopBindingRecovery({
      currentUserId: sessionData.session.user.id,
      currentDeviceId,
      deviceRegistrations: latestDevices.data || [],
      membership: latestMembership.data,
      pendingOperationCount: latestQueue.length,
      localState: latestLocalState,
      cloudState: latestSnapshot.data?.state,
      cloudRevision: latestSnapshot.data?.revision,
    });
    if (!finalDecision.ok) return finalDecision;
    if (finalDecision.shopId !== decision.shopId) {
      return { ok: false, error: 'The registered Cloud shop changed during recovery. Refresh Settings and verify again.' };
    }
    if (getCloudShopId()) {
      return { ok: false, error: 'The Cloud shop binding changed during recovery. Refresh the POS before continuing.' };
    }

    // Prepare the revision and hydration marker before publishing the binding.
    // This prevents ShopSwitcher from downloading/replacing the already-matching
    // local state immediately after the recovery event fires.
    const local = storage();
    if (!local) {
      return { ok: false, error: 'Local browser storage is unavailable. The Cloud shop binding was not changed.' };
    }
    const hydratedKey = `${HYDRATED_PREFIX}${decision.shopId}`;
    const previousRevision = local.getItem(REV_KEY);
    const previousHydrated = local.getItem(hydratedKey);
    try {
      local.setItem(REV_KEY, String(finalDecision.revision));
      local.setItem(hydratedKey, '1');
      setCloudShopId(decision.shopId);
      if (getCloudShopId() !== decision.shopId) throw new Error('The Cloud shop binding could not be saved on this PC.');
    } catch (error) {
      try {
        if (previousRevision === null) local.removeItem(REV_KEY);
        else local.setItem(REV_KEY, previousRevision);
        if (previousHydrated === null) local.removeItem(hydratedKey);
        else local.setItem(hydratedKey, previousHydrated);
      } catch { /* fail closed; the binding was not confirmed */ }
      return { ok: false, error: error instanceof Error ? error.message : 'Cloud shop binding recovery could not be saved.' };
    }
    return { ok: true, shopId: decision.shopId, userId: sessionData.session.user.id, role: latestMembership.data?.role };
  }

  const { data: membership, error: membershipError } = await supabase
    .from('shop_memberships')
    .select('shop_id,role')
    .eq('user_id', sessionData.session.user.id)
    .eq('active', true)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (membershipError) return { ok: false, error: membershipError.message };
  if (membership?.shop_id) {
    setCloudShopId(membership.shop_id);
    return { ok: true, shopId: membership.shop_id, userId: sessionData.session.user.id, role: membership.role };
  }

  // Security boundary: shop membership is the cloud authorization source of truth.
  // Do not auto-bootstrap a shop from a background sync/login path. Any
  // authenticated user without an existing membership must be explicitly
  // provisioned by an owner/admin; otherwise a local cashier could become the
  // first cloud shop administrator simply by signing in.
  return { ok: false, error: 'Cloud shop membership is not provisioned for this user' };
}


/**
 * Keep the Cloud shop directory aligned with the POS shop settings.
 * Only an active Cloud admin/manager may update the shops row (matching the
 * database's shop-admin RLS policy). This is a small metadata write, not a
 * full POS snapshot, so it does not upload transaction history or images.
 */
export async function getCloudDriveBackupShopId(expectedCloudShopId: string): Promise<{ ok: boolean; shopId?: string; error?: string }> {
  if (!supabaseConfigured || !supabase || !expectedCloudShopId) {
    return { ok: false, error: 'Authenticated Cloud shop mapping is unavailable.' };
  }
  // Callers must verify the active Cloud membership before using this
  // mapping. RLS independently limits the read to a member of this shop.
  const { data, error } = await supabase.from('shops').select('settings').eq('id', expectedCloudShopId).maybeSingle();
  if (error) return { ok: false, error: `Could not verify Cloud-to-Drive shop mapping: ${error.message}` };
  if (!data) return { ok: false, error: 'Cloud shop mapping row was not visible to the active shop member.' };
  const root = data.settings && typeof data.settings === 'object' && !Array.isArray(data.settings)
    ? data.settings as Record<string, unknown>
    : {};
  const nexfix = root.nexfix_pos && typeof root.nexfix_pos === 'object' && !Array.isArray(root.nexfix_pos)
    ? root.nexfix_pos as Record<string, unknown>
    : {};
  const value = String(nexfix.drive_backup_shop_id || '').trim();
  if (!value) return { ok: true };
  if (!/^[A-Za-z0-9._:-]{1,100}$/.test(value)) {
    return { ok: false, error: 'Cloud contains an invalid Drive Shop Backup ID mapping. Restore is blocked.' };
  }
  return { ok: true, shopId: value };
}

/**
 * Link an unmapped Drive backup partition only after the authenticated Admin
 * has confirmed recovery and the Drive backup shop name exactly matches the
 * existing Cloud shop name. A compare-and-set on shops.settings prevents
 * overwriting concurrent metadata changes or an existing mapping.
 */
async function ensureCloudDriveBackupShopMapping(
  cloudShopId: string,
  driveShopId: string,
  backupState: unknown,
): Promise<{ ok: boolean; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud shop mapping is unavailable.' };
  const currentMapping = await getCloudDriveBackupShopId(cloudShopId);
  if (!currentMapping.ok) return { ok: false, error: currentMapping.error || 'Cloud-to-Drive mapping could not be checked.' };
  const mappedId = String(currentMapping.shopId || '').trim();
  if (mappedId) {
    return mappedId === driveShopId
      ? { ok: true }
      : { ok: false, error: 'This Cloud shop is already mapped to a different Google Drive backup. No mapping was changed.' };
  }
  if (driveShopId === cloudShopId) return { ok: true };

  const backupRecord = backupState && typeof backupState === 'object' && !Array.isArray(backupState)
    ? backupState as Record<string, unknown>
    : {};
  const backupSettings = backupRecord.settings && typeof backupRecord.settings === 'object' && !Array.isArray(backupRecord.settings)
    ? backupRecord.settings as Record<string, unknown>
    : {};
  const normalizeName = (value: unknown) => String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
  const backupShopName = normalizeName(backupSettings.shopName);
  if (!backupShopName) return { ok: false, error: 'The encrypted Drive backup does not contain a shop name, so its Cloud identity cannot be confirmed.' };

  const { data: currentShop, error: currentShopError } = await supabase
    .from('shops')
    .select('id,name,settings')
    .eq('id', cloudShopId)
    .maybeSingle();
  if (currentShopError || !currentShop) {
    return { ok: false, error: currentShopError?.message || 'The Cloud shop profile could not be read for identity verification.' };
  }
  if (normalizeName(currentShop.name) !== backupShopName) {
    return { ok: false, error: 'The Cloud shop name does not exactly match the verified Drive backup shop name. No mapping or snapshot was created; support review is required.' };
  }

  const existingSettings = currentShop.settings && typeof currentShop.settings === 'object' && !Array.isArray(currentShop.settings)
    ? currentShop.settings as Record<string, unknown>
    : {};
  const existingNexfix = existingSettings.nexfix_pos && typeof existingSettings.nexfix_pos === 'object' && !Array.isArray(existingSettings.nexfix_pos)
    ? existingSettings.nexfix_pos as Record<string, unknown>
    : {};
  const existingMappedId = String(existingNexfix.drive_backup_shop_id || '').trim();
  if (existingMappedId) {
    return existingMappedId === driveShopId
      ? { ok: true }
      : { ok: false, error: 'A different Drive backup mapping appeared during recovery. No mapping was overwritten.' };
  }
  const mergedSettings = {
    ...existingSettings,
    nexfix_pos: { ...existingNexfix, drive_backup_shop_id: driveShopId, metadata_version: 1 },
  };

  const updateQuery = supabase.from('shops').update({ settings: mergedSettings }).eq('id', cloudShopId);
  const { data: saved, error: saveError } = currentShop.settings === null
    ? await updateQuery.is('settings', null).select('id,settings').maybeSingle()
    : await updateQuery.eq('settings', currentShop.settings).select('id,settings').maybeSingle();
  if (saveError) return { ok: false, error: `Could not save the verified Drive shop mapping: ${saveError.message}` };
  if (!saved) {
    const afterRace = await getCloudDriveBackupShopId(cloudShopId);
    if (afterRace.ok && afterRace.shopId === driveShopId) return { ok: true };
    return { ok: false, error: 'Cloud shop settings changed during recovery. No mapping was overwritten; retry after reviewing the shop.' };
  }

  const savedSettings = saved.settings && typeof saved.settings === 'object' && !Array.isArray(saved.settings)
    ? saved.settings as Record<string, unknown>
    : {};
  const savedNexfix = savedSettings.nexfix_pos && typeof savedSettings.nexfix_pos === 'object' && !Array.isArray(savedSettings.nexfix_pos)
    ? savedSettings.nexfix_pos as Record<string, unknown>
    : {};
  if (saved.id !== cloudShopId || String(savedNexfix.drive_backup_shop_id || '').trim() !== driveShopId) {
    return { ok: false, error: 'The Drive shop mapping write did not pass read-back verification.' };
  }
  return { ok: true };
}

export interface CloudDriveSnapshotRecoveryResult {
  ok: boolean;
  shopId?: string;
  revision?: number;
  pendingOperations?: number;
  error?: string;
}

/**
 * Seed a missing Cloud snapshot only from the exact Drive shop partition that
 * is already mapped to one active Admin Cloud membership. The local state must
 * match the decrypted Drive backup; an existing snapshot is never overwritten.
 */
export async function seedCloudSnapshotFromVerifiedDriveBackup(
  driveShopIdInput: string,
  driveBackupStateInput: unknown,
): Promise<CloudDriveSnapshotRecoveryResult> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud authentication is not configured.' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'Connect to the internet before recovering the Cloud snapshot.' };

  const driveShopId = String(driveShopIdInput || '').trim();
  if (!/^[A-Za-z0-9._:-]{1,100}$/.test(driveShopId)) {
    return { ok: false, error: 'The verified Google Drive Shop Backup ID is invalid.' };
  }

  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError || !sessionData.session) return { ok: false, error: sessionError?.message || 'Sign in to the original Cloud account first.' };
  const userId = sessionData.session.user.id;

  const { data: memberships, error: membershipError } = await supabase
    .from('shop_memberships')
    .select('shop_id,role')
    .eq('user_id', userId)
    .eq('active', true)
    .limit(2);
  if (membershipError) return { ok: false, error: `Could not verify Cloud shop membership: ${membershipError.message}` };
  if (!memberships || memberships.length !== 1 || memberships[0].role !== 'admin' || typeof memberships[0].shop_id !== 'string') {
    return { ok: false, error: 'Cloud snapshot recovery requires exactly one active Admin shop membership for this account.' };
  }
  const shopId = memberships[0].shop_id.trim();
  if (!shopId) return { ok: false, error: 'The active Cloud shop ID is invalid.' };

  const existingBinding = getCloudShopId();
  if (existingBinding && existingBinding !== shopId) {
    return { ok: false, error: 'This PC is already bound to a different Cloud shop. No snapshot was changed.' };
  }

  const mapping = await getCloudDriveBackupShopId(shopId);
  if (!mapping.ok) return { ok: false, error: mapping.error || 'Cloud-to-Drive shop mapping could not be verified.' };
  const mappedDriveShopId = String(mapping.shopId || '').trim();
  if (mappedDriveShopId && mappedDriveShopId !== driveShopId) {
    return { ok: false, error: 'The Google Drive backup ID does not match this Cloud shop’s saved mapping. No snapshot was created.' };
  }

  const currentDeviceId = deviceId();
  if (!currentDeviceId) return { ok: false, error: 'The Windows device identity is unavailable.' };
  const { data: devices, error: deviceError } = await supabase
    .from('pos_devices')
    .select('shop_id,user_id,device_id,revoked_at')
    .eq('device_id', currentDeviceId)
    .eq('user_id', userId)
    .is('revoked_at', null)
    .limit(2);
  if (deviceError) return { ok: false, error: `Could not verify this Windows PC registration: ${deviceError.message}` };
  if (!devices || devices.length !== 1 || devices[0].shop_id !== shopId
    || devices[0].user_id !== userId || devices[0].device_id !== currentDeviceId || devices[0].revoked_at !== null) {
    return { ok: false, error: 'This Windows PC does not have one active registration for the verified Cloud shop and account.' };
  }

  const backupRecord = driveBackupStateInput && typeof driveBackupStateInput === 'object' && !Array.isArray(driveBackupStateInput)
    ? driveBackupStateInput as Record<string, unknown>
    : {};
  const backupState = backupRecord.__nexfixCloudSafe === true ? backupRecord.state : driveBackupStateInput;
  const localState = await idbLoadState();
  if (!localState || !areCloudSnapshotStatesEquivalent(localState, backupState)) {
    return { ok: false, error: 'This PC’s local POS data does not match the latest verified Google Drive backup. Restore that backup first; no Cloud snapshot was created.' };
  }

  // Re-check all identity and snapshot evidence immediately before either
  // reusing an exact prior write or attempting the expected-revision-zero RPC.
  const [latestLocal, latestMemberships, latestDevices, latestSnapshot] = await Promise.all([
    idbLoadState(),
    supabase.from('shop_memberships').select('shop_id,role,active').eq('user_id', userId).eq('active', true).limit(2),
    supabase.from('pos_devices').select('shop_id,user_id,device_id,revoked_at').eq('device_id', currentDeviceId).eq('user_id', userId).is('revoked_at', null).limit(2),
    supabase.from('pos_state_snapshots').select('state,revision').eq('shop_id', shopId).maybeSingle(),
  ]);
  if (latestMemberships.error || latestDevices.error || latestSnapshot.error) {
    return { ok: false, error: 'The final Cloud membership, device, or snapshot check failed. No snapshot was created.' };
  }
  if (!latestMemberships.data || latestMemberships.data.length !== 1
    || latestMemberships.data[0].role !== 'admin' || latestMemberships.data[0].shop_id !== shopId) {
    return { ok: false, error: 'The Cloud Admin membership changed or became ambiguous during recovery. No snapshot was created.' };
  }
  if (!latestDevices.data || latestDevices.data.length !== 1 || latestDevices.data[0].shop_id !== shopId
    || latestDevices.data[0].user_id !== userId || latestDevices.data[0].device_id !== currentDeviceId || latestDevices.data[0].revoked_at !== null) {
    return { ok: false, error: 'The Windows PC registration changed during recovery. No snapshot was created.' };
  }
  if (!latestLocal || !areCloudSnapshotStatesEquivalent(latestLocal, backupState)) {
    return { ok: false, error: 'Local POS data changed during recovery. No Cloud snapshot was created.' };
  }

  const verifyDriveMapping = async (): Promise<{ ok: boolean; error?: string }> => {
    const mappingResult = await ensureCloudDriveBackupShopMapping(shopId, driveShopId, backupState);
    if (!mappingResult.ok) return { ok: false, error: mappingResult.error || 'The Cloud-to-Drive shop mapping could not be verified.' };
    const verifiedMapping = await getCloudDriveBackupShopId(shopId);
    const verifiedMappedDriveShopId = String(verifiedMapping.shopId || '').trim();
    if (!verifiedMapping.ok || (verifiedMappedDriveShopId ? verifiedMappedDriveShopId !== driveShopId : driveShopId !== shopId)) {
      return { ok: false, error: 'The Cloud-to-Drive shop mapping did not pass final verification. No snapshot was created.' };
    }
    return { ok: true };
  };

  const local = storage();
  if (!local) return { ok: false, error: 'Local browser storage is unavailable. No Cloud snapshot was created.' };
  const previousShopId = local.getItem(SHOP_KEY);
  if (previousShopId && previousShopId.trim() !== shopId) {
    return { ok: false, error: 'This PC is already bound to a different Cloud shop. No snapshot was created.' };
  }
  // Verify local storage can persist the small binding markers before making
  // the server write, but do not publish the binding until the snapshot exists.
  const storageProbeKey = `nexfix_cloud_recovery_probe_${shopId}`;
  try {
    local.setItem(storageProbeKey, '1');
    local.removeItem(storageProbeKey);
  } catch {
    return { ok: false, error: 'Local browser storage cannot save the Cloud recovery markers. No snapshot was created.' };
  }

  const pendingOperations = await idbListQueue();
  const persistVerifiedBinding = (revision: number): boolean => {
    try {
      setRevision(revision);
      local.setItem(`${HYDRATED_PREFIX}${shopId}`, '1');
      setCloudShopId(shopId);
      return getRevision() === revision
        && local.getItem(`${HYDRATED_PREFIX}${shopId}`) === '1'
        && getCloudShopId() === shopId;
    } catch {
      return false;
    }
  };
  const persistVerifiedRecoveryMarker = async (revision: number): Promise<boolean> => {
    const marker: VerifiedDriveCloudRecoveryMarker = {
      version: 1,
      shopId,
      driveShopId,
      revision,
      verifiedAt: new Date().toISOString(),
    };
    if (!(await idbPutMetaValue('verified_drive_cloud_recovery', marker, 'strict'))) return false;
    const saved = await idbGetMetaValue<unknown>('verified_drive_cloud_recovery');
    return !!saved && typeof saved === 'object' && !Array.isArray(saved)
      && (saved as VerifiedDriveCloudRecoveryMarker).version === 1
      && (saved as VerifiedDriveCloudRecoveryMarker).shopId === shopId
      && (saved as VerifiedDriveCloudRecoveryMarker).driveShopId === driveShopId
      && (saved as VerifiedDriveCloudRecoveryMarker).revision === revision
      && typeof (saved as VerifiedDriveCloudRecoveryMarker).verifiedAt === 'string';
  };

  if (latestSnapshot.data) {
    const reusable = evaluateVerifiedDriveSnapshotReuse({
      cloudRevision: latestSnapshot.data.revision,
      cloudState: latestSnapshot.data.state,
      driveState: backupState,
      localState: latestLocal,
    });
    if (!reusable.ok) return { ok: false, error: reusable.error };
    const mappingVerification = await verifyDriveMapping();
    if (!mappingVerification.ok) return { ok: false, error: mappingVerification.error || 'The Cloud-to-Drive shop mapping could not be verified.' };
    if (!persistVerifiedBinding(reusable.revision)) {
      return { ok: false, error: 'The Cloud snapshot already matches the verified Drive backup, but this PC could not save its local shop binding. Keep the queue paused and retry recovery; the Cloud snapshot was not changed.' };
    }
    if (!(await persistVerifiedRecoveryMarker(reusable.revision))) {
      return { ok: false, error: 'The Cloud snapshot and shop binding are verified, but the local Drive-recovery approval marker could not be saved. Keep the queue paused and retry recovery.' };
    }
    return { ok: true, shopId, revision: reusable.revision, pendingOperations: pendingOperations.length };
  }

  const snapshotResult = await syncStateSnapshot(latestLocal, { shopId, expectedRevision: 0 });
  if (snapshotResult.status !== 'synced') {
    // The server may have committed the first snapshot even if the client lost
    // its response, or another recovery process may have won the revision-zero
    // race. Re-read and reuse only if it is exactly the verified Drive state.
    const committed = await supabase.from('pos_state_snapshots')
      .select('state,revision')
      .eq('shop_id', shopId)
      .maybeSingle();
    if (!committed.error && committed.data) {
      const reusable = evaluateVerifiedDriveSnapshotReuse({
        cloudRevision: committed.data.revision,
        cloudState: committed.data.state,
        driveState: backupState,
        localState: latestLocal,
      });
      if (reusable.ok) {
        const mappingVerification = await verifyDriveMapping();
        if (!mappingVerification.ok) return { ok: false, error: mappingVerification.error || 'The Cloud-to-Drive shop mapping could not be verified.' };
        if (!persistVerifiedBinding(reusable.revision)) {
          return { ok: false, error: 'The verified Drive snapshot exists in Cloud, but this PC could not save its local shop binding. Keep the queue paused and retry recovery; no Cloud snapshot was overwritten.' };
        }
        if (!(await persistVerifiedRecoveryMarker(reusable.revision))) {
          return { ok: false, error: 'The verified Cloud snapshot and shop binding exist, but the local Drive-recovery approval marker could not be saved. Keep the queue paused and retry recovery.' };
        }
        return { ok: true, shopId, revision: reusable.revision, pendingOperations: pendingOperations.length };
      }
    }
    return {
      ok: false,
      error: snapshotResult.status === 'conflict'
        ? 'A different Cloud snapshot won the recovery race. It was not overwritten; compare the Cloud and Drive versions before continuing.'
        : snapshotResult.status === 'error'
          ? snapshotResult.message
          : 'The initial Cloud snapshot could not be created.',
    };
  }

  const mappingVerification = await verifyDriveMapping();
  if (!mappingVerification.ok) return { ok: false, error: mappingVerification.error || 'The Cloud snapshot was created, but its Drive mapping could not be verified. Keep the queue paused and retry recovery.' };

  if (!persistVerifiedBinding(snapshotResult.revision)) {
    return { ok: false, error: 'The Cloud snapshot was created, but this PC could not save its local shop binding. Keep the queue paused and retry recovery; the snapshot can be safely verified on the next attempt.' };
  }
  if (!(await persistVerifiedRecoveryMarker(snapshotResult.revision))) {
    return { ok: false, error: 'The Cloud snapshot and shop binding are verified, but the local Drive-recovery approval marker could not be saved. Keep the queue paused and retry recovery.' };
  }

  return { ok: true, shopId, revision: snapshotResult.revision, pendingOperations: pendingOperations.length };
}

/**
 * Keep the Cloud shop directory aligned with POS shop settings and persist
 * the stable Drive Shop Backup ID in the existing shops.settings JSON. That
 * reverse mapping lets a replacement PC resolve an older Drive identity
 * without changing/merging the shop's historical backup partition.
 */
export async function syncCloudShopMetadata(
  state: POSState,
  driveBackupShopId = '',
): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  return withCloudActivity('Shop metadata', async () => {
  if (!supabaseConfigured || !supabase) return { ok: true, skipped: true };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'Cloud shop metadata is waiting for an online connection.' };

  const resolved = await ensureCloudShop(state.settings.shopName || 'Nexfix Shop');
  if (!resolved.ok || !resolved.shopId || !resolved.userId) {
    return { ok: false, error: resolved.error || 'Cloud shop identity could not be verified.' };
  }

  const { data: membership, error: membershipError } = await supabase
    .from('shop_memberships')
    .select('role')
    .eq('shop_id', resolved.shopId)
    .eq('user_id', resolved.userId)
    .eq('active', true)
    .maybeSingle();
  if (membershipError) return { ok: false, error: `Cloud shop role check failed: ${membershipError.message}` };
  if (!membership || (membership.role !== 'admin' && membership.role !== 'manager')) {
    return { ok: false, error: 'Only an active Cloud shop Admin or Manager can update shop details.' };
  }

  const { data: currentShop, error: currentShopError } = await supabase
    .from('shops')
    .select('settings')
    .eq('id', resolved.shopId)
    .maybeSingle();
  if (currentShopError || !currentShop) {
    return { ok: false, error: currentShopError?.message || 'Cloud shop settings could not be read before update.' };
  }
  const existingSettings = currentShop.settings && typeof currentShop.settings === 'object' && !Array.isArray(currentShop.settings)
    ? currentShop.settings as Record<string, unknown>
    : {};
  const existingNexfix = existingSettings.nexfix_pos && typeof existingSettings.nexfix_pos === 'object' && !Array.isArray(existingSettings.nexfix_pos)
    ? existingSettings.nexfix_pos as Record<string, unknown>
    : {};
  const cleanDriveShopId = String(driveBackupShopId || '').trim();
  if (cleanDriveShopId && !/^[A-Za-z0-9._:-]{1,100}$/.test(cleanDriveShopId)) {
    return { ok: false, error: 'Drive Shop Backup ID is invalid; Cloud shop metadata was not changed.' };
  }
  const currentMappedDriveShopId = String(existingNexfix.drive_backup_shop_id || '').trim();
  const shouldUpdateDriveMapping = Boolean(cleanDriveShopId && cleanDriveShopId !== currentMappedDriveShopId);
  const mergedShopSettings = shouldUpdateDriveMapping
    ? { ...existingSettings, nexfix_pos: { ...existingNexfix, drive_backup_shop_id: cleanDriveShopId, metadata_version: 1 } }
    : undefined;

  const settings = state.settings;
  const taxRate = Number(settings.taxDefault ?? 0);
  const lowStock = Number(settings.lowStockDefault ?? 5);
  const exchangeDays = Number(settings.exchangeDays ?? 3);
  const warrantyDays = Number(settings.repairWarrantyDays ?? 30);
  const pointsPerRs = Number(settings.loyaltyPointsPerRs ?? 0.001);
  const pointValue = Number(settings.loyaltyPointValue ?? 20);
  if (![taxRate, lowStock, exchangeDays, warrantyDays, pointsPerRs, pointValue].every(Number.isFinite)
      || taxRate < 0 || taxRate > 100 || lowStock < 0 || exchangeDays < 0 || warrantyDays < 0
      || pointsPerRs < 0 || pointValue < 0) {
    return { ok: false, error: 'Shop settings contain invalid numeric values; Cloud shop details were not changed.' };
  }

  const updates = {
    name: String(settings.shopName || 'Nexfix Shop').trim().slice(0, 120) || 'Nexfix Shop',
    tagline: String(settings.tagline || '').trim().slice(0, 200) || null,
    address: String(settings.address || '').trim().slice(0, 300) || null,
    phone: String(settings.phone || '').trim().slice(0, 80) || null,
    email: String(settings.email || '').trim().slice(0, 160) || null,
    receipt_footer: String(settings.receiptFooter || '').trim().slice(0, 500) || null,
    tax_rate: taxRate,
    low_stock_default: Math.round(lowStock),
    exchange_days: Math.round(exchangeDays),
    repair_warranty_days: Math.round(warrantyDays),
    loyalty_earn_div: pointsPerRs > 0 ? Math.max(1, Math.round(1 / pointsPerRs)) : 0,
    loyalty_point_value: pointValue,
    business_timezone: String(settings.businessTimezone || 'Asia/Colombo').trim().slice(0, 80) || 'Asia/Colombo',
    ...(mergedShopSettings ? { settings: mergedShopSettings } : {}),
  };

  const { data: saved, error: saveError } = await supabase
    .from('shops')
    .update(updates)
    .eq('id', resolved.shopId)
    .select('id,name,tagline,address,phone,email,receipt_footer,tax_rate,low_stock_default,exchange_days,repair_warranty_days,loyalty_earn_div,loyalty_point_value,business_timezone,settings')
    .maybeSingle();
  if (saveError) return { ok: false, error: `Cloud shop details update failed: ${saveError.message}` };
  if (!saved || saved.id !== resolved.shopId) {
    return { ok: false, error: 'Cloud shop details were not confirmed by the database. Check the shop Admin membership and RLS policy.' };
  }
  const savedSettings = saved.settings && typeof saved.settings === 'object' && !Array.isArray(saved.settings)
    ? saved.settings as Record<string, unknown>
    : {};
  const savedNexfix = savedSettings.nexfix_pos && typeof savedSettings.nexfix_pos === 'object' && !Array.isArray(savedSettings.nexfix_pos)
    ? savedSettings.nexfix_pos as Record<string, unknown>
    : {};
  if (saved.name !== updates.name || Number(saved.tax_rate) !== updates.tax_rate
      || Number(saved.low_stock_default) !== updates.low_stock_default
      || Number(saved.exchange_days) !== updates.exchange_days
      || String(saved.business_timezone || '') !== updates.business_timezone
      || (cleanDriveShopId && String(savedNexfix.drive_backup_shop_id || '') !== cleanDriveShopId)) {
    return { ok: false, error: 'Cloud shop details were written but read-back verification did not match.' };
  }
  return { ok: true };
  }, result => result.ok);
}

export async function adjustBranchStockAtomic(input: {
  shopId: string; branchId?: string; deviceId: string; productId: string; delta: number; note: string; adjustmentId: string; expectedBranchQty?: number; refreshCache?: boolean;
}): Promise<{ ok: boolean; alreadyCommitted?: boolean; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok: false, error: sessionError.message };
  if (!sessionData.session) return { ok: false, error: 'Cloud session is not available' };
  const branch = await resolveCloudBranchId(input.shopId, input.branchId);
  if (!branch.ok || !branch.branchId) return { ok: false, error: branch.error || 'Branch is required' };
  const { rpcName, rpcArgs } = buildBranchStockAdjustmentRpcRequest(input, branch.branchId);
  const { data, error } = await supabase.rpc(rpcName, rpcArgs);
  if (error) return { ok: false, error: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.ok) return { ok: false, error: row?.error || 'Branch stock adjustment was not committed' };
  // Callers that maintain a local branch cache own its refresh. Offline queue
  // replay keeps the default best-effort refresh because it has no other cache
  // refresh step after this RPC.
  if (input.refreshCache !== false) void refreshCloudBranchStock(input.shopId, branch.branchId).catch(() => {});
  return { ok: true, alreadyCommitted: row.already_committed === true };
}

// Atomically create tracked units or fill GRN-created placeholder identifiers.
// The database RPC also reconciles branch and shop stock, and is idempotent by unit ID.
export async function addInventoryUnitsAtomic(input: {
  shopId: string; branchId?: string; deviceId: string; units: InventoryUnit[];
}): Promise<{ ok: boolean; inserted?: number; updated?: number; productStocks?: Record<string, number>; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  if (!input.units.length || input.units.length > 500) return { ok: false, error: 'Provide between 1 and 500 units' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok: false, error: sessionError.message };
  if (!sessionData.session) return { ok: false, error: 'Cloud session is not available' };
  const branch = await resolveCloudBranchId(input.shopId, input.branchId);
  if (!branch.ok || !branch.branchId) return { ok: false, error: branch.error || 'Branch is required' };
  const unitRows = input.units.map(unit => ({
    id: unit.id,
    product_id: unit.productId,
    imei: unit.imei || null,
    serial: unit.serial || null,
    expiry_date: unit.expiryDate || null,
    status: unit.status,
    cost: unit.cost ?? null,
    purchase_id: unit.purchaseId || null,
    sale_id: unit.saleId || null,
    sale_bill_no: unit.saleBillNo || null,
    note: unit.note || null,
    created_at: unit.createdAt || new Date().toISOString(),
    sold_at: unit.soldAt || null,
    warranty_expires_at: unit.warrantyExpiresAt || null,
  }));
  const { data, error } = await supabase.rpc('add_inventory_units_atomic', {
    p_shop_id: input.shopId, p_branch_id: branch.branchId, p_device_id: input.deviceId, p_units: unitRows,
  });
  if (error) return { ok: false, error: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.ok) return { ok: false, error: row?.error || 'Tracked units were not committed' };
  const productIds = [...new Set(input.units.map(unit => unit.productId))];
  const { data: products } = await supabase.from('products').select('id,stock').eq('shop_id', input.shopId).in('id', productIds);
  const productStocks: Record<string, number> = {};
  for (const product of products || []) productStocks[product.id] = Number(product.stock) || 0;
  try { await refreshCloudBranchStock(input.shopId, branch.branchId); } catch { /* refresh can retry on the next settings open */ }
  return { ok: true, inserted: Number(row.inserted) || 0, updated: Number(row.updated) || 0, productStocks };
}

/** Refresh the selected branch's local offline stock cache after a cloud transaction. */
/** Read one product's authoritative branch quantity without relying on the full branch cache. */
export async function getCloudBranchStockQuantity(
  shopId: string,
  branchId: string,
  productId: string,
): Promise<{ ok: true; qty: number } | { ok: false; error: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  if (!shopId || !branchId || !productId || branchId === 'local-main') {
    return { ok: false, error: 'A valid cloud shop, branch, and product are required' };
  }
  // App startup restores the persisted Cloud session asynchronously. Resolve
  // the authenticated shop membership here too, before the RLS-protected read,
  // so an early Inventory edit cannot mistake an RLS-hidden row for missing stock.
  const shop = await ensureCloudShop();
  if (!shop.ok || !shop.shopId) {
    return { ok: false, error: shop.error || 'Cloud sign-in is required once in Settings before editing branch stock.' };
  }
  if (shop.shopId !== shopId) {
    return { ok: false, error: 'The selected cloud shop changed. Refresh Inventory and reopen the product editor.' };
  }
  const branch = await resolveCloudBranchId(shopId, branchId);
  if (!branch.ok || !branch.branchId) {
    return { ok: false, error: branch.error || 'This POS is not assigned to an active branch.' };
  }
  if (branch.branchId !== branchId) {
    return { ok: false, error: 'This POS is assigned to a different branch. Refresh Inventory and reopen the product editor.' };
  }
  const { data, error } = await supabase.from('branch_stock').select('qty')
    .eq('shop_id', shopId).eq('branch_id', branchId).eq('product_id', productId).maybeSingle();
  if (error) return { ok: false, error: error.message };
  if (!data) return { ok: false, error: 'Branch stock is not initialized for this product. Refresh or reconcile branch stock before editing its quantity.' };
  const qty = Number(data.qty);
  if (!Number.isSafeInteger(qty) || qty < 0) return { ok: false, error: 'The server returned an invalid branch stock quantity' };
  // Merge this authoritative row into a possibly truncated cache without
  // discarding other products; the cache remains best-effort.
  cacheBranchStockProduct(branchId, productId, qty);
  return { ok: true, qty };
}

export async function refreshCloudBranchStock(shopId: string, branchId: string): Promise<{ ok: boolean; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  const { data, error } = await supabase.from('branch_stock').select('product_id,qty')
    .eq('shop_id', shopId).eq('branch_id', branchId);
  if (error) return { ok: false, error: error.message };
  cacheBranchStock(branchId, (data || []) as Array<{ product_id: string; qty: number | string }>);
  return { ok: true };
}

/** Resolve a branch from the server-authoritative device binding in multi-branch shops. */
export async function resolveCloudBranchId(shopId: string, preferredBranchId?: string): Promise<{ ok: boolean; branchId?: string; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  if (!shopId) return { ok: false, error: 'Cloud shop is not configured' };
  const { data: rows, error } = await supabase.from('branches')
    .select('id, is_default, active')
    .eq('shop_id', shopId)
    .eq('active', true)
    .order('is_default', { ascending: false });
  if (error) return { ok: false, error: `Branch lookup: ${error.message}` };
  const branches = (rows || []) as Array<{ id: string; is_default: boolean; active: boolean }>;
  // Cashier sessions may still carry the legacy local-main sentinel. Cache the
  // server-authoritative Main ID before comparing those sessions with the
  // resolved device branch, even when the operator has not opened Settings.
  const mainBranch = branches.find(branch => branch.is_default);
  if (mainBranch) cacheDefaultBranchId(shopId, mainBranch.id);
  if (!branches.length) {
    clearCachedPOSDeviceBranchId(shopId);
    return { ok: false, error: 'No active branch exists for this shop' };
  }
  // A single active branch is unambiguous and preserves legacy single-branch
  // operation even when the local Settings value points to a retired branch.
  if (branches.length === 1) {
    cachePOSDeviceBranchId(shopId, branches[0].id);
    return { ok: true, branchId: branches[0].id };
  }

  // Never map a local-only sentinel to Main in a multi-branch shop. Resolve the
  // registered device assignment and require the active branch to match it.
  const currentDeviceId = deviceId();
  const { data: binding, error: bindingError } = await supabase
    .from('pos_device_branches')
    .select('branch_id')
    .eq('shop_id', shopId)
    .eq('device_id', currentDeviceId)
    .maybeSingle();
  if (bindingError) return { ok: false, error: `Device branch assignment lookup: ${bindingError.message}` };
  const boundBranchId = typeof binding?.branch_id === 'string' ? binding.branch_id : '';
  const boundBranch = branches.find(branch => branch.id === boundBranchId);
  if (!boundBranch) {
    clearCachedPOSDeviceBranchId(shopId);
    return { ok: false, error: 'This POS is not assigned to an active branch. Ask the shop admin to assign this PC to an active branch.' };
  }
  if (preferredBranchId && preferredBranchId !== 'local-main' && preferredBranchId !== boundBranch.id) {
    // The server binding is authoritative. Cache it so the POS can recover from
    // a stale local branch id without exposing a branch selector in Settings.
    cachePOSDeviceBranchId(shopId, boundBranch.id);
  } else {
    cachePOSDeviceBranchId(shopId, boundBranch.id);
  }
  return { ok: true, branchId: boundBranch.id };
}

/** Register this machine with the currently authenticated cloud shop.
 * The server remains the source of truth for device ownership and membership.
 */
/** Resolve a local POS salesman to the authenticated cloud profile for this shop.
 * Local POS account IDs and Supabase auth/profile IDs are separate namespaces.
 * Never pass a local POS UUID into the cloud sale RPC.
 */
export async function resolveCloudSalesmanId(
  shopId: string,
  localSalesman?: { email?: string } | null,
): Promise<string | undefined> {
  if (!supabaseConfigured || !supabase || !shopId) return undefined;

  const email = localSalesman?.email?.trim().toLowerCase();
  if (email) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('id')
      .eq('email', email)
      .eq('active', true)
      .maybeSingle();

    if (profile?.id) {
      const { data: membership } = await supabase
        .from('shop_memberships')
        .select('user_id')
        .eq('shop_id', shopId)
        .eq('user_id', profile.id)
        .eq('active', true)
        .maybeSingle();
      if (membership?.user_id) return String(profile.id);
    }
  }

  // If a specific local salesman was selected but has no cloud profile,
  // do not silently credit the sale to another cloud account.
  if (localSalesman) return undefined;

  const { data: sessionData } = await supabase.auth.getSession();
  const authUserId = sessionData.session?.user.id;
  if (!authUserId) return undefined;
  const { data: membership } = await supabase
    .from('shop_memberships')
    .select('user_id')
    .eq('shop_id', shopId)
    .eq('user_id', authUserId)
    .eq('active', true)
    .maybeSingle();
  return membership?.user_id ? String(authUserId) : undefined;
}

export async function registerDesktopUpdaterDevice(shopId: string): Promise<{ ok: boolean; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud authentication is not configured' };
  const normalizedShopId = shopId.trim();
  const normalizedDeviceId = deviceId().trim();
  if (!normalizedShopId) return { ok: false, error: 'Cloud shop is not configured' };
  if (!normalizedDeviceId) return { ok: false, error: 'This machine does not have a valid device identity' };

  const { data, error } = await supabase.rpc('register_pos_device', {
    p_shop_id: normalizedShopId,
    p_device_id: normalizedDeviceId,
  });
  if (error) return { ok: false, error: error.message };
  if (data && typeof data === 'object' && 'ok' in data && (data as { ok?: unknown }).ok !== true) {
    return { ok: false, error: 'The cloud service did not authorize this POS device' };
  }
  return { ok: true };
}

/**
 * Mirror only catalog records that do not already exist in the cloud.
 * Cloud stock, customer balances/points, and tracked-unit status are authoritative;
 * reconnecting an offline POS must never overwrite newer cloud state with stale local data.
 */
export async function findCloudCustomerByPhone(
  phone: string,
  shopId = getCloudShopId(),
): Promise<{ ok: boolean; customer?: { id: string; phone: string | null; name: string; email?: string | null; nic?: string | null; address?: string | null; credit_limit?: number | null; credit_balance?: number | null; loyalty_points?: number | null }; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  if (!shopId) return { ok: false, error: 'Cloud shop is not configured' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'offline' };
  const normalized = normalizeWhatsAppPhone(phone);
  if (normalized.length < 9) return { ok: true };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok: false, error: sessionError.message };
  if (!sessionData.session) return { ok: false, error: 'Cloud session is not available' };
  // Keep the paged fallback compatible with legacy phone formats, but transfer
  // only the fields needed to identify a match. Fetch details for one matched row.
  const rows: Array<{ id: string; phone: string | null; name: string }> = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await supabase.from('customers').select('id,phone,name')
      .eq('shop_id', shopId).order('id').range(offset, offset + 499);
    if (error) return { ok: false, error: error.message };
    const page = data || [];
    rows.push(...page);
    if (page.length < 500) break;
  }
  const exact = rows.find(row => String(row.phone || '').trim() === phone.trim());
  const match = exact || rows.find(row => row.phone && normalizeWhatsAppPhone(row.phone) === normalized);
  if (!match) return { ok: true };

  const { data: customer, error: detailError } = await supabase.from('customers')
    .select('id,phone,name,email,nic,address,credit_limit,credit_balance,loyalty_points')
    .eq('shop_id', shopId).eq('id', match.id).maybeSingle();
  if (detailError) return { ok: false, error: detailError.message };
  return { ok: true, customer: customer || undefined };
}

export async function ensureCloudCustomerForSale(
  shopId: string,
  customer: { id: string; name: string; phone?: string; email?: string; nic?: string; address?: string; creditLimit?: number },
): Promise<{ ok: boolean; customerId?: string; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok: false, error: sessionError.message };
  if (!sessionData.session) return { ok: false, error: 'Cloud session is not available' };
  const byId = await supabase.from('customers').select('id').eq('shop_id', shopId).eq('id', customer.id).maybeSingle();
  if (byId.error) return { ok: false, error: byId.error.message };
  if (byId.data?.id) return { ok: true, customerId: byId.data.id };

  const normalized = normalizeWhatsAppPhone(customer.phone || '');
  if (normalized.length >= 9) {
    const found = await findCloudCustomerByPhone(customer.phone || '', shopId);
    if (!found.ok) return { ok: false, error: found.error };
    if (found.customer) return { ok: true, customerId: found.customer.id };
  }
  const rawPhone = String(customer.phone || '').trim();
  const national = normalized.startsWith('94') ? normalized.slice(2) : normalized;
  const placeholder = normalized === '94770000000' || (national.length >= 8 && /^(\d)\1+$/.test(national));
  const row = {
    id: customer.id, shop_id: shopId, name: customer.name.trim(),
    phone: rawPhone && !placeholder ? rawPhone : null,
    email: customer.email || null, nic: customer.nic || null, address: customer.address || null,
    credit_limit: Math.max(0, Number(customer.creditLimit || 0) || 0), notes: null,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  };
  const inserted = await supabase.from('customers').insert(row);
  if (!inserted.error) return { ok: true, customerId: customer.id };
  if (inserted.error.code === '23505' || /duplicate key|unique constraint/i.test(inserted.error.message)) {
    if (rawPhone) {
      const found = await findCloudCustomerByPhone(rawPhone, shopId);
      if (!found.ok) return { ok: false, error: found.error };
      if (found.customer) return { ok: true, customerId: found.customer.id };
    }
    const retryById = await supabase.from('customers').select('id').eq('shop_id', shopId).eq('id', customer.id).maybeSingle();
    if (retryById.error) return { ok: false, error: retryById.error.message };
    if (retryById.data?.id) return { ok: true, customerId: retryById.data.id };
  }
  return { ok: false, error: inserted.error.message };
}

export async function syncNormalizedCatalog(state: POSState, shopId = getCloudShopId(), options: { allowDuringRecovery?: boolean } = {}): Promise<{ ok: boolean; error?: string; customerIdMap?: Record<string, string> }> {
  if (await idbGetMetaValue('recovery_queue_hold') === true && !options.allowDuringRecovery) {
    return { ok: false, error: 'Cloud catalog sync is paused until an Admin reviews the recovered pending operations.' };
  }
  const cache = normalizedCatalogSyncCache;
  const client = supabase;
  if (!supabaseConfigured || !client) return { ok: false, error: 'Cloud is not configured' };
  if (!shopId) return { ok: false, error: 'Cloud shop is not configured' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'offline' };
  const { data: sessionData, error: sessionError } = await client.auth.getSession();
  if (sessionError) return { ok: false, error: sessionError.message };
  const uid = sessionData.session?.user.id;
  if (!uid) return { ok: false, error: 'Cloud session is not available' };
  const { data: membership, error: membershipError } = await client.from('shop_memberships').select('role').eq('shop_id', shopId).eq('user_id', uid).eq('active', true).maybeSingle();
  if (membershipError) return { ok: false, error: membershipError.message };
  if (!membership || !['admin', 'manager'].includes(membership.role)) return { ok: false, error: 'Catalog sync requires admin or manager access' };

  const { data: activeBranches, error: branchLookupError } = await client.from('branches')
    .select('id,is_default').eq('shop_id', shopId).eq('active', true);
  if (branchLookupError) return { ok: false, error: `Branches lookup: ${branchLookupError.message}` };
  const defaultBranch = (activeBranches || []).find(branch => branch.is_default);
  const selectedBranch = await resolveCloudBranchId(shopId, state.settings.branchId);
  if (!selectedBranch.ok || !selectedBranch.branchId) return { ok: false, error: selectedBranch.error || 'Assign this POS to an active branch before syncing catalog stock' };

  const cacheKey = [shopId, uid, selectedBranch.branchId, buildNormalizedCatalogSyncFingerprint(state)].join(':');
  const result = await cache.run(cacheKey, () => withCloudActivity('Catalog data', async () => {
  // The fingerprint deliberately excludes stock and tracked-unit mutations:
  // stock is committed by atomic sale/GRN RPCs and units use dedicated RPC/queue paths.
  const supplierRows = state.suppliers.map(s => ({
    id: s.id, shop_id: shopId, name: s.name, contact_person: s.contactPerson || null,
    phone: s.phone || null, email: s.email || null, address: s.address || null,
    created_at: s.createdAt || new Date().toISOString(),
  }));
  if (supplierRows.length) {
    const ids = supplierRows.map(s => s.id);
    const { data: existing, error: existingError } = await client.from('suppliers').select('id').eq('shop_id', shopId).in('id', ids);
    if (existingError) return { ok: false, error: `Suppliers lookup: ${existingError.message}` };
    const existingIds = new Set((existing || []).map(row => row.id));
    const missing = supplierRows.filter(row => !existingIds.has(row.id));
    if (missing.length) {
      const { error } = await client.from('suppliers').insert(missing);
      if (error) return { ok: false, error: `Suppliers: ${error.message}` };
    }
    for (const row of supplierRows.filter(item => existingIds.has(item.id))) {
      const { error } = await client.from('suppliers').update({
        name: row.name, contact_person: row.contact_person, phone: row.phone,
        email: row.email, address: row.address,
      }).eq('id', row.id).eq('shop_id', shopId);
      if (error) return { ok: false, error: `Suppliers update: ${error.message}` };
    }
  }


  const productRows = state.products.map(p => ({
    id: p.id, shop_id: shopId, name: p.name, sku: p.sku || null, barcode: p.barcode || null,
    description: null, cost: p.cost || 0, price: p.price || 0, stock: Math.max(0, Math.round(Number(p.stock) || 0)), reorder_level: p.reorderLevel ?? 5,
    track_imei: !!p.trackImei, track_serial: !!p.trackSerial, track_expiry: !!p.trackExpiry,
    warranty_months: p.warrantyMonths ?? 0, is_kit: !!p.isKit, is_service: !!p.isService,
    active: p.active !== false, attributes: p.attributes || {}, image_url: null,
    category_id: null, brand_id: null, supplier_id: p.supplierId || null, created_at: p.createdAt || new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }));
  if (productRows.length) {
    const ids = productRows.map(p => p.id);
    const { data: existing, error: existingError } = await client.from('products').select('id,stock').eq('shop_id', shopId).in('id', ids);
    if (existingError) return { ok: false, error: `Products lookup: ${existingError.message}` };
    let existingRows = (existing || []) as Array<{ id: string; stock?: number }>;
    let existingIds = new Set(existingRows.map(row => row.id));
    let missing = productRows.filter(row => !existingIds.has(row.id));
    let newlyInsertedRows: typeof productRows = [];
    if (missing.length) {
      const { error } = await client.from('products').insert(missing);
      if (!error) {
        newlyInsertedRows = missing;
      } else {
        const uniqueConflict = error.code === '23505' || /duplicate key|unique constraint/i.test(error.message);
        if (!uniqueConflict) return { ok: false, error: `Products: ${error.message}` };
        // A background catalog sync can insert the same product after this
        // lookup. Refresh by ID, then retry only rows that truly remain absent.
        const refreshed = await client.from('products').select('id,stock').eq('shop_id', shopId).in('id', ids);
        if (refreshed.error) return { ok: false, error: `Products conflict recovery lookup: ${refreshed.error.message}` };
        existingRows = (refreshed.data || []) as Array<{ id: string; stock?: number }>;
        existingIds = new Set(existingRows.map(row => row.id));
        missing = productRows.filter(row => !existingIds.has(row.id));
        for (const row of missing) {
          const retry = await client.from('products').insert(row);
          if (!retry.error) {
            newlyInsertedRows.push(row);
            existingIds.add(row.id);
            continue;
          }
          const retryUniqueConflict = retry.error.code === '23505' || /duplicate key|unique constraint/i.test(retry.error.message);
          if (retryUniqueConflict) {
            const sameShop = await client.from('products').select('id,shop_id,stock').eq('id', row.id).maybeSingle();
            if (sameShop.error) return { ok: false, error: `Products conflict recovery for ${row.name}: ${sameShop.error.message}` };
            if (sameShop.data?.id && sameShop.data.shop_id === shopId) {
              existingIds.add(row.id);
              existingRows.push({ id: row.id, stock: Number(sameShop.data.stock) || 0 });
              continue;
            }
            return { ok: false, error: `Products: product ID conflict for “${row.name}”. The ID exists outside this shop or cannot be reconciled; no sale was committed.` };
          }
          return { ok: false, error: `Products insert recovery for ${row.name}: ${retry.error.message}` };
        }
      }
      if (newlyInsertedRows.length && (activeBranches || []).length > 1 && defaultBranch && selectedBranch.branchId !== defaultBranch.id) {
        const insertedIds = newlyInsertedRows.map(row => row.id);
        const { error: clearDefaultError } = await client.from('branch_stock').update({ qty: 0, updated_at: new Date().toISOString() })
          .eq('shop_id', shopId).eq('branch_id', defaultBranch.id).in('product_id', insertedIds);
        if (clearDefaultError) return { ok: false, error: `Initial branch stock allocation: ${clearDefaultError.message}` };
        const { error: allocateError } = await client.from('branch_stock').upsert(
          newlyInsertedRows.map(row => ({ shop_id: shopId, branch_id: selectedBranch.branchId, product_id: row.id, qty: row.stock, updated_at: new Date().toISOString() })),
          { onConflict: 'branch_id,product_id' },
        );
        if (allocateError) return { ok: false, error: `Initial branch stock allocation: ${allocateError.message}` };
      }
    }

    // Reconcile catalog metadata edits without ever overwriting cloud stock.
    // Transactional stock changes remain authoritative in the database.
    const existingProductRows = productRows.filter(row => existingIds.has(row.id));
    if (existingProductRows.length) {
      for (const row of existingProductRows) {
        const { error } = await client.from('products').update({
          name: row.name, sku: row.sku, barcode: row.barcode, cost: row.cost, price: row.price,
          reorder_level: row.reorder_level, track_imei: row.track_imei, track_serial: row.track_serial,
          track_expiry: row.track_expiry, warranty_months: row.warranty_months, is_kit: row.is_kit,
          is_service: row.is_service, active: row.active, attributes: row.attributes,
          supplier_id: row.supplier_id, updated_at: row.updated_at,
        }).eq('id', row.id).eq('shop_id', shopId);
        if (error) return { ok: false, error: `Products update: ${error.message}` };
      }
    }

    // The first full-shop stock entry is created locally before later purchases
    // move through GRN. Missing cloud products now receive their initial stock
    // directly on insert. Existing products created by an older build may have
    // been inserted with stock=0; repair that exact bootstrap case once, but
    // never overwrite cloud stock after any normalized transaction/unit exists.
    const localProductById = new Map(productRows.map(row => [row.id, row]));
    const needsInitialBootstrap = existingRows.some(row =>
      Number(row.stock || 0) === 0 && Number(localProductById.get(row.id)?.stock || 0) > 0,
    );
    if (needsInitialBootstrap) {
      const bootstrapRows = productRows
        .filter(row => existingIds.has(row.id) && Number(row.stock) > 0)
        .map(row => ({ product_id: row.id, stock: Number(row.stock) || 0 }));
      const { error: bootstrapError } = await client.rpc('bootstrap_initial_catalog_stock', {
        p_shop_id: shopId,
        p_rows: bootstrapRows,
      });
      if (bootstrapError) return { ok: false, error: `Initial cloud stock bootstrap: ${bootstrapError.message}` };
      if ((activeBranches || []).length > 1) {
        const bootstrapIds = bootstrapRows.map(row => row.product_id);
        const { error: clearDefaultError } = await client.from('branch_stock').update({ qty: 0, updated_at: new Date().toISOString() })
          .eq('shop_id', shopId).eq('branch_id', defaultBranch?.id || '').in('product_id', bootstrapIds);
        if (clearDefaultError) return { ok: false, error: `Bootstrap branch allocation: ${clearDefaultError.message}` };
        const { error: allocateError } = await client.from('branch_stock').upsert(
          bootstrapRows.map(row => ({ shop_id: shopId, branch_id: selectedBranch.branchId, product_id: row.product_id, qty: row.stock, updated_at: new Date().toISOString() })),
          { onConflict: 'branch_id,product_id' },
        );
        if (allocateError) return { ok: false, error: `Bootstrap branch allocation: ${allocateError.message}` };
      }
    }
  }

  // Kit/BOM definitions are normalized catalog data too. Replace the cloud BOM
  // for the shop's kit products so removals are reflected, not just additions.
  const kitProductIds = productRows.filter(p => p.is_kit).map(p => p.id);
  if (kitProductIds.length) {
    const { error: deleteKitError } = await client.from('kit_items').delete().in('kit_product_id', kitProductIds);
    if (deleteKitError) return { ok: false, error: `Kit BOM delete: ${deleteKitError.message}` };
    const kitRows = (state.kitItems || [])
      .filter(k => kitProductIds.includes(k.kitProductId))
      .map(k => ({ kit_product_id: k.kitProductId, component_product_id: k.componentProductId, qty: k.qty }));
    if (kitRows.length) {
      const { error: insertKitError } = await client.from('kit_items').insert(kitRows);
      if (insertKitError) return { ok: false, error: `Kit BOM insert: ${insertKitError.message}` };
    }
  }

  const isPlaceholderCustomerPhone = (phone: string | null) => {
    if (!phone) return false;
    const normalized = normalizeWhatsAppPhone(phone);
    const national = normalized.startsWith('94') ? normalized.slice(2) : normalized;
    return normalized === '94770000000' || (national.length >= 8 && /^(\d)\1+$/.test(national));
  };
  const customerRows = state.customers.map(c => {
    const rawPhone = String(c.phone || '').trim();
    // Known demo/placeholder numbers are not real contact identities. Keep
    // them local, but don't let them reserve a unique cloud phone.
    const phone = !rawPhone || isPlaceholderCustomerPhone(rawPhone) ? null : rawPhone;
    return {
      id: c.id, shop_id: shopId, name: c.name, phone, email: c.email || null,
      nic: c.nic || null, address: c.address || null, credit_limit: Math.max(0, Number(c.creditLimit ?? 0) || 0), notes: null,
      created_at: c.createdAt || new Date().toISOString(), updated_at: new Date().toISOString(),
    };
  });
  const customerIdMap: Record<string, string> = {};
  if (customerRows.length) {
    // Read the full shop customer set in bounded pages so phone matching does
    // not silently miss records beyond PostgREST's default row limit.
    const cloudCustomers: Array<{ id: string; phone: string | null }> = [];
    for (let offset = 0; ; offset += 500) {
      const { data, error } = await client.from('customers')
        .select('id,phone').eq('shop_id', shopId).order('id').range(offset, offset + 499);
      if (error) return { ok: false, error: `Customers lookup: ${error.message}` };
      const page = data || [];
      cloudCustomers.push(...page);
      if (page.length < 500) break;
    }
    const cloudById = new Map(cloudCustomers.map(row => [row.id, row]));
    const cloudByExactPhone = new Map<string, { id: string; phone: string | null }>();
    const cloudByNormalizedPhone = new Map<string, { id: string; phone: string | null }>();
    for (const row of cloudCustomers) {
      const exact = String(row.phone || '').trim();
      if (exact && !cloudByExactPhone.has(exact)) cloudByExactPhone.set(exact, row);
      const normalized = normalizeWhatsAppPhone(exact);
      if (normalized && !cloudByNormalizedPhone.has(normalized)) cloudByNormalizedPhone.set(normalized, row);
    }
    const remoteForPhone = (phone: string | null) => {
      const exact = String(phone || '').trim();
      if (!exact) return undefined;
      return cloudByExactPhone.get(exact) || cloudByNormalizedPhone.get(normalizeWhatsAppPhone(exact));
    };

    // De-duplicate the local upload batch by canonical phone. Keep blank and
    // placeholder numbers out of the phone map so they can be inserted by ID.
    const localPhoneOwner = new Map<string, string>();
    const uniqueRows: typeof customerRows = [];
    for (const row of customerRows) {
      const normalized = row.phone ? normalizeWhatsAppPhone(row.phone) : '';
      const remotePhone = remoteForPhone(row.phone);
      if (cloudById.has(row.id)) {
        // An existing cloud ID owns its transaction history. Keep that ID even
        // if a differently formatted phone matches another cloud customer;
        // never merge credit/history implicitly.
        customerIdMap[row.id] = row.id;
        if (normalized && !localPhoneOwner.has(normalized)) localPhoneOwner.set(normalized, row.id);
        uniqueRows.push(row);
        continue;
      }
      if (normalized && localPhoneOwner.has(normalized)) {
        customerIdMap[row.id] = remotePhone?.id || customerIdMap[localPhoneOwner.get(normalized)!] || localPhoneOwner.get(normalized)!;
        continue;
      }
      if (normalized) localPhoneOwner.set(normalized, row.id);
      if (remotePhone) {
        customerIdMap[row.id] = remotePhone.id;
        continue;
      }
      customerIdMap[row.id] = row.id;
      uniqueRows.push(row);
    }

    const existingRows = uniqueRows.filter(row => cloudById.has(row.id));
    const missingRows = uniqueRows.filter(row => !cloudById.has(row.id) && customerIdMap[row.id] === row.id);
    // Only update editable fields. Avoid changing a phone onto one already
    // owned by a different cloud ID; preserve the existing customer's history.
    for (const row of existingRows) {
      const phoneOwner = remoteForPhone(row.phone);
      const phoneCanUpdate = !phoneOwner || phoneOwner.id === row.id;
      const updates = {
        name: row.name, email: row.email, nic: row.nic,
        address: row.address, credit_limit: row.credit_limit, updated_at: row.updated_at,
        ...(phoneCanUpdate ? { phone: row.phone } : {}),
      };
      const { error } = await client.from('customers').update(updates).eq('id', row.id).eq('shop_id', shopId);
      if (error) return { ok: false, error: `Customers update: ${error.message}` };
    }

    if (missingRows.length) {
      const { error } = await client.from('customers').insert(missingRows);
      if (error) {
        // A concurrent customer create can race the lookup. Re-read and recover
        // any phone-unique conflict; only fail if the row cannot be reconciled.
        const uniqueConflict = error.code === '23505' || /duplicate key|unique constraint/i.test(error.message);
        if (!uniqueConflict) return { ok: false, error: `Customers: ${error.message}` };
        for (const row of missingRows) {
          const current = await client.from('customers').select('id,phone').eq('shop_id', shopId).eq('id', row.id).maybeSingle();
          if (current.error) return { ok: false, error: `Customers conflict recovery lookup: ${current.error.message}` };
          if (current.data?.id) { customerIdMap[row.id] = current.data.id; continue; }
          // The initial catalog lookup may be stale: another POS can create a
          // customer after our first lookup, and the unique index may match a
          // differently formatted Sri Lankan phone number. Re-read through the
          // canonical phone matcher before retrying.
          if (row.phone) {
            const byPhone = await findCloudCustomerByPhone(row.phone, shopId);
            if (!byPhone.ok) return { ok: false, error: `Customers conflict recovery phone lookup: ${byPhone.error}` };
            if (byPhone.customer) { customerIdMap[row.id] = byPhone.customer.id; continue; }
          }
          const retry = await client.from('customers').insert(row);
          if (retry.error) {
            if (retry.error.code === '23505' || /duplicate key|unique constraint/i.test(retry.error.message)) {
              if (row.phone) {
                const latest = await findCloudCustomerByPhone(row.phone, shopId);
                if (!latest.ok) return { ok: false, error: `Customers retry conflict lookup: ${latest.error}` };
                if (latest.customer) { customerIdMap[row.id] = latest.customer.id; continue; }
              }
              const latestById = await client.from('customers').select('id').eq('shop_id', shopId).eq('id', row.id).maybeSingle();
              if (latestById.error) return { ok: false, error: `Customers retry ID lookup: ${latestById.error.message}` };
              if (latestById.data?.id) { customerIdMap[row.id] = latestById.data.id; continue; }
            }
            return { ok: false, error: `Customers insert could not be recovered: ${retry.error.message}` };
          }
          customerIdMap[row.id] = row.id;
        }
      }
    }
  }

  const unitRows = (state.units || []).filter(u => u.status === 'in_stock').map(u => {
    const requestedBranch = u.branchId || state.settings.branchId || 'local-main';
    const resolvedBranch = requestedBranch === 'local-main'
      ? defaultBranch?.id
      : (activeBranches || []).some(branch => branch.id === requestedBranch) ? requestedBranch : undefined;
    return {
      id: u.id, shop_id: shopId, branch_id: resolvedBranch, product_id: u.productId, imei: u.imei || null, serial: u.serial || null,
      expiry_date: u.expiryDate || null, cost: u.cost ?? null, warranty_expires_at: u.warrantyExpiresAt || null,
      note: u.note || null, created_at: u.createdAt || new Date().toISOString(),
    };
  });
  if (unitRows.some(row => !row.branch_id)) return { ok: false, error: 'An in-stock IMEI/serial unit has no valid branch. Ask the shop admin to assign this POS to an active branch before cloud sync.' };
  if (unitRows.length) {
    const ids = unitRows.map(u => u.id);
    const { data: existing, error: existingError } = await client.from('inventory_units').select('id').eq('shop_id', shopId).in('id', ids);
    if (existingError) return { ok: false, error: `Inventory units lookup: ${existingError.message}` };
    const existingIds = new Set((existing || []).map(row => row.id));
    const missing = unitRows.filter(row => !existingIds.has(row.id));
    if (missing.length) {
      const { error } = await client.from('inventory_units').insert(missing);
      if (error) return { ok: false, error: `Inventory units: ${error.message}` };
    }
  }
  return { ok: true, customerIdMap };
  }, result => result.ok));
  return result;
}

export async function deleteInventoryUnitAtomic(input: {
  shopId: string; branchId?: string; deviceId: string; unitId: string;
}): Promise<{ ok: boolean; productId?: string; productStock?: number; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok: false, error: sessionError.message };
  if (!sessionData.session) return { ok: false, error: 'Cloud session is not available' };
  const branch = await resolveCloudBranchId(input.shopId, input.branchId);
  if (!branch.ok || !branch.branchId) return { ok: false, error: branch.error || 'Branch is required' };
  const { data, error } = await supabase.rpc('delete_inventory_unit_atomic', {
    p_shop_id: input.shopId, p_branch_id: branch.branchId, p_device_id: input.deviceId, p_unit_id: input.unitId,
  });
  if (error) return { ok: false, error: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.ok) return { ok: false, error: row?.error || 'Tracked unit was not deleted' };
  try { await refreshCloudBranchStock(input.shopId, branch.branchId); } catch { /* refresh can retry on next Settings open */ }
  return { ok: true, productId: row.product_id, productStock: Number(row.product_stock) || 0 };
}

function getRevision(): number { try { const value = Number(storage()?.getItem(REV_KEY) || '0'); return Number.isSafeInteger(value) && value >= 0 ? value : 0; } catch { return 0; } }
function setRevision(revision: number): void { if (!Number.isSafeInteger(revision) || revision < 0) return; try { storage()?.setItem(REV_KEY, String(revision)); } catch { /* ignore */ } }

export type CloudSyncResult =
  | { status: 'disabled' }
  | { status: 'offline' }
  | { status: 'synced'; revision: number }
  | { status: 'conflict'; remoteRevision: number }
  | { status: 'error'; message: string };

export interface CommittedCloudSale {
  sale: Record<string, unknown>;
  items: Array<Record<string, unknown>>;
  payments: Array<Record<string, unknown>>;
  products: Array<Record<string, unknown>>;
  customer: Record<string, unknown> | null;
  units: Array<Record<string, unknown>>;
}

export async function completeSaleAtomic(input: {
  shopId: string; branchId?: string; deviceId?: string; saleId: string; customerId?: string; shipping?: number; discount?: number; taxPct?: number;
  pointsRedeemed?: number; note?: string; salesmanId?: string;
  clientCreatedAt?: string; clientTimezone?: string; clientBillNo?: string;
  timeSource?: 'server_confirmed' | 'offline_device_unverified'; clockAnomalyDetected?: boolean;
  lines: Array<{ product_id: string; qty: number; discount?: number; price?: number; unit_ids?: string[] }>;
  payments: Array<{ method: string; amount: number }>;
}): Promise<{ ok: boolean; alreadyCommitted?: boolean; saleId?: string; billNo?: string; total?: number; error?: string; committed?: CommittedCloudSale }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'offline' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok: false, error: sessionError.message };
  if (!sessionData.session) return { ok: false, error: 'Cloud session is not available' };
  if (!input.shopId) return { ok: false, error: 'Cloud shop is not configured' };
  const branch = await resolveCloudBranchId(input.shopId, input.branchId);
  if (!branch.ok || !branch.branchId) return { ok: false, error: branch.error || 'Branch is required' };
  const { data, error } = await supabase.rpc('complete_sale_atomic_for_device_branch_with_time', {
    p_shop_id: input.shopId, p_branch_id: branch.branchId, p_device_id: input.deviceId || deviceId(),
    p_sale_id: input.saleId, p_customer_id: input.customerId || null, p_shipping: input.shipping ?? 0,
    p_discount: input.discount ?? 0, p_tax_pct: input.taxPct ?? 0, p_points_redeemed: input.pointsRedeemed ?? 0,
    p_note: input.note || null, p_salesman_id: input.salesmanId || null, p_lines: input.lines, p_payments: input.payments,
    p_client_created_at: input.clientCreatedAt || null, p_client_timezone: input.clientTimezone || null,
    p_client_bill_no: input.clientBillNo || null, p_time_source: input.timeSource || 'server_confirmed',
    p_clock_anomaly_detected: input.clockAnomalyDetected === true,
  });
  if (error) return { ok: false, error: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.ok || !row.sale) return { ok: false, error: String(row?.error || row?.message || 'Cloud sale was not committed') };
  void refreshCloudBranchStock(input.shopId, branch.branchId).catch(() => {});
  return {
    ok: true,
    alreadyCommitted: row.already_committed === true,
    saleId: row.sale_id,
    billNo: row.bill_no,
    total: Number(row.total),
    committed: {
      sale: row.sale as Record<string, unknown>,
      items: Array.isArray(row.items) ? row.items as Array<Record<string, unknown>> : [],
      payments: Array.isArray(row.payments) ? row.payments as Array<Record<string, unknown>> : [],
      products: Array.isArray(row.products) ? row.products as Array<Record<string, unknown>> : [],
      customer: row.customer && typeof row.customer === 'object' ? row.customer as Record<string, unknown> : null,
      units: Array.isArray(row.units) ? row.units as Array<Record<string, unknown>> : [],
    },
  };
}

export async function registerTradeInAtomic(input: {
  shopId: string; saleId: string; unitId: string; productId: string; value: number; imei?: string; serial?: string;
}): Promise<{ ok: boolean; alreadyCommitted?: boolean; unitId?: string; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'offline' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok: false, error: sessionError.message };
  if (!sessionData.session) return { ok: false, error: 'Cloud session is not available' };
  const { data, error } = await supabase.rpc('register_trade_in_atomic', {
    p_shop_id: input.shopId, p_sale_id: input.saleId, p_unit_id: input.unitId, p_product_id: input.productId,
    p_value: input.value, p_imei: input.imei || null, p_serial: input.serial || null,
  });
  if (error) return { ok: false, error: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.ok) return { ok: false, error: 'Cloud trade-in was not committed' };
  const { data: saleBranch } = await supabase.from('sales').select('branch_id').eq('shop_id', input.shopId).eq('id', input.saleId).maybeSingle();
  if (saleBranch?.branch_id) { try { await refreshCloudBranchStock(input.shopId, saleBranch.branch_id); } catch { /* retry on the next branch refresh */ } }
  return { ok: true, alreadyCommitted: row.already_committed === true, unitId: String(row.unit_id || input.unitId) };
}

export async function resolveCloudSaleIdByBillNo(input: {
  shopId?: string;
  billNo: string;
}): Promise<{ ok: boolean; saleId?: string; shopId?: string; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'offline' };
  const billNo = input.billNo.trim().toUpperCase();
  if (!billNo) return { ok: false, error: 'Bill number is required' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok: false, error: sessionError.message };
  if (!sessionData.session) return { ok: false, error: 'Cloud session is not available' };

  const { data, error } = await supabase.rpc('resolve_sale_return_target', { p_bill_no: billNo });
  if (error) return { ok: false, error: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.ok || !row.sale_id || !row.shop_id) return { ok: false, error: row?.error || 'Sale not found' };

  // If a caller supplied a shop, reject a cross-shop resolution rather than
  // silently processing a bill from a different active shop.
  if (input.shopId && String(row.shop_id) !== input.shopId) {
    return { ok: false, error: 'Bill belongs to a different shop' };
  }
  return { ok: true, saleId: String(row.sale_id), shopId: String(row.shop_id) };
}

export async function resolveSaleReturnLines(input: {
  shopId: string;
  saleId: string;
  lines: Array<{ product_id: string; qty: number; unit_ids?: string[] }>;
}): Promise<{ ok: boolean; lines?: Array<{ sale_item_id: string; qty: number; unit_ids?: string[] }>; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'offline' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok: false, error: sessionError.message };
  if (!sessionData.session) return { ok: false, error: 'Cloud session is not available' };
  if (!input.shopId || !input.saleId || !input.lines.length) return { ok: false, error: 'Return identifiers and lines are required' };
  const { data, error } = await supabase.rpc('resolve_sale_return_items', { p_shop_id: input.shopId, p_sale_id: input.saleId, p_lines: input.lines });
  if (error) return { ok: false, error: error.message };
  const rows = Array.isArray(data) ? data : [];
  if (!rows.length) return { ok: false, error: 'Cloud sale item could not be matched' };
  return { ok: true, lines: rows as Array<{ sale_item_id: string; qty: number; unit_ids?: string[] }> };
}

export async function requestSaleReversal(input: {
  shopId: string; requestId: string; saleId: string; reason: string;
}): Promise<{ ok: boolean; alreadyCommitted?: boolean; requestId?: string; saleId?: string; status?: string; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'offline' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok: false, error: sessionError.message };
  if (!sessionData.session) return { ok: false, error: 'Cloud session is not available' };
  const { data, error } = await supabase.rpc('request_sale_reversal', {
    p_shop_id: input.shopId, p_request_id: input.requestId, p_sale_id: input.saleId, p_reason: input.reason.trim().slice(0, 500),
  });
  if (error) return { ok: false, error: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.ok) return { ok: false, error: 'Cloud reversal request was not committed' };
  return { ok: true, alreadyCommitted: row.already_committed === true, requestId: row.request_id, saleId: row.sale_id, status: row.status };
}

export async function approveSaleReversal(input: {
  shopId: string; requestId: string;
}): Promise<{ ok: boolean; alreadyCommitted?: boolean; requestId?: string; saleId?: string; billNo?: string; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'offline' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok: false, error: sessionError.message };
  if (!sessionData.session) return { ok: false, error: 'Cloud session is not available' };
  const { data, error } = await supabase.rpc('approve_sale_reversal', { p_shop_id: input.shopId, p_request_id: input.requestId });
  if (error) return { ok: false, error: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.ok) return { ok: false, error: 'Cloud reversal approval was not committed' };
  if (row.sale_id) {
    const { data: saleBranch } = await supabase.from('sales').select('branch_id').eq('shop_id', input.shopId).eq('id', row.sale_id).maybeSingle();
    if (saleBranch?.branch_id) { try { await refreshCloudBranchStock(input.shopId, saleBranch.branch_id); } catch { /* retry on the next branch refresh */ } }
  }
  return { ok: true, alreadyCommitted: row.already_committed === true, requestId: row.request_id, saleId: row.sale_id, billNo: row.bill_no };
}

export async function rejectSaleReversal(input: {
  shopId: string; requestId: string; note?: string;
}): Promise<{ ok: boolean; alreadyCommitted?: boolean; requestId?: string; status?: string; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'offline' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok: false, error: sessionError.message };
  if (!sessionData.session) return { ok: false, error: 'Cloud session is not available' };
  const { data, error } = await supabase.rpc('reject_sale_reversal', { p_shop_id: input.shopId, p_request_id: input.requestId, p_note: input.note?.trim().slice(0, 500) || null });
  if (error) return { ok: false, error: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.ok) return { ok: false, error: 'Cloud reversal rejection was not committed' };
  return { ok: true, alreadyCommitted: row.already_committed === true, requestId: row.request_id, status: row.status };
}

export async function listSaleReversalRequests(shopId: string): Promise<{ ok: boolean; requests?: Array<{
  id:string; saleId:string; billNo:string; reason:string; requestedBy:string; requestedAt:string; status:'pending'|'approved'|'rejected'; reviewedBy?:string; reviewedAt?:string; reviewNote?:string;
}>; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'offline' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok: false, error: sessionError.message };
  if (!sessionData.session) return { ok: false, error: 'Cloud session is not available' };
  const { data, error } = await supabase.rpc('list_sale_reversal_requests', { p_shop_id: shopId });
  if (error) return { ok: false, error: error.message };
  return { ok: true, requests: (Array.isArray(data) ? data : []) as any };
}

export async function processSaleReturnAtomic(input: {
  shopId: string;
  returnId: string;
  saleId: string;
  reason?: string;
  mode: 'refund' | 'replace';
  paymentMethod?: string;
  lines: Array<{ sale_item_id: string; qty: number; unit_ids?: string[] }>;
}): Promise<{ ok: boolean; alreadyCommitted?: boolean; returnId?: string; returnNo?: string; refundAmount?: number; additionalPayment?: number; saleId?: string; error?: string }> {
  if (!supabaseConfigured || !supabase) return { ok: false, error: 'Cloud is not configured' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok: false, error: 'offline' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok: false, error: sessionError.message };
  if (!sessionData.session) return { ok: false, error: 'Cloud session is not available' };
  if (!input.shopId || !input.returnId || !input.saleId) return { ok: false, error: 'Missing return identifiers' };
  if (!input.lines.length) return { ok: false, error: 'Return lines are required' };
  const { data, error } = await supabase.rpc('process_sale_return_atomic', { p_shop_id: input.shopId, p_return_id: input.returnId, p_sale_id: input.saleId, p_reason: input.reason?.trim().slice(0, 500) || '', p_mode: input.mode, p_payment_method: input.paymentMethod || null, p_lines: input.lines });
  if (error) return { ok: false, error: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.ok) return { ok: false, error: 'Cloud return was not committed' };
  const { data: saleBranch } = await supabase.from('sales').select('branch_id').eq('shop_id', input.shopId).eq('id', input.saleId).maybeSingle();
  if (saleBranch?.branch_id) { try { await refreshCloudBranchStock(input.shopId, saleBranch.branch_id); } catch { /* retry on the next branch refresh */ } }
  return { ok: true, alreadyCommitted: row.already_committed === true, returnId: row.return_id, returnNo: row.return_no, refundAmount: Number(row.refund_amount), additionalPayment: Number(row.additional_payment), saleId: row.sale_id };
}

export async function receivePurchaseAtomic(input: {
  shopId: string; branchId?: string; purchaseId: string; deviceId: string; purchase: Purchase;
}): Promise<{ok:boolean; alreadyCommitted?:boolean; purchaseId?:string; total?:number; error?:string}> {
  if (!supabaseConfigured || !supabase) return { ok:false, error:'Cloud is not configured' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok:false, error:'offline' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok:false, error:sessionError.message };
  if (!sessionData.session) return { ok:false, error:'Cloud session is not available' };
  if (!input.shopId || !input.purchaseId || !input.deviceId) return { ok:false, error:'Missing GRN identifiers' };
  const branch = await resolveCloudBranchId(input.shopId, input.branchId);
  if (!branch.ok || !branch.branchId) return { ok:false, error:branch.error || 'Branch is required' };
  const { data, error } = await supabase.rpc('receive_purchase_atomic_for_device_branch', {
    p_shop_id: input.shopId, p_branch_id: branch.branchId,
    p_purchase_id: input.purchaseId, p_device_id: input.deviceId, p_purchase: input.purchase,
  });
  if (error) return { ok:false, error:error.message };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.ok) return { ok:false, error:'Cloud GRN receive was not committed' };
  void refreshCloudBranchStock(input.shopId, branch.branchId).catch(() => {});
  return { ok:true, alreadyCommitted:row.already_committed === true, purchaseId:row.purchase_id, total:Number(row.total || 0) };
}

export async function processRepairDeliveryAtomic(input: {
  shopId: string; repairId: string; deviceId: string; repair: unknown;
}): Promise<{ok:boolean; alreadyCommitted?:boolean; repairId?:string; error?:string}> {
  if (!supabaseConfigured || !supabase) return { ok:false, error:'Cloud is not configured' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok:false, error:'offline' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok:false, error:sessionError.message };
  if (!sessionData.session) return { ok:false, error:'Cloud session is not available' };
  if (!input.shopId || !input.repairId || !input.deviceId) return { ok:false, error:'Missing repair identifiers' };
  const { data, error } = await supabase.rpc('process_repair_delivery_atomic', {
    p_shop_id: input.shopId, p_repair_id: input.repairId, p_device_id: input.deviceId, p_repair: input.repair,
  });
  if (error) return { ok:false, error:error.message };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.ok) return { ok:false, error:'Cloud repair delivery was not committed' };
  return { ok:true, alreadyCommitted:row.already_committed === true, repairId:row.repair_id };
}

export async function processPurchaseReturnAtomic(input: {
  shopId: string;
  returnId: string;
  purchaseId: string;
  deviceId: string;
  reason: string;
  purchase: Purchase;
  lines: Array<{ item_idx: number; product_id: string; qty: number; cost: number; unit_ids?: string[] }>;
}): Promise<{ok:boolean; alreadyCommitted?:boolean; returnId?:string; returnNo?:string; total?:number; purchaseId?:string; error?:string}> {
  if (!supabaseConfigured || !supabase) return { ok:false, error:'Cloud is not configured' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { ok:false, error:'offline' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { ok:false, error:sessionError.message };
  if (!sessionData.session) return { ok:false, error:'Cloud session is not available' };
  if (!input.shopId || !input.returnId || !input.purchaseId || !input.deviceId) return { ok:false, error:'Missing supplier return identifiers' };
  if (!input.lines.length) return { ok:false, error:'Return lines are required' };
  const { data, error } = await supabase.rpc('process_purchase_return_atomic', {
    p_shop_id: input.shopId,
    p_return_id: input.returnId,
    p_purchase_id: input.purchaseId,
    p_device_id: input.deviceId,
    p_reason: input.reason.trim().slice(0, 500),
    p_purchase: input.purchase,
    p_lines: input.lines,
  });
  if (error) return { ok:false, error:error.message };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row?.ok) return { ok:false, error:'Cloud supplier return was not committed' };
  const { data: purchaseBranch } = await supabase.from('purchases').select('branch_id').eq('shop_id', input.shopId).eq('id', input.purchaseId).maybeSingle();
  if (purchaseBranch?.branch_id) { try { await refreshCloudBranchStock(input.shopId, purchaseBranch.branch_id); } catch { /* retry on the next branch refresh */ } }
  return {
    ok:true,
    alreadyCommitted:row.already_committed === true,
    returnId:row.return_id,
    returnNo:row.return_no,
    total:Number(row.total || 0),
    purchaseId:row.purchase_id,
  };
}

export async function syncStateSnapshot(
  state: POSState,
  options: { shopId?: string; expectedRevision?: number } = {},
): Promise<CloudSyncResult> {
  if (!supabaseConfigured || !supabase) return { status: 'disabled' };
  if (typeof navigator !== 'undefined' && !navigator.onLine) return { status: 'offline' };
  const shopId = String(options.shopId || getCloudShopId()).trim();
  if (!shopId) return { status: 'disabled' };
  const currentDeviceId = deviceId();
  if (!currentDeviceId || currentDeviceId.length > MAX_DEVICE_ID_LENGTH) return { status: 'error', message: 'Invalid device identifier' };
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  if (sessionError) return { status: 'error', message: sessionError.message };
  if (!sessionData.session) return { status: 'disabled' };
  const { error: deviceError } = await supabase.rpc('register_pos_device', { p_shop_id: shopId, p_device_id: currentDeviceId });
  if (deviceError) return { status: 'error', message: deviceError.message };
  const expectedRevision = options.expectedRevision ?? getRevision();
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) return { status: 'error', message: 'Invalid expected Cloud snapshot revision.' };
  const cloudState = sanitizeCloudSnapshotState(state);
  const { data, error } = await supabase.rpc('upsert_pos_snapshot', { p_shop_id: shopId, p_device_id: currentDeviceId, p_expected_revision: expectedRevision, p_state: cloudState });
  if (error) return { status: 'error', message: error.message };
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) return { status: 'error', message: 'No sync response received' };
  const revision = Number(row.revision);
  if (!Number.isSafeInteger(revision) || revision < 0) return { status: 'error', message: 'Invalid revision returned by server' };
  if (row.conflict === true) return { status: 'conflict', remoteRevision: revision };
  if (row.ok === true) { setRevision(revision); return { status: 'synced', revision }; }
  return { status: 'error', message: 'Cloud sync was not accepted' };
}

export async function downloadStateSnapshot(): Promise<{ state: POSState; revision: number } | null> {
  if (!supabaseConfigured || !supabase || !getCloudShopId()) return null;
  const { data: sessionData } = await supabase.auth.getSession();
  if (!sessionData.session) return null;
  const { data, error } = await supabase.from('pos_state_snapshots').select('state, revision').eq('shop_id', getCloudShopId()).maybeSingle();
  if (error || !data || !data.state || typeof data.state !== 'object' || Array.isArray(data.state)) return null;
  const revision = Number(data.revision);
  if (!Number.isSafeInteger(revision) || revision < 0) return null;
  setRevision(revision);
  const cloudState = sanitizeCloudSnapshotState(data.state as POSState);
  return { state: cloudState, revision };
}

export async function resolveCloudConflict(): Promise<{ state: POSState; revision: number } | null> { return downloadStateSnapshot(); }