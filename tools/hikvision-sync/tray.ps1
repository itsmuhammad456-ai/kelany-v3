# Kelany fingerprint sync — Arabic RTL setup + tray icon.
# Windows PowerShell 5.1 / WinForms. No console window in normal use:
# setup is a real Arabic window (cmd mangles Arabic), and after pairing
# the 30-second sync lives behind a tray icon by the clock.
# NOTE: keep this file UTF-8 WITH BOM + CRLF for PowerShell 5.1 Arabic.

param(
    [switch]$Setup,
    [switch]$Tray,
    [switch]$ShowStatus,
    [switch]$Reconfigure
)

$ErrorActionPreference = 'Stop'
$script:AppVersion = '2026-12-29.5'
$KelanyUrl = 'https://kelany-v3.vercel.app'
$InstallDir = Join-Path $env:LOCALAPPDATA 'KelanyFingerprintSync'
$EnvPath = Join-Path $InstallDir '.env'
$StatusPath = Join-Path $InstallDir 'status.json'
$ShowFlagPath = Join-Path $InstallDir 'show-status.flag'
$TaskName = 'مزامنة بصمة كيلاني'
$ShortcutName = 'مزامنة بصمة كيلاني.lnk'
$StrayNames = @('DEVICE_IP', 'DEVICE_USER', 'DEVICE_PASS', 'DEVICE_TOKEN', 'KELANY_URL', 'POLL_SECONDS')
$SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $SourceDir) { $SourceDir = (Get-Location).Path }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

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
    return $map
}

function Test-IPv4([string]$Value) {
    if ($Value -notmatch '^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$') { return $false }
    foreach ($part in $Value.Split('.')) { if ([int]$part -gt 255) { return $false } }
    return $true
}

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
        if ($time -gt $bestTime) { $bestTime = $time; $best = $map }
    }
    return $best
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

function Stop-OldCopies {
    $ancestorIds = Get-AncestorIds
    $pattern = '(?i)(KelanyFingerprintSync\\(sync\.mjs|tray\.ps1)|hikvision-sync\\sync\.mjs|kelany-fingerprint-sync[^\"]*\\sync\.mjs)'
    try {
        $processes = Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
            $_.Name -match '^(node|powershell|cmd)\.exe$' -and
            $_.CommandLine -match $pattern -and
            $_.CommandLine -notmatch '(?i)(-Setup|-Reconfigure|setup\.(ps1|bat))' -and
            -not $ancestorIds.ContainsKey([int]$_.ProcessId)
        }
        foreach ($proc in $processes) {
            try {
                Stop-Process -Id ([int]$proc.ProcessId) -Force -ErrorAction Stop
                try { (Get-Process -Id ([int]$proc.ProcessId) -ErrorAction Stop).WaitForExit(5000) | Out-Null } catch { }
            } catch { }
        }
    } catch { }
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
                try { Stop-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -ErrorAction SilentlyContinue } catch { }
                try { Unregister-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -Confirm:$false -ErrorAction Stop } catch { }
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
                if ($isOurs) { try { Remove-Item $lnk.FullName -Force -ErrorAction Stop } catch { } }
            }
        }
    } catch { }
    foreach ($name in $StrayNames) {
        try { [Environment]::SetEnvironmentVariable($name, $null, 'User') } catch { }
        if (Test-Path ('Env:' + $name)) { Remove-Item ('Env:' + $name) -ErrorAction SilentlyContinue }
    }
}

function Install-FixedCopy {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    foreach ($file in @('sync.mjs', 'setup.ps1', 'setup.bat', 'tray.ps1', 'README.md', '.env.example')) {
        $from = Join-Path $SourceDir $file
        $to = Join-Path $InstallDir $file
        if ((Test-Path $from) -and ($from -ne $to)) { Copy-Item $from $to -Force }
    }
}

function Write-EnvFile([string]$Token) {
    $lines = @(
        '# مزامنة بصمة كيلاني - فيه أسرار: ما تبعتوش لحد.',
        ('DEVICE_IP=' + $script:DeviceIp),
        ('DEVICE_USER="' + $script:DeviceUser + '"'),
        ('DEVICE_PASS="' + $script:DevicePass + '"'),
        ('KELANY_URL=' + $KelanyUrl),
        ('DEVICE_TOKEN=' + $Token),
        'POLL_SECONDS=30'
    )
    if ($script:Candidate -and [string]$script:Candidate['GRANTED_MINORS']) { $lines += ('GRANTED_MINORS=' + [string]$script:Candidate['GRANTED_MINORS']) }
    if ($script:Candidate -and [string]$script:Candidate['FAILED_MINORS']) { $lines += ('FAILED_MINORS=' + [string]$script:Candidate['FAILED_MINORS']) }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($EnvPath, (($lines -join "`n") + "`n"), $utf8NoBom)
}

