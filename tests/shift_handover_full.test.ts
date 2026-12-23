import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Complete shift handover acceptance tests (migration 067,
 * تسليم الورديات). Fresh-seed app+DB per test. Seed baseline: shared
 * cash container FD portion 18,000 EGP; other FD portions 0.
 * The handover is an operational snapshot: NO journal, NO balance
 * change; one per shift; discrepancy needs a reason; two-sided
 * password sign-off (or manager approval when incoming absent).
 */

const SEED_PW = 'Kelany@2026';
let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-shiftho-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const db = getDb();
  db.prepare(`UPDATE payments SET created_at = datetime('now', '-1 hour')`).run();
  db.prepare(`UPDATE cash_container_transactions SET created_at = datetime('now', '-1 hour')`).run();
  db.prepare(`UPDATE journal_entries SET created_at = datetime('now', '-1 hour')`).run();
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
    options: { method?: string; token?: string; body?: unknown } = {}
  ) => {
    const headers: Record<string, string> = {};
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

type Api = ReturnType<typeof makeApi>;

async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: SEED_PW } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}

interface Ctx {
  api: Api;
  rec: string;
  fdMgr: string;
  mgr: string;
  acct: string;
  storekeeper: string;
  containers: Record<string, { id: number; code: string }>;
  fdBoxId: number;
  userId: (username: string) => number;
}

async function setupCtx(baseUrl: string): Promise<Ctx> {
  const api = makeApi(baseUrl);
  const [rec, fdMgr, mgr, acct, storekeeper] = await Promise.all([
    loginAs(api, 'reception'),
    loginAs(api, 'fd_manager'),
    loginAs(api, 'manager'),
    loginAs(api, 'accountant'),
    loginAs(api, 'storekeeper')
  ]);
  const contRes = await api('/api/cash/containers', { token: mgr });
  assert.equal(contRes.status, 200);
  const containers: Ctx['containers'] = {};
  for (const c of contRes.json.containers as Array<{ id: number; code: string }>) {
    containers[c.code] = { id: Number(c.id), code: c.code };
  }
  const boxRes = await api('/api/cash/boxes', { token: mgr });
  const fdBoxId = Number(
    (boxRes.json.boxes as Array<{ id: number; code: string }>).find((b) => b.code === 'CB-FD')?.id
  );
  assert.ok(fdBoxId > 0);
  const userId = (username: string): number => {
    const row = getDb().prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number };
    return Number(row.id);
  };
  return { api, rec, fdMgr, mgr, acct, storekeeper, containers, fdBoxId, userId };
}

async function openShift(ctx: Ctx): Promise<number> {
  const res = await ctx.api('/api/shifts/open', {
    method: 'POST',
    token: ctx.rec,
    body: { shiftName: 'NIGHT', openingCashCounted: 18000 }
  });
  assert.equal(res.status, 201, `Open shift failed: ${JSON.stringify(res.json)}`);
  return Number((res.json.shift as { id: number }).id);
}

let paySeq = 0;
function insertPendingPayment(ctx: Ctx, containerCode: string, amount: number, method: string): string {
  paySeq += 1;
  const number = `PAY-TEST-HO-${paySeq}`;
  getDb()
    .prepare(
      `INSERT INTO payments (property_id, payment_number, direction, cash_box_id, payment_method,
                             amount, original_amount, currency, status, container_id, recorded_by)
       VALUES (1, ?, 'INBOUND', ?, ?, ?, ?, 'EGP', 'PENDING_APPROVAL', ?, ?)`
    )
    .run(number, ctx.fdBoxId, method, amount, amount, ctx.containers[containerCode].id, ctx.userId('reception'));
  return number;
}

async function preview(ctx: Ctx, shiftId: number, token = ctx.rec) {
  const res = await ctx.api(`/api/shifts/${shiftId}/handover-preview`, { token });
  assert.equal(res.status, 200, `Preview failed: ${JSON.stringify(res.json)}`);
  return res.json as unknown as {
    handoverDate: string;
    baseCurrency: string;
    alreadyHandedOver: boolean;
    containers: Array<{ containerId: number; code: string; expected: number; portionBalance: number; pendingNet: number }>;
    totalExpected: number;
    pendingPayments: Array<Record<string, unknown>>;
    pendingTotal: number;
    arrivals: Array<Record<string, unknown>>;
    dues: Array<Record<string, unknown>>;
    roomsAttention: Array<Record<string, unknown>>;
    openIssues: Array<Record<string, unknown>>;
    carriedOpenItems: string[];
  };
}

