import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { detectIntent } from '../server/services/assistantService.ts';

/**
 * AI guest documents acceptance tests (wave-3 item 6).
 *
 * READ-ONLY. The assistant never asks for a document and never
 * changes a document's state: it reads the same live sources as
 * the Guests page / OCR page (`ocr_documents` + active stays) and
 * answers which current guests are missing documents, what one
 * guest/room is missing, and which scans are waiting for review.
 *
 * Seed (all test data, property timezone Africa/Cairo):
 * - GST-1001 «خالد منصور السيد» (NATIONAL_ID) — room 101,
 *   CHECKED_IN, BK-2026-0001.
 * - GST-1002 «إيلينا روستوفا» (PASSPORT) — room 202, CONFIRMED
 *   arriving today, BK-2026-0002.
 * - GST-1003 «طارق عبد الرحمن» (NATIONAL_ID) — room 201,
 *   CHECKED_IN, BK-2026-0003.
 * - All three start NO_DOC: the seed plants no ocr_documents rows
 *   and a hand-typed id_number is not a document on file.
 *
 * Planted scenario (same boot, before asking):
 * - خالد: APPROVED ID front + PENDING ID back + spouse name on
 *   file + APPROVED marriage certificate → missing [back],
 *   pending [back], NEEDS_REVIEW.
 * - إيلينا: APPROVED passport → missing [], complete, HAS_DOC.
 * - طارق: nothing + spouse name on file, no certificate →
 *   missing [front, back, marriage].
 * - One unlinked PENDING front scan (guest_id NULL).
 * - Missing list: 2 of 3 active guests (طارق first — 3 missing —
 *   then خالد — 1 missing); pending queue total 2 (1 linked,
 *   1 unlinked), oldest first.
 * - Gate: `guests.view` — manager, front-desk manager,
 *   receptionist and accounting manager hold it. ACCOUNTANT and
 *   housekeeping do NOT (verified from the seed roles) — they get
 *   the standard refusal with no figures and no guest names.
 * - No national ID numbers and no salary words ever appear.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-docs-${Date.now()}-${bootN}.db`);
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

/** Noon UTC today — property date is today in Cairo, safe against
 * the 00:00–02:00 EET seed/service date-boundary flake. */
function todayNoonUtc(): string {
  return `${cairoToday()} 12:00:00`;
}

