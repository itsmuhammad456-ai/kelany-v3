# Kelany fingerprint sync — Arabic RTL setup + tray icon.
# Windows PowerShell 5.1 / WinForms. No console window in normal use:
# setup is a real Arabic window (cmd mangles Arabic), and after pairing
# the 30-second sync lives behind a tray icon by the clock.
# NOTE: keep this file UTF-8 WITH BOM + CRLF for PowerShell 5.1 Arabic.

param(
    [switch]$Setup,
    [switch]$Tray,
    [switch]$ShowStatus,
    [switch]$Reconfigure,
    [string]$SyncHome = ''
)

$ErrorActionPreference = 'Stop'
$script:AppVersion = '2026-12-29.9'
$KelanyUrl = 'https://kelany-v3.vercel.app'
$InstallBase = $env:LOCALAPPDATA
if (-not $InstallBase) { $InstallBase = $env:USERPROFILE }
if (-not $InstallBase) { $InstallBase = $env:TEMP }
$InstallDir = if ($SyncHome) { $SyncHome } else { Join-Path $InstallBase 'KelanyFingerprintSync' }
$EnvPath = Join-Path $InstallDir '.env'
$StatusPath = Join-Path $InstallDir 'status.json'
$ShowFlagPath = Join-Path $InstallDir 'show-status.flag'
$TaskName = 'مزامنة بصمة كيلاني'
$ShortcutName = 'مزامنة بصمة كيلاني.lnk'
$StrayNames = @('DEVICE_IP', 'DEVICE_USER', 'DEVICE_PASS', 'DEVICE_TOKEN', 'KELANY_URL', 'POLL_SECONDS', 'KELANY_SYNC_HOME', 'NODE_OPTIONS', 'NODE_PATH')
$SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $SourceDir) { $SourceDir = (Get-Location).Path }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
    [System.Windows.Forms.MessageBox]::Show('سياسة الويندوز على الجهاز ده مانعة تشغيل برنامج مزامنة بصمة كيلاني بالكامل. اسمح له في سياسة الويندوز أو مضاد الفيروسات وبعدين شغّل setup.bat مرة واحدة.', 'مزامنة بصمة كيلاني') | Out-Null
    exit 1
}

$script:NodePath = ''
$script:DeviceIp = ''
$script:DeviceUser = 'admin'
$script:DevicePass = ''
$script:Candidate = $null
$script:PairProcess = $null
$script:PairOutputPath = ''
$script:PairErrorPath = ''
$script:PairTokenPath = ''
$script:PairAttempt = 0
$script:PairLinesSeen = 0
$script:PairCodeSeen = ''
$script:PairSucceeded = $false
$script:CodeExpiresAt = $null
$script:SyncProcess = $null
$script:NotifyIcon = $null
$script:SetupForm = $null
$script:StatusForm = $null
$script:Mutex = $null
$script:SetupStartTimer = $null
$script:SetupCloseTimer = $null
$script:PairStartedAt = $null
$script:SyncRestartCount = 0
$script:SyncRestartAfter = $null
$script:LastTrayState = ''
$script:LastGoodStatus = $null
$script:OwnsMutex = $false
$script:StatusState = $null
$script:StatusLastSync = $null
$script:StatusLastPunch = $null
$script:StatusError = $null
$script:SetupStepLabel = $null
$script:SetupProgress = $null
$script:SetupCodeLabel = $null
$script:SetupCountdownLabel = $null
$script:SetupHintLabel = $null
$script:SetupErrorLabel = $null
$script:SetupRetryButton = $null
$script:DevicePanel = $null
$script:DeviceIpBox = $null
$script:DevicePassBox = $null
$script:PairTimer = $null
$script:AfterDeviceData = ''
$script:Candidates = @()
$script:CandidateIndex = 0
$script:DeviceTestAttempts = 0
$script:DeviceAutoRetryTimer = $null
$script:DeviceAutoRetryCount = 0
$script:PairAutoRetries = 0
$script:AutoRepairAt = $null
$script:LastWatchdogRestartAt = $null
$script:NodeVersionSeen = ''
$script:SyncWanted = $true
$script:SetupSucceeded = $false
$script:EnvBackupPath = ''
$script:IconCache = @{}
$script:ContinueButton = $null
$script:LastShowFlagTime = $null
$script:LastTip = ''
$script:ExistingHealthy = $false
$script:ReceptionRepairSummary = ''
$script:RescueStarted = $false

function New-ArabicFont([float]$Size, [bool]$Bold = $false) {
    $style = [System.Drawing.FontStyle]::Regular
    if ($Bold) { $style = [System.Drawing.FontStyle]::Bold }
    return New-Object System.Drawing.Font('Segoe UI', $Size, $style)
}

function Set-Rtl($Control) {
    try { $Control.RightToLeft = [System.Windows.Forms.RightToLeft]::Yes } catch { }
    try { $Control.RightToLeftLayout = $true } catch { }
}

# A UI label must never kill pairing/sync: on 2026-12-29 the setup form
# set SetupCountdownLabel.Text before creating that label, and the null
# object threw "The property 'Text' cannot be found on this object".
# Every later script-level control write goes through this guard instead.
function Set-ControlText($Control, [string]$Text) {
    if (-not $Control) { return }
    try {
        if ($Control.PSObject.Properties['IsDisposed'] -and $Control.IsDisposed) { return }
        if (-not $Control.PSObject.Properties['Text']) { return }
        $Control.Text = $Text
    } catch { }
}

function Get-ControlText($Control) {
    if (-not $Control) { return '' }
    try { return [string]$Control.Text } catch { return '' }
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
    foreach ($pair in @(@('DEVICE_PASS_B64','DEVICE_PASS'), @('DEVICE_USER_B64','DEVICE_USER'))) {
        if ($map[$pair[0]]) {
            try { $map[$pair[1]] = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$map[$pair[0]])) } catch { }
        }
    }
    return $map
}

function Test-IPv4([string]$Value) {
    if ($Value -notmatch '^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$') { return $false }
    foreach ($part in $Value.Split('.')) { if ([int]$part -gt 255) { return $false } }
    return $true
}

function Find-CandidateEnvs {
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
            $dirs = Get-ChildItem -Path $root -Directory -Recurse -Depth 4 -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -match '^(kelany-fingerprint-sync.*|hikvision-sync|KelanyFingerprintSync)$' }
            foreach ($dir in $dirs) {
                [void]$paths.Add((Join-Path $dir.FullName '.env'))
                [void]$paths.Add((Join-Path $dir.FullName 'hikvision-sync\.env'))
            }
        } catch { }
    }
    $found = @()
    foreach ($path in ($paths | Select-Object -Unique)) {
        if (-not (Test-Path $path)) { continue }
        try {
            $map = Read-EnvFile $path
            $ip = [string]$map['DEVICE_IP']
            $pass = [string]$map['DEVICE_PASS']
            if (-not (Test-IPv4 $ip)) { continue }
            if ($pass.Length -eq 0 -or $pass -match 'اكتب|الصق') { continue }
            $map['_path'] = $path
            $map['_time'] = (Get-Item $path).LastWriteTime
            $found += $map
        } catch { }
    }
    $seen = @{}
    $ordered = @()
    foreach ($map in ($found | Sort-Object @{ Expression = { if ($_['_path'] -eq $EnvPath) { 0 } else { 1 } } }, @{ Expression = { $_['_time'] }; Descending = $true })) {
        $key = [string]$map['DEVICE_IP'] + '|' + [string]$map['DEVICE_USER'] + '|' + [string]$map['DEVICE_PASS']
        if ($seen.ContainsKey($key)) { continue }
        $seen[$key] = $true
        $ordered += $map
    }
    return $ordered
}

function Find-CandidateEnv {
    $all = @(Find-CandidateEnvs)
    if ($all.Count -gt 0) { return $all[0] }
    return $null
}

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

function Test-OldSyncProcess($Proc, $AncestorIds) {
    if (-not $Proc) { return $false }
    $pidValue = 0
    try { $pidValue = [int]$Proc.ProcessId } catch { return $false }
    if ($pidValue -le 0 -or $pidValue -eq $PID -or $AncestorIds.ContainsKey($pidValue)) { return $false }
    $name = [string]$Proc.Name
    if ($name -notmatch '^(node|powershell|pwsh|cmd)\.exe$') { return $false }
    $cmd = ([string]$Proc.CommandLine).Replace('/', '\')
    if (-not $cmd) { return $false }
    # Live 2026-12-29.5 bug: the old pattern only matched tray.ps1
    # inside the fixed folder, so a hidden tray launched from an
    # extracted kelany-fingerprint-sync folder kept the mutex while
    # no icon was visible. Match our tray in ANY folder (its name +
    # mode flags are ours), but never a stranger's setup.ps1.
    if ($cmd -match '(?i)tray\.ps1' -and $cmd -match '(?i)(-Tray|-ShowStatus|-Setup|-Reconfigure|kelany|hikvision|fingerprint|بصمة)') { return $true }
    if ($cmd -match '(?i)sync\.mjs' -and $cmd -match '(?i)(kelany|hikvision|fingerprint|بصمة)') { return $true }
    if ($cmd -match '(?i)(setup\.ps1|setup\.bat)' -and $cmd -match '(?i)(kelany|hikvision|fingerprint|بصمة)') { return $true }
    return $false
}

function Get-OldSyncProcesses {
    $ancestorIds = Get-AncestorIds
    $found = @()
    try {
        $found = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { Test-OldSyncProcess $_ $ancestorIds })
    } catch {
        # CIM/WMI can be broken or blocked: fall back to the pid in
        # our own lock files so an orphan sync still gets ended.
        $found = @()
    }
    $lockDirs = @($InstallDir, $SourceDir)
    foreach ($dir in $lockDirs) {
        if (-not $dir) { continue }
        $lockPath = Join-Path $dir 'sync.lock'
        if (-not (Test-Path $lockPath)) { continue }
        try {
            $lockText = [System.IO.File]::ReadAllText($lockPath)
            $lockPid = 0
            if ($lockText -match '(\d+)') { $lockPid = [int]$Matches[1] }
            if ($lockPid -gt 0 -and $lockPid -ne $PID -and -not $ancestorIds.ContainsKey($lockPid)) {
                $p = Get-Process -Id $lockPid -ErrorAction SilentlyContinue
                if ($p -and $p.ProcessName -match '^(node|powershell|pwsh|cmd)$') {
                    if (-not ($found | Where-Object { [int]$_.ProcessId -eq $lockPid })) {
                        $found += [PSCustomObject]@{ ProcessId = $lockPid; Name = ($p.ProcessName + '.exe'); CommandLine = 'sync.lock' }
                    }
                }
            }
        } catch { }
    }
    return $found
}

function Stop-ProcessTree([int]$ProcessId) {
    $taskkill = Join-Path $env:SystemRoot 'System32\taskkill.exe'
    try {
        if (Test-Path $taskkill) {
            & $taskkill /PID $ProcessId /T /F 2>$null | Out-Null
        }
    } catch { }
    try { Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue } catch { }
    for ($i = 0; $i -lt 20; $i++) {
        if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) { return $true }
        Start-Sleep -Milliseconds 250
        try { Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue } catch { }
    }
    return (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue))
}

function Remove-OldTasksAndShortcuts {
    $pattern = '(?i)(kelany|hikvision|fingerprint|بصمة).*(tray\.ps1|sync\.mjs|setup\.(ps1|bat))|(tray\.ps1|sync\.mjs).*(kelany|hikvision|fingerprint|بصمة)'
    try {
        foreach ($task in (Get-ScheduledTask -ErrorAction SilentlyContinue)) {
            $isOurs = $task.TaskName -in @($TaskName, 'Kelany Hikvision Sync')
            if (-not $isOurs) {
                foreach ($action in @($task.Actions)) {
                    $text = [string]$action.Execute + ' ' + [string]$action.Arguments + ' ' + [string]$action.WorkingDirectory
                    if ($text -match $pattern) { $isOurs = $true; break }
                }
            }
            if ($isOurs) {
                # Disable FIRST: a restart-on-failure task respawned
                # the tray between kill and unregister in .5.
                try { Disable-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -ErrorAction SilentlyContinue | Out-Null } catch { }
                try { Stop-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -ErrorAction SilentlyContinue } catch { }
                try { Unregister-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -Confirm:$false -ErrorAction SilentlyContinue } catch { }
            }
        }
    } catch { }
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
                        if ($text -match $pattern) { $isOurs = $true }
                    } catch { }
                }
                if ($isOurs) { try { Remove-Item $lnk.FullName -Force -ErrorAction SilentlyContinue } catch { } }
            }
        }
    } catch { }
}

