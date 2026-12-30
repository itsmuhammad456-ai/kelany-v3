import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error plain JS agent module
import { parseAcsEvents, syncOnce, syncWindowStart, syncChunkMs, DEFAULT_GRANTED_MINORS, DEFAULT_FAILED_MINORS } from '../tools/hikvision-sync/sync.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const syncDir = path.join(here, '..', 'tools', 'hikvision-sync');
const tray = fs.readFileSync(path.join(syncDir, 'tray.ps1'), 'utf8');
const sync = fs.readFileSync(path.join(syncDir, 'sync.mjs'), 'utf8');
const setup = fs.readFileSync(path.join(syncDir, 'setup.ps1'), 'utf8');
const sdk = fs.readFileSync(path.join(syncDir, 'sdk-bridge.ps1'), 'utf8');

test('live 2026-12-30: stale retry timer cannot call Stop on null after pairing', () => {
  assert.match(tray, /2026-12-30\.1/);
  assert.match(sync, /2026-12-30\.1/);
  assert.doesNotMatch(tray.slice(tray.indexOf('function New-ArabicFont')), /\$script:\w*Timer\s*=\s*\$null/);
  assert.doesNotMatch(tray, /\$script:\w*Timer\.(Stop|Start|Dispose)\(/);
  assert.match(tray, /function Stop-ScriptTimer/);
  assert.match(tray, /Complete-OneShotTimer \$sender/);
  const thread = tray.slice(tray.indexOf('add_ThreadException'));
  assert.ok(thread.indexOf('Ensure-DaemonRescue') >= 0 && thread.indexOf('Ensure-DaemonRescue') < thread.indexOf('SetupErrorLabel'));
  assert.doesNotMatch(tray, /Exception\.Message \+ ' دوس|حصل خطأ في الواجهة: ' \+/);
});

test('found DHCP address is persisted and rescue starts before re-verification', () => {
  const found = tray.indexOf('192.168.1.147');
  assert.ok(found >= 0 || tray.includes('Save-DiscoveredDeviceAddress'));
  const body = tray.slice(tray.indexOf('function Test-DeviceAndFinish'), tray.indexOf('function Poll-Pairing'));
  const foundBranch = body.slice(body.indexOf('if (Test-IPv4 $foundIp)'));
  assert.ok(foundBranch.indexOf('Save-DiscoveredDeviceAddress $foundIp $true') >= 0);
  assert.ok(foundBranch.indexOf('Save-DiscoveredDeviceAddress $foundIp $true') < foundBranch.indexOf('Test-DeviceAndFinish'));
  const saveFn = tray.slice(tray.indexOf('function Save-DiscoveredDeviceAddress'), tray.indexOf('function Invoke-NodeMode'));
  assert.ok(saveFn.indexOf('Write-EnvFile $token') < saveFn.indexOf('Ensure-DaemonRescue'));
  assert.match(tray, /function Restore-EnvBackup[\s\S]{0,700}(PairSucceeded|EnvCommitted)/);
});

test('installer visible text is fusha, technical exceptions stay in logs', () => {
  for (const text of [tray.split('\n').filter((l) => !l.includes('Get-ArabicDisplayText') && !l.includes('$clean -match')).join('\n'), sync, setup, sdk]) {
    assert.doesNotMatch(text, /You cannot call a method|حصل خطأ في الواجهة|لقينا جهاز|كلمة السر شغالة|دوس إعادة|مش هن|هنحاول|لسه ما|عشان ما/);
  }
  assert.match(tray, /Write-TechnicalDiagnostic/);
  assert.match(sync, /OWN_ARABIC_ERROR_CODES/);
});

test('unknown firmware minor with fingerprint verify mode is still a punch', () => {
  const parsed = parseAcsEvents({ AcsEvent: { InfoList: [
    { major: 5, minor: 999, employeeNo: 1, time: '2026-12-30T14:32:00+02:00', currentVerifyMode: 'fp' },
    { major: 5, minor: 39, employeeNoString: '1', time: '2026-12-30T14:33:00+02:00', currentVerifyMode: 'fp' },
    { major: 5, minor: 21, time: '2026-12-30T14:34:00+02:00' }
  ] } });
  assert.equal(parsed.events.length, 2);
  assert.equal(parsed.events[0].result, 'success');
  assert.equal(parsed.events[1].result, 'failed');
  assert.equal(parsed.ignored, 1);
});

test('backlog window reaches today in daily chunks and future watermark cannot park scan', () => {
  const now = new Date('2026-12-30T14:33:00+02:00');
  const from = syncWindowStart({ lastEventTime: '2026-12-23T16:22:00+02:00' }, now);
  assert.ok(from.getTime() <= Date.parse('2026-12-23T16:22:00+02:00'));
  assert.equal(syncChunkMs(now.getTime() - from.getTime()), 24 * 3600000);
  const future = syncWindowStart({ lastEventTime: '2027-01-01T00:00:00+02:00' }, now);
  assert.ok(future.getTime() < now.getTime());
  assert.ok(now.getTime() - future.getTime() <= 2 * 3600000 + 1000);
});

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as any).port)));
}

