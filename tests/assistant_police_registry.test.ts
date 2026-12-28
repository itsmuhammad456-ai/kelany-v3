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
 * AI foreign-guest police registry acceptance tests (wave-3 item 10).
 *
 * READ-ONLY. The assistant never registers anyone and never
 * changes any registration state: it reads the live guest files
 * (`guests.nationality` / `document_type` / `date_of_birth`)
 * joined to the live stays + the passport scans in
 * `ocr_documents`, and answers which current foreign guests are
 * ready for police registration, what one foreign guest is
 * missing, and what is missing hotel-wide.
 *
 * What EXISTS (verified from the code, not assumed): there is NO
 * police registry in the system — zero matches for «police» /
 * «شرطة» in server/ and src/, no registration-status field on
 * any table, no police page or service. The answers are therefore
 * REGISTRATION READINESS (approved passport scan on file +
 * nationality + date of birth recorded), and every answer says
 * the actual filing happens in the police register outside the
 * system. A passport NUMBER is never shown (the service never
 * selects `id_number`); a birth DATE value is never shown (only
 * «تاريخ الميلاد» as a missing label).
 *
 * Foreign = nationality recorded and not Egyptian, OR the
 * declared document_type is PASSPORT. A NATIONAL_ID guest with
 * an empty nationality is Egyptian.
 *
 * Seed (all test data, property timezone Africa/Cairo):
 * - GST-1001 «خالد منصور السيد» — room 101, CHECKED_IN, BK-2026-0001, Egyptian.
 * - GST-1002 «إيلينا روستوفا» — room 202, CONFIRMED arriving today, BK-2026-0002,
 *   Russian, PASSPORT, DOB recorded, NO passport scan on file → not ready (missing passport).
 * - GST-1003 «طارق عبد الرحمن» — room 201, CHECKED_IN departing today, BK-2026-0003, Egyptian.
 *
 * Planted scenario (same boot, before asking) — the planted
 * passport numbers are obviously fake test values and must never
 * appear in any answer or rich payload:
 * - «جون سميث» (GST-1004) American, PASSPORT 'P11223344', DOB 1985-03-10,
 *   room 203 CHECKED_IN, BK-2026-0004, APPROVED passport scan → READY.
 * - «ماري جونسون» (GST-1005) British, PASSPORT 'P55667788', DOB 1990-07-25,
 *   room 204 CHECKED_IN, BK-2026-0005, no scans → NOT READY (missing passport).
 * - «بيير دوبوا» (GST-1006) French, PASSPORT 'P99887766', NO DOB,
 *   room 301 CONFIRMED arriving tomorrow, BK-2026-0006, PENDING_REVIEW passport
 *   scan → NOT READY (missing passport + dob; pending passport shown separately).
 * - «هانز مولر» (GST-1007) PASSPORT 'P44332211', nationality EMPTY, DOB 1978-11-05,
 *   room 303 CONFIRMED arriving tomorrow, BK-2026-0007 → NOT READY (missing nationality).
 * - «زائر أجنبي سابق» (GST-1008) German, PASSPORT 'P66778899', DOB 1960-01-01,
 *   NO stay at all → not in the current list; a name lookup answers from the
 *   directory (foreign, missing passport, no current stay).
 *
 * Counts: current foreign = 5 (إيلينا 202 + جون 203 + ماري 204 + بيير 301 + هانز 303);
 * ready = 1 (جون); not ready = 4. Missing counts: passport 4 (إيلينا، ماري، بيير، هانز),
 * nationality 1 (هانز), dob 1 (بيير). Hans is missing BOTH the passport and the
 * nationality — he has no scan on file at all.
 * List order: not-ready first by room (202، 204، 301، 303), then ready (203).
 *
 * Gate: `guests.view` — manager, front-desk manager,
 * receptionist and accounting manager hold it. ACCOUNTANT and
 * housekeeping do NOT (verified from the seed roles) — they get
 * the standard refusal with no figures and no guest names.
 * No passport number, no national ID number, no birth year and
 * no salary ever appears in an answer or rich payload.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-police-${Date.now()}-${bootN}.db`);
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

/** No 4-digit year anywhere in an answer string (police
 * answers carry day + month only — and never a guest's birth
 * date at all). */
function assertNoYearInAnswer(answer: string) {
  assert.doesNotMatch(answer, /\b(19|20)\d{2}\b/, `answer must not contain a year: ${answer}`);
}

/** No passport / national ID number (the seed passport + the
 * planted fake passport numbers) and no salary word. */
const FORBIDDEN_NUMBERS = ['P77889921', 'P11223344', 'P55667788', 'P99887766', 'P44332211', 'P66778899', '29005140102345', '28511020104411'];
function assertNoPiiOrSalary(answer: string) {
  for (const n of FORBIDDEN_NUMBERS) {
    assert.ok(!answer.includes(n), `answer must not contain ${n}: ${answer.slice(0, 300)}`);
  }
  assert.doesNotMatch(answer, /\d{14}/, `answer must not contain a national ID number: ${answer}`);
  assert.doesNotMatch(answer, /مرتب|راتب|أجر شهري/, `answer must not mention salaries: ${answer}`);
}

/** Plant the police-registry scenario straight into the DB. */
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

  const insertGuest = (
    code: string, nameEn: string, nameAr: string, idNumber: string,
    nationality: string | null, dob: string | null
  ) =>
    Number(db.prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, date_of_birth, phone, vip_level, created_by)
       VALUES (?, ?, ?, ?, 'PASSPORT', ?, ?, ?, '+201000000000', 'STANDARD', ?)`
    ).run(pid, code, nameEn, nameAr, idNumber, nationality, dob, reception).lastInsertRowid);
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
  const insertPassportScan = (guestId: number, bk: number, status: string) => {
    db.prepare(
      `INSERT INTO ocr_documents (property_id, guest_id, booking_id, document_type, image_path, extracted_json, status, scanned_by, created_at)
       VALUES (?, ?, ?, 'PASSPORT', 'test-passport.jpg', '{"template":"PASSPORT_MRZ"}', ?, ?, datetime('now'))`
    ).run(pid, guestId, bk, status, reception);
  };

  // 1. جون سميث — room 203 CHECKED_IN, APPROVED passport scan → READY.
  const g1 = insertGuest('GST-1004', 'John Smith', 'جون سميث', 'P11223344', 'American', '1985-03-10');
  const s1 = insertStay(g1, 'BK-2026-0004', '203', rtStd, yesterday, plus3, 'CHECKED_IN', 1500, 4500);
  insertPassportScan(g1, s1.bk, 'APPROVED');
  // 2. ماري جونسون — room 204 CHECKED_IN, no scans → missing passport.
  const g2 = insertGuest('GST-1005', 'Mary Johnson', 'ماري جونسون', 'P55667788', 'British', '1990-07-25');
  insertStay(g2, 'BK-2026-0005', '204', rtDlx, yesterday, plus3, 'CHECKED_IN', 2600, 7800);
  // 3. بيير دوبوا — room 301 CONFIRMED arriving tomorrow, PENDING passport scan, no DOB.
  const g3 = insertGuest('GST-1006', 'Pierre Dubois', 'بيير دوبوا', 'P99887766', 'French', null);
  const s3 = insertStay(g3, 'BK-2026-0006', '301', rtDlx, tomorrow, plus3, 'CONFIRMED', 2600, 5200);
  insertPassportScan(g3, s3.bk, 'PENDING_REVIEW');
  // 4. هانز مولر — room 303 CONFIRMED arriving tomorrow, nationality EMPTY.
  const g4 = insertGuest('GST-1007', 'Hans Muller', 'هانز مولر', 'P44332211', null, '1978-11-05');
  insertStay(g4, 'BK-2026-0007', '303', rtDlx, tomorrow, plus3, 'CONFIRMED', 2600, 5200);
  // 5. زائر أجنبي سابق — NO stay at all.
  insertGuest('GST-1008', 'Former Foreign Visitor', 'زائر أجنبي سابق', 'P66778899', 'German', '1960-01-01');
  return { today };
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const DETECTION_CASES: Array<{ q: string; intent: string; room?: string; bk?: string; query?: string }> = [
  { q: 'مين من الأجانب لسه متسجلش في الشرطة؟', intent: 'police_unregistered' },
  { q: 'مين الأجانب اللي متسجلوش؟', intent: 'police_unregistered' },
  { q: 'إيه الأجانب اللي عندنا؟', intent: 'police_unregistered' },
  { q: 'مين سجل الأجنبي في الشرطة؟', intent: 'police_unregistered' },
  { q: 'فين سجل الشرطة؟', intent: 'police_unregistered' },
  { q: 'الضيف الأجنبي في غرفة 101 متسجل؟', intent: 'police_guest', room: '101' },
  { q: 'إيلينا متسجلة في الشرطة؟', intent: 'police_guest', query: 'ايلينا' },
  { q: 'جون سميث ناقصه إيه للتسجيل؟', intent: 'police_guest', query: 'جون سميث' },
  { q: 'تسجيل حجز BK-2026-0002', intent: 'police_guest', bk: 'BK-2026-0002' },
  { q: 'جواز سفر الأجنبي في غرفة 202 موجود؟', intent: 'police_guest', room: '202' },
  { q: 'إيه اللي ناقص للتسجيل؟', intent: 'police_missing' },
  { q: 'إيه اللي ناقص لتسجيل الأجانب؟', intent: 'police_missing' },
  { q: 'الأجانب ناقصهم إيه؟', intent: 'police_missing' }
];

