import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

/**
 * AI Assistant — Forecasting & offers (Wave 2, item 3). Read-only +
 * suggestion ONLY: the assistant never applies an offer, never
 * changes a price, never posts / approves / moves money.
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 *
 * Each answer is checked against the DIRECT source that owns the number:
 * - Booked occupancy: `getDayAvailability` (same source as the
 *   availability page — MAINTENANCE room 302 is never free, so it
 *   counts as occupied; total rooms = 15).
 * - Historical average: same-weekday CHECKED_IN / CHECKED_OUT stays
 *   overlapping the night, past 8 weeks, only from the first recorded
 *   stay date onward (historyStart) and strictly before today.
 *   Recomputed in the test from the planted rows.
 * - Forecast = max(booked, historical average), labelled an estimate.
 * - Offer: 15% off the base rate of the type with the most free rooms
 *   on the emptiest night of the next 7 nights.
 *
 * Seed facts documented here (seed day = UTC today):
 * - Types: STD غرفة قياسية 1800 (101,102,103,401), DLX غرفة ديلوكس
 *   2600 (104,201,202,203,301,302,402,403), SUITE جناح ملكي 4800
 *   (204,303,304). Total rooms = 15; room 302 is MAINTENANCE.
 * - Seed stays: 101 STD CHECKED_IN (today-1 → today+3), 202 DLX
 *   CONFIRMED (today → today+3), 201 DLX CHECKED_IN (today-2 → today).
 *   historyStart = today-2 (stay3 check-in).
 * - Forecast window: tomorrow .. tomorrow+6 (7 nights); peak window:
 *   tomorrow .. tomorrow+13 (14 nights).
 * - Seed-only booked occupancy: tomorrow +1/+2 = 3/15 = 20% (101,
 *   202 + 302); tomorrow+3..+6 = 1/15 = 6.67% (302 only).
 * - Seed-only history: tomorrow+4 (Monday) samples today-2 = 1 room
 *   → 6.67% (1 sample); tomorrow+5 (Tuesday) samples today-1 = 2
 *   rooms → 13.33% (1 sample); all other nights have no sample
 *   (their past same-weekdays predate historyStart).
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
  const dbPath = path.resolve(`./data/kelany-assistant-forecast-${Date.now()}-${bootN}.db`);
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

function round2(n: number): number {
  return Math.round(n * 100) / 100;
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
    .run(`GST-FC-${guestN}`, `ضيف توقع ${guestN}`, `ضيف توقع ${guestN}`, `290020202020${String(10 + guestN)}`, createdBy);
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
        `ST-FC-${opts.bookingNumber}`,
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

function assertNoSalaries(answer: string, label: string): void {
  for (const s of ['9,500', '7,800', '8,500', '7,500']) {
    assert.ok(!answer.includes(s), `${label}: salary ${s} leaked into answer: ${answer}`);
  }
}

function assertForecastShape(r: AskResult, label: string): void {
  assert.equal(r.refused, false, `${label}: ${r.answer}`);
  assert.equal(r.rich.kind, 'forecast', label);
  assert.equal(r.rich.baseCurrency, 'EGP', label);
  assert.ok(Array.isArray(r.rich.nights), label);
}

const TOMORROW = () => addDays(todayISO(), 1);

test('forecast occupancy seed-only — 7 nights from tomorrow, booked from getDayAvailability, history only where samples exist', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'إيه الإشغال المتوقع الأسبوع الجاي؟');
    assert.equal(r.intent, 'forecast_occupancy', r.answer);
    assertForecastShape(r, 'occupancy seed');
    assert.equal(r.rich.section, 'occupancy');
    assert.equal(r.rich.nights.length, 7);
    assert.equal(r.rich.startDate, TOMORROW());
    assert.equal(r.rich.endDate, addDays(todayISO(), 7));
    const byDate = new Map<string, any>(r.rich.nights.map((x: any) => [x.date, x] as [string, any]));
    // Tomorrow +1/+2: seed stays 101 + 202 block, plus 302 maintenance → 3/15 = 20%.
    for (const off of [1, 2]) {
      const n = byDate.get(addDays(todayISO(), off));
      assert.equal(n.bookedRooms, 3, `+${off} bookedRooms`);
      assert.equal(n.bookedPct, 20, `+${off} bookedPct`);
      assert.equal(n.histAvgPct, null, `+${off} histAvgPct`);
      assert.equal(n.histSamples, 0, `+${off} histSamples`);
      assert.equal(n.forecastPct, 20, `+${off} forecastPct`);
      assert.equal(n.level, 'empty', `+${off} level`);
    }
    // Tomorrow +3: stays check out → only 302 → 1/15 = 6.67%.
    const n3 = byDate.get(addDays(todayISO(), 3));
    assert.equal(n3.bookedRooms, 1);
    assert.equal(n3.bookedPct, 6.67);
    assert.equal(n3.histAvgPct, null);
    assert.equal(n3.forecastPct, 6.67);
    assert.equal(n3.level, 'empty');
    // Tomorrow +4: past same-weekday nights predate historyStart
    // (today-2) → no samples; forecast stays booked 6.67%.
    const n4 = byDate.get(addDays(todayISO(), 4));
    assert.equal(n4.histAvgPct, null, `+4 histAvgPct`);
    assert.equal(n4.histSamples, 0, `+4 histSamples`);
    assert.equal(n4.forecastPct, 6.67, `+4 forecastPct`);
    // Tomorrow +5: its only in-range same-weekday sample is today-2
    // (historyStart): 1 stay room (201) → 6.67% (1 sample); forecast = max(6.67, 6.67).
    const n5 = byDate.get(addDays(todayISO(), 5));
    assert.equal(n5.histAvgPct, 6.67, `+5 histAvgPct`);
    assert.equal(n5.histSamples, 1, `+5 histSamples`);
    assert.equal(n5.forecastPct, 6.67, `+5 forecastPct`);
    // Tomorrow +6: sample today-1 has 2 stay rooms (201 + 101) → 13.33%
    // (1 sample); forecast = max(6.67, 13.33).
    const n6 = byDate.get(addDays(todayISO(), 6));
    assert.equal(n6.histAvgPct, 13.33, `+6 histAvgPct`);
    assert.equal(n6.histSamples, 1, `+6 histSamples`);
    assert.equal(n6.forecastPct, 13.33, `+6 forecastPct`);
    // Tomorrow +7: no sample (the recent same-weekday date is today
    // itself — excluded — and earlier ones predate historyStart).
    const n7 = byDate.get(addDays(todayISO(), 7));
    assert.equal(n7.histAvgPct, null, `+7 histAvgPct`);
    assert.equal(n7.histSamples, 0, `+7 histSamples`);
    assert.equal(n7.forecastPct, 6.67, `+7 forecastPct`);
    // Average of [20, 20, 6.67, 6.67, 6.67, 13.33, 6.67] = 80.01/7 = 11.43.
    assert.equal(r.rich.avgForecastPct, 11.43);
    assert.equal(r.rich.histAvailable, true);
    assert.ok(r.answer.includes('تقدير'), r.answer);
    assert.ok(r.answer.includes('20%'), r.answer);
    assertNoSalaries(r.answer, 'occupancy seed');
  } finally {
    await close();
  }
});

test('forecast occupancy with planted history — same-weekday average over 8 weeks, forecast = max(booked, history)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    const today = todayISO();
    // Past same-weekday nights as tomorrow+1 (whatever weekday it is):
    // 6 rooms on the most recent one, 3 rooms on the one before.
    // (Hardcoding -7d/-14d would only be right when today is a Wednesday.)
    const targetWd = new Date(`${addDays(today, 1)}T00:00:00Z`).getUTCDay();
    const back = ((new Date(`${today}T00:00:00Z`).getUTCDay() - targetWd + 7) % 7) || 7;
    const wd1 = addDays(today, -back);
    const wd2 = addDays(today, -(back + 7));
    let bk = 100;
    for (const num of ['101', '102', '103', '104', '201', '202']) {
      plantStay(db, {
        createdBy: mgrId, bookingNumber: `BK-2026-FC${bk++}`, roomNumber: num,
        checkIn: wd1, checkOut: addDays(wd1, 1),
        nightlyRate: 1800, status: 'CHECKED_OUT', bookingStatus: 'CHECKED_OUT'
      });
    }
    for (const num of ['203', '204', '301']) {
      plantStay(db, {
        createdBy: mgrId, bookingNumber: `BK-2026-FC${bk++}`, roomNumber: num,
        checkIn: wd2, checkOut: addDays(wd2, 1),
        nightlyRate: 2600, status: 'CHECKED_OUT', bookingStatus: 'CHECKED_OUT'
      });
    }
    const r = await ask(api, mgr, 'إيه الإشغال المتوقع الأسبوع الجاي؟');
    assert.equal(r.intent, 'forecast_occupancy', r.answer);
    assertForecastShape(r, 'occupancy history');
    const byDate = new Map<string, any>(r.rich.nights.map((x: any) => [x.date, x] as [string, any]));
    const thu = byDate.get(addDays(today, 1));
    // History: mean(6/15, 3/15) = mean(40%, 20%) = 30% (2 samples); booked 20% → forecast 30%.
    assert.equal(thu.histSamples, 2, 'target-weekday samples');
    assert.equal(thu.histAvgPct, 30, 'target-weekday histAvgPct');
    assert.equal(thu.forecastPct, 30, 'target-weekday forecastPct');
    assert.equal(thu.level, 'empty', 'target-weekday level stays empty (< 40)');
    // Tomorrow+2: past same-weekday nights in range have no stays → real 0% (2 samples), forecast stays booked 20%.
    const fri = byDate.get(addDays(today, 2));
    assert.equal(fri.histSamples, 2, 'next-day samples');
    assert.equal(fri.histAvgPct, 0, 'next-day histAvgPct is a real zero');
    assert.equal(fri.forecastPct, 20, 'next-day forecastPct');
    assertNoSalaries(r.answer, 'occupancy history');
  } finally {
    await close();
  }
});

test('forecast empty nights seed-only — all 7 nights under 40%, emptiest first is tomorrow+3', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'فيه ليالي فاضية الأسبوع الجاي؟');
    assert.equal(r.intent, 'forecast_empty_nights', r.answer);
    assertForecastShape(r, 'empty nights seed');
    assert.equal(r.rich.section, 'empty_nights');
    assert.equal(r.rich.nights.length, 7);
    assert.ok(r.rich.nights.every((n: any) => n.level === 'empty'), 'all 7 nights empty');
    assert.ok(r.answer.includes('الليالي الفاضية'), r.answer);
    assert.ok(r.answer.includes('أفضّ ليلة للعرض'), r.answer);
    assert.ok(r.answer.includes('6.67%'), r.answer);
    assertNoSalaries(r.answer, 'empty nights seed');
  } finally {
    await close();
  }
});

test('forecast empty nights none — 6 rooms booked every night of the week, honest non-answer', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    const today = todayISO();
    // 6 rooms × the whole week (tomorrow .. tomorrow+7): booked = 6 + 302 = 7/15 = 46.67% on the quiet nights.
    let bk = 200;
    for (const num of ['102', '103', '104', '203', '301', '303']) {
      plantStay(db, {
        createdBy: mgrId, bookingNumber: `BK-2026-FC${bk++}`, roomNumber: num,
        checkIn: addDays(today, 1), checkOut: addDays(today, 8),
        nightlyRate: 1800, status: 'CONFIRMED', bookingStatus: 'CONFIRMED'
      });
    }
    const r = await ask(api, mgr, 'فيه ليالي فاضية الأسبوع الجاي؟');
    assert.equal(r.intent, 'forecast_empty_nights', r.answer);
    assertForecastShape(r, 'empty nights none');
    assert.ok(r.rich.nights.every((n: any) => n.level !== 'empty'), 'no night is empty');
    assert.ok(r.answer.includes('مفيش ليالي فاضية'), r.answer);
    assert.ok(r.answer.includes('46.67%'), r.answer);
    assertNoSalaries(r.answer, 'empty nights none');
  } finally {
    await close();
  }
});

test('forecast peak with planted high night — 12 rooms booked on tomorrow+5 → 86.67% peak', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    const today = todayISO();
    const peakDay = addDays(today, 5);
    let bk = 300;
    for (const num of ['101', '102', '103', '104', '201', '202', '203', '204', '301', '303', '304', '402']) {
      plantStay(db, {
        createdBy: mgrId, bookingNumber: `BK-2026-FC${bk++}`, roomNumber: num,
        checkIn: peakDay, checkOut: addDays(peakDay, 1),
        nightlyRate: 2600, status: 'CONFIRMED', bookingStatus: 'CONFIRMED'
      });
    }
    const r = await ask(api, mgr, 'إمتى الطلب هيكون عالي؟');
    assert.equal(r.intent, 'forecast_peak', r.answer);
    assertForecastShape(r, 'peak planted');
    assert.equal(r.rich.section, 'peak');
    assert.equal(r.rich.nights.length, 14);
    const byDate = new Map<string, any>(r.rich.nights.map((x: any) => [x.date, x] as [string, any]));
    const peak = byDate.get(peakDay);
    // 12 planted + 302 maintenance = 13/15 = 86.67%.
    assert.equal(peak.bookedRooms, 13, 'peak night bookedRooms');
    assert.equal(peak.bookedPct, 86.67, 'peak night bookedPct');
    assert.equal(peak.forecastPct, 86.67, 'peak night forecastPct');
    assert.equal(peak.level, 'peak', 'peak night level');
    assert.ok(r.answer.includes('الطلب العالي'), r.answer);
    assert.ok(r.answer.includes('86.67%'), r.answer);
    assertNoSalaries(r.answer, 'peak planted');
  } finally {
    await close();
  }
});

test('forecast peak none — seed-only, honest non-answer naming the highest night', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'إمتى الطلب هيكون عالي؟');
    assert.equal(r.intent, 'forecast_peak', r.answer);
    assertForecastShape(r, 'peak none');
    assert.ok(r.rich.nights.every((n: any) => n.level !== 'peak'), 'no peak night');
    assert.ok(r.answer.includes('مفيش طلب عالي'), r.answer);
    assert.ok(r.answer.includes('20%'), r.answer);
    assertNoSalaries(r.answer, 'peak none');
  } finally {
    await close();
  }
});

test('forecast offer seed-only — emptiest night tomorrow+3, DLX has most free rooms, 15% off 2600 → 2210', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'اقترح عرض لليالي الفاضية');
    assert.equal(r.intent, 'forecast_offer', r.answer);
    assertForecastShape(r, 'offer seed');
    assert.equal(r.rich.section, 'offer');
    assert.ok(r.rich.offer, 'offer must exist');
    const o = r.rich.offer;
    // Emptiest night is the first 6.67% night: tomorrow+3 (Dec 12).
    assert.equal(o.date, addDays(todayISO(), 3), 'offer date');
    // Free rooms that night: STD 4 (101,102,103,401), DLX 7 (104,201,202,203,301,402,403), SUITE 3.
    assert.equal(o.typeCode, 'DLX', 'offer type');
    assert.equal(o.baseRate, 2600, 'offer baseRate');
    assert.equal(o.discountPct, 15, 'offer discountPct');
    assert.equal(o.offerRate, 2210, 'offer offerRate');
    assert.equal(o.freeRooms, 7, 'offer freeRooms');
    assert.equal(o.forecastPct, 6.67, 'offer forecastPct');
    assert.equal(o.extraRoomRevenue, 2210, 'offer extraRoomRevenue');
    assert.ok(r.answer.includes('خصم 15%'), r.answer);
    assert.ok(r.answer.includes('2,210.00'), r.answer);
    assert.ok(r.answer.includes('اقتراح بس'), r.answer);
    assertNoSalaries(r.answer, 'offer seed');
  } finally {
    await close();
  }
});

test('forecast offer no empty nights — honest non-answer, rich.offer null', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    const today = todayISO();
    let bk = 400;
    for (const num of ['102', '103', '104', '203', '301', '303']) {
      plantStay(db, {
        createdBy: mgrId, bookingNumber: `BK-2026-FC${bk++}`, roomNumber: num,
        checkIn: addDays(today, 1), checkOut: addDays(today, 8),
        nightlyRate: 1800, status: 'CONFIRMED', bookingStatus: 'CONFIRMED'
      });
    }
    const r = await ask(api, mgr, 'اقترح عرض لليالي الفاضية');
    assert.equal(r.intent, 'forecast_offer', r.answer);
    assertForecastShape(r, 'offer none');
    assert.equal(r.rich.offer, null, 'no offer when nothing is empty');
    assert.ok(r.answer.includes('مفيش ليالي فاضية تستاهل عرض'), r.answer);
    assertNoSalaries(r.answer, 'offer none');
  } finally {
    await close();
  }
});

test('permissions — forecast for rooms.view roles, offer manager-only', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec, acc, hk } = await loginAll(api);
    // Occupancy forecast: reception + housekeeping allowed, accountant refused.
    const rRec = await ask(api, rec, 'إيه الإشغال المتوقع الأسبوع الجاي؟');
    assert.equal(rRec.intent, 'forecast_occupancy');
    assert.equal(rRec.refused, false);
    const rHk = await ask(api, hk, 'إيه الإشغال المتوقع الأسبوع الجاي؟');
    assert.equal(rHk.intent, 'forecast_occupancy');
    assert.equal(rHk.refused, false);
    const rAcc = await ask(api, acc, 'إيه الإشغال المتوقع الأسبوع الجاي؟');
    assert.equal(rAcc.refused, true, 'accountant must be refused');
    assert.ok(!rAcc.answer.includes('20%'), 'refusal leaks no numbers');
    // Offer: manager only.
    const oMgr = await ask(api, mgr, 'اقترح عرض لليالي الفاضية');
    assert.equal(oMgr.intent, 'forecast_offer');
    assert.equal(oMgr.refused, false);
    const oRec = await ask(api, rec, 'اقترح عرض لليالي الفاضية');
    assert.equal(oRec.refused, true, 'reception must be refused the offer');
    assert.ok(!oRec.answer.includes('2,210'), 'offer refusal leaks no price');
    const oAcc = await ask(api, acc, 'اقترح عرض لليالي الفاضية');
    assert.equal(oAcc.refused, true, 'accountant must be refused the offer');
    const oHk = await ask(api, hk, 'اقترح عرض لليالي الفاضية');
    assert.equal(oHk.refused, true, 'housekeeping must be refused the offer');
  } finally {
    await close();
  }
});

test('routing guards — today occupancy, plain availability, price weekend, money, alerts and old intents keep their answers', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const cases: Array<[string, string]> = [
      ['إيه الإشغال النهاردة؟', 'occupancy'],
      ['هل فيه غرف فاضية يوم 20؟', 'availability'],
      ['هل فيه غرف فاضية؟', 'availability'],
      ['نرفع الأسعار في عطلة نهاية الأسبوع؟', 'price_weekend'],
      ['إيرادات الشهر ده كام؟ ومصروفاته؟', 'money_pnl_detail'],
      ['فيه حاجة غلط؟', 'alerts'],
      ['كم إيراد اليوم ومصروف اليوم؟', 'revenue_today'],
      ['حجز أحمد عليه كام', 'booking_balance'],
      ['إيه السعر المناسب لغرفة 101 الليلة؟', 'price_suggest'],
      ['مين عليه فلوس؟', 'collections']
    ];
    for (const [q, want] of cases) {
      const r = await ask(api, mgr, q);
      assert.equal(r.intent, want, `"${q}" → ${r.intent}, want ${want}: ${r.answer}`);
    }
    // «اعرض» contains «عرض» as a substring — it must NOT trigger the offer intent.
    const rShow = await ask(api, mgr, 'اعرض لي الحجوزات');
    assert.notEqual(rShow.intent, 'forecast_offer', `"اعرض لي الحجوزات" must not be an offer: ${rShow.answer}`);
  } finally {
    await close();
  }
});
