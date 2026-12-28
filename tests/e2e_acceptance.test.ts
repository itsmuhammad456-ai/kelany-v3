import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import WebSocket from 'ws';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { parseArabicOrEnglishIdText, shutdownOcrPool } from '../server/services/ocrService.ts';

let server: http.Server;
let baseUrl: string;
let wsUrl: string;
const testDbPath = path.resolve(`./data/kelany-acceptance-${Date.now()}.db`);

async function api(
  urlPath: string,
  options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
) {
  const headers: Record<string, string> = { ...(options.headers || {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: BodyInit | undefined;
  if (options.body instanceof FormData) {
    body = options.body;
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, json, rawBuffer: text };
}

async function loginAs(username: string): Promise<string> {
  const res = await api('/api/auth/login', {
    method: 'POST',
    body: { username, password: 'Kelany@2026' }
  });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

// Create a small valid PNG buffer for OCR upload testing (blank white;
// long edge 1200px so it passes the OCR minimum-size / retake check)
function createDummyPngFile(filePath: string) {
  const w = 1200, h = 400;
  const raw = Buffer.alloc((w * 4 + 1) * h, 255);
  for (let y = 0; y < h; y++) raw[y * (w * 4 + 1)] = 0;
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, png);
}

test.before(async () => {
  const app = createApp({ dbPath: testDbPath, seed: true });
  server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
  wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
});

test.after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await shutdownOcrPool(); // terminate pooled Tesseract workers so the runner can exit
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(testDbPath + suffix)) {
      try {
        fs.unlinkSync(testDbPath + suffix);
      } catch {
        // ignore cleanup race
      }
    }
  }
});

test('1. Multi-room booking, overlap prevention, concurrency, and Booking Groups', async () => {
  const recToken = await loginAs('reception');

  // Step 1: Mandatory date availability check
  const avail = await api('/api/reservations/availability?checkInDate=2026-12-10&checkOutDate=2026-12-13', {
    token: recToken
  });
  assert.equal(avail.status, 200);
  const availRooms = avail.json.rooms as Array<{ id: number; room_number: string }>;
  assert.ok(availRooms.length >= 4, 'Expected at least 4 available rooms');
  const r1 = availRooms[0];
  const r2 = availRooms[1];
  const r3 = availRooms[2];

  // Create a Booking Group
  const grpRes = await api('/api/reservations/groups', {
    method: 'POST',
    token: recToken,
    body: { groupName: 'Nile Tech Summit Delegation', contactPhone: '+201001234567' }
  });
  assert.equal(grpRes.status, 201);
  const groupId = Number(grpRes.json.id);

  // Create a Multi-Room Booking inside the group with Idempotency-Key
  const idem = 'idem-multi-room-001';
  const bkPayload = {
    primaryGuestId: 1,
    bookingGroupId: groupId,
    stays: [
      { roomId: r1.id, checkInDate: '2026-12-10', checkOutDate: '2026-12-13', adults: 2, guestIds: [1] },
      { roomId: r2.id, checkInDate: '2026-12-10', checkOutDate: '2026-12-13', adults: 1, guestIds: [2] }
    ]
  };
  const bk1 = await api('/api/reservations/bookings', {
    method: 'POST',
    token: recToken,
    headers: { 'Idempotency-Key': idem },
    body: bkPayload
  });
  assert.equal(bk1.status, 201);
  assert.equal((bk1.json.stays as unknown[]).length, 2);

  // Idempotency replay: exact same key returns same bookingId without duplicating
  const bk1Replay = await api('/api/reservations/bookings', {
    method: 'POST',
    token: recToken,
    headers: { 'Idempotency-Key': idem },
    body: bkPayload
  });
  assert.equal(bk1Replay.status, 201);
  assert.equal(bk1Replay.json.bookingId, bk1.json.bookingId);

  // Overlap check: booking r1 for overlapping dates 2026-12-11 -> 2026-12-14 MUST fail 409
  const overlapRes = await api('/api/reservations/bookings', {
    method: 'POST',
    token: recToken,
    body: {
      primaryGuestId: 2,
      stays: [{ roomId: r1.id, checkInDate: '2026-12-11', checkOutDate: '2026-12-14' }]
    }
  });
  assert.equal(overlapRes.status, 409);
  assert.equal(overlapRes.json.error, 'OVERLAPPING_BOOKING');

  // Concurrency test: 5 simultaneous requests for r3 on same dates -> only 1 succeeds, 4 fail with 409
  const concurrent = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      api('/api/reservations/bookings', {
        method: 'POST',
        token: recToken,
        body: {
          primaryGuestId: 1,
          notes: `Race #${idx}`,
          stays: [{ roomId: r3.id, checkInDate: '2026-12-20', checkOutDate: '2026-12-22' }]
        }
      })
    )
  );
  const wins = concurrent.filter((c) => c.status === 201);
  const conflicts = concurrent.filter((c) => c.status === 409);
  assert.equal(wins.length, 1, 'Exactly 1 concurrent booking must succeed');
  assert.equal(conflicts.length, 4, 'Other 4 concurrent bookings must be rejected with 409');
});