function Stop-OldCopies {
    # Tasks/shortcuts first so nothing respawns, then kill every old
    # tray/sync/setup process tree and VERIFY death by rescanning.
    # The manager is never asked to close an icon: a hidden tray in
    # the overflow area is ended here like any other orphan.
    Remove-OldTasksAndShortcuts
    for ($round = 0; $round -lt 8; $round++) {
        $processes = @(Get-OldSyncProcesses)
        if ($processes.Count -eq 0) { break }
        foreach ($proc in $processes) {
            [void](Stop-ProcessTree ([int]$proc.ProcessId))
        }
        Start-Sleep -Milliseconds 400
    }
    foreach ($name in $StrayNames) {
        try { [Environment]::SetEnvironmentVariable($name, $null, 'User') } catch { }
        if (Test-Path ('Env:' + $name)) { Remove-Item ('Env:' + $name) -ErrorAction SilentlyContinue }
    }
    try { [Environment]::SetEnvironmentVariable('KELANY_SYNC_HOME', $InstallDir, 'Process') } catch { }
    # Log/temp hygiene: a reception PC must not fill with sync logs.
    try {
        Get-ChildItem -Path $InstallDir -File -ErrorAction SilentlyContinue |
            Where-Object { ($_.Name -match '^(sync-|node-|pairing-).*\.log$' -or $_.Name -match '\.old-\d+$') -and $_.LastWriteTime -lt (Get-Date).AddDays(-7) } |
            ForEach-Object { try { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue } catch { } }
    } catch { }
    return @(Get-OldSyncProcesses).Count
}

function Test-WritableDir([string]$Dir) {
    try {
        New-Item -ItemType Directory -Path $Dir -Force -ErrorAction Stop | Out-Null
        $probe = Join-Path $Dir ('.write-probe-' + $PID)
        [System.IO.File]::WriteAllText($probe, 'ok')
        Remove-Item $probe -Force -ErrorAction SilentlyContinue
        return $true
    } catch { return $false }
}

function Ensure-InstallDirWritable {
    if (Test-WritableDir $InstallDir) { return $true }
    foreach ($base in @($env:USERPROFILE, $env:TEMP, [Environment]::GetFolderPath('MyDocuments'))) {
        if (-not $base) { continue }
        $candidate = Join-Path $base 'KelanyFingerprintSync'
        if (Test-WritableDir $candidate) {
            $script:InstallDir = $candidate
            $script:EnvPath = Join-Path $candidate '.env'
            $script:StatusPath = Join-Path $candidate 'status.json'
            $script:ShowFlagPath = Join-Path $candidate 'show-status.flag'
            try { [Environment]::SetEnvironmentVariable('KELANY_SYNC_HOME', $candidate, 'Process') } catch { }
            return $true
        }
    }
    return $false
}

function Find-NodePath {
    $candidates = New-Object System.Collections.ArrayList
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { [void]$candidates.Add($cmd.Source) }
    foreach ($base in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, (Join-Path $env:LOCALAPPDATA 'Programs'), $env:USERPROFILE)) {
        if (-not $base) { continue }
        foreach ($rel in @('nodejs\node.exe', 'node\node.exe', '.volta\bin\node.exe', 'AppData\Roaming\nvm\node.exe')) {
            [void]$candidates.Add((Join-Path $base $rel))
        }
    }
    foreach ($path in ($candidates | Select-Object -Unique)) {
        if (-not $path) { continue }
        $exe = $path
        if ($exe -notmatch '(?i)node\.exe$') {
            $sibling = Join-Path (Split-Path -Parent $exe) 'node.exe'
            if (Test-Path $sibling) { $exe = $sibling } else { continue }
        }
        if (-not (Test-Path $exe)) { continue }
        try {
            $outFile = Join-Path $env:TEMP ('kelany-node-version-' + $PID + '.txt')
            $proc = Start-Process -FilePath $exe -ArgumentList '--version' -WindowStyle Hidden -PassThru -RedirectStandardOutput $outFile
            if (-not $proc.WaitForExit(3000)) {
                try { Stop-Process -Id $proc.Id -Force } catch { }
                continue
            }
            $nodeVersionText = ''
            if (Test-Path $outFile) { $nodeVersionText = ([System.IO.File]::ReadAllText($outFile)).Trim() }
            $script:NodeVersionSeen = $nodeVersionText
            if ($nodeVersionText -match '^v(\d+)\.' -and [int]$Matches[1] -ge 18) { return $exe }
        } catch { }
    }
    return ''
}

function Install-FixedCopy {
    $installedTray = Join-Path $InstallDir 'tray.ps1'
    if ((Test-Path $installedTray) -and ($SourceDir -ne $InstallDir)) {
        try {
            $installedText = [System.IO.File]::ReadAllText($installedTray, [System.Text.Encoding]::UTF8)
            if ($installedText -match "AppVersion = '([0-9.]+)'") {
                $installedVersion = $Matches[1]
                if ([string]::Compare($installedVersion, $script:AppVersion) -gt 0) {
                    throw ('في نسخة أحدث مثبتة أصلًا (' + $installedVersion + ')، فمش هنرجع لنسخة أقدم. شغّل اختصار مزامنة بصمة كيلاني من سطح المكتب.')
                }
            }
        } catch {
            if ($_.Exception.Message -match 'نسخة أحدث') { throw }
        }
    }
    if (-not (Ensure-InstallDirWritable)) {
        throw 'مش قادرين نكتب في مجلد التثبيت. اتأكد إن في مساحة على القرص وإن مضاد الفيروسات مش مانع البرنامج.'
    }
    foreach ($file in @('sync.mjs', 'sdk-bridge.ps1', 'setup.ps1', 'setup.bat', 'tray.ps1', 'README.md', '.env.example')) {
        $from = Join-Path $SourceDir $file
        $to = Join-Path $InstallDir $file
        if (-not (Test-Path $from)) {
            if ($file -in @('sync.mjs', 'sdk-bridge.ps1', 'tray.ps1')) {
                throw 'ملفات البرنامج ناقصة، غالبًا مضاد الفيروسات حجز ملفًا أو الفك ما كملش. نزّل الحزمة من جديد وفكها كاملة.'
            }
            continue
        }
        try { Unblock-File -Path $from -ErrorAction SilentlyContinue } catch { }
        if ($from -eq $to) { continue }
        $done = $false
        for ($attempt = 1; $attempt -le 5 -and -not $done; $attempt++) {
            try {
                $tmp = $to + '.tmp-' + $PID
                Copy-Item $from $tmp -Force -ErrorAction Stop
                try {
                    Move-Item $tmp $to -Force -ErrorAction Stop
                } catch {
                    # Destination locked by an old copy/AV: rename it
                    # aside (running code keeps its handle) and move.
                    $aside = $to + '.old-' + (Get-Date -Format 'yyyyMMddHHmmss')
                    try { Move-Item $to $aside -Force -ErrorAction Stop } catch { }
                    Move-Item $tmp $to -Force -ErrorAction Stop
                }
                $srcHash = (Get-FileHash $from -Algorithm SHA256).Hash
                $dstHash = (Get-FileHash $to -Algorithm SHA256).Hash
                if ($srcHash -ne $dstHash) { throw 'hash mismatch' }
                try { Unblock-File -Path $to -ErrorAction SilentlyContinue } catch { }
                $done = $true
            } catch {
                if ($attempt -eq 5) {
                    throw 'مش قادرين نثبت ملفات البرنامج، غالبًا ملف مقفول أو مضاد الفيروسات مانع. اقفل أي برنامج حماية لحظة أو دوس إعادة المحاولة.'
                }
                Start-Sleep -Milliseconds (400 * $attempt)
                [void](Stop-OldCopies)
            }
        }
    }
}

function Backup-EnvFile {
    try {
        if (Test-Path $EnvPath) {
            $script:EnvBackupPath = $EnvPath + '.bak'
            Copy-Item $EnvPath $script:EnvBackupPath -Force -ErrorAction SilentlyContinue
        }
    } catch { }
}

function Restore-EnvBackup {
    try {
        if ($script:EnvBackupPath -and (Test-Path $script:EnvBackupPath) -and -not $script:SetupSucceeded) {
            Copy-Item $script:EnvBackupPath $EnvPath -Force -ErrorAction SilentlyContinue
        }
    } catch { }
}

function Protect-SecretFile([string]$Path) {
    try {
        $icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
        $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        if ((Test-Path $icacls) -and (Test-Path $Path)) {
            & $icacls $Path /inheritance:r /grant:r ($me + ':(R,W)') 2>$null | Out-Null
        }
    } catch { }
}

function Write-EnvFile([string]$Token) {
    $userB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes([string]$script:DeviceUser))
    $passB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes([string]$script:DevicePass))
    $lines = @(
        '# مزامنة بصمة كيلاني - فيه أسرار: ما تبعتوش لحد.',
        ('DEVICE_IP=' + $script:DeviceIp),
        ('DEVICE_USER_B64=' + $userB64),
        ('DEVICE_PASS_B64=' + $passB64),
        ('KELANY_URL=' + $KelanyUrl),
        ('DEVICE_TOKEN=' + $Token),
        'POLL_SECONDS=30'
    )
    if ($script:Candidate -and [string]$script:Candidate['GRANTED_MINORS']) { $lines += ('GRANTED_MINORS=' + [string]$script:Candidate['GRANTED_MINORS']) }
    if ($script:Candidate -and [string]$script:Candidate['FAILED_MINORS']) { $lines += ('FAILED_MINORS=' + [string]$script:Candidate['FAILED_MINORS']) }
    if ($script:Candidate -and [string]$script:Candidate['DEVICE_SERIAL']) { $lines += ('DEVICE_SERIAL=' + [string]$script:Candidate['DEVICE_SERIAL']) }
    $existingEnv = Read-EnvFile $EnvPath
    foreach ($key in @('DEVICE_TRANSPORT', 'DEVICE_SCHEME', 'DEVICE_PORT', 'DEVICE_SDK_PORT', 'DEVICE_SDK_DLL')) {
        $value = [string]$existingEnv[$key]
        if (-not $value -and $script:Candidate) { $value = [string]$script:Candidate[$key] }
        if ($value) { $lines += ($key + '=' + $value) }
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $text = (($lines -join "`n") + "`n")
    for ($attempt = 1; $attempt -le 5; $attempt++) {
        try {
            $tmp = $EnvPath + '.tmp-' + $PID
            [System.IO.File]::WriteAllText($tmp, $text, $utf8NoBom)
            try { Move-Item $tmp $EnvPath -Force -ErrorAction Stop }
            catch { [System.IO.File]::WriteAllText($EnvPath, $text, $utf8NoBom) }
            Protect-SecretFile $EnvPath
            return
        } catch {
            if ($attempt -eq 5) { throw 'مش قادرين نحفظ إعدادات المزامنة. اتأكد من مساحة القرص ومضاد الفيروسات ودوس إعادة المحاولة.' }
            Start-Sleep -Milliseconds (400 * $attempt)
        }
    }
}

