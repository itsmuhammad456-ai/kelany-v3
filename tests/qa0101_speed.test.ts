// QA 2027-01-01 — إدارة الأداء والسرعة.
// Regression bounds for the day's fixes:
//  1. /fb/cards ?archiveLimit=N caps archive-only room cards and
//     CLOSED credit cards (most recent first) while open/in-house
//     cards are never capped; the default response is unchanged.
//  2. Guest search runs on stored trigger-maintained columns
//     (migration 103) with the exact same Arabic-normalised
//     semantics, and the internal columns never leave the server
//     (search_digits holds full national-ID digits).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

const dbPath = path.join(os.tmpdir(), `kelany-qa0101-speed-${process.pid}.db`);
let server: http.Server;
let base = '';
let sqlCount = 0;
const ARCHIVED = 150;
const CLOSED_CREDIT = 120;

async function api(url: string, token: string) {
  const res = await fetch(`${base}${url}`, { headers: { Authorization: `Bearer ${token}` } });
  const text = await res.text();
  let json: any = {};
  try { json = JSON.parse(text); } catch { /* keep raw */ }
  return { status: res.status, json, bytes: Buffer.byteLength(text), text };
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
  assert.equal(r.status, 200, `${url}: ${r.text.slice(0, 200)}`);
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
    `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, phone, id_number, nationality, created_at)
     VALUES (1,?,?,?,?,?,'Egyptian',?)`
  );
  const insBooking = db.prepare(
    `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, notes, created_by, created_at)
     VALUES (1,?,?,?,'EGP','QA0101',1,?)`
  );
  const insStay = db.prepare(
    `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date,
       actual_check_in_at, adults, nightly_rate, subtotal_room, total_room_amount, status, created_at)
     VALUES (1,?,?,?,?,?,?,?,2,1800,3600,3600,?,?)`
  );
  const menuId = Number(db.prepare(
    `INSERT INTO menu_items (property_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, is_active)
     VALUES (1,'QA0101-MI0','صنف QA0101','QA0101 item','ALL',120,60,?,1)`
  ).run(wh).lastInsertRowid);
  const insOrder = db.prepare(
    `INSERT INTO pos_orders (property_id, order_number, order_type, booking_id, stay_id, guest_id, customer_name,
       meal_period, subtotal, total_amount, total_cost, payment_status, cash_box_id, is_archived, archived_at, created_by, created_at)
     VALUES (1,?,'ROOM_CHARGE',?,?,?,'QA0101','BREAKFAST',240,240,120,'CHARGED_TO_ROOM',?,?,?,?,?)`
  );
  const insLine = db.prepare(
    `INSERT INTO pos_order_lines (pos_order_id, menu_item_id, quantity, unit_price, unit_cost, line_total)
     VALUES (?,?,2,120,60,240)`
  );
  // ARCHIVED archive-only cards, then 5 in-house open, 5 checked-out open.
  for (let i = 0; i < ARCHIVED + 10; i++) {
    const kind = i < ARCHIVED ? 'arch' : i < ARCHIVED + 5 ? 'inhouse' : 'openout';
    const gid = Number(insGuest.run(`QA0101-G${i}`, `QA0101 Guest ${i}`, `نزيل QA0101 ${i}`,
      `+2010${10000000 + i}`, `2900101${1000000 + i}`, `${today} 10:00:00`).lastInsertRowid);
    const bid = Number(insBooking.run(`QA0101-B${i}`, gid,
      kind === 'inhouse' ? 'CHECKED_IN' : 'CHECKED_OUT', `${today} 09:00:00`).lastInsertRowid);
    const room = rooms[i % rooms.length];
    const sid = Number(insStay.run(bid, `QA0101-S${i}`, room.id, room.room_type_id, today, tomorrow,
      `${today} 12:00:00`, kind === 'inhouse' ? 'CHECKED_IN' : 'CHECKED_OUT', `${today} 09:00:00`).lastInsertRowid);
    const archived = kind === 'arch' ? 1 : 0;
    const oid = Number(insOrder.run(`QA0101-O${i}`, bid, sid, gid, cashBox, archived,
      archived ? `${today} 20:00:00` : null, 1, `${today} 08:30:00`).lastInsertRowid);
    insLine.run(oid, menuId);
  }
  const insCredit = db.prepare(
    `INSERT INTO fb_credit_customers (property_id, name_ar, phone, status, opened_at, closed_at)
     VALUES (1,?,?,?, ?,?)`
  );
  for (let i = 0; i < CLOSED_CREDIT + 3; i++) {
    const closed = i < CLOSED_CREDIT;
    insCredit.run(`عميل QA0101 ${i}`, `+2011${20000000 + i}`,
      closed ? 'CLOSED' : 'OPEN', `${today} 08:00:00`, closed ? `${today} 21:00:00` : null);
  }
  // Search-semantics guests: ة/أ variants, Eastern digits, +20 phone.
  insGuest.run('GST-777001', 'Fatma Elzahraa', 'فاطمة الزهراء', '+201012345678', '29505051234567', `${today} 10:00:00`);
  insGuest.run('QA0101-GX', 'Ahmed Samy', 'أحمد سامى', '01098765432', '29001019876543', `${today} 10:00:00`);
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

