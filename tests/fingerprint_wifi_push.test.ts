import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
// @ts-expect-error plain JS agent module
import { deviceRequestResilient, deviceHealthTransient, parsePushedAccessEvent, configureHttpPush, startHttpPushReceiver, syncOnce, findIsupLibraries, parsePeExports, inspectIsupLibraries, ensureIsupCredentials, buildIsupTerminalXml, configureIsupTerminal, parseIsupBridgeMessage, startIsupReceiver, isupFirewallRules, DEFAULT_GRANTED_MINORS, DEFAULT_FAILED_MINORS } from '../tools/hikvision-sync/sync.mjs';

const response = (status: number, body = '', headers: Record<string, string> = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name: string) => headers[name.toLowerCase()] || '' },
  text: async () => body
});
const digest = { 'www-authenticate': 'Digest realm="Hikvision", nonce="abc", qop="auth", algorithm=MD5' };
const baseCfg = (extra: Record<string, unknown> = {}) => ({
  deviceIp: '192.168.1.147', deviceUser: 'admin', devicePass: 'test-pass',
  deviceTransport: 'http', deviceScheme: 'http', devicePort: 80,
  grantedMinors: DEFAULT_GRANTED_MINORS, failedMinors: DEFAULT_FAILED_MINORS,
  ...extra
});
const noSleep = async () => {};

test('Wi-Fi: slow first attempt times out, longer retry succeeds in same cycle', async () => {
  let calls = 0;
  const cfg: any = baseCfg();
  const fetchImpl = async (_url: string, init: any) => {
    calls += 1;
    if (calls === 1) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    }
    if (!init.headers.Authorization) return response(401, '', digest);
    return response(200, JSON.stringify({ AcsEvent: { InfoList: [] } }));
  };
  const out = await deviceRequestResilient(cfg, 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', {}, {
    fetchImpl, sleepImpl: noSleep, timeoutMs: 1000, retryTimeoutMs: 2000, retryDelayMs: 0
  });
  assert.equal(out.transport, 'http');
  assert.deepEqual(out.attempts.map((a: any) => a.kind), ['timeout', 'ok']);
  assert.equal(cfg.deviceTransport, 'http');
});

test('Wi-Fi: HTTP timeout falls back to HTTPS and persists transport', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-wifi-'));
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, 'DEVICE_IP=192.168.1.147\n');
  const cfg: any = baseCfg({ envPath });
  const fetchImpl = async (url: string, init: any) => {
    if (url.startsWith('http://')) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    if (!init.headers.Authorization) return response(401, '', digest);
    return response(200, JSON.stringify({ AcsEvent: { InfoList: [] } }));
  };
  const out = await deviceRequestResilient(cfg, 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', {}, {
    fetchImpl, sleepImpl: noSleep, timeoutMs: 1000, retryTimeoutMs: 1000, retryDelayMs: 0
  });
  assert.equal(out.transport, 'https');
  assert.equal(cfg.deviceTransport, 'https');
  assert.match(fs.readFileSync(envPath, 'utf8'), /DEVICE_TRANSPORT=https/);
});

test('Wi-Fi: HTTP+HTTPS refused falls back to SDK 8000 in same cycle', async () => {
  const cfg: any = baseCfg();
  let sdkCalls = 0;
  const fetchImpl = async () => {
    throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
  };
  const sdkBridgeImpl = async () => {
    sdkCalls += 1;
    return { ok: true, results: [{ ok: true, body: JSON.stringify({ AcsEvent: { InfoList: [] } }) }] };
  };
  const out = await deviceRequestResilient(cfg, 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', {}, {
    fetchImpl, sdkBridgeImpl, sleepImpl: noSleep, timeoutMs: 1000, retryDelayMs: 0
  });
  assert.equal(out.transport, 'sdk');
  assert.equal(sdkCalls, 1);
  assert.equal(cfg.deviceTransport, 'sdk');
});

