import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

let server: http.Server;
let baseUrl: string;
const testDbPath = path.resolve(`./data/kelany-tours-control-${Date.now()}.db`);

async function api(urlPath: string, options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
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
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, json };
}

async function loginAs(username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

test.before(async () => {
  const app = createApp({ dbPath: testDbPath, seed: true });
  server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(testDbPath + suffix)) {
      try { fs.unlinkSync(testDbPath + suffix); } catch { /* ignore */ }
    }
  }
});

const today = new Date().toISOString().slice(0, 10);

async function seedTourState() {
  const mgrToken = await loginAs('manager');
  const recToken = await loginAs('reception');
  const toursRes = await api('/api/tours', { token: mgrToken });
  assert.equal(toursRes.status, 200);
  const tours = toursRes.json.tours as Array<{ id: number; code: string; name_ar: string; supplier_id: number; adult_price: number; cost_per_person: number }>;
  const pyramids = tours.find((t) => t.code === 'TOUR-PYRAMIDS')!;
  const nile = tours.find((t) => t.code === 'TOUR-NILE-CRUISE')!;
  assert.ok(pyramids && nile, 'seed tours missing');
  const containersRes = await api('/api/cash/containers', { token: mgrToken });
  assert.equal(containersRes.status, 200);
  const containers = containersRes.json.containers as Array<{ id: number; currency: string; kind: string; name_ar: string }>;
  const egpCash = containers.find((c) => c.currency === 'EGP' && c.kind === 'CASH')!;
  assert.ok(egpCash, 'no EGP cash container in seed');
  return { mgrToken, recToken, pyramids, nile, containerId: egpCash.id };
}

function toursBoxPortion(db: ReturnType<typeof getDb>, containerId: number): number {
  const row = db
    .prepare(
      `SELECT cbc.balance AS b FROM cash_box_containers cbc
       JOIN cash_boxes cb ON cb.id = cbc.cash_box_id
       WHERE cbc.container_id = ? AND cb.code = 'CB-TOURS'`
    )
    .get(containerId) as { b: number } | undefined;
  return Number(row?.b || 0);
}

test('tours control: direct-payment booking shows total / collected / company due, profit report matches the ledger', async () => {
  const { mgrToken, recToken, pyramids, containerId } = await seedTourState();
  const db = getDb();
  const portionBefore = toursBoxPortion(db, containerId);

  // 2 adults on the Pyramids tour: total 2*1450 = 2900, cost 2*850 = 1700.
  const book = await api('/api/tours/bookings', {
    method: 'POST', token: recToken,
    body: { tourId: pyramids.id, tourDate: today, customerName: 'Test Guest', adults: 2, children: 0, billingMode: 'DIRECT_PAYMENT', containerId }
  });
  assert.equal(book.status, 201, JSON.stringify(book.json));
  const tourBookingId = Number(book.json.tourBookingId);

  // The receipt landed in the TOURS portion of the container.
  assert.equal(toursBoxPortion(db, containerId) - portionBefore, 2900);

  const control = await api('/api/tours/control', { token: mgrToken });
  assert.equal(control.status, 200, JSON.stringify(control.json));
  const rows = control.json.rows as Array<Record<string, unknown>>;
  const row = rows.find((r) => r.id === tourBookingId)!;
  assert.ok(row, 'control row missing');
  assert.equal(row.totalAmount, 2900);
  assert.equal(row.collected, 2900);
  assert.equal(row.collectedNote, 'DIRECT');
  assert.equal(row.totalCost, 1700);
  assert.equal(row.settled, 0);
  assert.equal(row.due, 1700);
  assert.equal(row.settlementStatus, 'UNPAID');
  assert.equal((control.json.totals as Record<string, number>).revenue, 2900);
  assert.equal((control.json.totals as Record<string, number>).profit, 1200);

  const report = await api('/api/tours/profit-report', { token: mgrToken });
  assert.equal(report.status, 200, JSON.stringify(report.json));
  const byTour = report.json.byTour as Array<Record<string, unknown>>;
  const pyramidsRow = byTour.find((r) => String(r.label).includes('الأهرامات'))!;
  assert.ok(pyramidsRow, 'profit row missing');
  assert.equal(pyramidsRow.revenue, 2900);
  assert.equal(pyramidsRow.cost, 1700);
  assert.equal(pyramidsRow.profit, 1200);
  assert.equal(pyramidsRow.settled, 0);
  const gl = report.json.glCheck as Record<string, number>;
  assert.equal(gl.revenueJournal, 2900);
  assert.equal(gl.revenueBookings, 2900);
  assert.equal(gl.revenueDiff, 0);
  assert.equal(gl.settledJournal, 0);
  assert.equal(gl.settledDiff, 0);
});

