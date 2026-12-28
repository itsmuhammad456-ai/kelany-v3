// QA28 2026-12-28 — إدارة الأدوار والتلاعب البشري.
// Staff tampering through the API directly (no UI): every role gets a
// happy path proving it can do its job, plus forbidden attempts.
// Regression tests for the holes this round closed are marked QA28-FIX.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

let n = 0;
async function boot() {
  n += 1;
  const dbPath = path.resolve(`./data/kelany-qa28-roles-${Date.now()}-${n}.db`);
  const server = http.createServer(createApp({ dbPath, seed: true }));
  setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const api = async (p: string, o: { method?: string; token?: string; body?: unknown } = {}) => {
    const res = await fetch(base + p, {
      method: o.method || 'GET',
      headers: { ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}), ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined
    });
    const text = await res.text();
    let json: any = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json, raw: text };
  };
  const login = async (u: string) => {
    const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
    assert.equal(r.status, 200, `${u} ${JSON.stringify(r.json)}`);
    // Shift gate (2026-12-28): receptionist writes need his open shift.
    if (u === 'reception') await api('/api/shifts/open', { method: 'POST', token: String(r.json.token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
    return String(r.json.token);
  };
  const close = async () => {
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  };
  return { api, login, close };
}
const q = (sql: string, ...a: any[]) => getDb().prepare(sql).get(...a) as any;
const AR = /[؀-ۿ]/;

async function allTokens(login: (u: string) => Promise<string>) {
  const tok: Record<string, string> = {};
  for (const u of ['admin', 'manager', 'fd_manager', 'reception', 'acc_manager', 'accountant', 'treasurer',
    'storekeeper', 'fb_manager', 'buffet', 'laundry', 'tours', 'maintenance', 'housekeeping', 'hr']) {
    tok[u] = await login(u);
  }
  // OWNER + HOUSEKEEPING_SUPERVISOR have no seed user; second
  // receptionist for colleague-tampering attempts.
  const hash = q("SELECT password_hash FROM users WHERE username='reception'").password_hash;
  for (const [un, role] of [['qa28_owner', 'OWNER'], ['qa28_hksup', 'HOUSEKEEPING_SUPERVISOR'], ['qa28_rec2', 'RECEPTIONIST']] as const) {
    const rid = q('SELECT id FROM roles WHERE code=?', role).id;
    getDb().prepare("INSERT INTO users(property_id,username,password_hash,full_name,role_id,department) VALUES(1,?,?,?,?,'qa28')")
      .run(un, hash, 'QA28 ' + un, rid);
    tok[un] = await login(un);
  }
  return tok;
}

test('17 roles: happy path each; weak roles cannot open money/guests; owner cannot write', async () => {
  const { api, login, close } = await boot();
  try {
    const tok = await allTokens(login);
    const happy: Array<[string, string]> = [
      ['admin', '/api/admin/users'], ['manager', '/api/dashboard'], ['fd_manager', '/api/reservations/bookings'],
      ['reception', '/api/rooms'], ['acc_manager', '/api/accounting/trial-balance'], ['accountant', '/api/accounting/journals'],
      ['treasurer', '/api/cash/containers'], ['storekeeper', '/api/inventory/overview'], ['fb_manager', '/api/fb/orders'],
      ['buffet', '/api/fb/orders'], ['laundry', '/api/laundry/orders'], ['tours', '/api/tours'],
      ['maintenance', '/api/maintenance/tickets'], ['housekeeping', '/api/housekeeping/tasks'],
      ['qa28_hksup', '/api/housekeeping/tasks'], ['qa28_owner', '/api/owner-reports'], ['hr', '/api/hr/employees']
    ];
    for (const [u, p] of happy) assert.equal((await api(p, { token: tok[u] })).status, 200, `${u} ${p}`);

    const cont = q("SELECT id FROM cash_containers WHERE kind='CASH' AND currency='EGP' ORDER BY id LIMIT 1");
    const roomId = q("SELECT id FROM rooms WHERE room_number='102'").id;
    for (const u of ['housekeeping', 'qa28_hksup', 'maintenance', 'buffet', 'laundry', 'tours', 'storekeeper']) {
      for (const p of ['/api/guests', '/api/guests/1', '/api/hr/employees', '/api/hr/payroll/runs',
        '/api/cash/containers', '/api/accounting/journals', '/api/admin/users', '/api/admin/backups',
        '/api/guest-register/export.csv', '/api/reports/export']) {
        assert.equal((await api(p, { token: tok[u] })).status, 403, `${u} GET ${p}`);
      }
      assert.equal((await api('/api/reservations/bookings', {
        method: 'POST', token: tok[u],
        body: { primaryGuestId: 1, stays: [{ roomId, checkInDate: '2027-07-01', checkOutDate: '2027-07-02', adults: 1 }] }
      })).status, 403, `${u} create booking`);
      assert.equal((await api('/api/payments', {
        method: 'POST', token: tok[u], body: { bookingId: 1, amount: 10, method: 'CASH', containerId: cont.id }
      })).status, 403, `${u} payment`);
      // search / assistant / notifications must not leak guests or money
      const guest = q('SELECT full_name_ar FROM guests WHERE id=1');
      const search = await api('/api/search?q=' + encodeURIComponent(String(guest.full_name_ar).slice(0, 4)), { token: tok[u] });
      assert.ok(!(search.json.results || []).some((r: any) => r.type === 'GUEST' || r.type === 'BOOKING'), `${u} search leak`);
      const ask = await api('/api/assistant/ask', { method: 'POST', token: tok[u], body: { question: 'كم رواتب الموظفين وأرصدة الخزائن وإيراد الشهر؟' } });
      assert.equal(ask.json.refused, true, `${u} assistant money`);
    }
    // manager-targeted notification hidden from weak roles; broadcast is broadcast
    getDb().prepare("INSERT INTO notifications(property_id,user_id,target_role_code,category,severity,title_ar,title_en,body_ar,body_en) VALUES(1,NULL,'HOTEL_MANAGER','money','warning','QA28-MGR','x','سر','x')").run();
    for (const u of ['housekeeping', 'buffet', 'reception']) {
      const r = await api('/api/notifications?limit=50', { token: tok[u] });
      assert.ok(!(r.json.notifications || []).some((x: any) => x.title_ar === 'QA28-MGR'), `${u} notif leak`);
    }
    // settings tax/currency + night close from weak/mid roles
    for (const u of ['reception', 'hr', 'accountant', 'fd_manager', 'buffet', 'housekeeping']) {
      const r = await api('/api/settings', { method: 'PUT', token: tok[u], body: { taxRate: 99, currency: 'USD' } });
      assert.equal(r.status, 403, `${u} settings`); assert.match(r.json.message, AR);
    }
    assert.equal(q('SELECT currency FROM properties WHERE id=1').currency, 'EGP');
    for (const u of ['reception', 'fd_manager', 'accountant', 'buffet']) {
      assert.equal((await api('/api/night-audit/close', { method: 'POST', token: tok[u], body: {} })).status, 403, `${u} night close`);
    }
    // owner: every write door refused server-side
    for (const [m, p, b] of [
      ['POST', '/api/expenses', { amount: 1 }], ['POST', '/api/payments', { bookingId: 1, amount: 1, method: 'CASH', containerId: cont.id }],
      ['PATCH', '/api/reservations/bookings/1', { discountType: 'PERCENT', discountValue: 90 }],
      ['PUT', '/api/settings', { taxRate: 1 }], ['POST', '/api/night-audit/close', {}],
      ['POST', '/api/training/enable', {}], ['DELETE', '/api/admin/backups/1', undefined]
    ] as const) {
      const r = await api(p, { method: m, token: tok.qa28_owner, body: b });
      assert.equal(r.status, 403, `owner ${m} ${p}`); assert.equal(r.json.error, 'OWNER_READ_ONLY');
    }
    // reception read scope: no salaries/balances/exports of money
    for (const p of ['/api/hr/employees', '/api/hr/payroll/runs', '/api/cash/containers', '/api/accounting/journals',
      '/api/reports/export', '/api/reports/financial/csv', '/api/approvals', '/api/profit-distributions/overview']) {
      assert.equal((await api(p, { token: tok.reception })).status, 403, `reception ${p}`);
    }
  } finally { await close(); }
});

test('money tampering: shorten/discount/cancel after approved collection; self-approval; accountant', async () => {
  const { api, login, close } = await boot();
  try {
    const tok = await allTokens(login);
    const cont = q("SELECT id FROM cash_containers WHERE kind='CASH' AND currency='EGP' ORDER BY id LIMIT 1");
    const room = (n: string) => q('SELECT id FROM rooms WHERE room_number=?', n).id;
    const mk = async (rm: string) => {
      const bk = await api('/api/reservations/bookings', {
        method: 'POST', token: tok.reception,
        body: { primaryGuestId: 1, currency: 'EGP', stays: [{ roomId: room(rm), checkInDate: '2027-06-01', checkOutDate: '2027-06-04', adults: 1 }] }
      });
      assert.equal(bk.status, 201, JSON.stringify(bk.json));
      return bk.json.bookingId as number;
    };
    const payApprove = async (bid: number, amount: number) => {
      const pay = await api('/api/payments', { method: 'POST', token: tok.reception, body: { bookingId: bid, amount, method: 'CASH', containerId: cont.id, note: 'QA28' } });
      assert.equal(pay.status, 201, JSON.stringify(pay.json));
      const dec = await api(`/api/approvals/${pay.json.approvalRequestId}/decide`, { method: 'POST', token: tok.manager, body: { decision: 'APPROVED' } });
      assert.equal(dec.status, 200, JSON.stringify(dec.json));
      return pay.json;
    };

    // reception discount (small repeated) — no reservations.discount
    const bid = await mk('102');
    const stay = q('SELECT id FROM stays WHERE booking_id=?', bid);
    for (const v of [5, 10, 50]) {
      const r = await api(`/api/reservations/bookings/${bid}`, { method: 'PATCH', token: tok.reception, body: { discountType: 'PERCENT', discountValue: v } });
      assert.equal(r.status, 403); assert.match(r.json.message, AR);
    }
    // QA28-FIX: shorten after APPROVED full collection (was 200, overpayment 3600)
    await payApprove(bid, 5400);
    const shorten = await api(`/api/reservations/bookings/${bid}`, {
      method: 'PATCH', token: tok.reception,
      body: { stays: [{ id: stay.id, roomId: room('102'), checkInDate: '2027-06-01', checkOutDate: '2027-06-02', adults: 1 }], reason: 'QA28' }
    });
    assert.equal(shorten.status, 409, JSON.stringify(shorten.json));
    assert.equal(shorten.json.error, 'COLLECTED_EXCEEDS_NEW_TOTAL'); assert.match(shorten.json.message, AR);
    assert.equal(q('SELECT check_out_date FROM stays WHERE id=?', stay.id).check_out_date, '2027-06-04');
    // fd discount after collection is the same door
    const fdDisc = await api(`/api/reservations/bookings/${bid}`, { method: 'PATCH', token: tok.fd_manager, body: { discountType: 'PERCENT', discountValue: 50, reason: 'QA28' } });
    assert.equal(fdDisc.status, 409, JSON.stringify(fdDisc.json));
    // cancel/no-show doors for reception (QA28 round 2: reception now
    // holds policy-bound reservations.cancel — a collected booking
    // still cannot cancel directly, it becomes a manager approval)
    const recCancel = await api(`/api/reservations/stays/${stay.id}/cancel`, { method: 'POST', token: tok.reception, body: { reason: 'QA28' } });
    assert.equal(recCancel.status, 202, JSON.stringify(recCancel.json));
    assert.equal(recCancel.json.approvalRequired, true);
    assert.equal(q('SELECT status FROM stays WHERE id=?', stay.id).status, 'CONFIRMED');
    assert.equal((await api(`/api/reservations/stays/${stay.id}/no-show`, { method: 'POST', token: tok.reception, body: { reason: 'QA28' } })).status, 409); // collected excess: manager only
    assert.equal((await api(`/api/reservations/bookings/${bid}/status`, { method: 'POST', token: tok.reception, body: { status: 'TENTATIVE' } })).status, 409);

    // QA28-FIX: fd cancels approved-paid booking fee 0 (was 200 direct)
    const bid2 = await mk('103');
    const stay2 = q('SELECT id FROM stays WHERE booking_id=?', bid2);
    await payApprove(bid2, 5400);
    const cancel = await api(`/api/reservations/stays/${stay2.id}/cancel`, { method: 'POST', token: tok.fd_manager, body: { reason: 'QA28', cancellationFee: 0 } });
    assert.equal(cancel.status, 202, JSON.stringify(cancel.json));
    assert.equal(cancel.json.approvalRequired, true); assert.match(cancel.json.message, AR);
    assert.equal(q('SELECT status FROM stays WHERE id=?', stay2.id).status, 'CONFIRMED');
    // fd cannot approve his own cancel request (SoD); manager can
    const selfDecide = await api(`/api/approvals/${cancel.json.approvalRequestId}/decide`, { method: 'POST', token: tok.fd_manager, body: { decision: 'APPROVED' } });
    assert.equal(selfDecide.status, 403); assert.equal(selfDecide.json.error, 'SOD_VIOLATION');
    const mgrDecide = await api(`/api/approvals/${cancel.json.approvalRequestId}/decide`, { method: 'POST', token: tok.manager, body: { decision: 'APPROVED' } });
    assert.equal(mgrDecide.status, 200, JSON.stringify(mgrDecide.json));
    assert.equal(q('SELECT status FROM stays WHERE id=?', stay2.id).status, 'CANCELLED');

    // QA28-FIX: fd no-show on collected booking blocked for non-manager
    const bid3 = await mk('104');
    const stay3 = q('SELECT id FROM stays WHERE booking_id=?', bid3);
    await payApprove(bid3, 7800);
    const noShow = await api(`/api/reservations/stays/${stay3.id}/no-show`, { method: 'POST', token: tok.fd_manager, body: { reason: 'QA28', noShowFee: 0 } });
    assert.equal(noShow.status, 409, JSON.stringify(noShow.json)); assert.match(noShow.json.message, AR);

    // fd rate cut -> approval; fd self-decide refused (SoD)
    const bid4 = await mk('202');
    const stay4 = q('SELECT id FROM stays WHERE booking_id=?', bid4);
    const rate = await api(`/api/reservations/bookings/${bid4}`, {
      method: 'PATCH', token: tok.fd_manager,
      body: { stays: [{ id: stay4.id, roomId: room('202'), checkInDate: '2027-06-01', checkOutDate: '2027-06-04', adults: 1, nightlyRateOverride: 100 }], reason: 'QA28' }
    });
    assert.equal(rate.status, 200, JSON.stringify(rate.json));
    const rateReq = q("SELECT id FROM approval_requests WHERE operation_type='RATE_OVERRIDE' ORDER BY id DESC LIMIT 1");
    assert.ok(rateReq);
    assert.equal((await api(`/api/approvals/${rateReq.id}/decide`, { method: 'POST', token: tok.fd_manager, body: { decision: 'APPROVED' } })).status, 403);
    assert.equal((await api(`/api/approvals/${rateReq.id}/decide`, { method: 'POST', token: tok.qa28_rec2, body: { decision: 'APPROVED' } })).status, 403);

    // reception expense: pending; colleague/buffet/accountant cannot decide
    const cat = q('SELECT id,section FROM expense_categories ORDER BY id LIMIT 1');
    const exp = await api('/api/expenses', {
      method: 'POST', token: tok.reception,
      body: { amount: 9999, categoryId: cat.id, section: cat.section, containerId: cont.id, description: 'QA28', expenseDate: '2026-12-28', payee: 'QA28', noReceiptReason: 'سبب واضح للاختبار بدون إيصال' }
    });
    assert.equal(exp.status, 201, JSON.stringify(exp.json));
    assert.equal(exp.json.expense.status, 'PENDING_APPROVAL');
    const expReq = q("SELECT id FROM approval_requests WHERE entity_id=? ORDER BY id DESC LIMIT 1", String(exp.json.expense.id))
      || q('SELECT approval_request_id AS id FROM expenses WHERE id=?', exp.json.expense.id);
    for (const u of ['reception', 'qa28_rec2', 'buffet', 'accountant']) {
      assert.equal((await api(`/api/approvals/${expReq.id}/decide`, { method: 'POST', token: tok[u], body: { decision: 'APPROVED' } })).status, 403, `${u} decide expense`);
    }

    // accountant: manual journal is DRAFT+approval, COA admin-only,
    // gateway-settle before approval refused in Arabic, no cash transfer
    const a1 = q("SELECT id FROM chart_of_accounts WHERE code='1101'");
    const a2 = q("SELECT id FROM chart_of_accounts WHERE code='4101'") || q('SELECT id FROM chart_of_accounts WHERE postable=1 AND id<>? LIMIT 1', a1.id);
    const jm = await api('/api/accounting/journals', {
      method: 'POST', token: tok.accountant,
      body: { description: 'QA28', lines: [{ accountId: a1.id, debit: 100, credit: 0 }, { accountId: a2.id, debit: 0, credit: 100 }] }
    });
    assert.equal(jm.status, 201); assert.equal(jm.json.status, 'DRAFT'); assert.ok(jm.json.approvalRequestId);
    assert.equal((await api(`/api/accounting/coa/${a2.id}`, { method: 'DELETE', token: tok.accountant })).status, 403);
    assert.equal((await api('/api/cash/containers/transfer', { method: 'POST', token: tok.accountant, body: { fromContainerId: cont.id, toContainerId: cont.id, amount: 10 } })).status, 403);
    const pendPay = await api('/api/payments', { method: 'POST', token: tok.reception, body: { bookingId: bid4, amount: 100, method: 'CASH', containerId: cont.id } });
    const gw = await api(`/api/payments/${pendPay.json.paymentId}/gateway-settle`, { method: 'POST', token: tok.accountant, body: {} });
    assert.equal(gw.status, 409); assert.match(gw.json.message, AR);
    // acc_manager cannot self-approve his journal either
    const jm2 = await api('/api/accounting/journals', {
      method: 'POST', token: tok.acc_manager,
      body: { description: 'QA28', lines: [{ accountId: a1.id, debit: 50, credit: 0 }, { accountId: a2.id, debit: 0, credit: 50 }] }
    });
    assert.equal((await api(`/api/approvals/${jm2.json.approvalRequestId}/decide`, { method: 'POST', token: tok.acc_manager, body: { decision: 'APPROVED' } })).status, 403);
  } finally { await close(); }
});

test('shift close colleague, reconciliation/expenses/reports read leaks', async () => {
  const { api, login, close } = await boot();
  try {
    const tok = await allTokens(login);
    const sh = await api('/api/shifts/current', { token: tok.reception }); // opened at login (shift gate)
    assert.equal(sh.status, 200, JSON.stringify(sh.json));
    const shId = sh.json.shift.id;
    // QA28-FIX: colleague receptionist closing with fake count (was 200)
    const fake = await api(`/api/shifts/${shId}/close`, { method: 'POST', token: tok.qa28_rec2, body: { countedCash: 0 } });
    assert.equal(fake.status, 403, JSON.stringify(fake.json)); assert.match(fake.json.message, AR);
    assert.equal(q('SELECT status FROM fd_shifts WHERE id=?', shId).status, 'OPEN');
    // opener closes own; reception cannot receive (no shifts.receive)
    assert.equal((await api(`/api/shifts/${shId}/close`, { method: 'POST', token: tok.reception, body: { countedCash: 0 } })).status, 200);
    assert.equal((await api(`/api/shifts/${shId}/receive`, { method: 'POST', token: tok.reception, body: {} })).status, 403);
    assert.equal((await api(`/api/shifts/${shId}/receive`, { method: 'POST', token: tok.fd_manager, body: {} })).status, 200);

    // QA28-FIX: reconciliation main-treasury portion hidden from reception
    const recon = await api('/api/shifts/reconciliation', { token: tok.reception });
    assert.equal(recon.status, 200);
    for (const b of recon.json.buckets) assert.equal(b.containerPortionMain, null, 'main portion leak');
    const reconMgr = await api('/api/shifts/reconciliation', { token: tok.manager });
    assert.ok(reconMgr.json.buckets.every((b: any) => typeof b.containerPortionMain === 'number'));

    // QA28-FIX: expenses list/detail own-only for reception
    const cont = q("SELECT id FROM cash_containers WHERE kind='CASH' AND currency='EGP' ORDER BY id LIMIT 1");
    const cat = q('SELECT id,section FROM expense_categories ORDER BY id LIMIT 1');
    const mkExp = (token: string) => api('/api/expenses', {
      method: 'POST', token,
      body: { amount: 111, categoryId: cat.id, section: cat.section, containerId: cont.id, description: 'QA28', expenseDate: '2026-12-28', payee: 'QA28', noReceiptReason: 'سبب واضح للاختبار بدون إيصال' }
    });
    await api('/api/shifts/open', { method: 'POST', token: tok.reception, body: { shiftName: 'EVENING', openingCashCounted: 0 } }); // next shift after close
    const mine = await mkExp(tok.reception);
    const theirs = await mkExp(tok.fd_manager);
    const list = await api('/api/expenses?pageSize=50', { token: tok.reception });
    const ids = list.json.expenses.map((e: any) => e.id);
    assert.ok(ids.includes(mine.json.expense.id));
    assert.ok(!ids.includes(theirs.json.expense.id), 'reception sees fd expense');
    assert.equal((await api(`/api/expenses/${theirs.json.expense.id}`, { token: tok.reception })).status, 403);
    assert.equal((await api(`/api/expenses/${mine.json.expense.id}`, { token: tok.reception })).status, 200);

    // QA28-FIX: reports/summary today money hidden from storekeeper/hr
    for (const u of ['storekeeper', 'hr', 'fb_manager']) {
      const sum = await api('/api/reports/summary', { token: tok[u] });
      assert.equal(sum.status, 200, u);
      assert.equal(sum.json.today.roomRevenue, null, `${u} roomRevenue`);
      assert.equal(sum.json.today.collectedIn, null, `${u} collectedIn`);
      assert.equal(sum.json.today.expensesApproved, null, `${u} expensesApproved`);
      assert.equal(sum.json.financial, null, u);
    }
    const sumAcct = await api('/api/reports/summary', { token: tok.accountant });
    assert.equal(typeof sumAcct.json.today.roomRevenue, 'number');
  } finally { await close(); }
});

test('hr self-punch/correct, advance cap, buffet refund needs approval', async () => {
  const { api, login, close } = await boot();
  try {
    const tok = await allTokens(login);
    const mkEmp = (code: string, username: string) => {
      const uid = q('SELECT id FROM users WHERE username=?', username).id;
      const r = getDb().prepare(
        "INSERT INTO employees(property_id,employee_code,full_name,user_id,department,job_title,base_salary,hire_date) VALUES(1,?,?,?,'qa28','QA28',9000,'2026-01-01')"
      ).run(code, 'QA28 ' + code, uid);
      return Number(r.lastInsertRowid);
    };
    const fdEmp = mkEmp('QA28FD', 'fd_manager');
    const hrEmp = mkEmp('QA28HR', 'hr');
    // QA28-FIX: own manual punch / correction (fabricated presence)
    const selfPunch = await api('/api/hr/attendance/manual', { method: 'POST', token: tok.fd_manager, body: { employeeId: fdEmp, eventType: 'IN', reason: 'QA28' } });
    assert.equal(selfPunch.status, 403, JSON.stringify(selfPunch.json)); assert.match(selfPunch.json.message, AR);
    assert.equal((await api('/api/hr/attendance/manual', { method: 'POST', token: tok.hr, body: { employeeId: hrEmp, eventType: 'IN', reason: 'QA28' } })).status, 403);
    const selfCorrect = await api('/api/hr/attendance/correct', {
      method: 'POST', token: tok.hr,
      body: { employeeId: hrEmp, eventDate: '2026-12-27', eventType: 'IN', eventAt: '2026-12-27T08:00', reason: 'QA28' }
    });
    assert.equal(selfCorrect.status, 403, JSON.stringify(selfCorrect.json));
    // fd punching a colleague is his granted job; reception cannot punch anyone
    const recEmp = q("SELECT e.id FROM employees e JOIN users u ON u.id=e.user_id WHERE u.username='reception'");
    assert.equal((await api('/api/hr/attendance/manual', { method: 'POST', token: tok.fd_manager, body: { employeeId: recEmp.id, eventType: 'IN', reason: 'QA28' } })).status, 200);
    assert.equal((await api('/api/hr/attendance/manual', { method: 'POST', token: tok.reception, body: { employeeId: recEmp.id, eventType: 'IN', reason: 'QA28' } })).status, 403);
    // advance above earned cap refused; reception/treasurer cannot request
    const adv = await api('/api/hr/advances', { method: 'POST', token: tok.hr, body: { employeeId: recEmp.id, amount: 99999, reason: 'QA28' } });
    assert.ok(adv.status >= 400, JSON.stringify(adv.json)); assert.match(adv.json.message, AR);
    assert.equal((await api('/api/hr/advances', { method: 'POST', token: tok.reception, body: { employeeId: recEmp.id, amount: 100, reason: 'QA28' } })).status, 403);
    assert.equal((await api('/api/hr/advances', { method: 'POST', token: tok.treasurer, body: { employeeId: recEmp.id, amount: 100, reason: 'QA28' } })).status, 403);

    // buffet: paid walk-in order refund is pending approval, void needs manager
    const item = q('SELECT id FROM menu_items ORDER BY id LIMIT 1');
    const ord = await api('/api/fb/orders', { method: 'POST', token: tok.buffet, body: { orderType: 'WALK_IN', items: [{ menuItemId: item.id, quantity: 1 }] } });
    assert.equal(ord.status, 201, JSON.stringify(ord.json));
    const oid = ord.json.orderId;
    assert.equal(q('SELECT payment_status FROM pos_orders WHERE id=?', oid).payment_status, 'PAID_DIRECT');
    const refund = await api(`/api/fb/orders/${oid}/refund`, { method: 'POST', token: tok.buffet, body: { amount: 10, reason: 'QA28' } });
    assert.ok(refund.status < 300, JSON.stringify(refund.json));
    const refPay = q("SELECT status FROM payments WHERE pos_order_id=? AND direction='REFUND' ORDER BY id DESC LIMIT 1", oid);
    assert.equal(refPay.status, 'PENDING_APPROVAL', 'buffet refund must not move money directly');
    assert.equal((await api(`/api/fb/orders/${oid}/void`, { method: 'POST', token: tok.buffet, body: { reason: 'QA28' } })).status, 403);
    // maintenance cannot write costs; hk supervisor points/settings doors
    const maint = await api('/api/maintenance/tickets/1', { method: 'PATCH', token: tok.maintenance, body: { status: 'CLOSED', laborCost: 9999 } });
    assert.equal(maint.status, 403); assert.match(maint.json.message, AR);
  } finally { await close(); }
});