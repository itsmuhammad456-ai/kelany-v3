import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { getDb as getAsyncDb } from '../server/db/database.ts';
import { detectIntent } from '../server/services/assistantService.ts';
import { weekStartISO } from '../server/services/weeklyDigestAssistantService.ts';
import { todayInPropertyTimezone } from '../server/services/collectionService.ts';
import { formatDateISO, addDaysISO, roundMoney } from '../server/utils/crypto.ts';

/**
 * AI weekly owner digest acceptance tests (wave-3 item 20).
 *
 * READ-ONLY. The assistant never posts, approves or moves money; never
 * changes a price, a booking or a schedule. It reads the LIVE data —
 * the same sources as the Reports/GL pages (journals for
 * revenue/expenses/profit, stays for occupancy, APPROVED payments for
 * collections, pos_orders for buffet sales, laundry_orders for
 * laundry, tour_bookings for tours, computeCollections for overdue,
 * the anomaly-alerts service for anomalies) — and answers the week's
 * figures plus the notable items (biggest booking, biggest expense,
 * overdue collections, VIP arrivals, anomalies), or the current week
 * vs the previous week with deltas.
 *
 * Week = Saturday–Friday (Egyptian week, same rule as
 * src/lib/weeklyCalendar.ts weekStartISO). The current week contains
 * the property date (todayInPropertyTimezone); the previous week is
 * the 7 days before it. Week labels are day + month only.
 *
 * Gate: accounting.view — the same gate as the monthly-P&L endpoint
 * (GET /accounting/monthly-pnl), the deeper-money answers, the month
 * comparison and the cash-flow forecast. Seed holders: SYSTEM_ADMIN,
 * HOTEL_MANAGER, ACCOUNTING_MANAGER, ACCOUNTANT. Receptionists /
 * storekeepers (reports.view only) are refused with no figures.
 *
 * Seed baseline (verified from server/db/seed.ts — run date
 * 2026-12-10, property date = todayInPropertyTimezone, NOT the UTC
 * date): 15 active rooms. Seed stays are relative to the seed-run
 * date: stay1 room 101 CHECKED_IN check-in today−1 → today+3
 * (5,400); stay2 room 202 CONFIRMED check-in today → today+3
 * (7,800); stay3 room 201 CHECKED_IN check-in today−2 → today
 * (5,200). For the week Sat Dec 5 – Fri Dec 11 with run date Thu
 * Dec 10: 7 overlap nights (stay1: Dec 9,10,11 = 3; stay2: Dec 10,11
 * = 2; stay3: Dec 8,9 = 2) → occupancy 7/(15x7) = 6.67%. The previous
 * week Nov 28 – Dec 4 carries NO seed stays, journals, payments or
 * orders — clean. The baseline test computes the expected seed nights
 * / biggest booking / VIP arrivals from the DB's actual seed-stay
 * rows (not hardcoded), so a UTC/Cairo rollover that shifts the week
 * cannot silently pass a wrong number.
 * - JE-OPEN-001 (2026-01-01, 503,000) has ASSET/EQUITY lines only —
 *   never affects any week P&L. No seed pos_orders, laundry_orders,
 *   tour_bookings, or expenses in either week. The one seed payment
 *   (PAY-2026-0001, 2,000 EGP) is PENDING_APPROVAL — never counts.
 * - Seed payment_schedule is 'FULL' for all seed bookings, so no
 *   seed stay enters computeCollections → overdue baseline 0.
 * - VIP guests in the seed: خالد منصور السيد (VIP, stay1 room 101,
 *   check-in Dec 9) and طارق عبد الرحمن (GOLD, stay3 room 201,
 *   check-in Dec 8) → baseline VIP arrivals in the current week = 2.
 * - Baseline biggest booking = BK-2026-0002 (7,800, room 202).
 * - Baseline biggest expense = none. Baseline anomalies = 0 (seed
 *   nightly rates equal base rates; room 103 is DIRTY but its task
 *   was created today, age 0 < 3; APR-2026-0001 age 0 < tier-2 5
 *   days; stay2 deposit_expected is 0).
 * - Seed salaries 9500/7800/8500/7500 asserted absent everywhere.
 *
 * Planted scenario A — compare, both weeks planted (current week =
 * seed baseline + planted; previous week = planted only):
 * - Current: revenue 10,000, expense 2,000 (profit 8,000);
 *   collections 9,000 EGP APPROVED; buffet 4,500; laundry 300;
 *   tours 1,200; stay room 104 (DLX base 2,600) 2 nights = 5,200.
 *   Also planted and EXCLUDED: a DRAFT revenue journal 9,999, a
 *   PENDING_APPROVAL payment 2,000, a VOIDED buffet order 9,999, a
 *   CANCELLED laundry order 9,999, a CANCELLED tour booking 9,999 —
 *   none of them may move any figure.
 * - Previous: revenue 6,000, expense 1,000 (profit 5,000);
 *   collections 7,000; buffet 3,000; laundry 200; tours 800; stay
 *   room 203 3 nights at its base rate.
 * - Deltas (current − previous): revenue +4,000 (+66.67%); expenses
 *   +1,000 (+100.00%); profit +3,000 (+60.00%); collections +2,000
 *   (+28.57%); buffet +1,500 (+50.00%); laundry +100 (+50.00%);
 *   tours +400 (+50.00%); occupancy +(seedNights−1)/105 points
 *   (current nights = seedNights+2, previous = 3).
 *
 * Planted scenario B — previous week empty:
 * - Current week planted (same as A, current side only); previous
 *   week nothing. The compare answer must say «مفيش بيانات عن
 *   أسبوع …» for the previous week and show the current week's
 *   figures with NO delta/percentage. «ملخص الأسبوع اللي فات» must
 *   answer «مفيش بيانات» with hasData false.
 *
 * Planted scenario C — previous week zero WITH data (expense only):
 * - Previous: expense 1,000 only (revenue 0, profit −1,000).
 * - Current: revenue 10,000, expense 2,000 (profit 8,000).
 * - Revenue delta +10,000 with NO percentage («مفيش نسبة — أسبوع …
 *   كان صفر»); profit delta +9,000 with NO percentage («النسبة مش
 *   معبّرة — أسبوع … كان بالسالب»); expenses +1,000 (+100.00%).
 *
 * Planted scenario D — notables, unconverted currency, overdue,
 * anomaly (all in the current week):
 * - Revenue 10,000, expense 2,000; collections 9,000 EGP APPROVED
 *   + 100 USD APPROVED with NO stored USD rate (the seed stores no
 *   exchange_rates) → USD excluded, named in unconvertedCurrencies,
 *   never added 1:1.
 * - PER_DAY booking (guest Elena, STANDARD) + CHECKED_IN stay room
 *   102 (STD base 1,800), check-in today−3 → today+1, 4 nights =
 *   7,200 → 3 past installments overdue = 5,400, overdueCount 1.
 * - Room 301 marked DIRTY with an open cleaning task created 5 days
 *   ago → one dirty_room anomaly (medium).
 * - Biggest booking stays BK-2026-0002 (7,800 > 7,200); biggest
 *   expense = 5201 account, 2,000; VIP arrivals = seed 2.
 *
 * Privacy: no salary ever appears (seed salaries asserted absent),
 * no national ID number, dates are day + month labels only.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-weekdigest-${Date.now()}-${bootN}.db`);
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

/** No national ID, no salary word/figure. NOTE: the seed salary 7800 is
 * deliberately NOT in the figure regex — the seed's biggest booking
 * totals exactly 7,800 EGP, so that figure legitimately appears as a
 * room total in the digest. Salaries are still asserted absent by
 * word (مرتب/راتب/صافي الراتب) and by the other three seed figures
 * (9500/8500/7500), which never occur as digest figures. */
