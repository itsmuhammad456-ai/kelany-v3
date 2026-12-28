import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

/**
 * AI Assistant — Channels: Booking.com monthly receivable + commission,
 * Airbnb per-reservation settlement, collection status (Wave 1, item 7).
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 *
 * Each answer is checked against the DIRECT source that owns the number:
 * - Monthly Booking.com: the exact stay set generateMonthlySettlement
 *   rebuilds from (checked-out, CHANNEL_COLLECTED, non-extension stays
 *   whose check-out falls in the month) + stayChannelMoney per stay +
 *   channel_settlement_lines.received. Stored monthly settlement totals
 *   are compared, never trusted blindly.
 * - Commission: the channels row rate + the same stay money + the
 *   settlement totals (all-time).
 * - Airbnb: per-reservation settlements (stay_id set) + checked-out
 *   stays with no settlement yet.
 * - Collection: getChannelOutstanding + per-stay received (nothing is
 *   «محصَّل» until the money actually arrived).
 *
 * Seed facts documented here:
 * - Seed channels: BOOKING_COM 15% MONTHLY, AIRBNB 3% PER_RESERVATION.
 * - Seed bookings are DIRECT only (BK-2026-0001/2/3) — every channel
 *   scenario below is planted via SQL.
 * - Seed employees' salaries (9500/7800/8500/7500) must NEVER appear
 *   in any answer.
 * - Seed users: manager = طارق منصور (HOTEL_MANAGER), reception =
 *   عمر خالد (RECEPTIONIST, reservations.view, no approvals.view),
 *   accountant (accounting.view + approvals.view, no reservations.view),
 *   housekeeping (no reservations.view, no accounting.view).
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-assistant-channels-${Date.now()}-${bootN}.db`);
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

function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

function currentMonth(): string {
  return todayISO().slice(0, 7);
}

function prevMonth(): string {
  const [y, m] = currentMonth().split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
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
  assert.equal(res.status, 200, `ASK failed for "${question}": ${JSON.stringify(res.json)}`);
  assert.equal(res.json.ok, true);
  assert.equal(typeof res.json.intent, 'string');
  assert.equal(typeof res.json.answer, 'string');
  assert.ok(Array.isArray(res.json.sources));
  assert.equal(typeof res.json.refused, 'boolean');
  assert.equal(typeof res.json.at, 'string');
  return res.json as AskResult;
}

async function loginAll(api: ReturnType<typeof makeApi>) {
  return {
    mgr: await loginAs(api, 'manager'),
    rec: await loginAs(api, 'reception'),
    acc: await loginAs(api, 'accountant'),
    hk: await loginAs(api, 'housekeeping')
  };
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

function firstRatePlanId(db: ReturnType<typeof getDb>): number {
  const row = db.prepare(`SELECT id FROM rate_plans WHERE property_id = 1 ORDER BY id ASC LIMIT 1`).get() as { id: number };
  return Number(row.id);
}

function firstContainerId(db: ReturnType<typeof getDb>): number {
  const row = db.prepare(`SELECT id FROM cash_containers WHERE property_id = 1 ORDER BY id ASC LIMIT 1`).get() as { id: number };
  return Number(row.id);
}

function sourceId(db: ReturnType<typeof getDb>, code: string): number {
  const row = db.prepare(`SELECT id FROM booking_sources WHERE property_id = 1 AND code = ?`).get(code) as { id: number };
  assert.ok(row, `Booking source ${code} must exist`);
  return Number(row.id);
}

let guestN = 0;

/** Plant a guest row. */
function plantGuest(db: ReturnType<typeof getDb>, createdBy: number): number {
  guestN += 1;
  const r = db
    .prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, date_of_birth, phone, email, vip_level, created_by)
       VALUES (1, ?, ?, ?, 'NATIONAL_ID', ?, 'Egyptian', '1990-01-01', '', '', 'STANDARD', ?)`
    )
    .run(`GST-CH-${guestN}`, `ضيف قناة ${guestN}`, `ضيف قناة ${guestN}`, `290010101010${String(10 + guestN)}`, createdBy);
  return Number(r.lastInsertRowid);
}

/**
 * Plant a channel booking + one checked-out stay with explicit channel
 * money (gross → commission → net). Returns booking/stay ids and number.
 */
function plantChannelStay(
  db: ReturnType<typeof getDb>,
  opts: {
    channelCode: string;
    createdBy: number;
    bookingNumber: string;
    roomNumber: string;
    checkIn: string;
    checkOut: string;
    gross: number;
    commissionRate: number;
    commission: number;
    net: number;
    extensionOfStayId?: number | null;
    status?: string;
  }
): { bookingId: number; stayId: number; bookingNumber: string } {
  const guest = plantGuest(db, opts.createdBy);
  const bookingId = Number(
    db
      .prepare(
        `INSERT INTO bookings (property_id, booking_number, primary_guest_id, booking_source_id, rate_plan_id, status, currency, created_by, channel_id)
         VALUES (1, ?, ?, ?, ?, 'CHECKED_OUT', 'EGP', ?, ?)`
      )
      .run(opts.bookingNumber, guest, sourceId(db, opts.channelCode), firstRatePlanId(db), opts.createdBy, channelId(db, opts.channelCode))
      .lastInsertRowid
  );
  const stayId = Number(
    db
      .prepare(
        `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan,
           check_in_date, check_out_date, adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount,
           total_room_amount, status, channel_gross, channel_commission, channel_commission_rate,
           channel_net_receivable, collection_mode, extension_of_stay_id)
         VALUES (1, ?, ?, ?, ?, ?, 'BB', ?, ?, 2, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, 'CHANNEL_COLLECTED', ?)`
      )
      .run(
        bookingId,
        `ST-CH-${opts.bookingNumber}`,
        roomId(db, opts.roomNumber),
        roomTypeId(db, opts.roomNumber),
        firstRatePlanId(db),
        opts.checkIn,
        opts.checkOut,
        opts.gross,
        opts.gross,
        opts.gross,
        opts.status || 'CHECKED_OUT',
        opts.gross,
        opts.commission,
        opts.commissionRate,
        opts.net,
        opts.extensionOfStayId ?? null
      ).lastInsertRowid
  );
  return { bookingId, stayId, bookingNumber: opts.bookingNumber };
}

/** Plant a settlement row (monthly when stayId is null, per-reservation otherwise) + its line. */
function plantSettlement(
  db: ReturnType<typeof getDb>,
  opts: {
    channelCode: string;
    periodMonth: string;
    stayId: number | null;
    /** The stay the LINE belongs to (a monthly settlement's lines each belong to a stay). */
    lineStayId: number;
    bookingId: number;
    status: string;
    gross: number;
    commission: number;
    net: number;
    received: number;
    lineStatus?: string;
  }
): { settlementId: number; lineId: number } {
  const settlementId = Number(
    db
      .prepare(
        `INSERT INTO channel_settlements (property_id, channel_id, period_month, stay_id, status, gross_total, commission_total, net_expected, received_total, variance)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
      )
      .run(channelId(db, opts.channelCode), opts.periodMonth, opts.stayId, opts.status, opts.gross, opts.commission, opts.net, opts.received)
      .lastInsertRowid
  );
  const lineId = Number(
    db
      .prepare(
        `INSERT INTO channel_settlement_lines (property_id, settlement_id, stay_id, booking_id, gross, commission_rate, commission, net_expected, received, variance, status)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(
        settlementId,
        opts.lineStayId,
        opts.bookingId,
        opts.gross,
        opts.commission > 0 ? (opts.commission / opts.gross) * 100 : 0,
        opts.commission,
        opts.net,
        opts.received,
        opts.lineStatus || (opts.received <= 0 ? 'EXPECTED' : opts.received >= opts.net ? 'RECEIVED' : 'PARTIAL')
      ).lastInsertRowid
  );
  return { settlementId, lineId };
}

/** Plant a payout + its allocation against one settlement line. */
function plantPayout(
  db: ReturnType<typeof getDb>,
  opts: { channelCode: string; settlementId: number; lineId: number; amount: number; reference: string; recordedBy: number }
): number {
  const payoutId = Number(
    db
      .prepare(
        `INSERT INTO channel_payouts (property_id, channel_id, settlement_id, amount, currency, amount_booking_currency, fx_rate, reference, received_date, container_id, recorded_by, note)
         VALUES (1, ?, ?, ?, 'EGP', ?, 1, ?, ?, ?, ?, '')`
      )
      .run(channelId(db, opts.channelCode), opts.settlementId, opts.amount, opts.amount, opts.reference, todayISO(), firstContainerId(db), opts.recordedBy)
      .lastInsertRowid
  );
  db.prepare(`INSERT INTO channel_payout_allocations (payout_id, settlement_line_id, amount) VALUES (?, ?, ?)`).run(payoutId, opts.lineId, opts.amount);
  return payoutId;
}

function assertNoSalaries(answer: string, label: string): void {
  // Seed salaries 9500/7800/8500/7500 must never appear in an answer.
  for (const s of ['9,500', '7,800', '8,500', '7,500']) {
    assert.ok(!answer.includes(s), `${label}: salary ${s} leaked into answer: ${answer}`);
  }
}

const MONTH = currentMonth();
const IN = `${MONTH}-05`;
const OUT = `${MONTH}-08`;

test('monthly Booking.com — gross, commission, net, received, remaining + stored settlement match', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    // Stay A: gross 4000, commission 600 (15%), net 3400, fully received.
    const a = plantChannelStay(db, {
      channelCode: 'BOOKING_COM', createdBy: mgrId, bookingNumber: 'BK-2026-0010', roomNumber: '101',
      checkIn: IN, checkOut: OUT, gross: 4000, commissionRate: 15, commission: 600, net: 3400
    });
    // Stay B: gross 7000, commission 1050 (15%), net 5950, nothing received.
    const b = plantChannelStay(db, {
      channelCode: 'BOOKING_COM', createdBy: mgrId, bookingNumber: 'BK-2026-0011', roomNumber: '201',
      checkIn: IN, checkOut: OUT, gross: 7000, commissionRate: 15, commission: 1050, net: 5950
    });
    // One stored monthly settlement matching the recomputed totals exactly.
    const settlementId = Number(
      db
        .prepare(
          `INSERT INTO channel_settlements (property_id, channel_id, period_month, stay_id, status, gross_total, commission_total, net_expected, received_total, variance)
           VALUES (1, ?, ?, NULL, 'ISSUED', 11000, 1650, 9350, 3400, 0)`
        )
        .run(channelId(db, 'BOOKING_COM'), MONTH).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO channel_settlement_lines (property_id, settlement_id, stay_id, booking_id, gross, commission_rate, commission, net_expected, received, variance, status)
       VALUES (1, ?, ?, ?, 4000, 15, 600, 3400, 3400, 0, 'RECEIVED')`
    ).run(settlementId, a.stayId, a.bookingId);
    db.prepare(
      `INSERT INTO channel_settlement_lines (property_id, settlement_id, stay_id, booking_id, gross, commission_rate, commission, net_expected, received, variance, status)
       VALUES (1, ?, ?, ?, 7000, 15, 1050, 5950, 0, 0, 'EXPECTED')`
    ).run(settlementId, b.stayId, b.bookingId);

    const r = await ask(api, mgr, 'بوكينج عليه كام الشهر ده؟');
    assert.equal(r.intent, 'channel_monthly');
    assert.equal(r.refused, false);
    assert.equal(r.rich.summary.gross, 11000);
    assert.equal(r.rich.summary.commission, 1650);
    assert.equal(r.rich.summary.net, 9350);
    assert.equal(r.rich.summary.received, 3400);
    assert.equal(r.rich.summary.remaining, 5950);
    assert.equal(r.rich.summary.staysCount, 2);
    assert.equal(r.rich.summary.settledCount, 1);
    assert.equal(r.rich.summary.openCount, 1);
    assert.equal(r.rich.summary.commissionRate, 15);
    assert.equal(r.rich.staysTotal, 2);
    assert.equal(r.rich.settlement.storedStale, false);
    assert.ok(r.answer.includes('11,000'), r.answer);
    assert.ok(r.answer.includes('9,350'), r.answer);
    assert.ok(r.answer.includes('5,950'), r.answer);
    assert.ok(r.answer.includes('مطابقة'), r.answer);
    assertNoSalaries(r.answer, 'monthly');
  } finally {
    await close();
  }
});

