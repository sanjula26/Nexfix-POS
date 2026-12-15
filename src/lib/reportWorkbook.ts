import { ExcelWriter } from 'excel-bridge';
import type { CellStyle, ExcelData, CellValue } from 'excel-bridge';

export type ReportCell = string | number | boolean | Date | null;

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
