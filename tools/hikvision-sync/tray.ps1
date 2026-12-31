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
$script:AppVersion = '2026-12-31.1'
$KelanyUrl = 'https://kelany-v3.vercel.app'
$InstallBase = $env:LOCALAPPDATA
if (-not $InstallBase) { $InstallBase = $env:USERPROFILE }
if (-not $InstallBase) { $InstallBase = $env:TEMP }
$InstallDir = if ($SyncHome) { $SyncHome } else { Join-Path $InstallBase 'KelanyFingerprintSync' }
$EnvPath = Join-Path $InstallDir '.env'
$StatusPath = Join-Path $InstallDir 'status.json'
$ShowFlagPath = Join-Path $InstallDir 'show-status.flag'
$StopFlagPath = Join-Path $InstallDir 'stop.flag'
$StopShortcutName = 'إيقاف مزامنة بصمة كيلاني.lnk'
$TaskName = 'مزامنة بصمة كيلاني'
$ShortcutName = 'مزامنة بصمة كيلاني.lnk'
$StrayNames = @('DEVICE_IP', 'DEVICE_USER', 'DEVICE_PASS', 'DEVICE_TOKEN', 'KELANY_URL', 'POLL_SECONDS', 'KELANY_SYNC_HOME', 'NODE_OPTIONS', 'NODE_PATH')
$SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $SourceDir) { $SourceDir = (Get-Location).Path }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {
    [System.Windows.Forms.MessageBox]::Show('تمنع سياسة نظام التشغيل على هذا الجهاز تشغيل برنامج مزامنة بصمة كيلاني تشغيلًا كاملًا. اسمح للبرنامج في سياسة نظام التشغيل أو في برنامج الحماية، ثم شغّل ملف بدء التثبيت مرة واحدة.', 'مزامنة بصمة كيلاني') | Out-Null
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
$script:SyncRestartWindowStart = $null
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
$script:TrayTimer = $null
$script:Exiting = $false
$script:EnvCommitted = $false
$script:CommittedDeviceIp = ''
$script:DaemonConfigStale = $false
$script:WatcherEnsured = $false
$script:UiErrorHandling = $false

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

function Test-ControlAlive($Control) {
    if (-not $Control) { return $false }
    try {
        if ($Control.PSObject.Properties['IsDisposed'] -and $Control.IsDisposed) { return $false }
        return $true
    } catch { return $false }
}

function Set-ControlVisible($Control, [bool]$Visible) {
    if (-not (Test-ControlAlive $Control)) { return }
    try {
        if ($Control.PSObject.Properties['Visible']) { $Control.Visible = $Visible }
    } catch { }
}

function Set-ControlEnabled($Control, [bool]$Enabled) {
    if (-not (Test-ControlAlive $Control)) { return }
    try {
        if ($Control.PSObject.Properties['Enabled']) { $Control.Enabled = $Enabled }
    } catch { }
}

function Show-ControlSafely($Control) {
    if (-not (Test-ControlAlive $Control)) { return $false }
    try {
        if ($Control.PSObject.Properties['WindowState']) {
            $Control.WindowState = [System.Windows.Forms.FormWindowState]::Normal
        }
        $Control.Show()
        try { $Control.Activate() } catch { }
        return $true
    } catch { return $false }
}

function Hide-ControlSafely($Control) {
    if (-not (Test-ControlAlive $Control)) { return }
    try { $Control.Hide() } catch { }
}

function Refresh-ControlSafely($Control) {
    if (-not (Test-ControlAlive $Control)) { return }
    try { $Control.Refresh() } catch { }
}

function Focus-ControlSafely($Control) {
    if (-not (Test-ControlAlive $Control)) { return }
    try { [void]$Control.Focus() } catch { }
}

function Set-FormAcceptButtonSafely($Form, $Button) {
    if (-not (Test-ControlAlive $Form)) { return }
    try {
        if ($Button -and -not (Test-ControlAlive $Button)) { return }
        $Form.AcceptButton = $Button
    } catch { }
}

function Set-ProgressValueSafely($Control, [int]$Value) {
    if (-not (Test-ControlAlive $Control)) { return }
    try { $Control.Value = [Math]::Min(100, [Math]::Max(0, $Value)) } catch { }
}

function Stop-TimerSafely($Timer, [bool]$Dispose = $true) {
    # Always work through a local reference. A timer handler must
    # never dereference a script variable that another path may
    # already have cleared.
    $localTimer = $Timer
    if (-not $localTimer) { return }
    try { $localTimer.Stop() } catch { }
    if ($Dispose) {
        try { $localTimer.Dispose() } catch { }
    }
}

function Stop-ScriptTimer([string]$Name, [bool]$Dispose = $true) {
    $localTimer = $null
    try {
        $variable = Get-Variable -Name $Name -Scope Script -ErrorAction SilentlyContinue
        if ($variable) { $localTimer = $variable.Value }
    } catch { }
    # Stop and dispose BEFORE clearing the script reference, so no
    # queued tick can later run against a null-valued expression.
    Stop-TimerSafely $localTimer $Dispose
    try { Set-Variable -Name $Name -Scope Script -Value $null } catch { }
}

function Complete-OneShotTimer($Sender, [string]$Name) {
    $localTimer = $Sender
    Stop-TimerSafely $localTimer $true
    try {
        $variable = Get-Variable -Name $Name -Scope Script -ErrorAction SilentlyContinue
        if ($variable -and [object]::ReferenceEquals($variable.Value, $localTimer)) {
            Set-Variable -Name $Name -Scope Script -Value $null
        }
    } catch { }
}

function Start-TimerSafely($Timer) {
    $localTimer = $Timer
    if (-not $localTimer) { return $false }
    try {
        if ($localTimer.PSObject.Properties['IsDisposed'] -and $localTimer.IsDisposed) { return $false }
        $localTimer.Start()
        return $true
    } catch { return $false }
}

function Write-TechnicalDiagnostic([string]$Context, $Detail) {
    # Original technical text belongs in the log only. Secrets are
    # redacted even there; the visible UI receives Arabic text.
    try {
        if (-not (Test-Path $InstallDir)) {
            New-Item -ItemType Directory -Path $InstallDir -Force -ErrorAction SilentlyContinue | Out-Null
        }
        $text = ''
        if ($Detail -is [System.Exception]) {
            $text = $Detail.GetType().FullName + ': ' + $Detail.Message
            if ($Detail.StackTrace) { $text += "`r`n" + $Detail.StackTrace }
        } elseif ($Detail) {
            $text = [string]$Detail
        }
        $text = $text -replace 'kdev_[A-Za-z0-9_-]+', '[محذوف من السجل]'
        $text = $text -replace '(?i)(DEVICE_PASS|DEVICE_TOKEN|password|token)\s*=\s*\S+', '$1=[محذوف من السجل]'
        $path = Join-Path $InstallDir 'reception-diagnostics.log'
        $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' [' + $Context + '] ' + $text + "`r`n"
        [System.IO.File]::AppendAllText($path, $line, [System.Text.Encoding]::UTF8)
    } catch { }
}

function Get-ArabicDisplayText([string]$Text, [string]$Fallback) {
    if (-not $Text) { return $Fallback }
    $cleanLines = @()
    foreach ($line in @($Text -split "`r?`n")) {
        $trimmed = $line.Trim()
        if (-not $trimmed) { continue }
        if ($trimmed -match '^@@[A-Z_]+@@') { continue }
        $cleanLines += $trimmed
    }
    $clean = (($cleanLines -join ' ') -replace '\s+', ' ').Trim()
    if (-not $clean) { return $Fallback }
    if ($clean -notmatch '[\u0600-\u06FF]') { return $Fallback }
    # Arabic conjunctions attach directly to technical names in
    # Fusha (for example وSDK and وHTTP), so a leading \b never
    # matches there and used to erase the whole specific reason
    # (live KFP-UI-9379, 2026-12-30). Strip approved names with an
    # optional attached و/ف, while still rejecting raw English.
    $latinProbe = $clean -replace '(?i)(?<![A-Za-z])[وف]?(Hik-Connect|iVMS-4200|HCNetSDK\.dll|HTTP|HTTPS|ISAPI|ISUP|EHome|SDK|SADP|Node|PowerShell|MAC|DHCP|Wi-Fi|setup\.bat|sync\.mjs|tray\.ps1|isup-bridge\.ps1|sdk-bridge\.ps1|KelanyFingerprintSync|KFP-[A-Z]+-[0-9A-F]{4})(?![A-Za-z])', ''
    if ($latinProbe -match '[A-Za-z]') { return $Fallback }
    if ($clean -match '(^|\s)(مش|لسه|دلوقتي|عشان|لوحدنا|لوحده|لوحدها|دوس|ابعت|اتأكد|لقينا|شغالة|واقفة|خلاص|مفيش|عايز|كده|ده|دي|بس|هنعمل|هنعيد|هنشغل|هنطلع|هنفتح|هنحاول|هنقول|هنبطل|هنولد|هنكمل|بنعمل|بنتأكد|بندور|بنطلب|بنشغل|بنفحص|بنوقف|بنثبت|بنجرب|بنبدأ|ما\s+\w+ش)(\s|$|[،.؛:])') {
        return $Fallback
    }
    if ($clean.Length -gt 500) { $clean = $clean.Substring(0, 500).Trim() + '...' }
    return $clean
}

function ConvertTo-ArabicErrorMessage($ErrorValue, [string]$Fallback = 'حدث خطأ غير متوقع أثناء تنفيذ هذه الخطوة.') {
    $message = ''
    $typeName = ''
    if ($ErrorValue -is [System.Exception]) {
        $message = [string]$ErrorValue.Message
        $typeName = $ErrorValue.GetType().FullName
    } elseif ($ErrorValue) {
        $message = [string]$ErrorValue
    }
    $probe = $typeName + ' ' + $message
    if ($probe -match '(?i)null-valued|object reference not set|property .Text. cannot be found|cannot find property|method.*null') {
        return 'تعذر تحديث عنصر في نافذة التثبيت لأن العنصر لم يكن جاهزًا عند محاولة استخدامه.'
    }
    if ($probe -match '(?i)ObjectDisposed|disposed object|cannot access a disposed') {
        return 'تعذر تحديث عنصر في الواجهة لأن العنصر أُغلق قبل اكتمال العملية.'
    }
    if ($probe -match '(?i)cross-thread|thread.*not.*valid|InvokeRequired') {
        return 'تعذر تحديث الواجهة من مسار التنفيذ الحالي، لكن خدمة المزامنة لم تتوقف.'
    }

    if ($probe -match '(?i)EADDRINUSE|address already in use|port.*in use|only one usage of each socket') {
        return 'المنفذ اللازم لمستقبل البصمات مشغول ببرنامج آخر؛ ستستمر قراءة المتأخرات، وأغلق البرنامج الذي يستخدم المنفذ ثم اضغط «إعادة المحاولة».'
    }
    if ($probe -match '(?i)firewall|netfirewall|blocked by.*security|antivirus|defender') {
        return 'منع جدار الحماية أو مضاد الفيروسات برنامج المزامنة من الاتصال أو من فتح منفذ الاستقبال؛ ستستمر المحاولة تلقائيًا، واسمح لبرنامج المزامنة في إعدادات الأمان ثم اضغط «إعادة المحاولة».'
    }
    if ($probe -match '(?i)executionpolicy|running scripts is disabled|not digitally signed|powershell.*blocked') {
        return 'منعت سياسة تنفيذ PowerShell تشغيل ملف التثبيت؛ أعد تنزيل الحزمة كاملة وفك ضغطها ثم شغّل setup.bat من المجلد المفكوك.'
    }
    if ($probe -match '(?i)node.*not recognized|node.*not found|cannot find.*node|unsupported.*node|node.*version') {
        return 'برنامج تشغيل المزامنة Node غير مثبت أو نسخته قديمة؛ ثبّت الإصدار 18 أو أحدث ثم اضغط «إعادة المحاولة».'
    }
    if ($probe -match '(?i)DEVICE_SDK_MISSING|sdk.*missing|hcnetSDK.*not found|dll.*not found') {
        return 'لم تُعثر على مكتبة SDK الخاصة بهيكفيجن على هذا الحاسوب؛ ستستمر المحاولة عبر HTTPS وHTTP وقراءة المتأخرات.'
    }
    if ($probe -match '(?i)ISUP.*(missing|not found|unavailable|library)|HCEHome|HCISUP') {
        return 'مكتبة مستقبل ISUP غير مثبتة أو غير جاهزة على هذا الحاسوب؛ سيعمل دفع HTTP الفوري مع قراءة المتأخرات.'
    }
    if ($probe -match '(?i)DEVICE_LOCKED|account.*locked|locked.*account|قفل.*الحساب|الحساب.*مقفل') {
        return 'قفل جهاز البصمة الدخول مؤقتًا بعد محاولات غير ناجحة؛ توقف عن إدخال كلمة السر وانتظر فك القفل ثم اضغط «إعادة المحاولة».'
    }
    if ($probe -match '(?i)DEVICE_AUTH|401|403|unauthorized|authentication failed|password.*reject|كلمة السر.*مرفوض') {
        return 'رفض جهاز البصمة أو كيلاني بيانات المصادقة؛ تحقق من كلمة سر الجهاز أو أنشئ ربطًا جديدًا إذا كان رمز الجهاز مرفوضًا.'
    }
    if ($probe -match '(?i)certificate|CERT_|SELF_SIGNED|TLS|SSL') {
        return 'تعذر التحقق من شهادة الاتصال الآمن بجهاز البصمة؛ ستستمر المحاولة عبر الطرق البديلة وقراءة المتأخرات.'
    }
    if ($probe -match '(?i)SyntaxError|JSON|unexpected token|invalid.*response|بيانات غير مفهومة') {
        return 'وصلت بيانات غير مفهومة من الجهاز أو من كيلاني؛ ستُعاد المحاولة تلقائيًا دون فقدان البصمات المحفوظة.'
    }
    if ($probe -match '(?i)scheduled task|Register-ScheduledTask|shortcut|WScript\\.Shell') {
        return 'تعذر إنشاء اختصار بدء التشغيل أو مهمة المراقبة؛ تعمل خدمة المزامنة الآن، لكن أعد المحاولة لضمان عودتها بعد إعادة تشغيل الحاسوب.'
    }
    if ($probe -match '(?i)UnauthorizedAccess|access.*denied|permission denied|not authorized') {
        return 'رفض نظام التشغيل منح الإذن اللازم لإكمال هذه الخطوة.'
    }
    if ($probe -match '(?i)being used by another process|sharing violation|file.*locked|process cannot access the file') {
        return 'تعذر إكمال الخطوة لأن ملفًا لازمًا قيد الاستخدام في عملية أخرى.'
    }
    if ($probe -match '(?i)FileNotFound|DirectoryNotFound|could not find file|could not find a part of the path|path.*not found') {
        return 'تعذر إكمال الخطوة لأن ملفًا أو مجلدًا لازمًا غير موجود.'
    }
    if ($probe -match '(?i)not enough space|disk.*full|no space left') {
        return 'لا توجد مساحة كافية على القرص لإكمال هذه الخطوة.'
    }
    if ($probe -match '(?i)timed out|timeout|operation.*expired') {
        return 'انتهت مهلة الانتظار قبل وصول رد من الجهاز أو من كيلاني.'
    }
    if ($probe -match '(?i)network|host.*unreachable|connection.*refused|connection.*closed|name resolution|remote name could not be resolved') {
        return 'تعذر الاتصال بالجهاز أو بكيلاني بسبب مشكلة في الشبكة.'
    }
    if ($probe -match '(?i)OutOfMemory|insufficient memory') {
        return 'لا توجد ذاكرة كافية لإكمال هذه الخطوة.'
    }
    # A classified Arabic reason from sync/setup must survive even
    # if the display filter rejects a technical name or a word it
    # mistakes for dialect. Classify by meaning; never fall through
    # to a description-less message.
    if ($message -match 'قفل|مقفل|قافل الدخول') {
        return 'قفل جهاز البصمة الدخول مؤقتًا بعد محاولات غير ناجحة؛ توقف عن إدخال كلمة السر وانتظر فك القفل ثم اضغط «إعادة المحاولة».'
    }
    if ($message -match 'كلمة السر|المصادقة|رمز الجهاز|رفض الدخول|غير صحيحة') {
        return 'رفض جهاز البصمة أو كيلاني بيانات المصادقة؛ تحقق من كلمة سر الجهاز أو أنشئ ربطًا جديدًا إذا كان رمز الجهاز مرفوضًا.'
    }
    if ($message -match 'ISUP|EHome|Hik-Connect') {
        return 'لم يكتمل ضبط مستقبل ISUP على حاسوب الاستقبال؛ سيعمل دفع HTTP الفوري مع قراءة المتأخرات وستُعاد المحاولة تلقائيًا.'
    }
    if ($message -match 'SDK|منفذ هيكفيجن 8000|منفذ 8000') {
        return 'لم تكتمل قراءة جهاز البصمة عبر منفذ SDK 8000؛ ستستمر المحاولة عبر HTTPS وHTTP وقراءة المتأخرات دون إيقاف الخدمة.'
    }
    if ($message -match 'دفع|مستقبل البصمات|منفذ.*مشغول') {
        return 'لم يكتمل ضبط مستقبل دفع البصمات الفوري على حاسوب الاستقبال؛ ستستمر قراءة المتأخرات وستُعاد محاولة الضبط تلقائيًا.'
    }
    if ($message -match 'جدار الحماية|مضاد الفيروسات') {
        return 'منع جدار الحماية أو مضاد الفيروسات برنامج المزامنة من الاتصال أو من فتح منفذ الاستقبال؛ ستستمر المحاولة تلقائيًا، واسمح لبرنامج المزامنة في إعدادات الأمان ثم اضغط «إعادة المحاولة».'
    }
    if ($message -match 'شهادة|الاتصال الآمن') {
        return 'تعذر التحقق من شهادة الاتصال الآمن بجهاز البصمة؛ ستستمر المحاولة عبر الطرق البديلة وقراءة المتأخرات.'
    }
    if ($message -match 'بيانات غير مفهومة|غير مفهومة|JSON') {
        return 'وصلت بيانات غير مفهومة من الجهاز أو من كيلاني؛ ستُعاد المحاولة تلقائيًا دون فقدان البصمات المحفوظة.'
    }
    if ($message -match 'ملف|مجلد|ناقصة|غير موجود') {
        return 'تعذر إكمال الخطوة لأن ملفًا أو مجلدًا لازمًا غير موجود أو ناقص من حزمة المزامنة.'
    }
    if ($message -match 'إذن|صلاحية|رفض نظام التشغيل') {
        return 'رفض نظام التشغيل منح الإذن اللازم لإكمال هذه الخطوة؛ قد يكون مضاد الفيروسات أو إعدادات الأمان مانعًا للبرنامج.'
    }
    if ($message -match 'مساحة|القرص') {
        return 'لا توجد مساحة كافية على القرص لإكمال هذه الخطوة.'
    }
    if ($message -match 'مزامنة الاختبار|الواي فاي|مهلة|الشبكة|الاتصال|لم يستجب|لا تستجيب|انقطع|تقطع|تعذر الوصول') {
        return 'يعمل جهاز البصمة وكلمة السر، لكن لم تكتمل مزامنة الاختبار بسبب تقطع الواي فاي أو انتهاء مهلة الاتصال. لم تُوقف الخدمة؛ فهي تعيد المحاولة بمهلات أطول وعبر HTTPS وSDK 8000، وسترسل البصمات المحفوظة على الجهاز فور عودة الاتصال دون حاجة إلى كابل.'
    }
    if ($message -match 'الربط|الرمز') {
        return 'لم يكتمل الربط مع كيلاني في هذه المحاولة؛ لم يُلغَ أي ربط مقبول، وستتم إعادة المحاولة تلقائيًا.'
    }
    if ($message -match 'جهاز البصمة|البصمات') {
        return 'لم تكتمل قراءة جهاز البصمة في هذه المحاولة؛ لم تُوقف الخدمة وستعيد المحاولة تلقائيًا وترسل البصمات المحفوظة فور استجابة الجهاز.'
    }
    return Get-ArabicDisplayText $message $Fallback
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
                    throw ('توجد نسخة أحدث مثبتة بالفعل (' + $installedVersion + ')، ولن تتم العودة إلى نسخة أقدم. شغّل اختصار مزامنة بصمة كيلاني من سطح المكتب.')
                }
            }
        } catch {
            if ($_.Exception.Message -match 'نسخة أحدث') { throw }
        }
    }
    if (-not (Ensure-InstallDirWritable)) {
        throw 'تعذرت الكتابة في مجلد التثبيت. تأكد من توفر مساحة على القرص ومن أن برنامج الحماية لا يمنع البرنامج.'
    }
    foreach ($file in @('sync.mjs', 'sdk-bridge.ps1', 'isup-bridge.ps1', 'setup.ps1', 'setup.bat', 'tray.ps1', 'hidden-launcher.vbs', 'stop-sync.ps1', 'stop-sync.bat', 'README.md', '.env.example')) {
        $from = Join-Path $SourceDir $file
        $to = Join-Path $InstallDir $file
        if (-not (Test-Path $from)) {
            if ($file -in @('sync.mjs', 'sdk-bridge.ps1', 'isup-bridge.ps1', 'tray.ps1', 'hidden-launcher.vbs', 'stop-sync.ps1')) {
                throw 'ملفات البرنامج ناقصة؛ فقد يكون برنامج الحماية قد حجز ملفًا أو لم يكتمل فك الحزمة. نزّل الحزمة من جديد وفكها كاملة.'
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
                if ($srcHash -ne $dstHash) { throw 'لم تتطابق نسخة ملف البرنامج بعد التثبيت مع النسخة الأصلية.' }
                try { Unblock-File -Path $to -ErrorAction SilentlyContinue } catch { }
                $done = $true
            } catch {
                if ($attempt -eq 5) {
                    throw 'تعذر تثبيت ملفات البرنامج؛ فقد يكون ملف قيد الاستخدام أو يكون برنامج الحماية مانعًا للتثبيت. اضغط «إعادة المحاولة».'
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
        # Once a pairing code has been accepted, or a discovered
        # device address has been committed, an older backup must
        # never replace the valid token/address now in use.
        if ($script:SetupSucceeded -or $script:PairSucceeded -or $script:EnvCommitted) { return }
        if ($script:EnvBackupPath -and (Test-Path $script:EnvBackupPath)) {
            Copy-Item $script:EnvBackupPath $EnvPath -Force -ErrorAction SilentlyContinue
            try {
                if ($script:SyncProcess -and -not $script:SyncProcess.HasExited) { $script:DaemonConfigStale = $true }
            } catch { }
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
    $previousEnv = Read-EnvFile $EnvPath
    $userB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes([string]$script:DeviceUser))
    $passB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes([string]$script:DevicePass))
    $lines = @(
        '# مزامنة بصمة كيلاني: يحتوي هذا الملف على أسرار؛ لا ترسله إلى أي شخص.',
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
    $existingEnv = $previousEnv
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
            if ($Token -match '^kdev_[A-Za-z0-9_-]{43}$' -and ($script:PairSucceeded -or $script:EnvCommitted)) {
                $script:EnvCommitted = $true
                if (Test-IPv4 $script:DeviceIp) { $script:CommittedDeviceIp = $script:DeviceIp }
            }
            try {
                if ($script:SyncProcess -and -not $script:SyncProcess.HasExited) {
                    if ([string]$previousEnv['DEVICE_IP'] -ne [string]$script:DeviceIp -or
                        [string]$previousEnv['DEVICE_TOKEN'] -ne [string]$Token -or
                        [string]$previousEnv['DEVICE_PASS'] -ne [string]$script:DevicePass) {
                        # The running child still holds the old
                        # address/token/password. Rescue will restart
                        # only this stale-config child, once.
                        $script:DaemonConfigStale = $true
                    }
                }
            } catch { }
            return
        } catch {
            if ($attempt -eq 5) { throw 'تعذر حفظ إعدادات المزامنة. تأكد من مساحة القرص ومن برنامج الحماية، ثم اضغط «إعادة المحاولة».' }
            Start-Sleep -Milliseconds (400 * $attempt)
        }
    }
}

function Save-DiscoveredDeviceAddress([string]$Ip, [bool]$StartRescue = $true) {
    if (-not (Test-IPv4 $Ip)) { return $false }
    $script:DeviceIp = $Ip
    Set-ControlText $script:DeviceIpBox $Ip
    $envMap = Read-EnvFile $EnvPath
    $token = [string]$envMap['DEVICE_TOKEN']
    if ($token -match '^kdev_[A-Za-z0-9_-]{43}$') {
        # Commit before any further verification or UI work: from
        # here on, no error path may restore an older env backup,
        # request a new code, or discard this address.
        $script:EnvCommitted = $true
        $script:CommittedDeviceIp = $Ip
        Write-EnvFile $token
        Set-ControlText $script:DeviceIpBox $Ip
        if ($StartRescue) { [void](Ensure-DaemonRescue $true) }
        return $true
    }
    return $false
}

function Invoke-NodeMode([string]$Mode, [int]$TimeoutSeconds = 45, [string]$SyncFile = '') {
    $outPath = Join-Path $InstallDir ('node-' + $Mode.Trim('-') + '-' + $PID + '.log')
    $errPath = Join-Path $InstallDir ('node-' + $Mode.Trim('-') + '-' + $PID + '.err.log')
    if (-not $script:NodePath -or -not (Test-Path $script:NodePath)) {
        return @{ Output = 'برنامج تشغيل المزامنة Node غير مثبت أو نسخته قديمة؛ ثبّت الإصدار 18 أو أحدث ثم اضغط «إعادة المحاولة».'; ExitCode = 127 }
    }
    if (-not (Test-Path (Join-Path $InstallDir 'sync.mjs'))) {
        return @{ Output = 'ملف المزامنة sync.mjs غير موجود في مجلد التثبيت؛ الحزمة ناقصة، فأعد تنزيلها وفك ضغطها كاملة ثم شغّل setup.bat.'; ExitCode = 127 }
    }
    try {
        $proc = Start-Process -FilePath $script:NodePath `
            -ArgumentList @(('"' + (Join-Path $InstallDir 'sync.mjs') + '"'), $Mode) `
            -WorkingDirectory $InstallDir -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput $outPath -RedirectStandardError $errPath -ErrorAction Stop
    } catch {
        Write-TechnicalDiagnostic ('بدء عملية المزامنة ' + $Mode) $_.Exception
        return @{ Output = (ConvertTo-ArabicErrorMessage $_.Exception 'تعذر بدء عملية المزامنة على هذا الحاسوب.'); ExitCode = 126 }
    }
    if (-not $proc.WaitForExit($TimeoutSeconds * 1000)) {
        try { Stop-Process -Id $proc.Id -Force; $proc.WaitForExit(5000) | Out-Null } catch { }
        return @{ Output = 'انتهت مهلة الاختبار؛ لم يصل رد من الجهاز أو من كيلاني.'; ExitCode = 124 }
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
    if (-not $Value) { return 'لم يحدث بعد' }
    try { return ([DateTime]::Parse([string]$Value)).ToLocalTime().ToString('yyyy-MM-dd HH:mm:ss') } catch { return 'غير معروف' }
}

function Start-SyncChild {
    try {
        if ($script:SyncProcess -and -not $script:SyncProcess.HasExited) { return $true }
    } catch { $script:SyncProcess = $null }
    if (-not $script:NodePath -or -not (Test-Path $script:NodePath)) { return $false }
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
    try {
        $script:SyncProcess = Start-Process -FilePath $script:NodePath `
            -ArgumentList @(('"' + (Join-Path $InstallDir 'sync.mjs') + '"')) `
            -WorkingDirectory $InstallDir -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput $logPath -RedirectStandardError $errPath
        $script:DaemonConfigStale = $false
        return $true
    } catch {
        Write-TechnicalDiagnostic 'بدء عملية المزامنة' $_.Exception
        $script:SyncProcess = $null
        return $false
    }
}

function Stop-SyncChild {
    $localProcess = $script:SyncProcess
    try {
        if ($localProcess -and -not $localProcess.HasExited) {
            try { Stop-Process -Id $localProcess.Id -Force -ErrorAction SilentlyContinue } catch { }
        }
    } catch { }
    $script:SyncProcess = $null
}

function Update-StatusForm {
    if (Test-Path $StopFlagPath) {
        $script:SyncWanted = $false
        $script:Exiting = $true
        Stop-SyncChild
        Stop-ScriptTimer 'TrayTimer' $true
        if (Test-ControlAlive $script:NotifyIcon) { Set-ControlVisible $script:NotifyIcon $false }
        [System.Windows.Forms.Application]::Exit()
        return
    }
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
            $setupVisible = $false
            try { $setupVisible = (Test-ControlAlive $script:SetupForm) -and [bool]$script:SetupForm.Visible } catch { }
            if (-not $setupVisible) {
                if ([string]$status.state -eq 'auth-error') {
                    # Kelany itself rejected the saved token, so a
                    # fresh pairing is genuinely required here.
                    $script:PairSucceeded = $false
                    $script:EnvCommitted = $false
                    $script:CommittedDeviceIp = ''
                }
                Show-SetupForm
            }
        }
    }
    if ($script:SyncWanted -and -not $running -and (Test-Path $EnvPath) -and -not $script:Exiting -and -not ($status -and $status.state -in @('auth-error','device-auth'))) {
        if (-not $script:SyncRestartAfter -or (Get-Date) -ge $script:SyncRestartAfter) {
            # Hard cap: at most 5 restarts per 30 minutes, with
            # 30s/60s/120s/240s/300s backoff. A crashing child must
            # never blink windows or spin on the reception PC.
            if (-not $script:SyncRestartWindowStart -or ((Get-Date) - $script:SyncRestartWindowStart).TotalMinutes -ge 30) {
                $script:SyncRestartWindowStart = Get-Date
                $script:SyncRestartCount = 0
            }
            if ($script:SyncRestartCount -lt 5) {
                $script:SyncRestartCount += 1
                $backoff = @(30, 60, 120, 240, 300)[$script:SyncRestartCount - 1]
                $script:SyncRestartAfter = (Get-Date).AddSeconds($backoff)
                [void](Start-SyncChild)
                $running = $script:SyncProcess -and -not $script:SyncProcess.HasExited
            } else {
                $script:SyncRestartAfter = $script:SyncRestartWindowStart.AddMinutes(30)
            }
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
    $stateText = 'متوقفة'
    $iconState = 'stopped'
    if ($running -and $status -and $status.state -eq 'running' -and -not $stale) { $stateText = 'تعمل — تقرأ البصمات كل 30 ثانية'; $iconState = 'ok' }
    elseif ($running -and $stale) { $stateText = 'متأخرة — آخر مزامنة من أكثر من دقيقتين'; $iconState = 'error' }
    elseif ($running) { $stateText = 'تعمل — في انتظار أول مزامنة'; $iconState = 'ok' }
    elseif ($status -and $status.state -eq 'auth-error') { $stateText = 'متوقفة — يحتاج الربط إلى تجديد، وسيُفتح الربط تلقائيًا'; $iconState = 'error' }
    elseif ($status -and $status.state -eq 'device-auth') { $stateText = 'متوقفة — رفض جهاز البصمة كلمة السر'; $iconState = 'error' }
    elseif ($status -and $status.state -eq 'error') { $stateText = 'يوجد خطأ — ستتم إعادة المحاولة تلقائيًا'; $iconState = 'error' }
    if ((Test-ControlAlive $script:NotifyIcon) -and $script:LastTrayState -ne $iconState) {
        $script:LastTrayState = $iconState
        try { $script:NotifyIcon.Icon = New-TrayIcon $iconState } catch { }
        if ($iconState -eq 'error') {
            try { $script:NotifyIcon.ShowBalloonTip(5000, 'مزامنة بصمة كيلاني', $stateText, [System.Windows.Forms.ToolTipIcon]::Warning) } catch { }
        }
    }
    if (-not (Test-ControlAlive $script:StatusForm)) {
        if (Test-ControlAlive $script:NotifyIcon) {
            $tip = 'مزامنة بصمة كيلاني — ' + $stateText
            if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 60) + '...' }
            if ($tip -ne $script:LastTip) { $script:LastTip = $tip; Set-ControlText $script:NotifyIcon ($tip) }
        }
        return
    }
    Set-ControlText $script:StatusState ('الحالة: ' + $stateText)
    Set-ControlText $script:StatusLastSync ('آخر مزامنة: ' + (Format-TimeAr $(if ($status) { $status.lastSyncAt } else { $null })))
    Set-ControlText $script:StatusLastPunch ('آخر بصمة: ' + (Format-TimeAr $(if ($status) { $status.lastPunchAt } else { $null })))
    $err = if ($status -and $status.lastErrorAr) {
        Resolve-SetupDisplayMessage ([string]$status.lastErrorAr) 'مزامنة جهاز البصمة'
    } else { 'لا يوجد' }
    Set-ControlText $script:StatusError ('آخر خطأ: ' + $err)
    if (Test-ControlAlive $script:NotifyIcon) {
        $tip = 'مزامنة بصمة كيلاني — ' + $stateText
        if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
        Set-ControlText $script:NotifyIcon ($tip)
    }
}

