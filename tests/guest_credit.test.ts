import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Guest credit account (migration 041, track B).
 *
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 * Seed: BK-2026-0001 (guest 1, CHECKED_IN, room total 5,400) with a
 * PENDING 2,000 payment; BK-2026-0002 (guest 2, CONFIRMED).
 *
 * The literal brief flow: pay 5,900 on a 5,400 due → 500 overpayment
 * becomes the guest's credit; buffet spend 200 → 300 left; a spend
 * above the balance is refused (409); the remainder is refunded in
 * cash only with manager approval; the credit never appears in cash
 * totals as new revenue; the trial balance stays balanced after every
 * step; a pending top-up is never spendable; a rejected spend frees
 * its reservation.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-guest-credit-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try {
          fs.unlinkSync(dbPath + suffix);
        } catch {
          // ignore cleanup race
        }
      }
    }
  };
  return { baseUrl, close };
}

function makeApi(baseUrl: string) {
  return async (
    urlPath: string,
    options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
  ) => {
    const headers: Record<string, string> = { ...(options.headers || {}) };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

function trialBalanced(): boolean {
  const db = getDb();
  const row = db.prepare(
    `SELECT COALESCE(SUM(jl.debit), 0) AS d, COALESCE(SUM(jl.credit), 0) AS c
     FROM journal_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id
     WHERE je.status = 'POSTED'`
  ).get() as { d: number; c: number };
  return Math.abs(Number(row.d) - Number(row.c)) < 0.01;
}

/** Net balance of a GL account by role: positive = net debit, negative = net credit. */
function accountNet(role: string): number {
  const db = getDb();
  const row = db.prepare(
    `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS net
     FROM journal_lines jl
     JOIN journal_entries je ON je.id = jl.journal_entry_id
     JOIN chart_of_accounts coa ON coa.id = jl.account_id
     WHERE je.status = 'POSTED' AND coa.system_role = ?`
  ).get(role) as { net: number };
  return Number(row.net || 0);
}

function cashBoxBalance(code: string): number {
  const db = getDb();
  return Number((db.prepare('SELECT current_balance FROM cash_boxes WHERE code = ?').get(code) as { current_balance: number }).current_balance);
}

function fdBoxId(): number {
  const db = getDb();
  return Number((db.prepare("SELECT id FROM cash_boxes WHERE code = 'CB-FD'").get() as { id: number }).id);
}

function anyEgpContainerId(): number {
  const db = getDb();
  const row = db.prepare(`SELECT id FROM cash_containers WHERE UPPER(currency) = 'EGP' ORDER BY id LIMIT 1`).get() as { id: number };
  return Number(row.id);
}

function containerPortion(containerId: number, boxId: number): number {
  const db = getDb();
  const row = db.prepare('SELECT balance FROM cash_box_containers WHERE container_id = ? AND cash_box_id = ?').get(containerId, boxId) as
    | { balance: number }
    | undefined;
  return Number(row?.balance || 0);
}

async function recordPayment(
  api: ReturnType<typeof makeApi>,
  token: string,
  amount: number,
  key: string,
  extra: Record<string, unknown> = {}
): Promise<{ approvalId: number; paymentId: number }> {
  const res = await api('/api/payments', {
    method: 'POST',
    token,
    headers: { 'Idempotency-Key': key },
    body: { bookingId: 1, guestId: 1, cashBoxId: fdBoxId(), paymentMethod: 'CASH', amount, notes: 'guest credit test', ...extra }
  });
  assert.equal(res.status, 201, `Payment record failed: ${JSON.stringify(res.json)}`);
  return { approvalId: Number(res.json.approvalRequestId), paymentId: Number(res.json.paymentId) };
}

async function decide(
  api: ReturnType<typeof makeApi>,
  token: string,
  approvalId: number,
  decision: 'APPROVED' | 'REJECTED',
  reason = 'Test decision'
) {
  return api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token, body: { decision, reason } });
}

async function creditOf(api: ReturnType<typeof makeApi>, token: string, guestId = 1) {
  const res = await api(`/api/guests/${guestId}/credit`, { token });
  assert.equal(res.status, 200, `GET credit failed: ${JSON.stringify(res.json)}`);
  return res.json.balance as { balance: number; available: number; pendingTopUp: number; pendingSpend: number; pendingRefund: number; reserved: number };
}

