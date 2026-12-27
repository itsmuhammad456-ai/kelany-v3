import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
// @ts-expect-error plain-JS agent module, no type declarations
import { parseAcsEvents, isValidDeviceToken } from '../tools/hikvision-sync/sync.mjs';

/**
 * Migration 056: Hikvision attendance terminal integration.
 * Synthetic data only — test employees, test person numbers.
 * Covers: device token auth (reject/accept), dedup, mapped IN/OUT
 * alternation incl. the >18h stale-open-session rule, unmapped
 * punches kept + map backfill, failed auth never creates an
 * attendance event, duplicate device person number 409, and the
 * sync-agent ISAPI parser fixture.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-device-attendance-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup race */ }
      }
    }
  };
  return { baseUrl, close };
}

function makeApi(baseUrl: string) {
  return async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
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
}

test('device attendance: token auth, dedup, IN/OUT, unmapped backfill, failed auth', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const login = await api('/api/auth/login', { method: 'POST', body: { username: 'manager', password: 'Kelany@2026' } });
    assert.equal(login.status, 200, JSON.stringify(login.json));
    const mgr = String(login.json.token);

    // Register a device — token returned exactly once, hash never exposed.
    const dev = await api('/api/hr/attendance-devices', {
      method: 'POST', token: mgr,
      body: { name: 'جهاز اختبار', model: 'DS-K1T321EFWX-B', serial: 'TEST-SERIAL' }
    });
    assert.equal(dev.status, 201, JSON.stringify(dev.json));
    const deviceToken = String(dev.json.token);
    assert.ok(deviceToken.length > 20);
    assert.equal(dev.json.device.token_hash, undefined);
    const list = await api('/api/hr/attendance-devices', { token: mgr });
    assert.equal(list.json.devices.length, 1);
    assert.equal(list.json.devices[0].token_hash, undefined);
    assert.equal(list.json.devices[0].lastSeenAt, null);

    // Employee A linked to device person 9001 at creation time.
    const empA = await api('/api/hr/employees', {
      method: 'POST', token: mgr,
      body: {
        employeeCode: 'TST-DEV-A', fullName: 'موظف اختبار أ', department: 'frontdesk',
        jobTitle: 'اختبار', baseSalary: 1000, devicePersonId: '9001', hireDate: '2026-11-01'
      }
    });
    assert.equal(empA.status, 201, JSON.stringify(empA.json));
    assert.equal(empA.json.employee.device_person_id, '9001');
    const empAId = Number(empA.json.id);

    // Same device person number for another employee -> 409 Arabic.
    const dupEmp = await api('/api/hr/employees', {
      method: 'POST', token: mgr,
      body: {
        employeeCode: 'TST-DEV-DUP', fullName: 'موظف اختبار مكرر', department: 'frontdesk',
        jobTitle: 'اختبار', baseSalary: 1000, devicePersonId: '9001', hireDate: '2026-11-01'
      }
    });
    assert.equal(dupEmp.status, 409, JSON.stringify(dupEmp.json));

    // Employee B exists but is NOT linked yet (person 9002 punches first).
    const empB = await api('/api/hr/employees', {
      method: 'POST', token: mgr,
      body: {
        employeeCode: 'TST-DEV-B', fullName: 'موظف اختبار ب', department: 'frontdesk',
        jobTitle: 'اختبار', baseSalary: 1000, hireDate: '2026-11-01'
      }
    });
    assert.equal(empB.status, 201, JSON.stringify(empB.json));
    const empBId = Number(empB.json.id);

    const punch = (personId: string, timestamp: string, result = 'success', authType = 'face') =>
      ({ personId, timestamp, authType, result });

    // Token auth: missing and wrong tokens are rejected.
    const noToken = await api('/api/devices/attendance/events', {
      method: 'POST', body: { events: [punch('9001', '2026-12-20T06:00:00.000Z')] }
    });
    assert.equal(noToken.status, 401);
    const wrongToken = await api('/api/devices/attendance/events', {
      method: 'POST', token: 'kdev_wrong', body: { events: [punch('9001', '2026-12-20T06:00:00.000Z')] }
    });
    assert.equal(wrongToken.status, 401);

    // Mapped punch -> IN (08:00 Cairo). Repeat -> duplicate, no new event.
    const first = await api('/api/devices/attendance/events', {
      method: 'POST', token: deviceToken,
      body: { events: [punch('9001', '2026-12-20T06:00:00.000Z')] }
    });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.deepEqual(
      [first.json.received, first.json.inserted, first.json.duplicates, first.json.unmapped, first.json.failed],
      [1, 1, 0, 0, 0]
    );
    const repeat = await api('/api/devices/attendance/events', {
      method: 'POST', token: deviceToken,
      body: { events: [punch('9001', '2026-12-20T06:00:00.000Z')] }
    });
    assert.deepEqual([repeat.json.inserted, repeat.json.duplicates], [0, 1]);

    // +8h -> OUT. Next day -> IN. +25h after that IN (stale open
    // session >18h) -> IN again, not a 25-hour OUT.
    const rest = await api('/api/devices/attendance/events', {
      method: 'POST', token: deviceToken,
      body: {
        events: [
          punch('9001', '2026-12-20T14:00:00.000Z', 'success', 'fingerprint'),
          punch('9001', '2026-12-21T06:00:00.000Z'),
          punch('9001', '2026-12-22T07:00:00.000Z')
        ]
      }
    });
    assert.equal(rest.json.inserted, 3, JSON.stringify(rest.json));

    const db = getDb();
    const eventsA = await db
      .prepare('SELECT event_type, method, source, event_date, notes FROM attendance_events WHERE employee_id = ? ORDER BY event_at ASC')
      .all(empAId) as Array<Record<string, string>>;
    assert.deepEqual(eventsA.map((e) => e.event_type), ['IN', 'OUT', 'IN', 'IN']);
    assert.ok(eventsA.every((e) => e.method === 'FINGERPRINT' && e.source === 'hikvision'));
    assert.equal(eventsA[0].event_date, '2026-12-20');
    assert.match(eventsA[0].notes, /وجه/);
    assert.match(eventsA[1].notes, /بصمة إصبع/);

    // Failed auth: stored in inbox, never an attendance event.
    const failed = await api('/api/devices/attendance/events', {
      method: 'POST', token: deviceToken,
      body: { events: [punch('9001', '2026-12-22T08:00:00.000Z', 'failed')] }
    });
    assert.deepEqual([failed.json.inserted, failed.json.failed], [0, 1]);
    const countA = await db
      .prepare('SELECT COUNT(*) AS c FROM attendance_events WHERE employee_id = ?')
      .get(empAId) as { c: number };
    assert.equal(Number(countA.c), 4);
    const failedInbox = await db
      .prepare("SELECT status FROM device_punch_inbox WHERE person_id = '9001' AND status = 'FAILED'")
      .all() as unknown[];
    assert.equal(failedInbox.length, 1);

    // Unmapped person 9002: two punches kept, listed, then mapped
    // to employee B -> backfilled chronologically as IN then OUT.
    const unmapped = await api('/api/devices/attendance/events', {
      method: 'POST', token: deviceToken,
      body: {
        events: [
          punch('9002', '2026-12-20T06:05:00.000Z'),
          punch('9002', '2026-12-20T14:05:00.000Z')
        ]
      }
    });
    assert.deepEqual([unmapped.json.inserted, unmapped.json.unmapped], [0, 2]);
    const unmappedList = await api('/api/hr/device-punches/unmapped', { token: mgr });
    assert.equal(unmappedList.json.unmapped.length, 1);
    assert.equal(unmappedList.json.unmapped[0].personId, '9002');
    assert.equal(Number(unmappedList.json.unmapped[0].count), 2);

    // Mapping 9002 to employee A (already owns 9001) is fine, but
    // mapping 9001 to B conflicts -> 409.
    const conflict = await api('/api/hr/device-punches/map', {
      method: 'POST', token: mgr, body: { personId: '9001', employeeId: empBId }
    });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.json));

    const mapped = await api('/api/hr/device-punches/map', {
      method: 'POST', token: mgr, body: { personId: '9002', employeeId: empBId }
    });
    assert.equal(mapped.status, 200, JSON.stringify(mapped.json));
    assert.equal(mapped.json.backfilled, 2);
    const eventsB = await db
      .prepare('SELECT event_type, source FROM attendance_events WHERE employee_id = ? ORDER BY event_at ASC')
      .all(empBId) as Array<Record<string, string>>;
    assert.deepEqual(eventsB.map((e) => e.event_type), ['IN', 'OUT']);
    assert.ok(eventsB.every((e) => e.source === 'hikvision'));
    const unmappedAfter = await api('/api/hr/device-punches/unmapped', { token: mgr });
    assert.equal(unmappedAfter.json.unmapped.length, 0);

    // Employee GET carries the link; device last_seen_at updated.
    const empBGet = await api(`/api/hr/employees/${empBId}`, { token: mgr });
    assert.equal(empBGet.json.employee.device_person_id, '9002');
    const devicesAfter = await api('/api/hr/attendance-devices', { token: mgr });
    assert.ok(devicesAfter.json.devices[0].lastSeenAt);

    // Regenerated token: old one dies, new one works.
    const regen = await api(`/api/hr/attendance-devices/${dev.json.device.id}/regenerate-token`, {
      method: 'POST', token: mgr, body: {}
    });
    assert.equal(regen.status, 200, JSON.stringify(regen.json));
    const oldTokenUse = await api('/api/devices/attendance/events', {
      method: 'POST', token: deviceToken, body: { events: [] }
    });
    assert.equal(oldTokenUse.status, 401);
    const newTokenUse = await api('/api/devices/attendance/events', {
      method: 'POST', token: String(regen.json.token), body: { events: [] }
    });
    assert.equal(newTokenUse.status, 200);
  } finally {
    await close();
  }
});