function Invoke-NodeMode([string]$Mode, [int]$TimeoutSeconds = 45, [string]$SyncFile = '') {
    $outPath = Join-Path $InstallDir ('node-' + $Mode.Trim('-') + '-' + $PID + '.log')
    $errPath = Join-Path $InstallDir ('node-' + $Mode.Trim('-') + '-' + $PID + '.err.log')
    $proc = Start-Process -FilePath $script:NodePath `
        -ArgumentList @(('"' + (Join-Path $InstallDir 'sync.mjs') + '"'), $Mode) `
        -WorkingDirectory $InstallDir -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $outPath -RedirectStandardError $errPath
    if (-not $proc.WaitForExit($TimeoutSeconds * 1000)) {
        try { Stop-Process -Id $proc.Id -Force; $proc.WaitForExit(5000) | Out-Null } catch { }
        return @{ Output = 'انتهت مهلة التجربة — الجهاز أو كيلاني ما ردش.'; ExitCode = 124 }
    }
    # .NET: with redirected output, ExitCode can stay $null until the
    # no-arg WaitForExit() flushes the async handlers — on 2026-12-29
    # that made a successful pairing read as a failure with no detail.
    try { $proc.WaitForExit() } catch { }
    $output = ''
    foreach ($logPath in @($outPath, $errPath)) {
        if (Test-Path $logPath) {
            try {
                $stream = New-Object System.IO.FileStream($logPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
                try { $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8); $output += $reader.ReadToEnd(); $reader.Dispose() }
                finally { $stream.Dispose() }
            } catch { }
        }
    }
    return @{ Output = $output.Trim(); ExitCode = $proc.ExitCode }
}

function New-TrayIcon([string]$State = 'ok') {
    if ($script:IconCache.ContainsKey($State)) { return $script:IconCache[$State] }
    $bitmap = New-Object System.Drawing.Bitmap(32, 32)
    $g = [System.Drawing.Graphics]::FromImage($bitmap)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([System.Drawing.Color]::Transparent)
    $color = if ($State -eq 'error') { [System.Drawing.Color]::FromArgb(190, 40, 40) } elseif ($State -eq 'stopped') { [System.Drawing.Color]::FromArgb(120, 120, 120) } else { [System.Drawing.Color]::FromArgb(13, 122, 75) }
    $brush = New-Object System.Drawing.SolidBrush($color)
    $g.FillEllipse($brush, 1, 1, 30, 30)
    $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, 2)
    $g.DrawArc($pen, 9, 6, 14, 20, 180, 180)
    $g.DrawArc($pen, 12, 10, 8, 14, 180, 180)
    $g.DrawLine($pen, 16, 15, 16, 25)
    $g.Dispose(); $brush.Dispose(); $pen.Dispose()
    $icon = [System.Drawing.Icon]::FromHandle($bitmap.GetHicon()).Clone()
    $bitmap.Dispose()
    $script:IconCache[$State] = $icon
    return $icon
}

function Read-SyncStatus {
    if (Test-Path $StatusPath) {
        try {
            $stream = New-Object System.IO.FileStream($StatusPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
            try { $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8); $text = $reader.ReadToEnd(); $reader.Dispose() }
            finally { $stream.Dispose() }
            $script:LastGoodStatus = $text | ConvertFrom-Json
        } catch { }
    }
    return $script:LastGoodStatus
}

function Format-TimeAr($Value) {
    if (-not $Value) { return 'لسه ما حصلش' }
    try { return ([DateTime]::Parse([string]$Value)).ToLocalTime().ToString('yyyy-MM-dd HH:mm:ss') } catch { return [string]$Value }
}

function Start-SyncChild {
    if ($script:SyncProcess -and -not $script:SyncProcess.HasExited) { return $true }
    try {
        $lockPath = Join-Path $InstallDir 'sync.lock'
        if (Test-Path $lockPath) {
            $lockText = [System.IO.File]::ReadAllText($lockPath)
            if ($lockText -match '^(\d+)\|') {
                $orphanPid = [int]$Matches[1]
                if ($orphanPid -gt 0 -and $orphanPid -ne $PID) {
                    $orphan = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $orphanPid) -ErrorAction SilentlyContinue
                    if ($orphan -and $orphan.Name -match '^node\.exe$' -and ([string]$orphan.CommandLine) -match '(?i)sync\.mjs') {
                        [void](Stop-ProcessTree $orphanPid)
                    }
                }
            }
        }
    } catch { }
    if (-not (Test-Path $EnvPath)) { return $false }
    $stamp = (Get-Date -Format 'yyyyMMddHHmmss') + '-' + $PID + '-' + (Get-Random -Maximum 99999)
    $logPath = Join-Path $InstallDir ('sync-' + $stamp + '.log')
    $errPath = Join-Path $InstallDir ('sync-' + $stamp + '.err.log')
    $script:SyncProcess = Start-Process -FilePath $script:NodePath `
        -ArgumentList @(('"' + (Join-Path $InstallDir 'sync.mjs') + '"')) `
        -WorkingDirectory $InstallDir -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $logPath -RedirectStandardError $errPath
    return $true
}

function Stop-SyncChild {
    if ($script:SyncProcess -and -not $script:SyncProcess.HasExited) {
        try { Stop-Process -Id $script:SyncProcess.Id -Force } catch { }
    }
    $script:SyncProcess = $null
}

function Update-StatusForm {
    $status = Read-SyncStatus
    $running = $script:SyncProcess -and -not $script:SyncProcess.HasExited
    $statusFresh = $true
    if ($status -and $status.updatedAt -and $script:AutoRepairAt) {
        try { $statusFresh = ([DateTime]::Parse([string]$status.updatedAt)).ToLocalTime() -gt $script:AutoRepairAt } catch { }
    }
    if ($statusFresh -and $status -and $status.state -in @('auth-error','device-auth') -and -not $script:Exiting) {
        # Dead token: repair ourselves by opening pairing with a new
        # short code, at most once per 30 minutes, instead of dying.
        if (-not $script:AutoRepairAt -or ((Get-Date) - $script:AutoRepairAt).TotalMinutes -ge 30) {
            $script:AutoRepairAt = Get-Date
            if (-not $script:SetupForm -or $script:SetupForm.IsDisposed -or -not $script:SetupForm.Visible) {
                Show-SetupForm
            }
        }
    }
    if ($script:SyncWanted -and -not $running -and $script:NotifyIcon -and (Test-Path $EnvPath) -and -not $script:Exiting -and -not ($status -and $status.state -in @('auth-error','device-auth'))) {
        if (-not $script:SyncRestartAfter -or (Get-Date) -ge $script:SyncRestartAfter) {
            $script:SyncRestartCount += 1
            $script:SyncRestartAfter = (Get-Date).AddSeconds([Math]::Min(300, 5 * $script:SyncRestartCount))
            [void](Start-SyncChild)
            $running = $script:SyncProcess -and -not $script:SyncProcess.HasExited
        }
    }
    $stale = $false
    if ($status -and $status.lastSyncAt) {
        try { $stale = ((Get-Date) - ([DateTime]::Parse([string]$status.lastSyncAt)).ToLocalTime()).TotalSeconds -gt 120 } catch { }
    }
    if (-not $stale -and $status -and $status.state -eq 'running') { $script:SyncRestartCount = 0 }
    if ($script:SyncWanted -and $running -and $stale -and -not $script:Exiting) {
        # Hung child (sleep/resume, stuck network): restart it
        # ourselves, at most once per 3 minutes.
        $veryStale = $false
        try { $veryStale = ((Get-Date) - ([DateTime]::Parse([string]$status.lastSyncAt)).ToLocalTime()).TotalSeconds -gt 180 } catch { }
        if ($veryStale -and (-not $script:LastWatchdogRestartAt -or ((Get-Date) - $script:LastWatchdogRestartAt).TotalMinutes -ge 3)) {
            $script:LastWatchdogRestartAt = Get-Date
            Stop-SyncChild
            [void](Start-SyncChild)
            $running = $script:SyncProcess -and -not $script:SyncProcess.HasExited
        }
    }
    $stateText = 'واقفة'
    $iconState = 'stopped'
    if ($running -and $status -and $status.state -eq 'running' -and -not $stale) { $stateText = 'شغالة — بتقرأ البصمات كل 30 ثانية'; $iconState = 'ok' }
    elseif ($running -and $stale) { $stateText = 'متأخرة — آخر مزامنة من أكثر من دقيقتين'; $iconState = 'error' }
    elseif ($running) { $stateText = 'شغالة — مستنية أول مزامنة'; $iconState = 'ok' }
    elseif ($status -and $status.state -eq 'auth-error') { $stateText = 'واقفة — الربط محتاج يتجدد، هنفتح الربط لوحدنا'; $iconState = 'error' }
    elseif ($status -and $status.state -eq 'device-auth') { $stateText = 'واقفة — جهاز البصمة رفض كلمة السر'; $iconState = 'error' }
    elseif ($status -and $status.state -eq 'error') { $stateText = 'في خطأ — هنحاول تاني لوحدنا'; $iconState = 'error' }
    if ($script:NotifyIcon -and $script:LastTrayState -ne $iconState) {
        $script:LastTrayState = $iconState
        try { $script:NotifyIcon.Icon = New-TrayIcon $iconState } catch { }
        if ($iconState -eq 'error') {
            try { $script:NotifyIcon.ShowBalloonTip(5000, 'مزامنة بصمة كيلاني', $stateText, [System.Windows.Forms.ToolTipIcon]::Warning) } catch { }
        }
    }
    if (-not $script:StatusForm -or $script:StatusForm.IsDisposed) {
        if ($script:NotifyIcon) {
            $tip = 'مزامنة بصمة كيلاني — ' + $stateText
            if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 60) + '...' }
            if ($tip -ne $script:LastTip) { $script:LastTip = $tip; Set-ControlText $script:NotifyIcon ($tip) }
        }
        return
    }
    Set-ControlText $script:StatusState ('الحالة: ' + $stateText)
    Set-ControlText $script:StatusLastSync ('آخر مزامنة: ' + (Format-TimeAr $(if ($status) { $status.lastSyncAt } else { $null })))
    Set-ControlText $script:StatusLastPunch ('آخر بصمة: ' + (Format-TimeAr $(if ($status) { $status.lastPunchAt } else { $null })))
    $err = if ($status -and $status.lastErrorAr) { [string]$status.lastErrorAr } else { 'لا يوجد' }
    Set-ControlText $script:StatusError ('آخر خطأ: ' + $err)
    if ($script:NotifyIcon) {
        $tip = 'مزامنة بصمة كيلاني — ' + $stateText
        if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
        Set-ControlText $script:NotifyIcon ($tip)
    }
}

