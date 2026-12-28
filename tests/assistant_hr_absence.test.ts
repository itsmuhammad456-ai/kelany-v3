import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { detectIntent } from '../server/services/assistantService.ts';
import { addDaysISO } from '../server/utils/crypto.ts';

/**
 * AI HR absence & performance acceptance tests (wave-3 item 14).
 *
 * READ-ONLY. The assistant never records attendance, never changes
 * points, never moves money and never touches a salary column: it
 * reads the live HR sources and answers which employees were most
 * absent this month, how one employee performed, and who leads the
 * points ranking.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `attendance_events` (migration 037): event_type IN / OUT with
 *   `event_at` (ISO timestamp) and `event_date`; lateness is
 *   computed by computeMonthAttendance() in attendanceService.ts
 *   from the IN time vs shift start + 15-minute grace (MORNING
 *   08:00, DAY 09:00). A month has NO weekly-off calendar
 *   (design §3.2): the month itself is the schedule, so a day
 *   with no IN event and no approved leave is ABSENT.
 * - `leave_requests` (migration 005): leave_type ANNUAL / SICK /
 *   UNPAID / EMERGENCY, status APPROVED; ANNUAL/SICK/EMERGENCY
 *   are paid leave, UNPAID is unpaid.
 * - `housekeeping_points_ledger` (migration 029): CLEAN_BASE
 *   events earn 10 points per completed room; leaderboard() in
 *   housekeepingService.ts ('month' period) ranks them.
 * - «مين متأخر النهاردة؟» is ALREADY answered by rule 8
 *   late_today and «مين غايب النهاردة؟» by shifts 0c4
 *   shift_absence — this track does NOT rebuild them.
 * - Seed employees (all test data, property timezone Africa/Cairo):
 *   عمر خالد EMP-001 (الاستقبال, MORNING), فاطمة السيد EMP-002
 *   (النظافة, MORNING), مصطفى بدر EMP-003 (الصيانة, DAY),
 *   منى علي EMP-004 (المطعم والبوفيه, MORNING). Seed users
 *   include `hr` (دينا شوقي, HR_STAFF, holds hr.manage).
 *   The seed has NO attendance events at all.
 *
 * Planted scenario (days are day-of-month, filtered to <= today,
 * so the expectations are computed from the planted lists, not
 * hard-coded to one date):
 * - مصطفى بدر: present days 1, 2, 9 (IN 09:00); late day 6
 *   (IN 09:30 = 15 min late); absent days 3, 4, 5, 7, 8;
 *   10 points (1 room, day 1).
 * - عمر خالد: present days 1, 3, 4, 7, 8, 9 (IN 08:00); late
 *   day 2 (IN 08:25 = 10 min late); absent days 5, 6.
 * - فاطمة السيد: present days 1-8 (IN 08:00); late day 9
 *   (IN 08:20 = 5 min late); 30 points (3 rooms, days 1-3).
 * - منى علي: present days 1, 2, 3, 5, 6, 7, 8, 9; ANNUAL leave
 *   day 4 (approved).
 * - مصطفى أحمد (planted EMP-005, الصيانة, DAY): present every
 *   day so far (IN 09:00) — exists so the name «مصطفى» is
 *   ambiguous, and so the ranking has a 0-absence employee.
 *
 * Expected counts on Dec 9 (9 days so far): مصطفى بدر absent 5 /
 * late 1 (15 min) / present 3 / 10 pts; عمر خالد absent 2 / late
 * 1 (10 min) / present 6; فاطمة السيد present 8 / late 1 (5 min)
 * / 30 pts; منى علي present 8 / leave 1 (paid); مصطفى أحمد
 * present 9 / absent 0. Absence ranking: مصطفى بدر، عمر خالد،
 * فاطمة السيد، مصطفى أحمد، منى علي. Late ranking: مصطفى بدر
 * (15)، عمر خالد (10)، فاطمة السيد (5)، منى علي / مصطفى أحمد
 * (0). Points ranking: فاطمة السيد 30، مصطفى بدر 10.
 *
 * Privacy: another employee's absence/performance is for the
 * manager and the HR manager only (holders of hr.manage). An
 * employee sees only his OWN figures. No salary ever appears in
 * an answer or rich payload (seed salaries 9500/7800/8500/7500
 * are asserted absent), no national ID number, dates are day +
 * month labels only.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-hr-${Date.now()}-${bootN}.db`);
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

/** Today in Africa/Cairo (the seed property timezone). */
function cairoToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

