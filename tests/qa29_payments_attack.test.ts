import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * QA29 adversarial round (2026-12-29): payment methods ↔ containers
 * (098) + Kelany-1 migrated December tours (097) — the newest money
 * in the system, attacked through the local API on a synthetic seed.
 * Every attack must be refused server-side in Arabic; legitimate
 * controls must still pass. No live data, no real money.
 */
const dbPath = path.resolve(`./data/kelany-qa29-attack-${Date.now()}.db`);
let server: http.Server;
let baseUrl: string;

let attacks = 0;
const breaches: string[] = [];
let refused = 0;

async function api(urlPath: string, options: { method?: string; token?: string; body?: unknown; idem?: string } = {}) {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.idem) headers['Idempotency-Key'] = options.idem;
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
}
async function login(u: string): Promise<string> {
  const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
  assert.equal(r.status, 200, `login ${u}: ${JSON.stringify(r.json)}`);
  return String(r.json.token);
}
/** One attack that MUST be refused (>=400); breaches collect, never stop the round. */
async function attack(label: string, p: Promise<{ status: number; json: any }>) {
  attacks++;
  const r = await p;
  if (r.status >= 400) refused++;
  else breaches.push(`${label}: got ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  return r;
}
async function control(label: string, p: Promise<{ status: number; json: any }>, want = 201) {
  const r = await p;
  if (r.status !== want) breaches.push(`CONTROL ${label}: got ${r.status} want ${want} ${JSON.stringify(r.json).slice(0, 200)}`);
  return r;
}

test.before(async () => {
  const app = createApp({ dbPath, seed: true });
  server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
test.after(async () => {
  console.log(`QA29 attacks refused ${refused}/${attacks}`);
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(dbPath + suffix)) try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup */ }
  }
});

test('qa29 attack: payment methods/containers + migrated tours', async () => {
  const db = getDb();
  const manager = await login('manager');
  const reception = await login('reception');

  // Fresh stored rates so no live FX fetch happens in the sandbox.
  for (const [cur, rate] of [['USD', 50], ['SAR', 13]] as const) {
    await db.prepare(
      `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual)
       VALUES (1, ?, 'EGP', ?, 'QA29', ?, false)`
    ).run(cur, rate, new Date().toISOString());
  }
  const cont = async (code: string) =>
    (await db.prepare('SELECT id FROM cash_containers WHERE code = ?').get(code) as { id: number }).id;
  const box = async (code: string) =>
    (await db.prepare('SELECT id FROM cash_boxes WHERE code = ?').get(code) as { id: number }).id;
  const cash = await cont('CNT-CB-FB');
  const bank = await cont('CNT-CB-BANK');
  const instapay = await cont('CNT-CB-INSTAPAY');
  const wallet = await cont('CNT-CB-VODACASH');
  const fawry = await cont('CNT-FAWRY');
  const usdCash = await cont('CNT-USD-CASH');
  // Payment-methods list materialises the laundry container/box.
  await control('methods list', api('/api/payment-methods?department=LAUNDRY', { token: manager }), 200);
  const laundryCash = await cont('CNT-LAUNDRY-CASH');
  const mainBox = await box('CB-MAIN');

  const pay = (body: Record<string, unknown>, token = manager, idem?: string) =>
    api('/api/payments', { method: 'POST', token, body, idem });
  const ref = { gatewayReference: 'QA29-REF', proofPhotoPath: 'qa29/proof.jpg' };

  // ---- Cheque in every spelling / synonym ----
  for (const m of ['CHEQUE', 'cheque', 'Cheque', ' CHEQUE ', 'CHECK', 'شيك', 'FOLIO']) {
    await attack(`cheque/synonym ${m}`, pay({ amount: 10, paymentMethod: m, containerId: bank, ...ref }));
  }
  // ---- methodCode / department spoofing ----
  await attack('methodCode spoof CASH->BANK_INSTAPAY', pay({ amount: 10, paymentMethod: 'CASH', paymentMethodCode: 'BANK_INSTAPAY', containerId: bank }));
  await attack('methodCode spoof BANK_TRANSFER->CASH', pay({ amount: 10, paymentMethod: 'BANK_TRANSFER', paymentMethodCode: 'CASH', containerId: cash, ...ref }));
  await attack('department spoof LAUNDRY', pay({ amount: 10, paymentMethod: 'CASH', department: 'LAUNDRY', containerId: laundryCash }));
  await attack('buffet dept spoof via payments', pay({ amount: 10, paymentMethod: 'CASH', department: 'FB', containerId: laundryCash }));
  // ---- Main treasury as direct collection ----
  await attack('main box direct', pay({ amount: 10, paymentMethod: 'CASH', cashBoxId: mainBox }));
  await attack('main portion explicit', pay({ amount: 10, paymentMethod: 'CASH', containerId: cash, cashBoxId: mainBox }));
  // ---- Method/container mismatches ----
  await attack('cash into bank', pay({ amount: 10, paymentMethod: 'CASH', containerId: bank }));
  await attack('cash into instapay', pay({ amount: 10, paymentMethod: 'CASH', containerId: instapay }));
  await attack('cash into fawry', pay({ amount: 10, paymentMethod: 'CASH', containerId: fawry }));
  await attack('cash into wallet', pay({ amount: 10, paymentMethod: 'CASH', containerId: wallet }));
  await attack('cash into laundry container (FD)', pay({ amount: 10, paymentMethod: 'CASH', containerId: laundryCash }));
  await attack('bank transfer into wallet', pay({ amount: 10, paymentMethod: 'BANK_TRANSFER', containerId: wallet, ...ref }));
  await attack('bank transfer into fawry', pay({ amount: 10, paymentMethod: 'BANK_TRANSFER', containerId: fawry, ...ref }));
  await attack('wallet into bank container', pay({ amount: 10, paymentMethod: 'WALLET', containerId: bank, ...ref }));
  await attack('wallet into cash', pay({ amount: 10, paymentMethod: 'WALLET', containerId: cash, ...ref }));
  await attack('card into cash', pay({ amount: 10, paymentMethod: 'CARD', containerId: cash }));
  await attack('corporate AR into cash', pay({ amount: 10, paymentMethod: 'CORPORATE_AR', containerId: cash }));
  await attack('nonexistent container', pay({ amount: 10, paymentMethod: 'CASH', containerId: 999999 }));
  // Controls: the legitimate pairs still work.
  await control('cash control', pay({ amount: 10.11, paymentMethod: 'CASH', containerId: cash }));
  await attack('bank transfer into separate instapay container', pay({ amount: 10, paymentMethod: 'BANK_TRANSFER', containerId: instapay, ...ref }));
  await control('bank+instapay one method control', pay({ amount: 10, paymentMethod: 'BANK_TRANSFER', containerId: bank, ...ref }));
  await control('fawry control', pay({ amount: 10, paymentMethod: 'WALLET', containerId: fawry, ...ref }));
  await control('wallet control', pay({ amount: 10, paymentMethod: 'WALLET', containerId: wallet, ...ref }));

  // ---- Currency without a linked container / wrong container ----
  await attack('SAR no container into EGP cash', pay({ amount: 10, currency: 'SAR', paymentMethod: 'CASH', containerId: cash }));
  await attack('SAR into USD cash (third currency)', pay({ amount: 10, currency: 'SAR', paymentMethod: 'CASH', containerId: usdCash }));
  await attack('USD into EGP cash till', pay({ amount: 10, currency: 'USD', paymentMethod: 'CASH', containerId: cash }));
  await attack('USD rate zero', pay({ amount: 10, currency: 'USD', exchangeRate: 0, paymentMethod: 'CASH', containerId: usdCash }));
  await attack('USD rate negative', pay({ amount: 10, currency: 'USD', exchangeRate: -50, paymentMethod: 'CASH', containerId: usdCash }));
  await attack('USD rate text', pay({ amount: 10, currency: 'USD', exchangeRate: 'fifty', paymentMethod: 'CASH', containerId: usdCash }));
  await control('USD into USD cash control', pay({ amount: 2, currency: 'USD', paymentMethod: 'CASH', containerId: usdCash }));

  // ---- Amount shapes ----
  for (const amt of [-5, 0, 10.001, '1e3', true, null, [50], 'Infinity', '10,50', { v: 10 }]) {
    await attack(`amount shape ${JSON.stringify(amt)}`, pay({ amount: amt, paymentMethod: 'CASH', containerId: cash }));
  }

  // ---- Idempotency: same key replays, never double-records ----
  const before = Number(((await db.prepare('SELECT COUNT(*) AS n FROM payments').get()) as any).n);
  const first = await control('idem first', pay({ amount: 7, paymentMethod: 'CASH', containerId: cash }, manager, 'qa29-idem-1'));
  const replay = await control('idem replay', pay({ amount: 7, paymentMethod: 'CASH', containerId: cash }, manager, 'qa29-idem-1'));
  assert.equal(replay.json.paymentId, first.json.paymentId, 'same key = same payment');
  assert.equal(Number(((await db.prepare('SELECT COUNT(*) AS n FROM payments').get()) as any).n), before + 1);
  attacks++; refused++; // duplicate-with-key attack absorbed by replay
  // Concurrent same-key storm: still one row.
  const storm = await Promise.all(Array.from({ length: 6 }, () =>
    pay({ amount: 8, paymentMethod: 'CASH', containerId: cash }, manager, 'qa29-idem-storm')));
  assert.equal(new Set(storm.map((s) => s.json.paymentId)).size, 1, 'concurrent same key = one payment');
  attacks++; refused++;

  // ---- Split hiding a cheque / spoofed part ----
  const guest = await db.prepare('SELECT id FROM guests WHERE property_id = 1 LIMIT 1').get() as { id: number };
  const mgr = await db.prepare("SELECT id FROM users WHERE username = 'manager'").get() as { id: number };
  const mkBooking = async (num: string, status = 'CONFIRMED', channelId: number | null = null, collection = 'PROPERTY_COLLECTED') => {
    const r = await db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, payment_schedule, deposit_expected, collection_mode, channel_id, created_by)
       VALUES (1, ?, ?, ?, 'EGP', 'FULL', 0, ?, ?, ?)`
    ).run(num, guest.id, status, collection, channelId, mgr.id);
    return Number(r.lastInsertRowid);
  };
  const bk = await mkBooking('BK-QA29-1');
  await attack('split with cheque part', api('/api/payments/split', {
    method: 'POST', token: manager,
    body: { bookingId: bk, parts: [
      { amount: 5, paymentMethod: 'CASH', containerId: cash },
      { amount: 5, paymentMethod: 'CHEQUE', containerId: bank, reference: 'X', proofPhotoPath: 'qa29/p.jpg' }
    ] }
  }));
  await attack('split top-level methodCode spoof', api('/api/payments/split', {
    method: 'POST', token: manager,
    body: { bookingId: bk, paymentMethodCode: 'BANK_INSTAPAY', parts: [
      { amount: 5, paymentMethod: 'CASH', containerId: bank }
    ] }
  }));

  // ---- Refund above collected ----
  await attack('refund with zero collected', pay({ amount: 100, direction: 'REFUND', bookingId: bk, paymentMethod: 'CASH', containerId: cash }));
  await attack('refund direction lowercase', pay({ amount: 100, direction: 'refund', bookingId: bk, paymentMethod: 'CASH', containerId: cash }));

  // ---- Correct-method must not resurrect cheque / inactive containers ----
  const pending = await control('pending cash for correct-method', pay({ amount: 12.33, paymentMethod: 'CASH', containerId: cash }));
  await attack('correct-method to CHEQUE', api(`/api/approvals/${pending.json.approvalRequestId}/correct-method`, {
    method: 'POST', token: manager, body: { payment_method: 'CHEQUE', reason: 'QA29 هجوم شيك' }
  }));
  await attack('correct-method to cheque lowercase', api(`/api/approvals/${pending.json.approvalRequestId}/correct-method`, {
    method: 'POST', token: manager, body: { payment_method: 'cheque', reason: 'QA29 هجوم شيك' }
  }));

  // ---- Link management: permissions + validation ----
  await attack('reception creates link', api('/api/payment-methods/links', {
    method: 'POST', token: reception, body: { methodCode: 'CASH', containerId: bank, department: 'FRONT_DESK' }
  }));
  await attack('reception creates method', api('/api/payment-methods', {
    method: 'POST', token: reception, body: { code: 'CHEQUE', nameAr: 'شيك' }
  }));
  await attack('reception deactivates cash method', api('/api/payment-methods/CASH', {
    method: 'PATCH', token: reception, body: { isActive: false }
  }));
  await attack('link nonexistent container', api('/api/payment-methods/links', {
    method: 'POST', token: manager, body: { methodCode: 'CASH', containerId: 999999, department: 'FRONT_DESK' }
  }));
  await attack('link nonexistent method', api('/api/payment-methods/links', {
    method: 'POST', token: manager, body: { methodCode: 'CHEQUE', containerId: bank, department: 'FRONT_DESK' }
  }));
  await attack('link bogus department', api('/api/payment-methods/links', {
    method: 'POST', token: manager, body: { methodCode: 'CASH', containerId: cash, department: 'HACK' }
  }));
  // Unlink then pay: refused until relinked (manager decision honoured).
  await control('unlink cash FD', api('/api/payment-methods/links', {
    method: 'POST', token: manager, body: { methodCode: 'CASH', containerId: cash, department: 'FRONT_DESK', linked: false }
  }), 200);
  await attack('pay into unlinked container', pay({ amount: 10, paymentMethod: 'CASH', containerId: cash }));
  await control('relink cash FD', api('/api/payment-methods/links', {
    method: 'POST', token: manager, body: { methodCode: 'CASH', containerId: cash, department: 'FRONT_DESK', isDefault: true }
  }), 200);
  await control('pay after relink', pay({ amount: 10.22, paymentMethod: 'CASH', containerId: cash }));

  // ---- Container deactivate/delete with balance or movements ----
  await attack('deactivate bank with balance', api(`/api/cash/containers/${bank}`, {
    method: 'PATCH', token: manager, body: { isActive: false }
  }));
  await attack('delete bank container', api(`/api/cash/containers/${bank}/delete`, { method: 'POST', token: manager, body: {} }));
  // Zero container with a method link: delete cleans the link too.
  const tmpCont = await control('create tmp container', api('/api/cash/containers', {
    method: 'POST', token: manager,
    body: { code: 'CNT-QA29-TMP', nameAr: 'حاوية QA29 مؤقتة', kind: 'CASH', currency: 'EGP', openingBalance: 0, boxIds: [await box('CB-FD')] }
  }), 201);
  const tmpId = Number(tmpCont.json.container?.id || tmpCont.json.id);
  assert.ok(tmpId > 0, JSON.stringify(tmpCont.json).slice(0, 200));
  await control('link tmp container', api('/api/payment-methods/links', {
    method: 'POST', token: manager, body: { methodCode: 'CASH', containerId: tmpId, department: 'GENERAL' }
  }), 200);
  await control('delete tmp container', api(`/api/cash/containers/${tmpId}/delete`, { method: 'POST', token: manager, body: {} }), 200);
  const orphanLinks = Number(((await db.prepare('SELECT COUNT(*) AS n FROM payment_method_containers WHERE container_id = ?').get(tmpId)) as any).n);
  attacks++;
  if (orphanLinks === 0) refused++; else breaches.push(`orphan method links after container delete: ${orphanLinks}`);

  // Inactive container collects nothing.
  const tmp2 = await control('create tmp2 container', api('/api/cash/containers', {
    method: 'POST', token: manager,
    body: { code: 'CNT-QA29-TMP2', nameAr: 'حاوية QA29 معطلة', kind: 'CASH', currency: 'EGP', openingBalance: 0, boxIds: [await box('CB-FD')] }
  }), 201);
  const tmp2Id = Number(tmp2.json.container?.id || tmp2.json.id);
  await control('deactivate tmp2', api(`/api/cash/containers/${tmp2Id}`, {
    method: 'PATCH', token: manager, body: { isActive: false }
  }), 200);
  await attack('pay into inactive container', pay({ amount: 10.44, paymentMethod: 'CASH', containerId: tmp2Id }));

  // ---- Laundry direct: own container only ----
  const svc = await db.prepare('SELECT id FROM laundry_services WHERE property_id = 1 LIMIT 1').get() as { id: number };
  const laundry = (body: Record<string, unknown>) => api('/api/laundry/orders', { method: 'POST', token: manager, body });
  await attack('laundry into bank', laundry({ billingMode: 'DIRECT_PAYMENT', containerId: bank, items: [{ serviceId: svc.id, quantity: 1 }] }));
  await attack('laundry into wallet', laundry({ billingMode: 'DIRECT_PAYMENT', containerId: wallet, items: [{ serviceId: svc.id, quantity: 1 }] }));
  await attack('laundry into fawry', laundry({ billingMode: 'DIRECT_PAYMENT', containerId: fawry, items: [{ serviceId: svc.id, quantity: 1 }] }));
  await attack('laundry cheque method field', laundry({ billingMode: 'DIRECT_PAYMENT', paymentMethod: 'CHEQUE', containerId: laundryCash, items: [{ serviceId: svc.id, quantity: 1 }] }));
  await attack('laundry bogus billingMode no booking', laundry({ billingMode: 'CHEQUE', items: [{ serviceId: svc.id, quantity: 1 }] }));
  const cancelledBk = await mkBooking('BK-QA29-CXL', 'CANCELLED');
  await attack('laundry folio on cancelled booking', laundry({ billingMode: 'ROOM_CHARGE', bookingId: cancelledBk, items: [{ serviceId: svc.id, quantity: 1 }] }));
  const outBk = await mkBooking('BK-QA29-OUT', 'CHECKED_OUT');
  await attack('laundry folio on checked-out booking', laundry({ billingMode: 'ROOM_CHARGE', bookingId: outBk, items: [{ serviceId: svc.id, quantity: 1 }] }));
  await attack('tour folio on checked-out booking', api('/api/tours/bookings', {
    method: 'POST', token: manager,
    body: { tourId: 1, tourDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10), adults: 1, billingMode: 'ROOM_CHARGE', bookingId: outBk }
  }));
  await control('laundry own container control', laundry({ billingMode: 'DIRECT_PAYMENT', containerId: laundryCash, items: [{ serviceId: svc.id, quantity: 1 }] }));

  // ---- Buffet direct into laundry container ----
  const coffee = await db.prepare("SELECT id FROM menu_items WHERE code = 'FB-COFFEE'").get() as { id: number };
  await attack('buffet walk-in into laundry container', api('/api/fb/orders', {
    method: 'POST', token: manager,
    body: { orderType: 'WALK_IN', customerName: 'QA29', items: [{ menuItemId: coffee.id, quantity: 1 }], containerId: laundryCash }
  }));
  await attack('buffet walk-in into bank', api('/api/fb/orders', {
    method: 'POST', token: manager,
    body: { orderType: 'WALK_IN', customerName: 'QA29', items: [{ menuItemId: coffee.id, quantity: 1 }], containerId: bank }
  }));

  // ---- Tours native direct/folio ----
  const catalog = await api('/api/tours', { token: manager });
  const seedTour = (catalog.json.tours as any[]).find((x) => Number(x.adult_price) > 0);
  assert.ok(seedTour, 'seed tour');
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const tourBook = (body: Record<string, unknown>, idem?: string) =>
    api('/api/tours/bookings', { method: 'POST', token: manager, body, idem });
  await attack('tour direct into bank', tourBook({ tourId: seedTour.id, tourDate: tomorrow, customerName: 'QA29', adults: 1, billingMode: 'DIRECT_PAYMENT', containerId: bank }));
  await attack('tour direct into laundry container', tourBook({ tourId: seedTour.id, tourDate: tomorrow, customerName: 'QA29', adults: 1, billingMode: 'DIRECT_PAYMENT', containerId: laundryCash }));
  await attack('tour direct cheque method field', tourBook({ tourId: seedTour.id, tourDate: tomorrow, customerName: 'QA29', adults: 1, billingMode: 'DIRECT_PAYMENT', paymentMethod: 'CHEQUE', containerId: cash }));
  await attack('tour bogus billingMode no booking', tourBook({ tourId: seedTour.id, tourDate: tomorrow, customerName: 'QA29', adults: 1, billingMode: 'CHEQUE' }));
  await attack('tour folio on cancelled booking', tourBook({ tourId: seedTour.id, tourDate: tomorrow, adults: 1, billingMode: 'ROOM_CHARGE', bookingId: cancelledBk }));
  await control('tour direct cash control', tourBook({ tourId: seedTour.id, tourDate: tomorrow, customerName: 'QA29', adults: 1, billingMode: 'DIRECT_PAYMENT', containerId: cash }));

  // ---- Migrated tours (097) ----
  const rows = [
    { tourDate: '2026-12-20', tourName: 'QA29 رحلة أ', supplierName: 'QA29 شركة أ', guestName: 'QA29 نزيل أ', roomNumber: '',
      saleAmount: 1000, costAmount: 600, guestCollected: 900, collectedCurrency: 'EGP', guestRemaining: 100,
      supplierPaid: 100, supplierRemaining: 500, employeeName: '' },
    { tourDate: '2026-12-21', tourName: 'QA29 رحلة ب', supplierName: 'QA29 شركة ب', guestName: 'QA29 نزيل ب', roomNumber: '',
      saleAmount: 2000, costAmount: 1200, guestCollected: 2000, collectedCurrency: 'EGP', guestRemaining: 0,
      supplierPaid: 1200, supplierRemaining: 0, employeeName: '' }
  ];
  await attack('import by reception', api('/api/tours/import/kelany1', { method: 'POST', token: reception, body: { rows } }));
  await attack('import negative historical', api('/api/tours/import/kelany1', {
    method: 'POST', token: manager,
    body: { rows: [{ ...rows[0], tourName: 'QA29 سالب', guestCollected: -100, guestRemaining: 1100 }] }
  }));
  await attack('import split mismatch', api('/api/tours/import/kelany1', {
    method: 'POST', token: manager,
    body: { rows: [{ ...rows[0], tourName: 'QA29 مقسم', guestCollected: 500, guestRemaining: 400 }] }
  }));
  await attack('import USD historical as EGP', api('/api/tours/import/kelany1', {
    method: 'POST', token: manager,
    body: { rows: [{ ...rows[0], tourName: 'QA29 دولار', collectedCurrency: 'USD' }] }
  }));
  await attack('import bogus currency', api('/api/tours/import/kelany1', {
    method: 'POST', token: manager,
    body: { rows: [{ ...rows[0], tourName: 'QA29 عملة', collectedCurrency: 'BTC' }] }
  }));
  await control('import control', api('/api/tours/import/kelany1', { method: 'POST', token: manager, body: { rows } }), 201);
  const mig = await db.prepare(
    `SELECT tb.id, tb.supplier_id FROM tour_bookings tb JOIN tours t ON t.id = tb.tour_id
     WHERE tb.source_system = 'KELANY1' AND t.name_ar IN ('QA29 رحلة أ', 'QA29 رحلة ب') ORDER BY tb.id`
  ).all() as Array<{ id: number; supplier_id: number }>;
  assert.equal(mig.length, 2, `migrated control rows: ${mig.length}`);
  const [migA, migB] = mig;
  const collect = (id: number, body: Record<string, unknown>, idem?: string) =>
    api(`/api/tours/bookings/${id}/collect-migrated-due`, { method: 'POST', token: manager, body, idem });
  await attack('collect over due', collect(migA.id, { amount: 101, containerId: cash }));
  await attack('collect into bank', collect(migA.id, { amount: 10, containerId: bank }));
  await attack('collect into laundry container', collect(migA.id, { amount: 10, containerId: laundryCash }));
  await attack('collect into wallet', collect(migA.id, { amount: 10, containerId: wallet }));
  for (const amt of [-1, 0, 10.001, '1e2', true, null]) {
    await attack(`collect amount ${JSON.stringify(amt)}`, collect(migA.id, { amount: amt, containerId: cash }));
  }
  await attack('cancel migrated', api(`/api/tours/bookings/${migA.id}/cancel`, {
    method: 'POST', token: manager, body: { reason: 'QA29 هجوم إلغاء' }
  }));
  // Concurrent double-collect of the full due: exactly one lands.
  const race = await Promise.all([
    collect(migA.id, { amount: 100, containerId: cash }, 'qa29-collect-1'),
    collect(migA.id, { amount: 100, containerId: cash }, 'qa29-collect-2')
  ]);
  attacks++;
  if (race.filter((r) => r.status === 201).length === 1) refused++;
  else breaches.push(`double collect race: ${JSON.stringify(race.map((r) => r.status))}`);
  await attack('collect again after due zero', collect(migA.id, { amount: 1, containerId: cash }));

  // Settlements.
  const settle = (body: Record<string, unknown>, idem?: string) =>
    api('/api/tours/settlements', { method: 'POST', token: manager, body, idem });
  // Fund the tours portion so sufficiency never masks a refusal.
  const toursBox = await box('CB-TOURS');
  await db.prepare('UPDATE cash_box_containers SET balance = balance + 10000 WHERE container_id = ? AND cash_box_id = ?').run(cash, toursBox);
  await db.prepare('UPDATE cash_boxes SET current_balance = current_balance + 10000 WHERE id = ?').run(toursBox);
  await attack('settle over due', settle({ supplierId: migA.supplier_id, tourBookingId: migA.id, amount: 501, containerId: cash }));
  await attack('settle supplier with no due', settle({ supplierId: migB.supplier_id, amount: 1, containerId: cash }));
  await attack('settle into bank container', settle({ supplierId: migA.supplier_id, amount: 10, containerId: bank }));
  await attack('settle into laundry container', settle({ supplierId: migA.supplier_id, amount: 10, containerId: laundryCash }));
  // Backdating into a CLOSED day refuses (open past days stay legal,
  // same policy as expenses/manual journals).
  const closedPast = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  await db.prepare(`INSERT INTO night_audits (property_id, audit_date, status) VALUES (1, ?, 'CLOSED') ON CONFLICT DO NOTHING`).run(closedPast);
  await attack('settle backdated into closed day', settle({ supplierId: migA.supplier_id, amount: 10, containerId: cash, settlementDate: closedPast }));
  await attack('settle future dated', settle({ supplierId: migA.supplier_id, amount: 10, containerId: cash, settlementDate: '2099-01-01' }));
  await attack('settle named booking of other supplier', settle({ supplierId: migB.supplier_id, tourBookingId: migA.id, amount: 10, containerId: cash }));
  for (const amt of [-1, 0, 10.001, '1e2', true]) {
    await attack(`settle amount ${JSON.stringify(amt)}`, settle({ supplierId: migA.supplier_id, amount: amt, containerId: cash }));
  }
  const settleRace = await Promise.all([
    settle({ supplierId: migA.supplier_id, tourBookingId: migA.id, amount: 500, containerId: cash }, 'qa29-settle-1'),
    settle({ supplierId: migA.supplier_id, tourBookingId: migA.id, amount: 500, containerId: cash }, 'qa29-settle-2')
  ]);
  attacks++;
  if (settleRace.filter((r) => r.status === 201).length === 1) refused++;
  else breaches.push(`double settle race: ${JSON.stringify(settleRace.map((r) => r.status))}`);
  await attack('settle again after due zero', settle({ supplierId: migA.supplier_id, amount: 1, containerId: cash }));

  // Catalog price/cost edit after settlement never rewrites the booking.
  const migTour = await db.prepare('SELECT tour_id, total_amount, total_cost FROM tour_bookings WHERE id = ?').get(migA.id) as any;
  await control('catalog edit after settlement', api(`/api/tours/${migTour.tour_id}`, {
    method: 'PATCH', token: manager, body: { adultPrice: 9999, costPerPerson: 8888 }
  }), 200);
  const migAfter = await db.prepare('SELECT total_amount, total_cost FROM tour_bookings WHERE id = ?').get(migA.id) as any;
  attacks++;
  if (Number(migAfter.total_amount) === Number(migTour.total_amount) && Number(migAfter.total_cost) === Number(migTour.total_cost)) refused++;
  else breaches.push('catalog edit rewrote migrated booking totals');

  // ---- Closed day: payment + collect + settle all refuse ----
  const today = new Date().toISOString().slice(0, 10);
  await db.prepare(
    `INSERT INTO night_audits (property_id, audit_date, status) VALUES (1, ?, 'CLOSED')
     ON CONFLICT DO NOTHING`
  ).run(today);
  await attack('payment on closed day', pay({ amount: 10, paymentMethod: 'CASH', containerId: cash }));
  await attack('collect on closed day', collect(migB.id, { amount: 1, containerId: cash }));
  await attack('settle on closed day', settle({ supplierId: migA.supplier_id, amount: 1, containerId: cash }));

  console.log(`QA29 attacks refused ${refused}/${attacks}`);
  assert.deepEqual(breaches, [], `breaches:\n${breaches.join('\n')}`);
  assert.equal(refused, attacks, 'every attack refused');
});
