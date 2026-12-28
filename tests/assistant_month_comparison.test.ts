import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { getDb as getAsyncDb } from '../server/db/database.ts';
import { detectIntent } from '../server/services/assistantService.ts';
import { getMonthFigures } from '../server/services/monthComparisonAssistantService.ts';
import { prevMonth } from '../server/services/deeperMoneyAssistantService.ts';
import { getMonthlyPnL } from '../server/services/accountingService.ts';
import { getReportsData } from '../server/services/reportsService.ts';
import { formatDateISO } from '../server/utils/crypto.ts';

/**
 * AI month-over-month comparison acceptance tests (wave-3 item 18).
 *
 * READ-ONLY. The assistant never posts, approves or moves money; never
 * changes a price or a booking. It reads the LIVE data — the same
 * sources as the Reports/GL pages (journals for revenue/expenses/
 * profit, stays for occupancy, APPROVED payments for collections,
 * pos_orders for buffet sales) — and answers this month vs last
 * month (each metric with both figures, absolute difference and
 * percentage change), named-month comparisons, and the best/worst
 * month in a range by revenue.
 *
 * Gate: accounting.view — the same gate as the monthly-P&L endpoint
 * (GET /accounting/monthly-pnl) and the deeper-money answers. Seed
 * holders: SYSTEM_ADMIN, HOTEL_MANAGER, ACCOUNTING_MANAGER,
 * ACCOUNTANT. Receptionists / storekeepers (reports.view only) are
 * refused with no figures.
 *
 * Seed baseline (verified from server/db/seed.ts — today 2026-12-09):
 * - 15 active rooms. December 2026 carries 3 seed stays (room 101
 *   Dec 8→12, 5,400; room 202 Dec 9→12, 7,800; room 201 Dec 7→9,
 *   5,200) = 9 room nights, occupancy 9/(15x31) = 1.94%. November
 *   and October 2026 carry NO seed stays, journals, payments or
 *   buffet orders — clean months, so planted figures there are exact.
 * - The opening journal JE-OPEN-001 (2026-01-01, 503,000) has
 *   ASSET/EQUITY lines only — no REVENUE/EXPENSE lines, so it never
 *   affects any monthly P&L.
 * - The one seed payment (PAY-2026-0001, 2,000 EGP) is
 *   PENDING_APPROVAL — never counts as collected. No seed pos_orders.
 * - Seed salaries 9500/7800/8500/7500 asserted absent everywhere.
 *
 * Planted scenario A — November vs October 2026 (clean months):
 * - November: revenue 6,000, expense 1,000 (profit 5,000);
 *   collections 7,000 EGP APPROVED; buffet 3,000; stays room 102
 *   Nov 10→14 (4 nights) + room 103 Nov 20→23 (3 nights) = 7 nights,
 *   occupancy 7/(15x30) = 1.56%. Also planted and EXCLUDED: a DRAFT
 *   revenue journal 9,999, a PENDING_APPROVAL payment 2,000, a
 *   VOIDED buffet order 9,999 — none of them may move any figure.
 * - October: revenue 4,000, expense 800 (profit 3,200); collections
 *   5,000; buffet 2,000; stay room 102 Oct 5→7 (2 nights),
 *   occupancy 2/(15x31) = 0.43% (October has 31 days).
 * - Deltas (Nov − Oct): revenue +2,000 (+50.00%); expenses +200
 *   (+25.00%); profit +1,800 (+56.25%); occupancy +1.13 points;
 *   collections +2,000 (+40.00%); buffet +1,000 (+50.00%).
 *
 * Planted scenario B — December vs November, November empty:
 * - December: revenue 10,000, expense 2,000 (profit 8,000);
 *   collections 9,000; buffet 4,500; occupancy = seed 9 nights =
 *   1.94%. November: nothing planted, nothing in the seed.
 * - The answer must say «مفيش بيانات عن نوفمبر 2026» and show
 *   December's figures with NO delta/percentage.
 *
 * Planted scenario C — previous month zero WITH data:
 * - November: expense 1,000 only (revenue 0, profit −1,000).
 * - December: revenue 10,000, expense 2,000 (profit 8,000).
 * - Revenue delta +10,000 with NO percentage («مفيش نسبة — نوفمبر
 *   2026 كان صفر»); profit delta +9,000 with NO percentage
 *   («النسبة مش معبّرة — نوفمبر 2026 كان بالسالب»); expenses
 *   +1,000 (+100.00%).
 *
 * Planted scenario D — best/worst (revenue journals):
 * - 2026-07: 1,000; 2026-08: 5,000; 2026-09: 12,000; 2026-10:
 *   3,000; 2026-11: 7,000; 2026-12: 9,000.
 * - Best in the last 6 months = سبتمبر 2026 (12,000); worst =
 *   يوليو 2026 (1,000). Best in 2026 = سبتمبر 2026 (only Jul–Dec
 *   have data; Jan–Jun and the opening-journal month are excluded).
 * - Best by occupancy in the last 6 months = ديسمبر 2026 (seed
 *   stays, 1.94%; every other planted month is 0%).
 *
 * Privacy: no salary ever appears (seed salaries asserted absent),
 * no national ID number, dates are month labels only.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-monthcmp-${Date.now()}-${bootN}.db`);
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

/** No national ID, no salary word/figure. */
function assertNoPiiOrSalary(answer: string) {
  assert.doesNotMatch(answer, /\d{14}/, `answer must not contain a national ID number: ${answer}`);
  assert.doesNotMatch(answer, /مرتب|راتب|صافي الراتب/, `answer must not mention salaries: ${answer}`);
  assert.doesNotMatch(answer, /9,?500|7,?800|8,?500|7,?500/, `answer must not contain a seed salary figure: ${answer}`);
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
  const bookingId = Number(
    (db.prepare('SELECT id FROM bookings WHERE property_id = ? ORDER BY id LIMIT 1').get(pid) as { id: number }).id
  );
  const roomInfo = (roomNumber: string) =>
    db.prepare('SELECT id, room_type_id FROM rooms WHERE room_number = ? AND property_id = ?').get(roomNumber, pid) as {
      id: number;
      room_type_id: number;
    };
  return { db, pid, accountId, userId, cashBoxId, bookingId, roomInfo };
}

