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
 * AI guest birthdays acceptance tests (wave-3 item 8).
 *
 * READ-ONLY. The assistant never changes a date of birth, never
 * sends a greeting and never touches HR data: it reads the live
 * guest files (`guests.date_of_birth`) joined to the live stays
 * and answers whose birthday it is today / yesterday / this week,
 * and when one guest's birthday is.
 *
 * Seed (all test data, property timezone Africa/Cairo):
 * - GST-1001 «خالد منصور السيد» DOB 1990-05-14 — room 101,
 *   CHECKED_IN, BK-2026-0001.
 * - GST-1002 «إيلينا روستوفا» DOB 1988-09-22 — room 202,
 *   CONFIRMED arriving today, BK-2026-0002.
 * - GST-1003 «طارق عبد الرحمن» DOB 1985-11-02 — room 201,
 *   CHECKED_IN departing today, BK-2026-0003.
 *
 * Planted scenario (same boot, before asking) — DOBs are
 * computed from today, so the counts hold on any run date:
 * - «نهى» (GST-1004) DOB = today — room 203 CHECKED_IN.
 * - «ياسمين» (GST-1005) DOB = yesterday — room 102 CHECKED_IN.
 * - «سلمى» (GST-1006) DOB = today+2 — room 204 CONFIRMED
 *   arriving tomorrow.
 * - «محمد علي» (GST-1007) DOB = today+5 — room 103 CHECKED_IN.
 * - «كريم» (GST-1008) DOB = today+7 — room 301 CONFIRMED
 *   arriving in 7 days (this week: NO; next week: YES).
 * - «فاروق» (GST-1009) NO DOB on file — room 302 CHECKED_IN.
 * - «زائر سابق» (GST-1010) DOB = today, NO stay at all — NOT in
 *   any list (a past guest is not a birthday today).
 * - «قادم بعيد» (GST-1011) DOB = today, CONFIRMED check-in
 *   today+10, room 303 — NOT in today's list (not here today).
 *
 * Privacy is structural: day + month ONLY («14 مايو») — the
 * birth year never appears in an answer string or in the rich
 * payload, and no national ID number is ever selected. The
 * tests assert exactly that: no 4-digit year in any answer,
 * no seed birth year (1990/1988/1985) in any rich payload, and
 * every birthdayLabel matches «day month-name» with no year.
 *
 * Gate: `guests.view` — manager, front-desk manager,
 * receptionist and accounting manager hold it. ACCOUNTANT and
 * housekeeping do NOT (verified from the seed roles) — they get
 * the standard refusal with no figures and no guest names.
 * The WhatsApp birthday DRAFT is NOT built here — wave-1 item 9
 * already answers it (wa_birthday); this track only guards it,
 * proved by the draft detection cases below.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-birthdays-${Date.now()}-${bootN}.db`);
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

/** No 4-digit year anywhere in an answer string (birth years,
 * stay years — birthday answers carry day + month only). */
function assertNoYearInAnswer(answer: string) {
  assert.doesNotMatch(answer, /\b(19|20)\d{2}\b/, `answer must not contain a year: ${answer}`);
}

/** No national ID number (14 digits) and no salary word. */
function assertNoPiiOrSalary(answer: string) {
  assert.doesNotMatch(answer, /\d{14}/, `answer must not contain a national ID number: ${answer}`);
  assert.doesNotMatch(answer, /مرتب|راتب|أجر شهري/, `answer must not mention salaries: ${answer}`);
}

/** No seed birth year in the rich payload, and every birthday
 * label is «day month-name» with no year. */
function assertRichPrivacy(rich: any) {
  const s = JSON.stringify(rich);
  assert(!s.includes('1990'), 'rich payload must not contain the 1990 birth year');
  assert(!s.includes('1988'), 'rich payload must not contain the 1988 birth year');
  assert(!s.includes('1985'), 'rich payload must not contain the 1985 birth year');
  for (const row of rich.birthdays || []) {
    assert.match(row.birthdayLabel, /^\d{1,2} \S+$/, `birthdayLabel must be day + month only: ${row.birthdayLabel}`);
    assert.match(row.monthDay, /^\d{2}-\d{2}$/, `monthDay must be MM-DD: ${row.monthDay}`);
  }
  if (rich.guest) {
    assert.match(String(rich.guest.birthdayLabel || ''), /^(\d{1,2} \S+)?$/, 'guest birthdayLabel must be day + month only');
  }
}

/** Plant the birthday scenario straight into the DB. */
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
  const plus2 = addDaysISO(today, 2);
  const plus3 = addDaysISO(today, 3);
  const plus5 = addDaysISO(today, 5);
  const plus7 = addDaysISO(today, 7);
  const plus9 = addDaysISO(today, 9);
  const plus10 = addDaysISO(today, 10);

  const insertGuest = (code: string, nameEn: string, nameAr: string, dob: string | null) =>
    Number(db.prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, nationality, date_of_birth, phone, vip_level, created_by)
       VALUES (?, ?, ?, ?, 'NATIONAL_ID', 'Egyptian', ?, '+201000000000', 'STANDARD', ?)`
    ).run(pid, code, nameEn, nameAr, dob, reception).lastInsertRowid);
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

  // 1. نهى — birthday today, checked in (room 203).
  const g1 = insertGuest('GST-1004', 'Noha Ahmed', 'نهى أحمد', today);
  insertStay(g1, 'BK-2026-0004', '203', rtStd, yesterday, plus3, 'CHECKED_IN', 1500, 4500);
  // 2. ياسمين — birthday yesterday, checked in (room 102).
  const g2 = insertGuest('GST-1005', 'Yasmine Ali', 'ياسمين علي', yesterday);
  insertStay(g2, 'BK-2026-0005', '102', rtStd, yesterday, plus3, 'CHECKED_IN', 1500, 4500);
  // 3. سلمى — birthday in 2 days, arriving tomorrow (room 204).
  const g3 = insertGuest('GST-1006', 'Salma Hassan', 'سلمى حسن', plus2);
  insertStay(g3, 'BK-2026-0006', '204', rtDlx, tomorrow, plus3, 'CONFIRMED', 2600, 5200);
  // 4. محمد علي — birthday in 5 days, checked in (room 103).
  const g4 = insertGuest('GST-1007', 'Mohamed Ali', 'محمد علي', plus5);
  insertStay(g4, 'BK-2026-0007', '103', rtStd, yesterday, plus3, 'CHECKED_IN', 1500, 4500);
  // 5. كريم — birthday in 7 days, arriving in 7 days (room 301):
  //    NOT this week, YES next week.
  const g5 = insertGuest('GST-1008', 'Karim Adel', 'كريم عادل', plus7);
  insertStay(g5, 'BK-2026-0008', '301', rtDlx, plus7, plus9, 'CONFIRMED', 2600, 5200);
  // 6. فاروق — NO date of birth on file, checked in (room 302).
  const g6 = insertGuest('GST-1009', 'Farouk Said', 'فاروق سعيد', null);
  insertStay(g6, 'BK-2026-0009', '302', rtDlx, yesterday, plus3, 'CHECKED_IN', 2600, 7800);
  // 7. زائر سابق — birthday today, NO stay at all: not in any list.
  insertGuest('GST-1010', 'Former Visitor', 'زائر سابق', today);
  // 8. قادم بعيد — birthday today, arriving in 10 days (room 303):
  //    not here today, so not in today's list.
  const g8 = insertGuest('GST-1011', 'Far Traveller', 'قادم بعيد', today);
  insertStay(g8, 'BK-2026-0010', '303', rtDlx, plus10, addDaysISO(today, 12), 'CONFIRMED', 2600, 5200);
  return { today };
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const DETECTION_CASES: Array<{ q: string; intent: string; room?: string; bk?: string; query?: string; nextWeek?: boolean }> = [
  { q: 'مين عيد ميلاده النهاردة؟', intent: 'birthdays_today' },
  { q: 'مين عيد ميلاده امبارح؟', intent: 'birthdays_yesterday' },
  { q: 'مين عيد ميلاده الأسبوع ده؟', intent: 'birthdays_week' },
  { q: 'مين عيد ميلاده الأسبوع الجاي؟', intent: 'birthdays_week', nextWeek: true },
  { q: 'الضيف في غرفة 101 عيد ميلاده امتى؟', intent: 'birthday_guest', room: '101' },
  { q: 'خالد عيد ميلاده امتى؟', intent: 'birthday_guest', query: 'خالد' },
  // The extracted query is NORMALISED (ى→ي), like prep's — it is
  // a search key, and resolveGuest normalises both sides.
  { q: 'سلمى عيد ميلادها امتى؟', intent: 'birthday_guest', query: 'سلمي' },
  { q: 'حجز BK-2026-0001 عيد ميلاده امتى؟', intent: 'birthday_guest', bk: 'BK-2026-0001' },
  { q: 'الضيف ده عيد ميلاده امتى؟', intent: 'birthday_guest' },
  { q: 'عيد ميلاد خالد الأسبوع ده', intent: 'birthday_guest', query: 'خالد' },
  { q: 'مين عيد ميلاده؟', intent: 'birthdays_today' },
  { q: 'قولي عيد ميلاد خالد امتى؟', intent: 'birthday_guest', query: 'خالد' },
  // Drafts stay drafts — wave-1 item 9 owns them, not this track.
  { q: 'ابعت تهنئة عيد ميلاد لخالد', intent: 'wa_birthday' },
  { q: 'جهّز رسالة عيد ميلاد لخالد', intent: 'wa_birthday' },
  { q: 'قول لخالد عيد ميلاد سعيد', intent: 'wa_birthday' },
  { q: 'ابعت تهنئة عيد ميلاد لإيلينا روستوفا', intent: 'wa_birthday' }
];