function Show-StatusForm {
    if (Test-ControlAlive $script:StatusForm) {
        try { Update-StatusForm } catch { Write-TechnicalDiagnostic 'تحديث نافذة الحالة' $_.Exception }
        [void](Show-ControlSafely $script:StatusForm)
        return
    }
    try {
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
    $startButton.Add_Click({ param($sender, $eventArgs); try { $script:SyncWanted = $true; [void](Start-SyncChild); Update-StatusForm } catch { Write-TechnicalDiagnostic 'زر تشغيل المزامنة' $_.Exception; [void](Ensure-DaemonRescue $true) } })
    $form.Controls.Add($startButton)

    $stopButton = New-Object System.Windows.Forms.Button
    $stopButton.Text = 'إيقاف المزامنة'
    $stopButton.Size = New-Object System.Drawing.Size(140, 42)
    $stopButton.Location = New-Object System.Drawing.Point(175, 285)
    $stopButton.Add_Click({ param($sender, $eventArgs); try { $script:SyncWanted = $false; Stop-SyncChild; Update-StatusForm } catch { Write-TechnicalDiagnostic 'زر إيقاف المزامنة' $_.Exception } })
    $form.Controls.Add($stopButton)

    $closeButton = New-Object System.Windows.Forms.Button
    $closeButton.Text = 'إغلاق النافذة'
    $closeButton.Size = New-Object System.Drawing.Size(140, 42)
    $closeButton.Location = New-Object System.Drawing.Point(330, 285)
    $closeButton.Add_Click({ param($sender, $eventArgs); Hide-ControlSafely $script:StatusForm })
    $form.Controls.Add($closeButton)

    $form.Add_FormClosing({
        param($sender, $e)
        if (-not $script:Exiting) { $e.Cancel = $true; Hide-ControlSafely $sender }
    })

    $script:StatusForm = $form
    try { Update-StatusForm } catch { Write-TechnicalDiagnostic 'تحديث نافذة الحالة' $_.Exception }
    [void](Show-ControlSafely $form)
    } catch {
        # A display failure must never stop the daemon.
        Write-TechnicalDiagnostic 'إنشاء نافذة الحالة' $_.Exception
        [void](Ensure-DaemonRescue $true)
        try {
            if (Test-ControlAlive $script:NotifyIcon) {
                $script:NotifyIcon.ShowBalloonTip(5000, 'مزامنة بصمة كيلاني', (ConvertTo-ArabicErrorMessage $_.Exception 'تعذر فتح نافذة الحالة، لكن خدمة المزامنة مستمرة.'), [System.Windows.Forms.ToolTipIcon]::Warning)
            }
        } catch { }
    }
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
                    [void]$notes.Add('حُوّلت شبكة الاستقبال من عامة إلى خاصة')
                } catch {
                    [void]$notes.Add('شبكة الاستقبال مصنفة عامة، ورفض نظام التشغيل تحويلها إلى خاصة من دون صلاحية مسؤول')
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
                    [void]$notes.Add('أُضيف سماح في جدار الحماية لبرنامج المزامنة')
                }
            } catch {
                [void]$notes.Add('رفض جدار حماية نظام التشغيل إضافة سماح لبرنامج المزامنة من دون صلاحية مسؤول')
            }
            if ($program -eq $script:NodePath) {
                try {
                    $pushRuleName = 'Kelany Fingerprint Push - TCP 18080'
                    $existingPush = Get-NetFirewallRule -DisplayName $pushRuleName -ErrorAction SilentlyContinue
                    if (-not $existingPush) {
                        New-NetFirewallRule -DisplayName $pushRuleName -Direction Inbound -Action Allow -Program $program -Protocol TCP -LocalPort 18080 -RemoteAddress LocalSubnet -Profile Private -ErrorAction Stop | Out-Null
                        [void]$notes.Add('أُضيف سماح وارد مقيد بالشبكة المحلية لمستقبل دفع البصمات الفوري')
                    }
                } catch {
                    [void]$notes.Add('رفض جدار حماية نظام التشغيل إضافة سماح وارد لمستقبل دفع البصمات من دون صلاحية مسؤول؛ ستستمر قراءة المتأخرات')
                }
                try {
                    $isupRules = @(
                        @{ Name = 'Kelany Fingerprint ISUP Registration - TCP 7660'; Protocol = 'TCP'; Port = 7660 },
                        @{ Name = 'Kelany Fingerprint ISUP Registration - UDP 7660'; Protocol = 'UDP'; Port = 7660 },
                        @{ Name = 'Kelany Fingerprint ISUP Alarm - TCP 7661'; Protocol = 'TCP'; Port = 7661 }
                    )
                    foreach ($isupRule in $isupRules) {
                        $existingIsup = Get-NetFirewallRule -DisplayName $isupRule.Name -ErrorAction SilentlyContinue
                        if (-not $existingIsup) {
                            New-NetFirewallRule -DisplayName $isupRule.Name -Direction Inbound -Action Allow -Program $program -Protocol $isupRule.Protocol -LocalPort $isupRule.Port -RemoteAddress LocalSubnet -Profile Private -ErrorAction Stop | Out-Null
                        }
                    }
                    [void]$notes.Add('أُضيف سماح وارد مقيد بالشبكة المحلية لمنافذ مستقبل ISUP')
                } catch {
                    [void]$notes.Add('رفض جدار حماية نظام التشغيل إضافة سماح وارد لمنافذ ISUP من دون صلاحية مسؤول؛ سيعمل دفع HTTP وقراءة المتأخرات')
                }
            }
            try {
                $blocks = @(Get-NetFirewallRule -Direction Outbound -Action Block -Enabled True -ErrorAction SilentlyContinue |
                    Where-Object { $_.DisplayName -match '(?i)node|powershell|kelany|hikvision' })
                if ($blocks.Count -gt 0) { [void]$notes.Add('وُجدت قاعدة حجب صادرة في جدار الحماية قد تمنع برنامج المزامنة') }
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
            [void]$notes.Add('مُنع دخول حاسوب الاستقبال في وضع السكون أثناء اتصاله بالكهرباء')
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
            [void]$notes.Add('الحماية الفورية في نظام التشغيل متوقفة على حاسوب الاستقبال')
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
        Refresh-ControlSafely $script:SetupForm
    }
    return $false
}

