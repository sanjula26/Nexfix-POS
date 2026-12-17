# NexFix Crystal template schema (version 1)

The first Crystal template is intentionally generic so it can format any detailed Report Center dataset without copying POS business logic into Crystal formulas. The matching XSD is available at crystal-reports/NexfixCrystalData.xsd. All calculations, shop/branch scoping, date filtering, and permissions remain in NexFix POS. Crystal is a local presentation/export engine only.

## Required DataSet

DataSet name: NexfixCrystalData

### ReportHeader (one row)

| Field | Type | Meaning |
|---|---|---|
| ReportTitle | string | Current report title in selected language |
| Description | string | Report description |
| ShopName | string | Active shop |
| BranchName | string | Active branch label |
| BusinessTimezone | string | Shop business timezone |
| DateRange | string | Inclusive report range or Current snapshot |
| SearchFilter | string | Applied report search or All rows |
| ImportantNote | string | Report note, if any |
| GeneratedAt | datetime | Local export timestamp |
| Language | string | en or si |
| RowCount | int | Filtered row count |
| Column01Header ... Column32Header | string | Column headings; unused headings are empty |

### ReportRows (up to 25,000 rows)

| Field | Type | Meaning |
|---|---|---|
| RowNumber | int | One-based row order |
| Column01 ... Column32 | string | Already formatted cell text, preserving Sinhala, dates and Rs values |

The template should use landscape orientation, repeat the report title and column headings on each page, keep rows together where practical, show page number / total pages, and support long Sinhala text without clipping. Use a readable font installed on standard Windows PCs. Do not connect the template to a database; the helper supplies the complete in-memory DataSet.

## Report ID mapping

The app passes the route's report ID. A generic template can be enabled once for all compatible report routes with defaultTemplate, or individual report IDs can override it:

    {
      "version": 1,
      "defaultTemplate": "nexfix-report-table-v1.rpt",
      "minimumRuntimeVersion": "13.0.32.4286",
      "reports": [
        { "id": "sales-by-hour", "fileName": "sales-by-hour.rpt", "minimumRuntimeVersion": "13.0.32.4286" }
      ]
    }

The filename must be a simple .rpt basename in the application-controlled template directory. Set minimumRuntimeVersion to the file version of the Crystal designer used to save the template. Older runtimes will not see that template as available; newer runtimes can load templates created with older supported versions. When defaultTemplate exists and is runtime-compatible, it enables every route that matches the fixed 32-column dataset schema; an explicit report entry takes precedence for a custom template. Path traversal, external file paths, connection strings and arbitrary SQL are not accepted.

## Acceptance

Before enabling the template, compare Crystal PDF against the native NexFix report for:
- exact filtered row count and order;
- totals and currency values;
- inclusive start/end date behavior and shop timezone;
- Sinhala / English headings and Unicode text;
- empty, one-row, multi-page and maximum-width datasets;
- shop and branch labels;
- no network requests or cloud writes.

Do not enable a report ID until its actual .rpt file passes these checks on a Windows x64 PC with the matching SAP runtime.
