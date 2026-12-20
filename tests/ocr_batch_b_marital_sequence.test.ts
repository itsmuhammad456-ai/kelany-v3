import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { groupNationalId, MARITAL_STATUS_OPTIONS, numberStripZone } from '../src/lib/ocrReview.ts';

/**
 * Batch B (2026-12-20, approved proposals) — OCR scan review:
 *  1. Marital status (الحالة الاجتماعية): Muhammad «اظهر بس مش
 *     مطلوبه» — shown + editable + persisted (migration 055), NEVER
 *     required. Empty marital + empty Latin + Arabic name approves.
 *     Husband name required only when married (unchanged).
 *  2. Digit-by-digit verification helpers: 4-4-4-2 grouping and the
 *     enlarged strip zone (drawn zone wins, front template fallback).
 *  3. Front→back sequence is UI state in OcrScanModal; the server
 *     contract it relies on is pinned here: a back approval linked
 *     to the front-created guest persists marital + husband name.
 * Synthetic data only.
 */

test('pure: groupNationalId — 4-4-4-2, partial input, Eastern digits', () => {
  assert.deepEqual(groupNationalId('28805150109999'), ['2880', '5150', '1099', '99']);
  assert.deepEqual(groupNationalId('2880515'), ['2880', '515']);
  assert.deepEqual(groupNationalId('٢٨٨٠٥١٥٠١٠٩٩٩٩'), ['2880', '5150', '1099', '99']);
  assert.deepEqual(groupNationalId('2880 5150-1099 99'), ['2880', '5150', '1099', '99']);
  assert.deepEqual(groupNationalId(''), []);
  assert.deepEqual(groupNationalId('   '), []);
});

test('pure: numberStripZone — drawn zone wins, front template fallback, none elsewhere', () => {
  const drawn = { x: 0.1, y: 0.8, width: 0.7, height: 0.12 };
  assert.deepEqual(numberStripZone(drawn, 'EGY_ID_FRONT'), drawn);
  const tpl = numberStripZone(null, 'EGY_ID_FRONT');
  assert.ok(tpl && tpl.y >= 0.6 && tpl.width > 0.9, 'front template strip is the bottom band');
  assert.equal(numberStripZone(null, 'EGY_ID_BACK'), null);
  assert.equal(numberStripZone(null, 'PASSPORT'), null);
  assert.equal(numberStripZone({ x: 0, y: 0, width: 0, height: 0 }, 'PASSPORT'), null);
});