/** Plant the scenario above straight into ocr_documents. */
function plantScenario(): void {
  const db = getDb();
  const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
  const scanner = Number((db.prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number }).id);
  const insertDoc = (guestId: number | null, documentType: string, template: string, status: string) =>
    Number(
      db.prepare(
        `INSERT INTO ocr_documents (property_id, guest_id, booking_id, document_type, image_path,
           raw_text, extracted_json, confidence_json, overall_confidence, corrected_json,
           status, requires_human_review, scanned_by, created_at)
         VALUES (?, ?, NULL, ?, '/tmp/item6-test.jpg', '', ?, '{}', 80, '{}', ?, 1, ?, ?)`
      ).run(pid, guestId, documentType, JSON.stringify({ template }), status, scanner, todayNoonUtc()).lastInsertRowid
    );
  // خالد (id 1): approved front, pending back, spouse + approved cert.
  insertDoc(1, 'NATIONAL_ID', 'EGY_ID_FRONT', 'APPROVED');
  insertDoc(1, 'NATIONAL_ID', 'EGY_ID_BACK', 'PENDING_REVIEW');
  db.prepare("UPDATE guests SET spouse_full_name = 'زوجة اختبار' WHERE id = 1").run();
  insertDoc(1, 'OTHER', 'MARRIAGE_CERT', 'APPROVED');
  // إيلينا (id 2): approved passport — complete.
  insertDoc(2, 'PASSPORT', 'PASSPORT_MRZ', 'APPROVED');
  // طارق (id 3): spouse on file, no certificate, no scans at all.
  db.prepare("UPDATE guests SET spouse_full_name = 'زوجة اختبار ثان' WHERE id = 3").run();
  // Unlinked pending draft (no guest yet).
  insertDoc(null, 'NATIONAL_ID', 'EGY_ID_FRONT', 'PENDING_REVIEW');
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const DETECTION_CASES: Array<{ q: string; intent: string; room?: string; bk?: string }> = [
  // Missing list.
  { q: 'مين من الضيوف ناقصه مستندات؟', intent: 'docs_missing' },
  { q: 'إيه الضيوف الناقصين مستندات؟', intent: 'docs_missing' },
  { q: 'مين ناقصه بطاقة؟', intent: 'docs_missing' },
  { q: 'إيه المستندات الناقصة؟', intent: 'docs_missing' },
  { q: 'إيه المستندات المفقودة؟', intent: 'docs_missing' },
  { q: 'الضيف ناقصه إيه؟', intent: 'docs_missing' },
  { q: 'دوّر على الضيوف الناقصين مستندات', intent: 'docs_missing' },
  // One guest.
  { q: 'الضيف في غرفة 101 ناقصه إيه؟', intent: 'docs_guest', room: '101' },
  { q: 'الضيف في غرفة 101 ناقصه إيه', intent: 'docs_guest', room: '101' },
  { q: 'غرفة 201 مستنداتها إيه؟', intent: 'docs_guest', room: '201' },
  { q: 'خالد ناقصه إيه من الورق؟', intent: 'docs_guest' },
  { q: 'دوّر على خالد ناقصه مستندات', intent: 'docs_guest' },
  { q: 'الضيف في غرفة 101 عنده مستند معلق؟', intent: 'docs_guest', room: '101' },
  { q: 'إيه حالة مستندات غرفة 101؟', intent: 'docs_guest', room: '101' },
  { q: 'مستندات غرفة 101 جاهزة؟', intent: 'docs_guest', room: '101' },
  { q: 'ليه الضيف ده عليه مستندات ناقصة؟', intent: 'docs_missing' },
  // Pending queue.
  { q: 'فيه مستندات معلّقة للمراجعة؟', intent: 'docs_pending' },
  { q: 'إيه المسودات المعلقة؟', intent: 'docs_pending' },
  { q: 'كم مستند بانتظار المراجعة؟', intent: 'docs_pending' },
  { q: 'فيه مستندات معلقة للمراجعة', intent: 'docs_pending' }
];

for (const c of DETECTION_CASES) {
  test(`detect: ${c.q} -> ${c.intent}`, () => {
    const d = detectIntent(c.q);
    assert.equal(d.intent, c.intent, `expected ${c.intent}, got ${d.intent} for «${c.q}»`);
    if (c.room) assert.equal(d.docRoomNumber, c.room);
    if (c.bk) assert.equal(d.docBookingNumber, c.bk);
  });
}

test('detect: BK number routes to docs_guest', () => {
  const d = detectIntent('حجز BK-2026-0003 ناقصه مستندات إيه؟');
  assert.equal(d.intent, 'docs_guest');
  assert.equal(d.docBookingNumber, 'BK-2026-0003');
});

const NEGATIVE_CASES: Array<{ q: string; intent: string }> = [
  // Same words, different owners — the guards must hold.
  { q: 'دوّر على أحمد', intent: 'search_guest' },
  { q: 'مين غيّر سعر غرفة 101؟', intent: 'audit_price_change' },
  { q: 'اشرح فاتورة ضيف غرفة 101', intent: 'folio_explain' },
  { q: 'مبيعات البوفيه النهاردة كام؟', intent: 'fb_sales_today' },
  { q: 'إيه الموافقات المعلقة؟', intent: 'appr_list' },
  { q: 'إيه التوزيعات المعلقة؟', intent: 'share_status' },
  { q: 'إيه اللي ناقص في البوفيه؟', intent: 'fb_low_stock' },
  { q: 'مين عليه فلوس؟', intent: 'collections' },
  { q: 'توزيع المهام النهاردة؟', intent: 'hk_assignment' },
  { q: 'حجز خالد عليه كام؟', intent: 'booking_balance' },
  // Pre-existing 0d2 behaviour (not this track's): a room + guest
  // mention routes to the CRM card even with a money word — the
  // folio block (0c9) owns the «اشرح فاتورة» phrasing instead.
  { q: 'الضيف في غرفة 101 عليه كام؟', intent: 'guest_crm' },
  { q: 'ضيف غرفة 101', intent: 'guest_crm' },
  { q: 'غرفة 101 جاهزة؟', intent: 'hk_room_status' },
  { q: 'إيه المفقودات اللي لسه عندنا؟', intent: 'ops_lost_found' },
  { q: 'شركة النيل عليها كام؟', intent: 'corp_balance' },
  { q: 'نصيب الشريك الأول كام؟', intent: 'share_partner' }
];

