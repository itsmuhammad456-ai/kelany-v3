# Kelany Hikvision Sync - decisive one-click installer (Windows PowerShell 5.1).
#
# Why this installer is different (live 2026-12-29): several extracted
# kelany-fingerprint-sync folders each had their own .env, sync.lock,
# shortcut and scheduled task. Pairing succeeded in one folder while an
# old copy kept polling with a rotated token (401 every 30 seconds).
# Re-running setup in yet another folder could not fix that.
#
# This installer therefore ALWAYS:
#   1) stops every old sync process, scheduled task and shortcut;
#   2) clears stray DEVICE_* user-environment overrides;
#   3) installs into ONE fixed folder:
#      %LOCALAPPDATA%\KelanyFingerprintSync
#   4) reuses the newest existing device IP/password it can find
#      locally (never prints them), or asks for them masked;
#   5) pairs fresh with a short code and proves the delivered token
#      authenticates BEFORE declaring success;
#   6) creates exactly one Desktop/Startup shortcut and one logon
#      task, both pointing at the fixed folder, and starts it.
# Old extracted folders are left untouched - nothing of Muhammad's is
# deleted. Current user only, no admin rights needed.
# NOTE: keep this file UTF-8 WITH BOM + CRLF for PowerShell 5.1 Arabic.

param([switch]$Reconfigure)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
$OutputEncoding = [System.Text.Encoding]::UTF8

$SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $SourceDir) { $SourceDir = (Get-Location).Path }
$InstallDir = Join-Path $env:LOCALAPPDATA 'KelanyFingerprintSync'
$EnvPath = Join-Path $InstallDir '.env'
$KelanyUrl = 'https://kelany-v3.vercel.app'
$TaskName = 'مزامنة بصمة كيلاني'
$ShortcutName = 'مزامنة بصمة كيلاني.lnk'
$StrayNames = @('DEVICE_IP', 'DEVICE_USER', 'DEVICE_PASS', 'DEVICE_TOKEN', 'KELANY_URL', 'POLL_SECONDS')

function Say-Ok([string]$Text)   { Write-Host $Text -ForegroundColor Green }
function Say-Warn([string]$Text) { Write-Host $Text -ForegroundColor Yellow }
function Say-Err([string]$Text)  { Write-Host $Text -ForegroundColor Red }
function Say-Step([string]$Text) { Write-Host ''; Write-Host $Text -ForegroundColor Cyan }

