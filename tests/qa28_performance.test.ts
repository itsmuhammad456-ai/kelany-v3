// QA 2026-12-28 — إدارة الأداء والسرعة والجهاز الضعيف: مسارات الاستقبال اليومية + تسليم/إقفال/بوفيه/خزائن.
// Local-only benchmark, throwaway SQLite, QA28-marked bulk data
// (6k guests, 9k bookings/stays, 18k payments, 9k JE/18k lines, 8k
// approvals, 60 employees x 6mo punches, 8k POS, 30k audit, partners/
// distributions/withdrawals, fiscal periods). Prints QA28 JSON lines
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

test('qa28: large-data latency of unmeasured + changed paths', async () => {
  const dbPath = path.join(os.tmpdir(), `kelany-qa28-${process.pid}.db`);
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  const tBoot = performance.now();
  const app = createApp({ dbPath, seed: true });
  const bootMs = performance.now() - tBoot;
  const db: any = getDb();

  // ---------- bulk seed (marked QA28 test data) ----------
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
    const r = insGuest.run(`QA28-G${i}`, `Perf25 Guest ${i}`, `نزيل قياس28 ${i}`, `+2011${String(10000000 + i)}`,
      `29${String(100000000000 + i)}`, `${iso(-(i % 365))} 10:00:00`);
    guestIds.push(Number(r.lastInsertRowid));
  }
  const insBooking = db.prepare(`INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, notes, created_by, created_at)
    VALUES (1, ?, ?, ?, 'EGP', 'QA28', 1, ?)`);
  const insStay = db.prepare(`INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date,
      actual_check_in_at, actual_check_out_at, adults, nightly_rate, subtotal_room, total_room_amount, status, created_at)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 2, 1800, 3600, 3600, ?, ?)`);
  const insPay = db.prepare(`INSERT INTO payments (property_id, payment_number, direction, booking_id, stay_id, guest_id, cash_box_id,
      payment_method, amount, currency, status, notes, recorded_by, container_id, created_at)
    VALUES (1, ?, 'INBOUND', ?, ?, ?, ?, ?, 1800, 'EGP', ?, 'QA28', 1, ?, ?)`);
  const insFolio = db.prepare(`INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, description, total_amount, charge_date, created_at)
    VALUES (1, ?, ?, ?, 'ROOM', 'QA28 room', 3600, ?, ?)`);
  const insStayGuest = db.prepare('INSERT OR IGNORE INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)');
  const bookingIds: number[] = [];
  const stayIds: number[] = [];
  const paymentIds: number[] = [];
  for (let i = 0; i < 9000; i++) {
    let status = 'CHECKED_OUT', inD = -(i % 360) - 3, outD = inD + 2;
    if (i >= 8972) { status = 'CHECKED_IN'; inD = -1; outD = 2; }        // 28 in house
    else if (i >= 8872) { status = 'CONFIRMED'; inD = 1 + (i % 30); outD = inD + 2; }
    const gid = guestIds[i % guestIds.length];
    const bid = Number(insBooking.run(`QA28-B${i}`, gid, status, `${iso(inD)} 09:00:00`).lastInsertRowid);
    const room = rooms[i % rooms.length];
    const sid = Number(insStay.run(bid, `QA28-S${i}`, room.id, room.room_type_id, iso(inD), iso(outD),
      status === 'CONFIRMED' ? null : `${iso(inD)} 12:00:00`,
      status === 'CHECKED_OUT' ? `${iso(outD)} 11:00:00` : null,
      status, `${iso(inD)} 09:00:00`).lastInsertRowid);
    bookingIds.push(bid); stayIds.push(sid);
    insStayGuest.run(sid, gid);
    insFolio.run(bid, sid, gid, iso(inD), `${iso(inD)} 12:00:00`);
    const method = i % 4 === 0 ? 'CARD' : i % 4 === 1 ? 'WALLET' : 'CASH';
    const pStatus = i % 20 === 0 ? 'PENDING_APPROVAL' : 'APPROVED';
    paymentIds.push(Number(insPay.run(`QA28-P${i}a`, bid, sid, gid, cashBox, method, pStatus, container, `${iso(inD)} 12:30:00`).lastInsertRowid));
    paymentIds.push(Number(insPay.run(`QA28-P${i}b`, bid, sid, gid, cashBox, method, 'APPROVED', container, `${iso(outD)} 10:30:00`).lastInsertRowid));
  }
  const insJe = db.prepare(`INSERT INTO journal_entries (property_id, entry_number, entry_date, source_module, description, status, total_debit, total_credit, created_by, created_at)
    VALUES (1, ?, ?, 'QA28', 'قيد قياس QA28', 'POSTED', 1800, 1800, 1, ?)`);
  const insJl = db.prepare(`INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, ?, 'QA28')`);
  for (let i = 0; i < 9000; i++) {
    const d = iso(-(i % 365));
    const je = Number(insJe.run(`QA28-JE${i}`, d, `${d} 13:00:00`).lastInsertRowid);
    insJl.run(je, revAcct, 0, 1800);
    insJl.run(je, i % 3 === 0 ? expAcct : revAcct, 1800, 0);
  }
  const insExp = db.prepare(`INSERT INTO expenses (property_id, voucher_number, section, category_id, amount, currency, container_id, payee, expense_date, notes, status, recorded_by, created_at)
    VALUES (1, ?, ?, ?, ?, 'EGP', ?, 'QA28 payee', ?, 'QA28', 'APPROVED', 1, ?)`);
  for (let i = 0; i < 4000; i++) {
    const c = cats[i % cats.length];
    const d = iso(-(i % 365));
    insExp.run(`QA28-E${i}`, c.section, c.id, 100 + (i % 900), container, d, `${d} 14:00:00`);
  }
  // approvals center: 8k requests across statuses/methods/requesters
  const insAppr = db.prepare(`INSERT INTO approval_requests (property_id, request_number, operation_type, entity_type, entity_id,
      booking_id, guest_id, cash_box_id, payment_method, amount, currency, reason, payload_json, status, requested_by, requested_at,
      final_decision_by, final_decision_at)
    VALUES (1, ?, 'PAYMENT_COLLECTION', 'PAYMENT', ?, ?, ?, ?, ?, ?, 'EGP', 'QA28 اعتماد', '{}', ?, ?, ?, ?, ?)`);
  const insDecision = db.prepare(`INSERT INTO approval_decisions (approval_request_id, level, decision, reason, decided_by, decided_at)
    VALUES (?, 1, 'APPROVED', 'QA28', 1, ?)`);
  const apprStatuses = ['PENDING_APPROVAL', 'APPROVED', 'APPROVED', 'REJECTED', 'REVERSED'];
  const apprMethods = ['CASH', 'CARD', 'WALLET', 'BANK_TRANSFER'];
  let pendingApprovalId = 0;
  for (let i = 0; i < 8000; i++) {
    const st = apprStatuses[i % apprStatuses.length];
    const d = iso(-(i % 365));
    const id = Number(insAppr.run(`QA28-A${i}`, String(paymentIds[i % paymentIds.length]),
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
    empIds.push(Number(insEmp.run(`QA28-EMP${i}`, `موظف قياس28 ${i}`, depts[i % depts.length], 'موظف',
      `+2012${String(10000000 + i)}`, iso(-400), 3000 + (i % 10) * 250, shifts[i % 3]).lastInsertRowid));
  }
  const insEvent = db.prepare(`INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, device_id, source)
    VALUES (1, ?, ?, ?, ?, 'FINGERPRINT', 'QA28-DEV', 'DEVICE')`);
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
    VALUES (1, ?, ?, 1000, 2, 500, ?, 'QA28 سلفة', ?, 1, ?, ?)`);
  for (let i = 0; i < 600; i++) {
    insAdv.run(`QA28-ADV${i}`, empIds[i % 60], i % 3 === 0 ? 500 : 0,
      i % 3 === 0 ? 'DISBURSED' : 'SETTLED', `${iso(-(i % 180))} 10:00:00`, monthAgo(i % 6));
  }
  // buffet / POS
  const insMenu = db.prepare(`INSERT INTO menu_items (property_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, is_active)
    VALUES (1, ?, ?, ?, 'ALL', 120, 60, ?, 1)`);
  const menuIds: number[] = [];
  for (let i = 0; i < 80; i++) menuIds.push(Number(insMenu.run(`QA28-MI${i}`, `صنف بوفيه ${i}`, `Buffet item ${i}`, wh).lastInsertRowid));
  const insOrder = db.prepare(`INSERT INTO pos_orders (property_id, order_number, order_type, booking_id, stay_id, guest_id, customer_name,
      meal_period, subtotal, total_amount, total_cost, payment_status, cash_box_id, created_by, created_at)
    VALUES (1, ?, ?, ?, ?, ?, 'QA28', 'BREAKFAST', 240, 240, 120, ?, ?, 1, ?)`);
  const insOrderLine = db.prepare(`INSERT INTO pos_order_lines (pos_order_id, menu_item_id, quantity, unit_price, unit_cost, line_total)
    VALUES (?, ?, 2, 120, 60, 240)`);
  for (let i = 0; i < 8000; i++) {
    const d = iso(-(i % 365));
    const oid = Number(insOrder.run(`QA28-O${i}`, i % 3 === 0 ? 'WALK_IN' : 'ROOM_CHARGE',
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
    insInv.run(`QA28-INV${i}`, bookingIds[i], stayIds[i], guestIds[i % 6000], d, `${d} 11:30:00`);
  }
  const insItem = db.prepare(`INSERT INTO inventory_items (property_id, sku, name_ar, name_en, uom, reorder_level, avg_cost, is_active)
    VALUES (1, ?, ?, ?, 'UNIT', 10, 50, 1)`);
  const insBal = db.prepare(`INSERT INTO stock_balances (property_id, warehouse_id, item_id, quantity, avg_cost) VALUES (1, ?, ?, ?, 50)`);
  const itemIds: number[] = [];
  for (let i = 0; i < 800; i++) {
    const id = Number(insItem.run(`QA28-IT${i}`, `صنف قياس28 ${i}`, `Perf25 item ${i}`).lastInsertRowid);
    itemIds.push(id);
    insBal.run(wh, id, i % 7 === 0 ? 2 : 100);
  }
  const insMove = db.prepare(`INSERT INTO stock_movements (property_id, movement_number, warehouse_id, item_id, movement_type, quantity, unit_cost, total_cost, notes, performed_by, created_at)
    VALUES (1, ?, ?, ?, 'ISSUE', 1, 50, 50, 'QA28', 1, ?)`);
  for (let i = 0; i < 8000; i++) insMove.run(`QA28-MV${i}`, wh, itemIds[i % 800], `${iso(-(i % 365))} 07:00:00`);
  const insNotif = db.prepare(`INSERT INTO notifications (property_id, user_id, category, severity, title_ar, title_en, body_ar, body_en, is_read, created_at)
    VALUES (1, 1, 'APPROVAL', 'info', 'QA28 إشعار', 'QA28', 'نص قياس', 'perf', ?, ?)`);
  for (let i = 0; i < 12000; i++) insNotif.run(i % 2, `${iso(-(i % 90))} 12:00:00`);
  const insLog = db.prepare(`INSERT INTO audit_logs (property_id, user_id, username, action, entity_type, entity_id, created_at, message_ar)
    VALUES (1, 1, 'admin', 'QA28', 'BOOKING', ?, ?, 'قياس')`);
  for (let i = 0; i < 30000; i++) insLog.run(String(i), `${iso(-(i % 365))} 12:00:00`);

  // --- QA28 extras: varied payroll/pricing inputs ---
  const insSalHist = db.prepare(`INSERT INTO employee_salary_history (property_id, employee_id, base_salary, allowances_json, effective_from, changed_by, reason)
    VALUES (1, ?, ?, ?, ?, 1, 'QA28')`);
  empIds.forEach((empId, i) => {
    if (i % 2 === 0) insSalHist.run(empId, 2800 + (i % 10) * 250, JSON.stringify([{ key: 'transport', label_ar: 'بدل انتقال', amount: 200 }]), iso(-400));
    if (i % 5 === 0) insSalHist.run(empId, 3200 + (i % 10) * 250, JSON.stringify([{ key: 'transport', label_ar: 'بدل انتقال', amount: 300 }, { key: 'food', label_ar: 'بدل غذاء', amount: 150 }]), iso(-40));
  });
  const insLeave = db.prepare(`INSERT INTO leave_requests (property_id, employee_id, leave_type, start_date, end_date, reason, status, approved_by)
    VALUES (1, ?, ?, ?, ?, 'QA28', 'APPROVED', 1)`);
  empIds.forEach((empId, i) => {
    if (i % 4 === 0) insLeave.run(empId, 'ANNUAL', iso(-(10 + (i % 60))), iso(-(8 + (i % 60))));
    if (i % 7 === 0) insLeave.run(empId, 'UNPAID', iso(-(20 + (i % 90))), iso(-(20 + (i % 90))));
  });
  const insExtra = db.prepare(`INSERT INTO extra_shifts (property_id, employee_id, work_date, shift_code, source, status, hours, pay_amount, reason, created_by)
    VALUES (1, ?, ?, ?, 'MANUAL', 'APPROVED', 8, 400, 'QA28', 1)`);
  empIds.forEach((empId, i) => {
    for (let m = 0; m < 7; m++) {
      if ((i + m) % 3 === 0) insExtra.run(empId, iso(-(m * 30 + 5 + (i % 10))), i % 4 === 0 ? 'NIGHT' : 'EVENING');
    }
  });
  const insStaffOrder = db.prepare(`INSERT INTO pos_orders (property_id, order_number, order_type, customer_name, meal_period, subtotal, total_amount, total_cost, payment_status, cash_box_id, created_by, created_at, buyer_type, staff_employee_id, staff_pay_status)
    VALUES (1, ?, 'WALK_IN', 'QA28 staff', 'LUNCH', 90, 90, 45, 'CHARGED_TO_ROOM', ?, 1, ?, 'STAFF', ?, 'ON_ACCOUNT')`);
  const insStaffPay = db.prepare(`INSERT INTO staff_buffet_payments (property_id, employee_id, amount, payment_method, notes, created_by)
    VALUES (1, ?, 50, 'CASH', 'QA28', 1)`);
  empIds.forEach((empId, i) => {
    for (let k = 0; k < (i % 4); k++) insStaffOrder.run(`QA28-SO${i}-${k}`, cashBox, `${iso(-(k * 9 + 2))} 13:00:00`, empId);
    if (i % 3 === 0) insStaffPay.run(empId);
  });
  db.prepare(`INSERT INTO seasonal_rates (property_id, name_ar, name_en, start_date, end_date, adjustment_type, adjustment_value, room_type_id, priority, is_active, notes, created_by)
    VALUES (1, 'موسم قياس28', 'QA28 season', ?, ?, 'PERCENT', 10, NULL, 1, 1, 'QA28', 1)`).run(iso(-30), iso(60));

  // --- QA28 extras: partners / distributions / withdrawals / periods ---
  const insPeriod = db.prepare(`INSERT OR IGNORE INTO fiscal_periods (property_id, period_name, start_date, end_date, status, closed_by, closed_at)
    VALUES (1, ?, ?, ?, 'CLOSED', 1, ?)`);
  const periodIds: number[] = [];
  for (let m = 24; m >= 1; m--) {
    const pm = monthAgo(m);
    insPeriod.run(`QA28-${pm}`, `${pm}-01`, `${pm}-28`, `${pm}-28 23:00:00`);
    periodIds.push(Number(db.prepare('SELECT id FROM fiscal_periods WHERE property_id=1 AND start_date=? AND end_date=?').get(`${pm}-01`, `${pm}-28`).id));
  }
  const insPartner = db.prepare(`INSERT INTO partners (property_id, name_ar, name_en, share_percent, is_active, created_by)
    VALUES (1, ?, ?, ?, 1, 1)`);
  const partnerIds = [40, 40, 20].map((sh, i) => Number(insPartner.run(`شريك قياس28 ${i}`, `QA28 partner ${i}`, sh).lastInsertRowid));
  const insDist = db.prepare(`INSERT INTO profit_distributions (property_id, distribution_number, fiscal_period_id, period_start, period_end,
      total_profit, total_distributed, status, created_by, created_at, approved_by, approved_at)
    VALUES (1, ?, ?, ?, ?, 100000, 100000, 'APPROVED', 1, ?, 1, ?)`);
  const insDistLine = db.prepare(`INSERT INTO profit_distribution_lines (distribution_id, partner_id, share_percent, amount) VALUES (?, ?, ?, ?)`);
  const distIds: number[] = [];
  periodIds.forEach((pid2, i) => {
    const pm = monthAgo(24 - i);
    const did = Number(insDist.run(`QA28-D${i}`, pid2, `${pm}-01`, `${pm}-28`, `${pm}-28 23:30:00`, `${pm}-28 23:40:00`).lastInsertRowid);
    distIds.push(did);
    partnerIds.forEach((par, j) => insDistLine.run(did, par, [40, 40, 20][j], [40000, 40000, 20000][j]));
  });
  const insWd = db.prepare(`INSERT INTO partner_withdrawals (property_id, withdrawal_number, partner_id, amount, currency, container_id,
      status, notes, created_by, created_at, approved_by, approved_at)
    VALUES (1, ?, ?, ?, 'EGP', ?, 'APPROVED', 'QA28', 1, ?, 1, ?)`);
  for (let i = 0; i < 600; i++) {
    const d = iso(-(i % 700));
    insWd.run(`QA28-W${i}`, partnerIds[i % 3], 1000 + (i % 5000), container, `${d} 15:00:00`, `${d} 16:00:00`);
  }
  (globalThis as any).__qa28 = { partnerIds, distIds, periodIds };

  // --- QA28 extras: a year of shifts/handovers/night-audits/container txns/fb log ---
  const insShift = db.prepare(`INSERT INTO fd_shifts (property_id, shift_number, shift_name, shift_date, cash_box_id, status,
      opened_by, opened_at, opening_cash_counted, closed_by, closed_at, counted_cash, expected_cash, variance, method_breakdown_json)
    VALUES (1, ?, ?, ?, ?, ?, 1, ?, 5000, ?, ?, ?, ?, ?, '{}')`);
  const insShiftOp = db.prepare(`INSERT INTO fd_shift_operations (property_id, shift_id, operation_type, entity_type, entity_id,
      payment_number, payment_method, container_id, direction, amount, recorded_by, recorded_at, status)
    VALUES (1, ?, 'PAYMENT', 'PAYMENT', ?, ?, 'CASH', ?, 'INBOUND', 1800, 1, ?, ?)`);
  const insSnap = db.prepare(`INSERT INTO shift_handover_snapshots (property_id, shift_id, handover_number, outgoing_user_id,
      incoming_user_id, handover_date, total_expected, total_counted, total_discrepancy, has_discrepancy, snapshot_json, created_at)
    VALUES (1, ?, ?, 1, ?, ?, 20000, ?, ?, ?, ?, ?)`);
  const shiftNames = ['MORNING', 'EVENING', 'NIGHT'];
  let openShiftId = 0; let aSnapshotId = 0;
  for (let d = 364; d >= 0; d--) {
    for (let s = 0; s < 3; s++) {
      const date = iso(-d);
      const isOpen = d === 0 && s === 0;
      const sid2 = Number(insShift.run(`QA28-SH${d}-${s}`, shiftNames[s], date, cashBox,
        isOpen ? 'OPEN' : (s === 2 ? 'RECEIVED' : 'CLOSED'),
        `${date} ${String(s * 8).padStart(2, '0')}:00:00`,
        isOpen ? null : 1, isOpen ? null : `${date} ${String(s * 8 + 7).padStart(2, '0')}:55:00`,
        isOpen ? null : 20000 + (d % 5) * 10, isOpen ? null : 20000, isOpen ? null : (d % 5) * 10).lastInsertRowid);
      if (isOpen) openShiftId = sid2;
      for (let k = 0; k < 6; k++) {
        insShiftOp.run(sid2, paymentIds[(d * 3 + s + k) % paymentIds.length], `QA28-SOP${d}-${s}-${k}`, container,
          `${date} ${String(s * 8 + 1).padStart(2, '0')}:0${k}:00`, isOpen && k < 2 ? 'PENDING' : 'APPROVED');
      }
      if (!isOpen) {
        const snapId = Number(insSnap.run(sid2, `QA28-HO${d}-${s}`, userIds[(d + s) % userIds.length], date,
          20000 + (d % 5) * 10, (d % 5) * 10, d % 5 === 0 ? 0 : 1,
          JSON.stringify({ qa28: true, containers: [{ containerId: container, expected: 20000, counted: 20000 }], openItems: ['QA28'] }),
          `${date} ${String(s * 8 + 7).padStart(2, '0')}:58:00`).lastInsertRowid);
        if (!aSnapshotId) aSnapshotId = snapId;
      }
    }
  }
  const insAudit = db.prepare(`INSERT OR IGNORE INTO night_audits (property_id, audit_date, status, revenue_total, collected_total,
      pending_total, dues_total, occupancy_pct, snapshot_json, checklist_json, closed_by, closed_at)
    VALUES (1, ?, 'CLOSED', 50000, 45000, 2000, 3000, 85, ?, '{}', 1, ?)`);
  for (let d = 364; d >= 1; d--) {
    insAudit.run(iso(-d), JSON.stringify({ qa28: true, rooms: 28, occupied: 24 }), `${iso(-d)} 23:59:00`);
  }
  const insCtx = db.prepare(`INSERT INTO cash_container_transactions (property_id, container_id, cash_box_id, tx_type, amount,
      signed_amount, balance_after, description, created_by, created_at)
    VALUES (1, ?, ?, ?, ?, ?, ?, 'QA28 حركة خزينة', 1, ?)`);
  for (let i = 0; i < 12000; i++) {
    const d = iso(-(i % 365));
    const dep = i % 3 !== 0;
    insCtx.run(container, cashBox, dep ? 'DEPOSIT' : 'WITHDRAWAL', 100 + (i % 2000), dep ? 100 + (i % 2000) : -(100 + (i % 2000)),
      50000 + (i % 10000), `${d} ${String(i % 24).padStart(2, '0')}:15:00`);
  }
  const insFbLog = db.prepare(`INSERT INTO fb_operations_log (property_id, log_date, operation_type, reference_number, amount,
      description_ar, employee_id, created_at) VALUES (1, ?, ?, ?, ?, 'QA28 عملية بوفيه', 1, ?)`);
  const fbTypes = ['ORDER', 'STAFF_PAYMENT', 'BUFFET_SETTLEMENT', 'STOCK', 'WASTE', 'EXPENSE'];
  for (let i = 0; i < 8000; i++) {
    const d = iso(-(i % 365));
    insFbLog.run(`${d} 09:00:00`, fbTypes[i % fbTypes.length], `QA28-FBL${i}`, 50 + (i % 500), `${d} 09:00:00`);
  }
  (globalThis as any).__qa28extra = { openShiftId, aSnapshotId };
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
    console.log(`QA28 ${JSON.stringify(row)}`);
    assert.ok(row.p95 < P95_BOUND_MS, `${name} p95 ${row.p95}ms exceeds generous bound ${P95_BOUND_MS}ms`);
    return row;
  }
  const get = (url: string) => () => call('GET', url);
  const month = iso(0).slice(0, 7);
  const checkedInBooking = bookingIds[8980];
  const someGuest = guestIds[1234];

  try {
  const { openShiftId, aSnapshotId } = (globalThis as any).__qa28extra;
  const only = process.env.PERF_ONLY ? new Set(process.env.PERF_ONLY.split(',')) : null;
  const M = async (name: string, fn: any, reps?: number) => { if (!only || only.has(name)) await measure(name, fn, reps); };
  // --- reception daily paths ---
  await M('dashboard', get('/api/dashboard'));
  await M('frontdesk-board', get('/api/frontdesk/board'));
  await M('bookings-list', get('/api/reservations/bookings'));
  await M('bookings-search', get(`/api/reservations/bookings?q=${encodeURIComponent('قياس28 599')}`));
  await M('guests-list', get('/api/guests'));
  await M('guests-search', get(`/api/guests?q=${encodeURIComponent('قياس28 599')}`));
  await M('guest-detail', get(`/api/guests/${someGuest}`));
  await M('booking-detail', get(`/api/reservations/bookings/${checkedInBooking}`));
  await M('search-name-fragment', get(`/api/search?q=${encodeURIComponent('قياس28 599')}`));
  await M('search-no-match-worst', get('/api/search?q=zzqqxxnomatch'));
  // --- finance / containers ---
  await M('cash-containers', get('/api/cash/containers'));
  await M('cash-containers-picker', get('/api/cash/containers/picker'));
  await M('cash-boxes', get('/api/cash/boxes'));
  await M('container-transactions', get(`/api/cash/containers/${container}/transactions`));
  await M('finance-pending-summary', get('/api/finance/cash/pending-summary'));
  await M('cash-snapshot', get(`/api/finance/cash/snapshot?at=${encodeURIComponent(new Date().toISOString())}`));
  await M('collections-monitor', get('/api/collections/monitor'));
  // --- employees / attendance month ---
  await M('hr-employees', get('/api/hr/employees'));
  await M('hr-employees-manager-summary', get('/api/hr/employees/manager-summary'));
  await M('hr-attendance-today', get('/api/hr/attendance/today'));
  await M('hr-attendance-month', get(`/api/hr/attendance/month?employeeId=${empIds[0]}&month=${month}`));
  await M('hr-attendance-matrix', get(`/api/hr/attendance/matrix?month=${month}`));
  await M('hr-attendance-risks', get(`/api/hr/attendance/risks?month=${month}`));
  await M('hr-payroll-month-review', get(`/api/hr/payroll/month-review?month=${month}`));
  // --- owner / month reports ---
  await M('owner-report-month', get(`/api/owner-reports?kind=month&month=${month}`));
  await M('owner-report-year', get(`/api/owner-reports?kind=custom&start=${iso(-364)}&end=${iso(0)}`));
  await M('reports-summary-365d', get('/api/reports/summary?preset=365d'));
  await M('monthly-pnl-12', get('/api/accounting/monthly-pnl?months=12'));
  // --- buffet ---
  await M('fb-buffet-today', get(`/api/fb/buffet?date=${iso(0)}`));
  await M('fb-orders', get('/api/fb/orders'));
  await M('fb-menu', get('/api/fb/menu'));
  await M('fb-staff', get('/api/fb/staff'));
  await M('fb-log', get('/api/fb/log'));
  await M('fb-treasury', get('/api/fb/treasury'));
  await M('fb-cards', get('/api/fb/cards'));
  await M('fb-shift-current', get('/api/fb/shift/current'));
  await M('fb-quick-picks', get('/api/fb/quick-picks'));
  // --- shift handover / day close ---
  await M('shifts-current', get('/api/shifts/current'));
  await M('shifts-list', get('/api/shifts'));
  await M('shifts-handovers', get('/api/shifts/handovers'));
  await M('shifts-full-handovers', get('/api/shifts/full-handovers'));
  await M('shifts-full-handover-detail', get(`/api/shifts/full-handovers/${aSnapshotId}`));
  await M('shift-handover-preview', get(`/api/shifts/${openShiftId}/handover-preview`));
  await M('shifts-reconciliation', get('/api/shifts/reconciliation'));
  await M('night-audit-review', get(`/api/night-audit/review?date=${iso(0)}`));
  await M('night-audit-history', get('/api/night-audit/history'));
  // --- assistant availability / dues ---
  await M('assistant-availability', () => call('POST', '/api/assistant/ask', { question: 'فيه غرف فاضية بكرة؟' }));
  await M('assistant-dues', () => call('POST', '/api/assistant/ask', { question: 'مين عليه مستحقات لسه ما دفعش؟' }));
  await M('assistant-money', () => call('POST', '/api/assistant/ask', { question: 'معانا كام في الخزنة دلوقتي؟' }));

  const byOp = new Map(results.map((r: any) => [r.op, r]));
  if (byOp.has('fb-cards')) assert.ok(byOp.get('fb-cards').sql <= 150, `fb-cards SQL ${byOp.get('fb-cards').sql} regressed (was 64381 before 2026-12-28 batching)`);
  if (byOp.has('fb-staff')) assert.ok(byOp.get('fb-staff').sql <= 15, `fb-staff SQL ${byOp.get('fb-staff').sql} regressed (was 304 before 2026-12-28 batching)`);
  console.log(`QA28_META ${JSON.stringify({ bootMs: Math.round(bootMs), seedMs: Math.round(seedMs), reps: REPS })}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    db.prepare = origPrepare;
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  }
});



