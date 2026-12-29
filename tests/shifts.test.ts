import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Shifts acceptance tests (plan ~/workspace/reservations/plan-shifts-build.md §5).
 * Every test boots its own FRESH-SEED app+DB (seed baseline: shared cash
 * CB-MAIN 100,000 / CB-FD 18,000 / CB-FB 5,000; InstaPay MAIN 20,000;
 * Vodafone MAIN 10,000; bank MAIN 350,000; grand total 503,000).
 * Base currency EGP. All amounts EGP unless stated.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-shifts-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  // Backdate every seed row: seed inserts run in the same second the
  // test opens its shift, and the envelope window is second-precision
  // [opened_at, closed_at] — without this the seed sample payment /
  // funding transactions would randomly fall inside the window.
  {
    const db = getDb();
    db.prepare(`UPDATE payments SET created_at = datetime('now', '-1 hour')`).run();
    db.prepare(`UPDATE cash_container_transactions SET created_at = datetime('now', '-1 hour')`).run();
    db.prepare(`UPDATE journal_entries SET created_at = datetime('now', '-1 hour')`).run();
  }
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
    if (options.body instanceof FormData) {
      body = options.body;
    } else if (options.body !== undefined) {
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
  return String(res.json.token);
}

interface Ctx {
  api: ReturnType<typeof makeApi>;
  rec: string;
  rec2: string;
  mgr: string;
  admin: string;
  fdMgr: string;
  containers: Record<string, { id: number; code: string; kind: string; currency: string }>;
  fdBoxId: number;
  fbBoxId: number;
  mainBoxId: number;
  today: string;
}

async function setupCtx(baseUrl: string): Promise<Ctx> {
  const api = makeApi(baseUrl);
  const rec = await loginAs(api, 'reception');
  const rec2 = await loginAs(api, 'fd_manager');
  const mgr = await loginAs(api, 'manager');
  const admin = await loginAs(api, 'admin');
  const fdMgr = rec2;
  const contRes = await api('/api/cash/containers', { token: mgr });
  assert.equal(contRes.status, 200);
  const containers: Ctx['containers'] = {};
  for (const c of contRes.json.containers as Array<{ id: number; code: string; kind: string; currency: string }>) {
    containers[c.code] = { id: c.id, code: c.code, kind: c.kind, currency: c.currency };
  }
  const boxRes = await api('/api/cash/boxes', { token: mgr });
  assert.equal(boxRes.status, 200);
  const boxes = boxRes.json.boxes as Array<{ id: number; code: string }>;
  const fdBoxId = Number(boxes.find((b) => b.code === 'CB-FD')?.id);
  const fbBoxId = Number(boxes.find((b) => b.code === 'CB-FB')?.id);
  const mainBoxId = Number(boxes.find((b) => b.code === 'CB-MAIN')?.id);
  assert.ok(fdBoxId > 0 && fbBoxId > 0 && mainBoxId > 0, 'Seed boxes missing');
  return { api, rec, rec2, mgr, admin, fdMgr, containers, fdBoxId, fbBoxId, mainBoxId, today: new Date().toISOString().slice(0, 10) };
}

async function makeBooking(ctx: Ctx): Promise<{ bookingId: number; stayId: number }> {
  const avail = await ctx.api('/api/reservations/availability?checkInDate=2026-12-10&checkOutDate=2026-12-13', { token: ctx.rec });
  assert.equal(avail.status, 200);
  const rooms = avail.json.rooms as Array<{ id: number; room_number: string }>;
  assert.ok(rooms.length > 0, 'No rooms available for the test booking');
  const room = rooms[Math.floor(Math.random() * rooms.length)];
  const bk = await ctx.api('/api/reservations/bookings', {
    method: 'POST',
    token: ctx.rec,
    body: { primaryGuestId: 1, stays: [{ roomId: room.id, checkInDate: '2026-12-10', checkOutDate: '2026-12-13', adults: 1, guestIds: [1] }] }
  });
  assert.equal(bk.status, 201, `Booking failed: ${JSON.stringify(bk.json)}`);
  const stays = bk.json.stays as Array<{ id: number }>;
  return { bookingId: Number(bk.json.bookingId), stayId: Number(stays[0].id) };
}

async function pay(
  ctx: Ctx,
  token: string,
  opts: {
    bookingId: number;
    containerCode: string;
    cashBoxId?: number;
    method: string;
    amount: number;
    reference?: string;
    proofPhotoPath?: string;
    direction?: string;
  }
) {
  const c = ctx.containers[opts.containerCode];
  assert.ok(c, `Unknown container ${opts.containerCode}`);
  return ctx.api('/api/payments', {
    method: 'POST',
    token,
    body: {
      bookingId: opts.bookingId,
      containerId: c.id,
      cashBoxId: opts.cashBoxId ?? ctx.fdBoxId,
      paymentMethod: opts.method,
      currency: 'EGP',
      originalAmount: opts.amount,
      amount: opts.amount,
      direction: opts.direction || 'INBOUND',
      gatewayReference: opts.reference || '',
      proofPhotoPath: opts.proofPhotoPath || ''
    }
  });
}

async function uploadProof(ctx: Ctx): Promise<string> {
  // Minimal valid 1x1 PNG (a WhatsApp screenshot stands in for the real
  // paste in the browser test; the server only checks image/*).
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const fd = new FormData();
  fd.append('file', new Blob([png], { type: 'image/png' }), 'whatsapp-screenshot.png');
  const res = await ctx.api('/api/payments/proofs', { method: 'POST', token: ctx.rec, body: fd });
  assert.equal(res.status, 201, `Proof upload failed: ${JSON.stringify(res.json)}`);
  return String(res.json.path);
}

async function recordExpense(ctx: Ctx, amount: number): Promise<number> {
  const cats = await ctx.api('/api/expenses/categories', { token: ctx.rec });
  assert.equal(cats.status, 200);
  const cat = (cats.json.categories as Array<{ id: number; section: string; name_ar: string }>).find(
    (c) => c.section === 'OPERATIONS'
  );
  assert.ok(cat, 'No OPERATIONS expense category');
  const res = await ctx.api('/api/expenses', {
    method: 'POST',
    token: ctx.rec,
    body: {
      section: 'OPERATIONS',
      categoryId: cat.id,
      amount,
      containerId: ctx.containers['CNT-CB-FB'].id,
      payee: 'سباك الحي',
      date: ctx.today,
      noReceiptReason: 'إصلاح عاجل بدون إيصال مكتوب'
    }
  });
  assert.equal(res.status, 201, `Expense failed: ${JSON.stringify(res.json)}`);
  return Number((res.json.expense as { id: number }).id);
}

