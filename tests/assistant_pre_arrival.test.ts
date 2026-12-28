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
 * AI pre-arrival preparation acceptance tests (wave-3 item 7).
 *
 * READ-ONLY + DRAFTS-ONLY. The assistant never changes a booking,
 * never checks anyone in and never sends a message: it reads the
 * same live sources as the front-desk board (CONFIRMED stays +
 * rooms.hk_status + open housekeeping tasks + document slots +
 * the booking financial summary) and answers who is arriving
 * tomorrow (with a readiness checklist per arrival) and what one
 * arriving guest still needs before arrival.
 *
 * Seed (all test data, property timezone Africa/Cairo):
 * - GST-1001 «خالد منصور السيد» (NATIONAL_ID, VIP) — room 101,
 *   CHECKED_IN, BK-2026-0001.
 * - GST-1002 «إيلينا روستوفا» (PASSPORT) — room 202, CONFIRMED
 *   arriving today, BK-2026-0002, no documents on file, no deposit.
 * - GST-1003 «طارق عبد الرحمن» (NATIONAL_ID, GOLD) — room 201,
 *   CHECKED_IN, BK-2026-0003.
 * - Seed has NO arrival tomorrow: «مين جاي بكره؟» on a fresh seed
 *   is honestly empty.
 *
 * Planted scenario (same boot, before asking) — three arrivals
 * tomorrow, all needing attention for different reasons:
 * - «سلمى أحمد» (GST-1004, NATIONAL_ID, phone on file) — room
 *   203 (CLEAN, no open task), CONFIRMED tomorrow, 3 nights ×
 *   1,500 = 4,500, deposit_expected 1,000, booking notes «سرير
 *   إضافي لطفل», NO documents → missing [front, back]. Approved
 *   payment 400 → deposit PARTIAL (paid 400, remaining 600);
 *   pending payment 600 → guestDue 3,500, pendingCoveredDue 600,
 *   official due 4,100.
 * - «محمد علي» (GST-1005, NATIONAL_ID, NO phone) — room 103
 *   (DIRTY + the seed's PENDING checkout-clean task), CONFIRMED
 *   tomorrow, 2 nights × 1,000 = 2,000, deposit_expected 0,
 *   APPROVED front + back → docs complete, room NOT ready.
 * - «كريم حسن» (GST-1006, NATIONAL_ID, VIP GOLD, BLACKLISTED
 *   «سلوك غير لائق سابقًا») — room 301 (CLEAN), CONFIRMED
 *   tomorrow, 2 nights × 2,600 = 5,200, deposit_expected 0,
 *   APPROVED front + back → room ready, docs complete, but the
 *   blacklist warning fires (ready, needs attention).
 *
 * Gate: `reservations.view` — manager, front-desk manager,
 * receptionist and accounting manager hold it. ACCOUNTANT and
 * housekeeping do NOT (verified from the seed roles) — they get
 * the standard refusal with no figures and no guest names.
 * No national ID numbers and no salary words ever appear.
 * The welcome / pre-arrival draft is NOT built here — wave-1
 * item 9 already answers it (wa_welcome / wa_pre_arrival); this
 * track only routes «رسالة تأكيد وصول» to the pre_arrival
 * template, proved by detection tests below.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-prep-${Date.now()}-${bootN}.db`);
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

/** Plant the three-arrivals-tomorrow scenario straight into the DB. */
function plantScenario(): { tomorrow: string } {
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
  const tomorrow = addDaysISO(today, 1);
  const plus3 = addDaysISO(tomorrow, 3);
  const plus2 = addDaysISO(tomorrow, 2);

  const insertGuest = (code: string, nameEn: string, nameAr: string, phone: string, vip: string, blacklisted: number, reason: string) =>
    Number(db.prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, nationality, phone, vip_level, is_blacklisted, blacklist_reason, created_by)
       VALUES (?, ?, ?, ?, 'NATIONAL_ID', 'Egyptian', ?, ?, ?, ?, ?)`
    ).run(pid, code, nameEn, nameAr, phone, vip, blacklisted, reason, reception).lastInsertRowid);
  const insertStay = (
    guestId: number, bkNum: string, roomNum: string, rt: number, checkIn: string, checkOut: string,
    nightly: number, total: number, deposit: number, notes: string, adults: number
  ) => {
    const bk = Number(db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, booking_source_id, rate_plan_id, status, currency, deposit_expected, notes, created_by, collection_mode)
       VALUES (?, ?, ?, ?, ?, 'CONFIRMED', 'EGP', ?, ?, ?, 'PROPERTY_COLLECTED')`
    ).run(pid, bkNum, guestId, srcDirect, rpBB, deposit, notes, reception).lastInsertRowid);
    const stay = Number(db.prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan, check_in_date, check_out_date, adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount, status, notes, collection_mode)
       VALUES (?, ?, ?, ?, ?, ?, 'BB', ?, ?, ?, ?, ?, 0, 0, ?, 'CONFIRMED', '', 'PROPERTY_COLLECTED')`
    ).run(pid, bk, `${bkNum}-1`, roomId(roomNum), rt, rpBB, checkIn, checkOut, adults, nightly, total, total).lastInsertRowid);
    db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)').run(stay, guestId);
    return { bk, stay };
  };
  const insertPayment = (bk: number, stay: number, guestId: number, amount: number, status: string, num: string) =>
    Number(db.prepare(
      `INSERT INTO payments (property_id, payment_number, direction, booking_id, stay_id, guest_id, cash_box_id,
         payment_method, amount, original_amount, amount_booking_currency, currency, status, gateway_status, notes, recorded_by)
       VALUES (?, ?, 'INBOUND', ?, ?, ?, (SELECT id FROM cash_boxes WHERE code='CB-FD' AND property_id=?), 'CASH', ?, ?, ?, 'EGP', ?, 'NOT_APPLICABLE', '', ?)`
    ).run(pid, num, bk, stay, guestId, pid, amount, amount, amount, status, reception).lastInsertRowid);
  const insertDoc = (guestId: number, template: string) =>
    Number(db.prepare(
      `INSERT INTO ocr_documents (property_id, guest_id, booking_id, document_type, image_path,
         raw_text, extracted_json, confidence_json, overall_confidence, corrected_json,
         status, requires_human_review, scanned_by, created_at)
       VALUES (?, ?, NULL, 'NATIONAL_ID', '/tmp/item7-test.jpg', '', ?, '{}', 80, '{}', 'APPROVED', 0, ?, ?)`
    ).run(pid, guestId, JSON.stringify({ template }), reception, `${today} 12:00:00`).lastInsertRowid);

  // 1. سلمى — room 203, docs missing, deposit PARTIAL, pending 600.
  const g1 = insertGuest('GST-1004', 'Salma Ahmed', 'سلمى أحمد', '+201111111111', 'STANDARD', 0, '');
  const s1 = insertStay(g1, 'BK-2026-0004', '203', rtStd, tomorrow, plus3, 1500, 4500, 1000, 'سرير إضافي لطفل', 2);
  insertPayment(s1.bk, s1.stay, g1, 400, 'APPROVED', 'PAY-2026-0004');
  insertPayment(s1.bk, s1.stay, g1, 600, 'PENDING_APPROVAL', 'PAY-2026-0005');
  // 2. محمد علي — room 103 (DIRTY + seed PENDING task), docs complete, no phone.
  const g2 = insertGuest('GST-1005', 'Mohamed Ali', 'محمد علي', '', 'STANDARD', 0, '');
  insertStay(g2, 'BK-2026-0005', '103', rtStd, tomorrow, plus2, 1000, 2000, 0, '', 1);
  insertDoc(g2, 'EGY_ID_FRONT');
  insertDoc(g2, 'EGY_ID_BACK');
  // 3. كريم حسن — room 301, VIP GOLD + blacklisted, docs complete.
  const g3 = insertGuest('GST-1006', 'Karim Hassan', 'كريم حسن', '+201222222222', 'GOLD', 1, 'سلوك غير لائق سابقًا');
  insertStay(g3, 'BK-2026-0006', '301', rtDlx, tomorrow, plus2, 2600, 5200, 0, '', 2);
  insertDoc(g3, 'EGY_ID_FRONT');
  insertDoc(g3, 'EGY_ID_BACK');
  return { tomorrow };
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const DETECTION_CASES: Array<{ q: string; intent: string; room?: string; bk?: string; query?: string }> = [
  // Arrivals list.
  { q: 'مين جاي بكره؟', intent: 'arrivals_tomorrow' },
  { q: 'مين واصل بكره؟', intent: 'arrivals_tomorrow' },
  { q: 'إيه وصولات بكره؟', intent: 'arrivals_tomorrow' },
  { q: 'مين جاي بعد بكره؟', intent: 'arrivals_tomorrow' },
  { q: 'مين جاي يوم 20؟', intent: 'arrivals_tomorrow' },
  { q: 'مين جاي 25 ديسمبر؟', intent: 'arrivals_tomorrow' },
  { q: 'مين جاي السبت؟', intent: 'arrivals_tomorrow' },
  // One guest's checklist.
  { q: 'الضيف ده محتاج إيه قبل ما ييجي؟', intent: 'prep_guest' },
  { q: 'خالد محتاج إيه قبل الوصول؟', intent: 'prep_guest', query: 'خالد' },
  { q: 'إيه اللي ناقص لوصول خالد بكره؟', intent: 'prep_guest', query: 'خالد' },
  { q: 'غرفة 202 جاهزة لبكره؟', intent: 'prep_guest', room: '202' },
  // «جهّز غرفة 202 لبكره» is an IMPERATIVE — a housekeeping
  // action command (hk_action, refused read-only), NOT a prep
  // question: the wave-1 item 5 test owns «جهز غرفة 103
  // للوصول» as hk_action, and this is the same construction.
  { q: 'جهّز غرفة 202 لبكره', intent: 'hk_action' },
  { q: 'دوّر على خالد جاي بكره', intent: 'prep_guest', query: 'خالد' },
  { q: 'حجز BK-2026-0002 محتاج إيه قبل الوصول؟', intent: 'prep_guest', bk: 'BK-2026-0002' },
  { q: 'إيه اللي ناقص لوصول بكره؟', intent: 'prep_guest' },
  // The draft question is NOT built here — wave-1 item 9 already
  // answers it. These prove the routing (and the one fix: «تأكيد
  // وصول» now takes the pre-arrival template, not welcome).
  { q: 'جهّز رسالة ترحيب للضيف', intent: 'wa_welcome' },
  { q: 'رسالة تأكيد وصول لخالد', intent: 'wa_pre_arrival' },
  { q: 'ابعت رسالة قبل الوصول لخالد', intent: 'wa_pre_arrival' },
  { q: 'جهّز رسالة ترحيب لضيف غرفة 202', intent: 'wa_welcome' }
];

