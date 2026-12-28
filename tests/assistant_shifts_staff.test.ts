import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

/**
 * AI Assistant — Shifts & staff (Wave 1, item 6).
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 *
 * Each answer is checked against the DIRECT source that owns the number:
 * - Current shift: GET /api/shifts/current (fd_shifts) + attendance_logs.
 * - Next shift: the FD rotation MORNING → EVENING → NIGHT + employees.
 * - Shortage: per-shift expected/present/missing from the same rows.
 * - Handover: fd_shifts chain + custody_handovers today.
 * - Absence: the late_today answer's absent list (same getLateToday rule).
 *
 * Seed facts documented here:
 * - Seed employees: EMP-001 عمر خالد (reception, MORNING), EMP-002 فاطمة
 *   السيد (housekeeping, MORNING), EMP-003 مصطفى بدر (maintenance, DAY),
 *   EMP-004 منى علي (buffet, MORNING). Salaries 9500/7800/8500/7500 —
 *   they must NEVER appear in any answer.
 * - Seed has NO fd_shifts rows and NO attendance_logs rows.
 * - Seed users: manager = طارق منصور (HOTEL_MANAGER), reception = عمر خالد
 *   (RECEPTIONIST, shifts.view + shifts.open, no shifts.receive).
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-assistant-shifts-${Date.now()}-${bootN}.db`);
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

function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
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
    hk: await loginAs(api, 'housekeeping'),
    buffet: await loginAs(api, 'buffet'),
    acc: await loginAs(api, 'accountant')
  };
}

function userId(db: ReturnType<typeof getDb>, username: string): number {
  const row = db.prepare(`SELECT id FROM users WHERE username = ?`).get(username) as { id: number };
  assert.ok(row, `User ${username} must exist`);
  return Number(row.id);
}

function employeeId(db: ReturnType<typeof getDb>, code: string): number {
  const row = db.prepare(`SELECT id FROM employees WHERE employee_code = ?`).get(code) as { id: number };
  assert.ok(row, `Employee ${code} must exist`);
  return Number(row.id);
}

function fdBoxId(db: ReturnType<typeof getDb>): number {
  const row = db.prepare(`SELECT id FROM cash_boxes WHERE property_id = 1 AND code = 'CB-FD'`).get() as { id: number };
  assert.ok(row, 'CB-FD must exist');
  return Number(row.id);
}

function firstContainerId(db: ReturnType<typeof getDb>): number {
  const row = db.prepare(`SELECT id FROM cash_containers WHERE property_id = 1 ORDER BY id ASC LIMIT 1`).get() as { id: number };
  assert.ok(row, 'A cash container must exist');
  return Number(row.id);
}

/** Plant an employee row (no user link unless userId given). */
function plantEmployee(
  db: ReturnType<typeof getDb>,
  opts: { code: string; fullName: string; dept: string; jobTitle: string; shift: string; userId?: number | null }
): number {
  const r = db
    .prepare(
      `INSERT INTO employees (property_id, employee_code, user_id, full_name, department, job_title, phone, hire_date, base_salary, shift_name)
       VALUES (1, ?, ?, ?, ?, ?, '', ?, 0, ?)`
    )
    .run(opts.code, opts.userId ?? null, opts.fullName, opts.dept, opts.jobTitle, todayISO(), opts.shift);
  return Number(r.lastInsertRowid);
}

/** Plant a receptionist user (RECEPTIONIST role: shifts.view, no receive) + employee row. */
function plantReceptionist(
  db: ReturnType<typeof getDb>,
  opts: { code: string; username: string; fullName: string; shift: string }
): { userId: number; employeeId: number } {
  const hash = (db.prepare(`SELECT password_hash FROM users WHERE username = 'reception'`).get() as { password_hash: string }).password_hash;
  const roleId = (db.prepare(`SELECT id FROM roles WHERE code = 'RECEPTIONIST'`).get() as { id: number }).id;
  const u = db
    .prepare(
      `INSERT INTO users (property_id, username, password_hash, full_name, email, phone, role_id, department, preferred_lang, is_active)
       VALUES (1, ?, ?, ?, '', '', ?, 'frontdesk', 'ar', 1)`
    )
    .run(opts.username, hash, opts.fullName, roleId);
  const userId = Number(u.lastInsertRowid);
  const employeeId = plantEmployee(db, {
    code: opts.code,
    fullName: opts.fullName,
    dept: 'الاستقبال',
    jobTitle: 'موظف استقبال',
    shift: opts.shift,
    userId
  });
  return { userId, employeeId };
}

