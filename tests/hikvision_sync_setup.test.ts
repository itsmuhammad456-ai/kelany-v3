import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Guards the Arabic tray installer against the live 2026-12-29
 * failures: cmd mangled Arabic and hung silently at pairing, old
 * extracted folders kept polling with dead tokens, and the 30-second
 * sync lived in a black console window.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const syncDir = path.join(here, '..', 'tools', 'hikvision-sync');
const setupPs1Bytes = fs.readFileSync(path.join(syncDir, 'setup.ps1'));
const setupPs1 = setupPs1Bytes.toString('utf8');
const trayBytes = fs.readFileSync(path.join(syncDir, 'tray.ps1'));
const tray = trayBytes.toString('utf8');
const bat = fs.readFileSync(path.join(syncDir, 'setup.bat'), 'utf8');
const sync = fs.readFileSync(path.join(syncDir, 'sync.mjs'), 'utf8');
const sdkBridgeBytes = fs.readFileSync(path.join(syncDir, 'sdk-bridge.ps1'));
const sdkBridge = sdkBridgeBytes.toString('utf8');
const isupBridgeBytes = fs.readFileSync(path.join(syncDir, 'isup-bridge.ps1'));
const isupBridge = isupBridgeBytes.toString('utf8');

function assertBomCrlf(bytes: Buffer, text: string) {
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.ok(text.includes('\r\n'), 'expected CRLF line endings');
  assert.ok(!/(?<!\r)\n/.test(text), 'expected no LF-only line endings');
}

test('PowerShell files are UTF-8 BOM + CRLF so Arabic survives PS 5.1', () => {
  assertBomCrlf(setupPs1Bytes, setupPs1);
  assertBomCrlf(trayBytes, tray);
  assertBomCrlf(sdkBridgeBytes, sdkBridge);
  assertBomCrlf(isupBridgeBytes, isupBridge);
  assert.ok(tray.includes('تثبيت مزامنة بصمة كيلاني'));
  assert.ok(tray.includes('RightToLeft'));
});

