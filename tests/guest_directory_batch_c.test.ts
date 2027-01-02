import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import {
  aggregateGuestMoney,
  countGuestDirectory,
  matchesGuestDirectoryFilters,
  paginateGuestDirectory
} from '../src/lib/guestDirectory.ts';

/**
 * Batch C (approved 2026-12-20) — Guests page:
 * 1. The silent 100-guest cap is gone: server-side pagination +
 *    filtering (Arabic-normalized search, document status, honest
 *    total + chip counts), one page per response (weak-device safe).
 * 2. Guest card = centered popup with tabs (profile/documents incl.
 *    marital status + spouse, stays history, money due/credit with
 *    pending marked معلّق), quick actions (new booking preselected,
 *    scan card, WhatsApp/print). No side drawer, no scrolling.
 * 3. Extra filters VIP / blacklist / currently resident, server-side
 *    and combinable with search.
 * National-ID masking by role (Batch A) holds in every new payload.
 * Synthetic guests/numbers only.
 */

test('pure: pagination clamps, filters combine, counts are honest, money never mixes currencies', () => {
  const rows = Array.from({ length: 130 }, (_, i) => ({
    id: i + 1,
    vip_level: i % 10 === 9 ? 'VIP' : 'STANDARD',
    is_blacklisted: i % 13 === 12 ? 1 : 0,
    is_resident: i < 5 ? 1 : 0,
    doc_status: i < 20 ? 'HAS_DOC' : i < 25 ? 'NEEDS_REVIEW' : 'NO_DOC'
  }));
  const counts = countGuestDirectory(rows as never);
  assert.deepEqual(counts, { all: 130, vip: 13, blacklist: 10, resident: 5, hasDoc: 20, noDoc: 105, needsReview: 5 });

  const page13 = paginateGuestDirectory(rows, 13, 10);
  assert.equal(page13.total, 130);
  assert.equal(page13.totalPages, 13);
  assert.equal(page13.rows.length, 10);
  assert.equal(paginateGuestDirectory(rows, 999, 10).page, 13, 'past-the-end clamps to last page');
  assert.equal(paginateGuestDirectory(rows, 1, 500).perPage, 100, 'per-request cap only, directory uncapped');
  const seen = new Set<number>();
  for (let p = 1; p <= 13; p++) for (const r of paginateGuestDirectory(rows, p, 10).rows) seen.add(r.id);
  assert.equal(seen.size, 130, 'every guest reachable exactly once by paging');

  const both = rows.filter((r) =>
    matchesGuestDirectoryFilters(r as never, { docStatus: 'ALL', vipOnly: true, blacklistOnly: true, residentOnly: false })
  );
  assert.equal(both.length, 1, 'VIP + blacklist combine (guest 130)');

  const totals = aggregateGuestMoney([
    { bookingId: 1, bookingNumber: 'BK-1', status: 'CONFIRMED', currency: 'EGP', totalAmount: 2150, approvedCollected: 500, pendingAmount: 300, pendingCoveredDue: 300, creditSpendApproved: 0, creditSpendPending: 0, officialDue: 1650, guestDue: 1350, overpayment: 0 },
    { bookingId: 2, bookingNumber: 'BK-2', status: 'CONFIRMED', currency: 'USD', totalAmount: 100, approvedCollected: 0, pendingAmount: 0, pendingCoveredDue: 0, creditSpendApproved: 0, creditSpendPending: 0, officialDue: 100, guestDue: 100, overpayment: 0 }
  ]);
  assert.equal(totals.length, 2, 'EGP and USD stay separate — never added 1:1');
  assert.equal(totals[0].currency, 'EGP');
  assert.equal(totals[0].guestDue, 1350);
  assert.equal(totals[0].officialDue, 1650, 'pending is not collected in the official due');
});

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-batch-c-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ }
      }
    }
  };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close };
}

type Api = ReturnType<typeof makeApi>;
function makeApi(baseUrl: string) {
  return async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, any> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json };
  };
}

async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}

