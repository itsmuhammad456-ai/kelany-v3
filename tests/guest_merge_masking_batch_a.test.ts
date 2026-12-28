import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { maskNationalId, canViewFullNationalId } from '../server/services/guestMergeService.ts';

/**
 * Batch A (approved 2026-12-20):
 * 1. Guest merge safety — credit balance and every money-linked record
 *    move to the survivor, preview shows exactly what moves,
 *    explicit confirmation is required, a blacklist on either profile
 *    survives, audit + merge log are written.
 * 2. National-ID masking by role, server-side — full ID only for
 *    guests.manage (manager/reception); buffet/laundry/tours
 *    (guests.view only) get last-4 in list, detail, search and
 *    booking payloads.
 * Synthetic guests/numbers only.
 */

test('pure: maskNationalId keeps last 4, empties stay empty, short values fully masked', () => {
  assert.equal(maskNationalId('28805150109999'), '••••••••••9999');
  assert.equal(maskNationalId(''), '');
  assert.equal(maskNationalId(null), '');
  assert.equal(maskNationalId('123'), '••••');
  assert.equal(canViewFullNationalId(['guests.view', 'guests.manage']), false);
  assert.equal(canViewFullNationalId(['guests.view', 'ocr.view_pii']), true);
  assert.equal(canViewFullNationalId(['guests.view']), false);
  assert.equal(canViewFullNationalId([]), false);
});

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-batch-a-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) { try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ } }
    }
  };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close };
}

function makeApi(baseUrl: string) {
  return async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(options.body); }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, any> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

