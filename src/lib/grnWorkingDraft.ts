export interface GrnWorkingDraftRow {
  productId: string;
  qty: number;
  cost: number;
  sellingPrice: number;
  updateSellingPrice: boolean;
  unitText: string;
}

export interface GrnWorkingDraft {
  version: 1;
  id: string;
  editingId: string | null;
  supplierId: string;
  invoiceNo: string;
  notes: string;
  rows: GrnWorkingDraftRow[];
  savedAt: string;
  shopKey: string;
  branchId: string;
}

export interface GrnWorkingDraftScope {
  key: string;
  shopKey: string;
  branchId: string;
}

/** Scope unfinished GRN editor data to the actual local shop and POS branch. */
export function buildGrnWorkingDraftScope(
  cloudShopId: string,
  shopName: string,
  branchId: string,
): GrnWorkingDraftScope {
  const normalizedShopId = cloudShopId.trim();
  const normalizedShopName = shopName.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  const shopKey = normalizedShopId
    ? 'cloud:' + normalizedShopId
    : 'local:' + (normalizedShopName || 'local-shop');
  const normalizedBranchId = branchId.trim() || 'local-main';
  return {
    shopKey,
    branchId: normalizedBranchId,
    key: 'grn_working_draft_v1:' + encodeURIComponent(shopKey) + ':' + encodeURIComponent(normalizedBranchId),
  };
}

/** Reject malformed or mismatched recovery data without overwriting it. */
export function isValidGrnWorkingDraft(value: unknown): value is GrnWorkingDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const draft = value as Partial<GrnWorkingDraft>;
  if (
    draft.version !== 1 ||
    typeof draft.id !== 'string' || !draft.id.trim() ||
    (draft.editingId !== null && typeof draft.editingId !== 'string') ||
    typeof draft.supplierId !== 'string' ||
    typeof draft.invoiceNo !== 'string' ||
    typeof draft.notes !== 'string' ||
    !Array.isArray(draft.rows) ||
    typeof draft.savedAt !== 'string' || !Number.isFinite(Date.parse(draft.savedAt)) ||
    typeof draft.shopKey !== 'string' || !draft.shopKey.trim() ||
    typeof draft.branchId !== 'string' || !draft.branchId.trim()
  ) return false;

  return draft.rows.every(row => Boolean(
    row && typeof row === 'object' && !Array.isArray(row) &&
    typeof row.productId === 'string' &&
    typeof row.qty === 'number' && Number.isFinite(row.qty) &&
    typeof row.cost === 'number' && Number.isFinite(row.cost) &&
    typeof row.sellingPrice === 'number' && Number.isFinite(row.sellingPrice) &&
    typeof row.updateSellingPrice === 'boolean' &&
    typeof row.unitText === 'string'
  ));
}
