$ErrorActionPreference = "Stop"
Push-Location $PSScriptRoot
try {
  if (Get-Command uv -ErrorAction SilentlyContinue) {
    uv sync --python 3.13
    if ($LASTEXITCODE -ne 0) { throw "uv sync failed" }
  } elseif (Get-Command py -ErrorAction SilentlyContinue) {
    py -3.13 -m venv .venv
    if ($LASTEXITCODE -ne 0) { throw "Python 3.13 required" }
    & .\.venv\Scripts\python.exe -m pip install dynamixel-sdk==3.8.4 pyserial==3.5 PyYAML==6.0.3 numpy==2.5.3
    if ($LASTEXITCODE -ne 0) { throw "Dependency install failed" }
  } else { throw "Install uv or Python 3.13 first; keep Isaac Lab environment separate" }
  & .\.venv\Scripts\python.exe -X utf8 home_control.py plan
  if ($LASTEXITCODE -ne 0) { throw "Offline plan validation failed" }
} finally { Pop-Location }