test('monthly — stale stored settlement is flagged, never trusted', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    const a = plantChannelStay(db, {
      channelCode: 'BOOKING_COM', createdBy: mgrId, bookingNumber: 'BK-2026-0012', roomNumber: '101',
      checkIn: IN, checkOut: OUT, gross: 4000, commissionRate: 15, commission: 600, net: 3400
    });
    plantSettlement(db, {
      channelCode: 'BOOKING_COM', periodMonth: MONTH, stayId: null, lineStayId: a.stayId, bookingId: a.bookingId,
      status: 'ISSUED', gross: 4000, commission: 600, net: 3000, received: 0
    });
    const r = await ask(api, mgr, 'بوكينج عليه كام الشهر ده؟');
    assert.equal(r.intent, 'channel_monthly');
    assert.equal(r.rich.summary.net, 3400);
    assert.equal(r.rich.settlement.storedStale, true);
    assert.ok(r.answer.includes('قديمة'), r.answer);
  } finally {
    await close();
  }
});

test('monthly — previous month via «الشهر اللي فات»', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    const pm = prevMonth();
    plantChannelStay(db, {
      channelCode: 'BOOKING_COM', createdBy: mgrId, bookingNumber: 'BK-2026-0013', roomNumber: '101',
      checkIn: `${pm}-05`, checkOut: `${pm}-08`, gross: 2000, commissionRate: 15, commission: 300, net: 1700
    });
    // This month has nothing — must not leak into last month's answer.
    plantChannelStay(db, {
      channelCode: 'BOOKING_COM', createdBy: mgrId, bookingNumber: 'BK-2026-0014', roomNumber: '201',
      checkIn: IN, checkOut: OUT, gross: 9000, commissionRate: 15, commission: 1350, net: 7650
    });
    const r = await ask(api, mgr, 'بوكينج عليه كام الشهر اللي فات؟');
    assert.equal(r.intent, 'channel_monthly');
    assert.equal(r.rich.periodMonth, pm);
    assert.equal(r.rich.summary.gross, 2000);
    assert.equal(r.rich.summary.net, 1700);
    assert.equal(r.rich.summary.staysCount, 1);
  } finally {
    await close();
  }
});