function countsFrom(p: Awaited<ReturnType<typeof preview>>, adjust: Record<string, number> = {}) {
  return p.containers.map((c) => ({
    containerId: c.containerId,
    counted: adjust[c.code] !== undefined ? adjust[c.code] : c.expected
  }));
}

async function handover(ctx: Ctx, shiftId: number, body: Record<string, unknown>, token = ctx.rec) {
  return ctx.api(`/api/shifts/${shiftId}/full-handover`, { method: 'POST', token, body });
}

function cairoToday(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((x) => x.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

test('H1. expected math per container exact + pending payments/dues/rooms/issues frozen in snapshot, no money moves', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shiftId = await openShift(ctx);
    const cashPay = insertPendingPayment(ctx, 'CNT-CB-FB', 700, 'CASH');
    const instaPay = insertPendingPayment(ctx, 'CNT-CB-INSTAPAY', 300, 'WALLET');

    // A dirty room + an open maintenance ticket for the snapshot.
    const db = getDb();
    const room = db.prepare(`SELECT id, room_number FROM rooms WHERE property_id = 1 ORDER BY id LIMIT 1`).get() as {
      id: number;
      room_number: string;
    };
    db.prepare(`UPDATE rooms SET status = 'DIRTY', hk_status = 'DIRTY' WHERE id = ?`).run(room.id);
    db.prepare(
      `INSERT INTO maintenance_requests (property_id, ticket_number, room_id, title, status, reported_by)
       VALUES (1, 'MNT-HO-1', ?, 'تكييف لا يعمل', 'OPEN', ?)`
    ).run(room.id, ctx.userId('reception'));

    // Arrival tomorrow (Cairo) with a due, via the real booking API.
    const tomorrow = new Date(`${cairoToday()}T12:00:00Z`);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const tomorrowStr = tomorrow.toISOString().slice(0, 10);
    const dayAfter = new Date(tomorrow);
    dayAfter.setUTCDate(dayAfter.getUTCDate() + 2);
    const roomsRes = await ctx.api('/api/rooms', { token: ctx.rec });
    const freeRoom = (roomsRes.json.rooms as Array<{ id: number; status: string }>).find(
      (r) => r.id !== room.id && r.status === 'AVAILABLE'
    );
    assert.ok(freeRoom, 'No free room for arrival booking');
    const bk = await ctx.api('/api/reservations/bookings', {
      method: 'POST',
      token: ctx.rec,
      body: {
        primaryGuestId: 1,
        stays: [
          {
            roomId: freeRoom.id,
            checkInDate: tomorrowStr,
            checkOutDate: dayAfter.toISOString().slice(0, 10),
            adults: 1,
            guestIds: [1]
          }
        ]
      }
    });
    assert.equal(bk.status, 201, `Booking failed: ${JSON.stringify(bk.json)}`);

    const journalsBefore = Number(
      (db.prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as { n: number }).n
    );

    const p = await preview(ctx, shiftId);
    const cash = p.containers.find((c) => c.code === 'CNT-CB-FB');
    const insta = p.containers.find((c) => c.code === 'CNT-CB-INSTAPAY');
    assert.ok(cash && insta, `Containers missing: ${JSON.stringify(p.containers)}`);
    // Exact math: portion 18,000 + pending cash 700 = 18,700;
    // InstaPay portion 0 + pending 300 = 300; total 19,000.
    assert.equal(cash.portionBalance, 18000);
    assert.equal(cash.pendingNet, 700);
    assert.equal(cash.expected, 18700);
    assert.equal(insta.portionBalance, 0);
    assert.equal(insta.pendingNet, 300);
    assert.equal(insta.expected, 300);
    assert.equal(p.totalExpected, 19000);
    // Zero-portion, no-activity containers are not counted.
    assert.ok(!p.containers.some((c) => c.code === 'CNT-CB-BANK'));
    // Pending list = ALL pending in the drawer (seed has older ones);
    // the two inserted here must be in it and the total is their sum.
    const pendingSum = p.pendingPayments.reduce(
      (sum, x) => sum + (String(x.direction) === 'INBOUND' ? Number(x.amount || 0) : -Number(x.amount || 0)),
      0
    );
    assert.equal(p.pendingTotal, Math.round(pendingSum * 100) / 100);
    assert.ok(p.pendingTotal >= 1000);
    assert.ok(p.pendingPayments.some((x) => x.payment_number === cashPay));
    assert.ok(p.pendingPayments.some((x) => x.payment_number === instaPay));
    assert.ok(p.roomsAttention.some((r) => String(r.room_number) === String(room.room_number)));
    assert.ok(p.openIssues.some((i) => String(i.ticket_number) === 'MNT-HO-1'));
    assert.ok(p.arrivals.length >= 1, 'Tomorrow arrival missing from preview');
    assert.ok(p.dues.length >= 1, 'Guest with due missing from preview');
    assert.equal(p.handoverDate, cairoToday());

    const res = await handover(ctx, shiftId, {
      counts: countsFrom(p),
      notes: 'ملاحظة اختبار التسليم',
      openItems: ['متابعة تكييف الغرفة'],
      outgoingPassword: SEED_PW,
      incomingUserId: ctx.userId('fd_manager'),
      incomingPassword: SEED_PW
    });
    assert.equal(res.status, 201, `Handover failed: ${JSON.stringify(res.json)}`);
    const snap = res.json.snapshot as Record<string, unknown>;
    assert.equal(snap.totalExpected, 19000);
    assert.equal(snap.totalCounted, 19000);
    assert.equal(snap.totalDiscrepancy, 0);
    assert.equal(snap.hasDiscrepancy, false);
    assert.equal((snap.pendingPayments as unknown[]).length, p.pendingPayments.length);
    assert.ok(String(snap.whatsappText).includes('تسليم وردية'));
    assert.ok(String(snap.whatsappText).includes('18700'));
    assert.deepEqual(snap.openItems, ['متابعة تكييف الغرفة']);

    // No money moved: journals + FD portion identical.
    const journalsAfter = Number(
      (db.prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as { n: number }).n
    );
    assert.equal(journalsAfter, journalsBefore);
    const portion = db
      .prepare('SELECT balance FROM cash_box_containers WHERE container_id = ? AND cash_box_id = ?')
      .get(ctx.containers['CNT-CB-FB'].id, ctx.fdBoxId) as { balance: number };
    assert.equal(Number(portion.balance), 18000);

    // Audit entry exists, Arabic, with the handover number.
    const audit = db
      .prepare(`SELECT message_ar FROM audit_logs WHERE action = 'SHIFT_HANDOVER_CREATED' ORDER BY id DESC LIMIT 1`)
      .get() as { message_ar: string } | undefined;
    assert.ok(audit && audit.message_ar.includes(String(snap.handoverNumber)));
  } finally {
    await close();
  }
});

