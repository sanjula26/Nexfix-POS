import type { Sale } from './types';

/**
 * Protects spreadsheet-facing text cells against formula injection.
 * OWASP notes that tab-prefixing formula-leading cells is an Excel-oriented
 * mitigation; the tab is intentionally retained in the exported text.
 */
function csvTextCell(value: unknown): string {
  const text = String(value ?? '');
  const formulaLike = /^[\u0000-\u0020]*[=+\-@＝＋－＠]/u.test(text);
  const safeText = formulaLike ? `\t${text}` : text;
  return `"${safeText.replace(/"/g, '""')}"`;
}

function csvNumberCell(value: unknown): string {
  const number = Number(value);
  return Number.isFinite(number) ? String(number) : '0';
}

/** Build a spreadsheet-safe CSV from only the sales supplied by the caller. */
export function buildPhoneSalesCsv(sales: readonly Sale[]): string {
  const headers = [
    'Bill number',
    'Date',
    'Customer',
    'Cashier',
    'Status',
    'Payment method',
    'Items',
    'Subtotal',
    'Discount',
    'Tax',
    'Total',
    'Amount paid',
    'Change',
  ];

  const rows = sales.map((sale) => [
    csvTextCell(sale.billNo),
    csvTextCell(sale.date),
    csvTextCell(sale.customerName || ''),
    csvTextCell(sale.cashierName || ''),
    csvTextCell(sale.status),
    csvTextCell(sale.payments?.length
      ? sale.payments.map((payment) => payment.method).join(' + ')
      : sale.payment),
    csvTextCell(sale.items.map((item) => `${item.name} × ${item.qty}`).join('; ')),
    csvNumberCell(sale.subtotal),
    csvNumberCell(sale.discount),
    csvNumberCell(sale.tax),
    csvNumberCell(sale.total),
    csvNumberCell(sale.amountPaid),
    csvNumberCell(sale.change),
  ].join(','));

  return `\uFEFF${headers.map(csvTextCell).join(',')}\r\n${rows.join('\r\n')}`;
}