test('2. Independent room check-in/out, stay modification, F&B recipe stock deduction, Laundry & Tours', async () => {
  const recToken = await loginAs('reception');
  const fbToken = await loginAs('buffet');
  const lndToken = await loginAs('laundry');
  const turToken = await loginAs('tours');

  // Find available rooms for today -> +2 days. The rooms must ALSO be
  // free through +3 days: test 1 books hardcoded Dec 10-13 dates, so
  // once "today" reaches Dec 8 the +1-day extension below would
  // otherwise collide with test 1's booking and correctly 409
  // (OVERLAPPING_BOOKING) — a test-date collision, not a product bug.
  const today = new Date().toISOString().slice(0, 10);
  const d2 = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const d3 = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);

  const avail = await api(`/api/reservations/availability?checkInDate=${today}&checkOutDate=${d3}`, { token: recToken });
  const rooms = avail.json.rooms as Array<{ id: number; room_number: string }>;
  const rA = rooms[0];
  const rB = rooms[1];

  const bkRes = await api('/api/reservations/bookings', {
    method: 'POST',
    token: recToken,
    body: {
      primaryGuestId: 1,
      stays: [
        { roomId: rA.id, checkInDate: today, checkOutDate: d2, guestIds: [1] },
        { roomId: rB.id, checkInDate: today, checkOutDate: d2, guestIds: [2] }
      ]
    }
  });
  assert.equal(bkRes.status, 201);
  const bookingId = Number(bkRes.json.bookingId);
  const stays = bkRes.json.stays as Array<{ id: number }>;

  // Check in ONLY Stay 1 (room A), leave Stay 2 CONFIRMED
  const ciRes = await api(`/api/reservations/stays/${stays[0].id}/check-in`, {
    method: 'POST',
    token: recToken,
    body: {}
  });
  assert.equal(ciRes.status, 200);
  assert.equal(ciRes.json.status, 'CHECKED_IN');

  // Extend Stay 2 checkout date by 1 day
  const modRes = await api(`/api/reservations/stays/${stays[1].id}`, {
    method: 'PATCH',
    token: recToken,
    body: { checkOutDate: d3, reason: 'Guest extended 1 night' }
  });
  assert.equal(modRes.status, 200);

  // F&B order charged to room (item 1 = Grilled Chicken using Chicken + Rice from WH-FB)
  const db = getDb();
  const chickenBefore = (db.prepare("SELECT sb.quantity FROM stock_balances sb JOIN inventory_items ii ON ii.id = sb.item_id WHERE ii.sku = 'FOOD-CHICK'").get() as { quantity: number }).quantity;
  const fbRes = await api('/api/fb/orders', {
    method: 'POST',
    token: fbToken,
    headers: { 'Idempotency-Key': 'idem-fb-01' },
    body: { orderType: 'ROOM_CHARGE', bookingId, stayId: stays[0].id, items: [{ menuItemId: 1, quantity: 2 }] }
  });
  assert.equal(fbRes.status, 201);
  const chickenAfter = (db.prepare("SELECT sb.quantity FROM stock_balances sb JOIN inventory_items ii ON ii.id = sb.item_id WHERE ii.sku = 'FOOD-CHICK'").get() as { quantity: number }).quantity;
  assert.equal(chickenAfter, chickenBefore - 0.5, 'Recipe ingredient must be deducted (0.25kg * 2 = 0.5kg)');

  // Laundry order charged to room
  const lndRes = await api('/api/laundry/orders', {
    method: 'POST',
    token: lndToken,
    body: { bookingId, stayId: stays[0].id, roomId: rA.id, guestId: 1, billingMode: 'ROOM_CHARGE', items: [{ serviceId: 1, quantity: 3 }] }
  });
  assert.equal(lndRes.status, 201);

  // Tour booking charged to room
  const turRes = await api('/api/tours/bookings', {
    method: 'POST',
    token: turToken,
    body: { tourId: 1, tourDate: d2, bookingId, stayId: stays[0].id, guestId: 1, customerName: 'Khaled', adults: 2, children: 0, billingMode: 'ROOM_CHARGE' }
  });
  assert.equal(turRes.status, 201);

  // Check out Stay 1 -> Track 1 P0: a guest with a balance due (room +
  // F&B + laundry + tour charges, nothing paid) CANNOT check out as a
  // receptionist — 409 naming the due. A manager override with a reason
  // checks out, the room becomes DIRTY and a Housekeeping task is created.
  const coRefused = await api(`/api/reservations/stays/${stays[0].id}/check-out`, {
    method: 'POST',
    token: recToken,
    body: {}
  });
  assert.equal(coRefused.status, 409);
  assert.equal(coRefused.json.error, 'CHECKOUT_BALANCE_DUE');
  const mgrToken = await loginAs('manager');
  const coRes = await api(`/api/reservations/stays/${stays[0].id}/check-out`, {
    method: 'POST',
    token: mgrToken,
    body: { forceWithBalance: true, overrideReason: 'E2E test: manager override for checkout with balance' }
  });
  assert.equal(coRes.status, 200);
  assert.equal(coRes.json.roomStatus, 'DIRTY');

  const hkTask = db.prepare('SELECT * FROM housekeeping_tasks WHERE stay_id = ?').get(stays[0].id);
  assert.ok(hkTask, 'Checkout must automatically create a housekeeping task');
});

