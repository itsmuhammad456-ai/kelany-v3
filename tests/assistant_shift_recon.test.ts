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
 * AI shift reconciliation acceptance tests (wave-3 item 15).
 *
 * READ-ONLY. The assistant never opens, closes, receives or changes a
 * shift: it reads the live fd_shifts envelope data and answers which
 * shift closed correctly, where the money shortage/overage is, which
 * shifts are still open or unreceived, and one shift's full
 * reconciliation by number.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `fd_shifts` (migration 033): shift_number SH-YYYY-NNNN, shift_name
 *   MORNING/EVENING/NIGHT, shift_date, status OPEN/CLOSED/RECEIVED/
 *   PARTIALLY_RECEIVED/RECEIVED_WITH_SHORTAGE/RECEIVED_WITH_OVERAGE,
 *   opened_by/at, closed_by/at, counted_cash / expected_cash /
 *   variance (CASH only — the variance journal is cash-container
 *   only), variance_reason, method_breakdown_json (stored at close),
 *   received_by/at, ledger_unmatched_count.
 * - `fd_shift_operations`: the frozen snapshot of the shift's pending
 *   operations at close (PAYMENT/EXPENSE, status PENDING/APPROVED/
 *   REJECTED/SKIPPED/FAILED).
 * - Gate: shifts.view (migration 033 grants: RECEPTIONIST,
 *   FRONT_DESK_MANAGER, ACCOUNTING_MANAGER, ACCOUNTANT, TREASURER;
 *   manager/admin hold every permission). Housekeeping, HR staff,
 *   storekeeper and the rest do NOT hold it.
 * - «مين استلم الوردية؟» is ALREADY answered by 0c4 shift_handover
 *   (last shift's receiver + time) and «فيه نقص في الورديات؟»
 *   (bare) by 0c4 shift_shortage (STAFFING) — this track does NOT
 *   rebuild them; it owns only the money reconciliation.
 * - The seed has NO fd_shifts rows at all.
 *
 * Planted scenario (dates are relative to today, so the expectations
 * are computed from the planted lists, not hard-coded to one date):
 * - SH-2026-0001 MORNING yesterday: CLOSED, expected 5,000.00,
 *   counted 4,800.00, variance -200.00 (shortage), reason «فرق عدّ
 *   عند الإغلاق», closed by reception (عمر خالد) 16:10, received by
 *   manager (طارق منصور) 17:30. Breakdown: CASH in 5,000.00 (3 ops:
 *   2 approved + 1 pending 1,000.00), INSTAPAY in 1,200.00 (2 ops
 *   approved). Ops: 5 total (4 approved, 1 pending).
 * - SH-2026-0002 EVENING 2 days ago: RECEIVED, expected 3,000.00,
 *   counted 3,100.00, variance +100.00 (overage), received by
 *   manager. Breakdown: CASH in 3,000.00 (2 ops approved).
 * - SH-2026-0003 NIGHT today: OPEN, opened by reception 22:05.
 *   One pending CASH op 500.00 (live envelope only).
 * - SH-2026-0004 MORNING 3 days ago: CLOSED, expected 2,000.00 =
 *   counted 2,000.00, variance 0, NOT received. Breakdown: CASH in
 *   2,000.00 (1 op approved).
 *
 * Expected: last closed = 0001 (shortage 200); variance yesterday =
 * 0001 only (shortage 200, checked 1); variance all = 0001 + 0002
 * (shortage 200, overage 100, checked 3); open = 0003 OPEN +
 * 0001/0004 CLOSED awaiting receive; one SH-2026-0002 = overage 100
 * RECEIVED; SH-2026-9999 = honest not-found; «وردية رقم 2» finds
 * 0002; current shift live = CASH in 500.00, 1 pending op.
 *
 * Privacy: no salary ever appears in an answer or rich payload (seed
 * salaries 9500/7800/8500/7500 are asserted absent), no national ID
 * number, dates are day + month labels only.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-recon-${Date.now()}-${bootN}.db`);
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

/** No national ID number, no salary word and no seed salary figure.
 * NOTE: bare «صافي» is NOT a salary word here — the shift envelope
 * itself labels each method's net «صافي», so only salary phrases
 * (مرتب / راتب / صافي الراتب) are asserted absent. */
function assertNoPiiOrSalary(answer: string) {
  assert.doesNotMatch(answer, /\d{14}/, `answer must not contain a national ID number: ${answer}`);
  assert.doesNotMatch(answer, /مرتب|راتب|صافي الراتب/, `answer must not mention salaries: ${answer}`);
  assert.doesNotMatch(answer, /9,?500|7,?800|8,?500|7,?500/, `answer must not contain a seed salary figure: ${answer}`);
}

const CASH_BREAKDOWN_0001 = JSON.stringify({
  buckets: [
    { key: 'CASH', labelAr: 'نقدي', labelEn: 'Cash', currency: 'EGP', rate: 1, in: 5000, out: 0, net: 5000, count: 3, pending: 1000, approved: 4000 },
    { key: 'INSTAPAY', labelAr: 'إنستا باي', labelEn: 'InstaPay', currency: 'EGP', rate: 1, in: 1200, out: 0, net: 1200, count: 2, pending: 0, approved: 1200 }
  ],
  baseCurrency: 'EGP'
});
const CASH_BREAKDOWN_0002 = JSON.stringify({
  buckets: [
    { key: 'CASH', labelAr: 'نقدي', labelEn: 'Cash', currency: 'EGP', rate: 1, in: 3000, out: 0, net: 3000, count: 2, pending: 0, approved: 3000 }
  ],
  baseCurrency: 'EGP'
});
const CASH_BREAKDOWN_0004 = JSON.stringify({
  buckets: [
    { key: 'CASH', labelAr: 'نقدي', labelEn: 'Cash', currency: 'EGP', rate: 1, in: 2000, out: 0, net: 2000, count: 1, pending: 0, approved: 2000 }
  ],
  baseCurrency: 'EGP'
});

/** Plant the recon scenario straight into the DB; returns expectations. */
function plantScenario(): { today: string; yesterday: string; monthName: string } {
  const db = getDb();
  const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
  const manager = Number((db.prepare("SELECT id FROM users WHERE username = 'manager'").get() as { id: number }).id);
  const reception = Number((db.prepare("SELECT id FROM users WHERE username = 'reception'").get() as { id: number }).id);
  const fdBox = Number(
    (db.prepare("SELECT id FROM cash_boxes WHERE code = 'CB-FD'").get() as { id: number }).id
  );
  const cashContainer = Number(
    (db.prepare("SELECT id FROM cash_containers WHERE kind = 'CASH' LIMIT 1").get() as { id: number }).id
  );
  const today = cairoToday();
  const yesterday = addDaysISO(today, -1);
  const twoDaysAgo = addDaysISO(today, -2);
  const threeDaysAgo = addDaysISO(today, -3);
  const monthName = MONTH_NAMES_AR[Number(today.slice(5, 7)) - 1];

  const insertShift = (row: Record<string, string | number | null>): number => {
    const cols = Object.keys(row);
    const placeholders = cols.map(() => '?').join(', ');
    return Number(
      db
        .prepare(`INSERT INTO fd_shifts (${cols.join(', ')}) VALUES (${placeholders})`)
        .run(...cols.map((c) => row[c])).lastInsertRowid
    );
  };
  const insertOp = (shiftId: number, op: Record<string, string | number | null>) => {
    const cols = Object.keys(op);
    const placeholders = cols.map(() => '?').join(', ');
    db.prepare(`INSERT INTO fd_shift_operations (${cols.join(', ')}) VALUES (${placeholders})`).run(
      ...cols.map((c) => op[c])
    );
  };
  const opBase = (shiftId: number, n: number, amount: number, method: string, status: string) => ({
    property_id: pid,
    shift_id: shiftId,
    operation_type: 'PAYMENT',
    entity_type: 'PAYMENT',
    entity_id: 9000 + n,
    approval_request_id: null,
    payment_number: `PAY-2026-${String(9000 + n).padStart(4, '0')}`,
    payment_method: method,
    container_id: cashContainer,
    direction: 'INBOUND',
    amount,
    currency: 'EGP',
    recorded_by: reception,
    recorded_at: `${today} 10:00:00`,
    status,
    decision_note: '',
    ledger_matched: 1,
    matched_by: null,
    matched_at: null
  });

  // SH-2026-0001 — MORNING yesterday, CLOSED with a 200 shortage.
  const s1 = insertShift({
    property_id: pid,
    shift_number: 'SH-2026-0001',
    shift_name: 'MORNING',
    shift_date: yesterday,
    cash_box_id: fdBox,
    status: 'CLOSED',
    opened_by: reception,
    opened_at: `${yesterday} 08:05:00`,
    opening_cash_counted: 1000,
    opening_cash_system: 1000,
    closed_by: reception,
    closed_at: `${yesterday} 16:10:00`,
    counted_cash: 4800,
    expected_cash: 5000,
    variance: -200,
    variance_reason: 'فرق عدّ عند الإغلاق',
    variance_journal_entry_id: null,
    method_breakdown_json: CASH_BREAKDOWN_0001,
    ledger_notes: '',
    ledger_unmatched_count: 0,
    drawer_float: 0,
    transfer_journal_ids_json: '[]',
    received_by: manager,
    received_at: `${yesterday} 17:30:00`
  });
  insertOp(s1, opBase(s1, 1, 2000, 'CASH', 'APPROVED'));
  insertOp(s1, opBase(s1, 2, 2000, 'CASH', 'APPROVED'));
  insertOp(s1, opBase(s1, 3, 1000, 'CASH', 'PENDING'));
  insertOp(s1, opBase(s1, 4, 700, 'WALLET', 'APPROVED'));
  insertOp(s1, opBase(s1, 5, 500, 'WALLET', 'APPROVED'));

  // SH-2026-0002 — EVENING 2 days ago, RECEIVED with a 100 overage.
  const s2 = insertShift({
    property_id: pid,
    shift_number: 'SH-2026-0002',
    shift_name: 'EVENING',
    shift_date: twoDaysAgo,
    cash_box_id: fdBox,
    status: 'RECEIVED',
    opened_by: reception,
    opened_at: `${twoDaysAgo} 16:05:00`,
    opening_cash_counted: 1000,
    opening_cash_system: 1000,
    closed_by: reception,
    closed_at: `${twoDaysAgo} 23:50:00`,
    counted_cash: 3100,
    expected_cash: 3000,
    variance: 100,
    variance_reason: '',
    variance_journal_entry_id: null,
    method_breakdown_json: CASH_BREAKDOWN_0002,
    ledger_notes: '',
    ledger_unmatched_count: 0,
    drawer_float: 0,
    transfer_journal_ids_json: '[]',
    received_by: manager,
    received_at: `${twoDaysAgo} 23:59:00`
  });
  insertOp(s2, opBase(s2, 6, 1500, 'CASH', 'APPROVED'));
  insertOp(s2, opBase(s2, 7, 1500, 'CASH', 'APPROVED'));

  // SH-2026-0003 — NIGHT today, OPEN (live envelope only).
  const s3 = insertShift({
    property_id: pid,
    shift_number: 'SH-2026-0003',
    shift_name: 'NIGHT',
    shift_date: today,
    cash_box_id: fdBox,
    status: 'OPEN',
    opened_by: reception,
    opened_at: `${today} 22:05:00`,
    opening_cash_counted: 1000,
    opening_cash_system: 1000,
    closed_by: null,
    closed_at: null,
    counted_cash: null,
    expected_cash: null,
    variance: null,
    variance_reason: '',
    variance_journal_entry_id: null,
    method_breakdown_json: '',
    ledger_notes: '',
    ledger_unmatched_count: 0,
    drawer_float: 0,
    transfer_journal_ids_json: '[]',
    received_by: null,
    received_at: null
  });
  insertOp(s3, opBase(s3, 8, 500, 'CASH', 'PENDING'));

  // SH-2026-0004 — MORNING 3 days ago, CLOSED exactly, NOT received.
  const s4 = insertShift({
    property_id: pid,
    shift_number: 'SH-2026-0004',
    shift_name: 'MORNING',
    shift_date: threeDaysAgo,
    cash_box_id: fdBox,
    status: 'CLOSED',
    opened_by: reception,
    opened_at: `${threeDaysAgo} 08:00:00`,
    opening_cash_counted: 1000,
    opening_cash_system: 1000,
    closed_by: reception,
    closed_at: `${threeDaysAgo} 15:00:00`,
    counted_cash: 2000,
    expected_cash: 2000,
    variance: 0,
    variance_reason: '',
    variance_journal_entry_id: null,
    method_breakdown_json: CASH_BREAKDOWN_0004,
    ledger_notes: '',
    ledger_unmatched_count: 0,
    drawer_float: 0,
    transfer_journal_ids_json: '[]',
    received_by: null,
    received_at: null
  });
  insertOp(s4, opBase(s4, 9, 2000, 'CASH', 'APPROVED'));

  return { today, yesterday, monthName };
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const DETECTION_CASES: Array<{ q: string; intent: string; scope?: string; number?: string; current?: boolean }> = [
  { q: 'الوردية اللي فاتت اتقفلت صح؟', intent: 'shift_recon_last', scope: 'all' },
  { q: 'آخر وردية اتقفلت صح؟', intent: 'shift_recon_last', scope: 'all' },
  { q: 'الوردية اللي فاتت فيها عجز؟', intent: 'shift_recon_last', scope: 'all' },
  { q: 'مطابقة الوردية اللي فاتت', intent: 'shift_recon_last', scope: 'all' },
  { q: 'الوردية اللي فاتت الظرف فيه كام؟', intent: 'shift_recon_last', scope: 'all' },
  { q: 'الوردية الحالية المتوقع فيها كام؟', intent: 'shift_recon_last', scope: 'all', current: true },
  { q: 'فيه عجز في وردية امبارح؟', intent: 'shift_recon_variance', scope: 'yesterday' },
  { q: 'وردية امبارح فيها عجز؟', intent: 'shift_recon_variance', scope: 'yesterday' },
  { q: 'فيه عجز في ورديات الشهر ده؟', intent: 'shift_recon_variance', scope: 'this_month' },
  { q: 'أي وردية فيها زيادة الشهر ده؟', intent: 'shift_recon_variance', scope: 'this_month' },
  { q: 'فيه فرق في وردية امبارح؟', intent: 'shift_recon_variance', scope: 'yesterday' },
  { q: 'أي وردية فيها عجز أو زيادة؟', intent: 'shift_recon_variance', scope: 'all' },
  { q: 'إيه الورديات اللي لسه متقفلتش؟', intent: 'shift_recon_open', scope: 'all' },
  { q: 'فيه وردية مفتوحة دلوقتي؟', intent: 'shift_recon_open', scope: 'all' },
  { q: 'الوردية اللي فاتت مستلمتش؟', intent: 'shift_recon_open', scope: 'all' },
  { q: 'وردية SH-2026-0001 اتقفلت صح؟', intent: 'shift_recon_one', scope: 'all', number: 'SH-2026-0001' },
  { q: 'وردية رقم 2 اتقفلت صح؟', intent: 'shift_recon_one', scope: 'all', number: '__BY_SUFFIX__:2' },
  { q: 'مطابقة وردية SH-2026-0002', intent: 'shift_recon_one', scope: 'all', number: 'SH-2026-0002' }
];

for (const c of DETECTION_CASES) {
  test(`detect: ${c.q} -> ${c.intent}`, () => {
    const d = detectIntent(c.q);
    assert.equal(d.intent, c.intent, `expected ${c.intent}, got ${d.intent} for «${c.q}»`);
    if (c.scope) assert.equal(d.reconScope, c.scope);
    if (c.number) assert.equal(d.reconShiftNumber, c.number);
    if (c.current) assert.equal(d.reconCurrent, true);
  });
}

test('detect: other owners are NOT recon questions', () => {
  // Already answered elsewhere — this track does not rebuild them.
  assert.equal(detectIntent('مين استلم الوردية؟').intent, 'shift_handover');
  assert.equal(detectIntent('الوردية اللي فاتت اتسلمت؟').intent, 'shift_handover');
  assert.equal(detectIntent('فيه نقص في الورديات؟').intent, 'shift_shortage');
  assert.equal(detectIntent('الوردية الحالية فيها كام موظف؟').intent, 'shift_now');
  assert.equal(detectIntent('مين في الوردية دلوقتي؟').intent, 'shift_now');
  assert.equal(detectIntent('مين غايب النهاردة؟').intent, 'shift_absence');
  // An imperative is an action, never a recon lookup.
  assert.equal(detectIntent('اقفل الوردية').intent, 'shift_action');
  // A trial-balance question stays money, not recon.
  assert.equal(detectIntent('ميزان المراجعة متوازن؟').intent, 'trial_balance');
  // A who-did-it question about a shift is audit, not recon.
  const d = detectIntent('مين قفل وردية SH-2026-0001؟');
  assert.ok(!d.intent.startsWith('shift_recon'), `expected non-recon, got ${d.intent}`);
  // A money question about a booking stays with folio/CRM.
  const d2 = detectIntent('حجز الغرفة 101 عليه كام؟');
  assert.ok(!d2.intent.startsWith('shift_recon'), `expected non-recon, got ${d2.intent}`);
});

/* ------------------------------------------------------------------ */
/* live                                                                */
/* ------------------------------------------------------------------ */

test('live: seed only — no shifts at all, honest empty answers', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const last = await ask(api, manager, 'الوردية اللي فاتت اتقفلت صح؟');
    assert.equal(last.intent, 'shift_recon_last');
    assert.equal(last.rich.kind, 'shift_recon');
    assert.equal(last.rich.section, 'last');
    assert.equal(last.rich.rows.length, 0);
    assert.match(last.answer, /مفيش ورديات مقفولة لسه/);
    assertNoPiiOrSalary(last.answer);
    const open = await ask(api, manager, 'إيه الورديات اللي لسه متقفلتش؟');
    assert.equal(open.intent, 'shift_recon_open');
    assert.match(open.answer, /مفيش وردية مفتوحة/);
    assertNoPiiOrSalary(open.answer);
    const one = await ask(api, manager, 'وردية SH-2026-0001 اتقفلت صح؟');
    assert.equal(one.intent, 'shift_recon_one');
    assert.match(one.answer, /مفيش وردية بالرقم SH-2026-0001/);
    assertNoPiiOrSalary(one.answer);
    assertNoPiiOrSalary(JSON.stringify(last.rich));
  } finally {
    await close();
  }
});

test('live: planted last closed shift — SH-2026-0001 shortage 200', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const exp = plantScenario();
    const r = await ask(api, manager, 'الوردية اللي فاتت اتقفلت صح؟');
    assert.equal(r.intent, 'shift_recon_last');
    assert.equal(r.rich.kind, 'shift_recon');
    assert.equal(r.rich.section, 'last');
    assert.equal(r.rich.rows.length, 1);
    const row = r.rich.rows[0];
    assert.equal(row.shiftNumber, 'SH-2026-0001');
    assert.equal(row.shiftAr, 'صباحية');
    assert.equal(row.expected, 5000);
    assert.equal(row.counted, 4800);
    assert.equal(row.variance, -200);
    assert.equal(row.status, 'CLOSED');
    assert.equal(row.openedBy, 'عمر خالد (موظف استقبال)');
    assert.equal(row.receivedBy, 'طارق منصور (مدير الفندق)');
    assert.equal(row.opsTotal, 5);
    assert.equal(row.opsApproved, 4);
    assert.equal(row.opsPending, 1);
    assert.equal(row.methodRows.length, 2);
    const cash = row.methodRows.find((m: any) => m.key === 'CASH');
    assert.equal(cash.in, 5000);
    assert.equal(cash.net, 5000);
    assert.equal(cash.count, 3);
    const insta = row.methodRows.find((m: any) => m.key === 'INSTAPAY');
    assert.equal(insta.in, 1200);
    assert.equal(insta.count, 2);
    assert.match(r.answer, /عجز 200\.00 EGP/);
    assert.match(r.answer, /المتوقع \(نقدي\) 5,000\.00 EGP/);
    assert.match(r.answer, /المعدود 4,800\.00 EGP/);
    assert.match(r.answer, /طارق منصور/);
    assert.match(r.answer, /فرق عدّ عند الإغلاق/);
    assert.match(r.answer, /إنستا باي: داخل 1,200\.00/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
    void exp;
  } finally {
    await close();
  }
});

test('live: planted variance scan — yesterday, month and all', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const y = await ask(api, manager, 'فيه عجز في وردية امبارح؟');
    assert.equal(y.intent, 'shift_recon_variance');
    assert.equal(y.rich.scope, undefined); // scope is not echoed in rich; periodLabel is
    assert.equal(y.rich.rows.length, 1);
    assert.equal(y.rich.rows[0].shiftNumber, 'SH-2026-0001');
    assert.equal(y.rich.totalShortage, 200);
    assert.equal(y.rich.totalOverage, 0);
    assert.equal(y.rich.checkedCount, 1);
    assert.match(y.answer, /عجز 200\.00 EGP/);
    assert.match(y.answer, /إجمالي العجز: 200\.00 EGP/);
    assertNoPiiOrSalary(y.answer);

    const all = await ask(api, manager, 'أي وردية فيها عجز أو زيادة؟');
    assert.equal(all.intent, 'shift_recon_variance');
    assert.equal(all.rich.rows.length, 2);
    assert.deepEqual(
      all.rich.rows.map((r: any) => r.shiftNumber),
      ['SH-2026-0001', 'SH-2026-0002']
    );
    assert.equal(all.rich.totalShortage, 200);
    assert.equal(all.rich.totalOverage, 100);
    assert.equal(all.rich.checkedCount, 3);
    assert.match(all.answer, /زيادة 100\.00 EGP/);
    assert.match(all.answer, /إجمالي الزيادة: 100\.00 EGP/);
    assertNoPiiOrSalary(all.answer);

    const month = await ask(api, manager, 'فيه عجز في ورديات الشهر ده؟');
    assert.equal(month.intent, 'shift_recon_variance');
    assert.equal(month.rich.checkedCount, 3);
    assert.equal(month.rich.totalShortage, 200);
    assertNoPiiOrSalary(month.answer);
    assertNoPiiOrSalary(JSON.stringify(all.rich));
  } finally {
    await close();
  }
});

test('live: planted open + unreceived shifts', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'إيه الورديات اللي لسه متقفلتش؟');
    assert.equal(r.intent, 'shift_recon_open');
    assert.equal(r.rich.rows.length, 3);
    assert.deepEqual(
      r.rich.rows.map((x: any) => x.shiftNumber),
      ['SH-2026-0003', 'SH-2026-0001', 'SH-2026-0004']
    );
    assert.equal(r.rich.rows[0].status, 'OPEN');
    assert.equal(r.rich.rows[1].status, 'CLOSED');
    assert.match(r.answer, /SH-2026-0003/);
    assert.match(r.answer, /مفتوحة، فتحها عمر خالد/);
    assert.match(r.answer, /SH-2026-0001.*عجز 200\.00 EGP/s);
    assert.match(r.answer, /SH-2026-0004.*اتقفلت مظبوط/s);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted one shift by number, by رقم, and not-found', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'وردية SH-2026-0002 اتقفلت صح؟');
    assert.equal(r.intent, 'shift_recon_one');
    assert.equal(r.rich.rows.length, 1);
    const row = r.rich.rows[0];
    assert.equal(row.shiftNumber, 'SH-2026-0002');
    assert.equal(row.expected, 3000);
    assert.equal(row.counted, 3100);
    assert.equal(row.variance, 100);
    assert.equal(row.status, 'RECEIVED');
    assert.match(r.answer, /زيادة 100\.00 EGP/);
    assert.match(r.answer, /طارق منصور/);
    assertNoPiiOrSalary(r.answer);

    const byNum = await ask(api, manager, 'وردية رقم 2 اتقفلت صح؟');
    assert.equal(byNum.intent, 'shift_recon_one');
    assert.equal(byNum.rich.rows[0].shiftNumber, 'SH-2026-0002');

    const exact = await ask(api, manager, 'مطابقة وردية SH-2026-0004');
    assert.equal(exact.intent, 'shift_recon_one');
    assert.equal(exact.rich.rows[0].shiftNumber, 'SH-2026-0004');
    assert.match(exact.answer, /اتقفلت مظبوط/);

    const nf = await ask(api, manager, 'وردية SH-2026-9999 اتقفلت صح؟');
    assert.equal(nf.intent, 'shift_recon_one');
    assert.equal(nf.rich.rows.length, 0);
    assert.equal(nf.rich.notFound, 'SH-2026-9999');
    assert.match(nf.answer, /مفيش وردية بالرقم SH-2026-9999/);
    assertNoPiiOrSalary(nf.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted current open shift — live envelope, no close figures', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'الوردية الحالية المتوقع فيها كام؟');
    assert.equal(r.intent, 'shift_recon_last');
    assert.equal(r.rich.rows.length, 1);
    const row = r.rich.rows[0];
    assert.equal(row.shiftNumber, 'SH-2026-0003');
    assert.equal(row.status, 'OPEN');
    assert.equal(row.expected, null);
    assert.equal(row.counted, null);
    assert.equal(row.variance, null);
    const cash = row.methodRows.find((m: any) => m.key === 'CASH');
    assert.ok(cash, 'live CASH bucket should exist');
    assert.equal(cash.in, 500);
    assert.equal(cash.count, 1);
    assert.equal(cash.pending, 500);
    assert.equal(row.opsTotal, 1);
    assert.equal(row.opsPending, 1);
    assert.match(r.answer, /لحد دلوقتي/);
    assert.match(r.answer, /500\.00/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: permissions — accountant sees, housekeeping and HR are refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const accountant = await loginAs(api, 'accountant');
    const housekeeping = await loginAs(api, 'housekeeping');
    const hr = await loginAs(api, 'hr');
    plantScenario();
    const acc = await ask(api, accountant, 'الوردية اللي فاتت اتقفلت صح؟');
    assert.equal(acc.intent, 'shift_recon_last');
    assert.equal(acc.refused, false);
    assert.equal(acc.rich.rows[0].shiftNumber, 'SH-2026-0001');
    assert.equal(acc.rich.rows[0].variance, -200);
    assertNoPiiOrSalary(acc.answer);

    const hk = await ask(api, housekeeping, 'الوردية اللي فاتت اتقفلت صح؟');
    assert.equal(hk.intent, 'shift_recon_last');
    assert.equal(hk.refused, true);
    assert.doesNotMatch(hk.answer, /SH-2026-0001/);
    assert.doesNotMatch(hk.answer, /200/);

    const hrAns = await ask(api, hr, 'فيه عجز في وردية امبارح؟');
    assert.equal(hrAns.intent, 'shift_recon_variance');
    assert.equal(hrAns.refused, true);
    assert.doesNotMatch(hrAns.answer, /SH-2026-0001/);
    assert.doesNotMatch(hrAns.answer, /200/);
  } finally {
    await close();
  }
});
