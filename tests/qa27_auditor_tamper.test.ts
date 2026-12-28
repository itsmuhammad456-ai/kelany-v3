import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { csvCellSafe, safeSpreadsheetText } from '../server/utils/spreadsheet.ts';
import { pageParams, limitOffsetParams } from '../server/utils/pagination.ts';

/**
 * QA 2026-12-27 — إدارة (ج) المدقق/المحاسب/المالك المتلاعب.
 * GL/audit tamper, double reversal, SoD tricks (incl. forged generic
 * approval requests), CSV/XLSX formula injection, pagination/sort
 * extremes, cross-property export leak, OWNER read-only sweep,
 * opening-balance / profit-share retroactive edits, approved-payment
 * edit/delete, salary IDOR. Synthetic QA27-marked data only, fresh
 * DB file deleted in after().
 */
process.env.KELANY_DISABLE_PUSH_DRAIN = '1';
const AR = /[؀-ۿ]/;
const today = new Date().toISOString().slice(0, 10);
const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

let base = '';
let server: http.Server;
let dbPath = '';
const T: Record<string, string> = {};

async function api(p: string, o: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const res = await fetch(base + p, {
    method: o.method || 'GET',
    headers: {
      ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
      ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(o.headers || {})
    },
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, json, text, buf, headers: res.headers };
}
async function login(u: string) {
  const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
  assert.equal(r.status, 200, `${u}: ${r.text}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (u === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((r.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(r.json.token);
}
const q = async (sql: string, ...a: any[]) => await getDb().prepare(sql).get(...a) as any;
const all = async (sql: string, ...a: any[]) => await getDb().prepare(sql).all(...a) as any[];
const run = async (sql: string, ...a: any[]) => await getDb().prepare(sql).run(...a) as any;

before(async () => {
  dbPath = path.resolve('./data', `kelany-qa27c-${Date.now()}.db`);
  server = http.createServer(createApp({ dbPath, seed: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const adminRow = await q("SELECT password_hash FROM users WHERE username = 'admin'");
  const ownerRole = await q("SELECT id FROM roles WHERE code = 'OWNER'");
  await run(
    "INSERT INTO users (property_id, username, password_hash, full_name, role_id, department, preferred_lang) VALUES (1, 'qa27_owner', ?, 'QA27 مالك', ?, 'management', 'ar')",
    adminRow.password_hash, ownerRole.id
  );
  for (const u of ['admin', 'manager', 'acc_manager', 'accountant', 'reception', 'treasurer', 'hr', 'qa27_owner']) {
    T[u] = await login(u);
  }
});
after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await closeDatabase();
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
});

/* ---------- unit: spreadsheet + pagination ---------- */
test('unit: formula injection prefixes (=,+,-,@,|,%,tab,CR,spaces) + bidi stripped + ; quoted', () => {
  for (const evil of ['=2+2', '+2+2', '-2+2', '@SUM(A1)', '|calc', '%2+2', '\t=2+2', '\r=2+2', '  =2+2', '\n=2+2']) {
    assert.ok(safeSpreadsheetText(evil).startsWith("'"), JSON.stringify(evil));
  }
  assert.equal(safeSpreadsheetText('‮QA27‬'), 'QA27');
  assert.equal(safeSpreadsheetText('نزيل عادي'), 'نزيل عادي');
  assert.equal(csvCellSafe('a;b'), '"a;b"');
  assert.equal(csvCellSafe('x;=2+2'), '"x;=2+2"');
  assert.equal(csvCellSafe('a,"b"\nc'), '"a,""b""\nc"');
  assert.equal(csvCellSafe(-50), '-50', 'real numbers stay numbers');
  assert.equal(csvCellSafe(' leading'), '" leading"');
});

test('unit: pagination extremes never NaN/fractional/unbounded', () => {
  assert.deepEqual(pageParams({ limit: 'abc', page: 'xyz' }, { defaultLimit: 25, maxLimit: 500 }), { limit: 25, page: 1, offset: 0 });
  assert.equal(pageParams({ limit: '-1' }, { maxLimit: 500 }).limit, 1);
  assert.equal(pageParams({ limit: '1e9' }, { maxLimit: 500 }).limit, 500);
  assert.equal(pageParams({ limit: '1.9', page: '2.9' }, { maxLimit: 500 }).limit, 1);
  assert.ok(pageParams({ limit: '10', page: '999999999' }).offset <= 1_000_000);
  assert.deepEqual(limitOffsetParams({ limit: 'abc', offset: '-5' }, { defaultLimit: 100, maxLimit: 200 }), { limit: 100, offset: 0 });
  assert.equal(limitOffsetParams({ offset: '1e12' }).offset, 1_000_000);
});

/* ---------- GL / audit tamper via every route shape ---------- */
test('GL+audit: no edit/delete route exists; deceptive ids never 500; rows unchanged', async () => {
  const je = await q('SELECT id, description, status FROM journal_entries ORDER BY id LIMIT 1');
  const audit = await q('SELECT id, action FROM audit_logs ORDER BY id LIMIT 1');
  const attempts: Array<[string, string]> = [
    ['PUT', `/api/accounting/journals/${je.id}`],
    ['PATCH', `/api/accounting/journals/${je.id}`],
    ['DELETE', `/api/accounting/journals/${je.id}`],
    ['POST', `/api/accounting/journals/${je.id}/delete`],
    ['PUT', `/api/accounting/transactions/${je.id}`],
    ['DELETE', `/api/accounting/transactions/${je.id}`],
    ['PUT', `/api/admin/audit-logs/${audit.id}`],
    ['DELETE', `/api/admin/audit-logs/${audit.id}`],
    ['POST', `/api/admin/audit-logs/${audit.id}/delete`],
    ['DELETE', '/api/payments/1'],
    ['PUT', '/api/payments/1'],
    ['PATCH', '/api/payments/1'],
    ['DELETE', '/api/expenses/1'],
    ['PUT', '/api/expenses/1']
  ];
  for (const [method, p] of attempts) {
    const r = await api(p, { method, token: T.admin, body: { description: 'QA27 TAMPER', amount: 1, reason: 'QA27' } });
    assert.ok([404, 405].includes(r.status), `${method} ${p} -> ${r.status} ${r.text.slice(0, 120)}`);
  }
  // Method-override header trick + deceptive ids.
  const mo = await api(`/api/accounting/journals/${je.id}`, {
    method: 'POST', token: T.admin, headers: { 'X-HTTP-Method-Override': 'DELETE' }, body: {}
  });
  assert.ok([404, 405].includes(mo.status), `method override -> ${mo.status}`);
  for (const badId of ['abc', '1e9', '0x10', '1.5', '-1', '99999999999999999999', '1 OR 1=1']) {
    const r = await api(`/api/accounting/journals/${encodeURIComponent(badId)}/reverse`, {
      method: 'POST', token: T.manager, body: { reason: 'QA27 عكس' }
    });
    assert.ok([400, 404, 409].includes(r.status), `reverse id=${badId} -> ${r.status}`);
    assert.match(String(r.json.message || ''), AR, `Arabic error for id=${badId}`);
  }
  const jeAfter = await q('SELECT description, status FROM journal_entries WHERE id = ?', je.id);
  assert.equal(jeAfter.description, je.description); assert.equal(jeAfter.status, je.status);
  assert.ok(await q('SELECT id FROM audit_logs WHERE id = ?', audit.id));
});

/* ---------- double reversal / reversal-of-reversal / closing ---------- */
test('reversal: concurrent double-reverse posts exactly one; reversal-of-reversal + CLOSING refused', async () => {
  const coa = await all('SELECT id FROM chart_of_accounts WHERE property_id = 1 AND is_postable = true ORDER BY id LIMIT 2');
  const created = await api('/api/accounting/journals', {
    method: 'POST', token: T.acc_manager, headers: { 'Idempotency-Key': 'qa27-je-1' },
    body: { description: 'QA27 قيد عكس', lines: [{ accountId: coa[0].id, debit: 111, credit: 0 }, { accountId: coa[1].id, debit: 0, credit: 111 }] }
  });
  assert.equal(created.status, 201, created.text);
  const jeId = Number(created.json.id);
  const decide = await api(`/api/approvals/${created.json.approvalRequestId}/decide`, {
    method: 'POST', token: T.manager, body: { decision: 'APPROVED', reason: 'QA27 اعتماد' }
  });
  assert.equal(decide.status, 200, decide.text);

  const [r1, r2] = await Promise.all([
    api(`/api/accounting/journals/${jeId}/reverse`, { method: 'POST', token: T.manager, body: { reason: 'QA27 عكس أول' } }),
    api(`/api/accounting/journals/${jeId}/reverse`, { method: 'POST', token: T.admin, body: { reason: 'QA27 عكس ثانٍ' } })
  ]);
  const statuses = [r1.status, r2.status].sort();
  assert.deepEqual(statuses, [200, 409], `double reverse: ${r1.status}/${r2.status} ${r1.text} ${r2.text}`);
  const revCount = await q('SELECT COUNT(*) AS c FROM journal_entries WHERE reversal_of_entry_id = ?', jeId);
  assert.equal(Number(revCount.c), 1, 'exactly one reversal entry');
  const rev = await q('SELECT id FROM journal_entries WHERE reversal_of_entry_id = ?', jeId);
  const again = await api(`/api/accounting/journals/${jeId}/reverse`, { method: 'POST', token: T.manager, body: { reason: 'QA27 عكس ثالث' } });
  assert.equal(again.status, 409);
  const revRev = await api(`/api/accounting/journals/${rev.id}/reverse`, { method: 'POST', token: T.manager, body: { reason: 'QA27 عكس العكس' } });
  assert.equal(revRev.status, 409, revRev.text);
  assert.match(String(revRev.json.message || ''), AR);

  // CLOSING entry cannot be reversed directly.
  const closing = await run(
    `INSERT INTO journal_entries (property_id, entry_number, entry_date, source_module, source_id, description, status, is_manual, total_debit, total_credit, created_by)
     VALUES (1, 'QA27-CLOSE-1', ?, 'CLOSING', '1', 'QA27 إقفال', 'POSTED', false, 10, 10, 1)`, today
  );
  const cr = await api(`/api/accounting/journals/${closing.lastInsertRowid}/reverse`, {
    method: 'POST', token: T.manager, body: { reason: 'QA27 عكس إقفال' }
  });
  assert.equal(cr.status, 409, cr.text);
});

/* ---------- SoD tricks ---------- */
test('SoD: self-approve manual journal refused; forged generic approval types refused; discount capped', async () => {
  const coa = await all('SELECT id FROM chart_of_accounts WHERE property_id = 1 AND is_postable = true ORDER BY id LIMIT 2');
  const created = await api('/api/accounting/journals', {
    method: 'POST', token: T.acc_manager, headers: { 'Idempotency-Key': 'qa27-je-sod' },
    body: { description: 'QA27 قيد ذاتي', lines: [{ accountId: coa[0].id, debit: 55, credit: 0 }, { accountId: coa[1].id, debit: 0, credit: 55 }] }
  });
  assert.equal(created.status, 201, created.text);
  const self = await api(`/api/approvals/${created.json.approvalRequestId}/decide`, {
    method: 'POST', token: T.acc_manager, body: { decision: 'APPROVED', reason: 'QA27 أنا' }
  });
  assert.equal(self.status, 403, self.text);
  assert.match(String(self.json.message || ''), AR);
  const jeRow = await q('SELECT status FROM journal_entries WHERE id = ?', created.json.id);
  assert.equal(jeRow.status, 'DRAFT', 'self-approval posted nothing');

  // Forged generic requests: every money operation type refused.
  for (const op of ['JOURNAL_REVERSAL', 'PAYROLL_RUN', 'PROFIT_DISTRIBUTION', 'PARTNER_WITHDRAWAL', 'CASH_ADJUSTMENT', 'INVOICE_VOID', 'MANUAL_JOURNAL', 'SALARY_ADVANCE', 'BOOKING_CANCEL_FEE', 'RATE_OVERRIDE', 'REFUND', 'EXPENSE_PAYMENT']) {
    const r = await api('/api/approvals/request', {
      method: 'POST', token: T.treasurer,
      body: { operationType: op, entityType: 'X', entityId: 1, cashBoxId: 1, amount: 0.01, reason: 'QA27 تزوير', payload: { journalEntryId: 1, amount: 99999 } }
    });
    assert.equal(r.status, 403, `${op} -> ${r.status} ${r.text.slice(0, 100)}`);
  }
  // Discount: over-total refused at creation; stacking refused at execution.
  const bk = await q(`SELECT bk.id, COALESCE((SELECT SUM(total_room_amount) FROM stays WHERE booking_id = bk.id AND status NOT IN ('CANCELLED','NO_SHOW')),0) AS total_amount
                      FROM bookings bk WHERE bk.property_id = 1 AND bk.status NOT IN ('CANCELLED','NO_SHOW') ORDER BY total_amount DESC LIMIT 1`);
  assert.ok(bk && Number(bk.total_amount) > 100, 'seed booking with total');
  const over = await api('/api/approvals/request', {
    method: 'POST', token: T.treasurer,
    body: { operationType: 'EXCEPTIONAL_DISCOUNT', bookingId: bk.id, amount: Number(bk.total_amount) + 1, reason: 'QA27 خصم زائد' }
  });
  assert.equal(over.status, 409, over.text);
  const mk = async (amt: number) => {
    const r = await api('/api/approvals/request', {
      method: 'POST', token: T.treasurer,
      body: { operationType: 'EXCEPTIONAL_DISCOUNT', bookingId: bk.id, amount: amt, reason: 'QA27 خصم' }
    });
    assert.equal(r.status, 201, r.text);
    return Number(r.json.id);
  };
  const d1 = await mk(Number(bk.total_amount));
  const d2 = await mk(1);
  assert.equal((await api(`/api/approvals/${d1}/decide`, { method: 'POST', token: T.manager, body: { decision: 'APPROVED', reason: 'QA27' } })).status, 200);
  const stacked = await api(`/api/approvals/${d2}/decide`, { method: 'POST', token: T.manager, body: { decision: 'APPROVED', reason: 'QA27' } });
  assert.ok([400, 409].includes(stacked.status), `stacked discount -> ${stacked.status} ${stacked.text.slice(0, 160)}`);
});

/* ---------- formula injection in real exports ---------- */
test('exports: evil guest/partner/account names neutralised in CSV+XLSX; cross-property marker absent', async () => {
  // Cross-property fixtures (hotel 2) with a unique marker.
  const prop2 = await run(
    `INSERT INTO properties (code, name_ar, name_en, currency) VALUES ('QA27OTHER', 'QA27-OTHER-HOTEL', 'QA27 other', 'EGP')`
  );
  const pid2 = Number(prop2.lastInsertRowid);
  await run(
    `INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, is_postable, is_active)
     VALUES (?, 'QA27X', 'QA27-OTHER-ACCOUNT', 'x', 'REVENUE', true, true)`, pid2
  );
  await run(
    `INSERT INTO partners (property_id, name_ar, name_en, share_percent, created_by) VALUES (?, 'QA27-OTHER-PARTNER', '', 50, 1)`, pid2
  );

  // Evil guest arriving today -> guest register CSV/XLSX.
  const evilName = '%QA27";\n=HYPERLINK("http://evil.example")‮';
  const guest = await run(
    `INSERT INTO guests (property_id, guest_code, full_name_ar, full_name) VALUES (1, 'QA27-G1', ?, 'QA27 evil')`, evilName
  );
  const room = await q('SELECT id, room_type_id FROM rooms WHERE property_id = 1 ORDER BY id LIMIT 1');
  const bk = await run(
    `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency)
     VALUES (1, 'QA27-BK-1', ?, 'CONFIRMED', 'EGP')`, guest.lastInsertRowid
  );
  await run(
    `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, status, total_room_amount)
     VALUES (1, ?, 'QA27-ST-1', ?, ?, ?, ?, 'CHECKED_IN', 1000)`,
    bk.lastInsertRowid, room.id, room.room_type_id, today, addDays(today, 1)
  );
  const csv = await api(`/api/guest-register/export.csv?date=${today}&scope=all`, { token: T.manager });
  assert.equal(csv.status, 200, csv.text.slice(0, 200));
  assert.ok(csv.text.includes("'%QA27"), 'CSV guest cell apostrophe-prefixed');
  assert.ok(!csv.text.includes('‮'), 'bidi override stripped from CSV');
  assert.ok(!csv.text.includes('QA27-OTHER'), 'no cross-property leak in guest register');
  const xlsx = await api(`/api/guest-register/export.xlsx?date=${today}&scope=all`, { token: T.manager });
  assert.equal(xlsx.status, 200);
  const wb = XLSX.read(xlsx.buf);
  const cells = Object.values(wb.Sheets[wb.SheetNames[0]]) as any[];
  assert.ok(cells.every((c) => !c || c.t !== 'f'), 'no formula cells in guest-register XLSX');
  assert.ok(cells.some((c) => typeof c?.v === 'string' && c.v.startsWith("'%QA27")), 'XLSX guest cell prefixed');

  // Evil partner (% name) -> owner report XLSX.
  const partner = await api('/api/profit-distributions/partners', {
    method: 'POST', token: T.admin, body: { nameAr: '%QA27-PARTNER', sharePercent: 100 }
  });
  assert.equal(partner.status, 201, partner.text);
  const ownerX = await api(`/api/owner-reports/export.xlsx?kind=month&month=${today.slice(0, 7)}`, { token: T.qa27_owner });
  assert.equal(ownerX.status, 200, ownerX.text.slice(0, 200));
  const owb = XLSX.read(ownerX.buf);
  const ocells = owb.SheetNames.flatMap((n) => Object.values(owb.Sheets[n]) as any[]);
  assert.ok(ocells.every((c) => !c || c.t !== 'f'), 'no formula cells in owner XLSX');
  assert.ok(ocells.some((c) => c?.v === "'%QA27-PARTNER"), 'owner XLSX partner cell prefixed');
  assert.ok(!ocells.some((c) => typeof c?.v === 'string' && c.v.includes('QA27-OTHER')), 'no cross-property partner');

  // Evil account name -> reports financial CSV + ops XLSX export.
  const acc = await api('/api/accounting/coa', {
    method: 'POST', token: T.manager,
    body: { code: 'QA27EVIL', nameAr: '=QA27-ACCOUNT', nameEn: 'QA27', accountType: 'REVENUE', isPostable: true }
  });
  assert.equal(acc.status, 201, acc.text);
  const repCsv = await api('/api/reports/financial/csv', { token: T.accountant });
  assert.equal(repCsv.status, 200, repCsv.text.slice(0, 200));
  assert.ok(repCsv.text.includes("'=QA27-ACCOUNT"), 'report CSV account cell prefixed');
  assert.ok(!repCsv.text.includes('QA27-OTHER'), 'no cross-property account in report CSV');
  const opsX = await api('/api/reports/export', { token: T.accountant });
  assert.equal(opsX.status, 200);
  const xwb = XLSX.read(opsX.buf);
  const xcells = xwb.SheetNames.flatMap((n) => Object.values(xwb.Sheets[n]) as any[]);
  assert.ok(xcells.every((c) => !c || c.t !== 'f'), 'no formula cells in ops XLSX');
  assert.ok(!xcells.some((c) => typeof c?.v === 'string' && c.v.includes('QA27-OTHER')), 'no cross-property leak in ops XLSX');
  assert.ok(xcells.some((c) => typeof c?.v === 'string' && c.v.startsWith("'%QA27")), 'ops XLSX guest cell prefixed');

  // Ledger with other-property account id -> empty, not leaked.
  const otherAcc = await q("SELECT id FROM chart_of_accounts WHERE code = 'QA27X'");
  const ledger = await api(`/api/accounting/ledger?accountId=${otherAcc.id}`, { token: T.accountant });
  assert.equal(ledger.status, 200);
  assert.equal((ledger.json.lines || []).length, 0);
});

/* ---------- pagination / sort extremes on live endpoints ---------- */
test('pagination/sort: evil limit/page/offset/sort never 500, caps hold', async () => {
  const paths = [
    '/api/accounting/journals?limit=abc&page=xyz',
    '/api/accounting/journals?limit=-1&page=-3',
    '/api/accounting/journals?limit=1e9&page=1e9',
    '/api/accounting/journals?limit=1.5&page=1.5',
    '/api/accounting/transactions?limit=abc&page=-1',
    '/api/accounting/ledger?limit=NaN&page=Infinity',
    '/api/hr/employees?limit=abc&offset=-100',
    '/api/hr/employees?limit=1e9&offset=1e12',
    '/api/expenses?page=abc&pageSize=1.5',
    '/api/notifications?limit=abc&offset=-1',
    '/api/frontdesk/recent-activities?limit=abc',
    '/api/accounting/monthly-pnl?months=abc'
  ];
  for (const p of paths) {
    const r = await api(p, { token: T.manager });
    assert.equal(r.status, 200, `${p} -> ${r.status} ${r.text.slice(0, 120)}`);
  }
  const capped = await api('/api/accounting/journals?limit=1e9', { token: T.manager });
  assert.ok(Number(capped.json.limit) <= 500, `limit capped: ${capped.json.limit}`);
  const audit = await api('/api/admin/audit-logs?pageSize=1.5&page=abc', { token: T.admin });
  assert.ok([200, 403, 404].includes(audit.status) && audit.status !== 500, `audit pagination -> ${audit.status}`);
  for (const sort of ['id; DROP TABLE bookings', '(CASE WHEN 1=1 THEN id END)', 'total_amount DESC; --']) {
    const r = await api(`/api/reservations/bookings?sort=${encodeURIComponent(sort)}`, { token: T.manager });
    assert.ok(r.status < 500, `sort injection -> ${r.status}`);
    assert.ok(await q('SELECT id FROM bookings LIMIT 1'), 'bookings table intact');
  }
});

/* ---------- OWNER read-only sweep ---------- */
test('OWNER: every main write refused 403; reads + calculate still work', async () => {
  const writes: Array<[string, string, unknown?]> = [
    ['POST', '/api/payments', { amount: 10 }],
    ['POST', '/api/expenses', { amount: 10 }],
    ['POST', '/api/accounting/journals', { lines: [] }],
    ['POST', '/api/accounting/journals/1/reverse', { reason: 'QA27 عكس' }],
    ['POST', '/api/approvals/1/decide', { decision: 'APPROVED' }],
    ['POST', '/api/approvals/request', { operationType: 'CUSTOM_OP', amount: 1, reason: 'QA27' }],
    ['POST', '/api/reservations/bookings', {}],
    ['POST', '/api/channels/bookings/1/collect', {}],
    ['POST', '/api/collections/mark-shown', {}],
    ['POST', '/api/owner-reports/snapshots', { kind: 'month', month: today.slice(0, 7) }],
    ['POST', '/api/profit-distributions/partners', { nameAr: 'QA27', sharePercent: 1 }],
    ['PUT', '/api/profit-distributions/partners/1', { sharePercent: 1 }],
    ['POST', '/api/profit-distributions/withdrawals', { partnerId: 1, amount: 1, containerId: 1 }],
    ['POST', '/api/cash/transfer', {}],
    ['PATCH', '/api/cash/boxes/1', { nameAr: 'QA27' }],
    ['PUT', '/api/settings', {}],
    ['POST', '/api/admin/users', {}],
    ['POST', '/api/hr/employees', {}],
    ['POST', '/api/hr/payroll/runs', { periodMonth: today.slice(0, 7) }],
    ['DELETE', '/api/hr/payroll/runs/1'],
    ['POST', '/api/training/enable', {}],
    ['POST', '/api/training/op', { type: 'pay', amount: 1 }],
    ['POST', '/api/training/reset', {}],
    ['POST', '/api/night-audit/close', {}],
    ['POST', '/api/admin/backups', {}],
    ['DELETE', '/api/rooms/1'],
    ['POST', '/api/guests', { fullNameAr: 'QA27' }]
  ];
  for (const [method, p, body] of writes) {
    const r = await api(p, { method, token: T.qa27_owner, body });
    assert.equal(r.status, 403, `OWNER ${method} ${p} -> ${r.status} ${r.text.slice(0, 100)}`);
    assert.match(String(r.json.message || ''), AR, `OWNER Arabic refusal ${p}`);
  }
  const read = await api('/api/owner-reports?kind=month&month=' + today.slice(0, 7), { token: T.qa27_owner });
  assert.equal(read.status, 200, read.text.slice(0, 120));
  const calc = await api('/api/reservations/calculate', {
    method: 'POST', token: T.qa27_owner,
    body: { checkInDate: addDays(today, 30), checkOutDate: addDays(today, 31), guests: 1 }
  });
  assert.ok(calc.status !== 403, `OWNER calculate (pure preview) -> ${calc.status}`);
});

/* ---------- accountant retroactive edits ---------- */
test('accountant: profit shares view-only; opening balance + currency relabel refused; COA partial-edit safe', async () => {
  const partner = await q("SELECT id, share_percent FROM partners WHERE name_ar = '%QA27-PARTNER'");
  const shareEdit = await api(`/api/profit-distributions/partners/${partner.id}`, {
    method: 'PUT', token: T.accountant, body: { sharePercent: 1 }
  });
  assert.equal(shareEdit.status, 403, shareEdit.text);
  const afterShare = await q('SELECT share_percent FROM partners WHERE id = ?', partner.id);
  assert.equal(Number(afterShare.share_percent), Number(partner.share_percent));

  const box = await q("SELECT id, currency, opening_balance, current_balance FROM cash_boxes WHERE code = 'CB-MAIN'");
  const opening = await api(`/api/cash/boxes/${box.id}`, {
    method: 'PATCH', token: T.treasurer, body: { openingBalance: 999999 }
  });
  assert.equal(opening.status, 409, opening.text);
  assert.match(String(opening.json.message || ''), AR);
  const relabel = await api(`/api/cash/boxes/${box.id}`, {
    method: 'PATCH', token: T.treasurer, body: { currency: box.currency === 'USD' ? 'EUR' : 'USD' }
  });
  assert.equal(relabel.status, 409, relabel.text);
  const boxAfter = await q('SELECT currency, opening_balance FROM cash_boxes WHERE id = ?', box.id);
  assert.equal(boxAfter.currency, box.currency);
  assert.equal(Number(boxAfter.opening_balance), Number(box.opening_balance));

  const container = await q('SELECT id, opening_balance FROM cash_containers ORDER BY id LIMIT 1');
  if (container) {
    const cEdit = await api(`/api/cash/containers/${container.id}`, {
      method: 'PATCH', token: T.treasurer, body: { opening_balance: 123456 }
    });
    assert.equal(cEdit.status, 409, cEdit.text);
  }

  // COA: invalid type refused; name-only edit keeps parent + inactive state.
  const parent = await q("SELECT id FROM chart_of_accounts WHERE property_id = 1 AND is_postable = false ORDER BY id LIMIT 1");
  const child = await api('/api/accounting/coa', {
    method: 'POST', token: T.manager,
    body: { code: 'QA27CHILD', nameAr: 'QA27 ابن', nameEn: 'QA27 child', accountType: 'EXPENSE', isPostable: true, parentId: parent?.id }
  });
  assert.equal(child.status, 201, child.text);
  const badType = await api(`/api/accounting/coa/${child.json.id}`, {
    method: 'PUT', token: T.manager, body: { accountType: 'QA27-BOGUS' }
  });
  assert.equal(badType.status, 400, badType.text);
  await run('UPDATE chart_of_accounts SET is_active = false WHERE id = ?', child.json.id);
  const nameOnly = await api(`/api/accounting/coa/${child.json.id}`, {
    method: 'PUT', token: T.manager, body: { nameAr: 'QA27 ابن معدّل' }
  });
  assert.equal(nameOnly.status, 200, nameOnly.text);
  const childAfter = await q('SELECT parent_id, is_active, account_type FROM chart_of_accounts WHERE id = ?', child.json.id);
  assert.equal(Number(childAfter.parent_id), Number(parent.id), 'parent kept on partial edit');
  assert.ok(!childAfter.is_active, 'inactive kept on partial edit');
  assert.equal(childAfter.account_type, 'EXPENSE');
});

/* ---------- salary IDOR ---------- */
test('salary IDOR: hr.view-only caller gets no salary fields, payslip of another refused, month-review GL hidden', async () => {
  // fd_manager has hr.attendance.* but check a hr.view-only user: accountant has hr.view + hr.payroll.prepare (can see).
  // Use a fresh user with only hr.view via a cloned role permission set: reception has no hr.view.
  const list = await api('/api/hr/employees?limit=5', { token: T.reception });
  assert.equal(list.status, 403, 'reception has no hr.view');
  const emp = await q('SELECT id FROM employees WHERE property_id = 1 AND (user_id IS NULL OR user_id NOT IN (SELECT id FROM users WHERE username = \'reception\')) ORDER BY id DESC LIMIT 1');
  const slip = await api(`/api/hr/payroll/runs/1/payslip/${emp.id}`, { token: T.reception });
  assert.equal(slip.status, 403, slip.text);
  assert.match(String(slip.json.message || ''), AR);
  const slipBad = await api('/api/hr/payroll/runs/abc/payslip/0x10', { token: T.reception });
  assert.ok([400, 403, 404].includes(slipBad.status), `deceptive payslip ids -> ${slipBad.status}`);
  const review = await api(`/api/hr/payroll/month-review?month=${today.slice(0, 7)}`, { token: T.hr });
  assert.ok(review.status < 500, `month-review -> ${review.status}`);
  // hr.view-ONLY user (cloned role, one permission): no salary fields
  // anywhere — employees, run detail (incl. buffetRemaining), review GL.
  const role = await run("INSERT INTO roles (code, name_ar, name_en) VALUES ('QA27_HRVIEW', 'QA27 عرض', 'QA27 view')");
  const perm = await q("SELECT id FROM permissions WHERE code = 'hr.view'");
  await run('INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?)', role.lastInsertRowid, perm.id);
  const adminRow = await q("SELECT password_hash FROM users WHERE username = 'admin'");
  await run(
    "INSERT INTO users (property_id, username, password_hash, full_name, role_id, department, preferred_lang) VALUES (1, 'qa27_hrview', ?, 'QA27 HR view', ?, 'hr', 'ar')",
    adminRow.password_hash, role.lastInsertRowid
  );
  const hrView = await login('qa27_hrview');
  const emps = await api('/api/hr/employees?limit=5', { token: hrView });
  assert.equal(emps.status, 200, emps.text.slice(0, 160));
  for (const e of emps.json.employees) {
    assert.ok(!('base_salary' in e) && !('allowances_json' in e), 'salary fields stripped for hr.view-only');
  }
  const runRow = await run(
    `INSERT INTO payroll_runs (property_id, period_month, voucher_number, status, employee_count, gross_total, net_total, prepared_by)
     VALUES (1, ?, 'QA27-PAY-1', 'DRAFT', 1, 88888, 77777, 1)`, today.slice(0, 7)
  );
  await run(
    `INSERT INTO payroll_entries (property_id, employee_id, period_month, base_salary, net_salary, status, run_id)
     VALUES (1, ?, ?, 88888, 77777, 'DRAFT', ?)`, emp.id, today.slice(0, 7), runRow.lastInsertRowid
  );
  const detail = await api(`/api/hr/payroll/runs/${runRow.lastInsertRowid}`, { token: hrView });
  assert.equal(detail.status, 200, detail.text.slice(0, 160));
  assert.ok(!detail.text.includes('88888') && !detail.text.includes('77777'), 'run salary totals/lines hidden');
  assert.ok(!('buffetRemaining' in (detail.json.lines?.[0] || {})), 'buffetRemaining hidden');
  const review2 = await api(`/api/hr/payroll/month-review?month=${today.slice(0, 7)}`, { token: hrView });
  assert.equal(review2.status, 200, review2.text.slice(0, 160));
  assert.deepEqual(review2.json.review.glBalances, [], 'salary GL balances hidden from hr.view-only');
  assert.equal(review2.json.review.trialBalance, null);
  // Cross-property employee id under own property scope -> 404, no leak.
  const otherEmp = await run(
    `INSERT INTO employees (property_id, employee_code, full_name, department, job_title, hire_date, base_salary) VALUES (?, 'QA27-OTHER-EMP', 'QA27-OTHER-EMP', 'x', 'x', '2026-01-01', 77777)`,
    (await q("SELECT id FROM properties WHERE name_ar = 'QA27-OTHER-HOTEL'")).id
  );
  const cross = await api(`/api/hr/employees/${otherEmp.lastInsertRowid}`, { token: T.hr });
  assert.ok([403, 404].includes(cross.status), `cross-property employee -> ${cross.status}`);
  assert.ok(!cross.text.includes('77777'), 'other-hotel salary not leaked');
});
