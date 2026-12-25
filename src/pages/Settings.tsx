import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Store, Database, Download, Upload, RotateCcw, Cloud, SlidersHorizontal, Copy,
  CheckCircle2, AlertTriangle, ReceiptText, ShieldCheck, Lock, Eye, EyeOff, MessageCircle,
} from 'lucide-react';
import { usePOS } from '../lib/store';
import { Modal, Field, PageHeading, Badge, Toggle } from '../components/ui';
import {
  isGoogleSyncEnabled, getGoogleScriptUrl, fetchLatestGoogleBackup, getLocalShopId, getDriveShopId, resolveDriveShopId, setExistingDriveShopId as saveExistingDriveShopId, adoptBackupShopId, syncShopMetadataToGoogleDrive,
} from '../lib/driveSync';
import { clearRecoveryKey, decryptBackupEnvelope, getBackupSecurityMessage, getRecoveryKey, hasRecoveryKey, isEncryptedBackupEnvelope, markRecoveryKeyExported, setRecoveryKey, sha256Hex } from '../lib/backupCrypto';
import { applyBackupRestore } from '../lib/restore';
import { downloadBackup, validateBackup } from '../lib/backup';
import { saveVerifiedDesktopFile } from '../lib/desktopFile';
import { queueWrite } from '../lib/offline';
import { ensureCloudShop, getCloudDriveBackupShopId, getCloudShopId, registerDesktopUpdaterDevice, resolveCloudBranchId, seedCloudSnapshotFromVerifiedDriveBackup } from '../lib/cloudSync';
import { areCloudSnapshotStatesEquivalent } from '../lib/cloudShopBindingRecovery';
import { getCloudActivityScope, setCloudActivityScope } from '../lib/cloudActivity';
import { findUnsafeCloudRecordQueueEntry } from '../lib/cloudQueueSafety';
import { getMissingOfflineSaleQueueIds } from '../lib/offlineQueueReconciliation';
import {
  isMissingCloudScopeQueueOperation, isVerifiedDriveCloudRecoveryMarker,
  prepareAdminApprovedRecoveredQueuePayload,
} from '../lib/recoveredQueueRecovery';
import { cacheBranchStock, cacheDefaultBranchId } from '../lib/branchStock';
import { provisionCloudUpdaterAccount, refreshDesktopUpdaterCredentials, signInToCloud, signOutFromCloud } from '../lib/cloudAuth';
import { authorizeLegacyCloudPassword, completeLegacyCloudEmailMagicLink } from '../lib/cloudLegacyAuth';
import { restoreCloudSession, supabase, supabaseConfigured, verifyCloudSessionPersistence } from '../lib/supabase';
import { getMachineIdentity } from '../lib/machine';
import { clearUpdaterCredentialsForRecovery, isUpdaterAuthorizationError } from '../lib/updaterErrors';
import OwnerPhonePairingPanel from '../components/OwnerPhonePairingPanel';
import { uid } from '../lib/utils';
import { idbGetMetaValue, idbDeleteMetaValue, idbPutMetaValue, idbAcknowledgeQueue, idbListQueue, idbLoadState, idbUpdateQueuePayload } from '../lib/db';
import { bindPendingExitBackupCloudShop, isPendingExitBackup, type PendingExitBackup } from '../lib/offlineExitBackup';
import { isValidReceiptLogoDataUrl } from '../lib/receiptBranding';

