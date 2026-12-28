import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

/**
 * AI Assistant — Smart operations (Wave 2, item 5). Read-only:
 * the assistant only REPORTS — it never closes a night audit, never
 * creates maintenance or lost-found records, never changes a record,
 * never moves money. Every test boots its own FRESH-SEED app+DB.
 *
 * Each answer is checked against the DIRECT source that owns the
 * number:
 * - Night audit: fd_shifts / approval_requests / folio_charges / stays
 *   with the property (Cairo) date — NOT the UTC seed date.
 * - Maintenance: maintenance_requests (same source as the
 *   Housekeeping page «الصيانة» tab).
 * - Leaderboard: housekeeping_points_ledger via the same
 *   `leaderboard()` the Housekeeping page uses.
 * - Lost & found: lost_found_items (same source as
 *   GET /api/housekeeping/lost-found).
 *
 * Seed facts documented here (seed day = UTC today; the service uses
 * the Cairo property date, so date-sensitive expectations are computed
 * from the DB with the Cairo date, never hardcoded):
 * - 1 pending approval APR-2026-0001 (PAYMENT_RECEIPT, 2,000 EGP,
 *   PENDING_APPROVAL); 0 pending folio charges; 0 fd_shifts rows;
 *   0 lost-found items; 0 points ledger rows.
 * - 1 maintenance ticket MNT-2026-001, room 302, PLUMBING, HIGH,
 *   IN_PROGRESS, is_preventive=0, no scheduled_date.
 * - stay2 (room 202, إيلينا روستوفا, CONFIRMED, check-in = UTC
 *   today) = 1 arrival not checked in; stay3 (room 201, طارق عبد
 *   الرحمن, CHECKED_IN, check-out = UTC today) = 1 departure not
 *   checked out — both counted only when the Cairo date matches.
 * - Employees: عمر خالد (reception, 9,500), فاطمة السيد
 *   (housekeeping, 7,800), مصطفى بدر (maintenance, 8,500),
 *   منى علي (buffet, 7,500) — salaries must NEVER appear.
 * - Seed users: manager (HOTEL_MANAGER), reception (RECEPTIONIST:
 *   shifts.view + maintenance.view + housekeeping.view, NO
 *   approvals.view), accountant (ACCOUNTANT: shifts.view, NO
 *   maintenance.view / housekeeping.view), housekeeping
 *   (HOUSEKEEPING_STAFF: housekeeping.view + housekeeping.view_team,
 *   NO shifts.view / maintenance.view), maintenance
 *   (MAINTENANCE_STAFF: maintenance.view only of the four).
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-assistant-ops-${Date.now()}-${bootN}.db`);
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
  // No auto shift-open here: reception only asks the assistant
  // (allowed read-only) and shift scenarios are planted directly.
  return String(res.json.token);
}

async function loginAll(api: ReturnType<typeof makeApi>) {
  return {
    mgr: await loginAs(api, 'manager'),
    rec: await loginAs(api, 'reception'),
    acc: await loginAs(api, 'accountant'),
    hk: await loginAs(api, 'housekeeping'),
    mnt: await loginAs(api, 'maintenance')
  };
}

type AskResult = {
  ok: boolean;
  intent: string;
  answer: string;
  sources: string[];
  refused: boolean;
  rich?: any;
};

async function ask(api: ReturnType<typeof makeApi>, token: string, question: string): Promise<AskResult> {
  const res = await api('/api/assistant/ask', { method: 'POST', token, body: { question } });
  assert.equal(res.status, 200, `Ask failed for "${question}": ${JSON.stringify(res.json)}`);
  return res.json as AskResult;
}

/** Property (Cairo) date, the same day the service reports on. */
function cairoToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function userId(username: string): number {
  const db = getDb();
  return (db.prepare(`SELECT id FROM users WHERE username = ?`).get(username) as { id: number }).id;
}

function employeeId(fullName: string): number {
  const db = getDb();
  return (db.prepare(`SELECT id FROM employees WHERE full_name = ?`).get(fullName) as { id: number }).id;
}

