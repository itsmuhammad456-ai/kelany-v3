import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import { getAvailableRooms } from '../server/services/reservationService.ts';
import { parsePhotoDataUrl } from '../server/services/maintenanceService.ts';

/**
 * Feature 7 — صيانة وأعطال الغرف (migration 074). Test data only.
 * Extreme cases: out-of-order with an existing booking (warning first,
 * nothing written, confirm to proceed), booking blocked while out of
 * order (wizard availability + create), double resolve, two blocking
 * tickets on one room, permissions (reception reports, cannot resolve).
 */

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-maintenance-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup race */ }
      }
    }
  };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close };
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
type Api = ReturnType<typeof makeApi>;

async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

const IN = '2027-03-10';
const OUT = '2027-03-12';
// Real decodable 2x2 JPEG (server decodes + re-encodes fault photos).
const TINY_JPEG = 'data:image/jpeg;base64,/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAwT/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCbAFAH/9k=';

async function freeRooms(n: number): Promise<number[]> {
  // A room free in March may still host a checked-in seed guest today —
  // out-of-order correctly warns about that. Pick rooms with NO
  // current/future stay at all.
  const db = getDb();
  const rows = await db
    .prepare(
      `SELECT r.id FROM rooms r
       WHERE r.is_active = true AND r.status NOT IN ('MAINTENANCE','OUT_OF_SERVICE')
         AND NOT EXISTS (
           SELECT 1 FROM stays s WHERE s.room_id = r.id
             AND s.status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
             AND s.check_out_date > date('now')
         )
       ORDER BY r.room_number ASC LIMIT ?`
    )
    .all(n) as Array<{ id: number }>;
  assert.ok(rows.length >= n, `need ${n} truly free rooms, got ${rows.length}`);
  return rows.map((r) => Number(r.id));
}

async function roomStatus(roomId: number): Promise<string> {
  const row = await getDb().prepare('SELECT status FROM rooms WHERE id = ?').get(roomId) as { status: string };
  return row.status;
}

test('photo validation: magic bytes decide, junk and oversize refused', () => {
  assert.equal(parsePhotoDataUrl(undefined), null);
  assert.equal(parsePhotoDataUrl(TINY_JPEG)?.ext, 'jpg');
  assert.throws(
    () => parsePhotoDataUrl('data:image/jpeg;base64,' + Buffer.from('not an image').toString('base64')),
    /غير صالح/
  );
  assert.throws(() => parsePhotoDataUrl('data:text/html;base64,PHNjcmlwdD4='), /JPG/);
  const big = Buffer.alloc(3 * 1024 * 1024 + 1);
  big[0] = 0xff; big[1] = 0xd8;
  assert.throws(
    () => parsePhotoDataUrl('data:image/jpeg;base64,' + big.toString('base64')),
    /3 ميجا/
  );
});

