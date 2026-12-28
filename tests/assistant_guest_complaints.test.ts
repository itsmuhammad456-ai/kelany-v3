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
 * AI open complaints acceptance tests (wave-3 item 9).
 *
 * READ-ONLY. The assistant never opens, closes, resolves or edits
 * a complaint: it reads the live guest notes (`guest_notes`
 * note_type='COMPLAINT') and answers which complaints are open,
 * who complained today / yesterday, and what one guest complained
 * about.
 *
 * What EXISTS (verified from the code, not assumed): there is NO
 * standalone complaints system — no complaints table, page or
 * service. A complaint IS a guest note; the Guests page records
 * them and the guest CRM already shows one guest's open
 * complaints from the same table. `maintenance_requests` is a
 * DIFFERENT thing (work orders — wave-3 item 13), never conflated
 * here. The seed plants NO guest_notes at all, so a seed-only open
 * list is honestly empty.
 *
 * Seed (all test data, property timezone Africa/Cairo):
 * - GST-1001 «خالد منصور السيد» — room 101, CHECKED_IN, BK-2026-0001.
 * - GST-1002 «إيلينا روستوفا» — room 202, CONFIRMED arriving today, BK-2026-0002.
 * - GST-1003 «طارق عبد الرحمن» — room 201, CHECKED_IN departing today, BK-2026-0003.
 *
 * Planted scenario (same boot, before asking) — created_at is
 * planted at 12:00 UTC so the Cairo date is the same calendar day:
 * - «أحمد حسن» (GST-1004) room 203 CHECKED_IN, BK-2026-0004:
 *   «التكييف لا يعمل» OPEN, filed 3 days ago;
 *   «ماء ساخن ضعيف» IN_PROGRESS, filed today 10:00 UTC.
 * - «محمود سامي» (GST-1005) room 102 CHECKED_IN, BK-2026-0005:
 *   «ضوضاء من الغرفة المجاورة» OPEN, filed today 12:00 UTC;
 *   «طلب وسادة إضافية» RESOLVED, filed 5 days ago.
 * - «عمر فاروق» (GST-1006) room 204 CONFIRMED arriving tomorrow, BK-2026-0006:
 *   «طلب غرفة هادئة» OPEN, filed yesterday 12:00 UTC.
 * - «زائر سابق» (GST-1007) NO stay at all:
 *   «تجربة سيئة في الزيارة الماضية» OPEN, filed 10 days ago
 *   (details carry an obviously fake 14-digit run
 *   '12345678901234' — the service must scrub it).
 *
 * Counts: open = 5 (2 + 1 + 1 + 1); today = 2; yesterday = 1.
 * Open list is oldest first: زائر سابق (10d) → التكييف (3d) →
 * طلب غرفة هادئة (1d) → ماء ساخن (today 10:00) → ضوضاء (today 12:00).
 *
 * Gate: `guests.view` — manager, front-desk manager,
 * receptionist and accounting manager hold it. ACCOUNTANT and
 * housekeeping do NOT (verified from the seed roles) — they get
 * the standard refusal with no figures and no guest names.
 * No national ID number is ever shown (the service never selects
 * `id_number`, and 14-digit runs inside note text are scrubbed);
 * no salaries ever; answer dates are day + month only.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-complaints-${Date.now()}-${bootN}.db`);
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

/** No 4-digit year anywhere in an answer string (complaint
 * answers carry day + month only). */
function assertNoYearInAnswer(answer: string) {
  assert.doesNotMatch(answer, /\b(19|20)\d{2}\b/, `answer must not contain a year: ${answer}`);
}

/** No national ID number (14 digits) and no salary word. */
function assertNoPiiOrSalary(answer: string) {
  assert.doesNotMatch(answer, /\d{14}/, `answer must not contain a national ID number: ${answer}`);
  assert.doesNotMatch(answer, /مرتب|راتب|أجر شهري/, `answer must not mention salaries: ${answer}`);
}

/** Plant the complaints scenario straight into the DB. */
function plantScenario(): { today: string } {
  const db = getDb();
  const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
  const reception = Number((db.prepare("SELECT id FROM users WHERE username = 'reception'").get() as { id: number }).id);
  const srcDirect = Number((db.prepare("SELECT id FROM booking_sources WHERE code = 'DIRECT'").get() as { id: number }).id);
  const rpBB = Number((db.prepare("SELECT id FROM rate_plans WHERE code = 'BAR-BB'").get() as { id: number }).id);
  const rtStd = Number((db.prepare("SELECT id FROM room_types WHERE code = 'STD'").get() as { id: number }).id);
  const rtDlx = Number((db.prepare("SELECT id FROM room_types WHERE code = 'DLX'").get() as { id: number }).id);
  const roomId = (num: string) =>
    Number((db.prepare('SELECT id FROM rooms WHERE property_id = ? AND room_number = ?').get(pid, num) as { id: number }).id);
  const today = cairoToday();
  const yesterday = addDaysISO(today, -1);
  const tomorrow = addDaysISO(today, 1);
  const plus3 = addDaysISO(today, 3);
  const minus3 = addDaysISO(today, -3);
  const minus5 = addDaysISO(today, -5);
  const minus10 = addDaysISO(today, -10);

  const insertGuest = (code: string, nameEn: string, nameAr: string) =>
    Number(db.prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, nationality, phone, vip_level, created_by)
       VALUES (?, ?, ?, ?, 'NATIONAL_ID', 'Egyptian', '+201000000000', 'STANDARD', ?)`
    ).run(pid, code, nameEn, nameAr, reception).lastInsertRowid);
  const insertStay = (
    guestId: number, bkNum: string, roomNum: string, rt: number, checkIn: string, checkOut: string,
    status: string, nightly: number, total: number
  ) => {
    const bk = Number(db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, booking_source_id, rate_plan_id, status, currency, deposit_expected, notes, created_by, collection_mode)
       VALUES (?, ?, ?, ?, ?, ?, 'EGP', 0, '', ?, 'PROPERTY_COLLECTED')`
    ).run(pid, bkNum, guestId, srcDirect, rpBB, status, reception).lastInsertRowid);
    const stay = Number(db.prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan, check_in_date, check_out_date, adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount, status, notes, collection_mode)
       VALUES (?, ?, ?, ?, ?, ?, 'BB', ?, ?, 1, ?, ?, 0, 0, ?, ?, '', 'PROPERTY_COLLECTED')`
    ).run(pid, bk, `${bkNum}-1`, roomId(roomNum), rt, rpBB, checkIn, checkOut, nightly, total, total, status).lastInsertRowid);
    db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)').run(stay, guestId);
    return { bk, stay };
  };
  const insertNote = (
    guestId: number, title: string, details: string, status: string, createdAtUtc: string
  ) => {
    db.prepare(
      `INSERT INTO guest_notes (property_id, guest_id, note_type, title, details, status, created_by, created_at)
       VALUES (?, ?, 'COMPLAINT', ?, ?, ?, ?, ?)`
    ).run(pid, guestId, title, details, status, reception, createdAtUtc);
  };
  // 12:00 UTC is 14:00 Cairo — the Cairo date is the same calendar day.
  const atNoon = (isoDate: string) => `${isoDate} 12:00:00`;
  const atMorning = (isoDate: string) => `${isoDate} 10:00:00`;

  // 1. أحمد حسن — room 203 CHECKED_IN, 2 open complaints.
  const g1 = insertGuest('GST-1004', 'Ahmed Hassan', 'أحمد حسن');
  insertStay(g1, 'BK-2026-0004', '203', rtStd, yesterday, plus3, 'CHECKED_IN', 1500, 4500);
  insertNote(g1, 'التكييف لا يعمل', 'التكييف يصدر صوتًا ولا يبرّد', 'OPEN', atNoon(minus3));
  insertNote(g1, 'ماء ساخن ضعيف', 'الماء الساخن يقطع كل عشر دقائق', 'IN_PROGRESS', atMorning(today));
  // 2. محمود سامي — room 102 CHECKED_IN, 1 open + 1 resolved.
  const g2 = insertGuest('GST-1005', 'Mahmoud Samy', 'محمود سامي');
  insertStay(g2, 'BK-2026-0005', '102', rtStd, yesterday, plus3, 'CHECKED_IN', 1500, 4500);
  insertNote(g2, 'ضوضاء من الغرفة المجاورة', 'أصوات عالية بعد منتصف الليل', 'OPEN', atNoon(today));
  insertNote(g2, 'طلب وسادة إضافية', 'تم توفير وسادة إضافية', 'RESOLVED', atNoon(minus5));
  // 3. عمر فاروق — room 204 CONFIRMED arriving tomorrow, 1 open complaint.
  const g3 = insertGuest('GST-1006', 'Omar Farouk', 'عمر فاروق');
  insertStay(g3, 'BK-2026-0006', '204', rtDlx, tomorrow, plus3, 'CONFIRMED', 2600, 5200);
  insertNote(g3, 'طلب غرفة هادئة', 'يفضل غرفة بعيدة عن المصعد', 'OPEN', atNoon(yesterday));
  // 4. زائر سابق — NO stay, 1 open complaint (details carry an
  //    obviously fake 14-digit run — the service must scrub it).
  const g4 = insertGuest('GST-1007', 'Former Visitor', 'زائر سابق');
  insertNote(g4, 'تجربة سيئة في الزيارة الماضية', 'رقم مرجعي 12345678901234 للمتابعة', 'OPEN', atNoon(minus10));
  return { today };
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const DETECTION_CASES: Array<{ q: string; intent: string; room?: string; bk?: string; query?: string }> = [
  { q: 'فيه شكاوى مفتوحة؟', intent: 'complaints_open' },
  { q: 'إيه الشكاوى المفتوحة؟', intent: 'complaints_open' },
  { q: 'فيه شكاوى؟', intent: 'complaints_open' },
  { q: 'مين اشتكى النهاردة؟', intent: 'complaints_today' },
  { q: 'مين اشتكى امبارح؟', intent: 'complaints_yesterday' },
  { q: 'شكوى الغرفة 101 دي إيه؟', intent: 'complaint_guest', room: '101' },
  { q: 'خالد اشتكى من إيه؟', intent: 'complaint_guest', query: 'خالد' },
  { q: 'شكوى حجز BK-2026-0001', intent: 'complaint_guest', bk: 'BK-2026-0001' },
  { q: 'الضيف في غرفة 203 اشتكى من إيه؟', intent: 'complaint_guest', room: '203' },
  { q: 'إيه شكاوى الضيف في غرفة 101؟', intent: 'complaint_guest', room: '101' },
  { q: 'دوّر على شكوى خالد', intent: 'complaint_guest', query: 'خالد' },
  { q: 'فيه شكاوى معلقة؟', intent: 'complaints_open' },
  { q: 'شكاوى البوفيه المفتوحة', intent: 'complaints_open' },
  { q: 'الضيف اشتكى من سعر الغرفة 101', intent: 'complaint_guest', room: '101' },
  { q: 'إيه حالة شكوى غرفة 101؟', intent: 'complaint_guest', room: '101' },
  // A keyword search in the notes stays a notes search.
  { q: 'دوّر على كلمة شكوى في ملاحظات الضيوف', intent: 'search_notes' }
];

