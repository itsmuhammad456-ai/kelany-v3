import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import {
  parseArabicDate,
  parseArabicRange,
  extractGroupSize,
  extractNights
} from '../server/services/availabilityAssistantService.ts';

/**
 * AI Availability acceptance tests (read-only).
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 *
 * Numbers are always checked against the DIRECT endpoint that owns
 * them (GET /api/reservations/availability — the wizard/calendar
 * source) or against the seed's own rate map — never against a
 * hard-coded figure, except the fresh-seed room inventory the seed
 * itself documents (15 rooms, 302 in MAINTENANCE).
 *
 * Dates are in June/July 2027 — far from the seed's sample stays
 * (around "today"), so the free inventory is fully known.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-avail-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  const { setupWebSocket } = await import('../server/ws.ts');
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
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
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, text, json: json as Record<string, any> | null };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username} should succeed: ${res.text}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json!.token);
}

async function ask(api: ReturnType<typeof makeApi>, token: string, question: string) {
  const res = await api('/api/assistant/ask', { method: 'POST', token, body: { question } });
  assert.equal(res.status, 200, `ask should succeed: ${res.text}`);
  return res.json!;
}

async function endpointAvailability(api: ReturnType<typeof makeApi>, token: string, checkIn: string, checkOut: string) {
  const res = await api(
    `/api/reservations/availability?checkInDate=${checkIn}&checkOutDate=${checkOut}`,
    { token }
  );
  assert.equal(res.status, 200, `availability endpoint should succeed: ${res.text}`);
  return res.json!;
}

/** Insert a CONFIRMED booking+stay directly (deterministic seeding). */
let seedN = 0;
function seedStay(opts: {
  roomNumber: string;
  checkIn: string;
  checkOut: string;
  halfDayBefore?: number;
  halfDayAfter?: number;
  status?: string;
}): void {
  seedN += 1;
  const db = getDb();
  const room = db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id = 1 AND room_number = ?').get(opts.roomNumber) as {
    id: number;
    room_type_id: number;
  };
  assert.ok(room, `seed room ${opts.roomNumber} must exist`);
  const guest = db.prepare('SELECT id FROM guests WHERE property_id = 1 ORDER BY id LIMIT 1').get() as { id: number };
  const bk = Number(
    db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, created_by)
       VALUES (1, ?, ?, 'CONFIRMED', 'EGP', 1)`
    ).run(`BK-AV-${seedN}`, guest.id).lastInsertRowid
  );
  db.prepare(
    `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date,
                        adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount,
                        status, half_day_before, half_day_after)
     VALUES (1, ?, ?, ?, ?, ?, ?, 2, 1000, 1000, 0, 0, 1000, ?, ?, ?)`
  ).run(bk, `ST-AV-${seedN}`, room.id, room.room_type_id, opts.checkIn, opts.checkOut, opts.status ?? 'CONFIRMED', opts.halfDayBefore ?? 0, opts.halfDayAfter ?? 0);
}

/** Free-room capacity (max_adults + max_children) from the endpoint payload. */
function freeCapacity(endpointJson: Record<string, any>): number {
  return (endpointJson.rooms as Array<Record<string, any>>).reduce(
    (sum, r) => sum + Number(r.max_adults ?? 0) + Number(r.max_children ?? 0),
    0
  );
}

function freeRoomIds(endpointJson: Record<string, any>): Set<number> {
  return new Set((endpointJson.rooms as Array<Record<string, any>>).map((r) => Number(r.id)));
}

/* ------------------------- Arabic parsing (unit) ------------------------- */

test('parseArabicDate: relative days', () => {
  const today = '2026-12-08';
  assert.equal(parseArabicDate('هل متاح النهاردة؟', today)?.iso, '2026-12-08');
  assert.equal(parseArabicDate('متاح بكرة؟', today)?.iso, '2026-12-09');
  assert.equal(parseArabicDate('متاح بعد بكرة؟', today)?.iso, '2026-12-10');
});

test('parseArabicDate: bare «يوم 20» rolls to next month when passed', () => {
  // Day 20 already passed on 2026-12-08? No — 20 > 8, so this month.
  assert.equal(parseArabicDate('يوم 20 متاح؟', '2026-12-08')?.iso, '2026-12-20');
  // On 2026-12-25, day 20 already passed → next month, flagged.
  const rolled = parseArabicDate('يوم 20 متاح؟', '2026-12-25');
  assert.equal(rolled?.iso, '2027-01-20');
  assert.equal(rolled?.note, 'next-month');
});

test('parseArabicDate: month names, d/m and weekdays', () => {
  assert.equal(parseArabicDate('20 يونيو 2027', '2026-12-08')?.iso, '2027-06-20');
  assert.equal(parseArabicDate('20/12/2027', '2026-12-08')?.iso, '2027-12-20');
  assert.equal(parseArabicDate('20 ديسمبر', '2026-12-08')?.iso, '2026-12-20');
  // Explicit past year is past — never rolled to next year.
  assert.equal(parseArabicDate('1 يناير 2020', '2026-12-08')?.note, 'past');
  assert.equal(parseArabicDate('20 ديسمبر 2020', '2026-12-08')?.note, 'past');
  // 2026-12-08 is a Tuesday; next Friday is 2026-12-11.
  assert.equal(parseArabicDate('الجمعة الجاية', '2026-12-08')?.iso, '2026-12-11');
  assert.equal(parseArabicDate('هل فيه غرف؟', '2026-12-08'), null);
});

test('parseArabicRange + group size + nights', () => {
  assert.deepEqual(parseArabicRange('من يوم 20 ليوم 22 ديسمبر 2027', '2026-12-08'), ['2027-12-20', '2027-12-22']);
  assert.deepEqual(parseArabicRange('من 20 لـ 22 يونيو 2027', '2026-12-08'), ['2027-06-20', '2027-06-22']);
  assert.equal(extractGroupSize('معاي جروب 50 فرد يوم 20'), 50);
  assert.equal(extractGroupSize('جروب ٥٠ فرد'), 50);
  assert.equal(extractGroupSize('عندي مجموعة 12 شخص'), 12);
  assert.equal(extractGroupSize('هل متاح يوم 20؟'), null);
  assert.equal(extractNights('جروب 50 فرد ليلتين يوم 20'), 2);
  assert.equal(extractNights('3 ليالي من يوم 20'), 3);
  assert.equal(extractNights('هل متاح يوم 20؟'), 1);
});

/* ------------------------- live scenarios ------------------------- */

test('(a) group of 50 on a free date fits, with a valid distribution', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const inDate = '2027-06-20';
    const outDate = '2027-06-21';
    const res = await ask(api, rec, 'جروب 50 فرد يوم 20 يونيو 2027 متاح؟');
    assert.equal(res.intent, 'group_availability');
    assert.equal(res.refused, false);
    assert.match(String(res.answer), /يناسب/);
    const rich = res.rich;
    assert.ok(rich, 'group answer must carry a rich payload');
    assert.equal(rich.guests, 50);
    assert.equal(rich.checkIn, inDate);
    assert.equal(rich.checkOut, outDate);
    // Distribution invariants.
    const dist = rich.distribution as Array<Record<string, any>>;
    const placedSum = dist.reduce((s, u) => s + Number(u.guests), 0);
    assert.equal(placedSum, 50, 'distributed people must equal the group size');
    assert.equal(rich.unplaced, 0);
    for (const u of dist) {
      assert.ok(Number(u.guests) <= Number(u.capacity), `${u.label} must not exceed capacity`);
      assert.ok(Number(u.guests) > 0);
    }
    const priceSum = dist.reduce((s, u) => s + Number(u.total), 0);
    assert.equal(rich.totalPrice, priceSum, 'total price must equal the sum of the suggested rooms');
    // No booked/blocked room suggested: compare with the wizard endpoint.
    const ep = await endpointAvailability(api, rec, inDate, outDate);
    const freeIds = freeRoomIds(ep);
    for (const u of dist) {
      for (const rid of u.roomIds as number[]) {
        assert.ok(freeIds.has(rid), `suggested room ${rid} must be free per the endpoint`);
      }
    }
    // Suite rule inside the proposal: a suite whole + its own children
    // must never both appear.
    const suiteUnits = dist.filter((u) => u.kind === 'suite');
    const roomUnits = dist.filter((u) => u.kind === 'room');
    for (const s of suiteUnits) {
      for (const rid of s.roomIds as number[]) {
        assert.ok(!roomUnits.some((r) => Number(r.roomId) === rid), 'suite whole and its child must not both be suggested');
      }
    }
    // Price cross-check against the seed rate map (independent of the
    // assistant's own pricing calls): nightly = override ?? base_rate,
    // suite whole = whole_rate, 1 night, no tax.
    const db = getDb();
    let expected = 0;
    for (const u of dist) {
      if (u.kind === 'suite') {
        const row = db.prepare('SELECT whole_rate FROM suites WHERE id = ?').get(Number(u.suiteId)) as { whole_rate: number };
        expected += Number(row.whole_rate);
      } else {
        const row = db.prepare(
          'SELECT r.base_rate_override, rt.base_rate FROM rooms r JOIN room_types rt ON rt.id = r.room_type_id WHERE r.id = ?'
        ).get(Number(u.roomId)) as { base_rate_override: number | null; base_rate: number };
        expected += Number(row.base_rate_override ?? row.base_rate);
      }
    }
    assert.equal(rich.totalPrice, expected, 'total must match the seed rate map');
    // The message draft exists and names the group + dates.
    assert.match(String(rich.draftText), /50 فرد/);
    assert.match(String(rich.draftText), /20 يونيو 2027/);
  } finally {
    await close();
  }
});

test('group of 10 on a free date takes the Family Suite as one unit', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const res = await ask(api, rec, 'جروب 10 أفراد يوم 20 يونيو 2027 متاح؟');
    assert.equal(res.intent, 'group_availability');
    const dist = res.rich.distribution as Array<Record<string, any>>;
    assert.equal(dist.length, 1, '10 people should fit in one unit');
    assert.equal(dist[0].kind, 'suite', 'the cheapest 10-person unit is the Family Suite whole');
    assert.equal(dist[0].guests, 10);
    assert.equal(dist[0].capacity, 10);
    assert.equal(res.rich.totalPrice, 3000, 'whole suite is 3,000/night');
  } finally {
    await close();
  }
});

test('(b) fully-booked date: group does not fit, alternatives fit', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const inDate = '2027-06-25';
    const outDate = '2027-06-26';
    const db = getDb();
    const rooms = db.prepare("SELECT room_number FROM rooms WHERE property_id = 1 AND is_active = 1").all() as Array<{ room_number: string }>;
    assert.equal(rooms.length, 15);
    for (const r of rooms) seedStay({ roomNumber: r.room_number, checkIn: inDate, checkOut: outDate });
    const res = await ask(api, rec, 'جروب 50 فرد يوم 25 يونيو 2027 متاح؟');
    assert.equal(res.intent, 'group_availability');
    assert.match(String(res.answer), /لا يناسب/);
    assert.equal(res.rich.unplaced, 50);
    assert.equal((res.rich.distribution as Array<unknown>).length, 0);
    const alts = res.rich.alternatives as Array<Record<string, any>>;
    assert.ok(alts.length > 0, 'alternatives must be suggested');
    // Every alternative must really fit the group (verified against the
    // wizard endpoint's own free capacity).
    for (const a of alts) {
      const ep = await endpointAvailability(api, rec, String(a.checkIn), String(a.checkOut));
      assert.ok(freeCapacity(ep) >= 50, `${a.checkIn} must fit 50 per the endpoint`);
      assert.match(String(a.question), /جروب 50 فرد/);
    }
  } finally {
    await close();
  }
});

test('(c) suite rules: booking one room blocks the suite whole', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    // 401 booked on 2027-06-27 → the Family Suite cannot be sold whole.
    seedStay({ roomNumber: '401', checkIn: '2027-06-27', checkOut: '2027-06-28' });
    const res = await ask(api, rec, 'جروب 10 أفراد يوم 27 يونيو 2027 متاح؟');
    const dist = res.rich.distribution as Array<Record<string, any>>;
    assert.ok(!dist.some((u) => u.kind === 'suite'), 'suite whole must not be suggested when a child is booked');
    // All three children booked on 2027-06-29 → neither the suite whole
    // nor any of its rooms may be suggested.
    seedStay({ roomNumber: '401', checkIn: '2027-06-29', checkOut: '2027-06-30' });
    seedStay({ roomNumber: '402', checkIn: '2027-06-29', checkOut: '2027-06-30' });
    seedStay({ roomNumber: '403', checkIn: '2027-06-29', checkOut: '2027-06-30' });
    const res2 = await ask(api, rec, 'جروب 10 أفراد يوم 29 يونيو 2027 متاح؟');
    const dist2 = res2.rich.distribution as Array<Record<string, any>>;
    const db = getDb();
    const suiteRoomIds = (db.prepare('SELECT room_id FROM suite_rooms WHERE property_id = 1').all() as Array<{ room_id: number }>).map(
      (r) => r.room_id
    );
    assert.ok(!dist2.some((u) => u.kind === 'suite'), 'suite whole must not be suggested when all children are booked');
    for (const u of dist2) {
      for (const rid of u.roomIds as number[]) {
        assert.ok(!suiteRoomIds.includes(rid), 'no suite child may be suggested when booked');
      }
    }
    // On a free date the suite whole IS offered.
    const res3 = await ask(api, rec, 'جروب 10 أفراد يوم 20 يونيو 2027 متاح؟');
    assert.ok((res3.rich.distribution as Array<Record<string, any>>).some((u) => u.kind === 'suite'));
  } finally {
    await close();
  }
});

test('(d) half-day respected: checkout day stays blocked, free otherwise', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    // Room 101, 2027-06-20 → 22 with half-day AFTER: it still occupies
    // the checkout day (22nd), so it is NOT free for 22 → 23.
    seedStay({ roomNumber: '101', checkIn: '2027-06-20', checkOut: '2027-06-22', halfDayAfter: 1 });
    const ep = await endpointAvailability(api, rec, '2027-06-22', '2027-06-23');
    assert.ok(!(ep.rooms as Array<Record<string, any>>).some((r) => r.room_number === '101'), '101 must be blocked on its half-day checkout day');
    const res = await ask(api, rec, 'غرفة 101 فاضية يوم 22 يونيو 2027؟');
    assert.equal(res.intent, 'availability');
    assert.match(String(res.answer), /غير متاحة/);
    // Without half-day, the checkout day IS free (back-to-back stays).
    seedStay({ roomNumber: '101', checkIn: '2027-07-20', checkOut: '2027-07-22' });
    const res2 = await ask(api, rec, 'غرفة 101 فاضية يوم 22 يوليو 2027؟');
    assert.match(String(res2.answer), /متاحة/);
  } finally {
    await close();
  }
});

test('(e) plain day availability matches the wizard endpoint exactly', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const res = await ask(api, rec, 'هل متاح يوم 20 يونيو 2027؟');
    assert.equal(res.intent, 'availability');
    assert.match(String(res.answer), /متاح/);
    const ep = await endpointAvailability(api, rec, '2027-06-20', '2027-06-21');
    assert.equal(res.rich.freeCount, (ep.rooms as Array<unknown>).length, 'free count must match the endpoint');
    // 302 is MAINTENANCE in the seed, so 14 of 15 rooms are free.
    assert.equal(res.rich.freeCount, 14);
    assert.equal(res.rich.totalRooms, 15);
    // By-type breakdown matches the endpoint's own rows.
    const byType = new Map<string, number>();
    for (const r of ep.rooms as Array<Record<string, any>>) {
      byType.set(String(r.room_type_name_ar), (byType.get(String(r.room_type_name_ar)) ?? 0) + 1);
    }
    for (const t of res.rich.freeByType as Array<Record<string, any>>) {
      assert.equal(Number(t.count), byType.get(String(t.typeName)), `type ${t.typeName} count must match`);
    }
  } finally {
    await close();
  }
});

test('single room availability: free then booked', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const free = await ask(api, rec, 'غرفة 101 فاضية يوم 20 يونيو 2027؟');
    assert.equal(free.intent, 'availability');
    assert.match(String(free.answer), /متاحة/);
    seedStay({ roomNumber: '101', checkIn: '2027-06-20', checkOut: '2027-06-21' });
    const booked = await ask(api, rec, 'غرفة 101 فاضية يوم 20 يونيو 2027؟');
    assert.match(String(booked.answer), /غير متاحة/);
    assert.ok((booked.rich.alternatives as Array<unknown>).length > 0, 'alternatives offered for a booked room');
    const missing = await ask(api, rec, 'غرفة 999 فاضية يوم 20 يونيو 2027؟');
    assert.match(String(missing.answer), /لم أجد غرفة برقم 999/);
  } finally {
    await close();
  }
});

test('clarifications: no date / no group size / past date', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const noDate = await ask(api, rec, 'هل متاح؟');
    assert.equal(noDate.intent, 'availability');
    assert.match(String(noDate.answer), /في أي تاريخ؟/);
    const noSize = await ask(api, rec, 'جروب يوم 20 يونيو 2027 متاح؟');
    assert.equal(noSize.intent, 'group_availability');
    assert.match(String(noSize.answer), /كام فرد؟/);
    const past = await ask(api, rec, 'هل متاح يوم 1 يناير 2020؟');
    assert.match(String(past.answer), /مضى بالفعل/);
  } finally {
    await close();
  }
});

test('booking imperatives still refused; availability needs reservations.view', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const acc = await loginAs(api, 'accountant');
    const order = await ask(api, rec, 'احجز جروب 50 فرد يوم 20 يونيو 2027');
    assert.equal(order.intent, 'money_action');
    assert.equal(order.refused, true);
    const denied = await ask(api, acc, 'هل متاح يوم 20 يونيو 2027؟');
    assert.equal(denied.refused, true, 'accountant lacks reservations.view');
  } finally {
    await close();
  }
});

test('relative dates and multi-night ranges resolve', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const today = new Date();
    const tomorrow = new Date(today.getTime() + 86400000).toISOString().slice(0, 10);
    const res = await ask(api, rec, 'هل متاح بكرة؟');
    assert.equal(res.intent, 'availability');
    assert.equal(res.rich.checkIn, tomorrow);
    assert.equal(res.rich.nights, 1);
    const range = await ask(api, rec, 'جروب 6 أفراد من 20 لـ 22 يونيو 2027 متاح؟');
    assert.equal(range.intent, 'group_availability');
    assert.equal(range.rich.checkIn, '2027-06-20');
    assert.equal(range.rich.checkOut, '2027-06-22');
    assert.equal(range.rich.nights, 2);
    assert.match(String(range.answer), /يناسب/);
    // Price for 2 nights is double the 1-night distribution price.
    const one = await ask(api, rec, 'جروب 6 أفراد يوم 20 يونيو 2027 متاح؟');
    assert.equal(range.rich.totalPrice, (one.rich.totalPrice as number) * 2);
  } finally {
    await close();
  }
});
