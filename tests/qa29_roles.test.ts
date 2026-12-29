// QA29 2026-12-29 — roles day-audit (manager / owner / reception /
// accountant / housekeeping supervisor / housekeeping worker).
// Fixes pinned here:
//  1. GET /board/me leaked guest name+phone+balanceDue and the full
//     collections list to every linked employee (HK worker included).
//     Now room+dates only without front-desk money permissions, and
//     collections follow the monitor rule (receptionist own only).
//  2. GET /collections/today was unscoped while /monitor was scoped.
//  3. Dashboard homeBadges.channelSummary.receivable shipped the
//     channel money total to reception (channels/summary is 403).
//  4. Cost leaks: fb/menu cost_price, laundry cost_estimate (strip
//     list missed the field name), fb order create/edit totalCost.
//  5. Buffet order with a nonexistent bookingId was a 500 (plain
//     Error throws in fbOrderService) — now Arabic 404/400.
//  6. Lost & found validation was English ("itemName required").
//  7. Default method links offered the shared base-currency cash
//     container for LAUNDRY — laundry collects into its own container.
// Plus the counted day-workflow audit per role (shift gate included).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

const counts: Record<string, number> = {};
function counted(role: string, cond: unknown, msg: string) {
  counts[role] = (counts[role] || 0) + 1;
  assert.ok(cond, `${role}: ${msg}`);
}

let n = 0;
async function boot() {
  n += 1;
  const dbPath = path.resolve(`./data/kelany-qa29-roles-${Date.now()}-${n}.db`);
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
  const db = getDb();
  const q = (sql: string, ...a: any[]) => db.prepare(sql).get(...a) as any;
  // Seed has OWNER + HOUSEKEEPING_SUPERVISOR roles but no users.
  const hash = q("SELECT password_hash h FROM users WHERE username='manager'").h;
  for (const [u, role, dept] of [['owner1', 'OWNER', 'management'], ['hksup', 'HOUSEKEEPING_SUPERVISOR', 'housekeeping'], ['reception2', 'RECEPTIONIST', 'frontdesk']] as const) {
    const rid = q('SELECT id FROM roles WHERE code=?', role).id;
    db.prepare('INSERT INTO users (property_id, username, password_hash, full_name, role_id, department, preferred_lang) VALUES (1,?,?,?,?,?,?)')
      .run(u, hash, `${u} (تجريبي)`, rid, dept, 'ar');
  }
  const login = async (u: string) => {
    const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
    assert.equal(r.status, 200, `login ${u}`);
    return String(r.json.token);
  };
  const close = async () => {
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  };
  return { api, login, close, db, q };
}
const today = () => new Date().toISOString().slice(0, 10);
const plus = (d: number) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
const ARABIC = /[؀-ۿ]/;