function Show-StatusForm {
    if ($script:StatusForm -and -not $script:StatusForm.IsDisposed) {
        Update-StatusForm
        $script:StatusForm.Show()
        $script:StatusForm.WindowState = [System.Windows.Forms.FormWindowState]::Normal
        $script:StatusForm.Activate()
        return
    }
    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'مزامنة بصمة كيلاني'
    $form.ClientSize = New-Object System.Drawing.Size(520, 390)
    $form.AutoScroll = $true
    $form.AutoScaleMode = [System.Windows.Forms.AutoScaleMode]::Dpi
    $form.StartPosition = 'CenterScreen'
    $form.Font = New-ArabicFont 12
    Set-Rtl $form

    $title = New-Object System.Windows.Forms.Label
    $title.Text = 'مزامنة بصمة كيلاني'
    $title.Font = New-ArabicFont 18 $true
    $title.AutoSize = $true
    $title.Location = New-Object System.Drawing.Point(20, 15)
    $form.Controls.Add($title)

    $versionLabel = New-Object System.Windows.Forms.Label
    $versionLabel.Text = 'إصدار ' + $script:AppVersion
    $versionLabel.AutoSize = $true
    $versionLabel.Location = New-Object System.Drawing.Point(20, 55)
    $form.Controls.Add($versionLabel)

    $script:StatusState = New-Object System.Windows.Forms.Label
    $script:StatusState.AutoSize = $true
    $script:StatusState.Location = New-Object System.Drawing.Point(20, 95)
    $form.Controls.Add($script:StatusState)

    $script:StatusLastSync = New-Object System.Windows.Forms.Label
    $script:StatusLastSync.AutoSize = $true
    $script:StatusLastSync.Location = New-Object System.Drawing.Point(20, 130)
    $form.Controls.Add($script:StatusLastSync)

    $script:StatusLastPunch = New-Object System.Windows.Forms.Label
    $script:StatusLastPunch.AutoSize = $true
    $script:StatusLastPunch.Location = New-Object System.Drawing.Point(20, 165)
    $form.Controls.Add($script:StatusLastPunch)

    $script:StatusError = New-Object System.Windows.Forms.Label
    $script:StatusError.AutoSize = $false
    $script:StatusError.Size = New-Object System.Drawing.Size(460, 60)
    $script:StatusError.Location = New-Object System.Drawing.Point(20, 200)
    $form.Controls.Add($script:StatusError)

    $startButton = New-Object System.Windows.Forms.Button
    $startButton.Text = 'تشغيل المزامنة'
    $startButton.Size = New-Object System.Drawing.Size(140, 42)
    $startButton.Location = New-Object System.Drawing.Point(20, 285)
    $startButton.Add_Click({ $script:SyncWanted = $true; [void](Start-SyncChild); Update-StatusForm })
    $form.Controls.Add($startButton)

    $stopButton = New-Object System.Windows.Forms.Button
    $stopButton.Text = 'إيقاف المزامنة'
    $stopButton.Size = New-Object System.Drawing.Size(140, 42)
    $stopButton.Location = New-Object System.Drawing.Point(175, 285)
    $stopButton.Add_Click({ $script:SyncWanted = $false; Stop-SyncChild; Update-StatusForm })
    $form.Controls.Add($stopButton)

    $closeButton = New-Object System.Windows.Forms.Button
    $closeButton.Text = 'إغلاق النافذة'
    $closeButton.Size = New-Object System.Drawing.Size(140, 42)
    $closeButton.Location = New-Object System.Drawing.Point(330, 285)
    $closeButton.Add_Click({ $script:StatusForm.Hide() })
    $form.Controls.Add($closeButton)

    $form.Add_FormClosing({
        param($sender, $e)
        if (-not $script:Exiting) { $e.Cancel = $true; $script:StatusForm.Hide() }
    })

    $script:StatusForm = $form
    Update-StatusForm
    $form.Show()
    $form.Activate()
}


