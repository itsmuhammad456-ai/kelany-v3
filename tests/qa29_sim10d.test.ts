import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { defaultContainerFor, listPaymentMethods } from '../server/services/paymentMethodService.ts';
import { advanceEligibility, requestAdvance } from '../server/services/advanceService.ts';
import { getAuthUserByToken } from '../server/middleware/auth.ts';

/**
 * QA29 — محاكاة مضغوطة 10 أيام تشغيل (SIM-10D) على بيئة محلية معزولة:
 * قاعدة SQLite مؤقتة تُحذف بعد الاختبار (عزل كامل، لا حي ولا مال حقيقي).
 * التواريخ الافتراضية 2027-02-19..2027-02-28 (اليوم العاشر حد شهر فبراير)
 * وبذرة مختلفة عن مولّد الخطة. حدود موثقة داخل الاختبار:
 * - تسجيل دخول إقامة مستقبلية يحتاج تجاوز مدير بسبب مكتوب (بوابة حقيقية).
 * - إقفال الليل لتاريخ مستقبلي مرفوض FUTURE_DATE، فالإقفال اليومي يتم على
 *   يوم العمل الحقيقي ثم إعادة فتح مدير بسبب (عدا اليوم العاشر)، ورفض
 *   التعديل على اليوم المغلق يُختبر فعليًا كل يوم.
 * - السلفة بسقفها تُطلب عبر الخدمة بتاريخ افتراضي asOfDate لأن واجهة API
 *   لا تقبل تاريخًا؛ الاعتماد والصرف عبر API.
 */
process.env.KELANY_DISABLE_PUSH_DRAIN = '1';
delete process.env.DATABASE_URL;

