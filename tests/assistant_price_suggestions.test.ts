import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

/**
 * AI Assistant — Price suggestions, suggestion ONLY (Wave 1, item 10,
 * LAST wave-1 item). The assistant NEVER changes a price.
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 *
 * Each answer is checked against the DIRECT source that owns the number:
 * - Base rate: `rooms.base_rate_override ?? room_types.base_rate`.
 * - Occupancy: `getDayAvailability` — asserted only by bracket
 *   (tonight the seed can occupy at most 5 of 15 rooms = 33% < 40%,
 *   so the low rule must apply); the exact occupancy is not re-derived.
 * - Realized median: planted CHECKED_OUT stays, median recomputed in
 *   the test from the planted rows.
 * - Channel rate: planted `channel_room_rates` rows; net = rate ×
 *   (1 − commission from the `channels` row).
 * - Odd prices: the alerts definition (deviation > 25%, high ≥ 40%,
 *   rate-plan-adjusted base, suite stays excluded) + pending
 *   RATE_OVERRIDE payloads + room overrides excluding suite rooms.
 *
 * Seed facts documented here:
 * - Types: STD غرفة قياسية 1800, DLX غرفة ديلوكس 2600, SUITE جناح ملكي 4800.
 * - Rooms 101–304 + suite rooms 401/402/403 (overrides 1000/1200/1500,
 *   whole suite 3000). Total rooms = 15.
 * - Seed bookings are DIRECT only (BK-2026-0001 room 101 STD CHECKED_IN
 *   1800/night; BK-2026-0002 room 202 DLX CONFIRMED 2600/night;
 *   BK-2026-0003 room 201 DLX CHECKED_IN 2600/night). All seed stays
 *   are AT base rate and there are NO checked-out stays — every
 *   realized-median / channel-rate / odd-price scenario is planted.
 * - Seed channels: BOOKING_COM 15% MONTHLY, AIRBNB 3% PER_RESERVATION.
 * - Seed employees' salaries (9500/7800/8500/7500) must NEVER appear
 *   in any answer.
 * - Seed users: manager = طارق منصور (HOTEL_MANAGER), reception =
 *   عمر خالد (RECEPTIONIST, rooms.view, no approvals.view),
 *   accountant (accounting.view + approvals.view, NO rooms.view),
 *   housekeeping (rooms.view, no approvals.view).
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-assistant-price-${Date.now()}-${bootN}.db`);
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
    let json: Record<string, any> = {};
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
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

async function loginAll(api: ReturnType<typeof makeApi>) {
  return {
    mgr: await loginAs(api, 'manager'),
    rec: await loginAs(api, 'reception'),
    acc: await loginAs(api, 'accountant'),
    hk: await loginAs(api, 'housekeeping')
  };
}

function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Next Friday + Saturday ISO dates from today (JS getDay: Fri=5, Sat=6). */
function nextWeekend(): Array<{ date: string; weekdayAr: string }> {
  const out: Array<{ date: string; weekdayAr: string }> = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(todayISO(), i);
    const wd = new Date(`${d}T12:00:00`).getDay();
    if (wd === 5) out.push({ date: d, weekdayAr: 'الجمعة' });
    if (wd === 6) out.push({ date: d, weekdayAr: 'السبت' });
  }
  return out;
}

function nextJan1(): string {
  const y = Number(todayISO().slice(0, 4));
  const jan1 = `${y}-01-01`;
  return jan1 < todayISO() ? `${y + 1}-01-01` : jan1;
}

type AskResult = {
  ok: boolean;
  intent: string;
  answer: string;
  sources: string[];
  refused: boolean;
  at: string;
  rich: any;
};

async function ask(api: ReturnType<typeof makeApi>, token: string, question: string): Promise<AskResult> {
  const res = await api('/api/assistant/ask', { method: 'POST', token, body: { question } });
  assert.equal(res.status, 200, `Ask failed for "${question}": ${JSON.stringify(res.json)}`);
  return res.json as AskResult;
}

