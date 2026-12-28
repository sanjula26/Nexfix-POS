# NexFix Crystal Bridge (Windows x64)

This is an isolated .NET Framework 4.8 process. It intentionally has **no compile-time CrystalDecisions references**: the SAP engine is loaded at runtime from the locally installed x64 SAP Crystal Reports runtime. This lets public CI compile and test the bridge without copying SAP proprietary assemblies into GitHub.

## Build

    dotnet build crystal-helper/Nexfix.CrystalBridge.csproj -c Release -p:OutputPath=crystal-helper/out/

The Windows packaging workflow builds this helper before electron-builder and places it under resources/crystal-helper/.

## Protocol

The helper reads one JSON request from stdin and writes one JSON response to stdout. Supported actions are health, render and preview. It never writes report rows or customer data to logs.

A render request contains:
- action: render
- reportId: an ID in the app-controlled template manifest
- templatesDirectory: fixed by Electron main, never renderer supplied
- format: pdf, xls, rtf or doc for render actions
- outputPath: a temporary path chosen by Electron after the native Save dialog (render only)
- title: display title for preview actions
- tables: explicit typed DataSet tables (max 8 tables, 48 columns per table, 25,000 rows total, 12 MB request)

The helper supports PDF, Excel 97-2003, RTF and Word 97-2003 exports. It can also open the native CrystalReportViewer Windows Forms window, whose built-in toolbar provides page navigation, print and additional export options. The Electron main process serializes jobs (one render at a time), applies a timeout and validates the trusted renderer. The helper never connects to Supabase, opens POS credentials, executes SQL or uploads report data.

## Template status

The manifest contains a generic-template slot with `defaultTemplateEnabled: false`, and no .rpt file is checked into the public repository. The helper requires an explicit enable flag for both the generic template and each report entry, and it reports zero available report IDs until a reviewed template is deliberately enabled. Crystal templates must be authored using a properly licensed SAP Crystal Reports designer, tested against the fixed data schema and then reviewed before being added. Do not copy runtime DLLs, installers, licence keys or shop data into this repository.

The first template should be a generic report table with ReportHeader and ReportRows tables, using the schema documented in docs/CRYSTAL_REPORT_TEMPLATE_SCHEMA.md.