test('route: merge transfers credit + all linked records, blacklist survives, preview is accurate, confirmation required', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'fd_manager');
    const db = getDb();
    const mgrRow = await db.prepare("SELECT id, property_id FROM users WHERE username = 'fd_manager'").get() as { id: number; property_id: number };
    const pid = mgrRow.property_id;
    const room = await db.prepare("SELECT id, room_type_id FROM rooms WHERE room_number = '101'").get() as { id: number; room_type_id: number };
    const cashBox = await db.prepare('SELECT id FROM cash_boxes WHERE property_id = ? LIMIT 1').get(pid) as { id: number };

    const mkGuest = async (code: string, nameAr: string, idNumber: string, extra = ''): Promise<number> => {
      const r = await db.prepare(
        `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, phone, created_by ${extra ? ', is_blacklisted, blacklist_reason' : ''})
         VALUES (?, ?, ?, ?, 'NATIONAL_ID', ?, '', ? ${extra ? ', true, ?' : ''})`
      ).run(pid, code, nameAr, nameAr, idNumber, mgrRow.id, ...(extra ? [extra] : []));
      return Number(r.lastInsertRowid);
    };
    const srcId = await mkGuest('GST-MRG-SRC', 'نزيل مكرر اختبار', '28805150101111', 'سبب حظر اختباري');
    const tgtId = await mkGuest('GST-MRG-TGT', 'نزيل أساسي اختبار', '28805150102222');
    await db.prepare("UPDATE guests SET phone = '01000000009' WHERE id = ?").run(srcId);

    // Money + records on the SOURCE: credit 700 approved + 200 pending
    // top-up, target credit 300. Booking+stay (both linked to the same
    // stay as companions — dedupe), payment, folio, invoice, note,
    // OCR doc, pos/laundry/tour orders, approval, journal party line.
    const credit = (guestId: number, type: string, status: string, amount: number) =>
      db.prepare(
        `INSERT INTO guest_credit_transactions (property_id, guest_id, type, status, amount, currency, created_by)
         VALUES (?, ?, ?, ?, ?, 'EGP', ?)`
      ).run(pid, guestId, type, status, amount, mgrRow.id);
    await credit(srcId, 'TOP_UP', 'APPROVED', 700);
    await credit(srcId, 'TOP_UP', 'PENDING_APPROVAL', 200);
    await credit(tgtId, 'TOP_UP', 'APPROVED', 300);

    const bookingId = Number((await db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, created_by)
       VALUES (?, 'BK-MRG-1', ?, 'CHECKED_IN', 'EGP', ?)`
    ).run(pid, srcId, mgrRow.id)).lastInsertRowid);
    const stayId = Number((await db.prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, nightly_rate, total_room_amount, status)
       VALUES (?, ?, 'BK-MRG-1-1', ?, ?, '2026-12-20', '2026-12-22', 1000, 2000, 'CHECKED_IN')`
    ).run(pid, bookingId, room.id, room.room_type_id)).lastInsertRowid);
    await db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, true)').run(stayId, srcId);
    await db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, false)').run(stayId, tgtId);
    await db.prepare(
      `INSERT INTO payments (property_id, payment_number, direction, booking_id, guest_id, cash_box_id, amount, currency, payment_method, status, recorded_by)
       VALUES (?, 'PAY-MRG-1', 'INBOUND', ?, ?, ?, 500, 'EGP', 'CASH', 'APPROVED', ?)`
    ).run(pid, bookingId, srcId, cashBox.id, mgrRow.id);
    await db.prepare(
      `INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, description, quantity, unit_price, total_amount, status, charge_date)
       VALUES (?, ?, ?, ?, 'BUFFET', 'بوفيه اختبار', 1, 150, 150, 'POSTED', '2026-12-20')`
    ).run(pid, bookingId, stayId, srcId);
    await db.prepare(
      `INSERT INTO invoices (property_id, invoice_number, booking_id, guest_id, total_amount, paid_amount, status, issue_date)
       VALUES (?, 'INV-MRG-1', ?, ?, 1000, 400, 'PARTIALLY_PAID', '2026-12-20')`
    ).run(pid, bookingId, srcId);
    await db.prepare(
      `INSERT INTO guest_notes (property_id, guest_id, note_type, title, details, created_by)
       VALUES (?, ?, 'COMPLAINT', 'شكوى اختبار', 'تفاصيل', ?)`
    ).run(pid, srcId, mgrRow.id);
    await db.prepare(
      `INSERT INTO ocr_documents (property_id, guest_id, document_type, image_path, extracted_json, confidence_json, overall_confidence, status, requires_human_review, scanned_by)
       VALUES (?, ?, 'NATIONAL_ID', 'synthetic.jpg', '{}', '{}', 80, 'APPROVED', false, ?)`
    ).run(pid, srcId, mgrRow.id);
    await db.prepare(
      `INSERT INTO pos_orders (property_id, order_number, guest_id, booking_id, total_amount, payment_status, created_by)
       VALUES (?, 'POS-MRG-1', ?, ?, 150, 'CHARGED_TO_ROOM', ?)`
    ).run(pid, srcId, bookingId, mgrRow.id);
    await db.prepare(
      `INSERT INTO laundry_orders (property_id, order_number, guest_id, booking_id, total_amount, status, created_by, received_date, expected_delivery_date)
       VALUES (?, 'LND-MRG-1', ?, ?, 65, 'RECEIVED', ?, '2026-12-20', '2026-12-21')`
    ).run(pid, srcId, bookingId, mgrRow.id);
    const tour = await db.prepare('SELECT id FROM tours WHERE property_id = ? LIMIT 1').get(pid) as { id: number } | undefined;
    if (tour) {
      await db.prepare(
        `INSERT INTO tour_bookings (property_id, tour_booking_number, tour_id, tour_date, customer_name, guest_id, booking_id, total_amount, status, created_by)
         VALUES (?, 'TRB-MRG-1', ?, '2026-12-22', 'نزيل اختبار', ?, ?, 900, 'CONFIRMED', ?)`
      ).run(pid, tour.id, srcId, bookingId, mgrRow.id);
    }
    await db.prepare(
      `INSERT INTO approval_requests (property_id, request_number, operation_type, entity_type, entity_id, guest_id, amount, currency, reason, payload_json, status, requested_by)
       VALUES (?, 'APR-MRG-1', 'PAYMENT', 'PAYMENT', '1', ?, 500, 'EGP', 'اختبار', ?, 'PENDING_APPROVAL', ?)`
    ).run(pid, srcId, JSON.stringify({ guestId: srcId }), mgrRow.id);
    const account = await db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? LIMIT 1').get(pid) as { id: number };
    const jeId = Number((await db.prepare(
      `INSERT INTO journal_entries (property_id, entry_number, entry_date, source_module, description, status, created_by)
       VALUES (?, 'JE-MRG-1', '2026-12-20', 'TEST', 'قيد اختبار', 'POSTED', ?)`
    ).run(pid, mgrRow.id)).lastInsertRowid);
    await db.prepare(
      `INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, party_type, party_id)
       VALUES (?, ?, 500, 0, 'GUEST', ?)`
    ).run(jeId, account.id, srcId);

    // Preview accuracy.
    const prev = await api('/api/guests/merge/preview', { method: 'POST', token: mgr, body: { sourceGuestId: srcId, targetGuestId: tgtId } });
    assert.equal(prev.status, 200, JSON.stringify(prev.json));
    const p = prev.json.preview;
    const move = (k: string) => p.moves.find((m: any) => m.key === k);
    assert.equal(move('bookings').count, 1);
    assert.equal(move('payments').count, 1);
    assert.equal(move('payments').amount, 500);
    assert.equal(move('guestCreditTransactions').count, 2);
    assert.equal(move('invoices').amount, 600, 'unpaid invoice remainder shown');
    assert.equal(move('ocrDocuments').count, 1);
    assert.equal(move('guestNotes').count, 1);
    assert.equal(move('posOrders').count, 1);
    assert.equal(move('laundryOrders').count, 1);
    assert.equal(move('journalLines').count, 1);
    assert.equal(p.stayGuests.count, 1);
    assert.equal(p.stayGuests.duplicates, 1);
    assert.equal(p.credit.source.balance, 700);
    assert.equal(p.credit.target.balance, 300);
    assert.equal(p.credit.combinedBalance, 1000);
    assert.equal(p.blacklist.source, true);
    assert.equal(p.blacklist.target, false);
    assert.equal(p.blacklist.result, true, 'preview must say the survivor stays blacklisted');
    assert.ok(p.warningsAr.some((w: string) => /القائمة السوداء/.test(w)));
    assert.ok(p.conflicts.some((c: any) => c.field === 'id_number'), 'differing ID numbers are a shown conflict');

    // No explicit confirmation -> nothing changes.
    const unconfirmed = await api('/api/guests/merge', {
      method: 'POST', token: mgr,
      body: { sourceGuestId: srcId, targetGuestId: tgtId, reason: 'ملف مكرر' },
    });
    assert.equal(unconfirmed.status, 400);
    assert.equal(unconfirmed.json.error, 'CONFIRMATION_REQUIRED');
    const srcAfter = await db.prepare('SELECT merged_into_guest_id FROM guests WHERE id = ?').get(srcId) as any;
    assert.equal(srcAfter.merged_into_guest_id, null, 'unconfirmed merge changes nothing');

    // Confirmed merge.
    const done = await api('/api/guests/merge', {
      method: 'POST', token: mgr,
      body: { sourceGuestId: srcId, targetGuestId: tgtId, reason: 'ملف مكرر', confirmed: true },
    });
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal(done.json.creditBalance.balance, 1000, 'credit 700 + 300 survives whole');
    assert.equal(done.json.creditBalance.pendingTopUp, 200, 'pending top-up moved too, still pending');
    assert.equal(done.json.blacklist.result, true);

    const survivor = await db.prepare('SELECT * FROM guests WHERE id = ?').get(tgtId) as any;
    assert.equal(Number(survivor.is_blacklisted), 1, 'merge never cleans a blacklist');
    assert.match(String(survivor.blacklist_reason), /سبب حظر اختباري/);
    assert.equal(survivor.phone, '01000000009', 'blank target phone filled from source');
    assert.equal(survivor.id_number, '28805150102222', 'target ID kept (conflict resolution)');

    const countFor = async (sql: string, ...args: Array<string | number>) =>
      Number(((await db.prepare(sql).get(...args)) as any).c);
    for (const [table, col] of [
      ['bookings', 'primary_guest_id'], ['payments', 'guest_id'], ['folio_charges', 'guest_id'],
      ['invoices', 'guest_id'], ['guest_notes', 'guest_id'], ['ocr_documents', 'guest_id'],
      ['pos_orders', 'guest_id'], ['laundry_orders', 'guest_id'], ['approval_requests', 'guest_id'],
      ['guest_credit_transactions', 'guest_id'],
    ] as const) {
      assert.equal(await countFor(`SELECT COUNT(*) AS c FROM ${table} WHERE ${col} = ?`, srcId), 0, `${table} still points at source`);
    }
    assert.equal(await countFor('SELECT COUNT(*) AS c FROM guest_credit_transactions WHERE guest_id = ?', tgtId), 3);
    assert.equal(await countFor("SELECT COUNT(*) AS c FROM journal_lines WHERE party_type = 'GUEST' AND party_id = ?", srcId), 0);
    assert.equal(await countFor("SELECT COUNT(*) AS c FROM journal_lines WHERE party_type = 'GUEST' AND party_id = ?", tgtId), 1);
    const sg = await db.prepare('SELECT guest_id, is_primary FROM stay_guests WHERE stay_id = ?').all(stayId) as any[];
    assert.equal(sg.length, 1, 'companion links deduped');
    assert.equal(Number(sg[0].guest_id), tgtId);
    assert.equal(Number(sg[0].is_primary), 1, 'primary flag preserved through dedupe');
    const apr = await db.prepare("SELECT payload_json FROM approval_requests WHERE request_number = 'APR-MRG-1'").get() as any;
    assert.equal(JSON.parse(apr.payload_json).guestId, tgtId, 'approval payload guest rewritten');
    const srcRow = await db.prepare('SELECT merged_into_guest_id FROM guests WHERE id = ?').get(srcId) as any;
    assert.equal(Number(srcRow.merged_into_guest_id), tgtId);
    assert.equal(await countFor('SELECT COUNT(*) AS c FROM guest_merge_logs WHERE source_guest_id = ? AND target_guest_id = ?', srcId, tgtId), 1);
    assert.equal(await countFor("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'GUEST_MERGED' AND entity_id = ?", String(tgtId)), 1);

    // Re-merging a merged-away source is refused.
    const again = await api('/api/guests/merge/preview', { method: 'POST', token: mgr, body: { sourceGuestId: srcId, targetGuestId: tgtId } });
    assert.equal(again.status, 409);
    assert.equal(again.json.error, 'ALREADY_MERGED');
  } finally {
    await close();
  }
});

