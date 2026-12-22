@echo off
rem Kelany Hikvision Sync - one-click setup.
rem Double-click this file: it runs setup.ps1 which writes .env (only
rem if missing - an existing config is kept without asking again),
rem tests the connection once, puts a Desktop icon + Startup shortcut
rem (minimized), and registers the logon scheduled task.
rem To enter device data again:  setup.bat reconfigure
chcp 65001 >nul
cd /d "%~dp0"
if /i "%~1"=="reconfigure" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1" -Reconfigure
) else (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1"
)
echo.
pause