test('report → out of order blocks booking + wizard; resolve returns room; double resolve 409', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const [roomId] = await freeRooms(1);

    const staff = await api('/api/maintenance/staff', { token: mgr });
    assert.equal(staff.status, 200);
    assert.ok(staff.json.staff.length > 0, 'staff picker has employees');
    assert.equal(staff.json.staff[0].base_salary, undefined, 'no salaries in staff picker');
    const employeeId = staff.json.staff[0].id;

    // Reception CAN report (maintenance.report) with category/priority/
    // assignment/photo and put the room out of order.
    const created = await api('/api/maintenance/tickets', {
      method: 'POST', token: rec,
      body: {
        roomId, category: 'AC', priority: 'URGENT', title: 'التكييف مش بيبرّد',
        description: 'بيطلع هوا سخن', assignedEmployeeId: employeeId,
        stopSaleRoom: true, photoDataUrl: TINY_JPEG
      }
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const ticketId = created.json.id;
    assert.equal(await roomStatus(roomId), 'MAINTENANCE');

    // Wizard/availability source excludes the room…
    const db = getDb();
    const pid = Number((await db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
    const avail = await getAvailableRooms(db, pid, IN, OUT);
    assert.ok(!avail.some((r) => Number(r.id) === roomId), 'OOO room not in wizard availability');

    // …and a direct booking attempt is refused.
    const blocked = await api('/api/reservations/bookings', {
      method: 'POST', token: mgr,
      body: { primaryGuestId: 1, currency: 'EGP', stays: [{ roomId, checkInDate: IN, checkOutDate: OUT, adults: 2 }] }
    });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));

    // Rooming map data carries the fault badge counts.
    const rooms = await api('/api/rooms', { token: mgr });
    const roomRow = rooms.json.rooms.find((r: any) => r.id === roomId);
    assert.equal(Number(roomRow.open_maintenance_count), 1);
    assert.equal(Number(roomRow.out_of_order_count), 1);

    // Photo is stored and served behind auth.
    const photoRes = await fetch(`${baseUrl}/api/maintenance/tickets/${ticketId}/photo`, {
      headers: { Authorization: `Bearer ${mgr}` }
    });
    assert.equal(photoRes.status, 200);
    assert.match(photoRes.headers.get('content-type') || '', /image\//);

    // Reception cannot resolve (report ≠ operate).
    const recResolve = await api(`/api/maintenance/tickets/${ticketId}`, {
      method: 'PATCH', token: rec, body: { status: 'COMPLETED' }
    });
    assert.equal(recResolve.status, 403);

    // Manager: start → resolve. Room returns as DIRTY (needs cleaning).
    const started = await api(`/api/maintenance/tickets/${ticketId}`, {
      method: 'PATCH', token: mgr, body: { status: 'IN_PROGRESS' }
    });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    const resolved = await api(`/api/maintenance/tickets/${ticketId}`, {
      method: 'PATCH', token: mgr, body: { status: 'COMPLETED', resolutionNotes: 'اتغير الكباس' }
    });
    assert.equal(resolved.status, 200, JSON.stringify(resolved.json));
    assert.equal(resolved.json.roomReturned, true);
    assert.equal(await roomStatus(roomId), 'DIRTY');

    // Double resolve + edit-after-close are hard 409s.
    const again = await api(`/api/maintenance/tickets/${ticketId}`, {
      method: 'PATCH', token: mgr, body: { status: 'COMPLETED' }
    });
    assert.equal(again.status, 409);
    assert.equal(again.json.error, 'ALREADY_RESOLVED');
    const reassign = await api(`/api/maintenance/tickets/${ticketId}`, {
      method: 'PATCH', token: mgr, body: { assignedEmployeeId: employeeId }
    });
    assert.equal(reassign.status, 409);

    // History per room shows ticket + full event trail.
    const hist = await api(`/api/maintenance/rooms/${roomId}/history`, { token: mgr });
    assert.equal(hist.status, 200);
    assert.equal(hist.json.tickets.length, 1);
    const types = hist.json.events.map((e: any) => e.event_type);
    for (const t of ['CREATED', 'ASSIGNED', 'OUT_OF_ORDER', 'STATUS_CHANGED', 'RESOLVED', 'ROOM_RETURNED']) {
      assert.ok(types.includes(t), `history has ${t}: ${types.join(',')}`);
    }
  } finally {
    await close();
  }
});

test('out of order with existing booking: warning first, nothing written, confirm proceeds', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const [roomId] = await freeRooms(1);

    const booking = await api('/api/reservations/bookings', {
      method: 'POST', token: mgr,
      body: { primaryGuestId: 1, currency: 'EGP', stays: [{ roomId, checkInDate: IN, checkOutDate: OUT, adults: 2 }] }
    });
    assert.equal(booking.status, 201, JSON.stringify(booking.json));
    const statusBefore = await roomStatus(roomId);

    const warn = await api('/api/maintenance/tickets', {
      method: 'POST', token: mgr,
      body: { roomId, category: 'PLUMBING', priority: 'HIGH', title: 'تسريب في الحمام', stopSaleRoom: true }
    });
    assert.equal(warn.status, 409, JSON.stringify(warn.json));
    assert.equal(warn.json.error, 'OOO_CONFLICT');
    assert.equal(warn.json.conflicts.length, 1);
    assert.equal(warn.json.conflicts[0].checkInDate, IN);
    // Nothing written: room untouched, no ticket.
    assert.equal(await roomStatus(roomId), statusBefore);
    const list1 = await api(`/api/maintenance/tickets?roomId=${roomId}`, { token: mgr });
    assert.equal(list1.json.tickets.length, 0);

    const confirmed = await api('/api/maintenance/tickets', {
      method: 'POST', token: mgr,
      body: { roomId, category: 'PLUMBING', priority: 'HIGH', title: 'تسريب في الحمام', stopSaleRoom: true, confirmOutOfOrder: true }
    });
    assert.equal(confirmed.status, 201, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.warnings.length, 1);
    assert.equal(await roomStatus(roomId), 'MAINTENANCE');

    // Existing booking is NOT auto-cancelled; new bookings are blocked.
    const stays = await getDb()
      .prepare("SELECT status FROM stays WHERE room_id = ? AND status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')")
      .all(roomId) as Array<{ status: string }>;
    assert.equal(stays.length, 1, 'existing stay survives the OOO block');
    const blocked = await api('/api/reservations/bookings', {
      method: 'POST', token: mgr,
      body: { primaryGuestId: 1, currency: 'EGP', stays: [{ roomId, checkInDate: '2027-04-01', checkOutDate: '2027-04-03', adults: 1 }] }
    });
    assert.equal(blocked.status, 409);
  } finally {
    await close();
  }
});