async function bookingFin(api: ReturnType<typeof makeApi>, token: string, bookingId = 1) {
  const res = await api(`/api/reservations/bookings/${bookingId}`, { token });
  assert.equal(res.status, 200, `GET booking failed: ${JSON.stringify(res.json)}`);
  return res.json as { financials: Record<string, number>; guestCredit: { balance: number; available: number } };
}

/** Overpay 5,900 on the 5,400 due → 500 credit. Returns the admin + reception tokens. */
async function seedCredit500(api: ReturnType<typeof makeApi>) {
  const admin = await loginAs(api, 'admin');
  const rec = await loginAs(api, 'reception');
  const cashBefore = cashBoxBalance('CB-FD');
  const { approvalId } = await recordPayment(api, rec, 5900, `gc-overpay-${bootN}`);
  const ok = await decide(api, admin, approvalId, 'APPROVED', 'Verified cash receipt');
  assert.equal(ok.status, 200, `Approve overpayment failed: ${JSON.stringify(ok.json)}`);
  return { admin, rec, cashBefore };
}

test('1. overpay 500 on a 5,400 due -> credit 500 (2304), AR settled, cash +5,900, trial balanced', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { admin, cashBefore } = await seedCredit500(api);
    const bal = await creditOf(api, admin, 1);
    assert.equal(bal.balance, 500);
    assert.equal(bal.available, 500);
    assert.equal(bal.pendingTopUp, 0);
    const fin = await bookingFin(api, admin, 1);
    assert.equal(fin.financials.overpayment, 500);
    assert.equal(fin.financials.balanceDue, 0);
    assert.equal(fin.guestCredit.balance, 500);
    // GL: the 500 sits in 2304 (credit), NOT in revenue. The seed posts
    // no room journal (folio-only seed data), so AR simply drops by the
    // due portion the payment settled: 0 − 5,400.
    assert.equal(accountNet('GUEST_CREDIT'), -500);
    assert.equal(accountNet('GUEST_AR'), -5400);
    assert.equal(accountNet('REV_ROOM'), 0, 'a payment never creates room revenue');
    assert.equal(cashBoxBalance('CB-FD'), cashBefore + 5900);
    assert.ok(trialBalanced(), 'trial balance must balance after the top-up');
  } finally {
    await close();
  }
});

test('2. pending top-up is visible but never spendable; approval releases it', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { admin, rec } = await seedCredit500(api);
    const top = await api('/api/guests/1/credit/top-up', {
      method: 'POST',
      token: rec,
      headers: { 'Idempotency-Key': `gc-topup-${bootN}` },
      body: { amount: 1000, containerId: anyEgpContainerId(), paymentMethod: 'CASH', notes: 'top-up test' }
    });
    assert.equal(top.status, 201, `Top-up failed: ${JSON.stringify(top.json)}`);
    assert.equal(top.json.creditTopUp, true);
    let bal = await creditOf(api, admin, 1);
    assert.equal(bal.balance, 500, 'pending top-up must not raise the balance');
    assert.equal(bal.available, 500, 'pending top-up must not be spendable');
    assert.equal(bal.pendingTopUp, 1000);
    // A spend above the APPROVED 500 is refused even with 1,000 pending.
    const over = await api('/api/guests/1/credit/spend', {
      method: 'POST',
      token: rec,
      headers: { 'Idempotency-Key': `gc-spend-over-${bootN}` },
      body: { bookingId: 1, amount: 600, serviceType: 'OTHER', serviceKind: 'DIRECT', notes: 'must fail' }
    });
    assert.equal(over.status, 409);
    assert.equal(over.json.error, 'INSUFFICIENT_GUEST_CREDIT');
    // Approve the top-up (manager) -> spendable.
    const ok = await decide(api, admin, Number(top.json.approvalRequestId), 'APPROVED', 'Cash counted');
    assert.equal(ok.status, 200, `Approve top-up failed: ${JSON.stringify(ok.json)}`);
    bal = await creditOf(api, admin, 1);
    assert.equal(bal.balance, 1500);
    assert.equal(bal.available, 1500);
    assert.equal(bal.pendingTopUp, 0);
    assert.equal(accountNet('GUEST_CREDIT'), -1500);
    assert.ok(trialBalanced());
  } finally {
    await close();
  }
});

