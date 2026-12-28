import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import {
  BackupError,
  createBackup,
  drillRestore,
  exportSnapshot,
  parseAndValidateSnapshot,
  runDailyAutoBackup
} from '../server/services/backupService.ts';
import { runCronTick } from '../server/services/cronService.ts';
import { __setStorageClientForTests } from '../server/db/storage.ts';

/**
 * Migration 068 acceptance — automatic backup + tested restore
 * (نسخة احتياطية تلقائية واستعادة مجربة), extreme cases:
 * - manual backup is restore-drilled at creation, counts equal
 * - daily auto backup: once per Cairo day, hour gate, disabled gate,
 *   cron tick integration, retention prunes auto only
 * - corrupted/tampered snapshot rejected (checksum), nothing changes
 * - storage-not-configured fallback keeps the payload in the DB with
 *   an honest Arabic warning (never a pretend success)
 * - live restore: manager-only (even with admin.settings granted to
 *   a non-manager role), typed confirmation, pre-restore safety
 *   snapshot, sessions cleared, data actually rolled back
 * - non-manager denied everywhere
 */

process.env.KELANY_DISABLE_PUSH_DRAIN = '1';
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.DATABASE_URL;

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-backup-${Date.now()}-${bootN}.db`);
  process.env.KELANY_UPLOAD_DIR = path.resolve(`./data/kelany-backup-uploads-${Date.now()}-${bootN}`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.unlinkSync(dbPath + suffix);
      } catch {
        /* ignore */
      }
    }
    fs.rmSync(process.env.KELANY_UPLOAD_DIR!, { recursive: true, force: true });
  };
  return { baseUrl, close };
}

async function login(baseUrl: string, username: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'Kelany@2026' })
  });
  assert.equal(res.status, 200, `login ${username}`);
  const tok = ((await res.json()) as { token: string }).token;
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await fetch(`${baseUrl}/api/shifts/open`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: JSON.stringify({ shiftName: 'MORNING', openingCashCounted: 0 }) });
  return tok;
}

async function call(
  baseUrl: string,
  token: string | null,
  method: string,
  p: string,
  body?: unknown
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}${p}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

test('1. manual backup: drilled at creation, counts equal, listed + downloadable; non-manager denied', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const manager = await login(baseUrl, 'manager');
    const reception = await login(baseUrl, 'reception');

    assert.equal((await call(baseUrl, null, 'GET', '/api/admin/backups')).status, 401);
    assert.equal((await call(baseUrl, reception, 'GET', '/api/admin/backups')).status, 403);
    assert.equal((await call(baseUrl, reception, 'POST', '/api/admin/backups', {})).status, 403);

    const created = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.drill.ok, true);
    assert.equal(created.json.drill.totalActual, created.json.drill.totalExpected);
    assert.ok(created.json.drill.tableCount >= 70, `tables=${created.json.drill.tableCount}`);
    assert.ok(created.json.drill.totalExpected > 100, `rows=${created.json.drill.totalExpected}`);
    assert.equal(created.json.backup.kind, 'manual');
    assert.equal(created.json.backup.status, 'ready');
    assert.ok(created.json.backup.verifiedAt, 'verified_at recorded');
    assert.match(created.json.backup.verifyDetail, /استعادة مجربة/);
    assert.equal(created.json.backup.storageKind, 'storage', 'local disk storage in local mode');

    const list = await call(baseUrl, manager, 'GET', '/api/admin/backups?page=1&pageSize=8');
    assert.equal(list.status, 200);
    assert.equal(list.json.total, 1);
    assert.equal(list.json.settings.autoEnabled, true);
    assert.equal(list.json.settings.retentionCount, 14);

    const id = created.json.backup.id;
    const dl = await fetch(`${baseUrl}/api/admin/backups/${id}/download`, {
      headers: { Authorization: `Bearer ${manager}` }
    });
    assert.equal(dl.status, 200);
    const snapshot = parseAndValidateSnapshot(await dl.text());
    assert.equal(snapshot.rowCount, created.json.drill.totalExpected);
    assert.ok(!('user_sessions' in snapshot.tables), 'sessions never travel in a backup');
    assert.ok(!('backups' in snapshot.tables) && !('backup_payloads' in snapshot.tables));

    const dlDenied = await fetch(`${baseUrl}/api/admin/backups/${id}/download`, {
      headers: { Authorization: `Bearer ${reception}` }
    });
    assert.equal(dlDenied.status, 403);

    const drill = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/drill`, {});
    assert.equal(drill.status, 200);
    assert.equal(drill.json.drill.ok, true);
    assert.equal(drill.json.drill.mismatches.length, 0);
    assert.equal(drill.json.drill.totalActual, drill.json.drill.totalExpected);
  } finally {
    await close();
  }
});