for (const c of DETECTION_CASES) {
  test(`detect: ${c.q} -> ${c.intent}`, () => {
    const d = detectIntent(c.q);
    assert.equal(d.intent, c.intent, `expected ${c.intent}, got ${d.intent} for «${c.q}»`);
    if (c.room) assert.equal(d.birthdayRoomNumber, c.room);
    if (c.bk) assert.equal(d.birthdayBookingNumber, c.bk);
    if (c.query) assert.equal(d.birthdayQuery, c.query);
    if (c.nextWeek) assert.equal(d.birthdayNextWeek, true);
  });
}

const NEGATIVE_CASES: Array<{ q: string; intent: string }> = [
  // Same words, different owners — the guards must hold.
  { q: 'دوّر على أحمد', intent: 'search_guest' },
  { q: 'دوّر على خالد عيد ميلاده امتى؟', intent: 'birthday_guest' },
  { q: 'حجز BK-2026-0003 ناقصه مستندات إيه؟', intent: 'docs_guest' },
  { q: 'الضيف في غرفة 101 ناقصه إيه؟', intent: 'docs_guest' },
  { q: 'إيه أخبار النهاردة؟', intent: 'briefing' },
  { q: 'مين عليه فلوس؟', intent: 'collections' },
  { q: 'مين جاي بكره؟', intent: 'arrivals_tomorrow' },
  { q: 'ابعت رسالة ترحيب لخالد', intent: 'wa_welcome' },
  { q: 'حجز BK-2026-0001 عليه كام؟', intent: 'booking_balance' },
  { q: 'غرفة 101 جاهزة؟', intent: 'hk_room_status' },
  { q: 'إيه اللي ناقص في البوفيه؟', intent: 'fb_low_stock' },
  { q: 'مين غيّر سعر غرفة 101؟', intent: 'audit_price_change' }
];