test('3. Approval Workflow: Pending -> Unauthorized blocked -> Approved once -> Card Gateway distinction -> Rejected preserves debt', async () => {
  const recToken = await loginAs('reception');
  const mgrToken = await loginAs('manager');
  const accMgrToken = await loginAs('acc_manager');
  const db = getDb();

  // Booking 1 (BK-2026-0001) has room charge 6804
  const cashBoxBefore = (db.prepare("SELECT current_balance FROM cash_boxes WHERE code = 'CB-FD'").get() as { current_balance: number }).current_balance;
  const bkBefore = await api('/api/reservations/bookings/1', { token: recToken });
  const dueBefore = Number((bkBefore.json.financials as { balanceDue: number }).balanceDue);

  // 3a. Receptionist records a CASH payment of 1000 -> MUST stay PENDING_APPROVAL
  const payRes = await api('/api/payments', {
    method: 'POST',
    token: recToken,
    headers: { 'Idempotency-Key': 'idem-pay-1000' },
    body: { bookingId: 1, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount: 1000, notes: 'Partial cash payment' }
  });
  assert.equal(payRes.status, 201);
  assert.equal(payRes.json.status, 'PENDING_APPROVAL');
  const approvalId = Number(payRes.json.approvalRequestId);

  // Verify cash box & due balance did NOT change yet
  const cashBoxPending = (db.prepare("SELECT current_balance FROM cash_boxes WHERE code = 'CB-FD'").get() as { current_balance: number }).current_balance;
  assert.equal(cashBoxPending, cashBoxBefore, 'Pending payment must NOT increase cash box');
  const bkPending = await api('/api/reservations/bookings/1', { token: recToken });
  assert.equal((bkPending.json.financials as { balanceDue: number }).balanceDue, dueBefore, 'Pending payment must NOT reduce due balance');

  // 3b. Unauthorized user (receptionist) cannot approve!
  const unauthApprove = await api(`/api/approvals/${approvalId}/decide`, {
    method: 'POST',
    token: recToken,
    body: { decision: 'APPROVED' }
  });
  assert.equal(unauthApprove.status, 403);

  // 3c. Separation of Duties: even if manager created a payment, manager cannot approve their own payment
  const selfPay = await api('/api/payments', {
    method: 'POST',
    token: mgrToken,
    body: { bookingId: 1, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount: 500, notes: 'Manager self payment' }
  });
  const sodBlock = await api(`/api/approvals/${selfPay.json.approvalRequestId}/decide`, {
    method: 'POST',
    token: mgrToken,
    body: { decision: 'APPROVED' }
  });
  assert.equal(sodBlock.status, 403);
  assert.equal(sodBlock.json.error, 'SOD_VIOLATION');

  // 3d. Manager approves Receptionist's 1000 payment -> executes ONCE
  const approveOk = await api(`/api/approvals/${approvalId}/decide`, {
    method: 'POST',
    token: mgrToken,
    body: { decision: 'APPROVED', reason: 'Verified cash receipt' }
  });
  assert.equal(approveOk.status, 200);
  assert.equal(approveOk.json.status, 'APPROVED');
  assert.equal(approveOk.json.executed, true);

  const cashBoxAfter = (db.prepare("SELECT current_balance FROM cash_boxes WHERE code = 'CB-FD'").get() as { current_balance: number }).current_balance;
  assert.equal(cashBoxAfter, cashBoxBefore + 1000, 'Approved payment must increase cash box by 1000');

  // Re-approving the same approval request must fail 409 ALREADY_DECIDED
  const doubleApprove = await api(`/api/approvals/${approvalId}/decide`, {
    method: 'POST',
    token: mgrToken,
    body: { decision: 'APPROVED' }
  });
  assert.equal(doubleApprove.status, 409);

  // 3e. Rejection test: record 700, reject with reason -> must NOT affect cash or balance, must NOT be deleted
  const payRej = await api('/api/payments', {
    method: 'POST',
    token: recToken,
    body: { bookingId: 1, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount: 700, notes: 'Wrong receipt' }
  });
  const rejNoReason = await api(`/api/approvals/${payRej.json.approvalRequestId}/decide`, {
    method: 'POST',
    token: mgrToken,
    body: { decision: 'REJECTED', reason: '' }
  });
  assert.equal(rejNoReason.status, 400);

  const rejOk = await api(`/api/approvals/${payRej.json.approvalRequestId}/decide`, {
    method: 'POST',
    token: mgrToken,
    body: { decision: 'REJECTED', reason: 'Mismatch in cash drawer count' }
  });
  assert.equal(rejOk.status, 200);
  assert.equal(rejOk.json.status, 'REJECTED');
  const payRow = db.prepare('SELECT status, rejection_reason FROM payments WHERE id = ?').get(Number(payRej.json.paymentId)) as { status: string; rejection_reason: string };
  assert.equal(payRow.status, 'REJECTED');
  assert.equal(payRow.rejection_reason, 'Mismatch in cash drawer count');

  // 3f. Card payment approval vs Gateway Settlement distinction
  // Migration 024 (4-box model): CB-BANK is gone — the EGP bank
  // account is a container inside CB-MAIN (treasury), so the card
  // settlement target box is CB-MAIN. Resolve its id by code: the
  // old hardcoded id 3 was CB-BANK and no longer means anything.
  const bankBoxId = (db.prepare("SELECT id FROM cash_boxes WHERE code = 'CB-MAIN'").get() as { id: number }).id;
  const bankBefore = (db.prepare("SELECT current_balance FROM cash_boxes WHERE code = 'CB-MAIN'").get() as { current_balance: number }).current_balance;
  const cardPay = await api('/api/payments', {
    method: 'POST',
    token: recToken,
    body: { bookingId: 1, guestId: 1, cashBoxId: bankBoxId, paymentMethod: 'CARD', amount: 1500, notes: 'POS Card' }
  });
  const cardApp = await api(`/api/approvals/${cardPay.json.approvalRequestId}/decide`, {
    method: 'POST',
    token: mgrToken,
    body: { decision: 'APPROVED' }
  });
  assert.equal(cardApp.status, 200);
  const bankAfterApp = (db.prepare("SELECT current_balance FROM cash_boxes WHERE code = 'CB-MAIN'").get() as { current_balance: number }).current_balance;
  assert.equal(bankAfterApp, bankBefore, 'Manager approval alone must NOT credit bank account before gateway settlement');

  const gwSettle = await api(`/api/payments/${cardPay.json.paymentId}/gateway-settle`, {
    method: 'POST',
    token: accMgrToken,
    body: { targetBankCashBoxId: bankBoxId, gatewayReference: 'VISA-998811' }
  });
  assert.equal(gwSettle.status, 200);
  const bankAfterSettle = (db.prepare("SELECT current_balance FROM cash_boxes WHERE code = 'CB-MAIN'").get() as { current_balance: number }).current_balance;
  assert.equal(bankAfterSettle, bankBefore + 1500, 'Bank balance updates only after explicit gateway settlement');
});