function ConvertTo-PlainText([System.Security.SecureString]$Secure) {
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
    try { return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
    finally { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

function Read-Secret([string]$Prompt) {
    while ($true) {
        $plain = ConvertTo-PlainText (Read-Host $Prompt -AsSecureString)
        if ($plain.Length -gt 0) { return $plain }
        Say-Warn 'فاضي — اكتب تاني (أو Ctrl+C للخروج)'
    }
}

function Test-IPv4([string]$Value) {
    if ($Value -notmatch '^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$') { return $false }
    foreach ($part in $Value.Split('.')) {
        if ([int]$part -gt 255) { return $false }
    }
    return $true
}

function Read-EnvFile([string]$Path) {
    $map = @{}
    if (Test-Path $Path) {
        foreach ($line in [System.IO.File]::ReadAllLines($Path, [System.Text.Encoding]::UTF8)) {
            if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
                $map[$Matches[1]] = $Matches[2].Trim().Trim('"').Trim("'")
            }
        }
    }
    return $map
}

Write-Host ''
Write-Host '=== تثبيت مزامنة جهاز البصمة مع كيلاني ===' -ForegroundColor Cyan
Write-Host 'المرة دي الطريقة اتغيرت: هنوقف كل النسخ القديمة ونثبت نسخة واحدة في مكان ثابت.'
Write-Host 'مش هنحذف أي مجلد قديم، ومش هتحتاج تنسخ أي رمز طويل.'

# ---------- 1) Node.js ----------
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Say-Err 'Node.js مش متثبت على الكمبيوتر ده، والمزامنة محتاجاه.'
    Write-Host 'ثبّته من https://nodejs.org (نسخة LTS) وبعدين شغّل setup.bat تاني.'
    exit 1
}
$nodePath = $nodeCmd.Source
$nodeVersion = [string](& node --version)
$nodeMajor = 0
if ($nodeVersion -match '^v(\d+)\.') { $nodeMajor = [int]$Matches[1] }
if ($nodeMajor -lt 18) {
    Say-Err ('نسخة Node.js اللي عندك قديمة: ' + $nodeVersion)
    Write-Host 'ثبّت نسخة أحدث (LTS) من https://nodejs.org وبعدين شغّل setup.bat تاني.'
    exit 1
}
Say-Ok ('Node.js تمام: ' + $nodeVersion)

# ---------- 2) Find existing device settings (IP/password only) ----------
function Find-CandidateEnv {
    $paths = New-Object System.Collections.ArrayList
    [void]$paths.Add($EnvPath)
    [void]$paths.Add((Join-Path $SourceDir '.env'))
    $roots = @(
        [Environment]::GetFolderPath('Desktop'),
        (Join-Path $env:USERPROFILE 'Downloads'),
        [Environment]::GetFolderPath('MyDocuments')
    )
    foreach ($root in $roots) {
        if (-not $root -or -not (Test-Path $root)) { continue }
        try {
            $dirs = Get-ChildItem -Path $root -Directory -Recurse -Depth 3 -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -match '^(kelany-fingerprint-sync.*|hikvision-sync|KelanyFingerprintSync)$' }
            foreach ($dir in $dirs) {
                [void]$paths.Add((Join-Path $dir.FullName '.env'))
                [void]$paths.Add((Join-Path $dir.FullName 'hikvision-sync\.env'))
            }
        } catch { }
    }
    $best = $null
    $bestTime = [DateTime]::MinValue
    foreach ($path in ($paths | Select-Object -Unique)) {
        if (-not (Test-Path $path)) { continue }
        $map = Read-EnvFile $path
        $ip = [string]$map['DEVICE_IP']
        $pass = [string]$map['DEVICE_PASS']
        if (-not (Test-IPv4 $ip)) { continue }
        if ($pass.Length -eq 0 -or $pass -match 'اكتب|الصق') { continue }
        $time = (Get-Item $path).LastWriteTime
        if ($time -gt $bestTime) {
            $bestTime = $time
            $best = $map
        }
    }
    return $best
}

$candidate = $null
if (-not $Reconfigure) { $candidate = Find-CandidateEnv }

# ---------- 3) Stop EVERY old copy: processes, tasks, shortcuts ----------
Say-Step 'بوقف كل نسخ المزامنة القديمة عشان ما تتنازعش مع الجديدة...'

function Get-AncestorIds {
    $ids = @{}
    $current = $PID
    for ($i = 0; $i -lt 12 -and $current -gt 0; $i++) {
        $ids[[int]$current] = $true
        try {
            $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $current) -ErrorAction Stop
            $current = [int]$proc.ParentProcessId
        } catch { break }
    }
    return $ids
}

$ancestorIds = Get-AncestorIds
$syncPattern = '(?i)(sync\.mjs|hikvision-sync|kelany-fingerprint-sync|KelanyFingerprintSync)'
$stoppedProcesses = 0
try {
    $processes = Get-CimInstance Win32_Process -ErrorAction Stop |
        Where-Object {
            $_.Name -match '^(node|powershell|cmd)\.exe$' -and
            $_.CommandLine -match $syncPattern -and
            $_.CommandLine -notmatch '(?i)setup\.(ps1|bat)' -and
            -not $ancestorIds.ContainsKey([int]$_.ProcessId)
        }
    foreach ($proc in $processes) {
        try {
            Stop-Process -Id ([int]$proc.ProcessId) -Force -ErrorAction Stop
            $stoppedProcesses++
        } catch { }
    }
} catch {
    Say-Warn 'ما قدرتش أفحص العمليات الشغالة — هكمل وأتحقق في الآخر إن نسخة واحدة بس اللي شغالة.'
}
if ($stoppedProcesses -gt 0) {
    Say-Ok ('وقفت ' + $stoppedProcesses + ' نسخة مزامنة قديمة كانت شغالة.')
}

