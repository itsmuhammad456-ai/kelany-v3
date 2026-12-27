// QA 2026-12-27 — إدارة (و) أداء وسرعة: أثقل التقارير المتبقية.
// Local-only benchmark, throwaway SQLite, QA27-marked bulk data
// (6k guests, 9k bookings/stays, 18k payments, 9k JE/18k lines, 8k
// approvals, 60 employees x 6mo punches, 8k POS, 30k audit, partners/
// distributions/withdrawals, fiscal periods). Prints QA27 JSON lines
// (p50/p95/max ms, KB, SQL count, sha1 fingerprint of body).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

const REPS = Number(process.env.PERF_REPS || 11);
const P95_BOUND_MS = 6000; // generous: catches blowups, not hardware noise

function iso(daysFromToday: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + daysFromToday);
  return d.toISOString().slice(0, 10);
}
function monthAgo(n: number): string {
  const d = new Date();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - n);
  return d.toISOString().slice(0, 7);
}
function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

test('qa27: large-data latency of unmeasured + changed paths', async () => {
  const dbPath = path.join(os.tmpdir(), `kelany-qa27-${process.pid}.db`);
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  const tBoot = performance.now();
  const app = createApp({ dbPath, seed: true });
  const bootMs = performance.now() - tBoot;
  const db: any = getDb();

  // ---------- bulk seed (marked QA27 test data) ----------
  const tSeed = performance.now();
  const rooms = db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id=1').all();
  const cashBox = db.prepare('SELECT id FROM cash_boxes WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
  const container = db.prepare('SELECT id FROM cash_containers WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
  const cats = db.prepare('SELECT id, section FROM expense_categories WHERE property_id=1').all();
  const revAcct = db.prepare("SELECT id FROM chart_of_accounts WHERE account_type='REVENUE' ORDER BY id LIMIT 1").get()?.id ?? 1;
  const expAcct = db.prepare("SELECT id FROM chart_of_accounts WHERE account_type='EXPENSE' ORDER BY id LIMIT 1").get()?.id ?? 1;
  const wh = db.prepare('SELECT id FROM warehouses WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
  const userIds = db.prepare('SELECT id FROM users WHERE property_id=1 ORDER BY id').all().map((r: any) => r.id);

  db.exec('BEGIN');
  const insGuest = db.prepare(`INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, phone, nationality, id_number, created_at)
    VALUES (1, ?, ?, ?, ?, 'Egyptian', ?, ?)`);
  const guestIds: number[] = [];
  for (let i = 0; i < 6000; i++) {
    const r = insGuest.run(`QA27-G${i}`, `Perf25 Guest ${i}`, `نزيل قياس27 ${i}`, `+2011${String(10000000 + i)}`,
      `29${String(100000000000 + i)}`, `${iso(-(i % 365))} 10:00:00`);
    guestIds.push(Number(r.lastInsertRowid));
  }
  const insBooking = db.prepare(`INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, notes, created_by, created_at)
    VALUES (1, ?, ?, ?, 'EGP', 'QA27', 1, ?)`);
  const insStay = db.prepare(`INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date,
      actual_check_in_at, actual_check_out_at, adults, nightly_rate, subtotal_room, total_room_amount, status, created_at)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 2, 1800, 3600, 3600, ?, ?)`);
  const insPay = db.prepare(`INSERT INTO payments (property_id, payment_number, direction, booking_id, stay_id, guest_id, cash_box_id,
      payment_method, amount, currency, status, notes, recorded_by, container_id, created_at)
    VALUES (1, ?, 'INBOUND', ?, ?, ?, ?, ?, 1800, 'EGP', ?, 'QA27', 1, ?, ?)`);
  const insFolio = db.prepare(`INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, description, total_amount, charge_date, created_at)
    VALUES (1, ?, ?, ?, 'ROOM', 'QA27 room', 3600, ?, ?)`);
  const insStayGuest = db.prepare('INSERT OR IGNORE INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)');
  const bookingIds: number[] = [];
  const stayIds: number[] = [];
  const paymentIds: number[] = [];
  for (let i = 0; i < 9000; i++) {
    let status = 'CHECKED_OUT', inD = -(i % 360) - 3, outD = inD + 2;
    if (i >= 8972) { status = 'CHECKED_IN'; inD = -1; outD = 2; }        // 28 in house
    else if (i >= 8872) { status = 'CONFIRMED'; inD = 1 + (i % 30); outD = inD + 2; }
    const gid = guestIds[i % guestIds.length];
    const bid = Number(insBooking.run(`QA27-B${i}`, gid, status, `${iso(inD)} 09:00:00`).lastInsertRowid);
    const room = rooms[i % rooms.length];
    const sid = Number(insStay.run(bid, `QA27-S${i}`, room.id, room.room_type_id, iso(inD), iso(outD),
      status === 'CONFIRMED' ? null : `${iso(inD)} 12:00:00`,
      status === 'CHECKED_OUT' ? `${iso(outD)} 11:00:00` : null,
      status, `${iso(inD)} 09:00:00`).lastInsertRowid);
    bookingIds.push(bid); stayIds.push(sid);
    insStayGuest.run(sid, gid);
    insFolio.run(bid, sid, gid, iso(inD), `${iso(inD)} 12:00:00`);
    const method = i % 4 === 0 ? 'CARD' : i % 4 === 1 ? 'WALLET' : 'CASH';
    const pStatus = i % 20 === 0 ? 'PENDING_APPROVAL' : 'APPROVED';
    paymentIds.push(Number(insPay.run(`QA27-P${i}a`, bid, sid, gid, cashBox, method, pStatus, container, `${iso(inD)} 12:30:00`).lastInsertRowid));
    paymentIds.push(Number(insPay.run(`QA27-P${i}b`, bid, sid, gid, cashBox, method, 'APPROVED', container, `${iso(outD)} 10:30:00`).lastInsertRowid));
  }
  const insJe = db.prepare(`INSERT INTO journal_entries (property_id, entry_number, entry_date, source_module, description, status, total_debit, total_credit, created_by, created_at)
    VALUES (1, ?, ?, 'QA27', 'قيد قياس QA27', 'POSTED', 1800, 1800, 1, ?)`);
  const insJl = db.prepare(`INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, ?, 'QA27')`);
  for (let i = 0; i < 9000; i++) {
    const d = iso(-(i % 365));
    const je = Number(insJe.run(`QA27-JE${i}`, d, `${d} 13:00:00`).lastInsertRowid);
    insJl.run(je, revAcct, 0, 1800);
    insJl.run(je, i % 3 === 0 ? expAcct : revAcct, 1800, 0);
  }
  const insExp = db.prepare(`INSERT INTO expenses (property_id, voucher_number, section, category_id, amount, currency, container_id, payee, expense_date, notes, status, recorded_by, created_at)
    VALUES (1, ?, ?, ?, ?, 'EGP', ?, 'QA27 payee', ?, 'QA27', 'APPROVED', 1, ?)`);
  for (let i = 0; i < 4000; i++) {
    const c = cats[i % cats.length];
    const d = iso(-(i % 365));
    insExp.run(`QA27-E${i}`, c.section, c.id, 100 + (i % 900), container, d, `${d} 14:00:00`);
  }
  // approvals center: 8k requests across statuses/methods/requesters
  const insAppr = db.prepare(`INSERT INTO approval_requests (property_id, request_number, operation_type, entity_type, entity_id,
      booking_id, guest_id, cash_box_id, payment_method, amount, currency, reason, payload_json, status, requested_by, requested_at,
      final_decision_by, final_decision_at)
    VALUES (1, ?, 'PAYMENT_COLLECTION', 'PAYMENT', ?, ?, ?, ?, ?, ?, 'EGP', 'QA27 اعتماد', '{}', ?, ?, ?, ?, ?)`);
  const insDecision = db.prepare(`INSERT INTO approval_decisions (approval_request_id, level, decision, reason, decided_by, decided_at)
    VALUES (?, 1, 'APPROVED', 'QA27', 1, ?)`);
  const apprStatuses = ['PENDING_APPROVAL', 'APPROVED', 'APPROVED', 'REJECTED', 'REVERSED'];
  const apprMethods = ['CASH', 'CARD', 'WALLET', 'BANK_TRANSFER'];
  let pendingApprovalId = 0;
  for (let i = 0; i < 8000; i++) {
    const st = apprStatuses[i % apprStatuses.length];
    const d = iso(-(i % 365));
    const id = Number(insAppr.run(`QA27-A${i}`, String(paymentIds[i % paymentIds.length]),
      bookingIds[i % 9000], guestIds[i % 6000], cashBox, apprMethods[i % 4], 500 + (i % 3000), st,
      userIds[i % userIds.length], `${d} 1${i % 10}:00:00`,
      st === 'PENDING_APPROVAL' ? null : 1, st === 'PENDING_APPROVAL' ? null : `${d} 18:00:00`).lastInsertRowid);
    if (st === 'PENDING_APPROVAL' && !pendingApprovalId) pendingApprovalId = id;
    if (st !== 'PENDING_APPROVAL') insDecision.run(id, `${d} 18:00:00`);
  }
  // employees + attendance punches (~6 months) + advances
  const insEmp = db.prepare(`INSERT INTO employees (property_id, employee_code, full_name, department, job_title, phone, hire_date, base_salary, shift_name, is_active)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 1)`);
  const empIds: number[] = [];
  const depts = ['FRONT_DESK', 'HOUSEKEEPING', 'FB', 'MAINTENANCE', 'SECURITY'];
  const shifts = ['MORNING', 'EVENING', 'NIGHT'];
  for (let i = 0; i < 60; i++) {
    empIds.push(Number(insEmp.run(`QA27-EMP${i}`, `موظف قياس27 ${i}`, depts[i % depts.length], 'موظف',
      `+2012${String(10000000 + i)}`, iso(-400), 3000 + (i % 10) * 250, shifts[i % 3]).lastInsertRowid));
  }
  const insEvent = db.prepare(`INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, device_id, source)
    VALUES (1, ?, ?, ?, ?, 'FINGERPRINT', 'QA27-DEV', 'DEVICE')`);
  for (const [ei, empId] of empIds.entries()) {
    for (let d = 180; d >= 0; d--) {
      const date = iso(-d);
      const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
      if (dow === 5) continue; // Friday rest
      if ((ei + d) % 23 === 0) continue; // occasional absence
      const late = (ei * 7 + d) % 5 === 0 ? 25 : 0;
      insEvent.run(empId, `${date} ${String(7 + (ei % 3) * 8).padStart(2, '0')}:${String(late).padStart(2, '0')}:00`, date, 'IN');
      insEvent.run(empId, `${date} ${String(15 + (ei % 3) * 8 > 23 ? 23 : 15 + (ei % 3) * 8).padStart(2, '0')}:05:00`, date, 'OUT');
    }
  }
  const insAdv = db.prepare(`INSERT INTO employee_advances (property_id, voucher_number, employee_id, amount, installments, installment_amount,
      remaining, reason, status, requested_by, created_at, earned_period_month)
    VALUES (1, ?, ?, 1000, 2, 500, ?, 'QA27 سلفة', ?, 1, ?, ?)`);
  for (let i = 0; i < 600; i++) {
    insAdv.run(`QA27-ADV${i}`, empIds[i % 60], i % 3 === 0 ? 500 : 0,
      i % 3 === 0 ? 'DISBURSED' : 'SETTLED', `${iso(-(i % 180))} 10:00:00`, monthAgo(i % 6));
  }
  // buffet / POS
  const insMenu = db.prepare(`INSERT INTO menu_items (property_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, is_active)
    VALUES (1, ?, ?, ?, 'ALL', 120, 60, ?, 1)`);
  const menuIds: number[] = [];
  for (let i = 0; i < 80; i++) menuIds.push(Number(insMenu.run(`QA27-MI${i}`, `صنف بوفيه ${i}`, `Buffet item ${i}`, wh).lastInsertRowid));
  const insOrder = db.prepare(`INSERT INTO pos_orders (property_id, order_number, order_type, booking_id, stay_id, guest_id, customer_name,
      meal_period, subtotal, total_amount, total_cost, payment_status, cash_box_id, created_by, created_at)
    VALUES (1, ?, ?, ?, ?, ?, 'QA27', 'BREAKFAST', 240, 240, 120, ?, ?, 1, ?)`);
  const insOrderLine = db.prepare(`INSERT INTO pos_order_lines (pos_order_id, menu_item_id, quantity, unit_price, unit_cost, line_total)
    VALUES (?, ?, 2, 120, 60, 240)`);
  for (let i = 0; i < 8000; i++) {
    const d = iso(-(i % 365));
    const oid = Number(insOrder.run(`QA27-O${i}`, i % 3 === 0 ? 'WALK_IN' : 'ROOM_CHARGE',
      bookingIds[i % 9000], stayIds[i % 9000], guestIds[i % 6000],
      i % 5 === 0 ? 'PENDING_APPROVAL' : i % 2 === 0 ? 'PAID_DIRECT' : 'CHARGED_TO_ROOM',
      cashBox, `${d} 08:30:00`).lastInsertRowid);
    insOrderLine.run(oid, menuIds[i % 80]);
    insOrderLine.run(oid, menuIds[(i + 1) % 80]);
  }
  const insBuffet = db.prepare(`INSERT INTO buffet_sessions (property_id, session_date, meal_type, included_count, extra_count, recorded_by, created_at)
    VALUES (1, ?, 'BREAKFAST', 20, 3, 1, ?)`);
  for (let i = 0; i < 365; i++) insBuffet.run(iso(-i), `${iso(-i)} 09:00:00`);
  const insInv = db.prepare(`INSERT INTO invoices (property_id, invoice_number, invoice_type, booking_id, stay_id, guest_id, issue_date,
      subtotal, total_amount, paid_amount, status, created_by, created_at)
    VALUES (1, ?, 'GUEST_FOLIO', ?, ?, ?, ?, 3600, 3600, 3600, 'PAID', 1, ?)`);
  for (let i = 0; i < 4000; i++) {
    const d = iso(-(i % 365));
    insInv.run(`QA27-INV${i}`, bookingIds[i], stayIds[i], guestIds[i % 6000], d, `${d} 11:30:00`);
  }
  const insItem = db.prepare(`INSERT INTO inventory_items (property_id, sku, name_ar, name_en, uom, reorder_level, avg_cost, is_active)
    VALUES (1, ?, ?, ?, 'UNIT', 10, 50, 1)`);
  const insBal = db.prepare(`INSERT INTO stock_balances (property_id, warehouse_id, item_id, quantity, avg_cost) VALUES (1, ?, ?, ?, 50)`);
  const itemIds: number[] = [];
  for (let i = 0; i < 800; i++) {
    const id = Number(insItem.run(`QA27-IT${i}`, `صنف قياس27 ${i}`, `Perf25 item ${i}`).lastInsertRowid);
    itemIds.push(id);
    insBal.run(wh, id, i % 7 === 0 ? 2 : 100);
  }
  const insMove = db.prepare(`INSERT INTO stock_movements (property_id, movement_number, warehouse_id, item_id, movement_type, quantity, unit_cost, total_cost, notes, performed_by, created_at)
    VALUES (1, ?, ?, ?, 'ISSUE', 1, 50, 50, 'QA27', 1, ?)`);
  for (let i = 0; i < 8000; i++) insMove.run(`QA27-MV${i}`, wh, itemIds[i % 800], `${iso(-(i % 365))} 07:00:00`);
  const insNotif = db.prepare(`INSERT INTO notifications (property_id, user_id, category, severity, title_ar, title_en, body_ar, body_en, is_read, created_at)
    VALUES (1, 1, 'APPROVAL', 'info', 'QA27 إشعار', 'QA27', 'نص قياس', 'perf', ?, ?)`);
  for (let i = 0; i < 12000; i++) insNotif.run(i % 2, `${iso(-(i % 90))} 12:00:00`);
  const insLog = db.prepare(`INSERT INTO audit_logs (property_id, user_id, username, action, entity_type, entity_id, created_at, message_ar)
    VALUES (1, 1, 'admin', 'QA27', 'BOOKING', ?, ?, 'قياس')`);
  for (let i = 0; i < 30000; i++) insLog.run(String(i), `${iso(-(i % 365))} 12:00:00`);

  // --- QA27 extras: varied payroll/pricing inputs ---
  const insSalHist = db.prepare(`INSERT INTO employee_salary_history (property_id, employee_id, base_salary, allowances_json, effective_from, changed_by, reason)
    VALUES (1, ?, ?, ?, ?, 1, 'QA27')`);
  empIds.forEach((empId, i) => {
    if (i % 2 === 0) insSalHist.run(empId, 2800 + (i % 10) * 250, JSON.stringify([{ key: 'transport', label_ar: 'بدل انتقال', amount: 200 }]), iso(-400));
    if (i % 5 === 0) insSalHist.run(empId, 3200 + (i % 10) * 250, JSON.stringify([{ key: 'transport', label_ar: 'بدل انتقال', amount: 300 }, { key: 'food', label_ar: 'بدل غذاء', amount: 150 }]), iso(-40));
  });
  const insLeave = db.prepare(`INSERT INTO leave_requests (property_id, employee_id, leave_type, start_date, end_date, reason, status, approved_by)
    VALUES (1, ?, ?, ?, ?, 'QA27', 'APPROVED', 1)`);
  empIds.forEach((empId, i) => {
    if (i % 4 === 0) insLeave.run(empId, 'ANNUAL', iso(-(10 + (i % 60))), iso(-(8 + (i % 60))));
    if (i % 7 === 0) insLeave.run(empId, 'UNPAID', iso(-(20 + (i % 90))), iso(-(20 + (i % 90))));
  });
  const insExtra = db.prepare(`INSERT INTO extra_shifts (property_id, employee_id, work_date, shift_code, source, status, hours, pay_amount, reason, created_by)
    VALUES (1, ?, ?, ?, 'MANUAL', 'APPROVED', 8, 400, 'QA27', 1)`);
  empIds.forEach((empId, i) => {
    for (let m = 0; m < 7; m++) {
      if ((i + m) % 3 === 0) insExtra.run(empId, iso(-(m * 30 + 5 + (i % 10))), i % 4 === 0 ? 'NIGHT' : 'EVENING');
    }
  });
  const insStaffOrder = db.prepare(`INSERT INTO pos_orders (property_id, order_number, order_type, customer_name, meal_period, subtotal, total_amount, total_cost, payment_status, cash_box_id, created_by, created_at, buyer_type, staff_employee_id, staff_pay_status)
    VALUES (1, ?, 'WALK_IN', 'QA27 staff', 'LUNCH', 90, 90, 45, 'CHARGED_TO_ROOM', ?, 1, ?, 'STAFF', ?, 'ON_ACCOUNT')`);
  const insStaffPay = db.prepare(`INSERT INTO staff_buffet_payments (property_id, employee_id, amount, payment_method, notes, created_by)
    VALUES (1, ?, 50, 'CASH', 'QA27', 1)`);
  empIds.forEach((empId, i) => {
    for (let k = 0; k < (i % 4); k++) insStaffOrder.run(`QA27-SO${i}-${k}`, cashBox, `${iso(-(k * 9 + 2))} 13:00:00`, empId);
    if (i % 3 === 0) insStaffPay.run(empId);
  });
  db.prepare(`INSERT INTO seasonal_rates (property_id, name_ar, name_en, start_date, end_date, adjustment_type, adjustment_value, room_type_id, priority, is_active, notes, created_by)
    VALUES (1, 'موسم قياس27', 'QA27 season', ?, ?, 'PERCENT', 10, NULL, 1, 1, 'QA27', 1)`).run(iso(-30), iso(60));

  // --- QA27 extras: partners / distributions / withdrawals / periods ---
  const insPeriod = db.prepare(`INSERT OR IGNORE INTO fiscal_periods (property_id, period_name, start_date, end_date, status, closed_by, closed_at)
    VALUES (1, ?, ?, ?, 'CLOSED', 1, ?)`);
  const periodIds: number[] = [];
  for (let m = 24; m >= 1; m--) {
    const pm = monthAgo(m);
    insPeriod.run(`QA27-${pm}`, `${pm}-01`, `${pm}-28`, `${pm}-28 23:00:00`);
    periodIds.push(Number(db.prepare('SELECT id FROM fiscal_periods WHERE property_id=1 AND start_date=? AND end_date=?').get(`${pm}-01`, `${pm}-28`).id));
  }
  const insPartner = db.prepare(`INSERT INTO partners (property_id, name_ar, name_en, share_percent, is_active, created_by)
    VALUES (1, ?, ?, ?, 1, 1)`);
  const partnerIds = [40, 40, 20].map((sh, i) => Number(insPartner.run(`شريك قياس27 ${i}`, `QA27 partner ${i}`, sh).lastInsertRowid));
  const insDist = db.prepare(`INSERT INTO profit_distributions (property_id, distribution_number, fiscal_period_id, period_start, period_end,
      total_profit, total_distributed, status, created_by, created_at, approved_by, approved_at)
    VALUES (1, ?, ?, ?, ?, 100000, 100000, 'APPROVED', 1, ?, 1, ?)`);
  const insDistLine = db.prepare(`INSERT INTO profit_distribution_lines (distribution_id, partner_id, share_percent, amount) VALUES (?, ?, ?, ?)`);
  const distIds: number[] = [];
  periodIds.forEach((pid2, i) => {
    const pm = monthAgo(24 - i);
    const did = Number(insDist.run(`QA27-D${i}`, pid2, `${pm}-01`, `${pm}-28`, `${pm}-28 23:30:00`, `${pm}-28 23:40:00`).lastInsertRowid);
    distIds.push(did);
    partnerIds.forEach((par, j) => insDistLine.run(did, par, [40, 40, 20][j], [40000, 40000, 20000][j]));
  });
  const insWd = db.prepare(`INSERT INTO partner_withdrawals (property_id, withdrawal_number, partner_id, amount, currency, container_id,
      status, notes, created_by, created_at, approved_by, approved_at)
    VALUES (1, ?, ?, ?, 'EGP', ?, 'APPROVED', 'QA27', 1, ?, 1, ?)`);
  for (let i = 0; i < 600; i++) {
    const d = iso(-(i % 700));
    insWd.run(`QA27-W${i}`, partnerIds[i % 3], 1000 + (i % 5000), container, `${d} 15:00:00`, `${d} 16:00:00`);
  }
  (globalThis as any).__qa27 = { partnerIds, distIds, periodIds };
  db.exec('COMMIT');
  const seedMs = performance.now() - tSeed;

  // SQL statement counter (sequential measurement only)
  let sqlCount = 0;
  const origPrepare = db.prepare.bind(db);
  db.prepare = (sql: string) => {
    const stmt = origPrepare(sql);
    return new Proxy(stmt, {
      get(t, prop) {
        const v = (t as any)[prop];
        if (typeof v === 'function' && ['get', 'all', 'run'].includes(String(prop))) {
          return (...a: unknown[]) => { sqlCount++; return v.apply(t, a); };
        }
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
  };

  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'Kelany@2026' }),
  });
  assert.equal(login.status, 200, 'admin login');
  const token = String(((await login.json()) as any).token);

  async function call(method: string, url: string, body?: unknown) {
    const t0 = performance.now();
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { ms: performance.now() - t0, status: res.status, bytes: Buffer.byteLength(text), text };
  }

  const results: any[] = [];
  async function measure(name: string, fn: (rep: number) => Promise<{ ms: number; status: number; bytes: number; text: string }>, reps = REPS) {
    await fn(-1); // warm
    const times: number[] = [];
    let bytes = 0, queries = 0, status = 0, hash = '';
    for (let i = 0; i < reps; i++) {
      sqlCount = 0;
      const r = await fn(i);
      times.push(r.ms); bytes = r.bytes; status = r.status;
      queries = Math.max(queries, sqlCount);
      // Fingerprint with volatile timestamps/ages normalised out, so
      // before/after equality is about results, not wall-clock.
      const norm = r.text
        .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?/g, '<TS>')
        .replace(/"(generatedAt|asOf|now|timestamp|ageMinutes|ageHours|minutesAgo|secondsAgo|elapsed[^"]*)"\s*:\s*("[^"]*"|[\d.]+)/g, '"$1":"<V>"');
      hash = crypto.createHash('sha1').update(norm).digest('hex').slice(0, 10);
      assert.ok(r.status >= 200 && r.status < 300, `${name} rep${i} -> ${r.status} ${r.text.slice(0, 200)}`);
    }
    times.sort((a, b) => a - b);
    const row = {
      op: name, status, reps,
      p50: Math.round(pct(times, 50) * 10) / 10,
      p95: Math.round(pct(times, 95) * 10) / 10,
      max: Math.round(times[times.length - 1] * 10) / 10,
      kb: Math.round((bytes / 1024) * 10) / 10,
      sql: queries, hash,
    };
    results.push(row);
    console.log(`QA27 ${JSON.stringify(row)}`);
    assert.ok(row.p95 < P95_BOUND_MS, `${name} p95 ${row.p95}ms exceeds generous bound ${P95_BOUND_MS}ms`);
    return row;
  }
  const get = (url: string) => () => call('GET', url);
  const month = iso(0).slice(0, 7);
  const checkedInBooking = bookingIds[8980];
  const someGuest = guestIds[1234];

  try {
  const { partnerIds, distIds } = (globalThis as any).__qa27;
  const acctId = revAcct;
  // --- dashboard / reception / search ---
  await measure('dashboard', get('/api/dashboard'));
  await measure('frontdesk-board', get('/api/frontdesk/board'));
  await measure('bookings-list', get('/api/reservations/bookings'));
  await measure('bookings-search', get(`/api/reservations/bookings?q=${encodeURIComponent('قياس27 599')}`));
  await measure('guests-list', get('/api/guests'));
  await measure('guests-search', get(`/api/guests?q=${encodeURIComponent('قياس27 599')}`));
  await measure('guest-detail', get(`/api/guests/${someGuest}`));
  await measure('booking-detail', get(`/api/reservations/bookings/${checkedInBooking}`));
  await measure('booking-financials', get(`/api/reservations/bookings/${checkedInBooking}/financials`));
  await measure('search-name-fragment', get(`/api/search?q=${encodeURIComponent('قياس27 599')}`));
  await measure('search-no-match-worst', get('/api/search?q=zzqqxxnomatch'));
  await measure('search-phone-fragment', get('/api/search?q=10005999'));
  // --- owner reports month/quarter/year + comparison (previous period inside) ---
  await measure('owner-report-month', get(`/api/owner-reports?kind=month&month=${month}`));
  await measure('owner-report-prev-month', get(`/api/owner-reports?kind=month&month=${monthAgo(6)}`));
  await measure('owner-report-quarter', get(`/api/owner-reports?kind=quarter&start=${iso(-89)}&end=${iso(0)}`));
  await measure('owner-report-year', get(`/api/owner-reports?kind=custom&start=${iso(-364)}&end=${iso(0)}`));
  await measure('reports-summary-365d', get('/api/reports/summary?preset=365d'));
  await measure('reports-summary-30d', get('/api/reports/summary?preset=30d'));
  // --- accounting statements / ledger / comparisons ---
  await measure('monthly-pnl-12', get('/api/accounting/monthly-pnl?months=12'));
  await measure('monthly-pnl-24', get('/api/accounting/monthly-pnl?months=24'));
  await measure('trial-balance-year', get(`/api/accounting/trial-balance?startDate=${iso(-364)}&endDate=${iso(0)}`));
  await measure('statements-year', get(`/api/accounting/statements?startDate=${iso(-364)}&endDate=${iso(0)}`));
  await measure('statements-month', get(`/api/accounting/statements?startDate=${month}-01&endDate=${iso(0)}`));
  await measure('ledger-account-year-p1', get(`/api/accounting/ledger?accountId=${acctId}&startDate=${iso(-364)}&endDate=${iso(0)}&limit=300&page=1`));
  await measure('ledger-account-year-deep', get(`/api/accounting/ledger?accountId=${acctId}&startDate=${iso(-364)}&endDate=${iso(0)}&limit=300&page=20`));
  await measure('ledger-all-year', get(`/api/accounting/ledger?startDate=${iso(-364)}&endDate=${iso(0)}&limit=300&page=1`));
  await measure('journals-list', get('/api/accounting/journals'));
  await measure('transactions-list', get('/api/accounting/transactions'));
  await measure('ar-aging', get('/api/accounting/ar-aging'));
  await measure('department-pnl-year', get(`/api/accounting/department-pnl?startDate=${iso(-364)}&endDate=${iso(0)}`));
  await measure('cash-drift', get('/api/accounting/cash-drift'));
  await measure('owner-tasks', get('/api/accounting/owner-tasks'));
  await measure('gl-integrity', get('/api/accounting/integrity'));
  await measure('expenses-summary', get('/api/expenses/summary'));
  await measure('channels-summary', get('/api/channels/summary'));
  await measure('tours-profit-report', get('/api/tours/profit-report'));
  // --- profit distribution ---
  await measure('profit-overview', get('/api/profit-distributions/overview'));
  await measure('profit-periods', get('/api/profit-distributions/periods'));
  await measure('profit-partners', get('/api/profit-distributions/partners'));
  await measure('profit-partner-statement', get(`/api/profit-distributions/partners/${partnerIds[0]}/statement`));
  await measure('profit-partner-balance', get(`/api/profit-distributions/partners/${partnerIds[0]}/balance`));
  await measure('profit-withdrawals', get('/api/profit-distributions/withdrawals'));
  await measure('profit-distributions-list', get('/api/profit-distributions'));
  await measure('profit-distribution-report', get(`/api/profit-distributions/${distIds[10]}/report`));
  // --- remaining heavy from round 26 (250-360ms class) ---
  await measure('fb-treasury', get('/api/fb/treasury'));
  await measure('collections-monitor', get('/api/collections/monitor'));
  await measure('cash-snapshot', get(`/api/finance/cash/snapshot?at=${encodeURIComponent(new Date().toISOString())}`));
  await measure('hr-payroll-month-review', get(`/api/hr/payroll/month-review?month=${month}`));
  await measure('hr-attendance-matrix', get(`/api/hr/attendance/matrix?month=${month}`));
  await measure('approvals-pending', get('/api/approvals?status=PENDING_APPROVAL'));
  await measure('guest-register-all', get(`/api/guest-register?date=${iso(0)}&all=1`));
  await measure('inventory-overview', get('/api/inventory/overview'));
  await measure('assistant-money', () => call('POST', '/api/assistant/ask', { question: 'معانا كام في الخزنة دلوقتي؟' }));
  await measure('assistant-month-compare', () => call('POST', '/api/assistant/ask', { question: 'قارن الشهر ده بالشهر اللي فات' }));

  console.log(`QA27_META ${JSON.stringify({ bootMs: Math.round(bootMs), seedMs: Math.round(seedMs), reps: REPS })}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    db.prepare = origPrepare;
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  }
});


// Result-equality for the 2026-12-27 perf fixes on varied small data:
// guests directory counts/filters/page (single-pass rewrite), profit
// periods (batched), reports occupancy sweep + today derivation.
test('qa27 equality: guests filters, profit periods, occupancy sweep', async () => {
  const { listPeriodsWithDistribution, getClosedPeriodNetIncome, getPeriodDistributed } =
    await import('../server/services/profitDistributionService.ts');
  const { getReportsData, parseReportRange } = await import('../server/services/reportsService.ts');
  const dbPath = path.join(os.tmpdir(), `kelany-qa27-eq-${process.pid}.db`);
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  const app = createApp({ dbPath, seed: true });
  const db: any = getDb();
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Kelany@2026' })
    });
    const token = String(((await login.json()) as any).token);
    const getJson = async (url: string) => {
      const res = await fetch(`${base}${url}`, { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(res.status, 200, url);
      return res.json() as Promise<any>;
    };
    const room = db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id=1 ORDER BY id LIMIT 1').get();
    // guests: vip/black/resident/doc-status matrix + a merged guest
    const mk = (i: number, vip: string, black: number) => Number(db.prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, phone, vip_level, is_blacklisted)
       VALUES (1, ?, ?, ?, ?, ?, ?)`
    ).run(`QA27-EQ-G${i}`, `Eq Guest ${i}`, `نزيل تساوي ${i}`, `+2011000000${i}`, vip, black).lastInsertRowid);
    const gVip = mk(1, 'GOLD', 0);
    const gBlack = mk(2, 'STANDARD', 1);
    const gResident = mk(3, 'STANDARD', 0);
    const gDoc = mk(4, 'STANDARD', 0);
    const gPending = mk(5, 'VIP', 1);
    const gMerged = mk(6, 'GOLD', 1);
    db.prepare('UPDATE guests SET merged_into_guest_id = ? WHERE id = ?').run(gVip, gMerged);
    const bid = Number(db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, created_by)
       VALUES (1, 'QA27-EQ-B1', ?, 'CHECKED_IN', 'EGP', 1)`).run(gResident).lastInsertRowid);
    const sid = Number(db.prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, adults, nightly_rate, total_room_amount, status)
       VALUES (1, ?, 'QA27-EQ-S1', ?, ?, ?, ?, 2, 1000, 2000, 'CHECKED_IN')`
    ).run(bid, room.id, room.room_type_id, iso(-1), iso(2)).lastInsertRowid);
    db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)').run(sid, gResident);
    const userId = db.prepare('SELECT id FROM users WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
    const insOcr = db.prepare(
      `INSERT INTO ocr_documents (property_id, guest_id, document_type, status, scanned_by, image_path) VALUES (1, ?, 'NATIONAL_ID', ?, ?, 'QA27-eq.jpg')`);
    insOcr.run(gDoc, 'APPROVED', userId);
    insOcr.run(gPending, 'APPROVED', userId);
    insOcr.run(gPending, 'PENDING_REVIEW', userId); // pending wins over approved

    const all = await getJson(`/api/guests?q=${encodeURIComponent('تساوي')}&perPage=100`);
    assert.equal(all.total, 5, 'merged guest excluded');
    assert.deepEqual(all.counts, { all: 5, vip: 2, blacklist: 2, resident: 1, hasDoc: 1, noDoc: 3, needsReview: 1 });
    const ids = (r: any) => r.guests.map((g: any) => g.id).sort((a: number, b: number) => a - b);
    assert.deepEqual(ids(await getJson(`/api/guests?q=${encodeURIComponent('تساوي')}&vip=1`)), [gVip, gPending].sort((a, b) => a - b));
    assert.deepEqual(ids(await getJson(`/api/guests?q=${encodeURIComponent('تساوي')}&blacklist=1`)), [gBlack, gPending].sort((a, b) => a - b));
    assert.deepEqual(ids(await getJson(`/api/guests?q=${encodeURIComponent('تساوي')}&resident=1`)), [gResident]);
    assert.deepEqual(ids(await getJson(`/api/guests?q=${encodeURIComponent('تساوي')}&docStatus=HAS_DOC`)), [gDoc]);
    assert.deepEqual(ids(await getJson(`/api/guests?q=${encodeURIComponent('تساوي')}&docStatus=NEEDS_REVIEW`)), [gPending]);
    const page2 = await getJson(`/api/guests?q=${encodeURIComponent('تساوي')}&perPage=2&page=2`);
    assert.equal(page2.total, 5); assert.equal(page2.guests.length, 2); assert.equal(page2.totalPages, 3);

    // profit periods: batched == per-period originals
    const periods = await listPeriodsWithDistribution(db, 1);
    for (const p of periods) {
      const ni = p.status === 'CLOSED' ? await getClosedPeriodNetIncome(db, 1, p.id) : 0;
      assert.equal(p.netIncome, ni, `period ${p.id} netIncome`);
      assert.equal(p.distributed, await getPeriodDistributed(db, 1, p.id), `period ${p.id} distributed`);
    }

    // reports occupancy sweep == brute force over the same stays
    const range = parseReportRange({ preset: '30d' });
    const data = await getReportsData(db, 1, range);
    const stays = db.prepare(
      `SELECT check_in_date, check_out_date FROM stays WHERE property_id=1
        AND status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT')
        AND check_in_date <= ? AND check_out_date >= ?`).all(range.endDate, range.startDate);
    for (const day of data.occupancyDaily) {
      const brute = stays.filter((s: any) => s.check_in_date <= day.date && s.check_out_date > day.date).length;
      assert.equal(day.occupied, brute, `occupancy ${day.date}`);
    }
    assert.ok(data.today.occupiedRooms >= 1, 'today derivation sees the in-house stay');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  }
});

// Bundle guards: wizard/OCR stay lazy, heavy pages stay out of precache.
test('qa27 bundle: lazy modals + precache denylist wired', () => {
  const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');
  for (const p of ['src/pages/ReservationsPage.tsx', 'src/pages/RoomingPage.tsx']) {
    assert.match(read(p), /from '\.\.\/components\/lazyModals'/, p);
    assert.doesNotMatch(read(p), /import \{ BookingWizardModal \} from '\.\.\/components\/reservations\/BookingWizardModal'/, p);
  }
  assert.match(read('src/components/lazyModals.tsx'), /lazy\(\(\) =>\s*\n?\s*import\('\.\/reservations\/BookingWizardModal'\)/);
  assert.match(read('src/components/lazyModals.tsx'), /import\('\.\/OcrScanModal'\)/);
  const vite = read('vite.config.ts');
  for (const chunk of ['AssistantPanel', 'DepartmentsPages', 'SettingsPage', 'AccountingPage']) {
    assert.ok(vite.includes(`'**/${chunk}-*.js'`), `globIgnores ${chunk}`);
  }
  assert.match(read('src/sw.ts'), /CacheFirst/);
});
