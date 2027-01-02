import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { parseHikvisionPushBody } from '../server/services/hikvisionPushService.ts';

/**
 * Muhammad, 2027-01-02: the terminal itself pushes each punch to
 * Kelany cloud (HTTP Listening) — no reception-PC sync program.
 * XML, JSON and multipart envelopes, wrong-secret refusal, dedupe
 * on terminal retry, non-person events ignored.
 */
const XML = (person: string, time: string, minor = 38) => `<?xml version="1.0" encoding="UTF-8"?>
<EventNotificationAlert version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema">
<ipAddress>192.168.1.53</ipAddress><portNo>80</portNo><protocol>HTTP</protocol>
<macAddress>aa:bb:cc:dd:ee:ff</macAddress><channelID>1</channelID>
<dateTime>${time}</dateTime><activePostCount>1</activePostCount>
<eventType>AccessControllerEvent</eventType><eventState>active</eventState>
<eventDescription>Access Controller Event</eventDescription>
<AccessControllerEvent><majorEventType>5</majorEventType><subEventType>${minor}</subEventType>
<employeeNoString>${person}</employeeNoString><currentVerifyMode>fp</currentVerifyMode>
</AccessControllerEvent></EventNotificationAlert>`;

test('hikvision push parser: xml/json/multipart, non-person ignored', () => {
  const xml = parseHikvisionPushBody(XML('7', '2027-01-02T08:00:00+02:00'), 'application/xml');
  assert.equal(xml.length, 1);
  assert.equal(xml[0].personId, '7');
  assert.equal(xml[0].authType, 'fingerprint');
  assert.equal(xml[0].result, 'success');

  const json = parseHikvisionPushBody(JSON.stringify({
    EventNotificationAlert: {
      dateTime: '2027-01-02T16:00:00+02:00', eventType: 'AccessControllerEvent',
      AccessControllerEvent: { majorEventType: 5, subEventType: 75, employeeNoString: '7', currentVerifyMode: 'face' }
    }
  }), 'application/json');
  assert.equal(json.length, 1);
  assert.equal(json[0].authType, 'face');

  const boundary = '----KelanyBoundary';
  const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="event_log"\r\nContent-Type: application/xml\r\n\r\n${XML('7', '2027-01-02T08:00:00+02:00')}\r\n--${boundary}--\r\n`;
  assert.equal(parseHikvisionPushBody(multipart, `multipart/form-data; boundary=${boundary}`).length, 1);

  // Door/alarm heartbeat: no person, no punch.
  assert.equal(parseHikvisionPushBody(XML('', '2027-01-02T08:00:00+02:00', 21), 'application/xml').length, 0);
  assert.equal(parseHikvisionPushBody('garbage', 'text/plain').length, 0);
});

test('hikvision push endpoint: secret gate, ingest, dedupe, unmapped kept', async () => {
  const dbPath = path.resolve(`./data/kelany-hik-push-${Date.now()}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const api = async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method: options.method || 'GET', headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body)
    });
    return { status: res.status, json: await res.json().catch(() => ({})) as Record<string, any> };
  };
  try {
    const login = await api('/api/auth/login', { method: 'POST', body: { username: 'manager', password: 'Kelany@2026' } });
    assert.equal(login.status, 200, JSON.stringify(login.json));
    const mgr = String(login.json.token);
    const dev = await api('/api/hr/attendance-devices', {
      method: 'POST', token: mgr, body: { name: 'جهاز دفع اختبار', model: 'DS-K1T321EFWX-B' }
    });
    assert.equal(dev.status, 201, JSON.stringify(dev.json));
    const deviceId = Number(dev.json.device.id);

    const gen = await api(`/api/hr/attendance-devices/${deviceId}/push-secret`, { method: 'POST', token: mgr, body: {} });
    assert.equal(gen.status, 200, JSON.stringify(gen.json));
    assert.equal(gen.json.push.domain, 'kelany-v3.vercel.app');
    assert.equal(gen.json.push.port, 443);
    assert.equal(gen.json.push.protocol, 'HTTPS');
    const pushUrl = String(gen.json.push.url);
    assert.match(pushUrl, new RegExp(`^/api/devices/hikvision-push/${deviceId}/[A-Za-z0-9_-]+$`));

    // Secret never appears in the device list.
    const list = await api('/api/hr/attendance-devices', { token: mgr });
    assert.equal(list.json.devices[0].pushConfigured, true);
    assert.ok(!JSON.stringify(list.json).includes(pushUrl.split('/').pop()!));

    const push = async (url: string, body: string, type: string) => {
      const res = await fetch(`${baseUrl}${url}`, { method: 'POST', headers: { 'Content-Type': type }, body });
      return { status: res.status, json: await res.json().catch(() => ({})) as Record<string, any> };
    };

    // Wrong secret refused; nothing ingested.
    const wrong = await push(`/api/devices/hikvision-push/${deviceId}/wrong-secret`, XML('TEST-PUSH-1', '2027-01-02T08:00:00+02:00'), 'application/xml');
    assert.equal(wrong.status, 401);

    // Real-shaped XML punch for an unlinked person: kept unmapped.
    const first = await push(pushUrl, XML('TEST-PUSH-1', '2027-01-02T08:00:00+02:00'), 'application/xml');
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.received, 1);
    assert.equal(first.json.unmapped, 1);

    // Terminal retry of the same event dedupes.
    const retry = await push(pushUrl, XML('TEST-PUSH-1', '2027-01-02T08:00:00+02:00'), 'application/xml');
    assert.equal(retry.status, 200);
    assert.equal(retry.json.duplicates, 1);
    assert.equal(retry.json.inserted, 0);

    // Heartbeat/non-person event: 200, no punch, no retry storm.
    const beat = await push(pushUrl, XML('', '2027-01-02T08:01:00+02:00', 21), 'application/xml');
    assert.equal(beat.status, 200);
    assert.equal(beat.json.received, 0);

    const after = await api('/api/hr/attendance-devices', { token: mgr });
    assert.ok(after.json.devices[0].pushLastAt, 'push diagnostic stamp recorded');
    assert.ok(String(after.json.devices[0].pushLastResult).includes('وصل'));
    // Adoption without package: status derives from direct push,
    // not the legacy agent heartbeat (agent never connected here).
    assert.equal(after.json.devices[0].primaryTransport, 'direct-push');
    assert.equal(after.json.devices[0].pushStatus, 'receiving');
    assert.equal(after.json.devices[0].pushStale, false);
    assert.equal(after.json.devices[0].legacyAgentOptional, true);
    assert.equal(after.json.devices[0].agentConnected, false);
  } finally {
    server.close();
    closeDatabase();
  }
});

