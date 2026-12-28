// Audit fixes 2026-12-20 (Guests page + OCR scan modal) + Muhammad's
// urgent addition: approving a scan with an Arabic name ONLY (no Latin
// name) must succeed and link the document to a guest file.
// All names/numbers below are synthetic test data.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { canonicalPhoneDigits, matchesGuestSearch, normalizeSearchText } from '../src/lib/guestSearch.ts';
import { egyptianIdError, nameLooksShort, normalizeIdNumber, translateOcrWarnings } from '../src/lib/ocrReview.ts';

const FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

// ---------------------------------------------------------------- pure

test('pure: Arabic search normalization folds letter variants + diacritics + Eastern digits', () => {
  assert.equal(normalizeSearchText('فَاطِمَة'), normalizeSearchText('فاطمه'));
  assert.equal(normalizeSearchText('أحمد'), normalizeSearchText('احمد'));
  assert.equal(normalizeSearchText('ليلى'), normalizeSearchText('ليلي'));
  assert.equal(normalizeSearchText('مؤمن'), normalizeSearchText('مومن'));
  const guest = { guest_code: 'GST-0042', full_name: '', full_name_ar: 'فاطمة الزهراء اختبار', id_number: '28805150109999', phone: '+201012345678', email: '' };
  assert.ok(matchesGuestSearch(guest, 'فاطمه'));
  assert.ok(matchesGuestSearch(guest, 'GST-0042'));
  assert.ok(matchesGuestSearch(guest, '٠١٠١٢٣٤٥٦٧٨')); // Eastern-digit phone
  assert.ok(matchesGuestSearch(guest, '01012345678')); // 0-form vs stored +20
  assert.ok(matchesGuestSearch(guest, '٢٨٨٠٥١٥')); // Eastern-digit ID prefix
  assert.ok(!matchesGuestSearch(guest, '%')); // literal, never a wildcard
  assert.ok(!matchesGuestSearch(guest, '_'));
  assert.ok(!matchesGuestSearch(guest, 'اسم غير موجود'));
  assert.equal(canonicalPhoneDigits('+201012345678'), '01012345678');
  assert.equal(canonicalPhoneDigits('00201012345678'), '01012345678');
});

test('pure: ID normalization/validation + short name + warning translation', () => {
  assert.equal(normalizeIdNumber('٢٨٨٠٥١٥٠١٠٩٩٩٩'), '28805150109999');
  assert.equal(normalizeIdNumber('2880 5150 1099 99'), '28805150109999');
  assert.equal(egyptianIdError('28805150109999'), null);
  assert.match(egyptianIdError('2880515010999') || '', /14 رقمًا/);
  assert.match(egyptianIdError('2880515010999a') || '', /أرقامًا فقط/);
  assert.ok(nameLooksShort('أحمد محمد'));
  assert.ok(!nameLooksShort('أحمد محمد علي'));
  const [wrongSide] = translateOcrWarnings(['يبدو أن الصورة لظهر البطاقة بينما اخترت الوجه — الاسم والرقم القومي على الوجه.']);
  assert.match(wrongSide, /ظهر البطاقة/);
  const [degraded] = translateOcrWarnings(['OCR engine unavailable (paddle: libonnxruntime.so.1 missing) — extraction ran degraded']);
  assert.match(degraded, /محرك القراءة/);
  assert.ok(!/libonnxruntime/.test(degraded), 'technical detail must not reach reception');
  const [flagged] = translateOcrWarnings(['ID number read by the template digit reader (v9, mean MSE 0.01) — UNVERIFIED, confirm before approval.']);
  assert.match(flagged, /غير مؤكد/);
  const [unknown] = translateOcrWarnings(['Some totally new technical warning xyz']);
  assert.match(unknown, /راجع البيانات/);
  assert.ok(!/xyz/.test(unknown));
});