test('two blocking tickets: room returns only after the LAST one closes; summary + dashboard', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const [roomId] = await freeRooms(1);

    const mk = async (title: string, priority: string) => {
      const r = await api('/api/maintenance/tickets', {
        method: 'POST', token: mgr,
        body: { roomId, category: 'ELECTRICAL', priority, title, stopSaleRoom: true }
      });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return r.json.id as number;
    };
    const before = (await api('/api/maintenance/summary', { token: mgr })).json.summary;
    const t1 = await mk('ماس كهربائي', 'URGENT');
    const t2 = await mk('لمبة الحمام', 'LOW');

    const summary = await api('/api/maintenance/summary', { token: mgr });
    assert.equal(summary.json.summary.open, before.open + 2);
    assert.equal(summary.json.summary.urgent, before.urgent + 1);
    assert.equal(summary.json.summary.unassigned, before.unassigned + 2);
    assert.equal(summary.json.summary.outOfOrderRooms, before.outOfOrderRooms + 1);

    const dash = await api('/api/dashboard', { token: mgr });
    assert.equal(dash.status, 200);
    assert.equal(dash.json.maintenanceSummary.open, before.open + 2);
    assert.equal(dash.json.maintenanceSummary.outOfOrderRooms, before.outOfOrderRooms + 1);
    assert.equal(dash.json.openMaintenance, before.open + 2);

    const close1 = await api(`/api/maintenance/tickets/${t1}`, {
      method: 'PATCH', token: mgr, body: { status: 'COMPLETED' }
    });
    assert.equal(close1.json.roomReturned, false, 'second blocking ticket keeps room out');
    assert.equal(await roomStatus(roomId), 'MAINTENANCE');

    const close2 = await api(`/api/maintenance/tickets/${t2}`, {
      method: 'PATCH', token: mgr, body: { status: 'CANCELLED' }
    });
    assert.equal(close2.json.roomReturned, true);
    assert.equal(await roomStatus(roomId), 'DIRTY');
  } finally {
    await close();
  }
});

test('validation + permissions: bad category/employee/room, OOO without room, accountant locked out', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const [roomId] = await freeRooms(1);
    const bad = async (body: Record<string, unknown>, status: number) => {
      const r = await api('/api/maintenance/tickets', { method: 'POST', token: mgr, body });
      assert.equal(r.status, status, JSON.stringify(r.json));
      return r;
    };
    await bad({ roomId, category: 'NOPE', title: 'x' }, 400);
    await bad({ roomId, priority: 'WHATEVER', title: 'x' }, 400);
    await bad({ roomId, title: '   ' }, 400);
    await bad({ roomId: 999999, title: 'x' }, 404);
    await bad({ roomId, title: 'x', assignedEmployeeId: 999999 }, 404);
    await bad({ title: 'x', stopSaleRoom: true }, 400);
    await bad({ roomId, title: 'x', stopSaleRoom: true, oooFrom: '2027-03-12', oooUntil: '2027-03-10' }, 400);
    await bad({ roomId, title: 'x', photoDataUrl: 'data:image/jpeg;base64,aGVsbG8=' }, 400);

    // Non-blocking fault does not touch the room.
    const before = await roomStatus(roomId);
    const ok = await api('/api/maintenance/tickets', {
      method: 'POST', token: mgr,
      body: { roomId, category: 'FURNITURE', priority: 'LOW', title: 'كرسي مكسور' }
    });
    assert.equal(ok.status, 201);
    assert.equal(await roomStatus(roomId), before);

    // Accountant has no maintenance permissions at all.
    const acc = await loginAs(api, 'accountant').catch(() => null);
    if (acc) {
      const list = await api('/api/maintenance/tickets', { token: acc });
      assert.equal(list.status, 403);
      const post = await api('/api/maintenance/tickets', {
        method: 'POST', token: acc, body: { roomId, title: 'x' }
      });
      assert.equal(post.status, 403);
    }
  } finally {
    await close();
  }
});
