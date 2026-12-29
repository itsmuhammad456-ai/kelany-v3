# Kelany Hikvision Sync - one-click setup (Windows PowerShell 5.1).
# Run it by double-clicking setup.bat in this folder. It:
#   1) checks Node.js is installed (18+)
#   2) asks for device IP / username / password / Kelany device token
#      (password and token are typed masked and never printed)
#   3) writes .env next to sync.mjs
#   4) tests once with: node sync.mjs --once
#   5) creates a Desktop icon + a Windows Startup shortcut (both
#      minimized) and registers the scheduled task "Kelany Hikvision
#      Sync" at logon (restart on failure), then starts it now.
#      Current user only - no admin rights needed.
# Safe to re-run: a usable existing .env is kept WITHOUT asking again
# (run setup.bat reconfigure to enter data again); shortcuts and the
# task are replaced in place. sync.mjs itself refuses a second copy.
# NOTE: keep this file saved as UTF-8 WITH BOM, otherwise Windows
# PowerShell 5.1 garbles the Arabic messages below.

param([switch]$Reconfigure)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
$OutputEncoding = [System.Text.Encoding]::UTF8

$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Here) { $Here = (Get-Location).Path }
Set-Location $Here
$EnvPath = Join-Path $Here '.env'
$KelanyUrl = 'https://kelany-v3.vercel.app'
$TaskName = 'مزامنة بصمة كيلاني'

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
Write-Host '=== ربط جهاز البصمة بكيلاني ===' -ForegroundColor Cyan
Write-Host 'هسألك عنوان الجهاز وكلمة سره بس، وبعدها هيظهر كود ربط قصير تكتبه في كيلاني.'
Write-Host 'كلمة السر مش هتظهر وانت بتكتبها، ومش هتتبعت لحد.'

# ---------- 1) Node.js ----------
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Say-Err 'Node.js مش متثبت على الكمبيوتر ده، والمزامنة محتاجاه.'
    Write-Host 'ثبّته من الموقع ده (اختار نسخة LTS):'
    Write-Host '  https://nodejs.org'
    Write-Host 'وبعد التثبيت شغّل setup.bat تاني.'
    exit 1
}
$nodePath = $nodeCmd.Source
$nodeVersion = [string](& node --version)
$nodeMajor = 0
if ($nodeVersion -match '^v(\d+)\.') { $nodeMajor = [int]$Matches[1] }
if ($nodeMajor -lt 18) {
    Say-Err ('نسخة Node.js اللي عندك قديمة: ' + $nodeVersion)
    Write-Host 'ثبّت نسخة أحدث (LTS) من:'
    Write-Host '  https://nodejs.org'
    Write-Host 'وبعد التثبيت شغّل setup.bat تاني.'
    exit 1
}
Say-Ok ('Node.js تمام: ' + $nodeVersion)

# ---------- 2) Existing .env? ----------
$oldEnv = Read-EnvFile $EnvPath
$hasUsableEnv = (Test-IPv4 ([string]$oldEnv['DEVICE_IP'])) -and
    ([string]$oldEnv['DEVICE_PASS']).Length -gt 0 -and
    ([string]$oldEnv['DEVICE_TOKEN']).Length -gt 0 -and
    ([string]$oldEnv['DEVICE_PASS']) -notmatch 'اكتب|الصق' -and
    ([string]$oldEnv['DEVICE_TOKEN']) -notmatch 'اكتب|الصق'

$keepExisting = $false
if ($hasUsableEnv -and -not $Reconfigure) {
    # Already configured (e.g. Muhammad re-running for the icon):
    # keep .env exactly as-is, ask nothing, just install shortcuts.
    $keepExisting = $true
    Say-Step ('لقيت إعدادات موجودة للجهاز: ' + [string]$oldEnv['DEVICE_IP'] + ' — هكمل بيها زي ما هي من غير ما أسألك تاني.')
    Write-Host 'لو عايز تغير البيانات شغّل: setup.bat reconfigure'
}

