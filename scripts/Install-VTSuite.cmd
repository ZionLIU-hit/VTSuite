@echo off
setlocal
powershell.exe -NoLogo -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0Install-VTSuite.ps1" -Interactive -Launch
if errorlevel 1 (
  echo.
  echo VTSuite installation did not finish.
  pause
  exit /b 1
)
