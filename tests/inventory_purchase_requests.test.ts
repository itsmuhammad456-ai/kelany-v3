import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Migration 066 extreme tests: low-stock alert fires once per
 * episode, reorder level editable, purchase request approval with
 * separation of duties (SYSTEM_ADMIN self-approval logged), partial
 * receive, over-receive blocked, negative stock prevented, linked
 * supplier-payment expense (receipt/reason rule) that settles the
 * payable without double-counting, search/pagination.
 */

let bootN = 0;
async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-inv-pr-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup race */ }
      }
    }
  };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close };
}

type Api = ReturnType<typeof makeApi>;
function makeApi(baseUrl: string) {
  return async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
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
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json };
  };
}
async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}
function q(sql: string, ...args: Array<string | number>): any {
  return getDb().prepare(sql).get(...args);
}
function lowStockRows(itemId: number): number {
  return Number(q(
    "SELECT COUNT(*) AS n FROM notifications WHERE category = 'LOW_STOCK' AND entity_id = ?",
    String(itemId)
  ).n);
}

test('low-stock alert once per episode + reorder edit + negative stock blocked', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const store = await loginAs(api, 'storekeeper');
    const ov = await api('/api/inventory/overview', { token: store });
    assert.equal(ov.status, 200, JSON.stringify(ov.json));
    const wh = ov.json.warehouses[0].id;

    const created = await api('/api/inventory/items', {
      method: 'POST', token: store,
      body: { sku: 'TEST-LOW-066', nameAr: 'صنف اختبار نقص', uom: 'UNIT', reorderLevel: 5, avgCost: 10 }
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const itemId = created.json.id;

    const move = (movementType: string, quantity: number) =>
      api('/api/inventory/movements', {
        method: 'POST', token: store,
        body: { warehouseId: wh, itemId, movementType, quantity, unitCost: 10 }
      });

    assert.equal((await move('RECEIPT', 10)).status, 201);
    assert.equal(lowStockRows(itemId), 0, 'above level: no alert');
    assert.equal((await move('ISSUE', 6)).status, 201); // qty 4 <= 5
    const afterFirst = lowStockRows(itemId);
    assert.ok(afterFirst >= 1, 'crossing the level fires the alert');
    assert.equal((await move('ISSUE', 1)).status, 201); // qty 3, still low
    assert.equal((await move('ISSUE', 1)).status, 201); // qty 2, still low
    assert.equal(lowStockRows(itemId), afterFirst, 'still low: NO spam rows');

    // Negative stock prevented, Arabic, qty unchanged.
    const neg = await move('ISSUE', 999);
    assert.equal(neg.status, 409);
    assert.equal(neg.json.error, 'NEGATIVE_STOCK_BLOCKED');
    assert.match(String(neg.json.message), /لا يكفي/);
    assert.equal(Number(q('SELECT quantity FROM stock_balances WHERE item_id = ?', itemId).quantity), 2);

    // Restock above the level re-arms; dropping again alerts anew.
    assert.equal((await move('RECEIPT', 10)).status, 201); // qty 12, re-arms
    assert.equal(Number(q('SELECT low_stock_alert_active FROM inventory_items WHERE id = ?', itemId).low_stock_alert_active), 0);
    // User reads/dismisses the first alert, then a NEW episode must
    // open a fresh row (an unread row is refreshed in place instead).
    getDb().prepare("UPDATE notifications SET is_read = 1 WHERE category = 'LOW_STOCK' AND entity_id = ?").run(String(itemId));
    assert.equal((await move('ISSUE', 8)).status, 201); // qty 4
    assert.ok(lowStockRows(itemId) > afterFirst, 'new episode after restock alerts again');
    assert.equal(Number(q('SELECT low_stock_alert_active FROM inventory_items WHERE id = ?', itemId).low_stock_alert_active), 1);

    // Overview badge/list + suggested qty.
    const ov2 = await api('/api/inventory/overview', { token: store });
    const low = (ov2.json.lowStock as any[]).find((l) => l.id === itemId);
    assert.ok(low, 'item appears in low-stock list');
    assert.equal(low.total_qty, 4);
    assert.equal(low.suggested_qty, 6); // 2*5-4
    assert.ok(ov2.json.lowStockCount >= 1);

    // Raising the reorder level above stock while already low: no spam.
    const rowsBefore = lowStockRows(itemId);
    const raise = await api(`/api/inventory/items/${itemId}/reorder`, {
      method: 'PATCH', token: store, body: { reorderLevel: 20 }
    });
    assert.equal(raise.status, 200, JSON.stringify(raise.json));
    assert.equal(raise.json.low, true);
    assert.equal(lowStockRows(itemId), rowsBefore, 'already-alerted episode stays silent');
    // Zero disables the alert and removes it from the list.
    const off = await api(`/api/inventory/items/${itemId}/reorder`, {
      method: 'PATCH', token: store, body: { reorderLevel: 0 }
    });
    assert.equal(off.json.low, false);
    const ov3 = await api('/api/inventory/overview', { token: store });
    assert.ok(!(ov3.json.lowStock as any[]).some((l) => l.id === itemId), 'level 0 = alert off');
    // Negative level rejected.
    const bad = await api(`/api/inventory/items/${itemId}/reorder`, {
      method: 'PATCH', token: store, body: { reorderLevel: -1 }
    });
    assert.equal(bad.status, 400);

    // Paginated low-stock endpoint.
    await api(`/api/inventory/items/${itemId}/reorder`, { method: 'PATCH', token: store, body: { reorderLevel: 5 } });
    const page = await api('/api/inventory/low-stock?search=TEST-LOW&page=1&pageSize=1', { token: store });
    assert.equal(page.status, 200);
    assert.equal(page.json.total, 1);
    assert.equal(page.json.items[0].id, itemId);
  } finally {
    await close();
  }
});

