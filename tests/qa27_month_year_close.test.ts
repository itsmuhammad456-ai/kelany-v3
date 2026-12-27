import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import {
  closeFiscalPeriod, ensureFiscalYearPeriods, getClosePreview, getFinancialStatements,
  getTrialBalance, postJournalEntry, propertyToday, reopenFiscalPeriod, reverseJournalEntry
} from '../server/services/accountingService.ts';
import { closeMonth, monthReview } from '../server/services/monthCloseService.ts';
import {
  computeDistributionLines, getClosedPeriodNetIncome, listPeriodsWithDistribution
} from '../server/services/profitDistributionService.ts';
import { getReportsData, parseReportRange } from '../server/services/reportsService.ts';
import { getOwnerReport, parseOwnerPeriod, previousOwnerPeriod } from '../server/services/ownerReportService.ts';
import { getMonthFigures } from '../server/services/monthComparisonAssistantService.ts';
import { validateDateRange } from '../server/services/reservationService.ts';

/**
 * QA27 2026-12-27 — month/year close torture (إقفال شهر/سنة).
 * Synthetic marked data (QA27) on a local seeded SQLite DB only.
 *
 * Defects reproduced numerically before fixing:
 *  - No fiscal periods existed for the new year: Jan 2027 could
 *    never be closed or distributed, no route/UI created them.
 *  - Closing the FY frame period locked every month inside it.
 *  - A refund-heavy month (revenue account net negative) could not
 *    close at all: NEGATIVE_AMOUNT, in English.
 *  - Closing December left November writable (backdated journals
 *    rewrote the closed year's opening balances).
 *  - Concurrent fiscal closes both posted closing journals;
 *    concurrent HR month closes overwrote the first snapshot;
 *    reversing a CLOSING journal vanished distributable profit.
 *  - HR month close crashed (TypeError) on an empty month and froze
 *    an all-time trial balance instead of the month-end one.
 *  - December payroll approved in January landed its expense in
 *    January; JE "today" was the UTC day (Jan 1 00:30 Cairo dated
 *    Dec 31, into the closed period) for payroll/distribution/
 *    reversal/cancel-fee journals.
 *  - Reports attributed a cross-year stay's FULL revenue to both
 *    December and January (3,000 + 3,000 for a 3,000 stay).
 *  - Month-comparison collections used UTC day bounds; owner report
 *    defaulted to December on Jan 1 00:30 Cairo; report-range errors
 *    were English and year 9999 was accepted.
 *  - Extending a Dec 30–Jan 2 stay after the Dec 31 night-audit
 *    close was refused outright.
 */

const AR = /[\u0600-\u06FF]/;
const at = (date: string, hh: number, mm = 0) =>
  new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), hh - 2, mm)).toISOString();

