@echo off
rem Kelany Hikvision Sync - Arabic window + tray icon installer.
rem Double-click only: no console questions, no Enter, no pause.
cd /d "%~dp0"
if not exist "%~dp0tray.ps1" (
  echo Kelany sync files are incomplete. Download the package again.
  timeout /t 8 >nul
  exit /b 1
)
if /i "%~1"=="reconfigure" (
  start "" /b "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0tray.ps1" -Setup -Reconfigure
) else (
  start "" /b "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0tray.ps1" -Setup
)
exit /b 0