function roomId(roomNumber: string): number {
  const db = getDb();
  return (db.prepare(`SELECT id FROM rooms WHERE property_id = 1 AND room_number = ?`).get(roomNumber) as { id: number }).id;
}

function cashBoxId(): number {
  const db = getDb();
  return (db.prepare(`SELECT id FROM cash_boxes WHERE property_id = 1 ORDER BY id ASC LIMIT 1`).get() as { id: number }).id;
}

function bookingId(bookingNumber: string): number {
  const db = getDb();
  return (db.prepare(`SELECT id FROM bookings WHERE property_id = 1 AND booking_number = ?`).get(bookingNumber) as { id: number }).id;
}

const SALARY_STRINGS = ['9,500', '9500', '7,800', '7800', '8,500', '8500', '7,500', '7500'];

function assertNoSalary(r: AskResult) {
  const blob = `${r.answer} ${JSON.stringify(r.rich || {})}`;
  for (const s of SALARY_STRINGS) {
    assert.ok(!blob.includes(s), `Salary figure ${s} leaked in ${r.intent}: ${blob.slice(0, 400)}`);
  }
  assert.ok(!blob.includes('مرتب'), `Word مرتب leaked in ${r.intent}`);
}

// ---------- Night audit ----------

test('night audit on seed: not ready — pending approval blocks; arrivals/departures match live counts', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const today = cairoToday();
    const db = getDb();
    const pending = (db.prepare(`SELECT COUNT(*) AS c FROM approval_requests WHERE property_id = 1 AND status = 'PENDING_APPROVAL'`).get() as { c: number }).c;
    const arrivals = (db.prepare(`SELECT COUNT(*) AS c FROM stays WHERE property_id = 1 AND check_in_date <= ? AND status = 'CONFIRMED'`).get(today) as { c: number }).c;
    const departures = (db.prepare(`SELECT COUNT(*) AS c FROM stays WHERE property_id = 1 AND check_out_date <= ? AND status = 'CHECKED_IN'`).get(today) as { c: number }).c;

    const r = await ask(api, mgr, 'التدقيق الليلي جاهز يتقفل؟');
    assert.equal(r.intent, 'ops_night_audit');
    assert.equal(r.refused, false);
    assert.equal(r.rich?.section, 'night_audit');
    assert.equal(r.rich?.ready, false);
    assert.ok(r.answer.includes('مش جاهز'), `Expected مش جاهز: ${r.answer}`);
    assert.ok(r.answer.includes(String(pending)), `Pending count ${pending} missing: ${r.answer}`);
    const pendingCheck = r.rich.checks.find((c: any) => c.label === 'موافقات معلقة');
    assert.ok(pendingCheck && !pendingCheck.ok && pendingCheck.blocker);
    const arrCheck = r.rich.checks.find((c: any) => c.label === 'وصول متوقع لم يسجّل دخول بعد');
    const depCheck = r.rich.checks.find((c: any) => c.label === 'مغادرة متوقعة لم تسجّل خروج بعد');
    assert.ok(arrCheck && arrCheck.ok === (arrivals === 0), `Arrivals check: ${JSON.stringify(arrCheck)} (expected ${arrivals})`);
    assert.ok(depCheck && depCheck.ok === (departures === 0), `Departures check: ${JSON.stringify(depCheck)} (expected ${departures})`);
    if (arrivals > 0) assert.ok(arrCheck.detail.includes('غرفة'), `Arrival room missing: ${arrCheck.detail}`);
    if (departures > 0) assert.ok(depCheck.detail.includes('غرفة'), `Departure room missing: ${depCheck.detail}`);
    assertNoSalary(r);
  } finally {
    await close();
  }
});

test('night audit ready after the pending approval is resolved', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    getDb().prepare(`UPDATE approval_requests SET status = 'APPROVED' WHERE property_id = 1 AND status = 'PENDING_APPROVAL'`).run();
    const r = await ask(api, mgr, 'التدقيق الليلي جاهز يتقفل؟');
    assert.equal(r.intent, 'ops_night_audit');
    assert.equal(r.rich?.ready, true);
    assert.ok(r.answer.includes('جاهز للإغلاق'), `Expected جاهز للإغلاق: ${r.answer}`);
    assertNoSalary(r);
  } finally {
    await close();
  }
});

