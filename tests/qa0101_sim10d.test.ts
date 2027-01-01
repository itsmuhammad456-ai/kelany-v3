import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { defaultContainerFor, listPaymentMethods, resolvePaymentContainer } from '../server/services/paymentMethodService.ts';
import { advanceEligibility, requestAdvance } from '../server/services/advanceService.ts';
import { getAuthUserByToken } from '../server/middleware/auth.ts';
import { ensureFiscalYearPeriods, postJournalEntry, reverseJournalEntry } from '../server/services/accountingService.ts';

/**
 * QA0101 — محاكاة مضغوطة 10 أيام تشغيل (SIM-10D) على بيئة محلية معزولة:
 * قاعدة SQLite مؤقتة تُحذف بعد الاختبار (عزل كامل، لا حي ولا مال حقيقي).
 * التواريخ الافتراضية 2027-01-01..2027-01-10 وبذرة 20270101 من مولّد
 * المحاكاة (وصول مخطط 84). زاوية اليوم: بداية سنة جديدة — 6 إقامات
 * بدأت في ديسمبر 2026 وتكمل في يناير 2027 (12 ليلة غرفة في ديسمبر
 * و12 في يناير، إيراد كل ليلة في سنتها)، مصروفات أساسية يناير تبدأ
 * من الصفر بلا ترحيل من ديسمبر ودفع جزئي، مسير يناير جزئي تجريبي
 * في اليوم العاشر مع إقفال شهره، ثم إقفال الفترة المالية 2026-12
 * ورفض قيد مؤرخ داخلها وقبول قيد يناير 2027 وعكسه.
 * حدود موثقة: تسجيل دخول إقامة مستقبلية بتجاوز مدير بسبب مكتوب
 * (يوم 1 يناير هو اليوم الحقيقي فالاستقبال يدخّله بنفسه)؛ إقفال
 * الليل لتاريخ مستقبلي مرفوض فالإقفال اليومي على يوم العمل الحقيقي
 * ثم إعادة فتح مدير بسبب (عدا اليوم العاشر)؛ السلفة عبر الخدمة
 * بتاريخ افتراضي asOfDate والاعتماد والصرف عبر API.
 */
process.env.KELANY_DISABLE_PUSH_DRAIN = '1';
delete process.env.DATABASE_URL;

const START = '2027-01-01';
const SEED = 20270101;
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

