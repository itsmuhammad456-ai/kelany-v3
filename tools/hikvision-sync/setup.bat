@echo off
rem Kelany Hikvision Sync - decisive one-click installer.
rem Double-click: stops every old sync copy/task/shortcut, installs
rem into %LOCALAPPDATA%\KelanyFingerprintSync (one fixed folder),
rem pairs fresh with a short code, proves authentication, then
rem creates one shortcut + one logon task and starts it.
rem setup.bat reconfigure = ask for device IP/password again.
chcp 65001 >nul
cd /d "%~dp0"
if /i "%~1"=="reconfigure" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" -Reconfigure
) else (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1"
)
echo.
pause
