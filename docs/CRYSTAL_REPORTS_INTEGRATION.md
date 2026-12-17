# NexFix POS — SAP Crystal Reports integration plan

Status: **implementation in progress** (2026-12-17). The x64 .NET Framework 4.8 bridge, Electron IPC, viewer/export paths, runtime detection and Windows packaging are implemented on the report feature branch. A real .rpt template and Crystal-runtime acceptance tests are still outstanding.

## Owner-provided dependency

The owner supplied the installer filename **`CRforVS13SP32_0-80007712.exe`**, described as “SAP Crystal Reports, version for Microsoft Visual Studio”. The filename identifies the Crystal Reports for Visual Studio 13 SP32 release. The exact file metadata/build signature, package contents, x64 runtime inclusion and successful installation are not independently verified. The `.exe` extension is consistent with the developer installer, but does not by itself prove which runtime components are included.

SAP's compatibility guidance lists Visual Studio 2022 support from SP32 onward. Do not assume that the supplied SP32 developer installer includes the x64 runtime needed by the NexFix x64 helper. Keep the proposed deployment runtime decision separate: select a supported x64 runtime after checking SP32 compatibility, current SAP support-pack guidance and the test machine. Do not install or upgrade it on a shop PC until the development/test environment and existing Crystal-dependent applications are checked.

## Owner-confirmed installed components — 2026-12-15

The owner checked Windows installed-app entries and reported these exact products and versions:

- **SAP Crystal Reports runtime engine for .NET Framework (64-bit) 13.0.32.4286**
- **SAP Crystal Reports, version for Microsoft Visual Studio 13.0.32.4286**

These entries are consistent with the SP32 generation and confirm that an x64 runtime entry is present in Windows installed-apps. They do not yet prove that the runtime can load from the proposed helper, that the SDK assemblies are available to a build, or that a sample report can render successfully. No helper has been built or run.

The owner also confirmed that Visual Studio Community or Professional is **not currently installed**. The owner chose to keep the existing SP32 components in place and not install Visual Studio or upgrade to SP40 yet. Preserve that decision: do not uninstall SP32, install SP40, install Visual Studio, or make changes on the shop PC as part of this work without a new explicit approval. The SP40/VS2026 direction below remains a future toolchain recommendation, not an immediate setup instruction.

## Owner-approved toolchain direction — 2026-12-15

The owner agreed to follow the project-fit recommendation. After checking the latest SAP and Microsoft compatibility information, the preferred current toolchain is **Visual Studio Community 2026 + SAP Crystal Reports for Visual Studio SP40 (64-bit-only)**, provided the Community edition's licence terms fit the developer's/organization's use. If those terms do not fit (for example, an enterprise organization or more than five users in a non-enterprise organization), use Visual Studio Professional 2026 instead. Do not use Express editions.

SAP's SP40 release notes explicitly add Visual Studio 2026 integration support and state that SP40 no longer supports 32-bit runtime/merge modules. Microsoft lists .NET Framework 4.8 as a supported target in Visual Studio 2026. This makes VS2026 + SP40 the most current matched toolchain for a new x64 Crystal helper. Visual Studio 2022 remains a fallback only if the SP40/VS2026 integration proves incompatible in the isolated test environment; SAP's compatibility matrix lists VS2022 from SP32 onward.

The existing `CRforVS13SP32_0-80007712.exe` is retained as an unverified SP32 installer candidate, not the preferred final SDK. Do not install SP32 and SP40 side-by-side or perform an exploratory upgrade. First inspect the development PC for existing Crystal products and confirm the installer source/signature. Obtain the SP40 developer installer and its matching x64 runtime from SAP's official download portal. The developer installer integrates the SDK into Visual Studio; the runtime MSI/package is a separate deployment component and must not be mistaken for the IDE installer.

This is an approved toolchain direction, **not confirmation that anything has been downloaded or installed**. Do not install Crystal on a production/shop PC. Start with the dedicated development/test PC, verify .NET Framework 4.8 targeting support and runtime version, then build the synthetic-data helper PoC. Check SAP licensing for the intended end-user workflow before shipping or enabling direct `.rpt` viewing/editing.

## Supported target

