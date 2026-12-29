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
 * Buffet + laundry enabled-currency payments (Muhammad, 2026-12-28):
 * «دفع البوفية ممكن زبون يدفع بدولار ليه حكمها بالجنية مصري بس
 * وكمان لاندري» — the till takes the hotel's ENABLED currencies
 * through the booking-payment pattern: currency + original amount +
 * frozen rate (source + time) + base conversion to the piastre +
 * same-currency container; change is information only, never stored
 * as a collection. Synthetic seed data only; the USD rate is a
 * stored test rate (50), never a live fetch.
 */

let bootN = 0;

async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-buffet-laundry-fx-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const api = async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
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
  const login = async (u: string) => {
    const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
    assert.equal(r.status, 200, `login ${u}: ${JSON.stringify(r.json)}`);
    return String(r.json.token);
  };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup race */ }
      }
    }
  };
  return { api, login, close };
}

test('buffet + laundry accept enabled currencies (USD) with frozen rate, change info-only', async () => {
  const { api, login, close } = await bootFresh();
  try {
    const db = getDb();
    const manager = await login('manager');
    const admin = await login('admin');

    // Enabled currencies for this hotel + a fresh stored USD rate.
    await db.prepare(
      `INSERT INTO hotel_settings (property_id, setting_key, setting_value, updated_at)
       VALUES (1, 'active_currencies', 'EGP, USD, ZZZ', ?)
       ON CONFLICT(property_id, setting_key) DO UPDATE SET setting_value = excluded.setting_value`
    ).run(new Date().toISOString());
    await db.prepare(
      `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual)
       VALUES (1, 'USD', 'EGP', 50, 'TEST', ?, false)`
    ).run(new Date().toISOString());

    const coffee = await db.prepare("SELECT id, sale_price FROM menu_items WHERE code = 'FB-COFFEE'").get() as { id: number; sale_price: number };
    assert.equal(Number(coffee.sale_price), 60);
    const usdCash = await db.prepare("SELECT id FROM cash_containers WHERE code = 'CNT-USD-CASH'").get() as { id: number };
    const usdBank = await db.prepare("SELECT id FROM cash_containers WHERE code = 'CNT-USD-BANK'").get() as { id: number };
    const egpCash = await db.prepare("SELECT id FROM cash_containers WHERE code = 'CNT-CB-FB'").get() as { id: number };
    const fbBox = await db.prepare("SELECT id FROM cash_boxes WHERE code = 'CB-FB'").get() as { id: number };
    const portion = async (containerId: number, boxId: number) => {
      const row = await db.prepare(
        'SELECT balance FROM cash_box_containers WHERE container_id = ? AND cash_box_id = ?'
      ).get(containerId, boxId) as { balance: number } | undefined;
      return Number(row?.balance || 0);
    };
    const journalBalanced = async (jeId: number) => {
      const row = await db.prepare(
        'SELECT COALESCE(SUM(debit),0) AS d, COALESCE(SUM(credit),0) AS c FROM journal_lines WHERE journal_entry_id = ?'
      ).get(jeId) as { d: number; c: number };
      assert.equal(Number(row.d), Number(row.c), `journal ${jeId} balanced`);
      return Number(row.d);
    };

    // ===== 1. Walk-in buffet in USD: 120 EGP, tendered 3 USD @50 =====
    const usdFbBefore = await portion(usdCash.id, fbBox.id);
    const walk = await api('/api/fb/orders', {
      method: 'POST', token: manager,
      body: {
        orderType: 'WALK_IN', customerName: 'عميل تجريبي',
        items: [{ menuItemId: coffee.id, quantity: 2 }],
        containerId: usdCash.id, paymentCurrency: 'USD', tenderedAmount: 3
      }
    });
    assert.equal(walk.status, 201, JSON.stringify(walk.json));
    assert.equal(walk.json.totalAmount, 120);
    assert.equal(walk.json.payment.currency, 'USD');
    assert.equal(walk.json.payment.originalAmount, 2.4, 'collected 2.40 USD, not the 3 tendered');
    assert.equal(walk.json.payment.baseAmount, 120);
    assert.equal(walk.json.payment.exchangeRate, 50);
    assert.equal(walk.json.payment.changeBaseAmount, 30, 'change 30 EGP info only');
    assert.equal(walk.json.payment.changeOriginalAmount, 0.6);
    const walkRow = await db.prepare('SELECT * FROM pos_orders WHERE id = ?').get(walk.json.orderId) as any;
    assert.equal(walkRow.pay_currency, 'USD');
    assert.equal(Number(walkRow.pay_original_amount), 2.4);
    assert.equal(Number(walkRow.pay_exchange_rate), 50);
    assert.equal(walkRow.pay_exchange_rate_source, 'TEST');
    assert.ok(walkRow.pay_exchange_rate_at, 'rate time frozen');
    assert.equal(await portion(usdCash.id, fbBox.id), usdFbBefore + 2.4, 'USD container FB portion +2.40');
    assert.equal(await journalBalanced(Number(walkRow.journal_entry_id)), 120);
    const walkTx = await db.prepare(
      'SELECT * FROM cash_container_transactions WHERE journal_entry_id = ? ORDER BY id DESC LIMIT 1'
    ).get(walkRow.journal_entry_id) as any;
    assert.equal(Number(walkTx.signed_amount), 2.4);
    assert.equal(Number(walkTx.fx_rate), 50);
    assert.equal(Number(walkTx.amount_converted), 120);
    // Change is never stored: no change column exists on the order.
    const cols = await db.prepare("SELECT name FROM pragma_table_info('pos_orders')").all() as Array<{ name: string }>;
    assert.ok(!cols.some((c) => c.name === 'change_amount'), 'no stored change column');

    // ===== 2. EGP exactly as before (no currency fields) =====
    const egpWalk = await api('/api/fb/orders', {
      method: 'POST', token: manager,
      body: { orderType: 'WALK_IN', customerName: 'عميل تجريبي', items: [{ menuItemId: coffee.id, quantity: 1 }], containerId: egpCash.id }
    });
    assert.equal(egpWalk.status, 201, JSON.stringify(egpWalk.json));
    assert.equal(egpWalk.json.payment.currency, 'EGP');
    assert.equal(egpWalk.json.payment.originalAmount, 60);
    assert.equal(egpWalk.json.payment.changeBaseAmount, 0);

    // ===== 3. USD into an EGP container refuses, no order =====
    const ordersBefore = Number((await db.prepare('SELECT COUNT(*) AS n FROM pos_orders').get() as { n: number }).n);
    const wrongBox = await api('/api/fb/orders', {
      method: 'POST', token: manager,
      body: {
        orderType: 'WALK_IN', items: [{ menuItemId: coffee.id, quantity: 1 }],
        containerId: egpCash.id, paymentCurrency: 'USD', tenderedAmount: 2
      }
    });
    assert.equal(wrongBox.status, 409, JSON.stringify(wrongBox.json));
    assert.match(String(wrongBox.json.message || wrongBox.json.error?.message || ''), /حاوية بنفس العملة/);
    assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM pos_orders').get() as { n: number }).n), ordersBefore);

    // ===== 4. Currency not enabled refuses in Arabic =====
    const sar = await api('/api/fb/orders', {
      method: 'POST', token: manager,
      body: {
        orderType: 'WALK_IN', items: [{ menuItemId: coffee.id, quantity: 1 }],
        containerId: usdCash.id, paymentCurrency: 'SAR', tenderedAmount: 10
      }
    });
    assert.equal(sar.status, 400, JSON.stringify(sar.json));
    assert.match(String(sar.json.message || ''), /غير مفعّلة/);

    // ===== 5. Room-charge order paid in USD on the folio =====
    const booking = await db.prepare(
      "SELECT b.id FROM bookings b JOIN stays s ON s.booking_id = b.id WHERE s.status = 'CHECKED_IN' LIMIT 1"
    ).get() as { id: number };
    const roomOrder = await api('/api/fb/orders', {
      method: 'POST', token: manager,
      body: { orderType: 'ROOM_CHARGE', bookingId: booking.id, items: [{ menuItemId: coffee.id, quantity: 2 }] }
    });
    assert.equal(roomOrder.status, 201, JSON.stringify(roomOrder.json));
    const usdFbBeforePay = await portion(usdCash.id, fbBox.id);
    const orderPay = await api(`/api/fb/orders/${roomOrder.json.orderId}/pay`, {
      method: 'POST', token: manager,
      body: { currency: 'USD', tenderedAmount: 3, containerId: usdCash.id, paymentMethod: 'CASH' }
    });
    assert.equal(orderPay.status, 201, JSON.stringify(orderPay.json));
    assert.equal(orderPay.json.amount, 120);
    assert.equal(orderPay.json.remainingAfter, 0);
    assert.equal(orderPay.json.payment.originalAmount, 2.4);
    assert.equal(orderPay.json.payment.changeBaseAmount, 30);
    const payRow = await db.prepare(
      'SELECT * FROM payments WHERE pos_order_id = ? ORDER BY id DESC LIMIT 1'
    ).get(roomOrder.json.orderId) as any;
    assert.equal(payRow.currency, 'USD');
    assert.equal(Number(payRow.original_amount), 2.4);
    assert.equal(Number(payRow.amount), 120, 'accounting amount is base, never 1:1');
    assert.equal(Number(payRow.exchange_rate), 50);
    assert.equal(payRow.status, 'PENDING_APPROVAL');
    // Approve as a different user: USD container moves 2.40, journal 120.
    const decided = await api(`/api/approvals/${payRow.approval_request_id}/decide`, {
      method: 'POST', token: admin, body: { decision: 'APPROVED' }
    });
    assert.equal(decided.status, 200, JSON.stringify(decided.json));
    assert.equal(await portion(usdCash.id, fbBox.id), usdFbBeforePay + 2.4);
    const approvedPay = await db.prepare('SELECT * FROM payments WHERE id = ?').get(payRow.id) as any;
    assert.equal(approvedPay.status, 'APPROVED');
    if (approvedPay.journal_entry_id) assert.equal(await journalBalanced(Number(approvedPay.journal_entry_id)), 120);

    // ===== 6. Partial + mixed: 1 USD then 70 EGP on one order =====
    const room2 = await api('/api/fb/orders', {
      method: 'POST', token: manager,
      body: { orderType: 'ROOM_CHARGE', bookingId: booking.id, items: [{ menuItemId: coffee.id, quantity: 2 }] }
    });
    assert.equal(room2.status, 201, JSON.stringify(room2.json));
    const partial = await api(`/api/fb/orders/${room2.json.orderId}/pay`, {
      method: 'POST', token: manager,
      body: { currency: 'USD', tenderedAmount: 1, containerId: usdCash.id, paymentMethod: 'CASH' }
    });
    assert.equal(partial.status, 201, JSON.stringify(partial.json));
    assert.equal(partial.json.amount, 50);
    assert.equal(partial.json.remainingAfter, 70);
    const rest = await api(`/api/fb/orders/${room2.json.orderId}/pay`, {
      method: 'POST', token: manager,
      body: { amount: 70, containerId: egpCash.id, paymentMethod: 'CASH' }
    });
    assert.equal(rest.status, 201, JSON.stringify(rest.json));
    assert.equal(rest.json.remainingAfter, 0);

    // ===== 7. Whole card in USD (FIFO allocations split the dollars) =====
    const cardOrders: number[] = [];
    for (let i = 0; i < 2; i++) {
      const o = await api('/api/fb/orders', {
        method: 'POST', token: manager,
        body: { orderType: 'ROOM_CHARGE', bookingId: booking.id, items: [{ menuItemId: coffee.id, quantity: 1 }] }
      });
      assert.equal(o.status, 201, JSON.stringify(o.json));
      cardOrders.push(o.json.orderId);
    }
    // Card remaining may include earlier unpaid orders on this booking;
    // pay exactly the two new orders via chosen allocations (120 EGP).
    const cardPay = await api(`/api/fb/cards/${booking.id}/pay`, {
      method: 'POST', token: manager,
      body: {
        currency: 'USD', tenderedAmount: 3, containerId: usdCash.id, paymentMethod: 'CASH',
        allocations: cardOrders.map((orderId) => ({ orderId, amount: 60 }))
      }
    });
    assert.equal(cardPay.status, 201, JSON.stringify(cardPay.json));
    assert.equal(cardPay.json.amount, 120);
    assert.equal(cardPay.json.payment.originalAmount, 2.4);
    assert.equal(cardPay.json.allocations.length, 2);
    assert.equal(cardPay.json.allocations[0].originalAmount, 1.2);
    assert.equal(cardPay.json.allocations[1].originalAmount, 1.2);

    // ===== 8. Staff account paid in USD by CARD (CHECK allows CARD) =====
    const emp = await db.prepare('SELECT id FROM employees WHERE is_active = true ORDER BY id LIMIT 1').get() as { id: number };
    const staffOrder = await api('/api/fb/orders', {
      method: 'POST', token: manager,
      body: { orderType: 'STAFF', staffEmployeeId: emp.id, payMode: 'ON_ACCOUNT', items: [{ menuItemId: coffee.id, quantity: 2 }] }
    });
    assert.equal(staffOrder.status, 201, JSON.stringify(staffOrder.json));
    const staffPay = await api(`/api/fb/staff/${emp.id}/pay`, {
      method: 'POST', token: manager,
      body: {
        currency: 'USD', tenderedAmount: 3, containerId: usdBank.id, paymentMethod: 'CARD',
        orderId: staffOrder.json.orderId, gatewayReference: 'TEST-USD-1'
      }
    });
    assert.equal(staffPay.status, 200, JSON.stringify(staffPay.json));
    assert.equal(staffPay.json.payment.originalAmount, 2.4);
    assert.equal(staffPay.json.payment.changeBaseAmount, 30);
    const staffRow = await db.prepare('SELECT * FROM staff_buffet_payments ORDER BY id DESC LIMIT 1').get() as any;
    assert.equal(staffRow.pay_currency, 'USD');
    assert.equal(Number(staffRow.amount), 120);
    assert.equal(staffRow.payment_method, 'CARD');

    // ===== 9. Credit customer paid in USD =====
    const creditOpen = await api('/api/fb/credit-customers', {
      method: 'POST', token: manager, body: { name: 'عميل آجل تجريبي', creditLimit: 10000 }
    });
    assert.ok([200, 201].includes(creditOpen.status), JSON.stringify(creditOpen.json));
    const creditId = creditOpen.json.id || creditOpen.json.customerId;
    const creditOrder = await api('/api/fb/orders', {
      method: 'POST', token: manager,
      body: { orderType: 'CREDIT', creditCustomerId: creditId, customerName: 'عميل آجل تجريبي', items: [{ menuItemId: coffee.id, quantity: 2 }] }
    });
    assert.equal(creditOrder.status, 201, JSON.stringify(creditOrder.json));
    const creditPay = await api(`/api/fb/credit-customers/${creditId}/pay`, {
      method: 'POST', token: manager,
      body: { currency: 'USD', tenderedAmount: 3, containerId: usdCash.id, paymentMethod: 'CASH', orderId: creditOrder.json.orderId }
    });
    assert.equal(creditPay.status, 200, JSON.stringify(creditPay.json));
    assert.equal(creditPay.json.payment.originalAmount, 2.4);
    const creditRow = await db.prepare('SELECT * FROM fb_credit_payments ORDER BY id DESC LIMIT 1').get() as any;
    assert.equal(creditRow.pay_currency, 'USD');
    assert.equal(Number(creditRow.amount), 120);

    // ===== 10. Laundry direct in USD: suit 220, tendered 5 USD =====
    const suit = await db.prepare("SELECT id, price FROM laundry_services WHERE code = 'LND-SUIT'").get() as { id: number; price: number };
    assert.equal(Number(suit.price), 220);
    const fdBox = await db.prepare("SELECT id FROM cash_boxes WHERE code = 'CB-LAUNDRY'").get() as { id: number }; // 098: laundry money lands in the laundry box, CB-MAIN is only the aggregate
    const usdFdBefore = await portion(usdCash.id, fdBox.id);
    const laundry = await api('/api/laundry/orders', {
      method: 'POST', token: manager,
      body: {
        billingMode: 'DIRECT_PAYMENT',
        items: [{ serviceId: suit.id, quantity: 1 }],
        containerId: usdCash.id, paymentCurrency: 'USD', tenderedAmount: 5
      }
    });
    assert.equal(laundry.status, 201, JSON.stringify(laundry.json));
    assert.equal(laundry.json.totalAmount, 220);
    assert.equal(laundry.json.payment.originalAmount, 4.4);
    assert.equal(laundry.json.payment.changeBaseAmount, 30);
    const laundryRow = await db.prepare('SELECT * FROM laundry_orders WHERE id = ?').get(laundry.json.orderId) as any;
    assert.equal(laundryRow.pay_currency, 'USD');
    assert.equal(Number(laundryRow.pay_original_amount), 4.4);
    assert.equal(await portion(usdCash.id, fdBox.id), usdFdBefore + 4.4, 'USD container laundry portion +4.40');
    assert.equal(await journalBalanced(Number(laundryRow.journal_entry_id)), 220);

    // Laundry EGP as before + collections split by currency.
    const shirt = await db.prepare("SELECT id FROM laundry_services WHERE code = 'LND-SHIRT'").get() as { id: number };
    // QA29: laundry EGP collects into its OWN container, not the shared till.
    const laundryCash = await db.prepare("SELECT id FROM cash_containers WHERE code = 'CNT-LAUNDRY-CASH'").get() as { id: number };
    const laundryEgp = await api('/api/laundry/orders', {
      method: 'POST', token: manager,
      body: { billingMode: 'DIRECT_PAYMENT', items: [{ serviceId: shirt.id, quantity: 1 }], containerId: laundryCash.id }
    });
    assert.equal(laundryEgp.status, 201, JSON.stringify(laundryEgp.json));
    const laundryList = await api('/api/laundry/orders', { token: manager });
    assert.equal(laundryList.status, 200);
    const usdColl = (laundryList.json.currencyCollections || []).find((c: any) => c.currency === 'USD');
    assert.ok(usdColl, 'laundry USD collections row');
    assert.equal(Number(usdColl.original_total), 4.4);
    assert.equal(Number(usdColl.base_total), 220);

    // ===== 10b. Cancelling USD orders takes the dollars back out =====
    const usdFdBeforeCancel = await portion(usdCash.id, fdBox.id);
    const laundryCancel = await api(`/api/laundry/orders/${laundry.json.orderId}/status`, {
      method: 'PATCH', token: manager, body: { status: 'CANCELLED', cancelReason: 'اختبار إلغاء' }
    });
    assert.equal(laundryCancel.status, 200, JSON.stringify(laundryCancel.json));
    assert.equal(await portion(usdCash.id, fdBox.id), Number((usdFdBeforeCancel - 4.4).toFixed(2)), 'laundry cancel removes 4.40 USD, not 220');
    const usdFbBeforeVoid = await portion(usdCash.id, fbBox.id);
    const voided = await api(`/api/fb/orders/${walk.json.orderId}/void`, {
      method: 'POST', token: manager, body: { reason: 'اختبار إلغاء' }
    });
    assert.equal(voided.status, 200, JSON.stringify(voided.json));
    assert.equal(await portion(usdCash.id, fbBox.id), Number((usdFbBeforeVoid - 2.4).toFixed(2)), 'buffet void removes 2.40 USD, not 120');

    // ===== 11. Missing rate refuses in Arabic, no money moves =====
    const laundryBefore = Number((await db.prepare('SELECT COUNT(*) AS n FROM laundry_orders').get() as { n: number }).n);
    const noRate = await api('/api/laundry/orders', {
      method: 'POST', token: manager,
      body: {
        billingMode: 'DIRECT_PAYMENT', items: [{ serviceId: shirt.id, quantity: 1 }],
        containerId: usdCash.id, paymentCurrency: 'ZZZ', tenderedAmount: 10
      }
    });
    assert.ok(noRate.status >= 400, JSON.stringify(noRate.json));
    assert.match(String(noRate.json.message || ''), /سعر صرف/);
    assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM laundry_orders').get() as { n: number }).n), laundryBefore);

    // ===== 12. Stale rate: refused unconfirmed, accepted confirmed =====
    await db.prepare(
      `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual)
       VALUES (1, 'ZZZ', 'EGP', 10, 'TEST-OLD', ?, false)`
    ).run(new Date(Date.now() - 50 * 3600000).toISOString());
    // A ZZZ container cloned from the USD cash container (+ portions).
    const usdRow = await db.prepare('SELECT * FROM cash_containers WHERE id = ?').get(usdCash.id) as any;
    const zzzIns = await db.prepare(
      `INSERT INTO cash_containers (property_id, code, name_ar, name_en, kind, currency, account_id, primary_box_id, provider, is_shared, is_active, opening_balance, current_balance)
       VALUES (1, 'CNT-ZZZ-CASH', 'عملة اختبار', 'Test Currency', 'CASH', 'ZZZ', ?, ?, '', false, true, 0, 0)`
    ).run(usdRow.account_id, usdRow.primary_box_id);
    const zzzContainerId = Number(zzzIns.lastInsertRowid);
    // QA29 (098): a container cloned straight into the DB also needs
    // its method link (the API create path links by kind itself).
    await db.prepare(
      `INSERT INTO payment_method_containers (property_id, method_code, container_id, department, is_default)
       VALUES (1, 'CASH', ?, 'LAUNDRY', false) ON CONFLICT DO NOTHING`
    ).run(zzzContainerId);
    const portions = await db.prepare('SELECT cash_box_id FROM cash_box_containers WHERE container_id = ?').all(usdCash.id) as Array<{ cash_box_id: number }>;
    for (const p of portions) {
      await db.prepare(
        'INSERT INTO cash_box_containers (property_id, container_id, cash_box_id, balance) VALUES (1, ?, ?, 0)'
      ).run(zzzContainerId, p.cash_box_id);
    }
    const staleRefused = await api('/api/laundry/orders', {
      method: 'POST', token: manager,
      body: {
        billingMode: 'DIRECT_PAYMENT', items: [{ serviceId: shirt.id, quantity: 1 }],
        containerId: zzzContainerId, paymentCurrency: 'ZZZ', tenderedAmount: 7
      }
    });
    assert.equal(staleRefused.status, 409, JSON.stringify(staleRefused.json));
    assert.match(String(staleRefused.json.message || ''), /قديم/);
    const staleOk = await api('/api/laundry/orders', {
      method: 'POST', token: manager,
      body: {
        billingMode: 'DIRECT_PAYMENT', items: [{ serviceId: shirt.id, quantity: 1 }],
        containerId: zzzContainerId, paymentCurrency: 'ZZZ', tenderedAmount: 7, staleRateConfirmed: true
      }
    });
    assert.equal(staleOk.status, 201, JSON.stringify(staleOk.json));
    assert.equal(staleOk.json.payment.originalAmount, 6.5, '65 EGP at stale 10 = 6.5 ZZZ');
    assert.equal(staleOk.json.payment.changeBaseAmount, 5);
    const staleRow = await db.prepare('SELECT * FROM laundry_orders WHERE id = ?').get(staleOk.json.orderId) as any;
    assert.ok(Number(staleRow.pay_exchange_rate_stale) === 1 || staleRow.pay_exchange_rate_stale === true);

    // ===== 13. Reports split currencies, base total alongside =====
    const mgr = await api('/api/fb/manager', { token: manager });
    assert.equal(mgr.status, 200, JSON.stringify(mgr.json).slice(0, 200));
    const usdFlow = (mgr.json.currencyFlow?.currencies || []).find((c: any) => c.currency === 'USD');
    assert.ok(usdFlow, 'manager USD flow row');
    assert.ok(Number(usdFlow.originalTotal) >= 2.4 + 1 + 2.4 + 2.4 + 2.4, `USD originals summed in USD: ${usdFlow.originalTotal}`);
    assert.ok(Number(mgr.json.currencyFlow.baseTotal) > 0);
    const treasury = await api('/api/fb/treasury', { token: manager });
    assert.equal(treasury.status, 200);
    assert.ok((treasury.json.currencyFlowToday?.currencies || []).some((c: any) => c.currency === 'USD'));

    // ===== 14. Receptionist without an open shift is refused =====
    const rec = await login('reception');
    const posBefore = Number((await db.prepare('SELECT COUNT(*) AS n FROM pos_orders').get() as { n: number }).n);
    const gatedFb = await api('/api/fb/orders', {
      method: 'POST', token: rec,
      body: {
        orderType: 'WALK_IN', items: [{ menuItemId: coffee.id, quantity: 1 }],
        containerId: usdCash.id, paymentCurrency: 'USD', tenderedAmount: 2
      }
    });
    assert.equal(gatedFb.status, 403, JSON.stringify(gatedFb.json));
    assert.equal(gatedFb.json.error, 'SHIFT_REQUIRED');
    const gatedLaundry = await api('/api/laundry/orders', {
      method: 'POST', token: rec,
      body: {
        billingMode: 'DIRECT_PAYMENT', items: [{ serviceId: shirt.id, quantity: 1 }],
        containerId: usdCash.id, paymentCurrency: 'USD', tenderedAmount: 2
      }
    });
    assert.equal(gatedLaundry.status, 403, JSON.stringify(gatedLaundry.json));
    assert.equal(gatedLaundry.json.error, 'SHIFT_REQUIRED');
    assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM pos_orders').get() as { n: number }).n), posBefore);
  } finally {
    await close();
  }
});