test('2. corrupted / tampered snapshot is rejected before any restore', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const snapshot = await exportSnapshot(db, 1);
    const good = JSON.stringify(snapshot);
    assert.equal(parseAndValidateSnapshot(good).checksum, snapshot.checksum);

    // Flip one character inside the tables payload.
    const tampered = good.replace('"properties"', '"propertiez"');
    assert.throws(
      () => parseAndValidateSnapshot(tampered),
      (e: unknown) => e instanceof BackupError && e.code === 'BACKUP_CORRUPT'
    );
    // Truncated file.
    assert.throws(() => parseAndValidateSnapshot(good.slice(0, good.length / 2)), BackupError);
    // Count edited to lie.
    const lying = JSON.parse(good);
    lying.counts.properties = 999;
    assert.throws(() => parseAndValidateSnapshot(JSON.stringify(lying)), BackupError);
    // Row silently dropped (checksum must catch it).
    const dropped = JSON.parse(good);
    const someTable = Object.keys(dropped.tables).find((t) => dropped.tables[t].rows.length > 2)!;
    dropped.tables[someTable].rows.pop();
    dropped.counts[someTable] -= 1;
    dropped.rowCount -= 1;
    assert.throws(() => parseAndValidateSnapshot(JSON.stringify(dropped)), BackupError);

    // Drill itself: exact per-table equality on the real snapshot.
    const drill = drillRestore(snapshot);
    assert.equal(drill.ok, true);
    assert.equal(drill.mismatches.length, 0);
    assert.equal(drill.totalActual, snapshot.rowCount);
    for (const t of drill.tables) assert.equal(t.actual, t.expected, t.table);
  } finally {
    await close();
  }
});

test('3. storage bucket missing -> honest DB fallback + warning; tampered payload rejected via API', async () => {
  const { baseUrl, close } = await bootFresh();
  process.env.SUPABASE_URL = 'https://example.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-not-a-real-key';
  __setStorageClientForTests({
    storage: {
      from: () => ({
        upload: async () => ({ error: { message: 'Bucket not found' } }),
        download: async () => ({ data: null, error: { message: 'Bucket not found' } }),
        remove: async () => ({ error: null })
      }),
      getBucket: async () => ({ error: { message: 'Bucket not found' } })
    } as any
  });
  try {
    const manager = await login(baseUrl, 'manager');
    const created = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.backup.storageKind, 'db');
    assert.match(created.json.storageWarningAr, /داخل قاعدة البيانات/);
    assert.match(created.json.storageWarningAr, /backups/);

    // Tamper with the stored payload: drill + restore must refuse.
    const db = getDb();
    const id = created.json.backup.id;
    const row = (await db
      .prepare('SELECT payload FROM backup_payloads WHERE backup_id = ?')
      .get(id)) as { payload: string };
    await db
      .prepare('UPDATE backup_payloads SET payload = ? WHERE backup_id = ?')
      .run(row.payload.replace('"properties"', '"propertiez"'), id);

    const drill = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/drill`, {});
    assert.equal(drill.status, 400);
    assert.equal(drill.json.error, 'BACKUP_CORRUPT');
    assert.match(drill.json.message, /تالفة/);

    const before = (await db.prepare('SELECT name_ar FROM properties WHERE id = 1').get()) as any;
    const restore = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`, {
      confirmText: 'استعادة'
    });
    assert.equal(restore.status, 400);
    const after = (await db.prepare('SELECT name_ar FROM properties WHERE id = 1').get()) as any;
    assert.equal(after.name_ar, before.name_ar, 'corrupt restore changed nothing');
  } finally {
    __setStorageClientForTests(null);
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    await close();
  }
});