- Windows x64 only. NexFix POS's Electron Windows targets are x64; do not introduce x86 or AnyCPU Crystal components.
- SAP Crystal Reports for Visual Studio .NET SDK, with the matching 64-bit .NET Framework runtime.
- A small out-of-process .NET Framework 4.8 helper/sidecar launched by Electron main. Keep Crystal's native/runtime dependencies out of Electron's Node process.
- Local/offline report data only. The helper must not connect directly to Supabase, access credentials, or make cloud writes.
- Electron main owns process lifecycle and IPC. Renderer must never provide arbitrary executable paths, report paths, export paths, connection strings, SQL, or raw file-system paths.
- Use an allowlisted report ID and a validated payload. Main resolves a report template only from an application-controlled per-shop template directory, and validates all output paths under an application-controlled temporary/export directory.
- Do not put SAP installer binaries, runtime DLLs, user templates, licence keys, or other proprietary files in the public GitHub repository.

## What must be verified about the supplied setup

1. Exact installer filename and Support Pack/build (for example, SPxx).
2. Whether it is the full developer installer (setup.exe / CrystalReportsForVisualStudio...) or only a runtime MSI/ZIP.
3. Whether it is the 64-bit-only package or a combined 32/64-bit package.
4. Whether the development PC has a supported full Visual Studio edition. SAP's current compatibility guidance lists Visual Studio 2022 support from SP32 onward; Visual Studio Express editions are not supported.
5. Whether the optional 64-bit .NET runtime was installed. SAP states that runtime architecture follows the application target, not the Windows OS architecture.
6. Confirm the installed runtime version and .NET Framework 4.8 availability before building or running the helper.

Do not uninstall an existing Crystal runtime or install a different support pack over it as an exploratory step. SAP documents a specific upgrade/uninstall order; preserve any existing Crystal-dependent applications.

## Licensing gate — do not skip

SAP's published licensing guidance distinguishes:
- For an externally distributed **desktop client application** where the Crystal runtime is installed on each user's PC and report processing is local, SAP lists runtime embedding/redistribution as free (category C), including commercial desktop applications.
- The separate viewer-license requirement applies to SAP's **server-application** category when third parties directly view .rpt files without editing/refreshing (category E). SAP explicitly classifies applications accessed through Windows Terminal Services, Citrix or Microsoft Remote Desktop as server applications.
- For server applications where third parties edit or refresh .rpt files in self-service, each named user needs an SAP Crystal Reports licence (category F).
- Developers still need their own named-user licence for their own report creation/edit/refresh activities. The developer is responsible for ensuring the chosen deployment is properly licensed.

For NexFix's intended per-PC, local-processing desktop installation, the published category C is the relevant starting point; do not incorrectly impose the server-viewer category E on that architecture. Reassess licensing if reports are later processed centrally, exposed through remote desktop/terminal services, or offered as a multi-user server feature. Confirm the exact use case and current SAP terms before redistributing the runtime or templates.

SAP also documents a maximum of three simultaneous requests for the embedded Crystal Reports for Visual Studio report engine. Keep report execution bounded and sequential per POS instance unless a supported architecture and licence are separately confirmed.

## Implementation phases

### Phase 0 — dependency and licence preflight
- Identify the supplied installer version and package type.
- Verify developer licence / template ownership and end-user viewing requirements.
- Verify the 64-bit runtime and .NET Framework prerequisites on a dedicated development/test PC.
- Record the exact runtime build and test environment. Do not use production shop data for the first run.

### Phase 1 — isolated helper proof of concept
- Create a .NET Framework 4.8 x64 helper with a narrow, versioned JSON stdin/stdout contract.
- Support health and one harmless sample report using synthetic data first.
- Validate request size, report ID allowlist, date range, shop scope, output format, and destination path.
- Return structured success/error results; never log business/customer data or credentials.
- Launch only from Electron main with a fixed executable path, bounded timeout, bounded output, and child-process cleanup.
- Keep all renderer IPC guarded by the existing trusted-renderer check.

### Phase 2 — report data adapters and templates
- Map existing NexFix report models into explicit Crystal data tables; do not expose the whole POS store.
- Add templates only after their fields, shop scoping, date semantics, totals, and rounding are reviewed.
- Use local snapshot data and stable report schemas so reports remain usable offline.
- Test Sinhala/English text, Unicode, currency formatting, date boundaries, empty data, large datasets, and shop isolation.

### Phase 3 — viewer and exports
- Implement the viewer only after SAP licensing is confirmed for the intended user workflow.
- Add PDF, XLSX, CSV, Word/RTF, and HTML exports only where Crystal and the current licence/runtime support them.
- Preserve the existing native workbook/CSV/Print/PDF paths as fallbacks; Crystal must not become a single point of failure for daily billing or essential reports.

