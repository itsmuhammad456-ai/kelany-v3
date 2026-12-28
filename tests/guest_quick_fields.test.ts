import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Guest quick fields (program item 16, GAP §16): the guest card shows
 * visit count + last visit + who created the record — all from data the
 * system already holds (stay history gives visits/last visit;
 * guests.created_by gives the creator). Display-only; no flow changes.
 *
 * - visits = the guest's own stays (stay_guests), counted by the server
 * - last visit = the latest stay check_in_date (MAX); NULL with no stays
 * - created-by = the full name of users.created_by, resolved server-side
 *
 * Synthetic guests only — no real names or numbers. Seeded staff names
 * (admin / receptionist) are the system's own demo users.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-guest-qf-${Date.now()}-${bootN}.db`);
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
        try {
          fs.unlinkSync(dbPath + suffix);
        } catch {
          // ignore cleanup race
        }
      }
    }
  };
  return { baseUrl, close };
}

type Api = ReturnType<typeof makeApi>;
function makeApi(baseUrl: string) {
  return async (
    urlPath: string,
    options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
  ) => {
    const headers: Record<string, string> = { ...(options.headers || {}) };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, any> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };
}

async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

function ids() {
  const db = getDb();
  const q = (sql: string, ...args: Array<string | number>) => db.prepare(sql).get(...args) as any;
  return {
    room102: Number(q('SELECT id FROM rooms WHERE room_number = ?', '102').id),
    stdType: Number(q("SELECT id FROM room_types WHERE code = 'STD'").id),
    adminUser: Number(q("SELECT id FROM users WHERE username = 'admin'").id),
    receptionUser: Number(q("SELECT id FROM users WHERE username = 'reception'").id),
  };
}

async function createGuest(api: Api, token: string, fullNameAr: string) {
  const res = await api('/api/guests', {
    method: 'POST',
    token,
    body: { fullName: fullNameAr, fullNameAr, idNumber: '', nationality: 'Egyptian', phone: '' },
  });
  assert.equal(res.status, 201, `Create guest failed: ${JSON.stringify(res.json)}`);
  return Number(res.json.guest.id);
}

function addStay(guestId: number, roomId: number, stdType: number, adminUser: number, bookingNo: string, checkIn: string, checkOut: string) {
  const db = getDb();
  const bookingId = Number(
    db
      .prepare(
        `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, created_by)
         VALUES (1, ?, ?, 'CONFIRMED', 'EGP', ?)`
      )
      .run(bookingNo, guestId, adminUser).lastInsertRowid
  );
  const stayId = Number(
    db
      .prepare(
        `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, nightly_rate, total_room_amount, status)
         VALUES (1, ?, ?, ?, ?, ?, ?, 1000, 2000, 'CHECKED_OUT')`
      )
      .run(bookingId, `${bookingNo}-1`, roomId, stdType, checkIn, checkOut).lastInsertRowid
  );
  db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)').run(stayId, guestId);
}

async function listGuest(api: Api, token: string, guestId: number) {
  const res = await api('/api/guests?q=', { token });
  assert.equal(res.status, 200, `List guests failed: ${JSON.stringify(res.json)}`);
  const row = (res.json.guests as any[]).find((g) => g.id === guestId);
  assert.ok(row, `guest ${guestId} missing from directory list`);
  return row;
}

async function detailGuest(api: Api, token: string, guestId: number) {
  const res = await api(`/api/guests/${guestId}`, { token });
  assert.equal(res.status, 200, `Guest detail failed: ${JSON.stringify(res.json)}`);
  return res.json as any; // { guest, stays, notes, payments }
}

test('new guest with no stays: 0 visits, last visit null, created by the admin who made him', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const guestId = await createGuest(api, admin, 'نزيل اختبار جديد');

    const row = await listGuest(api, admin, guestId);
    assert.equal(row.total_stays, 0);
    assert.equal(row.last_visit, null);
    assert.equal(row.created_by_name, 'أحمد الكيلاني (مدير النظام)');

    const detail = await detailGuest(api, admin, guestId);
    assert.equal(detail.guest.total_stays, 0);
    assert.equal(detail.guest.last_visit, null);
    assert.equal(detail.guest.created_by_name, 'أحمد الكيلاني (مدير النظام)');
  } finally {
    await close();
  }
});

test('visit count equals his own stays and last visit is the latest check-in', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const { room102, stdType, adminUser } = ids();
    const guestId = await createGuest(api, admin, 'نزيل اختبار متكرر');
    const otherId = await createGuest(api, admin, 'نزيل اختبار آخر');

    // Two stays: an older one and a newer one — last visit must be the newer.
    addStay(guestId, room102, stdType, adminUser, 'BK-QF-0001', '2026-11-01', '2026-11-03');
    addStay(guestId, room102, stdType, adminUser, 'BK-QF-0002', '2026-12-03', '2026-12-05');

    const row = await listGuest(api, admin, guestId);
    assert.equal(row.total_stays, 2, 'visit count must equal his own stays');
    assert.equal(row.last_visit, '2026-12-03', 'last visit must be the latest check-in');
    assert.equal(row.created_by_name, 'أحمد الكيلاني (مدير النظام)');

    const detail = await detailGuest(api, admin, guestId);
    assert.equal(detail.guest.total_stays, 2);
    assert.equal(detail.guest.last_visit, '2026-12-03');
    assert.equal(detail.guest.created_by_name, 'أحمد الكيلاني (مدير النظام)');
    assert.equal(detail.stays.length, 2, 'detail still lists both stays');

    // Isolation: the other guest's card is untouched by these stays.
    const other = await listGuest(api, admin, otherId);
    assert.equal(other.total_stays, 0);
    assert.equal(other.last_visit, null);
  } finally {
    await close();
  }
});

test('created-by name resolves for a different creator (receptionist)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const { receptionUser } = ids();
    const db = getDb();
    const guestId = Number(
      db
        .prepare(
          `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, created_by)
           VALUES (1, 'GST-QF-0001', 'Test Guest Reception', 'نزيل اختبار استقبال', ?)`
        )
        .run(receptionUser).lastInsertRowid
    );
    const row = await listGuest(api, admin, guestId);
    assert.equal(row.total_stays, 0);
    assert.equal(row.last_visit, null);
    assert.equal(row.created_by_name, 'عمر خالد (موظف استقبال)');
    const detail = await detailGuest(api, admin, guestId);
    assert.equal(detail.guest.created_by_name, 'عمر خالد (موظف استقبال)');
  } finally {
    await close();
  }
});
