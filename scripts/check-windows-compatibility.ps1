[CmdletBinding()]
param(
    [switch]$ReportOnly
)

# Read-only compatibility inventory. This script intentionally does not enforce
# a Windows 10 build-number or edition floor: the owner requested the broadest
# feasible Windows 10/11 coverage. Actual app compatibility still requires tests.

$ErrorActionPreference = 'Stop'

function Write-Check {
    param(
        [string]$Name,
        [ValidateSet('PASS', 'WARNING', 'FAIL', 'INFO')]
        [string]$Status,
        [string]$Detail
    )

    $colour = switch ($Status) {
        'PASS' { 'Green' }
        'WARNING' { 'Yellow' }
        'FAIL' { 'Red' }
        default { 'Cyan' }
    }
    Write-Host ("[{0}] {1}: {2}" -f $Status, $Name, $Detail) -ForegroundColor $colour
}

$os = Get-CimInstance -ClassName Win32_OperatingSystem
$osRegistry = Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction SilentlyContinue
$processor = Get-CimInstance -ClassName Win32_Processor | Select-Object -First 1

$caption = [string]$os.Caption
$build = [int]$os.BuildNumber
$displayVersion = if ($osRegistry.DisplayVersion) { [string]$osRegistry.DisplayVersion } elseif ($osRegistry.ReleaseId) { [string]$osRegistry.ReleaseId } else { 'unknown' }
$edition = if ($osRegistry.EditionID) { [string]$osRegistry.EditionID } else { 'unknown' }
. (Join-Path $PSScriptRoot 'windows-compatibility-core.ps1')
$cpuArchitecture = [int]$processor.Architecture
$assessment = Get-NexfixWindowsCompatibilityAssessment -Caption $caption -Build $build -Is64BitOperatingSystem ([Environment]::Is64BitOperatingSystem) -ProcessorArchitecture $cpuArchitecture

Write-Host 'NEXFIX WINDOWS COMPATIBILITY PREFLIGHT (READ-ONLY)' -ForegroundColor Cyan
$osDetail = "$($assessment.OperatingSystemDetail) Version=$($os.Version); DisplayVersion=$displayVersion; Edition=$edition."
Write-Check -Name 'Operating system' -Status $assessment.OperatingSystemStatus -Detail $osDetail
Write-Check -Name 'CPU / OS architecture' -Status $assessment.ArchitectureStatus -Detail $assessment.ArchitectureDetail

$dotNetPath = 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full'
$dotNetRelease = 0
if (Test-Path $dotNetPath) {
    $dotNetValue = Get-ItemProperty -Path $dotNetPath -Name Release -ErrorAction SilentlyContinue
    if ($dotNetValue.Release) { $dotNetRelease = [int]$dotNetValue.Release }
}
$dotNetDetail = if ($dotNetRelease -ge 533320) {
    "Release registry value $dotNetRelease; .NET Framework 4.8.1 or later detected"
} elseif ($dotNetRelease -ge 528040) {
    "Release registry value $dotNetRelease; .NET Framework 4.8 detected"
} elseif ($dotNetRelease -gt 0) {
    "Release registry value $dotNetRelease; older .NET Framework detected"
} else {
    'No .NET Framework 4.x Full release value detected'
}
Write-Check -Name '.NET Framework (Crystal helper only)' -Status $(if ($dotNetRelease -ge 528040) { 'PASS' } else { 'WARNING' }) -Detail "$dotNetDetail; missing/older .NET does not block base POS operation"

$uninstallRoots = @(
    'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
)
$crystalEntries = foreach ($root in $uninstallRoots) {
    if (Test-Path $root) {
        Get-ChildItem -Path $root -ErrorAction SilentlyContinue | ForEach-Object {
            $entry = Get-ItemProperty -Path $_.PSPath -ErrorAction SilentlyContinue
            if ($entry.DisplayName -match '^SAP Crystal Reports runtime engine for .NET Framework \(64-bit\)$') {
                [pscustomobject]@{
                    Name = $entry.DisplayName
                    Version = [string]$entry.DisplayVersion
                }
            }
        }
    }
}
$crystalVersions = @($crystalEntries | Select-Object -ExpandProperty Version -Unique)
$crystalDetail = if ($crystalVersions.Count -gt 0) { $crystalVersions -join ', ' } else { 'not detected; Crystal-specific features remain unavailable' }
Write-Check -Name 'SAP Crystal x64 runtime (optional)' -Status $(if ($crystalVersions.Count -gt 0) { 'INFO' } else { 'WARNING' }) -Detail $crystalDetail

Write-Host ''
if ($assessment.BasePosStatus -eq 'UNSUPPORTED') {
    Write-Host 'BASE POS PREFLIGHT: NOT COMPATIBLE WITH THE CURRENT WINDOWS PACKAGE' -ForegroundColor Red
    Write-Host 'This check is read-only. No settings, applications, registry values, or shop data were changed.'
    if ($ReportOnly) {
        Write-Host 'ReportOnly was specified: host mismatch is reported without failing the CI step.' -ForegroundColor Yellow
        exit 0
    }
    exit 1
}

if ($assessment.BasePosStatus -eq 'BEST_EFFORT') {
    if ($cpuArchitecture -eq 12) {
        Write-Host 'BASE POS PREFLIGHT: WINDOWS 11 ARM64 — BEST-EFFORT ONLY; x64 emulation needs real-device acceptance' -ForegroundColor Yellow
    } else {
        Write-Host 'BASE POS PREFLIGHT: LEGACY WINDOWS 10 (PRE-1809) — BEST-EFFORT; RUN REAL-DEVICE ACCEPTANCE' -ForegroundColor Yellow
    }
} else {
    Write-Host 'BASE POS PREFLIGHT: WINDOWS 10/11 x64 CANDIDATE — NO 22H2 OR PRO-EDITION REQUIREMENT' -ForegroundColor Green
}
Write-Host 'This is an inventory check, not proof of install/startup or full feature compatibility.'
Write-Host 'Crystal and .NET are optional for base POS operation; Crystal-only functions require their matching runtime/helper.'
exit 0
