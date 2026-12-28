import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { roundMoney, roundMoneyDecimals } from '../server/utils/crypto.ts';
import { computeDistributionLines } from '../server/services/profitDistributionService.ts';

/**
 * QA 2026-12-28 — «الحدود المالية والتاريخية القصوى» (new angle).
 * Prior rounds (qa25 extremes / qa26 time / qa27 close) covered trick
 * amounts on the main doors. This round attacks what they did not:
 *  - foreign-currency containers: owner deposit / withdraw / profit
 *    withdrawal / opening balance must post to the GL in BASE currency
 *    at a stored rate — never 1:1 (100 USD is not 100 EGP of capital);
 *  - 3-decimal currencies in the supported list (KWD/BHD/OMR/JOD):
 *    a fils-exact amount (10.125) is real money, not sub-piastre noise;
 *  - partner shares with 3–4 decimals (33.333% thirds, 0.001%):
 *    stored exactly (PG column is NUMERIC(19,4)), never silently
 *    rounded to 33.33 / 0.00, distribution lines sum to the piastre;
 *  - booking priced in USD, rate moves, paid in USD: due frozen in
 *    booking currency, accounting at the payment-day rate, pending
 *    never collected but reduces the guest due;
 *  - dates: 365-night stay exact, extend-after-checkout Arabic,
 *    guest ID issue/expiry impossibilities, future night-audit close,
 *    future manual journal, future payroll month, future hire excluded;
 *  - discount FIXED above the total + tax/service on: due floors at 0.
 * Synthetic SQLite data only; GL balanced to the piastre throughout.
 */
const ARABIC = /[\u0600-\u06FF]/;
let server: http.Server;
let base = '';
const dbPath = path.resolve(`./data/kelany-qa28-extremes-${Date.now()}.db`);
const tokens: Record<string, string> = {};
let egpContainer = 0;
let usdContainer = 0;
let kwdContainer = 0;
let counterAccountId = 0;
let anyBoxId = 0;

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
  const r = await one('SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c FROM journal_lines');
  assert.ok(Math.abs(Number(r.d) - Number(r.c)) < 0.005, `GL unbalanced: debit=${r.d} credit=${r.c}`);
}
async function journalDebit(jeId: number): Promise<number> {
  const r = await one('SELECT COALESCE(SUM(debit),0) d FROM journal_lines WHERE journal_entry_id = ?', jeId);
  return roundMoney(Number(r.d));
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
async function financials(bookingId: number) {
  const r = await api(`/api/reservations/bookings/${bookingId}/financials`, { token: tokens.manager });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.financials || r.json;
}
async function refusedArabic(label: string, call: () => Promise<{ status: number; json: any }>) {
  const r = await call();
  assert.ok(r.status >= 400 && r.status < 500, `${label} -> ${r.status} ${JSON.stringify(r.json)}`);
  assert.match(String(r.json.message || ''), ARABIC, `${label} message not Arabic: ${JSON.stringify(r.json)}`);
  return r;
}
async function setRate(from: string, to: string, rate: number, aheadMs = 0) {
  await db().prepare(
    'INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual) VALUES (1, ?, ?, ?, ?, ?, false)'
  ).run(from, to, rate, 'QA28', new Date(Date.now() + aheadMs).toISOString());
}

test.before(async () => {
  const app = createApp({ dbPath, seed: true });
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  for (const u of ['admin', 'manager', 'reception', 'accountant']) tokens[u] = await login(u);
  const c = await api('/api/cash/containers', { token: tokens.manager });
  egpContainer = c.json.containers.find((x: any) => x.currency === 'EGP' && x.is_active !== 0).id;
  usdContainer = c.json.containers.find((x: any) => x.currency === 'USD').id;
  counterAccountId = Number((await one(
    "SELECT id FROM chart_of_accounts WHERE is_postable = true AND is_active = true AND code LIKE '5%' ORDER BY id LIMIT 1"
  )).id);
  anyBoxId = Number((await one('SELECT id FROM cash_boxes ORDER BY id LIMIT 1')).id);
  // Stored FX, fresh: USD->EGP 50, EGP->USD 0.02, KWD->EGP 160.
  await setRate('USD', 'EGP', 50);
  await setRate('EGP', 'USD', 0.02);
  await setRate('KWD', 'EGP', 160);
  await setRate('EGP', 'KWD', 0.00625);
});
test.after(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  await closeDatabase();
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) try { fs.unlinkSync(dbPath + s); } catch { /* ignore */ }
});