test('explicit password refusal stops fallback and never sprays credentials', async () => {
  const urls: string[] = [];
  let sdkCalls = 0;
  const fetchImpl = async (url: string, init: any) => {
    urls.push(url);
    if (!init.headers.Authorization) return response(401, '', digest);
    return response(401, '<lockStatus>unlocked</lockStatus>', digest);
  };
  await assert.rejects(
    deviceRequestResilient(baseCfg(), 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', {}, {
      fetchImpl, sdkBridgeImpl: async () => { sdkCalls += 1; return { ok: true, results: [] }; },
      sleepImpl: noSleep, timeoutMs: 1000, retryDelayMs: 0
    }),
    (err: any) => err.code === 'DEVICE_AUTH'
  );
  assert.equal(urls.length, 2);
  assert.ok(urls.every((url) => url.startsWith('http://')));
  assert.equal(sdkCalls, 0);
});

test('one transient Wi-Fi failure is neutral health, not لا يقرأ', () => {
  const health = deviceHealthTransient(baseCfg(), Object.assign(new Error('timeout'), { code: 'DEVICE_TIMEOUT' }), 1);
  assert.equal(health.deviceOk, null);
  assert.match(health.errorAr, /مؤقتًا/);
});

test('backlog: timeout then success delivers 29 Dec 20:34 and 30 Dec 14:32 punches', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-backlog-wifi-'));
  const statePath = path.join(dir, 'state.json');
  const statusPath = path.join(dir, 'status.json');
  fs.writeFileSync(statePath, JSON.stringify({
    lastEventTime: '2026-12-23T14:22:00.000Z',
    scannedThrough: '2026-12-29T18:00:00.000Z'
  }));
  const punches = [
    { major: 5, minor: 38, employeeNoString: '1', time: '2026-12-29T20:34:00+02:00' },
    { major: 5, minor: 38, employeeNoString: '1', time: '2026-12-30T14:32:00+02:00' }
  ];
  let deviceCalls = 0;
  const fetchImpl = async (_url: string, init: any) => {
    deviceCalls += 1;
    if (deviceCalls === 1) throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    if (!init.headers.Authorization) return response(401, '', digest);
    const cond = JSON.parse(init.body).AcsEventCond;
    const from = Date.parse(cond.startTime);
    const to = Date.parse(cond.endTime);
    const list = punches.filter((p) => Date.parse(p.time) >= from && Date.parse(p.time) <= to);
    return response(200, JSON.stringify({ AcsEvent: { responseStatusStrg: 'OK', InfoList: list } }));
  };
  const received: any[] = [];
  const kelany = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      received.push(...(parsed.events || []));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ received: (parsed.events || []).length, inserted: (parsed.events || []).length, duplicates: 0, unmapped: 0, failed: 0 }));
    });
  });
  await new Promise<void>((resolve) => kelany.listen(0, '127.0.0.1', resolve));
  const kelanyPort = (kelany.address() as any).port;
  try {
    const cfg: any = baseCfg({
      kelanyUrl: `http://127.0.0.1:${kelanyPort}`,
      deviceToken: `kdev_${'a'.repeat(43)}`
    });
    const out = await syncOnce(cfg, statePath, statusPath, {
      now: '2026-12-30T15:00:00+02:00', fetchImpl, sleepImpl: noSleep,
      timeoutMs: 1000, retryTimeoutMs: 1000, retryDelayMs: 0
    });
    assert.equal(out.totalEvents, 2);
    assert.deepEqual(received.map((e) => e.timestamp), [
      '2026-12-29T18:34:00.000Z', '2026-12-30T12:32:00.000Z'
    ]);
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(state.lastEventTime, '2026-12-30T12:32:00.000Z');
  } finally {
    kelany.close();
  }
});

