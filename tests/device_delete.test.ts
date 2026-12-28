import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * DELETE /api/hr/attendance-devices/:id — removing an old/duplicate
 * device registration. Design: punches are detached
 * (device_punch_inbox.device_id = NULL), never deleted; the
 * attendance log is untouched; the device token dies with the row.
 * Synthetic data only.
 */

let bootN = 0;

async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-device-delete-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const api = async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, any> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json };
  };
  const login = async (u: string) => {
    const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
    assert.equal(r.status, 200, `login ${u}: ${JSON.stringify(r.json)}`);
    // Shift gate (2026-12-28): receptionist writes need his open shift.
    if (u === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((r.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
    return String(r.json.token);
  };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup race */ }
      }
    }
  };
  return { api, login, close };
}

test('delete attendance device: empty, with punches (detached, history kept), permissions, 404', async () => {
  const { api, login, close } = await bootFresh();
  try {
    const mgr = await login('manager');
    const rec = await login('reception');
    const db = getDb();

    // --- Device with no punches: deletes cleanly. ---
    const empty = await api('/api/hr/attendance-devices', {
      method: 'POST', token: mgr, body: { name: 'جهاز قديم فاضي', model: 'DS-K1T321EFWX-B' }
    });
    assert.equal(empty.status, 201, JSON.stringify(empty.json));
    const emptyId = Number(empty.json.device.id);

    // Non-manager (receptionist) is refused, device survives.
    const denied = await api(`/api/hr/attendance-devices/${emptyId}`, { method: 'DELETE', token: rec });
    assert.equal(denied.status, 403, JSON.stringify(denied.json));
    assert.match(String(denied.json.message || ''), /صلاحية/);
    const stillThere = await api('/api/hr/attendance-devices', { token: mgr });
    assert.equal(stillThere.json.devices.length, 1);

    const delEmpty = await api(`/api/hr/attendance-devices/${emptyId}`, { method: 'DELETE', token: mgr });
    assert.equal(delEmpty.status, 200, JSON.stringify(delEmpty.json));
    assert.equal(delEmpty.json.deleted, true);
    assert.equal(delEmpty.json.detachedPunches, 0);
    const afterEmpty = await api('/api/hr/attendance-devices', { token: mgr });
    assert.equal(afterEmpty.json.devices.length, 0);

    // --- Device WITH punches: punches + attendance history survive detached. ---
    const dev = await api('/api/hr/attendance-devices', {
      method: 'POST', token: mgr, body: { name: 'جهاز قديم ببصمات', model: 'DS-K1T321EFWX-B' }
    });
    assert.equal(dev.status, 201, JSON.stringify(dev.json));
    const devId = Number(dev.json.device.id);
    const deviceToken = String(dev.json.token);

    const emp = await api('/api/hr/employees', {
      method: 'POST', token: mgr,
      body: {
        employeeCode: 'TST-DEV-DEL', fullName: 'موظف اختبار حذف جهاز', department: 'frontdesk',
        jobTitle: 'اختبار', baseSalary: 1000, devicePersonId: '9200', hireDate: '2026-11-01'
      }
    });
    assert.equal(emp.status, 201, JSON.stringify(emp.json));
    const empId = Number(emp.json.id);

    // One mapped punch (IN), one unmapped, one failed-auth.
    const ingest = await api('/api/devices/attendance/events', {
      method: 'POST', token: deviceToken,
      body: {
        events: [
          { personId: '9200', timestamp: '2026-12-20T06:00:00.000Z', authType: 'face', result: 'success' },
          { personId: '9299', timestamp: '2026-12-20T06:05:00.000Z', authType: 'face', result: 'success' },
          { personId: '9200', timestamp: '2026-12-20T06:10:00.000Z', authType: 'face', result: 'failed' }
        ]
      }
    });
    assert.equal(ingest.status, 200, JSON.stringify(ingest.json));
    const inboxBefore = await db
      .prepare('SELECT id, device_id, status, employee_id, attendance_event_id FROM device_punch_inbox ORDER BY id ASC')
      .all() as Array<Record<string, any>>;
    assert.equal(inboxBefore.length, 3);
    assert.ok(inboxBefore.every((r) => Number(r.device_id) === devId));
    const eventsBefore = await db
      .prepare('SELECT COUNT(*) AS c FROM attendance_events WHERE employee_id = ?')
      .get(empId) as { c: number };
    assert.equal(Number(eventsBefore.c), 1);

    const del = await api(`/api/hr/attendance-devices/${devId}`, { method: 'DELETE', token: mgr });
    assert.equal(del.status, 200, JSON.stringify(del.json));
    assert.equal(del.json.deleted, true);
    assert.equal(del.json.detachedPunches, 3);

    // Device gone from the list; its token no longer authenticates.
    const after = await api('/api/hr/attendance-devices', { token: mgr });
    assert.equal(after.json.devices.length, 0);
    const deadToken = await api('/api/devices/attendance/events', {
      method: 'POST', token: deviceToken, body: { events: [] }
    });
    assert.equal(deadToken.status, 401);

    // Every punch row survives with links intact, only device_id NULL.
    const inboxAfter = await db
      .prepare('SELECT id, device_id, status, employee_id, attendance_event_id FROM device_punch_inbox ORDER BY id ASC')
      .all() as Array<Record<string, any>>;
    assert.equal(inboxAfter.length, 3);
    for (let i = 0; i < 3; i++) {
      assert.equal(inboxAfter[i].device_id, null);
      assert.equal(inboxAfter[i].status, inboxBefore[i].status);
      assert.equal(inboxAfter[i].employee_id, inboxBefore[i].employee_id);
      assert.equal(inboxAfter[i].attendance_event_id, inboxBefore[i].attendance_event_id);
    }
    // Attendance history untouched; unmapped punch still listed for mapping.
    const eventsAfter = await db
      .prepare('SELECT COUNT(*) AS c FROM attendance_events WHERE employee_id = ?')
      .get(empId) as { c: number };
    assert.equal(Number(eventsAfter.c), 1);
    const unmapped = await api('/api/hr/device-punches/unmapped', { token: mgr });
    assert.equal(unmapped.json.unmapped.length, 1);
    assert.equal(unmapped.json.unmapped[0].personId, '9299');

    // Audit trail recorded both deletions.
    const audit = await db
      .prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'ATTENDANCE_DEVICE_DELETED'")
      .get() as { c: number };
    assert.equal(Number(audit.c), 2);

    // --- Unknown / already-deleted device: Arabic 404 from the app. ---
    const missing = await api('/api/hr/attendance-devices/999999', { method: 'DELETE', token: mgr });
    assert.equal(missing.status, 404, JSON.stringify(missing.json));
    assert.match(String(missing.json.message || ''), /الجهاز غير موجود/);
    const again = await api(`/api/hr/attendance-devices/${devId}`, { method: 'DELETE', token: mgr });
    assert.equal(again.status, 404);
    assert.match(String(again.json.message || ''), /الجهاز غير موجود/);
  } finally {
    await close();
  }
});
