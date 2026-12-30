# جسر مستقبل ISUP/EHome لمزامنة بصمة كيلاني.
# يقرأ الإعدادات من الإدخال القياسي فقط، ولا يعرض مفتاح الربط في سطر الأوامر أو السجل.
# لا يستدعي دوال المكتبة الأصلية بتوقيعات مخمّنة؛ يتحقق من وجود المكتبات وصادراتها،
# ولا يعلن الجاهزية إلا لملف واجهة موثّق ومطبّق.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Write-BridgeMessage([hashtable]$Message) {
    [Console]::Out.WriteLine(($Message | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
}

try {
    $raw = [Console]::In.ReadToEnd()
    if ([string]::IsNullOrWhiteSpace($raw)) { throw 'missing-config' }
    $cfg = $raw | ConvertFrom-Json
    $cmsDll = [string]$cfg.cmsDll
    $alarmDll = [string]$cfg.alarmDll
    $apiProfile = [string]$cfg.apiProfile
    if (-not (Test-Path -LiteralPath $cmsDll) -or -not (Test-Path -LiteralPath $alarmDll)) {
        Write-BridgeMessage @{ type = 'unavailable'; reason = 'library-missing' }
        exit 3
    }

    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class KelanyIsupNative {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr LoadLibrary(string path);
    [DllImport("kernel32.dll", CharSet = CharSet.Ansi, SetLastError = true)]
    public static extern IntPtr GetProcAddress(IntPtr module, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool FreeLibrary(IntPtr module);
}
"@

    $cms = [KelanyIsupNative]::LoadLibrary($cmsDll)
    $alarm = [KelanyIsupNative]::LoadLibrary($alarmDll)
    try {
        if ($cms -eq [IntPtr]::Zero -or $alarm -eq [IntPtr]::Zero) {
            Write-BridgeMessage @{ type = 'unavailable'; reason = 'library-load-failed' }
            exit 3
        }
        $cmsExports = @('NET_ECMS_StartListen', 'NET_ECMS_Init', 'NET_ECMS_GetLastError', 'NET_ECMS_SetSDKLocalCfg')
        $alarmExports = @('NET_EALARM_StartListen', 'NET_EALARM_Init', 'NET_EALARM_GetLastError')
        $cmsFound = @($cmsExports | Where-Object { [KelanyIsupNative]::GetProcAddress($cms, $_) -ne [IntPtr]::Zero })
        $alarmFound = @($alarmExports | Where-Object { [KelanyIsupNative]::GetProcAddress($alarm, $_) -ne [IntPtr]::Zero })
        if ($cmsFound.Count -eq 0 -or $alarmFound.Count -eq 0) {
            Write-BridgeMessage @{ type = 'unavailable'; reason = 'exports-missing' }
            exit 3
        }
        if ($apiProfile -ne 'verified-ehome-v1') {
            Write-BridgeMessage @{ type = 'unavailable'; reason = 'api-unverified' }
            exit 3
        }
        # لا توجد في هذه الحزمة ترويسات هيكفيجن موثّقة لبنى التسجيل والإنذار؛
        # استدعاء الدوال بتخمين قد يوقف العملية أو يرفض الجهاز. يبقى دفع HTTP
        # الفوري وقراءة المتأخرات عاملين حتى تتوفر واجهة موثّقة قابلة للاختبار.
        Write-BridgeMessage @{ type = 'unavailable'; reason = 'api-profile-not-implemented' }
        exit 3
    } finally {
        if ($alarm -ne [IntPtr]::Zero) { [void][KelanyIsupNative]::FreeLibrary($alarm) }
        if ($cms -ne [IntPtr]::Zero) { [void][KelanyIsupNative]::FreeLibrary($cms) }
    }
} catch {
    Write-BridgeMessage @{ type = 'error'; reason = 'bridge-failed' }
    exit 1
}