test('tours settlement: manager pays the supplier, due drops to zero, journal balanced, box reduced', async () => {
  const { mgrToken, recToken, pyramids, nile, containerId } = await seedTourState();
  const db = getDb();
  const supplierId = pyramids.supplier_id;

  const book = await api('/api/tours/bookings', {
    method: 'POST', token: recToken,
    body: { tourId: pyramids.id, tourDate: today, customerName: 'Test Guest', adults: 2, children: 0, billingMode: 'DIRECT_PAYMENT', containerId }
  });
  assert.equal(book.status, 201, JSON.stringify(book.json));
  const tourBookingId = Number(book.json.tourBookingId);
  const portionAfterBooking = toursBoxPortion(db, containerId);

  // Receptionist may book tours but may NOT pay a supplier out of the safe.
  const forbidden = await api('/api/tours/settlements', {
    method: 'POST', token: recToken,
    body: { supplierId, tourBookingId, amount: 1700, containerId }
  });
  assert.equal(forbidden.status, 403, JSON.stringify(forbidden.json));

  // Over-settlement (more than the supplier's total open due) is refused.
  // NB: tests in this file share one DB, so test 1's booking is still open
  // here — read the real open due from the control view instead of assuming.
  const controlBefore = await api('/api/tours/control', { token: mgrToken });
  const openDue = (controlBefore.json.rows as Array<Record<string, unknown>>)
    .filter((r) => r.supplierId === supplierId)
    .reduce((s, r) => s + Number(r.due || 0), 0);
  assert.ok(openDue >= 3400, `expected open due >= 3400, got ${openDue}`);
  const over = await api('/api/tours/settlements', {
    method: 'POST', token: mgrToken,
    body: { supplierId, tourBookingId, amount: openDue + 1, containerId }
  });
  assert.equal(over.status, 409, JSON.stringify(over.json));

  const settle = await api('/api/tours/settlements', {
    method: 'POST', token: mgrToken,
    body: { supplierId, tourBookingId, amount: 1700, containerId, note: 'test settlement' }
  });
  assert.equal(settle.status, 201, JSON.stringify(settle.json));
  assert.equal(settle.json.amount, 1700);
  assert.ok(settle.json.settlementNumber);
  assert.ok(settle.json.journalEntryId);

  // Balanced journal: Dr COGS_SERVICES (5102, CC-TOURS) / Cr container account.
  const je = db.prepare('SELECT id FROM journal_entries WHERE id = ?').get(Number(settle.json.journalEntryId)) as { id: number } | undefined;
  assert.ok(je, 'settlement journal missing');
  const lines = db.prepare('SELECT debit, credit FROM journal_lines WHERE journal_entry_id = ?').all(je.id) as Array<{ debit: number; credit: number }>;
  assert.equal(lines.length, 2);
  const debit = lines.reduce((s, l) => s + Number(l.debit), 0);
  const credit = lines.reduce((s, l) => s + Number(l.credit), 0);
  assert.equal(debit, 1700);
  assert.equal(credit, 1700);

  // Cash left the TOURS portion.
  assert.equal(toursBoxPortion(db, containerId), portionAfterBooking - 1700);

  // Control now shows the booking settled; profit report shows it settled and still matches the ledger.
  const control = await api('/api/tours/control', { token: mgrToken });
  const row = (control.json.rows as Array<Record<string, unknown>>).find((r) => r.id === tourBookingId)!;
  assert.equal(row.settled, 1700);
  assert.equal(row.due, 0);
  assert.equal(row.settlementStatus, 'SETTLED');

  const report = await api('/api/tours/profit-report', { token: mgrToken });
  const gl = report.json.glCheck as Record<string, number>;
  assert.equal(gl.settledJournal, 1700);
  assert.equal(gl.settledAllocations, 1700);
  assert.equal(gl.settledDiff, 0);
  assert.equal(gl.revenueDiff, 0);

  // Settlement history lists it with its allocation.
  const hist = await api('/api/tours/settlements', { token: mgrToken });
  assert.equal(hist.status, 200);
  const found = (hist.json.settlements as Array<Record<string, unknown>>).find((s) => s.settlementNumber === settle.json.settlementNumber)!;
  assert.ok(found);
  assert.equal(found.amount, 1700);
  assert.equal(((found.allocations as Array<Record<string, unknown>>)[0] || {}).amount, 1700);

  // A second booking on another tour: partial settlement leaves a PARTIAL due.
  const book2 = await api('/api/tours/bookings', {
    method: 'POST', token: recToken,
    body: { tourId: nile.id, tourDate: today, customerName: 'Test Guest 2', adults: 1, children: 0, billingMode: 'DIRECT_PAYMENT', containerId }
  });
  assert.equal(book2.status, 201, JSON.stringify(book2.json));
  // Nile: total 1100, cost 620. Settle 200 of it.
  const partial = await api('/api/tours/settlements', {
    method: 'POST', token: mgrToken,
    body: { supplierId, tourBookingId: Number(book2.json.tourBookingId), amount: 200, containerId }
  });
  assert.equal(partial.status, 201, JSON.stringify(partial.json));
  const control2 = await api('/api/tours/control', { token: mgrToken });
  const row2 = (control2.json.rows as Array<Record<string, unknown>>).find((r) => r.id === Number(book2.json.tourBookingId))!;
  assert.equal(row2.settled, 200);
  assert.equal(row2.due, 420);
  assert.equal(row2.settlementStatus, 'PARTIAL');
});

