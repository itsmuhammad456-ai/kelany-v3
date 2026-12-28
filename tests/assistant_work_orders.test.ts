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
 * AI open work orders acceptance tests (wave-3 item 13).
 *
 * READ-ONLY. The assistant never opens, closes, resolves or edits
 * a work order: it reads the live maintenance requests
 * (`maintenance_requests`) and answers which work orders are open
 * (oldest first, with age / priority / assignee / stop-sale), what
 * the oldest open order is, what one room's orders are, and what
 * one ticket is.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `maintenance_requests` (migration 005): ticket_number
 *   `MNT-YYYY-NNNN`, room_id (NULL = general facility),
 *   category (default 'GENERAL'; the seed uses 'PLUMBING'),
 *   priority LOW / MEDIUM / HIGH / URGENT, title, description,
 *   assigned_to / reported_by (users), stop_sale_room,
 *   is_preventive, scheduled_date, parts_cost, labor_cost,
 *   status OPEN / IN_PROGRESS / COMPLETED / CANCELLED.
 * - GET /api/maintenance/tickets requires `maintenance.view`
 *   and returns the tickets (id DESC, LIMIT 100) with room_number
 *   + assigned_name. The Maintenance tab of the Housekeeping page
 *   («النظافة وتجهيز الغرف» — تبويب «الصيانة») is the live view.
 * - The night-audit ops service (wave-2 item 5) already answers
 *   the preventive-maintenance summary («إيه الصيانة المتكررة
 *   المستحقة؟» / «إيه طلبات الصيانة؟» / «صيانة غرفة 302») from
 *   the same table — this track is the TRIAGE layer on top of it.
 *   A bare «صيانة» question stays with ops (0c12 owns it).
 * - A complaint is NOT a work order (guest notes, wave-3 item 9).
 *
 * Seed (all test data, property timezone Africa/Cairo):
 * - MNT-2026-001 — room 302, PLUMBING, HIGH, IN_PROGRESS,
 *   «تسريب في محبس المياه الرئيسي بالحمام», assigned مصطفى بدر,
 *   reported by فاطمة السيد, stop_sale = 1, created today.
 * - Rooms 101, 102, 103, 104, 201, 202, 203, 204, 301, 302, 303, 304.
 *
 * Planted scenario (same boot, before asking):
 * - MNT-2026-002 — room 101, ELECTRICAL, URGENT, «عطل في
 *   التكييف», OPEN, assigned مصطفى, created 5 days ago,
 *   scheduled yesterday (overdue), stop_sale = 1, parts 250 +
 *   labor 150 = 400.
 * - MNT-2026-003 — room 101, PLUMBING, MEDIUM, «تسريب حنفية
 *   الحمام», OPEN, assigned مصطفى, created 2 days ago.
 * - MNT-2026-004 — room 203, GENERAL, LOW, «دهان باب الغرفة»,
 *   IN_PROGRESS, assigned مصطفى, created 1 day ago.
 * - MNT-2026-005 — room 201, ELECTRICAL, HIGH, «لمبة محروقة في
 *   السقف», COMPLETED, created 4 days ago, completed yesterday.
 * - MNT-2026-006 — general facility (room NULL), GENERAL, MEDIUM,
 *   «صيانة المصعد الرئيسي», OPEN, created 3 days ago,
 *   location «المصعد الرئيسي».
 * - MNT-2026-007 — room 302, PLUMBING, HIGH, «تسريب ثانٍ في
 *   الحمام», CANCELLED, created 6 days ago (never in the open list).
 *
 * Open counts (planted): total 5 (002, 003, 004, 006 + seed 001);
 * OPEN 3, IN_PROGRESS 2, URGENT 1, stop-sale 2 (001 + 002),
 * overdue 1 (002). Oldest first: 002 (5d) → 006 (3d) → 003 (2d)
 * → 004 (1d) → 001 (today). Recorded cost on the open list: 400.
 *
 * Gate: `maintenance.view` — manager, front-desk manager,
 * receptionist, STOREKEEPER and MAINTENANCE_STAFF hold it.
 * ACCOUNTING_MANAGER, ACCOUNTANT and housekeeping do NOT
 * (verified from the seed roles) — they get the standard refusal
 * with no figures and no ticket numbers. Housekeeping staff hold
 * `maintenance.operate` but NOT `maintenance.view`, so the
 * tickets endpoint refuses them too. No national ID number and
 * no salary ever appears in an answer or rich payload.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-wo-${Date.now()}-${bootN}.db`);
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

/** No national ID number and no salary word in an answer. */
function assertNoPiiOrSalary(answer: string) {
  assert.doesNotMatch(answer, /\d{14}/, `answer must not contain a national ID number: ${answer}`);
  assert.doesNotMatch(answer, /مرتب|راتب|أجر شهري/, `answer must not mention salaries: ${answer}`);
}

/** Plant the work-order scenario straight into the DB. */
function plantScenario(): { today: string } {
  const db = getDb();
  const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
  const maintenance = Number((db.prepare("SELECT id FROM users WHERE username = 'maintenance'").get() as { id: number }).id);
  const reception = Number((db.prepare("SELECT id FROM users WHERE username = 'reception'").get() as { id: number }).id);
  const housekeeping = Number((db.prepare("SELECT id FROM users WHERE username = 'housekeeping'").get() as { id: number }).id);
  const roomId = (num: string) =>
    Number((db.prepare('SELECT id FROM rooms WHERE property_id = ? AND room_number = ?').get(pid, num) as { id: number }).id);
  const today = cairoToday();
  const insertTicket = (
    num: string, roomNum: string | null, location: string, category: string, priority: string,
    title: string, description: string, status: string, createdDaysAgo: number,
    opts: { scheduledDaysAgo?: number; stopSale?: boolean; parts?: number; labor?: number; completedDaysAgo?: number; preventive?: boolean } = {}
  ) => {
    const created = `${addDaysISO(today, -createdDaysAgo)} 10:00:00`;
    const scheduled = opts.scheduledDaysAgo !== undefined ? addDaysISO(today, -opts.scheduledDaysAgo) : null;
    const completed = opts.completedDaysAgo !== undefined ? `${addDaysISO(today, -opts.completedDaysAgo)} 15:00:00` : null;
    return Number(db.prepare(
      `INSERT INTO maintenance_requests (property_id, ticket_number, room_id, location_text, category, priority, title, description, assigned_to, stop_sale_room, is_preventive, scheduled_date, parts_cost, labor_cost, status, reported_by, completed_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      pid, num, roomNum ? roomId(roomNum) : null, location, category, priority, title, description,
      maintenance, opts.stopSale ? 1 : 0, opts.preventive ? 1 : 0, scheduled,
      opts.parts || 0, opts.labor || 0, status, reception, completed, created
    ).lastInsertRowid);
  };

  // 002 — room 101, URGENT, OPEN, 5 days old, scheduled yesterday (overdue), stop-sale, 400 recorded.
  insertTicket('MNT-2026-002', '101', '', 'ELECTRICAL', 'URGENT', 'عطل في التكييف', 'التكييف لا يبرد — يحتاج فني تكييف', 'OPEN', 5,
    { scheduledDaysAgo: 1, stopSale: true, parts: 250, labor: 150 });
  // 003 — room 101, MEDIUM, OPEN, 2 days old.
  insertTicket('MNT-2026-003', '101', '', 'PLUMBING', 'MEDIUM', 'تسريب حنفية الحمام', '', 'OPEN', 2);
  // 004 — room 203, LOW, IN_PROGRESS, 1 day old.
  insertTicket('MNT-2026-004', '203', '', 'GENERAL', 'LOW', 'دهان باب الغرفة', '', 'IN_PROGRESS', 1);
  // 005 — room 201, HIGH, COMPLETED, created 4 days ago, completed yesterday (history for room 201).
  insertTicket('MNT-2026-005', '201', '', 'ELECTRICAL', 'HIGH', 'لمبة محروقة في السقف', '', 'COMPLETED', 4, { completedDaysAgo: 1 });
  // 006 — general facility, MEDIUM, OPEN, 3 days old.
  insertTicket('MNT-2026-006', null, 'المصعد الرئيسي', 'GENERAL', 'MEDIUM', 'صيانة المصعد الرئيسي', '', 'OPEN', 3);
  // 007 — room 302, HIGH, CANCELLED, 6 days old (never in the open list).
  insertTicket('MNT-2026-007', '302', '', 'PLUMBING', 'HIGH', 'تسريب ثانٍ في الحمام', '', 'CANCELLED', 6);
  void housekeeping;
  return { today };
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const DETECTION_CASES: Array<{ q: string; intent: string; room?: string; booking?: string; ticket?: string; priority?: string; stopSale?: boolean; overdue?: boolean; cost?: boolean }> = [
  { q: 'إيه أوامر الشغل المفتوحة؟', intent: 'wo_open' },
  { q: 'أقدم أمر شغل إيه؟', intent: 'wo_oldest' },
  { q: 'أمر الشغل في الغرفة 101 إيه؟', intent: 'wo_room', room: '101' },
  { q: 'تذكرة MNT-2026-0001 دي إيه؟', intent: 'wo_ticket', ticket: 'MNT-2026-0001' },
  { q: 'إيه طلبات الصيانة المفتوحة؟', intent: 'wo_open' },
  { q: 'أوامر الشغل العاجلة إيه؟', intent: 'wo_open', priority: 'URGENT' },
  { q: 'إيه الغرف الموقوف بيعها للصيانة؟', intent: 'wo_open', stopSale: true },
  { q: 'أوامر الشغل المتأخرة إيه؟', intent: 'wo_open', overdue: true },
  { q: 'حجز BK-2026-0001 فيه أمر شغل؟', intent: 'wo_room', booking: 'BK-2026-0001' },
  { q: 'أوامر الشغل كلفت كام؟', intent: 'wo_open', cost: true },
  { q: 'أمر الشغل في غرفة 101 كلف كام؟', intent: 'wo_room', room: '101', cost: true },
  { q: 'إيه حالة أمر الشغل في غرفة 101؟', intent: 'wo_room', room: '101' },
  { q: 'أمر الشغل في غرفة 101 جاهز؟', intent: 'wo_room', room: '101' }
];

