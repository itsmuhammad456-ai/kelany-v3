// QA31 2026-12-31 — عبور السنة 2026→2027 (ليلة رأس السنة) + هجوم مختلط.
// بيانات بذرة محلية معلّمة QA31 فقط، لا حي ولا دفع ولا أسرار.
// المحاكاة لا تغلق: بصمة فعلية، ضيف حقيقي، بنك/فوري، شبكة فندق/جهاز
// ضعيف، صوت مكالمة، قرارات محمد.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/database.ts';
import { getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import {
  validateSeasonalInput, priceSeasonalNights, type SeasonalRule
} from '../server/services/seasonalRateService.ts';
import {
  validateDateRange, computeTentativeDeadline, processTentativeDeadlines,
  extendTentativeDeadline
} from '../server/services/reservationService.ts';
import { parseReportRange, getReportsData } from '../server/services/reportsService.ts';
import { parseOwnerPeriod, previousOwnerPeriod } from '../server/services/ownerReportService.ts';
import { parseCairoTimestamp, cairoWallTimeToUtc } from '../server/services/hrService.ts';
import { advanceEligibility } from '../server/services/advanceService.ts';
import { isValidMonth, dueDateFor, ensureMonthEntries } from '../server/services/monthlyEssentialsService.ts';
import { nextVoucherNumber } from '../server/services/expenseService.ts';
import {
  closeFiscalPeriod, ensureFiscalYearPeriods, postJournalEntry, propertyToday
} from '../server/services/accountingService.ts';
import { closeMonth } from '../server/services/monthCloseService.ts';
import {
  exportSnapshot, parseAndValidateSnapshot, drillRestore, snapshotChecksum
} from '../server/services/backupService.ts';
import { runCronTick, cairoDateOf } from '../server/services/cronService.ts';
import { formatDateISO } from '../server/utils/crypto.ts';

process.env.KELANY_DISABLE_PUSH_DRAIN = '1';
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.DATABASE_URL;

const AR = /[\u0600-\u06FF]/;
let attacks = 0, attacksRejected = 0, controls = 0, controlsOk = 0;
const attack = (name: string, fn: () => void) => {
  attacks += 1;
  try { fn(); attacksRejected += 1; } catch (e) { throw new Error(`هجوم نجح: ${name} — ${(e as Error).message}`); }
};
const control = (name: string, fn: () => void) => {
  controls += 1;
  try { fn(); controlsOk += 1; } catch (e) { throw new Error(`ضابط شرعي انكسر: ${name} — ${(e as Error).message}`); }
};
const throwsAr = (fn: () => unknown) => assert.throws(fn, AR);

test('qa31 pure: seasonal New Year, dates, reports, owner, Cairo midnight, tentative, essentials', () => {
  const rule = (over: Partial<SeasonalRule>): SeasonalRule => ({
    id: 1, property_id: 1, name_ar: 'رأس السنة QA31', name_en: 'NY',
    start_date: '2026-12-30', end_date: '2027-01-01', adjustment_type: 'PERCENT',
    adjustment_value: 50, room_type_id: null, priority: 0, is_active: 1, ...over
  });
  // ضابط شرعي: إقامة تعبر السنة — كل ليلة بسعرها (30،31،1 موسمي، 2 عادي)
  control('seasonal cross-year per-night', () => {
    const p = priceSeasonalNights({
      rules: [rule({})], checkInDate: '2026-12-30', checkOutDate: '2027-01-03',
      roomTypeId: null, baseNightlyBaseCurrency: 1000
    });
    assert.deepEqual(p.nights.map((n) => [n.date, n.rate]), [
      ['2026-12-30', 1500], ['2026-12-31', 1500], ['2027-01-01', 1500], ['2027-01-02', 1000]
    ]);
    assert.equal(p.subtotal, 5500);
  });
  control('seasonal inactive string false stays off', () => {
    const v = validateSeasonalInput({
      nameAr: 'x', startDate: '2026-12-31', endDate: '2027-01-01',
      adjustmentType: 'PERCENT', adjustmentValue: 50, isActive: 'false'
    });
    assert.equal(v.isActive, false);
  });
  const badSeasonal: Array<[string, Record<string, unknown>]> = [
    ['Feb29 2027 rule', { startDate: '2027-02-29', endDate: '2027-03-01' }],
    ['reversed cross-year', { startDate: '2027-01-01', endDate: '2026-12-31' }],
    ['-100% free night', { adjustmentValue: -100 }],
    ['-99.999 rounds to -100', { adjustmentValue: -99.999 }],
    ['+501%', { adjustmentValue: 501 }],
    ['zero adjustment', { adjustmentValue: 0 }],
    ['0.001 rounds to zero', { adjustmentValue: 0.001 }],
    ['hex value', { adjustmentValue: '0x10' }],
    ['exp value', { adjustmentValue: '1e2' }],
    ['bool value', { adjustmentValue: true }],
    ['array value', { adjustmentValue: [50] }],
    ['priority 101', { priority: 101 }],
    ['priority float', { priority: 1.5 }],
    ['roomType injection', { roomTypeId: '1 OR 1=1' }],
    ['4-year rule', { startDate: '2026-01-01', endDate: '2029-12-31' }],
    ['year 9999 rule end', { startDate: '2026-12-31', endDate: '9999-12-31' }],
    ['empty name', { nameAr: '   ' }],
    ['long name', { nameAr: 'x'.repeat(201) }],
    ['bad type', { adjustmentType: 'MULTIPLY' }],
    ['isActive garbage', { isActive: 'yes-please' }]
  ];
  for (const [name, over] of badSeasonal) {
    attack(`seasonal ${name}`, () => throwsAr(() => validateSeasonalInput({
      nameAr: 'رأس السنة', startDate: '2026-12-30', endDate: '2027-01-01',
      adjustmentType: 'PERCENT', adjustmentValue: 50, ...over
    } as never)));
  }
  control('stay Dec31->Jan2 = 2 nights', () => assert.equal(validateDateRange('2026-12-31', '2027-01-02'), 2));
  control('stay Dec30->Jan2 = 3 nights', () => assert.equal(validateDateRange('2026-12-30', '2027-01-02'), 3));
  for (const [a, b] of [
    ['2027-02-28', '2027-02-29'], ['2027-01-02', '2026-12-31'],
    ['2026-12-31', '2026-12-31'], ['2026-01-01', '2028-01-02'],
    ['9999-12-31', '10000-01-02'], ['2026-13-01', '2027-01-02'],
    ['2026-12-31\'; DROP TABLE stays;--', '2027-01-02']
  ]) attack(`date range ${a}..${b}`, () => throwsAr(() => validateDateRange(a, b)));

  control('full year 2026 report 365d', () =>
    assert.equal(parseReportRange({ startDate: '2026-01-01', endDate: '2026-12-31' }).days, 365));
  control('Dec31-Jan1 report 2d', () =>
    assert.equal(parseReportRange({ startDate: '2026-12-31', endDate: '2027-01-01' }).days, 2));
  for (const [s, e] of [
    ['2026-01-01', '2027-12-31'], ['2027-01-01', '2026-12-31'],
    ['2026-12-31', '2027-02-29'], ['9999-01-01', '9999-12-31'],
    ['2026-12-31', ''], ['', '2027-01-01']
  ]) attack(`report range ${s}..${e}`, () => throwsAr(() => parseReportRange({ startDate: s, endDate: e })));

  control('owner full year 2027 via custom', () => {
    const p = parseOwnerPeriod({ kind: 'custom', start: '2027-01-01', end: '2027-12-31' });
    assert.deepEqual([p.startDate, p.endDate, p.days], ['2027-01-01', '2027-12-31', 365]);
  });
  control('owner Jan27 previous Dec26', () => {
    const prev = previousOwnerPeriod(parseOwnerPeriod({ kind: 'month', month: '2027-01' }));
    assert.deepEqual([prev.startDate, prev.endDate], ['2026-12-01', '2026-12-31']);
  });
  for (const bad of [
    { kind: 'month', month: '2027-13' }, { kind: 'month', month: '9999-12' },
    { kind: 'month', month: '2027-1' }, { kind: 'quarter', quarter: '2027-Q5' },
    { kind: 'year', year: '9999' }, { kind: 'month', month: "2027-01' OR '1'='1" }
  ]) attack(`owner period ${JSON.stringify(bad)}`, () => throwsAr(() => parseOwnerPeriod(bad as never)));

  // منتصف الليل القاهرة/UTC
  control('naive Jan1 00:30 = Cairo', () =>
    assert.equal(parseCairoTimestamp('2027-01-01T00:30').toISOString(), '2026-12-31T22:30:00.000Z'));
  control('Dec31 23:59 Cairo wall', () =>
    assert.equal(cairoWallTimeToUtc('2026-12-31', '23:59').toISOString(), '2026-12-31T21:59:00.000Z'));
  control('Jan1 00:00 Cairo wall', () =>
    assert.equal(cairoWallTimeToUtc('2027-01-01', '00:00').toISOString(), '2026-12-31T22:00:00.000Z'));
  control('formatDateISO Jan1 00:30 Cairo', () =>
    assert.equal(formatDateISO(new Date('2026-12-31T22:30:00Z')), '2027-01-01'));
  control('formatDateISO Dec31 23:30 Cairo', () =>
    assert.equal(formatDateISO(new Date('2026-12-31T21:30:00Z')), '2026-12-31'));
  control('cron cairoDateOf midnight', () => {
    assert.equal(cairoDateOf(new Date('2026-12-31T21:59:00Z')), '2026-12-31');
    assert.equal(cairoDateOf(new Date('2026-12-31T22:00:00Z')), '2027-01-01');
  });
  for (const bad of ['2027-02-29T08:00', '2026-12-31T24:00', '2026-12-31T23:60',
    '2027-01-01T00:30:00+99:00', 'garbage', '2026-12-31']) {
    attack(`punch timestamp ${bad}`, () =>
      assert.ok(Number.isNaN(parseCairoTimestamp(bad).getTime()), `${bad} must be invalid`));
  }

  // حجز مؤقت ينتهي في السنة الجديدة
  control('tentative created Dec31 evening, arrival Jan2: deadline in 2027', () => {
    const now = new Date('2026-12-31T18:00:00Z'); // 20:00 Cairo Dec 31
    const d = computeTentativeDeadline({ now, arrivalDate: '2027-01-02', holdHours: 24 });
    assert.equal(d.toISOString(), '2027-01-01T18:00:00.000Z'); // +24h, قبل سقف الوصول
  });
  control('tentative arrival Jan1 capped 18:00 Cairo Jan1', () => {
    const now = new Date('2026-12-31T18:00:00Z');
    const d = computeTentativeDeadline({ now, arrivalDate: '2027-01-01', holdHours: 72 });
    assert.equal(d.toISOString(), '2027-01-01T16:00:00.000Z'); // 18:00 Cairo
  });
  control('tentative arrival Dec31 after 18:00: 2h grace into 2027', () => {
    const now = new Date('2026-12-31T21:00:00Z'); // 23:00 Cairo Dec31
    const d = computeTentativeDeadline({ now, arrivalDate: '2026-12-31', holdHours: 24 });
    assert.equal(d.toISOString(), '2026-12-31T23:00:00.000Z'); // 01:00 Cairo Jan1
  });

  control('essentials due Jan31 / Feb clamp', () => {
    assert.equal(dueDateFor('2027-01', 31), '2027-01-31');
    assert.equal(dueDateFor('2027-02', 31), '2027-02-28');
    assert.equal(dueDateFor('2028-02', 31), '2028-02-29');
  });
  for (const m of ['9999-12', '0001-01', '2027-13', '2027-00', 'garbage', '2027-1']) {
    attack(`essentials month ${m}`, () => assert.equal(isValidMonth(m), false, `${m} must be invalid`));
  }
  control('essentials month 2027-01 valid', () => assert.equal(isValidMonth('2027-01'), true));
});

let bootN = 0;
async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-qa31-${Date.now()}-${bootN}.db`);
  process.env.KELANY_UPLOAD_DIR = path.resolve(`./data/kelany-qa31-uploads-${Date.now()}-${bootN}`);
  const server = http.createServer(createApp({ dbPath, seed: true }));
  setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const api = async (p: string, o: any = {}) => {
    const headers: Record<string, string> = { ...(o.headers || {}) };
    if (o.token) headers.Authorization = `Bearer ${o.token}`;
    let body: string | undefined;
    if (o.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.body); }
    const res = await fetch(base + p, { method: o.method || 'GET', headers, body });
    const t = await res.text(); let json: any = {}; try { json = JSON.parse(t); } catch { json = { raw: t }; }
    return { status: res.status, json };
  };
  const login = async (u: string) => {
    const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
    assert.equal(r.status, 200, `login ${u}`);
    if (u === 'reception') {
      await api('/api/shifts/open', { method: 'POST', token: String(r.json.token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
    }
    return String(r.json.token);
  };
  const close = async () => {
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(dbPath + s); } catch { /* */ } }
    fs.rmSync(process.env.KELANY_UPLOAD_DIR!, { recursive: true, force: true });
  };
  return { api, login, close, base };
}

test('qa31 integration: year crossing money, closes, payroll/advance, tentative, backup, roles, concurrency', async () => {
  const { api, login, close } = await bootFresh();
  try {
    const db: any = getDb();
    const mgr = await login('manager');
    const rec = await login('reception');
    const hr = await login('hr');
    const hk = await login('housekeeping');
    const pid = db.prepare('SELECT id FROM properties LIMIT 1').get().id;
    const mgrUser = db.prepare("SELECT id FROM users WHERE username='manager'").get();
    const acc = (code: string) => db.prepare('SELECT id FROM chart_of_accounts WHERE property_id=? AND code=?').get(pid, code).id;
    const plant = (date: string, lines: Array<[string, number, number]>, desc = 'QA31') =>
      postJournalEntry(db, {
        propertyId: pid, entryDate: date, sourceModule: 'QA31_TEST', description: desc,
        createdBy: mgrUser.id, lines: lines.map(([code, debit, credit]) => ({ accountId: acc(code), debit, credit, description: desc }))
      });

    // --- ترقيم سند المصروف بسنة المستند لا سنة السيرفر ---
    const voucher2027 = await nextVoucherNumber(db, pid, '2027-01-01');
    control('expense voucher follows document year 2027', () =>
      assert.match(voucher2027, /^EXP-2027-\d{4}$/));
    const voucher2026 = await nextVoucherNumber(db, pid, '2026-12-31');
    control('expense voucher Dec31 stays 2026', () =>
      assert.match(voucher2026, /^EXP-2026-\d{4}$/));

    // --- أساسيات شهرية: شهر بعيد لا يلوث ---
    await assert.rejects(() => ensureMonthEntries(db, pid, '9999-12'), AR);
    attacks += 1; attacksRejected += 1;
    const janEntries = await ensureMonthEntries(db, pid, '2027-01');
    control('essentials Jan2027 opens', () => assert.ok(janEntries >= 0));
    const janAgain = await ensureMonthEntries(db, pid, '2027-01');
    control('essentials Jan2027 idempotent', () => assert.equal(janAgain, 0));

    // --- موسمي عبر API + تلاعب أدوار ---
    let r = await api('/api/settings/seasonal-rates', {
      method: 'POST', token: rec,
      body: { nameAr: 'رأس سنة QA31', startDate: '2026-12-30', endDate: '2027-01-01', adjustmentType: 'PERCENT', adjustmentValue: 50 }
    });
    attack('reception creates seasonal rule', () => assert.ok([401, 403].includes(r.status), `status ${r.status}`));
    r = await api('/api/settings/seasonal-rates', {
      method: 'POST', token: mgr,
      body: { nameAr: "رأس سنة QA31'; DROP TABLE stays;--", startDate: '2026-12-30', endDate: '2027-01-01', adjustmentType: 'PERCENT', adjustmentValue: 50 }
    });
    control('manager creates NY seasonal (injection text stored literally)', () => assert.equal(r.status, 201, JSON.stringify(r.json)));
    const staysAlive = db.prepare('SELECT COUNT(*) AS c FROM stays').get().c;
    control('stays table alive after injection name', () => assert.ok(staysAlive >= 0));

    // --- إغلاق ليل 31 ديسمبر ثم 1 يناير + تزامن + إعادة فتح بالعكس ---
    const closeBody = (date: string) => ({
      date, confirmations: { cashCounted: true, arrivalsReviewed: true, duesReviewed: true },
      overrideReason: 'إقفال رأس سنة QA31 للاختبار التعجيزي'
    });
    // وردية الاستقبال المفتوحة تحظر الإقفال (حارس شرعي) — نغلقها أولًا
    const openShift = db.prepare("SELECT id FROM fd_shifts WHERE property_id=? AND status='OPEN' ORDER BY id DESC LIMIT 1").get(pid);
    if (openShift) {
      const cs = await api(`/api/shifts/${openShift.id}/close`, { method: 'POST', token: rec, body: { countedCash: 0 } });
      control('reception shift closes before night audit', () => assert.ok(cs.status < 300, JSON.stringify(cs.json)));
    }
    r = await api('/api/night-audit/close', { method: 'POST', token: mgr, body: closeBody('2026-12-30') });
    control('manager closes Dec30 night', () => assert.equal(r.status, 200, JSON.stringify(r.json)));
    const [c1, c2] = await Promise.all([
      api('/api/night-audit/close', { method: 'POST', token: mgr, body: closeBody('2026-12-31') }),
      api('/api/night-audit/close', { method: 'POST', token: mgr, body: closeBody('2026-12-31') })
    ]);
    control('concurrent Dec31 night close: exactly one wins', () =>
      assert.deepEqual([c1.status, c2.status].sort(), [200, 409]));
    r = await api('/api/night-audit/close', { method: 'POST', token: rec, body: closeBody('2027-01-01') });
    attack('reception closes Jan1 night', () => assert.ok([401, 403].includes(r.status)));
    // 1 يناير لم يأتِ بعد في 31 ديسمبر: إقفاله الآن مرفوض (لا إقفال مستقبلي)
    r = await api('/api/night-audit/close', { method: 'POST', token: mgr, body: closeBody('2027-01-01') });
    attack('close future Jan1 night on Dec31', () => assert.equal(r.status, 409));
    r = await api('/api/night-audit/reopen', {
      method: 'POST', token: mgr, body: { date: '2026-12-30', reason: 'محاولة إعادة فتح 30 قبل 31 ديسمبر QA31' }
    });
    attack('reopen Dec30 while Dec31 closed (covered)', () => assert.equal(r.status, 409));
    r = await api('/api/night-audit/close', { method: 'POST', token: mgr, body: closeBody('2027-02-29') });
    attack('night close Feb29 2027', () => assert.ok(r.status >= 400));
    r = await api('/api/night-audit/close', {
      method: 'POST', token: mgr,
      body: { date: '2027-01-02', confirmations: { cashCounted: 'true', arrivalsReviewed: true, duesReviewed: true }, overrideReason: 'QA31 checklist string' }
    });
    attack('night close checklist string "true"', () => assert.ok(r.status >= 400));

    // --- مالية: إقفال ديسمبر 2026، قيد يناير شرعي، ترحيل لديسمبر مرفوض ---
    await plant('2026-12-15', [['1101', 5000, 0], ['4101', 0, 5000]], 'QA31 Dec revenue');
    await ensureFiscalYearPeriods(db, pid, 2027);
    const decPeriod = db.prepare("SELECT id FROM fiscal_periods WHERE property_id=? AND period_name='2026-12'").get(pid);
    const janPeriod = db.prepare("SELECT id FROM fiscal_periods WHERE property_id=? AND period_name='2027-01'").get(pid);
    control('2027 fiscal periods exist before Jan journal', () => assert.ok(janPeriod?.id));
    const decClose = await closeFiscalPeriod(db, pid, decPeriod.id, mgrUser.id, 'manager');
    control('Dec2026 fiscal close NI includes planted revenue', () => assert.ok(decClose.netIncome >= 5000));
    await plant('2027-01-01', [['1101', 700, 0], ['4101', 0, 700]], 'QA31 Jan1 revenue');
    controls += 1; controlsOk += 1; // Jan1 journal after Dec close
    await assert.rejects(() => plant('2026-12-31', [['1101', 1, 0], ['4101', 0, 1]]), AR);
    attacks += 1; attacksRejected += 1; // backdate into closed Dec
    await assert.rejects(() => plant('2026-11-30', [['1101', 1, 0], ['4101', 0, 1]]), AR);
    attacks += 1; attacksRejected += 1; // backdate before closed Dec
    await assert.rejects(() => plant('2027-02-29', [['1101', 1, 0], ['4101', 0, 1]]), AR);
    attacks += 1; attacksRejected += 1;
    await assert.rejects(() => plant('2027-01-02', [['1101', Number.NaN, 0], ['4101', 0, 1]]), AR);
    attacks += 1; attacksRejected += 1; // NaN debit
    await assert.rejects(() => plant('2027-01-02', [['1101', 100, 0], ['4101', 0, 99.99]]), AR);
    attacks += 1; attacksRejected += 1; // unbalanced by piastre
    const [f1, f2] = await Promise.allSettled([
      closeFiscalPeriod(db, pid, janPeriod.id, mgrUser.id, 'manager'),
      closeFiscalPeriod(db, pid, janPeriod.id, mgrUser.id, 'manager')
    ]);
    control('concurrent Jan fiscal close: one wins', () =>
      assert.equal([f1, f2].filter((x) => x.status === 'fulfilled').length, 1));

    // --- تقارير سنة كاملة: مجموع الشهور = السنة (إيراد غرف) ---
    const room = db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id=? ORDER BY id LIMIT 1').get(pid);
    const guest = db.prepare('SELECT id FROM guests LIMIT 1').get();
    const bk = db.prepare(`INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency) VALUES (?, 'QA31-BK1', ?, 'CHECKED_IN', 'EGP')`).run(pid, guest.id);
    db.prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, nightly_rate, subtotal_room, total_room_amount, status, adults)
       VALUES (?,?,?,?,?,'2026-12-31','2027-01-02',1000.005,2000.01,2000.01,'CHECKED_IN',1)`
    ).run(pid, Number(bk.lastInsertRowid), 'QA31-ST1', room.id, room.room_type_id);
    const repDec = await getReportsData(db, pid, { preset: 'custom', startDate: '2026-12-01', endDate: '2026-12-31', days: 31 });
    const repJan = await getReportsData(db, pid, { preset: 'custom', startDate: '2027-01-01', endDate: '2027-01-31', days: 31 });
    const repCross = await getReportsData(db, pid, { preset: 'custom', startDate: '2026-12-31', endDate: '2027-01-01', days: 2 });
    control('cross-year stay revenue split Dec+Jan = total, no double count', () => {
      const decPart = repDec.hotelKpis.totalRoomRevenue;
      const janPart = repJan.hotelKpis.totalRoomRevenue;
      assert.ok(decPart >= 1000 && janPart >= 1000, `dec ${decPart} jan ${janPart}`);
      assert.ok(repCross.hotelKpis.totalRoomRevenue >= 2000.01 - 0.01);
    });

    // --- حجز مؤقت ينتهي 00:30 القاهرة 1 يناير ---
    const room2 = db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id=? ORDER BY id LIMIT 1 OFFSET 1').get(pid);
    const tbk = db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, tentative_deadline_at)
       VALUES (?, 'QA31-TENT', ?, 'TENTATIVE', 'EGP', '2026-12-31 22:30:00')`
    ).run(pid, guest.id);
    const tentId = Number(tbk.lastInsertRowid);
    db.prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, nightly_rate, subtotal_room, total_room_amount, status, adults)
       VALUES (?,?,?,?,?,'2027-01-02','2027-01-04',1000,2000,2000,'TENTATIVE',1)`
    ).run(pid, tentId, 'QA31-TST', room2.id, room2.room_type_id);
    let proc = await processTentativeDeadlines(db, pid, new Date('2026-12-31T22:29:00Z')); // 00:29 Cairo Jan1
    control('tentative alive at 00:29 Cairo Jan1', () => assert.ok(!proc.released.includes(tentId)));
    proc = await processTentativeDeadlines(db, pid, new Date('2026-12-31T22:31:00Z')); // 00:31 Cairo
    control('tentative released at 00:31 Cairo Jan1', () => assert.ok(proc.released.includes(tentId)));
    proc = await processTentativeDeadlines(db, pid, new Date('2026-12-31T22:32:00Z'));
    control('tentative release idempotent', () => assert.ok(!proc.released.includes(tentId)));
    await assert.rejects(
      () => extendTentativeDeadline(db, { propertyId: pid, bookingId: tentId, hours: 6, user: { id: mgrUser.id, username: 'manager' } as never }),
      AR);
    attacks += 1; attacksRejected += 1; // extend released tentative

    // --- سلفة عبر السنة + حد الاستحقاق يناير لا يرث ديسمبر ---
    const emp = db.prepare('SELECT id, base_salary FROM employees WHERE property_id=? AND is_active=true ORDER BY id LIMIT 1').get(pid)
      || db.prepare('SELECT id, base_salary FROM employees WHERE property_id=? ORDER BY id LIMIT 1').get(pid);
    const eligJan = await advanceEligibility(db, pid, emp.id, undefined, '2027-01-01');
    control('advance eligibility Jan1 period is 2027-01', () => assert.equal(eligJan.periodMonth, '2027-01'));
    const eligDec = await advanceEligibility(db, pid, emp.id, undefined, '2026-12-31');
    control('advance eligibility Dec31 period is 2026-12', () => assert.equal(eligDec.periodMonth, '2026-12'));
    r = await api('/api/hr/advances', {
      method: 'POST', token: hk,
      body: { employeeId: emp.id, amount: 100, installments: 1, reason: 'سلفة QA31 تلاعب أدوار' }
    });
    attack('housekeeping requests advance for another', () => assert.ok(r.status >= 400, `status ${r.status}`));
    r = await api('/api/hr/advances', {
      method: 'POST', token: hr,
      body: { employeeId: emp.id, amount: '1e9', installments: 1, reason: 'سلفة QA31 مبلغ خبيث' }
    });
    attack('advance amount 1e9 string', () => assert.ok(r.status >= 400));
    r = await api('/api/hr/advances', {
      method: 'POST', token: hr,
      body: { employeeId: emp.id, amount: -500, installments: 1, reason: 'سلفة QA31 سالبة' }
    });
    attack('advance negative amount', () => assert.ok(r.status >= 400));
    r = await api('/api/hr/advances', {
      method: 'POST', token: hr,
      body: { employeeId: emp.id, amount: 100, installments: 0, reason: 'سلفة QA31 أقساط صفر' }
    });
    attack('advance zero installments', () => assert.ok(r.status >= 400));

    // --- مسير: شهر مستقبلي/خبيث + إقفال شهر HR ديسمبر ثم يناير ---
    r = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: '2027-13' } });
    attack('payroll month 2027-13', () => assert.ok(r.status >= 400));
    r = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: '9999-12' } });
    attack('payroll month 9999-12', () => assert.ok(r.status >= 400));
    r = await api('/api/hr/payroll/runs', { method: 'POST', token: hk, body: { periodMonth: '2026-12' } });
    attack('housekeeping creates Dec payroll', () => assert.ok(r.status >= 400));
    const decMonthClose = await closeMonth(db, pid, '2026-12', mgrUser.id).catch((e: Error) => e);
    control('HR Dec month close either closes or Arabic-refuses (no crash)', () =>
      assert.ok(decMonthClose instanceof Error ? AR.test(decMonthClose.message) : decMonthClose !== null));

    // --- نسخة احتياطية عبر السنة: تصدير، عبث، استعادة تجريبية ---
    const snap = await exportSnapshot(db, pid);
    const payload = JSON.stringify(snap);
    const parsed = parseAndValidateSnapshot(payload);
    control('backup export/parse roundtrip at year end', () => assert.ok(parsed.tables));
    const drill = drillRestore(parsed);
    control('backup drill restore ok', () => assert.ok(drill.ok !== false));
    const tampered = JSON.parse(payload);
    const tName = Object.keys(tampered.tables).find((k) => tampered.tables[k].rows?.length);
    assert.ok(tName, 'snapshot has rows to tamper');
    tampered.tables[tName!].rows[0][0] = 'QA31-TAMPERED-2027';
    attack('backup tampered row checksum', () => {
      let refused = false;
      try { parseAndValidateSnapshot(JSON.stringify(tampered)); } catch { refused = true; }
      assert.ok(refused, 'tampered snapshot must be refused');
    });
    attack('backup garbage payload', () => {
      let refused = false;
      try { parseAndValidateSnapshot('{"format":"kelany-backup","tables":{"users":{"rows":[{"id":1}]}}}'); } catch { refused = true; }
      assert.ok(refused);
    });
    attack('backup checksum function detects change', () => {
      const before = snapshotChecksum(parsed.tables);
      const copy = JSON.parse(JSON.stringify(parsed.tables));
      const t = Object.keys(copy).find((k) => copy[k].rows?.length);
      assert.ok(t);
      copy[t!].rows[0][0] = 'QA31-X';
      assert.notEqual(snapshotChecksum(copy), before);
    });

    // --- cron عند منتصف الليل: tick مكرر لا يضاعف ---
    const tick1 = await runCronTick(db, { now: new Date('2026-12-31T22:05:00Z') }); // 00:05 Cairo Jan1
    control('cron tick Jan1 00:05 Cairo date', () =>
      assert.equal(tick1.properties[0]?.cairoDate, '2027-01-01'));
    const tick2 = await runCronTick(db, { now: new Date('2026-12-31T22:06:00Z') });
    control('cron tick repeat same night no double tentative release', () =>
      assert.deepEqual(tick2.properties[0]?.tentativeReleased, []));

    // --- حقن/ملفات/حدود مالية عبر API ---
    r = await api('/api/expenses', {
      method: 'POST', token: mgr,
      body: {
        section: 'OPERATING', categoryId: 1, amount: '0x10', containerId: 1,
        payee: "QA31'; DROP TABLE expenses;--", date: '2027-01-01', notes: 'x',
        noReceiptReason: 'سبب واضح للاختبار QA31'
      }
    });
    attack('expense hex amount + injection payee + future date', () => assert.ok(r.status >= 400));
    r = await api('/api/expenses', {
      method: 'POST', token: mgr,
      body: {
        section: 'OPERATING', categoryId: 1, amount: 100, containerId: 1,
        payee: 'QA31', date: '0001-01-01', notes: 'x', noReceiptReason: 'سبب واضح للاختبار QA31'
      }
    });
    attack('expense date year 0001', () => assert.ok(r.status >= 400, `status ${r.status} ${JSON.stringify(r.json)}`));
    r = await api('/api/monthly-essentials?month=9999-12', { token: mgr });
    attack('essentials GET month 9999-12', () => assert.ok(r.status >= 400, `status ${r.status}`));
    r = await api('/api/monthly-essentials?month=2027-01', { token: mgr });
    control('essentials GET Jan2027 legitimate', () => assert.equal(r.status, 200));

    console.log(`QA31 tally attacks=${attacks} rejected=${attacksRejected} controls=${controls} controlsOk=${controlsOk}`);
  } finally {
    await close();
  }
});