test('qa0101 speed: archiveLimit caps archive only, open cards identical', async () => {
  const admin = await login('admin');
  const full = await counted('/api/fb/cards?compact=1', admin);
  assert.ok(!('archiveLimit' in full.json), 'default response must not gain archive fields');
  const fullArchived = full.json.cards.filter((c: any) => !c.inHouse && c.orders.every((o: any) => o.is_archived));
  const fullOpen = full.json.cards.filter((c: any) => c.inHouse || c.orders.some((o: any) => !o.is_archived));
  assert.equal(fullArchived.length, ARCHIVED);
  assert.ok(fullOpen.length >= 10, `seed in-house cards plus ours: ${fullOpen.length}`);
  assert.equal(full.json.creditCards.filter((c: any) => c.status === 'CLOSED').length, CLOSED_CREDIT);

  const capped = await counted('/api/fb/cards?compact=1&archiveLimit=10', admin);
  assert.equal(capped.json.archiveLimit, 10);
  assert.equal(capped.json.archivedCardsTotal, ARCHIVED);
  assert.equal(capped.json.closedCreditTotal, CLOSED_CREDIT);
  const cappedArchived = capped.json.cards.filter((c: any) => !c.inHouse && c.orders.every((o: any) => o.is_archived));
  const cappedOpen = capped.json.cards.filter((c: any) => c.inHouse || c.orders.some((o: any) => !o.is_archived));
  assert.equal(cappedArchived.length, 10, 'archive capped at 10');
  assert.equal(cappedOpen.length, fullOpen.length, 'open/in-house never capped');
  // Most recent archived first: capped set = first 10 of the full list.
  assert.deepEqual(
    cappedArchived.map((c: any) => c.bookingId),
    fullArchived.slice(0, 10).map((c: any) => c.bookingId));
  // Open cards byte-identical objects in both responses.
  const fullById = new Map(full.json.cards.map((c: any) => [c.bookingId, c]));
  for (const c of cappedOpen) assert.deepEqual(c, fullById.get(c.bookingId));
  assert.equal(capped.json.creditCards.filter((c: any) => c.status === 'CLOSED').length, 10);
  assert.equal(capped.json.creditCards.filter((c: any) => c.status === 'OPEN').length, 3);
  assert.ok(capped.bytes < full.bytes * 0.35,
    `capped ${capped.bytes}B vs full ${full.bytes}B — archive cap not effective`);

  const zero = await counted('/api/fb/cards?compact=1&archiveLimit=0', admin);
  assert.equal(zero.json.cards.length, fullOpen.length, 'archiveLimit=0 keeps only open/in-house');
  assert.equal(zero.json.creditCards.filter((c: any) => c.status === 'CLOSED').length, 0);
  assert.equal(zero.json.archivedCardsTotal, ARCHIVED);
});

test('qa0101 speed: guest search stored columns keep exact semantics', async () => {
  const admin = await login('admin');
  const search = async (q: string) => {
    const r = await counted(`/api/guests?q=${encodeURIComponent(q)}`, admin);
    return r.json;
  };
  // ة typed as ه, أ typed as ا, ى typed as ي.
  assert.equal((await search('فاطمه الزهراء')).total, 1);
  assert.equal((await search('احمد سامي')).total, 1);
  // Phone: +20 stored, local 0 typed; and the reverse.
  assert.equal((await search('01012345678')).total, 1);
  assert.equal((await search('+201098765432')).total, 1);
  // National-ID digits, Western and Eastern spellings.
  assert.equal((await search('2950505123')).total, 1);
  assert.equal((await search('٢٩٥٠٥٠٥١٢٣')).total, 1);
  // Guest code: exact text matches; without the dash only the
  // gst-gated code-digits path can match (as before migration 103).
  assert.equal((await search('GST-777001')).total, 1);
  assert.equal((await search('GST777001')).total, 1, 'gst code-digits path');
  assert.equal((await search('777001')).total, 1, 'code digits appear in normalised code text');
  // LIKE wildcards stay literal.
  assert.equal((await search('%%')).total, 0);
  // Internal columns never leave the server.
  const list = await search('فاطمه');
  assert.ok(!('search_text' in list.guests[0]) && !('search_digits' in list.guests[0])
    && !('search_code_digits' in list.guests[0]), 'search columns leaked in list');
  assert.ok(!JSON.stringify(list).includes('29505051234567'), 'full national ID leaked in list');
  const detail = await api(`/api/guests/${list.guests[0].id}`, admin);
  assert.equal(detail.status, 200);
  assert.ok(!detail.text.includes('search_digits'), 'search columns leaked in detail');
  assert.ok(!detail.text.includes('29505051234567'), 'full national ID leaked in detail');
});

test('qa0101 speed: search columns follow insert/update via trigger', async () => {
  const admin = await login('admin');
  const db: any = getDb();
  const today = new Date().toISOString().slice(0, 10);
  const gid = Number(db.prepare(
    `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, phone, nationality, created_at)
     VALUES (1,'QA0101-TRG','Trigger Guest','ضيف الزناد','01011112222','Egyptian',?)`
  ).run(`${today} 10:00:00`).lastInsertRowid);
  const row = db.prepare('SELECT search_text, search_digits FROM guests WHERE id=?').get(gid);
  assert.ok(String(row.search_text).includes('ضيف الزناد'), 'insert trigger fills search_text');
  assert.ok(String(row.search_digits).includes('01011112222'), 'insert trigger fills search_digits');
  db.prepare("UPDATE guests SET full_name_ar='اسم جديد كليا', phone='+201099988877' WHERE id=?").run(gid);
  const search = async (q: string) => (await api(`/api/guests?q=${encodeURIComponent(q)}`, admin)).json.total;
  assert.equal(await search('ضيف الزناد'), 0, 'old name no longer matches');
  assert.equal(await search('اسم جديد'), 1, 'new name matches');
  assert.equal(await search('01099988877'), 1, 'new phone matches in local form');
});
