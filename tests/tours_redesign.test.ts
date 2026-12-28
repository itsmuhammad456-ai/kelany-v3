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
 * Tours page redesign (Muhammad, 2026-12-28): numbers-first overview,
 * direct collection in enabled currencies (USD, frozen rate, change
 * info-only), folio billing, partial supplier settlement from the
 * row, manager catalog add/edit/deactivate with frozen past bookings,
 * and the permission/shift gates unchanged. Synthetic seed only;
 * USD rate is a stored test rate (50), never a live fetch.
 */

const dbPath = path.resolve(`./data/kelany-tours-redesign-${Date.now()}.db`);
let server: http.Server;
let baseUrl: string;

async function api(urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) {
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
}
async function login(u: string): Promise<string> {
  const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
  assert.equal(r.status, 200, `login ${u}: ${JSON.stringify(r.json)}`);
  return String(r.json.token);
}
const today = new Date().toISOString().slice(0, 10);
const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);

test.before(async () => {
  const app = createApp({ dbPath, seed: true });
  server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
test.after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(dbPath + suffix)) {
      try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup race */ }
    }
  }
});

test('tours redesign: overview numbers, USD direct, folio, partial settle, catalog freeze, gates', async () => {
  const db = getDb();
  const manager = await login('manager');
  const reception = await login('reception');

  await db.prepare(
    `INSERT INTO hotel_settings (property_id, setting_key, setting_value, updated_at)
     VALUES (1, 'active_currencies', 'EGP, USD', ?)
     ON CONFLICT(property_id, setting_key) DO UPDATE SET setting_value = excluded.setting_value`
  ).run(new Date().toISOString());
  await db.prepare(
    `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual)
     VALUES (1, 'USD', 'EGP', 50, 'TEST', ?, false)`
  ).run(new Date().toISOString());

  const toursRes = await api('/api/tours', { token: manager });
  const pyramids = (toursRes.json.tours as any[]).find((t) => t.code === 'TOUR-PYRAMIDS');
  const nile = (toursRes.json.tours as any[]).find((t) => t.code === 'TOUR-NILE-CRUISE');
  assert.ok(pyramids && nile);
  const usdCash = await db.prepare("SELECT id FROM cash_containers WHERE code = 'CNT-USD-CASH'").get() as { id: number };
  const egpContainers = await api('/api/cash/containers/picker', { token: manager });
  const egpCash = (egpContainers.json.containers as any[]).find((c) => c.currency === 'EGP' && c.kind === 'CASH');
  assert.ok(usdCash && egpCash);
  const toursBox = await db.prepare("SELECT id FROM cash_boxes WHERE code = 'CB-TOURS'").get() as { id: number };
  const portion = async (containerId: number) => {
    const row = await db.prepare(
      'SELECT balance FROM cash_box_containers WHERE container_id = ? AND cash_box_id = ?'
    ).get(containerId, toursBox.id) as { balance: number } | undefined;
    return Number(row?.balance || 0);
  };

  // ===== Shift gate: reception writes need his open shift =====
  const noShift = await api('/api/tours/bookings', {
    method: 'POST', token: reception,
    body: { tourId: nile.id, tourDate: today, customerName: 'عميل تجريبي', adults: 1, children: 0, billingMode: 'DIRECT_PAYMENT', containerId: egpCash.id }
  });
  assert.ok(noShift.status >= 400, `reception without shift must refuse, got ${noShift.status}`);
  const openShift = await api('/api/shifts/open', { method: 'POST', token: reception, body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  assert.ok(openShift.status === 200 || openShift.status === 201, JSON.stringify(openShift.json));

  // ===== 1. Direct in USD: Nile 1 adult = 1100 EGP, tendered 25 USD @50 =====
  const usdBefore = await portion(usdCash.id);
  const usdBook = await api('/api/tours/bookings', {
    method: 'POST', token: reception,
    body: {
      tourId: nile.id, tourDate: today, customerName: 'عميل تجريبي دولار',
      adults: 1, children: 0, billingMode: 'DIRECT_PAYMENT',
      containerId: usdCash.id, paymentCurrency: 'USD', tenderedAmount: 25
    }
  });
  assert.equal(usdBook.status, 201, JSON.stringify(usdBook.json));
  assert.equal(usdBook.json.totalAmount, 1100);
  assert.equal(usdBook.json.payment.currency, 'USD');
  assert.equal(usdBook.json.payment.originalAmount, 22, 'collected 22 USD, not the 25 tendered');
  assert.equal(usdBook.json.payment.exchangeRate, 50);
  assert.equal(usdBook.json.payment.changeBaseAmount, 150, 'change is info only');
  const usdRow = await db.prepare('SELECT * FROM tour_bookings WHERE id = ?').get(Number(usdBook.json.tourBookingId)) as any;
  assert.equal(usdRow.pay_currency, 'USD');
  assert.equal(Number(usdRow.pay_original_amount), 22);
  assert.equal(Number(usdRow.pay_exchange_rate), 50);
  assert.equal(usdRow.pay_exchange_rate_source, 'TEST');
  assert.ok(usdRow.pay_exchange_rate_at, 'rate time frozen');
  assert.equal(Number(usdRow.supplier_id), Number(nile.supplier_id), 'supplier snapshotted');
  assert.equal(await portion(usdCash.id), usdBefore + 22, 'USD container tours portion +22');

  // USD into an EGP container refuses; short tender refuses. No rows.
  const wrongContainer = await api('/api/tours/bookings', {
    method: 'POST', token: reception,
    body: { tourId: nile.id, tourDate: today, customerName: 'تجريبي', adults: 1, children: 0, billingMode: 'DIRECT_PAYMENT', containerId: egpCash.id, paymentCurrency: 'USD', tenderedAmount: 25 }
  });
  assert.ok(wrongContainer.status >= 400, JSON.stringify(wrongContainer.json));
  const short = await api('/api/tours/bookings', {
    method: 'POST', token: reception,
    body: { tourId: nile.id, tourDate: today, customerName: 'تجريبي', adults: 1, children: 0, billingMode: 'DIRECT_PAYMENT', containerId: usdCash.id, paymentCurrency: 'USD', tenderedAmount: 10 }
  });
  assert.equal(short.status, 409, JSON.stringify(short.json));
  assert.match(String(short.json.message || ''), /لا يغطي/);

  // ===== 2. Folio booking: Pyramids 2 adults tomorrow, on the guest folio =====
  const d2 = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const avail = await api(`/api/reservations/availability?checkInDate=${today}&checkOutDate=${d2}`, { token: reception });
  const rooms = avail.json.rooms as Array<{ id: number }>;
  const ready = rooms.find((r) => {
    const row = db.prepare('SELECT status, hk_status FROM rooms WHERE id = ?').get(r.id) as any;
    return row?.status === 'AVAILABLE' && row?.hk_status === 'CLEAN';
  });
  const bkRes = await api('/api/reservations/bookings', {
    method: 'POST', token: reception,
    body: { primaryGuestId: 1, stays: [{ roomId: (ready || rooms[0]).id, checkInDate: today, checkOutDate: d2, guestIds: [1] }] }
  });
  assert.equal(bkRes.status, 201, JSON.stringify(bkRes.json));
  const folioBook = await api('/api/tours/bookings', {
    method: 'POST', token: reception,
    body: { tourId: pyramids.id, tourDate: tomorrow, bookingId: Number(bkRes.json.bookingId), customerName: 'نزيل تجريبي', adults: 2, children: 0, billingMode: 'ROOM_CHARGE' }
  });
  assert.equal(folioBook.status, 201, JSON.stringify(folioBook.json));
  assert.equal(folioBook.json.totalAmount, 2900);

  // ===== 3. Overview numbers-first (manager sees profit/due) =====
  const ov = await api(`/api/tours/overview?from=${today.slice(0, 8)}01&to=${tomorrow}`, { token: manager });
  assert.equal(ov.status, 200, JSON.stringify(ov.json));
  const k = ov.json.kpis;
  assert.equal(k.todayBookings, 1);
  assert.equal(k.todayPax, 1);
  assert.equal(k.upcoming7Bookings, 1);
  assert.equal(k.periodRevenue, 4000);
  assert.equal(k.periodDirectCollected, 1100);
  assert.equal(k.periodOnFolio, 2900);
  assert.equal(k.periodProfit, 4000 - (620 + 1700));
  assert.equal(k.openDue, 620 + 1700);
  assert.equal(k.overdueDue, 0);
  assert.equal(ov.json.nextTours.length, 2);
  const ovUsdRow = (ov.json.rows as any[]).find((r) => r.id === Number(usdBook.json.tourBookingId));
  assert.equal(ovUsdRow.payCurrency, 'USD');
  assert.equal(ovUsdRow.due, 620);
  assert.equal(ovUsdRow.settlementStatus, 'UNPAID');

  // Reception overview: same rows, profit/due stripped server-side.
  const ovRec = await api('/api/tours/overview', { token: reception });
  assert.equal(ovRec.status, 200);
  assert.equal(ovRec.json.kpis.periodProfit, null);
  assert.equal(ovRec.json.kpis.openDue, null);
  const recRow = (ovRec.json.rows as any[]).find((r) => r.id === Number(usdBook.json.tourBookingId));
  assert.equal(recRow.totalAmount, 1100);
  assert.equal(recRow.due, null);
  assert.equal(recRow.totalCost, null);

  // EGP cash into the tours safe first (the USD collection sits in the
  // USD container; a settlement the safe cannot cover must refuse).
  const egpBook = await api('/api/tours/bookings', {
    method: 'POST', token: reception,
    body: { tourId: nile.id, tourDate: today, customerName: 'عميل تجريبي جنيه', adults: 1, children: 0, billingMode: 'DIRECT_PAYMENT', containerId: egpCash.id }
  });
  assert.equal(egpBook.status, 201, JSON.stringify(egpBook.json));

  // ===== 4. Partial settlement from the row, then the rest =====
  const supplierId = Number(nile.supplier_id);
  const partial = await api('/api/tours/settlements', {
    method: 'POST', token: manager,
    body: { supplierId, tourBookingId: Number(usdBook.json.tourBookingId), amount: 200, containerId: egpCash.id }
  });
  assert.equal(partial.status, 201, JSON.stringify(partial.json));
  let ov2 = await api('/api/tours/overview', { token: manager });
  let row2 = (ov2.json.rows as any[]).find((r) => r.id === Number(usdBook.json.tourBookingId));
  assert.equal(row2.settled, 200);
  assert.equal(row2.due, 420);
  assert.equal(row2.settlementStatus, 'PARTIAL');
  const rest = await api('/api/tours/settlements', {
    method: 'POST', token: manager,
    body: { supplierId, tourBookingId: Number(usdBook.json.tourBookingId), amount: 420, containerId: egpCash.id }
  });
  assert.equal(rest.status, 201, JSON.stringify(rest.json));
  ov2 = await api('/api/tours/overview', { token: manager });
  row2 = (ov2.json.rows as any[]).find((r) => r.id === Number(usdBook.json.tourBookingId));
  assert.equal(row2.due, 0);
  assert.equal(row2.settlementStatus, 'SETTLED');
  const hist = await api('/api/tours/settlements', { token: manager });
  assert.ok((hist.json.settlements as any[]).length >= 2, 'settlement history visible');

  // ===== 5. Catalog: manager adds, reception cannot; deactivate blocks
  // new bookings; price edit never touches frozen past bookings =====
  const recCatalog = await api('/api/tours', {
    method: 'POST', token: reception,
    body: { nameAr: 'رحلة تجريبية ممنوعة', adultPrice: 100, childPrice: 50, costPerPerson: 40 }
  });
  assert.equal(recCatalog.status, 403, JSON.stringify(recCatalog.json));

  const created = await api('/api/tours', {
    method: 'POST', token: manager,
    body: { nameAr: 'رحلة تجريبية — اختبار', adultPrice: 500, childPrice: 250, costPerPerson: 300, commissionPercent: 10, capacity: 10, supplierId }
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const newTourId = Number(created.json.tourId);
  const directNew = await api('/api/tours/bookings', {
    method: 'POST', token: reception,
    body: { tourId: newTourId, tourDate: today, customerName: 'عميل تجريبي', adults: 2, children: 1, billingMode: 'DIRECT_PAYMENT', containerId: egpCash.id }
  });
  assert.equal(directNew.status, 201, JSON.stringify(directNew.json));
  assert.equal(directNew.json.totalAmount, 1250);

  // Edit price + deactivate: past booking stays 1250 / cost 900.
  const edit = await api(`/api/tours/${newTourId}`, {
    method: 'PATCH', token: manager,
    body: { adultPrice: 900, costPerPerson: 700 }
  });
  assert.equal(edit.status, 200, JSON.stringify(edit.json));
  const frozen = await db.prepare('SELECT total_amount, total_cost FROM tour_bookings WHERE id = ?').get(Number(directNew.json.tourBookingId)) as any;
  assert.equal(Number(frozen.total_amount), 1250, 'past booking price frozen');
  assert.equal(Number(frozen.total_cost), 900, 'past booking cost frozen');

  const deactivate = await api(`/api/tours/${newTourId}`, {
    method: 'PATCH', token: manager, body: { isActive: false }
  });
  assert.equal(deactivate.status, 200);
  const activeList = await api('/api/tours', { token: reception });
  assert.ok(!(activeList.json.tours as any[]).some((t) => t.id === newTourId), 'inactive tour hidden from booking cards');
  const allList = await api('/api/tours?all=1', { token: manager });
  assert.ok((allList.json.tours as any[]).some((t) => t.id === newTourId), 'manager catalog still sees it');
  const blocked = await api('/api/tours/bookings', {
    method: 'POST', token: reception,
    body: { tourId: newTourId, tourDate: today, customerName: 'تجريبي', adults: 1, children: 0, billingMode: 'DIRECT_PAYMENT', containerId: egpCash.id }
  });
  assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
  assert.match(String(blocked.json.message || ''), /موقوفة/);

  // Reactivate and the new price applies to NEW bookings only.
  await api(`/api/tours/${newTourId}`, { method: 'PATCH', token: manager, body: { isActive: true } });
  const afterEdit = await api('/api/tours/bookings', {
    method: 'POST', token: reception,
    body: { tourId: newTourId, tourDate: today, customerName: 'عميل تجريبي', adults: 1, children: 0, billingMode: 'DIRECT_PAYMENT', containerId: egpCash.id }
  });
  assert.equal(afterEdit.status, 201, JSON.stringify(afterEdit.json));
  assert.equal(afterEdit.json.totalAmount, 900);

  // Ledger still cross-checks after all of the above.
  const report = await api('/api/tours/profit-report', { token: manager });
  assert.equal(report.json.glCheck.revenueDiff, 0);
  assert.equal(report.json.glCheck.settledDiff, 0);
});