test('pushed event parsing: JSON, XML and multipart converge on one punch shape', () => {
  const json = parsePushedAccessEvent('application/json', JSON.stringify({
    dateTime: '2026-12-30T14:32:00+02:00',
    AccessControllerEvent: { majorEventType: 5, subEventType: 38, employeeNoString: '1', currentVerifyMode: 'fp' }
  }), baseCfg());
  assert.equal(json.events.length, 1);
  assert.equal(json.events[0].personId, '1');

  const xml = parsePushedAccessEvent('application/xml', `<EventNotificationAlert><dateTime>2026-12-30T14:32:00+02:00</dateTime><AccessControllerEvent><majorEventType>5</majorEventType><subEventType>38</subEventType><employeeNoString>1</employeeNoString><currentVerifyMode>fp</currentVerifyMode></AccessControllerEvent></EventNotificationAlert>`, baseCfg());
  assert.equal(xml.events.length, 1);

  const multipart = parsePushedAccessEvent('multipart/form-data; boundary=x',
    `--x\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ AccessControllerEvent: { majorEventType: 5, subEventType: 38, employeeNoString: '1', dateTime: '2026-12-30T14:32:00+02:00' } })}\r\n--x--`, baseCfg());
  assert.equal(multipart.events.length, 1);
});

test('HTTP push receiver: Basic auth, durable queue, delivery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-push-'));
  const pendingPath = path.join(dir, 'push-pending.jsonl');
  const delivered: any[] = [];
  const cfg: any = baseCfg({ pushPassword: 'push-secret', pushUser: 'kelany', pushPendingPath: pendingPath });
  const server = startHttpPushReceiver(cfg, {
    port: 0, pendingPath,
    onEvents: async (events: any[]) => { delivered.push(...events); return { received: events.length }; }
  });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as any).port;
  const body = JSON.stringify({
    dateTime: '2026-12-30T14:32:00+02:00',
    AccessControllerEvent: { majorEventType: 5, subEventType: 38, employeeNoString: '1', currentVerifyMode: 'fp' }
  });
  try {
    const denied = await fetch(`http://127.0.0.1:${port}/kelany-fingerprint-event`, { method: 'POST', body });
    assert.equal(denied.status, 401);
    const ok = await fetch(`http://127.0.0.1:${port}/kelany-fingerprint-event`, {
      method: 'POST', body,
      headers: { Authorization: 'Basic ' + Buffer.from('kelany:push-secret').toString('base64') }
    });
    assert.equal(ok.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(delivered.length, 1);
    assert.equal(fs.readFileSync(pendingPath, 'utf8'), '');
  } finally {
    server.close();
  }
});

test('configure HTTP push preserves other hosts and chooses a free slot without leaking password', async () => {
  const calls: any[] = [];
  const cfg: any = baseCfg({ pushHost: '192.168.1.50', pushPort: 18080, pushPassword: 'push-secret' });
  const fetchImpl = async (url: string, init: any) => {
    calls.push({ url, method: init.method, body: init.body || '' });
    if (!init.headers.Authorization) return response(401, '', digest);
    if (init.method === 'GET') {
      return response(200, '<HttpHostNotificationList><HttpHostNotification><id>1</id><url>/other</url></HttpHostNotification></HttpHostNotificationList>');
    }
    return response(200, '<ResponseStatus><statusCode>1</statusCode></ResponseStatus>');
  };
  const out = await configureHttpPush(cfg, { fetchImpl, sleepImpl: noSleep, timeoutMs: 1000, retryDelayMs: 0 });
  assert.equal(out.ok, true);
  assert.equal(out.id, 2);
  assert.ok(!JSON.stringify(out).includes('push-secret'));
  const put = calls.find((call) => call.method === 'PUT');
  assert.match(put.url, /httpHosts\/2$/);
  assert.match(put.body, /192\.168\.1\.50/);
  assert.match(put.body, /18080/);
});