async function portion(ctx: Ctx, containerCode: string, boxCode: string): Promise<number> {
  const res = await ctx.api('/api/cash/containers', { token: ctx.mgr });
  assert.equal(res.status, 200);
  const c = (res.json.containers as Array<{ code: string; portions: Array<{ box_code: string; balance: number }> }>).find(
    (x) => x.code === containerCode
  );
  assert.ok(c, `Container ${containerCode} missing`);
  return Number(c.portions.find((p) => p.box_code === boxCode)?.balance ?? 0);
}

async function trialBalanced(ctx: Ctx): Promise<boolean> {
  const tb = await ctx.api('/api/accounting/trial-balance', { token: ctx.mgr });
  assert.equal(tb.status, 200, `Trial balance failed: ${JSON.stringify(tb.json)}`);
  return Boolean((tb.json.totals as { is_balanced: boolean }).is_balanced);
}

async function openShift(ctx: Ctx, token: string, counted = 18000) {
  const res = await ctx.api('/api/shifts/open', {
    method: 'POST',
    token,
    body: { shiftName: 'MORNING', openingCashCounted: counted }
  });
  assert.equal(res.status, 201, `Open shift failed: ${JSON.stringify(res.json)}`);
  return res.json.shift as { id: number; shift_number: string; opening_cash_system: number };
}

async function closeShift(ctx: Ctx, token: string, id: number, counted: number, ledgerNotes?: string) {
  const res = await ctx.api(`/api/shifts/${id}/close`, {
    method: 'POST',
    token,
    body: { countedCash: counted, ledgerNotes }
  });
  assert.equal(res.status, 200, `Close shift failed: ${JSON.stringify(res.json)}`);
  return res.json as { shift: Record<string, unknown>; envelope: Record<string, unknown> };
}

async function receiveShift(ctx: Ctx, token: string, id: number, body: Record<string, unknown> = {}) {
  return ctx.api(`/api/shifts/${id}/receive`, { method: 'POST', token, body });
}

async function envelope(ctx: Ctx, token: string, id: number) {
  const res = await ctx.api(`/api/shifts/${id}`, { token });
  assert.equal(res.status, 200, `Envelope failed: ${JSON.stringify(res.json)}`);
  return res.json as {
    shift: Record<string, unknown>;
    breakdown: { buckets: Array<Record<string, unknown>> };
    operations: Array<Record<string, unknown>>;
    ledgerUnmatched: number;
    paySequenceGap: { hasGap: boolean; missing: string[] };
  };
}

const bucket = (env: Awaited<ReturnType<typeof envelope>>, key: string) =>
  (env.breakdown.buckets as Array<Record<string, unknown>>).find((b) => b.key === key);

