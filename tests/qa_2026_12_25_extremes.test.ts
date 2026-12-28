import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { roundMoney } from '../server/utils/crypto.ts';

/**
 * QA 2026-12-25 — «الحدود القصوى المالية والتاريخية» (adversarial).
 * Amounts / FX / dates / percents at the extremes on every money
 * surface: booking payment, POS expense, container + box transfer,
 * deposit/withdraw/profit-withdrawal, advance, credit note (refund),
 * booking discount edit, channel rate/commission, room price.
 * Rule: impossible / money-corrupting input is refused in Arabic
 * (never 500, never silently rounded, never NaN/Infinity/boolean/
 * array coerced into money); GL stays balanced; no money is created
 * or destroyed. Commercial caps Muhammad has not decided are NOT
 * asserted here — only impossibility bounds.
 * Synthetic SQLite data only.
 */
const ARABIC = /[\u0600-\u06FF]/;
let server: http.Server;
let base = '';
const dbPath = path.resolve(`./data/kelany-qa25-extremes-${Date.now()}.db`);
const tokens: Record<string, string> = {};
let egpContainer = 0;
let egpContainer2 = 0;
let usdContainer = 0;
let expenseCategory = 0;
let employeeId = 0;
let channelId = 0;
let roomTypeId = 0;
let counterAccountId = 0;