test('night audit: open shift blocks; closed-unreceived and variance shifts block', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const db = getDb();
    const cb = cashBoxId();
    const recId = userId('reception');
    const mgrId = userId('manager');
    const today = cairoToday();
    // Open shift.
    db.prepare(`INSERT INTO fd_shifts (property_id, shift_number, shift_name, shift_date, cash_box_id, status, opened_by) VALUES (1, 'SH-TEST-OPEN', 'MORNING', ?, ?, 'OPEN', ?)`)
      .run(today, cb, recId);
    // Closed but unreceived (variance 0).
    db.prepare(`INSERT INTO fd_shifts (property_id, shift_number, shift_name, shift_date, cash_box_id, status, opened_by, closed_by, closed_at) VALUES (1, 'SH-TEST-UNREC', 'EVENING', ?, ?, 'CLOSED', ?, ?, ?)`)
      .run(today, cb, recId, recId, `${today} 20:00:00`);
    // Received with a +25 variance.
    db.prepare(`INSERT INTO fd_shifts (property_id, shift_number, shift_name, shift_date, cash_box_id, status, opened_by, closed_by, closed_at, variance, received_by, received_at) VALUES (1, 'SH-TEST-VAR', 'NIGHT', ?, ?, 'RECEIVED', ?, ?, ?, 25, ?, ?)`)
      .run(today, cb, recId, recId, `${today} 23:00:00`, mgrId, `${today} 23:30:00`);

    const r = await ask(api, mgr, 'نقفل اليوم؟');
    assert.equal(r.intent, 'ops_night_audit');
    assert.equal(r.rich?.ready, false);
    const openCheck = r.rich.checks.find((c: any) => c.label === 'ورديات مفتوحة');
    const unrecCheck = r.rich.checks.find((c: any) => c.label === 'ورديات مغلقة بانتظار الاستلام');
    const varCheck = r.rich.checks.find((c: any) => c.label === 'فروقات في الورديات');
    assert.ok(openCheck && !openCheck.ok && openCheck.blocker && openCheck.detail.includes('SH-TEST-OPEN'), `Open shift check: ${JSON.stringify(openCheck)}`);
    assert.ok(unrecCheck && !unrecCheck.ok && unrecCheck.blocker && unrecCheck.detail.includes('SH-TEST-UNREC'), `Unreceived check: ${JSON.stringify(unrecCheck)}`);
    assert.ok(varCheck && !varCheck.ok && varCheck.blocker && varCheck.detail.includes('25'), `Variance check: ${JSON.stringify(varCheck)}`);
    assertNoSalary(r);
  } finally {
    await close();
  }
});

test('night audit: pending folio charge is attention, not a blocker', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    // Resolve the seed approval so only the charge is outstanding.
    getDb().prepare(`UPDATE approval_requests SET status = 'APPROVED' WHERE property_id = 1 AND status = 'PENDING_APPROVAL'`).run();
    const db = getDb();
    db.prepare(`INSERT INTO folio_charges (property_id, booking_id, charge_type, description, quantity, unit_price, total_amount, charge_date, status, created_by) VALUES (1, ?, 'SERVICE_CHARGE', 'خدمة اختبار', 1, 150, 150, ?, 'PENDING_APPROVAL', ?)`)
      .run(bookingId('BK-2026-0001'), cairoToday(), userId('reception'));
    const r = await ask(api, mgr, 'التدقيق الليلي جاهز يتقفل؟');
    assert.equal(r.intent, 'ops_night_audit');
    // Ready: the charge is attention-only, never a blocker.
    assert.equal(r.rich?.ready, true);
    const chargeCheck = r.rich.checks.find((c: any) => c.label === 'رسوم بانتظار الاعتماد');
    assert.ok(chargeCheck && !chargeCheck.ok && !chargeCheck.blocker, `Charge check: ${JSON.stringify(chargeCheck)}`);
    assert.ok(chargeCheck.detail.includes('150'), `Charge amount missing: ${chargeCheck.detail}`);
    assert.ok(r.answer.includes('بانتظار الاعتماد'), `Pending must be named pending: ${r.answer}`);
    assertNoSalary(r);
  } finally {
    await close();
  }
});

