// Transactions Center (program item 5) — read-only unified view over the
// existing journal entries: filters really filter, pagination pages,
// writes are rejected, and accounting.view gates the endpoint.
// All data below is synthetic test data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { postJournalEntry } from '../server/services/accountingService.ts';

let server: http.Server;
let baseUrl: string;
const testDbPath = path.resolve(`./data/kelany-tx5-${Date.now()}.db`);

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

async function accountId(code: string): Promise<number> {
  return (await getDb().prepare(`SELECT id FROM chart_of_accounts WHERE code = ?`).get(code) as { id: number }).id;
}

async function userId(username: string): Promise<number> {
  return (await getDb().prepare(`SELECT id FROM users WHERE username = ?`).get(username) as { id: number }).id;
}

async function propertyId(): Promise<number> {
  return (await getDb().prepare(`SELECT id FROM properties LIMIT 1`).get() as { id: number }).id;
}

async function cashBoxId(code: string): Promise<number> {
  return (await getDb().prepare(`SELECT id FROM cash_boxes WHERE code = ?`).get(code) as { id: number }).id;
}

// Synthetic journals (balanced, posted via the real service):
// 1 FRONT_DESK POSTED system, cash 1102 (CB-FD), ref TX-REF-ROOM-1
// 2 FB_POS POSTED system, cash 1103 (CB-FB), ref TX-REF-FB-1
// 3 EXPENSES POSTED system, cash 1102 out, ref TX-REF-EXP-1
// 4 MANUAL DRAFT, 6 days old, ref TX-REF-DRAFT-1
// 5 MANUAL DRAFT, 1 day old, ref TX-REF-DRAFT-2
// 6 LAUNDRY POSTED system, cash 1102, ref TX-REF-LAUNDRY-1
// 7 FRONT_DESK POSTED then flipped to REVERSED by direct update, ref TX-REF-REV-1
async function seedTxJournals(): Promise<void> {
  const db = getDb();
  const pid = await propertyId();
  const accMgr = await userId('acc_manager');
  const admin = await userId('admin');
  const mk = async (opts: {
    source: string; ref: string; desc: string; manual?: boolean; draft?: boolean;
    by: number; debitCode: string; creditCode: string; amount: number;
  }) => {
    const out = await postJournalEntry(db, {
      propertyId: pid,
      sourceModule: opts.source,
      referenceNumber: opts.ref,
      description: opts.desc,
      isManual: !!opts.manual,
      status: opts.draft ? 'DRAFT' : 'POSTED',
      createdBy: opts.by,
      lines: [
        { accountId: await accountId(opts.debitCode), debit: opts.amount, credit: 0, description: opts.desc },
        { accountId: await accountId(opts.creditCode), debit: 0, credit: opts.amount, description: opts.desc }
      ]
    });
    return out.id;
  };
  await mk({ source: 'FRONT_DESK', ref: 'TX-REF-ROOM-1', desc: 'اختبار مركز معاملات — غرف', by: accMgr, debitCode: '1102', creditCode: '4101', amount: 5000 });
  await mk({ source: 'FB_POS', ref: 'TX-REF-FB-1', desc: 'اختبار مركز معاملات — بوفيه', by: admin, debitCode: '1103', creditCode: '4201', amount: 1200 });
  await mk({ source: 'EXPENSES', ref: 'TX-REF-EXP-1', desc: 'اختبار مركز معاملات — مصروف', by: accMgr, debitCode: '5201', creditCode: '1102', amount: 800 });
  const d1 = await mk({ source: 'MANUAL', ref: 'TX-REF-DRAFT-1', desc: 'اختبار مركز معاملات — معلق قديم', manual: true, draft: true, by: accMgr, debitCode: '1102', creditCode: '4101', amount: 300 });
  const d2 = await mk({ source: 'MANUAL', ref: 'TX-REF-DRAFT-2', desc: 'اختبار مركز معاملات — معلق جديد', manual: true, draft: true, by: admin, debitCode: '1102', creditCode: '4101', amount: 150 });
  await mk({ source: 'LAUNDRY', ref: 'TX-REF-LAUNDRY-1', desc: 'اختبار مركز معاملات — لاندري', by: admin, debitCode: '1102', creditCode: '4301', amount: 700 });
  const rev = await mk({ source: 'FRONT_DESK', ref: 'TX-REF-REV-1', desc: 'اختبار مركز معاملات — معكوس', by: accMgr, debitCode: '1102', creditCode: '4101', amount: 400 });
  await db.prepare(`UPDATE journal_entries SET created_at = datetime('now', '-6 days') WHERE id = ?`).run(d1);
  await db.prepare(`UPDATE journal_entries SET created_at = datetime('now', '-1 day') WHERE id = ?`).run(d2);
  await db.prepare(`UPDATE journal_entries SET status = 'REVERSED' WHERE id = ?`).run(rev);
}