for (const c of DETECTION_CASES) {
  test(`detect: ${c.q} -> ${c.intent}`, () => {
    const d = detectIntent(c.q);
    assert.equal(d.intent, c.intent, `expected ${c.intent}, got ${d.intent} for «${c.q}»`);
    if (c.room) assert.equal(d.policeRoomNumber, c.room);
    if (c.bk) assert.equal(d.policeBookingNumber, c.bk);
    if (c.query) assert.equal(d.policeQuery, c.query);
  });
}

test('detect: a draft / birthday is not a police lookup', () => {
  // «ابعت رسالة ترحيب للضيفة الأجنبية» is a message to send
  // (wave-1 item 9 owns it) — it must NOT become a police list.
  const d1 = detectIntent('ابعت رسالة ترحيب للضيفة الأجنبية');
  assert.equal(d1.intent, 'wa_welcome');
  // «جهّز رسالة بالإنجليزي للضيف الأجنبي» is a foreign-reply draft.
  const d2 = detectIntent('جهّز رسالة بالإنجليزي للضيف الأجنبي');
  assert.equal(d2.intent, 'wa_foreign');
  // «عيد ميلاد الضيف الأجنبي امتى؟» is a birthday question.
  const d3 = detectIntent('عيد ميلاد الضيف الأجنبي امتى؟');
  assert.equal(d3.intent, 'birthday_guest');
});

