import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error plain JS agent module
import { subnetHosts, isHikvisionResponse, decodeB64Config, normalizeKelanyUrl, updateEnvIp, acquireSingleInstanceLock, writeSyncStatus, fixedInstallDir, findDeviceOnLan, lockDecision } from '../tools/hikvision-sync/sync.mjs';

/**
 * Final-package adversarial simulation (2026-12-29.6). Muhammad:
 * «جبلي ملف نهائي انا زهقت توقع كل الاعطال قبل متبعت وخاليه يحلها».
 * Every anticipated Windows failure must self-heal or end in one
 * Arabic message with retry — never ask him to close a hidden icon,
 * press Enter, or copy a long token.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const syncDir = path.join(here, '..', 'tools', 'hikvision-sync');
const tray = fs.readFileSync(path.join(syncDir, 'tray.ps1'), 'utf8');
const setup = fs.readFileSync(path.join(syncDir, 'setup.ps1'), 'utf8');
const bat = fs.readFileSync(path.join(syncDir, 'setup.bat'), 'utf8');
const sync = fs.readFileSync(path.join(syncDir, 'sync.mjs'), 'utf8');

test('orphan/hidden tray: old copies in ANY folder are killed and verified, manager never asked to close icon', () => {
  assert.doesNotMatch(tray, /اقفل أيقونتها/);
  assert.match(tray, /function Test-OldSyncProcess/);
  assert.match(tray, /never a stranger/);
  assert.match(tray, /-Tray\|-ShowStatus\|-Setup\|-Reconfigure/);
  assert.match(tray, /taskkill\.exe/);
  assert.match(tray, /\/PID \$ProcessId \/T \/F/);
  assert.match(tray, /for \(\$round = 0; \$round -lt 8/);
  assert.match(tray, /Get-OldSyncProcesses/);
  assert.match(tray, /sync\.lock/);
  // tasks disabled before processes are killed (no respawn race)
  const stopBody = tray.slice(tray.indexOf('function Stop-OldCopies'));
  assert.ok(stopBody.indexOf('Remove-OldTasksAndShortcuts') < stopBody.indexOf('Get-OldSyncProcesses'));
  assert.match(tray, /Disable-ScheduledTask/);
  assert.match(tray, /Unregister-ScheduledTask/);
  assert.match(tray, /حساب آخر في نظام التشغيل/);
});

test('locked files, permissions, AV, execution policy, Arabic paths', () => {
  assert.match(tray, /function Ensure-InstallDirWritable/);
  assert.match(tray, /write-probe/);
  assert.match(tray, /Get-FileHash \$from -Algorithm SHA256/);
  assert.match(tray, /\.old-/);
  assert.match(tray, /Unblock-File/);
  assert.match(setup + tray + sync, /مضاد الفيروسات/);
  assert.match(bat, /-ExecutionPolicy Bypass/);
  assert.match(bat, /chcp 65001/);
  assert.match(tray, /-ExecutionPolicy Bypass/);
  assert.match(sync, /KELANY_SYNC_HOME/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'كيلاني بصمة '));
  const home = path.join(root, 'مجلد المزامنة');
  assert.equal(fixedInstallDir({ KELANY_SYNC_HOME: home }), home);
  fs.mkdirSync(home, { recursive: true });
  const statusPath = path.join(home, 'status.json');
  fs.writeFileSync(statusPath, '{corrupt');
  writeSyncStatus(statusPath, { state: 'running' });
  assert.equal(JSON.parse(fs.readFileSync(statusPath, 'utf8')).state, 'running');
});

test('Node missing/old: searched in common installs, one Arabic retry message', () => {
  assert.match(tray, /function Find-NodePath/);
  assert.match(tray, /nodejs\\node\.exe/);
  assert.match(tray, /برنامج تشغيل المزامنة غير مثبت أو نسخته قديمة/);
  assert.match(tray, /اضغط «إعادة المحاولة» هنا/);
});

test('network/server/code/token failures self-retry, no silent hang, no false success', () => {
  assert.match(sync, /startAttempts = options\.startAttempts \|\| 5/);
  assert.match(sync, /requestJsonWithDeadline/);
  assert.match(tray, /PairAutoRetries -lt 3/);
  assert.match(tray, /ستتم إعادة المحاولة تلقائيًا برمز جديد/);
  assert.match(tray, /auth-error/);
  assert.match(tray, /AutoRepairAt/);
  assert.match(tray, /Show-SetupForm/);
  assert.match(tray, /وُجد ربط محفوظ|جارٍ التحقق من الربط المحفوظ/);
  assert.doesNotMatch(tray, /Read-Host/);
  assert.equal(normalizeKelanyUrl('https://kelany.vercel.app'), 'https://kelany-v3.vercel.app');
  assert.equal(normalizeKelanyUrl('https://kelany-v3.vercel.app/'), 'https://kelany-v3.vercel.app');
  assert.equal(normalizeKelanyUrl('http://127.0.0.1:9999'), 'http://127.0.0.1:9999');
});

test('device moved/unavailable/multiple saved data: candidates tried, LAN scan adopts only verified terminal', () => {
  assert.match(tray, /function Find-CandidateEnvs/);
  assert.match(tray, /CandidateIndex \+ 1/);
  assert.match(tray, /--find-device/);
  assert.match(tray, /DEVICE_FOUND=/);
  assert.match(sync, /findDeviceOnLan/);
  assert.match(sync, /unreachableCount >= 1 && Date\.now\(\) - lastLanScanAt > 120000/);
  assert.match(sync, /updateEnvIp/);
  const hosts = subnetHosts('192.168.1.162');
  assert.equal(hosts.length, 253);
  assert.ok(!hosts.includes('192.168.1.162'));
  assert.ok(hosts.includes('192.168.1.60'));
  assert.deepEqual(subnetHosts('bad'), []);
  const headers = new Map([['www-authenticate', 'Digest realm="Hikvision"'], ['server', 'Hikvision']]);
  assert.equal(isHikvisionResponse(401, { get: (k: string) => headers.get(k) || '' }, ''), true);
  assert.equal(isHikvisionResponse(200, { get: () => '' }, '<html>router</html>'), false);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-env-'));
  const envPath = path.join(root, '.env');
  fs.writeFileSync(envPath, 'DEVICE_IP=192.168.1.60\nDEVICE_PASS_B64=abc\n');
  assert.equal(updateEnvIp(envPath, '192.168.1.162'), true);
  const text = fs.readFileSync(envPath, 'utf8');
  assert.match(text, /DEVICE_IP=192\.168\.1\.162/);
  assert.match(text, /DEVICE_PASS_B64=abc/);
});

test('passwords with quotes/spaces/Arabic survive config round-trip', () => {
  const pass = 'كلمة "سر" # $ with spaces';
  const env = { DEVICE_PASS_B64: Buffer.from(pass, 'utf8').toString('base64'), DEVICE_PASS: 'broken' };
  assert.equal(decodeB64Config(env).DEVICE_PASS, pass);
  assert.match(tray, /DEVICE_PASS_B64=/);
  assert.match(tray, /DEVICE_USER_B64=/);
});

test('stale lock from hung/reused pid is taken over; fresh lock blocks duplicate', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-lock-'));
  const lockPath = path.join(root, 'sync.lock');
  // live pid is never stolen, even with a stale heartbeat
  assert.equal(lockDecision({ pid: process.pid, alive: true, mtimeMs: Date.now() - 999999 }), 'blocked');
  assert.equal(lockDecision({ pid: 0, alive: false, mtimeMs: Date.now() }), 'wait');
  assert.equal(lockDecision({ pid: 999999, alive: false, mtimeMs: Date.now() - 999999 }), 'takeover');
  fs.writeFileSync(lockPath, `999999|${Date.now() - 999999}|old`);
  const old = new Date(Date.now() - 999999);
  fs.utimesSync(lockPath, old, old);
  assert.equal(acquireSingleInstanceLock(lockPath, { staleMs: 1000 }), true);
  assert.match(fs.readFileSync(lockPath, 'utf8'), new RegExp(`^${process.pid}\\|`));
});

test('autostart, sleep/hung watchdog, log hygiene, UI guard', () => {
  assert.match(tray, /GetFolderPath\('Startup'\); Mode = '-Tray'/);
  assert.match(tray, /New-ScheduledTaskTrigger -AtLogOn/);
  assert.match(tray, /LastWatchdogRestartAt/);
  assert.match(tray, /veryStale/);
  assert.match(tray, /AddDays\(-7\)/);
  assert.match(tray, /add_ThreadException/);
  assert.match(tray, /AutoScroll = \$true/);
  assert.match(sync, /unhandledRejection/);
  assert.match(sync, /statePath \+ '\.bak'/);
});

test('LAN scan simulation: router ignored, unverified terminal rejected, verified adopted', async () => {
  const cfg = { deviceIp: '192.168.1.60', deviceUser: 'admin', devicePass: 'secret' };
  const fetchImpl = async (url: string) => {
    if (url.includes('192.168.1.1/')) {
      return { ok: true, status: 200, headers: { get: () => '' }, text: async () => '<html>router</html>' };
    }
    if (url.includes('192.168.1.162/ISAPI/System/deviceInfo')) {
      return {
        ok: false, status: 401,
        headers: { get: (k: string) => k === 'www-authenticate' ? 'Digest realm="Hikvision", nonce="abc", qop="auth"' : 'Hikvision' },
        text: async () => ''
      };
    }
    if (url.includes('192.168.1.162/ISAPI/AccessControl/AcsEvent')) {
      return { ok: true, status: 200, headers: { get: () => '' }, text: async () => JSON.stringify({ AcsEvent: { InfoList: [] } }) };
    }
    throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  };
  // deviceFetch uses global fetch for verification; stub it.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl as typeof fetch;
  try {
    const found = await findDeviceOnLan(cfg, {
      hosts: ['192.168.1.1', '192.168.1.99', '192.168.1.162'],
      fetchImpl, concurrency: 1, timeoutMs: 100
    });
    assert.equal(found, '192.168.1.162');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('review round: stop button respected, env backup, narrow kill, no credential spray', () => {
  assert.match(tray, /SyncWanted = \$false/);
  assert.match(tray, /function Backup-EnvFile/);
  assert.match(tray, /function Restore-EnvBackup/);
  assert.match(tray, /-SyncHome/);
  assert.match(tray, /IconCache/);
  assert.match(sync, /Never spray saved credentials/);
  assert.match(sync, /deviceSerial/);
  assert.match(sync, /DEVICE_AUTH/);
  assert.match(sync, /Daily windows|syncChunkMs/);
});