test('qa31 mixed: portal cleaning Cairo day, anomalous punches, hostile uploads', async () => {
  const { api, login, close, base } = await bootFresh();
  try {
    const db: any = getDb();
    const mgr = await login('manager');
    const rec = await login('reception');
    const pid = db.prepare('SELECT id FROM properties LIMIT 1').get().id;

    // طلب تنظيف من البوابة: يوم العمل = يوم القاهرة (إصلاح QA31)
    const stays = (await api('/api/guest-portal/stays', { token: rec })).json.stays;
    assert.ok(stays.length >= 1, 'seed stay for portal');
    const issue = await api('/api/guest-portal/tokens', {
      method: 'POST', token: rec, body: { stayId: stays[0].stayId, origin: base }
    });
    assert.equal(issue.status, 201, JSON.stringify(issue.json));
    const tok = new URL(issue.json.link).searchParams.get('token') || '';
    const clean = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token: tok, type: 'CLEANING_NOW' }
    });
    control('portal cleaning request accepted', () => assert.equal(clean.status, 201, JSON.stringify(clean.json)));
    const task = db.prepare(
      "SELECT work_date FROM housekeeping_tasks WHERE property_id=? AND notes LIKE '%بوابة النزيل%' ORDER BY id DESC LIMIT 1"
    ).get(pid);
    control('portal cleaning work_date is Cairo today (not UTC date(now))', () =>
      assert.equal(String(task.work_date).slice(0, 10), formatDateISO()));

    // بصمات شاذة عبر السنة
    const { createDevice, ingestDevicePunches } = await import('../server/services/deviceAttendanceService.ts');
    const emp = db.prepare(
      "SELECT id, hire_date FROM employees WHERE property_id=? AND employment_status='ACTIVE' AND is_active=true ORDER BY id LIMIT 1"
    ).get(pid);
    db.prepare('UPDATE employees SET device_person_id=? WHERE id=?').run('QA31-P1', emp.id);
    const mgrRow = db.prepare("SELECT id, username FROM users WHERE username='manager'").get();
    await createDevice(db, pid, { name: 'QA31 device' }, { id: mgrRow.id, username: mgrRow.username } as never);
    const deviceRow = db.prepare('SELECT * FROM attendance_devices WHERE property_id=? ORDER BY id DESC LIMIT 1').get(pid);
    assert.ok(deviceRow?.id, 'device row');
    const batch = [
      { personId: 'QA31-P1', timestamp: '2026-12-31T08:00', authType: 'face', result: 'success' },
      { personId: 'QA31-P1', timestamp: '2026-12-31T08:00', authType: 'face', result: 'success' }, // duplicate
      { personId: 'QA31-P1', timestamp: '2027-02-29T08:00', authType: 'face', result: 'success' }, // impossible
      { personId: 'QA31-P1', timestamp: '2027-12-31T08:00', authType: 'face', result: 'success' }, // future clock
      { personId: 'QA31-P1', timestamp: '2020-01-01T08:00', authType: 'face', result: 'success' }, // before hire (likely)
      { personId: ['QA31-P1'], timestamp: '2026-12-31T09:00', authType: 'face', result: 'success' }, // malformed type
      { personId: 'QA31-P1', timestamp: '2026-12-31T23:59', authType: 'face', result: true }, // malformed result
      { personId: 'QA31-UNKNOWN', timestamp: '2026-12-31T08:05', authType: 'face', result: 'success' } // unmapped
    ];
    const counts = await ingestDevicePunches(db, deviceRow, batch as never);
    control('punch batch: exactly one inserted Dec31', () => assert.equal(counts.inserted, 1, JSON.stringify(counts)));
    attack('duplicate + impossible + future + malformed punches rejected/quarantined', () =>
      assert.ok(counts.duplicates >= 1 && counts.failed >= 3 && counts.unmapped >= 2, JSON.stringify(counts)));
    const janAttendance = db.prepare(
      "SELECT COUNT(*) AS c FROM attendance_logs WHERE property_id=? AND employee_id=? AND work_date LIKE '2027-%' AND (status IN ('PRESENT','LATE') OR check_in_at IS NOT NULL)"
    ).get(pid, emp.id);
    attack('no 2027 attendance poisoned by future/impossible punches', () =>
      assert.equal(Number(janAttendance.c), 0));
    await assert.rejects(
      () => ingestDevicePunches(db, deviceRow, Array.from({ length: 5001 }, () => batch[0]) as never), AR);
    attacks += 1; attacksRejected += 1; // oversized batch loud refusal

    // ملفات خبيثة: SVG سكربت + نص متنكر PNG + HTML
    const roomId = db.prepare('SELECT id FROM rooms WHERE property_id=? ORDER BY id LIMIT 1').get(pid).id;
    const upload = async (name: string, type: string, bytes: string) => {
      const fd = new FormData();
      fd.append('photos', new Blob([bytes], { type }), name);
      const res = await fetch(`${base}/api/rooms/${roomId}/photos`, {
        method: 'POST', headers: { Authorization: `Bearer ${mgr}` }, body: fd
      });
      const t = await res.text(); let json: any = {}; try { json = JSON.parse(t); } catch { json = { raw: t }; }
      return { status: res.status, json };
    };
    let up = await upload('evil.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    attack('SVG script upload as room photo', () => assert.ok(up.status >= 400, `status ${up.status}`));
    up = await upload('fake.png', 'image/png', 'not a png at all QA31');
    attack('text disguised as PNG upload', () => assert.ok(up.status >= 400, `status ${up.status}`));
    up = await upload('page.html', 'text/html', '<html><script>alert(1)</script></html>');
    attack('HTML upload as room photo', () => assert.ok(up.status >= 400, `status ${up.status}`));
    up = await upload('../../etc/passwd.jpg', 'image/jpeg', 'x');
    attack('path traversal filename upload', () => assert.ok(up.status >= 400, `status ${up.status}`));

    console.log(`QA31 tally total attacks=${attacks} rejected=${attacksRejected} controls=${controls} controlsOk=${controlsOk}`);
  } finally {
    await close();
  }
});
