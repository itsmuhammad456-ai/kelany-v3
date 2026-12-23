import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import {
  buildRegisterCsv,
  csvCell,
  getGuestRegister,
  parseRegisterDate,
  parseRegisterScope,
} from '../server/services/guestRegisterService.ts';

/**
 * Official daily guest register (كشف نزلاء رسمي).
 * Synthetic guests/numbers only — nothing real ever enters this file.
 * Gate: guests.manage (manager/reception). Buffet (guests.view only)
 * is refused on every endpoint; the service additionally masks
 * document numbers for any caller without guests.manage.
 */

test('pure: date/scope validation and CSV formula-injection guard', () => {
  assert.equal(parseRegisterDate('2030-05-10'), '2030-05-10');
  assert.throws(() => parseRegisterDate('2030-02-31'), /مش موجود/);
  assert.throws(() => parseRegisterDate('10/05/2030'), /بصيغة صحيحة/);
  assert.throws(() => parseRegisterDate(''), /بصيغة صحيحة/);
  assert.equal(parseRegisterScope('in_house'), 'in_house');
  assert.equal(parseRegisterScope(undefined), 'all');
  assert.throws(() => parseRegisterScope('everything'), /نوع الكشف/);
  assert.equal(csvCell('=2+2'), "'=2+2");
  assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvCell('اسم, فيه فاصلة'), '"اسم, فيه فاصلة"');
  assert.equal(csvCell('قال "أهلًا"'), '"قال ""أهلًا"""');
});

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-register-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) { try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ } }
    }
  };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close };
}

async function login(baseUrl: string, username: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'Kelany@2026' }),
  });
  assert.equal(res.status, 200, `login ${username}`);
  const json = (await res.json()) as { token: string };
  return json.token;
}

async function getJson(baseUrl: string, token: string, urlPath: string) {
  const res = await fetch(`${baseUrl}${urlPath}`, { headers: { Authorization: `Bearer ${token}` } });
  const text = await res.text();
  let json: Record<string, any> = {};
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json, text };
}

const DAY = '2030-05-10';