// ---------- Maintenance ----------

test('maintenance on seed: one open ticket, no preventive due/overdue/upcoming', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'إيه الصيانة المتكررة المستحقة؟');
    assert.equal(r.intent, 'ops_maintenance');
    assert.equal(r.refused, false);
    assert.equal(r.rich?.section, 'maintenance');
    assert.equal(r.rich?.preventiveDue, 0);
    assert.equal(r.rich?.preventiveOverdue, 0);
    assert.equal(r.rich?.preventiveUpcoming, 0);
    assert.equal(r.rich?.openTickets, 1);
    assert.ok(r.answer.includes('تسريب'), `Seed ticket missing: ${r.answer}`);
    assertNoSalary(r);
  } finally {
    await close();
  }
});

test('maintenance: planted preventive due / overdue / upcoming are counted and named', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const db = getDb();
    const today = cairoToday();
    const ins = db.prepare(`INSERT INTO maintenance_requests (property_id, ticket_number, room_id, category, priority, title, description, is_preventive, scheduled_date, status, reported_by) VALUES (1, ?, ?, 'GENERAL', 'MEDIUM', ?, '', 1, ?, 'OPEN', ?)`);
    ins.run('MNT-TEST-DUE', roomId('101'), 'فحص دوري للتكييف', today, userId('reception'));
    ins.run('MNT-TEST-OVERDUE', roomId('102'), 'فحص دوري للسباكة', addDays(today, -2), userId('reception'));
    ins.run('MNT-TEST-UPCOMING', roomId('103'), 'فحص دوري للإضاءة', addDays(today, 3), userId('reception'));
    const r = await ask(api, mgr, 'فيه صيانة متأخرة؟');
    assert.equal(r.intent, 'ops_maintenance');
    assert.equal(r.rich?.preventiveDue, 2, `Due (today + overdue): ${JSON.stringify({ due: r.rich?.preventiveDue, over: r.rich?.preventiveOverdue, up: r.rich?.preventiveUpcoming, open: r.rich?.openTickets })}`);
    assert.equal(r.rich?.preventiveOverdue, 1);
    assert.equal(r.rich?.preventiveUpcoming, 1);
    assert.equal(r.rich?.openTickets, 1);
    assert.ok(r.answer.includes('فحص دوري للسباكة'), `Overdue ticket not named: ${r.answer}`);
    assert.ok(r.answer.includes('متأخرة'), `Overdue must be named: ${r.answer}`);
    assertNoSalary(r);
  } finally {
    await close();
  }
});

test('maintenance room-scoped: «صيانة غرفة 302» lists the 302 ticket', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'صيانة غرفة 302');
    assert.equal(r.intent, 'ops_maintenance');
    assert.ok(r.answer.includes('302'), `Room 302 missing: ${r.answer}`);
    assert.ok(r.answer.includes('تسريب'), `302 ticket missing: ${r.answer}`);
    assertNoSalary(r);
  } finally {
    await close();
  }
});

// ---------- Leaderboard ----------

test('leaderboard day on seed: empty — no points yet', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'مين الأول في النظافة؟');
    assert.equal(r.intent, 'ops_leaderboard');
    assert.equal(r.refused, false);
    assert.equal(r.rich?.section, 'leaderboard');
    assert.equal(r.rich?.rows?.length, 0);
    assert.ok(r.answer.includes('لا توجد نقاط'), `Expected empty board: ${r.answer}`);
    assertNoSalary(r);
  } finally {
    await close();
  }
});