/** Plant an fd_shifts row (OPEN/CLOSED/RECEIVED). */
function plantShift(
  db: ReturnType<typeof getDb>,
  opts: {
    number: string;
    name: string;
    status: string;
    openedBy: number;
    openedAt?: string;
    closedBy?: number | null;
    closedAt?: string | null;
    receivedBy?: number | null;
    receivedAt?: string | null;
    variance?: number | null;
  }
): number {
  const today = todayISO();
  const r = db
    .prepare(
      `INSERT INTO fd_shifts (property_id, shift_number, shift_name, shift_date, cash_box_id, status,
        opened_by, opened_at, opening_cash_counted, opening_cash_system,
        closed_by, closed_at, counted_cash, expected_cash, variance,
        received_by, received_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, NULL, NULL, ?, ?, ?)`
    )
    .run(
      opts.number,
      opts.name,
      today,
      fdBoxId(db),
      opts.status,
      opts.openedBy,
      opts.openedAt || `${today} 08:00:00`,
      opts.closedBy ?? null,
      opts.closedAt ?? null,
      opts.variance ?? null,
      opts.receivedBy ?? null,
      opts.receivedAt ?? null
    );
  return Number(r.lastInsertRowid);
}

/** Plant an attendance_logs row for today (UTC, like the service date). */
function plantAttendance(
  db: ReturnType<typeof getDb>,
  opts: { employeeId: number; shift: string; checkInAt: string | null; status: string }
): void {
  db.prepare(
    `INSERT INTO attendance_logs (property_id, employee_id, work_date, shift_name, check_in_at, check_out_at, status, notes)
     VALUES (1, ?, ?, ?, ?, NULL, ?, '')`
  ).run(opts.employeeId, todayISO(), opts.shift, opts.checkInAt, opts.status);
}

/** Plant an APPROVED leave covering today. */
function plantLeave(db: ReturnType<typeof getDb>, opts: { employeeId: number }): void {
  const today = todayISO();
  db.prepare(
    `INSERT INTO leave_requests (property_id, employee_id, leave_type, start_date, end_date, reason, status, approved_by, created_at)
     VALUES (1, ?, 'ANNUAL', ?, ?, 'اختبار', 'APPROVED', 1, ?)`
  ).run(opts.employeeId, today, today, `${today} 09:00:00`);
}

/** Plant a custody handover for today. */
function plantCustody(
  db: ReturnType<typeof getDb>,
  opts: { shiftId: number; fromUserId: number; toUserId: number; amount: number; status: string; acceptedBy?: number | null }
): number {
  const today = todayISO();
  const r = db
    .prepare(
      `INSERT INTO custody_handovers (property_id, shift_id, from_user_id, to_user_id, container_id, amount, currency, note, status, created_by, accepted_by, accepted_at, created_at)
       VALUES (1, ?, ?, ?, ?, ?, 'EGP', '', ?, ?, ?, ?, ?)`
    )
    .run(
      opts.shiftId,
      opts.fromUserId,
      opts.toUserId,
      firstContainerId(db),
      opts.amount,
      opts.status,
      opts.fromUserId,
      opts.acceptedBy ?? null,
      opts.status === 'COMPLETED' ? `${today} 10:30:00` : null,
      `${today} 10:00:00`
    );
  return Number(r.lastInsertRowid);
}