test('route: scopes, companions, tentative, cancelled excluded, filters, empty day, permissions, exports', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const mgr = await login(baseUrl, 'manager');
    const reception = await login(baseUrl, 'reception');
    const buffet = await login(baseUrl, 'buffet');
    const accountant = await login(baseUrl, 'acc_manager');

    const userRow = await db.prepare("SELECT id, property_id FROM users WHERE username = 'manager'").get() as { id: number; property_id: number };
    const pid = userRow.property_id;
    const rooms = await db.prepare('SELECT id, room_type_id, room_number FROM rooms ORDER BY id LIMIT 8').all() as Array<{ id: number; room_type_id: number; room_number: string }>;
    assert.ok(rooms.length >= 6);

    let seq = 0;
    const mkStay = async (opts: {
      name: string; nationality?: string; docType?: string; doc?: string;
      checkIn: string; checkOut: string; status?: string; bookingStatus?: string;
      adults?: number; children?: number; roomIdx?: number;
    }): Promise<{ guestId: number; stayId: number }> => {
      seq += 1;
      const g = await db.prepare(
        `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(pid, `GST-REG-${seq}`, opts.name, opts.name, opts.docType || 'NATIONAL_ID', opts.doc || '', opts.nationality ?? 'مصري', userRow.id);
      const guestId = Number(g.lastInsertRowid);
      const b = await db.prepare(
        `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, created_by)
         VALUES (?, ?, ?, ?, 'EGP', ?)`
      ).run(pid, `BK-REG-${seq}`, guestId, opts.bookingStatus || opts.status || 'CONFIRMED', userRow.id);
      const bookingId = Number(b.lastInsertRowid);
      const room = rooms[opts.roomIdx ?? (seq % rooms.length)];
      const s = await db.prepare(
        `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, adults, children, nightly_rate, total_room_amount, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1000, 1000, ?)`
      ).run(pid, bookingId, `BK-REG-${seq}-1`, room.id, room.room_type_id, opts.checkIn, opts.checkOut, opts.adults ?? 1, opts.children ?? 0, opts.status || 'CONFIRMED');
      const stayId = Number(s.lastInsertRowid);
      await db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, ?)').run(stayId, guestId, true);
      return { guestId, stayId };
    };

    // Arrival today, 2 adults + 1 child booked, one registered companion.
    const arrival = await mkStay({
      name: 'نزيل واصل اختبار', doc: '29001011234567',
      checkIn: DAY, checkOut: '2030-05-12', adults: 2, children: 1, roomIdx: 0,
    });
    seq += 1;
    const comp = await db.prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, created_by)
       VALUES (?, ?, 'مرافقة مسجلة اختبار', 'مرافقة مسجلة اختبار', 'NATIONAL_ID', '29102021234568', 'مصري', ?)`
    ).run(pid, `GST-REG-C${seq}`, userRow.id);
    await db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, ?)')
      .run(arrival.stayId, Number(comp.lastInsertRowid), false);

    // Departure today (arrived earlier, checked out).
    await mkStay({
      name: 'نزيل مغادر اختبار', doc: '28803031234569', status: 'CHECKED_OUT',
      checkIn: '2030-05-08', checkOut: DAY, roomIdx: 1,
    });
    // In-house across the day, foreign passport.
    await mkStay({
      name: 'Synthetic Foreign Guest', nationality: 'ألماني', docType: 'PASSPORT', doc: 'XUK123456',
      checkIn: '2030-05-09', checkOut: '2030-05-11', status: 'CHECKED_IN', adults: 2, roomIdx: 2,
    });
    // Tentative arrival — shown, flagged.
    await mkStay({
      name: 'نزيل قيد الانتظار اختبار', doc: '29204041234560', status: 'TENTATIVE',
      checkIn: DAY, checkOut: '2030-05-11', roomIdx: 3,
    });
    // Cancelled + no-show — never on the official register.
    await mkStay({
      name: 'نزيل ملغي اختبار', doc: '29305051234561', status: 'CANCELLED',
      checkIn: DAY, checkOut: '2030-05-11', roomIdx: 4,
    });
    await mkStay({
      name: 'نزيل لم يحضر اختبار', doc: '29406061234562', status: 'NO_SHOW',
      checkIn: DAY, checkOut: '2030-05-11', roomIdx: 5,
    });

    // --- scopes + counts (manager) ---
    const all = await getJson(baseUrl, mgr, `/api/guest-register?date=${DAY}&scope=all`);
    assert.equal(all.status, 200, JSON.stringify(all.json));
    assert.equal(all.json.total, 4, 'arrival + departure + in-house + tentative; cancelled/no-show excluded');
    assert.deepEqual(
      [all.json.counts.arrivals, all.json.counts.departures, all.json.counts.inHouse],
      [2, 1, 3],
      'arrivals: confirmed+tentative; departures: 1; in-house tonight: arrival+foreign+tentative'
    );
    assert.ok(String(all.json.hotelNameAr).length > 0, 'hotel name from settings/properties');

    const arrivals = await getJson(baseUrl, mgr, `/api/guest-register?date=${DAY}&scope=arrivals`);
    assert.equal(arrivals.json.total, 2);
    const departures = await getJson(baseUrl, mgr, `/api/guest-register?date=${DAY}&scope=departures`);
    assert.equal(departures.json.total, 1);
    assert.equal(departures.json.rows[0].guestName, 'نزيل مغادر اختبار');
    assert.equal(departures.json.rows[0].movement.departure, true);
    const inHouse = await getJson(baseUrl, mgr, `/api/guest-register?date=${DAY}&scope=in_house`);
    assert.equal(inHouse.json.total, 3);

    const arrivalRow = all.json.rows.find((r: any) => r.guestName === 'نزيل واصل اختبار');
    assert.ok(arrivalRow);
    assert.equal(arrivalRow.documentNumber, '29001011234567', 'manager sees full document number');
    assert.equal(arrivalRow.documentMasked, false);
    assert.equal(arrivalRow.companionsCount, 2, 'max(registered companions 1, party 3-1)');
    assert.deepEqual(arrivalRow.companionNames, ['مرافقة مسجلة اختبار']);
    assert.equal(arrivalRow.nights, 2);
    const tentativeRow = all.json.rows.find((r: any) => r.guestName === 'نزيل قيد الانتظار اختبار');
    assert.equal(tentativeRow.isTentative, true);
    assert.equal(tentativeRow.statusAr, 'قيد الانتظار');
    const foreignRow = all.json.rows.find((r: any) => r.nationality === 'ألماني');
    assert.equal(foreignRow.documentTypeAr, 'جواز سفر');

    // --- filters ---
    const byNat = await getJson(baseUrl, mgr, `/api/guest-register?date=${DAY}&nationality=${encodeURIComponent('ألماني')}`);
    assert.equal(byNat.json.total, 1);
    const byQ = await getJson(baseUrl, mgr, `/api/guest-register?date=${DAY}&q=${encodeURIComponent('مغادر')}`);
    assert.equal(byQ.json.total, 1);
    const byRoom = await getJson(baseUrl, mgr, `/api/guest-register?date=${DAY}&q=${encodeURIComponent(rooms[0].room_number)}`);
    assert.ok(byRoom.json.rows.some((r: any) => r.roomNumber === rooms[0].room_number));

    // --- empty day ---
    const empty = await getJson(baseUrl, mgr, '/api/guest-register?date=2031-01-15&scope=all');
    assert.equal(empty.status, 200);
    assert.equal(empty.json.total, 0);
    assert.deepEqual(empty.json.rows, []);
    assert.deepEqual(
      [empty.json.counts.arrivals, empty.json.counts.departures, empty.json.counts.inHouse],
      [0, 0, 0]
    );

    // --- invalid inputs: Arabic, specific ---
    const badDate = await getJson(baseUrl, mgr, '/api/guest-register?date=2030-02-31');
    assert.equal(badDate.status, 400);
    assert.match(badDate.json.message, /التقويم/);
    const badScope = await getJson(baseUrl, mgr, `/api/guest-register?date=${DAY}&scope=nope`);
    assert.equal(badScope.status, 400);

    // --- reception: allowed, full ID (official paper) ---
    const rec = await getJson(baseUrl, reception, `/api/guest-register?date=${DAY}`);
    assert.equal(rec.status, 200);
    assert.equal(rec.json.rows.find((r: any) => r.guestName === 'نزيل واصل اختبار').documentNumber, '29001011234567');

    // --- buffet + accounting manager: refused everywhere, no leak ---
    for (const [label, token] of [['buffet', buffet], ['acc_manager', accountant]] as const) {
      for (const urlPath of [
        `/api/guest-register?date=${DAY}`,
        `/api/guest-register/export.csv?date=${DAY}`,
        `/api/guest-register/export.xlsx?date=${DAY}`,
      ]) {
        const denied = await getJson(baseUrl, token, urlPath);
        assert.equal(denied.status, 403, `${label} ${urlPath}`);
        assert.ok(!denied.text.includes('29001011234567'), `${label} must never receive a document number`);
        assert.ok(!denied.text.includes('نزيل واصل'), `${label} must never receive guest names`);
      }
    }
    // Unauthenticated too.
    const anon = await fetch(`${baseUrl}/api/guest-register?date=${DAY}`);
    assert.equal(anon.status, 401);

    // --- service-level masking defence in depth ---
    const masked = await getGuestRegister(db, pid, ['guests.view'], { date: DAY, scope: 'all' });
    const maskedRow = masked.rows.find((r) => r.guestName === 'نزيل واصل اختبار');
    assert.ok(maskedRow);
    assert.equal(maskedRow.documentMasked, true);
    assert.ok(maskedRow.documentNumber.endsWith('4567'));
    assert.ok(!maskedRow.documentNumber.includes('2900101123'), 'only last 4 visible when masked');

    // --- CSV export: BOM, Arabic header, full ID for reception ---
    const csvRes = await fetch(`${baseUrl}/api/guest-register/export.csv?date=${DAY}&scope=all`, {
      headers: { Authorization: `Bearer ${reception}` },
    });
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers.get('content-type') || '', /text\/csv/);
    const csvBytes = Buffer.from(await csvRes.arrayBuffer());
    assert.deepEqual([...csvBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM bytes for Excel');
    const csv = csvBytes.toString('utf-8');
    assert.ok(csv.includes('اسم النزيل'));
    assert.ok(csv.includes('29001011234567'));
    assert.ok(!csv.includes('نزيل ملغي'), 'cancelled never exported');
    assert.equal(csv.trim().split('\r\n').length, 6, 'title + header + 4 rows');

    // --- Excel export: real xlsx, ID kept as text ---
    const xlsxRes = await fetch(`${baseUrl}/api/guest-register/export.xlsx?date=${DAY}&scope=all`, {
      headers: { Authorization: `Bearer ${mgr}` },
    });
    assert.equal(xlsxRes.status, 200);
    const buf = Buffer.from(await xlsxRes.arrayBuffer());
    assert.equal(buf.subarray(0, 2).toString(), 'PK', 'xlsx zip magic');
    const wb = XLSX.read(buf, { type: 'buffer' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet);
    assert.equal(rows.length, 4);
    const xArrival = rows.find((r) => r['اسم النزيل'] === 'نزيل واصل اختبار');
    assert.ok(xArrival);
    assert.equal(String(xArrival['رقم المستند']), '29001011234567');

    // --- exports are audit-logged without document numbers ---
    const audits = await db.prepare(
      "SELECT after_json, message_ar FROM audit_logs WHERE action = 'GUEST_REGISTER_EXPORT' ORDER BY id"
    ).all() as Array<{ after_json: string; message_ar: string }>;
    assert.equal(audits.length, 2, 'CSV + Excel exports audited');
    for (const a of audits) {
      assert.ok(!String(a.after_json).includes('29001011234567'));
      assert.ok(!String(a.message_ar).includes('29001011234567'));
    }

    // CSV builder unit: formula guest name neutralised.
    const formulaCsv = buildRegisterCsv({
      ...masked,
      rows: [{ ...maskedRow, guestName: '=HYPERLINK("x")' }],
    });
    assert.ok(formulaCsv.includes("'=HYPERLINK"));
  } finally {
    await close();
  }
});