type Ids = ReturnType<typeof seedIds>;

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
         VALUES (?, ?, ?, 'ACCOUNTING', 'TEST', 'قيد اختبار مقارنة شهرية', ?, ?, ?, ?, ?)`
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
         VALUES (?, ?, ?, 'ACCOUNTING', 'TEST', 'قيد اختبار مقارنة شهرية', ?, ?, ?, ?, ?)`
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

let staySeq = 0;
function plantStay(ids: Ids, opts: { room: string; checkIn: string; checkOut: string; total: number }) {
  staySeq += 1;
  const room = ids.roomInfo(opts.room);
  const nights = Math.round((new Date(opts.checkOut).getTime() - new Date(opts.checkIn).getTime()) / 86400000);
  ids.db
    .prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, adults, nightly_rate, subtotal_room, total_room_amount, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'CHECKED_IN')`
    )
    .run(ids.pid, ids.bookingId, `STAY-T-${staySeq}`, room.id, room.room_type_id, opts.checkIn, opts.checkOut, opts.total / nights, opts.total, opts.total);
}

/** Scenario A — November vs October 2026 (clean months, exact figures). */
function plantNovOct(ids: Ids) {
  plantJournal(ids, { date: '2026-11-15', revenue: 6000 });
  plantJournal(ids, { date: '2026-11-16', expense: 1000 });
  plantPayment(ids, { date: '2026-11-15', amount: 7000 });
  plantPayment(ids, { date: '2026-11-20', amount: 2000, status: 'PENDING_APPROVAL' });
  plantBuffet(ids, { date: '2026-11-18', total: 3000 });
  plantBuffet(ids, { date: '2026-11-19', total: 9999, status: 'VOIDED' });
  plantJournal(ids, { date: '2026-11-17', revenue: 9999, status: 'DRAFT' });
  plantStay(ids, { room: '102', checkIn: '2026-11-10', checkOut: '2026-11-14', total: 4000 });
  plantStay(ids, { room: '103', checkIn: '2026-11-20', checkOut: '2026-11-23', total: 3000 });
  plantJournal(ids, { date: '2026-10-15', revenue: 4000 });
  plantJournal(ids, { date: '2026-10-16', expense: 800 });
  plantPayment(ids, { date: '2026-10-15', amount: 5000 });
  plantBuffet(ids, { date: '2026-10-18', total: 2000 });
  plantStay(ids, { room: '102', checkIn: '2026-10-05', checkOut: '2026-10-07', total: 2000 });
}

/** Scenario B — December has figures, November empty. */
function plantDecVsEmptyNov(ids: Ids) {
  plantJournal(ids, { date: '2026-12-05', revenue: 10000 });
  plantJournal(ids, { date: '2026-12-06', expense: 2000 });
  plantPayment(ids, { date: '2026-12-05', amount: 9000 });
  plantBuffet(ids, { date: '2026-12-07', total: 4500 });
}

/** Scenario C — November expense-only (revenue 0, profit −1,000). */
function plantDecVsExpenseOnlyNov(ids: Ids) {
  plantJournal(ids, { date: '2026-11-10', expense: 1000 });
  plantJournal(ids, { date: '2026-12-05', revenue: 10000 });
  plantJournal(ids, { date: '2026-12-06', expense: 2000 });
}

/** Scenario D — best/worst revenue ranking (Jul–Dec 2026). */
function plantSixMonths(ids: Ids) {
  const rev: Record<string, number> = {
    '2026-07': 1000,
    '2026-08': 5000,
    '2026-09': 12000,
    '2026-10': 3000,
    '2026-11': 7000,
    '2026-12': 9000
  };
  for (const [month, amount] of Object.entries(rev)) {
    plantJournal(ids, { date: `${month}-15`, revenue: amount });
  }
}

// ---------------------------------------------------------------- detection

test('detection: this month vs last month, all metrics', () => {
  const cur = formatDateISO().slice(0, 7);
  const d = detectIntent('الشهر ده مقابل الشهر اللي فات؟');
  assert.equal(d.intent, 'month_compare');
  assert.equal(d.monthA, cur);
  assert.equal(d.monthB, prevMonth(cur));
  assert.equal(d.monthMetric, 'all');
});

test('detection: revenue compare this month vs last month', () => {
  const cur = formatDateISO().slice(0, 7);
  const d = detectIntent('قارن إيرادات الشهر ده بالشهر اللي فات');
  assert.equal(d.intent, 'month_compare');
  assert.equal(d.monthA, cur);
  assert.equal(d.monthB, prevMonth(cur));
  assert.equal(d.monthMetric, 'revenue');
});

test('detection: named months November vs October', () => {
  const d = detectIntent('نوفمبر مقابل أكتوبر؟');
  assert.equal(d.intent, 'month_compare');
  assert.equal(d.monthA, '2026-11');
  assert.equal(d.monthB, '2026-10');
  assert.equal(d.monthMetric, 'all');
});

test('detection: buffet sales compare', () => {
  const d = detectIntent('مبيعات البوفيه الشهر ده مقابل اللي فات؟');
  assert.equal(d.intent, 'month_compare');
  assert.equal(d.monthMetric, 'buffet');
});

test('detection: collections compare', () => {
  const d = detectIntent('تحصيلات الشهر ده مقابل الشهر اللي فات؟');
  assert.equal(d.intent, 'month_compare');
  assert.equal(d.monthMetric, 'collections');
});

test('detection: occupancy named-month compare', () => {
  const d = detectIntent('إشغال نوفمبر مقابل أكتوبر؟');
  assert.equal(d.intent, 'month_compare');
  assert.equal(d.monthA, '2026-11');
  assert.equal(d.monthB, '2026-10');
  assert.equal(d.monthMetric, 'occupancy');
});

test('detection: single named month + change word compares against its previous month', () => {
  const d = detectIntent('إيرادات نوفمبر زادت؟');
  assert.equal(d.intent, 'month_compare');
  assert.equal(d.monthA, '2026-11');
  assert.equal(d.monthB, '2026-10');
  assert.equal(d.monthMetric, 'revenue');
});

test('detection: bare «قارن الشهرين» = current vs last', () => {
  const cur = formatDateISO().slice(0, 7);
  const d = detectIntent('قارن الشهرين');
  assert.equal(d.intent, 'month_compare');
  assert.equal(d.monthA, cur);
  assert.equal(d.monthB, prevMonth(cur));
});

test('detection: best month by revenue, default last 12 months', () => {
  const d = detectIntent('أحسن شهر في الإيرادات؟');
  assert.equal(d.intent, 'month_best');
  assert.equal(d.monthMetric, 'revenue');
  assert.equal(d.monthRange!.length, 12);
  assert.equal(d.monthRangeLabel, 'آخر 12 شهر');
});

test('detection: worst month in the last 6 months', () => {
  const cur = formatDateISO().slice(0, 7);
  const d = detectIntent('أسوأ شهر في آخر 6 شهور؟');
  assert.equal(d.intent, 'month_worst');
  assert.equal(d.monthRange!.length, 6);
  assert.equal(d.monthRange![0], prevMonth(prevMonth(prevMonth(prevMonth(prevMonth(cur))))));
  assert.equal(d.monthRange![5], cur);
  assert.equal(d.monthRangeLabel, 'آخر 6 شهور');
});

test('detection: best month in a named year', () => {
  const d = detectIntent('أحسن شهر في 2026؟');
  assert.equal(d.intent, 'month_best');
  assert.equal(d.monthRange!.length, 12);
  assert.equal(d.monthRange![0], '2026-01');
  assert.equal(d.monthRange![11], '2026-12');
  assert.equal(d.monthRangeLabel, 'سنة 2026');
});

test('detection: best month by occupancy in the last 6 months', () => {
  const d = detectIntent('أحسن شهر في الإشغال في آخر 6 شهور؟');
  assert.equal(d.intent, 'month_best');
  assert.equal(d.monthMetric, 'occupancy');
  assert.equal(d.monthRange!.length, 6);
});

test('detection negatives: single-month and other-owner phrasings stay theirs', () => {
  assert.equal(detectIntent('إيرادات الشهر ده كام؟').intent, 'money_pnl_detail');
  assert.equal(detectIntent('مبيعات البوفيه النهاردة كام؟').intent, 'fb_sales_today');
  assert.equal(detectIntent('أكبر مصروف الشهر ده إيه؟').intent, 'money_top_expense');
  assert.equal(detectIntent('أكبر مصروف في آخر 6 شهور؟').intent, 'money_top_expense');
  assert.equal(detectIntent('سعر غرفة 101 كام الليلة؟').intent, 'price_suggest');
  assert.equal(detectIntent('إيه الإشغال المتوقع الأسبوع الجاي؟').intent, 'forecast_occupancy');
  assert.equal(detectIntent('أرخص مورد للسكر؟').intent, 'purch_cheapest');
  assert.equal(detectIntent('تكلفة شاي حليب كام؟').intent, 'dish_cost');
  assert.equal(detectIntent('حصلنا كام النهاردة؟').intent, 'collected_today');
  // A single named month with no comparison word is NOT a comparison.
  assert.notEqual(detectIntent('إيرادات نوفمبر كام؟').intent, 'month_compare');
  // A bare «الشهر اللي فات» fragment is NOT a comparison.
  assert.notEqual(detectIntent('الشهر اللي فات').intent, 'month_compare');
  // A forecasting phrasing is NOT a comparison.
  assert.notEqual(detectIntent('توقع إيرادات الشهر الجاي؟').intent, 'month_compare');
});

// ---------------------------------------------------------------- live: compare

test('live: November vs October — exact figures, deltas and percentages', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantNovOct(seedIds());
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'نوفمبر مقابل أكتوبر؟');
    assert.equal(res.refused, false);
    const answer = String(res.answer);
    assertNoPiiOrSalary(answer);
    // Both figures per metric + delta + percentage, hand-computed.
    assert.match(answer, /الإيرادات: نوفمبر 2026 6,000\.00 EGP، أكتوبر 2026 4,000\.00 EGP — الفرق \+2,000\.00 EGP \(\+50\.00%\)/);
    assert.match(answer, /المصروفات: نوفمبر 2026 1,000\.00 EGP، أكتوبر 2026 800\.00 EGP — الفرق \+200\.00 EGP \(\+25\.00%\)/);
    assert.match(answer, /صافي الربح: نوفمبر 2026 5,000\.00 EGP، أكتوبر 2026 3,200\.00 EGP — الفرق \+1,800\.00 EGP \(\+56\.25%\)/);
    assert.match(answer, /الإشغال: نوفمبر 2026 1\.56% \(7 ليلة\)، أكتوبر 2026 0\.43% \(2 ليلة\) — الفرق \+1\.13 نقطة مئوية/);
    assert.match(answer, /التحصيلات: نوفمبر 2026 7,000\.00 EGP، أكتوبر 2026 5,000\.00 EGP — الفرق \+2,000\.00 EGP \(\+40\.00%\)/);
    assert.match(answer, /مبيعات البوفيه: نوفمبر 2026 3,000\.00 EGP، أكتوبر 2026 2,000\.00 EGP — الفرق \+1,000\.00 EGP \(\+50\.00%\)/);
    // The excluded plantings must not leak: no 9,999 anywhere.
    assert.doesNotMatch(answer, /9,999/);
    // Rich payload: exact month figures + exact deltas.
    const rich = res.rich;
    assert.equal(rich.kind, 'month_comparison');
    assert.equal(rich.section, 'compare');
    assert.equal(rich.a.month, '2026-11');
    assert.equal(rich.a.revenue, 6000);
    assert.equal(rich.a.expense, 1000);
    assert.equal(rich.a.netIncome, 5000);
    assert.equal(rich.a.collections, 7000);
    assert.equal(rich.a.buffetSales, 3000);
    assert.equal(rich.a.roomNights, 7);
    assert.equal(rich.a.occupancyPct, 1.56);
    assert.equal(rich.b.month, '2026-10');
    assert.equal(rich.b.revenue, 4000);
    assert.equal(rich.b.expense, 800);
    assert.equal(rich.b.netIncome, 3200);
    assert.equal(rich.b.collections, 5000);
    assert.equal(rich.b.buffetSales, 2000);
    assert.equal(rich.b.roomNights, 2);
    assert.equal(rich.b.occupancyPct, 0.43);
    const byKey = Object.fromEntries(rich.deltas.map((d: any) => [d.key, d]));
    assert.equal(byKey.revenue.delta, 2000);
    assert.equal(byKey.revenue.pct, 50);
    assert.equal(byKey.expenses.delta, 200);
    assert.equal(byKey.expenses.pct, 25);
    assert.equal(byKey.profit.delta, 1800);
    assert.equal(byKey.profit.pct, 56.25);
    assert.equal(byKey.occupancy.delta, 1.13);
    assert.equal(byKey.occupancy.points, true);
    assert.equal(byKey.collections.delta, 2000);
    assert.equal(byKey.collections.pct, 40);
    assert.equal(byKey.buffet.delta, 1000);
    assert.equal(byKey.buffet.pct, 50);
    assertNoPiiOrSalary(JSON.stringify(rich));
  } finally {
    await close();
  }
});

test('live: revenue-only compare shows one delta row', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantNovOct(seedIds());
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'قارن إيرادات نوفمبر بأكتوبر؟');
    assert.equal(res.refused, false);
    assert.equal(res.rich.deltas.length, 1);
    assert.equal(res.rich.deltas[0].key, 'revenue');
    assert.equal(res.rich.deltas[0].delta, 2000);
    assert.equal(res.rich.deltas[0].pct, 50);
    assert.match(String(res.answer), /الإيرادات:/);
    assert.doesNotMatch(String(res.answer), /المصروفات:|صافي الربح:|الإشغال:|التحصيلات:|مبيعات البوفيه:/);
  } finally {
    await close();
  }
});

test('live: this month vs last month when last month has no data', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantDecVsEmptyNov(seedIds());
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'الشهر ده مقابل الشهر اللي فات؟');
    assert.equal(res.refused, false);
    const answer = String(res.answer);
    assert.match(answer, /مفيش بيانات عن نوفمبر 2026/);
    assert.match(answer, /الإيرادات: ديسمبر 2026 10,000\.00 EGP — نوفمبر 2026: مفيش بيانات/);
    // December baseline: seed stays = 9 nights, 1.94%.
    assert.equal(res.rich.a.month, '2026-12');
    assert.equal(res.rich.a.hasData, true);
    assert.equal(res.rich.a.roomNights, 9);
    assert.equal(res.rich.a.occupancyPct, 1.94);
    assert.equal(res.rich.b.month, '2026-11');
    assert.equal(res.rich.b.hasData, false);
    // No delta is computed against an empty month.
    for (const d of res.rich.deltas) {
      assert.equal(d.delta, 0, `delta for ${d.key} must be 0 when a month has no data`);
      assert.equal(d.pct, null);
    }
    assertNoPiiOrSalary(answer);
  } finally {
    await close();
  }
});

test('live: previous month zero with data — no percentage, said plainly', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantDecVsExpenseOnlyNov(seedIds());
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'الشهر ده مقابل الشهر اللي فات؟');
    assert.equal(res.refused, false);
    const answer = String(res.answer);
    assert.match(answer, /الإيرادات: ديسمبر 2026 10,000\.00 EGP، نوفمبر 2026 0\.00 EGP — الفرق \+10,000\.00 EGP \(مفيش نسبة — نوفمبر 2026 كان صفر\)/);
    assert.match(answer, /صافي الربح: ديسمبر 2026 8,000\.00 EGP، نوفمبر 2026 -1,000\.00 EGP — الفرق \+9,000\.00 EGP \(النسبة مش معبّرة — نوفمبر 2026 كان بالسالب\)/);
    assert.match(answer, /المصروفات: ديسمبر 2026 2,000\.00 EGP، نوفمبر 2026 1,000\.00 EGP — الفرق \+1,000\.00 EGP \(\+100\.00%\)/);
    const byKey = Object.fromEntries(res.rich.deltas.map((d: any) => [d.key, d]));
    assert.equal(byKey.revenue.pct, null);
    assert.equal(byKey.revenue.pctNote, 'مفيش نسبة — نوفمبر 2026 كان صفر');
    assert.equal(byKey.profit.pct, null);
    assert.equal(byKey.profit.pctNote, 'النسبة مش معبّرة — نوفمبر 2026 كان بالسالب');
    assert.equal(byKey.expenses.pct, 100);
    assert.equal(res.rich.b.hasData, true);
    assertNoPiiOrSalary(answer);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- live: best/worst

test('live: best and worst month in the last 6 months by revenue', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantSixMonths(seedIds());
    const token = await loginAs(api, 'manager');
    const best = await ask(api, token, 'أحسن شهر في آخر 6 شهور؟');
    assert.equal(best.refused, false);
    assert.match(String(best.answer), /أحسن شهر آخر 6 شهور من ناحية الإيرادات: سبتمبر 2026 — 12,000\.00 EGP/);
    assert.equal(best.rich.section, 'best');
    assert.equal(best.rich.ranked[0].month, '2026-09');
    assert.equal(best.rich.ranked[0].revenue, 12000);
    assert.equal(best.rich.ranked.length, 6);
    assertNoPiiOrSalary(String(best.answer));
    const worst = await ask(api, token, 'أسوأ شهر في آخر 6 شهور؟');
    assert.equal(worst.refused, false);
    assert.match(String(worst.answer), /أسوأ شهر آخر 6 شهور من ناحية الإيرادات: يوليو 2026 — 1,000\.00 EGP/);
    assert.equal(worst.rich.section, 'worst');
    assert.equal(worst.rich.ranked[worst.rich.ranked.length - 1].month, '2026-07');
    assert.equal(worst.rich.ranked[worst.rich.ranked.length - 1].revenue, 1000);
  } finally {
    await close();
  }
});

test('live: best month in a named year excludes no-data months', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantSixMonths(seedIds());
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'أحسن شهر في 2026؟');
    assert.equal(res.refused, false);
    assert.match(String(res.answer), /أحسن شهر سنة 2026 من ناحية الإيرادات: سبتمبر 2026 — 12,000\.00 EGP/);
    // Only Jul–Dec have data; Jan (opening journal, no P&L) and
    // Feb–Jun (nothing) never enter the ranking.
    assert.equal(res.rich.ranked.length, 6);
    assert.deepEqual(
      res.rich.ranked.map((f: any) => f.month),
      ['2026-09', '2026-12', '2026-11', '2026-08', '2026-10', '2026-07']
    );
    assert.match(String(res.answer), /الشهور اللي مفيهاش بيانات ما دخلتش الترتيب/);
  } finally {
    await close();
  }
});

test('live: best month by occupancy uses the named metric', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantSixMonths(seedIds());
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'أحسن شهر في الإشغال في آخر 6 شهور؟');
    assert.equal(res.refused, false);
    // Only December has stays (seed baseline, 9 nights = 1.94%).
    assert.match(String(res.answer), /أحسن شهر آخر 6 شهور من ناحية الإشغال: ديسمبر 2026 — 1\.94%/);
    assert.equal(res.rich.ranked[0].month, '2026-12');
    assert.equal(res.rich.ranked[0].occupancyPct, 1.94);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- cross-checks

test('cross-check: month figures equal getMonthlyPnL and getReportsData', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const ids = seedIds();
    plantNovOct(ids);
    const db = getAsyncDb();
    const pid = ids.pid;
    // Money: getMonthlyPnL aggregates the same journals by month.
    const pnl = await getMonthlyPnL(db, pid, 2);
    const novPnl = pnl.months.find((m) => m.month === '2026-11')!;
    const octPnl = pnl.months.find((m) => m.month === '2026-10');
    assert.equal(novPnl.revenue, 6000);
    assert.equal(novPnl.expense, 1000);
    assert.equal(novPnl.netIncome, 5000);
    // October is outside the last-2-months window (Nov+Dec) — the
    // service still reads it directly via getFinancialStatements.
    assert.equal(octPnl, undefined);
    const figsNov = await getMonthFigures(db, pid, '2026-11');
    assert.equal(figsNov.revenue, novPnl.revenue);
    assert.equal(figsNov.expense, novPnl.expense);
    assert.equal(figsNov.netIncome, novPnl.netIncome);
    const figsOct = await getMonthFigures(db, pid, '2026-10');
    assert.equal(figsOct.revenue, 4000);
    assert.equal(figsOct.expense, 800);
    assert.equal(figsOct.netIncome, 3200);
    // Occupancy: getReportsData uses the same overlap SQL.
    const reportsNov = await getReportsData(db, pid, { preset: 'custom', startDate: '2026-11-01', endDate: '2026-11-30', days: 30 });
    assert.equal(reportsNov.hotelKpis.roomNights, 7);
    assert.equal(reportsNov.hotelKpis.occupancyPct, 1.56);
    assert.equal(figsNov.roomNights, reportsNov.hotelKpis.roomNights);
    assert.equal(figsNov.occupancyPct, reportsNov.hotelKpis.occupancyPct);
    const reportsOct = await getReportsData(db, pid, { preset: 'custom', startDate: '2026-10-01', endDate: '2026-10-31', days: 31 });
    assert.equal(reportsOct.hotelKpis.roomNights, 2);
    assert.equal(reportsOct.hotelKpis.occupancyPct, 0.43);
    assert.equal(figsOct.roomNights, reportsOct.hotelKpis.roomNights);
    assert.equal(figsOct.occupancyPct, reportsOct.hotelKpis.occupancyPct);
    // The live answer agrees with both, through the API.
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'نوفمبر مقابل أكتوبر؟');
    assert.equal(res.rich.a.revenue, novPnl.revenue);
    assert.equal(res.rich.a.occupancyPct, reportsNov.hotelKpis.occupancyPct);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- permissions + privacy

test('permissions: accountant sees figures; receptionist and housekeeping are refused with no figures', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantNovOct(seedIds());
    const accToken = await loginAs(api, 'accountant');
    const acc = await ask(api, accToken, 'نوفمبر مقابل أكتوبر؟');
    assert.equal(acc.refused, false);
    assert.match(String(acc.answer), /6,000\.00 EGP/);
    const recToken = await loginAs(api, 'reception');
    const rec = await ask(api, recToken, 'نوفمبر مقابل أكتوبر؟');
    assert.equal(rec.refused, true);
    assert.equal(String(rec.answer), 'مش قادر أساعدك في النقطة دي — اسألني عن حاجة من شغلك اليومي وأنا أجاوبك من البيانات الحية.');
    assert.doesNotMatch(String(rec.answer), /6,000|4,000|1,000/);
    assert.equal(rec.rich, null);
    const hkToken = await loginAs(api, 'housekeeping');
    const hk = await ask(api, hkToken, 'أحسن شهر في الإيرادات؟');
    assert.equal(hk.refused, true);
    assert.equal(String(hk.answer), 'مش قادر أساعدك في النقطة دي — اسألني عن حاجة من شغلك اليومي وأنا أجاوبك من البيانات الحية.');
  } finally {
    await close();
  }
});

test('privacy: no salaries or national IDs in answers or rich payloads', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantNovOct(seedIds());
    const token = await loginAs(api, 'manager');
    const compare = await ask(api, token, 'نوفمبر مقابل أكتوبر؟');
    assertNoPiiOrSalary(String(compare.answer));
    assertNoPiiOrSalary(JSON.stringify(compare.rich));
    const best = await ask(api, token, 'أحسن شهر في الإيرادات؟');
    assertNoPiiOrSalary(String(best.answer));
    assertNoPiiOrSalary(JSON.stringify(best.rich));
  } finally {
    await close();
  }
});