function Invoke-NodeMode([string]$Mode, [int]$TimeoutSeconds = 45) {
    $outPath = Join-Path $InstallDir ('node-' + $Mode.Trim('-') + '.log')
    $errPath = Join-Path $InstallDir ('node-' + $Mode.Trim('-') + '.err.log')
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
    $icon = [System.Drawing.Icon]::FromHandle($bitmap.GetHicon())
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
    if (-not (Test-Path $EnvPath)) { return $false }
    $stamp = Get-Date -Format 'yyyyMMddHHmmss'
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
    if (-not $running -and $script:NotifyIcon -and (Test-Path $EnvPath) -and -not $script:Exiting) {
        if (-not $script:SyncRestartAfter -or (Get-Date) -ge $script:SyncRestartAfter) {
            if ($script:SyncRestartCount -lt 10) {
                $script:SyncRestartCount += 1
                $script:SyncRestartAfter = (Get-Date).AddSeconds([Math]::Min(120, 5 * $script:SyncRestartCount))
                [void](Start-SyncChild)
                $running = $script:SyncProcess -and -not $script:SyncProcess.HasExited
            }
        }
    }
    $stale = $false
    if ($status -and $status.lastSyncAt) {
        try { $stale = ((Get-Date) - ([DateTime]::Parse([string]$status.lastSyncAt)).ToLocalTime()).TotalSeconds -gt 120 } catch { }
    }
    $stateText = 'واقفة'
    $iconState = 'stopped'
    if ($running -and $status -and $status.state -eq 'running' -and -not $stale) { $stateText = 'شغالة — بتقرأ البصمات كل 30 ثانية'; $iconState = 'ok' }
    elseif ($running -and $stale) { $stateText = 'متأخرة — آخر مزامنة من أكثر من دقيقتين'; $iconState = 'error' }
    elseif ($running) { $stateText = 'شغالة — مستنية أول مزامنة'; $iconState = 'ok' }
    elseif ($status -and $status.state -eq 'auth-error') { $stateText = 'واقفة — الربط محتاج يتجدد من setup.bat'; $iconState = 'error' }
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
            if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
            Set-ControlText $script:NotifyIcon ($tip)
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
    $startButton.Add_Click({ [void](Start-SyncChild); Update-StatusForm })
    $form.Controls.Add($startButton)

    $stopButton = New-Object System.Windows.Forms.Button
    $stopButton.Text = 'إيقاف المزامنة'
    $stopButton.Size = New-Object System.Drawing.Size(140, 42)
    $stopButton.Location = New-Object System.Drawing.Point(175, 285)
    $stopButton.Add_Click({ Stop-SyncChild; Update-StatusForm })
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

function Start-Tray {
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
        $startItem.Add_Click({ [void](Start-SyncChild); Update-StatusForm })
        $stopItem = $menu.Items.Add('إيقاف المزامنة')
        $stopItem.Add_Click({ Stop-SyncChild; Update-StatusForm })
        $exitItem = $menu.Items.Add('خروج')
        $exitItem.Add_Click({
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
                try { Remove-Item $ShowFlagPath -Force } catch { }
                Show-StatusForm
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
    $shell = New-Object -ComObject WScript.Shell
    foreach ($entry in @(
        @{ Folder = [Environment]::GetFolderPath('Desktop'); Mode = '-ShowStatus' }
    )) {
        if (-not $entry.Folder) { continue }
        $shortcut = $shell.CreateShortcut((Join-Path $entry.Folder $ShortcutName))
        $shortcut.TargetPath = $psPath
        $shortcut.Arguments = '-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $trayPath + '" ' + $entry.Mode
        $shortcut.WorkingDirectory = $InstallDir
        $shortcut.WindowStyle = 7
        $shortcut.IconLocation = $script:NodePath + ',0'
        $shortcut.Description = 'مزامنة بصمة كيلاني'
        $shortcut.Save()
    }
    try {
        $action = New-ScheduledTaskAction -Execute $psPath `
            -Argument ('-NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $trayPath + '" -Tray') `
            -WorkingDirectory $InstallDir
        $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
        $settings = New-ScheduledTaskSettingsSet -RestartCount 3 `
            -RestartInterval (New-TimeSpan -Minutes 1) `
            -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
            -StartWhenAvailable -MultipleInstances IgnoreNew `
            -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
        $principal = New-ScheduledTaskPrincipal -UserId $currentUser `
            -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName $TaskName `
            -Description 'مزامنة بصمات جهاز الحضور مع كيلاني - أيقونة في شريط المهام' `
            -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
    } catch { }
}

# ---------- Setup window ----------
function Set-SetupStep([int]$Step, [string]$Message) {
    Set-ControlText $script:SetupStepLabel ('خطوة ' + $Step + ' من 6: ' + $Message)
    if ($script:SetupProgress) { try { $script:SetupProgress.Value = [Math]::Min(100, [Math]::Max(0, $Step * 16)) } catch { } }
    if ($script:SetupForm -and -not $script:SetupForm.IsDisposed) { try { $script:SetupForm.Refresh() } catch { } }
}

function Set-SetupError([string]$Message, [bool]$ShowRetry = $true) {
    Set-ControlText $script:SetupErrorLabel ($Message)
    if ($script:SetupRetryButton) { try { $script:SetupRetryButton.Visible = $ShowRetry } catch { } }
    if ($script:SetupForm -and -not $script:SetupForm.IsDisposed) { try { $script:SetupForm.Refresh() } catch { } }
}

function Start-PairingProcess {
    if (-not (Test-IPv4 $script:DeviceIp) -or -not $script:DevicePass) {
        if ($script:DevicePanel) { $script:DevicePanel.Visible = $true }
        Set-SetupError 'اكتب عنوان جهاز البصمة وكلمة سره الأول.' $false
        return
    }
    if ($script:PairProcess -and -not $script:PairProcess.HasExited) {
        try { Stop-Process -Id $script:PairProcess.Id -Force; $script:PairProcess.WaitForExit(5000) | Out-Null } catch { }
    }
    $script:PairStartedAt = Get-Date
    Set-ControlText $script:SetupErrorLabel ('')
    if ($script:SetupRetryButton) { $script:SetupRetryButton.Visible = $false }
    Set-ControlText $script:SetupCodeLabel ('------')
    $script:PairTokenPath = Join-Path $InstallDir '.pairing-token.tmp'
    $script:PairOutputPath = Join-Path $InstallDir 'pairing-output.log'
    $script:PairErrorPath = Join-Path $InstallDir 'pairing-error.log'
    foreach ($path in @($script:PairTokenPath, $script:PairOutputPath, $script:PairErrorPath)) {
        if (Test-Path $path) { Remove-Item $path -Force -ErrorAction SilentlyContinue }
    }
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
    Set-SetupStep 6 'بنشغّل أيقونة المزامنة في شريط المهام...'
    try { Create-ShortcutsAndTask } catch { Set-ControlText $script:SetupHintLabel 'المزامنة هتشتغل من الأيقونة، بس اختصار سطح المكتب أو مهمة التشغيل ما اتعملوش.' }
    Start-Tray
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
    Remove-Item $script:PairTokenPath -Force -ErrorAction SilentlyContinue
    if ($token -notmatch '^kdev_[A-Za-z0-9_-]{43}$') {
        Set-ControlText $script:SetupHintLabel ('الرمز المحفوظ مش سليم، هنطلع كود ربط جديد لوحدنا...')
        Start-PairingProcess
        return
    }
    Write-EnvFile $token
    $token = $null
    Set-SetupStep 6 'بنتأكد إن المصادقة وجهاز البصمة شغالين...'
    $verify = Invoke-NodeMode '--verify-auth' 30
    if ($verify.Output -notmatch 'المصادقة ناجحة') {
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

function Test-DeviceAndFinish {
    $test = Invoke-NodeMode '--once' 60
    if ($test.Output -match 'كيلاني: جديد') {
        Finish-SetupSuccess
        return
    }
    if ($test.Output -match 'الجهاز رفض الدخول') {
        Set-ControlText $script:SetupHintLabel ('جهاز البصمة رفض كلمة السر المحفوظة. اكتبها مرة واحدة في الخانة اللي ظهرت ودوس متابعة.')
        if ($script:DevicePanel) { $script:DevicePanel.Visible = $true }
        Set-ControlText $script:DevicePassBox ('')
        $script:AfterDeviceData = 'retry-test'
        return
    }
    Set-SetupError ('تجربة جهاز البصمة ما نجحتش، فمش هنقول إن المزامنة شغالة. ' + $test.Output)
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
                        }
                        if ($script:SetupForm) { try { $script:SetupForm.TopMost = $false } catch { } }
                        Set-SetupStep 5 'اكتب الكود الكبير ده في كيلاني: الحضور والانصراف، أجهزة الحضور، ربط بكود قصير.'
                    } elseif ($event.type -eq 'retry') {
                        Set-ControlText $script:SetupHintLabel ([string]$event.messageAr)
                    } elseif ($event.type -eq 'error') {
                        Set-SetupError ([string]$event.messageAr)
                    } elseif ($event.type -eq 'paired') {
                        $script:PairSucceeded = $true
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
            if (-not (Get-ControlText $script:SetupErrorLabel)) {
                Set-SetupError ('الربط وقف بخطأ واضح: ' + $detail + ' دوس إعادة المحاولة، هيطلع كود جديد لوحده.')
            }
        }
    }
}

function Begin-SetupWork {
    try {
        Set-SetupStep 1 'بنوقف كل نسخ المزامنة القديمة عشان ما تتنازعش...'
        Stop-OldCopies
        Start-Sleep -Milliseconds 700
        if (-not $script:OwnsMutex -and $script:Mutex) {
            for ($i = 0; $i -lt 40 -and -not $script:OwnsMutex; $i++) {
                try { $script:OwnsMutex = $script:Mutex.WaitOne(0) }
                catch [System.Threading.AbandonedMutexException] { $script:OwnsMutex = $true }
                if (-not $script:OwnsMutex) { Start-Sleep -Milliseconds 250; $script:SetupForm.Refresh() }
            }
            if (-not $script:OwnsMutex) {
                Set-SetupError 'في نسخة مزامنة قديمة لسه مفتوحة ومش راضية تقفل. اقفل أيقونتها من شريط المهام وبعدين دوس إعادة المحاولة.'
                return
            }
        }
        Set-SetupStep 2 'بنثبت نسخة واحدة في مكان ثابت...'
        Install-FixedCopy
        Set-SetupStep 3 'بندور على بيانات جهاز البصمة المحفوظة...'
        if (-not $Reconfigure) { $script:Candidate = Find-CandidateEnv }
        if ($script:Candidate) {
            $script:DeviceIp = [string]$script:Candidate['DEVICE_IP']
            if ([string]$script:Candidate['DEVICE_USER']) { $script:DeviceUser = [string]$script:Candidate['DEVICE_USER'] }
            $script:DevicePass = [string]$script:Candidate['DEVICE_PASS']
            Set-ControlText $script:SetupHintLabel ('لقينا بيانات الجهاز (' + $script:DeviceIp + ')، هنكمل لوحدنا من غير أسئلة.')
            $leftoverToken = Join-Path $InstallDir '.pairing-token.tmp'
            if (Test-Path $leftoverToken) {
                # A previous run paired on the server but died before
                # consuming the token: reuse it, no new code needed.
                $script:PairTokenPath = $leftoverToken
                Set-SetupStep 6 'لقينا ربط سابق معتمد، بنتأكد إن كل حاجة شغالة...'
                Complete-Pairing
            } else {
                Start-PairingProcess
            }
        } else {
            Set-ControlText $script:SetupHintLabel ('اكتب بيانات جهاز البصمة مرة واحدة، وبعدها الربط هيبدأ لوحده.')
            if ($script:DevicePanel) { $script:DevicePanel.Visible = $true }
            $script:AfterDeviceData = 'pair'
        }
    } catch {
        Set-SetupError ('حصل خطأ أثناء التثبيت: ' + $_.Exception.Message + ' ابعت لقطة الشاشة دي بس.')
    }
}

function Show-SetupForm {
    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'تثبيت مزامنة بصمة كيلاني'
    $form.ClientSize = New-Object System.Drawing.Size(640, 620)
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
        if ($script:DevicePanel) { $script:DevicePanel.Visible = $false }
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
    $form.AcceptButton = $continueButton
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
        if ($script:DeviceIp -and $script:DevicePass) { Start-PairingProcess } else { Begin-SetupWork }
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
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        [System.Windows.Forms.MessageBox]::Show('Node.js مش متثبت على الكمبيوتر ده، والمزامنة محتاجاه. ثبّت نسخة LTS من nodejs.org وبعدين شغّل setup.bat مرة واحدة.', 'مزامنة بصمة كيلاني') | Out-Null
        exit 1
    }
    $script:NodePath = $nodeCmd.Source
    $nodeVersion = [string](& $script:NodePath --version)
    if ($nodeVersion -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 18) {
        [System.Windows.Forms.MessageBox]::Show('نسخة Node.js اللي عندك قديمة: ' + $nodeVersion + '. ثبّت نسخة LTS أحدث وبعدين شغّل setup.bat مرة واحدة.', 'مزامنة بصمة كيلاني') | Out-Null
        exit 1
    }


    if ($Setup -or $Reconfigure) {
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
