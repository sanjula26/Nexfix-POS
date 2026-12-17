# NexFix POS — Windows 10 and Windows 11 compatibility

Status: **broad compatibility target defined; real-device acceptance is still required** (2026-12-17).

## Owner requirement

The owner wants NexFix to run on Windows 10 and Windows 11 across as many OS versions as the application stack can safely support. Do not impose Windows 10 Pro 22H2, a Pro edition, or a particular Windows build as an arbitrary POS startup requirement.

The target is the broadest feasible Windows 10/11 coverage, with capability detection and graceful feature fallback. A successful preflight is not a substitute for installing and testing on each relevant OS family/version.

## What the current application stack permits

- The lockfile currently resolves Electron **44.11.4**, which embeds Chromium **152.x**, and the Windows package is **x64**. Electron's platform policy is Windows 10 and later; Electron 44 no longer ships Windows 32-bit (ia32) binaries. Chromium 160 is announced as the final Chromium/Chrome version supporting Windows 10 releases earlier than 1809/build 17763. Since Electron 44 embeds Chromium 152, pre-1809 Windows 10 is still a compatibility candidate for the current line, but it must be treated as legacy best-effort and tested directly. Reassess before upgrading to Electron/Chromium 47/164 or later.
- Windows 10 x64 (all releases) and Windows 11 x64 are the primary compatibility candidates. Pre-1809 Windows 10 is a legacy best-effort tier because the Chromium 160 line is the final planned release to support those builds. Windows 11 ARM64 may be able to run the x64 package through Windows emulation, but NexFix does not currently build or acceptance-test a native ARM64 package; treat it as best-effort. Windows 10 ARM64 is not an advertised target for the current x64-only package.
- Do not silently downgrade Electron to support old 32-bit Windows: Electron 44 is the current dependency line and Electron 43's 32-bit support is time-limited. Any legacy architecture decision needs a separate security and maintenance review.
- Do not use an OS edition check (Home/Pro/Enterprise) as a POS blocker unless a specific Windows API or deployment feature demonstrably requires it.

## Version compatibility tiers

| Windows target | POS treatment | Verification status |
| --- | --- | --- |
| Windows 10 x64, version 1809 and later | Compatibility candidate; no 22H2 or Pro-edition gate. Actual releases still need testing. | Not yet tested on every release |
| Windows 10 x64, earlier than version 1809 | Legacy best-effort candidate on current Chromium 152; test on actual hardware. Reassess before upgrading to Chromium 164 / Electron 47 because Chromium 160 is the final planned line supporting these builds. | Not individually verified; future runtime upgrades may drop support |
| Windows 11 x64, any release | Primary compatibility candidate; no fixed release-number gate. | Current hosted CI is not a Windows 11 client acceptance test |
| Windows 11 ARM64 | Best-effort x64 emulation only; native ARM64 package not currently produced. | Not verified |
| Windows 10 ARM64 | Not targeted by the current x64-only package. | Not verified / unsupported |
| Windows 10/11 32-bit x86 | Not supported by the current Electron 44 package. | Unsupported by current package architecture |

Important legacy caveat: Chromium/Chrome 160 is the final planned version supporting Windows 10 releases earlier than 1809. Electron 44 currently embeds Chromium 152, so the current app line precedes that cutoff. Electron 46 uses Chromium 160; treat it as the last possible upgrade line for pre-1809 compatibility and validate Electron 47/Chromium 164 before adopting it. Old Windows 10 editions may be out of Microsoft security support even when the app can still run.

## Crystal Reports is optional

The normal POS must not require SAP Crystal Reports or .NET Framework 4.8 to start or run sales, inventory, GRN, offline storage, or built-in reports.

- Built-in report viewing/printing / Save as PDF, CSV and XLSX remain the fallback when Crystal is missing or incompatible.
- The Crystal helper uses x64 .NET Framework 4.8 and SAP Crystal runtime assemblies. Those prerequisites apply only to Crystal-specific viewer/export functions.
- The current shop environment previously reported SAP Crystal .NET x64 Runtime **13.0.32.4286 (SP32)**. Do not upgrade or uninstall it on shop PCs as part of compatibility work.
- SAP's published matrix lists Windows 10 and Windows 11, but the specific tested combinations include SP32 with Windows 10 21H2 and Windows 11 21H2, SP33 with Windows 11 22H2, and SP37 with Windows 11 23H2/24H2. This does not certify SP32 on every Windows 10/11 release. Keep Crystal disabled when the helper/runtime/template combination is not verified; never let that disable the base POS.
- Do not bundle SAP proprietary runtime DLLs or installer binaries in this public repository.

## Read-only compatibility preflight

Run from PowerShell in the repository folder:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\check-windows-compatibility.ps1
```

The script reports Windows edition/version/build, CPU architecture, optional .NET Framework status, and detected SAP Crystal x64 runtime. It does not require Pro edition, .NET, Crystal, or Windows 10 22H2 for base POS. It reports pre-1809 Windows 10 as legacy best-effort rather than blocking it; that is a future Chromium upgrade boundary to monitor, not a current Electron 44 hard gate. It makes no registry, system, application, or shop-data changes.

On GitHub's hosted Windows runner, CI uses `-ReportOnly`. That proves the script can execute and report the runner; it does not prove Windows 10 or Windows 11 client acceptance.

## Required acceptance matrix

Before calling broad Windows compatibility complete, run install/launch and core feature tests on actual machines or clean VMs representing:

1. Windows 10 x64 releases still present in the intended customer base, including older pre-1809 releases where customers still use them, plus 1809/LTSC, 21H2 and 22H2. Pre-1809 is legacy best-effort and needs direct testing.
2. Windows 11 x64 releases in active use (include 21H2 onward where test images are available).
3. Windows 11 ARM64 separately, only if owner wants ARM hardware support.

For each image, verify installer, first launch, restart, uninstall/reinstall, portable launch, login, sales, credit settlement, inventory edit, GRN, offline mode, local backup/restore, built-in Print/Save PDF, CSV and XLSX. Run Crystal viewer/print/export tests only on a separate image with a matching SAP runtime and a real licensed `.rpt` template. Include Sinhala/English, date boundaries, shop scope, empty/large reports and printer selection.

Do not call a hosted Windows Server runner a Windows 10/11 client test. Do not call the Windows build successful proof of real Crystal rendering: SAP runtime is intentionally absent from CI.

## OS security lifecycle

Application compatibility does not restore Microsoft security support. Windows 10 Home/Pro 22H2 reached end of standard support on 14 October 2025; some Enterprise/LTSC editions have separate servicing lifecycles. Keep the compatibility statement separate from the customer's OS security/support status.