const MONTH_NAMES_AR = [
  'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
  'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'
];

/** No national ID number, no salary word and no seed salary figure. */
function assertNoPiiOrSalary(answer: string) {
  assert.doesNotMatch(answer, /\d{14}/, `answer must not contain a national ID number: ${answer}`);
  assert.doesNotMatch(answer, /مرتب|راتب|صافي|إجمالي الراتب/, `answer must not mention salaries: ${answer}`);
  assert.doesNotMatch(answer, /9,?500|7,?800|8,?500|7,?500/, `answer must not contain a seed salary figure: ${answer}`);
}

/** Plant the HR scenario straight into the DB; returns expectations. */
function plantScenario(): {
  today: string;
  dayNum: number;
  monthName: string;
  mustafa: { present: number; late: number; lateMinutes: number; absent: number; points: number; rooms: number; absentDays: number[] };
  omar: { present: number; late: number; lateMinutes: number; absent: number };
  fatma: { present: number; late: number; lateMinutes: number; absent: number; points: number; rooms: number };
  mona: { present: number; leave: number; absent: number };
  ahmed: { present: number; absent: number };
} {
  const db = getDb();
  const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
  const manager = Number((db.prepare("SELECT id FROM users WHERE username = 'manager'").get() as { id: number }).id);
  const empId = (code: string) =>
    Number((db.prepare('SELECT id FROM employees WHERE property_id = ? AND employee_code = ?').get(pid, code) as { id: number }).id);
  const userId = (username: string) =>
    Number((db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number }).id);
  const today = cairoToday();
  const dayNum = Number(today.slice(8, 10));
  const monthName = MONTH_NAMES_AR[Number(today.slice(5, 7)) - 1];
  const first = `${today.slice(0, 7)}-01`;
  const day = (n: number) => addDaysISO(first, n - 1);
  const inMonth = (days: number[]) => days.filter((n) => n <= dayNum);

  const insertIn = (employeeId: number, date: string, hhmm: string) => {
    db.prepare(
      `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, recorded_by)
       VALUES (?, ?, ?, ?, 'IN', 'MANUAL', ?)`
    ).run(pid, employeeId, `${date}T${hhmm}:00+02:00`, date, manager);
  };
  const insertPoints = (employeeId: number, username: string, date: string, points: number) => {
    db.prepare(
      `INSERT INTO housekeeping_points_ledger (property_id, employee_id, user_id, task_id, event_type, points, period_day, created_by)
       VALUES (?, ?, ?, NULL, 'CLEAN_BASE', ?, ?, ?)`
    ).run(pid, employeeId, userId(username), points, date, manager);
  };

  const mustafaId = empId('EMP-003');
  const omarId = empId('EMP-001');
  const fatmaId = empId('EMP-002');
  const monaId = empId('EMP-004');

  // Extra employee so «مصطفى» is ambiguous (present every day so far).
  const ahmedId = Number(db.prepare(
    `INSERT INTO employees (property_id, employee_code, full_name, department, job_title, hire_date, base_salary, shift_name, is_active, employment_status)
     VALUES (?, 'EMP-005', 'مصطفى أحمد', 'الصيانة', 'فني صيانة', '2026-01-01', 8000, 'DAY', 1, 'ACTIVE')`
  ).run(pid).lastInsertRowid);

  const mustafaPresent = inMonth([1, 2, 9]);
  const mustafaLate = inMonth([6]);
  for (const n of mustafaPresent) insertIn(mustafaId, day(n), '09:00');
  for (const n of mustafaLate) insertIn(mustafaId, day(n), '09:30');
  const mustafaPointsDays = inMonth([1]);
  for (const n of mustafaPointsDays) insertPoints(mustafaId, 'maintenance', day(n), 10);

  const omarPresent = inMonth([1, 3, 4, 7, 8, 9]);
  const omarLate = inMonth([2]);
  for (const n of omarPresent) insertIn(omarId, day(n), '08:00');
  for (const n of omarLate) insertIn(omarId, day(n), '08:25');

  const fatmaPresent = inMonth([1, 2, 3, 4, 5, 6, 7, 8]);
  const fatmaLate = inMonth([9]);
  for (const n of fatmaPresent) insertIn(fatmaId, day(n), '08:00');
  for (const n of fatmaLate) insertIn(fatmaId, day(n), '08:20');
  const fatmaPointsDays = inMonth([1, 2, 3]);
  for (const n of fatmaPointsDays) insertPoints(fatmaId, 'housekeeping', day(n), 10);

  const monaPresent = inMonth([1, 2, 3, 5, 6, 7, 8, 9]);
  const monaLeave = inMonth([4]);
  for (const n of monaPresent) insertIn(monaId, day(n), '08:00');
  for (const n of monaLeave) {
    db.prepare(
      `INSERT INTO leave_requests (property_id, employee_id, leave_type, start_date, end_date, status, approved_by)
       VALUES (?, ?, 'ANNUAL', ?, ?, 'APPROVED', ?)`
    ).run(pid, monaId, day(n), day(n), manager);
  }

  const ahmedPresent = inMonth(Array.from({ length: dayNum }, (_, i) => i + 1));
  for (const n of ahmedPresent) insertIn(ahmedId, day(n), '09:00');

  // Date-aware expectations (Batch D): the scenario plants days 1-9,
  // but the assistant counts the WHOLE elapsed month. Weekly-rest
  // policy would also turn Fridays into REST (not absent), which
  // depends on the calendar — pin everyone to NONE and compute
  // absence as elapsed days minus attended/leave, so the test holds
  // on any run date (it broke on 2026-12-22: 13 absent, not 2).
  db.prepare("UPDATE employees SET leave_policy = 'NONE' WHERE property_id = ?").run(pid);
  const elapsed = Array.from({ length: dayNum }, (_, i) => i + 1);
  const absentOf = (attended: number[], leave: number[] = []) =>
    elapsed.filter((n) => !attended.includes(n) && !leave.includes(n));
  const mustafaAbsentAll = absentOf([...mustafaPresent, ...mustafaLate]);
  const omarAbsentAll = absentOf([...omarPresent, ...omarLate]);
  const fatmaAbsentAll = absentOf([...fatmaPresent, ...fatmaLate]);
  const monaAbsentAll = absentOf(monaPresent, monaLeave);

  return {
    today,
    dayNum,
    monthName,
    mustafa: {
      present: mustafaPresent.length,
      late: mustafaLate.length,
      lateMinutes: mustafaLate.length > 0 ? 15 : 0,
      absent: mustafaAbsentAll.length,
      points: mustafaPointsDays.length * 10,
      rooms: mustafaPointsDays.length,
      absentDays: mustafaAbsentAll
    },
    omar: {
      present: omarPresent.length,
      late: omarLate.length,
      lateMinutes: omarLate.length > 0 ? 10 : 0,
      absent: omarAbsentAll.length
    },
    fatma: {
      present: fatmaPresent.length,
      late: fatmaLate.length,
      lateMinutes: fatmaLate.length > 0 ? 5 : 0,
      absent: fatmaAbsentAll.length,
      points: fatmaPointsDays.length * 10,
      rooms: fatmaPointsDays.length
    },
    mona: { present: monaPresent.length, leave: monaLeave.length, absent: monaAbsentAll.length },
    ahmed: { present: ahmedPresent.length, absent: 0 }
  };
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const DETECTION_CASES: Array<{ q: string; intent: string; period?: string; sortBy?: string; query?: string; dept?: string }> = [
  { q: 'مين غاب أكتر الشهر ده؟', intent: 'hr_absence_month', period: 'this_month', sortBy: 'absent' },
  { q: 'مين غاب أكتر الشهر اللي فات؟', intent: 'hr_absence_month', period: 'last_month', sortBy: 'absent' },
  { q: 'مين غايب أكتر الشهر ده؟', intent: 'hr_absence_month', period: 'this_month', sortBy: 'absent' },
  { q: 'مين غايب من الموظفين الشهر ده؟', intent: 'hr_absence_month', period: 'this_month', sortBy: 'absent' },
  { q: 'مين متأخر الشهر ده؟', intent: 'hr_absence_month', period: 'this_month', sortBy: 'late' },
  { q: 'مين غاب أكتر من النظافة الشهر ده؟', intent: 'hr_absence_month', period: 'this_month', sortBy: 'absent', dept: 'النظافة' },
  { q: 'مين غاب أكتر من الصيانة الشهر ده؟', intent: 'hr_absence_month', period: 'this_month', sortBy: 'absent', dept: 'الصيانة' },
  { q: 'أداء الموظف مصطفى بدر عامل إزاي؟', intent: 'hr_performance', period: 'this_month', query: 'مصطفي بدر' },
  { q: 'أداء الموظف فاطمة السيد عامل إزاي؟', intent: 'hr_performance', period: 'this_month', query: 'فاطمه السيد' },
  { q: 'تقييم أداء مصطفى', intent: 'hr_performance', query: 'مصطفي' },
  { q: 'أدائي عامل إزاي؟', intent: 'hr_performance', period: 'this_month' },
  { q: 'نقاطي كام الشهر ده؟', intent: 'hr_performance', period: 'this_month' },
  { q: 'غيابي الشهر ده كام يوم؟', intent: 'hr_absence_month', period: 'this_month', sortBy: 'absent' },
  { q: 'مين الأول في النقاط الشهر ده؟', intent: 'hr_points_month', period: 'this_month' },
  { q: 'ترتيب النقاط الشهر اللي فات عامل إزاي؟', intent: 'hr_points_month', period: 'last_month' }
];

