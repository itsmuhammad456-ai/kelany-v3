import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

/**
 * Pending-aging escalation tests (program item 17, GAP §17 — V2's
 * "pending alerts after 2 days and 5 days").
 *
 * Every test boots its own FRESH-SEED app+DB. Push drain is disabled
 * (KELANY_DISABLE_PUSH_DRAIN) so no test touches the network.
 *
 * Coverage:
 * 1. A 2-day-old pending request fires tier 1 to its requester
 *    (warning, /approvals link); a 1-day-old request fires nothing.
 * 2. A 5-day-old pending request fires tier 2 to the manager
 *    (error severity) AND tier 1 to its requester; the receptionist
 *    never sees the tier-2 row.
 * 3. Each tier fires ONCE per request: repeated digests add nothing,
 *    and reading (dismissing) the bell row does NOT re-fire it — the
 *    pending_aging_escalations table is the record of what was sent.
 * 4. The master switch off prevents escalation; custom thresholds are
 *    honoured (tier1=3 / tier2=7); tier2 <= tier1 is rejected 400.
 *
 * Test data only: synthetic request numbers TEST-AGING-* and a
 * synthetic expense reason — no real names, numbers or amounts.
 */

process.env.KELANY_DISABLE_PUSH_DRAIN = '1';

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-aging-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  const { setupWebSocket } = await import('../server/ws.ts');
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
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

/** UTC 'YYYY-MM-DD HH:MM:SS' exactly N days ago. */
function utcDaysAgo(days: number): string {
  return new Date(Date.now() - days * 86400000).toISOString().slice(0, 19).replace('T', ' ');
}

function insertPendingRequest(requestNumber: string, daysAgo: number, requestedById: number): number {
  const db = getDb();
  const res = db
    .prepare(
      `INSERT INTO approval_requests
         (property_id, request_number, operation_type, entity_type, entity_id,
          amount, currency, reason, payload_json, status, current_level, required_levels,
          requested_by, requested_at)
       VALUES (1, ?, 'EXPENSE_PAYMENT', 'EXPENSE', '0', 500, 'EGP',
               'مصروف اختبار — تصعيد تقادم المعلق', '{}', 'PENDING_APPROVAL', 1, 1, ?, ?)`
    )
    .run(requestNumber, requestedById, utcDaysAgo(daysAgo));
  return Number(res.lastInsertRowid);
}

function userId(username: string): number {
  const db = getDb();
  const row = db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number };
  return Number(row.id);
}

async function runDigests(api: ReturnType<typeof makeApi>, token: string) {
  const res = await api('/api/notifications/digests', { method: 'POST', token });
  assert.equal(res.status, 200, `Digests failed: ${JSON.stringify(res.json)}`);
  return res.json as { created: string[] };
}

async function listNotifications(
  api: ReturnType<typeof makeApi>,
  token: string,
  category: string
): Promise<Array<Record<string, any>>> {
  const res = await api(`/api/notifications?category=${category}&limit=50`, { token });
  assert.equal(res.status, 200, `List notifications failed: ${JSON.stringify(res.json)}`);
  return (res.json.notifications || []) as Array<Record<string, any>>;
}

function rowsFor(rows: Array<Record<string, any>>, requestNumber: string) {
  return rows.filter((r) => {
    try {
      return JSON.parse(String(r.data_json || '{}')).requestNumber === requestNumber;
    } catch {
      return false;
    }
  });
}

function escalationRows(approvalRequestId: number, tier: number): number {
  const db = getDb();
  const row = db
    .prepare('SELECT COUNT(*) AS cnt FROM pending_aging_escalations WHERE approval_request_id = ? AND tier = ?')
    .get(approvalRequestId, tier) as { cnt: number };
  return Number(row.cnt);
}

