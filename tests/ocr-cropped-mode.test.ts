// Crop-first mode tests (2026-12-05): cropped=true skips card
// detection, runs the zones on the already-cropped card, and narrows
// the Egyptian ID scope to name + number (front) / husband's name
// (back). Passports and marriage certificates are untouched.
//
// Fixtures are synthetic, in tests/fixtures/ — never real documents.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import {
  runDocumentOcr,
  shutdownOcrPool,
  shutdownPaddleEngine
} from '../server/services/ocrService.ts';
import { normalizeName } from '../server/services/nameDictionary.ts';

const FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const FRONT_01 = `${FIXTURE_DIR}/01-egypt-id-front-clean.png`;
const BACK_05 = `${FIXTURE_DIR}/05-egypt-id-back.png`;
const PASSPORT_06 = `${FIXTURE_DIR}/06-passport-td3-clean.png`;
const EXPECTED_NAME_PRINTED = 'أحمد محمد علي اختبار';
const EXPECTED_NAME_CORRECTED = 'أحمد محمد علي اختيار';
// Fixture 01's printed 4th token is the synthetic placeholder "اختبار".
// The expanded dictionary (2026-12-05) contains the real name "اختيار"
// (0.5 edits away, ب/ي confusable), so the zone merge MAY correct it —
// the designed near-miss correction. Accept either (same treatment as
// the dual-engine and paddle tests got in the dictionary expansion).
function assertFixture01Name(actual: string) {
  const n = normalizeName(actual);
  assert.ok(
    n === normalizeName(EXPECTED_NAME_PRINTED) || n === normalizeName(EXPECTED_NAME_CORRECTED),
    `fixture name must be the printed placeholder or the dictionary-corrected real name, got: ${actual}`
  );
}
const EXPECTED_ID = '29205150102316';

test.after(async () => {
  await shutdownOcrPool();
  await shutdownPaddleEngine();
});

test('cropped front: detection skipped, zones read name + number on the cropped card', async () => {
  const res = await runDocumentOcr(FRONT_01, { templateId: 'EGY_ID_FRONT', side: 'front', mode: 'fast', cropped: true });
  assert.equal(res.template, 'EGY_ID_FRONT');
  assert.equal(res.diagnostics?.cropped, true);
  assert.equal(res.diagnostics?.cardDetect.applied, false);
  assert.ok(res.preprocessingSteps.includes('card-detect:skipped-cropped'));
  assert.ok(!res.preprocessingSteps.some((s) => s.startsWith('card-detect:flattened')));
  assertFixture01Name(res.fields.fullName.value);
  assert.equal(res.fields.idNumber.value, EXPECTED_ID);
  assert.ok(res.preprocessingSteps.includes('dual-engine-zones(front)'));
});

test('cropped front: out-of-scope fields are empty (name + number only)', async () => {
  const res = await runDocumentOcr(FRONT_01, { templateId: 'EGY_ID_FRONT', side: 'front', mode: 'fast', cropped: true });
  assert.equal(res.template, 'EGY_ID_FRONT');
  for (const k of ['nationality', 'dateOfBirth', 'issueDate', 'expiryDate', 'gender', 'address', 'governorate', 'factoryNumber'] as const) {
    assert.equal(res.fields[k].value, '', `${k} must be empty in the narrowed front scope`);
  }
  assert.equal('maritalStatus' in res.fields, false, 'marital status must not exist on a front');
  assert.equal('husbandName' in res.fields, false, 'husband name must not exist on a front');
  // The DOB cross-check still ran internally (digit-strip evidence),
  // it just is not returned as a field anymore.
  assert.ok(res.diagnostics?.digitStrip, 'digit-strip evidence must exist');
});

test('non-cropped front is narrowed the same way (scope is not cropped-only)', async () => {
  const res = await runDocumentOcr(FRONT_01, { templateId: 'EGY_ID_FRONT', side: 'front', mode: 'fast' });
  assert.equal(res.template, 'EGY_ID_FRONT');
  assert.equal(res.diagnostics?.cropped, false);
  assert.equal(res.fields.dateOfBirth.value, '');
  assert.equal(res.fields.nationality.value, '');
  assert.equal(res.fields.idNumber.value, EXPECTED_ID);
});

test('cropped back: husband name only — marital status and the rest are gone', async () => {
  const res = await runDocumentOcr(BACK_05, { templateId: 'EGY_ID_BACK', side: 'back', mode: 'fast', cropped: true });
  assert.equal(res.template, 'EGY_ID_BACK');
  assert.equal(res.diagnostics?.cropped, true);
  assert.equal('maritalStatus' in res.fields, false, 'marital status is out of scope on backs');
  for (const k of ['fullName', 'fullNameAr', 'idNumber', 'nationality', 'dateOfBirth', 'factoryNumber', 'address'] as const) {
    assert.equal(res.fields[k].value, '', `${k} must be empty on a narrowed back`);
  }
  // Fixture 05 prints no husband name — it stays empty (never
  // invented), and the field exists for the modal.
  assert.ok('husbandName' in res.fields);
  assert.equal(res.fields.husbandName?.value, '');
  assert.equal(res.idBack?.maritalStatusDetail.value, null);
});