test('setup.bat is double-click only: hidden Arabic window, no console prompt', () => {
  assert.match(bat, /setup\.ps1"/);
  assert.match(setupPs1, /tray\.ps1/);
  assert.match(setupPs1, /'-Setup'/);
  assert.match(bat, /-WindowStyle Hidden/);
  assert.match(bat, /-STA/);
  assert.doesNotMatch(bat, /^\s*(pause|set \/p)\b/im);
  assert.ok(!/(?<!\r)\n/.test(bat), 'expected CRLF line endings in .bat');
  assert.match(setupPs1, /tray\.ps1/);
});

test('installer is decisive: fixed folder, kills old copies/tasks/shortcuts, clears stray env', () => {
  assert.ok(tray.includes("$InstallBase = $env:LOCALAPPDATA"));
  assert.ok(tray.includes("Join-Path $InstallBase 'KelanyFingerprintSync'"));
  assert.match(tray, /Get-CimInstance Win32_Process/);
  assert.match(tray, /Stop-Process -Id/);
  assert.match(tray, /Unregister-ScheduledTask/);
  assert.match(tray, /Remove-Item \$lnk\.FullName/);
  assert.match(tray, /SetEnvironmentVariable\(\$name, \$null, 'User'\)/);
  assert.match(tray, /Find-CandidateEnv/);
  assert.match(tray, /--verify-auth/);
  assert.match(tray, /POLL_SECONDS=30/);
});

test('pairing is automatic with big code, countdown, shared log read, explicit errors', () => {
  assert.match(tray, /Start-PairingProcess/);
  assert.match(tray, /--events/);
  assert.match(tray, /Consolas', 44/);
  assert.match(tray, /SetupCountdownLabel/);
  assert.match(tray, /FileShare\]::ReadWrite/);
  assert.match(tray, /PairLinesSeen/);
  assert.match(tray, /إعادة المحاولة/);
  assert.doesNotMatch(tray, /Read-Host/);
  assert.match(sync, /requestJsonWithDeadline/);
  assert.match(sync, /KELANY_TIMEOUT/);
  assert.match(sync, /startAttempts/);
});

test('30-second sync lives behind a tray icon with status and start/stop', () => {
  assert.match(tray, /NotifyIcon/);
  assert.match(tray, /آخر مزامنة/);
  assert.match(tray, /آخر بصمة/);
  assert.match(tray, /تشغيل المزامنة/);
  assert.match(tray, /إيقاف المزامنة/);
  assert.match(tray, /GetFolderPath\('Desktop'\)/);
  assert.match(tray, /GetFolderPath\('Startup'\)/);
  assert.match(tray, /New-ScheduledTaskTrigger -AtLogOn/);
  assert.match(tray, /-RestartCount 3/);
  assert.doesNotMatch(tray, /-RestartCount 999/);
  assert.match(sync, /writeSyncStatus/);
  assert.match(sync, /status\.json/);
});

test('sync refuses a second copy and stays alive retrying on 401', () => {
  assert.match(sync, /acquireSingleInstanceLock/);
  assert.match(sync, /globalLockPath/);
  assert.match(sync, /KelanyFingerprintSync/);
  assert.doesNotMatch(sync, /if \(isAuthError\(err\)\) process\.exit/);
  assert.match(sync, /ما تزال الخدمة عاملة وستعيد المحاولة تلقائيًا/);
});

test('only kelany-v3 is targeted and no secret is printed', () => {
  for (const text of [setupPs1, tray, sync]) {
    for (const line of text.split(/\r?\n/)) {
      if (line.includes('kelany.vercel.app')) {
        assert.ok(line.includes('kelany-v3.vercel.app'), `old-system host leaked: ${line}`);
      }
    }
  }
  assert.ok(tray.includes('https://kelany-v3.vercel.app'));
  assert.doesNotMatch(tray, /Write-Host[^\r\n]*\$(script:DevicePass|token)/);
});


test('tray review regressions stay fixed', () => {
  assert.doesNotMatch(tray, /\$startTimer|\$closeTimer/);
  assert.match(tray, /\$script:SetupStartTimer/);
  assert.match(tray, /\$script:SetupCloseTimer/);
  assert.doesNotMatch(tray, /\$form\.Hide\(\)/);
  assert.match(tray, /\$complete = \$parts\.Count - 1/);
  assert.match(tray, /if \(\$test\.Output -match 'كيلاني: جديد'\)/);
  assert.match(tray, /Test-DeviceAndFinish/);
  assert.match(tray, /Folder = \[Environment\]::GetFolderPath\('Startup'\); Mode = '-Tray'/);
  assert.match(tray, /if \(\$ShowStatus\) \{ \[System\.IO\.File\]::WriteAllText\(\$ShowFlagPath/);
  assert.match(tray, /AbandonedMutexException/);
  assert.match(tray, /ClientSize/);
  assert.match(tray, /Add_FormClosing/);
});

test('no control Text is set before the control exists (live 2026-12-29 crash)', () => {
  // Muhammad's PC crashed with: The property 'Text' cannot be found on
  // this object — SetupCountdownLabel.Text was set lines before the
  // label was created. Every script control must be created before its
  // first property write, and later writes go through Set-ControlText.
  assert.match(tray, /function Set-ControlText/);
  assert.match(tray, /function Get-ControlText/);
  const lines = tray.split(/\r?\n/);
  const created = new Set<string>();
  lines.forEach((line, i) => {
    const create = line.match(/\$script:(\w+)\s*=\s*New-Object System\.Windows\.Forms/);
    if (create) created.add(create[1]);
    const write = line.match(/\$script:(\w+)\.(Text|Visible|Value)\s*=/);
    if (write && !line.includes('if ($script:')) {
      assert.ok(created.has(write[1]),
        `line ${i + 1}: $script:${write[1]}.${write[2]} written before creation: ${line.trim()}`);
    }
  });
  // countdown label specifically: creation precedes every guarded write
  const createIdx = tray.indexOf('$script:SetupCountdownLabel = New-Object');
  assert.ok(createIdx > 0);
  assert.ok(!/\$script:SetupCountdownLabel\.Text\s*=/.test(tray.slice(0, createIdx)));
});

test('successful pairing is not read as failure (live 2026-12-29 step 6)', () => {
  // Server approved code 232528, device showed connected, verify POST
  // updated last_seen — then the window showed an empty-detail error
  // and sync never started. Cause: ExitCode read before .NET flushed
  // redirected output is $null, and $null -eq 0 is false.
  assert.match(tray, /\$script:PairProcess\.WaitForExit\(\)/);
  assert.match(tray, /\$hasToken = \$script:PairTokenPath -and \(Test-Path \$script:PairTokenPath\)/);
  assert.match(tray, /if \(\$exitCode -eq 0 -or \$hasToken -or \$script:PairSucceeded\)/);
  assert.match(tray, /\$script:PairSucceeded = \$true/);
  // verify/device success decided by output proof, not exit code alone
  assert.match(tray, /if \(\$verify\.Output -notmatch 'المصادقة ناجحة'\)/);
  assert.match(tray, /if \(\$test\.Output -match 'كيلاني: جديد'\)/);
  assert.doesNotMatch(tray, /\$verify\.ExitCode -ne 0/);
  // leftover approved token is reused, no new code for the manager
  assert.match(tray, /leftoverToken = Join-Path \$InstallDir '\.pairing-token\.tmp'/);
  assert.match(tray, /وُجد ربط سابق معتمد/);
});

test('version label does not overwrite the version string (case-insensitive vars)', () => {
  // PowerShell variables are case-insensitive: $version label assigned
  // before 'إصدار ' + $Version printed the Label object itself.
  assert.match(tray, /\$script:AppVersion = '2026-12-31.1'/);
  assert.doesNotMatch(tray, /\$version\s*=/);
  assert.doesNotMatch(tray, /\+\s*\$Version\b/);
  assert.match(tray, /\$versionLabel\.Text = 'إصدار ' \+ \$script:AppVersion/);
});


test('setup never kills a healthy pairing or leaves reception dead (live 2026-12-29 20:29)', () => {
  const preflight = tray.indexOf("Invoke-NodeMode '--once' 300 $sourceSync");
  const kill = tray.indexOf('$remaining = Stop-OldCopies');
  assert.ok(preflight > 0 && kill > preflight, 'health preflight must run before killing old copies');
  assert.match(tray, /ExistingHealthy/);
  assert.match(tray, /لن يُنشأ رمز جديد ولن يُبطل الربط/);
  assert.match(tray, /function Ensure-DaemonRescue/);
  assert.match(tray, /function Repair-ReceptionPc/);
  assert.match(tray, /Get-NetConnectionProfile/);
  assert.match(tray, /New-NetFirewallRule/);
  assert.match(tray, /standby-timeout-ac 0/);
  assert.doesNotMatch(tray, /RepetitionInterval/); assert.match(tray, /hidden-launcher\.vbs/); assert.match(tray, /Unregister-ScheduledTask -TaskName \(\$TaskName \+ ' - مراقبة'\)/);
  assert.match(tray, /@@AUTH@@/);
  assert.match(sync, /Only a real 401 means the saved pairing is dead/);
  assert.match(tray, /قُبل الرمز واستُخدم/);
});


test('ISUP bridge is packaged, firewall is local-only, and no DLL is redistributed', () => {
  assert.match(tray, /'isup-bridge\.ps1'/);
  assert.match(tray, /Kelany Fingerprint ISUP Registration - TCP 7660/);
  assert.match(tray, /Kelany Fingerprint ISUP Registration - UDP 7660/);
  assert.match(tray, /Kelany Fingerprint ISUP Alarm - TCP 7661/);
  assert.match(tray, /-RemoteAddress LocalSubnet -Profile Private/);
  assert.match(isupBridge, /NET_ECMS|NET_EALARM/);
  assert.match(isupBridge, /api-unverified/);
  const dlls = fs.readdirSync(syncDir).filter((name) => /\.dll$/i.test(name));
  assert.deepEqual(dlls, []);
});