test('monthly — extension nights outside the channel are excluded', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    const base = plantChannelStay(db, {
      channelCode: 'BOOKING_COM', createdBy: mgrId, bookingNumber: 'BK-2026-0015', roomNumber: '101',
      checkIn: IN, checkOut: OUT, gross: 4000, commissionRate: 15, commission: 600, net: 3400
    });
    // Direct extension of the same booking — must NOT enter the settlement.
    plantChannelStay(db, {
      channelCode: 'BOOKING_COM', createdBy: mgrId, bookingNumber: 'BK-2026-0016', roomNumber: '101',
      checkIn: OUT, checkOut: `${MONTH}-10`, gross: 2000, commissionRate: 15, commission: 300, net: 1700,
      extensionOfStayId: base.stayId
    });
    const r = await ask(api, mgr, 'بوكينج عليه كام الشهر ده؟');
    assert.equal(r.intent, 'channel_monthly');
    assert.equal(r.rich.summary.gross, 4000);
    assert.equal(r.rich.summary.net, 3400);
    assert.equal(r.rich.summary.staysCount, 1);
  } finally {
    await close();
  }
});

test('commission — rate from settings, month + all-time totals', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    const a = plantChannelStay(db, {
      channelCode: 'BOOKING_COM', createdBy: mgrId, bookingNumber: 'BK-2026-0017', roomNumber: '101',
      checkIn: IN, checkOut: OUT, gross: 4000, commissionRate: 15, commission: 600, net: 3400
    });
    plantSettlement(db, {
      channelCode: 'BOOKING_COM', periodMonth: MONTH, stayId: null, lineStayId: a.stayId, bookingId: a.bookingId,
      status: 'ISSUED', gross: 4000, commission: 600, net: 3400, received: 0
    });
    const r = await ask(api, mgr, 'عمولة بوكينج كام؟');
    assert.equal(r.intent, 'channel_commission');
    assert.equal(r.refused, false);
    const bk = r.rich.channels.find((c: any) => c.code === 'BOOKING_COM');
    assert.ok(bk, 'BOOKING_COM row must exist');
    assert.equal(bk.rate, 15);
    assert.equal(bk.monthCommission, 600);
    assert.equal(bk.monthGross, 4000);
    assert.equal(bk.allTimeCommission, 600);
    assert.ok(r.answer.includes('15%'), r.answer);
    assert.ok(r.answer.includes('5205'), r.answer);
    assertNoSalaries(r.answer, 'commission');
    // No channel named → the table covers ALL active channels.
    const rAll = await ask(api, mgr, 'عمولة القنوات كام الشهر ده؟');
    assert.equal(rAll.intent, 'channel_commission');
    const ab = rAll.rich.channels.find((c: any) => c.code === 'AIRBNB');
    assert.ok(ab, 'AIRBNB row must exist');
    assert.equal(ab.rate, 3);
    assert.equal(ab.monthCommission, 0);
  } finally {
    await close();
  }
});