test('4. daily auto backup: hour gate, once per Cairo day, disabled gate, retention prunes auto only', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const manager = await login(baseUrl, 'manager');

    // 00:30 Cairo (22:30 UTC previous day, winter UTC+2) — before 03:00.
    const early = await runDailyAutoBackup(db, 1, new Date('2026-12-20T22:30:00Z'));
    assert.equal(early.created, false);
    assert.equal(early.reason, 'before-hour');

    // 08:00 Cairo — due.
    const due = await runDailyAutoBackup(db, 1, new Date('2026-12-21T06:00:00Z'));
    assert.equal(due.created, true);
    assert.equal(due.cairoDate, '2026-12-21');
    // Same Cairo day again — idempotent.
    const again = await runDailyAutoBackup(db, 1, new Date('2026-12-21T18:00:00Z'));
    assert.equal(again.created, false);
    assert.equal(again.reason, 'already-today');

    // Retention = 2, then three more days: oldest auto pruned,
    // manual backup never pruned.
    const manual = await createBackup(db, { propertyId: 1, kind: 'manual', createdBy: null });
    const set = await call(baseUrl, manager, 'PUT', '/api/admin/backups/settings', {
      retentionCount: 2,
      dailyHourCairo: 3,
      autoEnabled: true
    });
    assert.equal(set.status, 200);
    for (const day of ['2026-12-22', '2026-12-23', '2026-12-24']) {
      const r = await runDailyAutoBackup(db, 1, new Date(`${day}T06:00:00Z`));
      assert.equal(r.created, true, day);
    }
    const autos = (await db
      .prepare(`SELECT id, cairo_date FROM backups WHERE property_id = 1 AND kind = 'auto' ORDER BY id`)
      .all()) as Array<{ id: number; cairo_date: string }>;
    assert.equal(autos.length, 2, 'retention keeps newest 2 auto backups');
    assert.deepEqual(autos.map((a) => a.cairo_date), ['2026-12-23', '2026-12-24']);
    const manualStill = await db.prepare('SELECT id FROM backups WHERE id = ?').get(manual.row.id);
    assert.ok(manualStill, 'manual backup is never auto-pruned');

    // Disabled gate.
    await call(baseUrl, manager, 'PUT', '/api/admin/backups/settings', { autoEnabled: false });
    const off = await runDailyAutoBackup(db, 1, new Date('2026-12-25T06:00:00Z'));
    assert.equal(off.created, false);
    assert.equal(off.reason, 'disabled');

    // Settings validation is Arabic and strict.
    const badRetention = await call(baseUrl, manager, 'PUT', '/api/admin/backups/settings', {
      retentionCount: 0
    });
    assert.equal(badRetention.status, 400);
    assert.match(badRetention.json.message, /بين 1 و365/);
    const badHour = await call(baseUrl, manager, 'PUT', '/api/admin/backups/settings', {
      dailyHourCairo: 24
    });
    assert.equal(badHour.status, 400);
  } finally {
    await close();
  }
});

test('5. cron tick creates the daily backup once and records it', async () => {
  const { close } = await bootFresh();
  try {
    const db = getDb();
    const first = await runCronTick(db, { now: new Date('2026-12-21T06:00:00Z') });
    assert.equal(first.properties[0].backupCreated, true, JSON.stringify(first.properties[0]));
    assert.ok(first.properties[0].backupId);
    const second = await runCronTick(db, { now: new Date('2026-12-21T07:00:00Z') });
    assert.equal(second.properties[0].backupCreated, false);
    assert.equal(second.properties[0].backupReason, 'already-today');
    // cron_runs upserts one row per Cairo-day window, so after the
    // second tick the detail shows the latest (skipped) outcome and
    // run_count proves both ticks recorded the job.
    const runs = (await db
      .prepare(`SELECT detail, run_count FROM cron_runs WHERE job = 'daily-backup'`)
      .all()) as Array<{ detail: string; run_count: number }>;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].detail, 'skipped:already-today');
    assert.equal(Number(runs[0].run_count), 2);
    const autos = (await db
      .prepare(`SELECT id FROM backups WHERE kind = 'auto' AND cairo_date = '2026-12-21'`)
      .all()) as unknown[];
    assert.equal(autos.length, 1, 'exactly one auto backup for the Cairo day');
  } finally {
    await close();
  }
});