function Ensure-DaemonRescue([bool]$Force = $false) {
    # Setup must never leave reception with no service. With a
    # valid saved/new token, the watcher task, tray icon and
    # 30-second daemon are ensured idempotently: a healthy daemon
    # is left running, and only a child still holding stale
    # address/token/password settings is restarted, once.
    try {
        if (-not (Test-Path $EnvPath)) { return $false }
        $envMap = Read-EnvFile $EnvPath
        if ([string]$envMap['DEVICE_TOKEN'] -notmatch '^kdev_[A-Za-z0-9_-]{43}$') { return $false }
        if (-not $script:NodePath -or -not (Test-Path $script:NodePath)) { $script:NodePath = Find-NodePath }
        if (-not $script:NodePath) { return $false }
        if ($Force -or -not $script:WatcherEnsured) {
            try { Create-ShortcutsAndTask; $script:WatcherEnsured = $true } catch {
                Write-TechnicalDiagnostic 'إنشاء مهمة المراقبة' $_.Exception
            }
        }
        $script:SyncWanted = $true
        if ($script:DaemonConfigStale) {
            Stop-SyncChild
        }
        Start-Tray
        $script:RescueStarted = $true
        Write-ReceptionDiagnostic 'جرى التأكد من عمل خدمة المزامنة والأيقونة والمراقب حتى لا تتوقف البصمات.'
        return $true
    } catch {
        Write-TechnicalDiagnostic 'خدمة إنقاذ المزامنة' $_.Exception
        return $false
    }
}

