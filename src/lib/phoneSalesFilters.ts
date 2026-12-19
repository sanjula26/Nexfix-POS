import type { Sale } from './types';

export type PhoneSalesPaymentFilter = 'all' | Sale['payment'];
export type PhoneSalesStatusFilter = 'all' | Sale['status'];

/** Filter only the sales already loaded for the selected date; never changes or writes POS data. */
export function filterPhoneSales(
  sales: readonly Sale[],
  searchQuery: string,
  paymentFilter: PhoneSalesPaymentFilter = 'all',
  statusFilter: PhoneSalesStatusFilter = 'all',
): Sale[] {
  const term = searchQuery.trim().toLowerCase();

  return sales.filter((sale) => {
    if (paymentFilter !== 'all') {
      const methods = sale.payments?.length
        ? sale.payments.map((payment) => payment.method)
        : [sale.payment];
      if (!methods.includes(paymentFilter)) return false;
    }

    if (statusFilter !== 'all' && sale.status !== statusFilter) return false;
    if (!term) return true;

    const searchableText = [
      sale.billNo,
      sale.customerName || '',
      sale.cashierName || '',
      ...sale.items.map((item) => item.name || ''),
    ].join(' ').toLowerCase();

    return searchableText.includes(term);
  });
}