function assertNoPiiOrSalary(answer: string) {
  assert.doesNotMatch(answer, /\d{14}/, `answer must not contain a national ID number: ${answer}`);
  assert.doesNotMatch(answer, /مرتب|راتب|صافي الراتب/, `answer must not mention salaries: ${answer}`);
  assert.doesNotMatch(answer, /9,?500|8,?500|7,?500/, `answer must not contain a seed salary figure: ${answer}`);
}

/** Seed lookups for the planters. */
function seedIds() {
  const db = getDb();
  const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
  const accountId = (code: string) =>
    Number((db.prepare('SELECT id FROM chart_of_accounts WHERE code = ? AND property_id = ?').get(code, pid) as { id: number }).id);
  const userId = (username: string) =>
    Number((db.prepare('SELECT id FROM users WHERE username = ? AND property_id = ?').get(username, pid) as { id: number }).id);
  const cashBoxId = (code: string) =>
    Number((db.prepare('SELECT id FROM cash_boxes WHERE code = ? AND property_id = ?').get(code, pid) as { id: number }).id);
  const guestId = (fullNameAr: string) =>
    Number(
      (
        db
          .prepare('SELECT id FROM guests WHERE (full_name_ar = ? OR full_name = ?) AND property_id = ?')
          .get(fullNameAr, fullNameAr, pid) as { id: number }
      ).id
    );
  const tourId = () =>
    Number((db.prepare('SELECT id FROM tours WHERE property_id = ? LIMIT 1').get(pid) as { id: number }).id);
  const roomInfo = (roomNumber: string) =>
    db.prepare('SELECT id, room_type_id FROM rooms WHERE room_number = ? AND property_id = ?').get(roomNumber, pid) as {
      id: number;
      room_type_id: number;
    };
  /** Room-type base rate — the odd-price rule compares nightly_rate to this. */
  const roomBaseRate = (roomNumber: string) =>
    Number(
      (
        db
          .prepare(
            `SELECT rt.base_rate AS base_rate FROM rooms r JOIN room_types rt ON rt.id = r.room_type_id
             WHERE r.room_number = ? AND r.property_id = ?`
          )
          .get(roomNumber, pid) as { base_rate: number }
      ).base_rate
    );
  const totalRooms = Number(
    (db.prepare('SELECT COUNT(*) AS cnt FROM rooms WHERE property_id = ? AND is_active = 1').get(pid) as { cnt: number }).cnt
  );
  return { db, pid, accountId, userId, cashBoxId, guestId, tourId, roomInfo, roomBaseRate, totalRooms };
}

type Ids = ReturnType<typeof seedIds>;

/** Week of the property date (today), from the DB — never the UTC date. */
async function weekRange(ids: Ids) {
  const today = await todayInPropertyTimezone(getAsyncDb(), ids.pid);
  const curStart = weekStartISO(today);
  const curEnd = addDaysISO(curStart, 6);
  const prevStart = addDaysISO(curStart, -7);
  const prevEnd = addDaysISO(prevStart, 6);
  return { today, curStart, curEnd, prevStart, prevEnd };
}

/**
 * Expected seed-only baseline for a week, computed from the DB's actual
 * seed-stay rows (same overlap formula as the service, same grouping
 * for the biggest booking, same VIP rule) — never hardcoded, so a
 * UTC/Cairo rollover that shifts the week cannot silently pass a
 * wrong number.
 */
