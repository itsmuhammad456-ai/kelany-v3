// QA 2026-12-30 — إدارة الأداء والسرعة والجهاز الضعيف.
// Regression bounds for the day's fixes, on a throwaway DB with
// marked QA30 data. Before: essentials month ~126 SQL / year report
// ~999, tours overview ~10,808 SQL (one folio summary per room-charge
// row), assistant occupancy ~62 SQL (whole board + receivables),
// fb/cards shipped po.*/pol.* (9.26MB at 4k orders), tours/bookings
// shipped tb.*. Bounds are SQL-count / payload-shape based (hardware
// independent); they catch N+1 regressions, not machine noise.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

const dbPath = path.join(os.tmpdir(), `kelany-qa30-speed-${process.pid}.db`);
let server: http.Server;
let base = '';
let sqlCount = 0;

const iso = (d: number) => {
  const x = new Date();
  x.setUTCDate(x.getUTCDate() + d);
  return x.toISOString().slice(0, 10);
};

async function api(url: string, token: string, body?: unknown) {
  const res = await fetch(`${base}${url}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json: any = {};
  try { json = JSON.parse(text); } catch { /* keep raw */ }
  return { status: res.status, json, bytes: Buffer.byteLength(text) };
}
async function login(u: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: u, password: 'Kelany@2026' })
  });
  assert.equal(res.status, 200, `login ${u}`);
  return String(((await res.json()) as any).token);
}
/** Run once warm, then count SQL statements of the second run. */
async function counted(fn: () => Promise<{ status: number; json: any; bytes: number }>) {
  await fn();
  sqlCount = 0;
  const r = await fn();
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 200));
  return { ...r, sql: sqlCount };
}

test.before(async () => {
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  const app = createApp({ dbPath, seed: true });
  const db: any = getDb();
  const rooms = db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id=1').all();
  const cashBox = db.prepare('SELECT id FROM cash_boxes WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
  const container = db.prepare('SELECT id FROM cash_containers WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
  const cats = db.prepare('SELECT id, section FROM expense_categories WHERE property_id=1').all();
  const wh = db.prepare('SELECT id FROM warehouses WHERE property_id=1 ORDER BY id LIMIT 1').get().id;

  db.exec('BEGIN');
  // 300 bookings/stays/payments (folio targets for tours)
  const insGuest = db.prepare(
    `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, phone, nationality, created_at)
     VALUES (1,?,?,?,?,'Egyptian',?)`
  );
  const insBooking = db.prepare(
    `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, notes, created_by, created_at)
     VALUES (1,?,?,'CHECKED_IN','EGP','QA30',1,?)`
  );
  const insStay = db.prepare(
    `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date,
       actual_check_in_at, adults, nightly_rate, subtotal_room, total_room_amount, status, created_at)
     VALUES (1,?,?,?,?,?,?,?,2,1800,3600,3600,'CHECKED_IN',?)`
  );
  const insFolio = db.prepare(
    `INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, description, total_amount, charge_date, created_at)
     VALUES (1,?,?,?,'ROOM','QA30',3600,?,?)`
  );
  const bookingIds: number[] = [];
  const stayIds: number[] = [];
  const guestIds: number[] = [];
  for (let i = 0; i < 300; i++) {
    const gid = Number(insGuest.run(`QA30-G${i}`, `QA30 Guest ${i}`, `نزيل QA30 ${i}`, `+2011${20000000 + i}`, `${iso(-1)} 10:00:00`).lastInsertRowid);
    const bid = Number(insBooking.run(`QA30-B${i}`, gid, `${iso(-1)} 09:00:00`).lastInsertRowid);
    const room = rooms[i % rooms.length];
    const sid = Number(insStay.run(bid, `QA30-S${i}`, room.id, room.room_type_id, iso(-1), iso(2), `${iso(-1)} 12:00:00`, `${iso(-1)} 09:00:00`).lastInsertRowid);
    insFolio.run(bid, sid, gid, iso(-1), `${iso(-1)} 12:00:00`);
    guestIds.push(gid); bookingIds.push(bid); stayIds.push(sid);
  }
  // 40 essential items x 12 months of 2026, each with a paid expense
  const insExp = db.prepare(
    `INSERT INTO expenses (property_id, voucher_number, section, category_id, amount, currency, container_id, payee, expense_date, notes, status, recorded_by, created_at)
     VALUES (1,?,?,?,1000,'EGP',?,'QA30',?,'QA30','APPROVED',1,?)`
  );
  const insItem = db.prepare(
    `INSERT INTO monthly_essential_items (property_id, name_ar, kind, expected_amount, due_day, currency, category_id, is_active, sort_order)
     VALUES (1,?,'GENERAL',5000,?,'EGP',?,1,?)`
  );
  const insEntry = db.prepare(
    `INSERT INTO monthly_essential_entries (property_id, item_id, month, expected_amount, due_date)
     VALUES (1,?,?,5000,?)`
  );
  const insMePay = db.prepare(
    `INSERT INTO monthly_essential_payments (property_id, entry_id, expense_id, amount, container_id, status, created_by, created_at)
     VALUES (1,?,?,1000,?,'PAID',1,?)`
  );
  let e = 0;
  for (let i = 0; i < 40; i++) {
    const itemId = Number(insItem.run(`QA30 بند ${i}`, (i % 28) + 1, cats[i % cats.length].id, i).lastInsertRowid);
    for (let m = 1; m <= 12; m++) {
      const month = `2026-${String(m).padStart(2, '0')}`;
      const entryId = Number(insEntry.run(itemId, month, `${month}-${String((i % 28) + 1).padStart(2, '0')}`).lastInsertRowid);
      const c = cats[e % cats.length];
      const expId = Number(insExp.run(`QA30-E${e++}`, c.section, c.id, container, `${month}-05`, `${month}-05 10:00:00`).lastInsertRowid);
      insMePay.run(entryId, expId, container, `${month}-05 10:00:00`);
    }
  }
  // 600 tour bookings, 1/3 on folio (the old N+1 trigger)
  const insTour = db.prepare(
    `INSERT INTO tours (property_id, code, name_ar, name_en, capacity, adult_price, child_price, cost_per_person, commission_percent, is_active)
     VALUES (1,?,?,?,20,1500,750,900,5,1)`
  );
  const tourId = Number(insTour.run('QA30-T0', 'رحلة QA30', 'QA30 Tour').lastInsertRowid);
  const insTb = db.prepare(
    `INSERT INTO tour_bookings (property_id, tour_booking_number, tour_id, tour_date, booking_id, stay_id, guest_id,
       customer_name, adults, children, total_amount, total_cost, commission_amount, billing_mode, status, created_by, created_at)
     VALUES (1,?,?,?,?,?,?,?,2,0,3000,1800,150,?,'CONFIRMED',1,?)`
  );
  for (let i = 0; i < 600; i++) {
    const folio = i % 3 === 2;
    insTb.run(
      `QA30-TB${i}`, tourId, iso(-(i % 300)), folio ? bookingIds[i % 300] : null,
      folio ? stayIds[i % 300] : null, guestIds[i % 300], `عميل QA30 ${i}`,
      folio ? 'ROOM_CHARGE' : 'DIRECT_PAYMENT', `${iso(-(i % 300))} 09:00:00`
    );
  }
  // 300 room-charge POS orders with lines (fb/cards payload)
  const insMenu = db.prepare(
    `INSERT INTO menu_items (property_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, is_active)
     VALUES (1,?,?,?,'ALL',120,60,?,1)`
  );
  const menuId = Number(insMenu.run('QA30-MI0', 'صنف QA30', 'QA30 item', wh).lastInsertRowid);
  const insOrder = db.prepare(
    `INSERT INTO pos_orders (property_id, order_number, order_type, booking_id, stay_id, guest_id, customer_name,
       meal_period, subtotal, total_amount, total_cost, payment_status, cash_box_id, created_by, created_at)
     VALUES (1,?,'ROOM_CHARGE',?,?,?,'QA30','BREAKFAST',240,240,120,'CHARGED_TO_ROOM',?,1,?)`
  );
  const insLine = db.prepare(
    `INSERT INTO pos_order_lines (pos_order_id, menu_item_id, quantity, unit_price, unit_cost, line_total)
     VALUES (?,?,2,120,60,240)`
  );
  for (let i = 0; i < 300; i++) {
    const oid = Number(insOrder.run(`QA30-O${i}`, bookingIds[i], stayIds[i], guestIds[i], cashBox, `${iso(-1)} 08:30:00`).lastInsertRowid);
    insLine.run(oid, menuId);
  }
  db.exec('COMMIT');

  // SQL statement counter (sequential measurement only)
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    const stmt = origPrepare(sql);
    return new Proxy(stmt, {
      get(t, prop) {
        const v = (t as any)[prop];
        if (typeof v === 'function' && ['get', 'all', 'run'].includes(String(prop))) {
          return (...a: unknown[]) => { sqlCount++; return v.apply(t, a); };
        }
        return typeof v === 'function' ? v.bind(t) : v;
      }
    });
  };

  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

test.after(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  closeDatabase();
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
});

test('qa30 speed: essentials month + year report are batched, totals exact', async () => {
  const admin = await login('admin');
  const month = await counted(() => api('/api/monthly-essentials?month=2026-12', admin));
  assert.ok(month.sql <= 45, `essentials month fired ${month.sql} SQL (was ~126)`);
  assert.equal(month.json.entries.length, 40);
  assert.equal(month.json.totals.totalDue, 40 * 5000);
  assert.equal(month.json.totals.totalPaid, 40 * 1000);
  assert.equal(month.json.totals.totalRemaining, 40 * 4000);
  const report = await counted(() => api('/api/monthly-essentials/report?year=2026', admin));
  assert.ok(report.sql <= 110, `essentials year report fired ${report.sql} SQL (was ~999)`);
  assert.equal(report.json.yearTotals.totalDue, 12 * 40 * 5000);
  assert.equal(report.json.yearTotals.totalPaid, 12 * 40 * 1000);
});

test('qa30 speed: tours overview batched folio, reception still stripped', async () => {
  const admin = await login('admin');
  const ov = await counted(() => api('/api/tours/overview?from=2000-01-01&to=2999-12-31', admin));
  assert.ok(ov.sql <= 45, `tours overview fired ${ov.sql} SQL (was ~10,808 at 4k bookings)`);
  assert.equal(ov.json.kpis.periodBookings, 600);
  assert.equal(ov.json.rows.length, 300);
  assert.ok(!('tourNameEn' in ov.json.rows[0]), 'unused field trimmed');
  const folioRow = ov.json.rows.find((r: any) => r.billingMode === 'ROOM_CHARGE');
  assert.ok(folioRow?.folio, 'folio snapshot still present');
  assert.equal(folioRow.folio.total, 3600);

  const reception = await login('reception');
  const rec = await counted(() => api('/api/tours/overview', reception));
  assert.equal(rec.json.kpis.periodProfit, null);
  assert.equal(rec.json.kpis.openDue, null);
  assert.equal(rec.json.rows[0].totalCost, null);
  assert.equal(rec.json.rows[0].due, null);
  assert.equal(rec.json.rows[0].historicalSupplierPaid, null);

  const bookings = await counted(() => api('/api/tours/bookings', admin));
  assert.equal(bookings.json.bookings.length, 100);
  assert.ok(!('participants_json' in bookings.json.bookings[0]), 'tb.* trimmed');
  assert.ok(bookings.bytes < 90_000, `tours/bookings payload ${bookings.bytes}B`);
});

test('qa30 speed: assistant occupancy is one light query, same answer shape', async () => {
  const admin = await login('admin');
  const r = await counted(() => api('/api/assistant/ask', admin, { question: 'إيه نسبة الإشغال النهاردة؟' }));
  assert.ok(r.sql <= 18, `assistant occupancy fired ${r.sql} SQL (was ~62)`);
  assert.match(String(r.json.answer), /نسبة الإشغال/);
  assert.match(String(r.json.answer), /غرفة مشغولة من أصل/);
});

test('qa30 speed: fb/cards payload carries only rendered fields', async () => {
  const admin = await login('admin');
  const r = await counted(() => api('/api/fb/cards', admin));
  assert.ok(r.json.cards.length >= 300);
  const card = r.json.cards.find((c: any) => c.orders?.length > 0);
  assert.ok(card, 'card with orders exists');
  const order = card.orders[0];
  assert.ok(!('total_cost' in order), 'order cost column trimmed');
  assert.ok(!('unit_cost' in order.lines[0]), 'line cost column trimmed');
  assert.equal(order.lines[0].name_ar, 'صنف QA30');
  assert.equal(card.openTotal, 240);
});

test('qa30 speed: cash drift grouped, still balanced shape', async () => {
  const admin = await login('admin');
  const r = await counted(() => api('/api/accounting/cash-drift', admin));
  assert.ok(r.sql <= 18, `cash drift fired ${r.sql} SQL (was ~30)`);
  assert.ok(Array.isArray(r.json.rows) && r.json.rows.length > 0);
});