/** Seed the standard 5-question scenario: OPEN MORNING shift + staff on all shifts. */
function seedScenario(db: ReturnType<typeof getDb>): {
  mgrId: number;
  recId: number;
  khalidId: number;
  hassanId: number;
  laylaId: number;
  subId: number;
  shiftId: number;
} {
  const mgrId = userId(db, 'manager');
  const recId = userId(db, 'reception');
  const today = todayISO();
  // Extra MORNING receptionist (absent: no attendance row).
  const khalidId = plantEmployee(db, { code: 'EMP-SH-01', fullName: 'خالد أحمد', dept: 'الاستقبال', jobTitle: 'موظف استقبال', shift: 'MORNING' });
  // EVENING + NIGHT staff.
  const hassanId = plantEmployee(db, { code: 'EMP-SH-02', fullName: 'حسن علي', dept: 'الاستقبال', jobTitle: 'موظف استقبال', shift: 'EVENING' });
  const laylaId = plantEmployee(db, { code: 'EMP-SH-03', fullName: 'ليلى حسن', dept: 'الاستقبال', jobTitle: 'موظفة استقبال', shift: 'NIGHT' });
  // Substitute (VARIABLE) pool, present today.
  const subId = plantEmployee(db, { code: 'EMP-SH-04', fullName: 'بديل سمير', dept: 'الاستقبال', jobTitle: 'موظف بديل', shift: 'VARIABLE' });
  // Attendance today: عمر + فاطمة + منى present, مصطفى (DAY) present, بديل present.
  plantAttendance(db, { employeeId: employeeId(db, 'EMP-001'), shift: 'MORNING', checkInAt: `${today} 08:05:00`, status: 'PRESENT' });
  plantAttendance(db, { employeeId: employeeId(db, 'EMP-002'), shift: 'MORNING', checkInAt: `${today} 08:00:00`, status: 'PRESENT' });
  plantAttendance(db, { employeeId: employeeId(db, 'EMP-004'), shift: 'MORNING', checkInAt: `${today} 08:10:00`, status: 'PRESENT' });
  plantAttendance(db, { employeeId: employeeId(db, 'EMP-003'), shift: 'DAY', checkInAt: `${today} 09:00:00`, status: 'PRESENT' });
  plantAttendance(db, { employeeId: subId, shift: 'VARIABLE', checkInAt: `${today} 08:00:00`, status: 'PRESENT' });
  // ليلى (NIGHT) on approved leave today.
  plantLeave(db, { employeeId: laylaId });
  // OPEN MORNING shift, opened by the reception user.
  const shiftId = plantShift(db, { number: 'SH-2026-0001', name: 'MORNING', status: 'OPEN', openedBy: recId });
  return { mgrId, recId, khalidId, hassanId, laylaId, subId, shiftId };
}

const SEED_SALARIES = ['9500', '7800', '8500', '7500'];

function assertNoSalaryLeak(answer: string, rich: Record<string, any> | null, where: string): void {
  const blob = `${answer}\n${JSON.stringify(rich || {})}`;
  for (const s of SEED_SALARIES) {
    assert.ok(!blob.includes(s), `${where}: salary figure ${s} leaked into the answer`);
  }
}

test('1. routing: the five shift questions + action refusals + negatives', async (t) => {
  const { baseUrl, close } = await bootFresh();
  t.after(close);
  const api = makeApi(baseUrl);
  const { mgr } = await loginAll(api);
  const cases: Array<[string, string]> = [
    ['مين في الوردية دلوقتي؟', 'shift_now'],
    ['مين جاي الوردية اللي جاية؟', 'shift_next'],
    ['فيه نقص في الورديات؟', 'shift_shortage'],
    ['مين استلم من مين؟', 'shift_handover'],
    ['مين غايب النهاردة؟', 'shift_absence'],
    ['مين بيغطي الوردية؟', 'shift_absence']
  ];
  for (const [q, intent] of cases) {
    const r = await ask(api, mgr, q);
    assert.equal(r.intent, intent, `"${q}" must route to ${intent}, got ${r.intent}`);
    assert.equal(r.refused, false);
  }
  for (const q of ['افتح وردية', 'اقفل الوردية', 'سلم الوردية']) {
    const r = await ask(api, mgr, q);
    assert.equal(r.intent, 'shift_action', `"${q}" must be refused as shift_action, got ${r.intent}`);
    assert.equal(r.refused, true);
    assert.ok(r.answer.includes('صفحة الورديات'), 'refusal must point to the Shifts page');
  }
  // «وزّع الوردية على عمر» is already refused (hk_action: وزع + وردية in hkContext).
  const assignRefusal = await ask(api, mgr, 'وزّع الوردية على عمر');
  assert.equal(assignRefusal.refused, true, 'assigning a shift must be refused');
  // Bare «مين غايب؟» stays late_today (HK behaviour preserved).
  const bare = await ask(api, mgr, 'مين غايب؟');
  assert.equal(bare.intent, 'late_today', 'bare «مين غايب؟» must stay late_today');
  // «مين استلم الدفعة؟» is a money receipt, never a shift handover.
  const money = await ask(api, mgr, 'مين استلم الدفعة؟');
  assert.notEqual(money.intent, 'shift_handover', 'a payment receipt must not route to shift_handover');
  // Stock shortage is not a shift shortage. (Wave-1 item 8: the old
  // rule-13 quirk that routed 'فيه ناقص في المخزن؟' to cash_boxes is
  // gone — a stock-shortage question is now a buffet low-stock
  // question, fb_low_stock, answered from the Buffet page's sources.)
  const stock = await ask(api, mgr, 'فيه ناقص في المخزن؟');
  assert.notEqual(stock.intent, 'shift_shortage', 'stock shortage must never route to shift_shortage');
  assert.equal(stock.intent, 'fb_low_stock');
});