test('airbnb — per-reservation settlement + a stay with no settlement yet', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    // Settled reservation: gross 10000, commission 300 (3%), net 9700, received 9700.
    const a = plantChannelStay(db, {
      channelCode: 'AIRBNB', createdBy: mgrId, bookingNumber: 'BK-2026-0018', roomNumber: '202',
      checkIn: IN, checkOut: OUT, gross: 10000, commissionRate: 3, commission: 300, net: 9700
    });
    plantSettlement(db, {
      channelCode: 'AIRBNB', periodMonth: MONTH, stayId: a.stayId, lineStayId: a.stayId, bookingId: a.bookingId,
      status: 'SETTLED', gross: 10000, commission: 300, net: 9700, received: 9700
    });
    // Unsettled reservation: gross 5000, commission 150, net 4850, received 0.
    plantChannelStay(db, {
      channelCode: 'AIRBNB', createdBy: mgrId, bookingNumber: 'BK-2026-0019', roomNumber: '103',
      checkIn: IN, checkOut: OUT, gross: 5000, commissionRate: 3, commission: 150, net: 4850
    });
    const r = await ask(api, mgr, 'تسوية اير بي ان بي ايه؟');
    assert.equal(r.intent, 'channel_airbnb');
    assert.equal(r.refused, false);
    assert.equal(r.rich.summary.gross, 15000);
    assert.equal(r.rich.summary.commission, 450);
    assert.equal(r.rich.summary.net, 14550);
    assert.equal(r.rich.summary.received, 9700);
    assert.equal(r.rich.summary.remaining, 4850);
    assert.equal(r.rich.summary.staysCount, 2);
    assert.equal(r.rich.stays.filter((s: any) => !s.hasSettlement).length, 1);
    assert.ok(r.answer.includes('بلا تسوية مسجلة'), r.answer);
    assert.ok(r.answer.includes('لكل حجز'), r.answer);
    assertNoSalaries(r.answer, 'airbnb');
  } finally {
    await close();
  }
});