test('S1 — happy path, bulk receive (planted numbers)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    // Seed baseline: FD shared cash 18,000.
    assert.equal(await portion(ctx, 'CNT-CB-FB', 'CB-FD'), 18000);
    assert.equal(await portion(ctx, 'CNT-CB-INSTAPAY', 'CB-MAIN'), 20000);
    assert.equal(await portion(ctx, 'CNT-CB-VODACASH', 'CB-MAIN'), 10000);
    assert.equal(await trialBalanced(ctx), true);

    const shift = await openShift(ctx, ctx.rec, 18000);
    assert.equal(shift.opening_cash_system, 18000);
    // Second open shift → 409.
    const dup = await ctx.api('/api/shifts/open', {
      method: 'POST',
      token: ctx.rec,
      body: { shiftName: 'EVENING', openingCashCounted: 0 }
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error, 'SHIFT_ALREADY_OPEN');

    const proof1 = await uploadProof(ctx);
    const proof2 = await uploadProof(ctx);
    const bkA = await makeBooking(ctx);
    const bkB = await makeBooking(ctx);
    const bkC = await makeBooking(ctx);
    const bkD = await makeBooking(ctx);
    const bkE = await makeBooking(ctx);

    // P1 cash 2,000 · P2 InstaPay 3,500 · P3 Vodafone 1,000 ·
    // P4 cash 250 · P5 expense cash 300 OUT · P6 cash 500 (R2).
    const p1 = await pay(ctx, ctx.rec, { bookingId: bkA.bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 2000 });
    assert.equal(p1.status, 201, JSON.stringify(p1.json));
    assert.equal(p1.json.status, 'PENDING_APPROVAL');
    const p2 = await pay(ctx, ctx.rec, { bookingId: bkB.bookingId, containerCode: 'CNT-CB-INSTAPAY', method: 'WALLET', amount: 3500, reference: 'INST-123456', proofPhotoPath: proof1 });
    assert.equal(p2.status, 201, JSON.stringify(p2.json));
    const p3 = await pay(ctx, ctx.rec, { bookingId: bkC.bookingId, containerCode: 'CNT-CB-VODACASH', method: 'WALLET', amount: 1000, reference: 'VF-987654', proofPhotoPath: proof2 });
    assert.equal(p3.status, 201, JSON.stringify(p3.json));
    const p4 = await pay(ctx, ctx.rec, { bookingId: bkD.bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 250 });
    assert.equal(p4.status, 201, JSON.stringify(p4.json));
    const expId = await recordExpense(ctx, 300);
    assert.ok(expId > 0);
    const p6 = await pay(ctx, ctx.rec2, { bookingId: bkE.bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 500 });
    assert.equal(p6.status, 201, JSON.stringify(p6.json));

    // A buffet payment (FB box) recorded in the same window must NOT
    // enter the FD envelope — and must NOT fake a PAY-sequence gap.
    const fbPay = await pay(ctx, ctx.rec, { bookingId: bkA.bookingId, containerCode: 'CNT-CB-FB', cashBoxId: ctx.fbBoxId, method: 'CASH', amount: 100 });
    assert.equal(fbPay.status, 201, JSON.stringify(fbPay.json));

    // Pending never reduces a due and never moves a balance.
    const finA = await ctx.api(`/api/reservations/bookings/${bkA.bookingId}/financials`, { token: ctx.rec });
    assert.ok(Number((finA.json.financials as { pendingApprovalAmount: number }).pendingApprovalAmount) > 0);
    assert.equal(await portion(ctx, 'CNT-CB-FB', 'CB-FD'), 18000);
    assert.equal(await trialBalanced(ctx), true);

    const closed = await closeShift(ctx, ctx.rec, shift.id, 20450);
    assert.equal(closed.shift.expected_cash, 20450);
    assert.equal(closed.shift.variance, 0);
    const env = await envelope(ctx, ctx.mgr, shift.id);
    assert.equal(env.operations.length, 6, `Expected 6 envelope ops, got ${JSON.stringify(env.operations.map((o) => o.payment_number))}`);
    assert.equal(env.paySequenceGap.hasGap, false);
    assert.equal(Number(bucket(env, 'CASH')?.in), 2750);
    assert.equal(Number(bucket(env, 'CASH')?.out), 300);
    assert.equal(Number(bucket(env, 'CASH')?.net), 2450);
    assert.equal(Number(bucket(env, 'INSTAPAY')?.in), 3500);
    assert.equal(Number(bucket(env, 'WALLET')?.in), 1000);
    // Every op shows who/when/guest/room/amount/method/reference/photo.
    for (const op of env.operations) {
      assert.ok(op.recorded_by_name && op.recorded_by_name !== '—', 'recorded_by_name missing');
      assert.ok(op.recorded_at, 'recorded_at missing');
      assert.ok(Number(op.amount) > 0, 'amount missing');
    }
    const op2 = env.operations.find((o) => o.payment_number === (p2.json as { paymentNumber: string }).paymentNumber);
    assert.equal(op2?.gateway_reference, 'INST-123456');
    assert.ok(String(op2?.proof_photo_path || '').includes('payment-proofs/'));

    // Ledger: tick all 6 → unmatched 0.
    for (const op of env.operations) {
      const tick = await ctx.api(`/api/shifts/${shift.id}/operations/${op.id}/ledger`, {
        method: 'POST',
        token: ctx.mgr,
        body: { matched: true }
      });
      assert.equal(tick.status, 200, JSON.stringify(tick.json));
    }
    const env2 = await envelope(ctx, ctx.mgr, shift.id);
    assert.equal(env2.ledgerUnmatched, 0);

    const recv = await receiveShift(ctx, ctx.mgr, shift.id, {});
    assert.equal(recv.status, 200, JSON.stringify(recv.json));
    assert.equal(recv.json.received, true);
    assert.equal((recv.json.shift as { status: string }).status, 'RECEIVED');
    assert.equal((recv.json.summary as { approved: number }).approved, 6);
    // Receipt numbers sequential (5 payments; the expense approval
    // creates no payment receipt).
    const db = getDb();
    const rcps = db
      .prepare(`SELECT receipt_number FROM payments WHERE receipt_number LIKE 'RCP-%' ORDER BY receipt_number ASC`)
      .all() as Array<{ receipt_number: string }>;
    assert.equal(rcps.length, 5);
    assert.deepEqual(
      rcps.map((r) => r.receipt_number),
      ['RCP-2026-0001', 'RCP-2026-0002', 'RCP-2026-0003', 'RCP-2026-0004', 'RCP-2026-0005']
    );

    // Portions after receive: FD emptied, MAIN topped up.
    assert.equal(await portion(ctx, 'CNT-CB-FB', 'CB-FD'), 0);
    assert.equal(await portion(ctx, 'CNT-CB-FB', 'CB-MAIN'), 120150); // QA 2026-12-24: OPERATIONS expense deducts the ADMIN/MAIN portion, not FD/FB
    assert.equal(await portion(ctx, 'CNT-CB-INSTAPAY', 'CB-FD'), 0);
    assert.equal(await portion(ctx, 'CNT-CB-INSTAPAY', 'CB-MAIN'), 23500);
    assert.equal(await portion(ctx, 'CNT-CB-VODACASH', 'CB-FD'), 0);
    assert.equal(await portion(ctx, 'CNT-CB-VODACASH', 'CB-MAIN'), 11000);
    // The buffet (FB) portion is untouched by the FD receive and by
    // the OPERATIONS expense (QA 2026-12-24 portion fix): seed 5000
    // + 300 buffet payments, expense came out of MAIN instead.
    assert.equal(await portion(ctx, 'CNT-CB-FB', 'CB-FB'), 5300);
    assert.equal(await trialBalanced(ctx), true);

    // Second receive → 409, nothing changes.
    const recv2 = await receiveShift(ctx, ctx.mgr, shift.id, {});
    assert.equal(recv2.status, 409);
    assert.equal(recv2.json.error, 'SHIFT_ALREADY_RECEIVED');
    assert.equal(await portion(ctx, 'CNT-CB-FB', 'CB-MAIN'), 120150); // QA 2026-12-24: OPERATIONS expense deducts the ADMIN/MAIN portion, not FD/FB
  } finally {
    await close();
  }
});

test('S2 — shortage (pocketed cash): variance JE, transfer of counted only', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shift = await openShift(ctx, ctx.rec, 18000);
    const proof = await uploadProof(ctx);
    const bkA = await makeBooking(ctx);
    const bkB = await makeBooking(ctx);
    const bkC = await makeBooking(ctx);
    const bkD = await makeBooking(ctx);
    const bkE = await makeBooking(ctx);
    await pay(ctx, ctx.rec, { bookingId: bkA.bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 2000 });
    await pay(ctx, ctx.rec, { bookingId: bkB.bookingId, containerCode: 'CNT-CB-INSTAPAY', method: 'WALLET', amount: 3500, reference: 'INST-123456', proofPhotoPath: proof });
    await pay(ctx, ctx.rec, { bookingId: bkC.bookingId, containerCode: 'CNT-CB-VODACASH', method: 'WALLET', amount: 1000, reference: 'VF-987654', proofPhotoPath: proof });
    await pay(ctx, ctx.rec, { bookingId: bkD.bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 250 });
    await recordExpense(ctx, 300);
    await pay(ctx, ctx.rec2, { bookingId: bkE.bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 500 });

    const closed = await closeShift(ctx, ctx.rec, shift.id, 19950);
    assert.equal(closed.shift.expected_cash, 20450);
    assert.equal(closed.shift.variance, -500);

    // Receive without a variance reason → 400.
    const noReason = await receiveShift(ctx, ctx.mgr, shift.id, {});
    assert.equal(noReason.status, 400);
    assert.equal(noReason.json.error, 'VARIANCE_REASON_REQUIRED');
    const shortReason = await receiveShift(ctx, ctx.mgr, shift.id, { varianceReason: 'عجز' });
    assert.equal(shortReason.status, 400);

    const recv = await receiveShift(ctx, ctx.mgr, shift.id, { varianceReason: 'عجز 500 — جاري المراجعة مع الاستقبال' });
    assert.equal(recv.status, 200, JSON.stringify(recv.json));
    assert.equal((recv.json.shift as { status: string }).status, 'RECEIVED_WITH_SHORTAGE');
    assert.ok(Number(recv.json.varianceJournalEntryId) > 0);

    // Variance JE: Dr shortage-expense 500 / Cr FD cash container 500.
    const db = getDb();
    const jeId = Number(recv.json.varianceJournalEntryId);
    const lines = db
      .prepare(
        `SELECT coa.system_role AS role, coa.code AS code, jl.debit AS debit, jl.credit AS credit
         FROM journal_lines jl JOIN chart_of_accounts coa ON coa.id = jl.account_id
         WHERE jl.journal_entry_id = ? ORDER BY jl.id ASC`
      )
      .all(jeId) as Array<{ role: string; code: string; debit: number; credit: number }>;
    assert.equal(lines.length, 2);
    assert.equal(lines[0].role, 'CASH_COUNT_SHORTAGE');
    assert.equal(lines[0].debit, 500);
    assert.equal(lines[0].credit, 0);
    assert.equal(lines[1].code, '1103');
    assert.equal(lines[1].debit, 0);
    assert.equal(lines[1].credit, 500);

    // Transfer is the COUNTED cash only; the 500 never reaches MAIN.
    assert.equal(await portion(ctx, 'CNT-CB-FB', 'CB-FD'), 0);
    assert.equal(await portion(ctx, 'CNT-CB-FB', 'CB-MAIN'), 119650); // QA 2026-12-24: see S1 expense-portion fix
    assert.equal(await portion(ctx, 'CNT-CB-FB', 'CB-FB'), 5300); // QA 2026-12-24 portion fix, see S1
    assert.equal(await trialBalanced(ctx), true);
    // CASH_SHORTAGE notification fired (entity_id is a TEXT column —
    // bind the id as a string or SQLite never matches it).
    const notif = db
      .prepare(`SELECT * FROM notifications WHERE category = 'CASH_SHORTAGE' AND entity_id = ?`)
      .get(String(shift.id)) as Record<string, unknown> | undefined;
    assert.ok(notif, 'CASH_SHORTAGE notification missing');
  } finally {
    await close();
  }
});

