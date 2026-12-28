// Audit log filters (program item 19, GAP §19) — the v3 audit log had
// NO entity/action filter, NO text search and NO pagination (first 30
// rows in a scrollable box, server returned the latest 200 unfiltered).
// These tests prove the new server-side filters really filter, the two
// filters combine to narrow correctly, search matches user / record /
// reason, pagination pages, and admin.audit still gates the endpoint.
// All data below is synthetic test data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { writeAuditLog } from '../server/middleware/auth.ts';

let server: http.Server;
let baseUrl: string;
const testDbPath = path.resolve(`./data/kelany-audit19-${Date.now()}.db`);

async function api(
  urlPath: string,
  options: { method?: string; token?: string; body?: unknown } = {}
) {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
  const text = await res.text();
  let json: Record<string, any> = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function loginAs(username: string): Promise<string> {
  const res = await api('/api/auth/login', {
    method: 'POST',
    body: { username, password: 'Kelany@2026' }
  });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

async function propertyId(): Promise<number> {
  return (await getDb().prepare(`SELECT id FROM properties LIMIT 1`).get() as { id: number }).id;
}

async function userId(username: string): Promise<number> {
  return (await getDb().prepare(`SELECT id FROM users WHERE username = ?`).get(username) as { id: number }).id;
}

// Synthetic audit rows (12, all tagged AUD19- so the tests are isolated
// from whatever the seed itself logged):
// 4 × BOOKING / STAY_CHECKED_IN, user audit_user_a, ids AUD19-BK-1..4
// 3 × STAY / STAY_CHECKED_OUT, user audit_user_b, ids AUD19-ST-1..3
// 3 × PAYMENT / PAYMENT_RECORDED, user audit_user_a, ids AUD19-PAY-1..3
// 2 × USER / USER_CREATED, user audit_user_c, ids AUD19-USR-1..2
async function seedAuditRows(): Promise<void> {
  const db = getDb();
  const pid = await propertyId();
  const admin = await userId('admin');
  const mk = async (entityType: string, action: string, entityId: string, username: string, reason: string) => {
    await writeAuditLog(db, {
      propertyId: pid, userId: admin, username, action, entityType, entityId, reason
    });
  };
  for (let i = 1; i <= 4; i++) {
    await mk('BOOKING', 'STAY_CHECKED_IN', `AUD19-BK-${i}`, 'audit_user_a', 'AUD19-REASON-CHECKIN');
  }
  for (let i = 1; i <= 3; i++) {
    await mk('STAY', 'STAY_CHECKED_OUT', `AUD19-ST-${i}`, 'audit_user_b', 'AUD19-REASON-CHECKOUT');
  }
  for (let i = 1; i <= 3; i++) {
    await mk('PAYMENT', 'PAYMENT_RECORDED', `AUD19-PAY-${i}`, 'audit_user_a', 'AUD19-REASON-PAYMENT');
  }
  for (let i = 1; i <= 2; i++) {
    await mk('USER', 'USER_CREATED', `AUD19-USR-${i}`, 'audit_user_c', 'AUD19-REASON-USER');
  }
}

test.before(async () => {
  const app = createApp({ dbPath: testDbPath, seed: true });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
  await seedAuditRows();
});

test.after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(testDbPath + suffix)) {
      try {
        fs.unlinkSync(testDbPath + suffix);
      } catch {
        // ignore cleanup race
      }
    }
  }
});

test('AUD19-1. Endpoint is still gated by admin.audit', async () => {
  const noToken = await api('/api/admin/audit-logs');
  assert.equal(noToken.status, 401);
  const reception = await loginAs('reception'); // no admin.audit
  const denied = await api('/api/admin/audit-logs', { token: reception });
  assert.equal(denied.status, 403, JSON.stringify(denied.json));
  const admin = await loginAs('admin');
  const ok = await api('/api/admin/audit-logs?q=AUD19-', { token: admin });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.ok(Array.isArray(ok.json.logs));
  assert.equal(ok.json.total, 12, 'all 12 seeded rows match the AUD19- marker');
});

test('AUD19-2. Dropdown lists come from values actually in the log', async () => {
  const admin = await loginAs('admin');
  const res = await api('/api/admin/audit-logs?q=AUD19-&pageSize=100', { token: admin });
  assert.equal(res.status, 200);
  // Distinct lists are property-wide (not narrowed by the filters), so
  // they must at least contain every seeded value.
  for (const t of ['BOOKING', 'STAY', 'PAYMENT', 'USER']) {
    assert.ok(res.json.entityTypes.includes(t), `entityTypes missing ${t}: ${JSON.stringify(res.json.entityTypes)}`);
  }
  for (const a of ['STAY_CHECKED_IN', 'STAY_CHECKED_OUT', 'PAYMENT_RECORDED', 'USER_CREATED']) {
    assert.ok(res.json.actions.includes(a), `actions missing ${a}: ${JSON.stringify(res.json.actions)}`);
  }
});