test('collection — single booking not collected, then fully collected with payout proof', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    const open = plantChannelStay(db, {
      channelCode: 'BOOKING_COM', createdBy: mgrId, bookingNumber: 'BK-2026-0020', roomNumber: '101',
      checkIn: IN, checkOut: OUT, gross: 4000, commissionRate: 15, commission: 600, net: 3400
    });
    plantSettlement(db, {
      channelCode: 'BOOKING_COM', periodMonth: MONTH, stayId: null, lineStayId: open.stayId, bookingId: open.bookingId,
      status: 'ISSUED', gross: 4000, commission: 600, net: 3400, received: 0
    });
    const r1 = await ask(api, mgr, 'حجز BK-2026-0020 اتحصل ولا لسه؟');
    assert.equal(r1.intent, 'channel_collection');
    assert.equal(r1.refused, false);
    assert.equal(r1.rich.booking.collected, false);
    assert.equal(r1.rich.booking.outstanding, 3400);
    assert.ok(r1.answer.includes('لسه ما اتحصلش'), r1.answer);

    const paid = plantChannelStay(db, {
      channelCode: 'BOOKING_COM', createdBy: mgrId, bookingNumber: 'BK-2026-0021', roomNumber: '201',
      checkIn: IN, checkOut: OUT, gross: 6000, commissionRate: 15, commission: 900, net: 5100
    });
    const st = plantSettlement(db, {
      channelCode: 'BOOKING_COM', periodMonth: MONTH, stayId: null, lineStayId: paid.stayId, bookingId: paid.bookingId,
      status: 'SETTLED', gross: 6000, commission: 900, net: 5100, received: 5100
    });
    plantPayout(db, {
      channelCode: 'BOOKING_COM', settlementId: st.settlementId, lineId: st.lineId,
      amount: 5100, reference: 'PAY-TEST-5100', recordedBy: mgrId
    });
    const r2 = await ask(api, mgr, 'حجز BK-2026-0021 اتحصل ولا لسه؟');
    assert.equal(r2.intent, 'channel_collection');
    assert.equal(r2.rich.booking.collected, true);
    assert.equal(r2.rich.booking.outstanding, 0);
    assert.equal(r2.rich.booking.received, 5100);
    assert.ok(r2.answer.includes('متحصلة بالكامل'), r2.answer);
    assert.ok(r2.answer.includes('PAY-TEST-5100'), r2.answer);
  } finally {
    await close();
  }
});