for (const c of DETECTION_CASES) {
  test(`detect: ${c.q} -> ${c.intent}`, () => {
    const d = detectIntent(c.q);
    assert.equal(d.intent, c.intent, `expected ${c.intent}, got ${d.intent} for «${c.q}»`);
    if (c.period) assert.equal(d.hrPeriod, c.period);
    if (c.sortBy) assert.equal(d.hrSortBy, c.sortBy);
    if (c.query) assert.equal(d.hrEmployeeQuery, c.query);
    if (c.dept) assert.equal(d.hrDepartment, c.dept);
  });
}

test('detect: today questions and other owners are NOT HR-month questions', () => {
  // Already answered elsewhere — this track does not rebuild them.
  assert.equal(detectIntent('مين متأخر النهاردة؟').intent, 'late_today');
  assert.equal(detectIntent('مين غايب النهاردة؟').intent, 'shift_absence');
  assert.equal(detectIntent('مين غايب من النظافة النهاردة؟').intent, 'hk_absence');
  assert.equal(detectIntent('مين الأول في النظافة؟').intent, 'ops_leaderboard');
  assert.equal(detectIntent('مين الأول في النقاط النهاردة؟').intent, 'hk_points_leader');
  // A role question with no absence/performance context stays unknown.
  assert.equal(detectIntent('موظف الصيانة مين؟').intent, 'unknown');
  // Bare maintenance questions stay the ops summary (0c12).
  assert.equal(detectIntent('إيه الصيانة المتكررة المستحقة؟').intent, 'ops_maintenance');
  assert.equal(detectIntent('صيانة متأخرة الشهر ده؟').intent, 'ops_maintenance');
  // A review reply is a draft, not a performance answer.
  const d1 = detectIntent('رد على تقييم سلبي');
  assert.notEqual(d1.intent, 'hr_performance');
  assert.notEqual(d1.intent, 'hr_absence_month');
  // An imperative is an action, never an HR lookup.
  const d2 = detectIntent('سجل غياب مصطفى');
  assert.notEqual(d2.intent, 'hr_performance');
  assert.notEqual(d2.intent, 'hr_absence_month');
  // A money question stays with folio/CRM, never HR.
  const d3 = detectIntent('مرتب مصطفى كام؟');
  assert.notEqual(d3.intent, 'hr_performance');
  assert.notEqual(d3.intent, 'hr_absence_month');
  assert.notEqual(d3.intent, 'hr_points_month');
  // A birthday question stays a draft, never HR.
  const d4 = detectIntent('عيد ميلاد الموظف مصطفى امتى؟');
  assert.notEqual(d4.intent, 'hr_performance');
  assert.notEqual(d4.intent, 'hr_absence_month');
});