### Phase 4 — packaging and acceptance
- Detect the required x64 runtime and show a clear setup/repair message if it is missing or incompatible.
- Package only approved redistributable runtime components; never bundle the developer installer.
- Add Windows CI tests for helper protocol, path traversal rejection, timeouts, process cleanup, runtime-missing behavior, and artifact integrity.
- Perform manual acceptance on a non-production Windows test shop before release. Verify installer upgrade/uninstall behavior and confirm no report data is uploaded.

## Licensing clarification — official SAP table checked 2026-12-16

The SAP licensing table distinguishes client and server applications. NexFix's planned architecture is a Windows desktop client with the x64 runtime installed locally and all report processing on that PC; this maps to the external desktop client category (C), which SAP lists as free runtime redistribution, including commercial desktop applications. The viewer licence category (E) is explicitly under server applications. SAP defines apps accessed through Citrix or Microsoft Remote Desktop as server applications. If NexFix changes to centrally hosted or remote-session reporting, licensing must be reviewed again before enabling direct .rpt viewing. Developer report-authoring/editing/refresh activities still require the developer's own named-user licence.

This clarification is based on the currently published SAP licensing table and is not a substitute for written confirmation from SAP for a materially different deployment model.

## Official SAP references

- Downloads, support packs and Visual Studio compatibility: https://help.sap.com/docs/support_content/crystalreports/3354091173.html
- SP40 fixed issues and 64-bit-only runtime change: https://help.sap.com/docs/SUPPORT_CONTENT/crystalreports/6162088275.html
- Installation best practices (run developer EXE as Administrator; select x64 runtime for x64 app): https://userapps.support.sap.com/sap/support/knowledge/en/2806940
- Developer installer versus runtime MSI distinction: https://userapps.support.sap.com/sap/support/knowledge/en/2977776
- Runtime redistribution matrix (client vs server application), remote-desktop classification and developer named-user licence: https://pages.community.sap.com/topics/crystal-reports/visual-studio
- Crystal embedded-engine limit of three simultaneous user requests: https://pages.community.sap.com/topics/crystal-reports/faq
- Embedded engine request limit and RAS architecture notes: https://pages.community.sap.com/topics/crystal-reports/faq

## Pre-integration checkpoint — 2026-12-16

- NexFix already has native report views and exports; see src/pages/Reports.tsx, src/pages/ReportView.tsx, src/lib/reportWorkbook.ts, and the report regression tests.
- Electron main/preload are CommonJS (electron/main.cjs, electron/preload.cjs), sandboxed, context-isolated, and use trusted-renderer checks for privileged IPC.
- No Crystal SDK references, .rpt templates, helper executable/project, runtime detection, or Crystal-specific CI tests are present at this checkpoint.
- The public Windows workflows intentionally do not publish downloadable EXEs. No production release, R2 upload, or PR merge is part of this preflight.

## Official SAP source cross-check — 2026-12-16

Reviewed SAP's current public documentation before choosing the Crystal toolchain:

- SAP's SP40 fixed-issues/release page explicitly says SP40 adds Visual Studio 2026 integration support, certifies Visual Studio 2026, and no longer supports 32-bit runtime or merge modules: https://help.sap.com/docs/SUPPORT_CONTENT/crystalreports/6162088275.html.
- SAP's general Support Pack compatibility/download page currently lists Visual Studio 2022 with SP32 and later, while the SP40 release page separately confirms Visual Studio 2026. Treat the SP40 release page as the specific VS2026 evidence; do not assume that every older support-pack matrix page has been refreshed: https://help.sap.com/docs/support_content/crystalreports/3354091173.html.
- SAP distinguishes the developer installer from the runtime MSI. The runtime MSI is for full deployment of the embedded .NET reporting framework; it is not a substitute for the developer SDK/IDE integration. The matching x64 runtime must be selected and verified separately: https://help.sap.com/docs/SAP_CRYSTAL_REPORTS,_DEVELOPER_VERSION_FOR_MICROSOFT_VISUAL_STUDIO/0d6684e153174710b8b2eb114bb7f843/45b285716e041014910aba7db0e91070.html.
- SAP's current redistribution FAQ states that externally distributed desktop client applications with local report processing fall under category C (free), while third-party server applications that expose .rpt viewing or editing have separate viewer/licensing requirements. Windows Terminal Services / Citrix / Remote Desktop use is treated as server application. Developer named-user licensing for creating/editing/refreshing reports still applies: https://pages.community.sap.com/topics/crystal-reports/visual-studio.
- SAP states the embedded Crystal Reports for Visual Studio report engine is limited to at most three simultaneous user requests. The proposed NexFix helper should therefore serialize report jobs (one active render at a time) rather than attempting parallel report generation: https://pages.community.sap.com/topics/crystal-reports/faq.
- SAP's product maintenance page currently lists Crystal Reports for Visual Studio mainstream maintenance through 2029 and notes 32-bit .NET runtime discontinuation after 2025; this supports keeping NexFix x64-only: https://help.sap.com/docs/SUPPORT_CONTENT/crystalreports/3354088411.html.