for (const c of DETECTION_CASES) {
  test(`detect: ${c.q} -> ${c.intent}`, () => {
    const d = detectIntent(c.q);
    assert.equal(d.intent, c.intent, `expected ${c.intent}, got ${d.intent} for «${c.q}»`);
    if (c.room) assert.equal(d.complaintRoomNumber, c.room);
    if (c.bk) assert.equal(d.complaintBookingNumber, c.bk);
    if (c.query) assert.equal(d.complaintQuery, c.query);
  });
}

test('detect: a draft / reply is not a complaint lookup', () => {
  // «ابعت رسالة اعتذار للضيف اللي اشتكى» is a message to send
  // (wave-1 item 9 owns it) — it must NOT become a complaints list.
  const d1 = detectIntent('ابعت رسالة اعتذار للضيف اللي اشتكى');
  assert.equal(d1.intent, 'wa_welcome');
  // «رد على شكوى خالد» is a reply to write (wave-2 item 6 owns it).
  const d2 = detectIntent('رد على شكوى خالد');
  assert.equal(d2.intent, 'rr_foreign_reply');
});

test('detect: «أشكال» must not trigger the complaint word', () => {
  // 'شكا' is a substring of «أشكال» — the noun is token-matched,
  // so «إيه أشكال الغرف؟» must never become a complaints question.
  const d = detectIntent('إيه أشكال الغرف؟');
  assert.notEqual(d.intent, 'complaints_open');
  assert.notEqual(d.intent, 'complaint_guest');
});