/* ------------------------------------------------------------------ */
/* live                                                                */
/* ------------------------------------------------------------------ */

test('live: seed only — no attendance events, ranking is all-absent with a plain note', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    // No weekly rest in this scenario: absence must equal elapsed days
    // on any calendar date (Fridays would otherwise be REST).
    getDb().prepare("UPDATE employees SET leave_policy = 'NONE'").run();
    const today = cairoToday();
    const dayNum = Number(today.slice(8, 10));
    const r = await ask(api, manager, 'مين غاب أكتر الشهر ده؟');
    assert.equal(r.intent, 'hr_absence_month');
    assert.equal(r.rich.kind, 'hr');
    assert.equal(r.rich.section, 'absence_month');
    assert.equal(r.rich.ownOnly, false);
    assert.equal(r.rich.noRecords, true);
    assert.equal(r.rich.daysSoFar, dayNum);
    assert.equal(r.rich.rows.length, 4);
    for (const row of r.rich.rows) {
      assert.equal(row.absentDays, dayNum, `seed employee ${row.fullName} should be absent every day so far`);
      assert.equal(row.presentDays, 0);
      assert.equal(row.points, 0);
    }
    assert.match(r.answer, /مفيش أي تسجيل حضور/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted absence ranking — مصطفى بدر first, late sort, department filter', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const exp = plantScenario();
    const r = await ask(api, manager, 'مين غاب أكتر الشهر ده؟');
    assert.equal(r.intent, 'hr_absence_month');
    assert.equal(r.rich.kind, 'hr');
    assert.equal(r.rich.section, 'absence_month');
    assert.equal(r.rich.noRecords, false);
    assert.equal(r.rich.rows.length, 5);
    // Expected order: absent desc, then late desc. After day 9 منى
    // (absent since day 10) passes مصطفى أحمد (never absent); on
    // day 9 itself both are 0-absent and name order decides.
    const expectedOrder = exp.dayNum > 9
      ? ['مصطفى بدر', 'عمر خالد', 'فاطمة السيد', 'منى علي', 'مصطفى أحمد']
      : ['مصطفى بدر', 'عمر خالد', 'فاطمة السيد', 'مصطفى أحمد', 'منى علي'];
    assert.deepEqual(r.rich.rows.map((x: any) => x.fullName), expectedOrder);
    const [m, o, f] = r.rich.rows;
    assert.equal(m.absentDays, exp.mustafa.absent);
    assert.equal(m.lateDays, exp.mustafa.late);
    assert.equal(m.lateMinutesTotal, exp.mustafa.lateMinutes);
    assert.equal(m.presentDays, exp.mustafa.present);
    assert.equal(m.points, exp.mustafa.points);
    assert.equal(o.absentDays, exp.omar.absent);
    assert.equal(o.lateMinutesTotal, exp.omar.lateMinutes);
    assert.equal(f.lateDays, exp.fatma.late);
    assert.equal(f.lateMinutesTotal, exp.fatma.lateMinutes);
    assert.ok(r.answer.indexOf('مصطفى بدر') < r.answer.indexOf('عمر خالد'));
    assert.match(r.answer, new RegExp(`غاب ${exp.mustafa.absent}`));
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));

    // Late ranking: late minutes desc, then absent desc as tie-break
    // (same resulting order as the absence ranking in this scenario).
    const late = await ask(api, manager, 'مين متأخر الشهر ده؟');
    assert.equal(late.intent, 'hr_absence_month');
    assert.equal(late.rich.sortBy, 'late');
    assert.deepEqual(late.rich.rows.map((x: any) => x.fullName), expectedOrder);
    assert.equal(late.rich.rows[0].lateMinutesTotal, exp.mustafa.lateMinutes);

    // Department filter: النظافة has only فاطمة السيد.
    const dept = await ask(api, manager, 'مين غاب أكتر من النظافة الشهر ده؟');
    assert.equal(dept.intent, 'hr_absence_month');
    assert.equal(dept.rich.departmentFilter, 'النظافة');
    assert.equal(dept.rich.rows.length, 1);
    assert.equal(dept.rich.rows[0].fullName, 'فاطمة السيد');
    assertNoPiiOrSalary(dept.answer);
  } finally {
    await close();
  }
});