test('H2. discrepancy without reason rejected; with reason flagged in snapshot + history filter', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shiftId = await openShift(ctx);
    const p = await preview(ctx, shiftId);
    const short = countsFrom(p, { 'CNT-CB-FB': 17950 });

    const noReason = await handover(ctx, shiftId, {
      counts: short,
      outgoingPassword: SEED_PW,
      incomingUserId: ctx.userId('fd_manager'),
      incomingPassword: SEED_PW
    });
    assert.equal(noReason.status, 400, JSON.stringify(noReason.json));
    assert.equal(noReason.json.error, 'DISCREPANCY_REASON_REQUIRED');
    assert.ok(String(noReason.json.message).includes('سبب الفرق'));

    const withReason = await handover(ctx, shiftId, {
      counts: short,
      discrepancyReason: 'مصروف نقل اتدفع كاش ولسه ما اتسجلش',
      outgoingPassword: SEED_PW,
      incomingUserId: ctx.userId('fd_manager'),
      incomingPassword: SEED_PW
    });
    assert.equal(withReason.status, 201, JSON.stringify(withReason.json));
    const snap = withReason.json.snapshot as Record<string, unknown>;
    assert.equal(snap.hasDiscrepancy, true);
    assert.equal(snap.totalDiscrepancy, -50);
    const cashLine = (snap.containers as Array<Record<string, unknown>>).find((c) => c.code === 'CNT-CB-FB');
    assert.equal(cashLine?.discrepancy, -50);
    assert.ok(String(snap.whatsappText).includes('سبب الفرق'));

    const discOnly = await ctx.api('/api/shifts/full-handovers?onlyDiscrepancy=1', { token: ctx.mgr });
    assert.equal(discOnly.status, 200);
    assert.equal((discOnly.json.handovers as unknown[]).length, 1);
    const row = (discOnly.json.handovers as Array<Record<string, unknown>>)[0];
    assert.equal(row.hasDiscrepancy, true);
    assert.equal(row.totalDiscrepancy, -50);
  } finally {
    await close();
  }
});

