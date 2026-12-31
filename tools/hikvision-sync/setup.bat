@echo off
chcp 65001 >nul
rem Kelany Hikvision Sync - Arabic window + tray icon installer.
rem Double-click only: no console questions, no Enter, no pause.
cd /d "%~dp0"
if not exist "%~dp0setup.ps1" (
  echo ملفات مزامنة بصمة كيلاني ناقصة؛ نزّل الحزمة من جديد وفكّ ضغطها كاملة، ثم شغّل setup.bat مرة واحدة.
  timeout /t 8 >nul
  exit /b 1
)
if /i "%~1"=="reconfigure" (
  start "" "%SystemRoot%\System32\wscript.exe" "%~dp0hidden-launcher.vbs" "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0setup.ps1" -Reconfigure
) else (
  start "" "%SystemRoot%\System32\wscript.exe" "%~dp0hidden-launcher.vbs" "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0setup.ps1"
)
exit /b 0
