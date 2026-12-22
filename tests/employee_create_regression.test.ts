import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { pgRunSql } from '../server/db/pg.ts';

// Regression 2026-12-22: POST /api/hr/employees failed live on
// Postgres with 25P02 every attempt. Root cause: the pg adapter
// appended `RETURNING id` to ON CONFLICT DO UPDATE upserts, but
// live_version (bumped fire-and-forget by broadcastEvent during
// employee creation, before the read-back) has no id column. The
// bump failed quietly INSIDE the create transaction, aborting it;
// the next statement threw 25P02 and masked the real error.

test('pg adapter never appends RETURNING id to upserts (no-id tables)', () => {
  const liveVersion = pgRunSql(
    `INSERT INTO live_version (property_id, version, updated_at)
     VALUES (?, 1, ?)
     ON CONFLICT(property_id) DO UPDATE
       SET version = live_version.version + 1, updated_at = excluded.updated_at`
  );
  assert.ok(!/RETURNING\s+id\b/i.test(liveVersion), liveVersion);
  assert.ok(liveVersion.includes('$1') && liveVersion.includes('$2'), liveVersion);

  const settings = pgRunSql(
    `INSERT INTO hotel_settings (property_id, setting_key, setting_value, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(property_id, setting_key) DO UPDATE
       SET setting_value = excluded.setting_value`
  );
  assert.ok(!/RETURNING\s+id\b/i.test(settings), settings);

  const doNothing = pgRunSql(
    'INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?) ON CONFLICT DO NOTHING'
  );
  assert.ok(!/RETURNING\s+id\b/i.test(doNothing), doNothing);

  // Plain INSERTs still get RETURNING id (lastInsertRowid).
  const plain = pgRunSql('INSERT INTO employees (property_id, full_name) VALUES (?, ?)');
  assert.ok(/RETURNING\s+id\s*$/i.test(plain), plain);

  // Explicit RETURNING is left alone.
  const explicit = pgRunSql(
    `INSERT INTO live_version (property_id, version, updated_at) VALUES (?, 1, ?)
     ON CONFLICT(property_id) DO UPDATE SET version = live_version.version + 1
     RETURNING property_id`
  );
  assert.ok(!/RETURNING\s+id\b/i.test(explicit), explicit);
});

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-empcreate-${Date.now()}-${bootN}.db`);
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

test('create employee with minimal fields (name, department, job, shift, device id, salary 0)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'manager', password: 'Kelany@2026' }),
    });
    assert.equal(login.status, 200);
    const { token } = (await login.json()) as { token: string };

    const res = await fetch(`${baseUrl}/api/hr/employees`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        employeeCode: 'EMP-REG-1',
        fullName: 'موظف اختبار',
        department: 'النظافة',
        jobTitle: 'هاوس كيبنج',
        baseSalary: 0,
        shiftName: 'MORNING',
        devicePersonId: '12',
      }),
    });
    const body = (await res.json()) as {
      id?: number;
      employee?: { id: number; full_name: string; department: string; shift_name: string; device_person_id?: string };
    };
    assert.equal(res.status, 201, JSON.stringify(body));
    assert.ok(body.id && body.id > 0);
    assert.equal(body.employee?.full_name, 'موظف اختبار');
    assert.equal(body.employee?.department, 'النظافة');
    assert.equal(body.employee?.shift_name, 'MORNING');
    assert.equal(String(body.employee?.device_person_id), '12');

    const readBack = await fetch(`${baseUrl}/api/hr/employees/${body.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(readBack.status, 200);
    const detail = (await readBack.json()) as { employee: { device_person_id?: string } };
    assert.equal(String(detail.employee.device_person_id), '12');
  } finally {
    await close();
  }
});
