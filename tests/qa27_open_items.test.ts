import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { formatDateISO } from '../server/utils/crypto.ts';
import { postJournalEntry } from '../server/services/accountingService.ts';
import {
  claimRestoreGate, releaseRestoreGate, renewRestoreGate,
  withCrossInstanceRestoreGate, BACKUP_EXCLUDED_TABLES
} from '../server/services/backupService.ts';
import {
  idempotencyFingerprint, loadPendingIdempotencyKeys,
  savePendingIdempotencyKeys, sha256HexSync
} from '../src/lib/offlineQueue.ts';

/**
 * QA 2026-12-27 — department (هـ) closing yesterday's open items:
 * 1) GL entry_date was UTC-derived (formatDateISO): a posting in the
 *    first hours of a Cairo day landed on the previous day/month.
 * 2) Client idempotency fingerprint stored the RAW body (sign-off
 *    passwords in the full shift handover) in localStorage, blocking
 *    idempotent:true there; server table must stay hash-only.
 * 3) Restore gate was in-process only: two Vercel instances could
 *    restore over each other. DB lease gate (migration 085).
 * Fresh seed DB per scenario, QA27 data, cleaned up.
 */

const SEED_PW = 'Kelany@2026';
let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-qa27-e-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as { port: number };
  const close = async () => {
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + s)) { try { fs.unlinkSync(dbPath + s); } catch { /* ignore */ } }
    }
  };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close };
}

function makeApi(baseUrl: string) {
  return async (urlPath: string, options: {
    method?: string; token?: string; body?: unknown; headers?: Record<string, string>;
  } = {}) => {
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
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json };
  };
}

