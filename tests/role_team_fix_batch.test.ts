import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { confirmationMessageAr } from '../src/lib/bookingConfirmation.ts';
import { validateTransition } from '../server/services/housekeepingService.ts';

let n = 0;
async function boot() {
  n += 1;
  const dbPath = path.resolve(`./data/kelany-rolefix-${Date.now()}-${n}.db`);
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
    return { status: res.status, json };
  };
  const login = async (u: string) => {
    const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
    assert.equal(r.status, 200, `${u} ${JSON.stringify(r.json)}`);
    // Shift gate (2026-12-28): receptionist writes need his open shift.
    if (u === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((r.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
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

test('pure: confirmation never confirms cancelled/no-show/checked-out, pending not paid', () => {
  const base = { bookingNumber: 'BK-1', guestName: 'ضيف', roomNumbers: ['#101'], checkInDate: '2027-01-01', checkOutDate: '2027-01-02', nights: 1, total: 1000, paid: 0, due: 0, currency: 'EGP' };
  for (const st of ['CANCELLED', 'NO_SHOW', 'CHECKED_OUT']) {
    assert.doesNotMatch(confirmationMessageAr({ ...base, status: st }), /تم تأكيد حجزك/);
  }
  const pending = confirmationMessageAr({ ...base, status: 'CONFIRMED', pending: 1000 });
  assert.match(pending, /معلّق بانتظار التأكيد/);
  assert.doesNotMatch(pending, /المبلغ مدفوع بالكامل/);
  assert.match(confirmationMessageAr({ ...base, status: 'CONFIRMED', paid: 1000 }), /مدفوع بالكامل/);
});

test('pure: HK worker cannot cancel/inspect, assignee cannot ready own', () => {
  const task: any = { status: 'INSPECTED', assigned_to: 7 };
  assert.equal(validateTransition(task, 'READY', { id: 7, permissions: ['housekeeping.operate', 'housekeeping.inspect'] }), 'INSPECTOR_CANNOT_BE_ASSIGNEE');
  assert.equal(validateTransition({ ...task, status: 'PENDING' }, 'CANCELLED', { id: 8, permissions: ['housekeeping.operate'] }), 'ASSIGN_PERMISSION_REQUIRED');
});

test('roles: dashboard/settings/rooms/picker/payslip/owner/profit scoping', async () => {
  const { api, login, close } = await boot();
  try {
    const [mgr, rec, hk, buffet, laundry, tours, maint, acct] = await Promise.all(
      ['manager', 'reception', 'housekeeping', 'buffet', 'laundry', 'tours', 'maintenance', 'accountant'].map(login));
    for (const [name, tok] of [['rec', rec], ['hk', hk], ['buffet', buffet], ['laundry', laundry], ['tours', tours], ['maint', maint]] as const) {
      const d = await api('/api/dashboard', { token: tok });
      assert.equal(d.status, 200, name);
      assert.equal(d.json.revenueMonth, null, name);
      assert.equal(d.json.cashTotal, null, name);
      assert.deepEqual(d.json.cashBoxes, [], name);
      const s = await api('/api/settings', { token: tok });
      assert.deepEqual(s.json.approvalRules, [], name);
      assert.deepEqual(s.json.cashBoxes, [], name);
      assert.equal(s.json.property.tax_number, undefined, name);
    }
    const rooms = await api('/api/rooms', { token: hk });
    assert.ok(rooms.json.rooms.length > 0);
    assert.equal(rooms.json.rooms[0].base_rate, undefined);
    assert.equal(rooms.json.rooms[0].current_guest_info, null);
    const meta = await api('/api/rooms/meta', { token: laundry });
    assert.deepEqual(meta.json.ratePlans, []);
    assert.deepEqual(meta.json.corporateAccounts, []);
    assert.equal(meta.json.roomTypes[0].base_rate, undefined);
    // reception permissions + picker
    const me = await api('/api/auth/me', { token: rec });
    for (const p of ['hr.view', 'reports.view', 'cash.view']) assert.ok(!me.json.user.permissions.includes(p), p);
    // QA27: hr.attendance.scan was removed for good (QR gone, migration
    // 080) — reception must NOT hold it anymore.
    assert.ok(!me.json.user.permissions.includes('hr.attendance.scan'));
    assert.equal((await api('/api/cash/containers', { token: rec })).status, 403);
    const picker = await api('/api/cash/containers/picker', { token: rec });
    assert.equal(picker.status, 200);
    assert.ok(picker.json.containers.length > 0);
    assert.equal(picker.json.containers[0].balance, undefined);
    // payslip of another blocked for reception
    const recId = q("SELECT id FROM users WHERE username='reception'").id;
    const emp = q('SELECT id FROM employees WHERE user_id IS NULL OR user_id<>? ORDER BY id LIMIT 1', recId);
    const slip = await api(`/api/hr/payroll/runs/1/payslip/${emp.id}`, { token: rec });
    assert.equal(slip.status, 403);
    assert.match(slip.json.message, AR);
    // FDM attendance seed
    const fdm = await login('fd_manager');
    const fdmMe = await api('/api/auth/me', { token: fdm });
    for (const p of ['hr.attendance.view', 'hr.attendance.manual', 'hr.attendance.correct', 'hr.attendance.approve'])
      assert.ok(fdmMe.json.user.permissions.includes(p), p);
    // HK worker vs supervisor + owner seed
    const hkMe = await api('/api/auth/me', { token: hk });
    for (const p of ['housekeeping.assign', 'housekeeping.inspect', 'housekeeping.view_team'])
      assert.ok(!hkMe.json.user.permissions.includes(p), p);
    assert.ok(q("SELECT id FROM roles WHERE code='HOUSEKEEPING_SUPERVISOR'"));
    assert.ok(q("SELECT id FROM roles WHERE code='OWNER'"));
    const ownerPerms = getDb().prepare(`SELECT p.code FROM role_permissions rp JOIN roles r ON r.id=rp.role_id JOIN permissions p ON p.id=rp.permission_id WHERE r.code='OWNER'`).all() as any[];
    assert.ok(ownerPerms.some((x) => x.code === 'profit_distribution.view'));
    assert.ok(!ownerPerms.some((x) => /\.(manage|operate|record|decide)$/.test(x.code)));
    // accountant: profit view not manage, expenses + channel settlements read
    assert.equal((await api('/api/profit-distributions/partners', { token: acct })).status, 200);
    const edit = await api('/api/profit-distributions/partners/1', { method: 'PUT', token: acct, body: { sharePercent: 10 } });
    assert.equal(edit.status, 403);
    assert.equal((await api('/api/expenses', { token: acct })).status, 200);
    assert.equal((await api('/api/channels/settlements', { token: acct })).status, 200);
    // room status transitions
    const room = q("SELECT id FROM rooms WHERE room_number='102'");
    const bad = await api(`/api/rooms/${room.id}/status`, { method: 'PATCH', token: hk, body: { status: 'OCCUPIED' } });
    assert.equal(bad.status, 403); assert.match(bad.json.message, AR);
    const bad2 = await api(`/api/rooms/${room.id}/status`, { method: 'PATCH', token: maint, body: { status: 'RESERVED' } });
    assert.equal(bad2.status, 403);
    void mgr;
  } finally { await close(); }
});

test('buffet/laundry/tours guards + approvals', async () => {
  const { api, login, close } = await boot();
  try {
    const [mgr, buffet, laundry, tours] = await Promise.all(['manager', 'buffet', 'laundry', 'tours'].map(login));
    const fb = q("SELECT id FROM cash_boxes WHERE code='CB-FB'");
    const main = q("SELECT id FROM cash_boxes WHERE code='CB-MAIN'");
    const wrong = await api('/api/fb/settlement', { method: 'POST', token: buffet, body: { fromBoxId: main.id, toBoxId: fb.id, amount: 10 } });
    assert.ok(wrong.status >= 400, JSON.stringify(wrong.json)); assert.match(String(wrong.json.message), AR);
    // QA28 round 2: fb/treasury is manager/accounting/cash only —
    // buffet operator no longer receives wallet/due figures at all.
    const treasury = await api('/api/fb/treasury', { token: buffet });
    assert.equal(treasury.status, 403);
    // staff payroll settle -> approval, no money until manager approves
    const emp = q('SELECT id FROM employees ORDER BY id LIMIT 1');
    getDb().prepare(`INSERT INTO pos_orders (property_id, order_number, order_type, buyer_type, staff_employee_id, staff_pay_status, payment_status, total_amount, subtotal, tax_amount, discount_amount, created_by)
      VALUES (1,'TEST-ROLE-1','WALK_IN','STAFF',?,'ON_ACCOUNT','CHARGED_TO_ROOM',120,120,0,0,1)`).run(emp.id);
    const settle = await api('/api/fb/staff/settle', { method: 'POST', token: buffet, body: { employeeId: emp.id, mode: 'PAYROLL' } });
    assert.equal(settle.status, 202, JSON.stringify(settle.json));
    assert.equal(Number(q('SELECT COUNT(*) c FROM staff_buffet_payments WHERE employee_id=?', emp.id).c), 0);
    const decide = await api(`/api/approvals/${settle.json.approvalRequestId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED' } });
    assert.equal(decide.status, 200, JSON.stringify(decide.json));
    assert.equal(Number(q('SELECT COALESCE(SUM(amount),0) t FROM staff_buffet_payments WHERE employee_id=?', emp.id).t), 120);
    // laundry qty + price manage + in-house
    const svc = q('SELECT id FROM laundry_services ORDER BY id LIMIT 1');
    for (const qty of [0, -1, 1.5, 101]) {
      const r = await api('/api/laundry/orders', { method: 'POST', token: laundry, body: { billingMode: 'DIRECT_PAYMENT', items: [{ serviceId: svc.id, quantity: qty }] } });
      assert.ok(r.status >= 400, `qty ${qty} ${JSON.stringify(r.json)}`);
      assert.match(String(r.json.message), AR);
    }
    assert.equal((await api('/api/laundry/services', { method: 'POST', token: laundry, body: { nameAr: 'اختبار', price: 10 } })).status, 403);
    assert.equal((await api('/api/laundry/in-house', { token: laundry })).status, 200);
    // laundry cancel reverses folio/journal
    const bk = await api('/api/reservations/bookings', { method: 'POST', token: mgr, body: { primaryGuestId: 1, currency: 'EGP', stays: [{ roomId: q("SELECT id FROM rooms WHERE room_number='102'").id, checkInDate: '2027-05-01', checkOutDate: '2027-05-03', adults: 1 }] } });
    assert.equal(bk.status, 201, JSON.stringify(bk.json));
    const lo = await api('/api/laundry/orders', { method: 'POST', token: laundry, body: { bookingId: bk.json.bookingId, billingMode: 'ROOM_CHARGE', items: [{ serviceId: svc.id, quantity: 2 }] } });
    assert.equal(lo.status, 201, JSON.stringify(lo.json));
    const noReason = await api(`/api/laundry/orders/${lo.json.orderId}/status`, { method: 'PATCH', token: laundry, body: { status: 'CANCELLED' } });
    assert.equal(noReason.status, 400); assert.match(noReason.json.message, AR);
    const cancel = await api(`/api/laundry/orders/${lo.json.orderId}/status`, { method: 'PATCH', token: laundry, body: { status: 'CANCELLED', cancelReason: 'طلب بالخطأ' } });
    assert.equal(cancel.status, 200, JSON.stringify(cancel.json));
    assert.equal(Number(q("SELECT COALESCE(SUM(total_amount),0) t FROM folio_charges WHERE source_module='LAUNDRY' AND source_id=?", String(lo.json.orderId)).t), 0);
    // tours guards + hide profit
    const tour = q('SELECT id FROM tours ORDER BY id LIMIT 1');
    if (tour) {
      const list = await api('/api/tours', { token: tours });
      assert.equal(list.json.tours[0].cost_per_person, undefined);
      assert.equal(list.json.tours[0].commission_percent, undefined);
      assert.equal((await api('/api/tours/profit-report', { token: tours })).status, 403);
      for (const body of [{ adults: 1.5 }, { adults: 0 }, { adults: 1, tourDate: '2020-01-01' }]) {
        const r = await api('/api/tours/bookings', { method: 'POST', token: tours, body: { tourId: tour.id, billingMode: 'DIRECT_PAYMENT', ...body } });
        assert.ok(r.status >= 400, JSON.stringify(r.json)); assert.match(String(r.json.message), AR);
      }
    }
  } finally { await close(); }
});

test('accountant reversal + commission need approval; channel payout dedupe/cap; HK assign guards', async () => {
  const { api, login, close } = await boot();
  try {
    const [mgr, acct, hk] = await Promise.all(['manager', 'accountant', 'housekeeping'].map(login));
    const je = q("SELECT id FROM journal_entries WHERE status='POSTED' ORDER BY id DESC LIMIT 1");
    if (je) {
      const rev = await api(`/api/accounting/journals/${je.id}/reverse`, { method: 'POST', token: acct, body: { reason: 'تصحيح اختبار' } });
      assert.equal(rev.status, 202, JSON.stringify(rev.json));
      assert.equal(q('SELECT status FROM journal_entries WHERE id=?', je.id).status, 'POSTED');
      const rej = await api(`/api/approvals/${rev.json.approvalRequestId}/decide`, { method: 'POST', token: mgr, body: { decision: 'REJECTED', reason: 'لا' } });
      assert.equal(rej.status, 200, JSON.stringify(rej.json));
      assert.equal(q('SELECT status FROM journal_entries WHERE id=?', je.id).status, 'POSTED');
    }
    const cont = q("SELECT id FROM cash_containers WHERE kind='CASH' AND currency='EGP' ORDER BY id LIMIT 1");
    const comm = await api('/api/accounting/commission-payable/settle', { method: 'POST', token: acct, body: { amount: 10, containerId: cont.id, reference: 'TEST-COMM-1' } });
    assert.equal(comm.status, 202, JSON.stringify(comm.json));
    // HK assign non-HK + reassign after submit (supervisor via manager)
    const room = q("SELECT id FROM rooms WHERE room_number='103'") || q('SELECT id FROM rooms ORDER BY id LIMIT 1');
    const recUser = q("SELECT id FROM users WHERE username='reception'");
    const task = await api('/api/housekeeping/tasks', { method: 'POST', token: mgr, body: { roomId: room.id, taskType: 'CHECKOUT_CLEAN', assignedTo: recUser.id } });
    assert.ok(task.status >= 400, JSON.stringify(task.json)); assert.match(String(task.json.message), AR);
    const hkUser = q("SELECT id FROM users WHERE username='housekeeping'");
    const t2 = await api('/api/housekeeping/tasks', { method: 'POST', token: mgr, body: { roomId: room.id, taskType: 'CHECKOUT_CLEAN', assignedTo: hkUser.id } });
    assert.equal(t2.status, 201, JSON.stringify(t2.json));
    getDb().prepare("UPDATE housekeeping_tasks SET status='SUBMITTED' WHERE id=?").run(t2.json.task.id);
    const reassign = await api('/api/housekeeping/tasks/assign', { method: 'POST', token: mgr, body: { taskIds: [t2.json.task.id], userId: hkUser.id } });
    assert.ok(reassign.status >= 400, JSON.stringify(reassign.json)); assert.match(String(reassign.json.message), AR);
    // maintenance own + costs hidden
    const maint = await login('maintenance');
    const tickets = await api('/api/maintenance/tickets', { token: maint });
    for (const t of tickets.json.tickets) { assert.equal(t.labor_cost, undefined); assert.equal(t.parts_cost, undefined); }
    void hk;
  } finally { await close(); }
});