test('qa27 pure: ranges, leap year, owner previous period, piastre split', () => {
  assert.throws(() => parseReportRange({ startDate: '2027-01-31', endDate: '2027-01-01' }), AR, 'reversed range Arabic');
  assert.throws(() => parseReportRange({ startDate: '2027-02-01', endDate: '2027-02-29' }), AR, 'non-leap Feb 29 refused');
  assert.throws(() => parseReportRange({ startDate: '', endDate: '2027-01-01' }), AR, 'empty start refused');
  assert.throws(() => parseReportRange({ startDate: '9999-01-01', endDate: '9999-01-31' }), AR, 'year 9999 refused');
  assert.throws(() => parseReportRange({ startDate: '2026-01-01', endDate: '2027-01-02' }), AR, '367 days refused');
  assert.equal(parseReportRange({ startDate: '2028-01-01', endDate: '2028-12-31' }).days, 366, 'leap year 366 allowed');
  assert.equal(parseReportRange({ startDate: '2028-02-01', endDate: '2028-02-29' }).days, 29, 'leap February');
  assert.equal(parseReportRange({ startDate: '2026-12-31', endDate: '2026-12-31' }).days, 1, 'single day');

  const jan = parseOwnerPeriod({ kind: 'month', month: '2027-01' });
  const prev = previousOwnerPeriod(jan);
  assert.deepEqual([prev.startDate, prev.endDate], ['2026-12-01', '2026-12-31'], 'Jan previous = Dec');
  assert.equal(parseOwnerPeriod({ kind: 'month', month: '2028-02' }).endDate, '2028-02-29', 'leap Feb owner period');
  assert.equal(parseOwnerPeriod({ kind: 'quarter', quarter: '2027-Q1' }).startDate, '2027-01-01');
  assert.deepEqual(
    (() => { const p = previousOwnerPeriod(parseOwnerPeriod({ kind: 'quarter', quarter: '2027-Q1' })); return [p.startDate, p.endDate]; })(),
    ['2026-10-01', '2026-12-31'], 'Q1 previous = Q4 last year');

  assert.equal(validateDateRange('2026-12-31', '2027-01-02'), 2, 'cross-year nights');
  assert.equal(validateDateRange('2028-02-28', '2028-03-01'), 2, 'leap Feb nights');
  assert.throws(() => validateDateRange('2027-02-28', '2027-02-29'), AR);

  const lines = computeDistributionLines(100.01, [
    { id: 1, share_percent: 40 }, { id: 2, share_percent: 40 }, { id: 3, share_percent: 20 }
  ]);
  assert.equal(Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100), 10001, '40/40/20 split piastre-exact');
});