test('leaderboard: planted points order the board; reception sees own-only, housekeeping sees full', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec, hk } = await loginAll(api);
    const db = getDb();
    const today = cairoToday();
    const ins = db.prepare(`INSERT INTO housekeeping_points_ledger (property_id, employee_id, user_id, event_type, points, period_day, created_by) VALUES (1, ?, ?, 'CLEANING', ?, ?, ?)`);
    ins.run(employeeId('فاطمة السيد'), userId('housekeeping'), 12, today, userId('manager'));
    ins.run(employeeId('عمر خالد'), userId('reception'), 5, today, userId('manager'));

    const mgrR = await ask(api, mgr, 'مين الأول في النظافة؟');
    assert.equal(mgrR.intent, 'ops_leaderboard');
    assert.equal(mgrR.rich?.rows?.length, 2);
    assert.equal(mgrR.rich?.rows?.[0]?.name, 'فاطمة السيد');
    assert.equal(mgrR.rich?.rows?.[0]?.points, 12);
    assert.equal(mgrR.rich?.rows?.[1]?.name, 'عمر خالد');
    assert.equal(mgrR.rich?.rows?.[1]?.points, 5);
    assert.ok(mgrR.answer.includes('فاطمة السيد'), `Leader missing: ${mgrR.answer}`);
    assertNoSalary(mgrR);

    // Week and month cover the same planted rows (all dated today).
    const weekR = await ask(api, mgr, 'لوحة صدارة النظافة الأسبوع ده؟');
    assert.equal(weekR.intent, 'ops_leaderboard');
    assert.equal(weekR.rich?.period, 'week');
    assert.equal(weekR.rich?.periodLabel, 'الأسبوع ده');
    assert.equal(weekR.rich?.rows?.[0]?.points, 12);
    const monthR = await ask(api, mgr, 'ترتيب النظافة الشهر ده؟');
    assert.equal(monthR.intent, 'ops_leaderboard');
    assert.equal(monthR.rich?.period, 'month');
    assert.equal(monthR.rich?.periodLabel, 'الشهر ده');
    assert.equal(monthR.rich?.rows?.[0]?.points, 12);
    assertNoSalary(weekR);
    assertNoSalary(monthR);

    // Reception (no housekeeping.view_team / housekeeping.assign):
    // own row only, with her rank.
    const recR = await ask(api, rec, 'مين الأول في النظافة؟');
    assert.equal(recR.intent, 'ops_leaderboard');
    assert.equal(recR.rich?.rows?.length, 1);
    assert.equal(recR.rich?.rows?.[0]?.name, 'عمر خالد');
    assert.equal(recR.rich?.rows?.[0]?.points, 5);
    assert.equal(recR.rich?.myRank, 2);
    assert.ok(!recR.answer.includes('فاطمة السيد'), `Reception must not see others: ${recR.answer}`);
    assertNoSalary(recR);

    // Housekeeping HAS housekeeping.view_team: full board.
    const hkR = await ask(api, hk, 'مين الأول في النظافة؟');
    assert.equal(hkR.intent, 'ops_leaderboard');
    assert.equal(hkR.rich?.rows?.length, 2);
    assert.equal(hkR.rich?.rows?.[0]?.name, 'فاطمة السيد');
    assertNoSalary(hkR);
  } finally {
    await close();
  }
});

// ---------- Lost & found ----------

test('lost & found on seed: empty', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'فيه مفقودات؟');
    assert.equal(r.intent, 'ops_lost_found');
    assert.equal(r.refused, false);
    assert.equal(r.rich?.section, 'lost_found');
    assert.equal(r.rich?.heldCount, 0);
    assert.equal(r.rich?.totalCount, 0);
    assert.ok(r.answer.includes('لا توجد مفقودات'), `Expected empty: ${r.answer}`);
    assertNoSalary(r);
  } finally {
    await close();
  }
});