function Start-Tray {
    try { [System.IO.File]::WriteAllText((Join-Path $InstallDir 'ready.flag'), (Get-Date).ToString('o')) } catch { }
    if (Test-Path $ShowFlagPath) { try { Remove-Item $ShowFlagPath -Force -ErrorAction SilentlyContinue } catch { } }
    # Icon/menu creation is display work only: if it fails, the
    # daemon below must still start.
    try {
        if (-not (Test-ControlAlive $script:NotifyIcon)) {
            $localIcon = New-Object System.Windows.Forms.NotifyIcon
            try { $localIcon.Icon = New-TrayIcon } catch { Write-TechnicalDiagnostic 'رسم أيقونة المزامنة' $_.Exception }
            Set-ControlText $localIcon ('مزامنة بصمة كيلاني')
            $menu = New-Object System.Windows.Forms.ContextMenuStrip
            Set-Rtl $menu
            $openItem = $menu.Items.Add('فتح الحالة')
            $openItem.Add_Click({ param($sender, $eventArgs); Show-StatusForm })
            $startItem = $menu.Items.Add('تشغيل المزامنة')
            $startItem.Add_Click({ param($sender, $eventArgs); try { $script:SyncWanted = $true; [void](Start-SyncChild); Update-StatusForm } catch { Write-TechnicalDiagnostic 'تشغيل المزامنة من الأيقونة' $_.Exception; [void](Ensure-DaemonRescue $true) } })
            $stopItem = $menu.Items.Add('إيقاف المزامنة')
            $stopItem.Add_Click({ param($sender, $eventArgs); try { $script:SyncWanted = $false; Stop-SyncChild; Update-StatusForm } catch { Write-TechnicalDiagnostic 'إيقاف المزامنة من الأيقونة' $_.Exception } })
            $immediateStopItem = $menu.Items.Add('إيقاف فوري دون حذف البيانات')
            $immediateStopItem.Add_Click({ param($sender, $eventArgs); try { [System.IO.File]::WriteAllText($StopFlagPath, (Get-Date).ToString('o')); foreach ($taskName in @($TaskName, ($TaskName + ' - مراقبة'))) { try { Disable-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Out-Null } catch { }; try { Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue } catch { } }; $script:SyncWanted = $false; $script:Exiting = $true; Stop-SyncChild; [System.Windows.Forms.Application]::Exit() } catch { Write-TechnicalDiagnostic 'الإيقاف الفوري من الأيقونة' $_.Exception } })
            $exitItem = $menu.Items.Add('خروج')
            $exitItem.Add_Click({
                param($sender, $eventArgs)
                try {
                    $answer = [System.Windows.Forms.MessageBox]::Show('سيؤدي الخروج إلى إيقاف مزامنة البصمات حتى يُفتح اختصار مزامنة بصمة كيلاني أو يُسجَّل الدخول إلى نظام التشغيل من جديد. هل أنت متأكد؟', 'مزامنة بصمة كيلاني', [System.Windows.Forms.MessageBoxButtons]::YesNo)
                    if ($answer -ne [System.Windows.Forms.DialogResult]::Yes) { return }
                    $script:Exiting = $true
                    Stop-ScriptTimer 'TrayTimer' $true
                    Stop-ScriptTimer 'PairTimer' $true
                    Stop-ScriptTimer 'DeviceAutoRetryTimer' $true
                    Stop-ScriptTimer 'SetupStartTimer' $true
                    Stop-ScriptTimer 'SetupCloseTimer' $true
                    Stop-SyncChild
                    $localNotifyIcon = $script:NotifyIcon
                    $script:NotifyIcon = $null
                    if ($localNotifyIcon) {
                        Set-ControlVisible $localNotifyIcon $false
                        try { $localNotifyIcon.Dispose() } catch { }
                    }
                    [System.Windows.Forms.Application]::Exit()
                } catch { Write-TechnicalDiagnostic 'الخروج من الأيقونة' $_.Exception }
            })
            $localIcon.ContextMenuStrip = $menu
            $localIcon.Add_DoubleClick({ param($sender, $eventArgs); Show-StatusForm })
            $script:NotifyIcon = $localIcon
            Set-ControlVisible $script:NotifyIcon $true
        } else {
            Set-ControlVisible $script:NotifyIcon $true
        }
    } catch {
        Write-TechnicalDiagnostic 'إنشاء أيقونة المزامنة' $_.Exception
        $script:NotifyIcon = $null
    }
    # The watchdog timer runs even if the icon could not be shown.
    try {
        $existingTimer = $script:TrayTimer
        $timerAlive = $false
        try { $timerAlive = $existingTimer -and -not $existingTimer.IsDisposed } catch { }
        if (-not $timerAlive) {
            Stop-ScriptTimer 'TrayTimer' $true
            $localTimer = New-Object System.Windows.Forms.Timer
            $localTimer.Interval = 2000
            $localTimer.Add_Tick({
                param($sender, $eventArgs)
                $localSender = $sender
                if (-not $localSender) { return }
                try {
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
                } catch {
                    Write-TechnicalDiagnostic 'مؤقت أيقونة المزامنة' $_.Exception
                    try {
                        if ($script:SyncWanted -and -not $script:Exiting) { [void](Start-SyncChild) }
                    } catch { }
                }
            })
            $script:TrayTimer = $localTimer
            [void](Start-TimerSafely $localTimer)
        }
    } catch {
        Write-TechnicalDiagnostic 'إنشاء مؤقت الأيقونة' $_.Exception
        Stop-ScriptTimer 'TrayTimer' $true
    }
    [void](Start-SyncChild)
    try { Update-StatusForm } catch { Write-TechnicalDiagnostic 'تحديث حالة المزامنة' $_.Exception }
}

function Create-ShortcutsAndTask {
    if (Test-Path $StopFlagPath) { try { Remove-Item $StopFlagPath -Force -ErrorAction SilentlyContinue } catch { } }
    $psPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $wscriptPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
    $launcherPath = Join-Path $InstallDir 'hidden-launcher.vbs'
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
                $shortcut.TargetPath = $wscriptPath
                $shortcut.Arguments = '"' + $launcherPath + '" "' + $psPath + '" -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $trayPath + '" ' + $entry.Mode + $homeArg
                $shortcut.WorkingDirectory = $InstallDir
                $shortcut.WindowStyle = 7
                $shortcut.IconLocation = $script:NodePath + ',0'
                $shortcut.Description = 'مزامنة بصمة كيلاني'
                $shortcut.Save()
            } catch { }
        }
        $desktop = [Environment]::GetFolderPath('Desktop')
        if ($desktop) {
            $stopShortcut = $shell.CreateShortcut((Join-Path $desktop $StopShortcutName))
            $stopShortcut.TargetPath = $wscriptPath
            $stopShortcut.Arguments = '"' + $launcherPath + '" "' + $psPath + '" -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $InstallDir 'stop-sync.ps1') + '" -SyncHome "' + $InstallDir + '"'
            $stopShortcut.WorkingDirectory = $InstallDir
            $stopShortcut.WindowStyle = 7
            $stopShortcut.Description = 'إيقاف فوري لمزامنة بصمة كيلاني دون حذف البيانات'
            $stopShortcut.Save()
        }
    } catch { }
    try {
        $action = New-ScheduledTaskAction -Execute $wscriptPath `
            -Argument ('"' + $launcherPath + '" "' + $psPath + '" -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $trayPath + '" -Tray' + $homeArg) `
            -WorkingDirectory $InstallDir
        $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
        $settings = New-ScheduledTaskSettingsSet -RestartCount 3 `
            -RestartInterval (New-TimeSpan -Minutes 5) `
            -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
            -StartWhenAvailable -MultipleInstances IgnoreNew `
            -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
        $principal = New-ScheduledTaskPrincipal -UserId $currentUser `
            -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName $TaskName `
            -Description 'مزامنة بصمات جهاز الحضور مع كيلاني — أيقونة في شريط المهام' `
            -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
        $verifyTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
        if (-not $verifyTask) { throw 'لم توجد مهمة المراقبة بعد إنشائها.' }
        # No per-minute watchdog task: launching PowerShell every
        # minute flashed a blue console on the reception PC even
        # with -WindowStyle Hidden. Remove the old task; the tray
        # timer and the logon task (3 restarts, 5-minute interval,
        # via wscript) are the only supervisors.
        try { Disable-ScheduledTask -TaskName ($TaskName + ' - مراقبة') -ErrorAction SilentlyContinue | Out-Null } catch { }
        try { Stop-ScheduledTask -TaskName ($TaskName + ' - مراقبة') -ErrorAction SilentlyContinue } catch { }
        try { Unregister-ScheduledTask -TaskName ($TaskName + ' - مراقبة') -Confirm:$false -ErrorAction SilentlyContinue } catch { }
    } catch {
        Set-ControlText $script:SetupHintLabel 'تعمل المزامنة من الأيقونة ومن اختصار بدء التشغيل، لكن لم تُنشأ مهمة نظام التشغيل المجدولة.'
    }
}

