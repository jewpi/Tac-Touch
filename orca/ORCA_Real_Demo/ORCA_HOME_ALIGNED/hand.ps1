$ErrorActionPreference = "Stop"
$handPython = Join-Path $PSScriptRoot ".venv\Scripts\python.exe"
if (!(Test-Path -LiteralPath $handPython)) { throw "Run setup.ps1 first" }
Push-Location $PSScriptRoot
try { & $handPython -X utf8 (Join-Path $PSScriptRoot "home_control.py") @args; $handExitCode = $LASTEXITCODE }
finally { Pop-Location }
exit $handExitCode
