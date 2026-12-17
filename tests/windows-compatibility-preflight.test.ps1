$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\scripts\windows-compatibility-core.ps1')

function Assert-Assessment {
    param([string]$Name, [object]$Assessment, [string]$Expected)
    if ($Assessment.BasePosStatus -ne $Expected) {
        throw "$Name expected $Expected but got $($Assessment.BasePosStatus)."
    }
    Write-Host "PASS: $Name"
}

Assert-Assessment 'Windows 10 1507 x64 is legacy best-effort, not arbitrarily blocked' (Get-NexfixWindowsCompatibilityAssessment -Caption 'Microsoft Windows 10 Pro' -Build 10240 -Is64BitOperatingSystem $true -ProcessorArchitecture 9) 'BEST_EFFORT'
Assert-Assessment 'Windows 10 1809 x64 is a compatibility candidate' (Get-NexfixWindowsCompatibilityAssessment -Caption 'Microsoft Windows 10 Pro' -Build 17763 -Is64BitOperatingSystem $true -ProcessorArchitecture 9) 'SUPPORTED_CANDIDATE'
Assert-Assessment 'Windows 10 22H2 Pro x64 is a compatibility candidate' (Get-NexfixWindowsCompatibilityAssessment -Caption 'Microsoft Windows 10 Pro' -Build 19045 -Is64BitOperatingSystem $true -ProcessorArchitecture 9) 'SUPPORTED_CANDIDATE'
Assert-Assessment 'Windows 10 22H2 Home x64 is not blocked by edition' (Get-NexfixWindowsCompatibilityAssessment -Caption 'Microsoft Windows 10 Home' -Build 19045 -Is64BitOperatingSystem $true -ProcessorArchitecture 9) 'SUPPORTED_CANDIDATE'
Assert-Assessment 'Windows 10 Enterprise LTSC x64 is not blocked by edition' (Get-NexfixWindowsCompatibilityAssessment -Caption 'Microsoft Windows 10 Enterprise LTSC' -Build 19044 -Is64BitOperatingSystem $true -ProcessorArchitecture 9) 'SUPPORTED_CANDIDATE'
Assert-Assessment 'Windows 11 21H2 x64 is a candidate' (Get-NexfixWindowsCompatibilityAssessment -Caption 'Microsoft Windows 11 Pro' -Build 22000 -Is64BitOperatingSystem $true -ProcessorArchitecture 9) 'SUPPORTED_CANDIDATE'
Assert-Assessment 'Windows 11 24H2 x64 is a candidate' (Get-NexfixWindowsCompatibilityAssessment -Caption 'Microsoft Windows 11 Pro' -Build 26100 -Is64BitOperatingSystem $true -ProcessorArchitecture 9) 'SUPPORTED_CANDIDATE'
Assert-Assessment 'Windows 11 25H2 Home x64 is not blocked by edition' (Get-NexfixWindowsCompatibilityAssessment -Caption 'Microsoft Windows 11 Home' -Build 26200 -Is64BitOperatingSystem $true -ProcessorArchitecture 9) 'SUPPORTED_CANDIDATE'
Assert-Assessment 'Windows 11 ARM64 is best-effort' (Get-NexfixWindowsCompatibilityAssessment -Caption 'Microsoft Windows 11 Pro' -Build 26100 -Is64BitOperatingSystem $true -ProcessorArchitecture 12) 'BEST_EFFORT'
Assert-Assessment 'Windows 10 ARM64 is not supported by x64 package' (Get-NexfixWindowsCompatibilityAssessment -Caption 'Microsoft Windows 10 Pro' -Build 19045 -Is64BitOperatingSystem $true -ProcessorArchitecture 12) 'UNSUPPORTED'
Assert-Assessment '32-bit Windows is unsupported' (Get-NexfixWindowsCompatibilityAssessment -Caption 'Microsoft Windows 10 Pro' -Build 19045 -Is64BitOperatingSystem $false -ProcessorArchitecture 0) 'UNSUPPORTED'
Assert-Assessment 'Windows Server is not a client OS target' (Get-NexfixWindowsCompatibilityAssessment -Caption 'Microsoft Windows Server 2025 Datacenter' -Build 26100 -Is64BitOperatingSystem $true -ProcessorArchitecture 9) 'UNSUPPORTED'

Write-Host 'All 12 Windows compatibility assessment tests passed.'
