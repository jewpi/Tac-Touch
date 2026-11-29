@echo off
title Tactile-Touch-GUI
cd /d "%~dp0"
if not exist "node_modules\electron" (
    echo [Tactile-Touch-GUI] Installing desktop runtime dependencies...
    call npm.cmd install
)
echo [Tactile-Touch-GUI] Launching Desktop Application...
start "" ".\node_modules\.bin\electron.cmd" .