for (const c of DETECTION_CASES) {
  test(`detect: ${c.q} -> ${c.intent}`, () => {
    const d = detectIntent(c.q);
    assert.equal(d.intent, c.intent, `expected ${c.intent}, got ${d.intent} for «${c.q}»`);
    if (c.room) assert.equal(d.woRoomNumber, c.room);
    if (c.booking) assert.equal(d.woBookingNumber, c.booking);
    if (c.ticket) assert.equal(d.woTicketNumber, c.ticket);
    if (c.priority) assert.equal(d.woPriority, c.priority);
    if (c.stopSale) assert.equal(d.woStopSaleOnly, true);
    if (c.overdue) assert.equal(d.woOverdueOnly, true);
    if (c.cost) assert.equal(d.woCostWord, true);
  });
}

test('detect: create commands and other owners are NOT work orders', () => {
  // A bare imperative is a create command — refused as an ops
  // action, never answered as a lookup.
  assert.equal(detectIntent('اعمل أمر شغل للغرفة 101').intent, 'ops_action');
  // «موظف الصيانة مين؟» is NOT a work-order question — and
  // natural search needs a person name, so it stays unknown
  // (pre-existing 0c11 behaviour, verified in wave-2 item 4).
  assert.equal(detectIntent('موظف الصيانة مين؟').intent, 'unknown');
  // Bare maintenance questions stay the ops summary (0c12).
  assert.equal(detectIntent('إيه الصيانة المتكررة المستحقة؟').intent, 'ops_maintenance');
  assert.equal(detectIntent('إيه طلبات الصيانة؟').intent, 'ops_maintenance');
  assert.equal(detectIntent('صيانة غرفة 302').intent, 'ops_maintenance');
  // A draft about maintenance is a WhatsApp draft, not a lookup.
  const d2 = detectIntent('ابعت رسالة لفني الصيانة');
  assert.ok(String(d2.intent).startsWith('wa_'), `expected a wa_ draft intent, got ${d2.intent}`);
  // A complaint about maintenance stays a complaint.
  const d3 = detectIntent('الضيف اشتكى من صيانة غرفة 101');
  assert.notEqual(d3.intent, 'wo_open');
  assert.notEqual(d3.intent, 'wo_room');
});