test('detect: «شروط» and «تسجيل الدخول» must not trigger the police word', () => {
  // 'شرط' is a substring of «شروط» — the police noun is
  // TOKEN-matched, so «إيه شروط الحجز؟» must never become a
  // police question.
  const d1 = detectIntent('إيه شروط الحجز؟');
  assert.notEqual(d1.intent, 'police_unregistered');
  assert.notEqual(d1.intent, 'police_guest');
  assert.notEqual(d1.intent, 'police_missing');
  // «تسجيل الدخول» is a login, not a police question — it must
  // never become a police intent (whatever owns it is the audit
  // track's business, not this track's).
  const d2 = detectIntent('مين سجل الدخول امبارح؟');
  assert.notEqual(d2.intent, 'police_unregistered');
  assert.notEqual(d2.intent, 'police_guest');
  assert.notEqual(d2.intent, 'police_missing');
});

const NEGATIVE_CASES: Array<{ q: string; intent: string }> = [
  // Same words, different owners — the guards must hold.
  { q: 'دوّر على إيلينا', intent: 'search_guest' },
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
  { q: 'اشرح فاتورة ضيف غرفة 101', intent: 'folio_explain' },
  // A money question about a foreigner stays money, not police.
  { q: 'الضيف الأجنبي في غرفة 101 عليه كام؟', intent: 'guest_crm' }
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

test('live: seed only — one foreign guest (Elena), not ready, missing passport', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const r = await ask(api, manager, 'مين من الأجانب لسه متسجلش في الشرطة؟');
    assert.equal(r.intent, 'police_unregistered');
    assert.equal(r.rich.kind, 'police');
    assert.equal(r.rich.section, 'list');
    assert.equal(r.rich.totalForeign, 1);
    assert.equal(r.rich.totalReady, 0);
    assert.equal(r.rich.totalNotReady, 1);
    assert.equal(r.rich.missingPassport, 1);
    assert.equal(r.rich.missingNationality, 0);
    assert.equal(r.rich.missingDob, 0);
    assert.equal(r.rich.guests.length, 1);
    assert.equal(r.rich.guests[0].nameAr, 'إيلينا روستوفا');
    assert.equal(r.rich.guests[0].roomNumbers[0], '202');
    assert.equal(r.rich.guests[0].ready, false);
    assert.deepEqual(r.rich.guests[0].missing, ['passport']);
    assert.match(r.answer, /إيلينا روستوفا/);
    assert.match(r.answer, /ناقصه: جواز السفر/);
    assert.match(r.answer, /لا يسجّل هل تم تقديم استمارة الشرطة/);
    assertNoYearInAnswer(r.answer);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
    // A missing-items question on the seed alone.
    const m = await ask(api, manager, 'إيه اللي ناقص للتسجيل؟');
    assert.equal(m.intent, 'police_missing');
    assert.equal(m.rich.totalForeign, 1);
    assert.equal(m.rich.missingPassport, 1);
    assert.match(m.answer, /جواز السفر: 1/);
  } finally {
    await close();
  }
});