test('S3 — overage: variance JE the other way, transfer of counted', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shift = await openShift(ctx, ctx.rec, 18000);
    const bkA = await makeBooking(ctx);
    const bkB = await makeBooking(ctx);
    await pay(ctx, ctx.rec, { bookingId: bkA.bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 2000 });
    await pay(ctx, ctx.rec, { bookingId: bkB.bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 500 });
    const closed = await closeShift(ctx, ctx.rec, shift.id, 20600);
    assert.equal(closed.shift.expected_cash, 20500);
    assert.equal(closed.shift.variance, 100);
    const recv = await receiveShift(ctx, ctx.mgr, shift.id, { varianceReason: 'زيادة 100 — مبلغ زائد من نزيل' });
    assert.equal(recv.status, 200, JSON.stringify(recv.json));
    assert.equal((recv.json.shift as { status: string }).status, 'RECEIVED_WITH_OVERAGE');
    const db = getDb();
    const jeId = Number(recv.json.varianceJournalEntryId);
    const lines = db
      .prepare(
        `SELECT coa.system_role AS role, coa.code AS code, jl.debit AS debit, jl.credit AS credit
         FROM journal_lines jl JOIN chart_of_accounts coa ON coa.id = jl.account_id
         WHERE jl.journal_entry_id = ? ORDER BY jl.id ASC`
      )
      .all(jeId) as Array<{ role: string; code: string; debit: number; credit: number }>;
    assert.equal(lines[0].code, '1103');
    assert.equal(lines[0].debit, 100);
    assert.equal(lines[1].role, 'CASH_COUNT_GAIN');
    assert.equal(lines[1].credit, 100);
    assert.equal(await portion(ctx, 'CNT-CB-FB', 'CB-FD'), 0);
    assert.equal(await portion(ctx, 'CNT-CB-FB', 'CB-MAIN'), 120600);
    assert.equal(await trialBalanced(ctx), true);
  } finally {
    await close();
  }
});

test('S4 — reference-mandatory + photo-mandatory refusals', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    await openShift(ctx, ctx.rec, 18000); // shift gate: writes need his open shift
    const bk = await makeBooking(ctx);
    const countPayments = async () => {
      const res = await ctx.api('/api/payments', { token: ctx.mgr });
      return (res.json.payments as unknown[]).length;
    };
    const before = await countPayments();

    // WALLET without reference → 400 REFERENCE_REQUIRED, nothing created.
    const r1 = await pay(ctx, ctx.rec, { bookingId: bk.bookingId, containerCode: 'CNT-CB-INSTAPAY', method: 'WALLET', amount: 1000 });
    assert.equal(r1.status, 400);
    assert.equal(r1.json.error, 'REFERENCE_REQUIRED');
    // WALLET with reference but no photo → 400 PROOF_PHOTO_REQUIRED.
    const r2 = await pay(ctx, ctx.rec, { bookingId: bk.bookingId, containerCode: 'CNT-CB-INSTAPAY', method: 'WALLET', amount: 1000, reference: 'INST-999' });
    assert.equal(r2.status, 400);
    assert.equal(r2.json.error, 'PROOF_PHOTO_REQUIRED');
    // BANK_TRANSFER without reference → 400; with reference, no photo → 400.
    const r3 = await pay(ctx, ctx.rec, { bookingId: bk.bookingId, containerCode: 'CNT-CB-BANK', method: 'BANK_TRANSFER', amount: 2000 });
    assert.equal(r3.status, 400);
    assert.equal(r3.json.error, 'REFERENCE_REQUIRED');
    const r4 = await pay(ctx, ctx.rec, { bookingId: bk.bookingId, containerCode: 'CNT-CB-BANK', method: 'BANK_TRANSFER', amount: 2000, reference: 'BNK-111' });
    assert.equal(r4.status, 400);
    assert.equal(r4.json.error, 'PROOF_PHOTO_REQUIRED');
    // QA29 (098): no cheque at all unless a manager created it —
    // refused with or without a reference, nothing created.
    const r5 = await pay(ctx, ctx.rec, { bookingId: bk.bookingId, containerCode: 'CNT-CB-BANK', method: 'CHEQUE', amount: 500 });
    assert.equal(r5.status, 400);
    assert.equal(r5.json.error, 'PAYMENT_METHOD_DISABLED');
    assert.equal(await countPayments(), before, 'Refusals must create no payment row');

    // CASH with neither → 201. CARD with neither → 201 (gateway flow).
    const proof = await uploadProof(ctx);
    const ok1 = await pay(ctx, ctx.rec, { bookingId: bk.bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 1000 });
    assert.equal(ok1.status, 201, JSON.stringify(ok1.json));
    const ok2 = await pay(ctx, ctx.rec, { bookingId: bk.bookingId, containerCode: 'CNT-CB-POS', method: 'CARD', amount: 1000 });
    assert.equal(ok2.status, 201, JSON.stringify(ok2.json));
    // CHEQUE with reference → still refused (098: no cheque method).
    const ok3 = await pay(ctx, ctx.rec, { bookingId: bk.bookingId, containerCode: 'CNT-CB-BANK', method: 'CHEQUE', amount: 500, reference: 'CHQ-77' });
    assert.equal(ok3.status, 400, JSON.stringify(ok3.json));
    // WALLET with reference + photo → 201.
    const ok4 = await pay(ctx, ctx.rec, { bookingId: bk.bookingId, containerCode: 'CNT-CB-INSTAPAY', method: 'WALLET', amount: 1000, reference: 'INST-999', proofPhotoPath: proof });
    assert.equal(ok4.status, 201, JSON.stringify(ok4.json));
    assert.equal(await trialBalanced(ctx), true);
  } finally {
    await close();
  }
});