test('qa27 month/year close: fiscal, HR, payroll, distribution, reports, booking', async () => {
  const dbPath = path.resolve(`./data/kelany-qa27-${Date.now()}.db`);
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
  try {
    const login = async (u: string) => {
      const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
      assert.equal(r.status, 200, `login ${u}`);
      return String(r.json.token);
    };
    const mgr = await login('manager');
    const admin = await login('admin');
    const hr = await login('hr');
    const treas = await login('treasurer');
    const db: any = getDb();
    const pid = db.prepare('SELECT id FROM properties LIMIT 1').get().id;
    const mgrUser = db.prepare("SELECT id FROM users WHERE username='manager'").get();
    const acc = (code: string) => db.prepare('SELECT id FROM chart_of_accounts WHERE property_id=? AND code=?').get(pid, code).id;
    const plant = async (date: string, lines: Array<[string, number, number]>, desc = 'QA27') =>
      postJournalEntry(db, {
        propertyId: pid, entryDate: date, sourceModule: 'QA27_TEST', description: desc,
        createdBy: mgrUser.id, lines: lines.map(([code, debit, credit]) => ({ accountId: acc(code), debit, credit, description: desc }))
      });
    const period = (name: string) => db.prepare('SELECT * FROM fiscal_periods WHERE property_id=? AND period_name=?').get(pid, name);
    const balance = (code: string) => Math.round(Number(db.prepare(
      `SELECT COALESCE(SUM(jl.debit-jl.credit),0) net FROM journal_lines jl
       JOIN journal_entries je ON je.id=jl.journal_entry_id JOIN chart_of_accounts coa ON coa.id=jl.account_id
       WHERE coa.property_id=? AND coa.code=? AND je.status IN ('POSTED','REVERSED')`).get(pid, code).net) * 100) / 100;

    // ===== 0. Cairo business date at the year seam =====
    assert.equal(await propertyToday(db, pid, new Date('2026-12-31T21:59:00Z')), '2026-12-31', 'Dec 31 23:59 Cairo');
    assert.equal(await propertyToday(db, pid, new Date('2026-12-31T22:00:00Z')), '2027-01-01', 'Jan 1 00:00 Cairo');
    assert.equal(await propertyToday(db, pid, new Date('2026-12-31T22:30:00Z')), '2027-01-01', 'Jan 1 00:30 Cairo is January');

    // ===== 1. New-year fiscal periods exist before January's first journal =====
    assert.equal(db.prepare("SELECT COUNT(*) c FROM fiscal_periods WHERE property_id=? AND period_name='2027-01'").get(pid).c, 0, 'seed has no 2027 periods (the defect)');
    const listed = await listPeriodsWithDistribution(db, pid);
    assert.ok(listed.some((p: any) => p.period_name === '2027-01'), 'Jan 2027 period ensured');
    assert.ok(listed.some((p: any) => p.period_name === '2027-12' && p.end_date === '2027-12-31'), 'Dec 2027 period ensured');
    await ensureFiscalYearPeriods(db, pid, 2027);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM fiscal_periods WHERE property_id=? AND period_name='2027-01'").get(pid).c, 1, 'ensure is idempotent');

    // ===== 2. December payroll: January raise/approval/pay never pollute December =====
    const empRes = await api('/api/hr/employees', {
      method: 'POST', token: mgr,
      body: { employeeCode: 'QA27-PAY', fullName: 'تجريبي QA27', baseSalary: 3000, hireDate: '2025-01-01' }
    });
    assert.equal(empRes.status, 201, JSON.stringify(empRes.json));
    const qaEmp = Number(empRes.json.id);
    db.prepare("UPDATE employees SET leave_policy='NONE' WHERE id=?").run(qaEmp);
    const insEv = db.prepare(`INSERT INTO attendance_events (property_id,employee_id,event_at,event_date,event_type,method,source) VALUES (?,?,?,?,?,'FINGERPRINT','hikvision')`);
    for (let d = 1; d <= 31; d++) {
      if ([5, 12, 19, 26].includes(d)) continue; // Fridays Dec 2025
      const date = `2025-12-${String(d).padStart(2, '0')}`;
      insEv.run(pid, qaEmp, at(date, 8), date, 'IN');
      insEv.run(pid, qaEmp, at(date, 16), date, 'OUT');
    }
    let r = await api(`/api/hr/employees/${qaEmp}`, { method: 'PUT', token: mgr, body: { baseSalary: 4000, salaryEffectiveFrom: '2026-01-15' } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    r = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: '2025-12' } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const run = r.json.run;
    let det = await api(`/api/hr/payroll/runs/${run.id}`, { token: mgr });
    const qaLine = det.json.lines.find((l: any) => l.employee_id === qaEmp);
    assert.deepEqual([qaLine.base_salary, qaLine.net_salary], [3000, 3000], 'December paid at December salary, not January raise');
    r = await api(`/api/hr/payroll/runs/${run.id}/submit`, { method: 'POST', token: hr, body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    r = await api(`/api/approvals/${r.json.approvalRequestId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED' } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const accrual = db.prepare("SELECT entry_date FROM journal_entries WHERE source_module='HR_PAYROLL' AND reference_number=?").get(run.voucher_number);
    assert.equal(String(accrual.entry_date).slice(0, 10), '2025-12-31', 'accrual dated December month-end, not approval day');
    const fsDec25 = await getFinancialStatements(db, pid, '2025-12-01', '2025-12-31');
    assert.ok(fsDec25.incomeStatement.totalExpense >= 3000, 'December expense carries December payroll');
    const cont = db.prepare('SELECT cc.id FROM cash_containers cc JOIN cash_box_containers cbc ON cbc.container_id=cc.id WHERE cbc.balance>=50000 LIMIT 1').get();
    const pays = await Promise.all([
      api(`/api/hr/payroll/runs/${run.id}/pay`, { method: 'POST', token: treas, body: { containerId: cont.id } }),
      api(`/api/hr/payroll/runs/${run.id}/pay`, { method: 'POST', token: treas, body: { containerId: cont.id } })
    ]);
    assert.ok(pays.every((p) => p.status === 200), `concurrent pay ${pays.map((p) => p.status)}`);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM journal_entries WHERE source_module='HR_PAYROLL_PAYMENT' AND reference_number=?").get(run.voucher_number).c, 1, 'paid exactly once');

    // January movement must not pollute December's HR-close snapshot.
    await plant('2026-01-15', [['1101', 123.45, 0], ['4101', 0, 123.45]], 'QA27 Jan pollution probe');
    const tbDec25 = await getTrialBalance(db, pid, '2025-12-01', '2025-12-31');
    const closes = await Promise.allSettled([
      closeMonth(db, pid, '2025-12', { id: mgrUser.id, username: 'manager', propertyId: pid } as any),
      closeMonth(db, pid, '2025-12', { id: mgrUser.id, username: 'manager', propertyId: pid } as any)
    ]);
    assert.deepEqual(closes.map((c) => c.status).sort(), ['fulfilled', 'rejected'], 'concurrent HR close: exactly one wins');
    const hrClose = db.prepare("SELECT * FROM hr_month_closes WHERE property_id=? AND period_month='2025-12'").get(pid);
    assert.equal(hrClose.trial_balance_debit, tbDec25.totals.total_debit, 'snapshot TB as of Dec 31, January excluded');
    assert.equal(hrClose.trial_balance_debit, hrClose.trial_balance_credit, 'snapshot debit = credit');
    // Reversing the paid run after HR close is refused (reopen first).
    r = await api(`/api/hr/payroll/runs/${run.id}/reverse`, { method: 'POST', token: mgr, body: { reason: 'عكس بعد إقفال الشهر للاختبار' } });
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match(r.json.message, AR);

    // ===== 3. Cross-year booking: reports prorate, night-audit close, extend, cancel =====
    const room = db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id=? ORDER BY id LIMIT 1').get(pid);
    const guest = db.prepare('SELECT id FROM guests LIMIT 1').get();
    const repBefore = {
      dec: (await getReportsData(db, pid, { preset: 'custom', startDate: '2025-12-01', endDate: '2025-12-31', days: 31 })).hotelKpis.totalRoomRevenue,
      jan: (await getReportsData(db, pid, { preset: 'custom', startDate: '2026-01-01', endDate: '2026-01-31', days: 31 })).hotelKpis.totalRoomRevenue
    };
    const bk = db.prepare(`INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency) VALUES (?, 'QA27-BK1', ?, 'CHECKED_IN', 'EGP')`).run(pid, guest.id);
    const stay = db.prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, nightly_rate, subtotal_room, total_room_amount, status, adults)
       VALUES (?,?,?,?,?,'2025-12-30','2026-01-02',1000,3000.01,3000.01,'CHECKED_IN',1)`
    ).run(pid, Number(bk.lastInsertRowid), 'QA27-ST1', room.id, room.room_type_id);
    const stayId = Number(stay.lastInsertRowid);
    const repDec = await getReportsData(db, pid, { preset: 'custom', startDate: '2025-12-01', endDate: '2025-12-31', days: 31 });
    const repJan = await getReportsData(db, pid, { preset: 'custom', startDate: '2026-01-01', endDate: '2026-01-31', days: 31 });
    assert.equal(Math.round((repDec.hotelKpis.totalRoomRevenue - repBefore.dec) * 100), 200001, 'December gets its 2 nights: 2000.01');
    assert.equal(Math.round((repJan.hotelKpis.totalRoomRevenue - repBefore.jan) * 100), 100000, 'January gets its 1 night: 1000.00, sum = 3000.01 exact');
    assert.equal(repDec.financial.trialBalance.totals.period_is_balanced, true, 'report TB period debit = credit');

    // Payments at 23:59 Cairo Dec 31 vs 00:00 Cairo Jan 1.
    const mkPay = (num: string, amount: number, createdAt: string) => db.prepare(
      `INSERT INTO payments (property_id, payment_number, direction, amount, currency, payment_method, status, created_at, cash_box_id, recorded_by)
       VALUES (?,?, 'INBOUND', ?, 'EGP', 'CASH', 'APPROVED', ?, (SELECT id FROM cash_boxes LIMIT 1), ?)`
    ).run(pid, num, amount, createdAt, mgrUser.id);
    const collBefore = {
      dec: (await getMonthFigures(db, pid, '2025-12')).collections,
      jan: (await getMonthFigures(db, pid, '2026-01')).collections
    };
    mkPay('QA27-P1', 111, '2025-12-31 21:59:00'); // 23:59 Cairo Dec 31
    mkPay('QA27-P2', 222, '2025-12-31 22:00:00'); // 00:00 Cairo Jan 1
    assert.equal((await getMonthFigures(db, pid, '2025-12')).collections - collBefore.dec, 111, '23:59 Cairo collection in December');
    assert.equal((await getMonthFigures(db, pid, '2026-01')).collections - collBefore.jan, 222, '00:00 Cairo collection in January');

    // Night-audit close Dec 31 2025, then extend into January.
    r = await api('/api/night-audit/close', {
      method: 'POST', token: mgr,
      body: { date: '2025-12-31', confirmations: { cashCounted: true, arrivalsReviewed: true, duesReviewed: true }, overrideReason: 'إقفال نهاية سنة للاختبار التعجيزي QA27' }
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    r = await api(`/api/reservations/stays/${stayId}`, { method: 'PATCH', token: mgr, body: { checkOutDate: '2026-01-03', reason: 'تمديد بعد إقفال السنة QA27' } });
    assert.equal(r.status, 200, `extend after year close: ${JSON.stringify(r.json)}`);
    assert.equal(db.prepare('SELECT check_out_date FROM stays WHERE id=?').get(stayId).check_out_date, '2026-01-03', 'extension applied');
    r = await api(`/api/reservations/stays/${stayId}`, { method: 'PATCH', token: mgr, body: { checkInDate: '2025-12-29', reason: 'تحريك وصول داخل يوم مقفول' } });
    assert.equal(r.status, 409, 'moving check-in into a closed day still refused');
    assert.match(r.json.message, AR);
    // Cancel a cross-year confirmed stay: fee journal dates today (Cairo), never the closed December.
    const bk2 = db.prepare(`INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency) VALUES (?, 'QA27-BK2', ?, 'CONFIRMED', 'EGP')`).run(pid, guest.id);
    const room2 = db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id=? ORDER BY id LIMIT 1 OFFSET 1').get(pid);
    const stay2 = db.prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, nightly_rate, subtotal_room, total_room_amount, status, adults)
       VALUES (?,?,?,?,?,'2025-12-30','2026-01-02',1000,3000,3000,'CONFIRMED',1)`
    ).run(pid, Number(bk2.lastInsertRowid), 'QA27-ST2', room2.id, room2.room_type_id);
    r = await api(`/api/reservations/stays/${Number(stay2.lastInsertRowid)}/cancel`, {
      method: 'POST', token: mgr, body: { reason: 'إلغاء عابر سنة بعد الإقفال QA27', cancellationFee: 1000 }
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const feeJe = db.prepare("SELECT entry_date FROM journal_entries WHERE source_module='FRONT_DESK' AND reference_number='QA27-ST2'").get();
    assert.equal(String(feeJe.entry_date).slice(0, 10), await propertyToday(db, pid), 'cancellation fee dated today Cairo, not closed December');

    // ===== 4. October close + correction by reversal only =====
    const octJe = await plant('2026-10-10', [['1101', 800, 0], ['4101', 0, 800]], 'QA27 Oct revenue');
    const octClose = await closeFiscalPeriod(db, pid, period('2026-10').id, mgrUser.id, 'manager');
    assert.equal(octClose.netIncome, 800);
    await assert.rejects(() => plant('2026-10-20', [['1101', 1, 0], ['4101', 0, 1]]), AR, 'journal into closed October refused Arabic');
    await assert.rejects(
      () => reverseJournalEntry(db, pid, octClose.journalEntryId!, mgrUser.id, 'manager', 'عكس قيد إقفال للاختبار'),
      AR, 'closing journal cannot be reversed directly');
    const rev = await reverseJournalEntry(db, pid, octJe.id, mgrUser.id, 'manager', 'تصحيح إيراد أكتوبر بعد الإقفال QA27');
    const revRow = db.prepare('SELECT entry_date FROM journal_entries WHERE id=?').get(rev.id);
    assert.equal(String(revRow.entry_date).slice(0, 10), await propertyToday(db, pid), 'reversal dated in open period (today Cairo)');
    assert.equal(await getClosedPeriodNetIncome(db, pid, period('2026-10').id), 800, 'October closed NI unchanged by December reversal');
    await assert.rejects(
      () => reverseJournalEntry(db, pid, octJe.id, mgrUser.id, 'manager', 'عكس ثانٍ للاختبار'),
      AR, 'double reversal refused');

    // ===== 5. Refund-heavy November close, FY trap, backdate lock, reopen/correction =====
    await plant('2026-11-10', [['1101', 10000, 0], ['4101', 0, 10000]], 'QA27 Nov room revenue');
    await plant('2026-11-11', [['1101', 200, 0], ['4201', 0, 200]], 'QA27 Nov buffet');
    await plant('2026-11-12', [['4201', 500, 0], ['1101', 0, 500]], 'QA27 Nov buffet refunds exceed sales');
    await plant('2026-11-15', [['5301', 3000, 0], ['1101', 0, 3000]], 'QA27 Nov payroll expense');
    const novPreview = await getClosePreview(db, pid, period('2026-11').id);
    assert.equal(novPreview.netIncome, 6700, 'Nov NI = (10000-300) - 3000');
    assert.ok(novPreview.closingLines.every((l) => l.debit >= 0 && l.credit >= 0), 'no negative closing lines');
    await assert.rejects(
      () => closeFiscalPeriod(db, pid, period('FY 2026').id, mgrUser.id, 'manager'),
      AR, 'FY frame close refused Arabic');
    const novCloses = await Promise.allSettled([
      closeFiscalPeriod(db, pid, period('2026-11').id, mgrUser.id, 'manager'),
      closeFiscalPeriod(db, pid, period('2026-11').id, mgrUser.id, 'manager'),
      closeFiscalPeriod(db, pid, period('2026-11').id, mgrUser.id, 'manager')
    ]);
    assert.deepEqual(novCloses.map((c) => c.status).sort(), ['fulfilled', 'rejected', 'rejected'], 'concurrent fiscal close: exactly one closing journal');
    assert.equal(db.prepare("SELECT COUNT(*) c FROM journal_entries WHERE source_module='CLOSING' AND source_id=?").get(String(period('2026-11').id)).c, 1);
    assert.equal(balance('4201'), 0, 'negative revenue account zeroed by close');
    await assert.rejects(() => plant('2026-11-30', [['1101', 1, 0], ['4101', 0, 1]]), AR, 'backdate into closed November refused');
    await assert.rejects(() => plant('2026-09-15', [['1101', 1, 0], ['4101', 0, 1]]), AR, 'earlier open month locked by later close');
    await assert.rejects(
      () => reopenFiscalPeriod(db, pid, period('2026-11').id, mgrUser.id, 'manager', ''),
      AR, 'reopen without reason refused Arabic');
    await reopenFiscalPeriod(db, pid, period('2026-11').id, mgrUser.id, 'manager', 'تصحيح إيراد نوفمبر QA27');
    await plant('2026-11-20', [['1101', 300, 0], ['4101', 0, 300]], 'QA27 Nov correction');
    const novReclose = await closeFiscalPeriod(db, pid, period('2026-11').id, mgrUser.id, 'manager');
    assert.equal(novReclose.netIncome, 300, 're-close posts only the incremental correction');
    assert.equal(await getClosedPeriodNetIncome(db, pid, period('2026-11').id), 7000, 'closed NI = 6700 + 300');

    // ===== 6. Partner distribution across the year seam (40/40/20) =====
    for (const [name, share] of [['QA27 شريك أ', 40], ['QA27 شريك ب', 40], ['QA27 شريك ج', 20]] as const) {
      r = await api('/api/profit-distributions/partners', { method: 'POST', token: admin, body: { nameAr: name, nameEn: name, sharePercent: share } });
      assert.equal(r.status, 201, JSON.stringify(r.json));
    }
    r = await api('/api/profit-distributions', { method: 'POST', token: admin, body: { periodId: period('2026-11').id } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const distId = r.json.distribution.id;
    r = await api(`/api/profit-distributions/${distId}/submit`, { method: 'POST', token: admin, body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const distApproval = r.json.approvalRequestId;
    const decides = await Promise.all([
      api(`/api/approvals/${distApproval}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED' } }),
      api(`/api/approvals/${distApproval}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED' } })
    ]);
    assert.deepEqual(decides.map((d) => d.status).sort(), [200, 409], 'distribution approved exactly once');
    const distLines = db.prepare('SELECT amount FROM profit_distribution_lines WHERE distribution_id=? ORDER BY amount DESC').all(distId);
    assert.deepEqual(distLines.map((l: any) => l.amount), [2800, 2800, 1400], '7000 split 40/40/20');
    assert.equal(balance('2305'), -7000, 'partner payable credited 7000');
    r = await api('/api/profit-distributions', { method: 'POST', token: admin, body: { periodId: period('2026-11').id } });
    assert.equal(r.status, 409, 'second distribution of same period refused');

    // ===== 7. December 2026 close -> January 2027, reopen order, opening balances =====
    await plant('2026-12-15', [['1101', 20000, 0], ['4101', 0, 20000]], 'QA27 Dec revenue');
    await plant('2026-12-16', [['5301', 5000, 0], ['1101', 0, 5000]], 'QA27 Dec expense');
    const decClose = await closeFiscalPeriod(db, pid, period('2026-12').id, mgrUser.id, 'manager');
    assert.equal(decClose.netIncome, 15200, 'December NI = 20000 rev + 1000 cancel fee - 800 Oct reversal - 5000 expense');
    assert.match(decClose.journalNumber || '', /^JE-2026-/, 'closing JE numbered in its year');
    const janJe = await plant('2027-01-01', [['1101', 7000, 0], ['4101', 0, 7000]], 'QA27 Jan 1 revenue');
    assert.match(janJe.entryNumber, /^JE-2027-/, 'Jan 1 journal numbered JE-2027');
    const janClose = await closeFiscalPeriod(db, pid, period('2027-01').id, mgrUser.id, 'manager');
    assert.equal(janClose.netIncome, 7000, 'January 2027 closable');
    await assert.rejects(
      () => reopenFiscalPeriod(db, pid, period('2026-12').id, mgrUser.id, 'manager', 'إعادة فتح ديسمبر قبل يناير'),
      AR, 'reopen must go latest-first');
    await reopenFiscalPeriod(db, pid, period('2027-01').id, mgrUser.id, 'manager', 'إعادة فتح يناير للاختبار QA27');
    await reopenFiscalPeriod(db, pid, period('2026-12').id, mgrUser.id, 'manager', 'تصحيح ديسمبر QA27');
    await plant('2026-12-20', [['1101', 1000, 0], ['4101', 0, 1000]], 'QA27 Dec correction');
    const decReclose = await closeFiscalPeriod(db, pid, period('2026-12').id, mgrUser.id, 'manager');
    assert.equal(decReclose.netIncome, 1000, 'December incremental re-close');
    assert.equal(await getClosedPeriodNetIncome(db, pid, period('2026-12').id), 16200, 'December closed NI 15200+1000');
    const janReclose = await closeFiscalPeriod(db, pid, period('2027-01').id, mgrUser.id, 'manager');
    assert.equal(janReclose.journalEntryId, null, 'January re-close with no correction posts no second journal');
    assert.equal(await getClosedPeriodNetIncome(db, pid, period('2027-01').id), 7000, 'January closed NI unchanged');

    // Opening balances + report = GL to the piastre.
    const tbJan = await getTrialBalance(db, pid, '2027-01-01', '2027-01-31');
    assert.equal(tbJan.totals.is_balanced, true, 'TB cumulative debit = credit');
    assert.equal(tbJan.totals.period_is_balanced, true, 'TB January period debit = credit');
    const re = tbJan.accounts.find((a: any) => a.code === '3102')!;
    assert.ok(re.opening_credit > re.opening_debit, 'retained earnings opening balance carried into January');
    const fsJan = await getFinancialStatements(db, pid, '2027-01-01', '2027-01-31');
    assert.equal(fsJan.balanceSheet.totalAssets, fsJan.balanceSheet.totalLiabilitiesAndEquity, 'balance sheet balances in January');
    const ownerDec = await getOwnerReport(db, pid, parseOwnerPeriod({ kind: 'month', month: '2026-12' }));
    const fsDec = await getFinancialStatements(db, pid, '2026-12-01', '2026-12-31');
    // Owner report excludes CLOSING journals, so its December net is
    // the month's real GL activity = the closed NI exactly.
    assert.equal(ownerDec.netProfit, 16200, 'owner December net = closed December NI');
    assert.equal(ownerDec.reconciliation.trialBalancePeriodBalanced, true, 'owner report TB period balanced');
    assert.equal(ownerDec.reconciliation.partnerRemainingEquals2305, true, 'partner remaining = 2305 GL');
    assert.ok(fsDec.incomeStatement.netIncome !== ownerDec.netProfit, 'statements include closing journal (documented difference)');
    const ownerJan = await getOwnerReport(db, pid, parseOwnerPeriod({ kind: 'month', month: '2027-01' }));
    assert.equal(ownerJan.netProfit, 7000, 'owner January net');
    assert.equal(ownerJan.previous.period.startDate, '2026-12-01', 'owner January compares to December');

    // ===== 8. Leap February 2028 =====
    await assert.rejects(() => plant('2027-02-29', [['1101', 1, 0], ['4101', 0, 1]]), AR, 'impossible Feb 29 refused Arabic');
    await plant('2028-02-29', [['1101', 2900, 0], ['4101', 0, 2900]], 'QA27 leap day revenue');
    assert.equal(period('2028-02').end_date, '2028-02-29', 'leap February period ends Feb 29');
    const febClose = await closeFiscalPeriod(db, pid, period('2028-02').id, mgrUser.id, 'manager');
    assert.equal(febClose.netIncome, 2900, 'leap February closes');

    // ===== 9. Empty + future HR month close =====
    db.prepare('UPDATE employees SET is_active=false').run();
    const emptyReview = await monthReview(db, pid, '2024-06');
    assert.equal(emptyReview.canClose, true, 'empty month can close');
    const emptyClose = await closeMonth(db, pid, '2024-06', { id: mgrUser.id, username: 'manager', propertyId: pid } as any);
    assert.equal(emptyClose.close.run_id, null, 'empty month closes with no run');
    assert.equal(emptyClose.close.net_total, 0);
    const futureReview = await monthReview(db, pid, '2027-06');
    assert.equal(futureReview.canClose, false, 'future month cannot close');
    assert.ok(futureReview.blockers.some((b) => b.code === 'FUTURE_MONTH'));
    db.prepare('UPDATE employees SET is_active=true').run();
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  }
});
