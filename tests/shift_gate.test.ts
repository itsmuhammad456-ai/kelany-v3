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
 * Receptionist shift gate (Muhammad, 2026-12-28): without an OPEN
 * shift in his own name the receptionist is read-only server-side
 * across every write feature his permissions allow — booking,
 * buffet order, payment, expense, check-in/out, guest requests,
 * maintenance notes — while reading/search/navigation stay open.
 * One open shift per property (concurrent opens: exactly one
 * lands). Hotel manager + system admin need no shift. Handover:
 * close frees the desk for the next receptionist to open.
 * Synthetic seed data only.
 */

let bootN = 0;

async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-shift-gate-${Date.now()}-${bootN}.db`);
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
    assert.equal(r.status, 200, `login ${u}`);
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
  return { api, login, close, baseUrl };
}

const WRITE_ATTEMPTS: Array<[string, string, unknown]> = [
  ['booking', '/api/reservations/bookings', { primaryGuestId: 1, stays: [] }],
  ['buffet order', '/api/fb/orders', { orderType: 'ROOM_CHARGE', bookingId: 1, items: [] }],
  ['payment', '/api/payments', { bookingId: 1, amount: 100 }],
  ['expense', '/api/expenses', { amount: 50, description: 'test' }],
  ['check-in', '/api/reservations/stays/1/check-in', {}],
  ['check-out', '/api/reservations/stays/1/check-out', {}],
  ['guest request status', '/api/guest-portal/requests/1/status', { status: 'RECEIVED' }],
  ['portal link issue', '/api/guest-portal/tokens', { stayId: 1 }],
  ['guest call answer', '/api/guest-portal/calls/1/answer', {}],
  ['maintenance note', '/api/maintenance/tickets', { title: 'test' }],
  ['guest create', '/api/guests', { fullNameAr: 'نزيل تجريبي' }],
  ['whatsapp send', '/api/whatsapp/queue/enqueue', { phone: '01000000000', text: 'hi' }]
];

test('shift gate: receptionist read-only without own open shift, writes after opening', async () => {
  const { api, login, close } = await bootFresh();
  try {
    const rec = await login('reception');

    // Reading/search/navigation stay open.
    for (const path of ['/api/shifts/current', '/api/reservations/bookings', '/api/guests?limit=5', '/api/fb/menu']) {
      const r = await api(path, { token: rec });
      assert.equal(r.status, 200, `GET ${path} while gated`);
    }
    // Pure calculation stays open.
    const calc = await api('/api/reservations/calculate', { method: 'POST', token: rec, body: {} });
    assert.notEqual(calc.json.error, 'SHIFT_REQUIRED');

    // Every write category refused with the Arabic shift message.
    for (const [label, path, body] of WRITE_ATTEMPTS) {
      const r = await api(path, { method: 'POST', token: rec, body });
      assert.equal(r.status, 403, `${label}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.error, 'SHIFT_REQUIRED', label);
      assert.match(String(r.json.message), /قراءة فقط/);
      assert.match(String(r.json.message), /ورديتك/);
    }

    // Open the shift (allowed while gated), then writes work.
    const opened = await api('/api/shifts/open', {
      method: 'POST', token: rec, body: { shiftName: 'MORNING', openingCashCounted: 0 }
    });
    assert.equal(opened.status, 201, JSON.stringify(opened.json));
    const shiftId = opened.json.shift.id;

    // Buffet order on a seed booking (coffee, NON_STOCK).
    const db = getDb();
    const booking = await db.prepare(
      "SELECT b.id FROM bookings b JOIN stays s ON s.booking_id = b.id WHERE s.status = 'CHECKED_IN' LIMIT 1"
    ).get() as { id: number };
    const coffee = await db.prepare("SELECT id FROM menu_items WHERE code = 'FB-COFFEE'").get() as { id: number };
    const fb = await api('/api/fb/orders', {
      method: 'POST', token: rec,
      body: { orderType: 'ROOM_CHARGE', bookingId: booking.id, items: [{ menuItemId: coffee.id, quantity: 1 }] }
    });
    assert.equal(fb.status, 201, `buffet after shift: ${JSON.stringify(fb.json)}`);

    // Maintenance note + guest create work now.
    const maint = await api('/api/maintenance/tickets', {
      method: 'POST', token: rec, body: { title: 'ملحوظة تجريبية — لمبة', category: 'GENERAL' }
    });
    assert.ok([200, 201].includes(maint.status), `maintenance: ${JSON.stringify(maint.json)}`);
    const guest = await api('/api/guests', {
      method: 'POST', token: rec, body: { fullNameAr: 'نزيل تجريبي وردية', phone: '01000000001' }
    });
    assert.ok([200, 201].includes(guest.status), `guest create: ${JSON.stringify(guest.json)}`);

    // Booking creation works (available room + that guest).
    const rooms = await db.prepare(
      `SELECT r.id FROM rooms r WHERE r.is_active = true
       AND r.id NOT IN (SELECT room_id FROM stays WHERE status = 'CHECKED_IN') LIMIT 1`
    ).get() as { id: number } | undefined;
    if (rooms && guest.json.guest?.id) {
      const today = new Date();
      const iso = (d: Date) => d.toISOString().slice(0, 10);
      const bk = await api('/api/reservations/bookings', {
        method: 'POST', token: rec,
        body: {
          primaryGuestId: guest.json.guest.id,
          stays: [{
            roomId: rooms.id,
            checkInDate: iso(new Date(today.getTime() + 30 * 86400e3)),
            checkOutDate: iso(new Date(today.getTime() + 31 * 86400e3)),
            adults: 1, children: 0, guestIds: []
          }]
        }
      });
      assert.ok([200, 201].includes(bk.status), `booking after shift: ${JSON.stringify(bk.json)}`);
    }

    // Close -> gated again immediately.
    const closed = await api(`/api/shifts/${shiftId}/close`, {
      method: 'POST', token: rec, body: { countedCash: 0 }
    });
    assert.equal(closed.status, 200, JSON.stringify(closed.json));
    const after = await api('/api/maintenance/tickets', {
      method: 'POST', token: rec, body: { title: 'بعد الإغلاق' }
    });
    assert.equal(after.status, 403);
    assert.equal(after.json.error, 'SHIFT_REQUIRED');
  } finally {
    await close();
  }
});