test('purchase request: SoD approval, reject reason, partial receive, expense linkage', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const store = await loginAs(api, 'storekeeper');
    const manager = await loginAs(api, 'manager');
    const admin = await loginAs(api, 'admin');
    const accMgr = await loginAs(api, 'acc_manager');
    const ov = await api('/api/inventory/overview', { token: store });
    const wh = ov.json.warehouses[0].id;
    const itemA = ov.json.items[0];
    const itemB = ov.json.items[1];
    const container = (ov.json.containers as any[]).find((c) => c.currency === 'EGP');
    assert.ok(container, 'base-currency container exists');
    const stockOf = (id: number) =>
      Number(q('SELECT COALESCE(SUM(quantity),0) AS qty FROM stock_balances WHERE item_id = ?', id).qty);

    // Storekeeper creates a request for a NEW supplier by name.
    const req = await api('/api/inventory/purchase-requests', {
      method: 'POST', token: store,
      body: {
        supplierName: 'مورد اختبار 066', warehouseId: wh, notes: 'اختبار',
        lines: [
          { itemId: itemA.id, quantity: 10, unitCost: 100 },
          { itemId: itemB.id, quantity: 4, unitCost: 50 }
        ]
      }
    });
    assert.equal(req.status, 201, JSON.stringify(req.json));
    assert.equal(req.json.status, 'REQUESTED');
    assert.equal(req.json.totalAmount, 1200);
    const poId = req.json.poId;

    // Receive before approval blocked.
    const early = await api(`/api/inventory/purchase-requests/${poId}/receive`, {
      method: 'POST', token: store, body: {}
    });
    assert.equal(early.status, 409);
    assert.equal(early.json.error, 'PO_NOT_APPROVED');

    // Storekeeper has no approve permission.
    const noPerm = await api(`/api/inventory/purchase-requests/${poId}/decide`, {
      method: 'POST', token: store, body: { decision: 'APPROVE' }
    });
    assert.equal(noPerm.status, 403);

    // Manager approves someone else's request.
    const approved = await api(`/api/inventory/purchase-requests/${poId}/decide`, {
      method: 'POST', token: manager, body: { decision: 'APPROVE' }
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal(approved.json.status, 'APPROVED');
    // Deciding twice blocked.
    const again = await api(`/api/inventory/purchase-requests/${poId}/decide`, {
      method: 'POST', token: manager, body: { decision: 'APPROVE' }
    });
    assert.equal(again.status, 409);

    const detail = await api(`/api/inventory/purchase-requests/${poId}`, { token: store });
    const lineA = detail.json.lines.find((l: any) => l.item_id === itemA.id);
    const lineB = detail.json.lines.find((l: any) => l.item_id === itemB.id);
    const stockA0 = stockOf(itemA.id);
    const supplierId = Number(q('SELECT supplier_id FROM purchase_orders WHERE id = ?', poId).supplier_id);
    const bal0 = Number(q('SELECT balance FROM suppliers WHERE id = ?', supplierId).balance);

    // Partial receive WITH container but no receipt reason: blocked,
    // and nothing moved (validation before stock).
    const noReason = await api(`/api/inventory/purchase-requests/${poId}/receive`, {
      method: 'POST', token: store,
      body: { lines: [{ lineId: lineA.id, quantity: 6 }], containerId: container.id }
    });
    assert.equal(noReason.status, 400);
    assert.equal(noReason.json.error, 'NO_RECEIPT_REASON_REQUIRED');
    assert.equal(stockOf(itemA.id), stockA0, 'blocked receive moves no stock');

    // Over-receive blocked.
    const over = await api(`/api/inventory/purchase-requests/${poId}/receive`, {
      method: 'POST', token: store,
      body: { lines: [{ lineId: lineA.id, quantity: 11 }] }
    });
    assert.equal(over.status, 409);
    assert.equal(over.json.error, 'OVER_RECEIVE');

    // Partial receive 6/10 of A with supplier payment linkage.
    const partial = await api(`/api/inventory/purchase-requests/${poId}/receive`, {
      method: 'POST', token: store,
      body: {
        lines: [{ lineId: lineA.id, quantity: 6 }],
        containerId: container.id,
        noReceiptReason: 'المورد لا يصدر إيصالات ورقية'
      }
    });
    assert.equal(partial.status, 200, JSON.stringify(partial.json));
    assert.equal(partial.json.status, 'PARTIAL_RECEIVED');
    assert.equal(partial.json.totalReceived, 600);
    assert.ok(partial.json.invoiceNumber);
    assert.ok(partial.json.expenseVoucher, 'linked expense voucher created');
    assert.equal(stockOf(itemA.id), stockA0 + 6);
    assert.equal(Number(q('SELECT balance FROM suppliers WHERE id = ?', supplierId).balance), bal0 + 600);

    // Linked expense: pending, AP-mapped category (no double count),
    // approval row in the Approvals Center.
    const expense = q('SELECT * FROM expenses WHERE id = ?', partial.json.expenseId);
    assert.equal(expense.status, 'PENDING_APPROVAL');
    assert.equal(Number(expense.purchase_order_id), poId);
    assert.equal(Number(expense.amount), 600);
    const apAccount = Number(q("SELECT id FROM chart_of_accounts WHERE system_role = 'SUPPLIER_AP'").id);
    const cat = q('SELECT gl_account_id FROM expense_categories WHERE id = ?', expense.category_id);
    assert.equal(Number(cat.gl_account_id), apAccount, 'expense settles AP, not a second cost');
    assert.ok(expense.approval_request_id, 'approval request linked');

    // Manager approves the supplier payment: AP settles, TB balanced.
    const payDecide = await api(`/api/approvals/${expense.approval_request_id}/decide`, {
      method: 'POST', token: manager, body: { decision: 'APPROVED', reason: 'سداد مورد معتمد' }
    });
    assert.equal(payDecide.status, 200, JSON.stringify(payDecide.json));
    assert.equal(q('SELECT status FROM expenses WHERE id = ?', expense.id).status, 'APPROVED');

    // Receive the rest without payment: fully received, second invoice.
    const rest = await api(`/api/inventory/purchase-requests/${poId}/receive`, {
      method: 'POST', token: store,
      body: { lines: [{ lineId: lineA.id, quantity: 4 }, { lineId: lineB.id, quantity: 4 }] }
    });
    assert.equal(rest.status, 200, JSON.stringify(rest.json));
    assert.equal(rest.json.status, 'RECEIVED');
    assert.equal(rest.json.totalReceived, 600);
    assert.equal(rest.json.expenseVoucher, null);
    const invCount = Number(q('SELECT COUNT(*) AS n FROM purchase_invoices WHERE purchase_order_id = ?', poId).n);
    assert.equal(invCount, 2, 'one invoice per receive batch');
    // Receiving a completed order blocked.
    const done = await api(`/api/inventory/purchase-requests/${poId}/receive`, {
      method: 'POST', token: store, body: {}
    });
    assert.equal(done.status, 409);

    const tb = await api('/api/accounting/trial-balance', { token: accMgr });
    assert.equal(tb.json.totals.is_balanced, true, 'trial balance stays balanced');

    // Self-approval blocked for manager; SYSTEM_ADMIN allowed + logged.
    const mgrReq = await api('/api/inventory/purchase-requests', {
      method: 'POST', token: manager,
      body: { supplierName: 'مورد اختبار 066', warehouseId: wh, lines: [{ itemId: itemA.id, quantity: 1, unitCost: 10 }] }
    });
    assert.equal(mgrReq.status, 201);
    const selfMgr = await api(`/api/inventory/purchase-requests/${mgrReq.json.poId}/decide`, {
      method: 'POST', token: manager, body: { decision: 'APPROVE' }
    });
    assert.equal(selfMgr.status, 403);
    assert.equal(selfMgr.json.error, 'SELF_APPROVAL_BLOCKED');
    assert.match(String(selfMgr.json.message), /فصل المهام/);

    const adminReq = await api('/api/inventory/purchase-requests', {
      method: 'POST', token: admin,
      body: { supplierName: 'مورد اختبار 066', warehouseId: wh, lines: [{ itemId: itemA.id, quantity: 1, unitCost: 10 }] }
    });
    const selfAdmin = await api(`/api/inventory/purchase-requests/${adminReq.json.poId}/decide`, {
      method: 'POST', token: admin, body: { decision: 'APPROVE' }
    });
    assert.equal(selfAdmin.status, 200, JSON.stringify(selfAdmin.json));
    assert.equal(selfAdmin.json.selfApproval, true);
    const audit = q(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'SELF_APPROVAL_BY_SYSTEM_ADMIN' AND entity_id = ?",
      String(adminReq.json.poId)
    );
    assert.equal(Number(audit.n), 1, 'admin self-approval is logged');

    // Reject needs a reason; rejected request cannot be received.
    const rejReq = await api('/api/inventory/purchase-requests', {
      method: 'POST', token: store,
      body: { supplierName: 'مورد اختبار 066', warehouseId: wh, lines: [{ itemId: itemB.id, quantity: 2, unitCost: 20 }] }
    });
    const rejNoReason = await api(`/api/inventory/purchase-requests/${rejReq.json.poId}/decide`, {
      method: 'POST', token: manager, body: { decision: 'REJECT' }
    });
    assert.equal(rejNoReason.status, 400);
    const rejected = await api(`/api/inventory/purchase-requests/${rejReq.json.poId}/decide`, {
      method: 'POST', token: manager, body: { decision: 'REJECT', reason: 'السعر أعلى من السوق' }
    });
    assert.equal(rejected.json.status, 'REJECTED');
    const recvRejected = await api(`/api/inventory/purchase-requests/${rejReq.json.poId}/receive`, {
      method: 'POST', token: store, body: {}
    });
    assert.equal(recvRejected.status, 409);

    // Search + status filter + pagination over history.
    const search = await api('/api/inventory/purchase-requests?search=مورد اختبار 066&page=1&pageSize=2', { token: store });
    assert.equal(search.status, 200);
    assert.ok(search.json.total >= 4);
    assert.equal(search.json.requests.length, 2);
    const filtered = await api('/api/inventory/purchase-requests?status=REJECTED', { token: store });
    assert.ok(filtered.json.requests.every((r: any) => r.status === 'REJECTED'));
    assert.ok(filtered.json.total >= 1);
    const ovEnd = await api('/api/inventory/overview', { token: store });
    assert.ok(ovEnd.json.pendingPurchaseCount >= 1, 'manager request still pending badge');
  } finally {
    await close();
  }
});