# ---------- Setup window ----------
function Set-SetupStep([int]$Step, [string]$Message) {
    Set-ControlText $script:SetupStepLabel ('الخطوة ' + $Step + ' من 6: ' + $Message)
    Set-ProgressValueSafely $script:SetupProgress ($Step * 16)
    Refresh-ControlSafely $script:SetupForm
}

function Get-DiagnosticCode([string]$Message, [string]$Context = '') {
    $probe = $Context + ' ' + $Message
    $kind = 'GEN'
    if ($probe -match 'منفذ|EADDRINUSE') { $kind = 'PORT' }
    elseif ($probe -match 'جدار الحماية|مضاد الفيروسات|firewall') { $kind = 'FIRE' }
    elseif ($probe -match 'PowerShell|سياسة تنفيذ') { $kind = 'PS' }
    elseif ($probe -match 'Node|برنامج تشغيل المزامنة') { $kind = 'NODE' }
    elseif ($probe -match 'ISUP') { $kind = 'ISUP' }
    elseif ($probe -match 'دفع|مستقبل البصمات') { $kind = 'PUSH' }
    elseif ($probe -match 'SDK') { $kind = 'SDK' }
    elseif ($probe -match 'كلمة السر|المصادقة|قفل|رمز الجهاز|401|403') { $kind = 'AUTH' }
    elseif ($probe -match 'ملف|مجلد|غير موجود|ناقصة') { $kind = 'FILE' }
    elseif ($probe -match 'إذن|صلاحية|رفض نظام التشغيل') { $kind = 'PERM' }
    elseif ($probe -match 'قيد الاستخدام|عملية أخرى|مفتوحة') { $kind = 'LOCK' }
    elseif ($probe -match 'مساحة|القرص') { $kind = 'DISK' }
    elseif ($probe -match 'شهادة|HTTPS') { $kind = 'CERT' }
    elseif ($probe -match 'بيانات غير مفهومة|JSON') { $kind = 'DATA' }
    elseif ($probe -match 'مهمة المراقبة|اختصار') { $kind = 'TASK' }
    elseif ($probe -match 'عنصر|الواجهة|نافذة') { $kind = 'UI' }
    elseif ($probe -match 'شبكة|اتصال|مهلة|الواي فاي|كيلاني|الجهاز') { $kind = 'NET' }
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($probe)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $hash = $sha.ComputeHash($bytes) } finally { $sha.Dispose() }
    return 'KFP-' + $kind + '-' + ([BitConverter]::ToString($hash, 0, 2).Replace('-', ''))
}

function Resolve-SetupDisplayMessage([string]$Message, [string]$Context = 'التثبيت') {
    $display = Get-ArabicDisplayText $Message ''
    if ($display) { return $display }
    $stepText = ''
    try { $stepText = Get-ControlText $script:SetupStepLabel } catch { }
    $fallback = if ($Context -match 'جهاز|مزامنة|الخطوة 6' -or $stepText -match 'الخطوة 6|جهاز البصمة|المصادقة') {
        'لم يصل رد مفهوم من اختبار جهاز البصمة ومزامنة الاختبار؛ لم تُوقف الخدمة، وستعيد المحاولة تلقائيًا وترسل البصمات المحفوظة فور استجابة الجهاز. اضغط «إعادة المحاولة».'
    } elseif ($Context -match 'ربط') {
        'لم يصل رد مفهوم من عملية الربط مع كيلاني؛ لم يُلغَ أي ربط مقبول، وستتم إعادة المحاولة تلقائيًا. اضغط «إعادة المحاولة».'
    } else {
        'توقفت خطوة التثبيت الحالية قبل اكتمالها؛ لم تُوقف خدمة المزامنة إن كانت عاملة، وسيُستأنف العمل من الخطوة الحالية عند الضغط على «إعادة المحاولة».'
    }
    $classified = ConvertTo-ArabicErrorMessage $Message $fallback
    if ($classified) { return $classified }
    return $fallback
}

function Set-SetupError([string]$Message, [bool]$ShowRetry = $true, [string]$Context = 'التثبيت') {
    if ($script:PairSucceeded -or $script:EnvCommitted -or $script:SetupSucceeded) {
        # Accepted pairing / committed address: rescue only. An
        # older env backup must never invalidate either one.
        [void](Ensure-DaemonRescue $true)
    } else {
        Restore-EnvBackup
        [void](Ensure-DaemonRescue $true)
    }
    $displayMessage = Resolve-SetupDisplayMessage $Message $Context
    $diagnosticCode = Get-DiagnosticCode $displayMessage $Context
    Write-TechnicalDiagnostic ($Context + ' [' + $diagnosticCode + ']') $Message
    Set-ControlText $script:SetupErrorLabel ($displayMessage + ' (رمز التشخيص: ' + $diagnosticCode + ')')
    Set-ControlVisible $script:SetupRetryButton $ShowRetry
    Refresh-ControlSafely $script:SetupForm
}

function Ensure-PairTimer {
    $localTimer = $script:PairTimer
    $timerAlive = $false
    try { $timerAlive = $localTimer -and -not $localTimer.IsDisposed } catch { }
    if ($timerAlive) { return $localTimer }
    Stop-ScriptTimer 'PairTimer' $true
    $localTimer = New-Object System.Windows.Forms.Timer
    $localTimer.Interval = 500
    $localTimer.Add_Tick({
        param($sender, $eventArgs)
        $localSender = $sender
        if (-not $localSender) { return }
        try {
            Poll-Pairing
        } catch {
            [void](Ensure-DaemonRescue $true)
            Write-TechnicalDiagnostic 'متابعة الربط' $_.Exception
            Set-ControlText $script:SetupErrorLabel ((ConvertTo-ArabicErrorMessage $_.Exception 'حدث خطأ أثناء متابعة الربط.') + ' لم تتوقف خدمة المزامنة؛ اضغط «إعادة المحاولة» للمتابعة من الخطوة الحالية.')
            Set-ControlVisible $script:SetupRetryButton $true
            Refresh-ControlSafely $script:SetupForm
        }
    })
    $script:PairTimer = $localTimer
    return $localTimer
}

