@echo off
setlocal
if not exist "%~dp0ORCA_HOME_ALIGNED\.venv\Scripts\pythonw.exe" (
    echo Run SETUP.cmd first.
    pause
    exit /b 1
)
start "" "%~dp0ORCA_HOME_ALIGNED\.venv\Scripts\pythonw.exe" -B -X utf8 "%~dp0exhibit_gui.py"