Decision / implementation consequence: retain the previously approved VS2026 + SP40 x64 direction for the dedicated development/test PC, but do not install anything yet. First obtain the official SP40 developer installer and matching x64 runtime, inspect the development PC for existing Crystal-dependent applications, confirm .NET Framework 4.8 targeting/runtime prerequisites, and build a synthetic-data helper proof of concept. The owner's existing SP32 installation on the shop PC remains untouched. No runtime was redistributed, no installer was downloaded or executed, and no licensing conclusion beyond SAP's published category guidance is claimed.


## Implementation update — 2026-12-17

A first isolated integration layer is now implemented on branch `feature/crystal-reports-bridge-20261217` (based on the Report Center feature branch):

- Added `crystal-helper/Nexfix.CrystalBridge.csproj` targeting .NET Framework 4.8 and x64. It has no compile-time SAP references; Crystal assemblies are loaded by reflection from the locally installed SAP runtime, so SAP proprietary DLLs are not copied into the public repository or CI artifacts.
- Added a bounded JSON stdin/stdout protocol with runtime health detection and PDF rendering. It accepts explicit in-memory DataSet tables only; it does not connect to Supabase, open POS credentials, execute SQL or upload report data.
- Added Electron main-process IPC guarded by the existing trusted-main-frame check. Renderer cannot choose helper executable, template directory, output path, connection string or SQL. Electron chooses the output path with the native Save dialog.
- Added a single-render lock, 90-second helper timeout, 12 MB request/response limits, 25,000-row limit, 48-column per-table limit, field/type validation, report-ID allowlist, and application-controlled template manifest.
- Added a stable generic template schema: `NexfixCrystalData` with `ReportHeader` and `ReportRows`; 32 visible report columns are supported. Report calculations and date/shop/branch filtering remain in the POS report builders.
- Detailed ReportView now checks Crystal helper/runtime readiness and exposes the native Crystal Viewer plus PDF and Excel export actions only when that report ID has an actual reviewed template in the manifest. The Crystal Viewer toolbar provides page navigation, print and its supported export formats.
- Windows no-publish build, Windows QA and the manual production build workflows compile the helper before packaging. The runtime itself is intentionally not installed in CI.

### Explicit remaining blocker — actual Crystal templates

The template manifest currently contains no enabled reports and there are no binary `.rpt` files in the repository. The bridge and app integration therefore compile as a foundation, but Crystal PDF generation is not yet end-to-end functional. A real `.rpt` template must be authored in a licensed SAP Crystal Reports designer and tested against the documented schema before any report ID is enabled. The owner's shop-PC SP32 installation remains untouched; the approved VS2026 + SP40 x64 developer toolchain has not been installed. Do not describe Crystal as finished until a real template successfully renders a synthetic-data PDF on Windows x64, then passes Sinhala/English, date-range, multi-page, printer and shop-scope acceptance.

### First implementation limits

- Quick exports are PDF, Excel 97-2003, RTF and Word 97-2003. The native Crystal Viewer adds its built-in print and supported export toolbar. CSV and modern XLSX are not enabled as direct Crystal quick exports; NexFix's native Excel/CSV remain available.
- The first generic schema sends formatted cell strings. Totals/calculations remain owned by NexFix's existing report builders; Crystal is responsible for report presentation and pagination.
- Maximum 32 report columns and 25,000 rows per Crystal PDF. Wider/larger datasets continue to use the existing Excel/CSV export paths.
- No .rpt authoring tool, SAP runtime, runtime DLL or shop data is installed/copied by CI.
- No production release, installer publication, runtime install, main-branch merge or production data change was performed by this implementation.


## Crystal template/runtime compatibility gate — 2026-12-17