test('1. Tier 1 fires at 2 days to the requester; a 1-day-old request fires nothing', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const recId = userId('reception');

    const twoDayId = insertPendingRequest('TEST-AGING-2D', 2, recId);
    const oneDayId = insertPendingRequest('TEST-AGING-1D', 1, recId);

    const digest = await runDigests(api, mgr);
    assert.ok(digest.created.includes('PENDING_AGING_TIER1'), `tier 1 should fire: ${JSON.stringify(digest.created)}`);
    assert.ok(!digest.created.includes('PENDING_AGING_TIER2'), 'tier 2 must not fire yet');

    // The requester sees his tier-1 reminder (warning, /approvals link).
    const recTier1 = rowsFor(await listNotifications(api, rec, 'PENDING_AGING_TIER1'), 'TEST-AGING-2D');
    assert.equal(recTier1.length, 1, 'requester must see exactly one tier-1 row');
    assert.equal(recTier1[0].severity, 'warning');
    assert.equal(recTier1[0].link_route, '/approvals');
    assert.equal(String(recTier1[0].entity_id), String(twoDayId));
    assert.equal(escalationRows(twoDayId, 1), 1, 'tier-1 send must be recorded');
    assert.equal(escalationRows(twoDayId, 2), 0, 'tier 2 must not be recorded yet');

    // The 1-day-old request fires nothing for anyone.
    assert.equal(rowsFor(await listNotifications(api, rec, 'PENDING_AGING_TIER1'), 'TEST-AGING-1D').length, 0);
    assert.equal(rowsFor(await listNotifications(api, mgr, 'PENDING_AGING_TIER2'), 'TEST-AGING-1D').length, 0);
    assert.equal(escalationRows(oneDayId, 1), 0);
    assert.equal(escalationRows(oneDayId, 2), 0);

    // The manager does NOT see the requester's tier-1 nudge.
    assert.equal(rowsFor(await listNotifications(api, mgr, 'PENDING_AGING_TIER1'), 'TEST-AGING-2D').length, 0);
  } finally {
    await close();
  }
});

test('2. Tier 2 fires at 5 days to the manager (error) and tier 1 to the requester; reception never sees tier 2', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const recId = userId('reception');

    const fiveDayId = insertPendingRequest('TEST-AGING-5D', 5, recId);
    const digest = await runDigests(api, mgr);
    assert.ok(digest.created.includes('PENDING_AGING_TIER1'), 'tier 1 fires too (2-day threshold passed)');
    assert.ok(digest.created.includes('PENDING_AGING_TIER2'), 'tier 2 must fire at 5 days');

    const mgrTier2 = rowsFor(await listNotifications(api, mgr, 'PENDING_AGING_TIER2'), 'TEST-AGING-5D');
    assert.equal(mgrTier2.length, 1, 'manager must see exactly one tier-2 row');
    assert.equal(mgrTier2[0].severity, 'error');
    assert.equal(mgrTier2[0].link_route, '/approvals');
    assert.equal(String(mgrTier2[0].entity_id), String(fiveDayId));
    assert.equal(escalationRows(fiveDayId, 1), 1);
    assert.equal(escalationRows(fiveDayId, 2), 1);

    // Tier 1 went to the requester as well.
    assert.equal(rowsFor(await listNotifications(api, rec, 'PENDING_AGING_TIER1'), 'TEST-AGING-5D').length, 1);
    // The receptionist never sees the manager escalation.
    assert.equal(rowsFor(await listNotifications(api, rec, 'PENDING_AGING_TIER2'), 'TEST-AGING-5D').length, 0);
    // The system admin sees the SAME single row via the visibility
    // bridge (HOTEL_MANAGER-targeted rows are visible to
    // SYSTEM_ADMIN) — never a duplicate second row.
    const admin = await loginAs(api, 'admin');
    assert.equal(rowsFor(await listNotifications(api, admin, 'PENDING_AGING_TIER2'), 'TEST-AGING-5D').length, 1);
  } finally {
    await close();
  }
});