test('6. live restore: typed confirmation, manager-only, pre-restore snapshot, data rolled back, sessions cleared', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const manager = await login(baseUrl, 'manager');
    const reception = await login(baseUrl, 'reception');

    const created = await call(baseUrl, manager, 'POST', '/api/admin/backups', {});
    const id = created.json.backup.id;
    const originalName = (
      (await db.prepare('SELECT name_ar FROM properties WHERE id = 1').get()) as any
    ).name_ar;

    // Mutate live data after the backup (labelled test data).
    await db.prepare('UPDATE properties SET name_ar = ? WHERE id = 1').run('اسم اختبار بعد النسخة');
    await db
      .prepare(
        `INSERT INTO hotel_settings (property_id, setting_key, setting_value) VALUES (1, 'backup_test_marker', 'x')
         ON CONFLICT(property_id, setting_key) DO UPDATE SET setting_value = 'x'`
      )
      .run();

    // Non-manager denied even with the confirmation word.
    const denied = await call(baseUrl, reception, 'POST', `/api/admin/backups/${id}/restore`, {
      confirmText: 'استعادة'
    });
    assert.equal(denied.status, 403);

    // Grant admin.settings to FRONT_DESK_MANAGER: restore must STILL
    // refuse — manager roles only, not just the permission.
    const perm = (await db.prepare(`SELECT id FROM permissions WHERE code = 'admin.settings'`).get()) as any;
    const fdRole = (await db.prepare(`SELECT id FROM roles WHERE code = 'FRONT_DESK_MANAGER'`).get()) as any;
    await db
      .prepare('INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?) ON CONFLICT DO NOTHING')
      .run(fdRole.id, perm.id);
    const fdManager = await login(baseUrl, 'fd_manager');
    const fdList = await call(baseUrl, fdManager, 'GET', '/api/admin/backups');
    assert.equal(fdList.status, 200, 'permission holder can list');
    const fdRestore = await call(baseUrl, fdManager, 'POST', `/api/admin/backups/${id}/restore`, {
      confirmText: 'استعادة'
    });
    assert.equal(fdRestore.status, 403);
    assert.match(fdRestore.json.message, /للمدير فقط/);

    // Wrong confirmation word: refused, nothing changes.
    const wrong = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`, {
      confirmText: 'restore'
    });
    assert.equal(wrong.status, 400);
    assert.equal(
      ((await db.prepare('SELECT name_ar FROM properties WHERE id = 1').get()) as any).name_ar,
      'اسم اختبار بعد النسخة'
    );

    // Correct restore.
    const restored = await call(baseUrl, manager, 'POST', `/api/admin/backups/${id}/restore`, {
      confirmText: 'استعادة'
    });
    assert.equal(restored.status, 200, JSON.stringify(restored.json));
    assert.equal(restored.json.restored.restoredRows, created.json.backup.rowCount);
    assert.ok(restored.json.preRestoreBackupId > id, 'pre-restore safety snapshot taken');

    const nameAfter = ((await db.prepare('SELECT name_ar FROM properties WHERE id = 1').get()) as any)
      .name_ar;
    assert.equal(nameAfter, originalName, 'data rolled back to the snapshot');
    const marker = await db
      .prepare(`SELECT setting_value FROM hotel_settings WHERE property_id = 1 AND setting_key = 'backup_test_marker'`)
      .get();
    assert.equal(marker, undefined, 'post-backup test marker gone after restore');

    const preRestore = (await db
      .prepare('SELECT kind, status, verified_at FROM backups WHERE id = ?')
      .get(restored.json.preRestoreBackupId)) as any;
    assert.equal(preRestore.kind, 'pre-restore');
    assert.ok(preRestore.verified_at, 'pre-restore snapshot also drilled');

    // Sessions cleared: the old manager token no longer works,
    // a fresh login does (users were restored with their hashes).
    assert.equal((await call(baseUrl, manager, 'GET', '/api/admin/backups')).status, 401);
    const fresh = await login(baseUrl, 'manager');
    assert.equal((await call(baseUrl, fresh, 'GET', '/api/admin/backups')).status, 200);
  } finally {
    await close();
  }
});