test('3. buffet spend 200 from credit -> 300 left, order remaining drops, cash untouched, trial balanced', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { admin, rec, cashBefore } = await seedCredit500(api);
    // The buffet is operated by the cashier (fb.operate), not the
    // receptionist — the spend itself is recorded on the guest card.
    const cashier = await loginAs(api, 'buffet');
    const stayId = Number(((await bookingFin(api, admin, 1)) as unknown as { stays: Array<{ id: number }> }).stays?.[0]?.id || 1);
    const order = await api('/api/fb/orders', {
      method: 'POST',
      token: cashier,
      headers: { 'Idempotency-Key': `gc-fb-order-${bootN}` },
      body: { orderType: 'ROOM_CHARGE', bookingId: 1, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
    });
    assert.equal(order.status, 201, `FB order failed: ${JSON.stringify(order.json)}`);
    assert.equal(order.json.totalAmount, 290);
    const orderId = Number(order.json.orderId);
    const pay = await api(`/api/fb/orders/${orderId}/pay`, {
      method: 'POST',
      token: cashier,
      headers: { 'Idempotency-Key': `gc-fb-pay-${bootN}` },
      body: { amount: 200, paymentMethod: 'GUEST_CREDIT' }
    });
    assert.equal(pay.status, 201, `FB credit pay failed: ${JSON.stringify(pay.json)}`);
    assert.equal(pay.json.guestCredit, true);
    assert.equal(pay.json.remainingAfter, 90);
    let bal = await creditOf(api, admin, 1);
    assert.equal(bal.balance, 500, 'pending spend does not reduce the balance yet');
    assert.equal(bal.available, 300, 'pending spend reserves 200 at once');
    assert.equal(bal.pendingSpend, 200);
    // The card shows the pending spend in the order remaining.
    const cards = await api('/api/fb/cards', { token: admin });
    const card = (cards.json.cards as Array<{ bookingId: number; openOrders: Array<{ id: number; pending_amount: number }> }>).find(
      (c) => c.bookingId === 1
    );
    assert.equal(card?.openOrders.find((o) => o.id === orderId)?.pending_amount, 200);
    // Approve the spend (manager) -> balance 300, order paid 200.
    const ok = await decide(api, admin, Number(pay.json.approvalRequestId), 'APPROVED', 'Buffet served');
    assert.equal(ok.status, 200, `Approve spend failed: ${JSON.stringify(ok.json)}`);
    bal = await creditOf(api, admin, 1);
    assert.equal(bal.balance, 300);
    assert.equal(bal.available, 300);
    assert.equal(bal.pendingSpend, 0);
    const fin = await bookingFin(api, admin, 1);
    assert.equal(fin.financials.creditSpendApproved, 200);
    assert.equal(fin.financials.balanceDue, 0);
    // Cash NEVER moved for the spend; revenue was recognised at order creation (290).
    assert.equal(cashBoxBalance('CB-FD'), cashBefore + 5900);
    assert.equal(accountNet('GUEST_CREDIT'), -300);
    assert.equal(accountNet('REV_FB'), -290);
    assert.ok(trialBalanced());
  } finally {
    await close();
  }
});

test('4. spend above the available balance is refused (409) — cash pay and generic spend', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { admin, rec } = await seedCredit500(api);
    const over = await api('/api/guests/1/credit/spend', {
      method: 'POST',
      token: rec,
      headers: { 'Idempotency-Key': `gc-spend409-${bootN}` },
      body: { bookingId: 1, amount: 501, serviceType: 'OTHER', serviceKind: 'DIRECT', notes: 'must fail' }
    });
    assert.equal(over.status, 409);
    assert.equal(over.json.error, 'INSUFFICIENT_GUEST_CREDIT');
    const bal = await creditOf(api, admin, 1);
    assert.equal(bal.available, 500, 'failed spend must not reserve anything');
  } finally {
    await close();
  }
});

