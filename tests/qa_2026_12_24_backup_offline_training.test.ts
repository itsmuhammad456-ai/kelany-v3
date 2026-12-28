// جولة تعجيزية 2026-12-24 — نسخ احتياطي/استعادة + عدم اتصال + وضع تدريب.
// Adversarial round ordered by Muhammad: corrupt/tampered/missing/extra
// tables, concurrent restores & writes, offline replay x10, room
// conflicts both orders, garbage ops, closed-day ops, training escape
// via direct API / path tricks / concurrent ops. Local test data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import {
  BackupError, parseAndValidateSnapshot, snapshotChecksum
} from '../server/services/backupService.ts';
import {
  OfflineQueue, memoryAdapter, classifySyncError, offlineKindFor, type OfflineOp
} from '../src/lib/offlineQueue.ts';
import { applyTrainingOp, seedTrainingState } from '../server/services/trainingService.ts';

process.env.KELANY_DISABLE_PUSH_DRAIN = '1';
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.DATABASE_URL;

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; port: number; uploadDir: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-qa24-bot-${Date.now()}-${bootN}.db`);
  const uploadDir = path.resolve(`./data/kelany-qa24-bot-uploads-${Date.now()}-${bootN}`);
  process.env.KELANY_UPLOAD_DIR = uploadDir;
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`, port, uploadDir,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await closeDatabase();
      for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(dbPath + s); } catch { /* ignore */ } }
      fs.rmSync(uploadDir, { recursive: true, force: true });
    }
  };
}

