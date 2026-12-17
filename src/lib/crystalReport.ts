export type CrystalCell = string | number | boolean | null | undefined;

export interface CrystalReportRequest {
  reportId: string;
  tables: Array<{
    name: string;
    columns: Array<{ name: string; type: 'string' | 'int' | 'datetime' }>;
    rows: CrystalCell[][];
  }>;
}

export interface CrystalReportInput {
  reportId: string;
  title: string;
  description: string;
  shopName: string;
  branchName: string;
  businessTimezone: string;
  dateRange: string;
  searchFilter: string;
  importantNote?: string;
  generatedAt: string;
  language: 'en' | 'si';
  columns: string[];
  rows: CrystalCell[][];
}

export const CRYSTAL_MAX_COLUMNS = 32;
export const CRYSTAL_MAX_ROWS = 25000;
export const CRYSTAL_MAX_REQUEST_BYTES = 12 * 1024 * 1024;
const MAX_CELL_CHARS = 12000;

const safeText = (value: CrystalCell): string => {
  const text = value == null ? '' : String(value);
  if (text.length > MAX_CELL_CHARS) throw new Error('A report cell is too large for Crystal Reports.');
  return text;
};

export function createCrystalReportRequest(input: CrystalReportInput): CrystalReportRequest {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(input.reportId)) throw new Error('Invalid Crystal report ID.');
  if (!input.columns.length || input.columns.length > CRYSTAL_MAX_COLUMNS) {
    throw new Error('Crystal Reports supports up to 32 columns per report. Use Excel for wider reports.');
  }
  if (input.rows.length > CRYSTAL_MAX_ROWS) {
    throw new Error('Crystal Reports is limited to 25,000 rows per export. Use Excel or CSV for larger reports.');
  }
  if (input.rows.some(row => row.length !== input.columns.length)) {
    throw new Error('Report rows do not match the report column count.');
  }

  const headerColumns = [
    { name: 'ReportTitle', type: 'string' as const },
    { name: 'Description', type: 'string' as const },
    { name: 'ShopName', type: 'string' as const },
    { name: 'BranchName', type: 'string' as const },
    { name: 'BusinessTimezone', type: 'string' as const },
    { name: 'DateRange', type: 'string' as const },
    { name: 'SearchFilter', type: 'string' as const },
    { name: 'ImportantNote', type: 'string' as const },
    { name: 'GeneratedAt', type: 'datetime' as const },
    { name: 'Language', type: 'string' as const },
    { name: 'RowCount', type: 'int' as const },
    ...Array.from({ length: CRYSTAL_MAX_COLUMNS }, (_, index) => ({
      name: `Column${String(index + 1).padStart(2, '0')}Header`,
      type: 'string' as const,
    })),
  ];
  const headerValues: CrystalCell[] = [
    input.title, input.description, input.shopName, input.branchName,
    input.businessTimezone, input.dateRange, input.searchFilter,
    input.importantNote || '', input.generatedAt, input.language, input.rows.length,
    ...Array.from({ length: CRYSTAL_MAX_COLUMNS }, (_, index) => input.columns[index] || ''),
  ];
  const rowColumns = [
    { name: 'RowNumber', type: 'int' as const },
    ...Array.from({ length: CRYSTAL_MAX_COLUMNS }, (_, index) => ({
      name: `Column${String(index + 1).padStart(2, '0')}`,
      type: 'string' as const,
    })),
  ];
  const rowValues = input.rows.map((row, rowIndex) => [
    rowIndex + 1,
    ...Array.from({ length: CRYSTAL_MAX_COLUMNS }, (_, columnIndex) =>
      columnIndex < input.columns.length ? safeText(row[columnIndex]) : ''),
  ]);

  const request: CrystalReportRequest = {
    reportId: input.reportId,
    tables: [
      { name: 'ReportHeader', columns: headerColumns, rows: [headerValues] },
      { name: 'ReportRows', columns: rowColumns, rows: rowValues },
    ],
  };
  const encodedBytes = new TextEncoder().encode(JSON.stringify(request)).byteLength;
  if (encodedBytes > CRYSTAL_MAX_REQUEST_BYTES) {
    throw new Error('Crystal report data exceeds the 12 MB safety limit. Use Excel or CSV instead.');
  }
  return request;
}