for (const c of NEGATIVE_CASES) {
  test(`detect negative: ${c.q} -> ${c.intent}`, () => {
    const d = detectIntent(c.q);
    assert.equal(d.intent, c.intent, `expected ${c.intent}, got ${d.intent} for «${c.q}»`);
  });
}

test('detect: paying by card is not a documents question', () => {
  const d = detectIntent('الضيف دفع بالبطاقة');
  assert.notEqual(d.intent, 'docs_missing');
  assert.notEqual(d.intent, 'docs_guest');
  assert.notEqual(d.intent, 'docs_pending');
});

/* ------------------------------------------------------------------ */
/* live                                                                */
/* ------------------------------------------------------------------ */

test('live: seed only — all three current guests miss their documents, no pending queue', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const missing = await ask(api, manager, 'مين من الضيوف ناقصه مستندات؟');
    assert.equal(missing.intent, 'docs_missing');
    assert.equal(missing.rich.section, 'missing');
    assert.equal(missing.rich.totalActiveGuests, 3);
    assert.equal(missing.rich.totalMissing, 3);
    assert.equal(missing.rich.totalComplete, 0);
    const byName = new Map<string, any>(missing.rich.guests.map((g: any) => [g.nameAr, g]));
    assert.deepEqual(byName.get('خالد منصور السيد').missing, ['front', 'back']);
    assert.deepEqual(byName.get('إيلينا روستوفا').missing, ['passport']);
    assert.deepEqual(byName.get('طارق عبد الرحمن').missing, ['front', 'back']);
    const pending = await ask(api, manager, 'فيه مستندات معلّقة للمراجعة؟');
    assert.equal(pending.intent, 'docs_pending');
    assert.equal(pending.rich.pendingTotal, 0);
    assert.match(pending.answer, /مفيش مستندات معلّقة/);
  } finally {
    await close();
  }
});

test('live: planted — missing list counts, order and slots are exact', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'مين من الضيوف ناقصه مستندات؟');
    assert.equal(r.intent, 'docs_missing');
    assert.equal(r.rich.totalActiveGuests, 3);
    assert.equal(r.rich.totalMissing, 2);
    assert.equal(r.rich.totalComplete, 1);
    assert.equal(r.rich.totalNeedsReview, 1);
    // Most missing first: طارق (3) before خالد (1).
    assert.equal(r.rich.guests.length, 2);
    assert.equal(r.rich.guests[0].nameAr, 'طارق عبد الرحمن');
    assert.deepEqual(r.rich.guests[0].missing, ['front', 'back', 'marriage']);
    assert.equal(r.rich.guests[0].stayStatus, 'مقيم');
    assert.deepEqual(r.rich.guests[0].roomNumbers, ['201']);
    assert.equal(r.rich.guests[1].nameAr, 'خالد منصور السيد');
    assert.deepEqual(r.rich.guests[1].missing, ['back']);
    assert.deepEqual(r.rich.guests[1].pending, ['back']);
    assert.equal(r.rich.guests[1].docStatus, 'NEEDS_REVIEW');
    // A pending scan is shown, never counted as on file.
    assert.match(r.answer, /طارق عبد الرحمن/);
    assert.match(r.answer, /خالد منصور السيد/);
    assert.match(r.answer, /بطاقة — الظهر/);
    assert.match(r.answer, /قسيمة زواج/);
    assert.doesNotMatch(r.answer, /إيلينا روستوفا/);
    // No national ID numbers anywhere in the answer or the rich card.
    assert.doesNotMatch(r.answer, /29005140102345/);
    assert.doesNotMatch(JSON.stringify(r.rich), /29005140102345|28511020104411/);
    assert.doesNotMatch(r.answer, /مرتب|راتب/);
  } finally {
    await close();
  }
});

