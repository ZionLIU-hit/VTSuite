@echo off
setlocal EnableExtensions DisableDelayedExpansion
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Update-VTSuite-Desktop.ps1" %*
set "RESULT=%ERRORLEVEL%"
if not "%RESULT%"=="0" echo Desktop update failed. Preserve the recovery folder and read the error above.
pause
exit /b %RESULT%