const dbPath = path.resolve(`./data/kelany-qa0101-sim0101-${Date.now()}.db`);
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
  let peakOccupancy = 0;

  // QA30 angle: higher occupancy — 35 marked SIM0101 rooms created in the
  // isolated DB through the real rooms API, plus USD enabled at a stored
  // test rate (50) so buffet/laundry USD and USD transfer can run.
  db.prepare(
    `INSERT INTO hotel_settings (property_id, setting_key, setting_value, updated_at)
     VALUES (1, 'active_currencies', 'EGP, USD', ?)
     ON CONFLICT(property_id, setting_key) DO UPDATE SET setting_value = excluded.setting_value`
  ).run(new Date().toISOString());
  db.prepare(
    `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual)
     VALUES (1, 'USD', 'EGP', 50, 'TEST', ?, false)`
  ).run(new Date().toISOString());
  {
    const seedRoom = db.prepare('SELECT building_id, floor_id, room_type_id FROM rooms WHERE property_id=? ORDER BY id LIMIT 1').get(pid) as any;
    for (let i = 1; i <= 28; i++) {
      const r = await api('/api/rooms', {
        method: 'POST', token: mgr,
        body: { buildingId: seedRoom.building_id, floorId: seedRoom.floor_id, roomTypeId: seedRoom.room_type_id, roomNumber: `SIM0101-${String(i).padStart(2, '0')}`, notes: 'SIM-10D غرفة محاكاة معلّمة' }
      });
      expect('rooms_setup', r.status === 201, `create SIM0101 room ${i}`, r.json);
      const st = await api(`/api/rooms/${r.json.id}/status`, { method: 'PATCH', token: mgr, body: { status: 'AVAILABLE', reason: 'SIM-10D تجهيز' } });
      expect('rooms_setup', st.status === 200, 'SIM0101 room available/clean', st.json);
    }
  }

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
  const usdCashCont = Number((db.prepare("SELECT id FROM cash_containers WHERE code='CNT-USD-CASH'").get() as { id: number }).id);
  const usdBankCont = Number((db.prepare("SELECT id FROM cash_containers WHERE code='CNT-USD-BANK'").get() as { id: number }).id);
  const mainBoxId = Number((db.prepare("SELECT id FROM cash_boxes WHERE code='CB-MAIN'").get() as { id: number }).id);
  const walletRow = db.prepare('SELECT name_ar, provider FROM cash_containers WHERE id=?').get(walletCont) as any;
  expect('payments', String(walletRow.provider || '').includes('ETISALAT') || String(walletRow.name_ar).includes('اتصالات'), 'sole e-wallet is Etisalat Cash', walletRow);

  // Payment-method catalogue gates: cash first/default, folio second,
  // bank+InstaPay ONE method, Fawry own, wallet linked, no cheque,
  // SAR (no linked container) never appears.
  const methods = await listPaymentMethods(db, pid, 'FRONT_DESK');
  const codes = methods.map((m: any) => m.code);
  expect('payments', codes[0] === 'CASH' && methods[0]!.is_default === true, 'cash first+default', codes);
  expect('payments', codes[1] === 'FOLIO', 'folio second', codes);
  expect('payments', codes.filter((c: string) => c === 'BANK_INSTAPAY').length === 1 && !codes.includes('CHEQUE'), 'bank/instapay one, no cheque', codes);
  expect('payments', !methods.find((m: any) => m.code === 'CASH')!.currencies.includes('SAR'), 'currency without container hidden');
  // QA30 matrix: USD bank transfer belongs to accommodation (FRONT_DESK)
  // only; buffet/laundry/tours USD is cash/folio only, InstaPay EGP-only.
  expect('payments', JSON.stringify(methods.find((m: any) => m.code === 'BANK_INSTAPAY')!.currencies) === JSON.stringify(['EGP', 'USD']), 'front desk bank/instapay EGP+USD', methods.find((m: any) => m.code === 'BANK_INSTAPAY'));
  for (const dept of ['FB', 'LAUNDRY', 'TOURS']) {
    const dm = await listPaymentMethods(db, pid, dept);
    const bank = dm.find((m: any) => m.code === 'BANK_INSTAPAY');
    expect('payments', !bank || JSON.stringify(bank.currencies) === JSON.stringify(['EGP']), `${dept} bank/instapay EGP only (no USD transfer)`, bank);
    expect('payments', dm.find((m: any) => m.code === 'CASH')!.currencies.includes('USD'), `${dept} USD cash available`);
    expect('payments', !dm.some((m: any) => m.code === 'CHEQUE'), `${dept} no cheque`);
    let refused = false;
    try { await resolvePaymentContainer(db, pid, { methodCode: 'BANK_INSTAPAY', department: dept, currency: 'USD' }); } catch { refused = true; }
    expect('payments', refused, `${dept} USD transfer resolution refused`);
  }
  {
    let refused = false;
    try { await resolvePaymentContainer(db, pid, { methodCode: 'CASH', department: 'FRONT_DESK', currency: 'EUR' }); } catch { refused = true; }
    expect('payments', refused, 'EUR (no container) resolution refused');
    const usdFd = await resolvePaymentContainer(db, pid, { methodCode: 'BANK_INSTAPAY', department: 'FRONT_DESK', currency: 'USD' });
    expect('payments', Number(usdFd.container?.id) === usdBankCont, 'USD transfer resolves to Booking USD account', usdFd.container);
  }

  // SIM employees for attendance/advance/payroll (hired Dec 2026, virtual Jan 2027).
  const empIds: number[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await api('/api/hr/employees', {
      method: 'POST', token: hr,
      body: { employeeCode: `SIM-10D-E${i + 1}`, fullName: `موظف محاكاة ${i + 1}`, department: 'الاستقبال', jobTitle: 'موظف', hireDate: '2026-12-01', baseSalary: [6000, 4500, 3000][i], shiftName: 'MORNING', allowances: [], salaryEffectiveFrom: '2026-12-01' }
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
  const fdMgrId = Number((db.prepare("SELECT id FROM users WHERE username='fd_manager'").get() as { id: number }).id);
  async function closeShift(token: string, id: number) {
    // Custody handover at every shift change (30 over the simulation):
    // reception hands the drawer custody to the front-desk manager, who
    // accepts; handover moves no money (recon proves it at the end).
    const portion = money(fdPortion());
    if (portion > 0) {
      const ho = await api(`/api/shifts/${id}/handovers`, {
        method: 'POST', token, body: { toUserId: fdMgrId, containerId: cashCont, amount: money(Math.min(100, portion)), note: 'SIM-10D تسليم وردية' }
      });
      expect('shifts', ho.status === 201, 'custody handover created', ho.json);
      const acc = await api(`/api/shifts/handovers/${ho.json.handover.id}/accept`, { method: 'POST', token: fdMgr, body: {} });
      expect('shifts', acc.status === 200, 'custody handover accepted', acc.json);
    }
    const r = await api(`/api/shifts/${id}/close`, { method: 'POST', token, body: { countedCash: money(fdPortion()) } });
    expect('shifts', r.status === 200, 'close shift', r.json);
    return r.json;
  }
  let proofPath = '';
  async function uploadProof(): Promise<string> {
    if (proofPath) return proofPath;
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const fd = new FormData();
    fd.append('file', new Blob([png], { type: 'image/png' }), 'sim0101-proof.png');
    const r = await api('/api/payments/proofs', { method: 'POST', token: rec, body: fd });
    expect('payments', r.status === 201, 'upload transfer proof', r.json);
    proofPath = String(r.json.path);
    return proofPath;
  }
  async function payAndApprove(bookingId: number, guestId: number, amount: number, method: string, containerId: number, key: string, currency = 'EGP') {
    const r = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': key },
      body: { bookingId, guestId, containerId, paymentMethod: method, currency, originalAmount: amount, amount: currency === 'EGP' ? amount : undefined, notes: 'SIM-10D', gatewayReference: method === 'CASH' ? undefined : `SIM-10D-REF-${key}`, proofPhotoPath: method === 'CASH' ? undefined : await uploadProof() }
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
  const methodRotation: Array<[string, number, string, number]> = [
    ['BANK_TRANSFER', bankCont, 'EGP', 300], ['BANK_TRANSFER', usdBankCont, 'USD', 6],
    ['WALLET', fawryCont, 'EGP', 300], ['WALLET', walletCont, 'EGP', 300],
    ['CASH', usdCashCont, 'USD', 6]
  ];


  // ===== New-year angle setup: 6 stays that began in Dec 2026 and
  // continue into Jan 2027 (2 each: Dec 29->Jan 2, Dec 30->Jan 3,
  // Dec 31->Jan 4 = 12 room-nights in 2026 + 12 in 2027). =====
  const crossYearStayIds: number[] = [];
  const crossYearBookingIds: number[] = [];
  {
    const crossRooms = db.prepare(
      "SELECT id FROM rooms WHERE property_id=? AND room_number LIKE 'SIM0101-%' AND hk_status IN ('CLEAN','READY') ORDER BY id LIMIT 6"
    ).all(pid) as Array<{ id: number }>;
    expect('new_year', crossRooms.length === 6, 'six clean SIM rooms for cross-year stays');
    const guestIds = (db.prepare('SELECT id FROM guests WHERE property_id=? ORDER BY id').all(pid) as Array<{id:number}>).map(g=>g.id);
    const spans: Array<[string, string, number]> = [
      ['2026-12-29', '2027-01-02', 1], ['2026-12-29', '2027-01-02', 1],
      ['2026-12-30', '2027-01-03', 2], ['2026-12-30', '2027-01-03', 2],
      ['2026-12-31', '2027-01-04', 3], ['2026-12-31', '2027-01-04', 3],
    ];
    for (let i = 0; i < spans.length; i++) {
      const [ciDate, coDate, outDay] = spans[i];
      const guestId = guestIds[i % guestIds.length];
      const bk = await api('/api/reservations/bookings', {
        method: 'POST', token: mgr, headers: { 'Idempotency-Key': `sim0101-cross-${i}` },
        body: { primaryGuestId: guestId, notes: `SIM-10D-cross-year-${ciDate}`, stays: [{ roomId: crossRooms[i].id, checkInDate: ciDate, checkOutDate: coDate, adults: 1, guestIds: [guestId] }] }
      });
      expect('new_year', bk.status === 201, `cross-year booking ${ciDate}->${coDate}`, bk.json);
      const bookingId = Number(bk.json.bookingId);
      const stayId = Number(bk.json.stays[0].id);
      simBookingIds.push(bookingId);
      crossYearBookingIds.push(bookingId);
      crossYearStayIds.push(stayId);
      const ci = await api(`/api/reservations/stays/${stayId}/check-in`, {
        method: 'POST', token: mgr, body: { earlyOverrideReason: 'SIM-10D إقامة بدأت في ديسمبر وتكمل في يناير' }
      });
      expect('new_year', ci.status === 200, 'cross-year stay checked in', ci.json);
      inHouse.push({ bookingId, stayId, roomId: crossRooms[i].id, guestId, outDay });
    }
    // Room-night revenue split across the year boundary: each night's
    // value lands in its own year (night-audit room-night definition:
    // checked-in/out stay covering that night at its nightly rate).
    const nightValue = (date: string) => {
      const row = db.prepare(
        `SELECT COUNT(*) AS rooms, COALESCE(SUM(nightly_rate),0) AS amount FROM stays
         WHERE id IN (${crossYearStayIds.join(',')}) AND status IN ('CHECKED_IN','CHECKED_OUT')
           AND check_in_date <= ? AND check_out_date > ?`
      ).get(date, date) as any;
      return { rooms: Number(row.rooms), amount: money(Number(row.amount)) };
    };
    const decNights: Array<[string, number]> = [['2026-12-29',2],['2026-12-30',4],['2026-12-31',6]];
    const janNights: Array<[string, number]> = [['2027-01-01',6],['2027-01-02',4],['2027-01-03',2]];
    let decRoomNights = 0; let janRoomNights = 0; let decRevenue = 0; let janRevenue = 0;
    for (const [date, rooms] of decNights) {
      const v = nightValue(date);
      expect('new_year', v.rooms === rooms, `Dec night ${date} rooms`, v);
      decRoomNights += v.rooms; decRevenue = money(decRevenue + v.amount);
    }
    for (const [date, rooms] of janNights) {
      const v = nightValue(date);
      expect('new_year', v.rooms === rooms, `Jan night ${date} rooms`, v);
      janRoomNights += v.rooms; janRevenue = money(janRevenue + v.amount);
    }
    expect('new_year', decRoomNights === 12 && janRoomNights === 12, '12 room-nights in 2026 + 12 in 2027', { decRoomNights, janRoomNights });
    expect('new_year', nightValue('2026-12-31').amount === nightValue('2027-01-01').amount && nightValue('2026-12-31').rooms === 6,
      'New Year night value identical both sides of midnight');
    // The night-audit review itself must see the Dec 31 / Jan 1 nights.
    for (const date of ['2026-12-31', '2027-01-01']) {
      const rev = await api(`/api/night-audit/review?date=${date}`, { token: mgr });
      const rooms = (rev.json.review.revenue.roomNightByCurrency as Array<any>).reduce((n, r) => n + Number(r.rooms || 0), 0);
      expect('new_year', rev.status === 200 && rooms >= 6, `night review ${date} sees cross-year rooms`, rev.json.review.revenue);
    }
    (globalThis as any).__sim0101Cross = { decRoomNights, janRoomNights, decRevenue, janRevenue };
  }

  // ===== January essentials from zero: no December entries exist, the
  // January board starts unpaid at the full expected amount. =====
  let essentialEntryId = 0;
  {
    const itemsRes = await api('/api/monthly-essentials/items', { token: mgr });
    expect('essentials', itemsRes.status === 200, 'essentials items', itemsRes.json);
    const rent = (itemsRes.json.items as Array<any>).find((i) => i.name_ar === 'إيجار');
    expect('essentials', !!rent && Number(rent.expected_amount) === 0, 'seed rent carries no invented amount', rent);
    const put = await api(`/api/monthly-essentials/items/${rent.id}`, {
      method: 'PUT', token: mgr, body: { expectedAmount: 100000, dueDay: 1 }
    });
    expect('essentials', put.status === 200, 'set SIM rent expected 100000', put.json);
    const decEntries = Number((db.prepare(
      "SELECT COUNT(*) AS c FROM monthly_essential_entries WHERE property_id=? AND month='2026-12'"
    ).get(pid) as { c: number }).c);
    expect('essentials', decEntries === 0, 'no December essentials carried into January', { decEntries });
    const janView = await api('/api/monthly-essentials?month=2027-01', { token: mgr });
    expect('essentials', janView.status === 200, 'January essentials board', janView.json?.error);
    const line = (janView.json.entries as Array<any>).find((e) => e.nameAr === 'إيجار');
    expect('essentials', !!line && line.paidAmount === 0 && line.remainingAmount === 100000,
      'January rent starts from zero: paid 0, remaining 100000', line);
    expect('essentials', Number(janView.json.totals.totalPaid) === 0, 'January essentials total paid = 0 at start', janView.json.totals);
    essentialEntryId = Number(line.entryId);
    const recView = await api('/api/monthly-essentials?month=2027-01', { token: rec });
    expect('essentials', recView.status === 403, 'reception cannot see essentials board', recView.json);
  }

  for (let d = 0; d < 10; d++) {
    const V = vdate(d);
    const day: Record<string, number> = { day: d + 1 };
    perDay.push(day);
    const bump = (k: string, n = 1) => { day[k] = (day[k] || 0) + n; };

    // No open shift in his name => receptionist read-only (server-side).
    {
      const write = await api('/api/reservations/bookings', { method: 'POST', token: rec, body: {} });
      expect('shifts', write.status === 403 && write.json.error === 'SHIFT_REQUIRED', 'reception no-shift write refused', write.json);
      const read = await api('/api/rooms', { token: rec });
      expect('shifts', read.status === 200, 'reception no-shift read allowed', read.json?.error);
      bump('no_shift_read_only_checks');
    }
    // ---------- MORNING shift: arrivals, cash first, cancel/no-show ----------
    const morningId = await openShift(rec, 'MORNING');
    // Two open shifts impossible (real refusal).
    const second = await api('/api/shifts/open', { method: 'POST', token: fdMgr, body: { shiftName: 'MORNING', openingCashCounted: 0 } });
    expect('shifts', second.status === 409, 'two open shifts refused', second.json);

    const arrivals = [7, 7, 8, 9, 8, 11, 4, 10, 10, 10][d]; // plan seed 20270101 (arrivals 84)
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
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `sim0101-bk-${d}-${a}` },
        body: { primaryGuestId: guestId, notes: `SIM-10D-${V}`, stays: [{ roomId: rooms[a].id, checkInDate: V, checkOutDate: vdate(d + 2), adults: 1, guestIds: [guestId] }] }
      });
      expect('front_office', bk.status === 201, 'create booking', bk.json);
      const bookingId = Number(bk.json.bookingId);
      const stayId = Number(bk.json.stays[0].id);
      simBookingIds.push(bookingId);
      if (d === 0) {
        // 2027-01-01 is the real business day: reception checks in itself.
        const ci = await api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: rec, body: {} });
        expect('front_office', ci.status === 200, 'reception same-day check-in (Jan 1)', ci.json);
      } else {
        // Receptionist cannot check in a future virtual arrival; manager
        // override with written reason is the documented door.
        const recCi = await api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: rec, body: {} });
        expect('front_office', recCi.status === 409, 'future check-in refused for reception', recCi.json);
        const ci = await api(`/api/reservations/stays/${stayId}/check-in`, {
          method: 'POST', token: mgr, body: { earlyOverrideReason: `SIM-10D محاكاة مضغوطة يوم ${V}` }
        });
        expect('front_office', ci.status === 200, 'manager early check-in (virtual date)', ci.json);
      }
      inHouse.push({ bookingId, stayId, roomId: rooms[a].id, guestId, outDay: d + 2 });
      bump('arrivals');
      // Cash first: partial cash collection on arrival.
      const due = await bookingDue(bookingId);
      if (due > 0) {
        await payAndApprove(bookingId, guestId, money(Math.min(due, 500 + rnd(500))), 'CASH', cashCont, `sim0101-cash-${d}-${a}`);
        bump('cash_collections');
      }
    }

    peakOccupancy = Math.max(peakOccupancy, inHouse.length);
    day.occupied_after_arrivals = inHouse.length;
    if (d === 0) {
      // New-year angle: the 6 December-started stays are in house on
      // Jan 1 and availability answers across the boundary both ways.
      const crossing = inHouse.filter((s) => crossYearStayIds.includes(s.stayId)).length;
      expect('new_year', crossing === 6, 'Dec-started stays in house on Jan 1', { crossing });
      day.cross_year_stays_in_house = crossing;
      const janAvail = await api('/api/reservations/availability?checkInDate=2027-01-01&checkOutDate=2027-01-03', { token: rec });
      expect('new_year', janAvail.status === 200, 'Jan 2027 availability answers', janAvail.json?.error);
    }
    // Cancel one future booking + no-show another (alternate days both).
    {
      const mkFuture = async (idx: number) => {
        const bk = await api('/api/reservations/bookings', {
          method: 'POST', token: rec, headers: { 'Idempotency-Key': `sim0101-fut-${d}-${idx}` },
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

    // Tentative hold: holds the room, cannot check in, release frees it.
    {
      const tRoom = rooms[arrivals + 2].id;
      const tbk = await api('/api/reservations/bookings', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `sim0101-tent-${d}` },
        body: { primaryGuestId: 1, status: 'TENTATIVE', notes: `SIM-10D-${V}-tentative`, stays: [{ roomId: tRoom, checkInDate: vdate(d + 6), checkOutDate: vdate(d + 8), adults: 1, guestIds: [1] }] }
      });
      expect('front_office', tbk.status === 201, 'tentative booking created', tbk.json);
      simBookingIds.push(Number(tbk.json.bookingId));
      const tStay = Number(tbk.json.stays[0].id);
      const held = await api(`/api/reservations/availability?checkInDate=${vdate(d + 6)}&checkOutDate=${vdate(d + 8)}`, { token: rec });
      expect('front_office', held.status === 200 && !(held.json.rooms as Array<{ id: number }>).some((r) => r.id === tRoom), 'tentative holds room out of availability', held.json?.error);
      const tci = await api(`/api/reservations/stays/${tStay}/check-in`, { method: 'POST', token: mgr, body: { earlyOverrideReason: 'SIM-10D محاولة دخول مؤقت' } });
      expect('front_office', tci.status >= 400, 'tentative cannot check in before conversion', tci.json);
      const rel = await api(`/api/reservations/stays/${tStay}/cancel`, { method: 'POST', token: mgr, body: { reason: 'SIM-10D تحرير مؤقت', cancellationFee: 0 } });
      expect('front_office', [200, 202].includes(rel.status), 'tentative released (cancel)', rel.json);
      if (rel.status === 202 && rel.json.approvalRequestId) {
        const dec = await api(`/api/approvals/${rel.json.approvalRequestId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'SIM-10D' } });
        expect('front_office', dec.status === 200, 'approve tentative release', dec.json);
      }
      const freed = await api(`/api/reservations/availability?checkInDate=${vdate(d + 6)}&checkOutDate=${vdate(d + 8)}`, { token: rec });
      expect('front_office', freed.status === 200 && (freed.json.rooms as Array<{ id: number }>).some((r) => r.id === tRoom), 'released room back in availability', freed.json?.error);
      bump('tentative_hold_release');
    }
    // Extension + room swap between two in-house stays.
    for (const s of inHouse.slice(-3)) {
      const ext = await api(`/api/reservations/stays/${s.stayId}`, {
        method: 'PATCH', token: rec, body: { checkOutDate: vdate(s.outDay + 1), reason: 'SIM-10D تمديد' }
      });
      expect('front_office', ext.status === 200, 'extend stay', ext.json);
      s.outDay += 1;
      bump('extensions');
    }
    for (const [iA, iB] of [[-1, -2], [-3, -4]] as const) {
      if (inHouse.length < 4) break;
      const [sA, sB] = [inHouse[inHouse.length + iA], inHouse[inHouse.length + iB]];
      const swap = await api('/api/reservations/stays/swap', {
        method: 'POST', token: rec, body: { stayIdA: sA.stayId, stayIdB: sB.stayId, reason: 'SIM-10D نقل غرفة' }
      });
      expect('front_office', swap.status === 200, 'room swap/move', swap.json);
      [sA.roomId, sB.roomId] = [sB.roomId, sA.roomId];
      bump('room_moves');
    }
    // Move one stay to a free clean room (not a swap).
    if (inHouse.length >= 5) {
      const mv = inHouse[inHouse.length - 5];
      const free = db.prepare(
        `SELECT r.id FROM rooms r WHERE r.property_id=? AND r.hk_status IN ('CLEAN','READY')
         AND r.status NOT IN ('OCCUPIED','MAINTENANCE','OUT_OF_SERVICE') AND r.id<>?
         AND NOT EXISTS (SELECT 1 FROM stays s WHERE s.room_id=r.id AND s.status IN ('CONFIRMED','TENTATIVE','CHECKED_IN')
                         AND s.check_in_date < ? AND s.check_out_date > ?)
         ORDER BY r.id LIMIT 1`
      ).get(pid, mv.roomId, vdate(mv.outDay), vdate(d)) as { id: number } | undefined;
      assert.ok(free, 'free clean room for move');
      const mvRes = await api(`/api/reservations/stays/${mv.stayId}`, {
        method: 'PATCH', token: rec, body: { roomId: free.id, reason: 'SIM-10D نقل لغرفة حرة' }
      });
      expect('front_office', mvRes.status === 200, 'move stay to free room', mvRes.json);
      mv.roomId = free.id;
      bump('room_moves');
    }
    await closeShift(rec, morningId);
    bump('shifts_closed');

    // ---------- EVENING shift: departments + guest portal ----------
    const eveningId = await openShift(recNight, 'EVENING');
    const host = inHouse[inHouse.length - 1];
    const hostB = inHouse[inHouse.length - 2] || host;
    const hostC = inHouse[inHouse.length - 3] || host;
    // Buffet: room charge (folio) + walk-in cash.
    const fbRoom = await api('/api/fb/orders', {
      method: 'POST', token: buffet, headers: { 'Idempotency-Key': `sim0101-fb-room-${d}` },
      body: { orderType: 'ROOM_CHARGE', bookingId: host.bookingId, stayId: host.stayId, items: [{ menuItemId: 1, quantity: 1 }] }
    });
    expect('buffet', fbRoom.status === 201, 'buffet room charge (folio)', fbRoom.json);
    const fbCash = await api('/api/fb/orders', {
      method: 'POST', token: buffet, headers: { 'Idempotency-Key': `sim0101-fb-cash-${d}` },
      body: { orderType: 'WALK_IN', customerName: 'SIM-10D', items: [{ menuItemId: 1, quantity: 1 }], containerId: cashCont }
    });
    expect('buffet', fbCash.status === 201, 'buffet walk-in cash', fbCash.json);
    bump('buffet_orders', 2);
    // Laundry: room charge + direct cash into laundry's own container.
    const lndRoom = await api('/api/laundry/orders', {
      method: 'POST', token: laundry,
      body: { bookingId: hostB.bookingId, stayId: hostB.stayId, roomId: hostB.roomId, guestId: hostB.guestId, billingMode: 'ROOM_CHARGE', items: [{ serviceId: 1, quantity: 2 }] }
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
    // USD cash at buffet + laundry (tendered 10 USD @50, change info-only).
    const fbUsd = await api('/api/fb/orders', {
      method: 'POST', token: buffet, headers: { 'Idempotency-Key': `sim0101-fb-usd-${d}` },
      body: { orderType: 'WALK_IN', customerName: 'SIM-10D', items: [{ menuItemId: 1, quantity: 1 }], containerId: usdCashCont, paymentCurrency: 'USD', tenderedAmount: 10 }
    });
    expect('buffet', fbUsd.status === 201, 'buffet USD cash walk-in', fbUsd.json);
    const lndUsd = await api('/api/laundry/orders', {
      method: 'POST', token: laundry,
      body: { billingMode: 'DIRECT_PAYMENT', items: [{ serviceId: 1, quantity: 1 }], containerId: usdCashCont, paymentCurrency: 'USD', tenderedAmount: 10 }
    });
    expect('laundry', lndUsd.status === 201, 'laundry USD cash direct', lndUsd.json);
    bump('buffet_usd_cash'); bump('laundry_usd_cash');
    // Tours: direct cash + room charge, then partial company settlement.
    const tourDirect = await api('/api/tours/bookings', {
      method: 'POST', token: toursTok,
      body: { tourId: 1, tourDate: vdate(d + 1), customerName: 'SIM-10D', adults: 2, children: 0, billingMode: 'DIRECT_PAYMENT', containerId: toursCont }
    });
    expect('tours', tourDirect.status === 201, 'tour direct', tourDirect.json);
    const tourRoom = await api('/api/tours/bookings', {
      method: 'POST', token: toursTok,
      body: { tourId: 1, tourDate: vdate(d + 1), bookingId: hostC.bookingId, stayId: hostC.stayId, guestId: hostC.guestId, customerName: 'SIM-10D', adults: 1, children: 0, billingMode: 'ROOM_CHARGE' }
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
    // QA31 volume angle: extra walk-in/direct orders every evening
    // (plan buffet/laundry/tours totals are far above one order each).
    for (let x = 0; x < 3; x++) {
      const fbX = await api('/api/fb/orders', {
        method: 'POST', token: buffet, headers: { 'Idempotency-Key': `sim0101-fb-extra-${d}-${x}` },
        body: { orderType: 'WALK_IN', customerName: 'SIM-10D', items: [{ menuItemId: 1, quantity: 1 }], containerId: cashCont }
      });
      expect('buffet', fbX.status === 201, 'buffet extra walk-in', fbX.json);
      bump('buffet_orders');
    }
    {
      const lndX = await api('/api/laundry/orders', {
        method: 'POST', token: laundry,
        body: { billingMode: 'DIRECT_PAYMENT', items: [{ serviceId: 1, quantity: 1 }], containerId: laundryCont }
      });
      expect('laundry', lndX.status === 201, 'laundry extra direct', lndX.json);
      bump('laundry_orders');
      const tourX = await api('/api/tours/bookings', {
        method: 'POST', token: toursTok,
        body: { tourId: 1, tourDate: vdate(d + 1), customerName: 'SIM-10D', adults: 1, children: 0, billingMode: 'DIRECT_PAYMENT', containerId: toursCont }
      });
      expect('tours', tourX.status === 201, 'tour extra direct', tourX.json);
      bump('tours');
    }
    // Guest portal: token for in-house stay, request + claim; SOS on days 3,8.
    {
      const issued = await api('/api/guest-portal/tokens', { method: 'POST', token: recNight, body: { stayId: host.stayId, origin: baseUrl } });
      expect('guest_portal', issued.status === 201, 'issue portal token', issued.json);
      const token = new URL(issued.json.link).searchParams.get('token') || '';
      const reqType = ['CLEANING_NOW', 'TOWELS', 'WATER', 'LUGGAGE', 'TOILETRIES', 'CHARGER', 'PILLOW_BLANKET', 'CLEANING_NOW', 'TOWELS', 'WATER'][d];
      const req = await api('/api/public/guest-portal/requests', {
        method: 'POST', body: { token, type: reqType }
      });
      expect('guest_portal', req.status === 201, `guest request ${reqType}`, req.json);
      const claim = await api(`/api/guest-portal/requests/${req.json.request.id}/status`, {
        method: 'POST', token: reqType === 'LUGGAGE' ? recNight : hk, body: { status: 'IN_PROGRESS' }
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
        // January leaves overlap the January payroll month: the manager
        // approves them (a pending leave rightly blocks month close —
        // MONTH_CLOSE_BLOCKED/PENDING_LEAVES, found by this simulation).
        const lvDec = await api(`/api/hr/leaves/${lv.json.leave.id}/decide`, {
          method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'SIM-10D اعتماد راحة' }
        });
        expect('hr', lvDec.status === 200, 'manager approves rest leave', lvDec.json);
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
        method: 'POST', token: rec, headers: { 'Idempotency-Key': 'sim0101-cheque' },
        body: { bookingId: host.bookingId, guestId: host.guestId, containerId: bankCont, paymentMethod: 'CHEQUE', amount: 100, gatewayReference: 'SIM-10D-CHQ', notes: 'SIM-10D شيك' }
      });
      expect('payments', cheque.status >= 400, 'cheque payment refused', cheque.json);
      bump('cheque_refusals');
      const mainDirect = await api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': 'sim0101-main-direct' },
        body: { bookingId: host.bookingId, guestId: host.guestId, containerId: cashCont, cashBoxId: mainBoxId, paymentMethod: 'CASH', amount: 10, notes: 'SIM-10D تحصيل مباشر رئيسية' }
      });
      expect('payments', mainDirect.status === 409 && mainDirect.json.error === 'MAIN_TREASURY_AGGREGATE', 'direct collection into main treasury refused', mainDirect.json);
      bump('main_treasury_refusals');
    }
    {
      const [method, containerId, cur, amt] = methodRotation[d % methodRotation.length];
      const due = await bookingDue(host.bookingId);
      if (due > 0) {
        await payAndApprove(host.bookingId, host.guestId, cur === 'EGP' ? money(Math.min(due, amt)) : amt, method, containerId, `sim0101-method-${d}`, cur);
        bump('noncash_collections');
      }
    }
    // QA31 money angles: pending payment never collects; partial
    // refund needs approval and may never exceed what was collected.
    if (d === 2) {
      const contBefore = Number((db.prepare('SELECT current_balance AS b FROM cash_containers WHERE id=?').get(cashCont) as { b: number }).b);
      const dueBefore = await bookingDue(host.bookingId);
      const pend = await api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': 'sim0101-pending' },
        body: { bookingId: host.bookingId, guestId: host.guestId, containerId: cashCont, paymentMethod: 'CASH', amount: 77, notes: 'SIM-10D معلّق' }
      });
      expect('payments', pend.status === 201 && pend.json.status === 'PENDING_APPROVAL', 'pending payment recorded', pend.json);
      const contMid = Number((db.prepare('SELECT current_balance AS b FROM cash_containers WHERE id=?').get(cashCont) as { b: number }).b);
      expect('payments', money(contMid - contBefore) === 0, 'pending payment does not move container');
      const finMid = await api(`/api/reservations/bookings/${host.bookingId}`, { token: rec });
      expect('payments', money(Number(finMid.json.financials.balanceDue)) === dueBefore, 'pending does not reduce official due', finMid.json.financials);
      expect('payments', Number(finMid.json.financials.pendingApprovalAmount) >= 77, 'pending visible as pending', finMid.json.financials);
      const rej = await api(`/api/approvals/${pend.json.approvalRequestId}/decide`, { method: 'POST', token: mgr, body: { decision: 'REJECTED', reason: 'SIM-10D رفض معلّق' } });
      expect('payments', rej.status === 200, 'reject pending payment', rej.json);
      const contAfter = Number((db.prepare('SELECT current_balance AS b FROM cash_containers WHERE id=?').get(cashCont) as { b: number }).b);
      expect('payments', money(contAfter - contBefore) === 0, 'rejected payment never collected');
      bump('pending_rejected');
    }
    if (d === 4) {
      const collected = Number((db.prepare(
        "SELECT COALESCE(SUM(amount),0) AS t FROM payments WHERE booking_id=? AND status='APPROVED' AND direction='INBOUND'"
      ).get(host.bookingId) as { t: number }).t);
      expect('payments', collected > 100, 'host collected enough to refund', { collected });
      const over = await api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': 'sim0101-refund-over' },
        body: { bookingId: host.bookingId, guestId: host.guestId, containerId: cashCont, paymentMethod: 'CASH', amount: money(collected + 1000), direction: 'REFUND', notes: 'SIM-10D استرداد فوق المحصّل' }
      });
      expect('payments', over.status >= 400, 'refund above collected refused', over.json);
      const refund = await api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': 'sim0101-refund' },
        body: { bookingId: host.bookingId, guestId: host.guestId, containerId: cashCont, paymentMethod: 'CASH', amount: 100, direction: 'REFUND', notes: 'SIM-10D استرداد جزئي' }
      });
      expect('payments', refund.status === 201 && refund.json.status === 'PENDING_APPROVAL', 'refund pending approval', refund.json);
      const dec = await api(`/api/approvals/${refund.json.approvalRequestId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'SIM-10D اعتماد استرداد' } });
      expect('payments', dec.status === 200, 'approve refund', dec.json);
      bump('refunds_approved'); bump('refund_over_refusals');
    }
    // Departures whose virtual checkout arrived: settle folio then out.
    const departing = inHouse.filter((s) => s.outDay <= d + 1);
    for (const s of departing.slice(0, Math.max(0, inHouse.length - 2))) {
      const due = await bookingDue(s.bookingId);
      if (due > 0) await payAndApprove(s.bookingId, s.guestId, due, 'CASH', cashCont, `sim0101-settle-${s.stayId}`);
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

    // ---------- Day 10: partial January payroll dry-run + month-boundary close ----------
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
      // January essentials: partial rent payment from the main cash
      // container; remaining drops by exactly the paid amount.
      const essPay = await api(`/api/monthly-essentials/entries/${essentialEntryId}/pay`, {
        method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'sim0101-essential-rent-partial' },
        body: { amount: 25000, containerId: mainCont, date: '2027-01-01', notes: 'SIM-10D إيجار يناير جزئي (يوم افتراضي 10، تاريخ دفع حقيقي)' }
      });
      expect('essentials', essPay.status === 201, 'pay January rent partial 25000', essPay.json);
      const essLine = (essPay.json.view.entries as Array<any>).find((e) => e.nameAr === 'إيجار');
      expect('essentials', essLine.paidAmount === 25000 && essLine.remainingAmount === 75000,
        'January rent paid 25000 / remaining 75000', essLine);
      const essOver = await api(`/api/monthly-essentials/entries/${essentialEntryId}/pay`, {
        method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'sim0101-essential-over' },
        body: { amount: 75001, containerId: mainCont, date: '2027-01-01' }
      });
      expect('essentials', essOver.status >= 400, 'essentials overpayment refused', essOver.json);
      bump('essential_partial_payments');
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
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': `sim0101-backdated-${d}` },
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

  // Containers vs journal (EGP): grouped container balances per GL
  // account must equal that account's journal net (debit − credit).
  {
    const rows = db.prepare(
      `SELECT cc.account_id AS acc, SUM(cc.current_balance) AS bal,
              COALESCE((SELECT SUM(jl.debit - jl.credit) FROM journal_lines jl WHERE jl.account_id = cc.account_id), 0) AS net
       FROM cash_containers cc WHERE cc.property_id=? AND cc.currency='EGP' AND cc.account_id IS NOT NULL
       GROUP BY cc.account_id`
    ).all(pid) as Array<any>;
    let glDiff = 0;
    for (const r of rows) glDiff = Math.max(glDiff, Math.abs(money(Number(r.bal) - Number(r.net))));
    recon.containers_vs_journal_egp_diff = money(glDiff);
    recon.containers_gl_accounts_checked = rows.length;
    expect('reconciliation', recon.containers_vs_journal_egp_diff === 0, 'EGP containers match journal GL', rows);
  }
  recon.peak_occupancy = peakOccupancy;
  recon.sim_rooms_created = Number((db.prepare("SELECT COUNT(*) AS c FROM rooms WHERE property_id=? AND room_number LIKE 'SIM0101-%'").get(pid) as { c: number }).c);
  const multiDept = db.prepare(
    `SELECT booking_id, COUNT(DISTINCT charge_type) AS types FROM folio_charges
     WHERE property_id=? AND status='POSTED' GROUP BY booking_id HAVING types>=3`
  ).all(pid) as Array<any>;
  recon.folio_bookings_3plus_charge_types = multiDept.length;
  expect('reconciliation', multiDept.length > 0, 'multi-department folio bookings exist', recon);
  // ===== Prior-year fiscal close (after recon: closing Dec 2026 locks
  // everything before it, so it must be the simulation's last act) =====
  await ensureFiscalYearPeriods(db, pid, 2026);
  await ensureFiscalYearPeriods(db, pid, 2027);
  const decPeriod = db.prepare("SELECT id, status FROM fiscal_periods WHERE property_id=? AND period_name='2026-12'").get(pid) as any;
  const fyPeriod = db.prepare("SELECT id, status FROM fiscal_periods WHERE property_id=? AND period_name='FY 2026'").get(pid) as any;
  const janPeriod = db.prepare("SELECT id, status FROM fiscal_periods WHERE property_id=? AND period_name='2027-01'").get(pid) as any;
  expect('fiscal_close', !!decPeriod && !!fyPeriod && !!janPeriod, 'FY2026 + Dec2026 + Jan2027 periods exist');
  const preview = await api(`/api/accounting/close-preview/${decPeriod.id}`, { token: mgr });
  expect('fiscal_close', preview.status === 200 && preview.json.trialBalanceBalanced === true, 'Dec 2026 close preview balanced', preview.json);
  const fyClose = await api(`/api/accounting/periods/${fyPeriod.id}/close`, { method: 'POST', token: mgr, body: {} });
  expect('fiscal_close', fyClose.status === 409, 'FY frame close refused (close months one by one)', fyClose.json);
  const decClose = await api(`/api/accounting/periods/${decPeriod.id}/close`, { method: 'POST', token: mgr, body: {} });
  expect('fiscal_close', decClose.status === 200, 'close Dec 2026 fiscal period', decClose.json);
  recon.fiscal_dec2026_net_income = money(Number(decClose.json.netIncome || 0));
  const decClose2 = await api(`/api/accounting/periods/${decPeriod.id}/close`, { method: 'POST', token: mgr, body: {} });
  expect('fiscal_close', decClose2.status === 409, 'second Dec 2026 close refused', decClose2.json);
  const mgrUserId = Number((db.prepare("SELECT id FROM users WHERE username='manager'").get() as { id: number }).id);
  const accId = (code: string) => Number((db.prepare('SELECT id FROM chart_of_accounts WHERE property_id=? AND code=?').get(pid, code) as { id: number }).id);
  let backdatedRefused = false;
  try {
    await postJournalEntry(db, {
      propertyId: pid, entryDate: '2026-12-15', sourceModule: 'SIM-10D', description: 'SIM-10D قيد داخل فترة مقفلة',
      createdBy: mgrUserId, lines: [
        { accountId: accId('1102'), debit: 10, credit: 0, description: 'SIM-10D' },
        { accountId: accId('3102'), debit: 0, credit: 10, description: 'SIM-10D' }
      ]
    });
  } catch (err: any) { backdatedRefused = err?.code === 'PERIOD_CLOSED'; }
  expect('fiscal_close', backdatedRefused, 'journal dated inside closed Dec 2026 refused');
  const janJe = await postJournalEntry(db, {
    propertyId: pid, entryDate: '2027-01-02', sourceModule: 'SIM-10D', description: 'SIM-10D قيد يناير 2027',
    createdBy: mgrUserId, lines: [
      { accountId: accId('1102'), debit: 10, credit: 0, description: 'SIM-10D' },
      { accountId: accId('3102'), debit: 0, credit: 10, description: 'SIM-10D' }
    ]
  });
  expect('fiscal_close', Number(janJe.id) > 0, 'Jan 2027 journal posts after year close');
  const janRev = await reverseJournalEntry(db, pid, Number(janJe.id), mgrUserId, 'manager', 'SIM-10D عكس قيد يناير');
  expect('fiscal_close', Number((janRev as any).id || (janRev as any).reversalId || 0) > 0, 'Jan 2027 journal reversed', janRev);
  const jlAfter = db.prepare('SELECT COALESCE(SUM(debit),0) AS dr, COALESCE(SUM(credit),0) AS cr FROM journal_lines').get() as any;
  recon.trial_balance_diff_after_year_close = money(Math.abs(Number(jlAfter.dr) - Number(jlAfter.cr)));
  expect('fiscal_close', recon.trial_balance_diff_after_year_close === 0, 'TB still zero after year close + Jan reversal', jlAfter);
  const cross = (globalThis as any).__sim0101Cross || {};
  recon.cross_year_dec_room_nights = cross.decRoomNights;
  recon.cross_year_jan_room_nights = cross.janRoomNights;
  recon.cross_year_dec_revenue = cross.decRevenue;
  recon.cross_year_jan_revenue = cross.janRevenue;
  console.log(JSON.stringify({ label: 'SIM-10D', start: START, seed: SEED, perDay, counts, recon }, null, 2));
});