function userId(db: ReturnType<typeof getDb>, username: string): number {
  const row = db.prepare(`SELECT id FROM users WHERE username = ?`).get(username) as { id: number };
  assert.ok(row, `User ${username} must exist`);
  return Number(row.id);
}

function channelId(db: ReturnType<typeof getDb>, code: string): number {
  const row = db.prepare(`SELECT id FROM channels WHERE property_id = 1 AND code = ?`).get(code) as { id: number };
  assert.ok(row, `Channel ${code} must exist`);
  return Number(row.id);
}

function roomId(db: ReturnType<typeof getDb>, num: string): number {
  const row = db.prepare(`SELECT id FROM rooms WHERE property_id = 1 AND room_number = ?`).get(num) as { id: number };
  assert.ok(row, `Room ${num} must exist`);
  return Number(row.id);
}

function roomTypeId(db: ReturnType<typeof getDb>, num: string): number {
  const row = db.prepare(`SELECT room_type_id FROM rooms WHERE property_id = 1 AND room_number = ?`).get(num) as { room_type_id: number };
  assert.ok(row, `Room ${num} must exist`);
  return Number(row.room_type_id);
}

function roomTypeBase(db: ReturnType<typeof getDb>, num: string): number {
  const row = db
    .prepare(`SELECT rt.base_rate AS b FROM rooms r JOIN room_types rt ON rt.id = r.room_type_id WHERE r.property_id = 1 AND r.room_number = ?`)
    .get(num) as { b: number };
  return Number(row.b);
}

function firstRatePlanId(db: ReturnType<typeof getDb>): number {
  const row = db.prepare(`SELECT id FROM rate_plans WHERE property_id = 1 ORDER BY id ASC LIMIT 1`).get() as { id: number };
  return Number(row.id);
}

function sourceId(db: ReturnType<typeof getDb>, code: string): number {
  const row = db.prepare(`SELECT id FROM booking_sources WHERE property_id = 1 AND code = ?`).get(code) as { id: number };
  assert.ok(row, `Booking source ${code} must exist`);
  return Number(row.id);
}

let guestN = 0;