test('hikvision push parser: attendanceStatus, multipart JSON event_log, safe diagnostic', async () => {
  const { diagnoseHikvisionPushBody } = await import('../server/services/hikvisionPushService.ts');
  const boundary = '----KelanyJsonBoundary';
  const payload = JSON.stringify({
    dateTime: '2027-01-02T14:34:31+02:00', eventType: 'AccessControllerEvent',
    AccessControllerEvent: {
      majorEventType: 5, subEventType: 999, employeeNoString: '8',
      attendanceStatus: 'checkIn', name: 'SECRET-NAME', cardNo: 'SECRET-CARD'
    }
  });
  const multipart = `--${boundary}\r\nContent-Disposition: form-data; name="picture"; filename="x.jpg"\r\n\r\n{not-json}\r\n--${boundary}\r\nContent-Disposition: form-data; name="event_log"\r\nContent-Type: application/json\r\n\r\n${payload}\r\n--${boundary}--\r\n`;
  const parsed = parseHikvisionPushBody(multipart, `multipart/form-data; boundary=${boundary}`);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].personId, '8');
  const diag = diagnoseHikvisionPushBody(multipart, `multipart/form-data; boundary=${boundary}`);
  assert.match(diag, /major=5/);
  assert.match(diag, /minor=999/);
  assert.match(diag, /attendance=checkIn/);
  assert.match(diag, /موظف=موجود/);
  assert.ok(!diag.includes('SECRET-NAME') && !diag.includes('SECRET-CARD'));
});
