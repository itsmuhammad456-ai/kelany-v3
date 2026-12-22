import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import {
  computeGuestDocStatus,
  GUEST_DOC_STATUS_META,
  matchesDocStatusFilter,
} from '../src/lib/guestDocStatus.ts';

/**
 * Program item 11 (GAP §11): guests directory — identity-document column
 * + pending-drafts counter/list.
 *
 * Pure rule (src/lib/guestDocStatus.ts, mirrored in SQL in GET /api/guests):
 * NEEDS_REVIEW wins over HAS_DOC; only REJECTED (or nothing) is NO_DOC.
 * The API test boots a fresh seeded app, inserts synthetic OCR documents
 * straight into ocr_documents, and checks the column value per guest and
 * that the pending-drafts counter equals the real pending count.
 * All names below are synthetic test data.
 */

test('pure: computeGuestDocStatus covers the three states + precedence', () => {
  assert.equal(computeGuestDocStatus([]), 'NO_DOC');
  assert.equal(computeGuestDocStatus(['REJECTED']), 'NO_DOC');
  assert.equal(computeGuestDocStatus(['REJECTED', 'REJECTED']), 'NO_DOC');
  assert.equal(computeGuestDocStatus(['APPROVED']), 'HAS_DOC');
  assert.equal(computeGuestDocStatus(['APPROVED', 'REJECTED']), 'HAS_DOC');
  assert.equal(computeGuestDocStatus(['PENDING_REVIEW']), 'NEEDS_REVIEW');
  // A pending scan always wins — even over an older approved one.
  assert.equal(computeGuestDocStatus(['APPROVED', 'PENDING_REVIEW']), 'NEEDS_REVIEW');
  assert.equal(computeGuestDocStatus(['PENDING_REVIEW', 'APPROVED']), 'NEEDS_REVIEW');
  // Unknown / null values are ignored, never a status of their own.
  assert.equal(computeGuestDocStatus([null, undefined, 'SOMETHING_ELSE']), 'NO_DOC');
  assert.equal(computeGuestDocStatus(['APPROVED', 'SOMETHING_ELSE']), 'HAS_DOC');
});