test('4. OCR pipeline (Arabic/English ID & Passport MRZ), human review gate, PII protection, and Guest Merge', async () => {
  const recToken = await loginAs('reception');
  const fdMgrToken = await loginAs('fd_manager');

  // Test parser on Arabic National ID & Passport MRZ
  const parsedAr = parseArabicOrEnglishIdText('بطاقة تحقيق شخصية\nالاسم: محمود سعيد علي\n29208150103321\nتاريخ الانتهاء: 2030-05-01', [88, 90], 89);
  assert.equal(parsedAr.fields.idNumber.value, '29208150103321');
  assert.equal(parsedAr.fields.dateOfBirth.value, '1992-08-15');
  // requiresHumanReview is computed, not hard-coded: a clean high-confidence
  // parse with a structurally valid ID does NOT need review on quality
  // grounds (the workflow-level PENDING_REVIEW gate is separate).
  assert.equal(parsedAr.requiresHumanReview, false);
  assert.equal(parsedAr.egyptianId?.structureOk, true);
  assert.equal(parsedAr.egyptianId?.governorateCode, '01');
  // ...but a low-confidence word forces review.
  const parsedArLow = parseArabicOrEnglishIdText('بطاقة تحقيق شخصية\nالاسم: محمود سعيد علي\n29208150103321', [88, 40], 89);
  assert.equal(parsedArLow.requiresHumanReview, true);

  const parsedMrz = parseArabicOrEnglishIdText('P<EGYMANSOUR<<AHMED<<<<<<<<<<<<<<<<<<<<<<\nA123456789EGY8501025M3012315<<<<<<<<<<<<<<04', [85], 85);
  assert.equal(parsedMrz.documentType, 'PASSPORT');
  assert.equal(parsedMrz.fields.idNumber.value, 'A12345678');
  // Hand-written MRZ check digits are wrong: flagged, never silently accepted.
  assert.equal(parsedMrz.mrz?.allChecksOk, false);
  assert.equal(parsedMrz.requiresHumanReview, true);

  // Upload image to /api/ocr/scan
  const imgPath = path.resolve('./data/test-id-sample.png');
  createDummyPngFile(imgPath);
  const fd = new FormData();
  fd.append('image', new Blob([fs.readFileSync(imgPath)], { type: 'image/png' }), 'test-id.png');
  const scanRes = await api('/api/ocr/scan', { method: 'POST', token: recToken, body: fd });
  assert.equal(scanRes.status, 201);
  assert.equal(scanRes.json.status, 'PENDING_REVIEW');
  const docId = Number(scanRes.json.documentId);

  // WP-1 safety: rawTextOverride test hook is gone (no scan from bare text),
  // non-image uploads are rejected, and the documents list leaks no PII
  // (no raw_text / image_path, no image_url) to ocr.scan users.
  const overrideRes = await api('/api/ocr/scan', {
    method: 'POST',
    token: recToken,
    body: { rawTextOverride: '29208150103321' }
  });
  assert.equal(overrideRes.status, 400);
  const badFd = new FormData();
  badFd.append('image', new Blob(['not an image'], { type: 'text/plain' }), 'note.txt');
  const badRes = await api('/api/ocr/scan', { method: 'POST', token: recToken, body: badFd });
  assert.equal(badRes.status, 400);
  assert.equal(badRes.json.error, 'UNSUPPORTED_FILE_TYPE');
  const docsList = await api('/api/ocr/documents', { token: recToken });
  assert.equal(docsList.status, 200);
  const listed = (docsList.json.documents as Array<Record<string, unknown>>).find((d) => Number(d.id) === docId);
  assert.ok(listed, 'scanned document should appear in the list');
  assert.equal('raw_text' in listed, false);
  assert.equal('extracted_json' in listed, false);
  assert.equal('image_path' in listed, false);
  assert.equal(listed.image_url, null);

  // Receptionist does NOT have ocr.view_pii or ocr.approve
  const recPii = await api(`/api/ocr/image/${docId}`, { token: recToken });
  assert.equal(recPii.status, 403);
  const recApprove = await api(`/api/ocr/documents/${docId}/review`, {
    method: 'POST',
    token: recToken,
    body: { decision: 'APPROVE', correctedFields: { fullName: 'Test', idNumber: '29901010101122' } }
  });
  assert.equal(recApprove.status, 403);

  // Front Desk Manager CAN view PII and approve corrected fields -> creates guest
  const mgrPii = await api(`/api/ocr/image/${docId}`, { token: fdMgrToken });
  assert.equal(mgrPii.status, 200);
  // Doc-storage fix (2026-12-06): the stored image must be served as an
  // inline image, not application/octet-stream — multer stores uploads
  // with no extension, so sendFile could not infer the MIME type and
  // the browser offered a download instead of a preview.
  assert.ok(String(mgrPii.headers.get('content-type') || '').startsWith('image/'), `image Content-Type was ${mgrPii.headers.get('content-type')}`);
  assert.ok(String(mgrPii.headers.get('content-disposition') || '').includes('inline'), `image Content-Disposition was ${mgrPii.headers.get('content-disposition')}`);
  const mgrApprove = await api(`/api/ocr/documents/${docId}/review`, {
    method: 'POST',
    token: fdMgrToken,
    body: {
      decision: 'APPROVE',
      correctedFields: {
        fullName: 'نور الدين محمود',
        idNumber: '29503120105566',
        nationality: 'Egyptian',
        dateOfBirth: '1995-03-12',
        documentType: 'NATIONAL_ID'
      }
    }
  });
  assert.equal(mgrApprove.status, 200);
  assert.equal(mgrApprove.json.status, 'APPROVED');
  assert.ok(mgrApprove.json.guestId);
  fs.unlinkSync(imgPath);
});

