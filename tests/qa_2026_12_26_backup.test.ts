// جولة تعجيزية 2026-12-26 — إدارة النسخ الاحتياطي والاستعادة الفعلية.
// Full numeric fidelity, corrupt/future/foreign/older snapshots, secret
// leakage, cross-property manager, stale-restore acknowledgement,
// concurrent restores + write-during-restore, trainee/weak roles,
// size cap, restore kill-switch. Local test DB only, labelled data.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import {
  BackupError, MAX_BACKUP_BYTES, parseAndValidateSnapshot, snapshotChecksum, withRestoreLock
} from '../server/services/backupService.ts';

process.env.KELANY_DISABLE_PUSH_DRAIN = '1';
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.DATABASE_URL;
delete process.env.KELANY_RESTORE_DISABLED;

let bootN = 0;
async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-qa26c-${Date.now()}-${bootN}.db`);
  const uploadDir = path.resolve(`./data/kelany-qa26c-uploads-${Date.now()}-${bootN}`);
  process.env.KELANY_UPLOAD_DIR = uploadDir;
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`, uploadDir,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      await closeDatabase();
      for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(dbPath + s); } catch { /* ignore */ } }
      fs.rmSync(uploadDir, { recursive: true, force: true });
    }
  };
}
async function call(baseUrl: string, token: string | null, method: string, p: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, json, text };
}
async function login(baseUrl: string, username: string): Promise<string> {
  const r = await call(baseUrl, null, 'POST', '/api/auth/login', { username, password: 'Kelany@2026' });
  assert.equal(r.status, 200, `login ${username}: ${JSON.stringify(r.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await call(baseUrl, String(r.json.token), 'POST', '/api/shifts/open', { shiftName: 'MORNING', openingCashCounted: 0 });
  return r.json.token;
}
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
  throw new Error(`backup file ${fileName} not found`);
}
/** Rewrite stored snapshot + metadata anchor consistently (simulates a
 *  snapshot that really was created that way, e.g. by an older build). */
async function rewriteSnapshot(uploadDir: string, fileName: string, id: number, mutate: (o: any) => void) {
  const filePath = findBackupFile(uploadDir, fileName);
  const obj = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  mutate(obj);
  obj.tableCount = Object.keys(obj.tables).length;
  obj.counts = {};
  obj.rowCount = 0;
  for (const [k, v] of Object.entries<any>(obj.tables)) { obj.counts[k] = v.rows.length; obj.rowCount += v.rows.length; }
  obj.checksum = snapshotChecksum(obj.tables);
  fs.writeFileSync(filePath, JSON.stringify(obj));
  await getDb().prepare('UPDATE backups SET checksum = ?, table_count = ?, row_count = ? WHERE id = ?')
    .run(obj.checksum, obj.tableCount, obj.rowCount, id);
  return obj;
}
const one = async (sql: string, ...p: unknown[]) => (await getDb().prepare(sql).get(...p)) as any;

async function fingerprint() {
  const db = getDb();
  const q = async (sql: string) => (await db.prepare(sql).get()) as any;
  return {
    bookings: await q('SELECT COUNT(*) c, COALESCE(SUM(deposit_expected),0) s FROM bookings'),
    payments: await q('SELECT COUNT(*) c, COALESCE(SUM(amount),0) s FROM payments'),
    journalEntries: await q('SELECT COUNT(*) c FROM journal_entries'),
    journalLines: await q('SELECT COUNT(*) c, COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) cr FROM journal_lines'),
    containers: await q('SELECT COUNT(*) c, COALESCE(SUM(current_balance),0) s, COALESCE(SUM(opening_balance),0) o FROM cash_containers'),
    employees: await q('SELECT COUNT(*) c, COALESCE(SUM(base_salary),0) s FROM employees'),
    guests: await q('SELECT COUNT(*) c FROM guests'),
    rooms: await q('SELECT COUNT(*) c FROM rooms')
  };
}

test('full restore: numeric fingerprint identical before/after (bookings, GL balanced, containers, employees)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    let manager = await login(baseUrl, 'manager');
    // Labelled test data cloned from seed rows.
    // QA30: seed counts drift as features land — measure, don't hardcode.
    const bookingsSeed = Number((await one('SELECT COUNT(*) c FROM bookings')).c);
    const journalSeed = Number((await one('SELECT COUNT(*) c FROM journal_lines')).c);
    const bk = await one('SELECT * FROM bookings ORDER BY id LIMIT 1');
    for (let i = 0; i < 25; i++) {
      const cols = Object.keys(bk).filter((c) => c !== 'id');
      const vals = cols.map((c) => (c === 'booking_number' ? `QA26C-BK-${i}` : c === 'deposit_expected' ? 100 + i : bk[c]));
      await db.prepare(`INSERT INTO bookings (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...vals);
    }
    const pay = await one('SELECT * FROM payments ORDER BY id LIMIT 1');
    for (let i = 0; i < 25; i++) {
      const cols = Object.keys(pay).filter((c) => c !== 'id');
      const vals = cols.map((c) => (c === 'payment_number' ? `QA26C-PAY-${i}` : c === 'amount' ? 50.25 + i : pay[c]));
      await db.prepare(`INSERT INTO payments (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...vals);
    }
    const je = await one('SELECT * FROM journal_entries ORDER BY id LIMIT 1');
    const jl = await one('SELECT * FROM journal_lines ORDER BY id LIMIT 1');
    for (let i = 0; i < 10; i++) {
      const cols = Object.keys(je).filter((c) => c !== 'id');
      const vals = cols.map((c) => (c === 'entry_number' ? `QA26C-JE-${i}` : je[c]));
      const ins = await db.prepare(`INSERT INTO journal_entries (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...vals);
      const lcols = Object.keys(jl).filter((c) => c !== 'id');
      for (const [d, cr] of [[200 + i, 0], [0, 200 + i]]) {
        const lvals = lcols.map((c) => (c === 'journal_entry_id' ? Number(ins.lastInsertRowid) : c === 'debit' ? d : c === 'credit' ? cr : jl[c]));
        await db.prepare(`INSERT INTO journal_lines (${lcols.join(',')}) VALUES (${lcols.map(() => '?').join(',')})`).run(...lvals);
      }
    }
    const emp = await one('SELECT * FROM employees ORDER BY id LIMIT 1');
    for (let i = 0; i < 5; i++) {
      const cols = Object.keys(emp).filter((c) => c !== 'id');
      const vals = cols.map((c) => (c === 'employee_code' ? `QA26C-EMP-${i}` : c === 'base_salary' ? 3000 + i * 100 : c === 'user_id' ? null : emp[c]));
      await db.prepare(`INSERT INTO employees (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...vals);
    }
    await db.prepare('UPDATE cash_containers SET current_balance = current_balance + 777.50 WHERE id = (SELECT MIN(id) FROM cash_containers)').run();

    const before = await fingerprint();
    assert.equal(Number(before.journalLines.d), Number(before.journalLines.cr), 'GL balanced before');
    const created = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const id = created.json.backup.id;

    // Destroy/mutate live data after the backup.
    await db.prepare(`DELETE FROM bookings WHERE booking_number LIKE 'QA26C-%'`).run();
    await db.prepare(`DELETE FROM payments WHERE payment_number LIKE 'QA26C-%'`).run();
    await db.prepare(`DELETE FROM journal_lines WHERE journal_entry_id IN (SELECT id FROM journal_entries WHERE entry_number LIKE 'QA26C-%')`).run();
    await db.prepare(`DELETE FROM journal_entries WHERE entry_number LIKE 'QA26C-%'`).run();
    await db.prepare(`DELETE FROM employees WHERE employee_code LIKE 'QA26C-%'`).run();
    await db.prepare('UPDATE cash_containers SET current_balance = 0').run();
    const mutated = await fingerprint();
    assert.notDeepEqual(mutated, before);

    const r = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const after = await fingerprint();
    assert.deepEqual(after, before, 'fingerprint after restore must equal fingerprint at backup time');
    manager = await login(baseUrl, 'manager');
    assert.equal((await call(baseUrl, manager, 'GET', '/api/admin/backups')).status, 200);
  } finally { await close(); }
});

test('corrupt stored file variants: byte-flip, truncated, binary, wrong checksum, future version, foreign system — safe Arabic refusal, nothing changes', async () => {
  const { baseUrl, uploadDir, close } = await bootFresh();
  try {
    const db = getDb();
    const manager = await login(baseUrl, 'manager');
    const created = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    const id = created.json.backup.id;
    const filePath = findBackupFile(uploadDir, created.json.backup.fileName);
    const original = fs.readFileSync(filePath);
    const nameBefore = (await one('SELECT name_ar FROM properties WHERE id = 1')).name_ar;
    const variants: Array<[string, Buffer]> = [
      ['byte flip in payload', (() => { const b = Buffer.from(original); const i = b.indexOf('KELANY-MAIN'); b[i] = b[i] ^ 0x01; return b; })()],
      ['truncated half', original.subarray(0, Math.floor(original.length / 2))],
      ['truncated last byte', original.subarray(0, original.length - 1)],
      ['binary garbage', Buffer.from([0x00, 0xff, 0xfe, 0x1f, 0x8b, 0x08, 0x00, 0x42, 0x13, 0x37])],
      ['empty file', Buffer.alloc(0)],
      ['wrong checksum', Buffer.from(JSON.stringify({ ...JSON.parse(original.toString()), checksum: '0'.repeat(64) }))],
      ['future version 99', Buffer.from(JSON.stringify({ ...JSON.parse(original.toString()), version: 99 }))],
      ['foreign system format', Buffer.from(JSON.stringify({ ...JSON.parse(original.toString()), format: 'other-pms-backup' }))]
    ];
    for (const [label, bytes] of variants) {
      fs.writeFileSync(filePath, bytes);
      const drill = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/drill`, {});
      assert.ok(drill.status >= 400, `${label} drill -> ${drill.status}`);
      assert.match(String(drill.json.message), /[؀-ۿ]/, `${label} Arabic message`);
      const restore = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' });
      assert.ok(restore.status >= 400, `${label} restore -> ${restore.status}`);
      assert.equal((await one('SELECT name_ar FROM properties WHERE id = 1')).name_ar, nameBefore, label);
      assert.ok((await one('SELECT COUNT(*) c FROM users')).c > 0, label);
    }
    fs.writeFileSync(filePath, original);
    const ok = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/drill`, {});
    assert.equal(ok.status, 200, 'original file drills again');
    void db;
  } finally { await close(); }
});

test('older snapshot (pre-076/078 shape): restores, new tables cleared+reported, migration registry NOT rolled back; missing required column refused pre-flight', async () => {
  const { baseUrl, uploadDir, close } = await bootFresh();
  try {
    const db = getDb();
    let manager = await login(baseUrl, 'manager');
    const created = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    const id = created.json.backup.id;
    const fileName = created.json.backup.fileName;
    const original = fs.readFileSync(findBackupFile(uploadDir, fileName), 'utf8');

    // Simulate a snapshot taken before migrations 076-078 existed:
    // no guest-review tables, no collection_mode column values issue,
    // and a schema_migrations table that stops at 075.
    await rewriteSnapshot(uploadDir, fileName, id, (o) => {
      delete o.tables.guest_review_invites;
      delete o.tables.guest_reviews;
      const bk = o.tables.bookings;
      const idx = bk.columns.indexOf('collection_mode');
      if (idx >= 0) { bk.columns.splice(idx, 1); bk.rows.forEach((r: any[]) => r.splice(idx, 1)); }
      if (o.tables.schema_migrations) {
        const idIdx = o.tables.schema_migrations.columns.indexOf('id');
        o.tables.schema_migrations.rows = o.tables.schema_migrations.rows.filter((r: any[]) => String(r[idIdx]) <= '075');
      }
    });
    await db.prepare(`INSERT INTO guest_reviews (property_id, guest_name, rating, comment, status)
      VALUES (1, 'QA26C', 5, 'اختبار', 'PENDING')`).run().catch(() => undefined);
    let r = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok((r.json.restored.missingTablesCleared || []).includes('guest_reviews'),
      `newer table reported cleared: ${JSON.stringify(r.json.restored)}`);
    const mig = await one(`SELECT COUNT(*) c FROM schema_migrations WHERE id IN ('076','077','078')`);
    assert.equal(Number(mig.c), 3, 'migration registry must not roll back with an old snapshot');
    manager = await login(baseUrl, 'manager');

    // Snapshot missing a required (NOT NULL, no default) column:
    // users.password_hash — must refuse BEFORE touching live data.
    fs.writeFileSync(findBackupFile(uploadDir, fileName), original);
    const origObj = JSON.parse(original);
    await db.prepare('UPDATE backups SET checksum = ?, table_count = ?, row_count = ? WHERE id = ?')
      .run(origObj.checksum, origObj.tableCount, origObj.rowCount, id);
    await rewriteSnapshot(uploadDir, fileName, id, (o) => {
      const u = o.tables.users;
      const idx = u.columns.indexOf('password_hash');
      u.columns.splice(idx, 1);
      u.rows.forEach((row: any[]) => row.splice(idx, 1));
    });
    const usersBefore = (await one('SELECT COUNT(*) c FROM users')).c;
    r = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' });
    assert.ok(r.status >= 400 && r.status < 500, `missing required column -> ${r.status} ${JSON.stringify(r.json)}`);
    assert.match(String(r.json.message), /password_hash|ناقص|عمود/);
    assert.equal((await one('SELECT COUNT(*) c FROM users')).c, usersBefore, 'nothing changed');
    // No pre-restore snapshot should have been burned on a refused restore.
    const preCount = (await one(`SELECT COUNT(*) c FROM backups WHERE kind = 'pre-restore'`)).c;
    assert.equal(Number(preCount), 1, 'only the successful restore took a pre-restore copy');
  } finally { await close(); }
});

test('future snapshot: unknown table + unknown column skipped and reported, known data restored', async () => {
  const { baseUrl, uploadDir, close } = await bootFresh();
  try {
    const db = getDb();
    const manager = await login(baseUrl, 'manager');
    const created = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    const id = created.json.backup.id;
    await rewriteSnapshot(uploadDir, created.json.backup.fileName, id, (o) => {
      o.tables.future_feature_2099 = { columns: ['id', 'payload'], rows: [[1, 'x']] };
      o.tables.properties.columns.push('future_column_2099');
      o.tables.properties.rows.forEach((r: any[]) => r.push('from-the-future'));
    });
    await db.prepare('UPDATE properties SET name_ar = ? WHERE id = 1').run('اسم مؤقت QA26C');
    const r = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok(r.json.restored.skippedTables.includes('future_feature_2099'));
    assert.ok((r.json.restored.droppedColumns || []).includes('properties.future_column_2099'));
    assert.notEqual((await one('SELECT name_ar FROM properties WHERE id = 1')).name_ar, 'اسم مؤقت QA26C');
  } finally { await close(); }
});

test('secrets never travel: VAPID private key, push subscription auth, channel export token absent from download; restore preserves live secrets', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const manager = await login(baseUrl, 'manager');
    await db.prepare(`INSERT INTO push_config (property_id, public_key, private_key)
      VALUES (1, 'QA26C-PUBLIC', 'QA26C-VAPID-PRIVATE-SECRET')
      ON CONFLICT(property_id) DO UPDATE SET private_key = excluded.private_key`).run();
    const mgrId = Number((await one(`SELECT id FROM users WHERE username = 'manager'`)).id);
    await db.prepare(`INSERT INTO push_subscriptions (property_id, user_id, endpoint, p256dh, auth)
      VALUES (1, ?, 'https://push.example/QA26C-ENDPOINT', 'QA26C-P256DH', 'QA26C-PUSH-AUTH')`).run(mgrId);
    const ch = await one('SELECT id FROM channels ORDER BY id LIMIT 1').catch(() => null);
    if (ch) {
      await db.prepare(`INSERT INTO channel_listings (property_id, channel_id, export_token)
        VALUES (1, ?, 'QA26C-ICAL-EXPORT-TOKEN')`).run(ch.id);
    }
    const created = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const dl = await call(baseUrl, manager, 'GET', `/api/admin/backups/${created.json.backup.id}/download`);
    assert.equal(dl.status, 200);
    for (const secret of ['QA26C-VAPID-PRIVATE-SECRET', 'QA26C-PUSH-AUTH', 'QA26C-P256DH', 'QA26C-ENDPOINT', 'QA26C-ICAL-EXPORT-TOKEN']) {
      assert.ok(!dl.text.includes(secret), `downloaded backup leaks ${secret}`);
    }
    const snap = parseAndValidateSnapshot(dl.text);
    assert.ok(!('push_config' in snap.tables), 'push_config excluded');
    assert.ok(!('push_subscriptions' in snap.tables), 'push_subscriptions excluded');
    assert.ok(!('schema_migrations' in snap.tables), 'schema_migrations excluded');
    // Password hashes DO travel (documented, needed to restore logins).
    assert.ok(snap.tables.users.columns.includes('password_hash'));

    const r = await call(baseUrl, manager, 'POST', `/api/admin/backups/${created.json.backup.id}/restore`, { confirmText: 'استعادة' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal((await one('SELECT private_key FROM push_config WHERE property_id = 1')).private_key,
      'QA26C-VAPID-PRIVATE-SECRET', 'live VAPID key survives restore');
    assert.equal(Number((await one('SELECT COUNT(*) c FROM push_subscriptions')).c), 1, 'subscriptions survive');
    if (ch) {
      assert.equal((await one(`SELECT export_token FROM channel_listings WHERE export_token LIKE 'QA26C%'`))?.export_token,
        'QA26C-ICAL-EXPORT-TOKEN', 'live iCal token preserved, not blanked by restore');
    }
  } finally { await close(); }
});

test('cross-property: second hotel manager cannot download/restore/delete/settings whole-DB backup; system admin still can; foreign-hotel snapshot refused', async () => {
  const { baseUrl, uploadDir, close } = await bootFresh();
  try {
    const db = getDb();
    const manager = await login(baseUrl, 'manager');
    const admin = await login(baseUrl, 'admin');
    const created = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    const id = created.json.backup.id;

    await db.prepare(`INSERT INTO properties (code, name_ar, name_en) VALUES ('QA26C-HOTEL2', 'فندق اختبار ثانٍ', 'QA26C2')`).run();
    const prop2 = Number((await one('SELECT MAX(id) id FROM properties')).id);
    const mgrRole = Number((await one(`SELECT id FROM roles WHERE code = 'HOTEL_MANAGER'`)).id);
    const mgrHash = (await one(`SELECT password_hash FROM users WHERE username = 'manager'`)).password_hash;
    await db.prepare(`INSERT INTO users (property_id, username, password_hash, full_name, role_id, department)
      VALUES (?, 'qa26c_manager2', ?, 'مدير الفندق الثاني — اختبار', ?, 'management')`).run(prop2, mgrHash, mgrRole);
    const manager2 = await login(baseUrl, 'qa26c_manager2');

    assert.equal((await call(baseUrl, manager2, 'GET', `/api/admin/backups/${id}/download`)).status, 403, 'hotel2 manager downloads hotel1+2 data');
    assert.equal((await call(baseUrl, manager2, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' })).status, 403);
    assert.equal((await call(baseUrl, manager2, 'DELETE', `/api/admin/backups/${id}`)).status, 403);
    assert.equal((await call(baseUrl, manager2, 'PUT', '/api/admin/backups/settings', { autoEnabled: false })).status, 403);
    // Even hotel1's own manager is now locked out of whole-DB ends
    // (the snapshot contains hotel2 too) — system admin only.
    assert.equal((await call(baseUrl, manager, 'GET', `/api/admin/backups/${id}/download`)).status, 403);
    assert.equal((await call(baseUrl, admin, 'GET', `/api/admin/backups/${id}/download`)).status, 200, 'system admin retains disaster-recovery access');

    // Foreign-hotel snapshot: properties identity does not match this hotel.
    await rewriteSnapshot(uploadDir, created.json.backup.fileName, id, (o) => {
      const p = o.tables.properties;
      const codeIdx = p.columns.indexOf('code');
      p.rows[0][codeIdx] = 'SOME-OTHER-HOTEL';
    });
    const nameBefore = (await one('SELECT name_ar FROM properties WHERE id = 1')).name_ar;
    const r = await call(baseUrl, admin, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' });
    assert.ok(r.status >= 400 && r.status < 500, `foreign hotel restore -> ${r.status} ${JSON.stringify(r.json)}`);
    assert.match(String(r.json.message), /فندق|هوية|لا يطابق/);
    assert.equal((await one('SELECT name_ar FROM properties WHERE id = 1')).name_ar, nameBefore);
  } finally { await close(); }
});

test('stale restore needs explicit overwrite acknowledgement with numbers; fresh restore does not', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    let manager = await login(baseUrl, 'manager');
    const created = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    const id = created.json.backup.id;
    await db.prepare(`UPDATE backups SET created_at = datetime('now', '-3 days') WHERE id = ?`).run(id);
    await db.prepare('UPDATE properties SET name_ar = ? WHERE id = 1').run('بيانات أحدث QA26C');
    const refused = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' });
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.match(String(refused.json.message), /أقدم|فقد|استبدال/);
    assert.ok(refused.json.snapshotRows > 0 && refused.json.currentRows > 0, 'numbers shown');
    assert.equal((await one('SELECT name_ar FROM properties WHERE id = 1')).name_ar, 'بيانات أحدث QA26C', 'nothing changed');
    const ok = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`,
      { confirmText: 'استعادة', acknowledgeOverwrite: true });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    manager = await login(baseUrl, 'manager');
    void manager;
  } finally { await close(); }
});

