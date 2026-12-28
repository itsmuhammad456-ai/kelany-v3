import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Stay guest documents — print sheet "طباعة وثائق النزلاء" (V2 parity,
 * improved). Read-only endpoints; no migration.
 *
 * Every test boots its own FRESH-SEED app+DB. All ID numbers below are
 * synthetic test values (never a real person's number).
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-stay-docs-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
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
    let json: Record<string, unknown> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };
}

type Api = ReturnType<typeof makeApi>;

async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

function pid(): number {
  return (getDb().prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id;
}

function userId(username: string): number {
  return (getDb().prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number }).id;
}

/** Synthetic stay + guests + approved OCR documents for the print sheet. */
function seedStayDocs(): { bookingId: number; guest1Id: number; guest2Id: number; guest3Id: number; frontDocId: number; backDocId: number } {
  const db = getDb();
  const propertyId = pid();
  const scannerId = userId('manager');
  const room = db.prepare("SELECT id, room_type_id FROM rooms WHERE room_number = '101'").get() as { id: number; room_type_id: number };
  assert.ok(room, 'seed room 101 missing');

  const guest1Id = Number(
    db.prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, date_of_birth, gender, phone, email, spouse_full_name, created_by)
       VALUES (?, 'GST-DOC-1', 'Test Guest One', 'نزيل اختبار واحد', 'NATIONAL_ID', '29901011234567', 'Egyptian', '1999-01-01', 'MALE', '01000000001', 'one@test.local', 'Test Spouse One', ?)`
    ).run(propertyId, scannerId).lastInsertRowid
  );
  const guest2Id = Number(
    db.prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, date_of_birth, gender, phone, created_by)
       VALUES (?, 'GST-DOC-2', 'Test Guest Two', 'نزيل اختبار اثنان', 'PASSPORT', 'P12345678', 'Egyptian', '2001-05-05', 'FEMALE', '01000000002', ?)`
    ).run(propertyId, scannerId).lastInsertRowid
  );
  const guest3Id = Number(
    db.prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, created_by)
       VALUES (?, 'GST-DOC-3', 'Test Guest Three', 'نزيل اختبار ثلاثة', 'NATIONAL_ID', '29902021234567', 'Egyptian', ?)`
    ).run(propertyId, scannerId).lastInsertRowid
  );

  const bookingId = Number(
    db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, created_by)
       VALUES (?, 'BK-TEST-DOCS', ?, 'CONFIRMED', 'EGP', ?)`
    ).run(propertyId, guest1Id, scannerId).lastInsertRowid
  );
  const stayId = Number(
    db.prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, nightly_rate, total_room_amount, status)
       VALUES (?, ?, 'ST-TEST-DOCS-1', ?, ?, '2026-12-05', '2026-12-07', 1800, 3600, 'CONFIRMED')`
    ).run(propertyId, bookingId, room.id, room.room_type_id).lastInsertRowid
  );
  db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)').run(stayId, guest1Id);
  db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 0)').run(stayId, guest2Id);

  const insertDoc = (guestId: number, docType: string, template: string, status: string): number =>
    Number(
      db.prepare(
        `INSERT INTO ocr_documents (property_id, guest_id, booking_id, document_type, image_path, raw_text, extracted_json, confidence_json, overall_confidence, status, requires_human_review, scanned_by)
         VALUES (?, ?, ?, ?, ?, '', ?, '{}', 90, ?, 0, ?)`
      ).run(propertyId, guestId, bookingId, docType, `/tmp/stay-docs-test-${template.toLowerCase()}.jpg`, JSON.stringify({ fields: {}, template }), status, scannerId).lastInsertRowid
    );

  const frontDocId = insertDoc(guest1Id, 'NATIONAL_ID', 'EGY_ID_FRONT', 'APPROVED');
  const backDocId = insertDoc(guest1Id, 'NATIONAL_ID', 'EGY_ID_BACK', 'APPROVED');
  // Marriage certificate: approved, but it is a certificate — it must
  // never fill a front/back card slot.
  insertDoc(guest1Id, 'OTHER', 'MARRIAGE_CERT', 'APPROVED');
  // Pending-review front scan: not confirmed data — must not count.
  insertDoc(guest1Id, 'NATIONAL_ID', 'EGY_ID_FRONT', 'PENDING_REVIEW');
  // Companion with a passport only: front slot, no back slot.
  insertDoc(guest2Id, 'PASSPORT', 'PASSPORT_MRZ', 'APPROVED');
  return { bookingId, guest1Id, guest2Id, guest3Id, frontDocId, backDocId };
}

test('stay-documents: per-stay sheet with front/back images for a PII holder', async (t) => {
  const { baseUrl, close } = await bootFresh();
  t.after(close);
  const api = makeApi(baseUrl);
  const managerToken = await loginAs(api, 'manager');
  const ids = seedStayDocs();

  const res = await api(`/api/reservations/bookings/${ids.bookingId}/stay-documents`, { token: managerToken });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const body = res.json as {
    booking: { booking_number: string };
    stays: Array<{ guests: Array<Record<string, unknown>> }>;
    canViewPii: boolean;
  };
  assert.equal(body.booking.booking_number, 'BK-TEST-DOCS');
  assert.equal(body.canViewPii, true);
  assert.equal(body.stays.length, 1);
  const guests = body.stays[0].guests;
  assert.equal(guests.length, 2, 'both stay guests listed');

  const g1 = guests.find((g) => g.id === ids.guest1Id) as Record<string, unknown>;
  assert.ok(g1, 'primary guest present');
  assert.equal(g1.hasFrontDoc, true);
  assert.equal(g1.hasBackDoc, true);
  assert.equal(g1.frontImageUrl, `/api/ocr/image/${ids.frontDocId}`);
  assert.equal(g1.backImageUrl, `/api/ocr/image/${ids.backDocId}`);
  assert.equal(g1.spouse_full_name, 'Test Spouse One');

  const g2 = guests.find((g) => g.id === ids.guest2Id) as Record<string, unknown>;
  assert.ok(g2, 'companion present');
  assert.equal(g2.hasFrontDoc, true, 'passport fills the front slot');
  assert.equal(g2.hasBackDoc, false, 'no back slot for a passport');
  assert.equal(typeof g2.frontImageUrl, 'string');
  assert.equal(g2.backImageUrl, null);
});

test('stay-documents: PII gating — no ocr.view_pii means URLs are null but existence stays visible', async (t) => {
  const { baseUrl, close } = await bootFresh();
  t.after(close);
  const api = makeApi(baseUrl);
  const receptionToken = await loginAs(api, 'reception');
  const ids = seedStayDocs();

  const res = await api(`/api/reservations/bookings/${ids.bookingId}/stay-documents`, { token: receptionToken });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const body = res.json as {
    stays: Array<{ guests: Array<Record<string, unknown>> }>;
    canViewPii: boolean;
  };
  assert.equal(body.canViewPii, false);
  const g1 = body.stays[0].guests.find((g) => g.id === ids.guest1Id) as Record<string, unknown>;
  assert.equal(g1.hasFrontDoc, true, 'existence stays visible without the PII permission');
  assert.equal(g1.hasBackDoc, true);
  assert.equal(g1.frontImageUrl, null, 'no image URL without ocr.view_pii');
  assert.equal(g1.backImageUrl, null);
});

test('stay-documents: per-guest sheet + 404/401', async (t) => {
  const { baseUrl, close } = await bootFresh();
  t.after(close);
  const api = makeApi(baseUrl);
  const managerToken = await loginAs(api, 'manager');
  const ids = seedStayDocs();

  const guestRes = await api(`/api/guests/${ids.guest1Id}/stay-documents`, { token: managerToken });
  assert.equal(guestRes.status, 200, JSON.stringify(guestRes.json));
  const guestBody = guestRes.json as {
    guest: { id: number };
    stays: Array<{ guests: Array<Record<string, unknown>> }>;
  };
  assert.equal(guestBody.guest.id, ids.guest1Id);
  assert.equal(guestBody.stays.length, 1);
  assert.equal(guestBody.stays[0].guests.length, 1, 'per-guest sheet shows only this guest');
  assert.equal(guestBody.stays[0].guests[0].frontImageUrl, `/api/ocr/image/${ids.frontDocId}`);

  // Guest with no stays: empty stays, still 200.
  const emptyRes = await api(`/api/guests/${ids.guest3Id}/stay-documents`, { token: managerToken });
  assert.equal(emptyRes.status, 200, JSON.stringify(emptyRes.json));
  assert.deepEqual((emptyRes.json as { stays: unknown[] }).stays, []);

  const missingBooking = await api('/api/reservations/bookings/999999/stay-documents', { token: managerToken });
  assert.equal(missingBooking.status, 404);
  const missingGuest = await api('/api/guests/999999/stay-documents', { token: managerToken });
  assert.equal(missingGuest.status, 404);
  const noToken = await api(`/api/reservations/bookings/${ids.bookingId}/stay-documents`);
  assert.equal(noToken.status, 401);
});