test('S5 — method correction at acceptance moves money to the right container', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shift = await openShift(ctx, ctx.rec, 18000);
    const proof = await uploadProof(ctx);
    const bk = await makeBooking(ctx);
    // Recorded by mistake as WALLET + Vodafone container (the photo
    // shows the InstaPay screen).
    const bad = await pay(ctx, ctx.rec, { bookingId: bk.bookingId, containerCode: 'CNT-CB-VODACASH', method: 'WALLET', amount: 3500, reference: 'INST-123456', proofPhotoPath: proof });
    assert.equal(bad.status, 201, JSON.stringify(bad.json));
    await closeShift(ctx, ctx.rec, shift.id, 18000);
    const env = await envelope(ctx, ctx.mgr, shift.id);
    assert.equal(env.operations.length, 1);
    const op = env.operations[0];
    assert.equal(op.container_kind, 'WALLET');

    // Manager corrects to InstaPay.
    const corr = await ctx.api(`/api/shifts/operations/${op.id}/correct-method`, {
      method: 'POST',
      token: ctx.mgr,
      body: { containerId: ctx.containers['CNT-CB-INSTAPAY'].id, reason: 'الصورة إنستا باي مش فودافون' }
    });
    assert.equal(corr.status, 200, JSON.stringify(corr.json));
    const db = getDb();
    const payRow = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number((corr.json.payment as { id: number }).id)) as Record<string, unknown>;
    assert.equal(Number(payRow.container_id), ctx.containers['CNT-CB-INSTAPAY'].id);
    assert.equal(payRow.payment_method, 'WALLET');
    assert.equal(payRow.gateway_reference, 'INST-123456');
    assert.equal(Number(payRow.amount), 3500);
    // Approval payload containerId updated too.
    const apr = db.prepare('SELECT payload_json FROM approval_requests WHERE id = ?').get(Number(payRow.approval_request_id)) as { payload_json: string };
    assert.equal((JSON.parse(apr.payload_json) as { containerId: number }).containerId, ctx.containers['CNT-CB-INSTAPAY'].id);
    // Arabic audit row METHOD_CORRECTED (entity_id is TEXT — bind a string).
    const audit = db.prepare(`SELECT * FROM audit_logs WHERE action = 'METHOD_CORRECTED' AND entity_id = ?`).get(String(payRow.id)) as Record<string, unknown> | undefined;
    assert.ok(audit, 'METHOD_CORRECTED audit row missing');
    assert.ok(String(audit.message_ar).includes('إنستا باي') || String(audit.message_ar).includes('INSTAPAY') || String(audit.after_json || '').includes('INSTAPAY'));

    // Correction failures: wrong-currency container → 409; the
    // amount can never change through correction.
    const badCurr = await ctx.api(`/api/shifts/operations/${op.id}/correct-method`, {
      method: 'POST',
      token: ctx.mgr,
      body: { containerId: ctx.containers['CNT-USD-CASH'].id, reason: 'تجربة عملة خاطئة' }
    });
    assert.equal(badCurr.status, 409);
    assert.equal(badCurr.json.error, 'CURRENCY_MISMATCH');
    const withAmount = await ctx.api(`/api/shifts/operations/${op.id}/correct-method`, {
      method: 'POST',
      token: ctx.mgr,
      body: { containerId: ctx.containers['CNT-CB-INSTAPAY'].id, reason: 'محاولة تغيير المبلغ', amount: 9999 }
    });
    assert.equal(withAmount.status, 200);
    const payRow2 = db.prepare('SELECT amount FROM payments WHERE id = ?').get(Number(payRow.id)) as { amount: number };
    assert.equal(payRow2.amount, 3500, 'Correction must never change the amount');

    const recv = await receiveShift(ctx, ctx.mgr, shift.id, {});
    assert.equal(recv.status, 200, JSON.stringify(recv.json));
    assert.equal((recv.json.shift as { status: string }).status, 'RECEIVED');
    assert.equal(await portion(ctx, 'CNT-CB-INSTAPAY', 'CB-MAIN'), 23500);
    assert.equal(await portion(ctx, 'CNT-CB-VODACASH', 'CB-MAIN'), 10000);
    assert.equal(await portion(ctx, 'CNT-CB-VODACASH', 'CB-FD'), 0);
    assert.equal(await trialBalanced(ctx), true);

    // Correcting an already-APPROVED payment → 409.
    const late = await ctx.api(`/api/shifts/operations/${op.id}/correct-method`, {
      method: 'POST',
      token: ctx.mgr,
      body: { containerId: ctx.containers['CNT-CB-VODACASH'].id, reason: 'متأخر جداً' }
    });
    assert.equal(late.status, 409);
    assert.equal(late.json.error, 'PAYMENT_NOT_PENDING');
  } finally {
    await close();
  }
});