test('pure: marital options are the 7 canonical printed values', () => {
  assert.deepEqual([...MARITAL_STATUS_OPTIONS], ['أعزب', 'متزوج', 'متزوجة', 'مطلق', 'مطلقة', 'أرمل', 'أرملة']);
});

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-ocr-batchb-${Date.now()}-${bootN}.db`);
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

test('route: acceptance — Arabic name + empty Latin + empty marital approves; marital persists front→back', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const login = await api('/api/auth/login', { method: 'POST', body: { username: 'fd_manager', password: 'Kelany@2026' } });
    assert.equal(login.status, 200, JSON.stringify(login.json));
    const mgr = String(login.json.token);
    const db = getDb();
    const mgrRow = await db.prepare("SELECT id, property_id FROM users WHERE username = 'fd_manager'").get() as { id: number; property_id: number };
    const insertDoc = async (template: string): Promise<number> => {
      const r = await db.prepare(
        `INSERT INTO ocr_documents (property_id, document_type, image_path, raw_text, extracted_json, confidence_json, overall_confidence, status, requires_human_review, scanned_by)
         VALUES (?, 'NATIONAL_ID', 'synthetic.jpg', '', ?, '{}', 80, 'PENDING_REVIEW', true, ?)`
      ).run(mgrRow.property_id, JSON.stringify({ fields: {}, template }), mgrRow.id);
      return Number(r.lastInsertRowid);
    };
    const approve = (docId: number, correctedFields: Record<string, unknown>, linkGuestId: number | null = null) =>
      api(`/api/ocr/documents/${docId}/review`, { method: 'POST', token: mgr, body: { decision: 'APPROVE', correctedFields, linkGuestId } });

    // ACCEPTANCE: Arabic name + EMPTY Latin + EMPTY marital status.
    const front1 = await insertDoc('EGY_ID_FRONT');
    const ok1 = await approve(front1, {
      fullName: '', fullNameAr: 'منى خالد سمير اختبار',
      idNumber: '29203150106666', nationality: 'مصرية',
      dateOfBirth: '', issueDate: '', expiryDate: '', gender: 'female',
      documentType: 'NATIONAL_ID', template: 'EGY_ID_FRONT',
      maritalStatus: '', husbandName: '',
    });
    assert.equal(ok1.status, 200, JSON.stringify(ok1.json));
    assert.equal(ok1.json.guestAction, 'created');
    const guestId = Number(ok1.json.guestId);
    let guest = await db.prepare('SELECT marital_status, spouse_full_name FROM guests WHERE id = ?').get(guestId) as Record<string, unknown>;
    assert.equal(guest.marital_status ?? '', '', 'empty marital stored empty, never blocks');

    // SEQUENCE: back approval linked to the SAME guest persists
    // marital status + husband name (spouse_full_name).
    const back1 = await insertDoc('EGY_ID_BACK');
    const okBack = await approve(back1, {
      template: 'EGY_ID_BACK', maritalStatus: 'متزوجة', husbandName: 'طارق منى خالد اختبار',
    }, guestId);
    assert.equal(okBack.status, 200, JSON.stringify(okBack.json));
    guest = await db.prepare('SELECT marital_status, spouse_full_name FROM guests WHERE id = ?').get(guestId) as Record<string, unknown>;
    assert.equal(guest.marital_status, 'متزوجة');
    assert.equal(guest.spouse_full_name, 'طارق منى خالد اختبار');

    // Guest file API exposes marital status for display.
    const detail = await api(`/api/guests/${guestId}`, { token: mgr });
    assert.equal(detail.status, 200, JSON.stringify(detail.json));
    assert.equal((detail.json.guest as Record<string, unknown>).marital_status, 'متزوجة');

    // Empty marital on a later back scan preserves the stored value
    // and still approves (never required, never destructive).
    const back2 = await insertDoc('EGY_ID_BACK');
    const okBack2 = await approve(back2, { template: 'EGY_ID_BACK', maritalStatus: '', husbandName: '' }, guestId);
    assert.equal(okBack2.status, 200, JSON.stringify(okBack2.json));
    guest = await db.prepare('SELECT marital_status FROM guests WHERE id = ?').get(guestId) as Record<string, unknown>;
    assert.equal(guest.marital_status, 'متزوجة', 'empty marital must not wipe the stored value');

    // Married without husband name still blocks (unchanged rule).
    const back3 = await insertDoc('EGY_ID_BACK');
    const blocked = await approve(back3, { template: 'EGY_ID_BACK', maritalStatus: 'متزوجة', husbandName: '' }, guestId);
    assert.equal(blocked.status, 400, JSON.stringify(blocked.json));
    assert.match(String(blocked.json.message), /اسم الزوج/);

    // Front approval WITH marital typed in review persists it.
    const front2 = await insertDoc('EGY_ID_FRONT');
    const ok2 = await approve(front2, {
      fullName: '', fullNameAr: 'عمر فاروق ناصر اختبار',
      idNumber: '29006150105555', documentType: 'NATIONAL_ID', template: 'EGY_ID_FRONT',
      maritalStatus: 'أعزب', husbandName: '',
    });
    assert.equal(ok2.status, 200, JSON.stringify(ok2.json));
    const guest2 = await db.prepare('SELECT marital_status FROM guests WHERE id = ?').get(Number(ok2.json.guestId)) as Record<string, unknown>;
    assert.equal(guest2.marital_status, 'أعزب');

    // Marriage certificate: husband متزوج, wife file متزوجة.
    const cert = await insertDoc('MARRIAGE_CERT');
    const okCert = await approve(cert, {
      fullName: '', fullNameAr: 'حسام وليد رامي اختبار', idNumber: '28809150104444',
      spouseFullName: 'ريم حسام وليد اختبار', spouseIdNumber: '29310150103333',
      template: 'MARRIAGE_CERT', documentType: 'OTHER', maritalStatus: '',
    });
    assert.equal(okCert.status, 200, JSON.stringify(okCert.json));
    const husband = await db.prepare('SELECT marital_status FROM guests WHERE id = ?').get(Number(okCert.json.guestId)) as Record<string, unknown>;
    const wife = await db.prepare('SELECT marital_status FROM guests WHERE id = ?').get(Number(okCert.json.spouseGuestId)) as Record<string, unknown>;
    assert.equal(husband.marital_status, 'متزوج');
    assert.equal(wife.marital_status, 'متزوجة');
  } finally {
    await close();
  }
});