test('pure: meta labels are Arabic-first and the filter matches', () => {
  assert.equal(GUEST_DOC_STATUS_META.HAS_DOC.labelAr, 'موجودة');
  assert.equal(GUEST_DOC_STATUS_META.NO_DOC.labelAr, 'بدون وثيقة');
  assert.equal(GUEST_DOC_STATUS_META.NEEDS_REVIEW.labelAr, 'يحتاج مراجعة');
  assert.equal(matchesDocStatusFilter('HAS_DOC', 'ALL'), true);
  assert.equal(matchesDocStatusFilter('HAS_DOC', 'HAS_DOC'), true);
  assert.equal(matchesDocStatusFilter('HAS_DOC', 'NO_DOC'), false);
  assert.equal(matchesDocStatusFilter('NEEDS_REVIEW', 'NEEDS_REVIEW'), true);
  // Rows from an older payload without doc_status count as NO_DOC.
  assert.equal(matchesDocStatusFilter(undefined, 'NO_DOC'), true);
  assert.equal(matchesDocStatusFilter(undefined, 'HAS_DOC'), false);
});

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-item11-${Date.now()}-${bootN}.db`);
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
    options: { method?: string; token?: string; body?: unknown } = {}
  ) => {
    const headers: Record<string, string> = {};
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

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}

test('API: doc_status per guest + pending-drafts counter equals the real pending count', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const db = getDb();
    const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
    const scanner = Number((db.prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number }).id);

    // Seed guests start with NO document: a hand-typed id_number is not a
    // document on file, so all three start NO_DOC.
    const before = await api('/api/guests', { token: admin });
    assert.equal(before.status, 200);
    const seedGuests = before.json.guests as Array<{ id: number; doc_status?: string }>;
    assert.ok(seedGuests.length >= 3, 'seed guests expected');
    for (const g of seedGuests) assert.equal(g.doc_status, 'NO_DOC', `seed guest ${g.id} must start NO_DOC`);

    const insertDoc = (guestId: number | null, status: string) =>
      Number(
        db.prepare(
          `INSERT INTO ocr_documents (property_id, guest_id, booking_id, document_type, image_path,
             raw_text, extracted_json, confidence_json, overall_confidence, corrected_json,
             status, requires_human_review, scanned_by, created_at)
           VALUES (?, ?, NULL, 'NATIONAL_ID', '/tmp/item11-test.jpg', '', '{}', '{}', 80, '{}', ?, 1, ?, datetime('now'))`
        ).run(pid, guestId, status, scanner).lastInsertRowid
      );

    // Guest 1: approved + a newer pending scan -> NEEDS_REVIEW (precedence).
    insertDoc(1, 'APPROVED');
    const pendingG1 = insertDoc(1, 'PENDING_REVIEW');
    // Guest 2: pending only -> NEEDS_REVIEW.
    const pendingG2 = insertDoc(2, 'PENDING_REVIEW');
    // Guest 3: rejected only -> still NO_DOC.
    insertDoc(3, 'REJECTED');
    // Unlinked pending scan: no guest yet, but still a pending draft.
    const pendingUnlinked = insertDoc(null, 'PENDING_REVIEW');

    // --- The directory column ---
    const after = await api('/api/guests', { token: admin });
    assert.equal(after.status, 200);
    const byId = new Map(
      (after.json.guests as Array<{ id: number; doc_status?: string }>).map((g) => [g.id, g.doc_status])
    );
    assert.equal(byId.get(1), 'NEEDS_REVIEW', 'guest 1: pending beats approved');
    assert.equal(byId.get(2), 'NEEDS_REVIEW', 'guest 2: pending only');
    assert.equal(byId.get(3), 'NO_DOC', 'guest 3: rejected-only is still no document');

    // A fourth guest with an approved-only scan -> HAS_DOC.
    const created = await api('/api/guests', {
      method: 'POST',
      token: admin,
      body: { fullName: 'Test Docs Guest', fullNameAr: 'نزيل اختبار وثائق', idNumber: '', nationality: 'Egyptian', phone: '' },
    });
    assert.equal(created.status, 201, `create guest failed: ${JSON.stringify(created.json)}`);
    const g4 = Number(
      (db.prepare("SELECT id FROM guests WHERE full_name_ar = 'نزيل اختبار وثائق'").get() as { id: number }).id
    );
    insertDoc(g4, 'APPROVED');
    const after4 = await api('/api/guests?q=اختبار', { token: admin });
    const g4row = (after4.json.guests as Array<{ id: number; doc_status?: string }>).find((g) => g.id === g4);
    assert.equal(g4row?.doc_status, 'HAS_DOC', 'guest 4: approved-only');

    // --- The pending-drafts counter + list ---
    const pending = await api('/api/guests/pending-documents', { token: admin });
    assert.equal(pending.status, 200, `pending-documents failed: ${JSON.stringify(pending.json)}`);
    // The counter must equal the real pending count (3), counted by the
    // same query family that returns the rows.
    const realPending = Number(
      (db.prepare("SELECT COUNT(*) AS c FROM ocr_documents WHERE status = 'PENDING_REVIEW'").get() as { c: number }).c
    );
    assert.equal(pending.json.total, 3);
    assert.equal(pending.json.total, realPending, 'counter must match the real pending count');
    const docs = pending.json.documents as Array<{ id: number; guest_id: number | null; guest_name: string | null; status: string }>;
    assert.equal(docs.length, 3, 'list length matches the counter');
    // Oldest first (ids ascending — the review queue).
    assert.deepEqual(
      docs.map((d) => d.id),
      [pendingG1, pendingG2, pendingUnlinked].sort((a, b) => a - b),
      'pending list is oldest-first'
    );
    for (const d of docs) assert.equal(d.status, 'PENDING_REVIEW');
    // Every row carries what the click-through needs: the draft id.
    const unlinked = docs.find((d) => d.id === pendingUnlinked)!;
    assert.equal(unlinked.guest_id, null);
    assert.equal(unlinked.guest_name, null, 'unlinked draft has no guest name');
    const linked = docs.find((d) => d.id === pendingG2)!;
    assert.equal(linked.guest_id, 2);
    assert.ok(linked.guest_name && linked.guest_name.length > 0, 'linked draft carries the guest name');

    // No token -> 401 (the endpoint is authenticated like the rest).
    const anon = await api('/api/guests/pending-documents');
    assert.equal(anon.status, 401);
  } finally {
    await close();
  }
});

test('source: GuestsPage has the doc column + drafts counter/modal, OcrPage handles review-doc deep links', () => {
  const guestsSrc = fs.readFileSync(new URL('../src/pages/GuestsPage.tsx', import.meta.url), 'utf8');
  for (const needle of [
    'وثائق الهوية',
    'doc_status',
    'GUEST_DOC_STATUS_META',
    'مسودات معلقة',
    'pending-documents',
    'pendingTotal',
    'review-doc:',
    "onNavigate('ocr'",
  ]) {
    assert.ok(guestsSrc.includes(needle), `GuestsPage missing: ${needle}`);
  }
  const ocrSrc = fs.readFileSync(new URL('../src/pages/OcrPage.tsx', import.meta.url), 'utf8');
  for (const needle of ['review-doc:', 'initialAction']) {
    assert.ok(ocrSrc.includes(needle), `OcrPage missing: ${needle}`);
  }
  const appSrc = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.ok(appSrc.includes('onNavigate={navigate}'), 'App must pass onNavigate to GuestsPage');
  assert.ok(
    appSrc.includes("<OcrPage lang={lang} user={user} refreshSignal={signal} initialAction={isActive && pageAction?.route === 'ocr'"),
    'App must pass the page action through to OcrPage'
  );
});