function Write-ReceptionDiagnostic([string]$Line) {
    try {
        $path = Join-Path $InstallDir 'reception-diagnostics.log'
        [System.IO.File]::AppendAllText($path, ((Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $Line + "`r`n"), [System.Text.Encoding]::UTF8)
    } catch { }
}

function Repair-ReceptionPc {
    # Muhammad proved the same Wi-Fi worked from his personal PC;
    # the reception PC is therefore repaired/inspected specifically:
    # public network profile, Windows Firewall/AV block rules,
    # sleep/power saving, permissions and old copies. Every repair
    # is best-effort without admin; failures become one precise
    # Arabic diagnostic instead of a generic sync failure.
    $notes = New-Object System.Collections.ArrayList
    try {
        foreach ($profile in @(Get-NetConnectionProfile -ErrorAction SilentlyContinue)) {
            if ([string]$profile.NetworkCategory -eq 'Public') {
                try {
                    Set-NetConnectionProfile -InterfaceIndex $profile.InterfaceIndex -NetworkCategory Private -ErrorAction Stop
                    [void]$notes.Add('حوّلنا شبكة الاستقبال من عامة لخاصة')
                } catch {
                    [void]$notes.Add('شبكة الاستقبال مصنفة عامة وويندوز رفض تحويلها لخاصة من غير مسؤول')
                }
            }
        }
    } catch { }
    try {
        $psPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        foreach ($program in @($script:NodePath, $psPath)) {
            if (-not $program -or -not (Test-Path $program)) { continue }
            $ruleName = 'Kelany Fingerprint Sync - ' + [System.IO.Path]::GetFileName($program)
            try {
                $existing = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
                if (-not $existing) {
                    New-NetFirewallRule -DisplayName $ruleName -Direction Outbound -Action Allow -Program $program -Profile Any -ErrorAction Stop | Out-Null
                    [void]$notes.Add('أضفنا سماح جدار حماية لبرنامج المزامنة')
                }
            } catch {
                [void]$notes.Add('جدار حماية ويندوز رفض إضافة سماح لبرنامج المزامنة من غير مسؤول')
            }
            try {
                $blocks = @(Get-NetFirewallRule -Direction Outbound -Action Block -Enabled True -ErrorAction SilentlyContinue |
                    Where-Object { $_.DisplayName -match '(?i)node|powershell|kelany|hikvision' })
                if ($blocks.Count -gt 0) { [void]$notes.Add('لقينا قاعدة حجب صادرة في جدار الحماية باسم Node/PowerShell/كيلاني') }
            } catch { }
        }
    } catch { }
    try {
        $powercfg = Join-Path $env:SystemRoot 'System32\powercfg.exe'
        if (Test-Path $powercfg) {
            & $powercfg /change standby-timeout-ac 0 2>$null | Out-Null
            & $powercfg /change hibernate-timeout-ac 0 2>$null | Out-Null
            & $powercfg /setacvalueindex SCHEME_CURRENT SUB_SLEEP RTCWAKE 1 2>$null | Out-Null
            & $powercfg /setacvalueindex SCHEME_CURRENT SUB_USB USBSELECTIVESUSPEND 0 2>$null | Out-Null
            & $powercfg /setactive SCHEME_CURRENT 2>$null | Out-Null
            [void]$notes.Add('منعنا نوم كمبيوتر الاستقبال وهو على الكهرباء')
        }
    } catch { }
    try {
        $icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'
        $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        if (Test-Path $icacls) { & $icacls $InstallDir /grant ($me + ':(OI)(CI)F') /T 2>$null | Out-Null }
    } catch { }
    try {
        $defender = Get-MpComputerStatus -ErrorAction SilentlyContinue
        if ($defender -and -not $defender.RealTimeProtectionEnabled) {
            [void]$notes.Add('حماية ويندوز الفورية مقفولة على الاستقبال')
        }
    } catch { }
    $script:ReceptionRepairSummary = (@($notes | Select-Object -Unique) -join '؛ ')
    if ($script:ReceptionRepairSummary) { Write-ReceptionDiagnostic $script:ReceptionRepairSummary }
    return $script:ReceptionRepairSummary
}

function Start-DaemonAndVerify([int]$Seconds = 45) {
    $startedAt = Get-Date
    Start-Tray
    for ($i = 0; $i -lt ($Seconds * 2); $i++) {
        if ($script:SyncProcess -and $script:SyncProcess.HasExited) {
            # Tray watchdog restarts it; give that loop a chance.
            Start-Sleep -Milliseconds 500
            continue
        }
        $status = Read-SyncStatus
        if ($status -and $status.lastSyncAt) {
            try {
                if (([DateTime]::Parse([string]$status.lastSyncAt)).ToLocalTime() -ge $startedAt.AddSeconds(-5)) { return $true }
            } catch { }
        }
        Start-Sleep -Milliseconds 500
        if ($script:SetupForm -and -not $script:SetupForm.IsDisposed) { try { $script:SetupForm.Refresh() } catch { } }
    }
    return $false
}

function Ensure-DaemonRescue {
    # Setup must never leave reception with no service. If a valid
    # saved/new token exists, tray + 30-second daemon + watchdog
    # task are (re)created and started even when verification just
    # failed; the daemon retries and sends the device backlog.
    try {
        if ($script:RescueStarted -and $script:NotifyIcon) { return $true }
        if (-not (Test-Path $EnvPath)) { return $false }
        $envMap = Read-EnvFile $EnvPath
        if ([string]$envMap['DEVICE_TOKEN'] -notmatch '^kdev_[A-Za-z0-9_-]{43}$') { return $false }
        if (-not $script:NodePath) { $script:NodePath = Find-NodePath }
        if (-not $script:NodePath) { return $false }
        try { Create-ShortcutsAndTask } catch { }
        $script:SyncWanted = $true
        Start-Tray
        $script:RescueStarted = $true
        Write-ReceptionDiagnostic 'شغلنا خدمة المزامنة والمراقب رغم خطأ الإعداد عشان ما تقفش بصمات.'
        return $true
    } catch { return $false }
}

function Start-Tray {
    try { [System.IO.File]::WriteAllText((Join-Path $InstallDir 'ready.flag'), (Get-Date).ToString('o')) } catch { }
    if (Test-Path $ShowFlagPath) { try { Remove-Item $ShowFlagPath -Force } catch { } }
    if (-not $script:NotifyIcon) {
        $script:NotifyIcon = New-Object System.Windows.Forms.NotifyIcon
        $script:NotifyIcon.Icon = New-TrayIcon
        Set-ControlText $script:NotifyIcon ('مزامنة بصمة كيلاني')
        $script:NotifyIcon.Visible = $true
        $menu = New-Object System.Windows.Forms.ContextMenuStrip
        Set-Rtl $menu
        $openItem = $menu.Items.Add('فتح الحالة')
        $openItem.Add_Click({ Show-StatusForm })
        $startItem = $menu.Items.Add('تشغيل المزامنة')
        $startItem.Add_Click({ $script:SyncWanted = $true; [void](Start-SyncChild); Update-StatusForm })
        $stopItem = $menu.Items.Add('إيقاف المزامنة')
        $stopItem.Add_Click({ $script:SyncWanted = $false; Stop-SyncChild; Update-StatusForm })
        $exitItem = $menu.Items.Add('خروج')
        $exitItem.Add_Click({
            $answer = [System.Windows.Forms.MessageBox]::Show('الخروج هيوقف مزامنة البصمات لحد ما تفتح اختصار مزامنة بصمة كيلاني أو تسجل دخول الويندوز تاني. متأكد؟', 'مزامنة بصمة كيلاني', [System.Windows.Forms.MessageBoxButtons]::YesNo)
            if ($answer -ne [System.Windows.Forms.DialogResult]::Yes) { return }
            $script:Exiting = $true
            Stop-SyncChild
            if ($script:NotifyIcon) { $script:NotifyIcon.Visible = $false; $script:NotifyIcon.Dispose() }
            [System.Windows.Forms.Application]::Exit()
        })
        $script:NotifyIcon.ContextMenuStrip = $menu
        $script:NotifyIcon.Add_DoubleClick({ Show-StatusForm })

        $timer = New-Object System.Windows.Forms.Timer
        $timer.Interval = 2000
        $timer.Add_Tick({
            if (Test-Path $ShowFlagPath) {
                $flagTime = $null
                try { $flagTime = (Get-Item $ShowFlagPath).LastWriteTime } catch { }
                try { Remove-Item $ShowFlagPath -Force -ErrorAction Stop } catch { }
                if (-not $script:LastShowFlagTime -or $flagTime -ne $script:LastShowFlagTime) {
                    $script:LastShowFlagTime = $flagTime
                    Show-StatusForm
                }
            }
            Update-StatusForm
        })
        $timer.Start()
        $script:TrayTimer = $timer
    }
    [void](Start-SyncChild)
    Update-StatusForm
}

function Create-ShortcutsAndTask {
    $psPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $trayPath = Join-Path $InstallDir 'tray.ps1'
    $homeArg = ' -SyncHome "' + $InstallDir + '"'
    try {
        $shell = New-Object -ComObject WScript.Shell
        foreach ($entry in @(
            @{ Folder = [Environment]::GetFolderPath('Desktop'); Mode = '-ShowStatus' },
            @{ Folder = [Environment]::GetFolderPath('Startup'); Mode = '-Tray' }
        )) {
            try {
                if (-not $entry.Folder) { continue }
                $shortcut = $shell.CreateShortcut((Join-Path $entry.Folder $ShortcutName))
                $shortcut.TargetPath = $psPath
                $shortcut.Arguments = '-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $trayPath + '" ' + $entry.Mode + $homeArg
                $shortcut.WorkingDirectory = $InstallDir
                $shortcut.WindowStyle = 7
                $shortcut.IconLocation = $script:NodePath + ',0'
                $shortcut.Description = 'مزامنة بصمة كيلاني'
                $shortcut.Save()
            } catch { }
        }
    } catch { }
    try {
        $action = New-ScheduledTaskAction -Execute $psPath `
            -Argument ('-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $trayPath + '" -Tray' + $homeArg) `
            -WorkingDirectory $InstallDir
        $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
        $settings = New-ScheduledTaskSettingsSet -RestartCount 10 `
            -RestartInterval (New-TimeSpan -Minutes 1) `
            -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
            -StartWhenAvailable -MultipleInstances IgnoreNew `
            -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
        $principal = New-ScheduledTaskPrincipal -UserId $currentUser `
            -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName $TaskName `
            -Description 'مزامنة بصمات جهاز الحضور مع كيلاني - أيقونة في شريط المهام' `
            -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
        $verifyTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
        if (-not $verifyTask) { throw 'task missing after register' }
        # Independent watchdog: every minute, start tray if it died.
        # The tray mutex makes the duplicate exit harmlessly.
        $watchdogName = $TaskName + ' - مراقبة'
        $watchdogTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
        Register-ScheduledTask -TaskName $watchdogName `
            -Description 'مراقبة مزامنة بصمة كيلاني كل دقيقة وإعادة تشغيلها لو وقفت' `
            -Action $action -Trigger $watchdogTrigger -Settings $settings -Principal $principal -Force | Out-Null
    } catch {
        Set-ControlText $script:SetupHintLabel 'المزامنة شغالة من الأيقونة واختصار بدء التشغيل، بس مهمة الويندوز المجدولة ما اتعملتش.'
    }
}

# ---------- Setup window ----------
function Set-SetupStep([int]$Step, [string]$Message) {
    Set-ControlText $script:SetupStepLabel ('خطوة ' + $Step + ' من 6: ' + $Message)
    if ($script:SetupProgress) { try { $script:SetupProgress.Value = [Math]::Min(100, [Math]::Max(0, $Step * 16)) } catch { } }
    if ($script:SetupForm -and -not $script:SetupForm.IsDisposed) { try { $script:SetupForm.Refresh() } catch { } }
}

function Set-SetupError([string]$Message, [bool]$ShowRetry = $true) {
    [void](Ensure-DaemonRescue)
    Restore-EnvBackup
    Set-ControlText $script:SetupErrorLabel ($Message)
    if ($script:SetupRetryButton) { try { $script:SetupRetryButton.Visible = $ShowRetry } catch { } }
    if ($script:SetupForm -and -not $script:SetupForm.IsDisposed) { try { $script:SetupForm.Refresh() } catch { } }
}

function Start-PairingProcess {
    if (-not (Test-IPv4 $script:DeviceIp) -or -not $script:DevicePass) {
        if ($script:DevicePanel) { $script:DevicePanel.Visible = $true; if ($script:SetupForm -and $script:ContinueButton) { $script:SetupForm.AcceptButton = $script:ContinueButton } }
        Set-SetupError 'اكتب عنوان جهاز البصمة وكلمة سره الأول.' $false
        return
    }
    if ($script:PairProcess -and -not $script:PairProcess.HasExited) {
        try { Stop-Process -Id $script:PairProcess.Id -Force; $script:PairProcess.WaitForExit(5000) | Out-Null } catch { }
    }
    $script:PairStartedAt = Get-Date
    $script:PairLinesSeen = 0
    $script:PairCodeSeen = ''
    $script:CodeExpiresAt = $null
    $script:PairSucceeded = $false
    Set-ControlText $script:SetupErrorLabel ('')
    if ($script:SetupRetryButton) { $script:SetupRetryButton.Visible = $false }
    Set-ControlText $script:SetupCodeLabel ('------')
    $script:PairTokenPath = Join-Path $InstallDir '.pairing-token.tmp'
    $script:PairOutputPath = Join-Path $InstallDir ('pairing-output-' + $PID + '-' + (Get-Random -Maximum 99999) + '.log')
    $script:PairErrorPath = Join-Path $InstallDir ('pairing-error-' + $PID + '-' + (Get-Random -Maximum 99999) + '.log')
    foreach ($path in @($script:PairTokenPath, $script:PairOutputPath, $script:PairErrorPath)) {
        if (Test-Path $path) { Remove-Item $path -Force -ErrorAction SilentlyContinue }
    }
    try {
        [System.IO.File]::WriteAllText((Join-Path $InstallDir '.pairing-token.meta'), ($script:DeviceIp + '|' + $script:DeviceUser + '|' + (Get-Date).ToString('o')))
    } catch { }
    Set-SetupStep 4 'بنطلب كود الربط من كيلاني...'
    $args = @(
        ('"' + (Join-Path $InstallDir 'sync.mjs') + '"'), '--pair', '--events',
        '--kelany-url', $KelanyUrl,
        '--token-file', ('"' + $script:PairTokenPath + '"')
    )
    $script:PairProcess = Start-Process -FilePath $script:NodePath -ArgumentList $args `
        -WorkingDirectory $InstallDir -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $script:PairOutputPath -RedirectStandardError $script:PairErrorPath
    if ($script:PairTimer) { $script:PairTimer.Start() }
}

function Finish-SetupSuccess {
    if ($script:DeviceAutoRetryTimer) { try { $script:DeviceAutoRetryTimer.Stop() } catch { } }
    $script:SetupSucceeded = $true
    $script:SyncWanted = $true
    try { if ($script:EnvBackupPath -and (Test-Path $script:EnvBackupPath)) { Remove-Item $script:EnvBackupPath -Force -ErrorAction SilentlyContinue } } catch { }
    Set-SetupStep 6 'بنشغّل أيقونة المزامنة في شريط المهام...'
    try { Create-ShortcutsAndTask } catch { Set-ControlText $script:SetupHintLabel 'المزامنة هتشتغل من الأيقونة، بس اختصار سطح المكتب أو مهمة التشغيل ما اتعملوش.' }
    Stop-SyncChild
    $daemonOk = Start-DaemonAndVerify 45
    if (-not $daemonOk) {
        Set-SetupError 'الربط واختبار الجهاز نجحوا، بس عملية المزامنة الدائمة ما ثبتتش إنها شغالة. دوس إعادة المحاولة وهنصلحها لوحدنا.'
        return
    }
    try {
        Get-ChildItem -Path $InstallDir -Filter 'pairing-*.log' -ErrorAction SilentlyContinue |
            ForEach-Object { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue }
        Remove-Item (Join-Path $InstallDir '.pairing-token.meta') -Force -ErrorAction SilentlyContinue
    } catch { }
    Set-ControlText $script:SetupStepLabel ('خلصنا — المزامنة شغالة من أيقونة شريط المهام جنب الساعة.')
    if ($script:SetupProgress) { try { $script:SetupProgress.Value = 100 } catch { } }
    Set-ControlText $script:SetupCodeLabel ('تم')
    Set-ControlText $script:SetupHintLabel ('بصم على الجهاز دلوقتي، وبصمتك المفروض تظهر في كيلاني بعد أقل من دقيقة. النافذة دي هتقفل لوحدها والأيقونة هتفضل شغالة.')
    if ($script:SetupForm -and -not $script:SetupForm.IsDisposed) { try { $script:SetupForm.Refresh() } catch { } }
    $script:SetupCloseTimer = New-Object System.Windows.Forms.Timer
    $script:SetupCloseTimer.Interval = 5000
    $script:SetupCloseTimer.Add_Tick({
        $script:SetupCloseTimer.Stop()
        if ($script:SetupForm -and -not $script:SetupForm.IsDisposed) { $script:SetupForm.Hide() }
        Show-StatusForm
    })
    $script:SetupCloseTimer.Start()
}

function Complete-Pairing {
    if (-not (Test-Path $script:PairTokenPath)) {
        Set-SetupError 'الربط ما كملش وما وصلش رمز. دوس إعادة المحاولة، هيطلع كود جديد لوحده.'
        return
    }
    $token = ([System.IO.File]::ReadAllText($script:PairTokenPath, [System.Text.Encoding]::UTF8)).Trim()
    if ($token -notmatch '^kdev_[A-Za-z0-9_-]{43}$') {
        Set-ControlText $script:SetupHintLabel ('الرمز المحفوظ مش سليم، هنطلع كود ربط جديد لوحدنا...')
        Start-PairingProcess
        return
    }
    Write-EnvFile $token
    $token = $null
    Set-SetupStep 6 'بنتأكد إن المصادقة وجهاز البصمة شغالين...'
    $verify = Invoke-NodeMode '--verify-auth' 120
    if ($verify.Output -match 'المصادقة ناجحة') {
        Remove-Item $script:PairTokenPath -Force -ErrorAction SilentlyContinue
    }
    if ($verify.Output -notmatch 'المصادقة ناجحة') {
        $auth = Get-DeviceMarker ([string]$verify.Output) '@@AUTH@@'
        if (-not $auth -or [string]$auth.kind -ne 'auth') {
            [void](Ensure-DaemonRescue)
            Set-SetupError ('الربط وصل، بس الشبكة قطعت أثناء التأكيد. مش هنعيد الربط ولا نولد كود تاني؛ الخدمة شغالة وهتحاول كل 30 ثانية. ' + [string]$verify.Output)
            return
        }
        if ($script:PairAttempt -lt 1) {
            $script:PairAttempt += 1
            Set-ControlText $script:SetupHintLabel ('الرمز ما اتأكدش، هنعيد الربط مرة واحدة بكود جديد لوحدنا...')
            Start-PairingProcess
            return
        }
        Set-SetupError ('المصادقة لسه رافضة بعد إعادة الربط. دي مشكلة نظام، ابعت لقطة الشاشة دي بس. ' + $verify.Output)
        return
    }
    Test-DeviceAndFinish
}

function Get-DeviceMarker([string]$Output, [string]$Marker) {
    foreach ($line in @($Output -split "`r?`n")) {
        if ($line.StartsWith($Marker + ' ')) {
            try { return ($line.Substring($Marker.Length + 1) | ConvertFrom-Json) } catch { return $null }
        }
    }
    return $null
}

function Show-DevicePasswordPrompt([string]$Ip, [string]$Message) {
    if ($Ip) {
        $script:DeviceIp = $Ip
        if ($script:DeviceIpBox) { Set-ControlText $script:DeviceIpBox $Ip }
    }
    Set-ControlText $script:SetupErrorLabel ('')
    Set-ControlText $script:SetupHintLabel $Message
    if ($script:DevicePanel) { $script:DevicePanel.Visible = $true
        if ($script:SetupForm -and $script:ContinueButton) { $script:SetupForm.AcceptButton = $script:ContinueButton }
    }
    Set-ControlText $script:DevicePassBox ('')
    if ($script:DevicePassBox) { try { $script:DevicePassBox.Focus() | Out-Null } catch { } }
    $script:AfterDeviceData = 'retry-test'
}

function Show-HttpEnableGuidance([string]$Detail) {
    # One clear illustrated step, then we keep testing by ourselves.
    # DS-K1T321 manual paths: mobile web Configuration -> System ->
    # Security -> Enable HTTP; PC web Configuration -> Network ->
    # Network Service -> HTTP(S). Hik-Connect attendance alone does
    # not give Kelany a punch feed, so it is not presented as a fix.
    $ip = if ($script:DeviceIp) { $script:DeviceIp } else { '192.168.1.162' }
    $guide = 'خطوة واحدة بس لو HTTP مقفولة: افتح صفحة الجهاز من الموبايل/المتصفح على https://' + $ip + ' أو http://' + $ip + '، سجّل دخول، وبعدين: Configuration ← System ← Security ← علّم ☑ Enable جنب HTTP ← Save. لو القائمة دي مش ظاهرة: Configuration ← Network ← Network Service ← HTTP(S) ← فعّل HTTP وخلي المنفذ 80 وDigest ← Save. سيب النافذة دي مفتوحة؛ هنعيد اختبار HTTP وHTTPS وSDK 8000 لوحدنا كل 15 ثانية ونكمل أول ما يرد.'
    Set-ControlText $script:SetupErrorLabel ('')
    Set-ControlText $script:SetupHintLabel ($Detail + ' ' + $guide)
    if ($script:SetupRetryButton) { try { $script:SetupRetryButton.Visible = $true } catch { } }
    if ($script:DeviceAutoRetryCount -ge 40) { return }
    if (-not $script:DeviceAutoRetryTimer) {
        $script:DeviceAutoRetryTimer = New-Object System.Windows.Forms.Timer
        $script:DeviceAutoRetryTimer.Interval = 15000
        $script:DeviceAutoRetryTimer.Add_Tick({
            $script:DeviceAutoRetryTimer.Stop()
            if ($script:SetupSucceeded) { return }
            $script:DeviceAutoRetryCount += 1
            $script:DeviceTestAttempts = 0
            Test-DeviceAndFinish
        })
    }
    $script:DeviceAutoRetryTimer.Stop()
    $script:DeviceAutoRetryTimer.Start()
}

function Test-DeviceAndFinish {
    Set-SetupStep 6 'بنتأكد إن المصادقة وجهاز البصمة شغالين...'
    $probe = Invoke-NodeMode '--test-device' 60
    $device = Get-DeviceMarker ([string]$probe.Output) '@@DEVICE@@'
    if ($device -and $device.kind -eq 'ok') {
        $test = Invoke-NodeMode '--once' 180
        if ($test.Output -match 'كيلاني: جديد') {
            Finish-SetupSuccess
            return
        }
        if ($test.Output -match 'رفض رمز الجهاز|كيلاني رفض رمز الجهاز') {
            if ($script:PairAttempt -lt 1) {
                $script:PairAttempt += 1
                Set-ControlText $script:SetupHintLabel ('الرمز اترفض، هنعيد الربط مرة واحدة بكود جديد لوحدنا...')
                Start-PairingProcess
                return
            }
        }
        if ($test.Output -match 'الجهاز رفض الدخول|قافل الدخول') {
            Show-DevicePasswordPrompt $script:DeviceIp 'جهاز البصمة بيرد وطلب مصادقة، بس كلمة السر المحفوظة مرفوضة. اكتب كلمة السر الجديدة مرة واحدة ودوس متابعة.'
            return
        }
        [void](Ensure-DaemonRescue)
        Set-SetupError ('جهاز البصمة وكلمة السر شغالين، بس مزامنة التجربة ما كملتش. ما وقفناش الخدمة: هي شغالة وهتحاول كل 30 ثانية وتبعت البصمات المحفوظة على الجهاز أول ما الاتصال يرجع. ' + $test.Output)
        return
    }
    # Any Digest/auth response proves the terminal is reachable.
    # Ask for the new password immediately; never scan first and
    # never call this "device not answering".
    if ($device -and ($device.kind -eq 'auth' -or $device.kind -eq 'locked')) {
        Show-DevicePasswordPrompt ([string]$device.ip) ([string]$device.messageAr + ' اكتبها في الخانة اللي ظهرت ودوس متابعة.')
        return
    }
    if ($probe.Output -match 'الجهاز رفض الدخول|قافل الدخول') {
        Show-DevicePasswordPrompt $script:DeviceIp 'جهاز البصمة بيرد وطلب مصادقة، بس كلمة السر المحفوظة مرفوضة. اكتب كلمة السر الجديدة مرة واحدة ودوس متابعة.'
        return
    }
    # Only a non-auth failure earns a LAN scan: timeout, refused
    # HTTP/ISAPI, unreachable, or an HTTP/path error.
    if ($script:DeviceTestAttempts -lt 1) {
        $script:DeviceTestAttempts += 1
        $reason = if ($device -and $device.messageAr) { [string]$device.messageAr } else { 'اختبار الجهاز ما كملش.' }
        Set-ControlText $script:SetupHintLabel ($reason + ' بندور على الجهاز في الشبكة لوحدنا...')
        $scan = Invoke-NodeMode '--find-device' 180
        $scanResult = Get-DeviceMarker ([string]$scan.Output) '@@DEVICE_SCAN@@'
        $foundIp = ''
        $authIp = ''
        if ($scanResult -and $scanResult.found) { $foundIp = [string]$scanResult.found }
        elseif ($scan.Output -match 'DEVICE_FOUND=(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})') { $foundIp = $Matches[1] }
        if ($scanResult -and $scanResult.authHost) { $authIp = [string]$scanResult.authHost }
        elseif ($scan.Output -match 'DEVICE_AUTH_HOST=(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})') { $authIp = $Matches[1] }
        if ($foundIp) {
            $script:DeviceIp = $foundIp
            $envMap = Read-EnvFile $EnvPath
            if ([string]$envMap['DEVICE_TOKEN']) { Write-EnvFile ([string]$envMap['DEVICE_TOKEN']) }
            Set-ControlText $script:SetupHintLabel ('لقينا جهاز البصمة على عنوان (' + $foundIp + ') وكلمة السر شغالة، بنتأكد تاني...')
            Test-DeviceAndFinish
            return
        }
        if ($authIp) {
            Show-DevicePasswordPrompt $authIp 'لقينا جهاز البصمة بيرد وبيطلب مصادقة على العنوان ده، بس كلمة السر المحفوظة مرفوضة. اكتب كلمة السر الجديدة مرة واحدة ودوس متابعة.'
            return
        }
    }
    # Another saved candidate may live on a different subnet. Try it
    # only after the current address and LAN scan gave no auth reply.
    if ($script:CandidateIndex + 1 -lt @($script:Candidates).Count) {
        $script:CandidateIndex += 1
        $next = @($script:Candidates)[$script:CandidateIndex]
        $script:Candidate = $next
        $script:DeviceIp = [string]$next['DEVICE_IP']
        if ([string]$next['DEVICE_USER']) { $script:DeviceUser = [string]$next['DEVICE_USER'] }
        $script:DevicePass = [string]$next['DEVICE_PASS']
        $script:DeviceTestAttempts = 0
$script:DeviceAutoRetryTimer = $null
$script:DeviceAutoRetryCount = 0
        $envMap = Read-EnvFile $EnvPath
        if ([string]$envMap['DEVICE_TOKEN']) { Write-EnvFile ([string]$envMap['DEVICE_TOKEN']) }
        Set-ControlText $script:SetupHintLabel ('العنوان الحالي ما ردش بمصادقة، بنجرب بيانات محفوظة تانية لوحدنا...')
        Test-DeviceAndFinish
        return
    }
    $detail = if ($device -and $device.messageAr) { [string]$device.messageAr } else { [string]$probe.Output }
    if ($device -and $device.kind -in @('http-closed','timeout','http','unreachable','sdk','sdk-missing')) {
        Show-HttpEnableGuidance ('تجربة جهاز البصمة ما نجحتش لسه، فمش هنقول إن المزامنة شغالة. ' + $detail + ' سجل التشخيص العربي محفوظ في device-diagnostics.log من غير كلمات سر.')
        return
    }
    Set-SetupError ('تجربة جهاز البصمة ما نجحتش، فمش هنقول إن المزامنة شغالة. ' + $detail + ' سجل التشخيص العربي محفوظ في device-diagnostics.log من غير كلمات سر. دوس إعادة المحاولة بعد ما تتأكد من الشبكة وخدمة HTTP/ISAPI.')
}

function Poll-Pairing {
    if ($script:CodeExpiresAt) {
        $left = [int]([Math]::Max(0, ($script:CodeExpiresAt - (Get-Date)).TotalSeconds))
        Set-ControlText $script:SetupCountdownLabel ('الكود صالح ' + [Math]::Floor($left / 60) + ':' + ($left % 60).ToString('00') + ' دقيقة')
    }
    if (Test-Path $script:PairOutputPath) {
        try {
            # Node keeps this log open for writing; share read/write or
            # the code can stay invisible until the process exits.
            $stream = New-Object System.IO.FileStream($script:PairOutputPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
            try {
                $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
                $text = $reader.ReadToEnd()
                $reader.Dispose()
            } finally { $stream.Dispose() }
            $parts = @($text -split "`n")
            $complete = $parts.Count - 1
            if ($complete -lt $script:PairLinesSeen) { $script:PairLinesSeen = 0 }
            $lines = @()
            if ($complete -gt $script:PairLinesSeen) {
                $lines = @($parts[$script:PairLinesSeen..($complete - 1)] | ForEach-Object { $_.TrimEnd("`r") })
                $script:PairLinesSeen = $complete
            }
            foreach ($line in $lines) {
                if ($line.StartsWith('@@EVENT@@ ')) {
                    try { $event = $line.Substring(10) | ConvertFrom-Json } catch { continue }
                    if ($event.type -eq 'code' -or $event.type -eq 'waiting') {
                        if ($event.code) { Set-ControlText $script:SetupCodeLabel ([string]$event.code) }
                        if ($event.expiresInSeconds -and [string]$event.code -ne $script:PairCodeSeen) {
                            $script:PairCodeSeen = [string]$event.code
                            $script:CodeExpiresAt = (Get-Date).AddSeconds([int]$event.expiresInSeconds)
                            $script:PairStartedAt = Get-Date
                        }
                        if ($script:SetupForm) { try { $script:SetupForm.TopMost = $false } catch { } }
                        Set-SetupStep 5 'اكتب الكود الكبير ده في كيلاني: الحضور والانصراف، أجهزة الحضور، ربط بكود قصير.'
                    } elseif ($event.type -eq 'retry') {
                        Set-ControlText $script:SetupHintLabel ([string]$event.messageAr)
                    } elseif ($event.type -eq 'error') {
                        Set-SetupError ([string]$event.messageAr)
                    } elseif ($event.type -eq 'paired') {
                        $script:PairSucceeded = $true
                        Set-ControlText $script:SetupCodeLabel ('تم')
                        Set-ControlText $script:SetupCountdownLabel ('الكود اتقبل واتستخدم خلاص — ما تدخلوش تاني')
                        Set-SetupStep 6 'تم الربط، بنتأكد إن كل حاجة شغالة...'
                    }
                }
            }
        } catch { }
    }
    if ($script:PairProcess -and -not $script:PairProcess.HasExited -and $script:PairStartedAt -and ((Get-Date) - $script:PairStartedAt).TotalSeconds -gt 720) {
        try { Stop-Process -Id $script:PairProcess.Id -Force; $script:PairProcess.WaitForExit(5000) | Out-Null } catch { }
        if ($script:PairTimer) { $script:PairTimer.Stop() }
        Set-SetupError 'الربط طول أكثر من اللازم ووقفناه بدل التعليق. دوس إعادة المحاولة، هيطلع كود جديد لوحده.'
        return
    }
    if ($script:PairProcess -and $script:PairProcess.HasExited) {
        if ($script:PairTimer) { $script:PairTimer.Stop() }
        # Flush redirected output/exit code before judging: ExitCode
        # read too early is $null and $null -eq 0 is false, which on
        # 2026-12-29 turned a server-confirmed pairing (device showed
        # connected) into an empty-detail failure and the token file
        # was never consumed, so sync never started.
        try { $script:PairProcess.WaitForExit() } catch { }
        $exitCode = $null
        try { $exitCode = $script:PairProcess.ExitCode } catch { }
        $hasToken = $script:PairTokenPath -and (Test-Path $script:PairTokenPath)
        if ($exitCode -eq 0 -or $hasToken -or $script:PairSucceeded) {
            Complete-Pairing
        } else {
            $detail = ''
            if (Test-Path $script:PairErrorPath) {
                $detail = ([System.IO.File]::ReadAllText($script:PairErrorPath, [System.Text.Encoding]::UTF8)).Trim()
            }
            if (-not $detail) { $detail = 'البرنامج وقف من غير رسالة (رمز الخروج ' + $exitCode + ').' }
            if ($script:PairAutoRetries -lt 3) {
                $script:PairAutoRetries += 1
                Set-ControlText $script:SetupErrorLabel ('')
                Set-ControlText $script:SetupHintLabel ('الربط وقف (' + $detail + ') — بنعيد المحاولة لوحدنا بكود جديد، محاولة ' + ($script:PairAutoRetries + 1) + ' من 4...')
                Start-Sleep -Seconds (3 * $script:PairAutoRetries)
                Start-PairingProcess
            } elseif (-not (Get-ControlText $script:SetupErrorLabel)) {
                Set-SetupError ('الربط وقف بعد 4 محاولات تلقائية: ' + $detail + ' اتأكد إن النت شغال ودوس إعادة المحاولة.')
            }
        }
    }
}