test('live: planted — one guest by room (101 pending back, 202 complete, 201 all missing)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r101 = await ask(api, manager, 'الضيف في غرفة 101 ناقصه إيه؟');
    assert.equal(r101.intent, 'docs_guest');
    assert.equal(r101.rich.guest.nameAr, 'خالد منصور السيد');
    assert.deepEqual(r101.rich.guest.missing, ['back']);
    assert.deepEqual(r101.rich.guest.pending, ['back']);
    assert.equal(r101.rich.guest.docStatus, 'NEEDS_REVIEW');
    assert.match(r101.answer, /ناقصه: بطاقة — الظهر/);
    assert.match(r101.answer, /بانتظار المراجعة/);

    const r202 = await ask(api, manager, 'غرفة 202 مستنداتها إيه؟');
    assert.equal(r202.intent, 'docs_guest');
    assert.equal(r202.rich.guest.nameAr, 'إيلينا روستوفا');
    assert.deepEqual(r202.rich.guest.missing, []);
    assert.equal(r202.rich.guest.docStatus, 'HAS_DOC');
    assert.match(r202.answer, /مستنداته كاملة/);

    const r201 = await ask(api, manager, 'الضيف في غرفة 201 ناقصه إيه؟');
    assert.equal(r201.intent, 'docs_guest');
    assert.equal(r201.rich.guest.nameAr, 'طارق عبد الرحمن');
    assert.deepEqual(r201.rich.guest.missing, ['front', 'back', 'marriage']);
    assert.equal(r201.rich.guest.spouseOnFile, true);
  } finally {
    await close();
  }
});

test('live: planted — one guest by booking number and by name', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const byBk = await ask(api, manager, 'حجز BK-2026-0003 ناقصه مستندات إيه؟');
    assert.equal(byBk.intent, 'docs_guest');
    assert.equal(byBk.rich.guest.nameAr, 'طارق عبد الرحمن');
    assert.deepEqual(byBk.rich.guest.missing, ['front', 'back', 'marriage']);

    const byName = await ask(api, manager, 'خالد ناقصه إيه من الورق؟');
    assert.equal(byName.intent, 'docs_guest');
    assert.equal(byName.rich.guest.nameAr, 'خالد منصور السيد');
    assert.deepEqual(byName.rich.guest.missing, ['back']);

    const unknown = await ask(api, manager, 'محمد ناقصه إيه من الورق؟');
    assert.equal(unknown.intent, 'docs_guest');
    assert.equal(unknown.rich.notFound, 'محمد');
    assert.match(unknown.answer, /مفيش ضيف بالاسم «محمد»/);
  } finally {
    await close();
  }
});

test('live: planted — pending queue counts, order and unlinked draft', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'فيه مستندات معلّقة للمراجعة؟');
    assert.equal(r.intent, 'docs_pending');
    assert.equal(r.rich.pendingTotal, 2);
    assert.equal(r.rich.pendingLinked, 1);
    assert.equal(r.rich.pendingUnlinked, 1);
    assert.equal(r.rich.pending.length, 2);
    // Oldest first: خالد's back scan was planted before the unlinked one.
    assert.equal(r.rich.pending[0].guestName, 'خالد منصور السيد');
    assert.equal(r.rich.pending[0].docTypeLabel, 'بطاقة قومية — الظهر');
    assert.equal(r.rich.pending[1].guestId, null);
    assert.equal(r.rich.pending[1].guestName, null);
    assert.match(r.answer, /مستندات معلّقة للمراجعة: 2/);
    assert.match(r.answer, /غير مربوطة بضيف/);
    assert.doesNotMatch(r.answer, /29005140102345/);
  } finally {
    await close();
  }
});