for (const c of NEGATIVE_CASES) {
  test(`detect negative: ${c.q} -> ${c.intent}`, () => {
    const d = detectIntent(c.q);
    assert.equal(d.intent, c.intent, `expected ${c.intent}, got ${d.intent} for «${c.q}»`);
  });
}

test('detect: employee birthday is not a guest lookup (draft path, unchanged)', () => {
  // Employee birthdays are HR data — out of scope for the lookup.
  // The question still takes the pre-existing WhatsApp draft path
  // (wa_birthday), exactly as before this track; it must NOT
  // become a guest-birthday lookup.
  const d = detectIntent('عيد ميلاد الموظف مصطفى امتى؟');
  assert.notEqual(d.intent, 'birthday_guest');
  assert.notEqual(d.intent, 'birthdays_today');
  assert.equal(d.intent, 'wa_birthday');
});

/* ------------------------------------------------------------------ */
/* live                                                                */
/* ------------------------------------------------------------------ */

test('live: seed only — today list is honest, day+month only, no year, no ID', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const today = cairoToday();
    const r = await ask(api, manager, 'مين عيد ميلاده النهاردة؟');
    assert.equal(r.intent, 'birthdays_today');
    assert.equal(r.rich.kind, 'birthday');
    assert.equal(r.rich.section, 'today');
    assert.equal(r.rich.total, r.rich.birthdays.length);
    // Every row's birthday really is today (month-day match) —
    // this holds on any run date, even when a seed DOB matches.
    for (const row of r.rich.birthdays) {
      assert.equal(row.monthDay, today.slice(5));
      assert.equal(row.daysUntil, 0);
    }
    assertNoYearInAnswer(r.answer);
    assertNoPiiOrSalary(r.answer);
    assertRichPrivacy(r.rich);
  } finally {
    await close();
  }
});