function seedWeekBaseline(ids: Ids, weekStart: string, weekEnd: string) {
  const { db, pid } = ids;
  const rows = db
    .prepare(
      `SELECT CAST(julianday(MIN(s.check_out_date, date(?, '+1 day'))) - julianday(MAX(s.check_in_date, ?)) AS INTEGER) AS nights
       FROM stays s
       WHERE s.property_id = ? AND s.status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT')
         AND s.check_in_date <= ? AND s.check_out_date >= ?`
    )
    .all(weekEnd, weekStart, pid, weekEnd, weekStart) as { nights: number }[];
  const roomNights = rows.reduce((s, x) => s + Math.max(0, Number(x.nights || 0)), 0);
  const bb = db
    .prepare(
      `SELECT b.booking_number AS booking_number, COALESCE(SUM(s.total_room_amount), 0) AS total
       FROM stays s JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ? AND s.status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT')
         AND b.status NOT IN ('CANCELLED','NO_SHOW')
         AND s.check_in_date >= ? AND s.check_in_date <= ?
       GROUP BY b.id ORDER BY total DESC LIMIT 1`
    )
    .get(pid, weekStart, weekEnd) as { booking_number: string; total: number } | undefined;
  const vip = db
    .prepare(
      `SELECT COALESCE(g.full_name_ar, g.full_name, '') AS guest_name, g.vip_level AS vip_level
       FROM stays s JOIN bookings b ON b.id = s.booking_id
       JOIN guests g ON g.id = b.primary_guest_id
       WHERE s.property_id = ? AND s.status IN ('CONFIRMED','CHECKED_IN')
         AND b.status NOT IN ('CANCELLED','NO_SHOW')
         AND s.check_in_date >= ? AND s.check_in_date <= ?
         AND g.vip_level IS NOT NULL AND g.vip_level != 'STANDARD'
       ORDER BY s.check_in_date ASC`
    )
    .all(pid, weekStart, weekEnd) as { guest_name: string; vip_level: string }[];
  return {
    roomNights,
    occupancyPct: ids.totalRooms > 0 ? roundMoney((roomNights / (ids.totalRooms * 7)) * 100) : 0,
    biggestBooking: bb && Number(bb.total) > 0 ? { bookingNumber: String(bb.booking_number), total: roundMoney(Number(bb.total)) } : null,
    vip: vip.map((v) => ({ guestName: String(v.guest_name), vipLevel: String(v.vip_level) }))
  };
}

let jeSeq = 0;
/** Balanced POSTED (or DRAFT) journal: revenue = debit cash 1101 / credit 4101; expense = debit 5201 / credit cash 1101. */
function plantJournal(ids: Ids, opts: { date: string; revenue?: number; expense?: number; status?: 'POSTED' | 'DRAFT' }) {
  const { db, pid, accountId, userId } = ids;
  const status = opts.status || 'POSTED';
  if (opts.revenue) {
    jeSeq += 1;
    const je = db
      .prepare(
        `INSERT INTO journal_entries (property_id, entry_number, entry_date, source_module, reference_number, description, status, total_debit, total_credit, created_by, approved_by)
         VALUES (?, ?, ?, 'ACCOUNTING', 'TEST', 'قيد اختبار ملخص أسبوعي', ?, ?, ?, ?, ?)`
      )
      .run(pid, `JE-T-${jeSeq}`, opts.date, status, opts.revenue, opts.revenue, userId('admin'), userId('acc_manager'));
    const jeId = Number(je.lastInsertRowid);
    db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, 0, ?)').run(
      jeId, accountId('1101'), opts.revenue, 'نقد اختبار'
    );
    db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, 0, ?, ?)').run(
      jeId, accountId('4101'), opts.revenue, 'إيراد اختبار'
    );
  }
  if (opts.expense) {
    jeSeq += 1;
    const je = db
      .prepare(
        `INSERT INTO journal_entries (property_id, entry_number, entry_date, source_module, reference_number, description, status, total_debit, total_credit, created_by, approved_by)
         VALUES (?, ?, ?, 'ACCOUNTING', 'TEST', 'قيد اختبار ملخص أسبوعي', ?, ?, ?, ?, ?)`
      )
      .run(pid, `JE-T-${jeSeq}`, opts.date, status, opts.expense, opts.expense, userId('admin'), userId('acc_manager'));
    const jeId = Number(je.lastInsertRowid);
    db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, 0, ?)').run(
      jeId, accountId('5201'), opts.expense, 'مصروف اختبار'
    );
    db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, 0, ?, ?)').run(
      jeId, accountId('1101'), opts.expense, 'نقد اختبار'
    );
  }
}

let paySeq = 0;
function plantPayment(ids: Ids, opts: { date: string; amount: number; currency?: string; status?: string }) {
  paySeq += 1;
  ids.db
    .prepare(
      `INSERT INTO payments (property_id, payment_number, direction, cash_box_id, payment_method, amount, currency, status, gateway_status, notes, recorded_by, created_at)
       VALUES (?, ?, 'INBOUND', ?, 'CASH', ?, ?, ?, 'NOT_APPLICABLE', 'تحصيل اختبار', ?, ?)`
    )
    .run(
      ids.pid, `PAY-T-${paySeq}`, ids.cashBoxId('CB-FD'), opts.amount, opts.currency || 'EGP',
      opts.status || 'APPROVED', ids.userId('reception'), `${opts.date} 10:00:00`
    );
}

let posSeq = 0;
function plantBuffet(ids: Ids, opts: { date: string; total: number; status?: string }) {
  posSeq += 1;
  ids.db
    .prepare(
      `INSERT INTO pos_orders (property_id, order_number, order_type, subtotal, total_amount, payment_status, created_at)
       VALUES (?, ?, 'WALK_IN', ?, ?, ?, ?)`
    )
    .run(ids.pid, `POS-T-${posSeq}`, opts.total, opts.total, opts.status || 'PAID_DIRECT', `${opts.date} 12:00:00`);
}