test('collection — channel level: remaining across open stays', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    plantChannelStay(db, {
      channelCode: 'BOOKING_COM', createdBy: mgrId, bookingNumber: 'BK-2026-0022', roomNumber: '101',
      checkIn: IN, checkOut: OUT, gross: 4000, commissionRate: 15, commission: 600, net: 3400
    });
    plantChannelStay(db, {
      channelCode: 'BOOKING_COM', createdBy: mgrId, bookingNumber: 'BK-2026-0023', roomNumber: '201',
      checkIn: IN, checkOut: OUT, gross: 6000, commissionRate: 15, commission: 900, net: 5100
    });
    const r = await ask(api, mgr, 'بوكينج متحصلة ولا لسه؟');
    assert.equal(r.intent, 'channel_collection');
    assert.equal(r.rich.summary.net, 8500);
    assert.equal(r.rich.summary.received, 0);
    assert.equal(r.rich.summary.remaining, 8500);
    assert.equal(r.rich.summary.staysCount, 2);
    assert.ok(r.answer.includes('8,500'), r.answer);
  } finally {
    await close();
  }
});

test('scoping — reception sees only her own bookings; manager sees all', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr, rec } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    const recId = userId(db, 'reception');
    plantChannelStay(db, {
      channelCode: 'BOOKING_COM', createdBy: recId, bookingNumber: 'BK-2026-0024', roomNumber: '101',
      checkIn: IN, checkOut: OUT, gross: 4000, commissionRate: 15, commission: 600, net: 3400
    });
    plantChannelStay(db, {
      channelCode: 'BOOKING_COM', createdBy: mgrId, bookingNumber: 'BK-2026-0025', roomNumber: '201',
      checkIn: IN, checkOut: OUT, gross: 6000, commissionRate: 15, commission: 900, net: 5100
    });
    const rRec = await ask(api, rec, 'بوكينج عليه كام الشهر ده؟');
    assert.equal(rRec.intent, 'channel_monthly');
    assert.equal(rRec.refused, false);
    assert.equal(rRec.rich.ownOnly, true);
    assert.equal(rRec.rich.summary.gross, 4000);
    assert.equal(rRec.rich.summary.net, 3400);
    assert.equal(rRec.rich.summary.staysCount, 1);
    const rMgr = await ask(api, mgr, 'بوكينج عليه كام الشهر ده؟');
    assert.equal(rMgr.rich.ownOnly, false);
    assert.equal(rMgr.rich.summary.gross, 10000);
    assert.equal(rMgr.rich.summary.staysCount, 2);
    // Reception asking about the manager's booking by number is refused-scoped.
    const rScope = await ask(api, rec, 'حجز BK-2026-0025 اتحصل ولا لسه؟');
    assert.equal(rScope.intent, 'channel_collection');
    assert.equal(rScope.refused, false);
    assert.ok(rScope.answer.includes('مش من حجوزاتك'), rScope.answer);
  } finally {
    await close();
  }
});