A further SAP compatibility check changes the template authoring decision. SAP's KB 1219045 states that Crystal report files are forward-compatible, while functions exclusive to a newer designer may not exist in an older runtime; SAP KB 1531955 says loading a report created by a newer version in an older report engine is not recommended or supported and may cause missing pages/fields or layout/data-connection errors.

The owner-confirmed installed runtime is SP32, file version 13.0.32.4286. Therefore:

- For the first live Crystal templates, the safe default is to author with a matching SP32 developer toolchain and test on the existing SP32 x64 runtime.
- If the project chooses the previously preferred VS2026 + SP40 authoring toolchain, the x64 runtime must be upgraded to a compatible SP40 build on **every target POS PC** before SP40-authored templates are enabled. Do not assume SP40-authored .rpt files will run correctly on SP32.
- Do not install either toolchain or change the shop PC as part of this code-only work. Confirm the chosen development/test machine and coordinated client runtime plan first.
- SAP also documents that different Crystal for VS runtime builds cannot be installed side-by-side on the same machine. A runtime upgrade is a shared Windows component change and can affect other applications; inventory dependent apps and take a recovery backup before any coordinated SP40 rollout.
- The helper now returns the Crystal engine file version (for example 13.0.32.4286). Each future manifest entry may set `minimumRuntimeVersion`; the helper hides templates when the installed runtime file version is older than the template's declared minimum.
- SAP's current VS compatibility matrix lists Visual Studio 2022 with SP32 and higher; the SP40 release documentation separately confirms the VS2026 integration. See the official references below.

Official SAP compatibility references:
- https://userapps.support.sap.com/sap/support/knowledge/en/1219045
- https://userapps.support.sap.com/sap/support/knowledge/en/1531955
- https://userapps.support.sap.com/sap/support/knowledge/en/2628642
- https://help.sap.com/docs/support_content/crystalreports/3354091173.html


## Runtime deployment and licensing gate

- SAP distinguishes the Visual Studio developer installer from the separate x64 .NET runtime redistributable. The helper targets x64, so any target PC without the matching developer installation needs the matching x64 runtime installed separately.
- The first NexFix integration does not bundle SAP runtime installers or proprietary assemblies in the EXE. This avoids an unreviewed global Windows runtime change and keeps the public GitHub repository free of SAP binaries.
- SAP's published runtime licensing guidance distinguishes local client applications from server/terminal-server use. NexFix's intended per-PC local desktop processing fits the client model only while reports are rendered locally on each shop PC; central/RDP/terminal-server deployments require a separate licensing review.
- Before distributing an installer that carries the runtime, verify the current SAP redistribution terms for the exact product/support pack and include the matching runtime only through a compliant installer process.

References:
- https://pages.community.sap.com/topics/crystal-reports/visual-studio
- https://userapps.support.sap.com/sap/support/knowledge/en/2977776
- https://help.sap.com/docs/SAP_CRYSTAL_REPORTS%2C_DEVELOPER_VERSION_FOR_MICROSOFT_VISUAL_STUDIO/0d6684e153174710b8b2eb114bb7f843/45b2712e6e041014910aba7db0e91070.html


## Owner direction and current implementation checkpoint — 2026-12-17

The owner has confirmed that there is no separate development PC yet and will purchase one based on the project recommendation. The immediate compatibility target is **Visual Studio 2022 Community + SAP Crystal Reports for Visual Studio SP32 x64 developer installer**, because the existing shop installations are reported as SP32 build **13.0.32.4286**. This 2026-12-17 owner direction supersedes the earlier proposal to use VS2026 + SP40 for the first template authoring pass. Do not install SP40 or upgrade shop PCs as part of this phase.

The owner-provided filename is **CRforVS13SP32_0-80007712.exe**. Because the filename does not include the **64** marker used by SAP's VS2022-and-above package naming, treat it as an unverified installer candidate; do not assume it is the correct VS2022 x64 developer package. SAP documents a separate **CrystalReportsForVisualStudio64** developer installer for Visual Studio 2022. Obtain the SP32 64-bit developer EXE from SAP's official Crystal Reports for Visual Studio download page. The x64 runtime MSI is a separate deployment package; do not use the MSI as a substitute for the developer EXE.

Visual Studio is for the dedicated report-authoring/development PC only. Shop POS PCs must **not** receive Visual Studio or the developer installer. They need only the matching SAP Crystal Reports .NET Framework **64-bit SP32 runtime** when NexFix deployment requires it. Existing shop PCs that already have runtime 13.0.32.4286 should not be modified until compatibility checks are completed.