$removedTasks = 0
try {
    foreach ($task in (Get-ScheduledTask -ErrorAction SilentlyContinue)) {
        $isOurs = $task.TaskName -in @($TaskName, 'Kelany Hikvision Sync')
        if (-not $isOurs) {
            foreach ($action in @($task.Actions)) {
                $text = [string]$action.Execute + ' ' + [string]$action.Arguments + ' ' + [string]$action.WorkingDirectory
                if ($text -match $syncPattern) { $isOurs = $true; break }
            }
        }
        if ($isOurs) {
            try { Stop-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -ErrorAction SilentlyContinue } catch { }
            try {
                Unregister-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -Confirm:$false -ErrorAction Stop
                $removedTasks++
            } catch { }
        }
    }
} catch { }
if ($removedTasks -gt 0) {
    Say-Ok ('شلت ' + $removedTasks + ' مهمة تشغيل قديمة، وهنعمل واحدة بس في الآخر.')
}

$removedShortcuts = 0
try {
    $shell = New-Object -ComObject WScript.Shell
    foreach ($folder in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Startup'))) {
        if (-not $folder -or -not (Test-Path $folder)) { continue }
        foreach ($lnk in (Get-ChildItem -Path $folder -Filter '*.lnk' -ErrorAction SilentlyContinue)) {
            $isOurs = $lnk.Name -eq $ShortcutName
            if (-not $isOurs) {
                try {
                    $shortcut = $shell.CreateShortcut($lnk.FullName)
                    $text = [string]$shortcut.TargetPath + ' ' + [string]$shortcut.Arguments + ' ' + [string]$shortcut.WorkingDirectory
                    if ($text -match $syncPattern) { $isOurs = $true }
                } catch { }
            }
            if ($isOurs) {
                try { Remove-Item $lnk.FullName -Force -ErrorAction Stop; $removedShortcuts++ } catch { }
            }
        }
    }
} catch { }
if ($removedShortcuts -gt 0) {
    Say-Ok ('شلت ' + $removedShortcuts + ' اختصار قديم، وهنعمل اختصار واحد بس في الآخر.')
}

# Stray user-environment overrides must never beat the paired .env.
foreach ($name in $StrayNames) {
    try { [Environment]::SetEnvironmentVariable($name, $null, 'User') } catch { }
    if (Test-Path ('Env:' + $name)) { Remove-Item ('Env:' + $name) -ErrorAction SilentlyContinue }
}
Start-Sleep -Seconds 2

# ---------- 4) Install into the ONE fixed folder ----------
New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
foreach ($file in @('sync.mjs', 'setup.ps1', 'setup.bat', 'README.md', '.env.example')) {
    $from = Join-Path $SourceDir $file
    $to = Join-Path $InstallDir $file
    if ((Test-Path $from) -and ($from -ne $to)) {
        Copy-Item $from $to -Force
    }
}
Set-Location $InstallDir
Say-Ok ('مكان التثبيت الثابت: ' + $InstallDir)

# ---------- 5) Device IP / user / password ----------
$deviceIp = ''
$deviceUser = 'admin'
$devicePass = ''
if ($candidate) {
    $deviceIp = [string]$candidate['DEVICE_IP']
    if ([string]$candidate['DEVICE_USER']) { $deviceUser = [string]$candidate['DEVICE_USER'] }
    $devicePass = [string]$candidate['DEVICE_PASS']
    Say-Ok ('لقيت بيانات جهاز موجودة (' + $deviceIp + ') — هكمل بيها من غير ما أسألك عن كلمة السر تاني.')
} else {
    Say-Step 'بيانات الجهاز:'
    while (-not (Test-IPv4 $deviceIp)) {
        $deviceIp = (Read-Host 'عنوان IP جهاز البصمة (مثال 192.168.1.162)').Trim()
        if (-not (Test-IPv4 $deviceIp)) {
            Say-Warn 'العنوان ده مش مظبوط — المفروض 4 أرقام بينهم نقط، زي 192.168.1.162'
        }
    }
    $enteredUser = (Read-Host 'اسم مستخدم الجهاز (Enter = admin)').Trim()
    if ($enteredUser) { $deviceUser = $enteredUser }
    $devicePass = Read-Secret 'كلمة سر الجهاز (مش هتظهر وانت بتكتب)'
}