test('gates — accountant can ask (accounting.view), housekeeping is refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr, acc, hk } = await loginAll(api);
    const mgrId = userId(db, 'manager');
    plantChannelStay(db, {
      channelCode: 'BOOKING_COM', createdBy: mgrId, bookingNumber: 'BK-2026-0026', roomNumber: '101',
      checkIn: IN, checkOut: OUT, gross: 4000, commissionRate: 15, commission: 600, net: 3400
    });
    const rAcc = await ask(api, acc, 'بوكينج عليه كام الشهر ده؟');
    assert.equal(rAcc.intent, 'channel_monthly');
    assert.equal(rAcc.refused, false);
    assert.equal(rAcc.rich.ownOnly, false);
    assert.equal(rAcc.rich.summary.net, 3400);
    const rHk = await ask(api, hk, 'بوكينج عليه كام الشهر ده؟');
    assert.equal(rHk.intent, 'channel_monthly');
    assert.equal(rHk.refused, true);
  } finally {
    await close();
  }
});

test('action refusal — generating a settlement or recording a payout is refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r1 = await ask(api, mgr, 'ولّد تسوية بوكينج الشهر ده');
    assert.equal(r1.intent, 'channel_action');
    assert.equal(r1.refused, true);
    assert.ok(r1.answer.includes('قراءة فقط'), r1.answer);
    const r2 = await ask(api, mgr, 'سجل دفعة بوكينج');
    assert.equal(r2.refused, true);
    assert.ok(r2.answer.includes('قراءة فقط'), r2.answer);
  } finally {
    await close();
  }
});

test('monthly — no channel bookings at all: calm empty answer, not an error', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'بوكينج عليه كام الشهر ده؟');
    assert.equal(r.intent, 'channel_monthly');
    assert.equal(r.refused, false);
    assert.equal(r.rich.summary.staysCount, 0);
    assert.equal(r.rich.summary.net, 0);
    assert.ok(r.answer.includes('لا توجد حجوزات'), r.answer);
  } finally {
    await close();
  }
});

test('regression — bare «بوكينج كام؟» still answers the old GL-total intent (rule 3)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'بوكينج كام؟');
    assert.equal(r.intent, 'channel_receivable');
    assert.equal(r.refused, false);
  } finally {
    await close();
  }
});