test('permissions: weak roles + trainee + query-token download all refused server-side', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const manager = await login(baseUrl, 'manager');
    const admin = await login(baseUrl, 'admin');
    const created = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    const id = created.json.backup.id;
    for (const u of ['reception', 'accountant', 'treasurer', 'housekeeping', 'buffet', 'hr', 'storekeeper', 'maintenance']) {
      const t = await login(baseUrl, u);
      assert.equal((await call(baseUrl, t, 'GET', '/api/admin/backups')).status, 403, u);
      assert.equal((await call(baseUrl, t, 'POST', '/api/admin/backups', {})).status, 403, u);
      assert.equal((await call(baseUrl, t, 'GET', `/api/admin/backups/${id}/download`)).status, 403, u);
      assert.equal((await call(baseUrl, t, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' })).status, 403, u);
      assert.equal((await call(baseUrl, t, 'DELETE', `/api/admin/backups/${id}`)).status, 403, u);
    }
    // Token in query string is not a download link.
    const q = await fetch(`${baseUrl}/api/admin/backups/${id}/download?token=${manager}`);
    assert.equal(q.status, 401, 'query-string token must not authenticate');
    // Trainee: even the manager, once in training mode, cannot restore.
    const mgrId = Number((await one(`SELECT id FROM users WHERE username = 'manager'`)).id);
    const en = await call(baseUrl, admin, 'POST', '/api/training/enable', { userId: mgrId });
    assert.equal(en.status, 200, JSON.stringify(en.json));
    const traineeRestore = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' });
    assert.equal(traineeRestore.status, 403, `trainee manager restore -> ${traineeRestore.status}`);
    const traineeCreate = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    assert.equal(traineeCreate.status, 403);
    await call(baseUrl, manager, 'POST', '/api/training/exit', {});
    void db;
  } finally { await close(); }
});

test('concurrent double restore of DIFFERENT backups: exactly one wins; write during restore is refused 503, never silently lost', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const manager = await login(baseUrl, 'manager');
    // Bulk so a restore takes measurable time (write-gate overlap).
    const jl = await one('SELECT * FROM journal_lines ORDER BY id LIMIT 1');
    const cols = Object.keys(jl).filter((c) => c !== 'id');
    for (let i = 0; i < 8000; i++) {
      await db.prepare(`INSERT INTO journal_lines (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
        .run(...cols.map((c) => jl[c]));
    }
    const a = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    await db.prepare('UPDATE properties SET name_ar = ? WHERE id = 1').run('حالة ب QA26C');
    const b = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    assert.equal(a.status, 201); assert.equal(b.status, 201);

    const both = await Promise.all([
      call(baseUrl, manager, 'POST', `/api/admin/backups/${a.json.backup.id}/restore`, { confirmText: 'استعادة' }),
      call(baseUrl, manager, 'POST', `/api/admin/backups/${b.json.backup.id}/restore`, { confirmText: 'استعادة' })
    ]);
    const wins = both.filter((x) => x.status === 200);
    assert.equal(wins.length, 1, `exactly one restore may win: ${JSON.stringify(both.map((x) => x.status))}`);
    const loser = both.find((x) => x.status !== 200)!;
    assert.ok([401, 409, 503].includes(loser.status), `loser status ${loser.status}`);
    assert.match(String(loser.json.message), /[؀-ۿ]/);

    // Write during restore.
    const manager2 = await login(baseUrl, 'manager');
    const reception = await login(baseUrl, 'reception');
    const restorePromise = call(baseUrl, manager2, 'POST', `/api/admin/backups/${a.json.backup.id}/restore`, { confirmText: 'استعادة' });
    await new Promise((r) => setTimeout(r, 60));
    const guestWrite = await call(baseUrl, reception, 'POST', '/api/guests', { fullNameAr: 'نزيل أثناء الاستعادة QA26C' });
    const restoreRes = await restorePromise;
    assert.equal(restoreRes.status, 200, JSON.stringify(restoreRes.json));
    if (guestWrite.status === 200 || guestWrite.status === 201) {
      const exists = await one(`SELECT COUNT(*) c FROM guests WHERE full_name_ar LIKE '%أثناء الاستعادة%'`);
      assert.ok(Number(exists.c) > 0, 'acknowledged write during restore was silently wiped');
    } else {
      // 503 from the write gate, or 401 if the restore already
      // finished and cleared sessions — either way the write was
      // refused loudly in Arabic, never acknowledged then wiped.
      assert.ok([401, 503].includes(guestWrite.status), `write during restore -> ${guestWrite.status} ${JSON.stringify(guestWrite.json)}`);
      assert.match(String(guestWrite.json.message), /[؀-ۿ]/);
    }
    // Deterministic gate proof: hold the restore lock, write must 503.
    const reception2 = await login(baseUrl, 'reception');
    let release!: () => void;
    const held = withRestoreLock(() => new Promise<void>((r) => { release = r; }));
    await new Promise((r) => setTimeout(r, 20));
    const gated = await call(baseUrl, reception2, 'POST', '/api/guests', { fullNameAr: 'نزيل محجوب QA26C' });
    assert.equal(gated.status, 503, JSON.stringify(gated.json));
    assert.match(String(gated.json.message), /استعادة/);
    const readOk = await call(baseUrl, reception2, 'GET', '/api/guests');
    assert.equal(readOk.status, 200, 'reads pass during restore');
    release();
    await held;
  } finally { await close(); }
});

test('size cap + restore kill-switch (env guard against pointing a test/dev server at a live DB)', async () => {
  assert.ok(MAX_BACKUP_BYTES >= 64 * 1024 * 1024 && MAX_BACKUP_BYTES <= 1024 * 1024 * 1024);
  assert.throws(
    () => parseAndValidateSnapshot(Buffer.alloc(MAX_BACKUP_BYTES + 1, 0x20)),
    (e: unknown) => e instanceof BackupError && /حجم|كبيرة/.test(e.message)
  );
  const { baseUrl, close } = await bootFresh();
  try {
    const manager = await login(baseUrl, 'manager');
    const created = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    const id = created.json.backup.id;
    process.env.KELANY_RESTORE_DISABLED = '1';
    try {
      const r = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`, { confirmText: 'استعادة' });
      assert.equal(r.status, 403, JSON.stringify(r.json));
      assert.match(String(r.json.message), /معطّلة|ممنوعة/);
      // Backup + drill still work under the kill-switch.
      assert.equal((await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/drill`, {})).status, 200);
    } finally { delete process.env.KELANY_RESTORE_DISABLED; }
  } finally { await close(); }
});

test('large data: backup + drill + restore timing and size are measured', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const manager = await login(baseUrl, 'manager');
    // QA30: seed counts drift as features land — measure, don't hardcode.
    const bookingsSeed = Number((await one('SELECT COUNT(*) c FROM bookings')).c);
    const journalSeed = Number((await one('SELECT COUNT(*) c FROM journal_lines')).c);
    const bk = await one('SELECT * FROM bookings ORDER BY id LIMIT 1');
    const bcols = Object.keys(bk).filter((c) => c !== 'id');
    for (let i = 0; i < 3000; i++) {
      await db.prepare(`INSERT INTO bookings (${bcols.join(',')}) VALUES (${bcols.map(() => '?').join(',')})`)
        .run(...bcols.map((c) => (c === 'booking_number' ? `QA26C-L-${i}` : bk[c])));
    }
    const jl = await one('SELECT * FROM journal_lines ORDER BY id LIMIT 1');
    const jcols = Object.keys(jl).filter((c) => c !== 'id');
    for (let i = 0; i < 20000; i++) {
      await db.prepare(`INSERT INTO journal_lines (${jcols.join(',')}) VALUES (${jcols.map(() => '?').join(',')})`)
        .run(...jcols.map((c) => jl[c]));
    }
    const t0 = Date.now();
    const created = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    const createMs = Date.now() - t0;
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const sizeBytes = created.json.backup.sizeBytes;
    const rows = created.json.backup.rowCount;
    const t1 = Date.now();
    const drill = await call(baseUrl, manager, 'POST', `/api/admin/backups/${created.json.backup.id}/drill`, {});
    const drillMs = Date.now() - t1;
    assert.equal(drill.json.drill.ok, true);
    const t2 = Date.now();
    const restore = await call(baseUrl, manager, 'POST', `/api/admin/backups/${created.json.backup.id}/restore`, { confirmText: 'استعادة' });
    const restoreMs = Date.now() - t2;
    assert.equal(restore.status, 200, JSON.stringify(restore.json));
    console.log(`[qa26c-large] rows=${rows} sizeBytes=${sizeBytes} create+drillMs=${createMs} drillMs=${drillMs} restoreMs(incl pre-restore)=${restoreMs}`);
    assert.ok(createMs < 30000 && restoreMs < 30000, `create=${createMs}ms restore=${restoreMs}ms`);
    assert.equal(Number((await one('SELECT COUNT(*) c FROM bookings')).c), bookingsSeed + 3000);
    assert.equal(Number((await one('SELECT COUNT(*) c FROM journal_lines')).c), journalSeed + 20000);
  } finally { await close(); }
});
