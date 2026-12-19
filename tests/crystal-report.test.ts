import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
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
  assert.ok(discovery.includes('IsEnabled(manifest, "defaultTemplateEnabled")'));
  assert.ok(discovery.includes('IsEnabled(item, "enabled")'));
  assert.ok(resolution.includes('IsEnabled(item, "enabled")'));
  assert.ok(resolution.includes('IsEnabled(manifest, "defaultTemplateEnabled")'));
  assert.match(resolution, /string defaultTemplate = GetString\(manifest, "defaultTemplate", 120\)/);
  assert.match(resolution, /MeetsMinimumRuntimeVersion\(runtimeFileVersion: GetRuntimeFileVersion\(\), minimumRuntimeVersion: defaultMinimumVersion\)/);
  assert.match(resolution, /File\.Exists\(defaultPath\)/);
});

test('Crystal DataSet XSD field names and order match the TypeScript adapter', () => {
  const xsd = readFileSync(new URL('../crystal-reports/NexfixCrystalData.xsd', import.meta.url), 'utf8');
  const headerStart = xsd.indexOf('<xs:element name="ReportHeader">');
  const rowsStart = xsd.indexOf('<xs:element name="ReportRows">');
  assert.ok(headerStart >= 0 && rowsStart > headerStart, 'both DataSet tables must exist in the XSD');
  const headerSchema = xsd.slice(headerStart, rowsStart);
  const rowsSchema = xsd.slice(rowsStart);
  const headerNames = [...headerSchema.matchAll(/<xs:element name="([^"]+)" type=/g)].map(match => match[1]);
  const rowNames = [...rowsSchema.matchAll(/<xs:element name="([^"]+)" type=/g)].map(match => match[1]);
  const expectedHeader = [
    'ReportTitle', 'Description', 'ShopName', 'BranchName', 'BusinessTimezone',
    'DateRange', 'SearchFilter', 'ImportantNote', 'GeneratedAt', 'Language', 'RowCount',
    ...Array.from({ length: 32 }, (_, index) => `Column${String(index + 1).padStart(2, '0')}Header`),
  ];
  const expectedRows = [
    'RowNumber',
    ...Array.from({ length: 32 }, (_, index) => `Column${String(index + 1).padStart(2, '0')}`),
  ];
  assert.deepEqual(headerNames, expectedHeader);
  assert.deepEqual(rowNames, expectedRows);
});

test('Crystal template manifest never enables a missing report file', () => {
  const manifest = JSON.parse(readFileSync(new URL('../crystal-reports/templates/manifest.json', import.meta.url), 'utf8'));
  const templateDirectory = new URL('../crystal-reports/templates/', import.meta.url);
  assert.equal(manifest.minimumRuntimeVersion, '13.0.32.4286');
  assert.equal(manifest.defaultTemplate, 'nexfix-report-table-v1.rpt');
  assert.equal(manifest.defaultTemplateEnabled, false, 'the generic template must remain disabled until Windows acceptance is complete');
  assert.ok(Array.isArray(manifest.reports));
  for (const report of manifest.reports) {
    assert.equal(report.enabled, true, 'every listed report must be explicitly enabled');
    assert.match(report.id, /^[A-Za-z0-9_-]{1,80}$/);
    assert.ok(existsSync(new URL(report.fileName, templateDirectory)), `enabled Crystal report template is missing: ${report.fileName}`);
  }
});

test('generic Crystal template authoring specification documents the tested DataSet contract', () => {
  const spec = readFileSync(new URL('../crystal-reports/templates/TEMPLATE_AUTHORING_SPEC.md', import.meta.url), 'utf8');
  assert.match(spec, /ReportHeader/);
  assert.match(spec, /ReportRows/);
  assert.match(spec, /Column32Header/);
  assert.match(spec, /Column32/);
  assert.match(spec, /Sinhala and English/);
  assert.match(spec, /binary report must be authored/);
});
