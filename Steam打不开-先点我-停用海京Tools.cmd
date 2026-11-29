@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Disable-Plugin.ps1" %*
set "haijing_exit=%errorlevel%"
echo.
pause
exit /b %haijing_exit%
