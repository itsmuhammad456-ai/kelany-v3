// Muhammad decisions 2027-01-02: HK supervisor assignable to a real
// employee (seed test account renamed, not supervisor), OWNER hidden
// from setup/shortcuts with masked guest phone + read-only essentials
// and guest requests, accountant aggregate collections, inactive
// container approval stays refused (pinned in qa0102_adv).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

test('decisions 2027-01-02 roles', async () => {
  const dbPath = path.resolve(`./data/kelany-dec0102-${Date.now()}.db`);
  const server = http.createServer(createApp({ dbPath, seed: true }));
  setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const api = async (p: string, o: { method?: string; token?: string; body?: unknown } = {}) => {
    const res = await fetch(base + p, {
      method: o.method || 'GET',
      headers: { ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}), ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined
    });
    const text = await res.text();
    let json: any = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json, text };
  };
  const db = getDb();
  const q = (sql: string, ...a: any[]) => db.prepare(sql).get(...a) as any;
  try {
    const hash = q("SELECT password_hash h FROM users WHERE username='manager'").h;
    for (const [u, role, dept] of [['owner1', 'OWNER', 'management'], ['hksup', 'HOUSEKEEPING_SUPERVISOR', 'housekeeping']] as const) {
      db.prepare('INSERT INTO users (property_id, username, password_hash, full_name, role_id, department, preferred_lang) VALUES (1,?,?,?,?,?,?)')
        .run(u, hash, `${u} (تجريبي)`, q('SELECT id FROM roles WHERE code=?', role).id, dept, 'ar');
    }
    const login = async (u: string) => {
      const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
      assert.equal(r.status, 200, `login ${u}`);
      return String(r.json.token);
    };
    const manager = await login('manager');
    const owner = await login('owner1');
    const accountant = await login('accountant');
    const reception = await login('reception');
    const hkWorker = await login('housekeeping');
    const hkSup = await login('hksup');

    // Seed test account is a worker, named as such; supervisor role
    // exists and is assignable via admin roles list, OWNER is not.
    const seedHk = q("SELECT u.full_name, r.code FROM users u JOIN roles r ON r.id=u.role_id WHERE u.username='housekeeping'");
    assert.equal(seedHk.code, 'HOUSEKEEPING_STAFF');
    assert.ok(!String(seedHk.full_name).includes('مشرفة'), 'seed hk not named supervisor');
    const roles = await api('/api/admin/roles', { token: manager });
    assert.equal(roles.status, 200);
    const codes = roles.json.roles.map((r: any) => r.code);
    assert.ok(codes.includes('HOUSEKEEPING_SUPERVISOR'), 'supervisor assignable');
    assert.ok(!codes.includes('OWNER'), 'owner hidden from setup');
    assert.ok(q("SELECT id FROM roles WHERE code='OWNER'"), 'owner role kept in DB');

    // Assign supervisor to a real (marked) employee user via admin API.
    const hkUser = q("SELECT id FROM users WHERE username='housekeeping'");
    const supRole = q("SELECT id FROM roles WHERE code='HOUSEKEEPING_SUPERVISOR'");
    const assign = await api(`/api/admin/users/${hkUser.id}`, { method: 'PATCH', token: manager, body: { roleId: supRole.id } });
    assert.ok([200, 201].includes(assign.status), `assign supervisor ${assign.status} ${assign.text.slice(0, 120)}`);
    assert.equal(q("SELECT r.code c FROM users u JOIN roles r ON r.id=u.role_id WHERE u.username='housekeeping'").c, 'HOUSEKEEPING_SUPERVISOR');
    // restore worker for remaining checks
    db.prepare("UPDATE users SET role_id=(SELECT id FROM roles WHERE code='HOUSEKEEPING_STAFF') WHERE username='housekeeping'").run();

    // Guest phone masked for OWNER on bookings + board, full for reception.
    await api('/api/shifts/open', { method: 'POST', token: reception, body: { shiftName: 'MORNING', openingCashCounted: 0 } });
    const g = await api('/api/guests', { method: 'POST', token: reception, body: { fullNameAr: 'نزيل قرارات DEC0102', phone: '01099998888' } });
    assert.equal(g.status, 201);
    const room = q("SELECT r.id FROM rooms r WHERE NOT EXISTS (SELECT 1 FROM stays s WHERE s.room_id=r.id AND s.status IN ('CONFIRMED','CHECKED_IN','TENTATIVE') AND s.check_in_date < '2027-02-02' AND s.check_out_date > '2027-02-01') ORDER BY r.id LIMIT 1");
    db.prepare("UPDATE rooms SET hk_status='READY' WHERE id=?").run(room.id);
    const today = '2027-02-01';
    const tomorrow = '2027-02-02';
    const bk = await api('/api/reservations/bookings', { method: 'POST', token: reception, body: { primaryGuestId: g.json.guest?.id ?? g.json.id, source: 'WALK_IN', stays: [{ roomId: room.id, checkInDate: today, checkOutDate: tomorrow, adults: 1 }] } });
    assert.equal(bk.status, 201, bk.text.slice(0, 160));
    const ownerBookings = await api('/api/reservations/bookings', { token: owner });
    assert.equal(ownerBookings.status, 200);
    assert.ok(!ownerBookings.text.includes('01099998888'), 'owner bookings phone masked');
    const ownerBoard = await api('/api/frontdesk/board', { token: owner });
    assert.ok(!ownerBoard.text.includes('01099998888'), 'owner board phone masked');
    const recBookings = await api('/api/reservations/bookings', { token: reception });
    assert.ok(recBookings.text.includes('01099998888'), 'reception phone full');

    // Owner read-only essentials + guest requests; writes refused.
    assert.equal((await api('/api/monthly-essentials', { token: owner })).status, 200, 'owner essentials view');
    assert.equal((await api('/api/monthly-essentials/items', { method: 'POST', token: owner, body: { nameAr: 'x' } })).status, 403, 'owner essentials write refused');
    const gr = await api('/api/guest-portal/requests', { token: owner });
    assert.ok([200, 404].includes(gr.status), `owner guest requests view ${gr.status}`);
    assert.equal((await api('/api/monthly-essentials', { token: hkWorker })).status, 403, 'hk essentials refused');
    assert.equal((await api('/api/monthly-essentials', { token: hkSup })).status, 403, 'hk sup essentials refused');

    // Accountant aggregate collections: totals, no rows/phones.
    const mon = await api('/api/collections/monitor', { token: accountant });
    assert.equal(mon.status, 200, mon.text.slice(0, 120));
    assert.equal(mon.json.aggregateOnly, true);
    assert.deepEqual(mon.json.rows, []);
    assert.ok(!mon.text.includes('01099998888'), 'accountant no phones');
    assert.ok(mon.json.monitor && typeof mon.json.monitor === 'object', 'accountant totals present');
  } finally {
    server.close();
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
  }
});