test('sync agent parser: synthetic ISAPI AcsEvent fixture', () => {
  const fixture = {
    AcsEvent: {
      searchID: 'test',
      responseStatusStrg: 'OK',
      numOfMatches: 7,
      InfoList: [
        // face pass
        { major: 5, minor: 75, time: '2026-12-20T08:00:00+02:00', employeeNoString: '9001', currentVerifyMode: 'face' },
        // fingerprint pass
        { major: 5, minor: 38, time: '2026-12-20T16:00:00+02:00', employeeNoString: '9001', currentVerifyMode: 'fp' },
        // card pass
        { major: 5, minor: 1, time: '2026-12-20T08:05:00+02:00', employeeNoString: '9002', currentVerifyMode: 'card' },
        // face fail (person known)
        { major: 5, minor: 76, time: '2026-12-20T08:10:00+02:00', employeeNoString: '9001', currentVerifyMode: 'face' },
        // door opened — not attendance
        { major: 5, minor: 21, time: '2026-12-20T08:00:05+02:00', employeeNoString: '' },
        // granted minor but no person number — cannot attribute
        { major: 5, minor: 75, time: '2026-12-20T09:00:00+02:00', employeeNoString: '' },
        // system event — not attendance
        { major: 3, minor: 112, time: '2026-12-20T07:00:00+02:00', employeeNoString: '' }
      ]
    }
  };
  const { events, ignored, ignoredMinors } = parseAcsEvents(fixture);
  assert.equal(events.length, 4);
  assert.equal(ignored, 3);
  assert.equal(ignoredMinors['5/21'], 1);
  assert.deepEqual(
    events.map((e: any) => [e.personId, e.authType, e.result]),
    [
      ['9001', 'face', 'success'],
      ['9002', 'card', 'success'],
      ['9001', 'face', 'failed'],
      ['9001', 'fingerprint', 'success']
    ]
  );
  assert.equal(events[0].timestamp, '2026-12-20T06:00:00.000Z');
  // Tolerant of garbage shapes.
  assert.deepEqual(parseAcsEvents(null).events, []);
  assert.deepEqual(parseAcsEvents({}).events, []);
});

