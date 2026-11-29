@echo off
setlocal
chcp 65001 >nul
"%~dp0ORCA_HOME_ALIGNED\.venv\Scripts\python.exe" -X utf8 "%~dp0exhibit.py" home
set "home_exit=%errorlevel%"
pause
exit /b %home_exit%