function Begin-SetupWork {
    try {
        $script:PairAutoRetries = 0
        $script:DeviceTestAttempts = 0
$script:DeviceAutoRetryTimer = $null
$script:DeviceAutoRetryCount = 0
        $script:CandidateIndex = 0
        $script:ExistingHealthy = $false
        $script:RescueStarted = $false
        Set-SetupStep 1 'بنفحص الربط الحالي قبل ما نوقف أي حاجة...'
        Backup-EnvFile
        if (-not $script:NodePath -or -not (Test-Path $script:NodePath)) { $script:NodePath = Find-NodePath }
        if (-not $Reconfigure) { $script:Candidates = @(Find-CandidateEnvs) } else { $script:Candidates = @() }
        if ($script:NodePath -and @($script:Candidates).Count -gt 0) {
            $preflightCandidate = @($script:Candidates)[0]
            $preflightToken = [string]$preflightCandidate['DEVICE_TOKEN']
            if ([string]$preflightCandidate['_path'] -eq $EnvPath -and $preflightToken -match '^kdev_[A-Za-z0-9_-]{43}$') {
                # Live 2026-12-29 20:29: setup killed a healthy
                # daemon, generated a code, failed its own --once,
                # and left nothing running. Prove health FIRST with
                # a real sync (backlog included) while it still runs.
                $freshStatus = Read-SyncStatus
                $freshDaemon = $false
                if ($freshStatus -and $freshStatus.state -eq 'running' -and $freshStatus.lastSyncAt) {
                    try { $freshDaemon = ((Get-Date) - ([DateTime]::Parse([string]$freshStatus.lastSyncAt)).ToLocalTime()).TotalSeconds -le 90 } catch { }
                }
                $preflight = $null
                if (-not $freshDaemon) {
                    $sourceSync = Join-Path $SourceDir 'sync.mjs'
                    $preflight = Invoke-NodeMode '--once' 180 $sourceSync
                }
                if ($freshDaemon -or ($preflight -and $preflight.Output -match 'كيلاني: جديد')) {
                    $script:ExistingHealthy = $true
                    Write-ReceptionDiagnostic 'الربط الحالي سليم وقرأ الجهاز قبل التحديث؛ مش هنولد كود ولا نبطل الربط.'
                } else {
                    Write-ReceptionDiagnostic ('فحص الربط الحالي قبل التحديث ما نجحش: ' + $(if ($preflight) { [string]$preflight.Output } else { 'حالة قديمة' }))
                }
            }
        }
        Set-SetupStep 1 'بنوقف النسخ القديمة لحظة التحديث بس...'
        $remaining = Stop-OldCopies
        if (-not $script:OwnsMutex -and $script:Mutex) {
            for ($i = 0; $i -lt 60 -and -not $script:OwnsMutex; $i++) {
                try { $script:OwnsMutex = $script:Mutex.WaitOne(0) }
                catch [System.Threading.AbandonedMutexException] { $script:OwnsMutex = $true }
                if (-not $script:OwnsMutex) {
                    if ($i -eq 20 -or $i -eq 40) { $remaining = Stop-OldCopies }
                    Start-Sleep -Milliseconds 250
                    if ($script:SetupForm -and -not $script:SetupForm.IsDisposed) { $script:SetupForm.Refresh() }
                }
            }
            if (-not $script:OwnsMutex) {
                Set-SetupError 'لسه في عملية مزامنة قديمة مش راضية تقفل رغم محاولاتنا التلقائية، غالبًا شغالة من حساب ويندوز تاني. دوس إعادة المحاولة وهنحاول تاني لوحدنا.'
                return
            }
        }
        if (-not $script:NodePath -or -not (Test-Path $script:NodePath)) {
            $script:NodePath = Find-NodePath
        }
        if (-not $script:NodePath) {
            $seen = if ($script:NodeVersionSeen) { ' النسخة الموجودة: ' + $script:NodeVersionSeen + '.' } else { '' }
            Set-SetupError ('Node.js مش متثبت أو نسخته قديمة والمزامنة محتاجة نسخة 18 أو أحدث.' + $seen + ' ثبّت نسخة LTS من nodejs.org وبعدين دوس إعادة المحاولة هنا.')
            return
        }
        Set-SetupStep 2 'بنثبت نسخة واحدة في مكان ثابت...'
        Install-FixedCopy
        [void](Repair-ReceptionPc)
        Set-SetupStep 3 'بندور على بيانات جهاز البصمة المحفوظة...'
        if (@($script:Candidates).Count -eq 0 -and -not $Reconfigure) { $script:Candidates = @(Find-CandidateEnvs) }
        if ($script:ExistingHealthy -and @($script:Candidates).Count -gt 0) {
            $script:Candidate = @($script:Candidates)[0]
            $script:DeviceIp = [string]$script:Candidate['DEVICE_IP']
            if ([string]$script:Candidate['DEVICE_USER']) { $script:DeviceUser = [string]$script:Candidate['DEVICE_USER'] }
            $script:DevicePass = [string]$script:Candidate['DEVICE_PASS']
            Write-EnvFile ([string]$script:Candidate['DEVICE_TOKEN'])
            Set-ControlText $script:SetupCodeLabel ('تم')
            Set-ControlText $script:SetupCountdownLabel ('الربط الحالي سليم — مفيش كود جديد')
            Set-ControlText $script:SetupHintLabel ('الربط الحالي كان شغال وقرأ الجهاز، فحدثنا البرنامج وهنشغل الخدمة بنفس الربط من غير كود.')
            Finish-SetupSuccess
            return
        }
        if (@($script:Candidates).Count -gt 0) {
            $script:Candidate = @($script:Candidates)[0]
            $script:DeviceIp = [string]$script:Candidate['DEVICE_IP']
            if ([string]$script:Candidate['DEVICE_USER']) { $script:DeviceUser = [string]$script:Candidate['DEVICE_USER'] }
            $script:DevicePass = [string]$script:Candidate['DEVICE_PASS']
            Set-ControlText $script:SetupHintLabel ('لقينا بيانات الجهاز (' + $script:DeviceIp + ')، هنكمل لوحدنا من غير أسئلة.')
            $leftoverToken = Join-Path $InstallDir '.pairing-token.tmp'
            $leftoverMeta = Join-Path $InstallDir '.pairing-token.meta'
            $leftoverMatches = $false
            if ((Test-Path $leftoverToken) -and (Test-Path $leftoverMeta)) {
                try {
                    $metaText = [System.IO.File]::ReadAllText($leftoverMeta)
                    $leftoverMatches = $metaText.StartsWith($script:DeviceIp + '|' + $script:DeviceUser + '|')
                } catch { }
            }
            if ((Test-Path $leftoverToken) -and -not $leftoverMatches) {
                Remove-Item $leftoverToken -Force -ErrorAction SilentlyContinue
            }
            if (Test-Path $leftoverToken) {
                $script:PairTokenPath = $leftoverToken
                Set-SetupStep 6 'لقينا ربط سابق معتمد، بنتأكد إن كل حاجة شغالة...'
                Complete-Pairing
                return
            }
            # Already paired: try every saved token, finish with NO
            # new code if any still authenticates.
            for ($ci = 0; $ci -lt @($script:Candidates).Count; $ci++) {
                $cand = @($script:Candidates)[$ci]
                $savedToken = [string]$cand['DEVICE_TOKEN']
                if ($savedToken -notmatch '^kdev_[A-Za-z0-9_-]{43}$') { continue }
                $script:CandidateIndex = $ci
                $script:Candidate = $cand
                $script:DeviceIp = [string]$cand['DEVICE_IP']
                if ([string]$cand['DEVICE_USER']) { $script:DeviceUser = [string]$cand['DEVICE_USER'] }
                $script:DevicePass = [string]$cand['DEVICE_PASS']
                Write-EnvFile $savedToken
                Set-SetupStep 6 'لقينا ربط محفوظ، بنتأكد إن المصادقة وجهاز البصمة شغالين...'
                $verify = Invoke-NodeMode '--verify-auth' 120
                if ($verify.Output -match 'المصادقة ناجحة') {
                    Test-DeviceAndFinish
                    return
                }
                $auth = Get-DeviceMarker ([string]$verify.Output) '@@AUTH@@'
                if (-not $auth -or [string]$auth.kind -ne 'auth') {
                    $diagnose = Invoke-NodeMode '--diagnose' 60
                    Write-ReceptionDiagnostic ('تعذر تأكيد الربط من غير رفض 401: ' + [string]$verify.Output + ' | ' + [string]$diagnose.Output)
                    [void](Ensure-DaemonRescue)
                    $repair = if ($script:ReceptionRepairSummary) { ' إصلاحات الاستقبال: ' + $script:ReceptionRepairSummary + '.' } else { '' }
                    Set-SetupError ('ما قدرناش نوصل لكيلاني من كمبيوتر الاستقبال، فمش هنولد كود ولا نبطل الربط المحفوظ. الخدمة شغالة وهتحاول كل 30 ثانية وتبعت البصمات المحفوظة أول ما الشبكة ترجع.' + $repair + ' ' + [string]$diagnose.Output)
                    return
                }
            }
            $script:CandidateIndex = 0
            $script:Candidate = @($script:Candidates)[0]
            $script:DeviceIp = [string]$script:Candidate['DEVICE_IP']
            if ([string]$script:Candidate['DEVICE_USER']) { $script:DeviceUser = [string]$script:Candidate['DEVICE_USER'] }
            $script:DevicePass = [string]$script:Candidate['DEVICE_PASS']
            Set-ControlText $script:SetupHintLabel ('الربط المحفوظ ما بقاش شغال، هنطلع كود ربط جديد لوحدنا...')
            Start-PairingProcess
        } else {
            Set-ControlText $script:SetupHintLabel ('اكتب بيانات جهاز البصمة مرة واحدة، وبعدها الربط هيبدأ لوحده.')
            if ($script:DevicePanel) { $script:DevicePanel.Visible = $true; if ($script:SetupForm -and $script:ContinueButton) { $script:SetupForm.AcceptButton = $script:ContinueButton } }
            $script:AfterDeviceData = 'pair'
        }
    } catch {
        Set-SetupError ('حصل خطأ أثناء التثبيت: ' + $_.Exception.Message + ' دوس إعادة المحاولة، ولو اتكرر ابعت لقطة الشاشة دي بس.')
    }
}