test('pure: distribution lines sum to the piastre at every extreme', () => {
  // Thirds with 3-decimal shares on an odd total.
  const thirds = computeDistributionLines(100.01, [
    { id: 1, share_percent: 33.333 }, { id: 2, share_percent: 33.333 }, { id: 3, share_percent: 33.334 }
  ]);
  assert.equal(roundMoney(thirds.reduce((s, l) => s + l.amount, 0)), 100.01);
  assert.deepEqual(thirds.map((l) => l.sharePercent), [33.333, 33.333, 33.334], 'share snapshot must keep 3 decimals');
  // One piastre total: it goes to the LARGEST share, not the smallest id.
  const penny = computeDistributionLines(0.01, [
    { id: 1, share_percent: 10 }, { id: 2, share_percent: 90 }
  ]);
  assert.equal(roundMoney(penny.reduce((s, l) => s + l.amount, 0)), 0.01);
  assert.equal(penny[1].amount, 0.01, 'the single piastre belongs to the 90% partner');
  assert.equal(penny[0].amount, 0);
  // Huge total near the representability bound still splits exactly.
  const huge = computeDistributionLines(90_000_000_000_000, [
    { id: 1, share_percent: 33.333 }, { id: 2, share_percent: 33.333 }, { id: 3, share_percent: 33.334 }
  ]);
  assert.equal(huge.reduce((s, l) => s + Math.round(l.amount * 100), 0), 9_000_000_000_000_000);
  // Zero total: all-zero lines, no invented piastre.
  const zero = computeDistributionLines(0, [{ id: 1, share_percent: 50 }, { id: 2, share_percent: 50 }]);
  assert.deepEqual(zero.map((l) => l.amount), [0, 0]);
});

test('partner shares: 33.333 thirds and 0.001 stored exactly, never silently rounded', async () => {
  const mk = (nameAr: string, sharePercent: unknown) => api('/api/profit-distributions/partners', {
    method: 'POST', token: tokens.admin, body: { nameAr, sharePercent }
  });
  const ids: number[] = [];
  for (const [name, share] of [['شريك اختبار أ', 33.333], ['شريك اختبار ب', 33.333], ['شريك اختبار ج', 33.334]] as const) {
    const r = await mk(name, share);
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal(Number(r.json.partner.share_percent), share, `${name} share was rounded`);
    ids.push(Number(r.json.partner.id));
  }
  const sum = await one(
    `SELECT COALESCE(SUM(share_percent),0) s FROM partners WHERE id IN (${ids.join(',')})`
  );
  assert.ok(Math.abs(Number(sum.s) - 100) < 1e-9, `thirds sum ${sum.s} != 100`);
  // A 0.001% partner is tiny but real — not stored as 0 (DB CHECK 500).
  const tiny = await mk('شريك اختبار ضئيل', 0.001);
  assert.equal(tiny.status, 201, JSON.stringify(tiny.json));
  assert.equal(Number(tiny.json.partner.share_percent), 0.001);
  ids.push(Number(tiny.json.partner.id));
  // Beyond the stored precision (4 decimals) or impossible: Arabic refusal.
  for (const sharePercent of [33.33333, 0.00001, 0, -5, 100.0001, 'abc', true, [50]]) {
    await refusedArabic(`share ${JSON.stringify(sharePercent)}`, () => mk('شريك اختبار مرفوض', sharePercent));
  }
  // Update path keeps precision too.
  const upd = await api(`/api/profit-distributions/partners/${ids[0]}`, {
    method: 'PUT', token: tokens.admin, body: { sharePercent: 33.3335, reason: 'اختبار حدود' }
  });
  assert.equal(upd.status, 200, JSON.stringify(upd.json));
  assert.equal(Number(upd.json.partner.share_percent), 33.3335);
  for (const id of ids) {
    await api(`/api/profit-distributions/partners/${id}`, {
      method: 'PUT', token: tokens.admin, body: { isActive: 0, reason: 'تنظيف اختبار حدود' }
    });
  }
});