test('H3. negative / huge counted rejected; double handover of same shift rejected 409 Arabic', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shiftId = await openShift(ctx);
    const p = await preview(ctx, shiftId);
    const base = {
      outgoingPassword: SEED_PW,
      incomingUserId: ctx.userId('fd_manager'),
      incomingPassword: SEED_PW
    };

    const negative = await handover(ctx, shiftId, {
      ...base,
      counts: countsFrom(p, { 'CNT-CB-FB': -5 })
    });
    assert.equal(negative.status, 400);
    assert.equal(negative.json.error, 'INVALID_COUNTED');

    const huge = await handover(ctx, shiftId, {
      ...base,
      counts: countsFrom(p, { 'CNT-CB-FB': 999_999_999 })
    });
    assert.equal(huge.status, 400);
    assert.equal(huge.json.error, 'COUNTED_TOO_LARGE');

    const missing = await handover(ctx, shiftId, { ...base, counts: [] });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.error, 'COUNT_MISSING');

    const ok = await handover(ctx, shiftId, { ...base, counts: countsFrom(p) });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));

    const again = await handover(ctx, shiftId, { ...base, counts: countsFrom(p) });
    assert.equal(again.status, 409);
    assert.equal(again.json.error, 'HANDOVER_ALREADY_DONE');
    assert.ok(String(again.json.message).includes('مرتين'));

    const p2 = await preview(ctx, shiftId);
    assert.equal(p2.alreadyHandedOver, true);
  } finally {
    await close();
  }
});

test('H4. wrong incoming/outgoing password rejected; manager approval works, non-manager approval forbidden', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shiftId = await openShift(ctx);
    const p = await preview(ctx, shiftId);
    const counts = countsFrom(p);

    const wrongIncoming = await handover(ctx, shiftId, {
      counts,
      outgoingPassword: SEED_PW,
      incomingUserId: ctx.userId('fd_manager'),
      incomingPassword: 'wrong-password'
    });
    assert.equal(wrongIncoming.status, 403);
    assert.equal(wrongIncoming.json.error, 'INCOMING_PASSWORD_WRONG');

    const wrongOutgoing = await handover(ctx, shiftId, {
      counts,
      outgoingPassword: 'wrong-password',
      incomingUserId: ctx.userId('fd_manager'),
      incomingPassword: SEED_PW
    });
    assert.equal(wrongOutgoing.status, 403);
    assert.equal(wrongOutgoing.json.error, 'OUTGOING_PASSWORD_WRONG');

    const noSignoff = await handover(ctx, shiftId, { counts, outgoingPassword: SEED_PW });
    assert.equal(noSignoff.status, 400);
    assert.equal(noSignoff.json.error, 'SIGNOFF_REQUIRED');

    // Accountant holds shifts.view but not shifts.receive: cannot approve.
    const acctApprove = await handover(ctx, shiftId, {
      counts,
      outgoingPassword: SEED_PW,
      managerUserId: ctx.userId('accountant'),
      managerPassword: SEED_PW
    });
    assert.equal(acctApprove.status, 403);
    assert.equal(acctApprove.json.error, 'MANAGER_APPROVAL_FORBIDDEN');

    const managerOk = await handover(ctx, shiftId, {
      counts,
      outgoingPassword: SEED_PW,
      managerUserId: ctx.userId('manager'),
      managerPassword: SEED_PW
    });
    assert.equal(managerOk.status, 201, JSON.stringify(managerOk.json));
    const snap = managerOk.json.snapshot as Record<string, unknown>;
    assert.equal(snap.signoffMode, 'MANAGER_APPROVAL');
    assert.equal(snap.incomingUserId, null);
    assert.ok(String(snap.managerApproverName).length > 0);
  } finally {
    await close();
  }
});