test('5. Accounting balance enforcement, journal reversal, Inventory, Cash reconciliation, Reports, Excel, WS & PWA', async () => {
  const accMgrToken = await loginAs('acc_manager');
  const storeToken = await loginAs('storekeeper');
  const treasToken = await loginAs('treasurer');

  // Unbalanced journal MUST fail 400. The credit side must be a POSTABLE
  // account: the test used to hardcode id 15, but the COA seed grew
  // (cashbox/wallet/staff/credit accounts), shifting the Liabilities
  // header (code 2000, non-postable) onto id 15 — the check then failed
  // with NON_POSTABLE_ACCOUNT instead of UNBALANCED_JOURNAL. Resolve by
  // code so the test survives future seed growth.
  const payablesId = (getDb().prepare(`SELECT id FROM chart_of_accounts WHERE code = '2101'`).get() as { id: number }).id;
  const badJe = await api('/api/accounting/journals', {
    method: 'POST',
    token: accMgrToken,
    body: {
      description: 'Unbalanced test',
      lines: [
        { accountId: 2, debit: 500, credit: 0 },
        { accountId: payablesId, debit: 0, credit: 400 }
      ]
    }
  });
  assert.equal(badJe.status, 400);
  assert.equal(badJe.json.error, 'UNBALANCED_JOURNAL');

  // Balanced journal is now DRAFT until a different user approves it
  // (G4 — no more self-approved manual journals). Resolve the revenue
  // account by code: the seed COA grew again (3201 owner drawings),
  // shifting hardcoded id 25 from 4101 room revenue onto the 4000
  // header (non-postable).
  const roomRevId = (getDb().prepare(`SELECT id FROM chart_of_accounts WHERE code = '4101'`).get() as { id: number }).id;
  const tbBeforeDraft = await api('/api/accounting/trial-balance', { token: accMgrToken });
  const goodJe = await api('/api/accounting/journals', {
    method: 'POST',
    token: accMgrToken,
    body: {
      description: 'Accrued utility adjustment',
      lines: [
        { accountId: roomRevId, debit: 300, credit: 0 },
        { accountId: 2, debit: 0, credit: 300 }
      ]
    }
  });
  assert.equal(goodJe.status, 201);
  assert.equal(goodJe.json.status, 'DRAFT');
  assert.ok(goodJe.json.approvalRequestId, 'draft must carry its approval request');

  // The trial balance must NOT move for a draft (pending never touches the GL).
  const tbDraft = await api('/api/accounting/trial-balance', { token: accMgrToken });
  assert.equal((tbDraft.json.totals as { total_debit: number }).total_debit, (tbBeforeDraft.json.totals as { total_debit: number }).total_debit);

  // The creator cannot approve their own journal (SoD, 403).
  const mgrToken = await loginAs('manager');
  const selfApprove = await api(`/api/approvals/${goodJe.json.approvalRequestId}/decide`, {
    method: 'POST',
    token: accMgrToken,
    body: { decision: 'APPROVED' }
  });
  assert.equal(selfApprove.status, 403);

  // A different manager approves -> POSTED, balances move.
  const approve = await api(`/api/approvals/${goodJe.json.approvalRequestId}/decide`, {
    method: 'POST',
    token: mgrToken,
    body: { decision: 'APPROVED' }
  });
  assert.equal(approve.status, 200);
  assert.equal(approve.json.status, 'APPROVED');
  const revJe = await api(`/api/accounting/journals/${goodJe.json.id}/reverse`, {
    method: 'POST',
    token: accMgrToken,
    body: { reason: 'Reversing test entry' }
  });
  assert.equal(revJe.status, 200);

  // Trial Balance MUST remain balanced across the whole system
  const tb = await api('/api/accounting/trial-balance', { token: accMgrToken });
  assert.equal(tb.status, 200);
  assert.equal((tb.json.totals as { is_balanced: boolean }).is_balanced, true, 'System Trial Balance must always be balanced');

  // G2: a February-only trial balance is a BALANCE snapshot — the
  // 2026-01-01 opening JE (503,000) must be included, not dropped.
  const febTb = await api('/api/accounting/trial-balance?startDate=2026-02-01&endDate=2026-02-28', { token: accMgrToken });
  assert.equal(febTb.status, 200);
  assert.equal((febTb.json.totals as { total_debit: number }).total_debit, 503000, 'February TB must include the opening balances');
  assert.equal((febTb.json.totals as { total_credit: number }).total_credit, 503000);
  assert.equal((febTb.json.totals as { is_balanced: boolean }).is_balanced, true);

  // Inventory: negative stock blocked, PO receive works
  const negRes = await api('/api/inventory/movements', {
    method: 'POST',
    token: storeToken,
    body: { warehouseId: 2, itemId: 1, movementType: 'ISSUE', quantity: 99999 }
  });
  assert.equal(negRes.status, 409);
  assert.equal(negRes.json.error, 'NEGATIVE_STOCK_BLOCKED');

  const poRes = await api('/api/inventory/pos', {
    method: 'POST',
    token: storeToken,
    body: { supplierId: 1, warehouseId: 2, lines: [{ itemId: 1, quantity: 10, unitCost: 155 }] }
  });
  assert.equal(poRes.status, 201);
  assert.equal(poRes.json.status, 'REQUESTED', 'purchase request is never auto-approved (066)');
  const mgrToken2 = await loginAs('manager');
  const approvePo = await api(`/api/inventory/purchase-requests/${poRes.json.poId}/decide`, {
    method: 'POST',
    token: mgrToken2,
    body: { decision: 'APPROVE' }
  });
  assert.equal(approvePo.status, 200, JSON.stringify(approvePo.json));
  const recPo = await api(`/api/inventory/pos/${poRes.json.poId}/receive`, {
    method: 'POST',
    token: storeToken,
    body: {}
  });
  assert.equal(recPo.status, 200);

  // Cash Transfer & Reconciliation
  const trRes = await api('/api/cash/transfer', {
    method: 'POST',
    token: treasToken,
    body: { fromBoxId: 2, toBoxId: 1, amount: 500, notes: 'End of shift transfer' }
  });
  assert.equal(trRes.status, 200);

  // Cash Transfer & Reconciliation — G3: a counted variance posts a
  // balanced journal and moves the box/container balance; it no longer
  // vanishes into a variance row.
  const boxesBefore = await api('/api/cash/boxes', { token: treasToken });
  const box1Before = (boxesBefore.json.boxes as Array<{ id: number; current_balance: number }>).find((b) => b.id === 1)!;
  const recCash = await api('/api/cash/reconcile', {
    method: 'POST',
    token: treasToken,
    body: { cashBoxId: 1, reconcileType: 'CASH_COUNT', actualBalance: box1Before.current_balance - 100, statementRef: 'SHIFT-CLOSE' }
  });
  assert.equal(recCash.status, 201);
  assert.equal(recCash.json.variance, -100);
  assert.ok(recCash.json.journalEntryId, 'a shortage must post a journal entry');
  const boxesAfter = await api('/api/cash/boxes', { token: treasToken });
  assert.equal(
    (boxesAfter.json.boxes as Array<{ id: number; current_balance: number }>).find((b) => b.id === 1)!.current_balance,
    box1Before.current_balance - 100,
    'box balance must move by exactly the variance'
  );
  const tbAfterRec = await api('/api/accounting/trial-balance', { token: accMgrToken });
  assert.equal((tbAfterRec.json.totals as { is_balanced: boolean }).is_balanced, true, 'TB must stay balanced after the variance posting');

  // Reports & Excel (.xlsx) export
  const repRes = await api('/api/reports/summary', { token: accMgrToken });
  assert.equal(repRes.status, 200);
  const xlsxRes = await fetch(`${baseUrl}/api/reports/export`, {
    headers: { Authorization: `Bearer ${accMgrToken}` }
  });
  assert.equal(xlsxRes.status, 200);
  const buf = Buffer.from(await xlsxRes.arrayBuffer());
  assert.equal(buf.slice(0, 2).toString('utf8'), 'PK', 'Excel export must be a valid XLSX zip archive');

  // Real-time WebSocket connectivity
  const wsMsg = await new Promise<string>((resolve, reject) => {
    const ws = new WebSocket(`${wsUrl}?token=${accMgrToken}`);
    ws.on('message', (data) => {
      ws.close();
      resolve(data.toString());
    });
    ws.on('error', reject);
  });
  assert.ok(wsMsg.includes('CONNECTED'));

  // PWA dist manifest & service worker served cleanly
  const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
  assert.equal(manifestRes.status, 200);
  const manifestJson = (await manifestRes.json()) as { short_name: string; display: string };
  assert.equal(manifestJson.short_name, 'Kelany');
  assert.equal(manifestJson.display, 'standalone');
  const swRes = await fetch(`${baseUrl}/sw.js`);
  assert.equal(swRes.status, 200);
});