for (const c of DETECTION_CASES) {
  test(`detect: ${c.q} -> ${c.intent}`, () => {
    const d = detectIntent(c.q);
    assert.equal(d.intent, c.intent, `expected ${c.intent}, got ${d.intent} for «${c.q}»`);
    if (c.room) assert.equal(d.prepRoomNumber, c.room);
    if (c.bk) assert.equal(d.prepBookingNumber, c.bk);
    if (c.query) assert.equal(d.prepQuery, c.query);
  });
}

const NEGATIVE_CASES: Array<{ q: string; intent: string }> = [
  // Same words, different owners — the guards must hold.
  { q: 'مين جاي؟', intent: 'arrivals' },
  { q: 'مين جاي النهاردة؟', intent: 'arrivals' },
  { q: 'غرفة 101 جاهزة؟', intent: 'hk_room_status' },
  { q: 'إيه الغرف الجاهزة؟', intent: 'hk_ready_rooms' },
  { q: 'دوّر على أحمد', intent: 'search_guest' },
  { q: 'حجز خالد عليه كام؟', intent: 'booking_balance' },
  { q: 'مين جاي الوردية اللي جاية؟', intent: 'shift_next' },
  { q: 'مين جاي بكره في الوردية؟', intent: 'shift_next' },
  { q: 'إيه اللي ناقص في البوفيه؟', intent: 'fb_low_stock' },
  { q: 'مين عليه فلوس؟', intent: 'collections' },
  { q: 'حجز BK-2026-0003 ناقصه مستندات إيه؟', intent: 'docs_guest' },
  { q: 'الضيف في غرفة 101 ناقصه إيه؟', intent: 'docs_guest' },
  { q: 'غرفة 202 مستنداتها إيه؟', intent: 'docs_guest' },
  { q: 'إيه الموافقات المعلقة؟', intent: 'appr_list' },
  { q: 'مين غيّر سعر غرفة 101؟', intent: 'audit_price_change' },
  { q: 'شركة النيل عليها كام؟', intent: 'corp_balance' }
];

