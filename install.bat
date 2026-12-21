@echo off
rem One-click installer. All messages are shown by install.ps1 (PowerShell handles Chinese text correctly).
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