test('cropped passport: scope narrowing does not touch passports', async () => {
  const res = await runDocumentOcr(PASSPORT_06, { documentType: 'PASSPORT', mode: 'fast', cropped: true });
  assert.ok(res.template === 'PASSPORT_MRZ' || res.template === 'PASSPORT_VISUAL');
  assert.equal(res.diagnostics?.cropped, true);
  // Passport fields survive narrowing (DOB / MRZ-derived).
  assert.ok(res.fields.dateOfBirth.value !== '' || res.fields.fullName.value !== '', 'passport fields must survive');
  assert.ok(res.mrz, 'MRZ must still be read on a cropped passport');
});

// ---------------------------------------------------------------------------
// Route level: back review gate (husband name + linked guest) and the
// ?guestId= filter on the documents list. Boots a fresh seeded app+DB.
// ---------------------------------------------------------------------------

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-cropfirst-${Date.now()}-${bootN}.db`);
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
    return { status: res.status, json };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', {
    method: 'POST',
    body: { username, password: 'Kelany@2026' }
  });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

test('route: back review gate requires linked guest (husband name only when married-female), then writes spouse_full_name and ?guestId= filters', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const recToken = await loginAs(api, 'reception');
    const mgrToken = await loginAs(api, 'fd_manager');

    // A seeded guest to link the back scan to (the wife's record).
    const guestsRes = await api('/api/guests', { token: mgrToken });
    assert.equal(guestsRes.status, 200);
    const guests = (guestsRes.json.guests ?? guestsRes.json) as Array<{ id: number }>;
    assert.ok(Array.isArray(guests) && guests.length > 0, 'seed must have guests');
    const guestId = guests[0].id;

    // Scan the synthetic back fixture as a cropped card.
    const fd = new FormData();
    fd.append('image', new Blob([fs.readFileSync(BACK_05)], { type: 'image/png' }), 'back.png');
    fd.append('side', 'back');
    fd.append('templateId', 'EGY_ID_BACK');
    fd.append('cropped', 'true');
    const scan = await api('/api/ocr/scan', { method: 'POST', token: recToken, body: fd });
    assert.equal(scan.status, 201, `scan failed: ${JSON.stringify(scan.json)}`);
    assert.equal(scan.json.status, 'PENDING_REVIEW');
    const docId = Number(scan.json.documentId);

    // Audit fix 2026-12-20: a back approves WITHOUT a husband name;
    // the gate remains only when marital status says married-female.
    const noName = await api(`/api/ocr/documents/${docId}/review`, {
      method: 'POST',
      token: mgrToken,
      body: { decision: 'APPROVE', correctedFields: { maritalStatus: 'متزوجة' }, linkGuestId: guestId }
    });
    assert.equal(noName.status, 400);
    assert.equal(noName.json.error, 'MISSING_OCR_FIELDS');

    // Approve with a husband name + the linked guest -> 200.
    const ok = await api(`/api/ocr/documents/${docId}/review`, {
      method: 'POST',
      token: mgrToken,
      body: { decision: 'APPROVE', correctedFields: { husbandName: 'أحمد محمد علي اختبار' }, linkGuestId: guestId }
    });
    assert.equal(ok.status, 200, `approve failed: ${JSON.stringify(ok.json)}`);
    assert.equal(ok.json.status, 'APPROVED');

    // The husband name landed on the linked guest's spouse_full_name.
    const guestRes = await api(`/api/guests/${guestId}`, { token: mgrToken });
    assert.equal(guestRes.status, 200);
    const guest = (guestRes.json.guest ?? guestRes.json) as { spouse_full_name?: string };
    assert.equal(guest.spouse_full_name, 'أحمد محمد علي اختبار');

    // ?guestId= filters the documents list.
    const filtered = await api(`/api/ocr/documents?guestId=${guestId}`, { token: mgrToken });
    assert.equal(filtered.status, 200);
    const docs = (filtered.json.documents ?? []) as Array<{ id: number }>;
    assert.ok(docs.some((d) => d.id === docId), 'approved back doc must appear under its guest');
    const other = await api(`/api/ocr/documents?guestId=${guestId + 100000}`, { token: mgrToken });
    assert.equal(other.status, 200);
    const otherDocs = (other.json.documents ?? []) as Array<{ id: number }>;
    assert.ok(!otherDocs.some((d) => d.id === docId), 'doc must not appear under another guest');
  } finally {
    await close();
  }
});
