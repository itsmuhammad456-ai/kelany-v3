# Kelany fingerprint SDK bridge (Windows, 32-bit PowerShell).
# Reads one JSON object from stdin:
#   { dllPath, host, port, user, pass, requests:[{method,uri,body}] }
# Writes one JSON object to stdout. Credentials are never printed.
# Uses the HCNetSDK.dll already installed with SADP/iVMS-4200 on this
# PC; Kelany does not redistribute Hikvision's DLL. STDXMLConfig
# tunnels the same ISAPI request over SDK port 8000 when the
# terminal's HTTP/HTTPS web service is disabled or hung.
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

function Write-Result($Value) {
    [Console]::Out.WriteLine(($Value | ConvertTo-Json -Compress -Depth 8))
}

try {
    $raw = [Console]::In.ReadToEnd()
    $inputData = $raw | ConvertFrom-Json
    $dllPath = [string]$inputData.dllPath
    if (-not $dllPath -or -not (Test-Path -LiteralPath $dllPath)) {
        Write-Result @{ ok = $false; stage = 'dll'; errorCode = 0; statusText = 'لم يُعثر على مكتبة HCNetSDK.dll على هذا الحاسوب.' }
        exit 0
    }
    $dllDir = Split-Path -Parent $dllPath
    try { Set-Location -LiteralPath $dllDir } catch { }
    $escapedDll = $dllPath.Replace('\', '\\').Replace('"', '\"')

    $code = @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class KelanyHikSdk {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool SetDllDirectory(string lpPathName);

    [DllImport("$escapedDll", CallingConvention = CallingConvention.StdCall)]
    public static extern bool NET_DVR_Init();

    [DllImport("$escapedDll", CallingConvention = CallingConvention.StdCall)]
    public static extern bool NET_DVR_Cleanup();

    [DllImport("$escapedDll", CallingConvention = CallingConvention.StdCall)]
    public static extern bool NET_DVR_SetConnectTime(uint dwWaitTime, uint dwTryTimes);

    [DllImport("$escapedDll", CallingConvention = CallingConvention.StdCall)]
    public static extern int NET_DVR_Login_V30(string sDVRIP, ushort wDVRPort, string sUserName, string sPassword, byte[] lpDeviceInfo);

    [DllImport("$escapedDll", CallingConvention = CallingConvention.StdCall)]
    public static extern bool NET_DVR_Logout_V30(int lUserID);

    [DllImport("$escapedDll", CallingConvention = CallingConvention.StdCall)]
    public static extern uint NET_DVR_GetLastError();

    [StructLayout(LayoutKind.Sequential)]
    public struct XmlConfigInput {
        public uint dwSize;
        public IntPtr lpRequestUrl;
        public uint dwRequestUrlLen;
        public IntPtr lpInBuffer;
        public uint dwInBufferSize;
        public uint dwRecvTimeOut;
        public byte byForceEncrpt;
        public byte byNumOfMultiPart;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 30)]
        public byte[] byRes;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct XmlConfigOutput {
        public uint dwSize;
        public IntPtr lpOutBuffer;
        public uint dwOutBufferSize;
        public uint dwReturnedXmlSize;
        public IntPtr lpStatusBuffer;
        public uint dwStatusSize;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 32)]
        public byte[] byRes;
    }

    [DllImport("$escapedDll", CallingConvention = CallingConvention.StdCall)]
    public static extern bool NET_DVR_STDXMLConfig(int lUserID, ref XmlConfigInput lpInputParam, ref XmlConfigOutput lpOutputParam);

    public static string ReadBuffer(IntPtr ptr, uint size, int capacity) {
        if (ptr == IntPtr.Zero || capacity <= 0) return "";
        int length = size > 0 && size <= capacity ? (int)size : capacity;
        byte[] bytes = new byte[length];
        Marshal.Copy(ptr, bytes, 0, length);
        int end = Array.IndexOf(bytes, (byte)0);
        if (end >= 0) length = end;
        return Encoding.UTF8.GetString(bytes, 0, length);
    }

    public static bool StdXml(int userId, string method, string uri, string body,
                              out string responseBody, out string statusText, out uint errorCode) {
        responseBody = "";
        statusText = "";
        errorCode = 0;
        byte[] urlBytes = Encoding.ASCII.GetBytes(method + " " + uri);
        byte[] bodyBytes = Encoding.UTF8.GetBytes(body ?? "");
        const int outCapacity = 1024 * 1024;
        const int statusCapacity = 64 * 1024;
        IntPtr urlPtr = Marshal.AllocHGlobal(Math.Max(1, urlBytes.Length));
        IntPtr bodyPtr = Marshal.AllocHGlobal(Math.Max(1, bodyBytes.Length));
        IntPtr outPtr = Marshal.AllocHGlobal(outCapacity);
        IntPtr statusPtr = Marshal.AllocHGlobal(statusCapacity);
        try {
            Marshal.Copy(urlBytes, 0, urlPtr, urlBytes.Length);
            if (bodyBytes.Length > 0) Marshal.Copy(bodyBytes, 0, bodyPtr, bodyBytes.Length);
            for (int i = 0; i < outCapacity; i += 4096) Marshal.WriteByte(outPtr, i, 0);
            for (int i = 0; i < statusCapacity; i += 4096) Marshal.WriteByte(statusPtr, i, 0);

            XmlConfigInput input = new XmlConfigInput();
            input.dwSize = (uint)Marshal.SizeOf(typeof(XmlConfigInput));
            input.lpRequestUrl = urlPtr;
            input.dwRequestUrlLen = (uint)urlBytes.Length;
            input.lpInBuffer = bodyPtr;
            input.dwInBufferSize = (uint)bodyBytes.Length;
            input.dwRecvTimeOut = 10000;
            input.byForceEncrpt = 0;
            input.byNumOfMultiPart = 0;
            input.byRes = new byte[30];

            XmlConfigOutput output = new XmlConfigOutput();
            output.dwSize = (uint)Marshal.SizeOf(typeof(XmlConfigOutput));
            output.lpOutBuffer = outPtr;
            output.dwOutBufferSize = (uint)outCapacity;
            output.dwReturnedXmlSize = 0;
            output.lpStatusBuffer = statusPtr;
            output.dwStatusSize = (uint)statusCapacity;
            output.byRes = new byte[32];

            bool ok = NET_DVR_STDXMLConfig(userId, ref input, ref output);
            responseBody = ReadBuffer(outPtr, output.dwReturnedXmlSize, outCapacity);
            statusText = ReadBuffer(statusPtr, 0, statusCapacity);
            if (!ok) errorCode = NET_DVR_GetLastError();
            return ok;
        } finally {
            Marshal.FreeHGlobal(urlPtr);
            Marshal.FreeHGlobal(bodyPtr);
            Marshal.FreeHGlobal(outPtr);
            Marshal.FreeHGlobal(statusPtr);
        }
    }
}
"@
    Add-Type -TypeDefinition $code -Language CSharp
    [void][KelanyHikSdk]::SetDllDirectory($dllDir)
    if (-not [KelanyHikSdk]::NET_DVR_Init()) {
        Write-Result @{ ok = $false; stage = 'init'; errorCode = [int][KelanyHikSdk]::NET_DVR_GetLastError(); statusText = 'تعذر تهيئة مكتبة SDK.' }
        exit 0
    }
    try {
        [void][KelanyHikSdk]::NET_DVR_SetConnectTime(3000, 1)
        $deviceInfo = New-Object byte[] 256
        $userId = [KelanyHikSdk]::NET_DVR_Login_V30(
            [string]$inputData.host,
            [uint16]([int]$inputData.port),
            [string]$inputData.user,
            [string]$inputData.pass,
            $deviceInfo
        )
        if ($userId -lt 0) {
            Write-Result @{
                ok = $false; stage = 'login'
                errorCode = [int][KelanyHikSdk]::NET_DVR_GetLastError()
                statusText = 'تعذر تسجيل الدخول إلى جهاز البصمة عبر SDK.'
            }
            exit 0
        }
        try {
            $results = @()
            foreach ($request in @($inputData.requests)) {
                $responseBody = ''
                $statusText = ''
                $errorCode = [uint32]0
                $ok = [KelanyHikSdk]::StdXml(
                    $userId,
                    [string]$request.method,
                    [string]$request.uri,
                    [string]$request.body,
                    [ref]$responseBody,
                    [ref]$statusText,
                    [ref]$errorCode
                )
                $results += @{
                    ok = [bool]$ok
                    body = $responseBody
                    statusText = $statusText
                    errorCode = [int]$errorCode
                }
                if (-not $ok) { break }
            }
            $allOk = @($results | Where-Object { -not $_.ok }).Count -eq 0
            Write-Result @{ ok = [bool]$allOk; stage = 'request'; results = $results }
        } finally {
            [void][KelanyHikSdk]::NET_DVR_Logout_V30($userId)
        }
    } finally {
        [void][KelanyHikSdk]::NET_DVR_Cleanup()
    }
} catch {
    # Never echo the exception verbatim: it must not carry credentials
    # and is often English. Classify it to a specific Arabic reason;
    # sync.mjs records only the stage/code, never this raw text.
    $reasonAr = 'حدث خطأ أثناء تشغيل جسر SDK.'
    try {
        $exType = $_.Exception.GetType().FullName
        if ($exType -match 'DllNotFound|BadImageFormat') { $reasonAr = 'مكتبة SDK غير متوافقة مع هذا الحاسوب أو ناقصة منه.' }
        elseif ($exType -match 'UnauthorizedAccess') { $reasonAr = 'رفض نظام التشغيل منح الإذن اللازم لتشغيل جسر SDK.' }
        elseif ($exType -match 'FileNotFound|DirectoryNotFound') { $reasonAr = 'لم يُعثر على ملف مطلوب لتشغيل جسر SDK.' }
        elseif ($exType -match 'Argument|Format|Json') { $reasonAr = 'وصلت بيانات غير سليمة إلى جسر SDK.' }
    } catch { }
    Write-Result @{ ok = $false; stage = 'bridge'; errorCode = 0; statusText = $reasonAr }
}