test('H5. reception sees own history only; manager sees all; outsider detail 403 Arabic; no-permission create 403', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shiftId = await openShift(ctx);
    const p = await preview(ctx, shiftId);
    const ok = await handover(ctx, shiftId, {
      counts: countsFrom(p),
      outgoingPassword: SEED_PW,
      incomingUserId: ctx.userId('fd_manager'),
      incomingPassword: SEED_PW
    });
    assert.equal(ok.status, 201);
    const handoverId = Number(ok.json.id);

    const ownList = await ctx.api('/api/shifts/full-handovers', { token: ctx.rec });
    assert.equal((ownList.json.handovers as unknown[]).length, 1);
    assert.equal(ownList.json.canSeeAll, false);

    const acctList = await ctx.api('/api/shifts/full-handovers', { token: ctx.acct });
    assert.equal(acctList.status, 200);
    assert.equal((acctList.json.handovers as unknown[]).length, 0, 'Accountant must not see others handovers');

    const acctDetail = await ctx.api(`/api/shifts/full-handovers/${handoverId}`, { token: ctx.acct });
    assert.equal(acctDetail.status, 403);
    assert.equal(acctDetail.json.error, 'HANDOVER_FORBIDDEN');
    assert.ok(String(acctDetail.json.message).includes('تسليماتك فقط'));

    const mgrList = await ctx.api('/api/shifts/full-handovers', { token: ctx.mgr });
    assert.equal((mgrList.json.handovers as unknown[]).length, 1);
    assert.equal(mgrList.json.canSeeAll, true);
    const mgrDetail = await ctx.api(`/api/shifts/full-handovers/${handoverId}`, { token: ctx.mgr });
    assert.equal(mgrDetail.status, 200);
    assert.ok((mgrDetail.json.snapshot as Record<string, unknown>).handoverNumber);

    // Filter by user + date (manager history).
    const byUser = await ctx.api(`/api/shifts/full-handovers?userId=${ctx.userId('reception')}`, {
      token: ctx.mgr
    });
    assert.equal((byUser.json.handovers as unknown[]).length, 1);
    const byDate = await ctx.api(`/api/shifts/full-handovers?date=${cairoToday()}`, { token: ctx.mgr });
    assert.equal((byDate.json.handovers as unknown[]).length, 1);
    const wrongDate = await ctx.api('/api/shifts/full-handovers?date=2000-01-01', { token: ctx.mgr });
    assert.equal((wrongDate.json.handovers as unknown[]).length, 0);

    // Storekeeper has no shifts.open: preview + create are 403.
    const noPermPreview = await ctx.api(`/api/shifts/${shiftId}/handover-preview`, { token: ctx.storekeeper });
    assert.equal(noPermPreview.status, 403);
    const noPermCreate = await handover(
      ctx,
      shiftId,
      { counts: countsFrom(p), outgoingPassword: SEED_PW, incomingUserId: ctx.userId('fd_manager'), incomingPassword: SEED_PW },
      ctx.storekeeper
    );
    assert.equal(noPermCreate.status, 403);
  } finally {
    await close();
  }
});

test('H6. midnight-crossing night shift: handover date is the new Cairo day, pending after midnight counts', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shiftId = await openShift(ctx);
    const db = getDb();
    // Shift opened yesterday evening Cairo time (crossed midnight).
    const yesterday = new Date(`${cairoToday()}T12:00:00Z`);
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    const yesterdayStr = yesterday.toISOString().slice(0, 10);
    db.prepare(`UPDATE fd_shifts SET opened_at = ?, shift_date = ? WHERE id = ?`).run(
      `${yesterdayStr} 20:30:00`,
      yesterdayStr,
      shiftId
    );
    insertPendingPayment(ctx, 'CNT-CB-FB', 450, 'CASH');

    const p = await preview(ctx, shiftId);
    assert.equal(p.handoverDate, cairoToday(), 'Handover must date on the new Cairo day');
    const cash = p.containers.find((c) => c.code === 'CNT-CB-FB');
    assert.equal(cash?.expected, 18450);

    const res = await handover(ctx, shiftId, {
      counts: countsFrom(p),
      outgoingPassword: SEED_PW,
      incomingUserId: ctx.userId('fd_manager'),
      incomingPassword: SEED_PW
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const snap = res.json.snapshot as Record<string, unknown>;
    assert.equal(snap.handoverDate, cairoToday());
    assert.equal((snap.shift as Record<string, unknown>).shiftDate, yesterdayStr);
  } finally {
    await close();
  }
});