for (const c of NEGATIVE_CASES) {
  test(`detect negative: ${c.q} -> ${c.intent}`, () => {
    const d = detectIntent(c.q);
    assert.equal(d.intent, c.intent, `expected ${c.intent}, got ${d.intent} for «${c.q}»`);
  });
}

test('detect: a room + bare missing word stays a documents question', () => {
  // 0c18 owns «ناقص» + room/BK — prep needs a prep word there.
  const d = detectIntent('حجز BK-2026-0002 ناقصه إيه؟');
  assert.equal(d.intent, 'docs_guest');
  assert.equal(d.docBookingNumber, 'BK-2026-0002');
});

/* ------------------------------------------------------------------ */
/* live                                                                */
/* ------------------------------------------------------------------ */

test('live: seed only — no arrivals tomorrow, and إيلينا (arriving today) has a full checklist', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const r = await ask(api, manager, 'مين جاي بكره؟');
    assert.equal(r.intent, 'arrivals_tomorrow');
    assert.equal(r.rich.section, 'arrivals');
    assert.equal(r.rich.totalArrivals, 0);
    assert.match(r.answer, /مفيش وصولات/);

    // إيلينا: room 202 RESERVED, hk CLEAN, no docs, no deposit.
    // NOTE — money is 0/0 here, honestly, and that is a SEED
    // quirk, not an assistant bug: the seed never sets
    // collection_mode, so every seed stay takes the migration-028
    // schema default 'CHANNEL_COLLECTED' — and
    // getBookingFinancialSummary (§7.4 rule 1) excludes
    // CHANNEL_COLLECTED stays from the planned total and the guest
    // due, because the channel is the payer. A DIRECT seed booking
    // therefore reports 0 due. The planted scenario below sets
    // PROPERTY_COLLECTED explicitly and proves the exact money
    // path (4,500 / 3,500 / 600). Fixing the seed default is a
    // separate track — it would move every seed booking's due.
    const p = await ask(api, manager, 'الضيف في غرفة 202 محتاج إيه قبل ما ييجي؟');
    assert.equal(p.intent, 'prep_guest');
    assert.equal(p.rich.guest.guestName, 'إيلينا روستوفا');
    assert.equal(p.rich.guest.roomNumber, '202');
    assert.equal(p.rich.guest.roomReady, true);
    assert.equal(p.rich.guest.hkStatus, 'CLEAN');
    assert.deepEqual(p.rich.guest.missingDocs, ['passport']);
    assert.equal(p.rich.guest.depositExpected, 0);
    assert.equal(p.rich.guest.depositStatus, 'NONE');
    assert.equal(p.rich.guest.totalAmount, 0);
    assert.equal(p.rich.guest.guestDue, 0);
    assert.equal(p.rich.guest.ready, false);
    assert.match(p.answer, /جواز السفر/);
    assert.doesNotMatch(p.answer, /مرتب|راتب/);
    assert.doesNotMatch(p.answer, /P77889921/);
  } finally {
    await close();
  }
});