test('live: room with no current guest and unknown room answer honestly', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const empty = await ask(api, manager, 'الضيف في غرفة 102 ناقصه إيه؟');
    assert.equal(empty.intent, 'docs_guest');
    assert.equal(empty.rich.guest, null);
    assert.match(empty.answer, /الغرفة 102 مفيش فيها نزيل حالي/);
    const noRoom = await ask(api, manager, 'الضيف في غرفة 999 ناقصه إيه؟');
    assert.equal(noRoom.intent, 'docs_guest');
    assert.match(noRoom.answer, /مفيش غرفة برقم 999/);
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
    const ok = await ask(api, reception, 'مين من الضيوف ناقصه مستندات؟');
    assert.equal(ok.refused, false);
    assert.equal(ok.rich.totalMissing, 2);
    assert.match(ok.answer, /طارق عبد الرحمن/);

    const fdManager = await loginAs(api, 'fd_manager');
    const okFd = await ask(api, fdManager, 'فيه مستندات معلّقة للمراجعة؟');
    assert.equal(okFd.refused, false);
    assert.equal(okFd.rich.pendingTotal, 2);

    const accountant = await loginAs(api, 'accountant');
    const refusedAcc = await ask(api, accountant, 'مين من الضيوف ناقصه مستندات؟');
    assert.equal(refusedAcc.refused, true);
    assert.doesNotMatch(refusedAcc.answer, /طارق|خالد|إيلينا/);
    assert.doesNotMatch(JSON.stringify(refusedAcc.rich || {}), /طارق|خالد|إيلينا/);

    const hk = await loginAs(api, 'housekeeping');
    const refusedHk = await ask(api, hk, 'الضيف في غرفة 101 ناقصه إيه؟');
    assert.equal(refusedHk.refused, true);
    assert.doesNotMatch(refusedHk.answer, /خالد|بطاقة/);
    assert.doesNotMatch(JSON.stringify(refusedHk.rich || {}), /خالد|بطاقة/);
  } finally {
    await close();
  }
});

test('source: panel renders the doc view with guests + OCR nav, and the role catalog carries the docs chip', () => {
  const panelSrc = fs.readFileSync(new URL('../src/components/AssistantPanel.tsx', import.meta.url), 'utf8');
  for (const needle of [
    'DocRichView',
    "m.rich.kind === 'doc'",
    "onNavigate('guests')",
    "onNavigate('ocr')",
    'فتح صفحة الضيوف',
    'فتح صفحة المسح (OCR) للمراجعة',
    'بطاقة — الظهر',
    'قسيمة زواج'
  ]) {
    assert.ok(panelSrc.includes(needle), `AssistantPanel missing: ${needle}`);
  }
  // Suggested questions now come from the server role catalog — the
  // docs chip is gated by guests.view (reception + manager both hold it).
  const catalogSrc = fs.readFileSync(new URL('../server/services/assistantRoleCatalog.ts', import.meta.url), 'utf8');
  assert.ok(catalogSrc.includes('مين من الضيوف ناقصه مستندات؟'), 'catalog missing docs chip');
  assert.ok(panelSrc.includes('getSuggestedQuestions'), 'panel must fetch server-scoped chips');
  const libSrc = fs.readFileSync(new URL('../src/lib/assistant.ts', import.meta.url), 'utf8');
  for (const needle of ['export interface DocRich', 'export interface DocGuestRow', 'export interface DocPendingRow', "kind: 'doc'"]) {
    assert.ok(libSrc.includes(needle), `assistant.ts missing: ${needle}`);
  }
  const svcSrc = fs.readFileSync(new URL('../server/services/guestDocumentsAssistantService.ts', import.meta.url), 'utf8');
  for (const needle of ['detectDocIntent', 'getDocsMissingAnswer', 'getDocsGuestAnswer', 'getDocsPendingAnswer', 'canSeeDocs', 'guests.view']) {
    assert.ok(svcSrc.includes(needle), `service missing: ${needle}`);
  }
  // The service never reads a national ID number or a salary column
  // (code only — the header comment documents the privacy rule in
  // words, so comments are stripped before this check).
  const svcCode = svcSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
  assert.ok(!svcCode.includes('id_number'), 'service must never read id_number');
  assert.ok(!svcCode.includes('salary'), 'service must never read salaries');
});