const NEGATIVE_CASES: Array<{ q: string; intent: string }> = [
  // Same words, different owners — the guards must hold.
  { q: 'غرفة 101 جاهزة؟', intent: 'hk_room_status' },
  { q: 'مين جاي بكره؟', intent: 'arrivals_tomorrow' },
  { q: 'إيه اللي ناقص في البوفيه؟', intent: 'fb_low_stock' },
  { q: 'اشرح فاتورة ضيف غرفة 101', intent: 'folio_explain' },
  { q: 'دوّر على خالد', intent: 'search_guest' },
  { q: 'مين عيد ميلاده النهاردة؟', intent: 'birthdays_today' },
  { q: 'إيه الموافقات المعلقة؟', intent: 'appr_list' },
  { q: 'غسيل الغرفة 101 فين؟', intent: 'laundry_room' },
  { q: 'مين غيّر سعر غرفة 101؟', intent: 'audit_price_change' },
  { q: 'جولة بكرة فيها كام فرد؟', intent: 'tour_day' }
];

for (const c of NEGATIVE_CASES) {
  test(`detect negative: ${c.q} -> ${c.intent}`, () => {
    const d = detectIntent(c.q);
    assert.equal(d.intent, c.intent, `expected ${c.intent}, got ${d.intent} for «${c.q}»`);
  });
}