function Start-PairingProcess {
    if (-not (Test-IPv4 $script:DeviceIp) -or -not $script:DevicePass) {
        Set-ControlVisible $script:DevicePanel $true
        Set-FormAcceptButtonSafely $script:SetupForm $script:ContinueButton
        Set-SetupError 'أدخل عنوان جهاز البصمة وكلمة سره أولًا.' $false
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
    Set-ControlVisible $script:SetupRetryButton $false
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
    Set-SetupStep 4 'جارٍ طلب رمز الربط من كيلاني...'
    $args = @(
        ('"' + (Join-Path $InstallDir 'sync.mjs') + '"'), '--pair', '--events',
        '--kelany-url', $KelanyUrl,
        '--token-file', ('"' + $script:PairTokenPath + '"')
    )
    $script:PairProcess = Start-Process -FilePath $script:NodePath -ArgumentList $args `
        -WorkingDirectory $InstallDir -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput $script:PairOutputPath -RedirectStandardError $script:PairErrorPath
    [void](Start-TimerSafely (Ensure-PairTimer))
}

function Finish-SetupSuccess {
    Stop-ScriptTimer 'DeviceAutoRetryTimer' $true
    $script:SetupSucceeded = $true
    $script:SyncWanted = $true
    try { if ($script:EnvBackupPath -and (Test-Path $script:EnvBackupPath)) { Remove-Item $script:EnvBackupPath -Force -ErrorAction SilentlyContinue } } catch { }
    Set-SetupStep 6 'جارٍ تشغيل أيقونة المزامنة في شريط المهام...'
    try { Create-ShortcutsAndTask; $script:WatcherEnsured = $true } catch { Write-TechnicalDiagnostic 'إنشاء الاختصارات والمهمة' $_.Exception; Set-ControlText $script:SetupHintLabel 'ستعمل المزامنة من الأيقونة، لكن تعذر إنشاء اختصار سطح المكتب أو مهمة التشغيل.' }
    # Never stop a healthy daemon merely to prove it is healthy.
    # Rescue restarts only a child with stale settings.
    [void](Ensure-DaemonRescue $true)
    $daemonOk = Start-DaemonAndVerify 45
    if (-not $daemonOk) {
        Set-SetupError 'نجح الربط واختبار الجهاز، لكن لم يثبت بعد أن عملية المزامنة الدائمة تعمل. اضغط «إعادة المحاولة» وسيُصلح البرنامج الأمر تلقائيًا.'
        return
    }
    try {
        Get-ChildItem -Path $InstallDir -Filter 'pairing-*.log' -ErrorAction SilentlyContinue |
            ForEach-Object { Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue }
        Remove-Item (Join-Path $InstallDir '.pairing-token.meta') -Force -ErrorAction SilentlyContinue
    } catch { }
    Set-ControlText $script:SetupStepLabel ('اكتمل التثبيت — تعمل المزامنة من أيقونة شريط المهام بجوار الساعة.')
    Set-ProgressValueSafely $script:SetupProgress 100
    Set-ControlText $script:SetupCodeLabel ('تم')
    Set-ControlText $script:SetupHintLabel ('سجّل بصمتك على الجهاز الآن، وينبغي أن تظهر في كيلاني خلال أقل من دقيقة. يعمل البرنامج على الواي فاي دون كابل؛ ولثبات العنوان احجز عنوان الجهاز الحالي لعنوانه الفيزيائي MAC من إعدادات DHCP في الموجه مرة واحدة، وإن تغيّر العنوان فسيبحث البرنامج عنه تلقائيًا.')
    Refresh-ControlSafely $script:SetupForm
    Stop-ScriptTimer 'SetupCloseTimer' $true
    $localCloseTimer = New-Object System.Windows.Forms.Timer
    $localCloseTimer.Interval = 5000
    $localCloseTimer.Add_Tick({
        param($sender, $eventArgs)
        Complete-OneShotTimer $sender 'SetupCloseTimer'
        Hide-ControlSafely $script:SetupForm
        Show-StatusForm
    })
    $script:SetupCloseTimer = $localCloseTimer
    [void](Start-TimerSafely $localCloseTimer)
}

function Complete-Pairing {
    if (-not $script:PairTokenPath -or -not (Test-Path $script:PairTokenPath)) {
        Set-SetupError 'لم يكتمل الربط ولم يصل رمز الجهاز. اضغط «إعادة المحاولة» وسيُنشأ رمز جديد تلقائيًا.'
        return
    }
    $token = ([System.IO.File]::ReadAllText($script:PairTokenPath, [System.Text.Encoding]::UTF8)).Trim()
    if ($token -notmatch '^kdev_[A-Za-z0-9_-]{43}$') {
        Write-TechnicalDiagnostic 'رمز الربط المحفوظ' 'وصل رمز جهاز غير صالح الشكل.'
        $script:PairSucceeded = $false
        $script:EnvCommitted = $false
        Set-ControlText $script:SetupHintLabel ('الرمز المحفوظ غير صالح؛ سيُنشأ رمز ربط جديد تلقائيًا...')
        Start-PairingProcess
        return
    }
    # The code has been accepted. Commit the token and address
    # before verification, then ensure watcher/icon/daemon before
    # any next check. No later UI error may undo this binding.
    $script:PairSucceeded = $true
    $script:EnvCommitted = $true
    if (Test-IPv4 $script:DeviceIp) {
        $script:CommittedDeviceIp = $script:DeviceIp
        Set-ControlText $script:DeviceIpBox $script:DeviceIp
    }
    Write-EnvFile $token
    $token = $null
    [void](Ensure-DaemonRescue $true)
    Set-SetupStep 6 'جارٍ التحقق من المصادقة ومن عمل جهاز البصمة...'
    $verify = Invoke-NodeMode '--verify-auth' 120
    if ($verify.Output -match 'المصادقة ناجحة') {
        Remove-Item $script:PairTokenPath -Force -ErrorAction SilentlyContinue
    }
    if ($verify.Output -notmatch 'المصادقة ناجحة') {
        $auth = Get-DeviceMarker ([string]$verify.Output) '@@AUTH@@'
        if (-not $auth -or [string]$auth.kind -ne 'auth') {
            Write-TechnicalDiagnostic 'التحقق من المصادقة بعد قبول الرمز' ([string]$verify.Output)
            [void](Ensure-DaemonRescue $true)
            Set-SetupError 'وصل الربط، لكن انقطعت الشبكة أثناء التحقق. لن يُعاد الربط ولن يُنشأ رمز آخر؛ الخدمة تعمل وستحاول كل 30 ثانية.'
            return
        }
        # Kelany explicitly rejected this token, so it is not a
        # healthy binding. Only then may one fresh pairing run.
        Write-TechnicalDiagnostic 'رفض رمز الجهاز بعد الربط' ([string]$verify.Output)
        if ($script:PairAttempt -lt 1) {
            $script:PairAttempt += 1
            $script:PairSucceeded = $false
            $script:EnvCommitted = $false
            $script:CommittedDeviceIp = ''
            Set-ControlText $script:SetupHintLabel ('لم يُقبل الرمز؛ ستتم إعادة الربط مرة واحدة برمز جديد تلقائيًا...')
            Start-PairingProcess
            return
        }
        Set-SetupError 'ما تزال المصادقة مرفوضة بعد إعادة الربط. هذه مشكلة في النظام؛ أرسل لقطة هذه الشاشة فقط.'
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
    if (Test-IPv4 $Ip) {
        $script:DeviceIp = $Ip
        Set-ControlText $script:DeviceIpBox $Ip
    }
    Set-ControlText $script:SetupErrorLabel ('')
    Set-ControlText $script:SetupHintLabel (Get-ArabicDisplayText $Message 'يستجيب جهاز البصمة ويطلب المصادقة، لكن كلمة السر المحفوظة مرفوضة. أدخل كلمة السر الجديدة مرة واحدة ثم اضغط «متابعة».')
    Set-ControlVisible $script:DevicePanel $true
    Set-FormAcceptButtonSafely $script:SetupForm $script:ContinueButton
    Set-ControlText $script:DevicePassBox ('')
    Focus-ControlSafely $script:DevicePassBox
    $script:AfterDeviceData = 'retry-test'
}

function Show-HttpEnableGuidance([string]$Detail) {
    # One clear step, then testing continues automatically.
    $ip = if (Test-IPv4 $script:DeviceIp) { $script:DeviceIp } else { '192.168.1.162' }
    $guide = 'خطوة واحدة فقط إذا كانت خدمة الويب في الجهاز متوقفة: افتح صفحة الجهاز في المتصفح على العنوان ' + $ip + '، وسجّل الدخول، ثم انتقل إلى الإعدادات، ثم النظام، ثم الأمان، وفعّل خدمة الويب، ثم احفظ. إذا لم تظهر هذه القائمة، فانتقل إلى الإعدادات، ثم الشبكة، ثم خدمات الشبكة، وفعّل خدمة الويب على المنفذ 80 مع المصادقة، ثم احفظ. اترك هذه النافذة مفتوحة؛ سيُعاد اختبار الجهاز تلقائيًا كل 15 ثانية وسيستمر التثبيت فور استجابته.'
    Set-ControlText $script:SetupErrorLabel ('')
    $safeDetail = Get-ArabicDisplayText $Detail 'لم يستجب جهاز البصمة لاختبار الاتصال بعد.'
    Set-ControlText $script:SetupHintLabel ($safeDetail + ' ' + $guide)
    Set-ControlVisible $script:SetupRetryButton $true
    if ($script:DeviceAutoRetryCount -ge 40) { return }
    $localTimer = $script:DeviceAutoRetryTimer
    $timerAlive = $false
    try { $timerAlive = $localTimer -and -not $localTimer.IsDisposed } catch { }
    if (-not $timerAlive) {
        Stop-ScriptTimer 'DeviceAutoRetryTimer' $true
        $localTimer = New-Object System.Windows.Forms.Timer
        $localTimer.Interval = 15000
        $localTimer.Add_Tick({
            param($sender, $eventArgs)
            Complete-OneShotTimer $sender 'DeviceAutoRetryTimer'
            if ($script:SetupSucceeded) { return }
            try {
                $script:DeviceAutoRetryCount += 1
                $script:DeviceTestAttempts = 0
                Test-DeviceAndFinish
            } catch {
                [void](Ensure-DaemonRescue $true)
                Write-TechnicalDiagnostic 'إعادة اختبار جهاز البصمة تلقائيًا' $_.Exception
                Set-ControlText $script:SetupErrorLabel ((ConvertTo-ArabicErrorMessage $_.Exception 'حدث خطأ أثناء إعادة اختبار جهاز البصمة.') + ' لم تتوقف خدمة المزامنة؛ اضغط «إعادة المحاولة».')
                Set-ControlVisible $script:SetupRetryButton $true
                Refresh-ControlSafely $script:SetupForm
            }
        })
        $script:DeviceAutoRetryTimer = $localTimer
    }
    try { $localTimer.Stop() } catch { }
    [void](Start-TimerSafely $localTimer)
}

function Test-DeviceAndFinish {
    Set-SetupStep 6 'جارٍ التحقق من المصادقة ومن عمل جهاز البصمة...'
    $probe = Invoke-NodeMode '--test-device' 180
    $device = Get-DeviceMarker ([string]$probe.Output) '@@DEVICE@@'
    if ($device -and $device.kind -eq 'ok') {
        $okIp = ''
        try { $okIp = [string]$device.ip } catch { }
        if ((Test-IPv4 $okIp) -and $okIp -ne $script:DeviceIp) {
            # New address + working password: save it, update the
            # field, and ensure watcher/icon/daemon before --once.
            [void](Save-DiscoveredDeviceAddress $okIp $true)
        } elseif (Test-IPv4 $script:DeviceIp) {
            Set-ControlText $script:DeviceIpBox $script:DeviceIp
        }
        $test = Invoke-NodeMode '--once' 300
        if ($test.Output -match 'كيلاني: جديد') {
            Finish-SetupSuccess
            return
        }
        if ($test.Output -match 'رفض رمز الجهاز|كيلاني رفض رمز الجهاز') {
            Write-TechnicalDiagnostic 'رفض رمز الجهاز أثناء مزامنة الاختبار' ([string]$test.Output)
            if ($script:PairAttempt -lt 1) {
                $script:PairAttempt += 1
                $script:PairSucceeded = $false
                $script:EnvCommitted = $false
                $script:CommittedDeviceIp = ''
                Set-ControlText $script:SetupHintLabel ('رُفض الرمز؛ ستتم إعادة الربط مرة واحدة برمز جديد تلقائيًا...')
                Start-PairingProcess
                return
            }
        }
        if ($test.Output -match 'الجهاز رفض الدخول|قافل الدخول') {
            Show-DevicePasswordPrompt $script:DeviceIp 'يستجيب جهاز البصمة ويطلب المصادقة، لكن كلمة السر المحفوظة مرفوضة. أدخل كلمة السر الجديدة مرة واحدة ثم اضغط «متابعة».'
            return
        }
        Write-TechnicalDiagnostic 'مزامنة الاختبار بعد نجاح الجهاز' ([string]$test.Output)
        [void](Ensure-DaemonRescue $true)
        Set-SetupError 'يعمل جهاز البصمة وكلمة السر، لكن لم تكتمل مزامنة الاختبار بسبب تقطع الواي فاي. لم تُوقف الخدمة؛ فهي تعيد المحاولة بمهلات أطول وعبر HTTPS وSDK 8000، وسترسل البصمات المحفوظة على الجهاز فور عودة الاتصال دون حاجة إلى كابل.'
        return
    }
    # Any authentication response proves the terminal is reachable.
    if ($device -and ($device.kind -eq 'auth' -or $device.kind -eq 'locked')) {
        $deviceMessage = ''
        try { $deviceMessage = [string]$device.messageAr } catch { }
        $safeMessage = Get-ArabicDisplayText $deviceMessage 'يستجيب جهاز البصمة ويطلب المصادقة، لكن كلمة السر المحفوظة مرفوضة.'
        Show-DevicePasswordPrompt ([string]$device.ip) ($safeMessage + ' أدخل كلمة السر في الخانة الظاهرة ثم اضغط «متابعة».')
        return
    }
    if ($probe.Output -match 'الجهاز رفض الدخول|قافل الدخول') {
        Show-DevicePasswordPrompt $script:DeviceIp 'يستجيب جهاز البصمة ويطلب المصادقة، لكن كلمة السر المحفوظة مرفوضة. أدخل كلمة السر الجديدة مرة واحدة ثم اضغط «متابعة».'
        return
    }
    # Only a non-authentication failure earns a local-network scan.
    if ($script:DeviceTestAttempts -lt 1) {
        $script:DeviceTestAttempts += 1
        $deviceMessage = ''
        try { if ($device) { $deviceMessage = [string]$device.messageAr } } catch { }
        $reason = Get-ArabicDisplayText $deviceMessage 'لم يكتمل اختبار الجهاز.'
        Set-ControlText $script:SetupHintLabel ($reason + ' جارٍ البحث عن الجهاز في الشبكة تلقائيًا...')
        $scan = Invoke-NodeMode '--find-device' 180
        $scanResult = Get-DeviceMarker ([string]$scan.Output) '@@DEVICE_SCAN@@'
        $foundIp = ''
        $authIp = ''
        if ($scanResult -and $scanResult.found) { $foundIp = [string]$scanResult.found }
        elseif ($scan.Output -match 'DEVICE_FOUND=(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})') { $foundIp = $Matches[1] }
        if ($scanResult -and $scanResult.authHost) { $authIp = [string]$scanResult.authHost }
        elseif ($scan.Output -match 'DEVICE_AUTH_HOST=(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})') { $authIp = $Matches[1] }
        if (Test-IPv4 $foundIp) {
            # Incident path (2026-12-30): save the newly found
            # address immediately, update the address field, and
            # start rescue/icon/watcher BEFORE verifying again.
            [void](Save-DiscoveredDeviceAddress $foundIp $true)
            Set-ControlText $script:SetupHintLabel ('وُجد جهاز البصمة على العنوان (' + $foundIp + ') وكلمة السر تعمل؛ جارٍ التحقق من جديد...')
            Test-DeviceAndFinish
            return
        }
        if (Test-IPv4 $authIp) {
            Show-DevicePasswordPrompt $authIp 'وُجد جهاز البصمة مستجيبًا ويطلب المصادقة على هذا العنوان، لكن كلمة السر المحفوظة مرفوضة. أدخل كلمة السر الجديدة مرة واحدة ثم اضغط «متابعة».'
            return
        }
        Write-TechnicalDiagnostic 'البحث عن جهاز البصمة في الشبكة' ([string]$scan.Output)
    }
    # Another saved candidate may be tried only before a pairing
    # has been accepted/committed; never replace a valid binding.
    if (-not $script:PairSucceeded -and -not $script:EnvCommitted -and
        $script:CandidateIndex + 1 -lt @($script:Candidates).Count) {
        $script:CandidateIndex += 1
        $next = @($script:Candidates)[$script:CandidateIndex]
        $script:Candidate = $next
        $script:DeviceIp = [string]$next['DEVICE_IP']
        Set-ControlText $script:DeviceIpBox $script:DeviceIp
        if ([string]$next['DEVICE_USER']) { $script:DeviceUser = [string]$next['DEVICE_USER'] }
        $script:DevicePass = [string]$next['DEVICE_PASS']
        $script:DeviceTestAttempts = 0
        Stop-ScriptTimer 'DeviceAutoRetryTimer' $true
        $script:DeviceAutoRetryCount = 0
        $envMap = Read-EnvFile $EnvPath
        if ([string]$envMap['DEVICE_TOKEN']) { Write-EnvFile ([string]$envMap['DEVICE_TOKEN']) }
        Set-ControlText $script:SetupHintLabel ('لم يستجب العنوان الحالي بطلب مصادقة؛ جارٍ تجربة بيانات محفوظة أخرى تلقائيًا...')
        Test-DeviceAndFinish
        return
    }
    $deviceMessage = ''
    try { if ($device) { $deviceMessage = [string]$device.messageAr } } catch { }
    Write-TechnicalDiagnostic 'اختبار جهاز البصمة' ([string]$probe.Output)
    $detail = Get-ArabicDisplayText $deviceMessage 'لم يستجب جهاز البصمة لاختبار الاتصال.'
    if ($device -and $device.kind -in @('http-closed','timeout','http','unreachable','sdk','sdk-missing')) {
        Show-HttpEnableGuidance ('لم ينجح اختبار جهاز البصمة بعد، لذلك لن يُقال إن المزامنة تعمل. ' + $detail + ' حُفظ سجل التشخيص من دون كلمات سر.')
        return
    }
    Set-SetupError ('لم ينجح اختبار جهاز البصمة، لذلك لن يُقال إن المزامنة تعمل. ' + $detail + ' حُفظ سجل التشخيص من دون كلمات سر. اضغط «إعادة المحاولة» بعد التأكد من الشبكة ومن خدمة الويب في الجهاز.')
}

function Poll-Pairing {
    if ($script:CodeExpiresAt) {
        $left = [int]([Math]::Max(0, ($script:CodeExpiresAt - (Get-Date)).TotalSeconds))
        Set-ControlText $script:SetupCountdownLabel ('الرمز صالح لمدة ' + [Math]::Floor($left / 60) + ':' + ($left % 60).ToString('00') + ' دقيقة')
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
                        if (Test-ControlAlive $script:SetupForm) { try { $script:SetupForm.TopMost = $false } catch { } }
                        Set-SetupStep 5 'أدخل الرمز الكبير في كيلاني ضمن الحضور والانصراف، ثم أجهزة الحضور، ثم الربط برمز قصير.'
                    } elseif ($event.type -eq 'retry') {
                        Write-TechnicalDiagnostic 'إعادة محاولة الربط' ([string]$event.messageAr)
                        Set-ControlText $script:SetupHintLabel (Get-ArabicDisplayText ([string]$event.messageAr) 'تعذر إتمام الربط في هذه المحاولة؛ ستتم إعادة المحاولة تلقائيًا.')
                    } elseif ($event.type -eq 'error') {
                        Write-TechnicalDiagnostic 'خطأ أثناء الربط' ([string]$event.messageAr)
                        Set-SetupError ([string]$event.messageAr) $true 'الربط'
                    } elseif ($event.type -eq 'paired') {
                        $script:PairSucceeded = $true
                        Set-ControlText $script:SetupCodeLabel ('تم')
                        Set-ControlText $script:SetupCountdownLabel ('قُبل الرمز واستُخدم — لا تُدخله مرة أخرى')
                        Set-SetupStep 6 'اكتمل الربط؛ جارٍ التحقق من عمل كل شيء...'
                    }
                }
            }
        } catch { }
    }
    if ($script:PairProcess -and -not $script:PairProcess.HasExited -and $script:PairStartedAt -and ((Get-Date) - $script:PairStartedAt).TotalSeconds -gt 720) {
        try { Stop-Process -Id $script:PairProcess.Id -Force; $script:PairProcess.WaitForExit(5000) | Out-Null } catch { }
        $localPairTimer = $script:PairTimer
        Stop-TimerSafely $localPairTimer $false
        Set-SetupError 'استغرق الربط وقتًا أطول من اللازم فأُوقف بدلًا من بقائه معلقًا. اضغط «إعادة المحاولة» وسيُنشأ رمز جديد تلقائيًا.'
        return
    }
    if ($script:PairProcess -and $script:PairProcess.HasExited) {
        $localPairTimer = $script:PairTimer
        Stop-TimerSafely $localPairTimer $false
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
            Write-TechnicalDiagnostic 'توقف عملية الربط' $detail
            if ($script:PairAutoRetries -lt 3) {
                $script:PairAutoRetries += 1
                Set-ControlText $script:SetupErrorLabel ('')
                Set-ControlText $script:SetupHintLabel ('توقف الربط؛ ستتم إعادة المحاولة تلقائيًا برمز جديد، المحاولة ' + ($script:PairAutoRetries + 1) + ' من 4...')
                Start-Sleep -Seconds (3 * $script:PairAutoRetries)
                Start-PairingProcess
            } elseif (-not (Get-ControlText $script:SetupErrorLabel)) {
                Set-SetupError 'توقف الربط بعد أربع محاولات تلقائية. تأكد من عمل الاتصال بالإنترنت ثم اضغط «إعادة المحاولة».'
            }
        }
    }
}

function Begin-SetupWork {
    try {
        Stop-ScriptTimer 'DeviceAutoRetryTimer' $true
        if (-not $Reconfigure -and ($script:PairSucceeded -or $script:EnvCommitted)) {
            # Resume an accepted binding; never mint a new code,
            # restore an old env, or kill the healthy daemon.
            $committedEnv = Read-EnvFile $EnvPath
            if ([string]$committedEnv['DEVICE_TOKEN'] -match '^kdev_[A-Za-z0-9_-]{43}$') {
                if (Test-IPv4 ([string]$committedEnv['DEVICE_IP'])) {
                    $script:DeviceIp = [string]$committedEnv['DEVICE_IP']
                    $script:CommittedDeviceIp = $script:DeviceIp
                    Set-ControlText $script:DeviceIpBox $script:DeviceIp
                }
                if ([string]$committedEnv['DEVICE_USER']) { $script:DeviceUser = [string]$committedEnv['DEVICE_USER'] }
                if ([string]$committedEnv['DEVICE_PASS']) { $script:DevicePass = [string]$committedEnv['DEVICE_PASS'] }
                [void](Ensure-DaemonRescue $true)
                $script:DeviceTestAttempts = 0
                Test-DeviceAndFinish
                return
            }
        }
        $script:PairAutoRetries = 0
        $script:DeviceTestAttempts = 0
        $script:DeviceAutoRetryCount = 0
        $script:CandidateIndex = 0
        $script:ExistingHealthy = $false
        Set-SetupStep 1 'جارٍ فحص الربط الحالي قبل إيقاف أي شيء...'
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
                    $preflight = Invoke-NodeMode '--once' 300 $sourceSync
                }
                if ($freshDaemon -or ($preflight -and $preflight.Output -match 'كيلاني: جديد')) {
                    $script:ExistingHealthy = $true
                    Write-ReceptionDiagnostic 'الربط الحالي سليم وقرأ الجهاز قبل التحديث؛ لن يُنشأ رمز جديد ولن يُبطل الربط.'
                } else {
                    Write-ReceptionDiagnostic ('لم ينجح فحص الربط الحالي قبل التحديث: ' + $(if ($preflight) { [string]$preflight.Output } else { 'حالة قديمة' }))
                }
            }
        }
        Set-SetupStep 1 'جارٍ إيقاف النسخ القديمة لحظة التحديث فقط...'
        $remaining = Stop-OldCopies
        if (-not $script:OwnsMutex -and $script:Mutex) {
            for ($i = 0; $i -lt 60 -and -not $script:OwnsMutex; $i++) {
                try { $script:OwnsMutex = $script:Mutex.WaitOne(0) }
                catch [System.Threading.AbandonedMutexException] { $script:OwnsMutex = $true }
                if (-not $script:OwnsMutex) {
                    if ($i -eq 20 -or $i -eq 40) { $remaining = Stop-OldCopies }
                    Start-Sleep -Milliseconds 250
                    Refresh-ControlSafely $script:SetupForm
                }
            }
            if (-not $script:OwnsMutex) {
                Set-SetupError 'ما تزال عملية مزامنة قديمة مفتوحة رغم المحاولات التلقائية؛ فقد تكون عاملة من حساب آخر في نظام التشغيل. اضغط «إعادة المحاولة» وستتم المحاولة تلقائيًا من جديد.'
                return
            }
        }
        if (-not $script:NodePath -or -not (Test-Path $script:NodePath)) {
            $script:NodePath = Find-NodePath
        }
        if (-not $script:NodePath) {
            $seen = ''
            Set-SetupError 'برنامج تشغيل المزامنة غير مثبت أو نسخته قديمة؛ تحتاج المزامنة إلى الإصدار 18 أو أحدث. ثبّت الإصدار المستقر الأحدث ثم اضغط «إعادة المحاولة» هنا.'
            return
        }
        Set-SetupStep 2 'جارٍ تثبيت نسخة واحدة في مكان ثابت...'
        Install-FixedCopy
        [void](Repair-ReceptionPc)
        Set-SetupStep 3 'جارٍ البحث عن بيانات جهاز البصمة المحفوظة...'
        if (@($script:Candidates).Count -eq 0 -and -not $Reconfigure) { $script:Candidates = @(Find-CandidateEnvs) }
        if ($script:ExistingHealthy -and @($script:Candidates).Count -gt 0) {
            $script:Candidate = @($script:Candidates)[0]
            $script:DeviceIp = [string]$script:Candidate['DEVICE_IP']
            if ([string]$script:Candidate['DEVICE_USER']) { $script:DeviceUser = [string]$script:Candidate['DEVICE_USER'] }
            $script:DevicePass = [string]$script:Candidate['DEVICE_PASS']
            $script:EnvCommitted = $true
            $script:CommittedDeviceIp = $script:DeviceIp
            Set-ControlText $script:DeviceIpBox $script:DeviceIp
            Write-EnvFile ([string]$script:Candidate['DEVICE_TOKEN'])
            [void](Ensure-DaemonRescue $true)
            Set-ControlText $script:SetupCodeLabel ('تم')
            Set-ControlText $script:SetupCountdownLabel ('الربط الحالي سليم — لا يوجد رمز جديد')
            Set-ControlText $script:SetupHintLabel ('كان الربط الحالي عاملًا وقرأ الجهاز؛ حُدّث البرنامج وستعمل الخدمة بالربط نفسه من دون رمز جديد.')
            Finish-SetupSuccess
            return
        }
        if (@($script:Candidates).Count -gt 0) {
            $script:Candidate = @($script:Candidates)[0]
            $script:DeviceIp = [string]$script:Candidate['DEVICE_IP']
            if ([string]$script:Candidate['DEVICE_USER']) { $script:DeviceUser = [string]$script:Candidate['DEVICE_USER'] }
            $script:DevicePass = [string]$script:Candidate['DEVICE_PASS']
            Set-ControlText $script:DeviceIpBox $script:DeviceIp
            Set-ControlText $script:SetupHintLabel ('وُجدت بيانات الجهاز (' + $script:DeviceIp + ')؛ سيستمر التثبيت تلقائيًا من دون أسئلة.')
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
                Set-SetupStep 6 'وُجد ربط سابق معتمد؛ جارٍ التحقق من عمل كل شيء...'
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
                Set-SetupStep 6 'وُجد ربط محفوظ؛ جارٍ التحقق من المصادقة ومن عمل جهاز البصمة...'
                $verify = Invoke-NodeMode '--verify-auth' 120
                if ($verify.Output -match 'المصادقة ناجحة') {
                    $script:EnvCommitted = $true
                    $script:CommittedDeviceIp = $script:DeviceIp
                    Set-ControlText $script:DeviceIpBox $script:DeviceIp
                    Write-EnvFile $savedToken
                    [void](Ensure-DaemonRescue $true)
                    Test-DeviceAndFinish
                    return
                }
                $auth = Get-DeviceMarker ([string]$verify.Output) '@@AUTH@@'
                if (-not $auth -or [string]$auth.kind -ne 'auth') {
                    $diagnose = Invoke-NodeMode '--diagnose' 60
                    Write-ReceptionDiagnostic ('تعذر تأكيد الربط من دون رفض صريح للمصادقة: ' + [string]$verify.Output + ' | ' + [string]$diagnose.Output)
                    $script:EnvCommitted = $true
                    $script:CommittedDeviceIp = $script:DeviceIp
                    [void](Ensure-DaemonRescue $true)
                    $repair = if ($script:ReceptionRepairSummary) { ' إصلاحات حاسوب الاستقبال: ' + $script:ReceptionRepairSummary + '.' } else { '' }
                    Write-TechnicalDiagnostic 'تعذر الوصول إلى كيلاني من حاسوب الاستقبال' ([string]$diagnose.Output)
                    Set-SetupError ('تعذر الوصول إلى كيلاني من حاسوب الاستقبال؛ لذلك لن يُنشأ رمز جديد ولن يُبطل الربط المحفوظ. الخدمة تعمل وستحاول كل 30 ثانية وسترسل البصمات المحفوظة فور عودة الشبكة.' + $repair)
                    return
                }
            }
            $script:CandidateIndex = 0
            $script:Candidate = @($script:Candidates)[0]
            $script:DeviceIp = [string]$script:Candidate['DEVICE_IP']
            if ([string]$script:Candidate['DEVICE_USER']) { $script:DeviceUser = [string]$script:Candidate['DEVICE_USER'] }
            $script:DevicePass = [string]$script:Candidate['DEVICE_PASS']
            Set-ControlText $script:SetupHintLabel ('لم يعد الربط المحفوظ صالحًا؛ سيُنشأ رمز ربط جديد تلقائيًا...')
            Start-PairingProcess
        } else {
            Set-ControlText $script:SetupHintLabel ('أدخل بيانات جهاز البصمة مرة واحدة، وبعدها سيبدأ الربط تلقائيًا.')
            Set-ControlVisible $script:DevicePanel $true
            Set-FormAcceptButtonSafely $script:SetupForm $script:ContinueButton
            $script:AfterDeviceData = 'pair'
        }
    } catch {
        [void](Ensure-DaemonRescue $true)
        Write-TechnicalDiagnostic 'خطأ أثناء التثبيت' $_.Exception
        Set-SetupError ((ConvertTo-ArabicErrorMessage $_.Exception 'حدث خطأ أثناء التثبيت.') + ' اضغط «إعادة المحاولة»، وإذا تكرر الخطأ فأرسل لقطة هذه الشاشة فقط.')
    }
}

function Show-SetupForm {
    if (Test-ControlAlive $script:SetupForm) {
        [void](Show-ControlSafely $script:SetupForm)
        Begin-SetupWork
        return
    }
    try {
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
    Set-ControlText $script:SetupStepLabel ('الخطوة 1 من 6: جارٍ البدء...')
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
    $codeTitle.Text = 'رمز الربط'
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
    Set-ControlText $script:SetupHintLabel ('سيبدأ الربط تلقائيًا، من دون ضغط مفتاح الإدخال ومن دون أسئلة.')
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
        param($sender, $eventArgs)
        try {
            $ip = (Get-ControlText $script:DeviceIpBox).Trim()
            $pass = Get-ControlText $script:DevicePassBox
            if (-not (Test-IPv4 $ip)) { Set-SetupError 'عنوان الجهاز غير صحيح؛ ينبغي أن يتكون من أربعة أرقام تفصل بينها نقاط، مثل 192.168.1.162.' $false; return }
            if (-not $pass) { Set-SetupError 'أدخل كلمة سر الجهاز مرة واحدة.' $false; return }
            $script:DeviceIp = $ip
            $script:DevicePass = $pass
            Set-ControlVisible $script:DevicePanel $false
            Set-FormAcceptButtonSafely $script:SetupForm $null
            Set-ControlText $script:SetupErrorLabel ('')
            if ($script:AfterDeviceData -eq 'retry-test') {
                $envMap = Read-EnvFile $EnvPath
                $savedToken = [string]$envMap['DEVICE_TOKEN']
                if ($savedToken -notmatch '^kdev_[A-Za-z0-9_-]{43}$') {
                    Set-SetupError 'لا يوجد ربط صالح محفوظ لاستكمال الاختبار. اضغط «إعادة المحاولة».'
                    return
                }
                $script:EnvCommitted = $true
                $script:CommittedDeviceIp = $ip
                Write-EnvFile $savedToken
                [void](Ensure-DaemonRescue $true)
                Test-DeviceAndFinish
            } else {
                Start-PairingProcess
            }
        } catch {
            [void](Ensure-DaemonRescue $true)
            Write-TechnicalDiagnostic 'زر متابعة بيانات الجهاز' $_.Exception
            Set-ControlText $script:SetupErrorLabel ((ConvertTo-ArabicErrorMessage $_.Exception 'حدث خطأ أثناء حفظ بيانات الجهاز.') + ' اضغط «إعادة المحاولة».')
            Set-ControlVisible $script:SetupRetryButton $true
            Refresh-ControlSafely $script:SetupForm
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
        param($sender, $eventArgs)
        try {
            if (-not $script:PairSucceeded -and -not $script:EnvCommitted) { $script:PairAttempt = 0 }
            Set-ControlText $script:SetupErrorLabel ('')
            Set-ControlVisible $sender $false
            Begin-SetupWork
        } catch {
            [void](Ensure-DaemonRescue $true)
            Write-TechnicalDiagnostic 'زر إعادة محاولة التثبيت' $_.Exception
            Set-ControlText $script:SetupErrorLabel ((ConvertTo-ArabicErrorMessage $_.Exception 'حدث خطأ أثناء إعادة المحاولة.') + ' لم تتوقف خدمة المزامنة.')
            Set-ControlVisible $script:SetupRetryButton $true
            Refresh-ControlSafely $script:SetupForm
        }
    })
    $form.Controls.Add($script:SetupRetryButton)

    $closeButton = New-Object System.Windows.Forms.Button
    $closeButton.Text = 'إغلاق'
    $closeButton.Size = New-Object System.Drawing.Size(130, 42)
    $closeButton.Location = New-Object System.Drawing.Point(470, 555)
    $closeButton.Add_Click({
        param($sender, $eventArgs)
        try {
            if ($script:PairSucceeded -or $script:EnvCommitted) {
                [void](Ensure-DaemonRescue $true)
                Hide-ControlSafely $script:SetupForm
                return
            }
            if ($script:PairProcess -and -not $script:PairProcess.HasExited) {
                try { Stop-Process -Id $script:PairProcess.Id -Force -ErrorAction SilentlyContinue } catch { }
            }
            $localPairTimer = $script:PairTimer
            Stop-TimerSafely $localPairTimer $false
            Hide-ControlSafely $script:SetupForm
            if (-not (Test-ControlAlive $script:NotifyIcon)) { [System.Windows.Forms.Application]::Exit() }
        } catch { Write-TechnicalDiagnostic 'زر إغلاق نافذة التثبيت' $_.Exception }
    })
    $form.Controls.Add($closeButton)

    $form.Add_FormClosing({
        param($sender, $e)
        try {
            if ($script:Exiting) { return }
            $e.Cancel = $true
            if ($script:PairSucceeded -or $script:EnvCommitted) {
                [void](Ensure-DaemonRescue $true)
                Hide-ControlSafely $sender
                return
            }
            if (-not (Test-ControlAlive $script:NotifyIcon)) {
                if ($script:PairProcess -and -not $script:PairProcess.HasExited) {
                    try { Stop-Process -Id $script:PairProcess.Id -Force -ErrorAction SilentlyContinue } catch { }
                }
                $localPairTimer = $script:PairTimer
                Stop-TimerSafely $localPairTimer $false
                Hide-ControlSafely $sender
                [System.Windows.Forms.Application]::Exit()
            } else {
                Hide-ControlSafely $sender
            }
        } catch { Write-TechnicalDiagnostic 'إغلاق نافذة التثبيت' $_.Exception }
    })

    [void](Ensure-PairTimer)
    $script:SetupForm = $form
    $form.Add_Shown({
        param($sender, $eventArgs)
        try { [System.IO.File]::WriteAllText((Join-Path $InstallDir 'ready.flag'), (Get-Date).ToString('o')) } catch { }
        Stop-ScriptTimer 'SetupStartTimer' $true
        $localTimer = New-Object System.Windows.Forms.Timer
        $localTimer.Interval = 300
        $localTimer.Add_Tick({
            param($timerSender, $timerEventArgs)
            Complete-OneShotTimer $timerSender 'SetupStartTimer'
            try {
                Begin-SetupWork
            } catch {
                [void](Ensure-DaemonRescue $true)
                Write-TechnicalDiagnostic 'بدء عمل التثبيت' $_.Exception
                Set-ControlText $script:SetupErrorLabel ((ConvertTo-ArabicErrorMessage $_.Exception 'حدث خطأ أثناء بدء التثبيت.') + ' اضغط «إعادة المحاولة».')
                Set-ControlVisible $script:SetupRetryButton $true
                Refresh-ControlSafely $script:SetupForm
            }
        })
        $script:SetupStartTimer = $localTimer
        [void](Start-TimerSafely $localTimer)
    })
    [void](Show-ControlSafely $form)
    } catch {
        [void](Ensure-DaemonRescue $true)
        Write-TechnicalDiagnostic 'إنشاء نافذة التثبيت' $_.Exception
        try {
            [System.Windows.Forms.MessageBox]::Show(((ConvertTo-ArabicErrorMessage $_.Exception 'تعذر فتح نافذة التثبيت.') + ' لم تتوقف خدمة المزامنة إن كانت عاملة؛ شغّل ملف بدء التثبيت مرة واحدة.'), 'مزامنة بصمة كيلاني') | Out-Null
        } catch { }
    }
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
        try { [System.Windows.Forms.Application]::SetUnhandledExceptionMode([System.Windows.Forms.UnhandledExceptionMode]::CatchException) } catch { }
        [System.Windows.Forms.Application]::add_ThreadException({
            param($sender, $e)
            $localException = $null
            try { $localException = $e.Exception } catch { }
            # Rescue first: watcher/icon/daemon are ensured before
            # logging or displaying anything, and a display error
            # must never kill installation or synchronization.
            try { [void](Ensure-DaemonRescue $true) } catch { }
            Write-TechnicalDiagnostic 'خطأ في واجهة مزامنة بصمة كيلاني' $localException
            if ($script:UiErrorHandling) { return }
            $script:UiErrorHandling = $true
            try {
                $reason = ConvertTo-ArabicErrorMessage $localException 'حدث خطأ غير متوقع في واجهة مزامنة بصمة كيلاني.'
                $message = $reason + ' لم تتوقف خدمة المزامنة، ولم يُلغَ الربط المقبول. اضغط «إعادة المحاولة» للمتابعة من الخطوة الحالية.'
                if (Test-ControlAlive $script:SetupForm) {
                    Set-ControlText $script:SetupErrorLabel $message
                    Set-ControlVisible $script:SetupRetryButton $true
                    Refresh-ControlSafely $script:SetupForm
                } elseif (Test-ControlAlive $script:NotifyIcon) {
                    try { $script:NotifyIcon.ShowBalloonTip(7000, 'مزامنة بصمة كيلاني', $message, [System.Windows.Forms.ToolTipIcon]::Warning) } catch { }
                } else {
                    try { [System.Windows.Forms.MessageBox]::Show($message, 'مزامنة بصمة كيلاني') | Out-Null } catch { }
                }
            } catch {
                Write-TechnicalDiagnostic 'عرض خطأ الواجهة' $_.Exception
            } finally {
                $script:UiErrorHandling = $false
            }
        })
    } catch { }


    if (-not $Setup -and -not $Reconfigure -and (Test-Path $StopFlagPath)) { exit 0 }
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
    $localException = $_.Exception
    try { [void](Ensure-DaemonRescue $true) } catch { }
    Write-TechnicalDiagnostic 'خطأ عام في مزامنة بصمة كيلاني' $localException
    try {
        $message = (ConvertTo-ArabicErrorMessage $localException 'حدث خطأ غير متوقع في مزامنة بصمة كيلاني.') + ' أرسل لقطة هذه الشاشة فقط إذا تكرر الخطأ.'
        [System.Windows.Forms.MessageBox]::Show($message, 'مزامنة بصمة كيلاني') | Out-Null
    } catch { }
    # If rescue started the tray in this process, keep the message
    # loop alive instead of exiting and killing the daemon with it.
    if (Test-ControlAlive $script:NotifyIcon) {
        try { [System.Windows.Forms.Application]::Run() } catch { }
    }
    exit 1
}
