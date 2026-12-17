const DEFAULT_TIMEZONE = 'Asia/Colombo';
const dateKey = (date: Date, timezone = DEFAULT_TIMEZONE): string => {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
    const get = (type: string) => parts.find(part => part.type === type)?.value || '';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch {
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
  }
};

type DatedRecord = { date?: string; businessDate?: string; businessTimezone?: string; createdAt?: string; receivedAt?: string };
type SystemStartState = Partial<{
  sales: DatedRecord[];
  purchases: DatedRecord[];
  expenses: DatedRecord[];
  products: DatedRecord[];
  customers: DatedRecord[];
  suppliers: DatedRecord[];
  units: DatedRecord[];
  repairs: DatedRecord[];
  warrantyClaims: DatedRecord[];
  purchaseReturns: DatedRecord[];
  grns: DatedRecord[];
}>;

export function isValidDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

/**
 * Derive the first recorded business-data date for legacy shops.
 * The result is persisted by the state migration so deleting old rows later
 * cannot silently move the reporting start date forward.
 */
export function deriveSystemStartDate(state: SystemStartState, fallback = new Date(), timezone = DEFAULT_TIMEZONE): string {
  const values: string[] = [];
  const add = (records?: DatedRecord[], field: keyof DatedRecord = 'date') => {
    for (const record of records || []) {
      const raw = record?.[field];
      if (typeof raw !== 'string') continue;
      const key = raw.trim().slice(0, 10);
      if (isValidDateKey(key)) values.push(key);
    }
  };

  for (const sale of state.sales || []) {
    if (isValidDateKey(sale.businessDate)) {
      values.push(sale.businessDate);
      continue;
    }
    if (typeof sale.date !== 'string') continue;
    const raw = sale.date.trim();
    const datePrefix = raw.slice(0, 10);
    const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
    if (/^\d{4}-\d{2}-\d{2}/.test(raw) && !isValidDateKey(datePrefix)) continue;
    const key = isDateOnly
      ? datePrefix
      : dateKey(new Date(raw), sale.businessTimezone || timezone);
    if (isValidDateKey(key)) values.push(key);
  }
  add(state.purchases);
  add(state.expenses);
  add(state.products, 'createdAt');
  add(state.customers, 'createdAt');
  add(state.suppliers, 'createdAt');
  add(state.units, 'createdAt');
  add(state.repairs, 'receivedAt');
  add(state.warrantyClaims, 'createdAt');
  add(state.purchaseReturns);
  add(state.grns);

  values.sort();
  return values[0] || dateKey(fallback, timezone);
}

/**
 * Include newly imported historical rows without ever moving an established
 * reporting start date forward when old rows are later deleted.
 */
export function getEffectiveSystemStartDate(state: SystemStartState, persisted: unknown, fallback = new Date(), timezone = DEFAULT_TIMEZONE): string {
  const derived = deriveSystemStartDate(state, fallback, timezone);
  return isValidDateKey(persisted) && persisted < derived ? persisted : derived;
}