test('sync agent token shape: exactly 48 chars, truncated paste rejected', () => {
  assert.equal(isValidDeviceToken('kdev_' + 'A'.repeat(43)), true);
  assert.equal(isValidDeviceToken('kdev_' + 'A'.repeat(38)), false); // truncated paste
  assert.equal(isValidDeviceToken('kdev_' + 'A'.repeat(44)), false);
  assert.equal(isValidDeviceToken(''), false);
  assert.equal(isValidDeviceToken('not-a-token'), false);
});

test('payroll from fingerprint punches: present/absent/late feed the salary line', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const login = await api('/api/auth/login', { method: 'POST', body: { username: 'manager', password: 'Kelany@2026' } });
    assert.equal(login.status, 200, JSON.stringify(login.json));
    const mgr = String(login.json.token);

    const dev = await api('/api/hr/attendance-devices', {
      method: 'POST', token: mgr, body: { name: 'جهاز اختبار مرتبات', model: 'DS-K1T321EFWX-B' }
    });
    assert.equal(dev.status, 201, JSON.stringify(dev.json));
    const deviceToken = String(dev.json.token);

    // Base 3000, MORNING shift (08:00–16:00 Cairo, 15-min grace).
    const emp = await api('/api/hr/employees', {
      method: 'POST', token: mgr,
      body: {
        employeeCode: 'TST-DEV-PAY', fullName: 'موظف اختبار مرتب', department: 'frontdesk',
        jobTitle: 'اختبار', baseSalary: 3000, shiftName: 'MORNING', devicePersonId: '9100', hireDate: '2026-11-01', leavePolicy: 'NONE' // no leave system: 4 non-attendance days deduct
      }
    });
    assert.equal(emp.status, 201, JSON.stringify(emp.json));
    const empId = Number(emp.json.id);

    // November 2026 (30 days): 26 days present, 4 absent. One day
    // in at 08:45 Cairo = 30 chargeable late minutes (after grace).
    const events: Array<Record<string, string>> = [];
    for (let d = 1; d <= 26; d++) {
      const day = String(d).padStart(2, '0');
      const inAt = d === 10 ? `2026-11-${day}T06:45:00.000Z` : `2026-11-${day}T06:00:00.000Z`;
      events.push({ personId: '9100', timestamp: inAt, authType: 'fingerprint', result: 'success' });
      events.push({ personId: '9100', timestamp: `2026-11-${day}T14:00:00.000Z`, authType: 'fingerprint', result: 'success' });
    }
    const ingest = await api('/api/devices/attendance/events', {
      method: 'POST', token: deviceToken, body: { events }
    });
    assert.equal(ingest.status, 200, JSON.stringify(ingest.json));
    assert.equal(ingest.json.inserted, 52, JSON.stringify(ingest.json));

    // The payroll run computes from the same attendance log.
    const run = await api('/api/hr/payroll/runs', {
      method: 'POST', token: mgr, body: { periodMonth: '2026-11' }
    });
    assert.equal(run.status, 201, JSON.stringify(run.json));
    const detail = await api(`/api/hr/payroll/runs/${run.json.run.id}`, { token: mgr });
    assert.equal(detail.status, 200, JSON.stringify(detail.json));
    const line = (detail.json.lines as Array<Record<string, any>>).find((l) => Number(l.employee_id) === empId);
    assert.ok(line, 'payroll line for the fingerprint employee exists');
    assert.equal(Number(line.present_days), 26);
    assert.equal(Number(line.absent_days), 4);
    assert.equal(Number(line.late_minutes), 30);
    // Defaults: absence = base/30 per day (4 × 100), late = 0.5/min (30 × 0.5).
    assert.equal(Number(line.absence_deduction), 400);
    assert.equal(Number(line.late_deduction), 15);
    assert.equal(Number(line.overtime_amount), 0); // overtime off by default
    assert.equal(Number(line.gross_salary), 2585);
    assert.equal(Number(line.net_salary), 2585);

    // Monthly attendance Excel export (same computation as payroll).
    const res = await fetch(`${baseUrl}/api/hr/attendance/month-report/export?month=2026-11&employeeId=${empId}`, {
      headers: { Authorization: `Bearer ${mgr}` }
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /spreadsheetml/);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf.subarray(0, 2).toString(), 'PK'); // xlsx zip magic
    assert.ok(buf.length > 1000);
  } finally {
    await close();
  }
});