test('qa29 roles: six-role day audit + leak fixes', async () => {
  const { api, login, close, db, q } = await boot();
  try {
    const mgr = await login('manager');
    const owner = await login('owner1');
    const rec = await login('reception');
    const rec2 = await login('reception2');
    const acc = await login('accountant');
    const hksup = await login('hksup');
    const hk = await login('housekeeping');

    // ---- reception before shift: read-only, one open shift only ----
    for (const p of ['/api/dashboard', '/api/rooms', '/api/reservations/bookings', '/api/guests', '/api/frontdesk/board']) {
      counted('reception-noshift', (await api(p, { token: rec })).status === 200, `read ${p}`);
    }
    for (const [name, p, body] of [
      ['booking', '/api/reservations/bookings', { primaryGuestId: 1, stays: [] }],
      ['guest', '/api/guests', { fullNameAr: 'نزيل تجريبي' }],
      ['payment', '/api/payments', { bookingId: 1, amount: 100 }],
      ['fb order', '/api/fb/orders', { orderType: 'ROOM_CHARGE', bookingId: 1, items: [] }],
      ['laundry', '/api/laundry/orders', { items: [] }],
      ['expense', '/api/expenses', { amount: 10, description: 'x' }]
    ] as const) {
      const r = await api(p, { method: 'POST', token: rec, body });
      counted('reception-noshift', r.status === 403 && ARABIC.test(JSON.stringify(r.json)), `write blocked arabic ${name} got ${r.status}`);
    }
    const open1 = await api('/api/shifts/open', { method: 'POST', token: rec, body: { shiftName: 'MORNING', openingCashCounted: 0 } });
    counted('reception-noshift', [200, 201].includes(open1.status), 'open own shift');
    const open2 = await api('/api/shifts/open', { method: 'POST', token: rec2, body: { shiftName: 'MORNING', openingCashCounted: 0 } });
    counted('reception-noshift', open2.status >= 400 && ARABIC.test(JSON.stringify(open2.json)), 'second open shift refused arabic');
    const w2 = await api('/api/guests', { method: 'POST', token: rec2, body: { fullNameAr: 'نزيل تجريبي' } });
    counted('reception-noshift', w2.status === 403, 'colleague read-only while my shift open');

    // ---- reception day ----
    const free = q(`SELECT r.id FROM rooms r WHERE NOT EXISTS (SELECT 1 FROM stays s WHERE s.room_id=r.id AND s.status IN ('CONFIRMED','CHECKED_IN') AND s.check_in_date < ? AND s.check_out_date > ?) ORDER BY r.id LIMIT 1`, plus(2), today());
    const g = await api('/api/guests', { method: 'POST', token: rec, body: { fullNameAr: 'نزيل QA29 تجريبي', phone: '01000000002' } });
    counted('reception', [200, 201].includes(g.status), 'create guest');
    const guestId = g.json.guest?.id ?? g.json.id;
    const bk = await api('/api/reservations/bookings', { method: 'POST', token: rec, body: { primaryGuestId: guestId, source: 'WALK_IN', stays: [{ roomId: free.id, checkInDate: today(), checkOutDate: plus(2), adults: 2 }] } });
    counted('reception', bk.status === 201, `create booking ${bk.status}`);
    const bookingId = bk.json.bookingId;
    const stayId = bk.json.stays[0].id;
    const ci = await api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: rec, body: {} });
    counted('reception', ci.status === 200, 'check-in without payment');

    for (const dept of ['FRONT_DESK', 'FB', 'LAUNDRY', 'TOURS']) {
      const pm = await api(`/api/payment-methods?department=${dept}`, { token: rec });
      const methods = pm.json.methods || [];
      counted('reception', pm.status === 200, `pm ${dept}`);
      counted('reception', methods[0]?.code === 'CASH' && methods[0]?.is_default, `pm ${dept} cash first default`);
      counted('reception', methods[1]?.code === 'FOLIO', `pm ${dept} folio second`);
      counted('reception', !methods.some((m: any) => m.code === 'CHEQUE'), `pm ${dept} no cheque`);
      counted('reception', methods.some((m: any) => m.code === 'BANK_INSTAPAY') && methods.some((m: any) => m.code === 'FAWRY') && methods.some((m: any) => m.code === 'WALLET'), `pm ${dept} bank/instapay one + fawry + wallet`);
      for (const m of methods) {
        for (const cur of m.currencies || []) {
          counted('reception', m.code === 'FOLIO' || (m.containers || []).some((c: any) => c.currency === cur), `pm ${dept} ${m.code} currency ${cur} has container`);
        }
      }
      if (dept === 'LAUNDRY') {
        const cash = methods.find((m: any) => m.code === 'CASH');
        const codes = (cash?.containers || []).map((c: any) => c.code);
        counted('reception', codes.includes('CNT-LAUNDRY-CASH'), 'laundry cash own container offered');
        counted('reception', cash?.containers?.[0]?.code === 'CNT-LAUNDRY-CASH', 'laundry cash default is laundry container');
        counted('reception', !codes.includes('CNT-CB-FB'), 'shared cash container NOT offered for laundry');
      }
    }
    const pmFd = await api('/api/payment-methods?department=FRONT_DESK', { token: rec });
    const cashC = pmFd.json.methods.find((m: any) => m.code === 'CASH').containers.find((c: any) => c.currency === 'EGP');
    const pay = await api('/api/payments', { method: 'POST', token: rec, body: { bookingId, amount: 100, paymentMethod: 'CASH', currency: 'EGP', containerId: cashC.container_id } });
    counted('reception', pay.status === 201, `collect cash ${pay.status} ${JSON.stringify(pay.json).slice(0, 120)}`);
    const bankC = pmFd.json.methods.find((m: any) => m.code === 'BANK_INSTAPAY').containers[0];
    const payB = await api('/api/payments', { method: 'POST', token: rec, body: { bookingId, amount: 50, paymentMethod: 'BANK_TRANSFER', currency: 'EGP', containerId: bankC.container_id } });
    counted('reception', payB.status === 400 && ARABIC.test(JSON.stringify(payB.json)), 'instapay/bank needs reference, arabic');
    const chq = await api('/api/payments', { method: 'POST', token: rec, body: { bookingId, amount: 50, paymentMethod: 'CHEQUE', currency: 'EGP' } });
    counted('reception', chq.status >= 400 && ARABIC.test(JSON.stringify(chq.json)), 'cheque refused arabic');
    const sar = await api('/api/payments', { method: 'POST', token: rec, body: { bookingId, amount: 50, paymentMethod: 'CASH', currency: 'SAR' } });
    counted('reception', sar.status >= 400, 'currency without container refused');

    // cost leaks closed
    const menu = await api('/api/fb/menu', { token: rec });
    counted('reception', (menu.json.items || []).every((i: any) => !('cost_price' in i)), 'fb menu no cost_price');
    const menuMgr = await api('/api/fb/menu', { token: mgr });
    counted('manager', (menuMgr.json.items || []).some((i: any) => 'cost_price' in i), 'manager still sees menu cost');
    const lsvc = await api('/api/laundry/services', { token: rec });
    counted('reception', (lsvc.json.services || []).every((s: any) => !('cost_estimate' in s) && !('cost_price' in s)), 'laundry services no cost fields');
    const itemId = q('SELECT id FROM menu_items ORDER BY id LIMIT 1').id;
    const fo = await api('/api/fb/orders', { method: 'POST', token: rec, body: { orderType: 'ROOM_CHARGE', bookingId, items: [{ menuItemId: itemId, quantity: 1 }] } });
    counted('reception', fo.status === 201 && !('totalCost' in fo.json), `fb order folio, no totalCost (${fo.status})`);
    const foBad = await api('/api/fb/orders', { method: 'POST', token: rec, body: { orderType: 'ROOM_CHARGE', bookingId: 999999, items: [{ menuItemId: itemId, quantity: 1 }] } });
    counted('reception', foBad.status === 404 && ARABIC.test(JSON.stringify(foBad.json)), `fb bad booking arabic 404 not 500 (${foBad.status})`);
    const svcId = q('SELECT id FROM laundry_services ORDER BY id LIMIT 1').id;
    const lo = await api('/api/laundry/orders', { method: 'POST', token: rec, body: { bookingId, stayId, items: [{ serviceId: svcId, quantity: 1 }], billingMode: 'ROOM_CHARGE' } });
    counted('reception', lo.status === 201, 'laundry on folio');

    // dashboard + collections scoping
    const dash = await api('/api/dashboard', { token: rec });
    counted('reception', dash.json.revenueToday === null && dash.json.cashTotal === null, 'dashboard money nulls');
    counted('reception', dash.json.homeBadges?.channelSummary?.receivable?.total === null, 'channel receivable total hidden');
    const dashMgr = await api('/api/dashboard', { token: mgr });
    counted('manager', typeof dashMgr.json.homeBadges?.channelSummary?.receivable?.total === 'number', 'manager sees channel receivable');
    const recId = q("SELECT id FROM users WHERE username='reception'").id;
    const ct = await api('/api/collections/today', { token: rec });
    for (const row of [...(ct.json.rows || []), ...(ct.json.overdueRows || [])]) {
      const b = q('SELECT created_by FROM bookings WHERE id=?', row.bookingId ?? row.booking_id);
      if (b) counted('reception', b.created_by === recId, 'collections/today own bookings only');
    }
    counted('reception', ct.status === 200, 'collections/today reachable');

    for (const p of ['/api/accounting/trial-balance', '/api/admin/users', '/api/hr/employees', '/api/profit-distributions/overview', '/api/owner-reports', '/api/channels/summary', '/api/fb/manager', '/api/tours/profit-report', '/api/monthly-essentials']) {
      counted('reception', (await api(p, { token: rec })).status === 403, `forbidden ${p}`);
    }
    for (const [name, method, p, body] of [
      ['approve', 'POST', '/api/approvals/1/decide', { decision: 'APPROVED' }],
      ['settings', 'PUT', '/api/settings', {}],
      ['journal', 'POST', '/api/accounting/journals', {}],
      ['night close', 'POST', '/api/night-audit/close', {}],
      ['hk assign', 'POST', '/api/housekeeping/tasks/assign', {}]
    ] as const) {
      counted('reception', (await api(p, { method, token: rec, body })).status === 403, `forbidden write ${name}`);
    }

    // ---- manager day ----
    for (const p of ['/api/dashboard', '/api/frontdesk/board', '/api/approvals', '/api/reports/summary', '/api/accounting/trial-balance', '/api/cash/containers', '/api/housekeeping/board', '/api/hr/overview', '/api/night-audit/review', '/api/collections/monitor', '/api/channels/summary', '/api/tours/overview', '/api/monthly-essentials', '/api/admin/users', '/api/settings', '/api/owner-reports', '/api/shifts/reconciliation']) {
      counted('manager', (await api(p, { token: mgr })).status === 200, `read ${p}`);
    }
    const hb = await api('/api/housekeeping/tasks/day-board', { method: 'POST', token: mgr, body: { date: today() } });
    counted('manager', [200, 201].includes(hb.status), 'hk day-board generate');

    // ---- owner day (read-only) ----
    for (const p of ['/api/dashboard', '/api/rooms', '/api/reservations/bookings', '/api/reports/summary', '/api/owner-reports', '/api/accounting/trial-balance', '/api/cash/containers', '/api/profit-distributions/overview', '/api/housekeeping/board', '/api/tours/overview', '/api/fb/orders', '/api/laundry/orders']) {
      counted('owner', (await api(p, { token: owner })).status === 200, `read ${p}`);
    }
    for (const p of ['/api/guests', '/api/guest-register', '/api/ocr/documents', '/api/hr/employees', '/api/hr/payroll/runs']) {
      counted('owner', (await api(p, { token: owner })).status === 403, `no PII/HR ${p}`);
    }
    for (const [name, method, p, body] of [
      ['booking', 'POST', '/api/reservations/bookings', { primaryGuestId: 1, stays: [] }],
      ['payment', 'POST', '/api/payments', { bookingId, amount: 10 }],
      ['expense', 'POST', '/api/expenses', { amount: 10, description: 'x' }],
      ['approve', 'POST', '/api/approvals/1/decide', { decision: 'APPROVED' }],
      ['settings', 'PUT', '/api/settings', {}],
      ['room status', 'PATCH', '/api/rooms/1/status', { status: 'READY' }],
      ['journal', 'POST', '/api/accounting/journals', {}],
      ['shift open', 'POST', '/api/shifts/open', { shiftName: 'MORNING' }],
      ['snapshot', 'POST', '/api/owner-reports/snapshots', {}],
      ['check-in', 'POST', `/api/reservations/stays/${stayId}/check-in`, {}]
    ] as const) {
      counted('owner', (await api(p, { method, token: owner, body })).status === 403, `write refused ${name}`);
    }

    // ---- accountant day ----
    for (const p of ['/api/dashboard', '/api/payments', '/api/invoices', '/api/accounting/trial-balance', '/api/accounting/ledger', '/api/accounting/journals', '/api/accounting/statements', '/api/accounting/ar-aging', '/api/reports/summary', '/api/approvals', '/api/expenses', '/api/shifts', '/api/night-audit/review', '/api/profit-distributions/overview']) {
      counted('accountant', (await api(p, { token: acc })).status === 200, `read ${p}`);
    }
    for (const [name, method, p, body] of [
      ['booking', 'POST', '/api/reservations/bookings', { primaryGuestId: 1, stays: [] }],
      ['check-in', 'POST', `/api/reservations/stays/${stayId}/check-in`, {}],
      ['collect', 'POST', '/api/payments', { bookingId, amount: 10, paymentMethod: 'CASH' }],
      ['approve', 'POST', '/api/approvals/1/decide', { decision: 'APPROVED' }],
      ['settings', 'PUT', '/api/settings', {}],
      ['expense record', 'POST', '/api/expenses', { amount: 10, description: 'x' }],
      ['period close', 'POST', '/api/accounting/periods/1/close', {}],
      ['night close', 'POST', '/api/night-audit/close', {}]
    ] as const) {
      counted('accountant', (await api(p, { method, token: acc, body })).status === 403, `forbidden write ${name}`);
    }
    for (const p of ['/api/guests', '/api/guest-register', '/api/ocr/documents']) {
      counted('accountant', (await api(p, { token: acc })).status === 403, `no PII ${p}`);
    }
    const inv = await api('/api/invoices/generate', { method: 'POST', token: acc, body: { bookingId } });
    counted('accountant', [200, 201].includes(inv.status), `invoice generate ${inv.status}`);

    // ---- housekeeping supervisor + worker ----
    for (const p of ['/api/dashboard', '/api/housekeeping/board', '/api/housekeeping/tasks', '/api/housekeeping/team', '/api/housekeeping/leaderboard', '/api/rooms', '/api/maintenance/tickets']) {
      counted('hk-supervisor', (await api(p, { token: hksup })).status === 200, `read ${p}`);
    }
    const dashHk = await api('/api/dashboard', { token: hk });
    counted('hk-worker', dashHk.json.revenueToday === null && dashHk.json.cashTotal === null && dashHk.json.receivables === null, 'dashboard money nulls');
    const board = await api('/api/board/me', { token: hk });
    counted('hk-worker', board.status === 200, 'my board reachable');
    for (const r of [...(board.json.arrivals || []), ...(board.json.departures || [])]) {
      counted('hk-worker', r.guestName === '' && r.phone === '' && r.balanceDue === 0 && !!r.roomNumber, 'board stay redacted, room kept');
    }
    counted('hk-worker', (board.json.collections?.rows || []).length === 0 && (board.json.collections?.overdueRows || []).length === 0, 'board collections empty');
    const boardRec = await api('/api/board/me', { token: rec });
    counted('reception', boardRec.status === 200, 'reception board reachable');

    const hkUserId = q("SELECT id FROM users WHERE username='housekeeping'").id;
    const ct2 = await api('/api/housekeeping/tasks', { method: 'POST', token: hksup, body: { roomId: free.id, taskType: 'STAYOVER_CLEAN', workDate: today(), assignedTo: hkUserId } });
    counted('hk-supervisor', ct2.status === 201, `create+assign task ${ct2.status}`);
    const taskId = ct2.json.task.id;
    const start = await api(`/api/housekeeping/tasks/${taskId}`, { method: 'PATCH', token: hk, body: { status: 'IN_PROGRESS' } });
    counted('hk-worker', start.status === 200, 'start task (tap 1) ' + start.status + ' ' + JSON.stringify(start.json).slice(0,200));
    const checklist = JSON.parse(q('SELECT checklist_json FROM housekeeping_tasks WHERE id=?', taskId).checklist_json);
    counted('hk-worker', checklist.length > 0, `checklist items ${checklist.length}`);
    const tick = await api(`/api/housekeeping/tasks/${taskId}`, { method: 'PATCH', token: hk, body: { checklistJson: checklist.map((i: any) => ({ ...i, done: true })) } });
    counted('hk-worker', tick.status === 200, 'tick checklist');
    const submit = await api(`/api/housekeeping/tasks/${taskId}`, { method: 'PATCH', token: hk, body: { status: 'SUBMITTED' } });
    counted('hk-worker', submit.status === 200, 'submit task');
    const insp = await api(`/api/housekeeping/tasks/${taskId}/inspect`, { method: 'POST', token: hksup, body: { result: 'PASS', score: 95 } });
    counted('hk-supervisor', insp.status === 200, `inspect pass ${insp.status} ${JSON.stringify(insp.json).slice(0, 120)}`);
    const mt = await api('/api/maintenance/tickets', { method: 'POST', token: hk, body: { roomId: free.id, title: 'حنفية بتسرب QA29', description: 'تجريبي' } });
    counted('hk-worker', [200, 201].includes(mt.status), 'report maintenance');
    const lfBad = await api('/api/housekeeping/lost-found', { method: 'POST', token: hk, body: { roomId: free.id } });
    counted('hk-worker', lfBad.status === 400 && ARABIC.test(JSON.stringify(lfBad.json)), 'lost-found arabic validation');
    const lf = await api('/api/housekeeping/lost-found', { method: 'POST', token: hk, body: { roomId: free.id, itemName: 'شاحن QA29' } });
    counted('hk-worker', lf.status === 201, 'lost-found create');
    const team = await api('/api/housekeeping/team', { token: hk });
    counted('hk-worker', (team.json.team || []).every((t: any) => t.user_id === hkUserId), 'team own row only');
    for (const p of ['/api/payments', '/api/accounting/trial-balance', '/api/guests', '/api/hr/employees', '/api/reports/summary', '/api/reservations/bookings', '/api/fb/orders', '/api/cash/containers', '/api/admin/users', '/api/tours/overview', '/api/expenses', '/api/invoices']) {
      counted('hk-worker', (await api(p, { token: hk })).status === 403, `forbidden ${p}`);
      counted('hk-supervisor', (await api(p, { token: hksup })).status === 403, `forbidden ${p}`);
    }
    for (const [name, method, p, body] of [
      ['payment', 'POST', '/api/payments', { bookingId, amount: 10 }],
      ['assign', 'POST', '/api/housekeeping/tasks/assign', {}],
      ['inspect own', 'POST', `/api/housekeeping/tasks/${taskId}/inspect`, { result: 'PASS' }],
      ['day-board', 'POST', '/api/housekeeping/tasks/day-board', { date: today() }],
      ['shift open', 'POST', '/api/shifts/open', { shiftName: 'MORNING' }]
    ] as const) {
      counted('hk-worker', (await api(p, { method, token: hk, body })).status === 403, `forbidden write ${name}`);
    }
    console.log('QA29 counted cases per role:', JSON.stringify(counts));
  } finally { await close(); }
});