test('2. shift_now matches GET /api/shifts/current + attendance (manager, full view)', async (t) => {
  const { baseUrl, close } = await bootFresh();
  t.after(close);
  const api = makeApi(baseUrl);
  const { mgr } = await loginAll(api);
  const db = getDb();
  seedScenario(db);
  const cur = await api('/api/shifts/current', { token: mgr });
  assert.equal(cur.status, 200);
  assert.equal(cur.json.shift.shift_number, 'SH-2026-0001');
  assert.equal(cur.json.shift.status, 'OPEN');
  const r = await ask(api, mgr, 'مين في الوردية دلوقتي؟');
  assert.equal(r.intent, 'shift_now');
  assert.equal(r.refused, false);
  // Current shift header: MORNING, opened by the reception user.
  assert.ok(r.answer.includes('صباحية'), 'answer must name the morning shift');
  assert.ok(r.answer.includes('SH-2026-0001'), 'answer must name the shift number');
  assert.ok(r.answer.includes('عمر خالد'), 'answer must name the opener');
  // MORNING staff: عمر + فاطمة + منى present, خالد absent (no log).
  for (const name of ['عمر خالد', 'فاطمة السيد', 'منى علي', 'خالد أحمد']) {
    assert.ok(r.answer.includes(name), `answer must list MORNING staff ${name}`);
  }
  assert.ok(r.answer.includes('حاضر 3'), 'present count must be 3');
  assert.ok(r.answer.includes('غائب 1'), 'absent count must be 1');
  assert.ok(r.answer.includes('خالد أحمد') && r.answer.includes('ناقص'), 'missing staff must be flagged');
  // EVENING/NIGHT staff are NOT in the current shift.
  assert.ok(!r.answer.includes('حسن علي'), 'EVENING staff must not appear in the current shift');
  assert.ok(!r.answer.includes('ليلى حسن'), 'NIGHT staff must not appear in the current shift');
  // Rich: 4 MORNING staff rows, scoped counts match the text.
  assert.ok(r.rich && r.rich.kind === 'shifts' && r.rich.section === 'now');
  assert.equal(r.rich.summary.expected, 4);
  assert.equal(r.rich.summary.present, 3);
  assert.equal(r.rich.summary.absent, 1);
  assert.equal(r.rich.staff.length, 4);
  assert.equal(r.rich.ownOnly, false);
  assertNoSalaryLeak(r.answer, r.rich, 'shift_now');
});

test('3. reception sees only its own shift scope', async (t) => {
  const { baseUrl, close } = await bootFresh();
  t.after(close);
  const api = makeApi(baseUrl);
  const { mgr, rec } = await loginAll(api);
  const db = getDb();
  seedScenario(db);
  // Reception (عمر, MORNING scope) asks: MORNING staff only.
  const r = await ask(api, rec, 'مين في الوردية دلوقتي؟');
  assert.equal(r.intent, 'shift_now');
  assert.equal(r.refused, false);
  assert.equal(r.rich.ownOnly, true);
  assert.equal(r.rich.scopeShiftAr, 'صباحية');
  const names = (r.rich.staff || []).map((s: any) => s.name);
  assert.deepEqual(names.sort(), ['خالد أحمد', 'عمر خالد', 'فاطمة السيد', 'منى علي'].sort());
  assert.ok(!r.answer.includes('حسن علي') && !r.answer.includes('ليلى حسن'), 'out-of-scope staff must not leak');
  assertNoSalaryLeak(r.answer, r.rich, 'shift_now reception');
  // A NIGHT receptionist asks about the current (MORNING) shift: the
  // header still names the current shift, but the staff list is HER
  // shift (NIGHT) — and no MORNING staff names leak into the list.
  const night = plantReceptionist(db, { code: 'EMP-SH-05', username: 'recnight', fullName: 'سلمى ليل', shift: 'NIGHT' });
  // سلمى is on duty (NIGHT, present) — otherwise she would count as NIGHT staff absent.
  plantAttendance(db, { employeeId: night.employeeId, shift: 'NIGHT', checkInAt: `${todayISO()} 22:00:00`, status: 'PRESENT' });
  const nightTok = await loginAs(api, 'recnight');
  const r2 = await ask(api, nightTok, 'مين في الوردية دلوقتي؟');
  assert.equal(r2.intent, 'shift_now');
  assert.equal(r2.rich.ownOnly, true);
  assert.equal(r2.rich.scopeShiftAr, 'ليلية');
  assert.ok(r2.answer.includes('ورديتك: ليلية'), 'answer must say plainly it shows her own shift');
  const names2 = (r2.rich.staff || []).map((s: any) => s.name);
  assert.deepEqual(names2.sort(), ['سلمى ليل', 'ليلى حسن'].sort());
  assert.ok(!r2.answer.includes('فاطمة السيد'), 'MORNING staff must not leak to the NIGHT receptionist');
  void mgr;
});