test('live: planted — arrivals tomorrow counts, order and per-guest figures are exact', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const { tomorrow } = plantScenario();
    const r = await ask(api, manager, 'مين جاي بكره؟');
    assert.equal(r.intent, 'arrivals_tomorrow');
    assert.equal(r.rich.date, tomorrow);
    assert.equal(r.rich.totalArrivals, 3);
    assert.equal(r.rich.readyCount, 1);
    assert.equal(r.rich.needsAttentionCount, 3);
    // Needs attention first, then by room: 103, 203, 301.
    assert.deepEqual(r.rich.arrivals.map((a: any) => a.roomNumber), ['103', '203', '301']);
    const byName = new Map<string, any>(r.rich.arrivals.map((a: any) => [a.guestName, a]));

    // سلمى: room ready, docs missing, deposit PARTIAL, pending 600.
    const salma = byName.get('سلمى أحمد');
    assert.equal(salma.roomReady, true);
    assert.deepEqual(salma.missingDocs, ['front', 'back']);
    assert.equal(salma.depositExpected, 1000);
    assert.equal(salma.depositPaid, 400);
    assert.equal(salma.depositRemaining, 600);
    assert.equal(salma.depositStatus, 'PARTIAL');
    assert.equal(salma.totalAmount, 4500);
    assert.equal(salma.guestDue, 3500);
    assert.equal(salma.pendingCoveredDue, 600);
    assert.equal(salma.specialRequests, 'سرير إضافي لطفل');
    assert.equal(salma.ready, false);
    assert.equal(salma.needsAttention, true);

    // محمد علي: room DIRTY + open checkout-clean task, docs complete, no phone.
    const mohamed = byName.get('محمد علي');
    assert.equal(mohamed.roomReady, false);
    assert.equal(mohamed.hkStatus, 'DIRTY');
    assert.ok(mohamed.openHkTask, 'expected an open housekeeping task for room 103');
    assert.equal(mohamed.openHkTask.type, 'CHECKOUT_CLEAN');
    assert.equal(mohamed.openHkTask.status, 'PENDING');
    assert.deepEqual(mohamed.missingDocs, []);
    assert.equal(mohamed.hasPhone, false);
    assert.equal(mohamed.depositExpected, 0);
    assert.equal(mohamed.ready, false);

    // كريم حسن: room ready, docs complete, VIP GOLD + blacklisted.
    const karim = byName.get('كريم حسن');
    assert.equal(karim.roomReady, true);
    assert.deepEqual(karim.missingDocs, []);
    assert.equal(karim.ready, true);
    assert.equal(karim.needsAttention, true);
    assert.equal(karim.isBlacklisted, true);
    assert.equal(karim.blacklistReason, 'سلوك غير لائق سابقًا');
    assert.equal(karim.vipLevel, 'GOLD');

    assert.match(r.answer, /سلمى أحمد/);
    assert.match(r.answer, /محمد علي/);
    assert.match(r.answer, /كريم حسن/);
    // No national ID numbers and no salary words anywhere.
    assert.doesNotMatch(r.answer, /29005140102345|28511020104411/);
    assert.doesNotMatch(JSON.stringify(r.rich), /29005140102345|28511020104411/);
    assert.doesNotMatch(r.answer, /مرتب|راتب/);
  } finally {
    await close();
  }
});