if (-not $keepExisting) {
    # ---------- 3) Prompts ----------
    Say-Step 'بيانات الجهاز:'
    $deviceIp = ''
    while (-not (Test-IPv4 $deviceIp)) {
        $deviceIp = (Read-Host 'عنوان IP جهاز البصمة (مثال 192.168.1.100)').Trim()
        if (-not (Test-IPv4 $deviceIp)) {
            Say-Warn 'العنوان ده مش مظبوط — المفروض 4 أرقام بينهم نقط، زي 192.168.1.100'
        }
    }

    $deviceUser = (Read-Host 'اسم مستخدم الجهاز (Enter = admin)').Trim()
    if (-not $deviceUser) { $deviceUser = 'admin' }

    $devicePass = Read-Secret 'كلمة سر الجهاز (مش هتظهر وانت بتكتب)'

    Say-Step 'ربط البرنامج بكيلاني بكود قصير:'
    Write-Host 'هيظهر كود من 6 أرقام — اكتبه في كيلاني: الحضور والانصراف، أجهزة الحضور، «ربط بكود قصير» جنب الجهاز.'
    Write-Host 'البرنامج هيستلم إعداداته لوحده، من غير نسخ أي رمز طويل.'
    $pairChoice = (Read-Host 'Enter = الربط بالكود القصير (الأسهل)، أو اكتب 2 = إدخال الرمز الطويل يدويًا').Trim()
    $deviceToken = ''
    if ($pairChoice -ne '2') {
        $tokenFile = Join-Path $Here '.pairing-token.tmp'
        if (Test-Path $tokenFile) { Remove-Item $tokenFile -Force }
        $ErrorActionPreference = 'Continue'
        & node sync.mjs --pair --token-file $tokenFile
        $pairExit = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        if ($pairExit -eq 0 -and (Test-Path $tokenFile)) {
            $deviceToken = ([System.IO.File]::ReadAllText($tokenFile, [System.Text.Encoding]::UTF8)).Trim()
            Remove-Item $tokenFile -Force
        }
        if ($deviceToken -notmatch '^kdev_[A-Za-z0-9_-]{43}$') {
            $deviceToken = ''
            Say-Warn 'الربط بالكود ما كملش — تقدر تجرب تاني، أو تدخل الرمز الطويل يدويًا دلوقتي.'
        }
    }
    if (-not $deviceToken) {
        Write-Host 'الطريقة اليدوية: من كيلاني، أجهزة الحضور، تجديد الرمز، وانسخ الرمز بزر «نسخ».'
        # A Kelany device token is exactly 48 chars (kdev_ + 43).
        # Pasting into a legacy console can silently truncate it, so
        # validate the exact length and offer the clipboard path.
        while ($true) {
            $clip = ''
            try { $clip = ([string](Get-Clipboard -Raw)).Trim() } catch { }
            if ($clip -match '^kdev_[A-Za-z0-9_-]{43}$') {
                $choice = (Read-Host 'لقيت رمز جهاز كامل في الحافظة (48 حرف) — Enter = استخدمه، أو اكتب 2 = ألصق يدوي').Trim()
                if ($choice -ne '2') { $deviceToken = $clip; break }
            }
            $deviceToken = (Read-Secret 'الصق رمز الجهاز هنا بـ Ctrl+V (مش هيظهر)').Trim()
            if ($deviceToken -match '^kdev_[A-Za-z0-9_-]{43}$') { break }
            Say-Warn ('الرمز اللي وصل ' + $deviceToken.Length + ' حرف والمفروض 48 حرف بالضبط ويبدأ بـ kdev_ — اللصق اتقص أو دي حاجة تانية. انسخ الرمز من كيلاني بزر «نسخ» وجرّب تاني.')
        }
    }

    # ---------- 4) Write .env ----------
    # Values are double-quoted: sync.mjs strips one leading/trailing
    # quote, so passwords with spaces or symbols survive exactly.
    $lines = @(
        '# مزامنة بصمة كيلاني - كتبه setup.bat. فيه أسرار: ما تبعتوش لحد وما ترفعوش على أي مكان.',
        "DEVICE_IP=$deviceIp",
        "DEVICE_USER=`"$deviceUser`"",
        "DEVICE_PASS=`"$devicePass`"",
        "KELANY_URL=$KelanyUrl",
        "DEVICE_TOKEN=`"$deviceToken`"",
        'POLL_SECONDS=30'
    )
    # Keep custom event-code settings from a previous .env, if any.
    if ([string]$oldEnv['GRANTED_MINORS']) { $lines += ('GRANTED_MINORS=' + [string]$oldEnv['GRANTED_MINORS']) }
    if ([string]$oldEnv['FAILED_MINORS'])  { $lines += ('FAILED_MINORS='  + [string]$oldEnv['FAILED_MINORS']) }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($EnvPath, (($lines -join "`n") + "`n"), $utf8NoBom)
    $devicePass = $null
    $deviceToken = $null
    Say-Ok 'اتحفظت الإعدادات في ملف .env (ما تبعتوش لحد).'
}

# ---------- 5) Stop a running copy, then test once ----------
foreach ($oldName in 'Kelany Hikvision Sync') {
    $oldTask = Get-ScheduledTask -TaskName $oldName -ErrorAction SilentlyContinue
    if ($oldTask) {
        try { Stop-ScheduledTask -TaskName $oldName } catch { }
        try { Unregister-ScheduledTask -TaskName $oldName -Confirm:$false } catch { }
    }
}
$existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existingTask -and $existingTask.State -eq 'Running') {
    try {
        Stop-ScheduledTask -TaskName $TaskName
        Say-Warn 'وقفت النسخة اللي كانت شغالة، عشان تبدأ بالإعدادات دي.'
        Start-Sleep -Seconds 2
    } catch { }
}
# A stray environment variable would override .env inside sync.mjs.
foreach ($name in 'DEVICE_IP', 'DEVICE_USER', 'DEVICE_PASS', 'DEVICE_TOKEN', 'KELANY_URL', 'POLL_SECONDS') {
    if (Test-Path "Env:$name") { Remove-Item "Env:$name" }
}

Say-Step 'بجرّب الاتصال دلوقتي... (ممكن تاخد لحد دقيقتين، استنى)'
$ErrorActionPreference = 'Continue'
# Via cmd so stderr arrives as plain text lines, not PowerShell error records.
$testOutput = [string](& cmd /c 'node sync.mjs --once 2>&1' | Out-String)

$ErrorActionPreference = 'Stop'
Write-Host $testOutput.Trim()

# sync.mjs --once logs its result and exits 0 either way, so the
# verdict comes from its output text (counts only, no secrets).
$testOk = $testOutput -match 'كيلاني: جديد'
$punchCount = -1
if ($testOutput -match 'جهاز:\s*(\d+)\s*بصمة') { $punchCount = [int]$Matches[1] }
$unmappedCount = 0
if ($testOutput -match 'غير مرتبط\s*(\d+)') { $unmappedCount = [int]$Matches[1] }

if ($testOk) {
    if ($punchCount -gt 0) {
        Say-Ok 'تمام! الاتصال بالجهاز وكيلاني شغال، والبصمات وصلت.'
        if ($unmappedCount -gt 0) {
            Say-Warn 'في بصمات لسه مش مربوطة بموظفين — اربطهم من كيلاني: أجهزة الحضور، بصمات غير مرتبطة.'
        }
    } else {
        Say-Ok 'تمام! وصلت للجهاز بنجاح.'
        Say-Warn 'بس مفيش بصمات في آخر 24 ساعة، فالرمز لسه ما اتجربش فعليًا.'
        Write-Host 'بصم مرة على الجهاز دلوقتي، واستنى أقل من دقيقة، وشوف بصمتك في كيلاني (حضور اليوم، جنبها جهاز البصمة).'
    }
} else {
    Say-Err 'التجربة ما نجحتش. السبب غالبًا واحد من دول:'
    if ($testOutput -match 'كيلاني رفض رمز الجهاز|رمز الجهاز \(401\)') {
        Write-Host 'الرمز اللي مع البرنامج مش شغال — دي مشكلة ربط من ناحية النظام، مش خطواتك.'
        Write-Host 'شغّل setup.bat reconfigure مرة واحدة وادخل كود الربط القصير الجديد في كيلاني، والبرنامج هيتأكد بنفسه إن الربط شغال قبل ما يخلص.'
    } elseif ($testOutput -match 'الجهاز رفض الدخول|الجهاز رد بخطأ') {
        Write-Host 'اسم مستخدم الجهاز أو كلمة سره غلط.'
        Write-Host 'اتأكد منهم (نفس اللي بتدخل بيهم على الجهاز)، وشغّل setup.bat reconfigure وادخل البيانات من جديد.'
    } elseif ($testOutput -match 'fetch failed|timed out|TimeoutError|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|فشل الاتصال|انتهت مهلة الاتصال|الاتصال اترفض|مش قادر أوصل|الشبكة قطعت') {
        Write-Host 'مش قادر أوصل للجهاز أو لكيلاني.'
        Write-Host 'اتأكد إن الجهاز شغال، وإن عنوان IP صح، وإن الكمبيوتر والجهاز على نفس الشبكة، وإن النت شغال.'
        Write-Host 'وبعدين شغّل setup.bat تاني.'
    } else {
        Write-Host 'بص على سطر الخطأ اللي فوق، وصلح السبب، وشغّل setup.bat تاني.'
    }
}

# ---------- 6) Desktop icon + Startup shortcut (minimized) ----------
# Both shortcuts run the same minimized command; sync.mjs refuses a
# second copy, so icon + Startup + task can never double-run.
$ShortcutName = 'مزامنة بصمة كيلاني.lnk'
# Clear stray user-environment overrides first: an old DEVICE_TOKEN
# in the Windows user environment must never override the paired
# .env (live 2026-12-29: pairing success, then sync 401 forever).
$syncCommand = "Remove-Item Env:DEVICE_TOKEN,Env:KELANY_URL,Env:DEVICE_IP,Env:DEVICE_USER,Env:DEVICE_PASS,Env:POLL_SECONDS -ErrorAction SilentlyContinue; & '" + $nodePath + "' 'sync.mjs'"
function New-SyncShortcut([string]$Folder) {
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut((Join-Path $Folder $ShortcutName))
    $link.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $link.Arguments = '-NoProfile -WindowStyle Minimized -Command "' + $syncCommand + '"'
    $link.WorkingDirectory = $Here
    $link.WindowStyle = 7
    $link.IconLocation = $nodePath + ',0'
    $link.Description = 'مزامنة بصمة كيلاني'
    $link.Save()
}
try {
    New-SyncShortcut ([Environment]::GetFolderPath('Desktop'))
    Say-Ok 'اتعملت أيقونة «مزامنة بصمة كيلاني» على سطح المكتب.'
} catch {
    Say-Warn 'ما قدرتش أعمل أيقونة سطح المكتب — المزامنة نفسها شغالة، وتقدر تشغلها من المجلد ده.'
}
try {
    New-SyncShortcut ([Environment]::GetFolderPath('Startup'))
    Say-Ok 'وهتفتح لوحدها مصغرة مع تشغيل الويندوز.'
} catch {
    Say-Warn 'ما قدرتش أعمل اختصار بدء التشغيل — مهمة التشغيل التلقائي هتشغل المزامنة مع تسجيل الدخول.'
}

# ---------- 7) Scheduled task: run at logon, start now ----------
Say-Step 'بظبط التشغيل التلقائي مع تسجيل دخول الويندوز...'
$taskOk = $false
try {
    $psPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $action = New-ScheduledTaskAction -Execute $psPath -Argument ('-NoProfile -WindowStyle Minimized -Command "' + $syncCommand + '"') -WorkingDirectory $Here
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $settings = New-ScheduledTaskSettingsSet -RestartCount 999 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -StartWhenAvailable -MultipleInstances IgnoreNew `
        -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
    $principal = New-ScheduledTaskPrincipal -UserId ($env:USERDOMAIN + '\' + $env:USERNAME) `
        -LogonType Interactive -RunLevel Limited
    Register-ScheduledTask -TaskName $TaskName -Description 'مزامنة بصمات جهاز الحضور مع كيلاني عند تسجيل دخول الويندوز' -Action $action -Trigger $trigger `
        -Settings $settings -Principal $principal -Force | Out-Null
    if (-not $testOk -and $testOutput -match 'كيلاني رفض رمز الجهاز|رمز الجهاز \(401\)') {
        # A rejected token will still be rejected in 30 seconds:
        # do not start a task that loops on it. It stays registered
        # for logon, and re-running setup after re-pairing starts it.
        Say-Warn 'مش هشغّل المزامنة دلوقتي عشان ما تفضلش تحاول برمز مرفوض — بعد إعادة الربط بالكود القصير شغّل setup.bat تاني وهي تبدأ لوحدها.'
        throw 'token-rejected'
    }
    Start-ScheduledTask -TaskName $TaskName
    Start-Sleep -Seconds 3
    $state = (Get-ScheduledTask -TaskName $TaskName).State
    if ($state -eq 'Running') {
        $taskOk = $true
        Say-Ok 'المزامنة شغالة دلوقتي، وهتشتغل لوحدها كل مرة تسجل دخول الويندوز.'
        Write-Host 'النافذة هتبقى مصغرة في شريط المهام — سيبها شغالة، ولو قفلتها افتحها من أيقونة «مزامنة بصمة كيلاني» على سطح المكتب.'
        Write-Host 'لو كنت مشغّل sync.mjs يدوي في نافذة تانية من قبل، اقفل النافذة القديمة.'
        if (-not $testOk) {
            Say-Warn 'هي هتفضل تحاول كل 30 ثانية — بعد ما تصلح السبب اللي فوق، شغّل setup.bat تاني عشان تطبق الإعدادات الجديدة فورًا.'
        }
    } else {
        Say-Warn ('المهمة اتسجلت بس حالتها دلوقتي: ' + $state)
        Write-Host 'شغّل setup.bat تاني، ولو فضلت كده شغّل المزامنة يدوي من المجلد ده: node sync.mjs'
    }
} catch {
    if ($_.Exception.Message -eq 'token-rejected') {
        # Registered for logon, intentionally not started (above).
    } else {
    Say-Warn 'ما قدرتش أسجل مهمة التشغيل التلقائي على المستخدم ده.'
    Write-Host 'السبب غالبًا صلاحيات المستخدم على الجهاز ده.'
    Write-Host 'المزامنة نفسها تقدر تشغلها يدوي من المجلد ده وتسيب النافذة مفتوحة:'
    Write-Host '  node sync.mjs'
    Write-Host 'أو جرّب تشغّل setup.bat كمسؤول (كليك يمين، Run as administrator).'
    }
}

Write-Host ''
if ($testOk -and $taskOk) {
    Say-Ok 'خلصنا. بصم على الجهاز وشوف بصمتك في كيلاني بعد أقل من دقيقة.'
    exit 0
}
Say-Warn 'لسه في حاجة ناقصة فوق — صلحها وشغّل setup.bat تاني، هو آمن يتشغل أي عدد مرات.'
exit 1