test('extreme: 200 guests — pagination, print-all, CSV line count, speed', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const mgr = await login(baseUrl, 'manager');
    const userRow = await db.prepare("SELECT id, property_id FROM users WHERE username = 'manager'").get() as { id: number; property_id: number };
    const pid = userRow.property_id;
    const room = await db.prepare('SELECT id, room_type_id FROM rooms ORDER BY id LIMIT 1').get() as { id: number; room_type_id: number };

    for (let i = 1; i <= 200; i += 1) {
      const g = await db.prepare(
        `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, created_by)
         VALUES (?, ?, ?, ?, 'NATIONAL_ID', ?, 'مصري', ?)`
      ).run(pid, `GST-BIG-${i}`, `نزيل جماعي اختبار ${i}`, `نزيل جماعي اختبار ${i}`, `2900101${String(1000000 + i)}`, userRow.id);
      const guestId = Number(g.lastInsertRowid);
      const b = await db.prepare(
        `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, created_by)
         VALUES (?, ?, ?, 'CHECKED_IN', 'EGP', ?)`
      ).run(pid, `BK-BIG-${i}`, guestId, userRow.id);
      await db.prepare(
        `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, adults, children, nightly_rate, total_room_amount, status)
         VALUES (?, ?, ?, ?, ?, '2030-06-01', '2030-06-03', 1, 0, 1000, 2000, 'CHECKED_IN')`
      ).run(pid, Number(b.lastInsertRowid), `BK-BIG-${i}-1`, room.id, room.room_type_id);
    }

    const started = Date.now();
    const page1 = await getJson(baseUrl, mgr, '/api/guest-register?date=2030-06-02&scope=in_house&page=1&pageSize=25');
    const elapsed = Date.now() - started;
    assert.equal(page1.status, 200);
    assert.equal(page1.json.total, 200);
    assert.equal(page1.json.totalPages, 8);
    assert.equal(page1.json.rows.length, 25);
    assert.ok(elapsed < 5000, `register page took ${elapsed}ms`);

    const lastPage = await getJson(baseUrl, mgr, '/api/guest-register?date=2030-06-02&scope=in_house&page=8&pageSize=25');
    assert.equal(lastPage.json.rows.length, 25);
    const beyond = await getJson(baseUrl, mgr, '/api/guest-register?date=2030-06-02&scope=in_house&page=99&pageSize=25');
    assert.equal(beyond.json.page, 8, 'page clamps to last page, never an empty dead end');

    // Print payload: every row, one request.
    const printAll = await getJson(baseUrl, mgr, '/api/guest-register?date=2030-06-02&scope=in_house&all=1');
    assert.equal(printAll.json.rows.length, 200);
    assert.equal(printAll.json.counts.persons, 200);

    const csvRes = await fetch(`${baseUrl}/api/guest-register/export.csv?date=2030-06-02&scope=in_house`, {
      headers: { Authorization: `Bearer ${mgr}` },
    });
    const csv = await csvRes.text();
    assert.equal(csv.trim().split('\r\n').length, 202, 'title + header + 200 rows');
  } finally {
    await close();
  }
});