const NEGATIVE_CASES: Array<{ q: string; intent: string }> = [
  // Same words, different owners — the guards must hold.
  { q: 'دوّر على أحمد', intent: 'search_guest' },
  { q: 'الضيف ده فيه مشكلة؟', intent: 'guest_crm' },
  { q: 'فيه حاجة غلط؟', intent: 'alerts' },
  { q: 'إيه اللي ناقص في البوفيه؟', intent: 'fb_low_stock' },
  { q: 'مين غيّر سعر غرفة 101؟', intent: 'audit_price_change' },
  { q: 'إيه الموافقات المعلقة؟', intent: 'appr_list' },
  { q: 'حجز BK-2026-0001 ناقصه مستندات إيه؟', intent: 'docs_guest' },
  { q: 'مين عيد ميلاده النهاردة؟', intent: 'birthdays_today' },
  { q: 'غرفة 101 جاهزة؟', intent: 'hk_room_status' },
  { q: 'إيه أخبار النهاردة؟', intent: 'briefing' },
  { q: 'مين عليه فلوس؟', intent: 'collections' },
  // A quoted review text may contain «شكوى» — the review-reply
  // draft owns it, not the complaints list.
  { q: 'رد على تقييم سلبي: الغرفة كانت وسخة والضيف اشتكى', intent: 'rr_review_negative' }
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

test('live: seed only — open list is honestly empty', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const r = await ask(api, manager, 'فيه شكاوى مفتوحة؟');
    assert.equal(r.intent, 'complaints_open');
    assert.equal(r.rich.kind, 'complaint');
    assert.equal(r.rich.section, 'open');
    assert.equal(r.rich.total, 0);
    assert.equal(r.rich.complaints.length, 0);
    assert.match(r.answer, /مفيش أي شكاوى مسجلة/);
    assertNoYearInAnswer(r.answer);
    assertNoPiiOrSalary(r.answer);
    const t = await ask(api, manager, 'مين اشتكى النهاردة؟');
    assert.equal(t.intent, 'complaints_today');
    assert.equal(t.rich.total, 0);
    assert.match(t.answer, /محدش اشتكى النهاردة/);
  } finally {
    await close();
  }
});

