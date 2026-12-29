# Kelany fingerprint sync setup launcher.
# The real setup is the Arabic RTL window in tray.ps1: cmd mangles
# Arabic, so no console prompts remain in the pairing path.
# NOTE: keep UTF-8 BOM + CRLF for Windows PowerShell 5.1.
param([switch]$Reconfigure)
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$trayPath = Join-Path $here 'tray.ps1'
$launchArgs = @('-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ('"' + $trayPath + '"'), '-Setup')
if ($Reconfigure) { $launchArgs += '-Reconfigure' }
Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList $launchArgs -WindowStyle Hidden