function Show-SetupForm {
    if ($script:SetupForm -and -not $script:SetupForm.IsDisposed) {
        $script:SetupForm.Show()
        $script:SetupForm.WindowState = [System.Windows.Forms.FormWindowState]::Normal
        $script:SetupForm.Activate()
        Begin-SetupWork
        return
    }
    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'تثبيت مزامنة بصمة كيلاني'
    $form.ClientSize = New-Object System.Drawing.Size(640, 620)
    $form.AutoScroll = $true
    $form.AutoScaleMode = [System.Windows.Forms.AutoScaleMode]::Dpi
    $form.MinimumSize = New-Object System.Drawing.Size(560, 560)
    $form.StartPosition = 'CenterScreen'
    $form.Font = New-ArabicFont 13
    $form.TopMost = $true
    Set-Rtl $form

    $title = New-Object System.Windows.Forms.Label
    $title.Text = 'تثبيت مزامنة بصمة كيلاني'
    $title.Font = New-ArabicFont 20 $true
    $title.AutoSize = $true
    $title.Location = New-Object System.Drawing.Point(20, 15)
    $form.Controls.Add($title)

    $versionLabel = New-Object System.Windows.Forms.Label
    $versionLabel.Text = 'إصدار ' + $script:AppVersion + ' — نافذة عربية وأيقونة في شريط المهام'
    $versionLabel.AutoSize = $true
    $versionLabel.Location = New-Object System.Drawing.Point(20, 58)
    $form.Controls.Add($versionLabel)

    $script:SetupStepLabel = New-Object System.Windows.Forms.Label
    Set-ControlText $script:SetupStepLabel ('خطوة 1 من 6: بنبدأ...')
    $script:SetupStepLabel.Font = New-ArabicFont 15 $true
    $script:SetupStepLabel.AutoSize = $false
    $script:SetupStepLabel.Size = New-Object System.Drawing.Size(580, 55)
    $script:SetupStepLabel.Location = New-Object System.Drawing.Point(20, 95)
    $form.Controls.Add($script:SetupStepLabel)

    $script:SetupProgress = New-Object System.Windows.Forms.ProgressBar
    $script:SetupProgress.Minimum = 0
    $script:SetupProgress.Maximum = 100
    $script:SetupProgress.Value = 5
    $script:SetupProgress.Size = New-Object System.Drawing.Size(580, 22)
    $script:SetupProgress.Location = New-Object System.Drawing.Point(20, 155)
    $form.Controls.Add($script:SetupProgress)

    $codeTitle = New-Object System.Windows.Forms.Label
    $codeTitle.Text = 'كود الربط'
    $codeTitle.Font = New-ArabicFont 15 $true
    $codeTitle.AutoSize = $true
    $codeTitle.Location = New-Object System.Drawing.Point(20, 195)
    $form.Controls.Add($codeTitle)

    $script:SetupCodeLabel = New-Object System.Windows.Forms.Label
    Set-ControlText $script:SetupCodeLabel ('------')
    $script:PairLinesSeen = 0
    $script:PairCodeSeen = ''
    $script:CodeExpiresAt = $null
    $script:SetupCodeLabel.Font = New-Object System.Drawing.Font('Consolas', 44, [System.Drawing.FontStyle]::Bold)
    $script:SetupCodeLabel.AutoSize = $false
    $script:SetupCodeLabel.Size = New-Object System.Drawing.Size(580, 80)
    $script:SetupCodeLabel.Location = New-Object System.Drawing.Point(20, 225)
    $script:SetupCodeLabel.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
    $script:SetupCodeLabel.BackColor = [System.Drawing.Color]::FromArgb(238, 246, 241)
    $form.Controls.Add($script:SetupCodeLabel)

    $script:SetupCountdownLabel = New-Object System.Windows.Forms.Label
    Set-ControlText $script:SetupCountdownLabel ('')
    $script:SetupCountdownLabel.AutoSize = $true
    $script:SetupCountdownLabel.Location = New-Object System.Drawing.Point(20, 312)
    $form.Controls.Add($script:SetupCountdownLabel)

    $script:SetupHintLabel = New-Object System.Windows.Forms.Label
    Set-ControlText $script:SetupHintLabel ('الربط هيبدأ لوحده، من غير Enter ومن غير أسئلة.')
    $script:SetupHintLabel.AutoSize = $false
    $script:SetupHintLabel.Size = New-Object System.Drawing.Size(580, 65)
    $script:SetupHintLabel.Location = New-Object System.Drawing.Point(20, 342)
    $form.Controls.Add($script:SetupHintLabel)

    $script:DevicePanel = New-Object System.Windows.Forms.Panel
    $script:DevicePanel.Size = New-Object System.Drawing.Size(580, 95)
    $script:DevicePanel.Location = New-Object System.Drawing.Point(20, 405)
    $script:DevicePanel.Visible = $false
    Set-Rtl $script:DevicePanel

    $ipLabel = New-Object System.Windows.Forms.Label
    $ipLabel.Text = 'عنوان الجهاز'
    $ipLabel.AutoSize = $true
    $ipLabel.Location = New-Object System.Drawing.Point(0, 5)
    $script:DevicePanel.Controls.Add($ipLabel)

    $script:DeviceIpBox = New-Object System.Windows.Forms.TextBox
    $script:DeviceIpBox.Text = '192.168.1.162'
    $script:DeviceIpBox.Size = New-Object System.Drawing.Size(170, 32)
    $script:DeviceIpBox.Location = New-Object System.Drawing.Point(0, 35)
    $script:DevicePanel.Controls.Add($script:DeviceIpBox)

    $passLabel = New-Object System.Windows.Forms.Label
    $passLabel.Text = 'كلمة سر الجهاز'
    $passLabel.AutoSize = $true
    $passLabel.Location = New-Object System.Drawing.Point(200, 5)
    $script:DevicePanel.Controls.Add($passLabel)

    $script:DevicePassBox = New-Object System.Windows.Forms.TextBox
    $script:DevicePassBox.UseSystemPasswordChar = $true
    $script:DevicePassBox.Size = New-Object System.Drawing.Size(190, 32)
    $script:DevicePassBox.Location = New-Object System.Drawing.Point(200, 35)
    $script:DevicePanel.Controls.Add($script:DevicePassBox)

    $continueButton = New-Object System.Windows.Forms.Button
    $script:ContinueButton = $continueButton
    $continueButton.Text = 'متابعة'
    $continueButton.Size = New-Object System.Drawing.Size(130, 38)
    $continueButton.Location = New-Object System.Drawing.Point(420, 30)
    $continueButton.Add_Click({
        $ip = $script:DeviceIpBox.Text.Trim()
        $pass = $script:DevicePassBox.Text
        if (-not (Test-IPv4 $ip)) { Set-SetupError 'عنوان الجهاز مش مظبوط، المفروض 4 أرقام بينهم نقط زي 192.168.1.162.' $false; return }
        if (-not $pass) { Set-SetupError 'اكتب كلمة سر الجهاز مرة واحدة.' $false; return }
        $script:DeviceIp = $ip
        $script:DevicePass = $pass
        if ($script:DevicePanel) { $script:DevicePanel.Visible = $false; if ($script:SetupForm) { $script:SetupForm.AcceptButton = $null } }
        Set-ControlText $script:SetupErrorLabel ('')
        if ($script:AfterDeviceData -eq 'retry-test') {
            $envMap = Read-EnvFile $EnvPath
            Write-EnvFile ([string]$envMap['DEVICE_TOKEN'])
            Test-DeviceAndFinish
        } else {
            Start-PairingProcess
        }
    })
    $script:DeviceIpBox.RightToLeft = [System.Windows.Forms.RightToLeft]::No
    $script:DevicePassBox.RightToLeft = [System.Windows.Forms.RightToLeft]::No
    $script:DevicePanel.Controls.Add($continueButton)
    $form.Controls.Add($script:DevicePanel)

    $script:SetupErrorLabel = New-Object System.Windows.Forms.Label
    Set-ControlText $script:SetupErrorLabel ('')
    $script:SetupErrorLabel.ForeColor = [System.Drawing.Color]::DarkRed
    $script:SetupErrorLabel.AutoSize = $false
    $script:SetupErrorLabel.Size = New-Object System.Drawing.Size(580, 60)
    $script:SetupErrorLabel.Location = New-Object System.Drawing.Point(20, 500)
    $form.Controls.Add($script:SetupErrorLabel)

    $script:SetupRetryButton = New-Object System.Windows.Forms.Button
    $script:SetupRetryButton.Text = 'إعادة المحاولة'
    $script:SetupRetryButton.Size = New-Object System.Drawing.Size(170, 42)
    $script:SetupRetryButton.Location = New-Object System.Drawing.Point(20, 555)
    $script:SetupRetryButton.Visible = $false
    $script:SetupRetryButton.Add_Click({
        $script:PairAttempt = 0
        Set-ControlText $script:SetupErrorLabel ('')
        $script:SetupRetryButton.Visible = $false
        Begin-SetupWork
    })
    $form.Controls.Add($script:SetupRetryButton)

    $closeButton = New-Object System.Windows.Forms.Button
    $closeButton.Text = 'إغلاق'
    $closeButton.Size = New-Object System.Drawing.Size(130, 42)
    $closeButton.Location = New-Object System.Drawing.Point(470, 555)
    $closeButton.Add_Click({
        if ($script:PairProcess -and -not $script:PairProcess.HasExited) {
            try { Stop-Process -Id $script:PairProcess.Id -Force } catch { }
        }
        $script:SetupForm.Hide()
        if (-not $script:NotifyIcon) { [System.Windows.Forms.Application]::Exit() }
    })
    $form.Controls.Add($closeButton)

    $form.Add_FormClosing({
        param($sender, $e)
        if (-not $script:Exiting -and -not $script:NotifyIcon) {
            $e.Cancel = $true
            if ($script:PairProcess -and -not $script:PairProcess.HasExited) {
                try { Stop-Process -Id $script:PairProcess.Id -Force } catch { }
            }
            if ($script:PairTimer) { $script:PairTimer.Stop() }
            $script:SetupForm.Hide()
            [System.Windows.Forms.Application]::Exit()
        } elseif (-not $script:Exiting) {
            $e.Cancel = $true
            $script:SetupForm.Hide()
        }
    })

    $script:PairTimer = New-Object System.Windows.Forms.Timer
    $script:PairTimer.Interval = 500
    $script:PairTimer.Add_Tick({ Poll-Pairing })

    $script:SetupForm = $form
    $form.Add_Shown({
        try { [System.IO.File]::WriteAllText((Join-Path $InstallDir 'ready.flag'), (Get-Date).ToString('o')) } catch { }
        $script:SetupStartTimer = New-Object System.Windows.Forms.Timer
        $script:SetupStartTimer.Interval = 300
        $script:SetupStartTimer.Add_Tick({
            $script:SetupStartTimer.Stop()
            Begin-SetupWork
        })
        $script:SetupStartTimer.Start()
    })
    $form.Show()
    $form.Activate()
}

