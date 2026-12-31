// QA 2026-12-31 — إدارة الأداء والسرعة.
// Regression bounds for the day's fixes: fb/cards ?compact=1 must
// carry the same information as the default response (the POS page
// derives open/archived/buffetLines/lastOrder from `orders`), and
// containers/picker/dashboard/board must stay batched (no per-row
// queries creeping back). Bounds are SQL-count / payload based.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

const dbPath = path.join(os.tmpdir(), `kelany-qa31-speed-${process.pid}.db`);
let server: http.Server;
let base = '';
let sqlCount = 0;

async function api(url: string, token: string) {
  const res = await fetch(`${base}${url}`, { headers: { Authorization: `Bearer ${token}` } });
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
async function counted(url: string, token: string) {
  await api(url, token);
  sqlCount = 0;
  const r = await api(url, token);
  assert.equal(r.status, 200, `${url}: ${JSON.stringify(r.json).slice(0, 200)}`);
  return { ...r, sql: sqlCount };
}

test.before(async () => {
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  const app = createApp({ dbPath, seed: true });
  const db: any = getDb();
  const rooms = db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id=1').all();
  const cashBox = db.prepare('SELECT id FROM cash_boxes WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
  const wh = db.prepare('SELECT id FROM warehouses WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 864e5).toISOString().slice(0, 10);

  db.exec('BEGIN');
  const insGuest = db.prepare(
    `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, phone, nationality, created_at)
     VALUES (1,?,?,?,?,'Egyptian',?)`
  );
  const insBooking = db.prepare(
    `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, notes, created_by, created_at)
     VALUES (1,?,?,'CHECKED_IN','EGP','QA31',1,?)`
  );
  const insStay = db.prepare(
    `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date,
       actual_check_in_at, adults, nightly_rate, subtotal_room, total_room_amount, status, created_at)
     VALUES (1,?,?,?,?,?,?,?,2,1800,3600,3600,'CHECKED_IN',?)`
  );
  const menuId = Number(db.prepare(
    `INSERT INTO menu_items (property_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, is_active)
     VALUES (1,'QA31-MI0','صنف QA31','QA31 item','ALL',120,60,?,1)`
  ).run(wh).lastInsertRowid);
  const insOrder = db.prepare(
    `INSERT INTO pos_orders (property_id, order_number, order_type, booking_id, stay_id, guest_id, customer_name,
       meal_period, subtotal, total_amount, total_cost, payment_status, cash_box_id, is_archived, archived_at, created_by, created_at)
     VALUES (1,?,'ROOM_CHARGE',?,?,?,'QA31','BREAKFAST',240,240,120,'CHARGED_TO_ROOM',?,?,?,?,?)`
  );
  const insLine = db.prepare(
    `INSERT INTO pos_order_lines (pos_order_id, menu_item_id, quantity, unit_price, unit_cost, line_total)
     VALUES (?,?,2,120,60,240)`
  );
  for (let i = 0; i < 120; i++) {
    const gid = Number(insGuest.run(`QA31-G${i}`, `QA31 Guest ${i}`, `نزيل QA31 ${i}`, `+2011${30000000 + i}`, `${today} 10:00:00`).lastInsertRowid);
    const bid = Number(insBooking.run(`QA31-B${i}`, gid, `${today} 09:00:00`).lastInsertRowid);
    const room = rooms[i % rooms.length];
    const sid = Number(insStay.run(bid, `QA31-S${i}`, room.id, room.room_type_id, today, tomorrow, `${today} 12:00:00`, `${today} 09:00:00`).lastInsertRowid);
    // Two orders per card: one archived, one open.
    for (let k = 0; k < 2; k++) {
      const archived = k === 0 ? 1 : 0;
      const oid = Number(insOrder.run(
        `QA31-O${i}-${k}`, bid, sid, gid, cashBox, archived,
        archived ? `${today} 20:00:00` : null, 1, `${today} 08:30:00`
      ).lastInsertRowid);
      insLine.run(oid, menuId);
      insLine.run(oid, menuId);
    }
  }
  db.exec('COMMIT');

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

test('qa31 speed: fb/cards compact derives back to the default cards exactly', async () => {
  const admin = await login('admin');
  const full = await counted('/api/fb/cards', admin);
  const compact = await counted('/api/fb/cards?compact=1', admin);
  assert.ok(full.json.cards.length >= 120);
  assert.equal(compact.json.cards.length, full.json.cards.length);
  assert.ok(compact.bytes < full.bytes * 0.65,
    `compact ${compact.bytes}B vs full ${full.bytes}B — repeats crept back`);
  for (let i = 0; i < full.json.cards.length; i++) {
    const f = full.json.cards[i];
    const c = compact.json.cards[i];
    assert.ok(!('openOrders' in c) && !('archivedOrders' in c) && !('buffetLines' in c) && !('lastOrder' in c));
    assert.deepEqual(c.orders.filter((o: any) => !o.is_archived), f.openOrders);
    assert.deepEqual(c.orders.filter((o: any) => o.is_archived), f.archivedOrders);
    const derivedLines = c.orders.flatMap((o: any) => o.lines.map((l: any) => ({
      orderNumber: o.order_number, orderId: o.id, orderDate: o.created_at,
      itemNameAr: l.name_ar, itemNameEn: l.name_en, quantity: l.quantity,
      unitPrice: l.unit_price, lineTotal: l.line_total, archived: !!o.is_archived
    })));
    assert.deepEqual(derivedLines, f.buffetLines);
    const last = c.orders.length > 0 ? c.orders[c.orders.length - 1] : null;
    const derivedLast = last ? {
      orderNumber: last.order_number, totalAmount: Number(last.total_amount || 0),
      createdAt: last.created_at,
      lines: last.lines.map((l: any) => ({
        menuItemId: l.menu_item_id, nameAr: l.name_ar, nameEn: l.name_en, quantity: Number(l.quantity || 0)
      }))
    } : null;
    assert.deepEqual(derivedLast, f.lastOrder);
    const { openOrders, archivedOrders, buffetLines, lastOrder, ...rest } = f;
    void openOrders; void archivedOrders; void buffetLines; void lastOrder;
    assert.deepEqual(c, rest);
  }
});

test('qa31 speed: containers/picker/dashboard/board stay batched', async () => {
  const admin = await login('admin');
  const containers = await counted('/api/cash/containers', admin);
  assert.ok(containers.sql <= 14, `cash/containers fired ${containers.sql} SQL (was 32)`);
  assert.ok(containers.json.containers.length > 0);
  assert.ok(containers.json.totals.grand_total_base !== undefined);
  const picker = await counted('/api/cash/containers/picker', admin);
  assert.ok(picker.sql <= 12, `containers/picker fired ${picker.sql} SQL (was 30)`);
  const boxes = await counted('/api/cash/boxes', admin);
  assert.ok(boxes.sql <= 11, `cash/boxes fired ${boxes.sql} SQL (was 12)`);
  for (const b of boxes.json.boxes) assert.ok(Array.isArray(b.departments));
  const dash = await counted('/api/dashboard', admin);
  assert.ok(dash.sql <= 50, `dashboard fired ${dash.sql} SQL (was 55)`);
  assert.ok(dash.json.rooms.total > 0);
  const board = await counted('/api/frontdesk/board', admin);
  assert.ok(board.sql <= 50, `frontdesk/board fired ${board.sql} SQL (was 49 at scale, merged counters)`);
  assert.ok(Array.isArray(board.json.inHouse));
});