test('foreign container money posts to GL in base currency, never 1:1', async () => {
  // Owner deposit 100 USD at stored 50 -> capital/cash 5,000 EGP in GL,
  // container balance +100 USD.
  const balBefore = Number((await one('SELECT current_balance b FROM cash_containers WHERE id = ?', usdContainer)).b);
  const dep = await api(`/api/cash/containers/${usdContainer}/deposit`, {
    method: 'POST', token: tokens.manager, body: { amount: 100, notes: 'qa28 foreign deposit' }
  });
  assert.ok([200, 201].includes(dep.status), JSON.stringify(dep.json));
  assert.equal(await journalDebit(Number(dep.json.journalEntryId)), 5000, 'USD deposit posted 1:1 to GL');
  const balAfter = Number((await one('SELECT current_balance b FROM cash_containers WHERE id = ?', usdContainer)).b);
  assert.equal(roundMoney(balAfter - balBefore), 100);
  const tx = await one(
    'SELECT fx_rate, amount_converted FROM cash_container_transactions WHERE journal_entry_id = ?', dep.json.journalEntryId
  );
  assert.equal(Number(tx.fx_rate), 50, 'deposit must store the FX rate used');
  assert.equal(Number(tx.amount_converted), 5000);

  // Withdraw 10 USD -> 500 EGP expense in GL.
  const wd = await api(`/api/cash/containers/${usdContainer}/withdraw`, {
    method: 'POST', token: tokens.manager, body: { amount: 10, counterAccountId, notes: 'qa28' }
  });
  assert.ok([200, 201].includes(wd.status), JSON.stringify(wd.json));
  assert.equal(await journalDebit(Number(wd.json.journalEntryId)), 500, 'USD withdraw posted 1:1 to GL');

  // Profit withdrawal 10 USD -> 500 EGP drawings in GL.
  const pw = await api(`/api/cash/containers/${usdContainer}/profit-withdrawal`, {
    method: 'POST', token: tokens.manager,
    body: { amount: 10, recipient: 'مالك اختبار حدود', reason: 'اختبار حدود قصوى' }
  });
  assert.ok([200, 201].includes(pw.status), JSON.stringify(pw.json));
  assert.equal(await journalDebit(Number(pw.json.journalEntryId)), 500, 'USD profit withdrawal posted 1:1 to GL');
  await glBalanced();
});

test('3-decimal currency (KWD): fils-exact opening, deposit and payment', async () => {
  // Opening balance 10.125 KWD at stored 160 -> 1,620 EGP in GL,
  // container balance exactly 10.125 (fils are real money).
  const create = await api('/api/cash/containers', {
    method: 'POST', token: tokens.manager,
    body: { nameAr: 'حاوية دينار اختبار', kind: 'CASH', currency: 'KWD', openingBalance: 10.125, boxIds: [anyBoxId] }
  });
  assert.ok([200, 201].includes(create.status), JSON.stringify(create.json));
  kwdContainer = Number((create.json.container || create.json).id);
  const row = await one('SELECT current_balance FROM cash_containers WHERE id = ?', kwdContainer);
  assert.equal(Number(row.current_balance), 10.125, 'KWD opening balance lost its fils');
  const openingJe = await one(
    "SELECT journal_entry_id FROM cash_container_transactions WHERE container_id = ? AND tx_type = 'OPENING'", kwdContainer
  );
  assert.equal(await journalDebit(Number(openingJe.journal_entry_id)), 1620, 'KWD opening posted 1:1 to GL');

  // Deposit a single fils (0.001 KWD = 0.16 EGP): balance moves by fils.
  const dep = await api(`/api/cash/containers/${kwdContainer}/deposit`, {
    method: 'POST', token: tokens.manager, body: { amount: 0.001, notes: 'qa28 fils' }
  });
  assert.ok([200, 201].includes(dep.status), JSON.stringify(dep.json));
  assert.equal(await journalDebit(Number(dep.json.journalEntryId)), 0.16);
  assert.equal(Number((await one('SELECT current_balance b FROM cash_containers WHERE id = ?', kwdContainer)).b), 10.126);
  // A 4th decimal is below the fils: refused, nothing moves.
  await refusedArabic('KWD 0.0001 deposit', () =>
    api(`/api/cash/containers/${kwdContainer}/deposit`, { method: 'POST', token: tokens.manager, body: { amount: 0.0001 } }));
  assert.equal(Number((await one('SELECT current_balance b FROM cash_containers WHERE id = ?', kwdContainer)).b), 10.126);

  // Guest pays 10.125 KWD on an EGP booking: original kept fils-exact,
  // accounting 1,620 EGP, rate + source frozen on the payment.
  const bk = await makeBooking(todayPlus(40), todayPlus(42));
  const pay = await api('/api/payments', {
    method: 'POST', token: tokens.manager,
    body: {
      bookingId: bk.bookingId, stayId: bk.stays[0].id, guestId: 1,
      containerId: kwdContainer, paymentMethod: 'CASH', currency: 'KWD', originalAmount: 10.125
    }
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.json));
  const prow = await one(
    'SELECT amount, original_amount, exchange_rate, exchange_rate_source, amount_booking_currency, status FROM payments WHERE id = ?',
    pay.json.paymentId
  );
  assert.equal(Number(prow.original_amount), 10.125, 'payment original amount lost its fils');
  assert.equal(Number(prow.amount), 1620);
  assert.equal(Number(prow.amount_booking_currency), 1620);
  assert.equal(Number(prow.exchange_rate), 160);
  assert.ok(String(prow.exchange_rate_source || '').length > 0, 'FX source must be stored');
  // Pending: never collected, but the guest due drops by the full amount.
  const fin = await financials(bk.bookingId);
  assert.equal(roundMoney(fin.netCollected), 0, 'pending payment counted as collected');
  assert.equal(roundMoney(fin.pendingApprovalAmount), 1620);
  assert.equal(roundMoney(fin.guestDue), roundMoney(Math.max(fin.totalAmount - 1620, 0)));
  assert.equal(roundMoney(fin.balanceDue), roundMoney(fin.totalAmount), 'official due must ignore pending');
  // Fils-exact container transfer: 0.125 KWD -> exactly 20 EGP.
  const kwdBefore = Number((await one('SELECT current_balance b FROM cash_containers WHERE id = ?', kwdContainer)).b);
  const egpBefore = Number((await one('SELECT current_balance b FROM cash_containers WHERE id = ?', egpContainer)).b);
  const tr = await api('/api/cash/containers/transfer', {
    method: 'POST', token: tokens.manager,
    body: { fromContainerId: kwdContainer, toContainerId: egpContainer, amount: 0.125 }
  });
  assert.ok([200, 201].includes(tr.status), JSON.stringify(tr.json));
  assert.equal(roundMoneyDecimals(Number((await one('SELECT current_balance b FROM cash_containers WHERE id = ?', kwdContainer)).b) - kwdBefore, 3), -0.125);
  assert.equal(roundMoney(Number((await one('SELECT current_balance b FROM cash_containers WHERE id = ?', egpContainer)).b) - egpBefore), 20);
  await glBalanced();
});