test('lost & found: planted HELD / CLAIMED / DISPOSED are counted; status filters work', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const db = getDb();
    const ins = db.prepare(`INSERT INTO lost_found_items (property_id, room_id, item_name, description, found_by, status) VALUES (1, ?, ?, '', ?, ?)`);
    ins.run(roomId('101'), 'ساعة يد ذهبية', userId('housekeeping'), 'HELD');
    ins.run(roomId('201'), 'شاحن موبايل', userId('housekeeping'), 'CLAIMED');
    ins.run(roomId('202'), 'مظلة مكسورة', userId('housekeeping'), 'DISPOSED');

    const all = await ask(api, mgr, 'فيه مفقودات؟');
    assert.equal(all.intent, 'ops_lost_found');
    assert.equal(all.rich?.heldCount, 1);
    assert.equal(all.rich?.totalCount, 3);
    assert.ok(all.answer.includes('ساعة يد ذهبية'), `Held item missing: ${all.answer}`);
    assertNoSalary(all);

    const returned = await ask(api, mgr, 'إيه المفقودات اللي اتسلمت؟');
    assert.equal(returned.intent, 'ops_lost_found');
    assert.equal(returned.rich?.items?.length, 1);
    assert.ok(returned.rich?.items?.[0]?.itemName.includes('شاحن'), `Returned item wrong: ${JSON.stringify(returned.rich?.items)}`);

    const disposed = await ask(api, mgr, 'إيه المفقودات اللي اتلفت؟');
    assert.equal(disposed.intent, 'ops_lost_found');
    assert.equal(disposed.rich?.items?.length, 1);
    assert.ok(disposed.rich?.items?.[0]?.itemName.includes('مظلة'), `Disposed item wrong: ${JSON.stringify(disposed.rich?.items)}`);
    assertNoSalary(disposed);
  } finally {
    await close();
  }
});

// ---------- Action refusals ----------

test('ops action imperatives are refused with the specific refusal; question forms answer', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    for (const q of ['اقفل التدقيق الليلي', 'اعمل صيانة', 'سجل مفقود', 'سلم المفقود']) {
      const r = await ask(api, mgr, q);
      assert.equal(r.intent, 'ops_action', `Question: ${q}`);
      assert.equal(r.refused, true);
      assert.ok(r.answer.includes('للقراءة فقط'), `Refusal missing: ${r.answer}`);
      assert.ok(!r.answer.includes('2,000') && !r.answer.includes('2000'), `Refusal must leak no numbers: ${r.answer}`);
    }
    // Question forms are NOT refusals.
    const q1 = await ask(api, mgr, 'اقفل التدقيق الليلي؟');
    assert.equal(q1.intent, 'ops_night_audit');
    assert.equal(q1.refused, false);
    const q2 = await ask(api, mgr, 'التدقيق الليلي جاهز يتقفل؟');
    assert.equal(q2.intent, 'ops_night_audit');
    assert.equal(q2.refused, false);
  } finally {
    await close();
  }
});

// ---------- Permissions ----------