test('shift gate: one open shift only — concurrent opens, colleague named; manager/admin exempt', async () => {
  const { api, login, close } = await bootFresh();
  try {
    const rec = await login('reception');
    const mgr = await login('manager');
    const admin = await login('admin');
    const fdMgr = await login('fd_manager');

    // Manager + system admin write without any shift.
    for (const [label, token] of [['manager', mgr], ['admin', admin]] as const) {
      const r = await api('/api/maintenance/tickets', {
        method: 'POST', token, body: { title: `ملحوظة ${label} تجريبية`, category: 'GENERAL' }
      });
      assert.ok([200, 201].includes(r.status), `${label} without shift: ${JSON.stringify(r.json)}`);
    }

    // Two concurrent opens (receptionist + fd manager): exactly one.
    const [a, b] = await Promise.all([
      api('/api/shifts/open', { method: 'POST', token: rec, body: { shiftName: 'EVENING', openingCashCounted: 0 } }),
      api('/api/shifts/open', { method: 'POST', token: fdMgr, body: { shiftName: 'EVENING', openingCashCounted: 0 } })
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [201, 409], `one open lands: ${JSON.stringify([a.json, b.json])}`);
    const loser = a.status === 409 ? a : b;
    assert.equal(loser.json.error, 'SHIFT_ALREADY_OPEN');
    assert.match(String(loser.json.message), /ورديتين مفتوحين/);
    assert.match(String(loser.json.message), /باسم/);

    // If the colleague holds the shift, the receptionist stays gated
    // and the message names the holder; after close he can open.
    const current = await api('/api/shifts/current', { token: mgr });
    const openShift = current.json.shift;
    assert.equal(openShift.status, 'OPEN');
    const recIsHolder = a.status === 201;
    if (!recIsHolder) {
      const gated = await api('/api/maintenance/tickets', {
        method: 'POST', token: rec, body: { title: 'وردية زميل' }
      });
      assert.equal(gated.status, 403);
      assert.equal(gated.json.error, 'SHIFT_REQUIRED');
    }
    // Holder closes (handover), next receptionist opens.
    const holderToken = recIsHolder ? rec : fdMgr;
    const closed = await api(`/api/shifts/${openShift.id}/close`, {
      method: 'POST', token: holderToken, body: { countedCash: 0 }
    });
    assert.equal(closed.status, 200, JSON.stringify(closed.json));
    const reopened = await api('/api/shifts/open', {
      method: 'POST', token: rec, body: { shiftName: 'NIGHT', openingCashCounted: 0 }
    });
    assert.equal(reopened.status, 201, JSON.stringify(reopened.json));
    const write = await api('/api/maintenance/tickets', {
      method: 'POST', token: rec, body: { title: 'بعد استلام الوردية', category: 'GENERAL' }
    });
    assert.ok([200, 201].includes(write.status), JSON.stringify(write.json));
  } finally {
    await close();
  }
});