test('event during outage and new event both arrive; watermark only after acceptance', async () => {
  const punches: any[] = [
    { major: 5, minor: 38, employeeNoString: '1', time: '2026-12-29T20:34:00+02:00' },
    { major: 5, minor: 999, employeeNo: 1, time: '2026-12-30T14:32:00+02:00', currentVerifyMode: 'fp' }
  ];
  const device = http.createServer((req, res) => {
    if (!req.headers.authorization) {
      res.writeHead(401, { 'WWW-Authenticate': 'Digest realm="IP Camera", nonce="abc", qop="auth", algorithm=MD5' });
      res.end('Document Error: Unauthorized');
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const cond = JSON.parse(body || '{}').AcsEventCond || {};
      const from = Date.parse(cond.startTime); const to = Date.parse(cond.endTime);
      const all = punches.filter((p) => Date.parse(p.time) >= from && Date.parse(p.time) <= to);
      const pos = Number(cond.searchResultPosition || 0);
      const list = all.slice(pos, pos + Number(cond.maxResults || 30));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ AcsEvent: {
        responseStatusStrg: pos + list.length < all.length ? 'MORE' : 'OK',
        totalMatches: all.length, InfoList: list
      } }));
    });
  });
  let kelanyDown = true;
  const received: any[] = [];
  const kelany = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (kelanyDown) { res.writeHead(503, { 'Content-Type': 'application/json' }); res.end('{"message":"down"}'); return; }
      const parsed = JSON.parse(body || '{}');
      received.push(...(parsed.events || []));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ received: (parsed.events || []).length, inserted: (parsed.events || []).length, duplicates: 0, unmapped: 0, failed: 0 }));
    });
  });
  const devicePort = await listen(device);
  const kelanyPort = await listen(kelany);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-null-backlog-'));
  const statePath = path.join(dir, 'state.json');
  fs.writeFileSync(statePath, JSON.stringify({ lastEventTime: '2026-12-23T16:22:00.000Z' }));
  const cfg = {
    deviceIp: `127.0.0.1:${devicePort}`, deviceUser: 'admin', devicePass: 'test-pass',
    kelanyUrl: `http://127.0.0.1:${kelanyPort}`, deviceToken: `kdev_${'a'.repeat(43)}`,
    pollSeconds: 30, deviceTransport: 'http', deviceScheme: 'http', devicePort,
    grantedMinors: DEFAULT_GRANTED_MINORS, failedMinors: DEFAULT_FAILED_MINORS
  };
  try {
    await assert.rejects(syncOnce(cfg, statePath, path.join(dir, 'status.json'), { now: '2026-12-30T14:33:00+02:00' }));
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).lastEventTime, '2026-12-23T16:22:00.000Z');
    kelanyDown = false;
    const result = await syncOnce(cfg, statePath, path.join(dir, 'status.json'), { now: '2026-12-30T14:33:00+02:00' });
    assert.equal(result.totalEvents, 2);
    assert.deepEqual(received.map((e) => e.timestamp), [
      '2026-12-29T18:34:00.000Z', '2026-12-30T12:32:00.000Z'
    ]);
    assert.ok(Date.parse(JSON.parse(fs.readFileSync(statePath, 'utf8')).lastEventTime) >= Date.parse('2026-12-30T12:32:00.000Z'));
  } finally {
    device.close(); kelany.close();
  }
});
