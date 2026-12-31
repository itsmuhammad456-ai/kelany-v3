# إيقاف فوري لمزامنة بصمة كيلاني دون حذف أي بيانات.
param([string]$SyncHome = '')
$ErrorActionPreference = 'SilentlyContinue'
try { Add-Type -AssemblyName System.Windows.Forms } catch { }
$InstallBase = $env:LOCALAPPDATA
if (-not $InstallBase) { $InstallBase = $env:USERPROFILE }
$InstallDir = if ($SyncHome) { $SyncHome } else { Join-Path $InstallBase 'KelanyFingerprintSync' }
try {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $InstallDir 'stop.flag'), (Get-Date).ToString('o'))
} catch { }
foreach ($name in @('مزامنة بصمة كيلاني', 'مزامنة بصمة كيلاني - مراقبة', 'Kelany Hikvision Sync')) {
    try { Disable-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue | Out-Null } catch { }
    try { Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue } catch { }
}
try {
    $pattern = '(?i)(kelany|hikvision|fingerprint|بصمة).*(tray\.ps1|sync\.mjs|setup\.(ps1|bat))|(tray\.ps1|sync\.mjs).*(kelany|hikvision|fingerprint|بصمة)'
    foreach ($p in (Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)) {
        if ([int]$p.ProcessId -eq $PID) { continue }
        $cmd = [string]$p.CommandLine
        if ($p.Name -match '^(node|powershell|pwsh|cmd|wscript)\.exe$' -and $cmd -match $pattern) {
            try { & taskkill.exe /PID ([int]$p.ProcessId) /T /F | Out-Null } catch { }
        }
    }
} catch { }
try { [System.Windows.Forms.MessageBox]::Show('تم إيقاف مزامنة بصمة كيلاني والمراقب والمهمة المجدولة فورًا. لم تُحذف أي بيانات أو إعدادات. لتشغيلها من جديد شغّل ملف بدء التثبيت مرة واحدة.', 'إيقاف مزامنة بصمة كيلاني') | Out-Null } catch { }
