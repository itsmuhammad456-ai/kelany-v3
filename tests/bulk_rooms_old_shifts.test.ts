// Bulk room actions + close-old-shifts (program item 20, GAP §20).
// Verification first showed BOTH tools missing in v3: RoomsPage had
// per-room Edit/Status/Deactivate only (no checkboxes, no bulk
// endpoint), and ShiftsPage closed only the current shift (no
// close-old-shifts button or endpoint). These tests prove the new
// tools: bulk status/price/deactivate apply to the selected rooms
// only, validate + audit per room, reject a batch with a bad room
// whole (no half-apply), gate on rooms.manage; close-old closes old
// OPEN shifts through the SAME closeShift path (envelope snapshot,
// expected vs counted, audit), never touches today's shift, and
// gates on shifts.open. All data below is synthetic test data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

let server: http.Server;
let baseUrl: string;
const testDbPath = path.resolve(`./data/kelany-bulk20-${Date.now()}.db`);

async function api(
  urlPath: string,
  options: { method?: string; token?: string; body?: unknown } = {}
) {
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
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function loginAs(username: string): Promise<string> {
  const res = await api('/api/auth/login', {
    method: 'POST',
    body: { username, password: 'Kelany@2026' }
  });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}

function roomId(roomNumber: string): number {
  const row = getDb().prepare('SELECT id FROM rooms WHERE room_number = ?').get(roomNumber) as { id: number };
  return row.id;
}

async function roomByNumber(token: string, roomNumber: string): Promise<Record<string, any>> {
  const res = await api('/api/rooms', { token });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const found = (res.json.rooms as Array<Record<string, any>>).find((r) => r.room_number === roomNumber);
  assert.ok(found, `room ${roomNumber} missing from GET /api/rooms`);
  return found;
}

function auditCount(action: string, entityId: number): number {
  return Number(
    (getDb().prepare('SELECT COUNT(*) AS c FROM audit_logs WHERE action = ? AND entity_id = ?').get(action, String(entityId)) as { c: number }).c
  );
}

function shiftRow(id: number): Record<string, any> {
  return getDb().prepare('SELECT * FROM fd_shifts WHERE id = ?').get(id) as Record<string, any>;
}

test.before(async () => {
  const app = createApp({ dbPath: testDbPath, seed: true });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(testDbPath + suffix)) {
      try {
        fs.unlinkSync(testDbPath + suffix);
      } catch {
        // ignore cleanup race
      }
    }
  }
});

// --- Bulk rooms -------------------------------------------------------