test('live: planted — one guest by room (203: deposit + pending shown separately)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'غرفة 203 جاهزة لبكره؟');
    assert.equal(r.intent, 'prep_guest');
    assert.equal(r.rich.guest.guestName, 'سلمى أحمد');
    assert.equal(r.rich.guest.roomReady, true);
    assert.deepEqual(r.rich.guest.missingDocs, ['front', 'back']);
    assert.equal(r.rich.guest.depositRemaining, 600);
    assert.equal(r.rich.guest.guestDue, 3500);
    assert.equal(r.rich.guest.pendingCoveredDue, 600);
    assert.match(r.answer, /الغرفة: جاهزة/);
    assert.match(r.answer, /المستندات: ناقصه: بطاقة — الوجه، بطاقة — الظهر/);
    assert.match(r.answer, /الدفعة المقدمة: مدفوع 400.00 من 1,000.00 EGP — متبقي 600.00/);
    assert.match(r.answer, /المتبقي عليه: 3,500.00 EGP \(منها 600.00 معلّق بانتظار الاعتماد/);
    assert.match(r.answer, /طلبات خاصة: سرير إضافي لطفل/);
    assert.doesNotMatch(r.answer, /مرتب|راتب/);
  } finally {
    await close();
  }
});

test('live: planted — one guest by booking and by name (blacklist warning)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const byBk = await ask(api, manager, 'حجز BK-2026-0005 محتاج إيه قبل الوصول؟');
    assert.equal(byBk.intent, 'prep_guest');
    assert.equal(byBk.rich.guest.guestName, 'محمد علي');
    assert.equal(byBk.rich.guest.roomNumber, '103');
    assert.equal(byBk.rich.guest.roomReady, false);
    assert.match(byBk.answer, /الغرفة: متسخة — مهمة تنظيف بعد مغادرة معلقة/);

    const byName = await ask(api, manager, 'كريم حسن محتاج إيه قبل الوصول؟');
    assert.equal(byName.intent, 'prep_guest');
    assert.equal(byName.rich.guest.guestName, 'كريم حسن');
    assert.equal(byName.rich.guest.isBlacklisted, true);
    assert.match(byName.answer, /القائمة السوداء: ⚠ الضيف في القائمة السوداء — سلوك غير لائق سابقًا/);

    const unknown = await ask(api, manager, 'زيد محتاج إيه قبل الوصول؟');
    assert.equal(unknown.intent, 'prep_guest');
    assert.equal(unknown.rich.notFound, 'زيد');
    assert.match(unknown.answer, /مفيش ضيف بالاسم «زيد»/);
  } finally {
    await close();
  }
});