let laundrySeq = 0;
function plantLaundry(ids: Ids, opts: { date: string; total: number; status?: string }) {
  laundrySeq += 1;
  ids.db
    .prepare(
      `INSERT INTO laundry_orders (property_id, order_number, received_date, expected_delivery_date, status, total_amount, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(ids.pid, `LND-T-${laundrySeq}`, opts.date, opts.date, opts.status || 'RECEIVED', opts.total, `${opts.date} 11:00:00`);
}

let tourSeq = 0;
function plantTour(ids: Ids, opts: { date: string; total: number; status?: string }) {
  tourSeq += 1;
  ids.db
    .prepare(
      `INSERT INTO tour_bookings (property_id, tour_booking_number, tour_id, tour_date, customer_name, total_amount, status)
       VALUES (?, ?, ?, ?, 'ضيف اختبار', ?, ?)`
    )
    .run(ids.pid, `TOUR-T-${tourSeq}`, ids.tourId(), opts.date, opts.total, opts.status || 'CONFIRMED');
}

let bookingSeq = 0;
function plantBooking(ids: Ids, opts: { guestNameAr: string; schedule?: 'FULL' | 'DEPOSIT_BALANCE' | 'PER_DAY' }): number {
  bookingSeq += 1;
  const row = ids.db
    .prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, payment_schedule, created_by)
       VALUES (?, ?, ?, 'CONFIRMED', 'EGP', ?, ?)`
    )
    .run(ids.pid, `BK-T-${bookingSeq}`, ids.guestId(opts.guestNameAr), opts.schedule || 'FULL', ids.userId('admin'));
  return Number(row.lastInsertRowid);
}

let staySeq = 0;
/**
 * Stay at the room type's base rate (nightly = base_rate), so the
 * odd-price alert (deviation > 25% from base) never fires on a planted
 * stay. Total = base_rate x nights. collection_mode is
 * PROPERTY_COLLECTED — the computeCollections monitor only ever sees
 * property-collected stays (the column defaults to CHANNEL_COLLECTED,
 * which the monitor excludes).
 */