test('live: planted performance — مصطفى بدر, فاطمة السيد, منى علي', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const exp = plantScenario();

    const m = await ask(api, manager, 'أداء الموظف مصطفى بدر عامل إزاي؟');
    assert.equal(m.intent, 'hr_performance');
    assert.equal(m.rich.kind, 'hr');
    assert.equal(m.rich.section, 'performance');
    assert.equal(m.rich.employee.fullName, 'مصطفى بدر');
    assert.equal(m.rich.employee.absentDays, exp.mustafa.absent);
    assert.equal(m.rich.employee.presentDays, exp.mustafa.present);
    assert.equal(m.rich.employee.lateDays, exp.mustafa.late);
    assert.equal(m.rich.employee.lateMinutesTotal, exp.mustafa.lateMinutes);
    assert.equal(m.rich.employee.points, exp.mustafa.points);
    assert.equal(m.rich.employee.roomsCompleted, exp.mustafa.rooms);
    assert.deepEqual(m.rich.employee.absentDates.map((d: any) => d.date), exp.mustafa.absentDays.map((n) => addDaysISO(`${exp.today.slice(0, 7)}-01`, n - 1)));
    assert.match(m.answer, new RegExp(`غاب ${exp.mustafa.absent}`));
    assert.match(m.answer, new RegExp(`${exp.mustafa.absentDays[0]} ${exp.monthName}`));
    assert.match(m.answer, new RegExp(`${exp.mustafa.lateMinutes} دقيقة`));
    assert.match(m.answer, new RegExp(`${exp.mustafa.points} نقطة`));
    assertNoPiiOrSalary(m.answer);
    assertNoPiiOrSalary(JSON.stringify(m.rich));

    const f = await ask(api, manager, 'أداء الموظف فاطمة السيد عامل إزاي؟');
    assert.equal(f.intent, 'hr_performance');
    assert.equal(f.rich.employee.fullName, 'فاطمة السيد');
    assert.equal(f.rich.employee.presentDays, exp.fatma.present);
    assert.equal(f.rich.employee.lateDays, exp.fatma.late);
    assert.equal(f.rich.employee.lateMinutesTotal, exp.fatma.lateMinutes);
    assert.equal(f.rich.employee.absentDays, exp.fatma.absent);
    assert.equal(f.rich.employee.points, exp.fatma.points);
    assert.equal(f.rich.employee.roomsCompleted, exp.fatma.rooms);
    assert.match(f.answer, new RegExp(`${exp.fatma.points} نقطة`));

    const mona = await ask(api, manager, 'أداء الموظف منى علي عامل إزاي؟');
    assert.equal(mona.intent, 'hr_performance');
    assert.equal(mona.rich.employee.fullName, 'منى علي');
    assert.equal(mona.rich.employee.presentDays, exp.mona.present);
    assert.equal(mona.rich.employee.leaveDays, exp.mona.leave);
    assert.equal(mona.rich.employee.paidLeaveDays, exp.mona.leave);
    assert.equal(mona.rich.employee.absentDays, exp.mona.absent);
    assert.match(mona.answer, /إجازة 1 يوم/);

    // Ambiguous first name: «مصطفى» alone matches two employees.
    const amb = await ask(api, manager, 'أداء الموظف مصطفى عامل إزاي؟');
    assert.equal(amb.intent, 'hr_performance');
    assert.equal(amb.rich.candidates.length, 2);
    assert.match(amb.answer, /أكتر من موظف/);

    // Unknown employee: honest not-found, no invented figures.
    const nf = await ask(api, manager, 'أداء الموظف سعيد محمود عامل إزاي؟');
    assert.equal(nf.intent, 'hr_performance');
    assert.equal(nf.rich.notFound, 'سعيد محمود');
    assert.match(nf.answer, /مفيش موظف نشط بالاسم/);
  } finally {
    await close();
  }
});