test('S6 — bulk vs per-operation review + SoD skip + double-approval guard', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shift = await openShift(ctx, ctx.rec, 18000);
    const proof = await uploadProof(ctx);
    const bks = [await makeBooking(ctx), await makeBooking(ctx), await makeBooking(ctx), await makeBooking(ctx), await makeBooking(ctx)];
    const p1 = await pay(ctx, ctx.rec, { bookingId: bks[0].bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 2000 });
    const p2 = await pay(ctx, ctx.rec, { bookingId: bks[1].bookingId, containerCode: 'CNT-CB-INSTAPAY', method: 'WALLET', amount: 3500, reference: 'INST-1', proofPhotoPath: proof });
    const p3 = await pay(ctx, ctx.rec, { bookingId: bks[2].bookingId, containerCode: 'CNT-CB-VODACASH', method: 'WALLET', amount: 1000, reference: 'VF-1', proofPhotoPath: proof });
    const p4 = await pay(ctx, ctx.rec, { bookingId: bks[3].bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 250 });
    const p5 = await pay(ctx, ctx.rec2, { bookingId: bks[4].bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 500 });
    for (const p of [p1, p2, p3, p4, p5]) assert.equal(p.status, 201);
    await closeShift(ctx, ctx.rec, shift.id, 20750);
    const env = await envelope(ctx, ctx.mgr, shift.id);
    assert.equal(env.operations.length, 5);

    // Per-operation review: reject P3 (Vodafone 1,000) with a reason.
    const op3 = env.operations.find((o) => o.payment_number === (p3.json as { paymentNumber: string }).paymentNumber);
    assert.ok(op3?.approval_request_id);
    const rej = await ctx.api(`/api/approvals/${op3!.approval_request_id}/decide`, {
      method: 'POST',
      token: ctx.mgr,
      body: { decision: 'REJECTED', reason: 'المرجع غير مطابق لتحويلاتي' }
    });
    assert.equal(rej.status, 200, JSON.stringify(rej.json));
    // The envelope shows the LIVE status: the per-op reject is visible
    // before receive (frozen snapshot rows must not hide it).
    const envLive = await envelope(ctx, ctx.mgr, shift.id);
    assert.equal(envLive.operations.find((o) => o.payment_number === (p3.json as { paymentNumber: string }).paymentNumber)?.status, 'REJECTED');
    assert.equal(envLive.operations.filter((o) => o.status === 'PENDING').length, 4);
    // Double decision on the same request → 409.
    const rej2 = await ctx.api(`/api/approvals/${op3!.approval_request_id}/decide`, {
      method: 'POST',
      token: ctx.mgr,
      body: { decision: 'APPROVED', reason: 'again' }
    });
    assert.equal(rej2.status, 409);

    // Bulk receive: the other 4 approve, P3 stays rejected.
    const recv = await receiveShift(ctx, ctx.mgr, shift.id, {});
    assert.equal(recv.status, 200, JSON.stringify(recv.json));
    assert.equal((recv.json.shift as { status: string }).status, 'PARTIALLY_RECEIVED');
    assert.equal((recv.json.summary as { approved: number }).approved, 4);
    assert.equal((recv.json.summary as { rejected: number }).rejected, 1);
    const env2 = await envelope(ctx, ctx.mgr, shift.id);
    const byNum = new Map(env2.operations.map((o) => [o.payment_number, o.status]));
    assert.equal(byNum.get((p3.json as { paymentNumber: string }).paymentNumber), 'REJECTED');
    assert.equal(await portion(ctx, 'CNT-CB-VODACASH', 'CB-FD'), 0);
    assert.equal(await portion(ctx, 'CNT-CB-VODACASH', 'CB-MAIN'), 10000);
    // Booking C still shows the 1,000 due (rejection preserves debt).
    const finC = await ctx.api(`/api/reservations/bookings/${bks[2].bookingId}/financials`, { token: ctx.mgr });
    assert.ok(Number((finC.json.financials as { balanceDue: number }).balanceDue) > 0);
    assert.equal(await trialBalanced(ctx), true);
  } finally {
    await close();
  }
});

test('S6b — SoD: an operation the receiver recorded himself is skipped, never approved by him', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shift = await openShift(ctx, ctx.rec, 18000);
    const bkA = await makeBooking(ctx);
    const bkB = await makeBooking(ctx);
    // The MANAGER records one payment himself during the shift.
    const own = await pay(ctx, ctx.mgr, { bookingId: bkA.bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 700 });
    assert.equal(own.status, 201, JSON.stringify(own.json));
    const other = await pay(ctx, ctx.rec, { bookingId: bkB.bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 300 });
    assert.equal(other.status, 201);
    await closeShift(ctx, ctx.rec, shift.id, 19000);
    const recv = await receiveShift(ctx, ctx.mgr, shift.id, {});
    assert.equal(recv.status, 200, JSON.stringify(recv.json));
    assert.equal(recv.json.received, true);
    assert.equal((recv.json.shift as { status: string }).status, 'PARTIALLY_RECEIVED');
    assert.equal((recv.json.summary as { approved: number }).approved, 1);
    assert.equal((recv.json.summary as { skipped: number }).skipped, 1);
    const skipped = (recv.json.results as Array<Record<string, unknown>>).find((r) => r.status === 'SKIPPED');
    assert.ok(String(skipped?.note || '').includes('SELF_RECORDED'));
    // The skipped operation stays PENDING for another manager.
    const db = getDb();
    const payRow = db.prepare('SELECT status FROM payments WHERE payment_number = ?').get((own.json as { paymentNumber: string }).paymentNumber) as { status: string };
    assert.equal(payRow.status, 'PENDING_APPROVAL');
    // And the other manager CAN approve it individually (SoD passes).
    const appr = await ctx.api(`/api/approvals/${(own.json as { approvalRequestId: number }).approvalRequestId}/decide`, {
      method: 'POST',
      token: ctx.admin,
      body: { decision: 'APPROVED', reason: 'اعتماد من مدير نظام آخر' }
    });
    assert.equal(appr.status, 200, JSON.stringify(appr.json));
    assert.equal(await trialBalanced(ctx), true);
  } finally {
    await close();
  }
});