/* ------------------------------------------------------------------ */
/* live                                                                */
/* ------------------------------------------------------------------ */

test('live: seed only — 1 open ticket (MNT-2026-001, room 302, stop-sale)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const r = await ask(api, manager, 'إيه أوامر الشغل المفتوحة؟');
    assert.equal(r.intent, 'wo_open');
    assert.equal(r.rich.kind, 'workorder');
    assert.equal(r.rich.section, 'open');
    assert.equal(r.rich.totalOpen, 1);
    assert.equal(r.rich.openCount, 0);
    assert.equal(r.rich.inProgressCount, 1);
    assert.equal(r.rich.urgentCount, 0);
    assert.equal(r.rich.stopSaleCount, 1);
    assert.equal(r.rich.overdueCount, 0);
    assert.equal(r.rich.tickets.length, 1);
    assert.equal(r.rich.tickets[0].ticketNumber, 'MNT-2026-001');
    assert.equal(r.rich.tickets[0].roomNumber, '302');
    assert.equal(r.rich.tickets[0].priority, 'HIGH');
    assert.equal(r.rich.tickets[0].status, 'IN_PROGRESS');
    assert.equal(r.rich.tickets[0].ageDays, 0);
    assert.equal(r.rich.tickets[0].stopSale, true);
    assert.match(r.answer, /تسريب في محبس المياه/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
    // Oldest is the seed ticket; room 302 has it; room 101 has none.
    const oldest = await ask(api, manager, 'أقدم أمر شغل إيه؟');
    assert.equal(oldest.intent, 'wo_oldest');
    assert.equal(oldest.rich.ticket.ticketNumber, 'MNT-2026-001');
    const room302 = await ask(api, manager, 'أمر الشغل في الغرفة 302 إيه؟');
    assert.equal(room302.intent, 'wo_room');
    assert.equal(room302.rich.tickets.length, 1);
    const room101 = await ask(api, manager, 'أمر الشغل في الغرفة 101 إيه؟');
    assert.equal(room101.intent, 'wo_room');
    assert.equal(room101.rich.tickets.length, 0);
    assert.match(room101.answer, /مفيش أوامر شغل على غرفة 101/);
  } finally {
    await close();
  }
});