test('live: planted list — 5 foreign, 1 ready, 4 not ready, not-ready first by room', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'مين من الأجانب لسه متسجلش في الشرطة؟');
    assert.equal(r.intent, 'police_unregistered');
    assert.equal(r.rich.totalForeign, 5);
    assert.equal(r.rich.totalReady, 1);
    assert.equal(r.rich.totalNotReady, 4);
    assert.equal(r.rich.missingPassport, 4);
    assert.equal(r.rich.missingNationality, 1);
    assert.equal(r.rich.missingDob, 1);
    assert.equal(r.rich.guests.length, 5);
    // Not-ready first by room (202، 204، 301، 303), then ready (203).
    assert.deepEqual(
      r.rich.guests.map((g: any) => g.nameAr),
      ['إيلينا روستوفا', 'ماري جونسون', 'بيير دوبوا', 'هانز مولر', 'جون سميث']
    );
    assert.deepEqual(
      r.rich.guests.map((g: any) => g.roomNumbers[0]),
      ['202', '204', '301', '303', '203']
    );
    assert.equal(r.rich.guests[4].ready, true);
    assert.deepEqual(r.rich.guests[4].missing, []);
    assert.equal(r.rich.guests[4].hasPassport, true);
    // Pierre: missing passport + dob, pending passport shown separately.
    assert.deepEqual(r.rich.guests[2].missing, ['passport', 'dob']);
    assert.equal(r.rich.guests[2].pendingPassport, true);
    // Hans: no scan on file at all — missing passport AND nationality.
    assert.deepEqual(r.rich.guests[3].missing, ['passport', 'nationality']);
    assert.equal(r.rich.guests[3].nationality, '');
    assert.match(r.answer, /جاهز للتسجيل: 1، ناقصهم حاجة: 4/);
    assert.match(r.answer, /لا يسجّل هل تم تقديم استمارة الشرطة/);
    assertNoYearInAnswer(r.answer);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted missing — 4 not ready with per-item counts', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'إيه اللي ناقص للتسجيل؟');
    assert.equal(r.intent, 'police_missing');
    assert.equal(r.rich.section, 'missing');
    assert.equal(r.rich.totalForeign, 5);
    assert.equal(r.rich.guests.length, 4);
    assert.equal(r.rich.missingPassport, 4);
    assert.equal(r.rich.missingNationality, 1);
    assert.equal(r.rich.missingDob, 1);
    // Most missing first: Pierre and Hans (2 items each), Pierre's room first.
    assert.equal(r.rich.guests[0].nameAr, 'بيير دوبوا');
    assert.match(r.answer, /جواز السفر: 4، الجنسية غير مسجلة: 1، تاريخ الميلاد غير مسجل: 1/);
    assertNoYearInAnswer(r.answer);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: police_guest by room — John is ready, Elena is not, Khaled is Egyptian', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const ready = await ask(api, manager, 'الضيف الأجنبي في غرفة 203 متسجل؟');
    assert.equal(ready.intent, 'police_guest');
    assert.equal(ready.rich.section, 'guest');
    assert.equal(ready.rich.guest.nameAr, 'جون سميث');
    assert.equal(ready.rich.guest.ready, true);
    assert.equal(ready.rich.guest.hasPassport, true);
    assert.deepEqual(ready.rich.guest.missing, []);
    assert.match(ready.answer, /جاهز للتسجيل في الشرطة/);
    const notReady = await ask(api, manager, 'الضيف الأجنبي في غرفة 202 متسجل؟');
    assert.equal(notReady.rich.guest.nameAr, 'إيلينا روستوفا');
    assert.equal(notReady.rich.guest.ready, false);
    assert.deepEqual(notReady.rich.guest.missing, ['passport']);
    assert.match(notReady.answer, /ناقصه للتسجيل: جواز السفر/);
    const egyptian = await ask(api, manager, 'الضيف الأجنبي في غرفة 101 متسجل؟');
    assert.equal(egyptian.rich.guest.nameAr, 'خالد منصور السيد');
    assert.equal(egyptian.rich.guest.isForeign, false);
    assert.match(egyptian.answer, /مصري/);
    assert.match(egyptian.answer, /لا يحتاج تسجيل شرطة/);
    assertNoYearInAnswer(ready.answer);
    assertNoPiiOrSalary(ready.answer);
    assertNoPiiOrSalary(JSON.stringify(ready.rich));
  } finally {
    await close();
  }
});