test('S7 — ledger matching view (warning, not a block)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shift = await openShift(ctx, ctx.rec, 18000);
    const proof = await uploadProof(ctx);
    const bks = [await makeBooking(ctx), await makeBooking(ctx), await makeBooking(ctx), await makeBooking(ctx), await makeBooking(ctx)];
    await pay(ctx, ctx.rec, { bookingId: bks[0].bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 2000 });
    await pay(ctx, ctx.rec, { bookingId: bks[1].bookingId, containerCode: 'CNT-CB-INSTAPAY', method: 'WALLET', amount: 3500, reference: 'INST-1', proofPhotoPath: proof });
    await pay(ctx, ctx.rec, { bookingId: bks[2].bookingId, containerCode: 'CNT-CB-VODACASH', method: 'WALLET', amount: 1000, reference: 'VF-1', proofPhotoPath: proof });
    await pay(ctx, ctx.rec, { bookingId: bks[3].bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 250 });
    await pay(ctx, ctx.rec2, { bookingId: bks[4].bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 500 });
    const closed = await closeShift(ctx, ctx.rec, shift.id, 20750, 'الدفتر: 20,750 نقدي');
    assert.equal(closed.shift.ledger_notes, 'الدفتر: 20,750 نقدي');
    const env = await envelope(ctx, ctx.mgr, shift.id);
    assert.equal(env.operations.length, 5);
    // Tick 4 of 5 rows only.
    for (const op of env.operations.slice(0, 4)) {
      const tick = await ctx.api(`/api/shifts/${shift.id}/operations/${op.id}/ledger`, {
        method: 'POST',
        token: ctx.mgr,
        body: { matched: true }
      });
      assert.equal(tick.status, 200);
    }
    const env2 = await envelope(ctx, ctx.mgr, shift.id);
    assert.equal(env2.ledgerUnmatched, 1);
    // Receive still proceeds (warning, not a block).
    const recv = await receiveShift(ctx, ctx.mgr, shift.id, {});
    assert.equal(recv.status, 200, JSON.stringify(recv.json));
    assert.equal(recv.json.received, true);
    assert.equal(recv.json.ledgerUnmatchedCount, 1);
    const db = getDb();
    const audit = db.prepare(`SELECT after_json FROM audit_logs WHERE action = 'SHIFT_RECEIVED' AND entity_id = ? ORDER BY id DESC LIMIT 1`).get(String(shift.id)) as { after_json: string } | undefined;
    assert.ok(audit, 'SHIFT_RECEIVED audit row missing');
    assert.equal((JSON.parse(audit.after_json) as { ledgerUnmatchedCount: number }).ledgerUnmatchedCount, 1);
    assert.equal(await trialBalanced(ctx), true);
  } finally {
    await close();
  }
});

