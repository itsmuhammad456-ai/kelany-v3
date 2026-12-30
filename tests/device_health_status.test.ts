import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Muhammad, 2026-12-29: «مفروض متصل ليه جايب متصل». Pairing/empty
 * ingest proved only that the sync program was alive, while the
 * terminal's HTTP/ISAPI timed out. The two states must stay separate.
 */
test('device health: agent heartbeat never masquerades as terminal reading', async () => {
  const dbPath = path.resolve(`./data/kelany-device-health-${Date.now()}.db`);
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
      method: 'POST', token: mgr, body: { name: 'جهاز حالة اختبار', model: 'DS-K1T321EFWX-B' }
    });
    assert.equal(dev.status, 201, JSON.stringify(dev.json));
    const token = String(dev.json.token);

    // Pairing/empty heartbeat with explicit terminal failure.
    let pushed = await api('/api/devices/attendance/events', {
      method: 'POST', token,
      body: {
        events: [],
        health: {
          deviceOk: false, transport: 'http', errorCode: 'DEVICE_TIMEOUT',
          errorAr: 'انتهت مهلة اتصال جهاز البصمة — الجهاز ما ردش على خدمة الويب/ISAPI.',
          agentVersion: '2026-12-29.8'
        }
      }
    });
    assert.equal(pushed.status, 200, JSON.stringify(pushed.json));
    let list = await api('/api/hr/attendance-devices', { token: mgr });
    let device = list.json.devices[0];
    assert.equal(device.agentConnected, true);
    assert.equal(device.agentStatus, 'connected');
    assert.equal(device.deviceReading, false);
    assert.equal(device.deviceStatus, 'not-reading');
    assert.ok(device.agentLastSeenAt);
    assert.equal(device.deviceLastReadAt, null);
    assert.equal(device.lastPunchAt, null);
    assert.match(device.lastDeviceErrorAr, /انتهت مهلة/);
    assert.ok(device.lastDeviceErrorAt);

    // Empty batch with no health still does not invent a terminal read.
    pushed = await api('/api/devices/attendance/events', { method: 'POST', token, body: { events: [] } });
    assert.equal(pushed.status, 200);
    list = await api('/api/hr/attendance-devices', { token: mgr });
    assert.equal(list.json.devices[0].deviceReading, false);

    // Explicit successful SDK read clears the error and names transport.
    pushed = await api('/api/devices/attendance/events', {
      method: 'POST', token,
      body: { events: [], health: { deviceOk: true, transport: 'sdk', agentVersion: '2026-12-29.8' } }
    });
    assert.equal(pushed.status, 200);
    list = await api('/api/hr/attendance-devices', { token: mgr });
    device = list.json.devices[0];
    assert.equal(device.agentConnected, true);
    assert.equal(device.deviceReading, true);
    assert.equal(device.deviceStatus, 'reading');
    assert.equal(device.deviceTransport, 'sdk');
    assert.ok(device.deviceLastReadAt);
    assert.equal(device.lastDeviceErrorAr, '');

    // A real punch updates last punch even without a health block.
    const punchAt = new Date(Date.now() - 60000).toISOString();
    pushed = await api('/api/devices/attendance/events', {
      method: 'POST', token,
      body: { events: [{ personId: '9999', timestamp: punchAt, authType: 'fingerprint', result: 'success' }] }
    });
    assert.equal(pushed.status, 200, JSON.stringify(pushed.json));
    list = await api('/api/hr/attendance-devices', { token: mgr });
    assert.equal(list.json.devices[0].lastPunchAt, punchAt);
    assert.equal(list.json.devices[0].deviceReading, true);

    // One transient Wi-Fi timeout is a neutral agent heartbeat:
    // agentLastSeenAt moves, but the last successful terminal read
    // and empty error are preserved instead of flipping to لا يقرأ.
    device = list.json.devices[0];
    const readAtBefore = device.deviceLastReadAt;
    const seenAtBefore = device.agentLastSeenAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    pushed = await api('/api/devices/attendance/events', {
      method: 'POST', token,
      body: {
        events: [],
        health: {
          deviceOk: null, transport: 'https', errorCode: 'DEVICE_TRANSIENT',
          errorAr: 'تعثرت قراءة جهاز البصمة مؤقتًا؛ تجري إعادة المحاولة تلقائيًا.',
          agentVersion: '2026-12-30.2'
        }
      }
    });
    assert.equal(pushed.status, 200, JSON.stringify(pushed.json));
    list = await api('/api/hr/attendance-devices', { token: mgr });
    device = list.json.devices[0];
    assert.equal(device.deviceReading, true);
    assert.equal(device.deviceStatus, 'reading');
    assert.equal(device.deviceLastReadAt, readAtBefore);
    assert.equal(device.lastDeviceErrorAr, '');
    assert.ok(Date.parse(device.agentLastSeenAt) >= Date.parse(seenAtBefore));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(dbPath + suffix); } catch { /* absent */ }
    }
  }
});