function plantGuest(db: ReturnType<typeof getDb>, createdBy: number): number {
  guestN += 1;
  const r = db
    .prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, date_of_birth, phone, email, vip_level, created_by)
       VALUES (1, ?, ?, ?, 'NATIONAL_ID', ?, 'Egyptian', '1990-01-01', '', '', 'STANDARD', ?)`
    )
    .run(`GST-PR-${guestN}`, `ضيف سعر ${guestN}`, `ضيف سعر ${guestN}`, `290010101010${String(10 + guestN)}`, createdBy);
  return Number(r.lastInsertRowid);
}

/** Plant a booking + one stay with an explicit nightly rate. */
function plantStay(
  db: ReturnType<typeof getDb>,
  opts: {
    createdBy: number;
    bookingNumber: string;
    roomNumber: string;
    checkIn: string;
    checkOut: string;
    nightlyRate: number;
    status?: string;
    bookingStatus?: string;
  }
): { bookingId: number; stayId: number } {
  const guest = plantGuest(db, opts.createdBy);
  const bookingId = Number(
    db
      .prepare(
        `INSERT INTO bookings (property_id, booking_number, primary_guest_id, booking_source_id, rate_plan_id, status, currency, created_by)
         VALUES (1, ?, ?, ?, ?, ?, 'EGP', ?)`
      )
      .run(opts.bookingNumber, guest, sourceId(db, 'DIRECT'), firstRatePlanId(db), opts.bookingStatus || 'CONFIRMED', opts.createdBy)
      .lastInsertRowid
  );
  const nights = Math.max(
    1,
    Math.round((new Date(`${opts.checkOut}T12:00:00`).getTime() - new Date(`${opts.checkIn}T12:00:00`).getTime()) / 86400000)
  );
  const stayId = Number(
    db
      .prepare(
        `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan,
           check_in_date, check_out_date, adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount,
           total_room_amount, status)
         VALUES (1, ?, ?, ?, ?, ?, 'BB', ?, ?, 2, ?, ?, 0, 0, ?, ?)`
      )
      .run(
        bookingId,
        `ST-PR-${opts.bookingNumber}`,
        roomId(db, opts.roomNumber),
        roomTypeId(db, opts.roomNumber),
        firstRatePlanId(db),
        opts.checkIn,
        opts.checkOut,
        opts.nightlyRate,
        opts.nightlyRate * nights,
        opts.nightlyRate * nights,
        opts.status || 'CONFIRMED'
      ).lastInsertRowid
  );
  return { bookingId, stayId };
}

/** Plant a channel nightly rate row for a room type (valid window open). */
function plantChannelRate(
  db: ReturnType<typeof getDb>,
  opts: { channelCode: string; roomNumber: string; rate: number; currency?: string }
): void {
  db.prepare(
    `INSERT INTO channel_room_rates (property_id, channel_id, room_type_id, nightly_rate, currency, valid_from, valid_to, is_active)
     VALUES (1, ?, ?, ?, ?, NULL, NULL, 1)`
  ).run(channelId(db, opts.channelCode), roomTypeId(db, opts.roomNumber), opts.rate, opts.currency || 'EGP');
}

function assertNoSalaries(answer: string, label: string): void {
  for (const s of ['9,500', '7,800', '8,500', '7,500']) {
    assert.ok(!answer.includes(s), `${label}: salary ${s} leaked into answer: ${answer}`);
  }
}

function assertSuggestShape(r: AskResult, label: string): void {
  assert.equal(r.refused, false, `${label}: ${r.answer}`);
  assert.equal(r.rich.kind, 'price', label);
  assert.equal(r.rich.baseCurrency, 'EGP', label);
  assert.ok(Array.isArray(r.rich.suggestions), label);
}

test('suggest room 101 tonight — low occupancy, anchors base + realized (current stays), suggested = base', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'إيه السعر المناسب لغرفة 101 الليلة؟');
    assert.equal(r.intent, 'price_suggest', r.answer);
    assertSuggestShape(r, 'room 101');
    assert.equal(r.rich.roomNumber, '101');
    assert.equal(r.rich.date, todayISO());
    assert.equal(r.rich.suggestions.length, 1);
    const s = r.rich.suggestions[0];
    // STD base 1800; seed stay1 (CHECKED_IN, 1800/night) is the only
    // current STD stay → realized median 1800, label 'جارية'.
    assert.equal(s.typeCode, 'STD');
    assert.equal(s.baseRate, 1800);
    assert.equal(s.realizedMedian, 1800);
    assert.equal(s.realizedLabel, 'جارية');
    assert.equal(s.realizedCount, 1);
    assert.equal(s.channelRate, null);
    assert.ok(s.occupancyPct < 40, `occupancy ${s.occupancyPct} must be low tonight`);
    assert.equal(s.rule, 'low');
    assert.equal(s.suggested, 1800);
    assert.ok(r.answer.includes('1,800.00'), r.answer);
    assert.ok(r.answer.includes('اقتراح بس') || r.answer.includes('ما بغيرش'), r.answer);
    assertNoSalaries(r.answer, 'room 101');
  } finally {
    await close();
  }
});

test('suggest with no target — per-type table for tonight (STD 1800 / DLX 2600 / SUITE 4800)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { rec } = await loginAll(api);
    const r = await ask(api, rec, 'إيه السعر المناسب الليلة؟');
    assert.equal(r.intent, 'price_suggest', r.answer);
    assertSuggestShape(r, 'no target');
    assert.equal(r.rich.roomNumber, null);
    assert.equal(r.rich.suggestions.length, 3);
    const byCode = new Map<string, any>(r.rich.suggestions.map((x: any) => [x.typeCode, x] as [string, any]));
    assert.equal(byCode.get('STD').suggested, 1800);
    assert.equal(byCode.get('DLX').suggested, 2600);
    assert.equal(byCode.get('SUITE').suggested, 4800);
    // DLX realized median from seed stays 2+3 (both 2600, current).
    assert.equal(byCode.get('DLX').realizedMedian, 2600);
    assert.equal(byCode.get('DLX').realizedCount, 2);
    // SUITE has no stays at all → honest null.
    assert.equal(byCode.get('SUITE').realizedMedian, null);
    for (const x of r.rich.suggestions) assert.equal(x.rule, 'low');
    assertNoSalaries(r.answer, 'no target');
  } finally {
    await close();
  }
});

test('suggest suite for New Year — «رأس السنة» resolves to next Jan 1, suggested = base 4800', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'اقترح سعر للجناح في رأس السنة');
    assert.equal(r.intent, 'price_suggest', r.answer);
    assertSuggestShape(r, 'new year');
    assert.equal(r.rich.date, nextJan1());
    assert.equal(r.rich.suggestions.length, 1);
    assert.equal(r.rich.suggestions[0].typeCode, 'SUITE');
    assert.equal(r.rich.suggestions[0].suggested, 4800);
    assert.equal(r.rich.suggestions[0].realizedMedian, null);
    assertNoSalaries(r.answer, 'new year');
  } finally {
    await close();
  }
});

test('suggest DLX on 25 December — type alias «الدبل» + named date, realized median from planted checked-out stays', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    // Two checked-out DLX stays (nightly 2400 + 2800, checked out
    // 5 and 10 days ago) → median (2400+2800)/2 = 2600, label 'مكتملة'.
    plantStay(db, {
      createdBy: mgrId, bookingNumber: 'BK-2026-0101', roomNumber: '201',
      checkIn: addDays(todayISO(), -8), checkOut: addDays(todayISO(), -5),
      nightlyRate: 2400, status: 'CHECKED_OUT', bookingStatus: 'CHECKED_OUT'
    });
    plantStay(db, {
      createdBy: mgrId, bookingNumber: 'BK-2026-0102', roomNumber: '203',
      checkIn: addDays(todayISO(), -12), checkOut: addDays(todayISO(), -10),
      nightlyRate: 2800, status: 'CHECKED_OUT', bookingStatus: 'CHECKED_OUT'
    });
    const r = await ask(api, mgr, 'إيه السعر المناسب للدبل يوم 25 ديسمبر؟');
    assert.equal(r.intent, 'price_suggest', r.answer);
    assertSuggestShape(r, 'dlx dec 25');
    assert.equal(r.rich.date, `${todayISO().slice(0, 4)}-12-25`);
    assert.equal(r.rich.suggestions.length, 1);
    const s = r.rich.suggestions[0];
    assert.equal(s.typeCode, 'DLX');
    assert.equal(s.baseRate, 2600);
    assert.equal(s.realizedMedian, 2600);
    assert.equal(s.realizedLabel, 'مكتملة');
    assert.equal(s.realizedCount, 2);
    assert.equal(s.rule, 'low');
    assert.equal(s.suggested, 2600);
    assertNoSalaries(r.answer, 'dlx dec 25');
  } finally {
    await close();
  }
});

test('weekend — upcoming Fri/Sat per type, low rule on seed-only occupancy', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'نرفع الأسعار في عطلة نهاية الأسبوع؟');
    assert.equal(r.intent, 'price_weekend', r.answer);
    assertSuggestShape(r, 'weekend');
    const weekend = nextWeekend();
    assert.equal(weekend.length, 2);
    assert.deepEqual(
      r.rich.weekendDates.map((w: any) => w.date),
      weekend.map((w) => w.date)
    );
    assert.equal(r.rich.suggestions.length, 6);
    for (const s of r.rich.suggestions) {
      assert.equal(s.suggested, s.baseRate);
      assert.equal(s.rule, 'low');
      assert.ok(s.occupancyPct < 40, `weekend occupancy ${s.occupancyPct}`);
    }
    const std = r.rich.suggestions.filter((x: any) => x.typeCode === 'STD');
    assert.equal(std.length, 2);
    assert.ok(std.every((x: any) => x.suggested === 1800));
    assertNoSalaries(r.answer, 'weekend');
  } finally {
    await close();
  }
});

test('weekend high occupancy — 12 rooms booked Fri night + DLX channel 3000 → DLX suggested = max anchor 3000', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    const weekend = nextWeekend();
    const fri = weekend[0].date;
    const sat = weekend[1].date;
    // Book all 12 rooms 101–304 for Friday night at type base.
    const rooms = ['101', '102', '103', '104', '201', '202', '203', '204', '301', '302', '303', '304'];
    rooms.forEach((num, i) => {
      plantStay(db, {
        createdBy: mgrId, bookingNumber: `BK-2026-02${String(i).padStart(2, '0')}`, roomNumber: num,
        checkIn: fri, checkOut: sat, nightlyRate: roomTypeBase(db, num)
      });
    });
    // DLX realized median from checked-out stays: 2400 + 2800 → 2600.
    plantStay(db, {
      createdBy: mgrId, bookingNumber: 'BK-2026-0101', roomNumber: '201',
      checkIn: addDays(todayISO(), -8), checkOut: addDays(todayISO(), -5),
      nightlyRate: 2400, status: 'CHECKED_OUT', bookingStatus: 'CHECKED_OUT'
    });
    plantStay(db, {
      createdBy: mgrId, bookingNumber: 'BK-2026-0102', roomNumber: '203',
      checkIn: addDays(todayISO(), -12), checkOut: addDays(todayISO(), -10),
      nightlyRate: 2800, status: 'CHECKED_OUT', bookingStatus: 'CHECKED_OUT'
    });
    // Booking.com DLX 3000 for Friday.
    plantChannelRate(db, { channelCode: 'BOOKING_COM', roomNumber: '201', rate: 3000 });
    const r = await ask(api, mgr, 'أسعار الويك إند إيه؟');
    assert.equal(r.intent, 'price_weekend', r.answer);
    assertSuggestShape(r, 'weekend high');
    const friDlx = r.rich.suggestions.find((x: any) => x.date === fri && x.typeCode === 'DLX');
    assert.ok(friDlx, 'Friday DLX row must exist');
    assert.ok(friDlx.occupancyPct >= 75, `Friday occupancy ${friDlx.occupancyPct} must be high`);
    assert.equal(friDlx.rule, 'high');
    assert.equal(friDlx.baseRate, 2600);
    assert.equal(friDlx.realizedMedian, 2600);
    assert.equal(friDlx.channelRate, 3000);
    assert.equal(friDlx.suggested, 3000);
    // STD Friday: anchors [1800, 1800] → 1800 even under the high rule.
    const friStd = r.rich.suggestions.find((x: any) => x.date === fri && x.typeCode === 'STD');
    assert.equal(friStd.suggested, 1800);
    assert.equal(friStd.rule, 'high');
    assertNoSalaries(r.answer, 'weekend high');
  } finally {
    await close();
  }
});

test('channel compare — direct vs Booking.com vs Airbnb, net after commission, cheapest net wins', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    // DLX: Booking.com 3000 (net 2550 @15%), Airbnb 2700 (net 2619 @3%).
    plantChannelRate(db, { channelCode: 'BOOKING_COM', roomNumber: '201', rate: 3000 });
    plantChannelRate(db, { channelCode: 'AIRBNB', roomNumber: '201', rate: 2700 });
    // STD: Booking.com 2000 only (net 1700) — direct 1800 wins.
    plantChannelRate(db, { channelCode: 'BOOKING_COM', roomNumber: '101', rate: 2000 });
    const r = await ask(api, mgr, 'أسعارنا أرخص من بوكينج؟');
    assert.equal(r.intent, 'price_channel_compare', r.answer);
    assert.equal(r.refused, false);
    assert.equal(r.rich.kind, 'price');
    assert.equal(r.rich.compare.length, 3);
    const byCode = new Map<string, any>(r.rich.compare.map((x: any) => [x.typeCode, x] as [string, any]));
    const dlx = byCode.get('DLX');
    assert.equal(dlx.directBase, 2600);
    assert.equal(dlx.bookingRate, 3000);
    assert.equal(dlx.bookingNet, 2550);
    assert.equal(dlx.airbnbRate, 2700);
    assert.equal(dlx.airbnbNet, 2619);
    assert.equal(dlx.cheapestNet, 'airbnb');
    const std = byCode.get('STD');
    assert.equal(std.directBase, 1800);
    assert.equal(std.bookingRate, 2000);
    assert.equal(std.bookingNet, 1700);
    assert.equal(std.airbnbRate, null);
    assert.equal(std.cheapestNet, 'direct');
    const suite = byCode.get('SUITE');
    assert.equal(suite.directBase, 4800);
    assert.equal(suite.bookingRate, null);
    assert.equal(suite.airbnbRate, null);
    assert.equal(suite.cheapestNet, 'direct');
    assert.ok(r.answer.includes('2,619'), r.answer);
    assert.ok(r.answer.includes('2,550'), r.answer);
    assertNoSalaries(r.answer, 'compare');
  } finally {
    await close();
  }
});

test('anomalies — odd stay + odd override + pending RATE_OVERRIDE; suite rooms never flagged; reception scoping', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr, rec } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    const recId = userId(db, 'reception');
    // Odd stay (reception's own): room 103 STD, nightly 1000 vs base
    // 1800 → −44% → high.
    plantStay(db, {
      createdBy: recId, bookingNumber: 'BK-2026-0110', roomNumber: '103',
      checkIn: todayISO(), checkOut: addDays(todayISO(), 3), nightlyRate: 1000
    });
    // Odd stay (manager's): room 104 DLX, nightly 1900 vs base 2600
    // → −27% → medium. Reception must NOT see it.
    plantStay(db, {
      createdBy: mgrId, bookingNumber: 'BK-2026-0111', roomNumber: '104',
      checkIn: todayISO(), checkOut: addDays(todayISO(), 3), nightlyRate: 1900
    });
    // Odd room override (no guest data — visible to all): room 102
    // override 900 vs STD base 1800 → −50% → high.
    db.prepare(`UPDATE rooms SET base_rate_override = 900 WHERE property_id = 1 AND room_number = '102'`).run();
    // Pending RATE_OVERRIDE (reception's): requested 1200 vs base
    // 1800 → −33% → medium.
    const guestRow = db.prepare(`SELECT id FROM guests WHERE property_id = 1 LIMIT 1`).get() as { id: number };
    db.prepare(
      `INSERT INTO approval_requests (property_id, request_number, operation_type, entity_type, entity_id, booking_id, guest_id,
         amount, currency, reason, payload_json, status, requested_by, requested_at)
       VALUES (1, 'APR-2026-9001', 'RATE_OVERRIDE', 'BOOKING', 'BK-2026-0110', NULL, ?, 1200, 'EGP', 'تخفيض سعر',
         '{"requestedNightlyRate":1200,"baseNightlyRate":1800}', 'PENDING_APPROVAL', ?, datetime('now'))`
    ).run(Number(guestRow.id), recId);

    const asRec = await ask(api, rec, 'فيه غرف سعرها غلط؟');
    assert.equal(asRec.intent, 'price_anomalies', asRec.answer);
    assert.equal(asRec.refused, false);
    assert.equal(asRec.rich.anomalies.length, 3, JSON.stringify(asRec.rich.anomalies));
    const recKinds = asRec.rich.anomalies.map((a: any) => `${a.kind}:${a.roomNumber || a.requestNumber}`).sort();
    assert.ok(recKinds.includes('stay:103'), JSON.stringify(recKinds));
    assert.ok(recKinds.includes('override:102'), JSON.stringify(recKinds));
    assert.ok(recKinds.includes('pending:APR-2026-9001'), JSON.stringify(recKinds));
    assert.ok(!asRec.rich.anomalies.some((a: any) => a.roomNumber === '104'), 'reception must not see manager stay');
    // Suite component rooms (401/402/403) carry component prices and
    // must never be flagged as odd.
    assert.ok(!asRec.rich.anomalies.some((a: any) => ['401', '402', '403'].includes(a.roomNumber)));
    const stay103 = asRec.rich.anomalies.find((a: any) => a.kind === 'stay');
    assert.equal(stay103.deviationPct, 44);
    assert.equal(stay103.severity, 'high');

    const asMgr = await ask(api, mgr, 'فيه غرف سعرها غلط؟');
    assert.equal(asMgr.intent, 'price_anomalies', asMgr.answer);
    assert.equal(asMgr.rich.anomalies.length, 4, JSON.stringify(asMgr.rich.anomalies));
    assert.ok(asMgr.rich.anomalies.some((a: any) => a.kind === 'stay' && a.roomNumber === '104' && a.severity === 'medium'));
    assertNoSalaries(asRec.answer, 'anomalies rec');
    assertNoSalaries(asMgr.answer, 'anomalies mgr');
  } finally {
    await close();
  }
});

test('anomalies — clean system reports none (seed stays are all at base rate)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'فيه أسعار شاذة؟');
    assert.equal(r.intent, 'price_anomalies', r.answer);
    assert.equal(r.refused, false);
    assert.equal(r.rich.anomalies.length, 0);
    assert.ok(r.answer.includes('مفيش أسعار شاذة'), r.answer);
    assertNoSalaries(r.answer, 'anomalies clean');
  } finally {
    await close();
  }
});

test('price action is refused with the specific refusal — never the generic money-action one', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    for (const q of ['غيّر سعر غرفة 101 لـ 900', 'ارفع سعر الدبل', 'خفّض الأسعار', 'عدّل سعر الغرفة']) {
      const r = await ask(api, mgr, q);
      assert.equal(r.intent, 'price_action', `"${q}" → ${r.intent}: ${r.answer}`);
      assert.equal(r.refused, true);
      assert.ok(r.answer.includes('ما بغيرش أي سعر'), r.answer);
      assert.ok(r.answer.includes('صفحة الغرف'), r.answer);
    }
    // A weekend question ends with ؟ — it is a question, not an order.
    const weekend = await ask(api, mgr, 'نرفع الأسعار في عطلة نهاية الأسبوع؟');
    assert.equal(weekend.intent, 'price_weekend', weekend.answer);
    assert.equal(weekend.refused, false);
    assertNoSalaries(weekend.answer, 'price action');
  } finally {
    await close();
  }
});

test('permission gate — accountant (no rooms.view) refused; housekeeping (rooms.view) allowed', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { acc, hk } = await loginAll(api);
    const rAcc = await ask(api, acc, 'إيه السعر المناسب الليلة؟');
    assert.equal(rAcc.intent, 'price_suggest', rAcc.answer);
    assert.equal(rAcc.refused, true);
    const rHk = await ask(api, hk, 'إيه السعر المناسب الليلة؟');
    assert.equal(rHk.intent, 'price_suggest', rHk.answer);
    assert.equal(rHk.refused, false);
    assert.equal(rHk.rich.suggestions.length, 3);
  } finally {
    await close();
  }
});

test('routing guards — bare «فيه حاجة غلط؟» stays alerts; FX «سعر الدولار» is not a room-price question', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const alerts = await ask(api, mgr, 'فيه حاجة غلط؟');
    assert.equal(alerts.intent, 'alerts', alerts.answer);
    const fx = await ask(api, mgr, 'سعر الدولار كام؟');
    assert.ok(!String(fx.intent).startsWith('price_'), `FX must not route to price: ${fx.intent}`);
    // «بوكينج عليه كام؟» without a price word stays a channel question.
    const ch = await ask(api, mgr, 'بوكينج عليه كام الشهر ده؟');
    assert.equal(ch.intent, 'channel_monthly', ch.answer);
  } finally {
    await close();
  }
});