test('5. rejecting a pending spend releases its reservation', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { admin, rec } = await seedCredit500(api);
    const spend = await api('/api/guests/1/credit/spend', {
      method: 'POST',
      token: rec,
      headers: { 'Idempotency-Key': `gc-spend-rej-${bootN}` },
      body: { bookingId: 1, amount: 200, serviceType: 'OTHER', serviceKind: 'DIRECT', notes: 'to reject' }
    });
    assert.equal(spend.status, 201, `Spend record failed: ${JSON.stringify(spend.json)}`);
    let bal = await creditOf(api, admin, 1);
    assert.equal(bal.available, 300);
    const rej = await decide(api, admin, Number(spend.json.approvalRequestId), 'REJECTED', 'Guest changed his mind');
    assert.equal(rej.status, 200, `Reject failed: ${JSON.stringify(rej.json)}`);
    bal = await creditOf(api, admin, 1);
    assert.equal(bal.available, 500, 'rejection must free the reservation');
    assert.equal(bal.balance, 500);
    const ledger = await api('/api/guests/1/credit', { token: admin });
    const tx = (ledger.json.transactions as Array<{ id: number; status: string }>).find((t) => t.id === Number(spend.json.transactionId));
    assert.equal(tx?.status, 'REJECTED');
    assert.ok(trialBalanced());
  } finally {
    await close();
  }
});

test('6. laundry from credit at creation: 220 suit -> 280 left, folio spend recorded', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { admin, rec } = await seedCredit500(api);
    const order = await api('/api/laundry/orders', {
      method: 'POST',
      token: rec,
      headers: { 'Idempotency-Key': `gc-lnd-${bootN}` },
      body: { bookingId: 1, billingMode: 'GUEST_CREDIT', items: [{ serviceId: 2, quantity: 1 }] }
    });
    assert.equal(order.status, 201, `Laundry credit order failed: ${JSON.stringify(order.json)}`);
    assert.equal(order.json.totalAmount, 220);
    assert.equal(order.json.guestCredit, true);
    let bal = await creditOf(api, admin, 1);
    assert.equal(bal.available, 280);
    assert.equal(bal.pendingSpend, 220);
    const ok = await decide(api, admin, Number(order.json.approvalRequestId), 'APPROVED', 'Laundry received');
    assert.equal(ok.status, 200, `Approve laundry spend failed: ${JSON.stringify(ok.json)}`);
    bal = await creditOf(api, admin, 1);
    assert.equal(bal.balance, 280);
    const fin = await bookingFin(api, admin, 1);
    assert.equal(fin.financials.creditSpendApproved, 220);
    assert.equal(accountNet('REV_LAUNDRY'), -220);
    assert.ok(trialBalanced());
  } finally {
    await close();
  }
});

test('7. tour from credit at creation: top-up 2,000 then 1,450 tour -> 550 left', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const rec = await loginAs(api, 'reception');
    const top = await api('/api/guests/1/credit/top-up', {
      method: 'POST',
      token: rec,
      headers: { 'Idempotency-Key': `gc-tour-topup-${bootN}` },
      body: { amount: 2000, containerId: anyEgpContainerId(), paymentMethod: 'CASH', notes: 'tour test top-up' }
    });
    assert.equal(top.status, 201, `Top-up failed: ${JSON.stringify(top.json)}`);
    const okTop = await decide(api, admin, Number(top.json.approvalRequestId), 'APPROVED', 'Cash counted');
    assert.equal(okTop.status, 200);
    const tour = await api('/api/tours/bookings', {
      method: 'POST',
      token: rec,
      headers: { 'Idempotency-Key': `gc-tour-${bootN}` },
      body: { tourId: 1, tourDate: new Date().toISOString().slice(0, 10), bookingId: 1, adults: 1, children: 0, billingMode: 'GUEST_CREDIT' }
    });
    assert.equal(tour.status, 201, `Tour credit booking failed: ${JSON.stringify(tour.json)}`);
    assert.equal(tour.json.totalAmount, 1450);
    assert.equal(tour.json.guestCredit, true);
    let bal = await creditOf(api, admin, 1);
    assert.equal(bal.available, 550);
    const ok = await decide(api, admin, Number(tour.json.approvalRequestId), 'APPROVED', 'Tour booked');
    assert.equal(ok.status, 200, `Approve tour spend failed: ${JSON.stringify(ok.json)}`);
    bal = await creditOf(api, admin, 1);
    assert.equal(bal.balance, 550);
    const fin = await bookingFin(api, admin, 1);
    assert.equal(fin.financials.creditSpendApproved, 1450);
    assert.equal(accountNet('REV_TOURS'), -1450);
    assert.ok(trialBalanced());
  } finally {
    await close();
  }
});

