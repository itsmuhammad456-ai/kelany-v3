import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { parseGuestDate } from '../src/lib/ocrReview.ts';

/**
 * Urgent 2026-12-20 (Muhammad, live on Vercel/Supabase): approving a
 * front-of-card scan — Arabic name present, Latin name EMPTY (optional),
 * 14-digit national ID flagged for review, 47% confidence, reading
 * warnings shown — failed with the generic «تعذّر اعتماد المستند».
 *
 * Root cause: on Postgres `guests.date_of_birth / id_issue_date /
 * id_expiry_date` are DATE columns, but the approve path inserted ''
 * for every date the front scan does not carry (issue/expiry live on
 * the card BACK, so they are empty on a front scan). SQLite TEXT
 * columns accept '' — which is why every local test passed — while
 * Postgres rejects it: invalid input syntax for type date: "".
 * That English 500 was then hidden behind the generic Arabic message.
 *
 * These tests pin the exact live conditions and the dialect-safe
 * values: empty dates must reach the DB as NULL (never ''), non-ISO
 * dates normalize, and an impossible date fails with a specific
 * Arabic message naming the field. Synthetic data only.
 */

test('pure: parseGuestDate — empty is null, formats normalize, impossible dates rejected in Arabic', () => {
  assert.deepEqual(parseGuestDate('', 'تاريخ الانتهاء'), { ok: true, value: null });
  assert.deepEqual(parseGuestDate(null, 'تاريخ الانتهاء'), { ok: true, value: null });
  assert.deepEqual(parseGuestDate('  ', 'تاريخ الانتهاء'), { ok: true, value: null });
  assert.deepEqual(parseGuestDate('1988-05-15', 'تاريخ الميلاد'), { ok: true, value: '1988-05-15' });
  assert.deepEqual(parseGuestDate('15/05/1988', 'تاريخ الميلاد'), { ok: true, value: '1988-05-15' });
  assert.deepEqual(parseGuestDate('1988/05/15', 'تاريخ الميلاد'), { ok: true, value: '1988-05-15' });
  assert.deepEqual(parseGuestDate('١٥/٠٥/١٩٨٨', 'تاريخ الميلاد'), { ok: true, value: '1988-05-15' });
  const bad = parseGuestDate('1988-02-31', 'تاريخ الميلاد');
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.message, /تاريخ الميلاد/);
  const garbage = parseGuestDate('غير معروف', 'تاريخ الانتهاء');
  assert.equal(garbage.ok, false);
  if (!garbage.ok) assert.match(garbage.message, /تاريخ الانتهاء/);
});

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-ocr-approve-${Date.now()}-${bootN}.db`);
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
    let json: Record<string, unknown> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json };
  };
}

test('route: exact live conditions approve and link — Arabic name, Latin empty, flagged 14-digit ID, 47% confidence, empty issue/expiry dates', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const login = await api('/api/auth/login', { method: 'POST', body: { username: 'fd_manager', password: 'Kelany@2026' } });
    assert.equal(login.status, 200, JSON.stringify(login.json));
    const mgr = String(login.json.token);
    const db = getDb();
    const mgrRow = await db.prepare("SELECT id, property_id FROM users WHERE username = 'fd_manager'").get() as { id: number; property_id: number };
    const insertDoc = async (template = 'EGY_ID_FRONT'): Promise<number> => {
      const r = await db.prepare(
        `INSERT INTO ocr_documents (property_id, document_type, image_path, raw_text, extracted_json, confidence_json, overall_confidence, status, requires_human_review, scanned_by)
         VALUES (?, 'NATIONAL_ID', 'synthetic.jpg', '', ?, '{}', 47, 'PENDING_REVIEW', true, ?)`
      ).run(mgrRow.property_id, JSON.stringify({
        fields: {}, template,
        warnings: ['ID number read by the template digit reader — UNVERIFIED, confirm before approval.'],
      }), mgrRow.id);
      return Number(r.lastInsertRowid);
    };
    const approve = (docId: number, correctedFields: Record<string, unknown>, linkGuestId: number | null = null) =>
      api(`/api/ocr/documents/${docId}/review`, { method: 'POST', token: mgr, body: { decision: 'APPROVE', correctedFields, linkGuestId } });

    // The exact payload the modal sends for a front scan: every field
    // present, Latin name '', issue/expiry '' (they are on the back).
    const doc1 = await insertDoc();
    const ok = await approve(doc1, {
      fullName: '', fullNameAr: 'سارة محمود حسن اختبار',
      idNumber: '28805150109999', nationality: 'مصرية',
      dateOfBirth: '1988-05-15', issueDate: '', expiryDate: '',
      gender: 'female', address: '', phone: '',
      documentType: 'NATIONAL_ID', template: 'EGY_ID_FRONT',
      factoryNumber: '', spouseFullName: '', spouseIdNumber: '',
      spouseDateOfBirth: '', spouseNationality: '', marriageDate: '',
      marriagePlace: '', certificateNumber: '', registrar: '',
      maritalStatus: '', husbandName: '',
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.guestAction, 'created');
    const guestId = Number(ok.json.guestId);
    assert.ok(guestId > 0);
    const guest = await db.prepare('SELECT * FROM guests WHERE id = ?').get(guestId) as Record<string, unknown>;
    assert.equal(guest.full_name_ar, 'سارة محمود حسن اختبار');
    assert.equal(guest.id_number, '28805150109999');
    // THE Postgres-breaking values: empty dates must be NULL, never ''.
    assert.equal(guest.id_issue_date, null, 'empty issue date must be NULL (Postgres DATE rejects empty string)');
    assert.equal(guest.id_expiry_date, null, 'empty expiry date must be NULL (Postgres DATE rejects empty string)');
    assert.equal(String(guest.date_of_birth).slice(0, 10), '1988-05-15');
    const doc = await db.prepare('SELECT status, guest_id FROM ocr_documents WHERE id = ?').get(doc1) as { status: string; guest_id: number };
    assert.equal(doc.status, 'APPROVED');
    assert.equal(Number(doc.guest_id), guestId);

    // Linked-guest path with ALL dates empty (back-scan style payload
    // on a front doc): the UPDATE must not send '' to DATE columns.
    const doc2 = await insertDoc();
    const ok2 = await approve(doc2, {
      fullName: '', fullNameAr: 'سارة محمود حسن اختبار', idNumber: '28805150109999',
      dateOfBirth: '', issueDate: '', expiryDate: '',
      documentType: 'NATIONAL_ID', template: 'EGY_ID_FRONT',
    }, guestId);
    assert.equal(ok2.status, 200, JSON.stringify(ok2.json));
    const guest2 = await db.prepare('SELECT date_of_birth, id_expiry_date FROM guests WHERE id = ?').get(guestId) as Record<string, unknown>;
    assert.equal(String(guest2.date_of_birth).slice(0, 10), '1988-05-15', 'empty corrected date preserves stored DOB');
    assert.equal(guest2.id_expiry_date, null);

    // Non-ISO expiry from the card back normalizes instead of 500ing.
    const doc3 = await insertDoc('EGY_ID_BACK');
    const ok3 = await approve(doc3, {
      husbandName: '', address: 'عنوان اختبار', expiryDate: '15/05/2031', template: 'EGY_ID_BACK',
    }, guestId);
    assert.equal(ok3.status, 200, JSON.stringify(ok3.json));
    const guest3 = await db.prepare('SELECT id_expiry_date FROM guests WHERE id = ?').get(guestId) as Record<string, unknown>;
    assert.equal(String(guest3.id_expiry_date).slice(0, 10), '2031-05-15');

    // Impossible date: specific Arabic error naming the field, no save.
    const doc4 = await insertDoc();
    const bad = await approve(doc4, {
      fullName: '', fullNameAr: 'سارة محمود حسن اختبار', idNumber: '28805150109999',
      dateOfBirth: '1988-02-31', issueDate: '', expiryDate: '',
      documentType: 'NATIONAL_ID', template: 'EGY_ID_FRONT',
    });
    assert.equal(bad.status, 400, JSON.stringify(bad.json));
    assert.equal(bad.json.error, 'INVALID_DATE');
    assert.match(String(bad.json.message), /تاريخ الميلاد/);
    const doc4Row = await db.prepare('SELECT status FROM ocr_documents WHERE id = ?').get(doc4) as { status: string };
    assert.equal(doc4Row.status, 'PENDING_REVIEW');

    // Marriage cert with empty wife DOB: wife file still created, NULL date.
    const docM = await insertDoc('MARRIAGE_CERT');
    const okM = await approve(docM, {
      fullName: '', fullNameAr: 'كريم سامي عمر اختبار', idNumber: '28503020108888',
      dateOfBirth: '', issueDate: '', expiryDate: '',
      spouseFullName: 'نورهان كريم سامي اختبار', spouseIdNumber: '29007030107777',
      spouseDateOfBirth: '', marriageDate: '', certificateNumber: '',
      template: 'MARRIAGE_CERT', documentType: 'OTHER',
    });
    assert.equal(okM.status, 200, JSON.stringify(okM.json));
    const wife = await db.prepare('SELECT date_of_birth FROM guests WHERE id = ?').get(Number(okM.json.spouseGuestId)) as Record<string, unknown>;
    assert.equal(wife.date_of_birth, null);
  } finally {
    await close();
  }
});
