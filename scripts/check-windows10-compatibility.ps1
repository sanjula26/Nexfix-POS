[CmdletBinding()]
param(
    [switch]$ReportOnly
)

$ErrorActionPreference = 'Stop'

function Write-Check {
    param(
        [string]$Name,
        [bool]$Passed,
        [string]$Detail,
        [switch]$Optional
    )

    $status = if ($Passed) { 'PASS' } elseif ($Optional) { 'OPTIONAL' } else { 'FAIL' }
    $colour = if ($Passed) { 'Green' } elseif ($Optional) { 'Yellow' } else { 'Red' }
    Write-Host ("[{0}] {1}: {2}" -f $status, $Name, $Detail) -ForegroundColor $colour
    return $Passed
}

$os = Get-CimInstance -ClassName Win32_OperatingSystem
$osRegistry = Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
$dotNetPath = 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full'
$dotNetRelease = 0
if (Test-Path $dotNetPath) {
    $dotNetRelease = [int](Get-ItemProperty -Path $dotNetPath -Name Release).Release
}

$checks = [System.Collections.Generic.List[bool]]::new()
$editionOk = ($osRegistry.EditionID -eq 'Professional') -and ($os.Caption -match 'Windows 10')
$checks.Add((Write-Check -Name 'Windows edition' -Passed $editionOk -Detail ("{0} ({1})" -f $os.Caption, $osRegistry.EditionID)))

$versionOk = ($os.Version -like '10.0.*') -and ([int]$os.BuildNumber -ge 19045) -and ($osRegistry.DisplayVersion -eq '22H2')
$checks.Add((Write-Check -Name 'Windows version' -Passed $versionOk -Detail ("Version {0}, build {1}, display version {2}; target is Windows 10 22H2 / build 19045+" -f $os.Version, $os.BuildNumber, $osRegistry.DisplayVersion)))

$architectureOk = ($os.OSArchitecture -eq '64-bit')
$checks.Add((Write-Check -Name 'Operating system architecture' -Passed $architectureOk -Detail $os.OSArchitecture))

$dotNetOk = ($dotNetRelease -ge 528040)
$checks.Add((Write-Check -Name '.NET Framework' -Passed $dotNetOk -Detail ("Release registry value: {0}; 528040 or later indicates .NET Framework 4.8+" -f $dotNetRelease)))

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
$crystalVersion = @($crystalEntries | Select-Object -ExpandProperty Version -Unique) -join ', '
$crystalPresent = -not [string]::IsNullOrWhiteSpace($crystalVersion)
if (-not $crystalPresent) { $crystalVersion = 'not detected; Crystal-only features remain unavailable, base POS can still run' }
[void](Write-Check -Name 'SAP Crystal x64 runtime' -Passed $crystalPresent -Detail $crystalVersion -Optional:(-not $crystalPresent))

Write-Host ''
if (($checks | Where-Object { -not $_ }).Count -eq 0) {
    Write-Host 'BASE POS COMPATIBILITY PREFLIGHT: PASS' -ForegroundColor Green
    Write-Host 'This is a preflight only; it does not replace installation and feature acceptance tests.'
    exit 0
}

Write-Host 'BASE POS COMPATIBILITY PREFLIGHT: NOT PASSED' -ForegroundColor Red
Write-Host 'Use Windows 10 Pro 22H2 x64 and install/enable .NET Framework 4.8 or later before acceptance testing.'
if ($ReportOnly) {
    Write-Host 'ReportOnly was specified: host mismatch is reported but does not fail the CI step.' -ForegroundColor Yellow
    exit 0
}
exit 1