const START = '2027-02-19';
const SEED = 20270219;
let rngState = SEED;
function rnd(n: number): number {
  rngState = (rngState * 1103515245 + 12345) % 2147483648;
  return rngState % n;
}
function vdate(d: number): string {
  const dt = new Date(`${START}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + d);
  return dt.toISOString().slice(0, 10);
}
const money = (n: number) => Math.round(n * 100) / 100;

const counts: Record<string, { ok: number; total: number }> = {};
function counted(domain: string, ok: boolean) {
  counts[domain] ??= { ok: 0, total: 0 };
  counts[domain].total += 1;
  if (ok) counts[domain].ok += 1;
}
const perDay: Array<Record<string, number>> = [];

const dbPath = path.resolve(`./data/kelany-qa29-sim10d-${Date.now()}.db`);
let server: http.Server;
let baseUrl: string;

async function api(urlPath: string, options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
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
  let json: Record<string, any> = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, json };
}
async function login(u: string): Promise<string> {
  const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
  assert.equal(r.status, 200, `login ${u}: ${JSON.stringify(r.json)}`);
  return String(r.json.token);
}
function expect(domain: string, cond: boolean, label: string, extra?: unknown) {
  counted(domain, cond);
  assert.ok(cond, `${label}${extra !== undefined ? ` :: ${JSON.stringify(extra).slice(0, 400)}` : ''}`);
}

test.before(async () => {
  const app = createApp({ dbPath, seed: true });
  server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
test.after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(dbPath + suffix)) try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup */ }
  }
});

test('SIM-10D: 10 compressed operating days, zero-difference reconciliation', async () => {
  const db = getDb() as any;
  const mgr = await login('manager');
  const rec = await login('reception');
  const recNight = rec; const fdMgr = await login('fd_manager');
  const buffet = await login('buffet');
  const laundry = await login('laundry');
  const toursTok = await login('tours');
  const hk = await login('housekeeping');
  const hr = await login('hr');
  const treasurer = await login('treasurer');
  const pid = 1;

  // Containers by kind (EGP) + department defaults (098).
  const contByKind = (kind: string) => Number((db.prepare(
    "SELECT id FROM cash_containers WHERE property_id=? AND kind=? AND currency='EGP' AND is_active=true ORDER BY id LIMIT 1"
  ).get(pid, kind) as { id: number }).id);
  const cashCont = (await defaultContainerFor(db, pid, 'CASH', 'FRONT_DESK', 'EGP'))!;
  const laundryCont = await defaultContainerFor(db, pid, 'CASH', 'LAUNDRY', 'EGP');
  const toursCont = await defaultContainerFor(db, pid, 'CASH', 'TOURS', 'EGP');
  const bankCont = contByKind('BANK');
  const instaCont = bankCont; // InstaPay lands in the bank account container
  const fawryCont = contByKind('FAWRY');
  const walletCont = contByKind('WALLET');
  const mainCont = (db.prepare(
    `SELECT cbc.container_id AS id FROM cash_box_containers cbc JOIN cash_boxes cb ON cb.id=cbc.cash_box_id
     JOIN cash_containers cc ON cc.id=cbc.container_id WHERE cb.code='CB-MAIN' AND cc.currency='EGP' AND cc.kind='CASH' ORDER BY cbc.balance DESC LIMIT 1`
  ).get() as { id: number }).id;

  // Payment-method catalogue gates: cash first/default, folio second,
  // bank+InstaPay ONE method, Fawry own, wallet linked, no cheque,
  // SAR (no linked container) never appears.
  const methods = await listPaymentMethods(db, pid, 'FRONT_DESK');
  const codes = methods.map((m: any) => m.code);
  expect('payments', codes[0] === 'CASH' && methods[0]!.is_default === true, 'cash first+default', codes);
  expect('payments', codes[1] === 'FOLIO', 'folio second', codes);
  expect('payments', codes.filter((c: string) => c === 'BANK_INSTAPAY').length === 1 && !codes.includes('CHEQUE'), 'bank/instapay one, no cheque', codes);
  expect('payments', !methods.find((m: any) => m.code === 'CASH')!.currencies.includes('SAR'), 'currency without container hidden');

  // SIM employees for attendance/advance/payroll (virtual Feb 2027).
  const empIds: number[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await api('/api/hr/employees', {
      method: 'POST', token: hr,
      body: { employeeCode: `SIM-10D-E${i + 1}`, fullName: `موظف محاكاة ${i + 1}`, department: 'الاستقبال', jobTitle: 'موظف', hireDate: '2027-02-01', baseSalary: [6000, 4500, 3000][i], shiftName: 'MORNING', allowances: [], salaryEffectiveFrom: '2027-02-01' }
    });
    expect('hr', r.status === 201, 'create SIM employee', r.json);
    const id = Number(r.json.employee.id);
    db.prepare("UPDATE employees SET leave_policy='NONE' WHERE id=?").run(id);
    empIds.push(id);
  }

  const fdPortion = () => Number((db.prepare(
    `SELECT COALESCE(SUM(cbc.balance),0) AS b FROM cash_box_containers cbc JOIN cash_boxes cb ON cb.id=cbc.cash_box_id
     WHERE cb.code='CB-FD' AND cbc.container_id=?`
  ).get(cashCont) as { b: number }).b);

  async function openShift(token: string, name: string) {
    const r = await api('/api/shifts/open', { method: 'POST', token, body: { shiftName: name, openingCashCounted: money(fdPortion()) } });
    expect('shifts', r.status === 201, `open ${name}`, r.json);
    return Number(r.json.shift.id);
  }
  async function closeShift(token: string, id: number) {
    const r = await api(`/api/shifts/${id}/close`, { method: 'POST', token, body: { countedCash: money(fdPortion()) } });
    expect('shifts', r.status === 200, 'close shift', r.json);
    return r.json;
  }
  let proofPath = '';
  async function uploadProof(): Promise<string> {
    if (proofPath) return proofPath;
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const fd = new FormData();
    fd.append('file', new Blob([png], { type: 'image/png' }), 'sim10d-proof.png');
    const r = await api('/api/payments/proofs', { method: 'POST', token: rec, body: fd });
    expect('payments', r.status === 201, 'upload transfer proof', r.json);
    proofPath = String(r.json.path);
    return proofPath;
  }
  async function payAndApprove(bookingId: number, guestId: number, amount: number, method: string, containerId: number, key: string) {
    const r = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': key },
      body: { bookingId, guestId, containerId, paymentMethod: method, amount, notes: 'SIM-10D', gatewayReference: method === 'CASH' ? undefined : `SIM-10D-REF-${key}`, proofPhotoPath: method === 'CASH' ? undefined : await uploadProof() }
    });
    expect('payments', r.status === 201, `payment ${method} ${amount}`, r.json);
    if (r.json.approvalRequestId) {
      const dec = await api(`/api/approvals/${r.json.approvalRequestId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'SIM-10D اعتماد' } });
      expect('payments', dec.status === 200, 'approve payment', dec.json);
    }
    return r.json;
  }
  async function bookingDue(bookingId: number): Promise<number> {
    const r = await api(`/api/reservations/bookings/${bookingId}`, { token: rec });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return money(Number(r.json.financials.balanceDue));
  }

  type StayRef = { bookingId: number; stayId: number; roomId: number; guestId: number; outDay: number };
  const inHouse: StayRef[] = [];
  const simBookingIds: number[] = [];
  const methodRotation: Array<[string, number]> = [
    ['BANK_TRANSFER', bankCont], ['BANK_TRANSFER', instaCont], ['WALLET', fawryCont], ['WALLET', walletCont]
  ];

  for (let d = 0; d < 10; d++) {
    const V = vdate(d);
    const day: Record<string, number> = { day: d + 1 };
    perDay.push(day);
    const bump = (k: string, n = 1) => { day[k] = (day[k] || 0) + n; };

    // ---------- MORNING shift: arrivals, cash first, cancel/no-show ----------
    const morningId = await openShift(rec, 'MORNING');
    // Two open shifts impossible (real refusal).
    const second = await api('/api/shifts/open', { method: 'POST', token: fdMgr, body: { shiftName: 'MORNING', openingCashCounted: 0 } });
    expect('shifts', second.status === 409, 'two open shifts refused', second.json);

    const arrivals = 2;
    const avail = await api(`/api/reservations/availability?checkInDate=${V}&checkOutDate=${vdate(d + 3)}`, { token: rec });
    expect('front_office', avail.status === 200, 'availability', avail.json);
    const cleanRoomIds = new Set((db.prepare(
      "SELECT id FROM rooms WHERE property_id=? AND hk_status IN ('CLEAN','READY') AND status NOT IN ('OCCUPIED','MAINTENANCE','OUT_OF_SERVICE')"
    ).all(pid) as Array<{ id: number }>).map((r) => r.id));
    const rooms = (avail.json.rooms as Array<{ id: number }>).filter((r) => cleanRoomIds.has(r.id));
    assert.ok(rooms.length >= arrivals + 2, `rooms for day ${d + 1}: ${rooms.length}`);

    for (let a = 0; a < arrivals; a++) {
      const guestIds = (db.prepare('SELECT id FROM guests WHERE property_id=? ORDER BY id').all(pid) as Array<{id:number}>).map(g=>g.id);
      const guestId = guestIds[(d * 3 + a) % guestIds.length];
      const bk = await api('/api/reservations/bookings', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `sim10d-bk-${d}-${a}` },
        body: { primaryGuestId: guestId, notes: `SIM-10D-${V}`, stays: [{ roomId: rooms[a].id, checkInDate: V, checkOutDate: vdate(d + 2), adults: 1, guestIds: [guestId] }] }
      });
      expect('front_office', bk.status === 201, 'create booking', bk.json);
      const bookingId = Number(bk.json.bookingId);
      const stayId = Number(bk.json.stays[0].id);
      simBookingIds.push(bookingId);
      // Receptionist cannot check in a future virtual arrival; manager
      // override with written reason is the documented door.
      const recCi = await api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: rec, body: {} });
      expect('front_office', recCi.status === 409, 'future check-in refused for reception', recCi.json);
      const ci = await api(`/api/reservations/stays/${stayId}/check-in`, {
        method: 'POST', token: mgr, body: { earlyOverrideReason: `SIM-10D محاكاة مضغوطة يوم ${V}` }
      });
      expect('front_office', ci.status === 200, 'manager early check-in (virtual date)', ci.json);
      inHouse.push({ bookingId, stayId, roomId: rooms[a].id, guestId, outDay: d + 2 });
      bump('arrivals');
      // Cash first: partial cash collection on arrival.
      const due = await bookingDue(bookingId);
      if (due > 0) {
        await payAndApprove(bookingId, guestId, money(Math.min(due, 500 + rnd(500))), 'CASH', cashCont, `sim10d-cash-${d}-${a}`);
        bump('cash_collections');
      }
    }

    // Cancel one future booking + no-show another (alternate days both).
    {
      const mkFuture = async (idx: number) => {
        const bk = await api('/api/reservations/bookings', {
          method: 'POST', token: rec, headers: { 'Idempotency-Key': `sim10d-fut-${d}-${idx}` },
          body: { primaryGuestId: 1, notes: `SIM-10D-${V}-future`, stays: [{ roomId: rooms[arrivals + idx].id, checkInDate: vdate(d + 5), checkOutDate: vdate(d + 7), adults: 1, guestIds: [1] }] }
        });
        expect('front_office', bk.status === 201, 'future booking', bk.json);
        simBookingIds.push(Number(bk.json.bookingId));
        return Number(bk.json.stays[0].id);
      };
      const cancelStay = await mkFuture(0);
      const cancel = await api(`/api/reservations/stays/${cancelStay}/cancel`, {
        method: 'POST', token: mgr, body: { reason: 'SIM-10D إلغاء', cancellationFee: 0 }
      });
      expect('front_office', [200, 202].includes(cancel.status), 'cancel stay', cancel.json);
      if (cancel.status === 202 && cancel.json.approvalRequestId) {
        const dec = await api(`/api/approvals/${cancel.json.approvalRequestId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'SIM-10D' } });
        expect('front_office', dec.status === 200, 'approve cancel fee waiver', dec.json);
      }
      bump('cancellations');
      const nsStay = await mkFuture(1);
      const ns = await api(`/api/reservations/stays/${nsStay}/no-show`, {
        method: 'POST', token: mgr, body: { reason: 'SIM-10D عدم حضور' }
      });
      expect('front_office', ns.status === 200, 'no-show stay', ns.json);
      bump('no_show');
    }

    // Extension + room swap between two in-house stays.
    if (inHouse.length >= 1 && d % 2 === 0) {
      const s = inHouse[inHouse.length - 1];
      const ext = await api(`/api/reservations/stays/${s.stayId}`, {
        method: 'PATCH', token: rec, body: { checkOutDate: vdate(s.outDay + 1), reason: 'SIM-10D تمديد' }
      });
      expect('front_office', ext.status === 200, 'extend stay', ext.json);
      s.outDay += 1;
      bump('extensions');
    }
    if (inHouse.length >= 2) {
      const [sA, sB] = [inHouse[inHouse.length - 1], inHouse[inHouse.length - 2]];
      const swap = await api('/api/reservations/stays/swap', {
        method: 'POST', token: rec, body: { stayIdA: sA.stayId, stayIdB: sB.stayId, reason: 'SIM-10D نقل غرفة' }
      });
      expect('front_office', swap.status === 200, 'room swap/move', swap.json);
      [sA.roomId, sB.roomId] = [sB.roomId, sA.roomId];
      bump('room_moves');
    }
    await closeShift(rec, morningId);
    bump('shifts_closed');

    // ---------- EVENING shift: departments + guest portal ----------
    const eveningId = await openShift(recNight, 'EVENING');
    const host = inHouse[inHouse.length - 1];
    // Buffet: room charge (folio) + walk-in cash.
    const fbRoom = await api('/api/fb/orders', {
      method: 'POST', token: buffet, headers: { 'Idempotency-Key': `sim10d-fb-room-${d}` },
      body: { orderType: 'ROOM_CHARGE', bookingId: host.bookingId, stayId: host.stayId, items: [{ menuItemId: 1, quantity: 1 }] }
    });
    expect('buffet', fbRoom.status === 201, 'buffet room charge (folio)', fbRoom.json);
    const fbCash = await api('/api/fb/orders', {
      method: 'POST', token: buffet, headers: { 'Idempotency-Key': `sim10d-fb-cash-${d}` },
      body: { orderType: 'WALK_IN', customerName: 'SIM-10D', items: [{ menuItemId: 1, quantity: 1 }], containerId: cashCont }
    });
    expect('buffet', fbCash.status === 201, 'buffet walk-in cash', fbCash.json);
    bump('buffet_orders', 2);
    // Laundry: room charge + direct cash into laundry's own container.
    const lndRoom = await api('/api/laundry/orders', {
      method: 'POST', token: laundry,
      body: { bookingId: host.bookingId, stayId: host.stayId, roomId: host.roomId, guestId: host.guestId, billingMode: 'ROOM_CHARGE', items: [{ serviceId: 1, quantity: 2 }] }
    });
    expect('laundry', lndRoom.status === 201, 'laundry room charge', lndRoom.json);
    const laundryPortionBefore = Number((db.prepare(
      'SELECT COALESCE(SUM(balance),0) AS b FROM cash_box_containers WHERE container_id=?'
    ).get(laundryCont) as { b: number }).b);
    const lndCash = await api('/api/laundry/orders', {
      method: 'POST', token: laundry,
      body: { billingMode: 'DIRECT_PAYMENT', items: [{ serviceId: 1, quantity: 1 }], containerId: laundryCont }
    });
    expect('laundry', lndCash.status === 201, 'laundry direct cash', lndCash.json);
    const laundryPortionAfter = Number((db.prepare(
      'SELECT COALESCE(SUM(balance),0) AS b FROM cash_box_containers WHERE container_id=?'
    ).get(laundryCont) as { b: number }).b);
    expect('laundry', laundryPortionAfter > laundryPortionBefore, 'laundry cash lands in laundry container');
    bump('laundry_orders', 2);
    // Tours: direct cash + room charge, then partial company settlement.
    const tourDirect = await api('/api/tours/bookings', {
      method: 'POST', token: toursTok,
      body: { tourId: 1, tourDate: vdate(d + 1), customerName: 'SIM-10D', adults: 2, children: 0, billingMode: 'DIRECT_PAYMENT', containerId: toursCont }
    });
    expect('tours', tourDirect.status === 201, 'tour direct', tourDirect.json);
    const tourRoom = await api('/api/tours/bookings', {
      method: 'POST', token: toursTok,
      body: { tourId: 1, tourDate: vdate(d + 1), bookingId: host.bookingId, stayId: host.stayId, guestId: host.guestId, customerName: 'SIM-10D', adults: 1, children: 0, billingMode: 'ROOM_CHARGE' }
    });
    expect('tours', tourRoom.status === 201, 'tour room charge', tourRoom.json);
    bump('tours', 2);
    {
      const tb = db.prepare('SELECT supplier_id, total_cost AS cost_amount FROM tour_bookings WHERE id=?').get(Number(tourDirect.json.tourBookingId)) as any;
      const settleAmt = money(Math.min(200, Number(tb.cost_amount)));
      const settle = await api('/api/tours/settlements', {
        method: 'POST', token: mgr,
        body: { supplierId: tb.supplier_id, tourBookingId: Number(tourDirect.json.tourBookingId), amount: settleAmt, containerId: mainCont, note: 'SIM-10D تسوية شركة' }
      });
      expect('tours', settle.status === 201, 'tour company settlement', settle.json);
      bump('tour_settlements');
    }
    // Guest portal: token for in-house stay, request + claim; SOS on days 3,8.
    {
      const issued = await api('/api/guest-portal/tokens', { method: 'POST', token: recNight, body: { stayId: host.stayId, origin: baseUrl } });
      expect('guest_portal', issued.status === 201, 'issue portal token', issued.json);
      const token = new URL(issued.json.link).searchParams.get('token') || '';
      const reqType = d % 2 === 0 ? 'CLEANING_NOW' : 'TOWELS';
      const req = await api('/api/public/guest-portal/requests', {
        method: 'POST', body: { token, type: reqType, details: reqType === 'TOWELS' ? 'إيقاظ SIM-10D' : undefined }
      });
      expect('guest_portal', req.status === 201, `guest request ${reqType}`, req.json);
      const claim = await api(`/api/guest-portal/requests/${req.json.request.id}/status`, {
        method: 'POST', token: reqType === 'CLEANING_NOW' ? hk : recNight, body: { status: 'IN_PROGRESS' }
      });
      expect('guest_portal', claim.status === 200, 'claim guest request', claim.json);
      bump('guest_requests');
      if (d === 2 || d === 7) {
        const sos = await api('/api/public/guest-portal/requests', { method: 'POST', body: { token, type: 'SOS', details: 'SIM-10D طوارئ' } });
        expect('guest_portal', sos.status === 201, 'SOS request', sos.json);
        const sosClaim = await api(`/api/guest-portal/requests/${sos.json.request.id}/status`, {
          method: 'POST', token: recNight, body: { status: 'IN_PROGRESS' }
        });
        expect('guest_portal', sosClaim.status === 200, 'SOS claim stops alarm', sosClaim.json);
        bump('sos_claimed');
      }
    }
    // Maintenance ticket on a free room + resolve.
    {
      const freeRoom = (db.prepare(
        "SELECT id FROM rooms WHERE property_id=? AND status NOT IN ('OCCUPIED','MAINTENANCE','OUT_OF_SERVICE') ORDER BY id LIMIT 1"
      ).get(pid) as { id: number }).id;
      const tk = await api('/api/maintenance/tickets', {
        method: 'POST', token: recNight,
        body: { roomId: freeRoom, category: 'AC', priority: 'MEDIUM', title: `SIM-10D صيانة ${V}`, description: 'فحص محاكاة', stopSaleRoom: false }
      });
      expect('maintenance', tk.status === 201, 'maintenance ticket', tk.json);
      const done = await api(`/api/maintenance/tickets/${tk.json.id}`, {
        method: 'PATCH', token: mgr, body: { status: 'COMPLETED', resolutionNotes: 'SIM-10D تم' }
      });
      expect('maintenance', done.status === 200, 'resolve maintenance', done.json);
      bump('maintenance_tickets');
    }
    // Attendance (virtual date): present / late / absent / rest(leave).
    for (let e = 0; e < 3; e++) {
      const isRest = e === 1 && (d === 2 || d === 7);
      const isAbsent = e === 2 && d % 4 === 3;
      if (isRest) {
        const lv = await api('/api/hr/leaves', {
          method: 'POST', token: hr,
          body: { employeeId: empIds[e], leaveType: 'ANNUAL', startDate: V, endDate: V, reason: 'SIM-10D راحة' }
        });
        expect('hr', [200, 201].includes(lv.status), 'rest/leave day', lv.json);
        bump('rest_days');
        continue;
      }
      if (isAbsent) { bump('absences'); continue; }
      const late = e === 0 && d % 3 === 0;
      const inAt = `${V}T${late ? '07' : '06'}:00:00.000Z`; // 09:00 / 08:00 Cairo (UTC+2)
      const outAt = `${V}T14:00:00.000Z`;
      // Future punches cannot go through the correction API (it rightly
      // refuses future event times); plant device-style events in the
      // isolated DB, exactly like a fingerprint sync would land them.
      for (const [eventType, eventAt] of [['IN', inAt], ['OUT', outAt]] as const) {
        const r = db.prepare(
          `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, device_id)
           VALUES (?, ?, ?, ?, ?, 'FINGERPRINT', 'SIM-10D')`
        ).run(pid, empIds[e], eventAt, V, eventType);
        expect('hr', Number(r.changes) === 1, `attendance punch ${eventType}`);
      }
      bump(late ? 'late_arrivals' : 'present_days');
    }
    await closeShift(recNight, eveningId);
    bump('shifts_closed');

    // ---------- NIGHT shift: method rotation, departures, HK ----------
    const nightId = await openShift(rec, 'NIGHT');
    if (d === 0) {
      const cheque = await api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': 'sim10d-cheque' },
        body: { bookingId: host.bookingId, guestId: host.guestId, containerId: bankCont, paymentMethod: 'CHEQUE', amount: 100, gatewayReference: 'SIM-10D-CHQ', notes: 'SIM-10D شيك' }
      });
      expect('payments', cheque.status >= 400, 'cheque payment refused', cheque.json);
      bump('cheque_refusals');
    }
    {
      const [method, containerId] = methodRotation[d % methodRotation.length];
      const due = await bookingDue(host.bookingId);
      if (due > 0) {
        await payAndApprove(host.bookingId, host.guestId, money(Math.min(due, 300)), method, containerId, `sim10d-method-${d}`);
        bump('noncash_collections');
      }
    }
    // Departures whose virtual checkout arrived: settle folio then out.
    const departing = inHouse.filter((s) => s.outDay <= d + 1);
    for (const s of departing.slice(0, Math.max(0, inHouse.length - 2))) {
      const due = await bookingDue(s.bookingId);
      if (due > 0) await payAndApprove(s.bookingId, s.guestId, due, 'CASH', cashCont, `sim10d-settle-${s.stayId}`);
      const co = await api(`/api/reservations/stays/${s.stayId}/check-out`, { method: 'POST', token: rec, body: {} });
      expect('front_office', co.status === 200, 'check-out settled folio', co.json);
      inHouse.splice(inHouse.indexOf(s), 1);
      bump('departures');
      // HK: complete the checkout task, inspect to READY.
      const task = db.prepare(
        "SELECT id FROM housekeeping_tasks WHERE stay_id=? ORDER BY id DESC LIMIT 1"
      ).get(s.stayId) as { id: number } | undefined;
      if (task) {
        const taskRow = db.prepare('SELECT checklist_json FROM housekeeping_tasks WHERE id=?').get(task.id) as { checklist_json: string };
        const checklist = JSON.parse(taskRow.checklist_json || '[]').map((i: any) => ({ ...i, done: true }));
        const tick = await api(`/api/housekeeping/tasks/${task.id}`, { method: 'PATCH', token: mgr, body: { checklistJson: checklist } });
        expect('housekeeping', tick.status === 200, 'hk checklist ticked', tick.json);
        for (const status of ['IN_PROGRESS', 'SUBMITTED']) {
          const r = await api(`/api/housekeeping/tasks/${task.id}`, { method: 'PATCH', token: mgr, body: { status } });
          expect('housekeeping', r.status === 200, `hk task ${status}`, r.json);
        }
        const insp = await api(`/api/housekeeping/tasks/${task.id}/inspect`, { method: 'POST', token: mgr, body: { score: 95, pass: true } });
        expect('housekeeping', insp.status === 200, 'hk inspect pass', insp.json);
        const ready = await api(`/api/housekeeping/tasks/${task.id}`, { method: 'PATCH', token: mgr, body: { status: 'READY' } });
        expect('housekeeping', ready.status === 200, 'hk room READY', ready.json);
        bump('hk_tasks_completed');
      }
    }
    await closeShift(rec, nightId);
    bump('shifts_closed');

    // Advance at cap on day 5 (virtual asOfDate via service; approve+disburse via API).
    if (d === 4) {
      const hrUser = await getAuthUserByToken(db, hr);
      assert.ok(hrUser);
      const elig = await advanceEligibility(db, pid, empIds[0], hrUser, V);
      expect('hr', elig.remaining > 0, 'advance eligibility', elig);
      const advAmt = money(Math.min(500, elig.remaining));
      const adv = await requestAdvance(db, pid, { employeeId: empIds[0], amount: advAmt, installments: 1, reason: 'SIM-10D سلفة', asOfDate: V }, hrUser);
      expect('hr', Number(adv.id) > 0, 'advance within earned cap', adv);
      // Over-cap second request refused.
      let refused = false;
      try {
        await requestAdvance(db, pid, { employeeId: empIds[0], amount: money(elig.remaining + 1000), installments: 1, reason: 'SIM-10D فوق السقف', asOfDate: V }, hrUser);
      } catch (err: any) { refused = err?.code === 'ADVANCE_OVER_EARNED_CAP'; }
      expect('hr', refused, 'advance over cap refused');
      const { createApprovalRequest } = await import('../server/services/approvalService.ts');
      const approval = await createApprovalRequest(db, {
        propertyId: pid, operationType: 'SALARY_ADVANCE', entityType: 'EMPLOYEE_ADVANCE', entityId: Number(adv.id),
        amount: advAmt, currency: 'EGP', reason: 'SIM-10D سلفة', payload: { advanceId: Number(adv.id) }, requestedBy: hrUser.id
      });
      db.prepare('UPDATE employee_advances SET approval_request_id=? WHERE id=?').run(approval.id, adv.id);
      const dec = await api(`/api/approvals/${approval.id}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'SIM-10D' } });
      expect('hr', dec.status === 200, 'approve advance', dec.json);
      const disb = await api(`/api/hr/advances/${adv.id}/disburse`, { method: 'POST', token: treasurer, body: { containerId: mainCont } });
      expect('hr', disb.status === 200, 'disburse advance', disb.json);
      bump('advances_disbursed');
    }

    // ---------- Day 10: payroll dry-run + month close (Feb 2027) ----------
    if (d === 9) {
      // A future-month payroll is rightly refused; the closest real
      // equivalent is the current business month in the isolated DB.
      const futureRun = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: '2027-02' } });
      expect('payroll', futureRun.status === 400, 'future payroll month refused', futureRun.json);
      const periodMonth = new Date().toISOString().slice(0, 7);
      const runRes = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth } });
      expect('payroll', runRes.status === 201, `payroll run ${periodMonth}`, runRes.json);
      const runId = Number(runRes.json.run.id);
      const sub = await api(`/api/hr/payroll/runs/${runId}/submit`, { method: 'POST', token: hr });
      expect('payroll', sub.status === 200, 'submit payroll', sub.json);
      const appr = await api(`/api/approvals/${sub.json.approvalRequestId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'SIM-10D مسير' } });
      expect('payroll', appr.status === 200, 'approve payroll', appr.json);
      const pay = await api(`/api/hr/payroll/runs/${runId}/pay`, { method: 'POST', token: treasurer, body: { containerId: mainCont } });
      expect('payroll', pay.status === 200, 'pay payroll', pay.json);
      const close = await api('/api/hr/payroll/month-close', { method: 'POST', token: mgr, body: { periodMonth, notes: 'SIM-10D إقفال شهر' } });
      expect('payroll', close.status === 200, 'month close', close.json);
      const close2 = await api('/api/hr/payroll/month-close', { method: 'POST', token: mgr, body: { periodMonth } });
      expect('payroll', close2.status === 409, 'second month close refused', close2.json);
      const newRun = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth } });
      expect('payroll', newRun.status === 409, 'run in closed month refused', newRun.json);
      bump('payroll_runs_paid'); bump('month_closes');
    }

    // ---------- Night close (real business day) + closed-day refusal ----------
    const review = await api('/api/night-audit/review', { token: mgr });
    expect('night_close', review.status === 200, 'night review', review.json);
    const bizDate = String(review.json.review.date);
    const closed = await api('/api/night-audit/close', {
      method: 'POST', token: mgr,
      body: { date: bizDate, confirmations: { cashCounted: true, arrivalsReviewed: true, duesReviewed: true }, overrideReason: `SIM-10D إقفال يوم محاكاة ${d + 1} (${V})` }
    });
    expect('night_close', closed.status === 200, `night close day ${d + 1}`, closed.json);
    bump('night_closes');
    // Backdated edit into closed day refused (manager payment, DAY_CLOSED).
    const backdated = await api('/api/payments', {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': `sim10d-backdated-${d}` },
      body: { bookingId: simBookingIds[0], guestId: 1, containerId: cashCont, paymentMethod: 'CASH', amount: 10, notes: 'SIM-10D تعديل يوم مغلق' }
    });
    expect('night_close', backdated.status === 409 && backdated.json.error === 'DAY_CLOSED', 'closed-day edit refused', backdated.json);
    bump('closed_day_refusals');
    if (d < 9) {
      const reopen = await api('/api/night-audit/reopen', {
        method: 'POST', token: mgr, body: { date: bizDate, reason: `SIM-10D إعادة فتح لاستكمال محاكاة اليوم ${d + 2}` }
      });
      expect('night_close', reopen.status === 200, 'manager reopen with reason', reopen.json);
      bump('night_reopens');
    }
  }

  // ================= Zero-difference reconciliation =================
  const recon: Record<string, number> = {};
  // 1) Trial balance balanced (API + raw journal lines).
  const tb = await api('/api/accounting/trial-balance', { token: mgr });
  expect('reconciliation', tb.status === 200 && tb.json.totals.is_balanced === true, 'trial balance balanced', tb.json.totals);
  const jl = db.prepare('SELECT COALESCE(SUM(debit),0) AS dr, COALESCE(SUM(credit),0) AS cr FROM journal_lines').get() as any;
  recon.trial_balance_diff = money(Math.abs(Number(jl.dr) - Number(jl.cr)));
  expect('reconciliation', recon.trial_balance_diff === 0, 'journal debit=credit', jl);
  recon.trial_balance_total = money(Number(jl.dr));

  // 2) Containers vs journal: each container's box portions sum to its
  // balance, and container GL account balance matches (EGP containers).
  const contRows = db.prepare(
    `SELECT cc.id, cc.code, cc.currency, cc.current_balance, cc.account_id,
            COALESCE((SELECT SUM(cbc.balance) FROM cash_box_containers cbc WHERE cbc.container_id=cc.id),0) AS portions
     FROM cash_containers cc WHERE cc.property_id=?`
  ).all(pid) as Array<any>;
  let contDiff = 0;
  for (const c of contRows) contDiff = Math.max(contDiff, Math.abs(money(Number(c.current_balance) - Number(c.portions))));
  recon.containers_portions_diff = money(contDiff);
  expect('reconciliation', recon.containers_portions_diff === 0, 'container balance = sum of box portions', contRows);
  // Main safe aggregate: CB-MAIN portion of the main container equals
  // the container balance minus other boxes' portions (aggregate only).
  const mainPortions = db.prepare(
    `SELECT cb.code, cbc.balance FROM cash_box_containers cbc JOIN cash_boxes cb ON cb.id=cbc.cash_box_id WHERE cbc.container_id=?`
  ).all(mainCont) as Array<any>;
  recon.main_container_portions = mainPortions.length;
  expect('reconciliation', mainPortions.some((p) => p.code === 'CB-MAIN'), 'main safe aggregate portion exists', mainPortions);

  // 3) Folio: charges − approved payments = balance due, per SIM booking.
  let folioDiff = 0;
  let folioChecked = 0;
  for (const bookingId of simBookingIds) {
    const charges = Number((db.prepare(
      'SELECT COALESCE(SUM(total_amount),0) AS t FROM folio_charges WHERE booking_id=?'
    ).get(bookingId) as { t: number }).t);
    const paid = Number((db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN direction='INBOUND' THEN COALESCE(amount_booking_currency,amount)
                                WHEN direction='REFUND' THEN -COALESCE(amount_booking_currency,amount) ELSE 0 END),0) AS t
       FROM payments WHERE booking_id=? AND status='APPROVED'`
    ).get(bookingId) as { t: number }).t);
    const due = await bookingDue(bookingId);
    folioDiff = Math.max(folioDiff, Math.abs(money(charges - paid - due)));
    folioChecked += 1;
  }
  recon.folio_bookings_checked = folioChecked;
  recon.folio_diff = money(folioDiff);
  expect('reconciliation', recon.folio_diff === 0, 'folio = charges − payments', recon);

  // 4) Occupied rooms vs checked-in stays.
  const occRooms = Number((db.prepare("SELECT COUNT(*) AS c FROM rooms WHERE property_id=? AND status='OCCUPIED'").get(pid) as { c: number }).c);
  const inStays = Number((db.prepare("SELECT COUNT(*) AS c FROM stays WHERE property_id=? AND status='CHECKED_IN'").get(pid) as { c: number }).c);
  recon.occupied_rooms = occRooms;
  recon.checked_in_stays = inStays;
  expect('reconciliation', occRooms === inStays, 'occupied rooms = checked-in stays', recon);

  // 5) READY rooms have no blocking (open stop-sale/urgent) fault.
  const readyBlocked = Number((db.prepare(
    `SELECT COUNT(*) AS c FROM rooms r WHERE r.property_id=? AND r.hk_status='READY'
     AND EXISTS (SELECT 1 FROM maintenance_requests m WHERE m.room_id=r.id AND m.status NOT IN ('RESOLVED','CLOSED','CANCELLED','COMPLETED')
                 AND (m.stop_sale_room=true OR m.priority='URGENT'))`
  ).get(pid) as { c: number }).c);
  recon.ready_with_blocking_fault = readyBlocked;
  expect('reconciliation', readyBlocked === 0, 'no READY room with blocking fault');

  // 6) Tour company due = cost − settled (all tour bookings).
  const tourAgg = db.prepare(
    `SELECT COALESCE(SUM(total_cost),0) AS cost FROM tour_bookings WHERE property_id=? AND status NOT IN ('CANCELLED')`
  ).get(pid) as { cost: number };
  const settledAgg = db.prepare(
    `SELECT (SELECT COALESCE(SUM(a.amount),0) FROM tour_settlement_allocations a
             JOIN tour_bookings tb ON tb.id=a.tour_booking_id WHERE tb.property_id=? AND tb.status NOT IN ('CANCELLED'))
          + (SELECT COALESCE(SUM(historical_supplier_paid_amount),0) FROM tour_bookings
             WHERE property_id=? AND status NOT IN ('CANCELLED')) AS s`
  ).get(pid, pid) as { s: number };
  const control = await api('/api/tours/control', { token: mgr });
  expect('reconciliation', control.status === 200, 'tours control', control.json);
  const controlDue = money((control.json.rows as Array<any>).reduce((s, r) => s + Number(r.due || 0), 0));
  recon.tour_cost = money(Number(tourAgg.cost));
  recon.tour_settled = money(Number(settledAgg.s));
  recon.tour_due_control = controlDue;
  recon.tour_due_diff = money(Math.abs(money(Number(tourAgg.cost) - Number(settledAgg.s)) - controlDue));
  expect('reconciliation', recon.tour_due_diff === 0, 'tour due = cost − settled', recon);

  console.log(JSON.stringify({ label: 'SIM-10D', start: START, seed: SEED, perDay, counts, recon }, null, 2));
});