test('B20-1. Bulk status applies to the selected rooms only, with history + audit per room', async () => {
  const admin = await loginAs('admin');
  const ids = ['102', '104', '203'].map(roomId);
  const res = await api('/api/rooms/bulk', {
    token: admin,
    method: 'POST',
    body: { roomIds: ids, action: 'status', status: 'MAINTENANCE', reason: 'B20 bulk test' }
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.count, 3);
  assert.deepEqual(res.json.applied.map((a: { roomNumber: string }) => a.roomNumber).sort(), ['102', '104', '203']);
  for (const n of ['102', '104', '203']) {
    const r = await roomByNumber(admin, n);
    assert.equal(r.status, 'MAINTENANCE', `room ${n} should be MAINTENANCE`);
    // MAINTENANCE does not touch the cleanliness dimension (same as
    // the single-room status endpoint — only DIRTY/CLEANING/AVAILABLE
    // sync hk_status); seed rooms start CLEAN.
    assert.equal(r.hk_status, 'CLEAN', `room ${n} hk_status untouched by MAINTENANCE`);
  }
  // An unselected room is untouched.
  assert.equal((await roomByNumber(admin, '301')).status, 'AVAILABLE');
  // Per-room history + audit rows.
  for (const id of ids) {
    const hist = Number(
      (getDb().prepare("SELECT COUNT(*) AS c FROM room_status_history WHERE room_id = ? AND new_status = 'MAINTENANCE'").get(id) as { c: number }).c
    );
    assert.equal(hist, 1, `room_status_history missing for room ${id}`);
    assert.equal(auditCount('ROOM_STATUS_CHANGED', id), 1, `ROOM_STATUS_CHANGED audit missing for room ${id}`);
  }
});

test('B20-2. Bulk price override applies per room, and null clears it back to the type rate', async () => {
  const admin = await loginAs('admin');
  const ids = ['301', '303'].map(roomId);
  const set = await api('/api/rooms/bulk', {
    token: admin,
    method: 'POST',
    body: { roomIds: ids, action: 'price', baseRateOverride: 777 }
  });
  assert.equal(set.status, 200, JSON.stringify(set.json));
  assert.equal((await roomByNumber(admin, '301')).base_rate_override, 777);
  assert.equal((await roomByNumber(admin, '303')).base_rate_override, 777);
  assert.equal((await roomByNumber(admin, '301')).effective_rate, 777);
  assert.equal(auditCount('ROOM_UPDATED', ids[0]), 1);
  // Clear one room back to the type base rate.
  const clear = await api('/api/rooms/bulk', {
    token: admin,
    method: 'POST',
    body: { roomIds: [ids[0]], action: 'price', baseRateOverride: null }
  });
  assert.equal(clear.status, 200, JSON.stringify(clear.json));
  const cleared = await roomByNumber(admin, '301');
  assert.equal(cleared.base_rate_override, null);
  assert.notEqual(cleared.effective_rate, 777, 'cleared room falls back to the type base rate');
});

test('B20-3. Bulk deactivate: a room with active stays rejects the WHOLE batch; alone it deactivates', async () => {
  const admin = await loginAs('admin');
  // Seed: room 101 has a CHECKED_IN stay, room 304 is free.
  const freeId = roomId('304');
  const busyId = roomId('101');
  const rejected = await api('/api/rooms/bulk', {
    token: admin,
    method: 'POST',
    body: { roomIds: [freeId, busyId], action: 'deactivate' }
  });
  assert.equal(rejected.status, 409, JSON.stringify(rejected.json));
  assert.equal(rejected.json.error, 'BULK_VALIDATION_FAILED');
  assert.equal(rejected.json.failed.length, 1);
  assert.equal(rejected.json.failed[0].roomId, busyId);
  assert.equal(rejected.json.failed[0].error, 'ROOM_IN_USE');
  // Nothing applied: the free room is still listed as active.
  assert.ok(await roomByNumber(admin, '304'), 'room 304 must still be active after a rejected batch');
  assert.equal(auditCount('ROOM_DEACTIVATED', freeId), 0, 'no audit for a rejected batch');
  // The free room alone deactivates.
  const ok = await api('/api/rooms/bulk', {
    token: admin,
    method: 'POST',
    body: { roomIds: [freeId], action: 'deactivate' }
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const after = await api('/api/rooms', { token: admin });
  assert.ok(!(after.json.rooms as Array<Record<string, any>>).some((r) => r.room_number === '304'), 'room 304 leaves the active list');
  assert.equal(auditCount('ROOM_DEACTIVATED', freeId), 1);
});

test('B20-4. Bulk rooms is gated: no token 401, reception (rooms.view, no rooms.manage) 403', async () => {
  const noToken = await api('/api/rooms/bulk', {
    method: 'POST',
    body: { roomIds: [roomId('102')], action: 'status', status: 'AVAILABLE' }
  });
  assert.equal(noToken.status, 401);
  const reception = await loginAs('reception');
  const denied = await api('/api/rooms/bulk', {
    token: reception,
    method: 'POST',
    body: { roomIds: [roomId('102')], action: 'status', status: 'AVAILABLE' }
  });
  assert.equal(denied.status, 403, JSON.stringify(denied.json));
  // Room 102 is still MAINTENANCE from B20-1 — nothing changed.
  const admin = await loginAs('admin');
  assert.equal((await roomByNumber(admin, '102')).status, 'MAINTENANCE');
});

test('B20-5. Bulk validation: empty list, bad status, negative price 400; unknown id 409 with nothing applied', async () => {
  const admin = await loginAs('admin');
  const empty = await api('/api/rooms/bulk', { token: admin, method: 'POST', body: { roomIds: [], action: 'status', status: 'AVAILABLE' } });
  assert.equal(empty.status, 400);
  const badAction = await api('/api/rooms/bulk', { token: admin, method: 'POST', body: { roomIds: [roomId('102')], action: 'explode' } });
  assert.equal(badAction.status, 400);
  const badStatus = await api('/api/rooms/bulk', { token: admin, method: 'POST', body: { roomIds: [roomId('102')], action: 'status', status: 'GONE' } });
  assert.equal(badStatus.status, 400);
  const negPrice = await api('/api/rooms/bulk', { token: admin, method: 'POST', body: { roomIds: [roomId('102')], action: 'price', baseRateOverride: -5 } });
  assert.equal(negPrice.status, 400);
  const unknown = await api('/api/rooms/bulk', {
    token: admin,
    method: 'POST',
    body: { roomIds: [roomId('102'), 999999], action: 'status', status: 'DIRTY' }
  });
  assert.equal(unknown.status, 409, JSON.stringify(unknown.json));
  assert.equal(unknown.json.failed[0].error, 'ROOM_NOT_FOUND');
  assert.equal((await roomByNumber(admin, '102')).status, 'MAINTENANCE', 'known room in a rejected batch stays unchanged');
});

// --- Close old shifts -------------------------------------------------

async function openShiftAs(token: string, counted: number): Promise<number> {
  const res = await api('/api/shifts/open', {
    token,
    method: 'POST',
    body: { shiftName: 'MORNING', openingCashCounted: counted }
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return Number(res.json.shift.id);
}

function backdateShiftToYesterday(shiftId: number): void {
  getDb()
    .prepare("UPDATE fd_shifts SET shift_date = date('now','-1 day'), opened_at = datetime('now','-1 day') WHERE id = ?")
    .run(shiftId);
}

test('B20-6. Close-old closes yesterday’s OPEN shift through the same close path (variance + audit)', async () => {
  const reception = await loginAs('reception');
  const admin = await loginAs('admin');
  const shiftId = await openShiftAs(reception, 5000);
  backdateShiftToYesterday(shiftId);
  // Independent expectation: opening count + posted FD cash movements
  // inside the (backdated) window ABOVE the opening watermarks.
  // Fixture updated QA 2026-12-25: opening watermarks (QA 2026-12-23
  // track A) freeze max payment/expense/container-tx ids at shift
  // open, so the seed's +18000 OPENING movement and pending payment —
  // both created BEFORE this shift opened — are excluded even though
  // backdating opened_at puts them inside the time window. That is
  // correct: the opening count already reflects the drawer cash;
  // adding the opening balance again would double-count it. Expected
  // is computed from the DB here, not hardcoded.
  const opened = shiftRow(shiftId);
  const watermarks = JSON.parse(String(opened.method_breakdown_json || '{}')).openingWatermarks || {};
  const posted = Number(
    (getDb().prepare(
      `SELECT COALESCE(SUM(cct.signed_amount), 0) AS t
       FROM cash_container_transactions cct
       JOIN cash_containers cc ON cc.id = cct.container_id
       WHERE cct.property_id = ? AND cct.cash_box_id = (SELECT id FROM cash_boxes WHERE code = 'CB-FD' AND property_id = ?)
         AND cct.created_at >= ? AND cct.created_at <= datetime('now') AND cct.id > ?
         AND cc.kind = 'CASH' AND UPPER(cc.currency) = 'EGP'`
    ).get(opened.property_id, opened.property_id, opened.opened_at, Number(watermarks.containerTxId || 0)) as { t: number }).t
  );
  const expectedPre = 5000 + posted;
  const res = await api('/api/shifts/close-old', {
    token: admin,
    method: 'POST',
    body: { closes: [{ shiftId, countedCash: expectedPre, ledgerNotes: 'B20 close-old test' }] }
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.closed.length, 1);
  assert.equal(res.json.closed[0].shiftId, shiftId);
  assert.equal(res.json.closed[0].expectedCash, expectedPre, 'expected = opening count + posted FD cash in the window');
  assert.equal(res.json.closed[0].countedCash, expectedPre);
  assert.equal(res.json.closed[0].variance, 0);
  const row = shiftRow(shiftId);
  assert.equal(row.status, 'CLOSED');
  assert.equal(row.counted_cash, expectedPre);
  assert.equal(row.expected_cash, expectedPre);
  assert.equal(row.variance, 0);
  assert.ok(row.method_breakdown_json, 'envelope snapshot frozen at close');
  assert.equal(auditCount('SHIFT_CLOSED', shiftId), 1, 'same SHIFT_CLOSED audit as the single close button');
  // The envelope snapshot holds only ops above the opening
  // watermarks — the seed payment predates this shift, so none.
  const ops = Number(
    (getDb().prepare('SELECT COUNT(*) AS c FROM fd_shift_operations WHERE shift_id = ?').get(shiftId) as { c: number }).c
  );
  assert.equal(ops, 0, 'envelope snapshot excludes pre-open seed payment (watermark)');
});

test('B20-7. Close-old refuses today’s OPEN shift (409 SHIFT_NOT_OLD) and leaves it open', async () => {
  const reception = await loginAs('reception');
  const admin = await loginAs('admin');
  const shiftId = await openShiftAs(reception, 0);
  const res = await api('/api/shifts/close-old', {
    token: admin,
    method: 'POST',
    body: { closes: [{ shiftId, countedCash: 0 }] }
  });
  assert.equal(res.status, 409, JSON.stringify(res.json));
  assert.equal(res.json.error, 'SHIFT_NOT_OLD');
  assert.equal(shiftRow(shiftId).status, 'OPEN', 'today’s shift stays open');
  // Clean up through the normal single close so later tests start fresh.
  const closed = await api(`/api/shifts/${shiftId}/close`, {
    token: admin,
    method: 'POST',
    body: { countedCash: 0 }
  });
  assert.equal(closed.status, 200, JSON.stringify(closed.json));
});

test('B20-8. Close-old is gated: no token 401, accountant (shifts.view, no shifts.open) 403', async () => {
  const noToken = await api('/api/shifts/close-old', {
    method: 'POST',
    body: { closes: [{ shiftId: 1, countedCash: 0 }] }
  });
  assert.equal(noToken.status, 401);
  const accountant = await loginAs('accountant');
  const denied = await api('/api/shifts/close-old', {
    token: accountant,
    method: 'POST',
    body: { closes: [{ shiftId: 1, countedCash: 0 }] }
  });
  assert.equal(denied.status, 403, JSON.stringify(denied.json));
});

test('B20-9. Close-old on an already-closed shift is 409 SHIFT_NOT_OPEN; empty list is 400', async () => {
  const admin = await loginAs('admin');
  const closedId = Number(
    (getDb().prepare("SELECT id FROM fd_shifts WHERE status = 'CLOSED' ORDER BY id DESC LIMIT 1").get() as { id: number }).id
  );
  const again = await api('/api/shifts/close-old', {
    token: admin,
    method: 'POST',
    body: { closes: [{ shiftId: closedId, countedCash: 0 }] }
  });
  assert.equal(again.status, 409, JSON.stringify(again.json));
  assert.equal(again.json.error, 'SHIFT_NOT_OPEN');
  const empty = await api('/api/shifts/close-old', { token: admin, method: 'POST', body: { closes: [] } });
  assert.equal(empty.status, 400);
});