test('live: planted open list — 5 open, oldest first, no room for the past visitor', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'فيه شكاوى مفتوحة؟');
    assert.equal(r.intent, 'complaints_open');
    assert.equal(r.rich.total, 5);
    assert.equal(r.rich.complaints.length, 5);
    const titles = r.rich.complaints.map((c: any) => c.title);
    assert.deepEqual(titles, [
      'تجربة سيئة في الزيارة الماضية',
      'التكييف لا يعمل',
      'طلب غرفة هادئة',
      'ماء ساخن ضعيف',
      'ضوضاء من الغرفة المجاورة'
    ]);
    // Oldest first: 10 days, then 3, then 1, then today, today.
    assert.deepEqual(
      r.rich.complaints.map((c: any) => c.ageDays),
      [10, 3, 1, 0, 0]
    );
    // The past visitor has no stay — no room, but still listed.
    assert.equal(r.rich.complaints[0].guestName, 'زائر سابق');
    assert.equal(r.rich.complaints[0].roomNumber, '');
    // The in-house guests resolve to their rooms.
    assert.equal(r.rich.complaints[1].roomNumber, '203');
    assert.equal(r.rich.complaints[2].roomNumber, '204');
    assert.equal(r.rich.complaints[3].status, 'IN_PROGRESS');
    assert.equal(r.rich.complaints[3].statusAr, 'قيد التنفيذ');
    // The fake 14-digit run in the note details is scrubbed.
    assert.doesNotMatch(r.answer, /12345678901234/);
    assert.doesNotMatch(JSON.stringify(r.rich), /12345678901234/);
    assert.match(r.answer, /••••/);
    assertNoYearInAnswer(r.answer);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted today / yesterday lists', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const t = await ask(api, manager, 'مين اشتكى النهاردة؟');
    assert.equal(t.intent, 'complaints_today');
    assert.equal(t.rich.section, 'today');
    assert.equal(t.rich.total, 2);
    assert.deepEqual(
      t.rich.complaints.map((c: any) => c.title).sort(),
      ['ضوضاء من الغرفة المجاورة', 'ماء ساخن ضعيف']
    );
    assertNoYearInAnswer(t.answer);
    assertNoPiiOrSalary(t.answer);
    const y = await ask(api, manager, 'مين اشتكى امبارح؟');
    assert.equal(y.intent, 'complaints_yesterday');
    assert.equal(y.rich.total, 1);
    assert.equal(y.rich.complaints[0].title, 'طلب غرفة هادئة');
    assert.equal(y.rich.complaints[0].guestName, 'عمر فاروق');
    assertNoYearInAnswer(y.answer);
    assertNoPiiOrSalary(y.answer);
  } finally {
    await close();
  }
});