function fakePe(exportsList: string[]): Buffer {
  const buffer = Buffer.alloc(1024);
  buffer.write('MZ', 0, 'ascii');
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.write('PE\0\0', 0x80, 'ascii');
  buffer.writeUInt16LE(0x14c, 0x84);
  buffer.writeUInt16LE(1, 0x86);
  buffer.writeUInt16LE(224, 0x94);
  const optional = 0x98;
  buffer.writeUInt16LE(0x10b, optional);
  const exportRva = 0x1000;
  buffer.writeUInt32LE(exportRva, optional + 96);
  buffer.writeUInt32LE(200, optional + 100);
  const section = optional + 224;
  buffer.writeUInt32LE(0x400, section + 8);
  buffer.writeUInt32LE(exportRva, section + 12);
  buffer.writeUInt32LE(0x400, section + 16);
  buffer.writeUInt32LE(0x200, section + 20);
  const exportOffset = 0x200;
  buffer.writeUInt32LE(exportsList.length, exportOffset + 24);
  buffer.writeUInt32LE(exportRva + 40, exportOffset + 32);
  let nameOffset = exportOffset + 40 + exportsList.length * 4;
  exportsList.forEach((name, index) => {
    buffer.writeUInt32LE(exportRva + (nameOffset - exportOffset), exportOffset + 40 + index * 4);
    buffer.write(name + '\0', nameOffset, 'ascii');
    nameOffset += name.length + 1;
  });
  return buffer;
}

test('ISUP discovery and PE export inspection never load or redistribute DLLs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-isup-libs-'));
  const nested = path.join(root, 'iVMS-4200', 'components');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'HCEHomeCMS.dll'), fakePe(['NET_ECMS_StartListen', 'NET_ECMS_GetLastError']));
  fs.writeFileSync(path.join(nested, 'HCEHomeAlarm.dll'), fakePe(['NET_EALARM_StartListen', 'NET_EALARM_GetLastError']));
  const cfg: any = baseCfg({ isupLibraryRoots: [root] });
  const found = findIsupLibraries(cfg);
  assert.match(found.cmsPath, /HCEHomeCMS\.dll$/);
  assert.match(found.alarmPath, /HCEHomeAlarm\.dll$/);
  assert.deepEqual(parsePeExports(fakePe(['NET_ECMS_Init'])).exports, ['NET_ECMS_Init']);
  const inspected = inspectIsupLibraries(cfg);
  assert.equal(inspected.exportsReady, true);
  assert.equal(inspected.status, 'library-found-api-unverified');
  assert.match(inspected.messageAr, /لن تُستدعى بتخمين/);
});

test('ISUP credentials are generated once, persisted, and key is not returned', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-isup-cred-'));
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, 'DEVICE_IP=192.168.1.147\n');
  const cfg: any = baseCfg({ envPath });
  const first = ensureIsupCredentials(cfg);
  const second = ensureIsupCredentials(cfg);
  assert.deepEqual(first, second);
  assert.match(first.deviceId, /^[A-Za-z0-9]{1,32}$/);
  assert.ok(!JSON.stringify(first).includes(cfg.isupKey));
  assert.match(fs.readFileSync(envPath, 'utf8'), /DEVICE_ISUP_KEY=/);
});

test('ISUP terminal XML patches only returned fields and requires essential schema', () => {
  const existing = '<Ehome version="2.0"><enabled>false</enabled><serverAddress>old</serverAddress><serverPort>7660</serverPort><deviceID>old</deviceID><protocolVersion>V2.0</protocolVersion><encryptionKey></encryptionKey><alarmCenterAddress>old</alarmCenterAddress><alarmCenterPort>7661</alarmCenterPort></Ehome>';
  const built = buildIsupTerminalXml(existing, {
    serverAddress: '192.168.1.50', registrationPort: 7660, alarmPort: 7661,
    deviceId: 'KELANYTEST', key: 'SecretKey123'
  });
  assert.equal(built.ok, true);
  assert.match(built.xml, /<enabled>true<\/enabled>/);
  assert.match(built.xml, /192\.168\.1\.50/);
  assert.match(built.xml, /<protocolVersion>V5\.0<\/protocolVersion>/);
  const incomplete = buildIsupTerminalXml('<Ehome><enabled>false</enabled></Ehome>', {
    serverAddress: '192.168.1.50', registrationPort: 7660, alarmPort: 7661,
    deviceId: 'KELANYTEST', key: 'SecretKey123'
  });
  assert.equal(incomplete.ok, false);
  assert.ok(incomplete.missing.includes('serverAddress'));
});