test('live: planted open list — 5 tickets oldest first, counts, 400 recorded cost', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'إيه أوامر الشغل المفتوحة؟');
    assert.equal(r.intent, 'wo_open');
    assert.equal(r.rich.totalOpen, 5);
    assert.equal(r.rich.openCount, 3);
    assert.equal(r.rich.inProgressCount, 2);
    assert.equal(r.rich.urgentCount, 1);
    assert.equal(r.rich.stopSaleCount, 2);
    assert.equal(r.rich.overdueCount, 1);
    assert.deepEqual(
      r.rich.tickets.map((t: any) => t.ticketNumber),
      ['MNT-2026-002', 'MNT-2026-006', 'MNT-2026-003', 'MNT-2026-004', 'MNT-2026-001']
    );
    assert.deepEqual(
      r.rich.tickets.map((t: any) => t.ageDays),
      [5, 3, 2, 1, 0]
    );
    // The cancelled ticket never appears in the open list.
    assert.doesNotMatch(r.answer, /MNT-2026-007/);
    // The general-facility ticket has no room, only a location.
    const elevator = r.rich.tickets.find((t: any) => t.ticketNumber === 'MNT-2026-006');
    assert.equal(elevator.roomNumber, '');
    assert.equal(elevator.locationText, 'المصعد الرئيسي');
    // Costs only when asked.
    assert.doesNotMatch(r.answer, /400\.00 EGP/);
    const cost = await ask(api, manager, 'أوامر الشغل كلفت كام؟');
    assert.equal(cost.intent, 'wo_open');
    assert.equal(cost.rich.totalCost, 400);
    assert.match(cost.answer, /400\.00 EGP/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted oldest — MNT-2026-002, URGENT, 5 days, room 101, 400 cost', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'أقدم أمر شغل إيه؟');
    assert.equal(r.intent, 'wo_oldest');
    assert.equal(r.rich.ticket.ticketNumber, 'MNT-2026-002');
    assert.equal(r.rich.ticket.roomNumber, '101');
    assert.equal(r.rich.ticket.priority, 'URGENT');
    assert.equal(r.rich.ticket.ageDays, 5);
    assert.equal(r.rich.ticket.overdue, true);
    assert.equal(r.rich.ticket.stopSale, true);
    assert.equal(r.rich.ticket.totalCost, 400);
    assert.equal(r.rich.ticket.assignedName, 'مصطفى بدر (فني الصيانة)');
    assert.match(r.answer, /عطل في التكييف/);
    assert.match(r.answer, /400\.00 EGP/);
    assert.match(r.answer, /متأخرة/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted room — 101 has 2 open, 201 has history only, 999 does not exist', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'أمر الشغل في الغرفة 101 إيه؟');
    assert.equal(r.intent, 'wo_room');
    assert.equal(r.rich.roomNumber, '101');
    assert.deepEqual(
      r.rich.tickets.map((t: any) => t.ticketNumber),
      ['MNT-2026-002', 'MNT-2026-003']
    );
    assert.match(r.answer, /2 مفتوحة/);
    // Room costs when asked.
    const cost = await ask(api, manager, 'أمر الشغل في غرفة 101 كلف كام؟');
    assert.equal(cost.intent, 'wo_room');
    assert.equal(cost.rich.totalCost, 400);
    assert.match(cost.answer, /400\.00 EGP/);
    // By booking: BK-2026-0001 is room 101.
    const bk = await ask(api, manager, 'حجز BK-2026-0001 فيه أمر شغل؟');
    assert.equal(bk.intent, 'wo_room');
    assert.equal(bk.rich.roomNumber, '101');
    assert.equal(bk.rich.tickets.length, 2);
    // Room 201: no open orders, one completed as history.
    const room201 = await ask(api, manager, 'أمر الشغل في الغرفة 201 إيه؟');
    assert.equal(room201.intent, 'wo_room');
    assert.equal(room201.rich.tickets.length, 1);
    assert.equal(room201.rich.tickets[0].ticketNumber, 'MNT-2026-005');
    assert.equal(room201.rich.tickets[0].status, 'COMPLETED');
    assert.match(room201.answer, /0 مفتوحة/);
    // Room 999 does not exist.
    const no = await ask(api, manager, 'أمر الشغل في الغرفة 999 إيه؟');
    assert.equal(no.intent, 'wo_room');
    assert.equal(no.rich.notFound, '999');
    assert.match(no.answer, /مفيش غرفة بالرقم 999/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted ticket — MNT-2026-002 full detail, unknown ticket not found', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'تذكرة MNT-2026-002 دي إيه؟');
    assert.equal(r.intent, 'wo_ticket');
    assert.equal(r.rich.section, 'ticket');
    assert.equal(r.rich.ticket.ticketNumber, 'MNT-2026-002');
    assert.equal(r.rich.ticket.roomNumber, '101');
    assert.equal(r.rich.ticket.category, 'ELECTRICAL');
    assert.equal(r.rich.ticket.categoryLabel, 'كهرباء');
    assert.equal(r.rich.ticket.priority, 'URGENT');
    assert.equal(r.rich.ticket.priorityLabel, 'عاجلة');
    assert.equal(r.rich.ticket.partsCost, 250);
    assert.equal(r.rich.ticket.laborCost, 150);
    assert.equal(r.rich.ticket.totalCost, 400);
    assert.match(r.answer, /التكييف لا يبرد/);
    const no = await ask(api, manager, 'تذكرة MNT-2026-9999 دي إيه؟');
    assert.equal(no.intent, 'wo_ticket');
    assert.equal(no.rich.notFound, 'MNT-2026-9999');
    assert.match(no.answer, /مفيش تذكرة صيانة بالرقم MNT-2026-9999/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted filters — urgent only 1, stop-sale only 2, overdue only 1', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const urgent = await ask(api, manager, 'أوامر الشغل العاجلة إيه؟');
    assert.equal(urgent.intent, 'wo_open');
    assert.deepEqual(urgent.rich.tickets.map((t: any) => t.ticketNumber), ['MNT-2026-002']);
    assert.equal(urgent.rich.filterLabel, 'عاجلة فقط');
    const stop = await ask(api, manager, 'إيه الغرف الموقوف بيعها للصيانة؟');
    assert.equal(stop.intent, 'wo_open');
    assert.deepEqual(
      stop.rich.tickets.map((t: any) => t.ticketNumber),
      ['MNT-2026-002', 'MNT-2026-001']
    );
    assert.equal(stop.rich.filterLabel, 'إيقاف بيع فقط');
    const overdue = await ask(api, manager, 'أوامر الشغل المتأخرة إيه؟');
    assert.equal(overdue.intent, 'wo_open');
    assert.deepEqual(overdue.rich.tickets.map((t: any) => t.ticketNumber), ['MNT-2026-002']);
    assert.equal(overdue.rich.filterLabel, 'متأخرة فقط');
    assertNoPiiOrSalary(urgent.answer);
    assertNoPiiOrSalary(JSON.stringify(urgent.rich));
  } finally {
    await close();
  }
});

test('live: permissions — reception, maintenance and storekeeper see; accountant and housekeeping refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    const reception = await loginAs(api, 'reception');
    const r = await ask(api, reception, 'إيه أوامر الشغل المفتوحة؟');
    assert.equal(r.intent, 'wo_open');
    assert.equal(r.refused, false);
    assert.equal(r.rich.totalOpen, 5);
    const maintenance = await loginAs(api, 'maintenance');
    const m = await ask(api, maintenance, 'أقدم أمر شغل إيه؟');
    assert.equal(m.intent, 'wo_oldest');
    assert.equal(m.refused, false);
    assert.equal(m.rich.ticket.ticketNumber, 'MNT-2026-002');
    const storekeeper = await loginAs(api, 'storekeeper');
    const s = await ask(api, storekeeper, 'تذكرة MNT-2026-002 دي إيه؟');
    assert.equal(s.intent, 'wo_ticket');
    assert.equal(s.refused, false);
    assert.equal(s.rich.ticket.ticketNumber, 'MNT-2026-002');
    const accountant = await loginAs(api, 'accountant');
    const a = await ask(api, accountant, 'إيه أوامر الشغل المفتوحة؟');
    assert.equal(a.refused, true);
    assert.doesNotMatch(a.answer, /MNT-2026/);
    const housekeeping = await loginAs(api, 'housekeeping');
    const h = await ask(api, housekeeping, 'أقدم أمر شغل إيه؟');
    assert.equal(h.refused, true);
    assert.doesNotMatch(h.answer, /MNT-2026/);
    const accManager = await loginAs(api, 'acc_manager');
    const am = await ask(api, accManager, 'أمر الشغل في الغرفة 101 إيه؟');
    assert.equal(am.refused, true);
    assert.doesNotMatch(am.answer, /MNT-2026/);
  } finally {
    await close();
  }
});
