import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Guards the one-click Hikvision sync setup (tools/hikvision-sync/
 * setup.bat + setup.ps1) against the regressions that would break it
 * silently on the hotel PC:
 *  - setup.ps1 MUST keep its UTF-8 BOM, or Windows PowerShell 5.1
 *    garbles every Arabic prompt.
 *  - setup.bat must set codepage 65001 and bypass execution policy
 *    for this process only, or double-click does nothing useful.
 *  - Secrets are prompted masked and the Kelany URL stays the live
 *    kelany-v3 host (never the old system).
 *  - The scheduled task name / restart policy the README promises.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const syncDir = path.join(here, '..', 'tools', 'hikvision-sync');
const ps1Bytes = fs.readFileSync(path.join(syncDir, 'setup.ps1'));
const ps1 = ps1Bytes.toString('utf8');
const bat = fs.readFileSync(path.join(syncDir, 'setup.bat'), 'utf8');

test('setup.ps1 is UTF-8 with BOM and CRLF (PowerShell 5.1 Arabic)', () => {
  assert.deepEqual([...ps1Bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.ok(ps1.includes('\r\n'), 'expected CRLF line endings');
  assert.ok(!/(?<!\r)\n/.test(ps1), 'expected no LF-only line endings');
  assert.ok(ps1.includes('تثبيت مزامنة جهاز البصمة مع كيلاني'));
});

test('setup.bat sets codepage 65001 and process-only execution policy bypass', () => {
  assert.match(bat, /chcp 65001/);
  assert.match(bat, /powershell\.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup\.ps1"/);
  assert.ok(!/(?<!\r)\n/.test(bat), 'expected CRLF line endings in .bat');
});

test('setup prompts secrets masked and targets kelany-v3 only', () => {
  assert.match(ps1, /Read-Host \$Prompt -AsSecureString/);
  assert.ok(ps1.includes('https://kelany-v3.vercel.app'));
  for (const line of ps1.split('\r\n')) {
    if (line.includes('kelany.vercel.app')) {
      assert.ok(line.includes('kelany-v3.vercel.app'), `old-system host leaked: ${line}`);
    }
  }
  // No secret value is ever printed back.
  assert.ok(!/Write-Host[^\r\n]*\$(devicePass|deviceToken)/.test(ps1));
});

test('setup creates desktop + startup shortcuts, minimized, Arabic name', () => {
  assert.ok(ps1.includes('مزامنة بصمة كيلاني.lnk'));
  assert.match(ps1, /GetFolderPath\('Desktop'\)/);
  assert.match(ps1, /GetFolderPath\('Startup'\)/);
  assert.match(ps1, /WindowStyle = 7/);
  assert.match(ps1, /-WindowStyle Minimized/);
  assert.match(ps1, /WScript\.Shell/);
});

test('installer is decisive: fixed folder, kills old copies/tasks/shortcuts, clears stray env', () => {
  assert.match(ps1, /param\(\[switch\]\$Reconfigure\)/);
  assert.match(bat, /setup\.bat reconfigure|reconfigure/);
  assert.match(bat, /-Reconfigure/);
  assert.ok(ps1.includes("Join-Path $env:LOCALAPPDATA 'KelanyFingerprintSync'"));
  assert.match(ps1, /Get-CimInstance Win32_Process/);
  assert.match(ps1, /Stop-Process -Id/);
  assert.match(ps1, /Unregister-ScheduledTask/);
  assert.match(ps1, /Remove-Item \$lnk\.FullName/);
  assert.match(ps1, /SetEnvironmentVariable\(\$name, \$null, 'User'\)/);
  assert.match(ps1, /Find-CandidateEnv/);
  assert.match(ps1, /Invoke-Pairing/);
  assert.match(ps1, /--verify-auth/);
});

test('sync.mjs refuses a second running copy (global single-instance lock)', () => {
  const sync = fs.readFileSync(path.join(syncDir, 'sync.mjs'), 'utf8');
  assert.match(sync, /acquireSingleInstanceLock/);
  assert.match(sync, /sync\.lock/);
  assert.match(sync, /globalLockPath/);
  assert.match(sync, /KelanyFingerprintSync/);
  assert.match(sync, /process\.kill\(pid, 0\)/);
});

test('setup registers one logon task, verifies auth, and does not loop on 401', () => {
  assert.match(ps1, /New-ScheduledTaskTrigger -AtLogOn/);
  assert.match(ps1, /-RestartCount 3/);
  assert.doesNotMatch(ps1, /-RestartCount 999/);
  assert.match(ps1, /--once/);
  assert.match(ps1, /POLL_SECONDS=30/);
  const sync = fs.readFileSync(path.join(syncDir, 'sync.mjs'), 'utf8');
  assert.match(sync, /--verify-auth/);
  assert.match(sync, /isAuthError\(err\)\) process\.exit\(2\)/);
});