async function api(p: string, o: any = {}) {
  const h: any = { ...(o.headers || {}) };
  if (o.token) h.Authorization = `Bearer ${o.token}`;
  let body = o.body;
  if (body !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(body); }
  const r = await fetch(base + p, { method: o.method || 'GET', headers: h, body });
  const t = await r.text();
  let j: any = {};
  try { j = t ? JSON.parse(t) : {}; } catch { j = { raw: t }; }
  return { status: r.status, json: j };
}
async function login(u: string) {
  const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
  assert.equal(r.status, 200, `login ${u}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (u === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((r.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return r.json.token as string;
}
const db = () => getDb();
async function one(sql: string, ...a: unknown[]): Promise<any> { return db().prepare(sql).get(...a); }
async function cnt(table: string): Promise<number> {
  return Number((await one(`SELECT COUNT(*) c FROM ${table}`)).c);
}
async function glBalanced() {
  const r = await one(
    `SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c FROM journal_lines`
  );
  assert.ok(Math.abs(Number(r.d) - Number(r.c)) < 0.005, `GL unbalanced: debit=${r.d} credit=${r.c}`);
  const bad = await one(
    `SELECT COUNT(*) c FROM journal_lines WHERE debit IS NULL OR credit IS NULL OR debit < 0 OR credit < 0`
  );
  assert.equal(Number(bad.c), 0, 'journal line with NULL/negative side');
}
function todayPlus(n: number): string {
  const d = new Date(); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
async function freeRoom(ci: string, co: string) {
  const r = await api(`/api/reservations/availability?checkInDate=${ci}&checkOutDate=${co}`, { token: tokens.reception });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.rooms.length > 0, `no free room ${ci}->${co}`);
  return r.json.rooms[0];
}
async function makeBooking(ci: string, co: string, extra: any = {}, token = tokens.reception) {
  const room = await freeRoom(ci, co);
  const r = await api('/api/reservations/bookings', {
    method: 'POST', token,
    body: { primaryGuestId: 1, stays: [{ roomId: room.id, checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] }], ...extra }
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json;
}
/** Assert a money call is refused 4xx Arabic and writes no journal. */
async function refused(label: string, call: () => Promise<{ status: number; json: any }>) {
  const jBefore = await cnt('journal_entries');
  const r = await call();
  assert.ok(r.status >= 400 && r.status < 500, `${label} -> ${r.status} ${JSON.stringify(r.json)}`);
  assert.match(String(r.json.message || ''), ARABIC, `${label} message not Arabic: ${JSON.stringify(r.json)}`);
  assert.equal(await cnt('journal_entries'), jBefore, `${label} wrote a journal entry`);
  return r;
}

function nightsOf(stay: any): number {
  return Math.round((Date.parse(String(stay.check_out_date).slice(0, 10)) - Date.parse(String(stay.check_in_date).slice(0, 10))) / 86400000);
}
const BAD_AMOUNTS: unknown[] = [
  0, -1, -0.01, 0.001, 0.005, 10.005, 10.999, 'abc', 'NaN', 'Infinity', '-Infinity',
  '1e9', '0x10', true, false, null, [100], [100, 200], {}, { amount: 100 }, '', '  ',
  1e15, 1e308, Number.MAX_SAFE_INTEGER
];

test.before(async () => {
  const app = createApp({ dbPath, seed: true });
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  for (const u of ['admin', 'manager', 'reception', 'accountant']) tokens[u] = await login(u);
  const c = await api('/api/cash/containers', { token: tokens.manager });
  const egp = c.json.containers.filter((x: any) => x.currency === 'EGP' && x.is_active !== 0);
  egpContainer = egp[0].id;
  egpContainer2 = egp[1].id;
  const usd = c.json.containers.find((x: any) => x.currency === 'USD');
  assert.ok(usd, 'seed has a USD container');
  usdContainer = usd.id;
  const cats = await api('/api/expenses/categories', { token: tokens.manager });
  expenseCategory = cats.json.categories[0].id;
  const catSection = cats.json.categories[0].section;
  (globalThis as any).__catSection = catSection;
  employeeId = Number((await one("SELECT id FROM employees WHERE is_active = true AND base_salary > 0 ORDER BY id LIMIT 1")).id);
  channelId = Number((await one('SELECT id FROM channels ORDER BY id LIMIT 1')).id);
  roomTypeId = Number((await one('SELECT id FROM room_types ORDER BY id LIMIT 1')).id);
  counterAccountId = Number((await one(
    "SELECT id FROM chart_of_accounts WHERE is_postable = true AND is_active = true AND code LIKE '5%' ORDER BY id LIMIT 1"
  )).id);
  // Fresh stored FX so no live fetch is needed: USD->EGP 50, EGP->USD 0.02.
  const now = new Date().toISOString();
  for (const [f, t, rate] of [['USD', 'EGP', 50], ['EGP', 'USD', 0.02]] as const) {
    await db().prepare(
      'INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual) VALUES (1, ?, ?, ?, ?, ?, false)'
    ).run(f, t, rate, 'QA25', now);
  }
  // Fund the EGP + USD containers with sane owner deposits.
  for (const [cid, amt] of [[egpContainer, 50000], [usdContainer, 5000]] as const) {
    const r = await api(`/api/cash/containers/${cid}/deposit`, { method: 'POST', token: tokens.manager, body: { amount: amt, notes: 'qa25 funding' } });
    assert.ok([200, 201].includes(r.status), `fund ${cid}: ${JSON.stringify(r.json)}`);
  }
});
test.after(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  await closeDatabase();
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) try { fs.unlinkSync(dbPath + s); } catch { /* ignore */ }
});

test('roundMoney: piastre rounding is sign-symmetric and half-up', () => {
  assert.equal(roundMoney(1.005), 1.01);
  assert.equal(roundMoney(-1.005), -1.01);
  assert.equal(roundMoney(2.675), 2.68);
  assert.equal(roundMoney(-2.675), -2.68);
  assert.equal(roundMoney(0.004), 0);
  assert.equal(roundMoney(10.1 + 20.2), 30.3);
});

test('deposit / withdraw / profit-withdrawal: trick amounts refused, nothing posted', async () => {
  for (const amount of BAD_AMOUNTS) {
    await refused(`deposit ${JSON.stringify(amount)}`, () =>
      api(`/api/cash/containers/${egpContainer}/deposit`, { method: 'POST', token: tokens.manager, body: { amount } }));
    await refused(`withdraw ${JSON.stringify(amount)}`, () =>
      api(`/api/cash/containers/${egpContainer}/withdraw`, { method: 'POST', token: tokens.manager, body: { amount, counterAccountId } }));
    await refused(`profit-withdrawal ${JSON.stringify(amount)}`, () =>
      api(`/api/cash/containers/${egpContainer}/profit-withdrawal`, {
        method: 'POST', token: tokens.manager,
        body: { amount, recipient: 'مالك اختبار', reason: 'اختبار حدود قصوى' }
      }));
  }
  await glBalanced();
  // Sane piastre deposit still works and lands exactly.
  const before = Number((await one('SELECT current_balance b FROM cash_containers WHERE id = ?', egpContainer)).b);
  const ok = await api(`/api/cash/containers/${egpContainer}/deposit`, { method: 'POST', token: tokens.manager, body: { amount: '100.50' } });
  assert.ok([200, 201].includes(ok.status), JSON.stringify(ok.json));
  const after = Number((await one('SELECT current_balance b FROM cash_containers WHERE id = ?', egpContainer)).b);
  assert.equal(roundMoney(after - before), 100.5);
});

test('container transfer + box transfer: trick amounts refused, balances untouched', async () => {
  const bal = async (id: number) => Number((await one('SELECT current_balance b FROM cash_containers WHERE id = ?', id)).b);
  const b1 = await bal(egpContainer);
  const b2 = await bal(egpContainer2);
  for (const amount of BAD_AMOUNTS) {
    await refused(`container-transfer ${JSON.stringify(amount)}`, () =>
      api('/api/cash/containers/transfer', {
        method: 'POST', token: tokens.manager,
        body: { fromContainerId: egpContainer, toContainerId: egpContainer2, amount }
      }));
  }
  assert.equal(await bal(egpContainer), b1);
  assert.equal(await bal(egpContainer2), b2);
  // Preview must flag the same amounts as issues, never canExecute.
  for (const amount of ['abc', true, [100], 10.005, 'Infinity']) {
    const r = await api('/api/cash/containers/transfer/preview', {
      method: 'POST', token: tokens.manager,
      body: { fromContainerId: egpContainer, toContainerId: egpContainer2, amount }
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.canExecute, false, `preview ${JSON.stringify(amount)} canExecute`);
    assert.ok(r.json.issues.length > 0);
  }
  // Box-to-box transfer.
  const boxes = await one('SELECT GROUP_CONCAT(id) ids FROM (SELECT id FROM cash_boxes WHERE currency = ? ORDER BY id LIMIT 2)', 'EGP');
  const [boxA, boxB] = String(boxes.ids).split(',').map(Number);
  for (const amount of ['abc', true, [100], 10.005, 0, -5, 'Infinity', {}]) {
    await refused(`box-transfer ${JSON.stringify(amount)}`, () =>
      api('/api/cash/transfer', { method: 'POST', token: tokens.manager, body: { fromBoxId: boxA, toBoxId: boxB, amount } }));
  }
  await glBalanced();
});

test('POS expense + advance: trick amounts refused, no rows written', async () => {
  const section = (globalThis as any).__catSection as string;
  for (const amount of BAD_AMOUNTS) {
    const eBefore = await cnt('expenses');
    const r = await api('/api/expenses', {
      method: 'POST', token: tokens.manager,
      body: {
        section, categoryId: expenseCategory, amount, containerId: egpContainer,
        payee: 'مورد اختبار', date: todayPlus(0), noReceiptReason: 'اختبار حدود قصوى بدون إيصال'
      }
    });
    assert.ok(r.status >= 400 && r.status < 500, `expense ${JSON.stringify(amount)} -> ${r.status} ${JSON.stringify(r.json)}`);
    assert.match(String(r.json.message || ''), ARABIC);
    assert.equal(await cnt('expenses'), eBefore, `expense ${JSON.stringify(amount)} wrote a row`);
  }
  for (const amount of [0, -100, 0.001, 10.005, 'abc', 'Infinity', true, [100], {}, 1e12]) {
    const aBefore = await cnt('employee_advances');
    const r = await api('/api/hr/advances', {
      method: 'POST', token: tokens.manager,
      body: { employeeId, amount, reason: 'اختبار حدود', capOverrideReason: 'اختبار حدود قصوى' }
    });
    assert.ok(r.status >= 400 && r.status < 500, `advance ${JSON.stringify(amount)} -> ${r.status} ${JSON.stringify(r.json)}`);
    assert.match(String(r.json.message || ''), ARABIC);
    assert.equal(await cnt('employee_advances'), aBefore, `advance ${JSON.stringify(amount)} wrote a row`);
  }
  await glBalanced();
});

test('credit note (refund): trick amounts refused; partial credits sum exactly to invoice', async () => {
  const ins = await db().prepare(
    `INSERT INTO invoices (property_id, invoice_number, invoice_type, document_type, issue_date, subtotal,
       discount_amount, tax_amount, service_charge_amount, total_amount, paid_amount, status, currency, fx_rate)
     VALUES (1, 'QA25-INV-1', 'GUEST_FOLIO', 'i', ?, 100, 0, 14, 0, 114, 114, 'ISSUED', 'EGP', 1)`
  ).run(todayPlus(0));
  const invId = Number(ins.lastInsertRowid);
  for (const amount of [0, -10, 0.001, 10.005, 'abc', 'Infinity', true, [50], {}, 114.01, 1e9]) {
    const r = await api(`/api/invoices/${invId}/credit-note`, {
      method: 'POST', token: tokens.manager, body: { amount, reason: 'اختبار حدود قصوى' }
    });
    assert.ok(r.status >= 400 && r.status < 500, `credit-note ${JSON.stringify(amount)} -> ${r.status} ${JSON.stringify(r.json)}`);
    assert.match(String(r.json.message || ''), ARABIC);
  }
  // Three partial credits of 38.00 = 114.00 exactly; a 4th piastre is refused.
  for (let i = 0; i < 3; i++) {
    const r = await api(`/api/invoices/${invId}/credit-note`, {
      method: 'POST', token: tokens.manager, body: { amount: 38, reason: 'استرداد جزئي اختبار' }
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
  }
  const over = await api(`/api/invoices/${invId}/credit-note`, {
    method: 'POST', token: tokens.manager, body: { amount: 0.01, reason: 'قرش زيادة' }
  });
  assert.ok(over.status >= 400 && over.status < 500, `over-credit -> ${over.status}`);
  const sum = await one(
    "SELECT COALESCE(SUM(total_amount),0) s FROM invoices WHERE related_invoice_id = ? AND document_type = 'c'", invId
  );
  assert.equal(roundMoney(Number(sum.s)), 114);
});

test('FX: foreign payment converts at stored rate, frozen forever; trick rates refused', async () => {
  const bk = await makeBooking(todayPlus(30), todayPlus(32));
  const pay = (body: any) => api('/api/payments', {
    method: 'POST', token: tokens.manager,
    body: { bookingId: bk.bookingId, stayId: bk.stays[0].id, guestId: 1, containerId: usdContainer, paymentMethod: 'CASH', ...body }
  });
  // 10 USD at stored 50 = 500 EGP accounting, 10 against the (EGP) due as 500.
  const ok = await pay({ currency: 'USD', originalAmount: 10 });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  const row = await one('SELECT amount, original_amount, exchange_rate FROM payments WHERE id = ?', ok.json.paymentId);
  assert.equal(Number(row.amount), 500);
  assert.equal(Number(row.original_amount), 10);
  assert.equal(Number(row.exchange_rate), 50);
  // Rate moves afterwards: the old payment must not change by a piastre.
  await db().prepare(
    'INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual) VALUES (1, ?, ?, 60, ?, ?, false)'
  ).run('USD', 'EGP', 'QA25-MOVED', new Date(Date.now() + 1000).toISOString());
  const row2 = await one('SELECT amount, exchange_rate FROM payments WHERE id = ?', ok.json.paymentId);
  assert.equal(Number(row2.amount), 500);
  assert.equal(Number(row2.exchange_rate), 50);
  // Restore 50 as latest for the rest of the suite.
  await db().prepare(
    'INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual) VALUES (1, ?, ?, 50, ?, ?, false)'
  ).run('USD', 'EGP', 'QA25', new Date(Date.now() + 2000).toISOString());

  // Trick manual rates / amounts on a foreign payment.
  for (const exchangeRate of [0, -50, 'abc', 'Infinity', true, [50], {}, 1e9, 0.0001]) {
    const before = await cnt('payments');
    const r = await pay({ currency: 'USD', originalAmount: 10, exchangeRate });
    assert.ok(r.status >= 400 && r.status < 500, `fx rate ${JSON.stringify(exchangeRate)} -> ${r.status} ${JSON.stringify(r.json)}`);
    assert.match(String(r.json.message || ''), ARABIC);
    assert.equal(await cnt('payments'), before);
  }
  for (const originalAmount of [0.001, 10.005, true, [10], 'Infinity']) {
    const r = await pay({ currency: 'USD', originalAmount });
    assert.ok(r.status >= 400 && r.status < 500, `fx amount ${JSON.stringify(originalAmount)} -> ${r.status}`);
  }
  // Unknown currency: refused in Arabic, never converted 1:1.
  const unk = await pay({ currency: 'XXX', originalAmount: 10, containerId: egpContainer });
  assert.ok(unk.status >= 400 && unk.status < 500, `unknown currency -> ${unk.status} ${JSON.stringify(unk.json)}`);
  assert.match(String(unk.json.message || ''), ARABIC);
  await glBalanced();
});

test('FX container transfer: manual rate without reference / out of range cannot create money', async () => {
  const bal = async (id: number) => Number((await one('SELECT current_balance b FROM cash_containers WHERE id = ?', id)).b);
  const usdBefore = await bal(usdContainer);
  const egpBefore = await bal(egpContainer);
  // Stored USD->EGP = 50. Manual 1e9 / 0.001 / true / 'abc' all refused.
  for (const fxRate of [1e9, 0.001, 0, -50, true, [50], 'abc', 'Infinity', {}]) {
    await refused(`fx-transfer rate ${JSON.stringify(fxRate)}`, () =>
      api('/api/cash/containers/transfer', {
        method: 'POST', token: tokens.manager,
        body: { fromContainerId: usdContainer, toContainerId: egpContainer, amount: 10, fxRate }
      }));
  }
  assert.equal(await bal(usdContainer), usdBefore);
  assert.equal(await bal(egpContainer), egpBefore);
  // Sane manual rate inside 0.2x–5x works: 10 USD * 51 = 510 EGP exactly.
  const ok = await api('/api/cash/containers/transfer', {
    method: 'POST', token: tokens.manager,
    body: { fromContainerId: usdContainer, toContainerId: egpContainer, amount: 10, fxRate: 51 }
  });
  assert.ok([200, 201].includes(ok.status), JSON.stringify(ok.json));
  assert.equal(roundMoney((await bal(egpContainer)) - egpBefore), 510);
  assert.equal(roundMoney(usdBefore - (await bal(usdContainer))), 10);
  await glBalanced();
});

test('dates: impossible / reversed / over-long refused; leap, year-end, DST night exact', async () => {
  const room = await freeRoom(todayPlus(100), todayPlus(102));
  const bad: Array<[string, string]> = [
    ['2026-02-31', '2026-03-02'], ['2026-13-01', '2026-13-03'], ['2027-02-29', '2027-03-01'],
    ['2026-04-31', '2026-05-02'], [todayPlus(110), todayPlus(110)], [todayPlus(110), todayPlus(109)],
    ['2020-01-01', '2020-01-03'], // far past
    [todayPlus(6 * 366), todayPlus(6 * 366 + 2)], // far future
    [todayPlus(120), todayPlus(120 + 731)], // > 2 years in one stay
    [todayPlus(120), todayPlus(120 + 3650)] // 10 years
  ];
  for (const [ci, co] of bad) {
    const before = await cnt('bookings');
    const r = await api('/api/reservations/bookings', {
      method: 'POST', token: tokens.reception,
      body: { primaryGuestId: 1, stays: [{ roomId: room.id, checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] }] }
    });
    assert.ok(r.status >= 400 && r.status < 500, `${ci}->${co} -> ${r.status} ${JSON.stringify(r.json)}`);
    assert.match(String(r.json.message || ''), ARABIC, `${ci}->${co}`);
    assert.equal(await cnt('bookings'), before);
  }
  // Leap day 2028-02-29 is a real night; 2028-02-28 -> 03-01 = 2 nights.
  const leap = await makeBooking('2028-02-28', '2028-03-01');
  const leapStay = await one('SELECT check_in_date, check_out_date, total_room_amount, nightly_rate FROM stays WHERE id = ?', leap.stays[0].id);
  assert.equal(nightsOf(leapStay), 2);
  assert.equal(roundMoney(Number(leapStay.total_room_amount)), roundMoney(Number(leapStay.nightly_rate) * 2));
  // One night across Egypt DST start (last Friday of April): still 1 night.
  const dst = await makeBooking('2027-04-30', '2027-05-01');
  const dstStay = await one('SELECT check_in_date, check_out_date FROM stays WHERE id = ?', dst.stays[0].id);
  assert.equal(nightsOf(dstStay), 1);
  // Year boundary.
  const yb = await makeBooking('2027-12-31', '2028-01-02');
  assert.equal(nightsOf(await one('SELECT check_in_date, check_out_date FROM stays WHERE id = ?', yb.stays[0].id)), 2);
});

test('repeated extensions: each valid, cumulative stay never exceeds the sane bound', async () => {
  const bk = await makeBooking(todayPlus(200), todayPlus(202));
  const stayId = bk.stays[0].id;
  let co = 202;
  for (let i = 0; i < 3; i++) {
    co += 30;
    const r = await api(`/api/reservations/stays/${stayId}`, {
      method: 'PATCH', token: tokens.manager, body: { checkOutDate: todayPlus(co) }
    });
    assert.equal(r.status, 200, `extension ${i}: ${JSON.stringify(r.json)}`);
  }
  const stay = await one('SELECT check_in_date, check_out_date, total_room_amount, nightly_rate FROM stays WHERE id = ?', stayId);
  assert.equal(nightsOf(stay), 92);
  assert.equal(roundMoney(Number(stay.total_room_amount)), roundMoney(Number(stay.nightly_rate) * 92));
  // Extension to an impossible / reversed / absurd date refused, stay unchanged.
  for (const checkOutDate of ['2027-02-30', todayPlus(150), todayPlus(200 + 731), 'hello']) {
    const r = await api(`/api/reservations/stays/${stayId}`, {
      method: 'PATCH', token: tokens.manager, body: { checkOutDate }
    });
    assert.ok(r.status >= 400 && r.status < 500, `extend to ${checkOutDate} -> ${r.status} ${JSON.stringify(r.json)}`);
    assert.match(String(r.json.message || ''), ARABIC);
  }
  assert.equal(nightsOf(await one('SELECT check_in_date, check_out_date FROM stays WHERE id = ?', stayId)), 92);
});

test('discount edit: >100% / negative / NaN-trick refused like creation; 100% = free, never negative due', async () => {
  const bk = await makeBooking(todayPlus(300), todayPlus(302), {}, tokens.manager);
  const patch = (body: any) => api(`/api/reservations/bookings/${bk.bookingId}`, { method: 'PATCH', token: tokens.manager, body });
  for (const body of [
    { discountType: 'PERCENT', discountValue: 100.01 },
    { discountType: 'PERCENT', discountValue: 150 },
    { discountType: 'PERCENT', discountValue: 1e9 },
    { discountType: 'PERCENT', discountValue: -10 },
    { discountType: 'PERCENT', discountValue: 'abc' },
    { discountType: 'PERCENT', discountValue: true },
    { discountType: 'PERCENT', discountValue: [50] },
    { discountType: 'FIXED', discountValue: -100 },
    { discountType: 'FIXED', discountValue: 10.005 },
    { discountType: 'FIXED', discountValue: 'Infinity' },
    { discountType: 'BOGUS', discountValue: 10 },
    { depositExpected: -1 },
    { depositExpected: 'abc' },
    { depositExpected: true }
  ]) {
    const r = await patch(body);
    assert.ok(r.status >= 400 && r.status < 500, `discount edit ${JSON.stringify(body)} -> ${r.status} ${JSON.stringify(r.json)}`);
    assert.match(String(r.json.message || ''), ARABIC, JSON.stringify(body));
  }
  const stored = await one('SELECT discount_type, discount_value FROM bookings WHERE id = ?', bk.bookingId);
  assert.ok(Number(stored.discount_value || 0) <= 100, `stored discount ${stored.discount_value}`);
  // 100% discount: total exactly 0, due never negative.
  const full = await patch({ discountType: 'PERCENT', discountValue: 100 });
  assert.equal(full.status, 200, JSON.stringify(full.json));
  const fin = await api(`/api/reservations/bookings/${bk.bookingId}/financials`, { token: tokens.manager });
  assert.equal(fin.status, 200, JSON.stringify(fin.json));
  const f = fin.json.financials || fin.json;
  assert.equal(roundMoney(Number(f.totalAmount ?? f.total_amount)), 0);
  assert.ok(Number(f.remainingAmount ?? f.remaining ?? 0) >= 0, 'due went negative');
});

test('tax/service: opt-in only — zero when off, exact when on, rates bounded 0..100', async () => {
  // Default seed: tax off. A booking carries no tax/service.
  const bk1 = await makeBooking(todayPlus(320), todayPlus(321));
  const s1 = await one('SELECT tax_amount, service_charge_amount FROM stays WHERE id = ?', bk1.stays[0].id);
  assert.equal(Number(s1.tax_amount || 0), 0);
  assert.equal(Number(s1.service_charge_amount || 0), 0);
  // Out-of-range rates refused.
  for (const body of [{ tax_rate: 101 }, { tax_rate: -1 }, { service_charge_rate: 1000 }, { tax_rate: 'abc' }, { tax_rate: true }]) {
    const r = await api('/api/settings', { method: 'PUT', token: tokens.admin, body });
    assert.ok(r.status >= 400 && r.status < 500, `settings ${JSON.stringify(body)} -> ${r.status} ${JSON.stringify(r.json)}`);
  }
  // Turn tax 14% + service 12% on: new booking (taxExempt=false) is exact.
  const on = await api('/api/settings', {
    method: 'PUT', token: tokens.admin,
    body: { tax_enabled: true, tax_rate: 14, service_charge_enabled: true, service_charge_rate: 12 }
  });
  assert.equal(on.status, 200, JSON.stringify(on.json));
  const bk2 = await makeBooking(todayPlus(330), todayPlus(331), { taxExempt: false });
  const s2 = await one(
    'SELECT subtotal_room, tax_amount, service_charge_amount, total_room_amount FROM stays WHERE id = ?', bk2.stays[0].id
  );
  const subtotal = Number(s2.subtotal_room ?? s2.total_room_amount);
  assert.ok(Number(s2.tax_amount) > 0, 'tax should apply when enabled + opted in');
  assert.equal(roundMoney(Number(s2.tax_amount)), roundMoney(subtotal * 0.14));
  assert.equal(roundMoney(Number(s2.service_charge_amount)), roundMoney(subtotal * 0.12));
  // Back off: zero again (hidden at zero — never forced).
  const off = await api('/api/settings', {
    method: 'PUT', token: tokens.admin,
    body: { tax_enabled: false, service_charge_enabled: false }
  });
  assert.equal(off.status, 200);
  const bk3 = await makeBooking(todayPlus(340), todayPlus(341), { taxExempt: false });
  const s3 = await one('SELECT tax_amount, service_charge_amount FROM stays WHERE id = ?', bk3.stays[0].id);
  assert.equal(Number(s3.tax_amount || 0), 0);
  assert.equal(Number(s3.service_charge_amount || 0), 0);
});

test('channel commission + nightly rate + half-day percent: bounded, trick types refused', async () => {
  for (const commissionRate of [-1, 100.01, 150, 'abc', 'Infinity', true, [15], {}]) {
    const r = await api(`/api/channels/${channelId}`, { method: 'PATCH', token: tokens.admin, body: { commissionRate } });
    assert.ok(r.status >= 400 && r.status < 500, `commission ${JSON.stringify(commissionRate)} -> ${r.status} ${JSON.stringify(r.json)}`);
  }
  const okC = await api(`/api/channels/${channelId}`, { method: 'PATCH', token: tokens.admin, body: { commissionRate: 15 } });
  assert.equal(okC.status, 200, JSON.stringify(okC.json));
  for (const nightlyRate of [-1, 10.005, 'abc', 'Infinity', true, [500], {}, 1e12]) {
    const r = await api('/api/channels/rates', {
      method: 'POST', token: tokens.admin,
      body: { channelId, roomTypeId, nightlyRate, currency: 'EGP' }
    });
    assert.ok(r.status >= 400 && r.status < 500, `channel rate ${JSON.stringify(nightlyRate)} -> ${r.status} ${JSON.stringify(r.json)}`);
  }
  for (const body of [
    { channelId, roomTypeId, nightlyRate: 500, currency: 'XXX' },
    { channelId, roomTypeId, nightlyRate: 500, currency: 'EGP', validFrom: '2027-02-30' },
    { channelId, roomTypeId, nightlyRate: 500, currency: 'EGP', validFrom: '2027-05-10', validTo: '2027-05-01' }
  ]) {
    const r = await api('/api/channels/rates', { method: 'POST', token: tokens.admin, body });
    assert.ok(r.status >= 400 && r.status < 500, `channel rate meta ${JSON.stringify(body)} -> ${r.status} ${JSON.stringify(r.json)}`);
  }
  // Half-day percent setting bounded 0..100; 50% of rate is exact.
  for (const v of [-10, 101, 1000, 'abc', true]) {
    const r = await api('/api/settings', { method: 'PUT', token: tokens.admin, body: { settings: { half_day_percent: v } } });
    assert.ok(r.status >= 400 && r.status < 500, `half_day_percent ${JSON.stringify(v)} -> ${r.status} ${JSON.stringify(r.json)}`);
  }
});

test('room price override: trick / sub-piastre / huge refused at booking creation', async () => {
  const room = await freeRoom(todayPlus(360), todayPlus(361));
  for (const nightlyRateOverride of [-100, 0.001, 10.005, 'abc', true, [500], {}, 1e12, 'Infinity']) {
    const before = await cnt('bookings');
    const r = await api('/api/reservations/bookings', {
      method: 'POST', token: tokens.manager,
      body: {
        primaryGuestId: 1,
        stays: [{ roomId: room.id, checkInDate: todayPlus(360), checkOutDate: todayPlus(361), adults: 1, guestIds: [1], nightlyRateOverride }]
      }
    });
    assert.ok(r.status >= 400 && r.status < 500, `rate override ${JSON.stringify(nightlyRateOverride)} -> ${r.status} ${JSON.stringify(r.json)}`);
    assert.match(String(r.json.message || ''), ARABIC);
    assert.equal(await cnt('bookings'), before);
  }
});

test('POS (FB) discount: NaN-trick / negative / over-subtotal refused, order not written', async () => {
  const menuItemId = Number((await one('SELECT id FROM menu_items ORDER BY id LIMIT 1')).id);
  for (const discountAmount of ['abc', 'NaN', 'Infinity', true, [50], {}, -10, 10.005, 1e9]) {
    const before = await cnt('pos_orders');
    const r = await api('/api/fb/orders', {
      method: 'POST', token: tokens.manager,
      body: {
        orderType: 'WALK_IN', customerName: 'زبون اختبار', containerId: egpContainer,
        items: [{ menuItemId, quantity: 1 }], discountAmount, discountReason: 'اختبار حدود قصوى'
      }
    });
    assert.ok(r.status >= 400 && r.status < 500, `fb discount ${JSON.stringify(discountAmount)} -> ${r.status} ${JSON.stringify(r.json)}`);
    assert.equal(await cnt('pos_orders'), before, `fb discount ${JSON.stringify(discountAmount)} wrote an order`);
  }
  await glBalanced();
});

test('base currency from settings: no EGP assumption when base is USD', async () => {
  await db().prepare("UPDATE properties SET currency = 'USD' WHERE id = 1").run();
  try {
    // Expense into an EGP container must now refuse naming USD as base.
    const section = (globalThis as any).__catSection as string;
    const r = await api('/api/expenses', {
      method: 'POST', token: tokens.manager,
      body: {
        section, categoryId: expenseCategory, amount: 100, containerId: egpContainer,
        payee: 'مورد اختبار', date: todayPlus(0), noReceiptReason: 'اختبار عملة أساسية مختلفة'
      }
    });
    assert.ok(r.status >= 400 && r.status < 500, `expense under USD base -> ${r.status} ${JSON.stringify(r.json)}`);
    assert.match(String(r.json.message || ''), /USD/);
    // A USD payment is now base-currency: rate exactly 1, no FX needed.
    const bk = await makeBooking(todayPlus(380), todayPlus(381));
    const pay = await api('/api/payments', {
      method: 'POST', token: tokens.manager,
      body: {
        bookingId: bk.bookingId, stayId: bk.stays[0].id, guestId: 1,
        containerId: usdContainer, paymentMethod: 'CASH', currency: 'USD', originalAmount: 20
      }
    });
    assert.equal(pay.status, 201, JSON.stringify(pay.json));
    const row = await one('SELECT amount, exchange_rate FROM payments WHERE id = ?', pay.json.paymentId);
    assert.equal(Number(row.amount), 20);
    assert.equal(Number(row.exchange_rate), 1);
  } finally {
    await db().prepare("UPDATE properties SET currency = 'EGP' WHERE id = 1").run();
  }
  await glBalanced();
});
