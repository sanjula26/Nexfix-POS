import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createCrystalReportRequest } from '../src/lib/crystalReport.ts';

const base = {
  reportId: 'sales-by-hour',
  title: 'Hourly Sales',
  description: 'Sales grouped by hour',
  shopName: 'NexFix',
  branchName: 'Main',
  businessTimezone: 'Asia/Colombo',
  dateRange: '2026-12-01 to 2026-12-17',
  searchFilter: 'All rows',
  generatedAt: '2026-12-17T09:00:00.000Z',
  language: 'en' as const,
  columns: ['Hour', 'Bills', 'Sales'],
  rows: [['09:00', 4, 'Rs 12,000.00'], ['10:00', 7, 'Rs 21,500.00']],
};

test('Crystal adapter builds the fixed header and row DataSet schema', () => {
  const result = createCrystalReportRequest(base);
  assert.equal(result.tables.length, 2);
  assert.equal(result.tables[0].name, 'ReportHeader');
  assert.equal(result.tables[0].columns.length, 43);
  assert.equal(result.tables[0].rows[0][0], 'Hourly Sales');
  assert.equal(result.tables[0].rows[0][11], 'Hour');
  assert.equal(result.tables[1].name, 'ReportRows');
  assert.equal(result.tables[1].columns.length, 33);
  assert.deepEqual(result.tables[1].rows[0].slice(0, 4), [1, '09:00', '4', 'Rs 12,000.00']);
  assert.equal(result.tables[1].rows[1][0], 2);
});

test('Crystal adapter rejects unsafe report IDs, malformed rows and wide datasets', () => {
  assert.throws(() => createCrystalReportRequest({ ...base, reportId: '../sales' }), /Invalid Crystal report ID/);
  assert.throws(() => createCrystalReportRequest({ ...base, rows: [['short']] }), /do not match/);
  assert.throws(() => createCrystalReportRequest({ ...base, columns: Array.from({ length: 33 }, (_, i) => String(i)), rows: [] }), /up to 32 columns/);
});

test('Crystal adapter rejects oversized row counts and cell values', () => {
  assert.throws(() => createCrystalReportRequest({ ...base, rows: Array.from({ length: 25001 }, () => base.rows[0]) }), /25,000 rows/);
  assert.throws(() => createCrystalReportRequest({ ...base, rows: [['x'.repeat(12001), 1, 2]] }), /cell is too large/);
});


test('Crystal generic templates are accepted by both preview and export IPC gates', () => {
  const main = readFileSync(new URL('../electron/main.cjs', import.meta.url), 'utf8');
  const genericAllowlistChecks = main.match(/!health\.availableReportIds\.includes\(reportId\) && !health\.availableReportIds\.includes\('\*'\)/g) || [];
  assert.equal(genericAllowlistChecks.length, 2, 'both Crystal export and viewer preview must accept a compatible generic template');
});

test('Crystal bridge advertises and resolves the generic default template with its runtime floor', () => {
  const bridge = readFileSync(new URL('../crystal-helper/Program.cs', import.meta.url), 'utf8');
  const availableStart = bridge.indexOf('private static List<string> GetAvailableTemplates');
  const runtimeStart = bridge.indexOf('private static string GetRuntimeFileVersion');
  const resolveStart = bridge.indexOf('private static string ResolveTemplate');
  const datasetStart = bridge.indexOf('private static DataSet BuildDataSet');
  assert.ok(availableStart >= 0 && runtimeStart > availableStart, 'template discovery implementation must exist');
  assert.ok(resolveStart >= 0 && datasetStart > resolveStart, 'template resolution implementation must exist');
  const discovery = bridge.slice(availableStart, runtimeStart);
  const resolution = bridge.slice(resolveStart, datasetStart);
  assert.match(discovery, /File\.Exists\(Path\.Combine\(templatesDirectory, defaultTemplate\)\)\) ids\.Add\("\*"\)/);
  assert.match(resolution, /string defaultTemplate = GetString\(manifest, "defaultTemplate", 120\)/);
  assert.match(resolution, /MeetsMinimumRuntimeVersion\(runtimeFileVersion: GetRuntimeFileVersion\(\), minimumRuntimeVersion: defaultMinimumVersion\)/);
  assert.match(resolution, /File\.Exists\(defaultPath\)/);
});