test('live: planted — no target asks which guest and lists tomorrow’s arrivals', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'الضيف ده محتاج إيه قبل ما ييجي؟');
    assert.equal(r.intent, 'prep_guest');
    assert.equal(r.rich.totalArrivals, 3);
    assert.match(r.answer, /أنهي ضيف؟/);
    assert.match(r.answer, /سلمى أحمد/);
    assert.match(r.answer, /الغرفة متسخة/);
    assert.match(r.answer, /دفعة مقدمة متبقية 600.00 EGP/);
    assert.match(r.answer, /في القائمة السوداء/);
  } finally {
    await close();
  }
});

test('live: unknown room, booking and no-arrival room answer honestly', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const noRoom = await ask(api, manager, 'غرفة 999 جاهزة لبكره؟');
    assert.equal(noRoom.intent, 'prep_guest');
    assert.match(noRoom.answer, /مفيش غرفة برقم 999/);
    const noBk = await ask(api, manager, 'حجز BK-2026-9999 محتاج إيه قبل الوصول؟');
    assert.equal(noBk.intent, 'prep_guest');
    assert.match(noBk.answer, /مفيش حجز بالرقم BK-2026-9999/);
    // Room 102 exists but has no arrival and no current guest.
    const empty = await ask(api, manager, 'غرفة 102 جاهزة لبكره؟');
    assert.equal(empty.intent, 'prep_guest');
    assert.match(empty.answer, /الغرفة 102 مفيش فيها وصول قادم ولا نزيل حالي/);
  } finally {
    await close();
  }
});