test('4. shift_next: rotation after MORNING + expected minus leave + early check-in', async (t) => {
  const { baseUrl, close } = await bootFresh();
  t.after(close);
  const api = makeApi(baseUrl);
  const { mgr } = await loginAll(api);
  const db = getDb();
  const { hassanId } = seedScenario(db);
  const today = todayISO();
  // حسن (EVENING) checked in early for the next shift.
  plantAttendance(db, { employeeId: hassanId, shift: 'EVENING', checkInAt: `${today} 15:55:00`, status: 'PRESENT' });
  // A second EVENING employee with NO log yet — he is expected, never absent.
  const samiId = plantEmployee(db, { code: 'EMP-SH-07', fullName: 'سامي مساء', dept: 'الاستقبال', jobTitle: 'موظف استقبال', shift: 'EVENING' });
  void samiId;
  const r = await ask(api, mgr, 'مين جاي الوردية اللي جاية؟');
  assert.equal(r.intent, 'shift_next');
  assert.equal(r.refused, false);
  assert.ok(r.answer.includes('مسائية'), 'next shift after MORNING must be EVENING');
  // EVENING expected: حسن + سامي (ليلى is NIGHT, on leave — not EVENING).
  assert.equal(r.rich.summary.nextExpected, 2);
  assert.equal(r.rich.summary.nextComing, 2);
  assert.ok(r.answer.includes('حسن علي'), 'answer must name the coming EVENING employee');
  assert.ok(r.answer.includes('حضر مبكرًا'), 'early check-in must be noted');
  // حسن checked in early: 'حاضر'. سامي has no log yet: 'متوقع', never 'غائب'.
  assert.ok(!r.answer.includes('سامي مساء (موظف استقبال — غائب)'), 'next-shift staff must not be called absent');
  const staff = r.rich.staff || [];
  assert.equal(staff.length, 2);
  const byName = new Map<string, any>(staff.map((x: any) => [x.name, x] as [string, any]));
  assert.equal(byName.get('حسن علي').stateAr, 'حاضر');
  assert.equal(byName.get('سامي مساء').stateAr, 'متوقع');
  // A second EVENING employee on leave: coming drops, leave is named.
  const eve2 = plantEmployee(db, { code: 'EMP-SH-06', fullName: 'كريم مساء', dept: 'الاستقبال', jobTitle: 'موظف استقبال', shift: 'EVENING' });
  plantLeave(db, { employeeId: eve2 });
  const r2 = await ask(api, mgr, 'مين جاي الوردية اللي جاية؟');
  assert.equal(r2.rich.summary.nextExpected, 3);
  assert.equal(r2.rich.summary.nextComing, 2);
  assert.ok(r2.answer.includes('كريم مساء') && r2.answer.includes('إجازة'), 'on-leave next-shift staff must be named as not coming');
});