test('API: >100 guests paginate honestly, filters combine with Arabic search, masking holds', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const db = getDb();
    const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
    const mgrRow = db.prepare("SELECT id FROM users WHERE username = 'manager'").get() as { id: number };
    const room = db.prepare('SELECT id, room_type_id FROM rooms ORDER BY id LIMIT 1').get() as { id: number; room_type_id: number };

    const before = await api('/api/guests?perPage=1', { token: mgr });
    assert.equal(before.status, 200);
    const seedTotal = Number(before.json.total);
    assert.ok(seedTotal > 0, 'seed guests counted in total');

    // 130 synthetic guests: VIP every 10th, blacklist every 13th,
    // resident {1,2,3,4,10}, approved doc 1-20, pending doc 21-25.
    const residentIdx = new Set([1, 2, 3, 4, 10]);
    const guestIds: number[] = [];
    for (let i = 1; i <= 130; i++) {
      const nameAr = i === 1 ? 'فاطمة الزهراء اختبار' : `نزيل اختبار رقم ${i}`;
      const gid = Number(db.prepare(
        `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, phone, vip_level, is_blacklisted, blacklist_reason, marital_status, spouse_full_name, created_by)
         VALUES (?, ?, ?, ?, 'NATIONAL_ID', ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        pid, `GST-C-${String(i).padStart(3, '0')}`, `Batch C Guest ${i}`, nameAr,
        `2990101${String(i).padStart(7, '0')}`, `0100000${String(i).padStart(4, '0')}`,
        i % 10 === 0 ? 'VIP' : 'STANDARD', i % 13 === 0 ? 1 : 0, i % 13 === 0 ? 'سبب اختبار' : '',
        i === 1 ? 'متزوجة' : '', i === 1 ? 'زوج اختبار' : '', mgrRow.id
      ).lastInsertRowid);
      guestIds.push(gid);
      if (i <= 25) {
        db.prepare(
          `INSERT INTO ocr_documents (property_id, guest_id, document_type, image_path, extracted_json, confidence_json, overall_confidence, status, requires_human_review, scanned_by)
           VALUES (?, ?, 'NATIONAL_ID', 'synthetic.jpg', '{}', '{}', 80, ?, false, ?)`
        ).run(pid, gid, i <= 20 ? 'APPROVED' : 'PENDING_REVIEW', mgrRow.id);
      }
      if (residentIdx.has(i)) {
        const bookingId = Number(db.prepare(
          `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, created_by)
           VALUES (?, ?, ?, 'CHECKED_IN', 'EGP', ?)`
        ).run(pid, `BK-C-RES-${i}`, gid, mgrRow.id).lastInsertRowid);
        const stayId = Number(db.prepare(
          `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, nightly_rate, total_room_amount, status)
           VALUES (?, ?, ?, ?, ?, '2026-12-20', '2026-12-22', 1000, 2000, 'CHECKED_IN')`
        ).run(pid, bookingId, `BK-C-RES-${i}-1`, room.id, room.room_type_id).lastInsertRowid);
        db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, true)').run(stayId, gid);
      }
    }

    // Honest total beyond the old 100 cap + every guest reachable.
    const all = await api('/api/guests?perPage=10&page=1', { token: mgr });
    assert.equal(all.json.total, seedTotal + 130);
    assert.ok(all.json.total > 100, 'total passes the old silent cap');
    assert.equal(all.json.guests.length, 10);
    assert.equal(all.json.totalPages, Math.ceil((seedTotal + 130) / 10));

    const seen = new Set<number>();
    for (let p = 1; p <= 13; p++) {
      const res = await api(`/api/guests?q=${encodeURIComponent('اختبار')}&perPage=10&page=${p}`, { token: mgr });
      assert.equal(res.status, 200);
      assert.equal(res.json.total, 130, `page ${p} honest filtered total`);
      assert.equal(res.json.guests.length, 10);
      for (const g of res.json.guests) {
        assert.ok(!seen.has(g.id), `guest ${g.id} appears once`);
        seen.add(g.id);
      }
    }
    assert.equal(seen.size, 130);
    for (const gid of guestIds) assert.ok(seen.has(gid), `guest ${gid} reachable by paging`);

    const clamped = await api(`/api/guests?q=${encodeURIComponent('اختبار')}&perPage=10&page=999`, { token: mgr });
    assert.equal(clamped.json.page, 13, 'past-the-end page clamps to the last page');
    assert.equal(clamped.json.guests.length, 10);

    // Wizard compatibility: limit alias still honoured.
    const limited = await api('/api/guests?limit=40', { token: mgr });
    assert.equal(limited.json.guests.length, 40);
    assert.equal(limited.json.perPage, 40);

    // Chip counts over the search-matched set.
    const counted = await api(`/api/guests?q=${encodeURIComponent('اختبار')}&perPage=1`, { token: mgr });
    assert.deepEqual(counted.json.counts, { all: 130, vip: 13, blacklist: 10, resident: 5, hasDoc: 20, noDoc: 105, needsReview: 5 });

    // Combinable filters.
    const combo = await api(`/api/guests?q=${encodeURIComponent('اختبار')}&vip=1&blacklist=1`, { token: mgr });
    assert.equal(combo.json.total, 1, 'VIP + blacklist + search combine');
    assert.equal(combo.json.guests[0].guest_code, 'GST-C-130');
    const residentVip = await api(`/api/guests?q=${encodeURIComponent('اختبار')}&resident=1&vip=1`, { token: mgr });
    assert.equal(residentVip.json.total, 1);
    assert.equal(residentVip.json.guests[0].guest_code, 'GST-C-010');
    assert.equal(Number(residentVip.json.guests[0].is_resident), 1);
    assert.ok(residentVip.json.guests[0].current_room_number, 'resident row carries his room');
    const needsReview = await api(`/api/guests?q=${encodeURIComponent('اختبار')}&docStatus=NEEDS_REVIEW&perPage=50`, { token: mgr });
    assert.equal(needsReview.json.total, 5);
    for (const g of needsReview.json.guests) assert.equal(g.doc_status, 'NEEDS_REVIEW');
    const badDoc = await api('/api/guests?docStatus=NOPE', { token: mgr });
    assert.equal(badDoc.status, 400);

    // Arabic normalization still finds her (ة typed as ه).
    const arabic = await api(`/api/guests?q=${encodeURIComponent('فاطمه الزهراء')}`, { token: mgr });
    assert.equal(arabic.json.total, 1);
    assert.equal(arabic.json.guests[0].id, guestIds[0]);
    assert.equal(arabic.json.guests[0].marital_status, 'متزوجة');
    assert.equal(arabic.json.guests[0].spouse_full_name, 'زوج اختبار');

    // Masking (Batch A) in the new paginated payload. QA0102: this
    // used to log in as buffet, but migration 069 (role-team
    // scoping, after Batch C) deliberately revoked guests.view from
    // BUFFET_STAFF — buffet now gets 403, which is stronger than
    // masking. The masked-but-visible case is a role with
    // guests.view and without guests.manage: ACCOUNTING_MANAGER
    // (acc_manager) sees last-4 only.
    const buffet = await loginAs(api, 'buffet');
    const buffetDenied = await api(`/api/guests?q=${encodeURIComponent('فاطمه')}`, { token: buffet });
    assert.equal(buffetDenied.status, 403, 'buffet lost guests.view in migration 069');
    assert.ok(!JSON.stringify(buffetDenied.json).includes('29901010000001'), 'full ID never leaves for buffet');
    const accManager = await loginAs(api, 'acc_manager');
    const masked = await api(`/api/guests?q=${encodeURIComponent('فاطمه')}`, { token: accManager });
    assert.equal(masked.status, 200);
    assert.ok(!JSON.stringify(masked.json).includes('29901010000001'), 'full ID never leaves without guests.manage');
    assert.ok(String(masked.json.guests[0].id_number).endsWith('0001'));
    const maskedDetail = await api(`/api/guests/${guestIds[0]}`, { token: accManager });
    assert.ok(!JSON.stringify(maskedDetail.json).includes('29901010000001'), 'detail + money payload masked too');
    assert.equal(maskedDetail.json.guest.marital_status, 'متزوجة');
  } finally {
    await close();
  }
});

test('API: money tab breakdown — due, pending معلّق, credit, currencies separate, stays paginated', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const db = getDb();
    const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
    const mgrRow = db.prepare("SELECT id FROM users WHERE username = 'manager'").get() as { id: number };
    const room = db.prepare('SELECT id, room_type_id FROM rooms ORDER BY id LIMIT 1').get() as { id: number; room_type_id: number };
    const cashBox = db.prepare('SELECT id FROM cash_boxes ORDER BY id LIMIT 1').get() as { id: number };

    const gid = Number(db.prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, phone, created_by)
       VALUES (?, 'GST-C-MONEY', 'Batch C Money Guest', 'نزيل فلوس اختبار', 'NATIONAL_ID', '29902020001111', '01000001111', ?)`
    ).run(pid, mgrRow.id).lastInsertRowid);

    const plantBooking = (num: string, status: string, currency: string, roomTotal: number, stayStatus: string) => {
      const bookingId = Number(db.prepare(
        `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, created_by)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(pid, num, gid, status, currency, mgrRow.id).lastInsertRowid);
      const stayId = Number(db.prepare(
        `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, nightly_rate, total_room_amount, status, collection_mode)
         VALUES (?, ?, ?, ?, ?, '2026-12-21', '2026-12-23', ?, ?, ?, 'PROPERTY_COLLECTED')`
      ).run(pid, bookingId, `${num}-1`, room.id, room.room_type_id, roomTotal / 2, roomTotal, stayStatus).lastInsertRowid);
      db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, true)').run(stayId, gid);
      return { bookingId, stayId };
    };

    // EGP booking: planned room 2000 + posted buffet 150 = 2150 total,
    // approved 500, pending 300 → official due 1650, guest due 1350.
    const egp = plantBooking('BK-C-MONEY-EGP', 'CONFIRMED', 'EGP', 2000, 'CONFIRMED');
    db.prepare(
      `INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, description, quantity, unit_price, total_amount, status, charge_date)
       VALUES (?, ?, ?, ?, 'BUFFET', 'بوفيه اختبار', 1, 150, 150, 'POSTED', '2026-12-21')`
    ).run(pid, egp.bookingId, egp.stayId, gid);
    const pay = (num: string, amount: number, status: string) => db.prepare(
      `INSERT INTO payments (property_id, payment_number, direction, booking_id, guest_id, cash_box_id, amount, original_amount, amount_booking_currency, currency, payment_method, status, gateway_status, recorded_by)
       VALUES (?, ?, 'INBOUND', ?, ?, ?, ?, ?, ?, 'EGP', 'CASH', ?, 'NOT_APPLICABLE', ?)`
    ).run(pid, num, egp.bookingId, gid, cashBox.id, amount, amount, amount, status, mgrRow.id);
    pay('PAY-C-APPROVED', 500, 'APPROVED');
    pay('PAY-C-PENDING', 300, 'PENDING_APPROVAL');

    // USD booking stays its own currency total; cancelled is excluded.
    plantBooking('BK-C-MONEY-USD', 'CONFIRMED', 'USD', 100, 'CONFIRMED');
    plantBooking('BK-C-MONEY-CXL', 'CANCELLED', 'EGP', 999, 'CANCELLED');

    // Credit: approved top-up 700, approved spend 100, pending top-up 200.
    const credit = (type: string, status: string, amount: number) => db.prepare(
      `INSERT INTO guest_credit_transactions (property_id, guest_id, type, status, amount, currency, created_by)
       VALUES (?, ?, ?, ?, ?, 'EGP', ?)`
    ).run(pid, gid, type, status, amount, mgrRow.id);
    credit('TOP_UP', 'APPROVED', 700);
    credit('SPEND', 'APPROVED', 100);
    credit('TOP_UP', 'PENDING_APPROVAL', 200);

    const detail = await api(`/api/guests/${gid}`, { token: mgr });
    assert.equal(detail.status, 200, JSON.stringify(detail.json).slice(0, 300));
    const money = detail.json.money;
    assert.equal(money.bookings.length, 2, 'cancelled booking excluded from money');
    const egpLine = money.bookings.find((b: any) => b.bookingNumber === 'BK-C-MONEY-EGP');
    assert.equal(egpLine.totalAmount, 2150);
    assert.equal(egpLine.approvedCollected, 500);
    assert.equal(egpLine.pendingAmount, 300, 'pending shown separately — معلّق, not collected');
    assert.equal(egpLine.officialDue, 1650);
    assert.equal(egpLine.guestDue, 1350);
    assert.equal(money.byCurrency.length, 2, 'currencies never summed together');
    const egpTotal = money.byCurrency.find((t: any) => t.currency === 'EGP');
    const usdTotal = money.byCurrency.find((t: any) => t.currency === 'USD');
    assert.equal(egpTotal.guestDue, 1350);
    assert.equal(usdTotal.guestDue, 100);
    assert.equal(money.credit.balance, 600);
    assert.equal(money.credit.available, 600);
    assert.equal(money.credit.pendingTopUp, 200, 'pending top-up visible, never spendable');

    // Stays history server pagination: 3 stays here, page size 2.
    const staysPage2 = await api(`/api/guests/${gid}?staysPage=2&staysPerPage=2`, { token: mgr });
    assert.equal(staysPage2.json.staysTotal, 3);
    assert.equal(staysPage2.json.staysTotalPages, 2);
    assert.equal(staysPage2.json.staysPage, 2);
    assert.equal(staysPage2.json.stays.length, 1);
  } finally {
    await close();
  }
});

test('source: guest card is a centered tabbed popup with quick actions, filters are server chips', () => {
  const src = fs.readFileSync(new URL('../src/pages/GuestsPage.tsx', import.meta.url), 'utf8');
  for (const needle of [
    'الملف والوثائق',
    'الإقامات (',
    'الفلوس',
    'معلّق',
    'حجز جديد',
    'new-booking:guest:',
    'واتساب',
    'مسح بطاقة',
    'طباعة الوثيقة',
    'مقيم حاليًا',
    'قائمة سوداء',
    'docStatus',
    'resident',
    'MergeGuestPicker'
  ]) {
    assert.ok(src.includes(needle), `GuestsPage must contain ${needle}`);
  }
  assert.ok(!src.includes('lg:col-span-5'), 'no side panel — the guest card is a centered popup');
  const wizard = fs.readFileSync(new URL('../src/components/reservations/BookingWizardModal.tsx', import.meta.url), 'utf8');
  assert.ok(wizard.includes('initialGuestId'), 'wizard preselects the guest from his card');
});
