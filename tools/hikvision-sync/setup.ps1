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
    try { [System.Windows.Forms.MessageBox]::Show('ملفات مزامنة بصمة كيلاني ناقصة؛ غالبًا حجز مضاد الفيروسات ملفًا أو لم يكتمل فك الضغط. نزّل الحزمة من جديد وفكّ ضغطها كاملة، ثم شغّل setup.bat مرة واحدة.', 'مزامنة بصمة كيلاني') | Out-Null } catch { }
    exit 1
}
$launchArgs = @('-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', ('"' + $trayPath + '"'), '-Setup')
if ($Reconfigure) { $launchArgs += '-Reconfigure' }
try {
    $readyFlag = Join-Path $env:LOCALAPPDATA 'KelanyFingerprintSync\ready.flag'
    $readyBefore = $null
    if (Test-Path $readyFlag) { $readyBefore = (Get-Item $readyFlag).LastWriteTime }
    $stopFlag = Join-Path $env:LOCALAPPDATA 'KelanyFingerprintSync\stop.flag'
    if (Test-Path $stopFlag) { Remove-Item $stopFlag -Force -ErrorAction SilentlyContinue }
    $wscriptPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
    $launcherPath = Join-Path $here 'hidden-launcher.vbs'
    $psPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $proc = Start-Process -FilePath $wscriptPath -ArgumentList (@(('"' + $launcherPath + '"'), ('"' + $psPath + '"')) + $launchArgs) -WindowStyle Hidden -PassThru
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
        [System.Windows.Forms.MessageBox]::Show('لم تُفتح نافذة تثبيت مزامنة بصمة كيلاني؛ غالبًا منعها مضاد الفيروسات أو إعدادات أمان ويندوز. اسمح للبرنامج في مضاد الفيروسات، ثم شغّل setup.bat مرة واحدة.', 'مزامنة بصمة كيلاني') | Out-Null
        exit 1
    }
} catch {
    # The raw exception (often English) goes to the setup log only;
    # the user sees a specific Arabic reason, never the raw text.
    $reasonAr = 'حدث خطأ أثناء تشغيل نافذة التثبيت.'
    try {
        $exType = $_.Exception.GetType().FullName
        if ($exType -match 'UnauthorizedAccess') { $reasonAr = 'رفض نظام التشغيل منح الإذن اللازم لتشغيل التثبيت؛ قد يكون مضاد الفيروسات أو إعدادات الأمان مانعًا للبرنامج.' }
        elseif ($exType -match 'FileNotFound|DirectoryNotFound') { $reasonAr = 'لم يُعثر على ملف مطلوب لتشغيل التثبيت؛ قد تكون الحزمة ناقصة.' }
        elseif ($exType -match 'IOException') { $reasonAr = 'تعذر قراءة ملف من ملفات التثبيت أو كتابته؛ قد يكون الملف مقفلًا أو القرص ممتلئًا.' }
        elseif ($exType -match 'Win32Exception') { $reasonAr = 'تعذر تشغيل نافذة التثبيت في نظام ويندوز؛ قد يكون مضاد الفيروسات مانعًا لها.' }
        $logDir = Join-Path $env:LOCALAPPDATA 'KelanyFingerprintSync'
        New-Item -ItemType Directory -Path $logDir -Force | Out-Null
        Add-Content -LiteralPath (Join-Path $logDir 'setup.log') -Encoding UTF8 -Value ((Get-Date -Format 'yyyy-MM-ddTHH:mm:ss') + ' ' + $exType + ': ' + $_.Exception.Message)
    } catch { }
    try { [System.Windows.Forms.MessageBox]::Show('تعذر تشغيل تثبيت مزامنة بصمة كيلاني. ' + $reasonAr + ' اسمح للبرنامج في مضاد الفيروسات، ثم شغّل setup.bat مرة واحدة.', 'مزامنة بصمة كيلاني') | Out-Null } catch { }
    exit 1
}