test('route: national ID masked by default for everyone incl manager/FDM; reveal perm+reason — list, detail, search, booking', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'fd_manager');
    const db = getDb();
    const mgrRow = await db.prepare("SELECT id, property_id FROM users WHERE username = 'fd_manager'").get() as { id: number; property_id: number };
    const room = await db.prepare("SELECT id, room_type_id FROM rooms WHERE room_number = '102'").get() as { id: number; room_type_id: number };
    const guestId = Number((await db.prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, spouse_id_number, phone, created_by)
       VALUES (?, 'GST-MASK-1', 'Mask Test Guest', 'نزيل تقنيع اختبار', 'NATIONAL_ID', '28805150109999', '29007030107777', '01000000007', ?)`
    ).run(mgrRow.property_id, mgrRow.id)).lastInsertRowid);
    const bookingId = Number((await db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, created_by)
       VALUES (?, 'BK-MASK-1', ?, 'CONFIRMED', 'EGP', ?)`
    ).run(mgrRow.property_id, guestId, mgrRow.id)).lastInsertRowid);
    await db.prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, nightly_rate, total_room_amount, status)
       VALUES (?, ?, 'BK-MASK-1-1', ?, ?, '2026-12-21', '2026-12-22', 1000, 1000, 'CONFIRMED')`
    ).run(mgrRow.property_id, bookingId, room.id, room.room_type_id);

    for (const username of ['buffet', 'laundry', 'tours']) {
      const token = await loginAs(api, username);
      assert.equal((await api('/api/guests?q=', { token })).status, 403, `${username} no guest directory`);
      const search = await api(`/api/search?q=${encodeURIComponent('نزيل تقنيع')}`, { token });
      assert.ok(!JSON.stringify(search.json).includes('28805150109999'), `${username} search masked`);
      assert.equal((await api(`/api/reservations/bookings/${bookingId}`, { token })).status, 403, `${username} no booking`);
    }
    // Reception sees guest files but ID masked everywhere.
    const rec = await loginAs(api, 'reception');
    const recDetail = await api(`/api/guests/${guestId}`, { token: rec });
    assert.equal(recDetail.json.guest.id_number, '••••••••••9999', 'reception detail masked');
    assert.equal(recDetail.json.guest.national_id_masked, true);
    const recBk = await api(`/api/reservations/bookings/${bookingId}`, { token: rec });
    assert.equal(recBk.json.booking.id_number, '••••••••••9999', 'reception booking masked');
    assert.ok(!JSON.stringify(recBk.json).includes('28805150109999'));

    // QA28 round 2: masked BY DEFAULT even for manager/FDM — the full
    // number only via reveal (ocr.view_pii + reason + audit).
    for (const username of ['fd_manager', 'manager']) {
      const token = await loginAs(api, username);
      const detail = await api(`/api/guests/${guestId}`, { token });
      assert.equal(detail.json.guest.id_number, '••••••••••9999', `${username} detail masked by default`);
      assert.equal(detail.json.guest.national_id_masked, true);
      const bk2 = await api(`/api/reservations/bookings/${bookingId}`, { token });
      assert.equal(bk2.json.booking.id_number, '••••••••••9999', `${username} booking payload masked`);
      const rev = await api(`/api/guests/${guestId}/reveal-national-id`, { method: 'POST', token, body: { reason: 'مراجعة اختبار' } });
      assert.equal(rev.status, 200, `${username} reveal`);
      assert.equal(rev.json.id_number, '28805150109999');
    }
  } finally {
    await close();
  }
});