test('live: permissions — reception sees, accountant and housekeeping are refused with no figures', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    const reception = await loginAs(api, 'reception');
    const ok = await ask(api, reception, 'مين جاي بكره؟');
    assert.equal(ok.refused, false);
    assert.equal(ok.rich.totalArrivals, 3);
    assert.match(ok.answer, /سلمى أحمد/);

    const fdManager = await loginAs(api, 'fd_manager');
    const okFd = await ask(api, fdManager, 'غرفة 203 جاهزة لبكره؟');
    assert.equal(okFd.refused, false);
    assert.equal(okFd.rich.guest.guestName, 'سلمى أحمد');

    const accountant = await loginAs(api, 'accountant');
    const refusedAcc = await ask(api, accountant, 'مين جاي بكره؟');
    assert.equal(refusedAcc.refused, true);
    assert.doesNotMatch(refusedAcc.answer, /سلمى|محمد علي|كريم حسن/);
    assert.doesNotMatch(JSON.stringify(refusedAcc.rich || {}), /سلمى|محمد علي|كريم حسن/);

    const hk = await loginAs(api, 'housekeeping');
    const refusedHk = await ask(api, hk, 'غرفة 203 جاهزة لبكره؟');
    assert.equal(refusedHk.refused, true);
    assert.doesNotMatch(refusedHk.answer, /سلمى|203/);
    assert.doesNotMatch(JSON.stringify(refusedHk.rich || {}), /سلمى/);
  } finally {
    await close();
  }
});

test('source: panel renders the prep view with reservations nav, and the role catalog carries the prep chip', () => {
  const panelSrc = fs.readFileSync(new URL('../src/components/AssistantPanel.tsx', import.meta.url), 'utf8');
  for (const needle of [
    'PrepRichView',
    "m.rich.kind === 'prep'",
    "onNavigate('reservations')",
    'فتح صفحة الحجوزات',
    'قائمة التجهيز:',
    'الدفعة المقدمة'
  ]) {
    assert.ok(panelSrc.includes(needle), `AssistantPanel missing: ${needle}`);
  }
  // Suggested questions come from the server role catalog; the prep
  // chip is gated by reservations.view (reception + manager).
  const catalogSrc = fs.readFileSync(new URL('../server/services/assistantRoleCatalog.ts', import.meta.url), 'utf8');
  assert.ok(catalogSrc.includes('مين جاي بكره؟'), 'catalog missing prep chip');
  assert.ok(panelSrc.includes('getSuggestedQuestions'), 'panel must fetch server-scoped chips');
  const libSrc = fs.readFileSync(new URL('../src/lib/assistant.ts', import.meta.url), 'utf8');
  for (const needle of ['export interface PrepRich', 'export interface PrepArrivalRow', 'export interface PrepCheck', "kind: 'prep'"]) {
    assert.ok(libSrc.includes(needle), `assistant.ts missing: ${needle}`);
  }
  const svcSrc = fs.readFileSync(new URL('../server/services/preArrivalAssistantService.ts', import.meta.url), 'utf8');
  for (const needle of ['detectPrepIntent', 'getArrivalsTomorrowAnswer', 'getPrepGuestAnswer', 'canSeePrep', 'reservations.view']) {
    assert.ok(svcSrc.includes(needle), `service missing: ${needle}`);
  }
  // The service never reads a national ID number or a salary column
  // (code only — the header comment documents the privacy rule in
  // words, so comments are stripped before this check).
  const svcCode = svcSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
  assert.ok(!svcCode.includes('id_number'), 'service must never read id_number');
  assert.ok(!svcCode.includes('salary'), 'service must never read salaries');
  // The 0c0 WhatsApp block routes «تأكيد وصول» to the pre-arrival template.
  const asSvc = fs.readFileSync(new URL('../server/services/assistantService.ts', import.meta.url), 'utf8');
  assert.ok(asSvc.includes("تاكيد وصول"), 'assistantService must route تأكيد وصول to pre_arrival');
  assert.ok(asSvc.includes('0c19'), 'assistantService must carry the 0c19 pre-arrival block');
});
