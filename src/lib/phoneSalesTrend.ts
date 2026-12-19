export type PhoneSalesTrendRow = {
  business_date: string | null;
  total: number | string | null;
  status: string | null;
};

export type PhoneSalesTrendDay = {
  date: string;
  bills: number;
  completedBills: number;
  revenue: number;
};

/** Build a complete seven-day series ending on a validated YYYY-MM-DD date. */
export function buildPhoneSalesTrend(rows: readonly PhoneSalesTrendRow[], endDate: string): PhoneSalesTrendDay[] {
  const match = /^(\\d{4})-(\\d{2})-(\\d{2})$/.exec(endDate);
  if (!match) throw new Error('A valid end date is required for the sales trend.');
  const end = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (end.toISOString().slice(0, 10) !== endDate) throw new Error('A valid end date is required for the sales trend.');

  const days: PhoneSalesTrendDay[] = [];
  const byDate = new Map<string, PhoneSalesTrendDay>();
  for (let offset = 6; offset >= 0; offset -= 1) {
    const date = new Date(end);
    date.setUTCDate(date.getUTCDate() - offset);
    const key = date.toISOString().slice(0, 10);
    const day = { date: key, bills: 0, completedBills: 0, revenue: 0 };
    days.push(day);
    byDate.set(key, day);
  }

  for (const row of rows) {
    const day = byDate.get(String(row.business_date || ''));
    if (!day) continue;
    day.bills += 1;
    if (row.status !== 'refunded' && row.status !== 'reversed') {
      day.completedBills += 1;
      const total = Number(row.total);
      if (Number.isFinite(total)) day.revenue += total;
    }
  }

  return days;
}