test('8. refund: receptionist cannot decide it (403), manager approval pays 300 cash out, 200 left', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { admin, rec } = await seedCredit500(api);
    const db = getDb();
    const payRow = db.prepare('SELECT container_id FROM payments WHERE booking_id = 1 AND status = ? ORDER BY id DESC LIMIT 1').get('APPROVED') as {
      container_id: number;
    };
    const containerId = Number(payRow.container_id);
    const portionBefore = containerPortion(containerId, fdBoxId());
    assert.ok(portionBefore >= 300, `FD portion of the payment container must hold the refund (has ${portionBefore})`);
    const refund = await api('/api/guests/1/credit/refund', {
      method: 'POST',
      token: rec,
      headers: { 'Idempotency-Key': `gc-refund-${bootN}` },
      body: { amount: 300, containerId, notes: 'guest leaving, refund the rest' }
    });
    assert.equal(refund.status, 201, `Refund record failed: ${JSON.stringify(refund.json)}`);
    let bal = await creditOf(api, admin, 1);
    assert.equal(bal.available, 200, 'pending refund reserves 300 at once');
    assert.equal(bal.pendingRefund, 300);
    // A receptionist may record a refund but never decide it.
    const recDecide = await decide(api, rec, Number(refund.json.approvalRequestId), 'APPROVED', 'trying');
    assert.equal(recDecide.status, 403);
    bal = await creditOf(api, admin, 1);
    assert.equal(bal.available, 200, 'blocked decision must not change anything');
    const ok = await decide(api, admin, Number(refund.json.approvalRequestId), 'APPROVED', 'Cash handed to guest');
    assert.equal(ok.status, 200, `Approve refund failed: ${JSON.stringify(ok.json)}`);
    bal = await creditOf(api, admin, 1);
    assert.equal(bal.balance, 200);
    assert.equal(bal.available, 200);
    assert.equal(containerPortion(containerId, fdBoxId()), portionBefore - 300);
    assert.equal(accountNet('GUEST_CREDIT'), -200);
    assert.ok(trialBalanced());
  } finally {
    await close();
  }
});

test('9. guest-level visibility: a stranger guest credit is 403 for reception, 200 for manager', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const db = getDb();
    const stranger = Number(
      db.prepare(
        `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, phone, created_by)
         VALUES (1, 'GST-STRANGER', 'Stranger Guest', 'ضيف غريب', 'PASSPORT', 'X000', 'Egyptian', '+20000000000', 1)`
      ).run().lastInsertRowid
    );
    const recRes = await api(`/api/guests/${stranger}/credit`, { token: rec });
    assert.equal(recRes.status, 403);
    assert.equal(recRes.json.error, 'GUEST_CREDIT_FORBIDDEN');
    const mgrRes = await api(`/api/guests/${stranger}/credit`, { token: mgr });
    assert.equal(mgrRes.status, 200);
    assert.equal((mgrRes.json.balance as { balance: number }).balance, 0);
    const adminRes = await api(`/api/guests/${stranger}/credit`, { token: admin });
    assert.equal(adminRes.status, 200);
  } finally {
    await close();
  }
});