test('AUD19-3. Entity filter really filters', async () => {
  const admin = await loginAs('admin');
  const res = await api('/api/admin/audit-logs?entity_type=BOOKING&q=AUD19-&pageSize=100', { token: admin });
  assert.equal(res.status, 200);
  assert.equal(res.json.total, 4, 'exactly the 4 seeded BOOKING rows');
  assert.equal(res.json.logs.length, 4);
  assert.ok(res.json.logs.every((l: { entity_type: string }) => l.entity_type === 'BOOKING'));
  assert.deepEqual(
    res.json.logs.map((l: { entity_id: string }) => l.entity_id).sort(),
    ['AUD19-BK-1', 'AUD19-BK-2', 'AUD19-BK-3', 'AUD19-BK-4']
  );
});

test('AUD19-4. Action filter really filters', async () => {
  const admin = await loginAs('admin');
  const res = await api('/api/admin/audit-logs?action=STAY_CHECKED_OUT&q=AUD19-&pageSize=100', { token: admin });
  assert.equal(res.status, 200);
  assert.equal(res.json.total, 3, 'exactly the 3 seeded check-out rows');
  assert.ok(res.json.logs.every((l: { action: string }) => l.action === 'STAY_CHECKED_OUT'));
});

test('AUD19-5. Combining entity + action narrows correctly', async () => {
  const admin = await loginAs('admin');
  const match = await api('/api/admin/audit-logs?entity_type=BOOKING&action=STAY_CHECKED_IN&q=AUD19-&pageSize=100', { token: admin });
  assert.equal(match.json.total, 4, 'BOOKING + STAY_CHECKED_IN keeps all 4');
  const miss = await api('/api/admin/audit-logs?entity_type=BOOKING&action=STAY_CHECKED_OUT&q=AUD19-&pageSize=100', { token: admin });
  assert.equal(miss.json.total, 0, 'BOOKING + STAY_CHECKED_OUT matches nothing');
  assert.deepEqual(miss.json.logs, []);
  const pay = await api('/api/admin/audit-logs?entity_type=PAYMENT&action=PAYMENT_RECORDED&q=AUD19-&pageSize=100', { token: admin });
  assert.equal(pay.json.total, 3, 'PAYMENT + PAYMENT_RECORDED keeps all 3');
});

test('AUD19-6. Text search matches record id, username and reason', async () => {
  const admin = await loginAs('admin');
  const byId = await api('/api/admin/audit-logs?q=AUD19-BK-2', { token: admin });
  assert.equal(byId.json.total, 1, 'one row has entity_id AUD19-BK-2');
  assert.equal(byId.json.logs[0].entity_id, 'AUD19-BK-2');
  const byUser = await api('/api/admin/audit-logs?q=audit_user_b', { token: admin });
  assert.equal(byUser.json.total, 3, 'audit_user_b wrote exactly the 3 STAY rows');
  assert.ok(byUser.json.logs.every((l: { username: string }) => l.username === 'audit_user_b'));
  const byReason = await api('/api/admin/audit-logs?q=AUD19-REASON-CHECKOUT', { token: admin });
  assert.equal(byReason.json.total, 3, 'reason search finds the 3 check-out rows');
  const none = await api('/api/admin/audit-logs?q=AUD19-NO-SUCH-ROW', { token: admin });
  assert.equal(none.json.total, 0);
});

test('AUD19-7. Pagination pages through the filtered set', async () => {
  const admin = await loginAs('admin');
  const p1 = await api('/api/admin/audit-logs?q=AUD19-&page=1&pageSize=5', { token: admin });
  assert.equal(p1.json.total, 12);
  assert.equal(p1.json.totalPages, 3);
  assert.equal(p1.json.logs.length, 5);
  const p2 = await api('/api/admin/audit-logs?q=AUD19-&page=2&pageSize=5', { token: admin });
  assert.equal(p2.json.logs.length, 5);
  const p3 = await api('/api/admin/audit-logs?q=AUD19-&page=3&pageSize=5', { token: admin });
  assert.equal(p3.json.logs.length, 2, 'last page holds the remainder');
  const ids1 = p1.json.logs.map((l: { id: number }) => l.id);
  const ids2 = p2.json.logs.map((l: { id: number }) => l.id);
  const ids3 = p3.json.logs.map((l: { id: number }) => l.id);
  assert.equal(new Set([...ids1, ...ids2, ...ids3]).size, 12, 'pages are disjoint and cover all 12 rows');
  // Newest first: ids descend across pages.
  assert.ok(ids1[0] > ids2[0] && ids2[0] > ids3[0], 'newest rows first');
});
