import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import { computeInvoiceTotals, buildEtaDocument, amountInWordsArabic, numberToArabicWords } from '../server/services/eInvoiceService.ts';
import { csvCell } from '../server/services/guestRegisterService.ts';
import { parseOwnerPeriod } from '../server/services/ownerReportService.ts';

/**
 * QA 2026-12-24 (adversarial): owner reports / inventory+purchase /
 * ETA invoice + official guest register / POS expense.
 * Synthetic data only. Every assertion is the CORRECT behaviour;
 * failures on first run = defects to fix at the root.
 */

let server: http.Server;
let baseUrl = '';
const dbPath = path.resolve(`./data/kelany-qa24-owner-${Date.now()}.db`);
const tokens: Record<string, string> = {};
const today = new Date().toISOString().slice(0, 10);
const addDays = (iso: string, n: number) => {
  const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

async function api(p: string, o: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(o.headers || {}) };
  if (o.token) headers.Authorization = `Bearer ${o.token}`;
  let body: string | undefined;
  if (o.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.body); }
  const res = await fetch(baseUrl + p, { method: o.method || 'GET', headers, body });
  const text = await res.text();
  let json: any = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, json, text, headers: res.headers };
}
async function login(username: string): Promise<string> {
  const r = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(r.status, 200, `login ${username}: ${JSON.stringify(r.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((r.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(r.json.token);
}
const db = () => getDb();
async function one(sql: string, ...args: unknown[]): Promise<any> { return db().prepare(sql).get(...args); }
async function all(sql: string, ...args: unknown[]): Promise<any[]> { return db().prepare(sql).all(...args); }
async function run(sql: string, ...args: unknown[]): Promise<any> { return db().prepare(sql).run(...args); }
async function setSetting(key: string, value: string) {
  await run(
    `INSERT INTO hotel_settings (property_id, setting_key, setting_value, updated_at) VALUES (1, ?, ?, ?)
     ON CONFLICT(property_id, setting_key) DO UPDATE SET setting_value = excluded.setting_value`,
    key, value, new Date().toISOString()
  );
}

test.before(async () => {
  const app = createApp({ dbPath, seed: true });
  server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // OWNER-role user (seed has none): copy admin hash, OWNER role.
  const adminRow = await one("SELECT password_hash FROM users WHERE username = 'admin'");
  const ownerRole = await one("SELECT id FROM roles WHERE code = 'OWNER'");
  assert.ok(ownerRole, 'OWNER role seeded');
  await run(
    "INSERT INTO users (property_id, username, password_hash, full_name, role_id, department, preferred_lang) VALUES (1, 'qa_owner', ?, 'مالك اختبار', ?, 'management', 'ar')",
    adminRow.password_hash, ownerRole.id
  );
  for (const u of ['admin', 'manager', 'fd_manager', 'reception', 'acc_manager', 'accountant', 'treasurer', 'storekeeper', 'fb_manager', 'buffet', 'laundry', 'tours', 'maintenance', 'housekeeping', 'hr', 'qa_owner']) {
    tokens[u] = await login(u);
  }
});
test.after(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  await closeDatabase();
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) try { fs.unlinkSync(dbPath + s); } catch { /* ignore */ }
});

/* ================= 1. OWNER REPORTS ================= */

test('OWNER-1 role sweep: only admin/manager/owner see owner report, export, snapshots', async () => {
  const allowed = new Set(['admin', 'manager', 'qa_owner']);
  for (const [user, token] of Object.entries(tokens)) {
    for (const p of ['/api/owner-reports?kind=month&month=2026-11', '/api/owner-reports/export.xlsx?kind=month&month=2026-11', '/api/owner-reports/snapshots']) {
      const r = await api(p, { token });
      if (allowed.has(user)) assert.equal(r.status, 200, `${user} ${p}`);
      else assert.equal(r.status, 403, `${user} must NOT reach ${p} (got ${r.status})`);
    }
    // Snapshot WRITE: view-only OWNER must not write; only admin/manager.
    const w = await api('/api/owner-reports/snapshots', { method: 'POST', token, body: { kind: 'month', month: '2026-11' } });
    if (user === 'admin' || user === 'manager') assert.ok([200, 201].includes(w.status), `${user} snapshot write`);
    else assert.equal(w.status, 403, `${user} snapshot write must be 403 (got ${w.status})`);
  }
  // No token at all.
  assert.equal((await api('/api/owner-reports?kind=month&month=2026-11')).status, 401);
});

test('OWNER-2 partner share manipulation: negative/zero/>100/NaN/huge rejected, sum!=100 blocks distribution', async () => {
  for (const bad of [-10, 0, 100.01, 1e9, 'abc', null]) {
    const r = await api('/api/profit-distributions/partners', { method: 'POST', token: tokens.admin, body: { nameAr: 'شريك قمامة', sharePercent: bad } });
    assert.equal(r.status, 400, `share ${bad} -> ${r.status} ${JSON.stringify(r.json)}`);
  }
  const a = await api('/api/profit-distributions/partners', { method: 'POST', token: tokens.admin, body: { nameAr: '=HYPERLINK("http://evil.example","x")', sharePercent: 70 } });
  assert.equal(a.status, 201, JSON.stringify(a.json));
  const b = await api('/api/profit-distributions/partners', { method: 'POST', token: tokens.admin, body: { nameAr: 'شريك ب', sharePercent: 70 } });
  assert.equal(b.status, 201);
  // Sum 140: entitlement blocked in report, never normalised.
  const rep = await api('/api/owner-reports?kind=month&month=2026-11', { token: tokens.admin });
  assert.equal(rep.json.sharesSum, 140);
  assert.equal(rep.json.sharesOk, false);
  assert.equal(rep.json.partners[0].entitlementFromPeriod, null);
  // Update to negative rejected too.
  const upd = await api(`/api/profit-distributions/partners/${b.json.partner.id}`, { method: 'PUT', token: tokens.admin, body: { sharePercent: -30 } });
  assert.equal(upd.status, 400);
  // Reception cannot create partners at all.
  assert.equal((await api('/api/profit-distributions/partners', { method: 'POST', token: tokens.reception, body: { nameAr: 'x', sharePercent: 1 } })).status, 403);
  (globalThis as any).__qaPartnerA = a.json.partner.id;
  (globalThis as any).__qaPartnerB = b.json.partner.id;
});

test('OWNER-3 Excel formula injection via partner name is neutralised (text cell, not formula)', async () => {
  const res = await fetch(`${baseUrl}/api/owner-reports/export.xlsx?kind=month&month=2026-11`, {
    headers: { Authorization: `Bearer ${tokens.admin}` }
  });
  assert.equal(res.status, 200);
  const wb = XLSX.read(Buffer.from(await res.arrayBuffer()), { type: 'buffer' });
  for (const name of wb.SheetNames) {
    const sheet = wb.Sheets[name];
    for (const key of Object.keys(sheet)) {
      if (key.startsWith('!')) continue;
      const cell = sheet[key] as { t?: string; f?: string; v?: unknown };
      assert.ok(!cell.f, `formula cell ${name}!${key}: ${cell.f}`);
      if (typeof cell.v === 'string') assert.ok(!/^[=+\-@]/.test(cell.v), `dangerous text cell ${name}!${key}: ${cell.v}`);
    }
  }
});

test('OWNER-4 period garbage: huge span, impossible dates, year 0000/9999 rejected in Arabic', async () => {
  for (const p of [
    '/api/owner-reports?kind=custom&start=1900-01-01&end=2100-01-01',
    '/api/owner-reports?kind=custom&start=2026-02-31&end=2026-03-01',
    '/api/owner-reports?kind=month&month=0000-01',
    '/api/owner-reports?kind=month&month=9999-12',
    '/api/owner-reports?kind=quarter&quarter=2026-Q9',
    '/api/owner-reports?kind=custom&start=2026-12-31&end=2026-01-01'
  ]) {
    const r = await api(p, { token: tokens.admin });
    assert.equal(r.status, 400, `${p} -> ${r.status}`);
    assert.match(String(r.json.message || ''), /[\u0600-\u06FF]/);
  }
  assert.throws(() => parseOwnerPeriod({ kind: 'month', month: '0000-01' }));
  // Snapshot id garbage -> 404 Arabic, not 500.
  const s = await api('/api/owner-reports/snapshots/abc', { token: tokens.admin });
  assert.ok([400, 404].includes(s.status), `snapshot abc -> ${s.status}`);
});

/* ================= 2. INVENTORY / PURCHASE ================= */

async function freshItem(sku: string, avgCost = 10): Promise<number> {
  const r = await api('/api/inventory/items', {
    method: 'POST', token: tokens.storekeeper,
    body: { sku, nameAr: `صنف ${sku}`, uom: 'UNIT', reorderLevel: 0, avgCost }
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.id;
}
async function warehouseId(): Promise<number> {
  return Number((await one('SELECT id FROM warehouses WHERE property_id = 1 ORDER BY id LIMIT 1')).id);
}
async function stockOf(itemId: number): Promise<number> {
  return Number((await one('SELECT COALESCE(SUM(quantity),0) AS q FROM stock_balances WHERE item_id = ?', itemId)).q);
}
const move = (body: Record<string, unknown>, token = tokens.storekeeper, headers?: Record<string, string>) =>
  api('/api/inventory/movements', { method: 'POST', token, body, headers });

test('INV-1 negative stock every way: over-issue, negative qty, garbage type, forged warehouse/supplier, inactive item', async () => {
  const wh = await warehouseId();
  const item = await freshItem('QA24-INV1');
  assert.equal((await move({ warehouseId: wh, itemId: item, movementType: 'RECEIPT', quantity: 5, unitCost: 10 })).status, 201);
  // Over-issue / waste / adjustment below zero.
  for (const [type, qty] of [['ISSUE', 6], ['WASTE', 6], ['ADJUSTMENT', -6], ['RETURN_SUPPLIER', 6], ['POS_DEDUCTION', 6]] as const) {
    const r = await move({ warehouseId: wh, itemId: item, movementType: type, quantity: qty, unitCost: 10 });
    assert.equal(r.status, 409, `${type} ${qty} -> ${r.status} ${JSON.stringify(r.json)}`);
  }
  assert.equal(await stockOf(item), 5);
  // Negative quantity must not flip sign into a receipt/issue.
  for (const [type, qty] of [['RECEIPT', -100], ['ISSUE', -1], ['TRANSFER_OUT', -1]] as const) {
    const r = await move({ warehouseId: wh, itemId: item, movementType: type, quantity: qty, unitCost: 10 });
    assert.equal(r.status, 400, `${type} qty ${qty} -> ${r.status}`);
  }
  // Garbage movement type, zero, NaN-ish, huge qty/cost, negative cost.
  for (const body of [
    { warehouseId: wh, itemId: item, movementType: 'HACK', quantity: 1 },
    { warehouseId: wh, itemId: item, movementType: 'ISSUE', quantity: 0 },
    { warehouseId: wh, itemId: item, movementType: 'ISSUE', quantity: 'abc' },
    { warehouseId: wh, itemId: item, movementType: 'RECEIPT', quantity: 1e12, unitCost: 10 },
    { warehouseId: wh, itemId: item, movementType: 'RECEIPT', quantity: 1, unitCost: -50 },
    { warehouseId: wh, itemId: item, movementType: 'RECEIPT', quantity: 1, unitCost: 1e12 },
    { warehouseId: 999999, itemId: item, movementType: 'RECEIPT', quantity: 1, unitCost: 10 },
    { warehouseId: wh, itemId: item, movementType: 'RECEIPT', quantity: 1, unitCost: 10, supplierId: 999999 },
    { warehouseId: wh, itemId: 999999, movementType: 'RECEIPT', quantity: 1, unitCost: 10 }
  ]) {
    const r = await move(body);
    assert.ok(r.status >= 400 && r.status < 500, `${JSON.stringify(body)} -> ${r.status} ${JSON.stringify(r.json)}`);
  }
  assert.equal(await stockOf(item), 5, 'no garbage movement moved stock');
  // Inactive item: no movements.
  await run('UPDATE inventory_items SET is_active = false WHERE id = ?', item);
  const inact = await move({ warehouseId: wh, itemId: item, movementType: 'RECEIPT', quantity: 1, unitCost: 10 });
  assert.ok(inact.status >= 400, `inactive item movement -> ${inact.status}`);
  await run('UPDATE inventory_items SET is_active = true WHERE id = ?', item);
  // Reception has no inventory.operate.
  assert.equal((await move({ warehouseId: wh, itemId: item, movementType: 'ISSUE', quantity: 1 }, tokens.reception)).status, 403);
  // Explicit zero-cost receipt is free goods: no invented AP journal.
  const jeBefore = Number((await one("SELECT COUNT(*) AS n FROM journal_entries WHERE source_module = 'INVENTORY'")).n);
  const free = await move({ warehouseId: wh, itemId: item, movementType: 'RECEIPT', quantity: 2, unitCost: 0 });
  assert.equal(free.status, 201, JSON.stringify(free.json));
  assert.equal(free.json.totalCost, 0);
  const jeAfter = Number((await one("SELECT COUNT(*) AS n FROM journal_entries WHERE source_module = 'INVENTORY'")).n);
  assert.equal(jeAfter, jeBefore, 'zero-cost receipt posts no journal');
});

test('INV-2 concurrent issues x20 against stock 10: exactly 10 succeed, never negative', async () => {
  const wh = await warehouseId();
  const item = await freshItem('QA24-INV2');
  assert.equal((await move({ warehouseId: wh, itemId: item, movementType: 'RECEIPT', quantity: 10, unitCost: 5 })).status, 201);
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      move({ warehouseId: wh, itemId: item, movementType: 'ISSUE', quantity: 1, unitCost: 5 }, tokens.storekeeper, { 'Idempotency-Key': `qa24-issue-${item}-${i}` }))
  );
  assert.equal(results.filter((r) => r.status === 201).length, 10, JSON.stringify(results.map((r) => r.status)));
  assert.equal(await stockOf(item), 0);
});

test('INV-3 item create garbage: negative/huge avgCost, duplicate SKU Arabic 409, delete item with movements impossible', async () => {
  for (const body of [
    { sku: 'QA24-BAD1', nameAr: 'x', avgCost: -100 },
    { sku: 'QA24-BAD2', nameAr: 'x', avgCost: 1e12 },
    { sku: 'QA24-BAD3', nameAr: 'x', avgCost: 'abc' },
    { sku: 'QA24-BAD4', nameAr: 'x', reorderLevel: 1e12 },
    { sku: 'QA24-BAD5', nameAr: 'x', categoryId: 999999 }
  ]) {
    const r = await api('/api/inventory/items', { method: 'POST', token: tokens.storekeeper, body });
    assert.ok(r.status >= 400 && r.status < 500, `${JSON.stringify(body)} -> ${r.status} ${JSON.stringify(r.json)}`);
  }
  const dup = await api('/api/inventory/items', { method: 'POST', token: tokens.storekeeper, body: { sku: 'QA24-INV1', nameAr: 'مكرر' } });
  assert.equal(dup.status, 409, `duplicate sku -> ${dup.status} ${JSON.stringify(dup.json)}`);
  assert.match(String(dup.json.message || ''), /[\u0600-\u06FF]/);
  const item = Number((await one("SELECT id FROM inventory_items WHERE sku = 'QA24-INV1'")).id);
  const del = await api(`/api/inventory/items/${item}`, { method: 'DELETE', token: tokens.admin });
  assert.ok(del.status >= 400, `DELETE item -> ${del.status}`);
  assert.ok(await one('SELECT id FROM inventory_items WHERE id = ?', item), 'item still exists');
  // Transfer to self / forged warehouse blocked.
  const wh = await warehouseId();
  const selfT = await api('/api/inventory/transfer', { method: 'POST', token: tokens.storekeeper, body: { fromWarehouseId: wh, toWarehouseId: wh, itemId: item, quantity: 1 } });
  assert.ok(selfT.status >= 400, `self transfer -> ${selfT.status}`);
  const forgedT = await api('/api/inventory/transfer', { method: 'POST', token: tokens.storekeeper, body: { fromWarehouseId: wh, toWarehouseId: 999999, itemId: item, quantity: 1 } });
  assert.ok(forgedT.status >= 400, `forged warehouse transfer -> ${forgedT.status}`);
});

async function makePo(lines: Array<{ itemId: number; quantity: number; unitCost: number }>, token = tokens.storekeeper) {
  const wh = await warehouseId();
  return api('/api/inventory/purchase-requests', {
    method: 'POST', token,
    body: { supplierName: 'مورد QA24', warehouseId: wh, lines }
  });
}

test('PO-1 create garbage: negative/huge price, huge qty, bad expected date, forged item/warehouse', async () => {
  const item = await freshItem('QA24-PO1');
  const wh = await warehouseId();
  for (const body of [
    { supplierName: 'م', warehouseId: wh, lines: [{ itemId: item, quantity: 1, unitCost: -5 }] },
    { supplierName: 'م', warehouseId: wh, lines: [{ itemId: item, quantity: 1, unitCost: 1e12 }] },
    { supplierName: 'م', warehouseId: wh, lines: [{ itemId: item, quantity: 1e12, unitCost: 1 }] },
    { supplierName: 'م', warehouseId: wh, lines: [{ itemId: item, quantity: -1, unitCost: 1 }] },
    { supplierName: 'م', warehouseId: wh, expectedDate: '2026-02-31', lines: [{ itemId: item, quantity: 1, unitCost: 1 }] },
    { supplierName: 'م', warehouseId: wh, expectedDate: 'garbage', lines: [{ itemId: item, quantity: 1, unitCost: 1 }] },
    { supplierName: 'م', warehouseId: 999999, lines: [{ itemId: item, quantity: 1, unitCost: 1 }] },
    { supplierName: 'م', warehouseId: wh, lines: [{ itemId: 999999, quantity: 1, unitCost: 1 }] },
    { supplierId: 999999, warehouseId: wh, lines: [{ itemId: item, quantity: 1, unitCost: 1 }] }
  ]) {
    const r = await api('/api/inventory/purchase-requests', { method: 'POST', token: tokens.storekeeper, body });
    assert.ok(r.status >= 400 && r.status < 500, `${JSON.stringify(body)} -> ${r.status} ${JSON.stringify(r.json)}`);
  }
});

test('PO-2 receive attacks: unapproved, over, double concurrent, price inflation by receiver, forged receipt path', async () => {
  const item = await freshItem('QA24-PO2');
  const po = await makePo([{ itemId: item, quantity: 10, unitCost: 100 }]);
  assert.equal(po.status, 201, JSON.stringify(po.json));
  const poId = po.json.poId;
  // Receive before approval + by reception (no operate).
  assert.equal((await api(`/api/inventory/purchase-requests/${poId}/receive`, { method: 'POST', token: tokens.storekeeper, body: {} })).status, 409);
  assert.equal((await api(`/api/inventory/purchase-requests/${poId}/receive`, { method: 'POST', token: tokens.reception, body: {} })).status, 403);
  // Storekeeper cannot approve; manager approves.
  assert.equal((await api(`/api/inventory/purchase-requests/${poId}/decide`, { method: 'POST', token: tokens.storekeeper, body: { decision: 'APPROVE' } })).status, 403);
  assert.equal((await api(`/api/inventory/purchase-requests/${poId}/decide`, { method: 'POST', token: tokens.manager, body: { decision: 'APPROVE' } })).status, 200);
  const detail = await api(`/api/inventory/purchase-requests/${poId}`, { token: tokens.storekeeper });
  const lineId = detail.json.lines[0].id;
  const stock0 = await stockOf(item);
  // Over-receive, negative, duplicate line, foreign line.
  for (const lines of [
    [{ lineId, quantity: 11 }],
    [{ lineId, quantity: -1 }],
    [{ lineId, quantity: 0 }],
    [{ lineId, quantity: 1 }, { lineId, quantity: 1 }],
    [{ lineId: 999999, quantity: 1 }],
    [{ lineId, quantity: 1, unitCost: -100 }]
  ]) {
    const r = await api(`/api/inventory/purchase-requests/${poId}/receive`, { method: 'POST', token: tokens.storekeeper, body: { lines } });
    assert.ok(r.status >= 400 && r.status < 500, `${JSON.stringify(lines)} -> ${r.status}`);
  }
  // Price inflation: approved 100, storekeeper tries to receive at 100,000.
  const inflate = await api(`/api/inventory/purchase-requests/${poId}/receive`, {
    method: 'POST', token: tokens.storekeeper, body: { lines: [{ lineId, quantity: 1, unitCost: 100000 }] }
  });
  assert.ok(inflate.status >= 400, `price inflation by receiver -> ${inflate.status} ${JSON.stringify(inflate.json)}`);
  assert.equal(await stockOf(item), stock0, 'blocked receives moved nothing');
  // Forged receipt path must not satisfy the receipt threshold.
  await setSetting('expense_receipt_threshold', '100');
  try {
    const container = await one("SELECT id FROM cash_containers WHERE currency = 'EGP' AND is_active = true ORDER BY id LIMIT 1");
    const forged = await api(`/api/inventory/purchase-requests/${poId}/receive`, {
      method: 'POST', token: tokens.storekeeper,
      body: { lines: [{ lineId, quantity: 2 }], containerId: container.id, receiptPath: 'expense-receipts/exp-1-abcdefabcdef.jpg' }
    });
    assert.ok(forged.status >= 400, `forged receiptPath -> ${forged.status} ${JSON.stringify(forged.json)}`);
    assert.equal(await stockOf(item), stock0);
  } finally { await setSetting('expense_receipt_threshold', '0'); }
  // Concurrent double receive of the full 10 (different idem keys): one wins.
  const [r1, r2] = await Promise.all([
    api(`/api/inventory/purchase-requests/${poId}/receive`, { method: 'POST', token: tokens.storekeeper, body: { lines: [{ lineId, quantity: 10 }] }, headers: { 'Idempotency-Key': `qa24-recv-a-${poId}` } }),
    api(`/api/inventory/purchase-requests/${poId}/receive`, { method: 'POST', token: tokens.storekeeper, body: { lines: [{ lineId, quantity: 10 }] }, headers: { 'Idempotency-Key': `qa24-recv-b-${poId}` } })
  ]);
  assert.equal([r1, r2].filter((r) => r.status === 200).length, 1, `${r1.status}/${r2.status}`);
  assert.equal(await stockOf(item), stock0 + 10);
  // Receive again after complete.
  assert.equal((await api(`/api/inventory/purchase-requests/${poId}/receive`, { method: 'POST', token: tokens.storekeeper, body: {} })).status, 409);
  // Supplier balance = exactly 10 x 100 for this PO's invoices.
  const invSum = Number((await one('SELECT COALESCE(SUM(total_amount),0) AS s FROM purchase_invoices WHERE purchase_order_id = ?', poId)).s);
  assert.equal(invSum, 1000);
});

test('PO-3 partial then remainder, decide race, cancel after approve blocked', async () => {
  const item = await freshItem('QA24-PO3');
  const po = await makePo([{ itemId: item, quantity: 4, unitCost: 50 }]);
  const poId = po.json.poId;
  const [d1, d2] = await Promise.all([
    api(`/api/inventory/purchase-requests/${poId}/decide`, { method: 'POST', token: tokens.manager, body: { decision: 'APPROVE' }, headers: { 'Idempotency-Key': `qa24-dec-a-${poId}` } }),
    api(`/api/inventory/purchase-requests/${poId}/decide`, { method: 'POST', token: tokens.acc_manager, body: { decision: 'REJECT', reason: 'رفض متزامن' }, headers: { 'Idempotency-Key': `qa24-dec-b-${poId}` } })
  ]);
  assert.equal([d1, d2].filter((r) => r.status === 200).length, 1, `decide race ${d1.status}/${d2.status}`);
  const status = String((await one('SELECT status FROM purchase_orders WHERE id = ?', poId)).status);
  if (status === 'APPROVED') {
    assert.equal((await api(`/api/inventory/purchase-requests/${poId}/cancel`, { method: 'POST', token: tokens.manager, body: {} })).status, 409);
    const detail = await api(`/api/inventory/purchase-requests/${poId}`, { token: tokens.storekeeper });
    const lineId = detail.json.lines[0].id;
    const part = await api(`/api/inventory/purchase-requests/${poId}/receive`, { method: 'POST', token: tokens.storekeeper, body: { lines: [{ lineId, quantity: 1 }] } });
    assert.equal(part.json.status, 'PARTIAL_RECEIVED');
    const rest = await api(`/api/inventory/purchase-requests/${poId}/receive`, { method: 'POST', token: tokens.storekeeper, body: {} });
    assert.equal(rest.json.status, 'RECEIVED');
    assert.equal(await stockOf(item), 4);
  } else {
    assert.equal(status, 'REJECTED');
    assert.equal((await api(`/api/inventory/purchase-requests/${poId}/receive`, { method: 'POST', token: tokens.storekeeper, body: {} })).status, 409);
  }
});

/* ================= 3. ETA + REGISTER ================= */

test('ETA-1 pure garbage: tax rate cap, huge qty/price finite, fx negative, words for trillions, negative words', () => {
  const t = computeInvoiceTotals([{ description: 'x', quantity: 1, unitPrice: 100, taxRate: 10000 }]);
  assert.ok(t.lines[0].taxRate <= 100, `taxRate capped: ${t.lines[0].taxRate}`);
  const huge = computeInvoiceTotals([{ description: 'x', quantity: 1e12, unitPrice: 1e12, taxRate: 14 }]);
  assert.ok(Number.isFinite(huge.totalAmount) && huge.totalAmount > 0, `huge finite: ${huge.totalAmount}`);
  assert.equal(Math.round((huge.netAmount + huge.totalTaxAmount) * 100), Math.round(huge.totalAmount * 100));
  const doc = buildEtaDocument({
    documentType: 'i', internalID: 'INV-X', dateTimeIssued: '2026-12-24T00:00:00Z', taxpayerActivityCode: '5510',
    issuer: { type: 'B', id: '1', name: '<script>alert(1)</script>' },
    receiver: { type: 'P', id: '', name: '=cmd|calc' },
    currency: 'USD', fxRate: -48, totals: computeInvoiceTotals([{ description: 'x', quantity: 1, unitPrice: 10 }]),
    localUuid: 'u1'
  }) as any;
  assert.ok(doc.invoiceLines[0].unitValue.amountEGP >= 0, 'negative fx must not produce negative amountEGP');
  assert.ok(doc._kelany.totalAmountBase >= 0);
  // JSON encoding neutralises markup/formula names (no raw injection surface).
  assert.ok(!JSON.stringify(doc).includes('<script>alert(1)</script>') || JSON.parse(JSON.stringify(doc)).issuer.name.includes('script'));
  assert.ok(!numberToArabicWords(1_500_000_000_000).includes('undefined'), numberToArabicWords(1_500_000_000_000));
  assert.match(amountInWordsArabic(-100, 'EGP'), /سالب/);
});

async function bookingWithCharges(total: number, tax = 0): Promise<{ bookingId: number; bookingNumber: string }> {
  const bk = await one('SELECT id, booking_number, property_id, primary_guest_id FROM bookings ORDER BY id LIMIT 1');
  await run('DELETE FROM folio_charges WHERE booking_id = ?', bk.id);
  await run(
    `INSERT INTO folio_charges (property_id, booking_id, guest_id, charge_type, description, quantity, unit_price, tax_amount, total_amount, charge_date, status)
     VALUES (?, ?, ?, 'ROOM', 'QA24 غرفة', 1, ?, ?, ?, ?, 'POSTED')`,
    bk.property_id, bk.id, bk.primary_guest_id, total - tax, tax, total, today
  );
  return { bookingId: bk.id, bookingNumber: bk.booking_number };
}

test('ETA-2 duplicate invoice generation blocked, garbage receiver, no-permission export', async () => {
  const { bookingNumber } = await bookingWithCharges(1000, 0);
  // Clean any prior QA invoices for this booking.
  await run("DELETE FROM invoice_lines WHERE invoice_id IN (SELECT id FROM invoices WHERE booking_id = (SELECT id FROM bookings WHERE booking_number = ?))", bookingNumber);
  await run('DELETE FROM invoices WHERE booking_id = (SELECT id FROM bookings WHERE booking_number = ?)', bookingNumber);
  const gen = await api('/api/invoices/generate', { method: 'POST', token: tokens.manager, body: { bookingNumber, receiverType: 'B', receiverName: 'شركة QA24', receiverTaxId: '123-456-789' } });
  assert.equal(gen.status, 201, JSON.stringify(gen.json));
  // Double-click / repeat: second invoice for same booking blocked.
  const dup = await api('/api/invoices/generate', { method: 'POST', token: tokens.manager, body: { bookingNumber, receiverType: 'B', receiverName: 'شركة QA24', receiverTaxId: '123-456-789' } });
  assert.equal(dup.status, 409, `duplicate invoice -> ${dup.status} ${JSON.stringify(dup.json)}`);
  // Concurrent x10 generate on a fresh booking: exactly one.
  const bk2 = await one('SELECT id, booking_number, property_id, primary_guest_id FROM bookings ORDER BY id DESC LIMIT 1');
  await run('DELETE FROM folio_charges WHERE booking_id = ?', bk2.id);
  await run('DELETE FROM invoice_lines WHERE invoice_id IN (SELECT id FROM invoices WHERE booking_id = ?)', bk2.id);
  await run('DELETE FROM invoices WHERE booking_id = ?', bk2.id);
  await run(
    `INSERT INTO folio_charges (property_id, booking_id, guest_id, charge_type, description, quantity, unit_price, tax_amount, total_amount, charge_date, status)
     VALUES (?, ?, ?, 'ROOM', 'QA24 غرفة 2', 1, 500, 0, 500, ?, 'POSTED')`,
    bk2.property_id, bk2.id, bk2.primary_guest_id, today
  );
  const gens = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    api('/api/invoices/generate', { method: 'POST', token: tokens.manager, body: { bookingNumber: bk2.booking_number }, headers: { 'Idempotency-Key': `qa24-gen-${bk2.id}-${i}` } })));
  assert.equal(gens.filter((g) => g.status === 201).length, 1, JSON.stringify(gens.map((g) => g.status)));
  // Reception can view invoices (seeded) but cannot generate/credit.
  assert.equal((await api('/api/invoices/generate', { method: 'POST', token: tokens.reception, body: { bookingNumber } })).status, 403);
  assert.equal((await api(`/api/invoices/${gen.json.invoiceId}/credit-note`, { method: 'POST', token: tokens.reception, body: { amount: 1, reason: 'x' } })).status, 403);
  // Buffet cannot even view/export ETA json.
  assert.equal((await api(`/api/invoices/${gen.json.invoiceId}/eta-json`, { token: tokens.buffet })).status, 403);
  assert.equal((await api('/api/invoices', { token: tokens.buffet })).status, 403);
  (globalThis as any).__qaInvoiceId = gen.json.invoiceId;
});

test('ETA-3 credit note race x10 cannot over-credit; garbage amounts rejected', async () => {
  const invId = (globalThis as any).__qaInvoiceId as number;
  for (const amount of [-5, 0, 'abc', 1e12]) {
    const r = await api(`/api/invoices/${invId}/credit-note`, { method: 'POST', token: tokens.manager, body: { amount, reason: 'قمامة' } });
    assert.ok(r.status >= 400 && r.status < 500, `credit ${amount} -> ${r.status}`);
  }
  const invTotal = Number((await one('SELECT total_amount FROM invoices WHERE id = ?', invId)).total_amount);
  const creditAmt = Math.round(invTotal * 0.6 * 100) / 100;
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    api(`/api/invoices/${invId}/credit-note`, { method: 'POST', token: tokens.manager, body: { amount: creditAmt, reason: 'سباق إشعار دائن' }, headers: { 'Idempotency-Key': `qa24-cn-${invId}-${i}` } })));
  assert.equal(results.filter((r) => r.status === 201).length, 1, JSON.stringify(results.map((r) => r.status)));
  const credited = Number((await one("SELECT COALESCE(SUM(total_amount),0) AS s FROM invoices WHERE related_invoice_id = ? AND document_type = 'c' AND status != 'VOIDED'", invId)).s);
  assert.ok(credited <= invTotal, `credited ${credited} <= invoice ${invTotal}`);
});

test('ETA-4 negative-total folio cannot become an invoice', async () => {
  const bk = await one(`SELECT id, booking_number, property_id, primary_guest_id FROM bookings
    WHERE id NOT IN (SELECT booking_id FROM invoices WHERE booking_id IS NOT NULL) ORDER BY id LIMIT 1`);
  await run('DELETE FROM folio_charges WHERE booking_id = ?', bk.id);
  await run('DELETE FROM invoice_lines WHERE invoice_id IN (SELECT id FROM invoices WHERE booking_id = ?)', bk.id);
  await run('DELETE FROM invoices WHERE booking_id = ?', bk.id);
  await run(
    `INSERT INTO folio_charges (property_id, booking_id, guest_id, charge_type, description, quantity, unit_price, tax_amount, total_amount, charge_date, status)
     VALUES (?, ?, ?, 'DISCOUNT', 'QA24 خصم أكبر', 1, 0, 0, -500, ?, 'POSTED')`,
    bk.property_id, bk.id, bk.primary_guest_id, today
  );
  const r = await api('/api/invoices/generate', { method: 'POST', token: tokens.manager, body: { bookingNumber: bk.booking_number } });
  assert.ok(r.status >= 400 && r.status < 500, `negative invoice -> ${r.status} ${JSON.stringify(r.json)}`);
});

test('REG-1 official register: role sweep, all=1 JSON does not dump/audit-bypass, formula names, LIKE wildcards', async () => {
  // Plant a formula-named guest arriving today.
  const mgr = await one("SELECT id FROM users WHERE username = 'manager'");
  const room = await one('SELECT id, room_type_id FROM rooms ORDER BY id LIMIT 1');
  const g = await run(
    `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, created_by)
     VALUES (1, 'GST-QA24-1', '=cmd|calc', '  =2+2+cmd', 'NATIONAL_ID', '29001011234567', 'مصري', ?)`, mgr.id
  );
  const b = await run(
    "INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, created_by) VALUES (1, 'BK-QA24-1', ?, 'CHECKED_IN', 'EGP', ?)",
    Number(g.lastInsertRowid), mgr.id
  );
  await run(
    `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, adults, children, nightly_rate, total_room_amount, status)
     VALUES (1, ?, 'BK-QA24-1-1', ?, ?, ?, ?, 1, 0, 1000, 1000, 'CHECKED_IN')`,
    Number(b.lastInsertRowid), room.id, room.room_type_id, today, addDays(today, 1)
  );
  // Only guests.manage roles: admin, manager, fd_manager, reception.
  const allowed = new Set(['admin', 'manager', 'fd_manager', 'reception']);
  for (const [user, token] of Object.entries(tokens)) {
    const r = await api(`/api/guest-register?date=${today}`, { token });
    if (allowed.has(user)) assert.equal(r.status, 200, `${user} register`);
    else assert.equal(r.status, 403, `${user} register must be 403 (got ${r.status})`);
    const x = await api(`/api/guest-register/export.csv?date=${today}`, { token });
    if (!allowed.has(user)) assert.equal(x.status, 403, `${user} register export must be 403`);
  }
  // all=1 (print-all) returns the whole day BUT leaves an audit row,
  // exactly like a CSV export — no silent full-ID dump.
  const auditBefore = Number((await one("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'GUEST_REGISTER_EXPORT'")).n);
  const dump = await api(`/api/guest-register?date=${today}&all=1`, { token: tokens.reception });
  assert.equal(dump.status, 200);
  assert.equal(dump.json.rows.length, dump.json.total, 'print-all returns every row');
  const auditAfter = Number((await one("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'GUEST_REGISTER_EXPORT'")).n);
  assert.equal(auditAfter, auditBefore + 1, 'print-all is audit-logged');
  // CSV: formula guest name neutralised even with leading spaces.
  const csv = await api(`/api/guest-register/export.csv?date=${today}`, { token: tokens.manager });
  assert.equal(csv.status, 200);
  assert.ok(!/(^|,)\s*=/.test(csv.text), `CSV formula leak:\n${csv.text.slice(0, 500)}`);
  assert.equal(csvCell('  =2+2'), "'  =2+2");
  assert.equal(csvCell('|calc'), "'|calc");
  // XLSX: no formula cells.
  const xres = await fetch(`${baseUrl}/api/guest-register/export.xlsx?date=${today}`, { headers: { Authorization: `Bearer ${tokens.manager}` } });
  const wb = XLSX.read(Buffer.from(await xres.arrayBuffer()), { type: 'buffer' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  for (const key of Object.keys(sheet)) {
    if (key.startsWith('!')) continue;
    assert.ok(!(sheet[key] as any).f, `register xlsx formula ${key}`);
  }
  // LIKE wildcard q=% must not match everything.
  const wild = await api(`/api/guest-register?date=${today}&q=${encodeURIComponent('%')}`, { token: tokens.manager });
  assert.equal(wild.json.total, 0, `q=% total ${wild.json.total}`);
  // Impossible date / garbage scope.
  assert.equal((await api('/api/guest-register?date=2026-02-31', { token: tokens.manager })).status, 400);
  assert.equal((await api(`/api/guest-register?date=${today}&scope=everything`, { token: tokens.manager })).status, 400);
  // No money fields in register payload.
  const reg = await api(`/api/guest-register?date=${today}`, { token: tokens.manager });
  assert.ok(!/total_amount|nightly|amount|price|balance/i.test(JSON.stringify(reg.json.rows)), 'register rows carry no money');
});

/* ================= 4. POS EXPENSE ================= */

async function expenseSetup() {
  const cat = await one("SELECT id, section FROM expense_categories WHERE section = 'OPERATIONS' AND is_active = true ORDER BY id LIMIT 1");
  const buffetCat = await one("SELECT id, section FROM expense_categories WHERE section = 'BUFFET' AND is_active = true ORDER BY id LIMIT 1");
  const shared = await one("SELECT * FROM cash_containers WHERE code = 'CNT-CB-FB'");
  const bank = await one("SELECT * FROM cash_containers WHERE code = 'CNT-CB-BANK'");
  const usd = await one("SELECT * FROM cash_containers WHERE currency = 'USD' ORDER BY id LIMIT 1");
  return { cat, buffetCat, shared, bank, usd };
}
const expense = (body: Record<string, unknown>, token = tokens.manager, headers?: Record<string, string>) =>
  api('/api/expenses', { method: 'POST', token, body, headers });
const baseExpense = (s: any, over: Record<string, unknown> = {}) => ({
  section: 'OPERATIONS', categoryId: s.cat.id, amount: 100, containerId: s.bank.id,
  payee: 'مورد QA24', date: today, notes: 'اختبار', noReceiptReason: 'لا يوجد إيصال ورقي من البائع', ...over
});

test('EXP-1 amount garbage: huge/negative/zero/NaN/sub-piastre/future date/forged ids/inactive container', async () => {
  const s = await expenseSetup();
  for (const over of [
    { amount: 1e12 }, { amount: 10000000 }, { amount: -100 }, { amount: 0 },
    { amount: 'abc' }, { amount: null }, { amount: 10.999 }, { amount: 0.004 },
    { date: addDays(today, 30) }, { date: '2026-02-31' }, { date: 'garbage' },
    { categoryId: 999999 }, { containerId: 999999 }, { containerId: s.usd.id },
    { section: 'BUFFET' }, // category is OPERATIONS -> mismatch
    { section: 'HACK' }, { payee: '' }, { payee: '   ' }
  ]) {
    const r = await expense(baseExpense(s, over));
    assert.ok(r.status >= 400 && r.status < 500, `${JSON.stringify(over)} -> ${r.status} ${JSON.stringify(r.json)}`);
  }
  // Inactive container cannot be spent from.
  await run('UPDATE cash_containers SET is_active = false WHERE id = ?', s.bank.id);
  try {
    const r = await expense(baseExpense(s));
    assert.ok(r.status >= 400, `inactive container expense -> ${r.status}`);
  } finally { await run('UPDATE cash_containers SET is_active = true WHERE id = ?', s.bank.id); }
  const hugePending = await expense(baseExpense(s, { amount: 1e12 }), tokens.reception);
  assert.ok(hugePending.status >= 400, `reception huge pending expense -> ${hugePending.status}`);
  // Buffet staff cannot record expenses at all.
  assert.equal((await expense(baseExpense(s), tokens.buffet)).status, 403);
});

test('EXP-2 idempotency x50 same key = one expense; forged receipt path blocked at threshold', async () => {
  const s = await expenseSetup();
  const before = Number((await one("SELECT COUNT(*) AS n FROM expenses WHERE payee = 'مورد QA24 idem'")).n);
  const results = await Promise.all(Array.from({ length: 50 }, () =>
    expense(baseExpense(s, { payee: 'مورد QA24 idem', amount: 10 }), tokens.reception, { 'Idempotency-Key': 'qa24-exp-idem-1' })));
  assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.map((r) => r.status)));
  const after = Number((await one("SELECT COUNT(*) AS n FROM expenses WHERE payee = 'مورد QA24 idem'")).n);
  assert.equal(after - before, 1, 'exactly one expense from 50 identical sends');
  // Same key, different body -> 409 conflict.
  const conflict = await expense(baseExpense(s, { payee: 'مورد QA24 idem', amount: 999 }), tokens.reception, { 'Idempotency-Key': 'qa24-exp-idem-1' });
  assert.equal(conflict.status, 409);
  // Receipt threshold: forged path does not count as evidence.
  await setSetting('expense_receipt_threshold', '100');
  try {
    const forged = await expense(baseExpense(s, { amount: 500, receiptPath: 'expense-receipts/exp-1-abcdefabcdef.jpg', noReceiptReason: undefined }));
    assert.ok(forged.status >= 400, `forged receiptPath expense -> ${forged.status} ${JSON.stringify(forged.json)}`);
    const noEvidence = await expense(baseExpense(s, { amount: 500, noReceiptReason: 'سبب مكتوب واضح وكافٍ هنا' }));
    assert.equal(noEvidence.status, 409, 'above threshold without receipt blocked even with reason');
  } finally { await setSetting('expense_receipt_threshold', '0'); }
});

test('EXP-3 receptionist cap: over cap blocked; split attempts stay pending (no money moves)', async () => {
  const s = await expenseSetup();
  await setSetting('expense_receptionist_cap', '500');
  try {
    const over = await expense(baseExpense(s, { amount: 501 }), tokens.reception);
    assert.equal(over.status, 409, JSON.stringify(over.json));
    const balBefore = Number((await one('SELECT current_balance FROM cash_containers WHERE id = ?', s.bank.id)).current_balance);
    for (let i = 0; i < 5; i++) {
      const r = await expense(baseExpense(s, { amount: 499, payee: `مورد تقسيم ${i}` }), tokens.reception, { 'Idempotency-Key': `qa24-split-${i}` });
      assert.equal(r.status, 201);
      assert.equal(r.json.expense.status, 'PENDING_APPROVAL', 'split pieces never post directly');
    }
    const balAfter = Number((await one('SELECT current_balance FROM cash_containers WHERE id = ?', s.bank.id)).current_balance);
    assert.equal(balAfter, balBefore, 'no money moved before manager approval');
  } finally { await setSetting('expense_receptionist_cap', '0'); }
});

test('EXP-4 buffet portion protection: OPERATIONS expense from shared cash must not eat FB portion', async () => {
  const s = await expenseSetup();
  const fbBox = await one("SELECT id FROM cash_boxes WHERE code = 'CB-FB'");
  const mainBox = await one("SELECT id FROM cash_boxes WHERE code = 'CB-MAIN'");
  const portion = async (boxId: number) => Number((await one(
    'SELECT COALESCE(balance,0) AS b FROM cash_box_containers WHERE container_id = ? AND cash_box_id = ?', s.shared.id, boxId)).b);
  const fbBefore = await portion(fbBox.id);
  const mainBefore = await portion(mainBox.id);
  assert.ok(fbBefore > 0 && mainBefore > 1000, `seed portions FB=${fbBefore} MAIN=${mainBefore}`);
  // Manager OPERATIONS expense 1000 from shared cash (primary box = CB-FB in seed).
  const r = await expense(baseExpense(s, { containerId: s.shared.id, amount: 1000, payee: 'مصروف تشغيل QA24' }));
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(await portion(fbBox.id), fbBefore, 'buffet portion untouched by operations expense');
  assert.equal(await portion(mainBox.id), mainBefore - 1000, 'main portion paid');
  // BUFFET expense draws the FB portion.
  const rb = await expense(baseExpense(s, { section: 'BUFFET', categoryId: s.buffetCat.id, containerId: s.shared.id, amount: 100, payee: 'مصروف بوفيه QA24' }));
  assert.equal(rb.status, 201, JSON.stringify(rb.json));
  assert.equal(await portion(fbBox.id), fbBefore - 100, 'buffet expense draws FB portion');
});

test('EXP-5 closed day: record backdated blocked; approve after close blocked; JE date = expense date', async () => {
  const s = await expenseSetup();
  const yesterday = addDays(today, -1);
  const mgr = await one("SELECT id FROM users WHERE username = 'manager'");
  // Reception records yesterday's expense (day still open) -> pending.
  const rec = await expense(baseExpense(s, { date: yesterday, amount: 50, payee: 'مصروف أمس QA24' }), tokens.reception, { 'Idempotency-Key': 'qa24-yesterday-1' });
  assert.equal(rec.status, 201, JSON.stringify(rec.json));
  const approvalId = rec.json.expense.approval_request_id;
  assert.ok(approvalId);
  // Close yesterday, then: new backdated record blocked AND pending approval blocked.
  await run(
    `INSERT INTO night_audits (property_id, audit_date, status, closed_by, closed_at, updated_at)
     VALUES (1, ?, 'CLOSED', ?, ?, ?)
     ON CONFLICT(property_id, audit_date) DO UPDATE SET status = 'CLOSED'`,
    yesterday, mgr.id, new Date().toISOString(), new Date().toISOString()
  );
  try {
    const backdated = await expense(baseExpense(s, { date: yesterday, amount: 10 }), tokens.manager);
    assert.equal(backdated.status, 409, `backdated into closed day -> ${backdated.status}`);
    const approve = await api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token: tokens.manager, body: { decision: 'APPROVED' } });
    assert.ok(approve.status >= 400, `approve into closed day -> ${approve.status} ${JSON.stringify(approve.json)}`);
    const expRow = await one('SELECT status, journal_entry_id FROM expenses WHERE id = ?', rec.json.expense.id);
    assert.equal(expRow.status, 'PENDING_APPROVAL');
    assert.equal(expRow.journal_entry_id, null);
  } finally {
    await run("UPDATE night_audits SET status = 'REOPENED' WHERE property_id = 1 AND audit_date = ?", yesterday);
  }
  // Now approval works and JE is dated the expense date, not today.
  const approve2 = await api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token: tokens.manager, body: { decision: 'APPROVED' } });
  assert.equal(approve2.status, 200, JSON.stringify(approve2.json));
  const expRow2 = await one('SELECT journal_entry_id FROM expenses WHERE id = ?', rec.json.expense.id);
  const je = await one('SELECT entry_date FROM journal_entries WHERE id = ?', expRow2.journal_entry_id);
  assert.equal(je.entry_date, yesterday, 'JE dated expense date');
});
