# NexFix POS — Windows 10 and Windows 11 compatibility

Status: **broad compatibility target defined; real-device acceptance is still required** (2026-12-17).

## Owner requirement

The owner wants NexFix to run on Windows 10 and Windows 11 across as many OS versions as the application stack can safely support. Do not impose Windows 10 Pro 22H2, a Pro edition, or a particular Windows build as an arbitrary POS startup requirement.

The target is the broadest feasible Windows 10/11 coverage, with capability detection and graceful feature fallback. A successful preflight is not a substitute for installing and testing on each relevant OS family/version.

## What the current application stack permits

- The repository currently packages Electron **44.x** for Windows **x64**. Electron's platform documentation says Windows 10 and later; Electron 44 no longer ships Windows 32-bit (ia32) binaries. Therefore the current production package cannot run as a native 32-bit Windows application.
- Windows 10/11 x64 is the primary target. Windows 11 ARM64 may be able to run the x64 package through Windows emulation, but NexFix does not currently build or acceptance-test a native ARM64 package; treat ARM64 as best-effort until tested on real hardware.
- Do not silently downgrade Electron to support old 32-bit Windows: Electron 44 is the current dependency line and Electron 43's 32-bit support is time-limited. Any legacy architecture decision needs a separate security and maintenance review.
- Do not use an OS edition check (Home/Pro/Enterprise) as a POS blocker unless a specific Windows API or deployment feature demonstrably requires it.

## Version compatibility tiers

| Windows target | POS treatment | Verification status |
| --- | --- | --- |
| Windows 10 x64, any release | Compatibility candidate; no hard-coded 22H2/build gate. Very old builds may lack current Chromium security updates or APIs and need direct testing. | Not yet tested on every release |
| Windows 11 x64, any release | Primary compatibility candidate; no fixed release-number gate. | Current hosted CI is not a Windows 11 client acceptance test |
| Windows 11 ARM64 | Best-effort x64 emulation only; native ARM64 package not currently produced. | Not verified |
| Windows 10/11 32-bit x86 | Not supported by the current Electron 44 package. | Unsupported by current package architecture |

Important legacy caveat: Chromium's published platform messaging identifies Windows 10 version 1809 (build 17763) as a compatibility boundary for newer Chromium releases, and Chrome 160 is the final Chrome version supporting earlier Windows 10 builds. Electron 44 currently embeds Chromium 152, but future Electron/Chromium upgrades can raise the minimum. Do not promise that every historical Windows 10 build will continue to run future NexFix releases. Keep old-build testing separate from current supported/security-maintained OS testing.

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

The script reports Windows edition/version/build, CPU architecture, optional .NET Framework status, and detected SAP Crystal x64 runtime. It deliberately does not reject Windows 10 because it is older than 22H2, and it does not require Pro edition, .NET, or Crystal for base POS. It makes no registry, system, application, or shop-data changes.

On GitHub's hosted Windows runner, CI uses `-ReportOnly`. That proves the script can execute and report the runner; it does not prove Windows 10 or Windows 11 client acceptance.

## Required acceptance matrix

Before calling broad Windows compatibility complete, run install/launch and core feature tests on actual machines or clean VMs representing:

1. Windows 10 x64 legacy releases still present in the intended customer base (include 1809/LTSC where relevant, and 21H2/22H2).
2. Windows 11 x64 releases in active use (include 21H2 onward where test images are available).
3. Windows 11 ARM64 separately, only if owner wants ARM hardware support.

For each image, verify installer, first launch, restart, uninstall/reinstall, portable launch, login, sales, credit settlement, inventory edit, GRN, offline mode, local backup/restore, built-in Print/Save PDF, CSV and XLSX. Run Crystal viewer/print/export tests only on a separate image with a matching SAP runtime and a real licensed `.rpt` template. Include Sinhala/English, date boundaries, shop scope, empty/large reports and printer selection.

Do not call a hosted Windows Server runner a Windows 10/11 client test. Do not call the Windows build successful proof of real Crystal rendering: SAP runtime is intentionally absent from CI.

## OS security lifecycle

Application compatibility does not restore Microsoft security support. Windows 10 Home/Pro 22H2 reached end of standard support on 14 October 2025; some Enterprise/LTSC editions have separate servicing lifecycles. Keep the compatibility statement separate from the customer's OS security/support status.