function Write-EnvFile([string]$Token) {
    $lines = @(
        '# مزامنة بصمة كيلاني - كتبه setup.bat في مكان التثبيت الثابت. فيه أسرار: ما تبعتوش لحد.',
        ('DEVICE_IP=' + $deviceIp),
        ('DEVICE_USER="' + $deviceUser + '"'),
        ('DEVICE_PASS="' + $devicePass + '"'),
        ('KELANY_URL=' + $KelanyUrl),
        ('DEVICE_TOKEN=' + $Token),
        'POLL_SECONDS=30'
    )
    if ($candidate -and [string]$candidate['GRANTED_MINORS']) { $lines += ('GRANTED_MINORS=' + [string]$candidate['GRANTED_MINORS']) }
    if ($candidate -and [string]$candidate['FAILED_MINORS']) { $lines += ('FAILED_MINORS=' + [string]$candidate['FAILED_MINORS']) }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($EnvPath, (($lines -join "`n") + "`n"), $utf8NoBom)
}

function Invoke-Pairing {
    $tokenFile = Join-Path $InstallDir '.pairing-token.tmp'
    if (Test-Path $tokenFile) { Remove-Item $tokenFile -Force }
    $ErrorActionPreference = 'Continue'
    & $nodePath (Join-Path $InstallDir 'sync.mjs') --pair --token-file $tokenFile
    $pairExit = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($pairExit -ne 0 -or -not (Test-Path $tokenFile)) { return '' }
    $token = ([System.IO.File]::ReadAllText($tokenFile, [System.Text.Encoding]::UTF8)).Trim()
    Remove-Item $tokenFile -Force
    if ($token -notmatch '^kdev_[A-Za-z0-9_-]{43}$') { return '' }
    return $token
}

function Invoke-SyncMode([string]$Mode) {
    $ErrorActionPreference = 'Continue'
    $output = [string](& $nodePath (Join-Path $InstallDir 'sync.mjs') $Mode 2>&1 | Out-String)
    $exit = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    return @{ Output = $output.Trim(); ExitCode = $exit }
}

# ---------- 6) Fresh short-code pairing + prove authentication ----------
Say-Step 'ربط جديد بكود قصير:'
Write-Host 'هيظهر كود من 6 أرقام — اكتبه في كيلاني: الحضور والانصراف، أجهزة الحضور، «ربط بكود قصير» جنب الجهاز.'
$deviceToken = Invoke-Pairing
if (-not $deviceToken) {
    Say-Err 'الربط بالكود ما كملش. شغّل setup.bat تاني، هيطلع كود جديد.'
    exit 1
}
Write-EnvFile $deviceToken
$deviceToken = $null

$verify = Invoke-SyncMode '--verify-auth'
if ($verify.ExitCode -ne 0 -or $verify.Output -notmatch 'المصادقة ناجحة') {
    Say-Warn 'الرمز المستلم ما اتأكدش — هنعيد الربط مرة واحدة بكود جديد لوحدنا.'
    $deviceToken = Invoke-Pairing
    if (-not $deviceToken) {
        Say-Err 'إعادة الربط ما كملتش. شغّل setup.bat تاني.'
        exit 1
    }
    Write-EnvFile $deviceToken
    $deviceToken = $null
    $verify = Invoke-SyncMode '--verify-auth'
    if ($verify.ExitCode -ne 0 -or $verify.Output -notmatch 'المصادقة ناجحة') {
        Say-Err 'المصادقة لسه رافضة بعد إعادة الربط — دي مشكلة نظام، ابعت لقطة الشاشة دي بس.'
        Write-Host $verify.Output
        exit 1
    }
}
Say-Ok 'المصادقة مع كيلاني ناجحة والرمز شغال فعلًا.'

# ---------- 7) One full device test ----------
Say-Step 'بجرّب الاتصال بجهاز البصمة دلوقتي...'
$test = Invoke-SyncMode '--once'
Write-Host $test.Output
$testOk = $test.Output -match 'كيلاني: جديد'
if (-not $testOk -and $test.Output -match 'الجهاز رفض الدخول') {
    Say-Warn 'جهاز البصمة رفض كلمة السر المحفوظة — اكتبها مرة واحدة بس.'
    $devicePass = Read-Secret 'كلمة سر الجهاز (مش هتظهر وانت بتكتب)'
    $currentEnv = Read-EnvFile $EnvPath
    Write-EnvFile ([string]$currentEnv['DEVICE_TOKEN'])
    $test = Invoke-SyncMode '--once'
    Write-Host $test.Output
    $testOk = $test.Output -match 'كيلاني: جديد'
}
if (-not $testOk) {
    Say-Warn 'المصادقة مع كيلاني شغالة، بس تجربة جهاز البصمة ما كملتش — غالبًا عنوان الجهاز أو الشبكة أو كلمة السر.'
    Say-Warn 'هنشغّل المزامنة برضه عشان تحاول لوحدها، وبصم مرة وابعت لقطة لو ما وصلتش.'
}