test('S8 — daily per-method reconciliation + mismatch flag + checked-out-with-balance link', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shift = await openShift(ctx, ctx.rec, 18000);
    const proof = await uploadProof(ctx);
    const bks = [await makeBooking(ctx), await makeBooking(ctx), await makeBooking(ctx), await makeBooking(ctx)];
    await pay(ctx, ctx.rec, { bookingId: bks[0].bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 2000 });
    await pay(ctx, ctx.rec, { bookingId: bks[1].bookingId, containerCode: 'CNT-CB-INSTAPAY', method: 'WALLET', amount: 3500, reference: 'INST-1', proofPhotoPath: proof });
    await pay(ctx, ctx.rec, { bookingId: bks[2].bookingId, containerCode: 'CNT-CB-VODACASH', method: 'WALLET', amount: 1000, reference: 'VF-1', proofPhotoPath: proof });
    await pay(ctx, ctx.rec, { bookingId: bks[3].bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 750 });
    await recordExpense(ctx, 300);
    await closeShift(ctx, ctx.rec, shift.id, 20450);
    const recv = await receiveShift(ctx, ctx.mgr, shift.id, {});
    assert.equal(recv.status, 200);

    const rec = await ctx.api(`/api/shifts/reconciliation?date=${ctx.today}`, { token: ctx.mgr });
    assert.equal(rec.status, 200, JSON.stringify(rec.json));
    const buckets = rec.json.buckets as Array<Record<string, unknown>>;
    const cash = buckets.find((b) => b.key === 'CASH');
    assert.equal(Number(cash?.in), 2750);
    assert.equal(Number(cash?.out), 300);
    assert.equal(Number(cash?.net), 2450);
    assert.equal(Number(buckets.find((b) => b.key === 'INSTAPAY')?.in), 3500);
    assert.equal(Number(buckets.find((b) => b.key === 'WALLET')?.in), 1000);
    assert.equal((rec.json.mismatches as unknown[]).length, 0);

    // Plant a mismatch: InstaPay recorded as WALLET on the BANK
    // container. QA29 (098) refuses recording that pair via the API,
    // so the legacy row is planted directly — reconciliation must
    // still flag historical mismatches.
    await openShift(ctx, ctx.rec, 18000); // next shift after handover
    const bkX = await makeBooking(ctx);
    const wrong = await pay(ctx, ctx.rec, { bookingId: bkX.bookingId, containerCode: 'CNT-CB-BANK', method: 'WALLET', amount: 1500, reference: 'INST-777', proofPhotoPath: proof });
    assert.equal(wrong.status, 409, JSON.stringify(wrong.json));
    {
      const db = getDb();
      const bankCont = db.prepare("SELECT id FROM cash_containers WHERE code = 'CNT-CB-BANK'").get() as { id: number };
      const src = db.prepare('SELECT * FROM payments ORDER BY id DESC LIMIT 1').get() as Record<string, unknown>;
      const cols = Object.keys(src).filter((c) => c !== 'id');
      const row: Record<string, unknown> = { ...src, payment_number: 'PAY-QA29-LEGACY', payment_method: 'WALLET', container_id: bankCont.id, amount: 1500, booking_id: bkX.bookingId, approval_request_id: null, receipt_number: null };
      db.prepare(`INSERT INTO payments (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .run(...cols.map((c) => row[c] as never));
    }
    const rec2 = await ctx.api(`/api/shifts/reconciliation?date=${ctx.today}`, { token: ctx.mgr });
    assert.equal(rec2.status, 200);
    const flags = rec2.json.mismatches as Array<Record<string, unknown>>;
    assert.ok(flags.length >= 1, 'Expected at least one mismatch flag');
    assert.ok(flags.some((f) => String(f.code || '').includes('MISMATCH') && JSON.stringify(f).includes('CNT-CB-BANK')));

    // Checked-out-with-balance: manager override check-out with an
    // unpaid due; the dashboard Exceptions panel still lists them
    // (existing behaviour, unchanged — the Shifts page links there).
    // NOTE: the board only lists stays whose SCHEDULED check-out date
    // is <= today, so the booking is yesterday → today.
    const today = ctx.today;
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const avail = await ctx.api(`/api/reservations/availability?checkInDate=${yesterday}&checkOutDate=${today}`, { token: ctx.rec });
    const room = (avail.json.rooms as Array<{ id: number }>)[0];
    const bkCo = await ctx.api('/api/reservations/bookings', {
      method: 'POST',
      token: ctx.rec,
      body: { primaryGuestId: 1, stays: [{ roomId: room.id, checkInDate: yesterday, checkOutDate: today, guestIds: [1] }] }
    });
    assert.equal(bkCo.status, 201);
    const stayId = Number((bkCo.json.stays as Array<{ id: number }>)[0].id);
    const ci = await ctx.api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: ctx.rec, body: {} });
    assert.equal(ci.status, 200);
    const coRefused = await ctx.api(`/api/reservations/stays/${stayId}/check-out`, { method: 'POST', token: ctx.rec, body: {} });
    assert.equal(coRefused.status, 409);
    const co = await ctx.api(`/api/reservations/stays/${stayId}/check-out`, {
      method: 'POST',
      token: ctx.mgr,
      body: { forceWithBalance: true, overrideReason: 'Shifts S8: checkout with balance' }
    });
    assert.equal(co.status, 200, JSON.stringify(co.json));
    const board = await ctx.api('/api/frontdesk/board', { token: ctx.mgr });
    assert.equal(board.status, 200);
    const cob = board.json.checkedOutWithBalance as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(cob) && cob.length >= 1, 'checkedOutWithBalance must list the guest');
    assert.equal(await trialBalanced(ctx), true);
  } finally {
    await close();
  }
});

test('S9 — regression guards: handover intact, buffet shifts untouched, pending visible, no change column', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const db = getDb();
    await openShift(ctx, ctx.rec, 18000); // shift gate: writes need his open shift

    // Pending-visibility: receptionist records cash, booking shows it
    // pending, and the receptionist cannot approve his own request.
    const bk = await makeBooking(ctx);
    const p = await pay(ctx, ctx.rec, { bookingId: bk.bookingId, containerCode: 'CNT-CB-FB', method: 'CASH', amount: 1000 });
    assert.equal(p.status, 201);
    const fin = await ctx.api(`/api/reservations/bookings/${bk.bookingId}/financials`, { token: ctx.rec });
    assert.ok(Number((fin.json.financials as { pendingApprovalAmount: number }).pendingApprovalAmount) > 0);
    const sod = await ctx.api(`/api/approvals/${(p.json as { approvalRequestId: number }).approvalRequestId}/decide`, {
      method: 'POST',
      token: ctx.rec,
      body: { decision: 'APPROVED', reason: 'self approve' }
    });
    assert.equal(sod.status, 403);

    // Change is never stored: no change_amount column on payments.
    const cols = db.prepare('PRAGMA table_info(payments)').all() as Array<{ name: string }>;
    assert.ok(!cols.some((c) => c.name === 'change_amount'), 'change_amount must not exist on payments');
    assert.ok(cols.some((c) => c.name === 'proof_photo_path'), 'proof_photo_path column missing');

    // Migration 033 landed + COA 5912 exists.
    assert.ok(db.prepare(`SELECT id FROM chart_of_accounts WHERE code = '5912'`).get(), 'COA 5912 missing');
    const perm = db.prepare(`SELECT id FROM permissions WHERE code = 'shifts.receive'`).get();
    assert.ok(perm, 'shifts.receive permission missing');

    // Existing handover flow still works.
    const ho = await ctx.api('/api/frontdesk/handovers', {
      method: 'POST',
      token: ctx.rec,
      body: { shiftName: 'MORNING', cashBoxId: ctx.fdBoxId, countedCash: 18000, notes: 'S9 handover intact' }
    });
    assert.equal(ho.status, 201, JSON.stringify(ho.json));
    const hoList = await ctx.api('/api/frontdesk/handovers', { token: ctx.rec });
    assert.equal(hoList.status, 200);
    assert.ok((hoList.json.handovers as unknown[]).length >= 1);

    // Buffet fb_shifts untouched: open/close one, fd_shifts unchanged.
    const fbToken = await loginAs(ctx.api, 'buffet');
    const fbOpen = await ctx.api('/api/fb/shift/open', { method: 'POST', token: fbToken, body: { openingCash: 5000 } });
    assert.equal(fbOpen.status, 201, JSON.stringify(fbOpen.json));
    const fdCount = (db.prepare(`SELECT COUNT(*) AS c FROM fd_shifts`).get() as { c: number }).c;
    assert.equal(fdCount, 1, 'only the receptionist fd shift exists');
    const fbClose = await ctx.api('/api/fb/shift/close', { method: 'POST', token: fbToken, body: { countedCash: 5000 } });
    assert.equal(fbClose.status, 200, JSON.stringify(fbClose.json));
    assert.equal((db.prepare(`SELECT COUNT(*) AS c FROM fd_shifts`).get() as { c: number }).c, 1);
    assert.equal(await trialBalanced(ctx), true);
  } finally {
    await close();
  }
});

test('S1b — proof photo serving: gated GET, 401 without login, 404 on traversal', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    await openShift(ctx, ctx.rec, 18000); // shift gate: writes need his open shift
    const pathRel = await uploadProof(ctx);
    const name = pathRel.split('/').pop() as string;
    const ok = await ctx.api(`/api/files/payment-proofs/${name}`, { token: ctx.mgr });
    assert.equal(ok.status, 200);
    const anon = await fetch(`${baseUrl}/api/files/payment-proofs/${name}`);
    assert.equal(anon.status, 401);
    const trav = await ctx.api('/api/files/payment-proofs/..%2F..%2Fkelany-dev.db', { token: ctx.mgr });
    assert.ok([400, 404].includes(trav.status), `Traversal must not succeed: ${trav.status}`);
    const badExt = await ctx.api('/api/files/payment-proofs/evil.exe', { token: ctx.mgr });
    assert.equal(badExt.status, 404);
  } finally {
    await close();
  }
});


test('S9b — receptionist lists containers via the scoped picker (migration 069): no cash.view, no balances', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    // Fixture updated QA 2026-12-25: migration 035 granted the
    // receptionist cash.view because the picker loaded the full
    // GET /api/cash/containers. Migration 069 (role tightening,
    // 2026-12-23/24) deliberately revoked cash.view from RECEPTIONIST
    // and the picker moved to GET /api/cash/containers/picker
    // (payments.record suffices, names/currencies/boxes only — the
    // current UI in src/lib/containers.ts uses it). The full list
    // (balances + transactions + totals) must stay 403 for reception.
    const full = await ctx.api('/api/cash/containers', { token: ctx.rec });
    assert.equal(full.status, 403, `full container list must stay cash.view-only: ${JSON.stringify(full.json)}`);
    const res = await ctx.api('/api/cash/containers/picker', { token: ctx.rec });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const containers = (res.json as { containers: Array<Record<string, unknown>> }).containers;
    assert.ok(Array.isArray(containers) && containers.length > 0, 'receptionist must see containers');
    assert.ok(containers.some((c) => c.code === 'CNT-CB-FB'), 'shared cash container visible');
    assert.ok(containers.some((c) => c.code === 'CNT-CB-INSTAPAY'), 'InstaPay container visible');
    for (const c of containers) {
      assert.ok(!('current_balance' in c) && !('balance' in c) && !('portions' in c),
        `picker must not leak balances: ${JSON.stringify(c)}`);
    }
  } finally {
    await close();
  }
});