test('unsupported / unknown container currency refused in Arabic, no 1:1 opening', async () => {
  for (const currency of ['XXX', 'JPY', 'BTC', 'EG']) {
    const before = await cnt('cash_containers');
    await refusedArabic(`container ${currency}`, () => api('/api/cash/containers', {
      method: 'POST', token: tokens.manager,
      body: { nameAr: 'حاوية اختبار مرفوضة', kind: 'CASH', currency, openingBalance: 100, boxIds: [anyBoxId] }
    }));
    assert.equal(await cnt('cash_containers'), before);
  }
  // Supported currency but no stored rate (EUR): opening money cannot
  // be valued in base — refused until rates exist, never posted 1:1.
  const before = await cnt('cash_containers');
  await refusedArabic('EUR container opening without rate', () => api('/api/cash/containers', {
    method: 'POST', token: tokens.manager,
    body: { nameAr: 'حاوية يورو اختبار', kind: 'CASH', currency: 'EUR', openingBalance: 100, boxIds: [anyBoxId] }
  }));
  assert.equal(await cnt('cash_containers'), before);
});

test('USD booking: due frozen in USD, rate moves, paid in USD at new rate', async () => {
  const bk = await makeBooking(todayPlus(60), todayPlus(62), { currency: 'USD' });
  const fin1 = await financials(bk.bookingId);
  assert.equal(fin1.currency, 'USD');
  const dueUsd = roundMoney(fin1.totalAmount);
  assert.ok(dueUsd > 0);
  // Rate moves 50 -> 60 after booking.
  await setRate('USD', 'EGP', 60, 5000);
  await setRate('EGP', 'USD', 1 / 60, 5000);
  try {
    const fin2 = await financials(bk.bookingId);
    assert.equal(roundMoney(fin2.totalAmount), dueUsd, 'USD due moved with the FX rate');
    const pay = await api('/api/payments', {
      method: 'POST', token: tokens.manager,
      body: {
        bookingId: bk.bookingId, stayId: bk.stays[0].id, guestId: 1,
        containerId: usdContainer, paymentMethod: 'CASH', currency: 'USD', originalAmount: dueUsd
      }
    });
    assert.equal(pay.status, 201, JSON.stringify(pay.json));
    const prow = await one(
      'SELECT amount, original_amount, exchange_rate, amount_booking_currency FROM payments WHERE id = ?', pay.json.paymentId
    );
    assert.equal(Number(prow.original_amount), dueUsd);
    assert.equal(Number(prow.amount_booking_currency), dueUsd, 'booking-currency amount must equal the USD due');
    assert.equal(Number(prow.exchange_rate), 60, 'accounting must use the payment-day rate');
    assert.equal(Number(prow.amount), roundMoney(dueUsd * 60));
    const fin3 = await financials(bk.bookingId);
    assert.equal(roundMoney(fin3.guestDue), 0, 'guest still owes after paying the full USD due');
    assert.equal(roundMoney(fin3.netCollected), 0, 'pending USD payment counted as collected');
  } finally {
    await setRate('USD', 'EGP', 50, 10000);
    await setRate('EGP', 'USD', 0.02, 10000);
  }
  await glBalanced();
});