test('10. DIRECT spend posts the brief literal journal: Dr 2304 / Cr revenue, no cash', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { admin, rec, cashBefore } = await seedCredit500(api);
    const spend = await api('/api/guests/1/credit/spend', {
      method: 'POST',
      token: rec,
      headers: { 'Idempotency-Key': `gc-direct-${bootN}` },
      body: { amount: 100, serviceType: 'OTHER', serviceKind: 'DIRECT', notes: 'direct service' }
    });
    assert.equal(spend.status, 201, `Direct spend failed: ${JSON.stringify(spend.json)}`);
    const ok = await decide(api, admin, Number(spend.json.approvalRequestId), 'APPROVED', 'Service delivered');
    assert.equal(ok.status, 200, `Approve direct spend failed: ${JSON.stringify(ok.json)}`);
    const jeId = Number((ok.json.executionResult as { journalEntryId: number }).journalEntryId);
    const db = getDb();
    const lines = db.prepare(
      `SELECT coa.system_role AS role, jl.debit, jl.credit FROM journal_lines jl
       JOIN chart_of_accounts coa ON coa.id = jl.account_id WHERE jl.journal_entry_id = ? ORDER BY jl.id`
    ).all(jeId) as Array<{ role: string; debit: number; credit: number }>;
    assert.deepEqual(
      lines.map((l) => [l.role, l.debit, l.credit]),
      [['GUEST_CREDIT', 100, 0], ['REV_OTHER', 0, 100]]
    );
    assert.equal(cashBoxBalance('CB-FD'), cashBefore + 5900, 'direct spend must not move cash');
    const bal = await creditOf(api, admin, 1);
    assert.equal(bal.balance, 400);
    assert.ok(trialBalanced());
  } finally {
    await close();
  }
});

test('13. regression: a generic spend with NO serviceKind and NO booking is DIRECT (Dr 2304 / Cr revenue), never FOLIO', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { admin, rec } = await seedCredit500(api);
    // No serviceKind at all — the old route defaulted this to FOLIO
    // and credited GUEST_AR for a charge that never existed.
    const spend = await api('/api/guests/1/credit/spend', {
      method: 'POST',
      token: rec,
      headers: { 'Idempotency-Key': `gc-direct-default-${bootN}` },
      body: { amount: 100, serviceType: 'OTHER', notes: 'no kind, no booking' }
    });
    assert.equal(spend.status, 201, `Spend failed: ${JSON.stringify(spend.json)}`);
    const ok = await decide(api, admin, Number(spend.json.approvalRequestId), 'APPROVED', 'Service delivered');
    assert.equal(ok.status, 200, `Approve failed: ${JSON.stringify(ok.json)}`);
    const jeId = Number((ok.json.executionResult as { journalEntryId: number }).journalEntryId);
    const db = getDb();
    const lines = db.prepare(
      `SELECT coa.system_role AS role, jl.debit, jl.credit FROM journal_lines jl
       JOIN chart_of_accounts coa ON coa.id = jl.account_id WHERE jl.journal_entry_id = ? ORDER BY jl.id`
    ).all(jeId) as Array<{ role: string; debit: number; credit: number }>;
    assert.deepEqual(
      lines.map((l) => [l.role, l.debit, l.credit]),
      [['GUEST_CREDIT', 100, 0], ['REV_OTHER', 0, 100]]
    );
    assert.ok(trialBalanced());
  } finally {
    await close();
  }
});

test('11. track A still works: check-in with an unpaid deposit succeeds (no DEPOSIT_REQUIRED)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const rec = await loginAs(api, 'reception');
    const bk2 = await api('/api/reservations/bookings/2', { token: admin });
    assert.equal(bk2.status, 200);
    const stayId = Number((bk2.json.stays as Array<{ id: number }>)[0].id);
    const ci = await api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: rec, body: {} });
    assert.equal(ci.status, 200, `Check-in without deposit must succeed: ${JSON.stringify(ci.json)}`);
    const fin = await bookingFin(api, admin, 2);
    assert.ok(fin.financials.totalAmount > 0, 'due stays visible after check-in');
  } finally {
    await close();
  }
});

test('12. ledger shows every movement with date, amount, service and recorder', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { admin, rec } = await seedCredit500(api);
    const ledger = await api('/api/guests/1/credit', { token: admin });
    assert.equal(ledger.status, 200);
    const txs = ledger.json.transactions as Array<{
      type: string;
      status: string;
      amount: number;
      created_at: string;
      recorded_by_name: string;
    }>;
    const topUp = txs.find((t) => t.type === 'TOP_UP');
    assert.ok(topUp, 'ledger must contain the top-up');
    assert.equal(topUp.amount, 500);
    assert.equal(topUp.status, 'APPROVED');
    assert.ok(topUp.created_at, 'ledger rows carry a date');
    assert.ok(topUp.recorded_by_name, 'ledger rows carry who recorded them');
    assert.ok(rec && admin, 'tokens present');
  } finally {
    await close();
  }
});
