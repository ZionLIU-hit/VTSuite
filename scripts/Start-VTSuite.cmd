@echo off
setlocal
powershell.exe -NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0Start-VTSuite.ps1" -Interactive
if errorlevel 1 (
  echo.
  echo VTSuite did not start.
  pause
  exit /b 1
)
