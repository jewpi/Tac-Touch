[CmdletBinding()]
param(
    [ValidateSet('nano33iot', 'giga')]
    [string]$Target = 'nano33iot',
    [string]$ArduinoCli = 'arduino-cli'
)

$ErrorActionPreference = 'Stop'
$taskTargets = @{
    nano33iot = @{
        Fqbn = 'arduino:samd:nano_33_iot'
        Core = 'arduino:samd'
        Version = '1.8.14'
    }
    giga = @{
        Fqbn = 'arduino:mbed_giga:giga:target_core=cm7,split=100_0,security=none'
        Core = 'arduino:mbed_giga'
        Version = '4.6.0'
    }
}
$taskTarget = $taskTargets[$Target]
$taskCliVersion = & $ArduinoCli version --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $taskCliVersion.VersionString -ne '1.5.1') {
    throw 'This build requires Arduino CLI 1.5.1.'
}
$taskBoard = & $ArduinoCli board details --fqbn $taskTarget.Fqbn --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $taskBoard.version -ne $taskTarget.Version) {
    throw "Install the pinned core first: arduino-cli core install $($taskTarget.Core)@$($taskTarget.Version)"
}

$taskBuildRoot = Join-Path (Split-Path -Parent $PSScriptRoot) "build/firmware/$Target"
New-Item -ItemType Directory -Path $taskBuildRoot -Force | Out-Null
$taskSketches = @('dxdy_value_iqa_GIGA', 'dxdy_value_iqa_GIGA_4MOT')
# This sketch uses Nano-specific SERCOM4 and native USB CDC internals.
if ($Target -eq 'nano33iot') {
    $taskSketches += 'MOT6010_Nano_MultiRate_CSV'
} else {
    $taskSketches += 'MOT6010_GIGA_MultiRate_CSV'
}
$taskResults = @()

foreach ($taskSketch in $taskSketches) {
    $taskSketchPath = Join-Path $PSScriptRoot $taskSketch
    $taskSourcePath = Join-Path $taskSketchPath "$taskSketch.ino"
    $taskLogPath = Join-Path $taskBuildRoot "$taskSketch.log"
    $taskArguments = @(
        'compile', '--fqbn', $taskTarget.Fqbn,
        '--clean', '--warnings', 'all', '--verbose', '--jobs', '4',
        '--build-path', (Join-Path $taskBuildRoot $taskSketch),
        $taskSketchPath
    )
    Write-Output "Building $taskSketch for $($taskTarget.Fqbn)"
    # PowerShell 5.1 can treat native stderr as an error record even on success.
    $taskPreviousErrorAction = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        & $ArduinoCli @taskArguments *> $taskLogPath
        $taskExitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $taskPreviousErrorAction
    }
    $taskResults += [ordered]@{
        sketch = $taskSketch
        sourceSha256 = (Get-FileHash -LiteralPath $taskSourcePath -Algorithm SHA256).Hash
        exitCode = $taskExitCode
        log = $taskLogPath
    }
    Get-Content -LiteralPath $taskLogPath -Tail 8
}

$taskMetadata = [ordered]@{
    verifiedAt = (Get-Date).ToUniversalTime().ToString('o')
    cliVersion = $taskCliVersion.VersionString
    fqbn = $taskTarget.Fqbn
    core = $taskTarget.Core
    coreVersion = $taskTarget.Version
    cleanBuild = $true
    warnings = 'all'
    results = $taskResults
}
$taskMetadata | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $taskBuildRoot 'build-metadata.json') -Encoding UTF8
if (@($taskResults | Where-Object { $_.exitCode -ne 0 }).Count -gt 0) {
    throw "Compilation failed. See logs in $taskBuildRoot"
}
Write-Output "$($taskSketches.Count) sketches compiled successfully. Logs: $taskBuildRoot"