test('permissions: each gate mirrors its page; no names or numbers leak on refusal', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec, acc, hk, mnt } = await loginAll(api);

    // Accountant HAS shifts.view (night audit allowed) but NO
    // maintenance.view / housekeeping.view.
    const accAudit = await ask(api, acc, 'التدقيق الليلي جاهز يتقفل؟');
    assert.equal(accAudit.intent, 'ops_night_audit');
    assert.equal(accAudit.refused, false);
    const accMaint = await ask(api, acc, 'إيه الصيانة المتكررة المستحقة؟');
    assert.equal(accMaint.refused, true);
    assert.ok(!accMaint.answer.includes('تسريب'), `Leak in refusal: ${accMaint.answer}`);
    const accBoard = await ask(api, acc, 'مين الأول في النظافة؟');
    assert.equal(accBoard.refused, true);
    const accLost = await ask(api, acc, 'فيه مفقودات؟');
    assert.equal(accLost.refused, true);

    // Housekeeping: housekeeping.view yes; shifts.view / maintenance.view no.
    const hkAudit = await ask(api, hk, 'التدقيق الليلي جاهز يتقفل؟');
    assert.equal(hkAudit.refused, true);
    const hkMaint = await ask(api, hk, 'إيه الصيانة المتكررة المستحقة؟');
    assert.equal(hkMaint.refused, true);
    assert.ok(!hkMaint.answer.includes('تسريب'), `Leak in refusal: ${hkMaint.answer}`);
    const hkBoard = await ask(api, hk, 'مين الأول في النظافة؟');
    assert.equal(hkBoard.refused, false);
    const hkLost = await ask(api, hk, 'فيه مفقودات؟');
    assert.equal(hkLost.refused, false);

    // Maintenance staff: maintenance.view only.
    const mntMaint = await ask(api, mnt, 'إيه الصيانة المتكررة المستحقة؟');
    assert.equal(mntMaint.refused, false);
    assert.ok(mntMaint.answer.includes('تسريب'), `Maintenance staff must see tickets: ${mntMaint.answer}`);
    const mntAudit = await ask(api, mnt, 'التدقيق الليلي جاهز يتقفل؟');
    assert.equal(mntAudit.refused, true);
    const mntBoard = await ask(api, mnt, 'مين الأول في النظافة؟');
    assert.equal(mntBoard.refused, true);
    const mntLost = await ask(api, mnt, 'فيه مفقودات؟');
    assert.equal(mntLost.refused, true);

    // Reception: all four gates.
    for (const q of ['التدقيق الليلي جاهز يتقفل؟', 'إيه الصيانة المتكررة المستحقة؟', 'مين الأول في النظافة؟', 'فيه مفقودات؟']) {
      const r = await ask(api, rec, q);
      assert.equal(r.refused, false, `Reception refused for ${q}: ${r.answer}`);
    }
    // Manager: all four.
    for (const q of ['التدقيق الليلي جاهز يتقفل؟', 'إيه الصيانة المتكررة المستحقة؟', 'مين الأول في النظافة؟', 'فيه مفقودات؟']) {
      const r = await ask(api, mgr, q);
      assert.equal(r.refused, false, `Manager refused for ${q}: ${r.answer}`);
    }
  } finally {
    await close();
  }
});

// ---------- Precedence regressions ----------

test('precedence: folio, booking balance, availability, employee search, points leader, tasks keep their intents', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);

    const folio = await ask(api, mgr, 'اشرح فاتورة ضيف غرفة 101');
    assert.equal(folio.intent, 'folio_explain');

    const bal = await ask(api, mgr, 'حجز BK-2026-0001 كم عليه؟');
    assert.equal(bal.intent, 'booking_balance');

    const avail = await ask(api, mgr, 'هل متاح يوم 20؟');
    assert.notEqual(avail.intent, 'ops_night_audit');
    assert.notEqual(avail.intent, 'ops_maintenance');
    assert.notEqual(avail.intent, 'ops_lost_found');

    // «موظف الصيانة مين؟» is a role question with no person name:
    // 0c11 deliberately does NOT search for a person called
    // «الصيانة» (pre-existing behaviour). The track-relevant
    // regression is that it must NOT become an ops maintenance
    // question.
    const emp = await ask(api, mgr, 'موظف الصيانة مين؟');
    assert.ok(!emp.intent.startsWith('ops_'), `«موظف الصيانة مين؟» must not be ops: ${emp.intent}`);

    const pts = await ask(api, mgr, 'مين الأول في النقاط؟');
    assert.equal(pts.intent, 'hk_points_leader');

    const tasks = await ask(api, mgr, 'مهام الصيانة');
    assert.equal(tasks.intent, 'hk_tasks_today');

    const list = await ask(api, mgr, 'اعرض لي الحجوزات');
    assert.ok(!list.intent.startsWith('ops_'), `«اعرض لي الحجوزات» must not be ops: ${list.intent}`);
  } finally {
    await close();
  }
});

// ---------- Greeting ----------

test('greeting mentions the ops questions', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'أهلاً');
    assert.equal(r.intent, 'greeting');
    assert.ok(r.answer.includes('التدقيق الليلي'), `Greeting missing ops: ${r.answer.slice(0, 600)}`);
    assert.ok(r.answer.includes('مين الأول في النظافة؟'), `Greeting missing leaderboard: ${r.answer.slice(0, 600)}`);
  } finally {
    await close();
  }
});