test('live: planted today — نهى is in, past guest and far arrival are out', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'مين عيد ميلاده النهاردة؟');
    assert.equal(r.intent, 'birthdays_today');
    const names = r.rich.birthdays.map((b: any) => b.guestName);
    assert.ok(names.includes('نهى أحمد'), `نهى must be in today's list: ${names.join(', ')}`);
    assert.ok(!names.includes('زائر سابق'), 'a past guest with no stay must NOT be in today\'s list');
    assert.ok(!names.includes('قادم بعيد'), 'a guest arriving in 10 days must NOT be in today\'s list');
    const noha = r.rich.birthdays.find((b: any) => b.guestName === 'نهى أحمد');
    assert.equal(noha.roomNumber, '203');
    assert.equal(noha.daysUntil, 0);
    assert.equal(noha.whenLabel, 'النهاردة');
    assert.match(r.answer, /نهى أحمد/);
    assertNoYearInAnswer(r.answer);
    assertNoPiiOrSalary(r.answer);
    assertRichPrivacy(r.rich);
  } finally {
    await close();
  }
});

test('live: planted yesterday — ياسمين only', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const { today } = plantScenario();
    const yesterday = addDaysISO(today, -1);
    const r = await ask(api, manager, 'مين عيد ميلاده امبارح؟');
    assert.equal(r.intent, 'birthdays_yesterday');
    const names = r.rich.birthdays.map((b: any) => b.guestName);
    assert.ok(names.includes('ياسمين علي'), `ياسمين must be in yesterday's list: ${names.join(', ')}`);
    for (const row of r.rich.birthdays) {
      assert.equal(row.monthDay, yesterday.slice(5));
      assert.equal(row.daysUntil, -1);
    }
    assertNoYearInAnswer(r.answer);
    assertNoPiiOrSalary(r.answer);
    assertRichPrivacy(r.rich);
  } finally {
    await close();
  }
});

test('live: planted week — سلمى (+2) and محمد علي (+5) in, كريم (+7) out', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'مين عيد ميلاده الأسبوع ده؟');
    assert.equal(r.intent, 'birthdays_week');
    const names = r.rich.birthdays.map((b: any) => b.guestName);
    assert.ok(names.includes('نهى أحمد'), 'نهى (today) must be in this week');
    assert.ok(names.includes('سلمى حسن'), 'سلمى (+2) must be in this week');
    assert.ok(names.includes('محمد علي'), 'محمد علي (+5) must be in this week');
    assert.ok(!names.includes('كريم عادل'), 'كريم (+7) must NOT be in this week');
    const salma = r.rich.birthdays.find((b: any) => b.guestName === 'سلمى حسن');
    const mohamed = r.rich.birthdays.find((b: any) => b.guestName === 'محمد علي');
    assert.equal(salma.daysUntil, 2);
    assert.equal(mohamed.daysUntil, 5);
    for (const row of r.rich.birthdays) {
      assert.ok(row.daysUntil >= 0 && row.daysUntil <= 6, `daysUntil must be 0..6 in this week: ${row.daysUntil}`);
    }
    assertNoYearInAnswer(r.answer);
    assertNoPiiOrSalary(r.answer);
    assertRichPrivacy(r.rich);
  } finally {
    await close();
  }
});

test('live: next week — كريم (+7) in, سلمى out', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'مين عيد ميلاده الأسبوع الجاي؟');
    assert.equal(r.intent, 'birthdays_week');
    const names = r.rich.birthdays.map((b: any) => b.guestName);
    assert.ok(names.includes('كريم عادل'), 'كريم (+7) must be in next week');
    assert.ok(!names.includes('سلمى حسن'), 'سلمى (+2) must NOT be in next week');
    const karim = r.rich.birthdays.find((b: any) => b.guestName === 'كريم عادل');
    assert.equal(karim.daysUntil, 7);
    assert.equal(karim.roomNumber, '301');
    assertNoYearInAnswer(r.answer);
    assertNoPiiOrSalary(r.answer);
    assertRichPrivacy(r.rich);
  } finally {
    await close();
  }
});

test('live: guest by room — غرفة 203 is نهى, birthday today', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'الضيف في غرفة 203 عيد ميلاده امتى؟');
    assert.equal(r.intent, 'birthday_guest');
    assert.equal(r.rich.guest.guestName, 'نهى أحمد');
    assert.equal(r.rich.guest.roomNumber, '203');
    assert.equal(r.rich.guest.hasDob, true);
    assert.equal(r.rich.guest.daysUntil, 0);
    assert.match(r.answer, /عيد ميلاده النهاردة/);
    assertNoYearInAnswer(r.answer);
    assertNoPiiOrSalary(r.answer);
    assertRichPrivacy(r.rich);
  } finally {
    await close();
  }
});