async function call(baseUrl: string, token: string | null, method: string, p: string,
  body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, json };
}
async function login(baseUrl: string, username: string): Promise<string> {
  const r = await call(baseUrl, null, 'POST', '/api/auth/login', { username, password: 'Kelany@2026' });
  assert.equal(r.status, 200, `login ${username}: ${JSON.stringify(r.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await call(baseUrl, String(r.json.token), 'POST', '/api/shifts/open', { shiftName: 'MORNING', openingCashCounted: 0 });
  return r.json.token;
}
/** Raw HTTP request — path sent verbatim (no URL normalisation). */
function raw(port: number, method: string, rawPath: string, token: string, body: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body ?? {});
    const req = http.request({
      host: '127.0.0.1', port, method, path: rawPath,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: `Bearer ${token}` }
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json: any = {};
        try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
        resolve({ status: res.statusCode || 0, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}
const cnt = async (table: string): Promise<number> =>
  Number(((await getDb().prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()) as any).c);

/* ================= backup: pure validation ================= */

function snap(tables: Record<string, { columns: string[]; rows: unknown[][] }>, extra: Record<string, unknown> = {}): string {
  const counts: Record<string, number> = {};
  let rowCount = 0;
  for (const [k, v] of Object.entries(tables)) { counts[k] = v.rows.length; rowCount += v.rows.length; }
  return JSON.stringify({
    format: 'kelany-backup', version: 1, createdAt: new Date().toISOString(), propertyId: 1,
    dialect: 'sqlite', excludedTables: ['backups', 'backup_payloads', 'user_sessions'],
    tableCount: Object.keys(tables).length, rowCount, counts, tables,
    checksum: snapshotChecksum(tables as any), ...extra
  });
}

test('backup parse: empty/garbage/wrong-version/injected snapshots are all refused', () => {
  const good = { properties: { columns: ['id', 'name_ar'], rows: [[1, 'فندق اختبار']] } };
  assert.equal(parseAndValidateSnapshot(snap(good)).rowCount, 1);
  const bad: Array<[string, string]> = [
    ['empty string', ''],
    ['not json', 'هذا ليس JSON'],
    ['json array', '[]'],
    ['json null', 'null'],
    ['empty tables (wipe-by-restore)', snap({})],
    ['version 0 (older)', snap(good, { version: 0 })],
    ['version 2 (newer)', snap(good, { version: 2 })],
    ['version string', snap(good, { version: '1' })],
    ['counts omitted', (() => { const o = JSON.parse(snap(good)); delete o.counts; return JSON.stringify(o); })()],
    ['counts extra table', (() => { const o = JSON.parse(snap(good)); o.counts.evil = 0; return JSON.stringify(o); })()],
    ['tableCount lies', snap(good, { tableCount: 99 })],
    ['rowCount omitted', (() => { const o = JSON.parse(snap(good)); delete o.rowCount; return JSON.stringify(o); })()],
    ['propertyId missing', (() => { const o = JSON.parse(snap(good)); delete o.propertyId; return JSON.stringify(o); })()],
    ['propertyId zero', snap(good, { propertyId: 0 })],
    ['duplicate columns', snap({ properties: { columns: ['id', 'id'], rows: [[1, 1]] } })],
    ['zero columns', snap({ properties: { columns: [], rows: [[]] } })],
    ['excluded user_sessions injected', snap({ ...good, user_sessions: { columns: ['id', 'token'], rows: [[1, 'x']] } })],
    ['excluded backups injected', snap({ ...good, backups: { columns: ['id'], rows: [[1]] } })],
    ['nested array cell', snap({ properties: { columns: ['id', 'name_ar'], rows: [[1, ['a']]] } })],
    ['nested object cell', snap({ properties: { columns: ['id', 'name_ar'], rows: [[1, { a: 1 }]] } })],
    ['injection table name', snap({ 'properties; DROP TABLE users': { columns: ['id'], rows: [[1]] } })],
    ['injection column name', snap({ properties: { columns: ['id) VALUES (1); --'], rows: [[1]] } })],
    ['__proto__ table', snap(JSON.parse('{"__proto__":{"columns":["id"],"rows":[[1]]}}'))],
    ['amount edited, checksum NOT fixed', (() => {
      const o = JSON.parse(snap({ payments: { columns: ['id', 'amount'], rows: [[1, 100]] } }));
      o.tables.payments.rows[0][1] = 999999; return JSON.stringify(o);
    })()]
  ];
  for (const [label, payload] of bad) {
    assert.throws(() => parseAndValidateSnapshot(payload),
      (e: unknown) => e instanceof BackupError, label);
  }
  // Giant-but-valid structure still parses (no artificial cap breaking real hotels).
  const many = { t: { columns: ['id'], rows: Array.from({ length: 5000 }, (_, i) => [i]) } };
  assert.equal(parseAndValidateSnapshot(snap(many)).rowCount, 5000);
});

/* ================= offline queue: pure ================= */

const bkBody = (roomId: number) => JSON.stringify({
  primaryGuestId: 1, currency: 'EGP',
  stays: [{ roomId, checkInDate: '2027-06-10', checkOutDate: '2027-06-12', adults: 1 }]
});
const payBody = (bookingId: number, amount: number) => JSON.stringify({
  bookingId, parts: [{ currency: 'EGP', originalAmount: amount, paymentMethod: 'CASH', containerId: 1 }]
});

test('offline: concurrent enqueue x20 loses nothing; garbage cannot enter the queue', async () => {
  const q = new OfflineQueue(memoryAdapter());
  await Promise.all(Array.from({ length: 20 }, (_, i) =>
    q.enqueue({ id: `cc-${i}`, kind: 'booking', method: 'POST', path: '/api/reservations/bookings', body: bkBody(i + 1), now: i })));
  assert.equal((await q.list()).length, 20, 'concurrent enqueue dropped ops');
  await assert.rejects(q.enqueue({ id: 'g1', kind: 'booking', method: 'POST', path: '/api/reservations/bookings', body: 'not-json{' }), /./);
  await assert.rejects(q.enqueue({ id: 'g2', kind: 'payment', method: 'POST', path: '/api/reservations/bookings', body: bkBody(1) }), /./);
  await assert.rejects(q.enqueue({ id: '', kind: 'booking', method: 'POST', path: '/api/reservations/bookings', body: bkBody(1) }), /./);
  await assert.rejects(q.enqueue({ id: 'g3', kind: 'booking', method: 'DELETE', path: '/api/reservations/bookings', body: bkBody(1) }), /./);
  assert.equal((await q.list()).length, 20);
  // Checkout/check-in/expense are never queueable (order inversion impossible by design).
  assert.equal(offlineKindFor('POST', '/api/reservations/stays/5/check-out'), null);
  assert.equal(offlineKindFor('POST', '/api/reservations/stays/5/check-in'), null);
  assert.equal(offlineKindFor('POST', '/api/expenses'), null);
});

test('offline: 401/403/408/429 stop-and-retry (never instant-failed), garbage op does not sink the queue', async () => {
  assert.equal(classifySyncError(401, ''), 'retry');
  assert.equal(classifySyncError(403, 'TRAINING_MODE_ACTIVE'), 'retry');
  assert.equal(classifySyncError(408, ''), 'retry');
  assert.equal(classifySyncError(429, ''), 'retry');
  assert.equal(classifySyncError(409, 'DAY_CLOSED'), 'conflict');
  assert.equal(classifySyncError(400, 'VALIDATION_ERROR'), 'failed');

  // Legacy garbage op sitting between two valid ops.
  const garbage = { id: 'garbage', kind: 'booking', method: 'POST', path: '/api/reservations/bookings',
    body: '{{{', labelAr: 'قمامة', createdAt: 2, attempts: 0, status: 'queued' } as unknown as OfflineOp;
  const q = new OfflineQueue(memoryAdapter([garbage]));
  await q.enqueue({ id: 'ok-1', kind: 'booking', method: 'POST', path: '/api/reservations/bookings', body: bkBody(1), now: 1 });
  await q.enqueue({ id: 'ok-2', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 100), now: 3 });
  const sent: string[] = [];
  const s = await q.sync(async (op) => {
    JSON.parse(op.body); // server-side JSON parse explodes on garbage
    sent.push(op.id);
    return {};
  });
  assert.deepEqual(sent, ['ok-1', 'ok-2'], 'valid ops around garbage must sync');
  assert.equal(s.synced, 2);
  const left = await q.list();
  assert.equal(left.length, 1);
  assert.equal(left[0].id, 'garbage');
  assert.equal(left[0].status, 'failed', 'garbage kept visible for a human, not dropped, not blocking');

  // 401 (session expired while offline): stop at head, nothing marked failed.
  const q2 = new OfflineQueue(memoryAdapter());
  await q2.enqueue({ id: 'a', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 10), now: 1 });
  await q2.enqueue({ id: 'b', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 20), now: 2 });
  let calls = 0;
  const s2 = await q2.sync(async () => { calls++; throw { status: 401, code: 'UNAUTHORIZED', message: 'انتهت الجلسة' }; }, () => 1000);
  assert.equal(calls, 1);
  assert.equal(s2.failed, 0);
  assert.ok((await q2.list()).every((o) => o.status === 'queued'));
});

test('offline: permanently-500 head op dead-letters after bounded attempts, queue behind it flows', async () => {
  const stuck = { id: 'stuck', kind: 'payment', method: 'POST', path: '/api/payments/split',
    body: payBody(1, 10), labelAr: 'دفعة عالقة', createdAt: 1, attempts: 9, status: 'queued' } as unknown as OfflineOp;
  const q = new OfflineQueue(memoryAdapter([stuck]));
  await q.enqueue({ id: 'behind', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 20), now: 2 });
  const s = await q.sync(async (op) => {
    if (op.id === 'stuck') throw { status: 500, code: 'SERVER_ERROR', message: 'خطأ خادم دائم' };
    return {};
  }, () => 5000);
  assert.equal(s.synced, 1, 'op behind the poisoned head must sync');
  const left = await q.list();
  assert.equal(left.length, 1);
  assert.equal(left[0].status, 'failed');
  assert.match(left[0].errorAr || '', /خطأ خادم/);
});

/* ================= training state machine ================= */

test('training state: sub-piastre amounts, giant guest name, unbounded log are refused/capped', () => {
  const s = seedTrainingState();
  assert.throws(() => applyTrainingOp(s, { op: 'pay', bookingId: 1, amount: 0.001 }), /./);
  assert.throws(() => applyTrainingOp(s, { op: 'pay', bookingId: 1, amount: 0.004 }), /./);
  assert.throws(() => applyTrainingOp(s, { op: 'advance', employeeId: 1, amount: 0.001 }), /./);
  assert.equal(s.cashbox.balance, 5000, 'zero-value ops must not move the fake cashbox');
  assert.throws(() => applyTrainingOp(s, { op: 'book', guestName: 'س'.repeat(5000), roomId: 3, nights: 1 }), /./);
  s.log = Array.from({ length: 500 }, (_, i) => `سجل ${i}`);
  applyTrainingOp(s, { op: 'clean', roomId: 6 });
  assert.ok(s.log.length <= 101, `log capped, got ${s.log.length}`);
});

/* ================= backup: server ================= */

function findBackupFile(uploadDir: string, fileName: string): string {
  const stack = [uploadDir];
  while (stack.length) {
    const dir = stack.pop()!;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name === fileName) return p;
    }
  }
  throw new Error(`backup file ${fileName} not found under ${uploadDir}`);
}

test('backup server: tamper+recomputed checksum, non-manager download/delete/settings, missing/extra tables, pre-restore round-trip', async () => {
  const { baseUrl, uploadDir, close } = await bootFresh();
  try {
    const db = getDb();
    let manager = await login(baseUrl, 'manager');
    const created = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const id = created.json.backup.id;
    const fileName = created.json.backup.fileName;
    const filePath = findBackupFile(uploadDir, fileName);
    const originalPayload = fs.readFileSync(filePath, 'utf8');

    // 1) Edit a value AND fix the checksum: metadata row must catch it.
    const tampered = JSON.parse(originalPayload);
    const nameIdx = tampered.tables.properties.columns.indexOf('name_ar');
    tampered.tables.properties.rows[0][nameIdx] = 'اسم معدّل يدويًا';
    tampered.checksum = snapshotChecksum(tampered.tables);
    fs.writeFileSync(filePath, JSON.stringify(tampered));
    const drill = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/drill`, {});
    assert.equal(drill.status, 400, `tampered+rechecksummed drill: ${JSON.stringify(drill.json)}`);
    const dl = await call(baseUrl, manager, 'GET', `/api/admin/backups/${id}/download`);
    assert.equal(dl.status, 400);
    const restoreTampered = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' });
    assert.equal(restoreTampered.status, 400);
    const propName = ((await db.prepare('SELECT name_ar FROM properties WHERE id = 1').get()) as any).name_ar;
    assert.notEqual(propName, 'اسم معدّل يدويًا');
    fs.writeFileSync(filePath, originalPayload);

    // 2) Permission holder who is NOT a manager: list yes, download/delete/settings/restore NO.
    const perm = (await db.prepare(`SELECT id FROM permissions WHERE code = 'admin.settings'`).get()) as any;
    const fdRole = (await db.prepare(`SELECT id FROM roles WHERE code = 'FRONT_DESK_MANAGER'`).get()) as any;
    await db.prepare('INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(fdRole.id, perm.id);
    const fd = await login(baseUrl, 'fd_manager');
    assert.equal((await call(baseUrl, fd, 'GET', '/api/admin/backups')).status, 200);
    assert.equal((await call(baseUrl, fd, 'GET', `/api/admin/backups/${id}/download`)).status, 403, 'password hashes download');
    assert.equal((await call(baseUrl, fd, 'DELETE', `/api/admin/backups/${id}`)).status, 403, 'delete safety copies');
    assert.equal((await call(baseUrl, fd, 'PUT', '/api/admin/backups/settings', { autoEnabled: false })).status, 403, 'disable auto backup');
    assert.equal((await call(baseUrl, fd, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' })).status, 403);
    // Every other role: no list at all.
    for (const u of ['reception', 'accountant', 'treasurer', 'housekeeping', 'buffet', 'hr']) {
      const t = await login(baseUrl, u);
      assert.equal((await call(baseUrl, t, 'GET', '/api/admin/backups')).status, 403, u);
      assert.equal((await call(baseUrl, t, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' })).status, 403, u);
    }

    // 3) Extra injected table (metadata fixed to match = "older/other" snapshot):
    //    restore succeeds, table NOT created, reported as skipped.
    const extra = JSON.parse(originalPayload);
    extra.tables.evil_injected = { columns: ['id'], rows: [[1]] };
    extra.counts.evil_injected = 1;
    extra.tableCount += 1; extra.rowCount += 1;
    extra.checksum = snapshotChecksum(extra.tables);
    fs.writeFileSync(filePath, JSON.stringify(extra));
    await db.prepare('UPDATE backups SET checksum = ?, table_count = ?, row_count = ? WHERE id = ?')
      .run(extra.checksum, extra.tableCount, extra.rowCount, id);
    await db.prepare('UPDATE properties SET name_ar = ? WHERE id = 1').run('اسم قبل الاستعادة — اختبار');
    let r = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok(r.json.restored.skippedTables.includes('evil_injected'), JSON.stringify(r.json.restored));
    const evil = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='evil_injected'`).get();
    assert.equal(evil, undefined, 'injected table must never be created');
    const preRestoreId = r.json.preRestoreBackupId;
    manager = await login(baseUrl, 'manager'); // sessions cleared

    // 4) Pre-restore safety snapshot is REALLY restorable (round-trip back).
    r = await call(baseUrl, manager, 'POST', `/api/admin/backups/${preRestoreId}/restore`, { confirmText: 'استعادة' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(((await db.prepare('SELECT name_ar FROM properties WHERE id = 1').get()) as any).name_ar,
      'اسم قبل الاستعادة — اختبار', 'pre-restore snapshot must bring the pre-restore data back');
    manager = await login(baseUrl, 'manager');

    // 5) Missing CORE table (payments) with fixed metadata: refused, nothing changes.
    const missing = JSON.parse(originalPayload);
    delete missing.tables.payments;
    missing.rowCount -= missing.counts.payments;
    delete missing.counts.payments;
    missing.tableCount -= 1;
    missing.checksum = snapshotChecksum(missing.tables);
    fs.writeFileSync(filePath, JSON.stringify(missing));
    await db.prepare('UPDATE backups SET checksum = ?, table_count = ?, row_count = ? WHERE id = ?')
      .run(missing.checksum, missing.tableCount, missing.rowCount, id);
    const paymentsBefore = await cnt('payments');
    r = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' });
    assert.ok(r.status >= 400, `missing core table restore: ${r.status} ${JSON.stringify(r.json)}`);
    assert.match(String(r.json.message), /payments|ناقص/);
    assert.equal(await cnt('payments'), paymentsBefore);
    assert.equal(((await db.prepare('SELECT name_ar FROM properties WHERE id = 1').get()) as any).name_ar,
      'اسم قبل الاستعادة — اختبار', 'refused restore changed nothing');

    // 6) Missing NON-core table (training_workspaces, added later):
    //    restore proceeds, that table is emptied (snapshot-time truth) and reported.
    const missing2 = JSON.parse(originalPayload);
    const twRows = missing2.counts.training_workspaces || 0;
    delete missing2.tables.training_workspaces;
    delete missing2.counts.training_workspaces;
    missing2.tableCount -= 1; missing2.rowCount -= twRows;
    missing2.checksum = snapshotChecksum(missing2.tables);
    fs.writeFileSync(filePath, JSON.stringify(missing2));
    await db.prepare('UPDATE backups SET checksum = ?, table_count = ?, row_count = ? WHERE id = ?')
      .run(missing2.checksum, missing2.tableCount, missing2.rowCount, id);
    const recId = Number(((await db.prepare(`SELECT id FROM users WHERE username='reception'`).get()) as any).id);
    await db.prepare(`INSERT INTO training_workspaces (property_id, user_id, status, state_json) VALUES (1, ?, 'ACTIVE', '{}')
      ON CONFLICT(user_id) DO UPDATE SET status='ACTIVE'`).run(recId);
    r = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok((r.json.restored.missingTablesCleared || []).includes('training_workspaces'),
      `missing table reported: ${JSON.stringify(r.json.restored)}`);
    assert.equal(await cnt('training_workspaces'), 0, 'table absent from snapshot is emptied, not left as Frankenstein data');
  } finally { await close(); }
});

test('backup server: concurrent manual backups get distinct files; concurrent double restore stays consistent', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    let manager = await login(baseUrl, 'manager');
    const creates = await Promise.all(Array.from({ length: 5 }, () =>
      call(baseUrl, manager, 'POST', '/api/admin/backups', {})));
    for (const c of creates) assert.equal(c.status, 201, JSON.stringify(c.json));
    const names = creates.map((c) => c.json.backup.fileName);
    assert.equal(new Set(names).size, 5, `same-second backups overwrote each other: ${names.join(', ')}`);
    // Each one independently downloadable + valid.
    for (const c of creates) {
      const dl = await fetch(`${baseUrl}/api/admin/backups/${c.json.backup.id}/download`,
        { headers: { Authorization: `Bearer ${manager}` } });
      assert.equal(dl.status, 200);
      parseAndValidateSnapshot(await dl.text());
    }
    // Heavy concurrent writes while a backup is taken: snapshot must be
    // internally consistent (every booking guest exists inside it).
    const writes = Array.from({ length: 30 }, (_, i) =>
      db.prepare(`INSERT INTO hotel_settings (property_id, setting_key, setting_value) VALUES (1, ?, ?)
        ON CONFLICT(property_id, setting_key) DO UPDATE SET setting_value = excluded.setting_value`)
        .run(`qa24_heavy_${i}`, String(i)));
    const [heavy] = await Promise.all([call(baseUrl, manager, 'POST', '/api/admin/backups', {}), ...writes]);
    assert.equal(heavy.status, 201, JSON.stringify(heavy.json));
    assert.equal(heavy.json.drill.ok, true);

    // Double restore, same moment, same backup.
    const target = creates[0].json.backup.id;
    await db.prepare('UPDATE properties SET name_ar = ? WHERE id = 1').run('اسم سيختفي — اختبار');
    const both = await Promise.all([0, 1].map(() =>
      call(baseUrl, manager, 'POST', `/api/admin/backups/${target}/restore`, { confirmText: 'استعادة' })));
    // One restore wins; the twin either also completes (auth passed
    // before sessions were cleared) or is refused 401 — never a 500,
    // never a half-restored database.
    assert.ok(both.some((x) => x.status === 200), JSON.stringify(both.map((x) => x.status)));
    assert.ok(both.every((x) => x.status === 200 || x.status === 401),
      JSON.stringify(both.map((x) => x.status)));
    const name = ((await db.prepare('SELECT name_ar FROM properties WHERE id = 1').get()) as any).name_ar;
    assert.notEqual(name, 'اسم سيختفي — اختبار');
    manager = await login(baseUrl, 'manager');
    assert.equal((await call(baseUrl, manager, 'GET', '/api/admin/backups')).status, 200);
    // Backup list itself survived both restores (never wiped by restore).
    assert.ok((await cnt('backups')) >= 5 + 2);
  } finally { await close(); }
});

/* ================= offline: real server ================= */

test('offline server: replay x10 booking+payment, cross-user sync, room conflict, garbage middle, closed day', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const reception = await login(baseUrl, 'reception');
    const manager = await login(baseUrl, 'manager');
    const rooms = (await db.prepare('SELECT id FROM rooms ORDER BY id LIMIT 4').all()) as Array<{ id: number }>;
    const containerId = Number(((await db.prepare('SELECT id FROM cash_containers ORDER BY id LIMIT 1').get()) as any).id);

    // Booking replayed 10x (5 concurrent + 5 sequential): exactly one booking.
    const bk = { primaryGuestId: 1, currency: 'EGP',
      stays: [{ roomId: rooms[0].id, checkInDate: '2027-06-10', checkOutDate: '2027-06-12', adults: 1 }] };
    const bkBefore = await cnt('bookings');
    const conc = await Promise.all(Array.from({ length: 5 }, () =>
      call(baseUrl, reception, 'POST', '/api/reservations/bookings', bk, { 'Idempotency-Key': 'qa24-bk-1' })));
    const seq: any[] = [];
    for (let i = 0; i < 5; i++) {
      seq.push(await call(baseUrl, reception, 'POST', '/api/reservations/bookings', bk, { 'Idempotency-Key': 'qa24-bk-1' }));
    }
    const bookingIds = new Set([...conc, ...seq].map((x) => x.json.bookingId));
    assert.ok([...conc, ...seq].every((x) => x.status === 201), JSON.stringify([...conc, ...seq].map((x) => x.status)));
    assert.equal(bookingIds.size, 1);
    assert.equal((await cnt('bookings')) - bkBefore, 1);
    const bookingId = [...bookingIds][0];

    // Payment replayed 10x: exactly one payment; same key + other amount = 409.
    const pay = { bookingId, parts: [{ currency: 'EGP', originalAmount: 300, paymentMethod: 'CASH', containerId }] };
    const payBefore = await cnt('payments');
    for (let i = 0; i < 10; i++) {
      const r = await call(baseUrl, reception, 'POST', '/api/payments/split', pay, { 'Idempotency-Key': 'qa24-pay-1' });
      assert.equal(r.status, 201, JSON.stringify(r.json));
    }
    assert.equal((await cnt('payments')) - payBefore, 1, 'payment duplicated on replay');
    const conflictKey = await call(baseUrl, reception, 'POST', '/api/payments/split',
      { bookingId, parts: [{ currency: 'EGP', originalAmount: 999, paymentMethod: 'CASH', containerId }] },
      { 'Idempotency-Key': 'qa24-pay-1' });
    assert.equal(conflictKey.status, 409);
    assert.equal((await cnt('payments')) - payBefore, 1);

    // Shift change: ANOTHER user syncs the same queued op (same key+payload).
    // It already executed under reception — must replay, never double-pay.
    const cross = await call(baseUrl, manager, 'POST', '/api/payments/split', pay, { 'Idempotency-Key': 'qa24-pay-1' });
    assert.equal(cross.status, 201, JSON.stringify(cross.json));
    assert.equal((await cnt('payments')) - payBefore, 1, 'cross-user sync double-paid');

    // Room conflict both orders, through the real queue + real sender.
    const sender = (token: string) => async (op: OfflineOp) => {
      const r = await call(baseUrl, token, op.method, op.path.replace('/api', '/api'),
        JSON.parse(op.body), { 'Idempotency-Key': op.id });
      if (r.status >= 400) throw { status: r.status, code: r.json.error, message: r.json.message };
      return r.json;
    };
    // Online first, offline second (same room/dates): conflict kept, later op syncs.
    const online = await call(baseUrl, reception, 'POST', '/api/reservations/bookings',
      { primaryGuestId: 1, currency: 'EGP', stays: [{ roomId: rooms[1].id, checkInDate: '2027-07-01', checkOutDate: '2027-07-03', adults: 1 }] });
    assert.equal(online.status, 201, JSON.stringify(online.json));
    const q = new OfflineQueue(memoryAdapter());
    await q.enqueue({ id: 'qa24-conflict', kind: 'booking', method: 'POST', path: '/api/reservations/bookings',
      body: JSON.stringify({ primaryGuestId: 1, currency: 'EGP', stays: [{ roomId: rooms[1].id, checkInDate: '2027-07-02', checkOutDate: '2027-07-04', adults: 1 }] }), now: 1 });
    await q.enqueue({ id: 'qa24-after-conflict', kind: 'payment', method: 'POST', path: '/api/payments/split',
      body: JSON.stringify({ bookingId, parts: [{ currency: 'EGP', originalAmount: 50, paymentMethod: 'CASH', containerId }] }), now: 2 });
    // Garbage in the middle: payment for a booking that does not exist.
    await q.enqueue({ id: 'qa24-garbage-pay', kind: 'payment', method: 'POST', path: '/api/payments/split',
      body: JSON.stringify({ bookingId: 999999, parts: [{ currency: 'EGP', originalAmount: 50, paymentMethod: 'CASH', containerId }] }), now: 3 });
    await q.enqueue({ id: 'qa24-last', kind: 'booking', method: 'POST', path: '/api/reservations/bookings',
      body: JSON.stringify({ primaryGuestId: 1, currency: 'EGP', stays: [{ roomId: rooms[2].id, checkInDate: '2027-07-01', checkOutDate: '2027-07-02', adults: 1 }] }), now: 4 });
    const payMid = await cnt('payments');
    const s = await q.sync(sender(reception));
    assert.equal(s.synced, 2, JSON.stringify(s));
    assert.equal(s.conflicts, 1);
    assert.equal(s.failed, 1);
    assert.equal((await cnt('payments')) - payMid, 1);
    const left = await q.list();
    assert.deepEqual(left.map((o) => [o.id, o.status]),
      [['qa24-conflict', 'conflict'], ['qa24-garbage-pay', 'failed']]);
    assert.ok(left.every((o) => (o.errorAr || '').length > 3), 'Arabic reason kept on both');

    // Closed day: night audit closed through today -> queued payment is
    // refused DAY_CLOSED and kept as conflict for a human, never lost.
    const today = new Date().toISOString().slice(0, 10);
    await db.prepare(`INSERT INTO night_audits (property_id, audit_date, status) VALUES (1, ?, 'CLOSED')`).run(today);
    const q2 = new OfflineQueue(memoryAdapter());
    await q2.enqueue({ id: 'qa24-closed-day', kind: 'payment', method: 'POST', path: '/api/payments/split',
      body: JSON.stringify({ bookingId, parts: [{ currency: 'EGP', originalAmount: 25, paymentMethod: 'CASH', containerId }] }), now: 1 });
    const payClosed = await cnt('payments');
    const s2 = await q2.sync(sender(reception));
    assert.equal(s2.synced, 0);
    assert.equal(await cnt('payments'), payClosed, 'closed-day payment must not land');
    const left2 = await q2.list();
    assert.equal(left2.length, 1);
    assert.equal(left2[0].status, 'conflict');
    assert.match(left2[0].errorAr || '', /مقفول/);
    await db.prepare(`DELETE FROM night_audits WHERE audit_date = ?`).run(today);
    // Manager reopened (row gone here): human requeue -> syncs exactly once.
    await q2.requeue('qa24-closed-day');
    const s3 = await q2.sync(sender(reception));
    assert.equal(s3.synced, 1);
    assert.equal((await cnt('payments')) - payClosed, 1);
  } finally { await close(); }
});

/* ================= training: escape attempts ================= */

test('training escape: direct API, path tricks, money/approval/delete routes, concurrent ops, cross-property', async () => {
  const { baseUrl, port, close } = await bootFresh();
  try {
    const db = getDb();
    const manager = await login(baseUrl, 'manager');
    const reception = await login(baseUrl, 'reception');
    const receptionId = Number(((await db.prepare(`SELECT id FROM users WHERE username='reception'`).get()) as any).id);
    let r = await call(baseUrl, manager, 'POST', '/api/training/enable', { userId: receptionId });
    assert.equal(r.status, 200, JSON.stringify(r.json));

    const guestsBefore = await cnt('guests');
    const paymentsBefore = await cnt('payments');
    const bookingsBefore = await cnt('bookings');

    // Direct real writes, no training header involved at all.
    const attempts: Array<[string, string, unknown]> = [
      ['POST', '/api/guests', { fullNameAr: 'هروب تدريب' }],
      ['POST', '/api/reservations/bookings', { primaryGuestId: 1, stays: [{ roomId: 1, checkInDate: '2027-06-10', checkOutDate: '2027-06-11', adults: 1 }] }],
      ['POST', '/api/payments/split', { bookingId: 1, parts: [{ currency: 'EGP', originalAmount: 10, paymentMethod: 'CASH', containerId: 1 }] }],
      ['POST', '/api/expenses', { amount: 10 }],
      ['DELETE', '/api/admin/backups/1', undefined],
      ['PUT', '/api/admin/backups/settings', { autoEnabled: false }],
      ['POST', '/api/approvals/1/decide', { decision: 'APPROVED', reason: 'x' }],
      ['POST', '/api/training/enable', { userId: receptionId }] // trainee cannot self-manage via manager route? (own id)
    ];
    for (const [m, p, b] of attempts) {
      const res = await call(baseUrl, reception, m, p, b);
      assert.ok(res.status === 403 || res.status === 404, `${m} ${p} -> ${res.status} ${JSON.stringify(res.json)}`);
    }
    // Path tricks (raw, un-normalised): prefix confusion must not reach real handlers.
    for (const p of [
      '/api/training/../guests', '/api/auth/../guests', '/api/training%2f..%2fguests',
      '/api/%74raining/../guests', '/api//guests', '/api/guests/', '/API/guests',
      '/api/training/..;/guests', '/api/auth/login/../guests'
    ]) {
      const res = await raw(port, 'POST', p, reception, { fullNameAr: 'هروب مسار' });
      assert.ok(res.status >= 400, `${p} -> ${res.status} ${JSON.stringify(res.json)}`);
    }
    assert.equal(await cnt('guests'), guestsBefore, 'training escape created a real guest');
    assert.equal(await cnt('payments'), paymentsBefore);
    assert.equal(await cnt('bookings'), bookingsBefore);

    // Reads of real data stay open BY DESIGN (guard comment) — recorded as
    // a Muhammad decision/risk in the report, asserted here so any change is visible.
    const readGuests = await call(baseUrl, reception, 'GET', '/api/guests');
    assert.equal(readGuests.status, 200, 'DESIGN: trainee reads are open (UI hides them) — decision for Muhammad');

    // Concurrent training ops: 10 x pay 10 on booking 1 (due 800) — no lost update.
    const pays = await Promise.all(Array.from({ length: 10 }, () =>
      call(baseUrl, reception, 'POST', '/api/training/op', { op: 'pay', bookingId: 1, amount: 10 })));
    assert.ok(pays.every((x) => x.status === 200), JSON.stringify(pays.map((x) => x.status)));
    const me = await call(baseUrl, reception, 'GET', '/api/training/me');
    assert.equal(me.json.state.bookings[0].paid, 900, `paid=${me.json.state.bookings[0].paid} (800 seed + 10x10)`);
    assert.equal(me.json.state.cashbox.balance, 5100);
    assert.equal(await cnt('payments'), paymentsBefore, 'training money leaked into real payments');

    // Cross-property: manager of property 1 must not reset/exit a user of property 2.
    await db.prepare(`INSERT INTO properties (code, name_ar, name_en) VALUES ('QA24-2', 'فندق اختبار ثانٍ', 'QA2')`).run();
    const prop2 = Number(((await db.prepare(`SELECT MAX(id) AS id FROM properties`).get()) as any).id);
    const roleId = Number(((await db.prepare(`SELECT role_id FROM users WHERE id = ?`).get(receptionId)) as any).role_id);
    const ins = await db.prepare(`INSERT INTO users (property_id, username, password_hash, full_name, role_id, department)
      VALUES (?, 'qa24_other_prop', 'x', 'مستخدم فندق آخر', ?, 'frontdesk')`).run(prop2, roleId);
    const otherId = Number(ins.lastInsertRowid);
    await db.prepare(`INSERT INTO training_workspaces (property_id, user_id, status, state_json) VALUES (?, ?, 'ACTIVE', '{}')`)
      .run(prop2, otherId);
    r = await call(baseUrl, manager, 'POST', '/api/training/reset', { userId: otherId });
    assert.ok(r.status === 403 || r.status === 404, `cross-property reset -> ${r.status}`);
    r = await call(baseUrl, manager, 'POST', '/api/training/exit', { userId: otherId });
    assert.ok(r.status === 403 || r.status === 404, `cross-property exit -> ${r.status}`);
    const ws = (await db.prepare('SELECT status FROM training_workspaces WHERE user_id = ?').get(otherId)) as any;
    assert.equal(ws.status, 'ACTIVE', 'cross-property workspace was touched');

    // Trainee cannot reset/exit someone else; exit self works, then real writes return.
    r = await call(baseUrl, reception, 'POST', '/api/training/reset', { userId: otherId });
    assert.ok(r.status === 403 || r.status === 404);
    r = await call(baseUrl, reception, 'POST', '/api/training/exit', {});
    assert.equal(r.status, 200);
    r = await call(baseUrl, reception, 'POST', '/api/guests', { fullNameAr: 'نزيل اختبار بعد الخروج' });
    assert.ok(r.status === 200 || r.status === 201, `write after exit: ${r.status} ${JSON.stringify(r.json)}`);
  } finally { await close(); }
});
