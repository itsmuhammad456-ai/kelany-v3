@echo off
rem Kelany Hikvision Sync - one-click setup.
rem Double-click this file: it runs setup.ps1 (Arabic prompts) which
rem writes .env, tests the connection once, and registers the
rem "Kelany Hikvision Sync" scheduled task at logon.
chcp 65001 >nul
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup.ps1"
echo.
pause