try {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    $createdNew = $false
    $script:Mutex = New-Object System.Threading.Mutex($true, 'Local\KelanyFingerprintSyncTray', [ref]$createdNew)
    $script:OwnsMutex = $createdNew
    if (-not $createdNew -and -not $Setup -and -not $Reconfigure) {
        if ($ShowStatus) { [System.IO.File]::WriteAllText($ShowFlagPath, (Get-Date).ToString('o')) }
        exit 0
    }
    if (-not $createdNew -and ($Setup -or $Reconfigure)) { $script:OwnsMutex = $false }
    [void](Ensure-InstallDirWritable)
    foreach ($stray in @('NODE_OPTIONS', 'NODE_PATH')) {
        if (Test-Path ('Env:' + $stray)) { Remove-Item ('Env:' + $stray) -ErrorAction SilentlyContinue }
    }
    try { [Environment]::SetEnvironmentVariable('KELANY_SYNC_HOME', $InstallDir, 'Process') } catch { }
    $script:NodePath = Find-NodePath
    try {
        [System.Windows.Forms.Application]::add_ThreadException({
            param($sender, $e)
            try {
                if ($script:SetupForm -and -not $script:SetupForm.IsDisposed) {
                    Set-SetupError ('حصل خطأ في الواجهة: ' + $e.Exception.Message + ' دوس إعادة المحاولة.')
                } else {
                    [System.Windows.Forms.MessageBox]::Show('حصل خطأ في مزامنة بصمة كيلاني: ' + $e.Exception.Message + ' شغّل setup.bat مرة واحدة.', 'مزامنة بصمة كيلاني') | Out-Null
                }
            } catch { }
        })
    } catch { }


    if ($Setup -or $Reconfigure -or -not $script:NodePath) {
        Show-SetupForm
    } elseif ($Tray -or $ShowStatus) {
        if (Test-Path $EnvPath) {
            Start-Tray
            if ($ShowStatus) { Show-StatusForm }
        } else {
            Show-SetupForm
        }
    } else {
        if (Test-Path $EnvPath) {
            Start-Tray
            Show-StatusForm
        } else {
            Show-SetupForm
        }
    }
    [System.Windows.Forms.Application]::Run()
} catch {
    try {
        [System.Windows.Forms.MessageBox]::Show('حصل خطأ في مزامنة بصمة كيلاني: ' + $_.Exception.Message + ' ابعت لقطة الشاشة دي بس.', 'مزامنة بصمة كيلاني') | Out-Null
    } catch { }
    exit 1
}
