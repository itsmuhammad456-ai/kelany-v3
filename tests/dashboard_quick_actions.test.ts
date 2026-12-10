import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import { formatDateISO, addDaysISO } from '../server/utils/crypto.ts';
import { getAvailableRooms } from '../server/services/reservationService.ts';
import { visibleQuickActions, QUICK_ACTIONS } from '../src/lib/quickActions.ts';

/**
 * Dashboard quick actions + availability by room type (program item 6,
 * GAP §6). Every test boots its own FRESH-SEED app+DB. Base currency
 * EGP.
 *
 * Rules under test:
 * 1. /api/dashboard returns `availableByType`: one row per room type,
 *    total = active rooms of the type, available = rooms free TONIGHT
 *    (today → tomorrow) from the bookings — the same single source the
 *    booking flow uses (getAvailableRooms), never rooms.status.
 * 2. The card follows the bookings: a new stay blocking a free room
 *    drops that type's available count by exactly 1 even though the
 *    room's status column is untouched; cancelling the stay restores
 *    it.
 * 3. Quick-action visibility is permission-gated: each button shows
 *    only for a user who holds that action's own permission.
 *
 * Seed baseline (rooms by type / stays tonight):
 *   STD   rooms 101 OCCUPIED, 102 AVAILABLE, 103 DIRTY, 401 AVAILABLE
 *         → total 4; stay in 101 blocks it → available 3.
 *   DLX   rooms 104, 201, 202, 203, 301, 302 MAINTENANCE, 402, 403
 *         → total 8; stay in 202 blocks it, 302 excluded by the
 *         availability rule, stay in 201 ends today (checkout day is
 *         free again, no half-day) → available 6.
 *   SUITE rooms 204 CLEANING, 303, 304 → total 3, no stays → 3.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-dashqa-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDatabase();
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
    let json: Record<string, unknown> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}

interface TypeRow {
  id: number;
  nameAr: string;
  nameEn: string;
  total: number;
  available: number;
}

async function dashboard(api: ReturnType<typeof makeApi>, token: string): Promise<TypeRow[]> {
  const res = await api('/api/dashboard', { token });
  assert.equal(res.status, 200, `GET /api/dashboard failed: ${JSON.stringify(res.json)}`);
  const rows = res.json.availableByType as TypeRow[] | undefined;
  assert.ok(Array.isArray(rows), 'dashboard must return availableByType array');
  return rows;
}

async function propertyId(): Promise<number> {
  const row = await getDb().prepare('SELECT id FROM properties ORDER BY id LIMIT 1').get() as { id: number };
  return Number(row.id);
}

test('dashboard: availableByType matches the bookings source per type', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const pid = await propertyId();
    const today = formatDateISO();
    const tomorrow = addDaysISO(today, 1);
    const db = getDb();

    const rows = await dashboard(api, mgr);
    assert.equal(rows.length, 3, `expected 3 room types, got ${JSON.stringify(rows)}`);
    const byName = new Map(rows.map((r) => [r.nameEn, r]));

    // Exact seed expectations (see header comment).
    assert.deepEqual(
      { total: byName.get('Standard Room')?.total, available: byName.get('Standard Room')?.available },
      { total: 4, available: 3 }
    );
    assert.deepEqual(
      { total: byName.get('Deluxe Nile View')?.total, available: byName.get('Deluxe Nile View')?.available },
      { total: 8, available: 6 }
    );
    assert.deepEqual(
      { total: byName.get('Royal Suite')?.total, available: byName.get('Royal Suite')?.available },
      { total: 3, available: 3 }
    );

    // Cross-check against the single source directly: per-type
    // available must equal getAvailableRooms(today → tomorrow), and
    // total must equal the active-room count of the type.
    for (const r of rows) {
      const expectedAvailable = (await getAvailableRooms(db, pid, today, tomorrow, r.id)).length;
      assert.equal(r.available, expectedAvailable, `available mismatch for type ${r.nameEn}`);
      const expectedTotal = (
        await db.prepare('SELECT COUNT(*) AS cnt FROM rooms WHERE property_id = ? AND room_type_id = ? AND is_active = 1').get(pid, r.id) as { cnt: number }
      ).cnt;
      assert.equal(r.total, expectedTotal, `total mismatch for type ${r.nameEn}`);
    }
    // And the per-type available sums to the whole-hotel free-tonight
    // count — one source, no second counting.
    const wholeHotel = (await getAvailableRooms(db, pid, today, tomorrow)).length;
    assert.equal(rows.reduce((s, r) => s + r.available, 0), wholeHotel);
  } finally {
    await close();
  }
});

test('dashboard: a new stay drops its type count even when room status is untouched', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const pid = await propertyId();
    const db = getDb();
    const today = formatDateISO();
    const in3Days = addDaysISO(today, 3);

    const before = await dashboard(api, mgr);
    const stdBefore = before.find((r) => r.nameEn === 'Standard Room');
    assert.ok(stdBefore && stdBefore.available === 3, 'STD available must start at 3');

    // Room 102 is STD and free tonight; its status stays AVAILABLE
    // throughout — only a booking touches the card.
    const room102 = await db.prepare("SELECT id FROM rooms WHERE property_id = ? AND room_number = '102'").get(pid) as { id: number };
    const guest = await db.prepare('SELECT id FROM guests WHERE property_id = ? ORDER BY id LIMIT 1').get(pid) as { id: number };
    const source = await db.prepare('SELECT id FROM booking_sources WHERE property_id = ? ORDER BY id LIMIT 1').get(pid) as { id: number };
    const plan = await db.prepare('SELECT id FROM rate_plans WHERE property_id = ? ORDER BY id LIMIT 1').get(pid) as { id: number };
    const rtStd = await db.prepare("SELECT id FROM room_types WHERE property_id = ? AND code = 'STD'").get(pid) as { id: number };
    const bookingId = Number(
      (await db.prepare(
        "INSERT INTO bookings (property_id, booking_number, primary_guest_id, booking_source_id, rate_plan_id, status, currency, created_by) VALUES (?, 'BK-TEST-0001', ?, ?, ?, 'CONFIRMED', 'EGP', 1)"
      ).run(pid, guest.id, source.id, plan.id)).lastInsertRowid
    );
    const stayId = Number(
      (await db.prepare(
        `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan, check_in_date, check_out_date, adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount, status)
         VALUES (?, ?, 'ST-TEST-0001-1', ?, ?, ?, 'BB', ?, ?, 1, 1800, 5400, 0, 0, 5400, 'CONFIRMED')`
      ).run(pid, bookingId, room102.id, rtStd.id, plan.id, today, in3Days)).lastInsertRowid
    );

    const during = await dashboard(api, mgr);
    assert.equal(during.find((r) => r.nameEn === 'Standard Room')?.available, 2, 'STD must drop 3 → 2 while the stay blocks 102');
    assert.equal(during.find((r) => r.nameEn === 'Deluxe Nile View')?.available, 6, 'DLX must be untouched');
    const status102 = await db.prepare('SELECT status FROM rooms WHERE id = ?').get(room102.id) as { status: string };
    assert.equal(status102.status, 'AVAILABLE', 'room 102 status must be untouched — the card follows bookings, not status');

    // Cancelling the stay restores the count.
    await db.prepare("UPDATE stays SET status = 'CANCELLED' WHERE id = ?").run(stayId);
    const after = await dashboard(api, mgr);
    assert.equal(after.find((r) => r.nameEn === 'Standard Room')?.available, 3, 'STD must return to 3 after cancellation');
  } finally {
    await close();
  }
});

test('quick actions: visibility follows the action permission, nothing else', () => {
  // All four permissions → all four buttons, in display order.
  assert.deepEqual(
    visibleQuickActions(['frontdesk.operate', 'reservations.create', 'guests.manage', 'rooms.manage']).map((a) => a.key),
    ['checkin', 'new-booking', 'new-guest', 'new-room']
  );
  // Receptionist seed role: no rooms.manage → no add-room button.
  assert.deepEqual(
    visibleQuickActions(['board.view', 'dashboard.view', 'rooms.view', 'reservations.view', 'reservations.create', 'reservations.edit', 'frontdesk.operate', 'guests.view', 'guests.manage', 'ocr.scan']).map((a) => a.key),
    ['checkin', 'new-booking', 'new-guest']
  );
  // Accountant seed role: none of the four → no row at all.
  assert.deepEqual(
    visibleQuickActions(['board.view', 'dashboard.view', 'payments.view', 'accounting.view', 'cash.view']).map((a) => a.key),
    []
  );
  // View-only permissions never unlock an action button.
  assert.deepEqual(visibleQuickActions(['rooms.view', 'reservations.view', 'guests.view']).map((a) => a.key), []);
  // A Set works the same as an array; unknown codes are ignored.
  assert.deepEqual(
    visibleQuickActions(new Set(['frontdesk.operate', 'bogus.permission'])).map((a) => a.key),
    ['checkin']
  );
  // The registry itself: four actions, each wired to its existing page.
  assert.deepEqual(
    QUICK_ACTIONS.map((a) => `${a.key}:${a.route}`),
    ['checkin:frontdesk', 'new-booking:reservations', 'new-guest:guests', 'new-room:rooms']
  );
});
