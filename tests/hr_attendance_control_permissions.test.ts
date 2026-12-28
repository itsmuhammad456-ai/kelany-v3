import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

// Attendance control = manager or explicitly granted user only
// (Muhammad 2026-12-22). Receptionist scans; he does not control.

async function bootFresh() {
  const dbPath = path.resolve(`./data/kelany-perm-${Date.now()}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const api = async (p: string, o: { method?: string; token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (o.token) headers.Authorization = `Bearer ${o.token}`;
    let body: string | undefined;
    if (o.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.body); }
    const res = await fetch(`${base}${p}`, { method: o.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, unknown> = {};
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
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  };
  return { api, login, close };
}

test('receptionist denied control, manager allowed, granted user allowed', async () => {
  const { api, login, close } = await bootFresh();
  try {
    const mgr = await login('manager');
    const rec = await login('reception');
    const empRes = await api('/api/hr/employees', {
      method: 'POST', token: mgr,
      body: { employeeCode: 'EMP-TEST-1', fullName: 'موظف اختبار', department: 'الاستقبال', jobTitle: 'استقبال', baseSalary: 3000 }
    });
    assert.ok([200, 201].includes(empRes.status), JSON.stringify(empRes.json));
    const empId = Number((empRes.json.employee as { id: number })?.id || empRes.json.id);
    assert.ok(empId > 0);

    const denied: Array<[string, string, unknown]> = [
      ['POST', '/api/hr/attendance/manual', { employeeId: empId, eventType: 'IN' }],
      ['POST', '/api/hr/attendance/correct', { employeeId: empId, eventDate: '2026-12-22', eventType: 'IN', eventAt: '2026-12-22T06:00:00Z', reason: 'اختبار' }],
      ['POST', '/api/hr/leaves', { employeeId: empId, leaveType: 'ANNUAL', startDate: '2026-12-23', endDate: '2026-12-23', reason: 'اختبار' }],
      ['POST', '/api/hr/extra-shifts/1/decide', { decision: 'APPROVED' }],
      ['POST', '/api/hr/attendance-devices', { name: 'جهاز اختبار' }],
      ['PUT', '/api/settings', { settings: { hr_late_grace_minutes: '20' } }]
    ];
    for (const [method, url, body] of denied) {
      const r = await api(url, { method, token: rec, body });
      assert.equal(r.status, 403, `${method} ${url} expected 403 got ${r.status}: ${JSON.stringify(r.json)}`);
      assert.match(String(r.json.message || ''), /ليس لديك صلاحية/);
    }

    // Manager manual entry works.
    const okManual = await api('/api/hr/attendance/manual', {
      method: 'POST', token: mgr, body: { employeeId: empId, eventType: 'IN', reason: 'اختبار مدير' }
    });
    assert.equal(okManual.status, 200, JSON.stringify(okManual.json));

    // Grant the receptionist role the manual permission explicitly:
    // now the same call is allowed (permission, not role, decides).
    const db = getDb();
    await db.prepare(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
       SELECT r.id, p.id FROM roles r, permissions p
       WHERE r.code = 'RECEPTIONIST' AND p.code = 'hr.attendance.manual'`
    ).run();
    const granted = await api('/api/hr/attendance/manual', {
      method: 'POST', token: rec, body: { employeeId: empId, eventType: 'OUT', reason: 'اختبار صلاحية ممنوحة' }
    });
    assert.equal(granted.status, 200, JSON.stringify(granted.json));
  } finally {
    await close();
  }
});
