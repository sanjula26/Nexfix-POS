# NexFix POS — Windows 10 Pro compatibility

Status: **target defined; physical Windows 10 acceptance is still required** (2026-12-17).

## Compatibility target

NexFix's Windows desktop target for this work is:

- Windows 10 Pro, version 22H2, 64-bit (OS build 19045 or later within Windows 10).
- Intel or AMD x64 CPU. The current Electron 44 line and Crystal bridge are x64; 32-bit Windows is not a supported target.
- .NET Framework 4.8 or later for the optional Crystal sidecar.
- The normal POS must start and continue working even when SAP Crystal Reports is not installed.

This is a compatibility baseline, not a promise that every old PC or every Windows 10 release will work. Older Windows 10 versions, 32-bit Windows, ARM devices running x64 emulation, and unsupported/modified Windows images need separate validation.

## Report behavior when Crystal is absent

Crystal is an optional advanced reporting engine, not a prerequisite for POS operation. Existing built-in report functions remain the fallback:

- in-app report viewing and printing / Save as PDF through the Windows print dialog;
- CSV export;
- Excel workbook export.

Crystal Viewer and Crystal-specific PDF/Excel exports may be enabled only when the helper, matching x64 SAP runtime, and a compatible installed `.rpt` template are all detected. Missing Crystal components must not block sales, inventory, GRN, normal reports, or offline operation.

## Crystal version alignment

The shop environment previously reported SAP Crystal Reports .NET x64 Runtime **13.0.32.4286 (SP32)**. Keep this as the compatibility baseline for the current integration; do not upgrade or uninstall it on a shop PC as part of this work.

SAP lists Windows 10 as a supported platform for Crystal Reports for Visual Studio and says SP32 was tested on Windows 10 21H2. That is not a direct certification of every Windows 10 image or a guarantee of vendor support after Windows 10 reached end of support. SAP ties support to Microsoft's lifecycle. Treat SP32 rendering on Windows 10 22H2 as requiring an actual acceptance test on a dedicated test PC before enabling Crystal features in production.

The Crystal bridge is built as x64 .NET Framework 4.8. It loads SAP assemblies at runtime and does not bundle SAP runtime DLLs. Do not put SAP proprietary runtime files or installer binaries in this public repository.

## What GitHub CI currently proves

The current Windows workflows successfully compile the x64 .NET Framework 4.8 helper, package the installer and portable EXE, confirm that the helper and template manifest are packaged, and calculate SHA-256 hashes.

The hosted `windows-latest` runner is a Windows Server image, not Windows 10 Pro. CI does **not** currently prove:
- installation or first launch on Windows 10 Pro 22H2;
- Crystal runtime detection or real .rpt rendering (SAP runtime is deliberately absent from CI);
- Crystal Viewer, printer, PDF/XLS/RTF/DOC export behavior;
- Sinhala font rendering, date-boundary correctness, or shop/branch report acceptance on a real Windows 10 machine.

Do not describe these checks as Windows 10 or Crystal runtime acceptance.

## Read-only PC preflight

A read-only PowerShell check is provided at `scripts/check-windows10-compatibility.ps1`. On a target Windows 10 Pro PC, open PowerShell in the repository folder and run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\check-windows10-compatibility.ps1
```

The script checks Windows edition/version/build, 64-bit OS, and .NET Framework 4.8+. It reports the detected SAP Crystal x64 runtime version if present. Crystal is optional for the base POS, so a missing Crystal runtime is a warning rather than a base-POS failure. The script makes no registry, system, application, or data changes.

On a non-Windows-10 CI runner, use `-ReportOnly` to print the host details without treating the runner as a supported Windows 10 test.

## Release acceptance checklist

Before calling the Windows 10 target complete:

1. Run the read-only preflight on a clean Windows 10 Pro 22H2 x64 test PC.
2. Install the no-publish QA build; verify first launch, restart, uninstall/reinstall, and portable launch.
3. Verify login, sales, credit settlement, inventory edits, GRN, backup/restore, updater authorization, and offline mode with synthetic/test data.
4. Verify built-in print/PDF, CSV, and Excel exports with Crystal absent.
5. On a separate test image with the matching SAP Crystal x64 runtime installed, verify runtime detection and one real test `.rpt` preview/print/export. Verify Sinhala and English, date filters, shop/branch scope, empty/large reports, and printer selection.
6. Confirm that no existing Crystal-dependent shop application is affected before changing a runtime.

Windows 10 Pro reached end of Microsoft's standard support on 14 October 2025. A PC can continue running NexFix, but it should be enrolled in an applicable Extended Security Updates programme or migrated to a supported Windows release. Application compatibility does not restore OS security support.