test('live: complaint_guest by room — أحمد has 2 open', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'شكوى الغرفة 203 دي إيه؟');
    assert.equal(r.intent, 'complaint_guest');
    assert.equal(r.rich.section, 'guest');
    assert.equal(r.rich.guest.guestName, 'أحمد حسن');
    assert.equal(r.rich.guest.roomNumber, '203');
    assert.equal(r.rich.guest.openCount, 2);
    assert.equal(r.rich.guest.resolvedCount, 0);
    assert.equal(r.rich.total, 2);
    assert.deepEqual(
      r.rich.complaints.map((c: any) => c.title),
      ['التكييف لا يعمل', 'ماء ساخن ضعيف']
    );
    assertNoYearInAnswer(r.answer);
    assertNoPiiOrSalary(r.answer);
  } finally {
    await close();
  }
});

test('live: complaint_guest by room — محمود has 1 open + 1 resolved as history', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'الضيف في غرفة 102 اشتكى من إيه؟');
    assert.equal(r.intent, 'complaint_guest');
    assert.equal(r.rich.guest.guestName, 'محمود سامي');
    assert.equal(r.rich.guest.openCount, 1);
    assert.equal(r.rich.guest.resolvedCount, 1);
    assert.equal(r.rich.total, 2);
    assert.match(r.answer, /تم حلها قبل كده/);
    assert.match(r.answer, /طلب وسادة إضافية/);
    assertNoYearInAnswer(r.answer);
    assertNoPiiOrSalary(r.answer);
  } finally {
    await close();
  }
});

test('live: complaint_guest by name and by booking', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const byName = await ask(api, manager, 'أحمد حسن اشتكى من إيه؟');
    assert.equal(byName.intent, 'complaint_guest');
    assert.equal(byName.rich.guest.guestName, 'أحمد حسن');
    assert.equal(byName.rich.guest.openCount, 2);
    const byBk = await ask(api, manager, 'شكوى حجز BK-2026-0005');
    assert.equal(byBk.intent, 'complaint_guest');
    assert.equal(byBk.rich.guest.guestName, 'محمود سامي');
    assert.equal(byBk.rich.guest.openCount, 1);
    assertNoYearInAnswer(byName.answer);
    assertNoYearInAnswer(byBk.answer);
  } finally {
    await close();
  }
});

test('live: complaint_guest — seed guest with no complaints, unknown room, unknown name', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const none = await ask(api, manager, 'شكوى الغرفة 201 دي إيه؟');
    assert.equal(none.intent, 'complaint_guest');
    assert.equal(none.rich.guest.guestName, 'طارق عبد الرحمن');
    assert.equal(none.rich.total, 0);
    assert.match(none.answer, /مفيش شكاوى مسجلة لـ طارق/);
    const noRoom = await ask(api, manager, 'شكوى الغرفة 999 دي إيه؟');
    assert.equal(noRoom.intent, 'complaint_guest');
    assert.equal(noRoom.rich.notFound, '999');
    assert.match(noRoom.answer, /مفيش غرفة برقم 999/);
    const noName = await ask(api, manager, 'فلان الفلاني اشتكى من إيه؟');
    assert.equal(noName.intent, 'complaint_guest');
    assert.match(noName.answer, /مفيش ضيف بالاسم/);
    const noTarget = await ask(api, manager, 'الضيف ده اشتكى من إيه؟');
    assert.equal(noTarget.intent, 'complaint_guest');
    assert.equal(noTarget.rich.notFound, 'no-name');
    assert.equal(noTarget.rich.total, 5);
  } finally {
    await close();
  }
});

test('live: permissions — reception sees, accountant and housekeeping are refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    const reception = await loginAs(api, 'reception');
    const r = await ask(api, reception, 'فيه شكاوى مفتوحة؟');
    assert.equal(r.intent, 'complaints_open');
    assert.equal(r.refused, false);
    assert.equal(r.rich.total, 5);
    const accountant = await loginAs(api, 'accountant');
    const a = await ask(api, accountant, 'فيه شكاوى مفتوحة؟');
    assert.equal(a.refused, true);
    assert.doesNotMatch(a.answer, /أحمد|محمود|عمر|زائر/);
    const housekeeping = await loginAs(api, 'housekeeping');
    const h = await ask(api, housekeeping, 'مين اشتكى النهاردة؟');
    assert.equal(h.refused, true);
    assert.doesNotMatch(h.answer, /أحمد|محمود/);
  } finally {
    await close();
  }
});