test('3. Each tier fires once per request — repeated digests and a read bell row never re-fire', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const recId = userId('reception');

    const fiveDayId = insertPendingRequest('TEST-AGING-ONCE', 5, recId);
    await runDigests(api, mgr);
    await runDigests(api, mgr);
    await runDigests(api, mgr);

    assert.equal(rowsFor(await listNotifications(api, mgr, 'PENDING_AGING_TIER2'), 'TEST-AGING-ONCE').length, 1);
    assert.equal(rowsFor(await listNotifications(api, rec, 'PENDING_AGING_TIER1'), 'TEST-AGING-ONCE').length, 1);
    assert.equal(escalationRows(fiveDayId, 1), 1);
    assert.equal(escalationRows(fiveDayId, 2), 1);

    // Read (dismiss) both bell rows, then run the digest again: the
    // tiers must NOT re-fire — the escalation table, not the dedup
    // key, is the once-only record.
    const t1 = rowsFor(await listNotifications(api, rec, 'PENDING_AGING_TIER1'), 'TEST-AGING-ONCE')[0];
    const t2 = rowsFor(await listNotifications(api, mgr, 'PENDING_AGING_TIER2'), 'TEST-AGING-ONCE')[0];
    for (const [token, id] of [[rec, t1.id], [mgr, t2.id]] as const) {
      const r = await api('/api/notifications/read', { method: 'POST', token, body: { id } });
      assert.equal(r.status, 200, `Mark read failed: ${JSON.stringify(r.json)}`);
    }
    const digest = await runDigests(api, mgr);
    assert.ok(!digest.created.includes('PENDING_AGING_TIER1'), 'tier 1 must not re-fire after read');
    assert.ok(!digest.created.includes('PENDING_AGING_TIER2'), 'tier 2 must not re-fire after read');
    assert.equal(rowsFor(await listNotifications(api, mgr, 'PENDING_AGING_TIER2'), 'TEST-AGING-ONCE').length, 1);
    assert.equal(rowsFor(await listNotifications(api, rec, 'PENDING_AGING_TIER1'), 'TEST-AGING-ONCE').length, 1);
    assert.equal(escalationRows(fiveDayId, 1), 1);
    assert.equal(escalationRows(fiveDayId, 2), 1);
  } finally {
    await close();
  }
});

test('4. Master switch off prevents escalation; custom thresholds honoured; tier2 <= tier1 rejected', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const recId = userId('reception');

    // --- Switch the whole feature off: a 5-day-old request escalates nothing.
    const off = await api('/api/settings', {
      method: 'PUT',
      token: mgr,
      body: { settings: { pending_aging_enabled: '0' } }
    });
    assert.equal(off.status, 200, `Settings PUT failed: ${JSON.stringify(off.json)}`);
    assert.equal(String(off.json.settings.pending_aging_enabled), '0');

    const offId = insertPendingRequest('TEST-AGING-OFF', 5, recId);
    const digestOff = await runDigests(api, mgr);
    assert.ok(!digestOff.created.includes('PENDING_AGING_TIER1'), 'tier 1 must not fire while off');
    assert.ok(!digestOff.created.includes('PENDING_AGING_TIER2'), 'tier 2 must not fire while off');
    assert.equal(escalationRows(offId, 1), 0);
    assert.equal(escalationRows(offId, 2), 0);

    // --- Custom thresholds tier1=3 / tier2=7: a 2-day-old request
    // fires nothing, a 4-day-old fires tier 1 only, a 7-day-old both.
    const custom = await api('/api/settings', {
      method: 'PUT',
      token: mgr,
      body: { settings: { pending_aging_enabled: '1', pending_aging_tier1_days: '3', pending_aging_tier2_days: '7' } }
    });
    assert.equal(custom.status, 200, `Settings PUT failed: ${JSON.stringify(custom.json)}`);
    assert.equal(String(custom.json.settings.pending_aging_tier1_days), '3');
    assert.equal(String(custom.json.settings.pending_aging_tier2_days), '7');

    const twoId = insertPendingRequest('TEST-AGING-C2', 2, recId);
    const fourId = insertPendingRequest('TEST-AGING-C4', 4, recId);
    const sevenId = insertPendingRequest('TEST-AGING-C7', 7, recId);
    await runDigests(api, mgr);
    assert.equal(escalationRows(twoId, 1), 0, '2 days < custom tier 1 (3)');
    assert.equal(escalationRows(fourId, 1), 1, '4 days >= custom tier 1 (3)');
    assert.equal(escalationRows(fourId, 2), 0, '4 days < custom tier 2 (7)');
    assert.equal(escalationRows(sevenId, 1), 1);
    assert.equal(escalationRows(sevenId, 2), 1, '7 days >= custom tier 2 (7)');
    assert.equal(rowsFor(await listNotifications(api, mgr, 'PENDING_AGING_TIER2'), 'TEST-AGING-C7').length, 1);

    // --- Invalid: tier 2 at or before tier 1 is rejected 400.
    const bad = await api('/api/settings', {
      method: 'PUT',
      token: mgr,
      body: { settings: { pending_aging_tier2_days: '3' } }
    });
    assert.equal(bad.status, 400, `tier2=3 with tier1=3 must be rejected: ${JSON.stringify(bad.json)}`);
    assert.equal(bad.json.error, 'INVALID_SETTING_pending_aging_tier2_days');
  } finally {
    await close();
  }
});