test('tours control: room-charge booking is collected with the guest folio, not as tour cash', async () => {
  const { mgrToken, recToken, pyramids } = await seedTourState();
  const db = getDb();
  // A real reservation to charge the tour to (same pattern as the buffet tests).
  const d2 = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const avail = await api(`/api/reservations/availability?checkInDate=${today}&checkOutDate=${d2}`, { token: recToken });
  assert.equal(avail.status, 200);
  const rooms = avail.json.rooms as Array<{ id: number }>;
  const ready = rooms.find((r) => {
    const row = db.prepare('SELECT status, hk_status FROM rooms WHERE id = ?').get(r.id) as { status: string; hk_status: string } | undefined;
    return row?.status === 'AVAILABLE' && row?.hk_status === 'CLEAN';
  });
  const roomId = (ready || rooms[0]).id;
  const bkRes = await api('/api/reservations/bookings', {
    method: 'POST', token: recToken,
    body: { primaryGuestId: 1, stays: [{ roomId, checkInDate: today, checkOutDate: d2, guestIds: [1] }] }
  });
  assert.equal(bkRes.status, 201, JSON.stringify(bkRes.json));
  const bookingId = Number(bkRes.json.bookingId);

  const book = await api('/api/tours/bookings', {
    method: 'POST', token: recToken,
    body: { tourId: pyramids.id, tourDate: today, bookingId, customerName: 'Test Guest', adults: 1, children: 0, billingMode: 'ROOM_CHARGE' }
  });
  assert.equal(book.status, 201, JSON.stringify(book.json));

  const control = await api('/api/tours/control', { token: mgrToken });
  const row = (control.json.rows as Array<Record<string, unknown>>).find((r) => r.id === Number(book.json.tourBookingId))!;
  assert.ok(row, 'room-charge control row missing');
  assert.equal(row.totalAmount, 1450);
  assert.equal(row.collected, 0);
  assert.equal(row.collectedNote, 'FOLIO');
  assert.ok(row.folio, 'folio snapshot missing');
  const folio = row.folio as Record<string, number>;
  assert.ok(folio.total >= 1450, `folio total ${folio.total} should include the 1450 tour charge`);
  // The company is still owed the cost even though the guest has not paid the folio yet.
  assert.equal(row.totalCost, 850);
  assert.equal(row.due, 850);
  assert.equal(row.settlementStatus, 'UNPAID');
});
