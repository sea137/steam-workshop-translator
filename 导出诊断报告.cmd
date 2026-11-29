@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Check-Install.ps1" -ExportReport %*
set "haijing_exit=%errorlevel%"
echo.
pause
exit /b %haijing_exit%