test('5. shift_shortage: missing staff is an unmissable verdict + substitute pool', async (t) => {
  const { baseUrl, close } = await bootFresh();
  t.after(close);
  const api = makeApi(baseUrl);
  const { mgr } = await loginAll(api);
  const db = getDb();
  seedScenario(db);
  const r = await ask(api, mgr, 'فيه نقص في الورديات؟');
  assert.equal(r.intent, 'shift_shortage');
  assert.equal(r.refused, false);
  // MORNING missing: خالد (no log). NIGHT: ليلى on leave.
  assert.ok(r.answer.includes('فيه نقص'), 'verdict must lead with a shortage');
  assert.ok(r.answer.includes('خالد أحمد'), 'missing staff must be named');
  assert.ok(r.answer.includes('ليلى حسن'), 'on-leave next-shift staff must be named');
  assert.equal(r.rich.summary.hasShortage, true);
  assert.ok(r.answer.includes('بديل سمير'), 'the present substitute pool must be named');
  const morningGroup = (r.rich.groups || []).find((g: any) => g.key === 'MORNING');
  assert.equal(morningGroup.missing, 1);
});

test('6. shift_shortage: no shortage when every shift is staffed', async (t) => {
  const { baseUrl, close } = await bootFresh();
  t.after(close);
  const api = makeApi(baseUrl);
  const { mgr } = await loginAll(api);
  const db = getDb();
  const { khalidId, hassanId } = seedScenario(db);
  const today = todayISO();
  // Everyone present; ليلى's leave is cancelled by removing it (fresh
  // seed has no leave — re-create the scenario without leave instead:
  // delete the planted leave row so NIGHT is staffed).
  const laylaRow = db.prepare(`SELECT id FROM employees WHERE employee_code = 'EMP-SH-03'`).get() as { id: number };
  db.prepare(`DELETE FROM leave_requests WHERE employee_id = ?`).run(laylaRow.id);
  plantAttendance(db, { employeeId: khalidId, shift: 'MORNING', checkInAt: `${today} 08:02:00`, status: 'PRESENT' });
  plantAttendance(db, { employeeId: hassanId, shift: 'EVENING', checkInAt: `${today} 16:00:00`, status: 'PRESENT' });
  plantAttendance(db, {
    employeeId: laylaRow.id,
    shift: 'NIGHT',
    checkInAt: `${today} 22:00:00`,
    status: 'PRESENT'
  });
  const r = await ask(api, mgr, 'فيه نقص في الورديات؟');
  assert.equal(r.intent, 'shift_shortage');
  assert.ok(r.answer.includes('مفيش نقص'), 'verdict must be a clean bill when staffed');
  assert.equal(r.rich.summary.hasShortage, false);
});

test('7. shift_handover: closed-shift chain + custody handovers today', async (t) => {
  const { baseUrl, close } = await bootFresh();
  t.after(close);
  const api = makeApi(baseUrl);
  const { mgr } = await loginAll(api);
  const db = getDb();
  const mgrId = userId(db, 'manager');
  const recId = userId(db, 'reception');
  const today = todayISO();
  // RECEIVED MORNING shift: opened by عمر, closed by طارق, received by طارق, variance +50.
  const shiftId = plantShift(db, {
    number: 'SH-2026-0002',
    name: 'MORNING',
    status: 'RECEIVED',
    openedBy: recId,
    openedAt: `${today} 08:00:00`,
    closedBy: mgrId,
    closedAt: `${today} 16:05:00`,
    receivedBy: mgrId,
    receivedAt: `${today} 16:30:00`,
    variance: 50
  });
  // Custody handover today: عمر → طارق, 5000 EGP, COMPLETED.
  plantCustody(db, { shiftId, fromUserId: recId, toUserId: mgrId, amount: 5000, status: 'COMPLETED', acceptedBy: mgrId });
  const r = await ask(api, mgr, 'مين استلم من مين؟');
  assert.equal(r.intent, 'shift_handover');
  assert.equal(r.refused, false);
  assert.ok(r.answer.includes('عمر خالد'), 'opener must be named');
  assert.ok(r.answer.includes('طارق منصور'), 'closer/receiver must be named');
  assert.ok(r.answer.includes('5000'), 'custody amount must be shown');
  assert.ok(r.answer.includes('تم'), 'completed custody must be marked done');
  assert.ok(r.answer.includes('+50'), 'variance must be shown');
  assert.equal(r.rich.lastShift.shiftNumber, 'SH-2026-0002');
  assert.equal(r.rich.handovers.length, 1);
  assert.ok(r.rich.handovers[0].fromName.includes('عمر خالد'), 'fromName must be the opener');
  assert.ok(r.rich.handovers[0].toName.includes('طارق منصور'), 'toName must be the receiver');
  assert.equal(r.rich.handovers[0].amount, 5000);
  // Cross-check the direct source rows.
  const row = db.prepare(`SELECT * FROM fd_shifts WHERE id = ?`).get(shiftId) as Record<string, unknown>;
  assert.equal(String(row.shift_number), 'SH-2026-0002');
  assert.equal(Number(row.variance), 50);
});

