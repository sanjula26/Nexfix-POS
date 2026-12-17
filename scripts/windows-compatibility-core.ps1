function Get-NexfixWindowsCompatibilityAssessment {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Caption,
        [Parameter(Mandatory)][int]$Build,
        [Parameter(Mandatory)][bool]$Is64BitOperatingSystem,
        [Parameter(Mandatory)][int]$ProcessorArchitecture
    )

    $isWindows10 = $Caption -match 'Windows 10'
    $isWindows11 = $Caption -match 'Windows 11'
    $isWindowsClient = $isWindows10 -or $isWindows11
    $isArm64 = $ProcessorArchitecture -eq 12
    $isX64 = $ProcessorArchitecture -eq 9

    $osStatus = if (-not $isWindowsClient -or ($isWindows10 -and $Build -lt 17763)) { 'FAIL' } else { 'PASS' }
    $osDetail = if (-not $isWindowsClient) {
        'Only Windows 10/11 client operating systems are targeted.'
    } elseif ($isWindows10 -and $Build -lt 17763) {
        "Windows 10 build $Build is earlier than 1809/build 17763; current Electron 44 / Chromium 152 requires Windows 10 1809 or later."
    } else {
        'Windows 10/11 client OS meets the current Electron runtime version floor.'
    }

    if (-not $Is64BitOperatingSystem -or $ProcessorArchitecture -eq 0) {
        $architectureStatus = 'FAIL'
        $baseStatus = 'UNSUPPORTED'
        $architectureDetail = 'The current NexFix desktop package is 64-bit only; 32-bit Windows is not supported.'
    } elseif ($isArm64 -and $isWindows11) {
        $architectureStatus = 'WARNING'
        $baseStatus = 'BEST_EFFORT'
        $architectureDetail = 'Windows 11 ARM64 may run the x64 package through emulation; this is not yet acceptance-tested.'
    } elseif ($isArm64) {
        $architectureStatus = 'FAIL'
        $baseStatus = 'UNSUPPORTED'
        $architectureDetail = 'The current package is x64 only; Windows 10 ARM64 is not a supported target.'
    } elseif ($isX64) {
        $architectureStatus = 'PASS'
        $architectureDetail = 'x64 / AMD64 matches the current Electron package.'
        $baseStatus = if ($osStatus -eq 'PASS') { 'SUPPORTED_CANDIDATE' } else { 'UNSUPPORTED' }
    } else {
        $architectureStatus = 'FAIL'
        $baseStatus = 'UNSUPPORTED'
        $architectureDetail = "Unsupported or unknown processor architecture code $ProcessorArchitecture."
    }

    [pscustomobject]@{
        OperatingSystemStatus = $osStatus
        OperatingSystemDetail = $osDetail
        ArchitectureStatus = $architectureStatus
        ArchitectureDetail = $architectureDetail
        BasePosStatus = $baseStatus
    }
}