export default function Settings() {
  const navigate = useNavigate();
  const {
    state, user, updateSettings, resetData, can, changeAdminPin, changeManagedPassword, confirmSensitiveAdmin,
    connectivity, backupMeta, runManualBackup, refreshBackupMeta, setAutoBackupHours, flushOfflineQueue, pendingQueueCount, logAudit,
  } = usePOS();
  const [backupMsg, setBackupMsg] = useState('');
  const [pendingExitBackup, setPendingExitBackup] = useState<PendingExitBackup | null>(null);
  const [pendingExitBackupInvalid, setPendingExitBackupInvalid] = useState(false);
  const [pendingExitBackupMsg, setPendingExitBackupMsg] = useState('');
  const [recoveredQueueHold, setRecoveredQueueHold] = useState<boolean | null>(null);
  const [recoveredQueueCount, setRecoveredQueueCount] = useState(0);
  const [recoveredQueueItems, setRecoveredQueueItems] = useState<Awaited<ReturnType<typeof idbListQueue>>>([]);
  const [recoveredQueueMsg, setRecoveredQueueMsg] = useState('');
  useEffect(() => {
    let active = true;
    void idbGetMetaValue<unknown>('pending_exit_backup').then(value => {
      if (!active) return;
      setPendingExitBackup(isPendingExitBackup(value) ? value : null);
      setPendingExitBackupInvalid(value !== null && !isPendingExitBackup(value));
    }).catch(() => {
      if (active) setPendingExitBackupInvalid(true);
    });
    return () => { active = false; };
  }, []);
  const [autoHours, setAutoHours] = useState(backupMeta.autoBackupHours ?? 24);
  const gEnabled = isGoogleSyncEnabled();
  const [recoveryScope, setRecoveryScope] = useState(() => getDriveShopId() || getCloudShopId() || '');
  const [recoveryScopeReady, setRecoveryScopeReady] = useState(false);
  const [gMsg, setGMsg] = useState('');
  const [gRestoreBusy, setGRestoreBusy] = useState(false);
  const [confirmGoogleRestore, setConfirmGoogleRestore] = useState<{
    state: unknown;
    backedUpAt?: string;
    kind?: string;
    shopId?: string;
    shopPartition?: string;
    shopName?: string;
  } | null>(null);
  const [driveShopId, setDriveShopId] = useState(() => getDriveShopId());
  const [existingDriveShopId, setExistingDriveShopId] = useState('');
  const [shopIdMsg, setShopIdMsg] = useState('');
  const [shopIdCopied, setShopIdCopied] = useState(false);
  const phoneSalesMachine = getMachineIdentity();
  const phoneSalesShopId = getCloudShopId();
  type BranchOption = { id: string; name: string; code: string; is_default: boolean; active: boolean };
  const [branchOptions, setBranchOptions] = useState<BranchOption[]>([]);
  const [selectedBranchId, setSelectedBranchId] = useState(() => state.settings.branchId && state.settings.branchId !== 'local-main' ? state.settings.branchId : '');
  const [branchMsg, setBranchMsg] = useState('Checking branch configuration…');
  const [newBranchName, setNewBranchName] = useState('');
  const [branchCreateMsg, setBranchCreateMsg] = useState('');
  const [branchCloudAuthNeeded, setBranchCloudAuthNeeded] = useState(false);
  const [branchCreateBusy, setBranchCreateBusy] = useState(false);
  const [branchReloadKey, setBranchReloadKey] = useState(0);
  const [transferFromBranch, setTransferFromBranch] = useState('');
  const [transferToBranch, setTransferToBranch] = useState('');
  const [transferProductId, setTransferProductId] = useState('');
  const [transferQty, setTransferQty] = useState('1');
  const [transferUnitCodes, setTransferUnitCodes] = useState('');
  const [transferNote, setTransferNote] = useState('');
  const [transferLines, setTransferLines] = useState<Array<{ product_id: string; qty: number; unit_ids: string[]; label: string }>>([]);
  const [transferMsg, setTransferMsg] = useState('');
  const [transferBusy, setTransferBusy] = useState(false);
  const bindBranchToDevice = useCallback(async (branchId: string, shopId = getCloudShopId()) => {
    if (!shopId || !supabaseConfigured || !supabase || typeof navigator !== 'undefined' && !navigator.onLine) return false;
    if (user?.role !== 'admin' && user?.role !== 'manager') return false;

    // Register this exact machine identity before the database enforces the
    // registered-device ownership/revocation check in set_pos_device_branch.
    const registration = await registerDesktopUpdaterDevice(shopId);
    if (!registration.ok) {
      setBranchMsg(registration.error || 'This POS device could not be registered with the active Cloud shop.');
      return false;
    }

    const { data, error } = await supabase.rpc('set_pos_device_branch', {
      p_shop_id: shopId, p_device_id: phoneSalesMachine.id, p_branch_id: branchId,
    });
    if (error || !data?.ok) {
      setBranchMsg(error?.message || data?.error || 'Could not bind this POS device to the selected branch.');
      return false;
    }
    setBranchMsg('Selected branch saved and this POS device is bound to it.');
    return true;
  }, [user?.role, phoneSalesMachine.id]);
  const createBranch = async () => {
    setBranchCloudAuthNeeded(false);
    const name = newBranchName.trim();
    if (name.length < 2 || name.length > 80) { setBranchCreateMsg('Enter a branch name between 2 and 80 characters.'); return; }
    if (!supabaseConfigured || !supabase) { setBranchCreateMsg('Cloud service is not configured on this POS.'); return; }
    if (typeof navigator !== 'undefined' && !navigator.onLine) { setBranchCreateMsg('Connect to the internet before creating a cloud branch.'); return; }
    const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
    if (sessionError) { setBranchCreateMsg(`Cloud sign-in could not be checked: ${sessionError.message}`); return; }
    if (!sessionData.session) {
      setBranchCloudAuthNeeded(true);
      setBranchCreateMsg('Sign in to Cloud account first.');
      return;
    }
    const membership = await ensureCloudShop(state.settings.shopName || 'Nexfix Shop');
    if (!membership.ok || !membership.shopId) {
      setBranchCreateMsg(membership.error?.toLowerCase().includes('membership')
        ? 'Cloud account is signed in, but this account has no active shop membership. Ask the shop owner to provision the correct Cloud account.'
        : membership.error || 'Could not resolve an active cloud shop for this account.');
      return;
    }
    const shopId = membership.shopId;
    setBranchCreateBusy(true);
    setBranchCreateMsg('Creating branch and generating a unique code…');
    try {
      const { data, error } = await supabase.rpc('create_shop_branch', { p_shop_id: shopId, p_name: name, p_code: null });
      if (error || !data?.ok || !data?.branch?.id) {
        const message = error?.message || data?.error || 'Branch creation failed.';
        if (/permission denied for function create_shop_branch|authentication required|cloud sign-in required/i.test(message)) {
          setBranchCloudAuthNeeded(true);
          setBranchCreateMsg('Sign in to Cloud account first. The cloud session is required to create branches.');
        } else if (/only an admin or manager|active shop membership|not authorized/i.test(message)) {
          setBranchCreateMsg('Cloud account is signed in, but it must have an active Admin or Manager membership for this shop.');
        } else setBranchCreateMsg(message);
        return;
      }
      const created = data.branch as BranchOption;
      const { data: refreshedRows, error: refreshError } = await supabase.from('branches')
        .select('id,name,code,is_default,active').eq('shop_id', shopId).eq('active', true)
        .order('is_default', { ascending: false }).order('name');
      const next = !refreshError && refreshedRows
        ? refreshedRows as BranchOption[]
        : [...branchOptions.filter(item => item.id !== created.id), created];
      setBranchOptions(next);
      try { localStorage.setItem(`nexfix_branches_v1:${shopId}`, JSON.stringify(next)); } catch { /* optional cache */ }
      setSelectedBranchId(created.id);
      updateSettings({ branchId: created.id });
      void bindBranchToDevice(created.id, shopId);
      setNewBranchName('');
      setBranchCreateMsg(`Branch ${created.name} created successfully (code: ${created.code}). Its opening stock is zero; transfer stock from Main to populate it.`);
      setBranchReloadKey(value => value + 1);
    } catch (error) {
      setBranchCreateMsg(error instanceof Error ? error.message : 'Branch creation failed. Please retry while online.');
    } finally { setBranchCreateBusy(false); }
  };

  const addTransferLine = async () => {
    const shopId = getCloudShopId();
    const product = state.products.find(item => item.id === transferProductId);
    const qty = Number(transferQty);
    if (!shopId || !supabase || !product || !transferFromBranch || !Number.isInteger(qty) || qty <= 0) {
      setTransferMsg('Choose source branch and product, then enter a positive whole quantity.'); return;
    }
    if (transferLines.some(line => line.product_id === product.id)) { setTransferMsg('Use one line per product in a transfer.'); return; }
    let unitIds: string[] = [];
    if (product.trackImei || product.trackSerial) {
      const codes = transferUnitCodes.split(/[\n,;]+/).map(value => value.trim().toLowerCase()).filter(Boolean);
      if (codes.length !== qty) { setTransferMsg(`Enter exactly ${qty} IMEI/serial code(s) for this tracked product.`); return; }
      const { data, error } = await supabase.from('inventory_units')
        .select('id,imei,serial').eq('shop_id', shopId).eq('branch_id', transferFromBranch)
        .eq('product_id', product.id).eq('status', 'in_stock');
      if (error) { setTransferMsg(error.message); return; }
      const units = (data || []) as Array<{ id: string; imei: string | null; serial: string | null }>;
      const picked = codes.map(code => units.find(unit => (unit.imei || '').toLowerCase() === code || (unit.serial || '').toLowerCase() === code));
      if (picked.some(unit => !unit) || new Set(picked.map(unit => unit?.id)).size !== qty) {
        setTransferMsg('One or more IMEI/serial codes are not in stock at the source branch. No transfer was added.'); return;
      }
      unitIds = picked.map(unit => unit!.id);
    }
    setTransferLines(previous => [...previous, { product_id: product.id, qty, unit_ids: unitIds, label: product.name }]);
    setTransferMsg(`Added ${product.name} × ${qty}.`);
    setTransferProductId(''); setTransferQty('1'); setTransferUnitCodes('');
  };

  const completeTransfer = async () => {
    const shopId = getCloudShopId();
    if (!shopId || !supabase || !supabaseConfigured || user?.role !== 'admin' && user?.role !== 'manager') {
      setTransferMsg('An online admin/manager session is required to complete transfers.'); return;
    }
    if (!transferFromBranch || !transferToBranch || transferFromBranch === transferToBranch || !transferLines.length) {
      setTransferMsg('Choose different source/destination branches and add at least one line.'); return;
    }
    setTransferBusy(true); setTransferMsg('Completing stock transfer…');
    try {
      const { data, error } = await supabase.rpc('complete_stock_transfer', {
        p_shop_id: shopId, p_transfer_id: uid(), p_from_branch_id: transferFromBranch, p_to_branch_id: transferToBranch,
        p_lines: transferLines.map(({ product_id, qty, unit_ids }) => ({ product_id, qty, unit_ids })),
        p_note: transferNote.trim() || null, p_idempotency_key: uid(),
      });
      if (error || !data?.ok) throw new Error(error?.message || data?.error || 'Stock transfer failed.');
      for (const branchId of [transferFromBranch, transferToBranch]) {
        const { data: stockRows, error: stockError } = await supabase.from('branch_stock')
          .select('product_id,qty').eq('shop_id', shopId).eq('branch_id', branchId);
        if (!stockError && stockRows) cacheBranchStock(branchId, stockRows as Array<{ product_id: string; qty: number | string }>);
      }
      setTransferMsg(`Transfer completed successfully (${transferLines.length} line(s)). Source and destination branch stock was updated atomically.`);
      setTransferLines([]); setTransferNote('');
    } catch (error) {
      setTransferMsg(error instanceof Error ? error.message : 'Stock transfer failed. No partial transfer was committed.');
    } finally { setTransferBusy(false); }
  };

  useEffect(() => {
    let cancelled = false;
    const applyOptions = (rows: BranchOption[], message?: string) => {
      if (cancelled) return;
      setBranchOptions(rows);
      const saved = state.settings.branchId || '';
      const match = rows.find(branch => branch.id === saved && branch.active);
      if (match) {
        setSelectedBranchId(match.id);
        if (user?.role === 'admin' || user?.role === 'manager') void bindBranchToDevice(match.id);
      } else if (rows.length === 1) {
        setSelectedBranchId(rows[0].id);
        if ((user?.role === 'admin' || user?.role === 'manager') && saved !== rows[0].id) updateSettings({ branchId: rows[0].id });
        if (user?.role === 'admin' || user?.role === 'manager') void bindBranchToDevice(rows[0].id);
      } else setSelectedBranchId('');
      setBranchMsg(message || (rows.length === 1
        ? 'Main branch is selected automatically.'
        : rows.length > 1 ? 'Select the branch assigned to this POS device.' : 'No active branch was returned for this shop.'));
    };
    const loadBranches = async () => {
      if (!supabaseConfigured || !supabase) {
        setBranchOptions([]);
        setBranchCloudAuthNeeded(true);
        setBranchMsg('Cloud service is not configured. Branch management needs a Cloud account.');
        return;
      }
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        setBranchCloudAuthNeeded(true);
        const cachedShopId = getCloudShopId();
        let cached: BranchOption[] = [];
        try { cached = JSON.parse(localStorage.getItem(`nexfix_branches_v1:${cachedShopId}`) || '[]') as BranchOption[]; } catch { /* optional cache */ }
        if (cachedShopId && cached.length) applyOptions(cached, 'Offline mode: using the saved branch list. Sign in to Cloud when online to refresh branches.');
        else { setBranchOptions([]); setBranchMsg('Connect to the internet and sign in to Cloud to load branches. Local sales remain available offline.'); }
        return;
      }
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (sessionError) throw new Error(`Cloud session check failed: ${sessionError.message}`);
      if (!sessionData.session) {
        setBranchOptions([]);
        setSelectedBranchId('');
        setBranchCloudAuthNeeded(true);
        setBranchMsg('Sign in to Cloud account first to load the active branch list. Local POS login and local sales remain available.');
        return;
      }
      setBranchCloudAuthNeeded(false);
      const membership = await ensureCloudShop(state.settings.shopName || 'Nexfix Shop');
      if (!membership.ok || !membership.shopId) {
        setBranchOptions([]);
        setSelectedBranchId('');
        setBranchMsg(membership.error?.toLowerCase().includes('membership')
          ? 'Cloud account is signed in, but no active shop membership was found for this account.'
          : membership.error || 'Could not resolve this Cloud account shop.');
        return;
      }
      const shopId = membership.shopId;
      const cacheKey = `nexfix_branches_v1:${shopId}`;
      const { data: ensured, error: ensureError } = await supabase.rpc('ensure_default_branch', { p_shop_id: shopId });
      if (ensureError) throw new Error(ensureError.message);
      if (!ensured?.ok || !ensured?.branch?.id) throw new Error(ensured?.error || 'Could not ensure the Main branch for this shop.');
      const { data, error } = await supabase.from('branches')
        .select('id,name,code,is_default,active')
        .eq('shop_id', shopId).eq('active', true).order('is_default', { ascending: false }).order('name');
      if (error) throw error;
      const rows = (data || []) as BranchOption[];
      const mainBranch = rows.find(branch => branch.is_default);
      if (mainBranch) cacheDefaultBranchId(shopId, mainBranch.id);
      try { localStorage.setItem(cacheKey, JSON.stringify(rows)); } catch { /* cache is optional */ }
      applyOptions(rows);
      const preferred = rows.find(branch => branch.id === state.settings.branchId)?.id
        || rows.find(branch => branch.id === selectedBranchId)?.id
        || (rows.length === 1 ? rows[0].id : '');
      if (preferred) {
        const { data: stockRows, error: stockError } = await supabase.from('branch_stock')
          .select('product_id,qty').eq('shop_id', shopId).eq('branch_id', preferred);
        if (!stockError && stockRows) cacheBranchStock(preferred, stockRows as Array<{ product_id: string; qty: number | string }>);
        else if (!cancelled) setBranchMsg(stockError?.message || 'Branch loaded, but offline stock cache could not be refreshed.');
      }
    };
    void loadBranches().catch(error => {
      if (!cancelled) { setBranchOptions([]); setBranchMsg(error instanceof Error ? error.message : 'Could not load branches. Connect online and retry.'); }
    });
    return () => { cancelled = true; };
  }, [phoneSalesShopId, state.settings.branchId, selectedBranchId, user?.role, updateSettings, phoneSalesMachine.id, bindBranchToDevice, branchReloadKey]);
  const [form, setForm] = useState(() => {
    const { adminPinHash, ...rest } = state.settings;
    void adminPinHash;
    return {
      shopName: rest.shopName || '', tagline: rest.tagline || '', address: rest.address || '', phone: rest.phone || '', email: rest.email || '',
      receiptFooter: rest.receiptFooter || '', taxDefault: rest.taxDefault ?? 0, lowStockDefault: rest.lowStockDefault ?? 5,
      exchangeDays: rest.exchangeDays ?? 7, openingFloat: rest.openingFloat ?? 0, loyaltyPointsPerRs: rest.loyaltyPointsPerRs ?? 0.001, loyaltyPointValue: rest.loyaltyPointValue ?? 20, whatsappReceipts: rest.whatsappReceipts !== false,
      categories: rest.categories, brands: rest.brands, repairWarrantyDays: rest.repairWarrantyDays,
      securityIdleLockEnabled: rest.securityIdleLockEnabled !== false,
      securityIdleMinutes: rest.securityIdleMinutes ?? 10,
      invoiceTitle: rest.invoiceTitle || 'INVOICE', invoiceSubtitle: rest.invoiceSubtitle || rest.tagline || 'COMPUTER & PHONE SHOP',
      invoiceCurrency: rest.invoiceCurrency || 'Rs.', invoiceTaxLabel: rest.invoiceTaxLabel || 'Tax',
      invoiceTerms: rest.invoiceTerms || '', invoiceFooter: rest.invoiceFooter || rest.receiptFooter || 'Thank you for your purchase!',
      invoiceShowTax: rest.invoiceShowTax !== false, taxRegistrationNo: rest.taxRegistrationNo || '', invoicePlaceOfSupply: rest.invoicePlaceOfSupply || '', receiptLogoDataUrl: rest.receiptLogoDataUrl || '', promotions: rest.promotions || [],
    };
  });
  const [pinCur, setPinCur] = useState('');
  const [pinNew, setPinNew] = useState('');
  const [pinConfirm, setPinConfirm] = useState('');
  const [pinMsg, setPinMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [showPins, setShowPins] = useState(false);
  const [securityRole, setSecurityRole] = useState<'admin' | 'cashier'>('admin');
  const [securityUserId, setSecurityUserId] = useState('');
  const [accountNew, setAccountNew] = useState('');
  const [accountConfirm, setAccountConfirm] = useState('');
  const [accountMsg, setAccountMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [recoveryKeyInput, setRecoveryKeyInput] = useState('');
  const [recoveryKeyMsg, setRecoveryKeyMsg] = useState('');
  const [recoveryKeyReady, setRecoveryKeyReady] = useState(() => hasRecoveryKey(recoveryScope));
  useEffect(() => {
    let active = true;
    setRecoveryScopeReady(false);
    void resolveDriveShopId().then(id => {
      if (!active) return;
      setRecoveryScope(id || '');
      setRecoveryScopeReady(true);
    }).catch(error => {
      if (!active) return;
      // Manual encrypted backups use the local Shop Backup ID. Keep its
      // Recovery Key available even when the Cloud-to-Drive lookup is offline.
      const localShopId = getLocalShopId();
      setRecoveryScope(localShopId);
      setRecoveryKeyReady(Boolean(localShopId && hasRecoveryKey(localShopId)));
      setRecoveryScopeReady(false);
      setShopIdMsg(
        'Cloud-to-Drive identity could not be verified. Manual backup Recovery Key remains available for local Shop Backup ID ' +
        localShopId + '. Google Drive actions stay disabled until the mapping is verified. ' +
        (error instanceof Error ? error.message : 'Check the original Shop Backup ID before using Google Drive.')
      );
    });
    return () => { active = false; };
  }, [user?.id, connectivity]);
  useEffect(() => {
    setRecoveryKeyReady(Boolean(recoveryScope && hasRecoveryKey(recoveryScope)));
  }, [recoveryScope]);
  const [recoveryKeyCopied, setRecoveryKeyCopied] = useState(false);
  const recoveryKeyFileRef = useRef<HTMLInputElement>(null);
  const [saved, setSaved] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const receiptLogoFileRef = useRef<HTMLInputElement>(null);
  const [importMsg, setImportMsg] = useState('');
  const [appVersion, setAppVersion] = useState(() => String(import.meta.env.VITE_APP_VERSION || ''));
  const [updateState, setUpdateState] = useState<{status:'idle'|'checking'|'available'|'downloading'|'downloaded'|'not-available'|'error';version?:string;percent?:number;message?:string}>({status:'idle'});
  const [candidateSha, setCandidateSha] = useState('');
  const [candidateDownloadBusy, setCandidateDownloadBusy] = useState(false);
  const [candidateDownloadMsg, setCandidateDownloadMsg] = useState('');
  const [cloudSetupEmail, setCloudSetupEmail] = useState(() => {
    try { return localStorage.getItem('nexfix_cloud_updater_email')?.trim() || ''; } catch { return ''; }
  });
  const [cloudSetupPassword, setCloudSetupPassword] = useState('');
  const [cloudSetupBusy, setCloudSetupBusy] = useState(false);
  const [cloudSetupMsg, setCloudSetupMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [cloudRecoveryBusy, setCloudRecoveryBusy] = useState(false);
  const [cloudRecoveryMsg, setCloudRecoveryMsg] = useState('');
  const [cloudSessionStatus, setCloudSessionStatus] = useState<{ loading: boolean; email?: string; error?: string; shopName?: string }>({ loading: true });
  const [legacyOtpBusy, setLegacyOtpBusy] = useState(false);
  const [legacyOtpMsg, setLegacyOtpMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const desktopApi=(window as Window & {nexfixDesktop?:{isPackaged?:boolean;isPortable?:boolean;getUpdateStatus?:()=>Promise<{supported?:boolean;authorized?:boolean;available?:boolean;version?:string|null;downloading?:boolean}>;getVersion?:()=>Promise<string>;copyText?:(text:string)=>Promise<boolean>;openExternal?:(url:string)=>Promise<boolean>;checkForUpdates?:()=>Promise<{supported?:boolean;available?:boolean;version?:string|null;error?:string}>;downloadAndInstallUpdate?:()=>Promise<{supported?:boolean;started?:boolean;error?:string}>;downloadPrivateCandidate?:(commitSha:string)=>Promise<{ok?:boolean;canceled?:boolean;path?:string;name?:string;version?:string;sourceSha?:string;size?:number;error?:string}>;clearUpdateCredentials?:()=>Promise<unknown>;clearCloudUpdaterDeviceToken?:()=>Promise<{ok?:boolean;error?:string}>;onUpdateEvent?:(listener:(event:{type:string;version?:string;percent?:number;message?:string})=>void)=>(()=>void);onAuthCallback?:(listener:(event:{code:string;flowId?:string})=>void)=>(()=>void)}}).nexfixDesktop;

  const refreshCloudSessionStatus = useCallback(async () => {
    if (!supabaseConfigured || !supabase) {
      setCloudSessionStatus({ loading: false, error: 'Cloud authentication is not configured on this POS.' });
      return;
    }
    const restored = await restoreCloudSession();
    const { data, error } = await supabase.auth.getSession();
    if (!error && data.session) {
      const persistence = await verifyCloudSessionPersistence(data.session.refresh_token);
      if (!persistence.ok) {
        setCloudSessionStatus({ loading: false, error: persistence.error || 'Cloud session persistence could not be verified.' });
        return;
      }
      const membership = await ensureCloudShop();
      let shopName: string | undefined;
      if (membership.ok && membership.shopId) {
        const { data: shop } = await supabase.from('shops').select('name').eq('id', membership.shopId).maybeSingle();
        shopName = typeof shop?.name === 'string' && shop.name.trim() ? shop.name.trim() : undefined;
        setCloudSessionStatus({ loading: false, email: data.session.user.email || undefined, shopName });
      } else {
        setCloudSessionStatus({
          loading: false,
          email: data.session.user.email || undefined,
          error: membership.error?.toLowerCase().includes('membership')
            ? 'No active shop membership. Ask the shop owner to add this user to shop_memberships.'
            : membership.error || 'Could not resolve the Cloud shop membership.',
        });
      }
    } else setCloudSessionStatus({ loading: false, error: restored.error || error?.message || 'Cloud sign-in required once in Settings.' });
  }, []);
  useEffect(() => {
    void refreshCloudSessionStatus();
    if (!supabase) return;
    const { data } = supabase.auth.onAuthStateChange(() => {
      // Auth events can precede durable storage writes. Re-read through the
      // verified restore path instead of optimistically painting green.
      setCloudSessionStatus({ loading: true });
      window.setTimeout(() => { void refreshCloudSessionStatus(); }, 0);
    });
    return () => data.subscription.unsubscribe();
  }, [refreshCloudSessionStatus]);

  useEffect(() => { setAutoHours(backupMeta.autoBackupHours ?? 24); }, [backupMeta.autoBackupHours]);
  useEffect(() => {
    let active = true;
    void Promise.all([idbGetMetaValue('recovery_queue_hold'), idbListQueue()])
      .then(([hold, queue]) => {
        if (!active) return;
        setRecoveredQueueHold(hold === true);
        setRecoveredQueueCount(queue.length);
        setRecoveredQueueItems(queue);
        setRecoveredQueueItems(queue);
      })
      .catch(() => {
        if (!active) return;
        setRecoveredQueueHold(null);
        setRecoveredQueueMsg('Could not verify recovered queue safety status. Do not resume or close POS until local storage is checked.');
      });
    return () => { active = false; };
  }, [pendingQueueCount]);
  useEffect(() => {
    if (!desktopApi) return;
    void desktopApi.getVersion?.().then(v=>{if(v)setAppVersion(v);}).catch(()=>{});
    const unsubscribe=desktopApi.onUpdateEvent?.((event)=>{
      if(event.type==='checking')setUpdateState({status:'checking'});
      else if(event.type==='available')setUpdateState({status:'available',version:event.version});
      else if(event.type==='not-available')setUpdateState({status:'not-available'});
      else if(event.type==='progress')setUpdateState({status:'downloading',percent:Math.max(0,Math.min(100,Number(event.percent||0)))});
      else if(event.type==='downloaded')setUpdateState({status:'downloaded',version:event.version});
      else if(event.type==='error')setUpdateState({status:'error',message:event.message||'The update service could not be reached.'});
    });
    return unsubscribe;
  }, []);
  useEffect(() => {
    if (!desktopApi?.onAuthCallback) return;
    const unsubscribe = desktopApi.onAuthCallback(async ({ code, flowId }) => {
      setLegacyOtpBusy(true);
      setLegacyOtpMsg(null);
      try {
        const result = await completeLegacyCloudEmailMagicLink(code, flowId);
        if (!result.ok) {
          setLegacyOtpMsg({ ok: false, text: result.error || 'Cloud Admin sign-in link could not be completed.' });
          return;
        }
        try { localStorage.setItem('nexfix_cloud_updater_email', cloudSetupEmail.trim().toLowerCase()); } catch { /* optional convenience only */ }
        setLegacyOtpMsg({ ok: true, text: 'Cloud Admin sign-in confirmed. This Windows machine is now authorized for private updates.' });
        setUpdateState({ status: 'idle' });
      } catch (error) {
        setLegacyOtpMsg({ ok: false, text: error instanceof Error ? error.message : 'Cloud Admin sign-in link could not be completed.' });
      } finally {
        setLegacyOtpBusy(false);
      }
    });
    return unsubscribe;
  }, [cloudSetupEmail, desktopApi]);
  const reauthorizeUpdater=async()=>{
    // A stale device token can happen after an older/duplicate installation
    // re-authorizes the same terminal. Drop only the updater token, not the
    // cloud recovery credential or local POS session, then issue one fresh token.
    const cleared = await clearUpdaterCredentialsForRecovery(
      () => desktopApi?.clearUpdateCredentials?.(),
      () => desktopApi?.clearCloudUpdaterDeviceToken?.() || Promise.resolve({ ok: false, error: 'Secure updater token storage is unavailable.' }),
    );
    if (!cleared.ok) return false;
    return refreshDesktopUpdaterCredentials();
  };
  const runUpdateCheck=async()=>{
    const first=await Promise.race([desktopApi?.checkForUpdates?.(),new Promise<{supported?:boolean;available?:boolean;version?:string|null;error?:string}>((_,reject)=>window.setTimeout(()=>reject(new Error('Update check timed out after 35 seconds. Please check your internet connection and try again.')),35000))]);
    if (!first?.error || !isUpdaterAuthorizationError(first.error)) return first;
    const recovered=await reauthorizeUpdater();
    if (!recovered) return first;
    return Promise.race([desktopApi?.checkForUpdates?.(),new Promise<{supported?:boolean;available?:boolean;version?:string|null;error?:string}>((_,reject)=>window.setTimeout(()=>reject(new Error('Update check timed out after 35 seconds. Please check your internet connection and try again.')),35000))]);
  };
  const ensureUpdaterReady=async()=>{
    // The native Windows updater keeps a durable per-device credential in
    // OS-protected storage. Once that credential is present, a normal POS
    // restart/login must not require another cloud Admin authorization.
    const nativeStatus=await desktopApi?.getUpdateStatus?.();
    if(nativeStatus?.authorized) return true;
    return refreshDesktopUpdaterCredentials();
  };
  const checkForAppUpdates=async()=>{if(!desktopApi?.isPackaged){setUpdateState({status:'error',message:'App updates are available in the installed POS only.'});return;}setUpdateState({status:'checking'});const authorized=await ensureUpdaterReady();if(!authorized){setUpdateState({status:'error',message:'Cloud update authorization is not ready. Keep the POS online and sign in with the provisioned Admin account, then try again.'});return;}try{const result=await runUpdateCheck();if(result?.error)setUpdateState({status:'error',message:result.error});else if(result?.available&&result.version)setUpdateState({status:'available',version:result.version});else if(result?.supported===false)setUpdateState({status:'error',message:'App updates are not available in this edition.'});else setUpdateState({status:'not-available'});}catch(error){setUpdateState({status:'error',message:error instanceof Error?error.message:'The update check could not be completed.'});}};
  const provisionCloudUpdater = async () => {    if (cloudSetupBusy) return;
    setCloudSetupBusy(true);
    setCloudSetupMsg(null);
    try {
      const result = await provisionCloudUpdaterAccount(cloudSetupEmail, cloudSetupPassword, form.shopName || state.settings.shopName || 'Nexfix Shop');
      if (!result.ok) {
        setCloudSetupMsg({ ok: false, text: result.error || 'Cloud updater setup could not be completed.' });
        return;
      }
      try { localStorage.setItem('nexfix_cloud_updater_email', cloudSetupEmail.trim().toLowerCase()); } catch { /* optional convenience only */ }
      setCloudSetupPassword('');
      // The updater grant is not itself POS data-sync permission. After the
      // server registers this exact Windows device, separately attempt the
      // strict original-shop recovery check. A mismatch remains local-only.
      const binding = await ensureCloudShop();
      await refreshCloudSessionStatus();
      setCloudSetupMsg({
        ok: true,
        text: binding.ok
          ? 'Windows updates are authorized and this PC’s original Cloud shop binding is verified. POS Cloud Sync can resume.'
          : `Windows updates are authorized, but POS data sync remains safely blocked: ${binding.error || 'The original Cloud shop could not be verified.'}`,
      });
      setUpdateState({ status: 'idle' });
    } catch (error) {
      setCloudSetupMsg({ ok: false, text: error instanceof Error ? error.message : 'Cloud updater setup failed.' });
    } finally {
      setCloudSetupBusy(false);
    }
  };
  const migrateLegacyUpdater = async () => {
    if (legacyOtpBusy) return;
    if (!desktopApi?.isPackaged) {
      setLegacyOtpMsg({ ok: false, text: 'Legacy updater migration is available only in the installed Windows POS.' });
      return;
    }
    const email = cloudSetupEmail.trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      setLegacyOtpMsg({ ok: false, text: 'Enter the provisioned cloud Admin email first.' });
      return;
    }
    setLegacyOtpBusy(true);
    setLegacyOtpMsg(null);
    try {
      const result = await authorizeLegacyCloudPassword(email, cloudSetupPassword);
      if (!result.ok) {
        setLegacyOtpMsg({ ok: false, text: result.error || 'Cloud Admin authorization failed.' });
        return;
      }
      try { localStorage.setItem('nexfix_cloud_updater_email', email); } catch { /* optional convenience only */ }
      setCloudSetupPassword('');
      setLegacyOtpMsg({ ok: true, text: 'Windows PC authorized successfully. Future private updates can now use secure saved credentials without email links.' });
    } catch (error) {
      setLegacyOtpMsg({ ok: false, text: error instanceof Error ? error.message : 'Cloud Admin authorization failed.' });
    } finally {
      setLegacyOtpBusy(false);
    }
  };
  const revokeCurrentUpdaterDevice = async () => {
    if (!(await confirmSensitiveAdmin('revoke this Windows PC updater access'))) { setUpdateState({ status: 'idle', message: 'Administrator confirmation cancelled.' }); return; }
    if (!desktopApi?.isPackaged) {
      setUpdateState({ status: 'error', message: 'Device revocation is available in the installed Windows POS only.' });
      return;
    }
    const shopId = getCloudShopId();
    const deviceId = phoneSalesMachine.id;
    if (!supabase || !supabaseConfigured || !shopId || !deviceId) {
      await desktopApi.clearUpdateCredentials?.();
      await desktopApi.clearCloudUpdaterDeviceToken?.();
      setUpdateState({ status: 'error', message: 'Local updater credentials cleared. Server-side device revocation could not be completed because cloud device identity is unavailable.' });
      return;
    }
    try {
      const { error } = await supabase.rpc('revoke_pos_device', { p_shop_id: shopId, p_device_id: deviceId });
      if (error) throw new Error(error.message || 'Server-side device revocation failed.');
      await desktopApi.clearUpdateCredentials?.();
      await desktopApi.clearCloudUpdaterDeviceToken?.();
      setUpdateState({ status: 'idle', message: 'This Windows PC is revoked for private updates. POS login and Google Drive backup remain unchanged.' });
    } catch (error) {
      setUpdateState({ status: 'error', message: error instanceof Error ? error.message : 'Server-side device revocation failed. No updater credentials were intentionally retained.' });
      await desktopApi.clearUpdateCredentials?.();
      await desktopApi.clearCloudUpdaterDeviceToken?.();
    }
  };
  const updateNow=async()=>{if(desktopApi?.isPortable){setUpdateState({status:'error',message:'Portable edition updates require the installed Setup edition.'});return;}const authorized=await ensureUpdaterReady();if(!authorized){setUpdateState({status:'error',message:'Cloud update authorization is not ready. Keep the POS online and sign in with the provisioned Admin account, then try again.'});return;}setUpdateState({status:'downloading',percent:0});let result=await desktopApi?.downloadAndInstallUpdate?.();if(result?.error&&isUpdaterAuthorizationError(result.error)){const recovered=await reauthorizeUpdater();if(recovered){setUpdateState({status:'downloading',percent:0});result=await desktopApi?.downloadAndInstallUpdate?.();}}if(result?.error)setUpdateState({status:'error',message:result.error});};
  const downloadCandidate = async () => {
    const sha = candidateSha.trim().toLowerCase();
    if (!/^[a-f0-9]{40}$/.test(sha)) { setCandidateDownloadMsg('Enter the full 40-character Git commit SHA.'); return; }
    if (user?.role !== 'admin') { setCandidateDownloadMsg('Private candidate download requires local Admin access.'); return; }
    if (!desktopApi?.isPackaged || desktopApi.isPortable) { setCandidateDownloadMsg('Candidate download is available only in the installed Windows Setup edition.'); return; }
    if (!(await confirmSensitiveAdmin('download a private Windows candidate installer'))) { setCandidateDownloadMsg('Administrator confirmation cancelled.'); return; }
    setCandidateDownloadBusy(true);
    setCandidateDownloadMsg('Checking the private candidate authorization…');
    try {
      let result = await desktopApi.downloadPrivateCandidate?.(sha);
      if (result?.error && isUpdaterAuthorizationError(result.error)) {
        const recovered = await reauthorizeUpdater();
        if (recovered) result = await desktopApi.downloadPrivateCandidate?.(sha);
      }
      if (result?.canceled) {
        setCandidateDownloadMsg('Save cancelled. No installer was saved.');
      } else if (result?.error || !result?.ok) {
        setCandidateDownloadMsg(result?.error || 'Candidate download could not be completed.');
      } else {
        const sizeMb = (Number(result.size || 0) / (1024 * 1024)).toFixed(1);
        setCandidateDownloadMsg('Verified candidate ' + (result.version || '') + ' saved: ' + (result.path || result.name || 'selected folder') + ' (' + sizeMb + ' MB). It was NOT installed.');
      }
    } catch (error) {
      setCandidateDownloadMsg(error instanceof Error ? error.message : 'Private candidate download failed.');
    } finally {
      setCandidateDownloadBusy(false);
    }
  };
  const securityAccounts = state.users.filter(u => u.role === securityRole && u.active);
  useEffect(() => {
    const accounts = state.users.filter(u => u.role === securityRole && u.active);
    const first = accounts[0]?.id || '';
    if (!accounts.some(u => u.id === securityUserId)) setSecurityUserId(first);
  }, [securityRole, state.users, securityUserId]);
  useEffect(() => {
    const s = state.settings;
    if (!s) return;
    setForm(f => ({
      ...f, shopName: s.shopName || f.shopName, tagline: s.tagline || f.tagline, address: s.address || f.address,
      phone: s.phone || f.phone, email: s.email || f.email, receiptFooter: s.receiptFooter || f.receiptFooter,
      taxDefault: s.taxDefault ?? f.taxDefault, lowStockDefault: s.lowStockDefault ?? f.lowStockDefault,
      exchangeDays: s.exchangeDays ?? f.exchangeDays, openingFloat: s.openingFloat ?? f.openingFloat, loyaltyPointsPerRs: s.loyaltyPointsPerRs ?? f.loyaltyPointsPerRs, loyaltyPointValue: s.loyaltyPointValue ?? f.loyaltyPointValue,
      whatsappReceipts: s.whatsappReceipts !== false, invoiceTitle: s.invoiceTitle || f.invoiceTitle,
      invoiceSubtitle: s.invoiceSubtitle || f.invoiceSubtitle, invoiceCurrency: s.invoiceCurrency || f.invoiceCurrency,
      invoiceTaxLabel: s.invoiceTaxLabel || f.invoiceTaxLabel, invoiceTerms: s.invoiceTerms ?? f.invoiceTerms,
      invoiceFooter: s.invoiceFooter || f.invoiceFooter, invoiceShowTax: s.invoiceShowTax !== false,
      taxRegistrationNo: s.taxRegistrationNo ?? f.taxRegistrationNo, invoicePlaceOfSupply: s.invoicePlaceOfSupply ?? f.invoicePlaceOfSupply, receiptLogoDataUrl: s.receiptLogoDataUrl || '', securityIdleLockEnabled: s.securityIdleLockEnabled !== false, securityIdleMinutes: s.securityIdleMinutes ?? f.securityIdleMinutes,
    }));
  }, [state.settings.shopName, state.settings.phone, state.settings.email, state.settings.invoiceTitle, state.settings.invoiceTerms, state.settings.receiptLogoDataUrl, state.settings.securityIdleLockEnabled, state.settings.securityIdleMinutes]);

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setForm(f => ({ ...f, [k]: e.target.type === 'number' ? Number(e.target.value) || 0 : e.target.value }));

  const handleReceiptLogo = async (file?: File) => {
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) { setBackupMsg('Shop logo must be a PNG, JPG or WebP image.'); return; }
    if (file.size > 5 * 1024 * 1024) { setBackupMsg('Shop logo must be 5 MB or smaller.'); return; }
    try {
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, 480 / bitmap.width, 240 / bitmap.height);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('Image processing is not available on this PC.');
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      bitmap.close();
      let dataUrl = canvas.toDataURL('image/png');
      if (!isValidReceiptLogoDataUrl(dataUrl)) {
        const smaller = document.createElement('canvas');
        smaller.width = Math.max(1, Math.round(canvas.width * 0.7));
        smaller.height = Math.max(1, Math.round(canvas.height * 0.7));
        const smallerContext = smaller.getContext('2d');
        if (!smallerContext) throw new Error('Image processing is not available on this PC.');
        smallerContext.drawImage(canvas, 0, 0, smaller.width, smaller.height);
        dataUrl = smaller.toDataURL('image/jpeg', 0.82);
      }
      if (!isValidReceiptLogoDataUrl(dataUrl)) throw new Error('This logo is too detailed to store safely. Please use a smaller PNG/JPG logo.');
      setForm(current => ({ ...current, receiptLogoDataUrl: dataUrl }));
      setBackupMsg('Logo optimized. Press Save changes to apply it to this shop’s bills.');
    } catch (error) { setBackupMsg(error instanceof Error ? error.message : 'Could not read this logo.'); }
    finally { if (receiptLogoFileRef.current) receiptLogoFileRef.current.value = ''; }
  };
  const save = () => {
    const taxDefault = Number(form.taxDefault);
    const lowStockDefault = Number(form.lowStockDefault);
    const exchangeDays = Number(form.exchangeDays);
    const openingFloat = Number(form.openingFloat);
    const loyaltyPointsPerRs = Number(form.loyaltyPointsPerRs);
    const loyaltyPointValue = Number(form.loyaltyPointValue);
    const securityIdleMinutes = Number(form.securityIdleMinutes);
    if (!Number.isFinite(taxDefault) || taxDefault < 0 || taxDefault > 100) return setBackupMsg('Default tax must be between 0% and 100%');
    if (!Number.isFinite(lowStockDefault) || !Number.isInteger(lowStockDefault) || lowStockDefault < 0) return setBackupMsg('Low-stock default must be a whole number of 0 or more');
    if (!Number.isFinite(exchangeDays) || !Number.isInteger(exchangeDays) || exchangeDays < 0) return setBackupMsg('Exchange window must be a whole number of 0 or more days');
    if (!Number.isFinite(openingFloat) || openingFloat < 0) return setBackupMsg('Opening float cannot be negative');
    if (!Number.isFinite(loyaltyPointsPerRs) || loyaltyPointsPerRs < 0 || loyaltyPointsPerRs > 10) return setBackupMsg('Loyalty points per Rs must be between 0 and 10');
    if (!Number.isFinite(loyaltyPointValue) || loyaltyPointValue < 0) return setBackupMsg('Loyalty point value cannot be negative');
    if (!Number.isFinite(securityIdleMinutes) || !Number.isInteger(securityIdleMinutes) || securityIdleMinutes < 1 || securityIdleMinutes > 1440) return setBackupMsg('Idle lock must be between 1 minute and 24 hours');
    const promotions = (form.promotions || []).map(p => ({ ...p, name: p.name.trim(), category: p.category.trim(), discountPct: Number(p.discountPct) }));
    if (promotions.some(p => !p.name || !p.category || !Number.isFinite(p.discountPct) || p.discountPct <= 0 || p.discountPct > 100 || (p.startDate && p.endDate && p.endDate < p.startDate))) return setBackupMsg('Check promotion name, category, discount (1–100%) and dates');
    setBackupMsg('');
    const nextSettings = { ...form, taxDefault, lowStockDefault, exchangeDays, openingFloat, loyaltyPointsPerRs, loyaltyPointValue, securityIdleLockEnabled: form.securityIdleLockEnabled !== false, securityIdleMinutes, promotions };
    // updateSettings() owns the authenticated Drive metadata sync. Do not
    // call syncShopMetadataToGoogleDrive(nextSettings) here: nextSettings is
    // the Settings object itself, not { settings: nextSettings }, and sending
    // that shape would make the metadata sync fall back to "Shop" / blank
    // values and overwrite the real Drive shop details.
    updateSettings(nextSettings);
    setSaved(true); setTimeout(() => setSaved(false), 2000);
  };
  const num = (k: 'taxDefault' | 'lowStockDefault' | 'exchangeDays' | 'openingFloat' | 'loyaltyPointsPerRs' | 'loyaltyPointValue' | 'securityIdleMinutes') => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm(f => ({ ...f, [k]: Number(e.target.value.replace(/[^\d.]/g, '')) || 0 }));

  const copyShopBackupId = async () => {
    const id = getLocalShopId();
    if (!id) return setShopIdMsg('Shop Backup ID is not available in this browser.');
    try {
      await navigator.clipboard.writeText(id);
      setDriveShopId(id);
      setShopIdCopied(true);
      setShopIdMsg('Shop Backup ID copied.');
      window.setTimeout(() => setShopIdCopied(false), 2000);
    } catch {
      setShopIdMsg('Copy failed. Select and copy the ID manually.');
    }
  };

  const useExistingShopBackupId = async () => {
    if (!(await confirmSensitiveAdmin('Shop Backup ID reconnect'))) { setShopIdMsg('Administrator confirmation cancelled.'); return; }
    const result = saveExistingDriveShopId(existingDriveShopId);
    if (!result.ok) {
      setShopIdMsg(result.error || 'Invalid Shop Backup ID');
      return;
    }
    const id = getLocalShopId();
    setDriveShopId(id);
    setRecoveryScope(id);
    setRecoveryScopeReady(true);
    setRecoveryKeyReady(hasRecoveryKey(id));
    setExistingDriveShopId('');
    setShopIdMsg('Existing Shop Backup ID saved. This browser will use that shop partition for Google Drive backup and restore.');
  };

  const submitManagedPassword = async () => {
    setAccountMsg(null);
    if (!(await confirmSensitiveAdmin('managed account password change'))) return;
    if (!securityUserId) return setAccountMsg({ ok: false, text: 'No active ' + securityRole + ' account is available' });
    if (accountNew.length < 12) return setAccountMsg({ ok: false, text: 'Password must be at least 12 characters' });
    if (accountNew !== accountConfirm) return setAccountMsg({ ok: false, text: 'Passwords do not match' });
    const res = await changeManagedPassword(securityUserId, accountNew);
    if (!res.ok) return setAccountMsg({ ok: false, text: res.error || 'Failed to update login password' });
    setAccountMsg({ ok: true, text: (securityRole === 'admin' ? 'Admin' : 'Cashier') + ' login password updated' });
    setAccountNew(''); setAccountConfirm('');
  };
  const submitPin = async () => {
    setPinMsg(null);
    if (!(await confirmSensitiveAdmin('admin unlock password change'))) { setPinMsg({ ok: false, text: 'Administrator confirmation cancelled.' }); return; }
    if (pinNew !== pinConfirm) return setPinMsg({ ok: false, text: 'New passwords do not match' });
    const res = changeAdminPin(pinCur, pinNew);
    if (!res.ok) return setPinMsg({ ok: false, text: res.error || 'Failed to update password' });
    setPinMsg({ ok: true, text: 'Admin unlock PIN updated' });
    setPinCur(''); setPinNew(''); setPinConfirm('');
  };

  const onImport = async (files: File[]) => {
    if (!user || user.role !== 'admin') {
      setImportMsg('Backup restore requires admin access');
      return;
    }
    if (!files.length) return;
    if (!(await confirmSensitiveAdmin('local backup restore'))) { setImportMsg('Administrator confirmation cancelled.'); return; }
    if (!window.confirm('Import this backup? Current local POS data will be replaced. A safety checkpoint will be created first.')) return;

    const readFile = (file: File) => new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Could not read backup file: ' + file.name));
      reader.readAsText(file);
    });

    const importBackupFiles = async () => {
      setImportMsg('Validating backup and creating safety checkpoint…');
      const texts = new Map<string, string>();
      for (const file of files) texts.set(file.name, await readFile(file));

      // A downloaded RECOVERY_KEY.txt can be selected together with the backup.
      // The imported key is temporary until validation, decryption and restore
      // succeed; every failure in that flow restores the previous scoped key.
      let importedRecoveryKey: string | undefined;
      let importedRecoveryKeyScope = recoveryScope;
      for (const [name, text] of texts) {
        if (!name.toLowerCase().includes('recovery_key') && !text.includes('NEXFIX POS - RECOVERY KEY')) continue;
        const match = text.match(/^Recovery Key:\s*([A-Za-z0-9_-]{43})\s*$/m);
        if (match) {
          importedRecoveryKey = match[1];
          const shopMatch = text.match(/^Shop Backup ID(?: Copy)?:\s*([A-Za-z0-9._:-]{1,100})\s*$/m);
          if (shopMatch) importedRecoveryKeyScope = shopMatch[1].trim();
          break;
        }
      }
      const previousRecoveryKey = getRecoveryKey(importedRecoveryKeyScope);
      let importedRecoveryKeyApplied = false;
      let parsed: unknown;
      let candidate: Record<string, unknown> | null = null;
      const adoptImportedShop = (shopId: unknown) => {
        if (typeof shopId !== 'string' || !shopId.trim()) throw new Error('Backup does not contain a valid Shop Backup ID.');
        const result = adoptBackupShopId(shopId);
        if (!result.ok) throw new Error(result.error || 'Could not connect this PC to the backup shop.');
        setRecoveryScope(shopId.trim());
        setRecoveryScopeReady(true);
      };
      const rollbackImportedRecoveryKey = (error: unknown): never => {
        if (importedRecoveryKey && importedRecoveryKeyApplied && importedRecoveryKey !== previousRecoveryKey) {
          const rollback = previousRecoveryKey
            ? setRecoveryKey(previousRecoveryKey, importedRecoveryKeyScope)
            : clearRecoveryKey(importedRecoveryKeyScope);
          setRecoveryKeyReady(Boolean(previousRecoveryKey && rollback.ok));
          if (!rollback.ok) {
            const originalMessage = error instanceof Error ? error.message : 'Restore failed';
            throw new Error(originalMessage + '. The previous Recovery Key could not be restored: ' + (rollback.error || 'Recovery Key storage failed.'));
          }
        }
        throw error;
      };

      try {
        if (importedRecoveryKey) {
          const result = setRecoveryKey(importedRecoveryKey, importedRecoveryKeyScope);
          if (!result.ok) throw new Error(result.error || 'Invalid Recovery Key file.');
          importedRecoveryKeyApplied = true;
        }

        const jsonCandidates = files
          .filter(file => file.name.toLowerCase().endsWith('.json'))
          .map(file => texts.get(file.name) || '')
          .filter(value => value.trim());
        const firstJson = jsonCandidates[0] || Array.from(texts.values()).find(value => value.trim());
        if (!firstJson) throw new Error('Backup file is empty.');
        try { parsed = JSON.parse(firstJson); } catch { throw new Error('Backup file is not valid JSON. Select the .json backup or multipart manifest together with its .part files.'); }

        let restoreInput: unknown = parsed;
        candidate = parsed as Record<string, unknown> | null;

        // Google Drive encrypted single-file backup: {_meta, payload: AES envelope}.
        if (candidate && typeof candidate === 'object' && candidate._meta && candidate.payload) {
          const meta = candidate._meta as Record<string, unknown>;
          if (meta.encrypted === true && isEncryptedBackupEnvelope(candidate.payload)) {
            const decrypted = await decryptBackupEnvelope(candidate.payload);
            restoreInput = validateBackup(decrypted) ? decrypted : { __nexfixCloudSafe: true, state: decrypted };
          }
        // Google Drive multipart backup: select the manifest plus all .partNNN files.
        } else if (candidate && typeof candidate === 'object' && candidate.encrypted === true && Array.isArray(candidate.partNames)) {
          const manifest = candidate as {
            encrypted: boolean; shopId?: string; shopPartition?: string; backupId?: string;
            totalBytes?: number; parts?: number; totalParts?: number; partNames: string[]; sha256?: string;
          };
          const expectedParts = Number(manifest.parts ?? manifest.totalParts);
          if (!manifest.backupId || !Number.isInteger(expectedParts) || expectedParts < 1
            || manifest.partNames.length !== expectedParts || !manifest.sha256) {
            throw new Error('Invalid multipart backup manifest.');
          }
          const chunks = manifest.partNames.map(name => texts.get(name));
          if (chunks.some(chunk => typeof chunk !== 'string')) throw new Error('Multipart restore requires the manifest and every listed .part file.');
          const rawPayload = chunks.join('');
          if (new TextEncoder().encode(rawPayload).byteLength !== Number(manifest.totalBytes)) throw new Error('Multipart backup size verification failed.');
          if (await sha256Hex(rawPayload) !== manifest.sha256) throw new Error('Multipart backup integrity check failed. Restore was cancelled.');
          let envelope: unknown;
          try { envelope = JSON.parse(rawPayload); } catch { throw new Error('Multipart encrypted payload is not valid JSON.'); }
          if (!isEncryptedBackupEnvelope(envelope)) throw new Error('Multipart encrypted backup envelope is invalid.');
          const decrypted = await decryptBackupEnvelope(envelope);
          restoreInput = validateBackup(decrypted) ? decrypted : { __nexfixCloudSafe: true, state: decrypted };
        } else if (isEncryptedBackupEnvelope(parsed)) {
          const decrypted = await decryptBackupEnvelope(parsed);
          restoreInput = validateBackup(decrypted) ? decrypted : { __nexfixCloudSafe: true, state: decrypted };
        }

        const restoreHoldSaved = await idbPutMetaValue('recovery_queue_hold', true);
        if (!restoreHoldSaved) throw new Error('Could not pause Cloud sync safely. Restore was cancelled.');
        if (!(await idbDeleteMetaValue('verified_drive_cloud_recovery', 'strict'))) {
          throw new Error('Could not clear the previous Drive recovery approval marker. Restore was cancelled.');
        }
        // Wait for any queue flush that started before the hold was written.
        await flushOfflineQueue();
        await applyBackupRestore(state, restoreInput);
      } catch (error) {
        rollbackImportedRecoveryKey(error);
      }

      if (importedRecoveryKey) setRecoveryKeyReady(true);

      // Bind a recovered PC to the imported shop only after the restore has
      // been fully validated, decrypted, persisted, and checkpoint-cleared.
      if (isEncryptedBackupEnvelope(parsed)) {
        adoptImportedShop(parsed.shopId);
      } else if (candidate && typeof candidate === 'object' && candidate._meta && candidate.payload
        && (candidate._meta as Record<string, unknown>).encrypted === true
        && isEncryptedBackupEnvelope(candidate.payload)) {
        adoptImportedShop(candidate.payload.shopId);
      } else if (candidate && typeof candidate === 'object' && candidate.encrypted === true
        && Array.isArray(candidate.partNames)) {
        let importedEnvelope: unknown = null;
        try {
          const importedRaw = (candidate.partNames as string[]).map(name => texts.get(name) || '').join('');
          importedEnvelope = JSON.parse(importedRaw);
        } catch {
          importedEnvelope = null;
        }
        if (isEncryptedBackupEnvelope(importedEnvelope)) adoptImportedShop(importedEnvelope.shopId);
      }

      await queueWrite('backup_restore', { materializeOfflineSales: false });
      setImportMsg('Backup restored safely. Reloading…');
      window.setTimeout(() => window.location.reload(), 450);
    };

    const root = typeof document !== 'undefined' ? document.documentElement : null;
    const wasInert = root?.inert === true;
    if (root) root.inert = true;
    void importBackupFiles().catch(async error => {
      const message = error instanceof Error ? error.message : 'Restore failed';
      setImportMsg(message);
      try {
        const [hold, queue] = await Promise.all([idbGetMetaValue('recovery_queue_hold'), idbListQueue()]);
        setRecoveredQueueHold(hold === true);
        setRecoveredQueueCount(queue.length);
        setRecoveredQueueItems(queue);
      } catch {
        setRecoveredQueueHold(null);
      }
      window.setTimeout(() => setImportMsg(''), 5000);
    }).finally(() => {
      if (root) root.inert = wasInert;
    });
  };

  const resolveRecoveredCloudAdminScope = async (): Promise<{ ok: true; shopId: string; userId: string } | { ok: false; error: string }> => {
    if (user?.role !== 'admin') return { ok: false, error: 'Only the local shop Admin can approve recovered Cloud operations.' };
    const shop = await ensureCloudShop('Nexfix Shop');
    if (!shop.ok || !shop.shopId || !shop.userId) return { ok: false, error: shop.error || 'The current Cloud shop identity could not be verified.' };
    if (shop.role !== 'admin' || getCloudShopId() !== shop.shopId) {
      return { ok: false, error: 'Sign in as an Admin of the already recovered Cloud shop. No queue identity was changed.' };
    }
    await setCloudActivityScope({ shopId: shop.shopId, userId: shop.userId });
    const activeScope = getCloudActivityScope();
    if (activeScope?.shopId !== shop.shopId || activeScope?.userId !== shop.userId) {
      return { ok: false, error: 'The active Cloud sync identity does not match the verified Admin session.' };
    }
    return { ok: true, shopId: shop.shopId, userId: shop.userId };
  };

  const verifyDriveRecoveryAdminContext = async (): Promise<
    | { ok: true; shopId: string; userId: string; deviceId: string; marker: import('../lib/recoveredQueueRecovery').VerifiedDriveCloudRecoveryMarker }
    | { ok: false; error: string }
  > => {
    const scope = await resolveRecoveredCloudAdminScope();
    if (!scope.ok) return scope;
    const [hold, markerValue] = await Promise.all([
      idbGetMetaValue<unknown>('recovery_queue_hold'),
      idbGetMetaValue<unknown>('verified_drive_cloud_recovery'),
    ]);
    if (hold !== true) return { ok: false, error: 'The recovered queue is not on its required Admin-review hold.' };
    if (!isVerifiedDriveCloudRecoveryMarker(markerValue) || markerValue.shopId !== scope.shopId) {
      return { ok: false, error: 'A verified Drive-to-Cloud snapshot recovery is required before re-attributing old queue records.' };
    }
    if (getDriveShopId() !== markerValue.driveShopId) {
      return { ok: false, error: 'The current Shop Backup ID does not match the verified Drive recovery marker.' };
    }
    const mapping = await getCloudDriveBackupShopId(scope.shopId);
    if (!mapping.ok || (mapping.shopId ? mapping.shopId !== markerValue.driveShopId : markerValue.driveShopId !== scope.shopId)) {
      return { ok: false, error: mapping.error || 'The original Cloud shop is not mapped to this exact Drive Shop Backup ID.' };
    }
    if (!supabase) return { ok: false, error: 'Cloud connection is unavailable.' };
    const deviceId = getMachineIdentity().id.trim();
    if (!deviceId) return { ok: false, error: 'This Windows PC has no stable device identity.' };
    const [memberships, devices, snapshot] = await Promise.all([
      supabase.from('shop_memberships').select('shop_id,role,active')
        .eq('user_id', scope.userId).eq('active', true).limit(2),
      supabase.from('pos_devices').select('shop_id,user_id,device_id,revoked_at')
        .eq('user_id', scope.userId).eq('device_id', deviceId).is('revoked_at', null).limit(2),
      supabase.from('pos_state_snapshots').select('revision,state').eq('shop_id', scope.shopId).maybeSingle(),
    ]);
    if (memberships.error || devices.error || snapshot.error) {
      return { ok: false, error: 'The Cloud Admin membership, Windows registration, or Cloud snapshot could not be verified.' };
    }
    if (!memberships.data || memberships.data.length !== 1 || memberships.data[0].shop_id !== scope.shopId
      || memberships.data[0].role !== 'admin' || memberships.data[0].active !== true) {
      return { ok: false, error: 'The signed-in Cloud account must have exactly one active Admin membership for the recovered shop.' };
    }
    if (!devices.data || devices.data.length !== 1 || devices.data[0].shop_id !== scope.shopId
      || devices.data[0].user_id !== scope.userId || devices.data[0].device_id !== deviceId || devices.data[0].revoked_at !== null) {
      return { ok: false, error: 'This Windows PC must have exactly one active registration for the current Cloud Admin account and recovered shop.' };
    }
    if (!snapshot.data || !Number.isSafeInteger(Number(snapshot.data.revision))
      || Number(snapshot.data.revision) < markerValue.revision) {
      return { ok: false, error: 'The verified Cloud snapshot revision is missing or older than the Drive recovery proof.' };
    }
    if (Number(snapshot.data.revision) > markerValue.revision) {
      const localState = await idbLoadState();
      if (!localState || !areCloudSnapshotStatesEquivalent(snapshot.data.state, localState)) {
        return {
          ok: false,
          error: 'The Cloud snapshot changed after Drive recovery and no longer matches this PC’s local POS data. Keep recovered operations paused and review the newer Cloud snapshot before continuing.',
        };
      }
    }
    return { ok: true, shopId: scope.shopId, userId: scope.userId, deviceId, marker: markerValue };
  };

  const verifyRecoveredSaleHasNoCloudDuplicate = async (
    operation: Awaited<ReturnType<typeof idbListQueue>>[number],
    shopId: string,
    onlyAdminApprovedRecovery = false,
  ): Promise<void> => {
    if (operation.type !== 'sale_create') return;
    let parsed: { saleId?: unknown; input?: { clientBillNo?: unknown; branchId?: unknown } };
    try {
      parsed = JSON.parse(operation.payload) as typeof parsed;
    } catch {
      throw new Error('The recovered Sale payload is malformed; it remains paused for manual review.');
    }
    const saleId = typeof parsed.saleId === 'string' ? parsed.saleId.trim() : '';
    const clientBillNo = typeof parsed.input?.clientBillNo === 'string' ? parsed.input.clientBillNo.trim() : '';
    const originalBranchId = typeof parsed.input?.branchId === 'string' ? parsed.input.branchId.trim() : '';
    const recoveryApproval = (parsed as typeof parsed & { recoveryApproval?: { kind?: unknown } }).recoveryApproval;
    if (onlyAdminApprovedRecovery && recoveryApproval?.kind !== 'verified_drive_restore_admin_approval') return;
    if (!saleId || !clientBillNo || !originalBranchId || operation.id !== `sale:${saleId}`) {
      throw new Error('The recovered Sale has no verified original offline bill number. It remains paused for manual review.');
    }
    if (!supabase) throw new Error('Cloud is unavailable; duplicate Sale check could not run. The operation remains paused.');
    const { data: activeBranches, error: branchesError } = await supabase.from('branches')
      .select('id,is_default,active').eq('shop_id', shopId).eq('active', true);
    if (branchesError || !activeBranches?.length) {
      throw new Error('The original Sale branch could not be verified in Cloud. The recovered operation remains paused.');
    }
    const originalBranch = originalBranchId === 'local-main'
      ? (activeBranches.length === 1 ? activeBranches[0] : null)
      : activeBranches.find(branch => branch.id === originalBranchId) || null;
    if (!originalBranch) {
      throw new Error('The original Sale branch is missing or ambiguous in this Cloud shop. Keep the operation paused for manual branch review.');
    }
    const currentDeviceBranch = await resolveCloudBranchId(shopId, originalBranchId);
    if (!currentDeviceBranch.ok || currentDeviceBranch.branchId !== originalBranch.id) {
      throw new Error('This PC is not assigned to the original Sale branch. Reassigning or uploading this Sale to another branch is blocked.');
    }
    const normalizedBillNo = clientBillNo.toUpperCase();
    const sameOriginalBranch = (candidateBranchId: string) => candidateBranchId === originalBranchId
      || candidateBranchId === originalBranch.id
      || (activeBranches.length === 1 && candidateBranchId === 'local-main');
    const [localState, pendingQueue] = await Promise.all([idbLoadState(), idbListQueue()]);
    if (!localState) throw new Error('Local POS data could not be read for duplicate Sale review. The recovered queue remains paused.');
    const localDuplicates = localState.sales.filter(sale => sale.id !== saleId
      && sameOriginalBranch(sale.branchId || localState.settings.branchId || 'local-main')
      && [sale.clientBillNo, sale.billNo].some(value =>
        typeof value === 'string' && value.trim().toUpperCase() === normalizedBillNo));
    if (localDuplicates.length > 0) {
      const ids = localDuplicates.slice(0, 3).map(sale => `${sale.billNo} (Sale ID ${sale.id})`).join('; ');
      throw new Error(`Possible local duplicate detected: offline bill ${clientBillNo} already belongs to another local Sale: ${ids}. Keep the recovered operation paused for manual reconciliation.`);
    }
    const queuedDuplicates = pendingQueue.filter(other => {
      if (other.type !== 'sale_create' || other.id === operation.id) return false;
      try {
        const value = JSON.parse(other.payload) as {
          input?: { clientBillNo?: unknown; branchId?: unknown };
          cloudScope?: { shopId?: unknown; userId?: unknown } | null;
        };
        const queuedShopId = value.cloudScope?.shopId;
        const queuedBranchId = typeof value.input?.branchId === 'string' ? value.input.branchId.trim() : '';
        if (typeof queuedShopId === 'string' && queuedShopId !== shopId) return false;
        return sameOriginalBranch(queuedBranchId)
          && typeof value.input?.clientBillNo === 'string'
          && value.input.clientBillNo.trim().toUpperCase() === normalizedBillNo;
      } catch {
        return false;
      }
    });
    if (queuedDuplicates.length > 0) {
      const ids = queuedDuplicates.slice(0, 3).map(other => other.id).join(', ');
      throw new Error(`Possible queued duplicate detected: offline bill ${clientBillNo} appears in another pending Sale operation (${ids}). Keep both operations paused for manual reconciliation.`);
    }
    const [offlineBillMatches, cloudBillMatches] = await Promise.all([
      supabase.from('sales').select('id,bill_no,client_bill_no')
        .eq('shop_id', shopId).eq('branch_id', originalBranch.id).eq('client_bill_no', clientBillNo).limit(2),
      supabase.from('sales').select('id,bill_no,client_bill_no')
        .eq('shop_id', shopId).eq('bill_no', clientBillNo).limit(2),
    ]);
    if (offlineBillMatches.error || cloudBillMatches.error) {
      throw new Error('Cloud could not verify whether this offline bill number was already committed. The operation remains paused; do not resume until the duplicate check succeeds.');
    }
    const existing = [...(offlineBillMatches.data || []), ...(cloudBillMatches.data || [])]
      .filter(row => row.id !== saleId);
    const unique = Array.from(new Map(existing.map(row => [row.id, row])).values());
    if (unique.length > 0) {
      const details = unique.slice(0, 3).map(row => `${row.bill_no} (Sale ID ${row.id})`).join('; ');
      throw new Error(`Possible duplicate detected: offline bill ${clientBillNo} already exists in Cloud under a different Sale ID: ${details}. Keep this operation paused and manually reconcile the Cloud sale before continuing.`);
    }
  };

  const approveRecoveredQueueOperation = async (operation: Awaited<ReturnType<typeof idbListQueue>>[number]) => {
    if (operation.type !== 'sale_create' && operation.type !== 'purchase_receive') return;
    try {
      const context = await verifyDriveRecoveryAdminContext();
      if (!context.ok) throw new Error(context.error);
      const stateNow = await idbLoadState();
      if (!stateNow) throw new Error('The restored local POS data could not be read.');
      const candidate = prepareAdminApprovedRecoveredQueuePayload({
        operation, state: stateNow, scope: { shopId: context.shopId, userId: context.userId },
        marker: context.marker, currentDeviceId: context.deviceId, approvedAt: new Date().toISOString(),
      });
      if (!candidate.ok) throw new Error(candidate.error);
      await verifyRecoveredSaleHasNoCloudDuplicate(operation, context.shopId);
      const label = operation.type === 'sale_create' ? 'offline Sale' : 'processed GRN';
      if (!(await confirmSensitiveAdmin(`approve recovered ${label} ${operation.id} for Cloud shop ${context.shopId}`))) {
        setRecoveredQueueMsg('Admin confirmation cancelled. The operation remains unchanged and paused.');
        return;
      }
      const approved = window.confirm(
        `This will attach ${label} ${operation.id} to Cloud shop ${context.shopId} under the currently signed-in Cloud Admin account. The original Cloud user identity cannot be reconstructed. Check that no other POS installation is still syncing this shop, and check Cloud for this exact ID. Cloud idempotency protects the same ID, but it cannot automatically detect a similar transaction saved under a different ID; if one exists, cancel and request manual review. Nothing is uploaded by this approval; it remains paused until you separately choose Review & resume. Continue?`
      );
      if (!approved) {
        setRecoveredQueueMsg('Recovery approval cancelled. The operation remains unchanged and paused.');
        return;
      }

      const latestContext = await verifyDriveRecoveryAdminContext();
      if (!latestContext.ok) throw new Error(latestContext.error);
      if (latestContext.shopId !== context.shopId || latestContext.userId !== context.userId
        || latestContext.deviceId !== context.deviceId
        || latestContext.marker.revision !== context.marker.revision
        || latestContext.marker.driveShopId !== context.marker.driveShopId) {
        throw new Error('The verified Cloud shop, Windows device, or Drive recovery proof changed during approval. No queue item was changed.');
      }
      const [latestState, latestQueue] = await Promise.all([idbLoadState(), idbListQueue()]);
      const latestOperation = latestQueue.find(item => item.id === operation.id);
      if (!latestState || !latestOperation || latestOperation.type !== operation.type
        || !('payload' in latestOperation) || !('payload' in operation) || latestOperation.payload !== operation.payload) {
        throw new Error('The pending operation changed during approval. Refresh Settings and review it again.');
      }
      const finalCandidate = prepareAdminApprovedRecoveredQueuePayload({
        operation: latestOperation, state: latestState,
        scope: { shopId: latestContext.shopId, userId: latestContext.userId },
        marker: latestContext.marker, currentDeviceId: latestContext.deviceId, approvedAt: new Date().toISOString(),
      });
      if (!finalCandidate.ok) throw new Error(finalCandidate.error);
      await verifyRecoveredSaleHasNoCloudDuplicate(latestOperation, latestContext.shopId);
      const saved = await idbUpdateQueuePayload(operation.id, operation.type, operation.payload, finalCandidate.payload);
      if (!saved) throw new Error('The queue identity update could not be saved safely. The original operation remains pending.');
      logAudit('RECOVERY_QUEUE_SCOPE_APPROVED', 'Recovery Queue',
        `Admin approved recovered ${label} ${operation.id} for verified Cloud shop ${context.shopId}; original Cloud user identity was unavailable.`);
      const refreshed = await idbListQueue();
      setRecoveredQueueItems(refreshed);
      setRecoveredQueueCount(refreshed.length);
      setRecoveredQueueHold(true);
      setRecoveredQueueMsg(`${label} ${operation.id} is now scoped to the verified Cloud shop under the current Admin approval. It has NOT been uploaded; review the remaining queue, then choose Review & resume.`);
    } catch (error) {
      setRecoveredQueueMsg(error instanceof Error ? error.message : 'Could not approve this recovered operation. It remains paused.');
    }
  };

  const resumeRecoveredQueue = async () => {
    if (user?.role !== 'admin') {
      setRecoveredQueueMsg('Only the shop Admin can resume recovered Cloud operations.');
      return;
    }
    try {
      const scope = await resolveRecoveredCloudAdminScope();
      if (!scope.ok) throw new Error(scope.error);
      if (await idbGetMetaValue<unknown>('recovery_queue_hold') !== true) {
        throw new Error('The recovered queue is not on its required Admin-review hold.');
      }
      const [initialQueue, initialState] = await Promise.all([idbListQueue(), idbLoadState()]);
      if (!initialState) throw new Error('The restored local POS data could not be read safely.');
      const missingSaleIds = getMissingOfflineSaleQueueIds(initialState, initialQueue);
      const needsDriveRecoveryProof = initialQueue.some(operation =>
        operation.type === 'state_write' || operation.type === 'backup' || operation.type === 'custom'
      );
      if (needsDriveRecoveryProof) {
        const proof = await verifyDriveRecoveryAdminContext();
        if (!proof.ok) {
          throw new Error(`Restored POS snapshot changes are still held. ${proof.error}`);
        }
      }
      if (missingSaleIds.length > 0) {
        const recoveryContext = await verifyDriveRecoveryAdminContext();
        if (!recoveryContext.ok) {
          throw new Error(`${missingSaleIds.length} offline Sale record(s) are not yet in the queue. ${recoveryContext.error}`);
        }
        if (!(await confirmSensitiveAdmin(`prepare ${missingSaleIds.length} restored offline Sale record(s) for verified Cloud shop ${scope.shopId}`))) {
          setRecoveredQueueMsg('Admin confirmation cancelled. Missing offline Sale records were not added to the queue.');
          return;
        }
        const ids = missingSaleIds.slice(0, 8).join(', ');
        const approved = window.confirm(
          `Prepare ${missingSaleIds.length} offline Sale record(s) from the verified Drive restore for Cloud shop ${scope.shopId}? IDs: ${ids}${missingSaleIds.length > 8 ? ', …' : ''}. This records the current Cloud Admin as the recovery uploader; it does not upload anything yet. Continue only after confirming that no other POS installation is still syncing this shop.`
        );
        if (!approved) {
          setRecoveredQueueMsg('Offline Sale queue preparation cancelled. No queue entries were changed.');
          return;
        }
        const refreshedContext = await verifyDriveRecoveryAdminContext();
        if (!refreshedContext.ok || refreshedContext.shopId !== scope.shopId || refreshedContext.userId !== scope.userId) {
          throw new Error(refreshedContext.ok ? 'The Cloud Admin identity changed during review.' : refreshedContext.error);
        }
        await queueWrite('recovered_queue_reconcile', { enqueueSnapshot: false, materializeOfflineSales: true });
      }

      const queue = await idbListQueue();
      setRecoveredQueueCount(queue.length);
      setRecoveredQueueItems(queue);
      const quarantinedDeletes = queue.filter(op => op.type === 'inventory_unit_delete');
      if (quarantinedDeletes.length > 0) {
        setRecoveredQueueMsg(`${quarantinedDeletes.length} tracked-unit deletion operation(s) are quarantined. Check whether another POS installation is still syncing and inspect Cloud, then mark each one as manually reconciled before resuming the remaining queue.`);
        return;
      }
      if (!queue.length) {
        const cleared = await idbDeleteMetaValue('recovery_queue_hold');
        if (cleared) {
          setRecoveredQueueHold(false);
          setRecoveredQueueMsg('No recovered operations are waiting.');
        } else {
          setRecoveredQueueMsg('Could not clear the recovery hold. Keep POS open and retry.');
        }
        return;
      }
      const preflightIssue = findUnsafeCloudRecordQueueEntry(queue, { shopId: scope.shopId, userId: scope.userId });
      if (preflightIssue) {
        const detail = preflightIssue.reason === 'missing_cloud_scope'
          ? 'Use the per-record Admin approval for an eligible Sale/GRN. Other operation types remain blocked for support review.'
          : preflightIssue.reason === 'cloud_scope_mismatch'
            ? 'Sign in to the original Cloud account/shop. This record will not be rebound to the current account.'
            : preflightIssue.reason === 'malformed_payload'
              ? 'The record payload is incomplete or damaged and needs manual support review.'
              : 'The active Cloud identity is not verified for this record.';
        setRecoveredQueueMsg(`Cannot resume ${preflightIssue.recordType} ${preflightIssue.opId}: ${preflightIssue.reason}. ${detail}`);
        return;
      }
      const recoverySales = queue.filter(operation => operation.type === 'sale_create');
      if (recoverySales.length > 0) {
        const proof = await verifyDriveRecoveryAdminContext();
        if (!proof.ok) throw new Error(`Recovered Sale duplicate check blocked: ${proof.error}`);
        for (const operation of recoverySales) {
          await verifyRecoveredSaleHasNoCloudDuplicate(operation, scope.shopId, true);
        }
      }
      if (!(await confirmSensitiveAdmin('resume recovered pending Cloud operations'))) {
        setRecoveredQueueMsg('Administrator confirmation cancelled. Recovered operations remain paused.');
        return;
      }
      const approved = window.confirm(
        `There are ${queue.length} recovered pending operation(s). Resuming will send them to Cloud shop ${scope.shopId} under the currently signed-in Cloud Admin account. Confirm that no other POS installation is still syncing this shop, and check whether these operations were already committed. Tracked-unit deletion operations are never replayed automatically. Continue only after confirming that no other POS installation is actively syncing this shop and reviewing the Cloud records for these operation IDs and possible duplicate transactions.`
      );
      if (!approved) {
        setRecoveredQueueMsg('Resume cancelled. Recovered operations remain paused.');
        return;
      }
      const root = typeof document !== 'undefined' ? document.documentElement : null;
      const wasInert = root?.inert === true;
      if (root) root.inert = true;
      try {
        if (recoverySales.length > 0) {
          const finalProof = await verifyDriveRecoveryAdminContext();
          if (!finalProof.ok || finalProof.shopId !== scope.shopId || finalProof.userId !== scope.userId) {
            throw new Error(finalProof.ok ? 'The Cloud Admin identity changed during final Sale duplicate review.' : finalProof.error);
          }
          const finalQueue = await idbListQueue();
          const finalPreflight = findUnsafeCloudRecordQueueEntry(finalQueue, { shopId: scope.shopId, userId: scope.userId });
          if (finalPreflight) throw new Error(`The recovered queue changed during final review: ${finalPreflight.opId} is ${finalPreflight.reason}. Nothing was uploaded.`);
          for (const operation of finalQueue.filter(item => item.type === 'sale_create')) {
            await verifyRecoveredSaleHasNoCloudDuplicate(operation, scope.shopId, true);
          }
        }
        setRecoveredQueueMsg('Admin confirmed. Running one guarded Cloud sync pass…');
        const flushed = await flushOfflineQueue(true);
        const remaining = await idbListQueue();
        setRecoveredQueueCount(remaining.length);
        setRecoveredQueueItems(remaining);
        if (remaining.length > 0) {
          setRecoveredQueueHold(true);
          setRecoveredQueueMsg(`${flushed} operation(s) synced; ${remaining.length} remain paused. Review the remaining operations before trying again.`);
          return;
        }
        const cleared = await idbDeleteMetaValue('recovery_queue_hold');
        if (cleared) {
          setRecoveredQueueHold(false);
          setRecoveredQueueMsg('All recovered operations were accepted by Cloud. The safety hold is cleared.');
        } else {
          setRecoveredQueueHold(true);
          setRecoveredQueueMsg('The queue is clear, but the safety hold could not be cleared. Keep POS open and ask support to check local storage.');
        }
      } finally {
        if (root) root.inert = wasInert;
      }
    } catch (error) {
      setRecoveredQueueHold(true);
      setRecoveredQueueMsg(error instanceof Error ? error.message : 'Could not complete recovery queue review. The safety hold remains active.');
    }
  };
  const markRecoveredDeleteResolved = async (op: Awaited<ReturnType<typeof idbListQueue>>[number]) => {
    if (op.type !== 'inventory_unit_delete' || user?.role !== 'admin') return;
    if (!(await confirmSensitiveAdmin('mark tracked-unit deletion as manually reconciled'))) return;
    const approved = window.confirm(
      `This removes ${op.id} from the local recovery queue without sending it to Cloud. Continue only after checking whether another POS installation is still syncing and reviewing the Cloud records. If the tracked unit still exists in Cloud, delete it manually from Inventory after reviewing the unit history. Continue?`
    );
    if (!approved) return;
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    const wasInert = root?.inert === true;
    if (root) root.inert = true;
    try {
      const held = await idbPutMetaValue('recovery_queue_hold', true);
      if (!held) throw new Error('Could not pause Cloud sync. The deletion operation was not changed.');
      await flushOfflineQueue();
      const removed = await idbAcknowledgeQueue([op.id]);
      if (!removed) throw new Error('Could not remove the quarantined operation. It remains pending.');
      logAudit('RECOVERY_QUEUE_MANUAL_RECONCILE', 'Recovery Queue', `Admin manually reconciled quarantined ${op.type} operation ${op.id}; verify the corresponding Cloud tracked-unit record separately.`);
      await queueWrite('recovery_queue_manual_reconcile');
      const remaining = await idbListQueue();
      setRecoveredQueueItems(remaining);
      setRecoveredQueueCount(remaining.length);
      setRecoveredQueueHold(true);
      setRecoveredQueueMsg(`Tracked-unit deletion ${op.id} was removed from automatic replay after Admin confirmation. Check Cloud manually; ${remaining.length} other operation(s) remain paused.`);
    } catch (error) {
      setRecoveredQueueHold(true);
      setRecoveredQueueMsg(error instanceof Error ? error.message : 'Could not manually reconcile the tracked-unit deletion.');
    } finally {
      if (root) root.inert = wasInert;
    }
  };


  const importRecoveryKeyFile = async (file?: File) => {
    if (!file) return;
    if (!(await confirmSensitiveAdmin('Recovery Key import / shop reconnect'))) return;
    try {
      const text = await file.text();
      const keyMatch = text.match(/^Recovery Key:\s*([A-Za-z0-9_-]{43})\s*$/m);
      if (!keyMatch) throw new Error('This file does not contain a valid Nexfix Recovery Key.');

      // RECOVERY_KEY.txt is the one-time disaster/new-PC reconnect artifact.
      // If it contains the Shop Backup ID, adopt both values together so the
      // key is stored under the correct scoped Drive identity automatically.
      const idMatch = text.match(/^Shop Backup ID(?: Copy)?:\s*([A-Za-z0-9._:-]{1,100})\s*$/m);
      const scope = idMatch?.[1] ? idMatch[1].trim() : recoveryScope;
      const previousRecoveryKey = getRecoveryKey(scope);
      const result = setRecoveryKey(keyMatch[1], scope);
      if (!result.ok) throw new Error(result.error || 'Invalid Recovery Key.');

      if (idMatch?.[1]) {
        // Persist the key first. If adopting the shop ID fails, restore the
        // previous scoped key so this PC is not left half-reconnected.
        const idResult = saveExistingDriveShopId(scope);
        if (!idResult.ok) {
          const rollback = previousRecoveryKey
            ? setRecoveryKey(previousRecoveryKey, scope)
            : clearRecoveryKey(scope);
          if (!rollback.ok) {
            throw new Error((idResult.error || 'Could not save Shop Backup ID.') +
              ' The previous Recovery Key could not be restored: ' +
              (rollback.error || 'Recovery Key storage failed.'));
          }
          throw new Error(idResult.error || 'Invalid Shop Backup ID in RECOVERY_KEY.txt.');
        }
        setDriveShopId(scope);
        setRecoveryScope(scope);
        setRecoveryScopeReady(true);
      }
      setRecoveryKeyReady(true);
      setRecoveryKeyMsg(
        idMatch?.[1]
          ? 'Shop Backup ID + Recovery Key imported once. Future automatic and manual Google backups will reuse them without another paste.'
          : 'Existing Recovery Key imported for this shop. Future automatic and manual Google backups will reuse it without another paste.',
      );
      setGMsg('');
    } catch (error) {
      setRecoveryKeyMsg(error instanceof Error ? error.message : 'Could not import the Recovery Key.');
    } finally {
      if (recoveryKeyFileRef.current) recoveryKeyFileRef.current.value = '';
    }
  };

  const runGoogleBackupNow = async () => {
    if (!user || user.role !== 'admin') return setGMsg('Google backup test requires admin access');
    if (!gEnabled || !getGoogleScriptUrl()) return setGMsg('Central Google Drive backup is not available');
    if (connectivity !== 'online') return setGMsg('Google backup requires an online connection');
    setGRestoreBusy(true);
    setGMsg('Uploading / confirming Google Drive backup…');
    try {
      const result = await downloadBackup(state, 'manual', { download: false, cloud: true });
      // downloadBackup() persists lastCloudBackupAt/lastCloudBackupError.
      // Refresh the in-memory Settings metadata immediately so a successful
      // Drive artifact cannot leave the UI showing an old/sticky status.
      await refreshBackupMeta();
      if (result.cloud) {
        setRecoveryKeyReady(hasRecoveryKey(recoveryScope));
        setGMsg('Google Drive backup completed successfully.');
      } else {
        setGMsg(result.error || 'Google Drive backup failed. No backup was uploaded.');
      }
    } catch (error) {
      setGMsg(error instanceof Error ? error.message : 'Google Drive backup failed');
    } finally {
      setGRestoreBusy(false);
    }
  };

  const requestGoogleRestore = async () => {
    if (!user || user.role !== 'admin') return setGMsg('Cloud restore requires admin access');
    if (!gEnabled) return setGMsg('Google Drive backup is not available in this build');
    if (!recoveryScopeReady) return setGMsg('Checking this shop\'s Cloud-to-Drive folder identity. Please wait a moment.');
    if (connectivity !== 'online') return setGMsg('Google restore requires an online connection');
    if (!getGoogleScriptUrl()) return setGMsg('Central Google Drive backup is not configured');
    if (!hasRecoveryKey(recoveryScope)) return setGMsg('Recovery Key is required for automatic encrypted restore. Paste the Recovery Key from RECOVERY_KEY.txt in the Shop Backup Identity section first.');
    const currentShopId = getLocalShopId();
    if (!currentShopId) return setGMsg('Shop Backup ID is missing. Set one before restoring Google Drive data.');
    setGRestoreBusy(true);
    setGMsg('Reading the latest Google backup…');
    try {
      const latest = await fetchLatestGoogleBackup();
      if (!latest || !latest.shopId || !latest.shopPartition) {
        setGMsg('No valid Google Drive backup was found for this shop, or the backup has no shop identity.');
        return;
      }
      if (latest.shopId !== currentShopId) {
        setGMsg('Restore refused: the Google backup belongs to a different shop identity.');
        return;
      }
      setConfirmGoogleRestore(latest);
      setGMsg('Latest cloud backup loaded. Confirm the restore before replacing local data.');
    } catch (error) {
      setGMsg(error instanceof Error ? error.message : 'Could not read the Google backup');
    } finally {
      setGRestoreBusy(false);
    }
  };

  const recoverCloudSnapshotFromDrive = async () => {
    if (!user || user.role !== 'admin') { setCloudRecoveryMsg('Cloud snapshot recovery requires local Admin access.'); return; }
    if (!cloudSessionStatus.email) { setCloudRecoveryMsg('Sign in to the original Cloud account first.'); return; }
    if (!gEnabled || !recoveryScopeReady || connectivity !== 'online') {
      setCloudRecoveryMsg('Google Drive recovery is not ready. Check the backup configuration, imported Shop Backup ID / Recovery Key, and internet connection.');
      return;
    }
    if (!hasRecoveryKey(recoveryScope)) { setCloudRecoveryMsg('Import the original RECOVERY_KEY.txt before recovering the Cloud snapshot.'); return; }

    setCloudRecoveryBusy(true);
    setCloudRecoveryMsg('Verifying the latest encrypted Google Drive backup and original Cloud shop identity…');
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    const wasInert = root?.inert === true;
    let previousRecoveryHold: unknown = null;
    let recoveryHoldApplied = false;
    try {
      const latest = await fetchLatestGoogleBackup();
      if (!latest || !latest.shopId || !latest.shopPartition) {
        throw new Error('No verified Google Drive backup was found for this Shop Backup ID.');
      }
      if (latest.shopId !== getLocalShopId()) {
        throw new Error('The latest Drive backup belongs to a different Shop Backup ID. No Cloud snapshot was created.');
      }
      if (latest.encrypted !== true) {
        throw new Error('Cloud snapshot recovery requires the original encrypted Google Drive backup and Recovery Key. This backup is not encrypted.');
      }
      if (!(await confirmSensitiveAdmin('Link the verified Google Drive backup to this Cloud shop and create the first Cloud snapshot'))) {
        setCloudRecoveryMsg('Administrator confirmation cancelled. No Cloud snapshot was created.');
        return;
      }

      // Freeze POS input and hold the durable queue before creating the first
      // Cloud snapshot. Wait for a flush that may already be in flight; all
      // recovered operations remain for explicit Admin review afterwards.
      if (root) root.inert = true;
      previousRecoveryHold = await idbGetMetaValue('recovery_queue_hold');
      if (previousRecoveryHold !== undefined && previousRecoveryHold !== null
        && typeof previousRecoveryHold !== 'boolean') {
        throw new Error('The saved Cloud recovery queue hold is invalid. No Cloud snapshot was created.');
      }
      const holdSaved = await idbPutMetaValue('recovery_queue_hold', true);
      if (!holdSaved) throw new Error('Could not pause Cloud sync safely. Cloud snapshot recovery was cancelled.');
      recoveryHoldApplied = true;
      if (!(await idbDeleteMetaValue('verified_drive_cloud_recovery', 'strict'))) {
        throw new Error('Could not clear the previous Drive recovery approval marker. Cloud snapshot recovery was cancelled.');
      }
      await flushOfflineQueue();

      const result = await seedCloudSnapshotFromVerifiedDriveBackup(latest.shopId, latest.state);
      if (!result.ok) throw new Error(result.error || 'The initial Cloud snapshot could not be recovered.');

      const [hold, queue] = await Promise.all([idbGetMetaValue('recovery_queue_hold'), idbListQueue()]);
      setRecoveredQueueHold(hold === true);
      setRecoveredQueueCount(queue.length);
      setRecoveredQueueItems(queue);
      if (queue.length === 0 && previousRecoveryHold !== true) {
        const cleared = await idbDeleteMetaValue('recovery_queue_hold');
        if (!cleared) {
          setRecoveredQueueHold(true);
          setCloudRecoveryMsg('Cloud snapshot was created, but the temporary sync hold could not be cleared. Keep POS open and review the recovered queue status in Data & Backup.');
          return;
        }
        setRecoveredQueueHold(false);
      }
      const queueStatus = queue.length
        ? `${queue.length} pending local operation(s) remain queued and paused for Admin review.`
        : 'No pending local operations remain.';
      setCloudRecoveryMsg(
        `Cloud snapshot created safely for the verified shop (revision ${result.revision}). ${queueStatus} Reloading the POS…`,
      );
      window.setTimeout(() => window.location.reload(), 700);
    } catch (error) {
      if (recoveryHoldApplied && previousRecoveryHold !== true) {
        try {
          const queue = await idbListQueue();
          if (queue.length === 0) {
            await idbDeleteMetaValue('recovery_queue_hold');
          }
        } catch { /* keep the recovery hold if queue state cannot be verified */ }
      }
      try {
        const [hold, queue] = await Promise.all([idbGetMetaValue('recovery_queue_hold'), idbListQueue()]);
        setRecoveredQueueHold(hold === true);
        setRecoveredQueueCount(queue.length);
        setRecoveredQueueItems(queue);
      } catch {
        setRecoveredQueueHold(null);
      }
      setCloudRecoveryMsg(error instanceof Error ? error.message : 'Cloud snapshot recovery failed. Pending local operations were not removed.');
    } finally {
      if (root) root.inert = wasInert;
      setCloudRecoveryBusy(false);
    }
  };

  const confirmGoogleRestoreNow = async () => {
    if (!user || user.role !== 'admin') {
      setGMsg('Cloud restore requires admin access');
      return;
    }
    if (!confirmGoogleRestore) return;
    if (!(await confirmSensitiveAdmin('Google Drive restore'))) { setGMsg('Administrator confirmation cancelled.'); return; }
    const currentShopId = getLocalShopId();
    if (!currentShopId || confirmGoogleRestore.shopId !== currentShopId) {
      setConfirmGoogleRestore(null);
      setGMsg('Restore refused: the current Shop Backup ID no longer matches the selected backup.');
      return;
    }
    setGRestoreBusy(true);
    const root = typeof document !== 'undefined' ? document.documentElement : null;
    const wasInert = root?.inert === true;
    if (root) root.inert = true;
    setGMsg('Validating cloud backup and creating safety checkpoint…');
    try {
      const restoreHoldSaved = await idbPutMetaValue('recovery_queue_hold', true);
      if (!restoreHoldSaved) throw new Error('Could not pause Cloud sync safely. Restore was cancelled.');
        if (!(await idbDeleteMetaValue('verified_drive_cloud_recovery', 'strict'))) {
          throw new Error('Could not clear the previous Drive recovery approval marker. Restore was cancelled.');
        }
      await flushOfflineQueue();
      await applyBackupRestore(state, confirmGoogleRestore.state);
      await queueWrite('google_backup_restore', { materializeOfflineSales: false });
      setConfirmGoogleRestore(null);
      setGMsg('Google backup restored safely. Reloading…');
      window.setTimeout(() => window.location.reload(), 450);
    } catch (error) {
      setGMsg(error instanceof Error ? error.message : 'Google restore failed');
      setConfirmGoogleRestore(null);
      try {
        const [hold, queue] = await Promise.all([idbGetMetaValue('recovery_queue_hold'), idbListQueue()]);
        setRecoveredQueueHold(hold === true);
        setRecoveredQueueCount(queue.length);
        setRecoveredQueueItems(queue);
      } catch {
        setRecoveredQueueHold(null);
      }
    } finally {
      if (root) root.inert = wasInert;
      setGRestoreBusy(false);
    }
  };

  return (
    <div>
      {user?.role === 'admin' && <OwnerPhonePairingPanel shopId={phoneSalesShopId} hasAdminPin={Boolean(state.settings.adminPinHash)} confirmSensitiveAdmin={confirmSensitiveAdmin} />}
      <PageHeading chip="System" chipTone="slate" title="Settings" sub={`${state.settings.shopName} · v${appVersion}`} actions={<button className="btn btn-primary" onClick={save}><CheckCircle2 size={15} /> {saved ? 'Saved!' : 'Save changes'}</button>} />
      {/* Branch UI deactivated in POS Settings — backend retained for future multi-branch. */}
      {user?.role === 'admin' && (
      <div className="card p-6 border border-sky-500/20">
          <h3 className="font-bold text-ink flex items-center gap-2 mb-2"><span className="w-8 h-8 rounded-lg bg-sky-500/10 text-sky-500 flex items-center justify-center"><Download size={15} /></span>App updates</h3>
          <p className="text-xs text-faint mb-4">Update inside the app without leaving the POS.</p>
          <div className="flex flex-wrap items-center gap-2"><span className="badge bg-raised text-ink">Current version: {appVersion}</span>{updateState.status==='available'&&<span className="badge bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">New version: {updateState.version}</span>}</div>
          {desktopApi?.isPortable&&<p className="text-[11px] text-amber-600 dark:text-amber-400 mt-3">Portable edition detected. Automatic updates require the installed Setup edition.</p>}
          {updateState.status==='downloading'&&<div className="mt-4"><div className="flex justify-between text-[11px] font-semibold text-sub mb-1.5"><span>Downloading update…</span><span>{Math.round(updateState.percent||0)}%</span></div><div className="h-2 rounded-full bg-raised overflow-hidden"><div className="h-full rounded-full bg-sky-500 transition-all" style={{width:(Math.max(0,Math.min(100,updateState.percent||0)))+'%'}} /></div></div>}
          {updateState.status==='downloaded'&&<p className="text-[12px] font-semibold text-emerald-600 dark:text-emerald-400 mt-3">Update downloaded. Restarting…</p>}
          {updateState.status==='error'&&<p className="text-[12px] font-medium text-rose-500 mt-3">Update check failed: {updateState.message}</p>}
          {updateState.status==='idle'&&updateState.message&&<p className="text-[12px] font-semibold text-emerald-600 dark:text-emerald-400 mt-3">{updateState.message}</p>}
          {updateState.status==='not-available'&&<p className="text-[12px] font-medium text-emerald-600 dark:text-emerald-400 mt-3">You are already using the latest version.</p>}
          <div className="flex flex-wrap gap-2 mt-4"><button type="button" className="btn btn-soft" onClick={()=>void checkForAppUpdates()} disabled={updateState.status==='checking'||updateState.status==='downloading'}><CheckCircle2 size={15} /> {updateState.status==='checking'?'Checking…':'Check for updates'}</button>{updateState.status==='available'&&<button type="button" className="btn btn-primary" onClick={()=>void updateNow()} disabled={Boolean(desktopApi?.isPortable)}><Download size={15} /> Update now</button>}</div>
          {desktopApi?.isPackaged && !desktopApi.isPortable && <div className="mt-4 rounded-xl border border-amber-500/25 bg-amber-500/[0.04] p-4">
            <p className="text-sm font-bold text-ink">Private candidate EXE download (Admin only)</p>
            <p className="mt-1 text-[11px] text-faint">Enter the full Git commit SHA for a private test build. The EXE is saved to a folder you choose and SHA-512 checked. It is never installed and does not change the active updater release.</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <input className="input min-w-0 flex-1 font-mono text-xs" value={candidateSha} onChange={event => { setCandidateSha(event.target.value.trim()); setCandidateDownloadMsg(''); }} placeholder="40-character commit SHA" maxLength={40} spellCheck={false} />
              <button type="button" className="btn btn-primary" onClick={() => void downloadCandidate()} disabled={candidateDownloadBusy || !candidateSha.trim()}><Download size={14} /> {candidateDownloadBusy ? 'Verifying / downloading…' : 'Download candidate EXE'}</button>
            </div>
            {candidateDownloadMsg && <p className={`mt-2 text-[11px] font-semibold ${/saved:/.test(candidateDownloadMsg) ? 'text-emerald-600 dark:text-emerald-400' : /cancelled/.test(candidateDownloadMsg) ? 'text-sub' : 'text-rose-500'}`}>{candidateDownloadMsg}</p>}
          </div>}
          <div className="mt-3 flex flex-wrap items-center gap-2"><button type="button" className="btn btn-danger-soft" onClick={() => void revokeCurrentUpdaterDevice()} disabled={!desktopApi?.isPackaged}><Lock size={14} /> Revoke this PC's update access</button><span className="text-[10px] text-faint">Does not sign out POS or affect Google Drive backup.</span></div>
          {desktopApi?.isPackaged && <div className="mt-3 rounded-xl border border-line bg-raised/40 px-3.5 py-3 text-[11px] text-faint"><span className="font-bold text-ink">Registered updater device:</span> <span className="font-mono">{phoneSalesMachine.id}</span><span className="mx-2 text-line">·</span>Server-side revocation removes the persistent updater token without affecting POS login or Google Drive backup.</div>}
          {updateState.status==='available'&&<p className="mt-3 text-[11px] font-semibold text-sub">Version {updateState.version} is ready. Update now downloads it securely, closes the POS, installs it silently, and reopens the updated POS automatically.</p>}
        </div>
      )}


      {user?.role === 'admin' && (
        <div id="cloud-update-authorization" className="card p-6 border border-emerald-500/20 mt-5">
          <h3 className="font-bold text-ink flex items-center gap-2 mb-2"><span className="w-8 h-8 rounded-lg bg-emerald-500/10 text-emerald-500 flex items-center justify-center"><ShieldCheck size={15} /></span>Cloud account & Windows PC authorization</h3>
          <p className="text-xs text-faint mb-4">Sign in to an existing Cloud account that already belongs to your shop, then authorize this Windows PC for private updates. This action never creates a new Cloud account or shop. New Supabase projects must be bootstrapped by the project owner.</p>
          <div className="grid sm:grid-cols-2 gap-3.5">
            <Field label="Cloud account email" hint="Use the Supabase Auth Admin email; it may be different from the local POS login email."><input type="email" className="input" value={cloudSetupEmail} onChange={e => { setCloudSetupEmail(e.target.value); setCloudSetupMsg(null); }} placeholder="cloud-admin@example.com" autoComplete="email" /></Field>
            <Field label="Cloud account password" hint={cloudSessionStatus.email ? "Already signed in? Leave blank to reuse this session." : "Enter the existing Cloud account password."}><input type="password" className="input" value={cloudSetupPassword} onChange={e => { setCloudSetupPassword(e.target.value); setCloudSetupMsg(null); }} placeholder={cloudSessionStatus.email ? "Optional — current session can be reused" : "Existing Cloud account password"} autoComplete="current-password" onKeyDown={e => { if (e.key === 'Enter') void provisionCloudUpdater(); }} /></Field>          </div>
          <div className="flex flex-wrap items-center gap-2 mt-4">
            <button type="button" className="btn btn-secondary" onClick={() => void (async () => {
              if (!supabase || !supabaseConfigured) { setCloudSetupMsg({ ok: false, text: 'Cloud service is not configured.' }); return; }
              if (!cloudSetupEmail.trim() || !cloudSetupPassword) { setCloudSetupMsg({ ok: false, text: 'Enter the Cloud account email and password first.' }); return; }
              setCloudSetupBusy(true);
              setCloudSetupMsg(null);
              setCloudSessionStatus({ loading: true });
              try {
                const result = await signInToCloud(cloudSetupEmail, cloudSetupPassword);
                if (!result.ok) {
                  setCloudSetupMsg({ ok: false, text: result.error || 'Cloud sign-in failed.' });
                  await refreshCloudSessionStatus();
                  return;
                }
                setCloudSetupPassword('');
                await refreshCloudSessionStatus();
                if (result.bindingPending) {
                  setCloudSetupMsg({
                    ok: true,
                    text: `${result.error || 'Cloud account signed in; original shop binding is still pending.'} Google Drive restore remains available using the imported Shop Backup ID and Recovery Key.`,
                  });
                  return;
                }
                setBranchCloudAuthNeeded(false);
                setBranchMsg('Cloud sign-in successful. Loading branches…');
                setBranchReloadKey(value => value + 1);
                setCloudSetupMsg({ ok: true, text: 'Cloud sign-in verified, session saved, and shop membership confirmed.' });
              } catch (error) {
                const message = error instanceof Error ? error.message : 'Cloud sign-in failed.';
                setCloudSetupMsg({ ok: false, text: message });
                await refreshCloudSessionStatus();
              } finally {
                setCloudSetupBusy(false);
              }
            })()} disabled={cloudSetupBusy || !cloudSetupEmail.trim() || !cloudSetupPassword}>{cloudSetupBusy ? 'Checking…' : 'Sign in to Cloud account'}</button>
            <button type="button" className="btn btn-primary" onClick={() => void provisionCloudUpdater()} disabled={cloudSetupBusy || legacyOtpBusy || !cloudSetupEmail.trim() || (!cloudSessionStatus.email && !cloudSetupPassword)}>{cloudSetupBusy ? 'Authorizing this PC…' : 'Authorize this Windows PC'}</button>            <span className="text-[11px] text-faint">Shop: <b className="text-ink">{cloudSessionStatus.shopName || (cloudSessionStatus.email ? 'Membership not resolved' : 'Sign in to load shop')}</b></span>
          </div>
          <div className="mt-4 rounded-xl border border-line bg-raised/30 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-ink">Cloud sync session</p>
                <p className={`mt-1 text-xs ${cloudSessionStatus.email ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600'}`}>
                  {cloudSessionStatus.loading ? 'Checking…' : cloudSessionStatus.email ? (cloudSessionStatus.error && !cloudSetupMsg ? `Signed in as ${cloudSessionStatus.email} — ${cloudSessionStatus.error}` : `Signed in as ${cloudSessionStatus.email}`) : cloudSetupMsg && !cloudSetupMsg.ok ? 'Not signed in' : cloudSessionStatus.error || 'Not signed in — sign in to Cloud once in Settings.'}
                </p>
                <p className="mt-1 text-[11px] text-faint">This PC stays signed in for cloud sync until you sign out. The cloud password is never saved.</p>
              </div>
              {cloudSessionStatus.email && <button type="button" className="btn btn-secondary" onClick={() => void (async () => {
                if (!window.confirm('Sign out of Cloud sync on this PC? Cloud sales, catalog, branches and credit sync will require sign-in again. Windows updater device authorization will remain unchanged.')) return;
                setCloudSetupBusy(true);
                try {
                  await signOutFromCloud();
                  await refreshCloudSessionStatus();
                  setCloudSetupMsg({ ok: true, text: 'Signed out of Cloud sync on this PC. Local POS login and Windows updater authorization are unchanged.' });
                } finally { setCloudSetupBusy(false); }
              })()} disabled={cloudSetupBusy}>Sign out of Cloud</button>}
            </div>
          </div>
          {cloudSetupMsg && <p className={`mt-3 text-[12px] font-semibold ${cloudSetupMsg.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'}`}>{cloudSetupMsg.text}</p>}
          <p className="text-[11px] text-faint mt-3">If Supabase requires email confirmation, confirm the message sent to the cloud account and then sign in again before retrying this setup.</p>
          <div className="mt-5 rounded-2xl border border-sky-500/20 bg-sky-500/[0.04] p-4">
            <div className="flex items-start gap-3">
              <Lock size={16} className="mt-0.5 shrink-0 text-sky-500" />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-bold text-ink">Legacy installation migration — no local password reset</p>
                <p className="mt-1 text-[11px] leading-5 text-faint">For existing shops that already have local Admin/Cashier accounts, use the provisioned cloud Admin email to authorize this machine. Your existing local passwords stay exactly as they are.</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button type="button" className="btn btn-primary" onClick={() => void migrateLegacyUpdater()} disabled={cloudSetupBusy || legacyOtpBusy || !desktopApi?.isPackaged || cloudSetupPassword.length < 12}>{legacyOtpBusy ? 'Authorizing…' : 'Authorize this Windows PC'}</button>
                </div>
                {legacyOtpMsg && <p className={`mt-2 text-[11px] font-semibold ${legacyOtpMsg.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'}`}>{legacyOtpMsg.text}</p>}
                <p className="mt-2 text-[10px] text-faint">Uses the existing Cloud Admin email + password above. No email, rate-limit, deep-link, or 6-digit code is needed. Your local POS Admin/Cashier passwords are not changed.</p>
              </div>
            </div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 items-stretch content-start">
        <div className="card p-6">
          <h3 className="font-bold text-ink flex items-center gap-2 mb-5"><span className="w-8 h-8 rounded-lg bg-violet-500/10 text-violet-500 flex items-center justify-center"><Store size={15} /></span>Shop Profile</h3>
          <div className="space-y-4">
            <div className="grid sm:grid-cols-2 gap-4"><Field label="Shop name"><input className="input" value={form.shopName ?? ''} onChange={set('shopName')} /></Field><Field label="Tagline"><input className="input" value={form.tagline ?? ''} onChange={set('tagline')} /></Field></div>
            <Field label="Address"><input className="input" value={form.address ?? ''} onChange={set('address')} /></Field>
            <div className="grid sm:grid-cols-2 gap-4"><Field label="Phone"><input className="input" value={form.phone ?? ''} onChange={set('phone')} /></Field><Field label="Email"><input className="input" value={form.email ?? ''} onChange={set('email')} /></Field></div>
            <div className="rounded-xl border border-line bg-raised/40 p-3.5 space-y-3">
              <div><div className="text-sm font-bold text-ink">Shop logo for bills</div><p className="text-[11px] text-faint mt-1">Saved with this shop’s settings and shown on printed bills on connected POS devices. PNG, JPG or WebP · up to 5 MB before optimization.</p></div>
              <input ref={receiptLogoFileRef} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={event => void handleReceiptLogo(event.target.files?.[0])} />
              <div className="flex flex-wrap items-center gap-3">
                <div className="w-28 h-20 rounded-lg border border-line bg-white flex items-center justify-center overflow-hidden">{isValidReceiptLogoDataUrl(form.receiptLogoDataUrl) ? <img src={form.receiptLogoDataUrl} alt="Shop logo preview" className="max-w-full max-h-full object-contain p-2" /> : <span className="text-xs text-slate-400">No logo uploaded</span>}</div>
                <div className="flex flex-wrap gap-2"><button type="button" className="btn btn-soft" onClick={() => receiptLogoFileRef.current?.click()}><Upload size={14} /> {form.receiptLogoDataUrl ? 'Change logo' : 'Upload logo'}</button>{form.receiptLogoDataUrl && <button type="button" className="btn btn-danger-soft" onClick={() => setForm(current => ({ ...current, receiptLogoDataUrl: '' }))}>Remove logo</button>}</div>
              </div>
            </div>
            <Field label="Receipt footer"><textarea className="input min-h-[70px] resize-none" value={form.receiptFooter ?? ''} onChange={set('receiptFooter')} /></Field>
            <div className="grid sm:grid-cols-2 gap-4">
              <Field label="Invoice title" hint="This is a general sales invoice template, not an IRD-compliant VAT Tax Invoice. Do not use the TAX INVOICE title unless the current IRD requirements are met."><input className="input" value={form.invoiceTitle ?? ''} onChange={set('invoiceTitle')} placeholder="SALES INVOICE" /></Field>
              <Field label="Invoice subtitle"><input className="input" value={form.invoiceSubtitle ?? ''} onChange={set('invoiceSubtitle')} placeholder="COMPUTER & PHONE SHOP" /></Field>
              <Field label="Supplier TIN / tax registration number" hint="For VAT-registered shops, enter the supplier's 9-digit TIN from the IRD registration. This field alone does not make the invoice a compliant Tax Invoice."><input className="input" value={form.taxRegistrationNo ?? ''} onChange={set('taxRegistrationNo')} /></Field>
              <Field label="Invoice tax label"><input className="input" value={form.invoiceTaxLabel ?? ''} onChange={set('invoiceTaxLabel')} placeholder="VAT / Tax" /></Field>
            </div>
            <Field label="Bill terms & policy (80mm, A4, A5 & WhatsApp)" hint="Each shop can write its own warranty, exchange, return and service policy. For applicable electrical/electronic goods, Direction No. 37 requires at least 6 months; Direction No. 60 requires warranty-certificate conditions in Sinhala, Tamil and English. Enter all three language versions."><textarea className="input min-h-[96px] resize-y" value={form.invoiceTerms ?? ''} onChange={set('invoiceTerms')} placeholder="Warranty conditions, exchange/return policy, exclusions and service instructions…" /></Field>
            <Field label="Invoice footer"><textarea className="input min-h-[64px] resize-y" value={form.invoiceFooter ?? ''} onChange={set('invoiceFooter')} placeholder="Thank you for your purchase!" /></Field>
          </div>
        </div>


          <div className="card p-6">
            <h3 className="font-bold text-ink flex items-center gap-2 mb-5"><span className="w-8 h-8 rounded-lg bg-emerald-500/10 text-emerald-500 flex items-center justify-center"><SlidersHorizontal size={15} /></span>POS Preferences</h3>
            <div className="grid grid-cols-2 gap-4">
              <Field label="Default tax %"><input type="number" min="0" max="100" step="0.01" className="input num" value={form.taxDefault || ''} onChange={num('taxDefault')} /></Field>
              <Field label="Low-stock default"><input type="number" min="0" step="1" className="input num" value={form.lowStockDefault || ''} onChange={num('lowStockDefault')} /></Field>
              <Field label="Exchange window (days)" hint="Bills older than this can't be exchanged"><input type="number" min="0" step="1" className="input num" value={form.exchangeDays || ''} onChange={num('exchangeDays')} /></Field>
              <Field label="Opening float (Rs.)" hint="Per cashier, per day"><input type="number" min="0" step="0.01" className="input num" value={form.openingFloat || ''} onChange={num('openingFloat')} /></Field>
              <Field label="Loyalty points per Rs. 1" hint="Example: 0.001 = 1 point per Rs. 1,000"><input type="number" min="0" max="10" step="0.001" className="input num" value={form.loyaltyPointsPerRs || ''} onChange={num('loyaltyPointsPerRs')} /></Field>
              <Field label="Value of 1 loyalty point (Rs.)" hint="Used when redeeming points at POS"><input type="number" min="0" step="0.01" className="input num" value={form.loyaltyPointValue || ''} onChange={num('loyaltyPointValue')} /></Field>
            </div>
            <label className="flex items-center justify-between gap-3 rounded-xl bg-raised border border-line px-4 py-3 mt-4 cursor-pointer"><span className="flex items-center gap-2.5 text-sm font-medium text-ink"><MessageCircle size={15} className="text-emerald-500" /> WhatsApp auto-receipt <span className="text-[11px] text-faint font-normal">Auto-open after every checkout. Off = cashier chooses per bill</span></span><Toggle checked={form.whatsappReceipts !== false} onChange={v => {
              setForm(f => ({ ...f, whatsappReceipts: v }));
              updateSettings({ whatsappReceipts: v });
            }} /></label>
          </div>

          <div className="card p-6">
            <div className="flex items-center justify-between gap-3 mb-4">
              <div><h3 className="font-bold text-ink">Promotions</h3><p className="text-xs text-faint mt-1">Optional category percentage discounts. Active date range is applied automatically at POS.</p></div>
              <button type="button" className="btn btn-soft" onClick={() => setForm(f => ({ ...f, promotions: [...(f.promotions || []), { id: uid(), name: '', category: '', discountPct: 10, startDate: '', endDate: '', active: true }] }))}>Add promotion</button>
            </div>
            <div className="space-y-3">
              {(form.promotions || []).length === 0 && <div className="text-xs text-faint rounded-xl border border-dashed border-line p-4">No promotions configured.</div>}
              {(form.promotions || []).map((p, i) => <div key={p.id} className="rounded-xl border border-line p-3 space-y-2">
                <div className="grid grid-cols-2 gap-2">
                  <Field label="Name"><input className="input" value={p.name} onChange={e => setForm(f => ({ ...f, promotions: (f.promotions || []).map((x, n) => n === i ? { ...x, name: e.target.value } : x) }))} placeholder="Weekend Accessories" /></Field>
                  <Field label="Category"><select className="input" value={p.category} onChange={e => setForm(f => ({ ...f, promotions: (f.promotions || []).map((x, n) => n === i ? { ...x, category: e.target.value } : x) }))}><option value="">Select category…</option>{(state.settings.categories || []).map(cat => <option key={cat} value={cat}>{cat}</option>)}</select></Field>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <Field label="Discount %"><input type="number" min="1" max="100" step="0.01" className="input num" value={p.discountPct} onChange={e => setForm(f => ({ ...f, promotions: (f.promotions || []).map((x, n) => n === i ? { ...x, discountPct: Number(e.target.value) || 0 } : x) }))} /></Field>
                  <Field label="Start date"><input type="date" className="input" value={p.startDate || ''} onChange={e => setForm(f => ({ ...f, promotions: (f.promotions || []).map((x, n) => n === i ? { ...x, startDate: e.target.value || undefined } : x) }))} /></Field>
                  <Field label="End date"><input type="date" className="input" value={p.endDate || ''} onChange={e => setForm(f => ({ ...f, promotions: (f.promotions || []).map((x, n) => n === i ? { ...x, endDate: e.target.value || undefined } : x) }))} /></Field>
                  <div className="flex items-end gap-2"><label className="flex-1 flex items-center justify-between rounded-xl bg-raised border border-line px-3 py-2 text-xs font-semibold text-ink">Active <Toggle checked={p.active !== false} onChange={v => setForm(f => ({ ...f, promotions: (f.promotions || []).map((x, n) => n === i ? { ...x, active: v } : x) }))} /></label><button type="button" className="btn btn-danger-soft" onClick={() => setForm(f => ({ ...f, promotions: (f.promotions || []).filter((_, n) => n !== i) }))}>Remove</button></div>
                </div>
              </div>)}
            </div>
          </div>

          <div className="card p-6">
            <h3 className="font-bold text-ink flex items-center gap-2 mb-2"><span className="w-8 h-8 rounded-lg bg-violet-500/10 text-violet-500 flex items-center justify-center"><ShieldCheck size={15} /></span>Security</h3>
            <p className="text-xs text-faint mb-4">Manage the real login passwords for the <b>ADMIN</b> and <b>CASHIER</b> accounts from one place. The selected account's password is always stored as a PBKDF2 hash and is never shown.</p>

            <div className="rounded-xl border border-line bg-raised p-1.5 grid grid-cols-2 gap-1.5 mb-4">
              {(['admin', 'cashier'] as const).map(role => (
                <button key={role} type="button" onClick={() => { setSecurityRole(role); setAccountMsg(null); }} className={`rounded-lg py-2.5 text-xs font-bold uppercase tracking-wider transition ${securityRole === role ? (role === 'admin' ? 'bg-violet-600 text-white' : 'bg-emerald-600 text-white') : 'text-sub hover:text-ink'}`}>
                  {role}
                </button>
              ))}
            </div>

            <div className="space-y-3.5">
              {securityAccounts.length === 0 ? (
                <div className="rounded-xl border border-amber-500/20 bg-amber-500/[0.06] px-3.5 py-3 text-xs text-sub">
                  No active {securityRole} account exists. Create the cashier account from <b>Users</b>, then return here.
                </div>
              ) : (
                <>
                  {securityAccounts.length > 1 && (
                    <Field label={securityRole === 'admin' ? 'Administrator account' : 'Cashier account'}>
                      <select className="input" value={securityUserId} onChange={e => { setSecurityUserId(e.target.value); setAccountMsg(null); }}>
                        {securityAccounts.map(u => <option key={u.id} value={u.id}>{u.name} — {u.email}</option>)}
                      </select>
                    </Field>
                  )}
                  <div className="rounded-xl border border-line bg-raised px-3.5 py-3 text-xs">
                    <div className="font-bold text-ink">{securityAccounts.find(u => u.id === securityUserId)?.name || 'Account'}</div>
                    <div className="text-faint mt-0.5">{securityAccounts.find(u => u.id === securityUserId)?.email || ''}</div>
                  </div>
                  <div className="grid sm:grid-cols-2 gap-3.5">
                    <Field label="New login password"><input type="password" className="input" value={accountNew} onChange={e => { setAccountNew(e.target.value); setAccountMsg(null); }} placeholder="Minimum 12 characters" autoComplete="new-password" /></Field>
                    <Field label="Confirm login password"><input type="password" className="input" value={accountConfirm} onChange={e => { setAccountConfirm(e.target.value); setAccountMsg(null); }} placeholder="Repeat it" autoComplete="new-password" onKeyDown={e => { if (e.key === 'Enter') void submitManagedPassword(); }} /></Field>
                  </div>
                  {accountMsg && <p className={`flex items-center gap-1.5 text-[13px] font-semibold ${accountMsg.ok ? 'text-emerald-500' : 'text-rose-500'}`}>{accountMsg.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />} {accountMsg.text}</p>}
                  <button className="btn btn-primary" onClick={() => void submitManagedPassword()} disabled={!accountNew || !accountConfirm}><ShieldCheck size={15} /> Change {securityRole === 'admin' ? 'Admin' : 'Cashier'} login password</button>
                </>
              )}
            </div>

            <div className="mt-6 pt-5 border-t border-line">
              <p className="text-xs font-bold text-ink mb-1">Admin unlock password / PIN</p>
              <p className="text-[11px] text-faint mb-3">This is separate from the Admin login password. It remains available for the cashier → admin switch.</p>
              <div className="space-y-3.5">
                <Field label="Current admin unlock PIN" hint={state.settings.adminPinHash ? 'Enter the current admin unlock PIN. If you have never set one, use your administrator login password.' : 'No unlock PIN is set yet. Enter your current administrator login password here, then choose a new PIN.'}><div className="relative"><Lock size={14} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-faint" /><input type={showPins ? 'text' : 'password'} className="input pl-9 pr-10" value={pinCur} onChange={e => { setPinCur(e.target.value); setPinMsg(null); }} placeholder={state.settings.adminPinHash ? 'Current admin unlock PIN' : 'Current administrator login password'} /><button type="button" onClick={() => setShowPins(s => !s)} className="absolute right-3 top-1/2 -translate-y-1/2 text-faint hover:text-ink">{showPins ? <EyeOff size={14} /> : <Eye size={14} />}</button></div></Field>
                <div className="grid sm:grid-cols-2 gap-3.5"><Field label="New admin unlock PIN"><input type={showPins ? 'text' : 'password'} className="input" value={pinNew} onChange={e => { setPinNew(e.target.value); setPinMsg(null); }} placeholder="Min 4 characters" /></Field><Field label="Confirm new admin unlock PIN"><input type={showPins ? 'text' : 'password'} className="input" value={pinConfirm} onChange={e => { setPinConfirm(e.target.value); setPinMsg(null); }} placeholder="Repeat it" onKeyDown={e => { if (e.key === 'Enter') submitPin(); }} /></Field></div>
                {pinMsg && <p className={`flex items-center gap-1.5 text-[13px] font-semibold ${pinMsg.ok ? 'text-emerald-500' : 'text-rose-500'}`}>{pinMsg.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />} {pinMsg.text}</p>}
                <button className="btn btn-primary" onClick={() => void submitPin()} disabled={!pinNew || !pinConfirm || !pinCur}><ShieldCheck size={15} /> Update admin unlock PIN</button>
              </div>
            </div>
          </div>

          <div className="card p-6 border border-sky-500/20">
            <div className="flex items-center justify-between gap-3 mb-2">
              <h3 className="font-bold text-ink flex items-center gap-2"><span className="w-8 h-8 rounded-lg bg-sky-500/10 text-sky-500 flex items-center justify-center"><Lock size={15} /></span>Session Security</h3>
              <span className={form.securityIdleLockEnabled ? 'text-xs font-bold text-emerald-600 dark:text-emerald-400' : 'text-xs font-bold text-faint'}>{form.securityIdleLockEnabled ? 'ON' : 'OFF'}</span>
            </div>
            <p className="text-xs text-faint mb-4">When enabled, the POS locks after the selected period without activity. Your current sale and offline work stay open. Unlock with the current user's password or the administrator unlock password.</p>
            <label className="flex items-center justify-between gap-3 rounded-xl border border-line bg-raised px-4 py-3 mb-4 cursor-pointer">
              <span className="text-sm font-semibold text-ink">Automatic screen lock</span>
              <Toggle checked={form.securityIdleLockEnabled !== false} onChange={enabled => setForm(current => ({ ...current, securityIdleLockEnabled: enabled }))} />
            </label>
            <fieldset disabled={form.securityIdleLockEnabled === false} className="space-y-2 disabled:opacity-50">
              <legend className="text-[11px] font-bold uppercase tracking-wider text-sub mb-2">Lock after inactivity</legend>
              <div className="grid grid-cols-2 gap-3 max-w-sm">
                <Field label="Hours">
                  <select className="input w-full" value={Math.floor(Number(form.securityIdleMinutes || 0) / 60)} onChange={event => {
                    const hours = Math.max(0, Math.min(24, Number(event.target.value) || 0));
                    setForm(current => ({ ...current, securityIdleMinutes: hours === 24 ? 1440 : hours * 60 + (Number(current.securityIdleMinutes || 0) % 60) }));
                  }}>
                    {Array.from({ length: 25 }, (_, hour) => <option key={hour} value={hour}>{String(hour).padStart(2, '0')}</option>)}
                  </select>
                </Field>
                <Field label="Minutes">
                  <select className="input w-full" disabled={Math.floor(Number(form.securityIdleMinutes || 0) / 60) === 24} value={Number(form.securityIdleMinutes || 0) % 60} onChange={event => {
                    const minutes = Math.max(0, Math.min(59, Number(event.target.value) || 0));
                    setForm(current => ({ ...current, securityIdleMinutes: Math.min(1440, Math.floor(Number(current.securityIdleMinutes || 0) / 60) * 60 + minutes) }));
                  }}>
                    {Array.from({ length: 60 }, (_, minute) => <option key={minute} value={minute}>{String(minute).padStart(2, '0')}</option>)}
                  </select>
                </Field>
              </div>
              <p className="text-[11px] text-faint">Choose hours and minutes like an alarm. Range: 00:01 to 24:00. Default: 00:10.</p>
            </fieldset>
          </div>

          <div className="card p-6 border border-emerald-500/20">
            <h3 className="font-bold text-ink flex items-center gap-2 mb-2"><span className="w-8 h-8 rounded-lg bg-emerald-500/10 text-emerald-500 flex items-center justify-center"><ShieldCheck size={15} /></span>Backup Encryption</h3>
            <p className="text-xs text-faint mb-4">{getBackupSecurityMessage()}</p>
            <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/[0.06] px-3.5 py-3 text-[12px] font-semibold text-emerald-700 dark:text-emerald-300">
              Encryption is automatic. You do not need to enter or unlock a passphrase for normal backups.
            </div>
            <Field label="Recovery Key" hint="Generated automatically for this shop's encrypted backups. Keep a private copy separate from the backup file and outside this PC.">
              {!recoveryScopeReady && <p className="text-[11px] text-amber-600 mb-2">Cloud-to-Drive mapping is not verified. The key shown is for the local Shop Backup ID used by manual encrypted backups; Google Drive actions remain disabled.</p>}
              <div className="flex gap-2">
                <input type="text" className="input flex-1 font-mono text-xs" value={getRecoveryKey(recoveryScope)} readOnly placeholder="Will be generated automatically on first backup" />
                <button type="button" className="btn btn-soft shrink-0" disabled={!getRecoveryKey(recoveryScope)} onClick={async () => {
                  const key = getRecoveryKey(recoveryScope);
                  if (!key) return;
                  try {
                    await navigator.clipboard.writeText(key);
                    setRecoveryKeyCopied(true);
                    setRecoveryKeyMsg('Recovery Key copied. Keep it in a secure place.');
                    window.setTimeout(() => setRecoveryKeyCopied(false), 2500);
                  } catch {
                    setRecoveryKeyMsg('Copy failed. Select the Recovery Key and copy it manually.');
                  }
                }}><Copy size={15} /> {recoveryKeyCopied ? 'Copied' : 'Copy'}</button>
              </div>
            </Field>
            <div className="mt-4 pt-4 border-t border-line">
              <Field label="Use existing Recovery Key" hint="Use this after replacing/reinstalling Windows. Paste the key from RECOVERY_KEY.txt or your saved copy.">
                <div className="flex gap-2">
                  <input type="text" className="input flex-1 font-mono text-xs" value={recoveryKeyInput} onChange={e => { setRecoveryKeyInput(e.target.value.trim()); setRecoveryKeyMsg(''); }} placeholder="Paste the existing Recovery Key" maxLength={64} />
                  <button type="button" className="btn btn-primary shrink-0" disabled={!recoveryScope || !recoveryKeyInput} onClick={async () => {
                    if (!(await confirmSensitiveAdmin('Recovery Key reconnect'))) { setRecoveryKeyMsg('Administrator confirmation cancelled.'); return; }
                    const result = setRecoveryKey(recoveryKeyInput, recoveryScope);
                    if (!result.ok) { setRecoveryKeyMsg(result.error || 'Invalid Recovery Key'); return; }
                    setRecoveryKeyInput('');
                    setRecoveryKeyReady(true);
                    setRecoveryKeyMsg('Recovery Key saved. Automatic encryption and restore are ready.');
                  }}>Use Key</button>
                </div>
              </Field>
              <input ref={recoveryKeyFileRef} type="file" accept=".txt,text/plain" className="hidden" onChange={e => { void importRecoveryKeyFile(e.target.files?.[0]); }} />
              <button type="button" className="btn btn-soft mt-2" onClick={() => recoveryKeyFileRef.current?.click()}><Upload size={14} /> Import RECOVERY_KEY.txt</button>
              <button type="button" className="btn btn-soft mt-2 ml-2" disabled={!recoveryScope || !hasRecoveryKey(recoveryScope)} onClick={async () => {
                if (!(await confirmSensitiveAdmin('Recovery Key export'))) { setRecoveryKeyMsg('Administrator confirmation cancelled.'); return; }
                const key = getRecoveryKey(recoveryScope);
                if (!key) { setRecoveryKeyMsg('This shop does not have a Recovery Key yet. Create an encrypted backup first.'); return; }
                const content = [
                  'NEXFIX POS - RECOVERY KEY',
                  'Shop Backup ID: ' + recoveryScope,
                  'Recovery Key: ' + key,
                  'Keep this file separate from encrypted backup files. Anyone with both can read the shop backup.',
                  '',
                ].join('\n');
                const saved = await saveVerifiedDesktopFile('RECOVERY_KEY.txt', content, 'recovery-key');
                const proofSaved = saved.ok && saved.verified && saved.sha256
                  ? await markRecoveryKeyExported(recoveryScope, saved.sha256)
                  : false;
                setRecoveryKeyMsg(saved.ok && saved.verified && proofSaved
                  ? 'RECOVERY_KEY.txt saved, read-back verified, and recovery proof recorded. Store it separately from the encrypted backup.'
                  : saved.ok && saved.verified
                    ? 'RECOVERY_KEY.txt was saved and verified, but its local proof could not be recorded. Re-export it before offline Safe Exit.'
                    : (saved.error || 'Recovery Key file was not saved.'));
              }}><Download size={14} /> Export RECOVERY_KEY.txt</button>
              <p className="text-[11px] text-faint mt-2">If Backup now says “Recovery Key mismatch”, import the original RECOVERY_KEY.txt from this shop instead of generating a new key.</p>
            </div>
            {recoveryKeyMsg && <p className={`text-[12px] font-medium mt-3 ${/failed|could not|cancelled|error|mismatch|not saved/i.test(recoveryKeyMsg) ? 'text-rose-500' : 'text-emerald-500'}`}>{recoveryKeyMsg}</p>}
            <p className="text-[11px] text-faint mt-3">{recoveryKeyReady ? 'Encrypted backups are ready for this shop on this device.' : 'The Recovery Key will be generated automatically when the first encrypted backup is created.'}</p>
          </div>

          <div className="card p-6 border border-violet-500/20">
            <h3 className="font-bold text-ink flex items-center gap-2 mb-2"><span className="w-8 h-8 rounded-lg bg-violet-500/10 text-violet-500 flex items-center justify-center"><Cloud size={15} /></span>Shop Backup Identity</h3>
            <p className="text-xs text-faint mb-4">This ID selects the isolated Google Drive backup partition for this shop. Keep it safe if the same shop needs to use another browser or PC.</p>
            <Field label="Current Shop Backup ID" hint="Read-only">
              <div className="flex gap-2">
                <input className="input flex-1 font-mono text-xs" value={driveShopId || getLocalShopId() || ''} readOnly />
                <button type="button" className="btn btn-soft shrink-0" onClick={copyShopBackupId} disabled={!getLocalShopId()}><Copy size={15} /> {shopIdCopied ? 'Copied' : 'Copy'}</button>
              </div>
            </Field>
            <div className="mt-4 pt-4 border-t border-line">
              <Field label="Use existing Shop Backup ID" hint="Use this when replacing/reinstalling a PC. It reconnects this POS to the same Google Drive shop partition.">
                <div className="flex gap-2">
                  <input className="input flex-1 font-mono text-xs" value={existingDriveShopId} onChange={e => { setExistingDriveShopId(e.target.value); setShopIdMsg(''); }} placeholder="Paste the existing Shop Backup ID" maxLength={100} />
                  <button type="button" className="btn btn-primary shrink-0" onClick={useExistingShopBackupId}>Use ID</button>
                </div>
              </Field>
            </div>
            {shopIdMsg && <p className={`text-[12px] font-medium mt-3 ${/could not|invalid|failed|not available|blocked|error/i.test(shopIdMsg) ? 'text-red-500' : 'text-emerald-500'}`}>{shopIdMsg}</p>}
          </div>

          <div className="card p-6">
            <h3 className="font-bold text-ink flex items-center gap-2 mb-2"><span className="w-8 h-8 rounded-lg bg-sky-500/10 text-sky-500 flex items-center justify-center"><Database size={15} /></span>Data &amp; Backup</h3>
            <p className="text-xs text-faint mb-3">Primary store: <b className="text-ink">IndexedDB</b> (large capacity). localStorage kept as fast cache. Works fully offline — auto-syncs when the network returns.</p>
            <div className="flex flex-wrap gap-2 mb-4 text-[11px] font-semibold"><span className={`badge ${connectivity === 'online' ? 'bg-emerald-500/15 text-emerald-600' : 'bg-rose-500/15 text-rose-500'}`}>{connectivity === 'online' ? '● ONLINE' : '● OFFLINE'}</span>{pendingQueueCount > 0 && <span className="badge bg-amber-500/15 text-amber-600">{pendingQueueCount} queued write(s)</span>}{backupMeta.lastManualBackupAt && <span className="badge bg-sky-500/10 text-sky-600">Last manual: {new Date(backupMeta.lastManualBackupAt).toLocaleString()}</span>}{backupMeta.lastAutoBackupAt && <span className="badge bg-violet-500/10 text-violet-600">Last auto: {new Date(backupMeta.lastAutoBackupAt).toLocaleString()}</span>}{backupMeta.lastCloudBackupAt && <span className="badge bg-emerald-500/10 text-emerald-600">Last cloud: {new Date(backupMeta.lastCloudBackupAt).toLocaleString()}</span>}{backupMeta.lastCloudBackupError && <span className="badge bg-rose-500/10 text-rose-600" title={backupMeta.lastCloudBackupError}>Last cloud error: {backupMeta.lastCloudBackupError}</span>}</div>
            {(recoveredQueueHold === true || recoveredQueueItems.some(op => op.type === 'inventory_unit_delete')) && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 mb-4">
                <div className="text-[12px] font-bold text-amber-700 dark:text-amber-300 mb-1">
                  {recoveredQueueHold === true ? 'Recovered Cloud operations are paused for safety' : 'Tracked-unit deletion is quarantined for manual review'}
                </div>
                <p className="text-[11px] text-amber-700 dark:text-amber-300">
                  {recoveredQueueHold === true
                    ? `${recoveredQueueCount} pending operation(s) are held locally. They will not sync until the shop Admin reviews them. Before resuming, confirm that no other POS installation is still syncing this shop and check whether these operations already reached Cloud.`
                    : 'Tracked-unit deletion is not replayed automatically because its current Cloud path uses two separate writes and could resurrect a unit if the app stops between them.'}
                </p>
                <p className="text-[10px] font-semibold text-amber-700 dark:text-amber-300 mt-3 mb-1">Read-only operation summary (type and ID only; payloads are hidden):</p>
                <p className="text-[10px] text-amber-700 dark:text-amber-300 mb-2">Only unscoped Sales and already-processed GRNs that exactly match the restored local records can be approved. Approval attaches the current verified Cloud Admin identity; it does not upload until you separately choose Review &amp; resume. Other operation types and mismatched identities remain blocked.</p>
                <div className="space-y-2 max-h-72 overflow-y-auto">
                  {(recoveredQueueHold === true ? recoveredQueueItems : recoveredQueueItems.filter(op => op.type === 'inventory_unit_delete')).map(op => (
                    <div key={op.id} className="rounded-lg border border-amber-500/20 bg-white/40 dark:bg-black/10 p-2">
                      <div className="text-[10px] font-semibold text-ink break-all">{op.type.replace(/_/g, ' ')} · {op.id}</div>
                      {op.type === 'inventory_unit_delete' && user?.role === 'admin' && (
                        <button type="button" className="btn btn-soft !py-1 !px-2 text-[10px] mt-2" onClick={() => void markRecoveredDeleteResolved(op)}>
                          Mark manually reconciled (do not replay)
                        </button>
                      )}
                      {(op.type === 'sale_create' || op.type === 'purchase_receive')
                        && user?.role === 'admin' && isMissingCloudScopeQueueOperation(op) && (
                        <button type="button" className="btn btn-soft !py-1 !px-2 text-[10px] mt-2" onClick={() => void approveRecoveredQueueOperation(op)}>
                          Approve for verified Cloud shop
                        </button>
                      )}
                    </div>
                  ))}
                </div>
                {recoveredQueueHold === true && (user?.role === 'admin'
                  ? <button type="button" className="btn btn-soft mt-3" onClick={() => void resumeRecoveredQueue()}>Review &amp; resume recovered operations</button>
                  : <p className="text-[11px] font-semibold mt-2">Ask the shop Admin to review and resume these operations.</p>)}
                {recoveredQueueMsg && <p className="text-[11px] font-semibold mt-2">{recoveredQueueMsg}</p>}
              </div>
            )}
            {recoveredQueueHold === null && (
              <p className="text-[11px] text-rose-500 mb-3">{recoveredQueueMsg || 'Checking recovered queue safety status…'}</p>
            )}
            <div className="rounded-xl border border-line bg-raised/40 p-3.5 mb-4"><div className="text-[12px] font-bold text-ink mb-2">Daily automatic backup</div><div className="flex flex-wrap items-center gap-2">{[0, 24].map(h => <button key={h} type="button" className={`btn !py-1.5 !px-3 text-[12px] ${autoHours === h ? 'btn-primary' : 'btn-soft'}`} onClick={async () => { setAutoHours(h); await setAutoBackupHours(h); setBackupMsg(h === 0 ? 'Auto-backup disabled' : 'Daily automatic backup enabled'); }}>{h === 0 ? 'OFF' : h === 24 ? 'Daily' : h < 1 ? `${Math.round(h * 60)}m` : `${h}h`}</button>)}</div><p className="text-[11px] text-faint mt-2">An encrypted backup is saved once per shop per calendar day. Repeated automatic runs on the same day safely update that day's existing Drive file. Online Exit waits for Cloud and Google Drive confirmation. If either is unavailable, an Admin can approve Exit only after a verified encrypted local recovery backup; the remote retry remains pending.</p></div>
            {(pendingExitBackup || pendingExitBackupInvalid) && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 mb-4">
                <div className="text-[12px] font-bold text-amber-700 dark:text-amber-300 mb-1">Offline recovery backup reconciliation</div>
                {pendingExitBackupInvalid ? (
                  <p className="text-[11px] text-amber-700 dark:text-amber-300">The saved Cloud/Drive retry record could not be read. Do not assume remote backup is complete.</p>
                ) : (
                  <>
                    <p className="text-[11px] text-amber-700 dark:text-amber-300">
                      Verified local file: <b>{pendingExitBackup?.fileName}</b>. Cloud: {pendingExitBackup?.cloudPending ? 'pending' : 'confirmed'}; Google Drive: {pendingExitBackup?.drivePending ? 'pending' : 'confirmed'}.
                    </p>
                    {pendingExitBackup?.cloudPending && !pendingExitBackup.cloudShopId && user?.role === 'admin' && (
                      <div className="mt-3">
                        <p className="text-[11px] text-amber-700 dark:text-amber-300 mb-2">The original Cloud shop ID was unavailable at Exit. Sign in to the correct shop account, verify the current Cloud shop ID below, then explicitly confirm before binding the pending retry.</p>
                        <p className="text-[11px] font-mono break-all mb-2">Current Cloud Shop ID: {getCloudShopId() || 'Not available'}</p>
                        <button
                          type="button"
                          className="btn btn-primary !py-1.5 !px-3 text-[11px]"
                          disabled={connectivity !== 'online' || !supabase || !getCloudShopId()}
                          onClick={async () => {
                            const currentCloudShopId = getCloudShopId();
                            if (!currentCloudShopId || !supabase || connectivity !== 'online') {
                              setPendingExitBackupMsg('Connect and sign in to the correct Cloud shop before confirming its identity.');
                              return;
                            }
                            const session = await supabase.auth.getSession();
                            if (session.error || !session.data.session) {
                              setPendingExitBackupMsg('Cloud sign-in is not active. Sign in to the correct shop account first.');
                              return;
                            }
                            // A valid session alone does not prove membership in the cached shop.
                            // Verify the signed-in account's active membership before binding.
                            const verifiedCloudShop = await ensureCloudShop('Nexfix Shop');
                            if (!verifiedCloudShop.ok || verifiedCloudShop.shopId !== currentCloudShopId || verifiedCloudShop.role !== 'admin') {
                              setPendingExitBackupMsg(verifiedCloudShop.error || 'The signed-in Cloud account is not an active Admin of this exact shop. No retry binding was changed.');
                              return;
                            }
                            if (!(await confirmSensitiveAdmin(`bind pending recovery backup ${pendingExitBackup.fileName} to Cloud shop ${currentCloudShopId}`))) {
                              setPendingExitBackupMsg('Admin confirmation cancelled. Cloud retry remains pending.');
                              return;
                            }
                            const stored = await idbGetMetaValue<unknown>('pending_exit_backup');
                            if (!isPendingExitBackup(stored) || stored.snapshotId !== pendingExitBackup.snapshotId) {
                              setPendingExitBackupInvalid(true);
                              setPendingExitBackupMsg('The pending recovery record changed or is invalid. No Cloud shop binding was changed.');
                              return;
                            }
                            const bound = bindPendingExitBackupCloudShop(stored, currentCloudShopId);
                            if (!bound || !(await idbPutMetaValue('pending_exit_backup', bound, 'strict'))) {
                              setPendingExitBackupMsg('Cloud shop binding was not saved. The retry remains pending.');
                              return;
                            }
                            setPendingExitBackup(bound);
                            setPendingExitBackupMsg('Cloud shop identity confirmed. The pending Cloud retry will run when the app wakes or reconnects.');
                            window.dispatchEvent(new Event('online'));
                          }}
                        >
                          Confirm this Cloud shop for retry
                        </button>
                      </div>
                    )}
                  </>
                )}
                {pendingExitBackupMsg && <p className="text-[11px] font-semibold mt-2 text-amber-700 dark:text-amber-300">{pendingExitBackupMsg}</p>}
              </div>
            )}
            <p className="text-[11px] text-faint mb-3">Encrypted manual backups include the current POS data and pending offline queue. After any restore or reinstall, recovered queue items stay paused until an Admin confirms that no other POS installation is still syncing and reviews the Cloud records.</p>
            <div className="flex flex-wrap gap-2.5">
              {can('act:export') && (
                <button
                  className="btn btn-soft"
                  onClick={async () => {
                    setBackupMsg('Preparing secure backup…');
                    const result = await runManualBackup();
                    setBackupMsg(result.ok ? 'Encrypted manual backup saved and verified successfully.' : (result.error || 'Backup download failed.'));
                  }}
                >
                  <Download size={15} /> Export backup
                </button>
              )}
              {user?.role === 'admin' && (
                <button className="btn btn-soft" onClick={() => fileRef.current?.click()}>
                  <Upload size={15} /> Import backup
                </button>
              )}
              <input
                ref={fileRef}
                type="file"
                accept=".json,.manifest.json,.part,application/json,text/plain,application/octet-stream"
                multiple
                className="hidden"
                onChange={e => {
                  const files = Array.from(e.target.files || []);
                  if (files.length) onImport(files);
                  e.target.value = '';
                }}
              />
              {pendingQueueCount > 0 && connectivity === 'online' && recoveredQueueHold === false && (
                <button
                  className="btn btn-emerald"
                  onClick={async () => {
                    const n = await flushOfflineQueue();
                    setBackupMsg(`Flushed ${n} queued write(s)`);
                  }}
                >
                  Sync now
                </button>
              )}
            </div>
            {(importMsg || backupMsg) && <p className={`text-[13px] font-medium mt-3 ${(importMsg || backupMsg).includes('success') || (importMsg || backupMsg).includes('downloaded') || (importMsg || backupMsg).includes('Flushed') || (importMsg || backupMsg).includes('Auto') || (importMsg || backupMsg).includes('Google') || (importMsg || backupMsg).includes('Reloading') ? 'text-emerald-500' : 'text-rose-500'}`}>{importMsg || backupMsg}</p>}
          </div>

          {user?.role === 'admin' && <div className="card p-6 border border-rose-500/25"><h3 className="font-bold text-rose-600 dark:text-rose-400 flex items-center gap-2 mb-2"><span className="w-8 h-8 rounded-lg bg-rose-500/10 text-rose-500 flex items-center justify-center"><RotateCcw size={15} /></span>Danger Zone</h3><p className="text-xs text-faint mb-4">Clear the current local dataset and restore the demo dataset. This action replaces local POS records and cannot be undone.</p><button className="btn btn-danger-soft" onClick={() => setConfirmReset(true)}><RotateCcw size={15} /> Clear Demo Data</button></div>}

          <div className="card p-6"><h3 className="font-bold text-ink flex items-center gap-2 mb-2"><span className="w-8 h-8 rounded-lg bg-emerald-500/10 text-emerald-600 flex items-center justify-center"><Cloud size={15} /></span>Google Drive Backup</h3><p className="text-xs text-faint mb-3">Automatic Google Drive backup is centrally managed. The POS sends each shop's backup to its own isolated folder; shop users do not need to configure a Google URL.</p><div className={`flex items-center gap-2 text-[12px] font-semibold mb-3 ${autoHours > 0 ? 'text-emerald-600' : 'text-slate-500 dark:text-slate-400'}`}>{autoHours > 0 ? <><CheckCircle2 size={15} /> Automatic backup is enabled</> : <>Automatic backup is disabled</>}</div>{!recoveryKeyReady && <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-3 text-[12px] font-semibold text-amber-700 dark:text-amber-300 mb-3">The first encrypted Google backup will generate the Recovery Key automatically. On a replacement PC, paste the saved Recovery Key before restoring.</div>}<div className="flex flex-wrap gap-2 mt-3">{user?.role === 'admin' && <><button type="button" className="btn btn-primary" disabled={!gEnabled || !recoveryScopeReady || connectivity !== 'online' || gRestoreBusy} onClick={runGoogleBackupNow}><Cloud size={15} /> {gRestoreBusy ? 'Uploading / confirming…' : 'Backup now to Google Drive'}</button><button type="button" className="btn btn-soft" disabled={!gEnabled || !recoveryScopeReady || connectivity !== 'online' || gRestoreBusy} onClick={requestGoogleRestore}><RotateCcw size={15} /> {gRestoreBusy ? 'Working…' : 'Restore latest Google backup'}</button></>}{user?.role === 'admin' && cloudSessionStatus.email && !phoneSalesShopId && <button type="button" className="btn btn-soft" disabled={!gEnabled || !recoveryScopeReady || !recoveryKeyReady || connectivity !== 'online' || cloudRecoveryBusy} onClick={recoverCloudSnapshotFromDrive}><Cloud size={15} /> {cloudRecoveryBusy ? 'Verifying recovery…' : 'Recover Cloud from restored Drive backup'}</button>}</div>{!gEnabled && user?.role === 'admin' && <p className="text-[12px] text-rose-500 mt-3">Google Drive restore is disabled in this installed build because its Google Backup API configuration is missing. Install a Windows build created with the production Google backup configuration; do not clear local data.</p>}{cloudRecoveryMsg && <p className={`text-[13px] font-medium mt-3 ${/failed|could not|different|requires|missing|not ready|not encrypted|cancelled|error|no verified/i.test(cloudRecoveryMsg) ? 'text-rose-500' : 'text-emerald-500'}`}>{cloudRecoveryMsg}</p>}{gMsg && <p className={`text-[13px] font-medium mt-3 ${/failed|unauthorized|outdated|invalid|missing|requires|could not|timed out|error|mismatch|not configured|not found|access|retry/i.test(gMsg) ? 'text-rose-500' : 'text-emerald-500'}`}>{gMsg}</p>}<p className="text-[11px] text-faint mt-3">If Windows is damaged or this POS is moved to a new PC, first use the existing Shop Backup ID above to reconnect to the same shop, then paste the Recovery Key from RECOVERY_KEY.txt and restore the latest encrypted backup.</p></div>
          <div className="card p-6"><h3 className="font-bold text-ink flex items-center gap-2 mb-3"><span className="w-8 h-8 rounded-lg bg-amber-500/10 text-amber-500 flex items-center justify-center"><ReceiptText size={15} /></span>Receipt Identity</h3><div className="flex flex-wrap gap-2"><Badge tone="violet">{form.shopName}</Badge><Badge tone="slate">{form.phone}</Badge><Badge tone="slate">{form.email}</Badge><Badge tone="amber">{form.exchangeDays}-day exchange policy</Badge></div><p className="text-xs text-faint mt-3">These print on every bill and price tag sheet.</p></div>
      </div>

      <Modal        open={confirmGoogleRestore !== null}
        onClose={() => { if (!gRestoreBusy) setConfirmGoogleRestore(null); }}
        title="Restore latest Google backup?"
        sub="This will replace the current local POS data"
      >
        <div className="rounded-xl bg-amber-500/[0.08] border border-amber-500/25 px-4 py-3 flex items-start gap-2.5 text-sm text-amber-600 dark:text-amber-400">
          <AlertTriangle size={16} className="shrink-0 mt-0.5" />
          <span>This will restore THIS SHOP ONLY. The selected cloud snapshot is scoped to the displayed Shop Backup ID and partition. It will replace the current local dataset. A safety checkpoint is created first, and the restore is cancelled if the checkpoint cannot be saved.</span>
        </div>
        {confirmGoogleRestore && (
          <div className="rounded-xl bg-raised border border-line px-4 py-3 mt-4 text-xs text-faint">
            <div><b className="text-ink">Shop name:</b> {confirmGoogleRestore.shopName || state.settings.shopName || 'Shop'}</div>
            <div className="mt-1"><b className="text-ink">Shop partition:</b> <span className="font-mono">{confirmGoogleRestore.shopPartition}</span></div>
            <div className="mt-1"><b className="text-ink">Shop Backup ID:</b> <span className="font-mono break-all">{confirmGoogleRestore.shopId}</span></div>
            <div className="mt-1"><b className="text-ink">Backup type:</b> {confirmGoogleRestore.kind || 'unknown'}</div>
            {confirmGoogleRestore.backedUpAt && (
              <div className="mt-1"><b className="text-ink">Backed up:</b> {new Date(confirmGoogleRestore.backedUpAt).toLocaleString()}</div>
            )}
          </div>
        )}
        <div className="flex gap-2.5 mt-5">
          <button className="btn btn-primary flex-1" disabled={gRestoreBusy} onClick={confirmGoogleRestoreNow}>
            <Cloud size={15} /> {gRestoreBusy ? 'Restoring…' : 'Restore backup'}
          </button>
          <button className="btn btn-soft flex-1" disabled={gRestoreBusy} onClick={() => setConfirmGoogleRestore(null)}>Cancel</button>
        </div>
      </Modal>
      <Modal open={confirmReset} onClose={() => setConfirmReset(false)} title="Clear demo data?" sub="Restore the demo seed"><div className="rounded-xl bg-amber-500/[0.08] border border-amber-500/25 px-4 py-3 flex items-start gap-2.5 text-sm text-amber-600 dark:text-amber-400"><AlertTriangle size={16} className="shrink-0 mt-0.5" />Products, sales, customers, expenses and settings will be replaced with the demo dataset. Export a backup first if you need your records.</div><div className="flex gap-2.5 mt-5"><button className="btn btn-danger-soft flex-1" onClick={async () => { if (await confirmSensitiveAdmin('clear local POS data')) { resetData(); setConfirmReset(false); } else { setBackupMsg('Administrator confirmation cancelled.'); } }}><RotateCcw size={15} /> Clear Demo Data</button><button className="btn btn-soft flex-1" onClick={() => setConfirmReset(false)}>Cancel</button></div></Modal>
    </div>
  );
}