test('8. shift_absence matches late_today absent list + cover never the absentee', async (t) => {
  const { baseUrl, close } = await bootFresh();
  t.after(close);
  const api = makeApi(baseUrl);
  const { mgr } = await loginAll(api);
  const db = getDb();
  const { hassanId } = seedScenario(db);
  const today = todayISO();
  // حسن (EVENING) present, so the only absentee is خالد (MORNING, no log).
  plantAttendance(db, { employeeId: hassanId, shift: 'EVENING', checkInAt: `${today} 16:00:00`, status: 'PRESENT' });
  const r = await ask(api, mgr, 'مين غايب النهاردة؟');
  assert.equal(r.intent, 'shift_absence');
  assert.equal(r.refused, false);
  assert.ok(r.answer.includes('خالد أحمد'), 'absentee must be named');
  assert.ok(r.answer.includes('ليلى حسن'), 'on-leave staff must be named');
  assert.ok(r.answer.includes('عمر خالد'), 'cover suggestion must name a present same-shift colleague');
  const row = (r.rich.absent || []).find((a: any) => a.name === 'خالد أحمد');
  assert.ok(row, 'rich must carry the absentee row');
  assert.ok(!row.suggestedCover.includes('خالد أحمد'), 'the absentee must never be suggested as their own cover');
  assert.ok(row.suggestedCover.includes('عمر خالد'), 'cover must be a present reception colleague');
  // Same absent names as the late_today answer (on-leave staff is not
  // absent in either: getLateToday skips approved leave).
  const late = await ask(api, mgr, 'مين متأخر النهاردة؟');
  assert.equal(late.intent, 'late_today');
  assert.ok(late.answer.includes('خالد أحمد'), 'late_today must list the same absentee');
  assert.ok(!late.answer.includes('ليلى حسن'), 'on-leave staff is not absent in late_today');
});

test('9. refusal: roles without shifts.view get nothing (no names, no numbers)', async (t) => {
  const { baseUrl, close } = await bootFresh();
  t.after(close);
  const api = makeApi(baseUrl);
  const { hk, buffet } = await loginAll(api);
  const db = getDb();
  seedScenario(db);
  const questions = [
    'مين في الوردية دلوقتي؟',
    'مين جاي الوردية اللي جاية؟',
    'فيه نقص في الورديات؟',
    'مين استلم من مين؟',
    'مين غايب النهاردة؟'
  ];
  for (const token of [hk, buffet]) {
    for (const q of questions) {
      const r = await ask(api, token, q);
      assert.equal(r.refused, true, `"${q}" must be refused for roles without shifts.view`);
      assert.equal(r.rich, null);
      for (const name of ['عمر خالد', 'فاطمة السيد', 'خالد أحمد', 'حسن علي', 'SH-2026-0001']) {
        assert.ok(!r.answer.includes(name), `refusal must not leak ${name}`);
      }
    }
  }
});