# ---------- 8) Exactly one shortcut + one logon task, fixed folder ----------
$syncCommand = "Remove-Item Env:DEVICE_TOKEN,Env:KELANY_URL,Env:DEVICE_IP,Env:DEVICE_USER,Env:DEVICE_PASS,Env:POLL_SECONDS -ErrorAction SilentlyContinue; Set-Location '" + $InstallDir + "'; & '" + $nodePath + "' '" + (Join-Path $InstallDir 'sync.mjs') + "'"
function New-SyncShortcut([string]$Folder) {
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut((Join-Path $Folder $ShortcutName))
    $link.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $link.Arguments = '-NoProfile -WindowStyle Minimized -Command "' + $syncCommand + '"'
    $link.WorkingDirectory = $InstallDir
    $link.WindowStyle = 7
    $link.IconLocation = $nodePath + ',0'
    $link.Description = 'مزامنة بصمة كيلاني'
    $link.Save()
}
try {
    New-SyncShortcut ([Environment]::GetFolderPath('Desktop'))
    New-SyncShortcut ([Environment]::GetFolderPath('Startup'))
    Say-Ok 'اتعمل اختصار واحد «مزامنة بصمة كيلاني» على سطح المكتب ومع تشغيل الويندوز.'
} catch {
    Say-Warn 'ما قدرتش أعمل الاختصار — مهمة التشغيل التلقائي هتشغّل المزامنة.'
}

$taskOk = $false
try {
    $psPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $action = New-ScheduledTaskAction -Execute $psPath -Argument ('-NoProfile -WindowStyle Minimized -Command "' + $syncCommand + '"') -WorkingDirectory $InstallDir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $settings = New-ScheduledTaskSettingsSet -RestartCount 3 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -StartWhenAvailable -MultipleInstances IgnoreNew `
        -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
    $principal = New-ScheduledTaskPrincipal -UserId ($env:USERDOMAIN + '\' + $env:USERNAME) `
        -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $TaskName -Description 'مزامنة بصمات جهاز الحضور مع كيلاني - مكان تثبيت ثابت واحد' -Action $action -Trigger $trigger `
        -Settings $settings -Principal $principal -Force | Out-Null
    Start-ScheduledTask -TaskName $TaskName
    Start-Sleep -Seconds 4
    $state = (Get-ScheduledTask -TaskName $TaskName).State
    if ($state -eq 'Running') { $taskOk = $true }
} catch {
    Say-Warn 'ما قدرتش أسجل مهمة التشغيل التلقائي — هشغّل المزامنة دلوقتي مباشرة.'
}

if (-not $taskOk) {
    try {
        Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') `
            -ArgumentList ('-NoProfile -WindowStyle Minimized -Command "' + $syncCommand + '"') `
            -WorkingDirectory $InstallDir -WindowStyle Minimized
        Start-Sleep -Seconds 4
    } catch { }
}

# Final proof: exactly the fixed-folder copy is running, auth still ok.
$runningFixed = 0
try {
    $runningFixed = @(Get-CimInstance Win32_Process -ErrorAction Stop |
        Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match [regex]::Escape($InstallDir) -and $_.CommandLine -match 'sync\.mjs' }).Count
} catch { }
$finalVerify = Invoke-SyncMode '--verify-auth'
$authOk = ($finalVerify.ExitCode -eq 0 -and $finalVerify.Output -match 'المصادقة ناجحة')

Write-Host ''
if ($authOk -and $runningFixed -ge 1) {
    Say-Ok 'خلصنا. نسخة واحدة بس شغالة من مكان التثبيت الثابت، والمصادقة ناجحة.'
    Write-Host 'بصم على الجهاز دلوقتي، وبصمتك المفروض تظهر في كيلاني بعد أقل من دقيقة.'
    Write-Host 'سيب النافذة المصغرة شغالة، وهي هتفتح لوحدها مع تشغيل الويندوز.'
    exit 0
}
Say-Err 'لسه في حاجة ناقصة: المصادقة أو تشغيل النسخة الثابتة ما اتأكدش.'
Write-Host $finalVerify.Output
Write-Host 'ابعت لقطة الشاشة دي بس، من غير أي ملف إعدادات.'
exit 1