test('live: police_guest by name and by booking — Pierre missing passport + dob, pending', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const byName = await ask(api, manager, 'بيير دوبوا متسجل في الشرطة؟');
    assert.equal(byName.intent, 'police_guest');
    assert.equal(byName.rich.guest.nameAr, 'بيير دوبوا');
    assert.equal(byName.rich.guest.ready, false);
    assert.deepEqual(byName.rich.guest.missing, ['passport', 'dob']);
    assert.equal(byName.rich.guest.pendingPassport, true);
    assert.match(byName.answer, /بانتظار المراجعة/);
    const byBk = await ask(api, manager, 'تسجيل حجز BK-2026-0006');
    assert.equal(byBk.intent, 'police_guest');
    assert.equal(byBk.rich.guest.nameAr, 'بيير دوبوا');
    // A past foreign visitor: directory answer, no current stay.
    const past = await ask(api, manager, 'زائر أجنبي سابق متسجل؟');
    assert.equal(past.intent, 'police_guest');
    assert.equal(past.rich.guest.nameAr, 'زائر أجنبي سابق');
    assert.equal(past.rich.guest.isForeign, true);
    assert.equal(past.rich.guest.roomNumbers.length, 0);
    assert.deepEqual(past.rich.guest.missing, ['passport']);
    assert.match(past.answer, /بلا إقامة حالية/);
    assertNoYearInAnswer(byName.answer);
    assertNoPiiOrSalary(byName.answer);
    assertNoPiiOrSalary(JSON.stringify(byName.rich));
  } finally {
    await close();
  }
});

test('live: police_guest — unknown room, unknown name, no target', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const noRoom = await ask(api, manager, 'الضيف الأجنبي في غرفة 999 متسجل؟');
    assert.equal(noRoom.intent, 'police_guest');
    assert.equal(noRoom.rich.notFound, '999');
    assert.match(noRoom.answer, /مفيش غرفة برقم 999/);
    const noName = await ask(api, manager, 'فلان الفلاني متسجل في الشرطة؟');
    assert.equal(noName.intent, 'police_guest');
    assert.match(noName.answer, /مفيش ضيف بالاسم/);
    const noTarget = await ask(api, manager, 'الضيف الأجنبي ده متسجل؟');
    assert.equal(noTarget.intent, 'police_guest');
    assert.equal(noTarget.rich.notFound, 'no-name');
    assert.equal(noTarget.rich.guests.length, 4);
    assert.match(noTarget.answer, /أنهي ضيف؟/);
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
    const r = await ask(api, reception, 'مين من الأجانب لسه متسجلش في الشرطة؟');
    assert.equal(r.intent, 'police_unregistered');
    assert.equal(r.refused, false);
    assert.equal(r.rich.totalForeign, 5);
    const accountant = await loginAs(api, 'accountant');
    const a = await ask(api, accountant, 'مين من الأجانب لسه متسجلش في الشرطة؟');
    assert.equal(a.refused, true);
    assert.doesNotMatch(a.answer, /إيلينا|جون|ماري|بيير|هانز/);
    const housekeeping = await loginAs(api, 'housekeeping');
    const h = await ask(api, housekeeping, 'إيه اللي ناقص للتسجيل؟');
    assert.equal(h.refused, true);
    assert.doesNotMatch(h.answer, /إيلينا|جون|ماري|بيير|هانز/);
  } finally {
    await close();
  }
});
