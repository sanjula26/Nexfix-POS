import { ExcelWriter } from 'excel-bridge';
import type { CellStyle, ExcelData, CellValue } from 'excel-bridge';

export type ReportCell = string | number | boolean | Date | null;

/** Stable shop/branch context included with exported reports for traceability. */
export function buildReportScopeMetadataRows(scope: { shopName?: string; branchId?: string; businessTimezone?: string }): [string, string][] {
  return [
    ['Shop', scope.shopName?.trim() || 'Shop name not configured'],
    ['Configured branch ID', scope.branchId?.trim() || 'Not set / local default'],
    ['Business timezone', scope.businessTimezone?.trim() || 'Asia/Colombo'],
  ];
}

export interface ReportSheetInput {
  name: string;
  headers: string[];
  rows: ReportCell[][];
  dateColumns?: number[];
  moneyColumns?: number[];
  numberColumns?: number[];
  percentColumns?: number[];
}

const HEADER_STYLE: CellStyle = {
  bold: true,
  background: '#1F4E78',
  color: '#FFFFFF',
  border: 'thin',
};

const DATE_FORMAT = 'yyyy-mm-dd hh:mm';
const MONEY_FORMAT = '#,##0.00;[Red](#,##0.00)';
const NUMBER_FORMAT = '#,##0.##';
const PERCENT_FORMAT = '0.00%';

const REPORT_MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/** Parse the en-GB date strings rendered by ReportView without guessing arbitrary text. */
function parseReportDateForExcel(value: string): Date | null {
  const trimmed = value.trim();
  const monthName = /^(\d{1,2}) ([A-Za-z]{3}) (\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(trimmed);
  const numericDate = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(trimmed);
  const match = monthName || numericDate;
  if (!match) return null;

  const day = Number(match[1]);
  const month = monthName ? REPORT_MONTHS[match[2].toLowerCase()] : Number(match[2]) - 1;
  const year = Number(match[3]);
  const hour = Number(match[4] || 0);
  const minute = Number(match[5] || 0);
  const second = Number(match[6] || 0);
  if (month === undefined || month < 0 || month > 11 || day < 1 || day > 31
    || hour > 23 || minute > 59 || second > 59) return null;

  const date = new Date(year, month, day, hour, minute, second);
  return date.getFullYear() === year && date.getMonth() === month && date.getDate() === day
    ? date
    : null;
}
const MAX_EXCEL_ROWS = 1_048_576;

function excelColumnName(columnCount: number): string {
  let value = columnCount;
  let name = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

function toExcelSheet(input: ReportSheetInput): ExcelData {
  if (!input.name.trim()) throw new Error('Excel report sheet name cannot be empty.');
  if (input.headers.length === 0) throw new Error(`Excel report sheet "${input.name}" needs at least one column.`);
  if (input.rows.length + 1 > MAX_EXCEL_ROWS) {
    throw new Error(`Excel report sheet "${input.name}" exceeds the worksheet row limit.`);
  }
  if (input.rows.some(row => row.length > input.headers.length)) {
    throw new Error(`Excel report sheet "${input.name}" contains a row wider than its header.`);
  }

  const styles: Record<string, CellStyle> = {};
  input.headers.forEach((_, column) => {
    styles[`0-${column}`] = HEADER_STYLE;
  });

  input.rows.forEach((row, rowIndex) => {
    const excelRow = rowIndex + 1;
    for (const column of input.dateColumns ?? []) {
      if (row[column] instanceof Date) styles[`${excelRow}-${column}`] = { numberFormat: DATE_FORMAT };
    }
    for (const column of input.moneyColumns ?? []) {
      styles[`${excelRow}-${column}`] = { numberFormat: MONEY_FORMAT };
    }
    for (const column of input.numberColumns ?? []) {
      styles[`${excelRow}-${column}`] = { numberFormat: NUMBER_FORMAT };
    }
    for (const column of input.percentColumns ?? []) {
      styles[`${excelRow}-${column}`] = { numberFormat: PERCENT_FORMAT };
    }
  });

  const data: CellValue[][] = [input.headers, ...input.rows];
  const lastRow = Math.max(1, data.length);
  const lastColumn = excelColumnName(input.headers.length);

  return {
    data,
    styles,
    options: {
      name: input.name,
      freezePane: { row: 1 },
      autoWidth: true,
      autoFilter: { range: `A1:${lastColumn}${lastRow}` },
    },
  };
}

/**
 * Convert formatted currency and grouped numeric strings to real Excel numbers.
 * Detail-report tables intentionally render values for people (for example, "Rs. 1,234.50"),
 * but those strings must not remain text cells in XLSX exports.
 */
export function normalizeReportRowsForExcel(
  rows: readonly ReportCell[][],
  moneyColumns: readonly number[],
  numberColumns: readonly number[],
  percentColumns: readonly number[] = [],
  dateColumns: readonly number[] = [],
): ReportCell[][] {
  const moneyIndexes = new Set(moneyColumns);
  const numberIndexes = new Set(numberColumns);
  const percentIndexes = new Set(percentColumns);
  const dateIndexes = new Set(dateColumns);
  const groupedNumber = /^-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;

  return rows.map(row => row.map((value, index) => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : '';
    if (typeof value !== 'string') return value;

    const trimmed = value.trim();
    if (dateIndexes.has(index)) return parseReportDateForExcel(trimmed) ?? value;
    if (moneyIndexes.has(index)) {
      const match = /^Rs\.\s*(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)$/i.exec(trimmed);
      if (match) return Number(match[1].replace(/,/g, ''));
    }
    if (numberIndexes.has(index) && groupedNumber.test(trimmed)) {
      return Number(trimmed.replace(/,/g, ''));
    }
    if (percentIndexes.has(index)) {
      const match = /^(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)%$/.exec(trimmed);
      if (match) return Number(match[1].replace(/,/g, '')) / 100;
    }
    return value;
  }));
}

/**
 * Build a formatted, multi-sheet XLSX workbook from already-calculated report rows.
 * All user-supplied strings remain literal text; formulas are never inferred from cell text.
 */
export function createReportWorkbookBlob(sheets: readonly ReportSheetInput[]): Blob {
  if (sheets.length === 0) throw new Error('At least one report sheet is required.');
  const writer = new ExcelWriter({
    creator: 'Nexfix POS',
    title: 'Nexfix POS Report',
    subject: 'Sales, inventory and operations report',
  });
  return writer.createWorkbook(sheets.map(toExcelSheet));
}
