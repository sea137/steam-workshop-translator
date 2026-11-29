@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install.ps1" -InstallFramework %*
set "haijing_exit=%errorlevel%"
echo.
pause
exit /b %haijing_exit%