function plantStayAtBase(
  ids: Ids,
  bookingId: number,
  opts: { room: string; checkIn: string; checkOut: string; status?: 'CONFIRMED' | 'CHECKED_IN' }
): { total: number; nights: number; stayId: number; base: number } {
  staySeq += 1;
  const room = ids.roomInfo(opts.room);
  const base = ids.roomBaseRate(opts.room);
  const nights = Math.round((new Date(opts.checkOut).getTime() - new Date(opts.checkIn).getTime()) / 86400000);
  const total = roundMoney(base * nights);
  const row = ids.db
    .prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, adults, nightly_rate, subtotal_room, total_room_amount, status, collection_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'PROPERTY_COLLECTED')`
    )
    .run(ids.pid, bookingId, `STAY-T-${staySeq}`, room.id, room.room_type_id, opts.checkIn, opts.checkOut, base, total, total, opts.status || 'CHECKED_IN');
  return { total, nights, stayId: Number(row.lastInsertRowid), base };
}

/**
 * Post the stay's room amount to the folio (charge_type ROOM, status
 * POSTED by default) — exactly what the seed does for its CHECKED_IN
 * stays. Without it the booking financial summary sees a 0 room
 * total and the collections monitor caps every due to 0, so a
 * planted PER_DAY stay would show no overdue at all.
 */
function plantFolioRoomCharge(
  ids: Ids,
  opts: { bookingId: number; stayId: number; guestNameAr: string; room: string; nights: number; nightly: number; total: number; date: string }
) {
  ids.db
    .prepare(
      `INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id, description, quantity, unit_price, tax_amount, total_amount, charge_date, created_by)
       VALUES (?, ?, ?, ?, 'ROOM', 'RESERVATIONS', ?, ?, ?, ?, 0, ?, ?, ?)`
    )
    .run(
      ids.pid, opts.bookingId, opts.stayId, ids.guestId(opts.guestNameAr), String(opts.stayId),
      `إقامة غرفة ${opts.room} (${opts.nights} ليالٍ)`, opts.nights, opts.nightly, opts.total, opts.date, ids.userId('reception')
    );
}

/** Mark a room DIRTY with an open cleaning task created N days ago (Cairo noon, like the alerts tests). */
function plantDirtyRoom(ids: Ids, opts: { room: string; daysAgo: number; today: string }) {
  const room = ids.roomInfo(opts.room);
  ids.db.prepare(`UPDATE rooms SET hk_status = 'DIRTY' WHERE id = ?`).run(room.id);
  ids.db
    .prepare(
      `INSERT INTO housekeeping_tasks (property_id, room_id, task_type, status, created_at, work_date, priority)
       VALUES (?, ?, 'CHECKOUT_CLEAN', 'PENDING', ?, ?, 'MEDIUM')`
    )
    .run(ids.pid, room.id, `${addDaysISO(opts.today, -opts.daysAgo)} 10:00:00`, opts.today);
}

// ---------------------------------------------------------------- detection

test('detection: weekly digest, all metrics', () => {
  const d = detectIntent('ملخص الأسبوع؟');
  assert.equal(d.intent, 'week_digest');
  assert.equal(d.weekMetric, 'all');
  assert.equal(d.weekOffset, 0);
});

test('detection: weekly digest phrasing', () => {
  const d = detectIntent('الأسبوع ده عامل إزاي؟');
  assert.equal(d.intent, 'week_digest');
  assert.equal(d.weekMetric, 'all');
});

test('detection: previous-week digest', () => {
  const d = detectIntent('ملخص الأسبوع اللي فات');
  assert.equal(d.intent, 'week_digest');
  assert.equal(d.weekOffset, -1);
});

test('detection: single metric — revenue', () => {
  const d = detectIntent('إيرادات الأسبوع ده كام؟');
  assert.equal(d.intent, 'week_digest');
  assert.equal(d.weekMetric, 'revenue');
});

test('detection: single metric — occupancy', () => {
  const d = detectIntent('إشغال الأسبوع ده');
  assert.equal(d.intent, 'week_digest');
  assert.equal(d.weekMetric, 'occupancy');
});

test('detection: buffet sales this week is a digest, not fb_sales_today', () => {
  const d = detectIntent('مبيعات البوفيه الأسبوع ده؟');
  assert.equal(d.intent, 'week_digest');
  assert.equal(d.weekMetric, 'buffet');
});

test('detection: revenue + expenses this week is a digest, not this month P&L', () => {
  const d = detectIntent('إيرادات ومصروفات الأسبوع ده');
  assert.equal(d.intent, 'week_digest');
  assert.equal(d.weekMetric, 'all');
});

test('detection: biggest expense this week is a digest', () => {
  const d = detectIntent('أكبر مصروف الأسبوع ده');
  assert.equal(d.intent, 'week_digest');
  assert.equal(d.weekMetric, 'expenses');
});

test('detection: laundry and tours this week are digest metrics', () => {
  assert.equal(detectIntent('غسيل الأسبوع ده كام؟').intent, 'week_digest');
  assert.equal(detectIntent('غسيل الأسبوع ده كام؟').weekMetric, 'laundry');
  assert.equal(detectIntent('رحلات الأسبوع ده كام؟').intent, 'week_digest');
  assert.equal(detectIntent('رحلات الأسبوع ده كام؟').weekMetric, 'tours');
});

test('detection: compare with last week', () => {
  const d = detectIntent('مقارنة بالأسبوع اللي فات');
  assert.equal(d.intent, 'week_compare');
  assert.equal(d.weekMetric, 'all');
});

test('detection: compare phrasings', () => {
  assert.equal(detectIntent('الأسبوع ده مقابل الأسبوع اللي فات').intent, 'week_compare');
  assert.equal(detectIntent('الأسبوع ده زاد عن اللي فات؟').intent, 'week_compare');
});

test('detection: forecast words stay cash-flow, never a digest', () => {
  assert.equal(detectIntent('التحصيلات المتوقعة الأسبوع ده؟').intent, 'cashflow_collections');
  assert.equal(detectIntent('المصروفات المتوقعة الأسبوع الجاي؟').intent, 'cashflow_outflows');
  assert.equal(detectIntent('الفلوس هتكفي الأسبوع الجاي؟').intent, 'cashflow_forecast');
});

test('detection: collections this week is a digest, not a forecast', () => {
  const d = detectIntent('تحصيلات الأسبوع ده كام؟');
  assert.equal(d.intent, 'week_digest');
  assert.equal(d.weekMetric, 'collections');
});

test('detection: next week is a forecast, never a digest', () => {
  assert.equal(detectIntent('إشغال الأسبوع الجاي؟').intent, 'forecast_occupancy');
  assert.equal(detectIntent('الفلوس هتكفي الأسبوع الجاي؟').intent, 'cashflow_forecast');
  const d = detectIntent('ملخص الأسبوع الجاي؟');
  assert.notEqual(d.intent, 'week_digest');
  assert.notEqual(d.intent, 'week_compare');
});

test('detection: exclusions — booking, shift, morning briefing, empty nights', () => {
  assert.notEqual(detectIntent('حجز أحمد في الأسبوع ده').intent, 'week_digest');
  assert.notEqual(detectIntent('مين في الوردية الأسبوع ده؟').intent, 'week_digest');
  assert.notEqual(detectIntent('صيانة الأسبوع ده').intent, 'week_digest');
  assert.equal(detectIntent('ملخص الصباح').intent, 'morning_summary');
  // Empty nights this week stay a forecast/availability question —
  // the 0c10 empty-nights line deliberately has NO digest guard.
  assert.equal(detectIntent('فيه ليالي فاضية الأسبوع ده؟').intent, 'forecast_empty_nights');
});

// ---------------------------------------------------------------- baseline

test('baseline: seed-only digest matches the DB seed rows', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const ids = seedIds();
    const { curStart, curEnd, prevStart, prevEnd } = await weekRange(ids);
    const seedCur = seedWeekBaseline(ids, curStart, curEnd);
    const seedPrev = seedWeekBaseline(ids, prevStart, prevEnd);
    assert.equal(seedPrev.roomNights, 0, 'previous week must be clean in the seed');
    assert.equal(seedPrev.biggestBooking, null);
    assert.equal(seedPrev.vip.length, 0);

    const res = await ask(api, token, 'ملخص الأسبوع؟');
    assert.equal(res.intent, 'week_digest');
    assert.equal(res.refused, false);
    const rich = res.rich;
    assert.equal(rich.kind, 'weekly_digest');
    assert.equal(rich.section, 'digest');
    assert.equal(rich.metric, 'all');
    assert.equal(rich.week.weekStart, curStart);
    assert.equal(rich.week.weekEnd, curEnd);
    assert.equal(rich.week.revenue, 0);
    assert.equal(rich.week.expense, 0);
    assert.equal(rich.week.netIncome, 0);
    assert.equal(rich.week.collections, 0);
    assert.equal(rich.week.buffetSales, 0);
    assert.equal(rich.week.laundrySales, 0);
    assert.equal(rich.week.toursSales, 0);
    assert.equal(rich.week.roomNights, seedCur.roomNights);
    assert.equal(rich.week.occupancyPct, seedCur.occupancyPct);
    assert.equal(rich.week.hasData, seedCur.roomNights > 0);
    if (seedCur.biggestBooking) {
      assert.equal(rich.biggestBooking.bookingNumber, seedCur.biggestBooking.bookingNumber);
      assert.equal(rich.biggestBooking.total, seedCur.biggestBooking.total);
    } else {
      assert.equal(rich.biggestBooking, null);
    }
    assert.equal(rich.biggestExpense, null);
    assert.equal(rich.overdueTotal, 0);
    assert.equal(rich.overdueCount, 0);
    assert.equal(rich.vipArrivals.length, seedCur.vip.length);
    for (const v of seedCur.vip) {
      assert.ok(
        rich.vipArrivals.some((a: any) => a.guestName === v.guestName && a.vipLevel === v.vipLevel),
        `VIP arrival ${v.guestName} (${v.vipLevel}) must be listed`
      );
    }
    assert.equal(rich.alertsTotal, 0);
    assert.equal(rich.alerts.length, 0);
    assertNoPiiOrSalary(res.answer);
    assert.doesNotMatch(JSON.stringify(rich), /\d{14}/, 'rich payload must not contain a national ID');
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- scenario A

test('scenario A: compare, both weeks planted — hand-computed figures and deltas', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const ids = seedIds();
    const { curStart, curEnd, prevStart } = await weekRange(ids);
    const seedCur = seedWeekBaseline(ids, curStart, curEnd);
    const totalRooms = ids.totalRooms;

    // Current week (seed baseline + planted).
    plantJournal(ids, { date: addDaysISO(curStart, 2), revenue: 10000 });
    plantJournal(ids, { date: addDaysISO(curStart, 3), expense: 2000 });
    plantJournal(ids, { date: addDaysISO(curStart, 2), revenue: 9999, status: 'DRAFT' });
    plantPayment(ids, { date: addDaysISO(curStart, 3), amount: 9000 });
    plantPayment(ids, { date: addDaysISO(curStart, 4), amount: 2000, status: 'PENDING_APPROVAL' });
    plantBuffet(ids, { date: addDaysISO(curStart, 4), total: 4500 });
    plantBuffet(ids, { date: addDaysISO(curStart, 5), total: 9999, status: 'VOIDED' });
    plantLaundry(ids, { date: addDaysISO(curStart, 2), total: 300 });
    plantLaundry(ids, { date: addDaysISO(curStart, 3), total: 9999, status: 'CANCELLED' });
    plantTour(ids, { date: addDaysISO(curStart, 3), total: 1200 });
    plantTour(ids, { date: addDaysISO(curStart, 4), total: 9999, status: 'CANCELLED' });
    const bkA = plantBooking(ids, { guestNameAr: 'Elena Rostova' });
    const stayA = plantStayAtBase(ids, bkA, { room: '104', checkIn: addDaysISO(curStart, 2), checkOut: addDaysISO(curStart, 4) });

    // Previous week (planted only — the seed is clean there).
    plantJournal(ids, { date: addDaysISO(prevStart, 2), revenue: 6000 });
    plantJournal(ids, { date: addDaysISO(prevStart, 3), expense: 1000 });
    plantPayment(ids, { date: addDaysISO(prevStart, 3), amount: 7000 });
    plantBuffet(ids, { date: addDaysISO(prevStart, 4), total: 3000 });
    plantLaundry(ids, { date: addDaysISO(prevStart, 2), total: 200 });
    plantTour(ids, { date: addDaysISO(prevStart, 3), total: 800 });
    const bkB = plantBooking(ids, { guestNameAr: 'Elena Rostova' });
    const stayB = plantStayAtBase(ids, bkB, { room: '203', checkIn: addDaysISO(prevStart, 2), checkOut: addDaysISO(prevStart, 5) });

    const curNights = seedCur.roomNights + stayA.nights;
    const prevNights = stayB.nights;
    const curOcc = roundMoney((curNights / (totalRooms * 7)) * 100);
    const prevOcc = roundMoney((prevNights / (totalRooms * 7)) * 100);

    const res = await ask(api, token, 'مقارنة بالأسبوع اللي فات');
    assert.equal(res.intent, 'week_compare');
    assert.equal(res.refused, false);
    const rich = res.rich;
    assert.equal(rich.kind, 'weekly_digest');
    assert.equal(rich.section, 'compare');
    // Current week = seed + planted (DRAFT / PENDING / VOIDED /
    // CANCELLED rows must NOT move any figure).
    assert.equal(rich.week.revenue, 10000);
    assert.equal(rich.week.expense, 2000);
    assert.equal(rich.week.netIncome, 8000);
    assert.equal(rich.week.collections, 9000);
    assert.equal(rich.week.buffetSales, 4500);
    assert.equal(rich.week.laundrySales, 300);
    assert.equal(rich.week.toursSales, 1200);
    assert.equal(rich.week.roomNights, curNights);
    assert.equal(rich.week.occupancyPct, curOcc);
    assert.equal(rich.week.hasData, true);
    // Previous week = planted only.
    assert.equal(rich.prevWeek.revenue, 6000);
    assert.equal(rich.prevWeek.expense, 1000);
    assert.equal(rich.prevWeek.netIncome, 5000);
    assert.equal(rich.prevWeek.collections, 7000);
    assert.equal(rich.prevWeek.buffetSales, 3000);
    assert.equal(rich.prevWeek.laundrySales, 200);
    assert.equal(rich.prevWeek.toursSales, 800);
    assert.equal(rich.prevWeek.roomNights, prevNights);
    assert.equal(rich.prevWeek.occupancyPct, prevOcc);
    assert.equal(rich.prevWeek.hasData, true);
    // Deltas, hand-computed.
    const delta = (key: string) => rich.deltas.find((d: any) => d.key === key);
    assert.deepEqual(
      [delta('revenue').delta, delta('revenue').pct],
      [4000, 66.67]
    );
    assert.deepEqual([delta('expenses').delta, delta('expenses').pct], [1000, 100]);
    assert.deepEqual([delta('profit').delta, delta('profit').pct], [3000, 60]);
    assert.deepEqual([delta('collections').delta, delta('collections').pct], [2000, 28.57]);
    assert.deepEqual([delta('buffet').delta, delta('buffet').pct], [1500, 50]);
    assert.deepEqual([delta('laundry').delta, delta('laundry').pct], [100, 50]);
    assert.deepEqual([delta('tours').delta, delta('tours').pct], [400, 50]);
    assert.equal(delta('occupancy').points, true);
    assert.equal(delta('occupancy').pct, null);
    assert.equal(delta('occupancy').delta, roundMoney(curOcc - prevOcc));
    // Notables: biggest booking is still the seed BK-2026-0002
    // (7,800 > planted 5,200); biggest expense is the 5201 account.
    assert.equal(rich.biggestBooking.bookingNumber, 'BK-2026-0002');
    assert.equal(rich.biggestBooking.total, 7800);
    assert.equal(rich.biggestExpense.accountCode, '5201');
    assert.equal(rich.biggestExpense.accountTotal, 2000);
    assert.equal(rich.biggestExpense.topLine.amount, 2000);
    assert.equal(rich.overdueTotal, 0);
    assert.equal(rich.overdueCount, 0);
    assert.equal(rich.vipArrivals.length, seedCur.vip.length);
    assert.equal(rich.alertsTotal, 0);
    assertNoPiiOrSalary(res.answer);
    assert.match(res.answer, /10,000\.00/);
    assert.match(res.answer, /\+66\.67%/);
    assert.match(res.answer, /\+4,000\.00/);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- scenario B

test('scenario B: previous week empty — honest no-data, no deltas', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const ids = seedIds();
    const { curStart, prevStart } = await weekRange(ids);

    plantJournal(ids, { date: addDaysISO(curStart, 2), revenue: 10000 });
    plantJournal(ids, { date: addDaysISO(curStart, 3), expense: 2000 });
    plantPayment(ids, { date: addDaysISO(curStart, 3), amount: 9000 });
    plantBuffet(ids, { date: addDaysISO(curStart, 4), total: 4500 });

    // Previous-week digest: nothing at all.
    const prevRes = await ask(api, token, 'ملخص الأسبوع اللي فات');
    assert.equal(prevRes.intent, 'week_digest');
    assert.equal(prevRes.rich.week.weekStart, prevStart);
    assert.equal(prevRes.rich.week.hasData, false);
    assert.equal(prevRes.rich.week.revenue, 0);
    assert.equal(prevRes.rich.week.roomNights, 0);
    assert.match(prevRes.answer, /مفيش بيانات/);
    assertNoPiiOrSalary(prevRes.answer);

    // Compare: current figures, no delta/percentage anywhere.
    const res = await ask(api, token, 'مقارنة بالأسبوع اللي فات');
    assert.equal(res.intent, 'week_compare');
    assert.equal(res.rich.week.revenue, 10000);
    assert.equal(res.rich.week.netIncome, 8000);
    assert.equal(res.rich.prevWeek.hasData, false);
    for (const d of res.rich.deltas) {
      assert.equal(d.delta, 0, `delta for ${d.key} must be zeroed when a week has no data`);
      assert.equal(d.pct, null, `pct for ${d.key} must be null when a week has no data`);
    }
    assert.match(res.answer, /مفيش بيانات عن أسبوع/);
    // No delta anywhere: the occupancy line still shows the current
    // week's own percentage (that is a figure, not a delta), but no
    // «الفرق» line may appear.
    assert.doesNotMatch(res.answer, /الفرق/);
    assertNoPiiOrSalary(res.answer);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- scenario C

test('scenario C: previous week expense-only — no percentage when prev is zero or negative', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const ids = seedIds();
    const { curStart, prevStart } = await weekRange(ids);

    plantJournal(ids, { date: addDaysISO(prevStart, 2), expense: 1000 });
    plantJournal(ids, { date: addDaysISO(curStart, 2), revenue: 10000 });
    plantJournal(ids, { date: addDaysISO(curStart, 3), expense: 2000 });

    const res = await ask(api, token, 'مقارنة بالأسبوع اللي فات');
    assert.equal(res.intent, 'week_compare');
    const rich = res.rich;
    assert.equal(rich.prevWeek.hasData, true, 'expense-only week still has data');
    assert.equal(rich.prevWeek.revenue, 0);
    assert.equal(rich.prevWeek.expense, 1000);
    assert.equal(rich.prevWeek.netIncome, -1000);
    const delta = (key: string) => rich.deltas.find((d: any) => d.key === key);
    assert.equal(delta('revenue').delta, 10000);
    assert.equal(delta('revenue').pct, null);
    assert.match(delta('revenue').pctNote, /كان صفر/);
    assert.equal(delta('profit').delta, 9000);
    assert.equal(delta('profit').pct, null);
    assert.match(delta('profit').pctNote, /بالسالب/);
    assert.deepEqual([delta('expenses').delta, delta('expenses').pct], [1000, 100]);
    assert.match(res.answer, /مفيش نسبة/);
    assert.match(res.answer, /النسبة مش معبّرة/);
    assertNoPiiOrSalary(res.answer);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- scenario D

test('scenario D: overdue, unconverted currency, dirty-room anomaly, notables', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const ids = seedIds();
    const { today, curStart, curEnd } = await weekRange(ids);
    const seedCur = seedWeekBaseline(ids, curStart, curEnd);
    const base102 = ids.roomBaseRate('102');

    plantJournal(ids, { date: addDaysISO(curStart, 2), revenue: 10000 });
    plantJournal(ids, { date: addDaysISO(curStart, 3), expense: 2000 });
    plantPayment(ids, { date: addDaysISO(curStart, 3), amount: 9000 });
    // USD with NO stored rate — excluded, named, never added 1:1.
    plantPayment(ids, { date: addDaysISO(curStart, 3), amount: 100, currency: 'USD' });
    // PER_DAY booking, checked in 3 days ago, 4 nights at base rate:
    // 3 past installments overdue (3 x base), today's is due today.
    // The room amount must be POSTED to the folio, or the booking
    // financial summary (and the overdue cap) sees a 0 due.
    const bkPerDay = plantBooking(ids, { guestNameAr: 'Elena Rostova', schedule: 'PER_DAY' });
    const stayPerDay = plantStayAtBase(ids, bkPerDay, {
      room: '102',
      checkIn: addDaysISO(today, -3),
      checkOut: addDaysISO(today, 1),
      status: 'CHECKED_IN'
    });
    plantFolioRoomCharge(ids, {
      bookingId: bkPerDay,
      stayId: stayPerDay.stayId,
      guestNameAr: 'Elena Rostova',
      room: '102',
      nights: stayPerDay.nights,
      nightly: stayPerDay.base,
      total: stayPerDay.total,
      date: addDaysISO(today, -3)
    });
    // Dirty room, task 5 days old.
    plantDirtyRoom(ids, { room: '301', daysAgo: 5, today });

    const res = await ask(api, token, 'ملخص الأسبوع؟');
    assert.equal(res.intent, 'week_digest');
    const rich = res.rich;
    assert.equal(rich.week.revenue, 10000);
    assert.equal(rich.week.expense, 2000);
    assert.equal(rich.week.netIncome, 8000);
    assert.equal(rich.week.collections, 9000, 'the USD 100 must NOT be added 1:1');
    assert.deepEqual(rich.week.unconvertedCurrencies, ['USD']);
    assert.deepEqual(rich.unconvertedCurrencies, ['USD']);
    assert.match(res.answer, /USD/);
    // Overdue: 3 past nights x 1,800 = 5,400 on one booking.
    assert.equal(rich.overdueTotal, roundMoney(3 * base102));
    assert.equal(rich.overdueCount, 1);
    assert.match(res.answer, /5,400\.00/);
    // Notables: biggest booking is still the seed BK-2026-0002
    // (7,800 > PER_DAY 7,200); biggest expense 5201, 2,000.
    assert.equal(rich.biggestBooking.bookingNumber, 'BK-2026-0002');
    assert.equal(rich.biggestBooking.total, 7800);
    assert.equal(rich.biggestExpense.accountCode, '5201');
    assert.equal(rich.biggestExpense.accountTotal, 2000);
    // VIP arrivals = seed 2 (the PER_DAY guest is STANDARD Elena).
    assert.equal(rich.vipArrivals.length, seedCur.vip.length);
    // Anomalies: exactly the dirty room.
    assert.equal(rich.alertsTotal, 1);
    assert.equal(rich.alerts.length, 1);
    assert.equal(rich.alerts[0].rule, 'dirty_room');
    assert.match(rich.alerts[0].title, /متسخة/);
    assertNoPiiOrSalary(res.answer);
    assert.doesNotMatch(JSON.stringify(rich), /\d{14}/);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- gate

test('gate: receptionist (no accounting.view) is refused with no figures', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'reception');
    const ids = seedIds();
    const { curStart } = await weekRange(ids);
    plantJournal(ids, { date: addDaysISO(curStart, 2), revenue: 10000 });

    const res = await ask(api, token, 'ملخص الأسبوع؟');
    assert.equal(res.intent, 'week_digest');
    assert.equal(res.refused, true);
    assert.equal(res.rich, null);
    assert.doesNotMatch(res.answer, /10,000\.00/);
    assert.doesNotMatch(res.answer, /ملخص الأسبوع \(/);

    const cmp = await ask(api, token, 'مقارنة بالأسبوع اللي فات');
    assert.equal(cmp.intent, 'week_compare');
    assert.equal(cmp.refused, true);
    assert.equal(cmp.rich, null);
  } finally {
    await close();
  }
});

test('single metric: revenue only — no other metric line', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const ids = seedIds();
    const { curStart } = await weekRange(ids);
    plantJournal(ids, { date: addDaysISO(curStart, 2), revenue: 10000 });
    plantJournal(ids, { date: addDaysISO(curStart, 3), expense: 2000 });

    const res = await ask(api, token, 'إيرادات الأسبوع ده كام؟');
    assert.equal(res.intent, 'week_digest');
    assert.equal(res.rich.metric, 'revenue');
    assert.equal(res.rich.week.revenue, 10000);
    assert.match(res.answer, /الإيرادات: 10,000\.00/);
    assert.doesNotMatch(res.answer, /المصروفات/);
    assert.doesNotMatch(res.answer, /صافي الربح/);
    assert.doesNotMatch(res.answer, /أبرز ما في الأسبوع/);
    assertNoPiiOrSalary(res.answer);
  } finally {
    await close();
  }
});
