export interface ReportPage<T> {
  page: number;
  pageSize: number;
  pageCount: number;
  startIndex: number;
  endIndex: number;
  rows: T[];
}

/** Return a bounded page without mutating the source report rows. */
export function paginateReportRows<T>(
  rows: readonly T[],
  requestedPage: number,
  requestedPageSize: number,
): ReportPage<T> {
  const pageSize = Number.isFinite(requestedPageSize) && requestedPageSize > 0
    ? Math.max(1, Math.trunc(requestedPageSize))
    : 50;
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Number.isFinite(requestedPage)
    ? Math.min(pageCount, Math.max(1, Math.trunc(requestedPage)))
    : 1;
  const startIndex = Math.min(rows.length, (page - 1) * pageSize);
  const endIndex = Math.min(rows.length, startIndex + pageSize);
  return {
    page, pageSize, pageCount, startIndex, endIndex,
    rows: rows.slice(startIndex, endIndex),
  };
}