// ---------------------------------------------------------- integration

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-auditfix-${Date.now()}-${bootN}.db`);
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
    if (options.body instanceof FormData) body = options.body;
    else if (options.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(options.body); }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, unknown> = {};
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

test('route: Arabic-name-only approval succeeds, links to guest file; honest created/linked; 14-digit gate; back unblocked; wife by name+ID; ID conflict', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'fd_manager');
    const db = getDb();
    const mgrRow = await db.prepare("SELECT id, property_id FROM users WHERE username = 'fd_manager'").get() as { id: number; property_id: number };
    const insertDoc = async (template: string, docType = 'NATIONAL_ID'): Promise<number> => {
      const r = await db.prepare(
        `INSERT INTO ocr_documents (property_id, document_type, image_path, raw_text, extracted_json, confidence_json, overall_confidence, status, requires_human_review, scanned_by)
         VALUES (?, ?, 'synthetic.jpg', '', ?, '{}', 90, 'PENDING_REVIEW', true, ?)`
      ).run(mgrRow.property_id, docType, JSON.stringify({ fields: {}, template, warnings: ['OCR engine unavailable (x) — extraction ran degraded'] }), mgrRow.id);
      return Number(r.lastInsertRowid);
    };
    const approve = (docId: number, correctedFields: Record<string, unknown>, linkGuestId: number | null = null) =>
      api(`/api/ocr/documents/${docId}/review`, { method: 'POST', token: mgr, body: { decision: 'APPROVE', correctedFields, linkGuestId } });

    // ACCEPTANCE (Muhammad): Arabic name only, NO Latin name, Eastern
    // digits typed — approval completes and links to a guest file.
    const doc1 = await insertDoc('EGY_ID_FRONT');
    const ok1 = await approve(doc1, {
      fullName: '', fullNameAr: 'سارة محمود حسن اختبار',
      idNumber: '٢٨٨٠٥١٥٠١٠٩٩٩٩', template: 'EGY_ID_FRONT', documentType: 'NATIONAL_ID'
    });
    assert.equal(ok1.status, 200, JSON.stringify(ok1.json));
    assert.equal(ok1.json.guestAction, 'created');
    const guestId = Number(ok1.json.guestId);
    assert.ok(guestId > 0);
    const guestRes = await api(`/api/guests/${guestId}`, { token: mgr });
    const guest = guestRes.json.guest as { full_name_ar: string; id_number: string };
    assert.equal(guest.full_name_ar, 'سارة محمود حسن اختبار');
    assert.equal(guest.id_number, '28805150109999');
    // Document appears in the guest file.
    const docsRes = await api(`/api/ocr/documents?guestId=${guestId}`, { token: mgr });
    assert.ok((docsRes.json.documents as Array<{ id: number }>).some((d) => d.id === doc1));

    // Same number again with «new file» choice → honestly linked.
    const doc2 = await insertDoc('EGY_ID_FRONT');
    const ok2 = await approve(doc2, {
      fullName: '', fullNameAr: 'سارة محمود حسن اختبار', idNumber: '28805150109999',
      template: 'EGY_ID_FRONT', documentType: 'NATIONAL_ID'
    });
    assert.equal(ok2.status, 200, JSON.stringify(ok2.json));
    assert.equal(ok2.json.guestAction, 'linked');
    assert.equal(Number(ok2.json.guestId), guestId);

    // 13-digit ID → Arabic rejection, nothing saved.
    const doc3 = await insertDoc('EGY_ID_FRONT');
    const bad = await approve(doc3, {
      fullNameAr: 'سارة محمود حسن اختبار', idNumber: '2880515010999',
      template: 'EGY_ID_FRONT', documentType: 'NATIONAL_ID'
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'INVALID_ID_NUMBER');
    assert.match(String(bad.json.message), /14 رقمًا/);

    // Back without husband name approves onto the linked guest.
    const docBack = await insertDoc('EGY_ID_BACK');
    const okBack = await approve(docBack, { husbandName: '', address: 'عنوان اختبار', template: 'EGY_ID_BACK' }, guestId);
    assert.equal(okBack.status, 200, JSON.stringify(okBack.json));
    // …but married-female without husband name still gates (Arabic).
    const docBack2 = await insertDoc('EGY_ID_BACK');
    const gated = await approve(docBack2, { husbandName: '', maritalStatus: 'متزوجة', template: 'EGY_ID_BACK' }, guestId);
    assert.equal(gated.status, 400);
    assert.match(String(gated.json.message), /اسم الزوج/);

    // Marriage cert: wife file from name+ID alone (no date/cert no).
    const docM = await insertDoc('MARRIAGE_CERT', 'OTHER');
    const okM = await approve(docM, {
      fullNameAr: 'كريم سامي عمر اختبار', idNumber: '28503020108888',
      spouseFullName: 'نورهان كريم سامي اختبار', spouseIdNumber: '29007030107777',
      marriageDate: '', certificateNumber: '', template: 'MARRIAGE_CERT', documentType: 'OTHER'
    });
    assert.equal(okM.status, 200, JSON.stringify(okM.json));
    assert.ok(Number(okM.json.spouseGuestId) > 0, 'wife file must be created');
    assert.equal(okM.json.spouseGuestAction, 'created');

    // Corrected ID owned by ANOTHER guest → Arabic conflict, no overwrite.
    const docC = await insertDoc('EGY_ID_FRONT');
    const conflict = await approve(docC, {
      fullNameAr: 'كريم سامي عمر اختبار', idNumber: '28805150109999',
      template: 'EGY_ID_FRONT', documentType: 'NATIONAL_ID'
    }, Number(okM.json.guestId));
    assert.equal(conflict.status, 409, JSON.stringify(conflict.json));
    assert.match(String(conflict.json.message), /ملف نزيل آخر/);
  } finally {
    await close();
  }
});

test('route: guest search normalization end-to-end + duplicate existingGuest + supersede on re-scan', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'fd_manager');
    const rec = await loginAs(api, 'reception');
    const created = await api('/api/guests', {
      method: 'POST', token: mgr,
      body: { fullNameAr: 'فاطمة الزهراء اختبار', fullName: '', idNumber: '29211150106666', phone: '+201012345678', nationality: 'Egyptian' }
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const g = created.json.guest as { id: number; guest_code: string };
    for (const q of ['فاطمه', '٠١٠١٢٣٤٥٦٧٨', '01012345678', g.guest_code, '٢٩٢١١١٥']) {
      const res = await api(`/api/guests?q=${encodeURIComponent(q)}`, { token: mgr });
      assert.equal(res.status, 200);
      assert.ok((res.json.guests as Array<{ id: number }>).some((x) => x.id === g.id), `search «${q}» must find the guest`);
    }
    const pct = await api(`/api/guests?q=${encodeURIComponent('%')}`, { token: mgr });
    assert.ok(!(pct.json.guests as Array<{ id: number }>).some((x) => x.id === g.id), '% must be literal');

    // Duplicate create returns existingGuest for the UI button.
    const dup = await api('/api/guests', {
      method: 'POST', token: mgr,
      body: { fullNameAr: 'فاطمة الزهراء اختبار', idNumber: '٢٩٢١١١٥٠١٠٦٦٦٦' }
    });
    assert.equal(dup.status, 409);
    assert.equal((dup.json.existingGuest as { id: number }).id, g.id);
    assert.match(String(dup.json.message), /الملف الموجود|بنفس الرقم/);

    // Re-scan supersedes the same-session pending draft (audited).
    const db = getDb();
    const recRow = await db.prepare("SELECT id, property_id FROM users WHERE username = 'reception'").get() as { id: number; property_id: number };
    const draft = await db.prepare(
      `INSERT INTO ocr_documents (property_id, guest_id, document_type, image_path, raw_text, extracted_json, confidence_json, overall_confidence, status, requires_human_review, scanned_by)
       VALUES (?, ?, 'NATIONAL_ID', 'synthetic.jpg', '', '{}', '{}', 50, 'PENDING_REVIEW', true, ?)`
    ).run(recRow.property_id, g.id, recRow.id);
    const draftId = Number(draft.lastInsertRowid);
    const fd = new FormData();
    fd.append('image', new Blob([fs.readFileSync(`${FIXTURE_DIR}/05-egypt-id-back.png`)], { type: 'image/png' }), 'back.png');
    fd.append('templateId', 'EGY_ID_BACK');
    fd.append('documentSide', 'back');
    fd.append('cropped', 'true');
    fd.append('guestId', String(g.id));
    fd.append('supersedesDocumentId', String(draftId));
    const scan = await api('/api/ocr/scan', { method: 'POST', token: rec, body: fd });
    assert.equal(scan.status, 201, JSON.stringify(scan.json).slice(0, 400));
    const after = await db.prepare('SELECT status, notes, guest_id FROM ocr_documents WHERE id = ?').get(draftId) as { status: string; notes: string };
    assert.equal(after.status, 'REJECTED');
    assert.match(after.notes, /Superseded/);
    // New scan stored guest_id + warnings in extracted_json.
    const newDoc = await db.prepare('SELECT guest_id, extracted_json FROM ocr_documents WHERE id = ?').get(Number(scan.json.documentId)) as { guest_id: number; extracted_json: string };
    assert.equal(Number(newDoc.guest_id), g.id);
    assert.ok(Array.isArray(JSON.parse(newDoc.extracted_json).warnings), 'warnings persisted');
  } finally {
    await close();
  }
});