test('live: planted points ranking — فاطمة السيد first with 30 points', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const exp = plantScenario();
    const r = await ask(api, manager, 'مين الأول في النقاط الشهر ده؟');
    assert.equal(r.intent, 'hr_points_month');
    assert.equal(r.rich.kind, 'hr');
    assert.equal(r.rich.section, 'points_month');
    assert.equal(r.rich.rows[0].fullName, 'فاطمة السيد');
    assert.equal(r.rich.rows[0].points, exp.fatma.points);
    assert.equal(r.rich.rows[0].roomsCompleted, exp.fatma.rooms);
    assert.equal(r.rich.rows[1].fullName, 'مصطفى بدر');
    assert.equal(r.rich.rows[1].points, exp.mustafa.points);
    assert.ok(r.answer.indexOf('فاطمة السيد') < r.answer.indexOf('مصطفى بدر'));
    assert.match(r.answer, new RegExp(`${exp.fatma.points} نقطة`));
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: last month — no events, noRecords, everyone absent the whole month', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'مين غاب أكتر الشهر اللي فات؟');
    assert.equal(r.intent, 'hr_absence_month');
    assert.equal(r.rich.periodMonth, addDaysISO(cairoToday().slice(0, 7) + '-01', -1).slice(0, 7));
    assert.equal(r.rich.noRecords, true);
    assert.equal(r.rich.rows.length, 5);
    for (const row of r.rich.rows) {
      assert.equal(row.absentDays, r.rich.daysSoFar, `last month should be fully absent for ${row.fullName}`);
    }
    assertNoPiiOrSalary(r.answer);
  } finally {
    await close();
  }
});

