@echo off
chcp 65001 >nul
rem إيقاف فوري لمزامنة بصمة كيلاني دون حذف البيانات
start "" "%SystemRoot%\System32\wscript.exe" "%~dp0hidden-launcher.vbs" "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0stop-sync.ps1"
exit /b 0