test('discount above total with tax/service on: due floors at exactly zero', async () => {
  const on = await api('/api/settings', {
    method: 'PUT', token: tokens.admin,
    body: { tax_enabled: true, tax_rate: 14, service_charge_enabled: true, service_charge_rate: 12 }
  });
  assert.equal(on.status, 200, JSON.stringify(on.json));
  try {
    const bk = await makeBooking(todayPlus(80), todayPlus(81),
      { taxExempt: false, discountType: 'FIXED', discountValue: 999999 }, tokens.manager);
    const fin = await financials(bk.bookingId);
    assert.ok(fin.grossTotal > 0 && fin.taxAmount > 0, 'tax should be inside the gross');
    assert.equal(roundMoney(fin.discountAmount), roundMoney(fin.grossTotal), 'fixed discount must cap at the gross');
    assert.equal(roundMoney(fin.totalAmount), 0);
    assert.equal(roundMoney(fin.guestDue), 0);
    assert.equal(roundMoney(fin.balanceDue), 0);
  } finally {
    await api('/api/settings', {
      method: 'PUT', token: tokens.admin,
      body: { tax_enabled: false, service_charge_enabled: false }
    });
  }
});

test('dates: 365-night stay exact; extend after checkout refused in Arabic', async () => {
  const bk = await makeBooking(todayPlus(10), todayPlus(375));
  const stay = await one(
    'SELECT check_in_date, check_out_date, total_room_amount, nightly_rate FROM stays WHERE id = ?', bk.stays[0].id
  );
  const nights = Math.round((Date.parse(stay.check_out_date) - Date.parse(stay.check_in_date)) / 86400000);
  assert.equal(nights, 365);
  assert.equal(roundMoney(Number(stay.total_room_amount)), roundMoney(Number(stay.nightly_rate) * 365));

  // A checked-out stay cannot be extended (state planted synthetically).
  const bk2 = await makeBooking(todayPlus(400), todayPlus(402));
  await db().prepare("UPDATE stays SET status = 'CHECKED_OUT' WHERE id = ?").run(bk2.stays[0].id);
  await refusedArabic('extend after checkout', () =>
    api(`/api/reservations/stays/${bk2.stays[0].id}`, {
      method: 'PATCH', token: tokens.manager, body: { checkOutDate: todayPlus(405) }
    }));
  const after = await one('SELECT check_out_date FROM stays WHERE id = ?', bk2.stays[0].id);
  assert.equal(String(after.check_out_date).slice(0, 10), todayPlus(402));
});

test('guest dates: future DOB / future ID issue / expiry before issue refused', async () => {
  const mk = (extra: any) => api('/api/guests', {
    method: 'POST', token: tokens.manager,
    body: { fullNameAr: 'نزيل اختبار حدود', documentType: 'PASSPORT', ...extra }
  });
  await refusedArabic('DOB tomorrow', () => mk({ dateOfBirth: todayPlus(1) }));
  await refusedArabic('DOB 1900', () => mk({ dateOfBirth: '1900-01-01' }));
  await refusedArabic('ID issued tomorrow', () => mk({ idIssueDate: todayPlus(1), idExpiryDate: todayPlus(365) }));
  await refusedArabic('ID expiry before issue', () => mk({ idIssueDate: '2024-06-01', idExpiryDate: '2024-05-01' }));
  // Expired ID is a policy question, not an impossibility: still records.
  const ok = await mk({ dateOfBirth: '1990-05-05', idIssueDate: '2015-01-01', idExpiryDate: '2022-01-01' });
  assert.ok([200, 201].includes(ok.status), JSON.stringify(ok.json));
});