async function login(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: SEED_PW } });
  assert.equal(res.status, 200, `login ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}

/* ---------------- 1) Cairo entry date ---------------- */

test('QA27-E1 formatDateISO is the Cairo hotel date at day/month/year boundaries', () => {
  // Winter (UTC+2): 22:30Z on 31 Dec is already 00:30 on 1 Jan in Cairo.
  assert.equal(formatDateISO(new Date('2026-12-31T22:30:00Z')), '2027-01-01');
  assert.equal(formatDateISO(new Date('2026-12-31T21:59:00Z')), '2026-12-31');
  // Month boundary: 31 Jan evening Cairo is still 31 Jan UTC-wise early.
  assert.equal(formatDateISO(new Date('2027-01-31T22:15:00Z')), '2027-02-01');
  // Summer DST (UTC+3): 21:30Z is 00:30 next day in Cairo.
  assert.equal(formatDateISO(new Date('2026-07-01T21:30:00Z')), '2026-07-02');
  assert.equal(formatDateISO(new Date('2026-07-01T20:59:00Z')), '2026-07-01');
  // Midday is unambiguous.
  assert.equal(formatDateISO(new Date('2026-12-27T10:00:00Z')), '2026-12-27');
});

test('QA27-E2 journal default entry_date + JE number year follow Cairo today', async () => {
  const { close } = await bootFresh();
  try {
    const db = getDb();
    const accounts = db.prepare(
      `SELECT id FROM chart_of_accounts WHERE property_id = 1 AND is_postable = 1 AND is_active = 1 ORDER BY id LIMIT 2`
    ).all() as Array<{ id: number }>;
    assert.equal(accounts.length, 2);
    const mgr = db.prepare(`SELECT id FROM users WHERE username = 'manager'`).get() as { id: number };
    const je = await postJournalEntry(db as never, {
      propertyId: 1,
      sourceModule: 'QA27',
      description: 'QA27 قيد اختبار تاريخ القاهرة',
      createdBy: mgr.id,
      lines: [
        { accountId: accounts[0].id, debit: 1, credit: 0 },
        { accountId: accounts[1].id, debit: 0, credit: 1 }
      ]
    });
    const row = db.prepare('SELECT entry_date, entry_number FROM journal_entries WHERE id = ?')
      .get(je.id) as { entry_date: string; entry_number: string };
    assert.equal(row.entry_date, formatDateISO());
    assert.ok(row.entry_number.startsWith(`JE-${formatDateISO().slice(0, 4)}-`),
      `JE year must match Cairo entry year: ${row.entry_number}`);
    // Cleanup the QA27 journal (test DB is deleted anyway).
    db.prepare('DELETE FROM journal_lines WHERE journal_entry_id = ?').run(je.id);
    db.prepare('DELETE FROM journal_entries WHERE id = ?').run(je.id);
  } finally { await close(); }
});

/* ---------------- 2) hashed client fingerprint ---------------- */

test('QA27-E3 sha256HexSync matches node crypto (empty/arabic/huge)', () => {
  for (const s of ['', 'abc', 'كلمة سر التسليم '.repeat(40), 'x'.repeat(300_000)]) {
    assert.equal(sha256HexSync(s), createHash('sha256').update(s).digest('hex'));
  }
});

test('QA27-E4 fingerprint is fixed-size, deterministic, body-free', () => {
  const secretBody = JSON.stringify({ outgoingPassword: 'QA27-SECRET-PW', counts: [] });
  const fp = idempotencyFingerprint('POST', '/api/shifts/9/full-handover', secretBody);
  assert.match(fp, /^h1:[0-9a-f]{64}$/);
  assert.equal(fp.length, 67);
  assert.ok(!fp.includes('QA27-SECRET-PW'));
  assert.equal(fp, idempotencyFingerprint('post', '/api/shifts/9/full-handover', secretBody));
  assert.notEqual(fp, idempotencyFingerprint('POST', '/api/shifts/9/full-handover', secretBody + ' '));
  // A huge base64-style signature body stores the same 67 chars.
  const huge = JSON.stringify({ signature: 'A'.repeat(500_000) });
  assert.equal(idempotencyFingerprint('POST', '/x', huge).length, 67);
});

test('QA27-E5 legacy raw-body pending keys migrate to hash, key preserved', () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); }
  };
  const now = Date.now();
  const body = JSON.stringify({ outgoingPassword: 'QA27-LEGACY-PW' });
  const legacyKey = `POST /api/shifts/9/full-handover ${body}`;
  savePendingIdempotencyKeys(storage, { [legacyKey]: { key: 'qa27-pending-key', at: now } });
  const loaded = loadPendingIdempotencyKeys(storage, now);
  const expected = idempotencyFingerprint('POST', '/api/shifts/9/full-handover', body);
  assert.deepEqual(Object.keys(loaded), [expected]);
  assert.equal(loaded[expected].key, 'qa27-pending-key');
  assert.ok(!JSON.stringify(loaded).includes('QA27-LEGACY-PW'));
});

test('QA27-E6 full handover keyed replay / conflict / huge body never stored raw', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await login(api, 'reception');
    const mgr = await login(api, 'manager');
    const open = await api('/api/shifts/open', {
      method: 'POST', token: rec, body: { shiftName: 'NIGHT', openingCashCounted: 18000 }
    });
    assert.equal(open.status, 201, JSON.stringify(open.json));
    const shiftId = Number((open.json.shift as { id: number }).id);
    const preview = await api(`/api/shifts/${shiftId}/handover-preview`, { token: rec });
    assert.equal(preview.status, 200, JSON.stringify(preview.json));
    const lines = (preview.json.containers as Array<{ containerId: number; expected: number }>)
      .map((c) => ({ containerId: c.containerId, counted: c.expected }));
    const fdMgr = getDb().prepare(`SELECT id FROM users WHERE username = 'fd_manager'`)
      .get() as { id: number };
    const hugeBlob = 'QA27BLOB' + 'A'.repeat(200_000);
    const body = {
      counts: lines,
      outgoingPassword: SEED_PW,
      incomingUserId: fdMgr.id,
      incomingPassword: SEED_PW,
      signatureBlob: hugeBlob
    };
    const key = 'qa27-handover-key-1';
    const first = await api(`/api/shifts/${shiftId}/full-handover`, {
      method: 'POST', token: rec, body, headers: { 'Idempotency-Key': key }
    });
    assert.equal(first.status, 201, JSON.stringify(first.json).slice(0, 400));
    // Same key + same body: replay, no second handover.
    const replay = await api(`/api/shifts/${shiftId}/full-handover`, {
      method: 'POST', token: rec, body, headers: { 'Idempotency-Key': key }
    });
    assert.equal(replay.status, 201);
    assert.deepEqual(replay.json, first.json);
    const count = getDb().prepare('SELECT COUNT(*) AS c FROM shift_handover_snapshots WHERE shift_id = ?')
      .get(shiftId) as { c: number };
    assert.equal(count.c, 1);
    // Same key + different body: Arabic conflict, nothing executed.
    const conflict = await api(`/api/shifts/${shiftId}/full-handover`, {
      method: 'POST', token: rec,
      body: { ...body, notes: 'QA27 different' },
      headers: { 'Idempotency-Key': key }
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.error, 'IDEMPOTENCY_CONFLICT');
    assert.match(String(conflict.json.message), /[\u0600-\u06FF]/);
    // Server table: hash only — neither the huge blob nor passwords raw.
    const stored = getDb().prepare(
      `SELECT request_hash, response_json FROM idempotency_keys WHERE idem_key = ?`
    ).get(key) as { request_hash: string; response_json: string };
    assert.match(stored.request_hash, /^[0-9a-f]{64}$/);
    assert.ok(!stored.response_json.includes('QA27BLOB'));
    assert.ok(!stored.response_json.includes(SEED_PW));
    assert.ok(stored.response_json.length < 100_000,
      `response_json must not carry the 200KB blob: ${stored.response_json.length}`);
    void mgr;
  } finally { await close(); }
});

/* ---------------- 3) cross-instance restore gate ---------------- */

test('QA27-E7 gate claim is exclusive, renew/release/expiry-steal work', async () => {
  const { close } = await bootFresh();
  try {
    const db = getDb() as never;
    assert.equal(await claimRestoreGate(db, 'qa27-instance-a'), true);
    assert.equal(await claimRestoreGate(db, 'qa27-instance-b'), false);
    assert.equal(await renewRestoreGate(db, 'qa27-instance-b'), false);
    assert.equal(await renewRestoreGate(db, 'qa27-instance-a'), true);
    // Expired lease (crashed holder) can be stolen.
    const later = new Date(Date.now() + 11 * 60 * 1000);
    assert.equal(await claimRestoreGate(db, 'qa27-instance-b', later), true);
    assert.equal(await claimRestoreGate(db, 'qa27-instance-a', later), false);
    await releaseRestoreGate(db, 'qa27-instance-a'); // not holder: no-op
    assert.equal(await claimRestoreGate(db, 'qa27-instance-a', later), false);
    await releaseRestoreGate(db, 'qa27-instance-b');
    assert.equal(await claimRestoreGate(db, 'qa27-instance-a', later), true);
    await releaseRestoreGate(db, 'qa27-instance-a');
    assert.ok((BACKUP_EXCLUDED_TABLES as readonly string[]).includes('restore_gate'));
  } finally { await close(); }
});

test('QA27-E8 two concurrent gate holders: exactly one runs', async () => {
  const { close } = await bootFresh();
  try {
    const db = getDb() as never;
    let ran = 0;
    const slow = async () => {
      ran += 1;
      await new Promise((r) => setTimeout(r, 150));
      return 'done';
    };
    const [a, b] = await Promise.all([
      withCrossInstanceRestoreGate(db, slow),
      withCrossInstanceRestoreGate(db, slow)
    ]);
    assert.equal([a, b].filter((x) => x.acquired).length, 1);
    assert.equal(ran, 1);
    // Gate is free afterwards.
    const c = await withCrossInstanceRestoreGate(db, async () => 'again');
    assert.deepEqual(c, { acquired: true, value: 'again' });
  } finally { await close(); }
});

test('QA27-E9 restore route refuses fast while another instance holds the gate', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await login(api, 'manager');
    const created = await api('/api/admin/backups', { method: 'POST', token: mgr, body: {} });
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.json).slice(0, 300));
    const backupId = Number(
      (created.json.backup as { id?: number } | undefined)?.id ?? created.json.id
    );
    assert.ok(backupId > 0, JSON.stringify(created.json).slice(0, 300));
    // Another instance is mid-restore.
    assert.equal(await claimRestoreGate(getDb() as never, 'qa27-other-instance'), true);
    const refused = await api(`/api/admin/backups/${backupId}/restore`, {
      method: 'POST', token: mgr, body: { confirmText: 'استعادة' }
    });
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.error, 'RESTORE_IN_PROGRESS');
    assert.match(String(refused.json.message), /[\u0600-\u06FF]/);
    await releaseRestoreGate(getDb() as never, 'qa27-other-instance');
    // Gate row must not leak into the snapshot table set.
    const gateRows = getDb().prepare('SELECT COUNT(*) AS c FROM restore_gate').get() as { c: number };
    assert.equal(gateRows.c, 0);
  } finally { await close(); }
});