test('live: guest by name and by booking — سلمى, in 2 days', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const { today } = plantScenario();
    const plus2 = addDaysISO(today, 2);
    const monthNames = ['', 'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
    const expectedLabel = `${Number(plus2.slice(8))} ${monthNames[Number(plus2.slice(5, 7))]}`;

    const byName = await ask(api, manager, 'سلمى عيد ميلادها امتى؟');
    assert.equal(byName.intent, 'birthday_guest');
    assert.equal(byName.rich.guest.guestName, 'سلمى حسن');
    assert.equal(byName.rich.guest.birthdayLabel, expectedLabel);
    assert.equal(byName.rich.guest.daysUntil, 2);
    assert.equal(byName.rich.guest.roomNumber, '204');
    assertNoYearInAnswer(byName.answer);
    assertRichPrivacy(byName.rich);

    const byBk = await ask(api, manager, 'حجز BK-2026-0006 عيد ميلاده امتى؟');
    assert.equal(byBk.intent, 'birthday_guest');
    assert.equal(byBk.rich.guest.guestName, 'سلمى حسن');
    assert.equal(byBk.rich.guest.birthdayLabel, expectedLabel);
    assertNoYearInAnswer(byBk.answer);
    assertRichPrivacy(byBk.rich);
  } finally {
    await close();
  }
});

test('live: guest with no DOB — فاروق says so honestly', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'فاروق عيد ميلاده امتى؟');
    assert.equal(r.intent, 'birthday_guest');
    assert.equal(r.rich.guest.guestName, 'فاروق سعيد');
    assert.equal(r.rich.guest.hasDob, false);
    assert.equal(r.rich.guest.birthdayLabel, '');
    assert.match(r.answer, /مفيش تاريخ ميلاد مسجل/);
    assertNoYearInAnswer(r.answer);
    assertNoPiiOrSalary(r.answer);
  } finally {
    await close();
  }
});

test('live: unknown guest and unknown room are honest not-founds', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const noGuest = await ask(api, manager, 'زبون وهمي عيد ميلاده امتى؟');
    assert.equal(noGuest.intent, 'birthday_guest');
    assert.equal(noGuest.rich.notFound, 'زبون وهمي');
    assert.match(noGuest.answer, /مفيش ضيف بالاسم/);
    const noRoom = await ask(api, manager, 'الضيف في غرفة 999 عيد ميلاده امتى؟');
    assert.equal(noRoom.intent, 'birthday_guest');
    assert.equal(noRoom.rich.notFound, '999');
    assert.match(noRoom.answer, /مفيش غرفة برقم 999/);
  } finally {
    await close();
  }
});

test('live: no target — asks which guest, lists today\'s birthdays', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'الضيف ده عيد ميلاده امتى؟');
    assert.equal(r.intent, 'birthday_guest');
    assert.equal(r.rich.notFound, 'no-name');
    const names = r.rich.knownGuests.map((g: any) => g.name);
    assert.ok(names.includes('نهى أحمد'), `today's birthdays must be offered as candidates: ${names.join(', ')}`);
    assert.match(r.answer, /أنهي ضيف؟/);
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
    const ok = await ask(api, reception, 'مين عيد ميلاده النهاردة؟');
    assert.equal(ok.intent, 'birthdays_today');
    assert.equal(ok.refused, false);
    assert.ok(ok.rich.birthdays.some((b: any) => b.guestName === 'نهى أحمد'));

    const accountant = await loginAs(api, 'accountant');
    const acc = await ask(api, accountant, 'مين عيد ميلاده النهاردة؟');
    assert.equal(acc.refused, true);
    assert.doesNotMatch(acc.answer, /نهى/, 'refused answer must not name any guest');
    assert.equal(acc.rich, null);

    const housekeeping = await loginAs(api, 'housekeeping');
    const hk = await ask(api, housekeeping, 'الضيف في غرفة 203 عيد ميلاده امتى؟');
    assert.equal(hk.refused, true);
    assert.doesNotMatch(hk.answer, /نهى/, 'refused answer must not name any guest');
    assert.equal(hk.rich, null);
  } finally {
    await close();
  }
});

test('live: draft question still drafts — wa_birthday, live', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'ابعت تهنئة عيد ميلاد لنهى أحمد');
    assert.equal(r.intent, 'wa_birthday');
    assert.equal(r.rich.template, 'birthday');
    assert.equal(r.rich.birthdayToday, true);
  } finally {
    await close();
  }
});