// Result-equality for the 2026-12-28 fb batching on varied small data:
// open + archived room orders, per-order approved/pending/refund/
// gateway-pending payments, guest-credit spends, a walk-in order, a
// credit customer, and a staff account past the latest-20 windows.
test('qa28 equality: fb cards + fb staff batched values', async () => {
  const dbPath = path.join(os.tmpdir(), `kelany-qa28-eq-${process.pid}.db`);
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
    const cashBox = db.prepare('SELECT id FROM cash_boxes WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
    const wh = db.prepare('SELECT id FROM warehouses WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
    const gid = Number(db.prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, phone) VALUES (1,'QA28-EQ-G','Eq Guest','نزيل تساوي28','+201100000099')`
    ).run().lastInsertRowid);
    const bid = Number(db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, created_by)
       VALUES (1,'QA28-EQ-B',?,'CHECKED_IN','EGP',1)`).run(gid).lastInsertRowid);
    const sid = Number(db.prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, adults, nightly_rate, total_room_amount, status)
       VALUES (1,?,'QA28-EQ-S',?,?,?, ?,2,1000,2000,'CHECKED_IN')`
    ).run(bid, room.id, room.room_type_id, iso(-1), iso(2)).lastInsertRowid);
    db.prepare(`INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, description, total_amount, charge_date)
      VALUES (1,?,?,?,'ROOM','QA28 eq room',2000,?)`).run(bid, sid, gid, iso(-1));
    const mi = Number(db.prepare(
      `INSERT INTO menu_items (property_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, is_active)
       VALUES (1,'QA28-EQ-MI','صنف تساوي','Eq item','ALL',100,40,?,1)`).run(wh).lastInsertRowid);
    const mkOrder = (num: string, total: number, archived: number, extra = '') => {
      const oid = Number(db.prepare(
        `INSERT INTO pos_orders (property_id, order_number, order_type, booking_id, stay_id, guest_id, customer_name,
           meal_period, subtotal, total_amount, total_cost, payment_status, is_archived, cash_box_id, created_by ${extra ? ', ' + extra.split('=')[0] : ''})
         VALUES (1,?,'ROOM_CHARGE',?,?,?,'QA28 eq','LUNCH',?,?,40,'CHARGED_TO_ROOM',?,?,1 ${extra ? ', ' + extra.split('=')[1] : ''})`
      ).run(num, bid, sid, gid, total, total, archived, cashBox).lastInsertRowid);
      db.prepare('INSERT INTO pos_order_lines (pos_order_id, menu_item_id, quantity, unit_price, unit_cost, line_total) VALUES (?,?,1,100,40,?)')
        .run(oid, mi, total);
      return oid;
    };
    const oOpen = mkOrder('QA28-EQ-O1', 300, 0);
    const oArch = mkOrder('QA28-EQ-O2', 200, 1);
    mkOrder('QA28-EQ-O3', 999, 0); // voided below: must vanish everywhere
    db.prepare(`UPDATE pos_orders SET payment_status='VOIDED' WHERE order_number='QA28-EQ-O3'`).run();
    const insPay = db.prepare(
      `INSERT INTO payments (property_id, payment_number, direction, booking_id, stay_id, guest_id, cash_box_id,
         payment_method, amount, currency, status, recorded_by, pos_order_id, gateway_status)
       VALUES (1,?,?,?,?,?,?,'CASH',?,'EGP',?,1,?,?)`);
    insPay.run('QA28-EQ-P1', 'INBOUND', bid, sid, gid, cashBox, 120, 'APPROVED', oOpen, 'NOT_APPLICABLE');
    insPay.run('QA28-EQ-P2', 'REFUND', bid, sid, gid, cashBox, 20, 'APPROVED', oOpen, 'NOT_APPLICABLE');
    insPay.run('QA28-EQ-P3', 'INBOUND', bid, sid, gid, cashBox, 50, 'PENDING_APPROVAL', oOpen, 'NOT_APPLICABLE');
    insPay.run('QA28-EQ-P4', 'INBOUND', bid, sid, gid, cashBox, 70, 'APPROVED', oOpen, 'PENDING_GATEWAY'); // excluded from paid
    insPay.run('QA28-EQ-P5', 'INBOUND', bid, sid, gid, cashBox, 200, 'APPROVED', oArch, 'NOT_APPLICABLE');
    const insCred = db.prepare(
      `INSERT INTO guest_credit_transactions (property_id, guest_id, booking_id, type, status, amount, service_type, service_order_id, created_by)
       VALUES (1,?,?,'SPEND',?,?,'FB',?,1)`);
    insCred.run(gid, bid, 'APPROVED', 30, oOpen);
    insCred.run(gid, bid, 'PENDING_APPROVAL', 10, oOpen);
    // walk-in + credit customer
    const wi = Number(db.prepare(
      `INSERT INTO pos_orders (property_id, order_number, order_type, customer_name, meal_period, subtotal, total_amount, total_cost, payment_status, cash_box_id, created_by)
       VALUES (1,'QA28-EQ-W1','WALK_IN','QA28 walk','LUNCH',80,80,30,'PAID_DIRECT',?,1)`).run(cashBox).lastInsertRowid);
    db.prepare('INSERT INTO pos_order_lines (pos_order_id, menu_item_id, quantity, unit_price, unit_cost, line_total) VALUES (?,?,1,80,30,80)').run(wi, mi);
    const cc = Number(db.prepare(
      `INSERT INTO fb_credit_customers (property_id, name_ar, phone, status) VALUES (1,'عميل ائتمان تساوي','+201100000098','OPEN')`
    ).run().lastInsertRowid);
    const co = Number(db.prepare(
      `INSERT INTO pos_orders (property_id, order_number, order_type, customer_name, meal_period, subtotal, total_amount, total_cost, payment_status, cash_box_id, created_by, credit_customer_id)
       VALUES (1,'QA28-EQ-C1','WALK_IN','QA28 credit','LUNCH',150,150,60,'CHARGED_TO_ROOM',?,1,?)`).run(cashBox, cc).lastInsertRowid);
    db.prepare('INSERT INTO pos_order_lines (pos_order_id, menu_item_id, quantity, unit_price, unit_cost, line_total) VALUES (?,?,1,150,60,150)').run(co, mi);
    db.prepare(`INSERT INTO fb_credit_payments (property_id, customer_id, amount, payment_method, cash_box_id, created_by)
      VALUES (1,?,60,'CASH',?,1)`).run(cc, cashBox);
    // staff account past the latest-20 windows (25 orders, 23 payments)
    const emp = Number(db.prepare(
      `INSERT INTO employees (property_id, employee_code, full_name, department, job_title, phone, hire_date, base_salary, shift_name, is_active)
       VALUES (1,'QA28-EQ-EMP','موظف تساوي28','FB','موظف','+201100000097',?,4000,'MORNING',1)`).run(iso(-400)).lastInsertRowid);
    for (let i = 0; i < 25; i++) {
      const oid = Number(db.prepare(
        `INSERT INTO pos_orders (property_id, order_number, order_type, customer_name, meal_period, subtotal, total_amount, total_cost,
           payment_status, cash_box_id, created_by, buyer_type, staff_employee_id, staff_pay_status)
         VALUES (1,?,'WALK_IN','QA28 staff','LUNCH',10,10,4,'CHARGED_TO_ROOM',?,1,'STAFF',?,'ON_ACCOUNT')`
      ).run(`QA28-EQ-SO${i}`, cashBox, emp).lastInsertRowid);
      db.prepare('INSERT INTO pos_order_lines (pos_order_id, menu_item_id, quantity, unit_price, unit_cost, line_total) VALUES (?,?,2,5,2,10)').run(oid, mi);
    }
    for (let i = 0; i < 23; i++) {
      db.prepare(`INSERT INTO staff_buffet_payments (property_id, employee_id, amount, payment_method, notes, created_by)
        VALUES (1,?,5,'CASH','QA28 eq',1)`).run(emp);
    }

    const cardsRes = await getJson('/api/fb/cards');
    const card = cardsRes.cards.find((c: any) => c.bookingId === bid);
    assert.ok(card, 'room card present');
    assert.equal(card.inHouse, true);
    assert.equal(card.orders.length, 2, 'voided order excluded');
    const open = card.orders.find((o: any) => o.id === oOpen);
    assert.equal(open.paid_amount, 130, '120 - 20 refund + 30 credit; gateway-pending excluded');
    assert.equal(open.pending_amount, 60, '50 payment + 10 credit pending');
    assert.equal(open.lines.length, 1);
    assert.equal(card.openTotal, 170, '300 - 130');
    assert.equal(card.archivedTotal, 200);
    assert.equal(card.fbTotal, 500);
    assert.equal(card.lastOrder.orderNumber, 'QA28-EQ-O2');
    assert.equal(card.buffetLines.length, 2);
    const walk = cardsRes.walkInOrders.find((o: any) => o.id === wi);
    assert.ok(walk && walk.lines.length === 1, 'walk-in with lines');
    const credit = cardsRes.creditCards.find((c: any) => c.id === cc);
    assert.deepEqual(
      { total: credit.total, paid: credit.paid, remaining: credit.remaining, orders: credit.orders.length, payments: credit.payments.length },
      { total: 150, paid: 60, remaining: 90, orders: 1, payments: 1 });
    assert.equal(credit.orders[0].order_type, 'WALK_IN');
    assert.equal(credit.orders[0].lines.length, 1);

    const staffRes = await getJson('/api/fb/staff');
    const acct = staffRes.accounts.find((a: any) => a.id === emp);
    assert.ok(acct, 'staff account present');
    assert.deepEqual(
      { total: acct.total, paid: acct.paid, remaining: acct.remaining },
      { total: 250, paid: 115, remaining: 135 });
    assert.equal(acct.orders.length, 20, 'latest-20 window');
    assert.equal(acct.orders[0].order_number, 'QA28-EQ-SO24', 'newest first');
    assert.equal(acct.orders[19].order_number, 'QA28-EQ-SO5');
    assert.match(acct.orders[0].items_summary, /× 2/);
    assert.equal(acct.payments.length, 20, 'latest-20 payments');
    assert.ok(!('qa_rn' in acct.orders[0]) && !('qa_rn' in acct.payments[0]), 'window column stripped');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  }
});
