import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

/**
 * Postgres dialect leftovers (post-rebase fix): the three SQLite-only
 * expressions that would error on Postgres —
 *   1. julianday() avg cleaning minutes (operationsRoutes board),
 *   2. date(ar.requested_at) from/to filters (financeRoutes approvals),
 *   3. date(p.created_at) BETWEEN prefilter (collectionService —
 *      covered by collections.test.ts collectedToday amounts).
 * These tests prove the replacements return the SAME figures as the
 * old SQLite semantics, computed here with the old SQL directly.
 *
 * Round 3 (live API verification on the Supabase cloud DB): three
 * endpoints crashed on Postgres — bookings GROUP_CONCAT, dashboard
 * untyped `(? IS NULL OR ...)` parameter, reports/summary loose
 * GROUP BY — plus the sweep fixes (json_extract -> ->>, CAST(entity_id
 * AS INTEGER), RETURNING id on no-id tables, strict GROUP BY/HAVING).
 * Tests 3-7 prove the replacements match the old SQLite semantics.
 *
 * Round 4 (live phone scan on the cloud DB): integer writes into
 * boolean columns — ocr_documents.requires_human_review literal 1
 * crashed the scan modal on Postgres. Sweep fixed every reachable
 * site (expense duplicate_warning/active, payments FX flags, COA
 * is_postable, cash box/container is_shared/is_active/is_mirror
 * literals + 0/1 fallbacks). Test 8 proves the fixed writes store
 * the same 0/1 as the old integer writes.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-pg-dialect-${Date.now()}-${bootN}.db`);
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

test('1. avgCleaningMinutes equals the old julianday AVG exactly (incl. cross-midnight + unparseable row)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const db = getDb();
    const prop = db.prepare('SELECT id FROM properties ORDER BY id LIMIT 1').get() as { id: number };
    const room = db
      .prepare('SELECT id FROM rooms WHERE property_id = ? ORDER BY id LIMIT 1')
      .get(prop.id) as { id: number };

    const workDate = '2026-01-15';
    const plant = (status: string, started: string | null, completed: string | null, wd: string) =>
      db
        .prepare(
          `INSERT INTO housekeeping_tasks (property_id, room_id, status, started_at, completed_at, work_date)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(prop.id, room.id, status, started, completed, wd);

    // Countable READY rows: 30 + 61 + 30 (cross-midnight) minutes.
    plant('READY', '2026-01-15 10:00:00', '2026-01-15 10:30:00', workDate);
    plant('READY', '2026-01-15 11:00:00', '2026-01-15 12:01:00', workDate);
    plant('READY', '2026-01-15 23:50:00', '2026-01-16 00:20:00', workDate);
    // Excluded by the old AVG too: unparseable completed_at (julianday
    // NULL), NULL started_at, non-READY status, other work_date.
    plant('READY', '2026-01-15 09:00:00', 'not-a-timestamp', workDate);
    plant('READY', null, '2026-01-15 09:30:00', workDate);
    plant('IN_PROGRESS', '2026-01-15 08:00:00', '2026-01-15 09:00:00', workDate);
    plant('READY', '2026-01-14 10:00:00', '2026-01-14 12:00:00', '2026-01-14');

    // Old semantics, computed with the original SQLite expression.
    const old = db
      .prepare(
        `SELECT AVG((julianday(completed_at) - julianday(started_at)) * 24 * 60) AS avg_min
         FROM housekeeping_tasks
         WHERE property_id = ? AND work_date = ? AND status = 'READY'
           AND started_at IS NOT NULL AND completed_at IS NOT NULL`
      )
      .get(prop.id, workDate) as { avg_min: number | null };
    assert.ok(old.avg_min !== null);
    assert.equal(Math.round(old.avg_min), 40, 'hand-computed: (30+61+30)/3 = 40.33 -> 40');

    const board = await api(`/api/housekeeping/board?workDate=${workDate}`, { token: mgr });
    assert.equal(board.status, 200, JSON.stringify(board.json));
    assert.equal(board.json.kpis.avgCleaningMinutes, Math.round(old.avg_min));

    // A day with no countable rows averages to null, like AVG over none.
    const empty = await api('/api/housekeeping/board?workDate=2026-01-10', { token: mgr });
    assert.equal(empty.status, 200, JSON.stringify(empty.json));
    assert.equal(empty.json.kpis.avgCleaningMinutes, null);
  } finally {
    await close();
  }
});

test('2. Approvals from/to range filters match date(requested_at) at the day boundaries', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const db = getDb();

    // Move the seeded approval to the last second of 2026-01-15.
    const row = db.prepare('SELECT id FROM approval_requests ORDER BY id LIMIT 1').get() as { id: number };
    db.prepare(`UPDATE approval_requests SET requested_at = '2026-01-15 23:59:59' WHERE id = ?`).run(row.id);

    const idsFor = async (q: string): Promise<number[]> => {
      const r = await api(`/api/approvals${q}`, { token: admin });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return (r.json.approvals as Array<Record<string, unknown>>).map((a) => Number(a.id));
    };
    // Old semantics for the same row, via the original expression.
    const oldIncludes = (from: string, to: string): boolean => {
      const r = db
        .prepare(
          `SELECT COUNT(*) AS c FROM approval_requests
           WHERE id = ? AND date(requested_at) >= ? AND date(requested_at) <= ?`
        )
        .get(row.id, from, to) as { c: number };
      return r.c > 0;
    };

    for (const [from, to] of [
      ['2026-01-15', '2026-01-15'], // the day itself: included
      ['2026-01-16', '2026-01-16'], // day after: excluded
      ['2026-01-14', '2026-01-14'], // day before: excluded
      ['2026-01-01', '2026-01-31'] // containing range: included
    ] as const) {
      const ids = await idsFor(`?from=${from}&to=${to}`);
      assert.equal(
        ids.includes(row.id),
        oldIncludes(from, to),
        `from=${from} to=${to} must match date(requested_at) semantics`
      );
    }
  } finally {
    await close();
  }
});


test('3. bookings payment_methods equals GROUP_CONCAT(DISTINCT ...) per booking (dup + REJECTED excluded)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const db = getDb();
    const prop = db.prepare('SELECT id FROM properties ORDER BY id LIMIT 1').get() as { id: number };
    const booking = db
      .prepare('SELECT id FROM bookings WHERE property_id = ? ORDER BY id DESC LIMIT 1')
      .get(prop.id) as { id: number };
    const box = db
      .prepare("SELECT id FROM cash_boxes WHERE property_id = ? AND code = 'CB-FD'")
      .get(prop.id) as { id: number };
    const user = db.prepare("SELECT id FROM users WHERE username = 'manager'").get() as { id: number };

    // Plant: duplicate CASH, one CARD, one REJECTED WALLET (excluded).
    const plant = (num: string, method: string, status: string) =>
      db
        .prepare(
          `INSERT INTO payments (property_id, payment_number, direction, booking_id, cash_box_id,
             payment_method, amount, currency, status, gateway_status, recorded_by)
           VALUES (?, ?, 'INBOUND', ?, ?, ?, 100, 'EGP', ?, 'NOT_APPLICABLE', ?)`
        )
        .run(prop.id, num, booking.id, box.id, method, status, user.id);
    plant('PAY-DIALECT-1', 'CASH', 'APPROVED');
    plant('PAY-DIALECT-2', 'CASH', 'APPROVED');
    plant('PAY-DIALECT-3', 'CARD', 'PENDING_APPROVAL');
    plant('PAY-DIALECT-4', 'WALLET', 'REJECTED');

    const res = await api('/api/reservations/bookings?limit=200', { token: mgr });
    assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 300));
    const rows = res.json.bookings as Array<{ id: number; payment_methods: string | null }>;
    assert.ok(rows.length > 0);
    const asSet = (v: string | null) => (v === null ? null : v.split(',').sort());
    for (const r of rows) {
      const old = db
        .prepare(
          `SELECT GROUP_CONCAT(DISTINCT pm.payment_method) AS m FROM payments pm
           WHERE pm.booking_id = ? AND pm.status != 'REJECTED'`
        )
        .get(r.id) as { m: string | null };
      assert.deepEqual(asSet(r.payment_methods), asSet(old.m), `booking ${r.id} payment_methods`);
    }
    const planted = rows.find((r) => r.id === booking.id);
    assert.ok(planted, 'planted booking present');
    assert.ok(asSet(planted.payment_methods)?.includes('CASH'));
    assert.ok(asSet(planted.payment_methods)?.includes('CARD'));
    assert.ok(!asSet(planted.payment_methods)?.includes('WALLET'), 'REJECTED method excluded');
  } finally {
    await close();
  }
});

test('4. dashboard + getAvailableRooms exclusion match (? IS NULL OR s.id != ?) semantics', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const dash = await api('/api/dashboard', { token: mgr });
    assert.equal(dash.status, 200, JSON.stringify(dash.json).slice(0, 300));

    const db = getDb();
    const prop = db.prepare('SELECT id FROM properties ORDER BY id LIMIT 1').get() as { id: number };
    const stay = db
      .prepare(
        `SELECT id, room_id, check_in_date, check_out_date FROM stays
         WHERE property_id = ? AND status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
         ORDER BY id LIMIT 1`
      )
      .get(prop.id) as { id: number; room_id: number; check_in_date: string; check_out_date: string } | undefined;
    assert.ok(stay, 'seed has an active stay');

    const { getDb: getAsyncDb } = await import('../server/db/database.ts');
    const { getAvailableRooms } = await import('../server/services/reservationService.ts');
    const adb = getAsyncDb();
    // Without exclusion the stay blocks its room; excluding the stay
    // frees it — exactly what (? IS NULL OR s.id != ?) computed.
    const blocked = await getAvailableRooms(adb, prop.id, stay.check_in_date, stay.check_out_date);
    assert.ok(!blocked.some((r) => Number(r.id) === stay.room_id), 'room blocked without exclusion');
    const freed = await getAvailableRooms(adb, prop.id, stay.check_in_date, stay.check_out_date, undefined, stay.id);
    assert.ok(freed.some((r) => Number(r.id) === stay.room_id), 'room freed when its stay is excluded');
    assert.equal(freed.length, blocked.length + 1, 'only the excluded stay room changes');
  } finally {
    await close();
  }
});

test('5. reports/summary cash-flow GROUP BY 1 equals GROUP BY COALESCE(cb.currency, ?) rows', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const db = getDb();
    const prop = db.prepare('SELECT id FROM properties ORDER BY id LIMIT 1').get() as { id: number };
    const egpBox = db
      .prepare("SELECT id, account_id FROM cash_boxes WHERE property_id = ? AND code = 'CB-FD'")
      .get(prop.id) as { id: number; account_id: number };
    // A USD box + planted transactions in a far-future window so seed
    // rows cannot pollute the figures.
    const usdBoxRes = db
      .prepare(
        `INSERT INTO cash_boxes (property_id, code, name_ar, name_en, box_type, currency, account_id)
         VALUES (?, 'CB-DIALECT-USD', 'دولار', 'USD box', 'CASH', 'USD', ?)`
      )
      .run(prop.id, egpBox.account_id);
    const usdBox = Number(usdBoxRes.lastInsertRowid);
    const plantTx = (boxId: number, txType: string, signed: number) =>
      db
        .prepare(
          `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, description, created_at)
           VALUES (?, ?, ?, ?, ?, 0, 'dialect test', '2030-01-15 10:00:00')`
        )
        .run(prop.id, boxId, txType, Math.abs(signed), signed);
    plantTx(egpBox.id, 'RECEIPT', 300);
    plantTx(egpBox.id, 'PAYMENT', -120);
    plantTx(egpBox.id, 'TRANSFER_IN', 999); // excluded from inflows
    plantTx(egpBox.id, 'TRANSFER_OUT', -888); // excluded from outflows
    plantTx(usdBox, 'RECEIPT', 200);
    plantTx(usdBox, 'PAYMENT', -50);

    const cfSql = (groupBy: string) =>
      `SELECT COALESCE(cb.currency, ?) AS currency,
         COALESCE(SUM(CASE WHEN cbt.signed_amount > 0 AND cbt.tx_type != 'TRANSFER_IN' THEN cbt.signed_amount ELSE 0 END), 0) AS cash_inflows,
         COALESCE(SUM(CASE WHEN cbt.signed_amount < 0 AND cbt.tx_type != 'TRANSFER_OUT' THEN ABS(cbt.signed_amount) ELSE 0 END), 0) AS cash_outflows
       FROM cash_box_transactions cbt
       LEFT JOIN cash_boxes cb ON cb.id = cbt.cash_box_id
       WHERE cbt.property_id = ? AND date(cbt.created_at) >= ? AND date(cbt.created_at) <= ?
       GROUP BY ${groupBy} ORDER BY currency`;
    const oldRows = db.prepare(cfSql('COALESCE(cb.currency, ?)')).all('EGP', prop.id, '2030-01-01', '2030-01-31', 'EGP');
    const newRows = db.prepare(cfSql('1')).all('EGP', prop.id, '2030-01-01', '2030-01-31');
    assert.deepEqual(newRows, oldRows, 'GROUP BY 1 rows identical to old grouping');
    assert.deepEqual(
      (newRows as Array<Record<string, unknown>>).map((r) => [r.currency, r.cash_inflows, r.cash_outflows]),
      [['EGP', 300, 120], ['USD', 200, 50]]
    );

    const res = await api('/api/reports/summary?startDate=2030-01-01&endDate=2030-01-31', { token: mgr });
    assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 300));
    const cf = res.json.statements.cashFlow as { cashInflows: number; cashOutflows: number };
    // EGP part is exact; USD converts at the stored rate or is
    // excluded with a warning — never added 1:1 silently. Either way
    // inflows >= 300 and the EGP-only floor holds.
    assert.ok(cf.cashInflows >= 300, `cashInflows ${cf.cashInflows}`);
    assert.ok(cf.cashOutflows >= 120, `cashOutflows ${cf.cashOutflows}`);
  } finally {
    await close();
  }
});

test('6. approvals direction (->>) + entity_id text join match json_extract / CAST semantics', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const db = getDb();
    const prop = db.prepare('SELECT id FROM properties ORDER BY id LIMIT 1').get() as { id: number };
    const user = db.prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number };
    const payment = db
      .prepare('SELECT id, payment_number FROM payments WHERE property_id = ? ORDER BY id LIMIT 1')
      .get(prop.id) as { id: number; payment_number: string };

    const plant = (num: string, op: string, entityId: string, payload: Record<string, unknown>) =>
      Number(
        db
          .prepare(
            `INSERT INTO approval_requests (property_id, request_number, operation_type, entity_type, entity_id,
               reason, payload_json, status, required_levels, requested_by)
             VALUES (?, ?, ?, 'PAYMENT', ?, 'dialect test', ?, 'PENDING_APPROVAL', 1, ?)`
          )
          .run(prop.id, num, op, entityId, JSON.stringify(payload), user.id).lastInsertRowid
      );
    const outId = plant('APR-DIALECT-OUT', 'PAYMENT_RECEIPT', String(payment.id), { direction: 'OUTBOUND' });
    const inId = plant('APR-DIALECT-IN', 'PAYMENT_RECEIPT', 'SHARE-ALL', {});
    const emptyId = plant('APR-DIALECT-EMPTY', 'PAYMENT_RECEIPT', 'SHARE-ALL', { direction: '' });
    const refundId = plant('APR-DIALECT-REF', 'REFUND', 'SHARE-ALL', {});

    // Old semantics via the original SQLite expression.
    const oldDir = (id: number) =>
      (
        db
          .prepare(
            `SELECT CASE WHEN ar.operation_type = 'PAYMENT_RECEIPT'
               THEN COALESCE(NULLIF(json_extract(ar.payload_json, '$.direction'), ''), 'INBOUND')
               WHEN ar.operation_type IN ('REFUND','EXPENSE_PAYMENT','SALARY_ADVANCE','PAYROLL_RUN','PARTNER_WITHDRAWAL')
               THEN 'OUTBOUND' ELSE NULL END AS d
             FROM approval_requests ar WHERE ar.id = ?`
          )
          .get(id) as { d: string | null }
      ).d;

    const res = await api('/api/approvals?status=PENDING_APPROVAL', { token: admin });
    assert.equal(res.status, 200, JSON.stringify(res.json).slice(0, 300));
    const rows = res.json.approvals as Array<Record<string, unknown>>;
    for (const id of [outId, inId, emptyId, refundId]) {
      const row = rows.find((r) => Number(r.id) === id);
      assert.ok(row, `approval ${id} present`);
      assert.equal(row.direction, oldDir(id), `approval ${id} direction`);
    }
    assert.equal(rows.find((r) => Number(r.id) === outId)?.direction, 'OUTBOUND');
    assert.equal(rows.find((r) => Number(r.id) === inId)?.direction, 'INBOUND');
    assert.equal(rows.find((r) => Number(r.id) === emptyId)?.direction, 'INBOUND');
    // entity_id text join: numeric id joins its payment (visible via
    // container_kind through p.container_id); the non-numeric
    // 'SHARE-ALL' joins nothing (old CAST yielded 0, matching no row).
    const container = db
      .prepare('SELECT id, kind FROM cash_containers WHERE property_id = ? ORDER BY id LIMIT 1')
      .get(prop.id) as { id: number; kind: string };
    db.prepare('UPDATE payments SET container_id = ? WHERE id = ?').run(container.id, payment.id);
    const res2 = await api('/api/approvals?status=PENDING_APPROVAL', { token: admin });
    assert.equal(res2.status, 200);
    const rows2 = res2.json.approvals as Array<Record<string, unknown>>;
    const joined = rows2.find((r) => Number(r.id) === outId) as Record<string, unknown>;
    assert.equal(joined.container_kind, container.kind, 'numeric entity_id joins its payment');
    const unjoined = rows2.find((r) => Number(r.id) === inId) as Record<string, unknown>;
    assert.equal(unjoined.container_kind, null, 'non-numeric entity_id joins no payment');

    const filtered = await api('/api/approvals?status=PENDING_APPROVAL&direction=OUTBOUND', { token: admin });
    assert.equal(filtered.status, 200);
    const fIds = (filtered.json.approvals as Array<Record<string, unknown>>).map((r) => Number(r.id));
    assert.ok(fIds.includes(outId) && fIds.includes(refundId));
    assert.ok(!fIds.includes(inId) && !fIds.includes(emptyId));
  } finally {
    await close();
  }
});

test('7. no-id table INSERTs carry explicit RETURNING (pg adapter would append RETURNING id)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const db = getDb();
    const prop = db.prepare('SELECT id FROM properties ORDER BY id LIMIT 1').get() as { id: number };

    // The four statements exactly as the app issues them (SQLite
    // accepts RETURNING; on Postgres the explicit RETURNING stops the
    // adapter appending RETURNING id to tables with no id column).
    const role = db.prepare('SELECT id FROM roles ORDER BY id LIMIT 1').get() as { id: number };
    const perm = db
      .prepare('SELECT id FROM permissions WHERE id NOT IN (SELECT permission_id FROM role_permissions WHERE role_id = ?) LIMIT 1')
      .get(role.id) as { id: number } | undefined;
    if (perm) {
      db.prepare('INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?) RETURNING role_id').run(role.id, perm.id);
      db.prepare('DELETE FROM role_permissions WHERE role_id = ? AND permission_id = ?').run(role.id, perm.id);
    }
    db.prepare(
      `INSERT INTO collection_reminder_state (property_id, period_key, shown_count, last_shown_at, updated_at)
       VALUES (?, 'dialect', 1, ?, ?)
       ON CONFLICT(property_id) DO UPDATE
         SET period_key = excluded.period_key, shown_count = excluded.shown_count,
             last_shown_at = excluded.last_shown_at, updated_at = excluded.updated_at
       RETURNING property_id`
    ).run(prop.id, new Date().toISOString(), new Date().toISOString());
    db.prepare(
      `INSERT INTO notification_routing_rules (property_id, type, target_role_code, channel)
       VALUES (?, 'DIALECT_TEST', 'HOTEL_MANAGER', 'bell') RETURNING property_id`
    ).run(prop.id);
    db.prepare("DELETE FROM notification_routing_rules WHERE property_id = ? AND type = 'DIALECT_TEST'").run(prop.id);

    // Endpoint-level: fb menu (stock-items strict rewrite) + tour
    // profit report (strict GROUP BY) + exceptions + checked-out-due
    // (strict GROUP BY / HAVING) all answer 200 on seeded data.
    for (const path of ['/api/fb/menu', '/api/fb/manage', '/api/tours/profit-report', '/api/fb/exceptions', '/api/fb/reports/checked-out-due']) {
      const r = await api(path, { token: admin });
      assert.equal(r.status, 200, `${path}: ${JSON.stringify(r.json).slice(0, 200)}`);
    }
  } finally {
    await close();
  }
});

test('8. boolean-column writes bind JS booleans / true-false literals, storing the same 0/1 as the old integer writes', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const reception = await loginAs(api, 'reception');
    const db = getDb();
    const prop = db.prepare('SELECT id, currency FROM properties ORDER BY id LIMIT 1').get() as { id: number; currency: string };
    const category = db
      .prepare('SELECT id, section FROM expense_categories WHERE property_id = ? ORDER BY id LIMIT 1')
      .get(prop.id) as { id: number; section: string };
    const container = db
      .prepare('SELECT id FROM cash_containers WHERE property_id = ? AND currency = ? ORDER BY id LIMIT 1')
      .get(prop.id, prop.currency) as { id: number };
    const box = db
      .prepare('SELECT id, is_shared, is_active FROM cash_boxes WHERE property_id = ? ORDER BY id LIMIT 1')
      .get(prop.id) as { id: number; is_shared: number; is_active: number };

    // OCR document insert (the live phone-scan crash): the fixed
    // statement's `true` literal stores exactly what the old integer
    // literal 1 stored; Postgres rejects the integer form outright.
    const adminRow = db.prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number };
    const ocrIns = db
      .prepare(
        `INSERT INTO ocr_documents (
          property_id, booking_id, document_type, image_path, raw_text, extracted_json,
          confidence_json, overall_confidence, status, requires_human_review, scanned_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_REVIEW', true, ?)`
      )
      .run(prop.id, null, 'NATIONAL_ID_FRONT', 'dialect-test.jpg', '', '{}', '{}', 0.5, adminRow.id);
    const ocrRow = db
      .prepare('SELECT requires_human_review, typeof(requires_human_review) AS ty FROM ocr_documents WHERE id = ?')
      .get(Number(ocrIns.lastInsertRowid)) as { requires_human_review: number; ty: string };
    assert.equal(ocrRow.requires_human_review, 1);
    assert.equal(ocrRow.ty, 'integer');

    // Expense duplicate_warning binding: first expense 0, identical
    // second expense 1 (receptionist path = pending, no posting).
    const expenseBody = {
      section: category.section,
      categoryId: category.id,
      amount: 37,
      containerId: container.id,
      payee: 'Dialect Test Payee',
      date: '2026-01-15',
      noReceiptReason: 'dialect test, no receipt available'
    };
    const e1 = await api('/api/expenses', { method: 'POST', token: reception, body: expenseBody });
    assert.equal(e1.status, 201, JSON.stringify(e1.json).slice(0, 300));
    const e2 = await api('/api/expenses', { method: 'POST', token: reception, body: expenseBody });
    assert.equal(e2.status, 201, JSON.stringify(e2.json).slice(0, 300));
    const dupRows = db
      .prepare('SELECT duplicate_warning FROM expenses WHERE property_id = ? AND amount = 37 ORDER BY id')
      .all(prop.id) as Array<{ duplicate_warning: number }>;
    assert.deepEqual(dupRows.map((r) => r.duplicate_warning), [0, 1]);

    // Expense template: create (true literal) -> active 1; update
    // without `active` (Boolean fallback) keeps 1; explicit false -> 0.
    const tpl = await api('/api/expenses/templates', {
      method: 'POST',
      token: admin,
      body: { nameAr: 'قالب اختبار', categoryId: category.id, amount: 100, dayOfMonth: 5, containerId: container.id }
    });
    assert.equal(tpl.status, 201, JSON.stringify(tpl.json).slice(0, 300));
    assert.equal(tpl.json.template.active, 1);
    const tplId = Number(tpl.json.template.id);
    const tplPut = await api(`/api/expenses/templates/${tplId}`, {
      method: 'PUT',
      token: admin,
      body: { nameAr: 'قالب اختبار 2', categoryId: category.id, amount: 120, dayOfMonth: 6, containerId: container.id }
    });
    assert.equal(tplPut.status, 200, JSON.stringify(tplPut.json).slice(0, 300));
    assert.equal(tplPut.json.template.active, 1, 'omitted active keeps stored value');
    const tplOff = await api(`/api/expenses/templates/${tplId}`, {
      method: 'PUT',
      token: admin,
      body: { nameAr: 'قالب اختبار 2', categoryId: category.id, amount: 120, dayOfMonth: 6, containerId: container.id, active: false }
    });
    assert.equal(tplOff.status, 200);
    assert.equal(tplOff.json.template.active, 0);

    // Cash container create (is_mirror false literal + GL account
    // auto-create is_postable true literal), then PATCH without
    // isActive (Boolean fallback preserves stored 1).
    const cont = await api('/api/cash/containers', {
      method: 'POST',
      token: admin,
      body: { code: 'CNT-DIALECT', nameAr: 'حاوية اختبار', kind: 'CASH', currency: prop.currency, boxIds: [box.id] }
    });
    assert.equal(cont.status, 201, JSON.stringify(cont.json).slice(0, 300));
    const contRow = db
      .prepare('SELECT id, is_mirror, is_active, account_id FROM cash_containers WHERE code = ?')
      .get('CNT-DIALECT') as { id: number; is_mirror: number; is_active: number; account_id: number };
    assert.equal(contRow.is_mirror, 0);
    assert.equal(contRow.is_active, 1);
    const glAcc = db
      .prepare('SELECT is_postable FROM chart_of_accounts WHERE id = ?')
      .get(contRow.account_id) as { is_postable: number };
    assert.equal(glAcc.is_postable, 1, 'auto-created GL account is postable');
    const contPatch = await api(`/api/cash/containers/${contRow.id}`, {
      method: 'PATCH',
      token: admin,
      body: { nameAr: 'حاوية اختبار معدلة' }
    });
    assert.equal(contPatch.status, 200, JSON.stringify(contPatch.json).slice(0, 300));
    const contAfter = db
      .prepare('SELECT is_active FROM cash_containers WHERE id = ?')
      .get(contRow.id) as { is_active: number };
    assert.equal(contAfter.is_active, 1, 'omitted isActive keeps stored value');

    // Cash box PATCH without isShared/isActive (Boolean fallbacks).
    const boxPatch = await api(`/api/cash/boxes/${box.id}`, {
      method: 'PATCH',
      token: admin,
      body: {}
    });
    assert.equal(boxPatch.status, 200, JSON.stringify(boxPatch.json).slice(0, 300));
    const boxAfter = db
      .prepare('SELECT is_shared, is_active FROM cash_boxes WHERE id = ?')
      .get(box.id) as { is_shared: number; is_active: number };
    assert.equal(boxAfter.is_shared, box.is_shared);
    assert.equal(boxAfter.is_active, box.is_active);

    // COA update without isPostable (Boolean fallback preserves 1).
    const coa = db
      .prepare('SELECT id, is_postable FROM chart_of_accounts WHERE property_id = ? AND is_postable = true ORDER BY id LIMIT 1')
      .get(prop.id) as { id: number; is_postable: number };
    const coaPut = await api(`/api/accounting/coa/${coa.id}`, {
      method: 'PUT',
      token: admin,
      body: {}
    });
    assert.equal(coaPut.status, 200, JSON.stringify(coaPut.json).slice(0, 300));
    const coaAfter = db
      .prepare('SELECT is_postable FROM chart_of_accounts WHERE id = ?')
      .get(coa.id) as { is_postable: number };
    assert.equal(coaAfter.is_postable, coa.is_postable);

    // Payment FX flags are real booleans now (bound into payments
    // exchange_rate_stale / manual_rate_override boolean columns).
    const { resolvePaymentFx } = await import('../server/routes/financeRoutes.ts');
    const { getDb: getAsyncDb } = await import('../server/db/database.ts');
    const fx = await resolvePaymentFx(getAsyncDb(), prop.id, { permissions: [] }, { currency: prop.currency, amount: 100 });
    assert.equal(fx.exchangeRateStale, false);
    assert.equal(fx.manualRateOverride, false);
  } finally {
    await close();
  }
});