test('live: own-only scope — receptionist sees only himself, never a colleague', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const reception = await loginAs(api, 'reception');
    const exp = plantScenario();

    // Ranking as the receptionist: his own summary only.
    const r = await ask(api, reception, 'مين غاب أكتر الشهر ده؟');
    assert.equal(r.intent, 'hr_absence_month');
    assert.equal(r.rich.ownOnly, true);
    assert.equal(r.rich.rows.length, 1);
    assert.equal(r.rich.employee.fullName, 'عمر خالد');
    assert.equal(r.rich.employee.absentDays, exp.omar.absent);
    assert.equal(r.rich.employee.presentDays, exp.omar.present);
    assert.match(r.answer, /غيابك/);
    assert.match(r.answer, new RegExp(`غبت ${exp.omar.absent}`));
    assert.doesNotMatch(r.answer, /مصطفى بدر|فاطمة السيد|منى علي/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));

    // Asking about a colleague: gets his own figures + a plain note.
    const p = await ask(api, reception, 'أداء الموظف مصطفى بدر عامل إزاي؟');
    assert.equal(p.intent, 'hr_performance');
    assert.equal(p.rich.ownOnly, true);
    assert.equal(p.rich.employee.fullName, 'عمر خالد');
    assert.match(p.answer, /أرقامك أنت/);
    assert.doesNotMatch(p.answer, new RegExp(`غاب ${exp.mustafa.absent}`));

    // Own performance with no name.
    const own = await ask(api, reception, 'أدائي عامل إزاي؟');
    assert.equal(own.intent, 'hr_performance');
    assert.equal(own.rich.employee.fullName, 'عمر خالد');
    assert.equal(own.rich.employee.absentDays, exp.omar.absent);

    // Points ranking as the receptionist: his own points only.
    const pts = await ask(api, reception, 'مين الأول في النقاط الشهر ده؟');
    assert.equal(pts.intent, 'hr_points_month');
    assert.equal(pts.rich.ownOnly, true);
    assert.equal(pts.rich.rows.length, 1);
    assert.equal(pts.rich.employee.fullName, 'عمر خالد');
    assert.match(pts.answer, /مفيش نقاط مسجلة لك/);
  } finally {
    await close();
  }
});

test('live: HR manager sees the full scope; accountant has no employee file', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const hr = await loginAs(api, 'hr');
    const accountant = await loginAs(api, 'accountant');
    const exp = plantScenario();

    const r = await ask(api, hr, 'مين غاب أكتر الشهر ده؟');
    assert.equal(r.intent, 'hr_absence_month');
    assert.equal(r.rich.ownOnly, false);
    assert.equal(r.rich.rows.length, 5);
    assert.equal(r.rich.rows[0].fullName, 'مصطفى بدر');
    assert.equal(r.rich.rows[0].absentDays, exp.mustafa.absent);

    const p = await ask(api, hr, 'أداء الموظف فاطمة السيد عامل إزاي؟');
    assert.equal(p.intent, 'hr_performance');
    assert.equal(p.rich.employee.fullName, 'فاطمة السيد');
    assert.equal(p.rich.employee.points, exp.fatma.points);

    const a = await ask(api, accountant, 'مين غاب أكتر الشهر ده؟');
    assert.equal(a.intent, 'hr_absence_month');
    assert.equal(a.rich.ownOnly, true);
    assert.equal(a.rich.notFound, 'no-employee');
    assert.match(a.answer, /مفيش ملف موظف مربوط بحسابك/);
    assertNoPiiOrSalary(a.answer);
  } finally {
    await close();
  }
});
