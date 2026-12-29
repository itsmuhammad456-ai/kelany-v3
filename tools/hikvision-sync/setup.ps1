# Kelany fingerprint sync setup launcher with watchdog.
# The real setup is the Arabic RTL window in tray.ps1. If that
# process dies before opening (antivirus, policy, missing file),
# show one Arabic message instead of silent nothing.
# NOTE: keep UTF-8 BOM + CRLF for Windows PowerShell 5.1.
param([switch]$Reconfigure)
$ErrorActionPreference = 'Stop'
try { Add-Type -AssemblyName System.Windows.Forms } catch { }
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$trayPath = Join-Path $here 'tray.ps1'
try { Unblock-File -Path $trayPath -ErrorAction SilentlyContinue } catch { }
if (-not (Test-Path $trayPath) -or -not (Test-Path (Join-Path $here 'sync.mjs'))) {
    try { [System.Windows.Forms.MessageBox]::Show('ملفات مزامنة بصمة كيلاني ناقصة، غالبًا مضاد الفيروسات حجز ملفًا أو فك الضغط ما كملش. نزّل الحزمة من جديد وفكها كاملة وبعدين شغّل setup.bat مرة واحدة.', 'مزامنة بصمة كيلاني') | Out-Null } catch { }
    exit 1
}
$launchArgs = @('-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ('"' + $trayPath + '"'), '-Setup')
if ($Reconfigure) { $launchArgs += '-Reconfigure' }
try {
    $readyFlag = Join-Path $env:LOCALAPPDATA 'KelanyFingerprintSync\ready.flag'
    $readyBefore = $null
    if (Test-Path $readyFlag) { $readyBefore = (Get-Item $readyFlag).LastWriteTime }
    $proc = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList $launchArgs -WindowStyle Hidden -PassThru
    $ready = $false
    for ($i = 0; $i -lt 120; $i++) {
        if ($proc.HasExited) { break }
        if (Test-Path $readyFlag) {
            $readyTime = (Get-Item $readyFlag).LastWriteTime
            if (-not $readyBefore -or $readyTime -gt $readyBefore) { $ready = $true; break }
        }
        Start-Sleep -Milliseconds 500
    }
    if ($proc.HasExited -or -not $ready) {
        [System.Windows.Forms.MessageBox]::Show('نافذة تثبيت مزامنة بصمة كيلاني ما فتحتش، غالبًا مضاد الفيروسات أو سياسة الويندوز منعها. اسمح للبرنامج في مضاد الفيروسات وبعدين شغّل setup.bat مرة واحدة.', 'مزامنة بصمة كيلاني') | Out-Null
        exit 1
    }
} catch {
    try { [System.Windows.Forms.MessageBox]::Show('مش قادرين نشغّل تثبيت مزامنة بصمة كيلاني: ' + $_.Exception.Message + ' اسمح للبرنامج في مضاد الفيروسات وبعدين شغّل setup.bat مرة واحدة.', 'مزامنة بصمة كيلاني') | Out-Null } catch { }
    exit 1
}
