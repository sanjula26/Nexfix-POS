# NexFix Generic Crystal Report Template — Authoring Specification

Status: **design specification only; no binary `.rpt` is included yet.**

Target file name: `nexfix-report-table-v1.rpt`  
Manifest entry: `defaultTemplate` (generic report ID: `*`)  
Initial runtime floor: SAP Crystal Reports x64 .NET runtime `13.0.32.4286` (SP32), matching the currently reported shop-PC runtime.

## 1. Purpose

Create one reusable, read-only Crystal report layout for the report data already prepared by NexFix. It should present Sales, Profit, Stock, GRN, supplier, customer-credit and future report catalogue outputs without embedding report calculations or database access in Crystal.

The POS remains responsible for:
- date-range, shop and branch filtering;
- calculations, grouping, rounding, totals and business rules;
- localized report titles, descriptions, column labels and formatted values;
- producing the two-table in-memory DataSet.

Crystal is responsible for:
- page layout, typography, repeated headers, pagination and page numbering;
- preview, printing and supported Crystal export formats.

The template must never connect to Supabase, Google Drive or any external database.

## 2. Exact data contract

The helper supplies a DataSet named `NexfixCrystalData` with exactly two tables.

### ReportHeader — exactly one row

| Field | Type | Display purpose |
|---|---|---|
| ReportTitle | String | Main report heading |
| Description | String | Short report explanation |
| ShopName | String | Shop identity |
| BranchName | String | Selected branch or shop-wide label |
| BusinessTimezone | String | Timezone used for report boundaries |
| DateRange | String | Inclusive selected date range as prepared by POS |
| SearchFilter | String | Applied search/filter summary |
| ImportantNote | String | Optional warning or context |
| GeneratedAt | DateTime | Generation timestamp |
| Language | String | `en` or `si` |
| RowCount | Int32 | Number of data rows |
| Column01Header … Column32Header | String | Dynamic visible column labels |

### ReportRows — zero to 25,000 rows

| Field | Type | Display purpose |
|---|---|---|
| RowNumber | Int32 | Stable display row number |
| Column01 … Column32 | String | Preformatted display values |

All report values are intentionally sent as strings. Do not parse currency, quantities or dates and recalculate them in Crystal. Do not invent totals. If a total row is required, the NexFix report builder must supply it as a normal row.

The field names, order and types must match both `src/lib/crystalReport.ts` and `crystal-reports/NexfixCrystalData.xsd`. Do not rename fields in the designer.

## 3. Suggested page layout

1. **Page header:** NexFix/shop name, report title, optional description; restrained professional styling suitable for printing.
2. **Metadata block:** branch, inclusive date range, business timezone, applied filters and generated timestamp. Keep these readable on every page.
3. **Important note:** show only when non-empty; allow wrapping and growth.
4. **Column heading band:** bind the 32 possible header fields in order. Blank header slots must not display.
5. **Details section:** bind `ReportRows.RowNumber` and `Column01` … `Column32`. Blank unused slots must not display; long text must wrap or grow without clipping.
6. **Page footer:** page number / total pages and a concise generated-time label. Do not repeat sensitive customer data in the footer.

Repeat the column heading band when details continue to another page. Keep shop, branch and date scope visible so printed pages cannot easily be separated from their report context.

## 4. Page size and wide reports

- Start with A4 landscape for ordinary reports with a small number of columns.
- Evaluate A3 landscape or a second wide layout for wider reports on printers that support it.
- Do not shrink 17–32 columns to unreadable text merely to force them onto one page. The final template must be checked with real data and real printers.
- If the column count is too wide for legible Crystal output, show a clear limitation and use NexFix's existing XLSX/CSV export for the full-width dataset. Do not silently omit columns.

## 5. Sinhala and English

- The POS supplies already-localized titles, descriptions, column headings and cell values. The template should display those strings unchanged.
- Test Sinhala and English in the same report, including mixed-language customer/product names, Rs currency values, punctuation and long text.
- On the dedicated authoring/test PC, use a Unicode Sinhala font such as Noto Sans Sinhala and a compatible Latin font. Verify that the same font is available on each target PC or that the exported PDF embeds/substitutes it correctly.
- Check PDF output for missing glyph boxes, broken combining marks, clipped characters and incorrect line heights. Do not mark Sinhala support complete based on the Crystal preview alone.

## 6. Runtime and compatibility

- The approved future development-toolchain direction is Visual Studio 2026 + SAP Crystal Reports for Visual Studio SP40 on a dedicated development/test PC; nothing is installed by this change.
- The existing shop-PC x64 runtime is reported as SP32 `13.0.32.4286`. A template authored with SP40 must not be enabled on an SP32 runtime; it requires a coordinated compatible runtime on every target PC. If the first deployment must remain on SP32, use a matching SP32 authoring environment and verify it on that runtime.
- Do not install or upgrade Crystal components on a shop PC as part of template authoring. Resolve the authoring/runtime pairing before creating the binary template.
- The manifest must keep `defaultTemplateEnabled: false` until the real `.rpt` passes the complete Windows acceptance checklist. Each report-specific entry must also contain `enabled: true` only after review.
- The helper advertises or resolves a template only when its explicit enable flag is true, the file exists inside the controlled template directory, and the runtime meets the manifest minimum.
- Keep the one-render-at-a-time lock and the existing helper path / request-size / row-count protections.

## 7. Acceptance checklist before enabling the manifest

- [ ] Open the authored `.rpt` in the SP32 designer and verify its DataSet/table/field names against the XSD.
- [ ] Load synthetic data with 0, 1 and many rows.
- [ ] Verify blank unused columns are hidden and visible columns remain in the correct order.
- [ ] Verify multi-page output repeats the table headings and page numbering is correct.
- [ ] Verify long names, notes, product descriptions and values wrap without overlap or clipping.
- [ ] Verify Sinhala-only, English-only and mixed Sinhala/English output in PDF and viewer.
- [ ] Verify date-range, shop and branch metadata are displayed exactly as supplied by NexFix.
- [ ] Verify totals are those supplied by the POS report builder, not recomputed by Crystal.
- [ ] Verify PDF, XLS, RTF and DOC output; verify native viewer print and printer selection.
- [ ] Test on a Windows x64 machine with the exact SP32 runtime build `13.0.32.4286`.
- [ ] Review the generated files and compare totals/row counts against the source report data.
- [ ] Only then add the generic default template to the packaged template directory and explicitly set `defaultTemplateEnabled` to `true` in the manifest.

## 8. Important implementation boundary

A Markdown specification or XSD is **not** a Crystal `.rpt` file. The binary report must be authored and saved by the licensed SAP Crystal Reports designer. Until that file exists and passes the Windows runtime acceptance checklist, leave the manifest unenabled and retain NexFix's built-in Print/Save PDF, XLSX and CSV paths.