Current implementation on feature/report-intelligence-foundation-20261207:
- crystal-helper/ contains the x64 .NET Framework 4.8 helper, with runtime assemblies loaded from the installed SAP runtime rather than committed/bundled proprietary SAP DLLs.
- crystal-reports/NexfixCrystalData.xsd and crystal-reports/templates/manifest.json define the stable generic report schema and template allowlist. The actual binary nexfix-report-table-v1.rpt is not yet authored.
- Electron main/preload expose narrow Crystal status/export/native-viewer methods; the helper validates request shape, table/column types, size limits, report IDs, template paths and output format.
- Supported initial Crystal exports are PDF, Excel 97-2003, RTF and Word 97-2003; the native Crystal viewer supplies its own navigation/print/export controls.
- The helper now checks each explicitly mapped template's minimum runtime version at resolution time, not only in the UI availability list.

Exact-head verification before the latest runtime-compatibility hardening: Windows Desktop Build No Publish [49980887242](https://github.com/sanjula26/Nexfix-POS/actions/runs/49980887242) and Windows Desktop QA No Publish [49980887219](https://github.com/sanjula26/Nexfix-POS/actions/runs/49980887219) both succeeded for commit 07293427d488ca096000de13e69a4403722070e6. The bridge compiled, x64 installer and portable EXE packaging completed, checksum generation passed, and QA completed without failed steps. The logs show 169 lint warnings and zero lint errors. Public-repository artifact upload was skipped; the EXEs are not downloadable from those runs. Code signing is not configured, so the built EXEs are unsigned. The build version is 3.0.6 and must not be published until reconciled with the installed/updater version labels.

A follow-up hardening change on 2026-12-17 added enforcement of per-template minimumRuntimeVersion inside the helper itself and corrected the unsupported-action message to include preview. A regression assertion was added. New exact-head CI is required for this latest commit before treating that hardening change as verified.

Remaining Crystal acceptance gates:
1. Obtain and verify the correct VS2022-compatible SP32 x64 developer installer and matching x64 runtime package.
2. On the dedicated development PC, install Visual Studio 2022 Community (not Express), then install the SAP SP32 x64 developer EXE as Administrator. Do not install these on a shop POS PC.
3. Author nexfix-report-table-v1.rpt against NexfixCrystalData.xsd with ReportHeader and ReportRows.
4. Test real runtime loading, native viewer, page navigation, print, PDF, XLS, RTF and DOC output; check Sinhala/English Unicode, currency/date formats, empty results, long rows and report date/branch filters.
5. Only after successful real-runtime tests can Crystal be marked complete. The GitHub Windows runner does not have SAP Crystal runtime, so compile/package CI alone cannot prove .rpt rendering.

Official references:
- SAP compatibility/download matrix: https://help.sap.com/docs/support_content/crystalreports/3354091173.html
- SAP VS2022/SP32 x64 installer guidance: https://userapps.support.sap.com/sap/support/knowledge/en/3204647
- SAP developer installer vs runtime MSI: https://userapps.support.sap.com/sap/support/knowledge/en/2977776
- SAP official software download portal: https://origin.softwaredownloads.sap.com/public/site/index.html
- Microsoft VS2022 release history: https://learn.microsoft.com/en-us/visualstudio/releases/2022/release-history

## Generic template authoring specification — 2026-12-17

- Added `crystal-reports/templates/TEMPLATE_AUTHORING_SPEC.md` as the designer handoff for `nexfix-report-table-v1.rpt`. It documents the exact `NexfixCrystalData` DataSet contract, the one-row `ReportHeader`, zero-to-25,000-row `ReportRows`, all 32 dynamic column slots, page layout, repeated headings, Sinhala/English font checks, wide-report limits, SP32 runtime floor and the acceptance checklist.
- Added Crystal regression tests that compare the XSD field names/order to the TypeScript adapter, check that manifest-enabled report files physically exist, and ensure the authoring specification stays aligned with the contract.
- The new Markdown document is a specification, **not** a binary Crystal `.rpt`. The generic `.rpt` remains uncreated and the manifest must remain disabled until a licensed SAP designer authors it and it passes real SP32 x64 runtime tests.
- No SAP installer/runtime was installed, no shop PC was changed, and no Crystal report was rendered. Existing native Print/Save PDF, XLSX and CSV remain the supported fallback.