test.before(async () => {
  const app = createApp({ dbPath: testDbPath, seed: true });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
  await seedTxJournals();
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

test('TX5-1. Endpoint is gated by accounting.view (same permission as the GL page)', async () => {
  const noToken = await api('/api/accounting/transactions');
  assert.equal(noToken.status, 401);
  const reception = await loginAs('reception'); // no accounting.view
  const denied = await api('/api/accounting/transactions', { token: reception });
  assert.equal(denied.status, 403, JSON.stringify(denied.json));
  const accMgr = await loginAs('acc_manager');
  const ok = await api('/api/accounting/transactions', { token: accMgr });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.ok(Array.isArray(ok.json.transactions));
  assert.ok(ok.json.total >= 7, `expected seed opening + 7 test journals, got ${ok.json.total}`);
  assert.ok(Array.isArray(ok.json.cashBoxes) && ok.json.cashBoxes.length >= 4);
  assert.ok(ok.json.cashBoxes.some((b: { code: string }) => b.code === 'CB-FD'));
});

test('TX5-2. Rows carry the derived fields: activity, cash boxes, pending age', async () => {
  const accMgr = await loginAs('acc_manager');
  const res = await api('/api/accounting/transactions?q=TX-REF-ROOM-1', { token: accMgr });
  assert.equal(res.status, 200);
  assert.equal(res.json.transactions.length, 1);
  const row = res.json.transactions[0];
  assert.equal(row.activity, 'ROOMS');
  assert.equal(row.status, 'POSTED');
  assert.equal(row.pending_age_days, null, 'posted entries have no pending age');
  assert.ok(Array.isArray(row.cash_boxes));
  assert.ok(row.cash_boxes.some((b: { code: string }) => b.code === 'CB-FD'), '1102 line maps to CB-FD');
  assert.equal(row.total_debit, 5000);
  assert.ok(Array.isArray(row.lines) && row.lines.length === 2, 'lines included for the read-only detail popup');

  const fb = await api('/api/accounting/transactions?q=TX-REF-FB-1', { token: accMgr });
  assert.equal(fb.json.transactions[0].activity, 'BUFFET');
  assert.ok(fb.json.transactions[0].cash_boxes.some((b: { code: string }) => b.code === 'CB-FB'));

  const exp = await api('/api/accounting/transactions?q=TX-REF-EXP-1', { token: accMgr });
  assert.equal(exp.json.transactions[0].activity, 'EXPENSES', 'expense journals show under EXPENSES activity (page itself stays separate)');

  const opening = await api('/api/accounting/transactions?q=JE-OPEN-001', { token: accMgr });
  assert.equal(opening.json.transactions.length, 1);
  assert.equal(opening.json.transactions[0].activity, 'OTHER', 'unmapped source_module falls into OTHER');
});

test('TX5-3. Status filter: pending / confirmed / reversed really filter', async () => {
  const accMgr = await loginAs('acc_manager');
  const drafts = await api('/api/accounting/transactions?status=DRAFT&limit=100', { token: accMgr });
  assert.equal(drafts.status, 200);
  assert.equal(drafts.json.total, 2, 'exactly the two seeded drafts');
  assert.ok(drafts.json.transactions.every((t: { status: string }) => t.status === 'DRAFT'));
  assert.ok(drafts.json.transactions.every((t: { pending_age_days: number | null }) => typeof t.pending_age_days === 'number'));

  const posted = await api('/api/accounting/transactions?status=POSTED&limit=100', { token: accMgr });
  assert.ok(posted.json.transactions.every((t: { status: string }) => t.status === 'POSTED'));
  assert.ok(posted.json.total >= 5);

  const reversed = await api('/api/accounting/transactions?status=REVERSED&limit=100', { token: accMgr });
  assert.equal(reversed.json.total, 1);
  assert.equal(reversed.json.transactions[0].reference_number, 'TX-REF-REV-1');
});

test('TX5-4. Pending-age buckets derive from created_at (DRAFT only)', async () => {
  const accMgr = await loginAs('acc_manager');
  const old = await api('/api/accounting/transactions?pendingAge=gt5', { token: accMgr });
  assert.equal(old.json.total, 1);
  assert.equal(old.json.transactions[0].reference_number, 'TX-REF-DRAFT-1');
  assert.ok(old.json.transactions[0].pending_age_days >= 6);

  const fresh = await api('/api/accounting/transactions?pendingAge=lt2', { token: accMgr });
  assert.equal(fresh.json.total, 1);
  assert.equal(fresh.json.transactions[0].reference_number, 'TX-REF-DRAFT-2');

  const mid = await api('/api/accounting/transactions?pendingAge=2-5', { token: accMgr });
  assert.equal(mid.json.total, 0, 'no seeded draft is 2-5 days old');
});

test('TX5-5. Activity, cash-box, type and date filters really filter', async () => {
  const accMgr = await loginAs('acc_manager');
  const buffet = await api('/api/accounting/transactions?activity=BUFFET&limit=100', { token: accMgr });
  assert.equal(buffet.json.total, 1);
  assert.equal(buffet.json.transactions[0].reference_number, 'TX-REF-FB-1');

  const rooms = await api('/api/accounting/transactions?activity=ROOMS&limit=100', { token: accMgr });
  assert.ok(rooms.json.total >= 2);
  assert.ok(rooms.json.transactions.every((t: { activity: string }) => t.activity === 'ROOMS'));

  const fd = await cashBoxId('CB-FD');
  const byBox = await api(`/api/accounting/transactions?cashBoxId=${fd}&limit=100`, { token: accMgr });
  assert.ok(byBox.json.total >= 5, 'entries touching 1102');
  assert.ok(byBox.json.transactions.every((t: { reference_number: string }) => t.reference_number !== 'TX-REF-FB-1'), '1103-only entry excluded');

  const manual = await api('/api/accounting/transactions?type=manual&limit=100', { token: accMgr });
  assert.equal(manual.json.total, 2);
  assert.ok(manual.json.transactions.every((t: { is_manual: number }) => t.is_manual === 1));
  const system = await api('/api/accounting/transactions?type=system&limit=100', { token: accMgr });
  assert.ok(system.json.transactions.every((t: { is_manual: number }) => t.is_manual === 0));

  const today = new Date().toISOString().slice(0, 10);
  const ranged = await api(`/api/accounting/transactions?startDate=${today}&endDate=${today}&limit=100`, { token: accMgr });
  assert.ok(ranged.json.total >= 7, 'all seeded journals are dated today');
  const future = await api('/api/accounting/transactions?startDate=2999-01-01', { token: accMgr });
  assert.equal(future.json.total, 0);
});

test('TX5-6. Search matches reference, entry number and employee name', async () => {
  const accMgr = await loginAs('acc_manager');
  const byRef = await api('/api/accounting/transactions?q=TX-REF-LAUNDRY-1', { token: accMgr });
  assert.equal(byRef.json.total, 1);
  assert.equal(byRef.json.transactions[0].activity, 'LAUNDRY');

  const byEntry = await api('/api/accounting/transactions?q=JE-OPEN-001', { token: accMgr });
  assert.equal(byEntry.json.total, 1);

  // acc_manager's full name is 'هدى سالم ...' — only her journals match.
  const byEmployee = await api('/api/accounting/transactions?q=هدى&limit=100', { token: accMgr });
  assert.ok(byEmployee.json.total >= 3);
  assert.ok(byEmployee.json.transactions.every((t: { created_by_name: string }) => t.created_by_name.includes('هدى')));
});

test('TX5-7. Pagination pages with numbered pages and no overlap', async () => {
  const accMgr = await loginAs('acc_manager');
  const p1 = await api('/api/accounting/transactions?limit=2&page=1', { token: accMgr });
  const p2 = await api('/api/accounting/transactions?limit=2&page=2', { token: accMgr });
  assert.equal(p1.json.transactions.length, 2);
  assert.equal(p2.json.transactions.length, 2);
  assert.equal(p1.json.pages, Math.ceil(p1.json.total / 2));
  const ids1 = new Set(p1.json.transactions.map((t: { id: number }) => t.id));
  assert.ok(p2.json.transactions.every((t: { id: number }) => !ids1.has(t.id)), 'pages must not overlap');
});

test('TX5-8. Read-only: no write method exists on the center endpoint', async () => {
  const accMgr = await loginAs('acc_manager');
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
    const res = await api('/api/accounting/transactions', { method, token: accMgr, body: {} });
    assert.equal(res.status, 404, `${method} must not exist on the transactions center`);
  }
});

test('TX5-9. Invalid filter values are rejected, not silently ignored', async () => {
  const accMgr = await loginAs('acc_manager');
  for (const qs of ['status=BOGUS', 'activity=BOGUS', 'pendingAge=BOGUS', 'type=BOGUS']) {
    const res = await api(`/api/accounting/transactions?${qs}`, { token: accMgr });
    assert.equal(res.status, 400, qs);
  }
});

test('TX5-10. Seeding the center moved no money: trial balance still balanced', async () => {
  const accMgr = await loginAs('acc_manager');
  const tb = await api('/api/accounting/trial-balance', { token: accMgr });
  assert.equal(tb.status, 200);
  assert.equal(tb.json.totals.is_balanced, true, 'center is read-only over journals; TB must stay balanced');
});