test('11. reception scoping: next / shortage / absence stay in her own shift', async (t) => {
  const { baseUrl, close } = await bootFresh();
  t.after(close);
  const api = makeApi(baseUrl);
  const { rec } = await loginAll(api);
  const db = getDb();
  seedScenario(db);
  // Reception (MORNING scope). Next shift is EVENING — not hers.
  const nxt = await ask(api, rec, 'مين جاي الوردية اللي جاية؟');
  assert.equal(nxt.intent, 'shift_next');
  assert.equal(nxt.refused, false);
  assert.ok(nxt.answer.includes('مسائية'), 'next shift name is shift-level info');
  assert.ok(nxt.answer.includes('المتوقع 1'), 'next shift counts are shift-level info');
  assert.ok(!nxt.answer.includes('حسن علي'), 'next-shift staff names must not leak to another shift');
  assert.equal((nxt.rich.staff || []).length, 0, 'rich must not carry out-of-scope names either');
  // Shortage: her MORNING shift is short (خالد absent); the NIGHT leave
  // (ليلى) is out of scope and must not be named.
  const sh = await ask(api, rec, 'فيه نقص في الورديات؟');
  assert.equal(sh.intent, 'shift_shortage');
  assert.ok(sh.answer.includes('فيه نقص'), 'her own shift is short');
  assert.ok(sh.answer.includes('خالد أحمد'), 'her own missing staff is named');
  assert.ok(!sh.answer.includes('ليلى حسن'), 'another shift’s leave must not leak');
  assert.deepEqual((sh.rich.groups || []).map((g: any) => g.key), ['MORNING']);
  // Absence: only her MORNING absentee; the NIGHT leave is out of scope.
  const ab = await ask(api, rec, 'مين غايب النهاردة؟');
  assert.equal(ab.intent, 'shift_absence');
  assert.ok(ab.answer.includes('خالد أحمد'));
  assert.ok(!ab.answer.includes('ليلى حسن'), 'another shift’s leave must not leak');
  assert.equal(ab.rich.presentCount, 3);
  assert.equal(ab.rich.totalStaff, 4);

  // NIGHT receptionist: her shift is short (ليلى on leave), not MORNING.
  const night = plantReceptionist(db, { code: 'EMP-SH-05', username: 'recnight', fullName: 'سلمى ليل', shift: 'NIGHT' });
  plantAttendance(db, { employeeId: night.employeeId, shift: 'NIGHT', checkInAt: `${todayISO()} 22:00:00`, status: 'PRESENT' });
  const nightTok = await loginAs(api, 'recnight');
  const sh2 = await ask(api, nightTok, 'فيه نقص في الورديات؟');
  assert.ok(sh2.answer.includes('فيه نقص'), 'her NIGHT shift is short (leave)');
  assert.ok(sh2.answer.includes('ليلى حسن'), 'her own on-leave staff is named');
  assert.ok(!sh2.answer.includes('خالد أحمد'), 'another shift’s missing staff must not leak');
  const nxt2 = await ask(api, nightTok, 'مين جاي الوردية اللي جاية؟');
  assert.ok(!nxt2.answer.includes('حسن علي'), 'EVENING names must not leak to the NIGHT receptionist');
});

test('12. receptionist whose shift IS the next shift sees its names', async (t) => {
  const { baseUrl, close } = await bootFresh();
  t.after(close);
  const api = makeApi(baseUrl);
  const { rec } = await loginAll(api);
  const db = getDb();
  const recId = userId(db, 'reception');
  const today = todayISO();
  // Current shift is EVENING (OPEN); the next shift is NIGHT.
  plantShift(db, { number: 'SH-2026-0003', name: 'EVENING', status: 'OPEN', openedBy: recId, openedAt: `${today} 16:00:00` });
  const laylaId = plantEmployee(db, { code: 'EMP-SH-03', fullName: 'ليلى حسن', dept: 'الاستقبال', jobTitle: 'موظفة استقبال', shift: 'NIGHT' });
  void laylaId;
  const night = plantReceptionist(db, { code: 'EMP-SH-05', username: 'recnight', fullName: 'سلمى ليل', shift: 'NIGHT' });
  const nightTok = await loginAs(api, 'recnight');
  const r = await ask(api, nightTok, 'مين جاي الوردية اللي جاية؟');
  assert.equal(r.intent, 'shift_next');
  assert.ok(r.answer.includes('ليلية'), 'next shift is NIGHT');
  // The next shift IS her shift — names are in scope.
  assert.ok(r.answer.includes('ليلى حسن') && r.answer.includes('سلمى ليل'), 'her own next-shift staff are named');
  assert.equal(r.rich.summary.nextExpected, 2);
  assert.equal(r.rich.summary.nextComing, 2);
  const staff = r.rich.staff || [];
  assert.equal(staff.length, 2);
  assert.ok(staff.every((x: any) => x.stateAr === 'متوقع'), 'neither has checked in yet — both expected');
  void rec;
  void night;
});

test('10. no regression: late_today + hk_assignment still route', async (t) => {
  const { baseUrl, close } = await bootFresh();
  t.after(close);
  const api = makeApi(baseUrl);
  const { mgr } = await loginAll(api);
  const late = await ask(api, mgr, 'مين متأخر النهاردة؟');
  assert.equal(late.intent, 'late_today');
  const hk = await ask(api, mgr, 'مين ينظف إيه النهاردة؟');
  assert.equal(hk.intent, 'hk_assignment');
  const bare = await ask(api, mgr, 'مين غايب؟');
  assert.equal(bare.intent, 'late_today');
});
