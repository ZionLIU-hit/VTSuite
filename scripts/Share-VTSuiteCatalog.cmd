@echo off
setlocal
powershell.exe -NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0Share-VTSuiteCatalog.ps1" -Interactive
if errorlevel 1 pause