test('ISUP configure saves rollback and refuses PUT before receiver listens', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-isup-config-'));
  const snapshotPath = path.join(dir, 'isup-previous-config.json');
  const calls: string[] = [];
  const cfg: any = baseCfg({
    isupHost: '192.168.1.50', isupDeviceId: 'KELANYTEST', isupKey: 'SecretKey123',
    isupSnapshotPath: snapshotPath
  });
  const fetchImpl = async (_url: string, init: any) => {
    calls.push(init.method);
    if (!init.headers.Authorization) return response(401, '', digest);
    return response(200, '<Ehome><enabled>false</enabled><serverAddress>old</serverAddress><serverPort>7660</serverPort><deviceID>old</deviceID><protocolVersion>V5.0</protocolVersion><encryptionKey></encryptionKey></Ehome>');
  };
  const out = await configureIsupTerminal(cfg, {
    fetchImpl, sleepImpl: noSleep, timeoutMs: 1000, retryDelayMs: 0, receiverReady: false
  });
  assert.equal(out.ok, false);
  assert.equal(out.kind, 'receiver-unavailable');
  assert.equal(out.snapshotSaved, true);
  assert.ok(!calls.includes('PUT'));
  assert.match(out.messageAr, /لن يُعطّل Hik-Connect/);
});

test('ISUP simulated registration, wrong key, event, disconnect and reconnect', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-isup-sim-'));
  const pendingPath = path.join(dir, 'push-pending.jsonl');
  const delivered: any[] = [];
  const cfg: any = baseCfg({
    isupDeviceId: 'KELANYTEST', isupKey: 'SecretKey123', isupPendingPath: pendingPath
  });
  let spawns = 0;
  const spawnImpl = () => {
    spawns += 1;
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end() {}, write() {} };
    child.kill = () => child.emit('close', 0);
    setTimeout(() => {
      child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'ready' }) + '\n'));
      child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'auth', deviceId: 'KELANYTEST', accepted: false, keyMatches: false }) + '\n'));
      child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'auth', deviceId: 'KELANYTEST', accepted: true, keyMatches: true }) + '\n'));
      child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'registered', deviceId: 'KELANYTEST' }) + '\n'));
      child.stdout.emit('data', Buffer.from(JSON.stringify({
        type: 'event', deviceId: 'KELANYTEST',
        event: { AccessControllerEvent: { majorEventType: 5, subEventType: 38, employeeNoString: '1', dateTime: '2026-12-30T14:32:00+02:00' } }
      }) + '\n'));
      if (spawns === 1) {
        child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'disconnected', deviceId: 'KELANYTEST' }) + '\n'));
        child.emit('close', 1);
      }
    }, 5);
    return child;
  };
  const controller = startIsupReceiver(cfg, {
    spawnImpl, pendingPath, restartDelayMs: 5, maxRestarts: 2,
    onEvents: async (events: any[]) => { delivered.push(...events); }
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  try {
    assert.equal(controller.ready, true);
    assert.equal(controller.registered, true);
    assert.equal(controller.rejectedAuth, 2);
    assert.equal(spawns, 2);
    assert.equal(delivered.length, 2);
    assert.equal(fs.readFileSync(pendingPath, 'utf8'), '');
  } finally {
    controller.stop();
  }
  const wrongDevice = parseIsupBridgeMessage(
    { type: 'registered', deviceId: 'OTHER' }, cfg
  );
  assert.equal(wrongDevice.type, 'auth-rejected');
});

test('ISUP firewall rules are LocalSubnet and Private only', () => {
  const rules = isupFirewallRules();
  assert.deepEqual(rules.map((rule: any) => `${rule.protocol}:${rule.localPort}`), ['TCP:7660', 'UDP:7660', 'TCP:7661']);
  assert.ok(rules.every((rule: any) => rule.remoteAddress === 'LocalSubnet' && rule.profile === 'Private'));
});