test('future-dated money doors: night-audit close and manual journal refused', async () => {
  const tomorrow = todayPlus(1);
  const naBefore = await cnt('night_audits').catch(() => 0);
  await refusedArabic('night audit close tomorrow', () =>
    api('/api/night-audit/close', { method: 'POST', token: tokens.manager, body: { date: tomorrow, confirmations: {} } }));
  assert.equal(await cnt('night_audits').catch(() => 0), naBefore);

  const jeBefore = await cnt('journal_entries');
  await refusedArabic('manual journal 2099', () => api('/api/accounting/journals', {
    method: 'POST', token: tokens.accountant,
    body: {
      entryDate: '2099-01-01', description: 'قيد اختبار حدود مستقبلي',
      lines: [
        { accountId: counterAccountId, debit: 100, credit: 0 },
        { accountId: counterAccountId, debit: 0, credit: 100 }
      ]
    }
  }));
  assert.equal(await cnt('journal_entries'), jeBefore, 'future journal was written');
  // Unbalanced / negative / sub-piastre manual lines refused too.
  for (const lines of [
    [{ accountId: counterAccountId, debit: 100, credit: 0 }, { accountId: counterAccountId, debit: 0, credit: 99.99 }],
    [{ accountId: counterAccountId, debit: -100, credit: 0 }, { accountId: counterAccountId, debit: 0, credit: -100 }],
    [{ accountId: counterAccountId, debit: 0.001, credit: 0 }, { accountId: counterAccountId, debit: 0, credit: 0.001 }]
  ]) {
    await refusedArabic('manual journal bad lines', () => api('/api/accounting/journals', {
      method: 'POST', token: tokens.accountant,
      body: { entryDate: todayPlus(0), description: 'قيد اختبار حدود', lines }
    }));
  }
  assert.equal(await cnt('journal_entries'), jeBefore);
  await glBalanced();
});

test('payroll extremes: salary 0 / future hire / future month / absurd salary', async () => {
  const mkEmp = (code: string, extra: any) => api('/api/hr/employees', {
    method: 'POST', token: tokens.manager,
    body: { employeeCode: code, fullName: `موظف اختبار ${code}`, department: 'اختبار', jobTitle: 'اختبار', ...extra }
  });
  const zero = await mkEmp('QA28-ZERO', { baseSalary: 0, hireDate: todayPlus(-60) });
  assert.equal(zero.status, 201, JSON.stringify(zero.json));
  const futureHire = await mkEmp('QA28-FUTURE', { baseSalary: 5000, hireDate: '2099-01-01' });
  assert.equal(futureHire.status, 201, JSON.stringify(futureHire.json));
  for (const baseSalary of [-1, 0.005, true, [5000], 'Infinity', 1e14]) {
    await refusedArabic(`salary ${JSON.stringify(baseSalary)}`, () =>
      mkEmp(`QA28-BAD-${String(baseSalary)}`, { baseSalary, hireDate: todayPlus(-30) }));
  }
  // Future payroll month refused in Arabic.
  await refusedArabic('payroll run 2099-01', () =>
    api('/api/hr/payroll/runs', { method: 'POST', token: tokens.manager, body: { periodMonth: '2099-01' } }));
  // Current-month run: future hire has no line; zero salary nets zero.
  const periodMonth = todayPlus(0).slice(0, 7);
  const run = await api('/api/hr/payroll/runs', {
    method: 'POST', token: tokens.manager, body: { periodMonth }
  });
  assert.equal(run.status, 201, JSON.stringify(run.json));
  const runId = Number((run.json.run || run.json).id);
  const zeroLine = await one(
    'SELECT net_salary FROM payroll_entries WHERE run_id = ? AND employee_id = ?', runId, zero.json.id
  );
  assert.ok(zeroLine, 'zero-salary employee missing from payroll run');
  assert.equal(roundMoney(Number(zeroLine.net_salary)), 0);
  const futureLine = await one(
    'SELECT COUNT(*) c FROM payroll_entries WHERE run_id = ? AND employee_id = ?', runId, futureHire.json.id
  );
  assert.equal(Number(futureLine.c), 0, 'future hire was paid in the current month');
  await glBalanced();
});
