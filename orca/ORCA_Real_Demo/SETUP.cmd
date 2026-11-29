@echo off
setlocal
chcp 65001 >nul
where uv.exe >nul 2>nul
if errorlevel 1 (
    echo Install uv, open a new terminal, and run SETUP.cmd again.
    echo https://docs.astral.sh/uv/getting-started/installation/
    pause
    exit /b 1
)
set "UV_PROJECT_ENVIRONMENT=%~dp0ORCA_HOME_ALIGNED\.venv"
uv sync --project "%~dp0ORCA_HOME_ALIGNED" --locked --python cpython-3.13-windows-x86_64-none
if errorlevel 1 goto failed
"%UV_PROJECT_ENVIRONMENT%\Scripts\python.exe" -X utf8 -c "import tkinter; tkinter.Tcl()"
if errorlevel 1 goto failed
"%UV_PROJECT_ENVIRONMENT%\Scripts\python.exe" -X utf8 "%~dp0exhibit.py" verify
if errorlevel 1 goto failed
if not exist "%SystemRoot%\System32\ftd2xx.dll" echo FTDI CDM driver required for real-hand operation.
echo Setup passed. Open DEMO_GUI.cmd.
pause
exit /b 0
:failed
echo Setup failed. Review the error above.
pause
exit /b 1
