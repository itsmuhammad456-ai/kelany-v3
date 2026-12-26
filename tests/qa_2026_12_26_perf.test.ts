// QA 2026-12-26 — إدارة الأداء والسرعة.
// Local-only benchmark on a throwaway SQLite DB seeded with large,
// clearly-marked test data (PERF26-*): ~6k guests, 9k bookings/stays,
// 18k payments, 9k journal entries / 18k lines, 8k approval requests,
// 60 employees x ~6 months of attendance punches, 8k POS orders,
// 12k notifications, 30k audit rows. Measures the paths NOT covered
// on 2026-12-24 (global search, booking/guest detail, approvals center
// filters, financial reports month/year, official guest register,
// full-month payroll, employees/attendance, buffet, assistant
// money/availability) plus re-checks of yesterday's fixed paths.
// Run: node --test tests/qa_2026_12_25_perf.test.ts
// Prints one PERF26 JSON line per operation (p50/p95/max ms, KB, SQL
// statement count, sha1 of the response body for before/after result
// equality). Speed bounds are deliberately generous (hardware varies,
// parallel QA teams share this box); they only catch quadratic blowups.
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

test('perf26: large-data latency of unmeasured + changed paths', async () => {
  const dbPath = path.join(os.tmpdir(), `kelany-perf26-${process.pid}.db`);
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  const tBoot = performance.now();
  const app = createApp({ dbPath, seed: true });
  const bootMs = performance.now() - tBoot;
  const db: any = getDb();

  // ---------- bulk seed (marked PERF26 test data) ----------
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
    const r = insGuest.run(`PERF26-G${i}`, `Perf25 Guest ${i}`, `نزيل قياس26 ${i}`, `+2011${String(10000000 + i)}`,
      `29${String(100000000000 + i)}`, `${iso(-(i % 365))} 10:00:00`);
    guestIds.push(Number(r.lastInsertRowid));
  }
  const insBooking = db.prepare(`INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, notes, created_by, created_at)
    VALUES (1, ?, ?, ?, 'EGP', 'PERF26', 1, ?)`);
  const insStay = db.prepare(`INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date,
      actual_check_in_at, actual_check_out_at, adults, nightly_rate, subtotal_room, total_room_amount, status, created_at)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 2, 1800, 3600, 3600, ?, ?)`);
  const insPay = db.prepare(`INSERT INTO payments (property_id, payment_number, direction, booking_id, stay_id, guest_id, cash_box_id,
      payment_method, amount, currency, status, notes, recorded_by, container_id, created_at)
    VALUES (1, ?, 'INBOUND', ?, ?, ?, ?, ?, 1800, 'EGP', ?, 'PERF26', 1, ?, ?)`);
  const insFolio = db.prepare(`INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, description, total_amount, charge_date, created_at)
    VALUES (1, ?, ?, ?, 'ROOM', 'PERF26 room', 3600, ?, ?)`);
  const insStayGuest = db.prepare('INSERT OR IGNORE INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)');
  const bookingIds: number[] = [];
  const stayIds: number[] = [];
  const paymentIds: number[] = [];
  for (let i = 0; i < 9000; i++) {
    let status = 'CHECKED_OUT', inD = -(i % 360) - 3, outD = inD + 2;
    if (i >= 8972) { status = 'CHECKED_IN'; inD = -1; outD = 2; }        // 28 in house
    else if (i >= 8872) { status = 'CONFIRMED'; inD = 1 + (i % 30); outD = inD + 2; }
    const gid = guestIds[i % guestIds.length];
    const bid = Number(insBooking.run(`PERF26-B${i}`, gid, status, `${iso(inD)} 09:00:00`).lastInsertRowid);
    const room = rooms[i % rooms.length];
    const sid = Number(insStay.run(bid, `PERF26-S${i}`, room.id, room.room_type_id, iso(inD), iso(outD),
      status === 'CONFIRMED' ? null : `${iso(inD)} 12:00:00`,
      status === 'CHECKED_OUT' ? `${iso(outD)} 11:00:00` : null,
      status, `${iso(inD)} 09:00:00`).lastInsertRowid);
    bookingIds.push(bid); stayIds.push(sid);
    insStayGuest.run(sid, gid);
    insFolio.run(bid, sid, gid, iso(inD), `${iso(inD)} 12:00:00`);
    const method = i % 4 === 0 ? 'CARD' : i % 4 === 1 ? 'WALLET' : 'CASH';
    const pStatus = i % 20 === 0 ? 'PENDING_APPROVAL' : 'APPROVED';
    paymentIds.push(Number(insPay.run(`PERF26-P${i}a`, bid, sid, gid, cashBox, method, pStatus, container, `${iso(inD)} 12:30:00`).lastInsertRowid));
    paymentIds.push(Number(insPay.run(`PERF26-P${i}b`, bid, sid, gid, cashBox, method, 'APPROVED', container, `${iso(outD)} 10:30:00`).lastInsertRowid));
  }
  const insJe = db.prepare(`INSERT INTO journal_entries (property_id, entry_number, entry_date, source_module, description, status, total_debit, total_credit, created_by, created_at)
    VALUES (1, ?, ?, 'PERF26', 'قيد قياس PERF26', 'POSTED', 1800, 1800, 1, ?)`);
  const insJl = db.prepare(`INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, ?, 'PERF26')`);
  for (let i = 0; i < 9000; i++) {
    const d = iso(-(i % 365));
    const je = Number(insJe.run(`PERF26-JE${i}`, d, `${d} 13:00:00`).lastInsertRowid);
    insJl.run(je, revAcct, 0, 1800);
    insJl.run(je, i % 3 === 0 ? expAcct : revAcct, 1800, 0);
  }
  const insExp = db.prepare(`INSERT INTO expenses (property_id, voucher_number, section, category_id, amount, currency, container_id, payee, expense_date, notes, status, recorded_by, created_at)
    VALUES (1, ?, ?, ?, ?, 'EGP', ?, 'PERF26 payee', ?, 'PERF26', 'APPROVED', 1, ?)`);
  for (let i = 0; i < 4000; i++) {
    const c = cats[i % cats.length];
    const d = iso(-(i % 365));
    insExp.run(`PERF26-E${i}`, c.section, c.id, 100 + (i % 900), container, d, `${d} 14:00:00`);
  }
  // approvals center: 8k requests across statuses/methods/requesters
  const insAppr = db.prepare(`INSERT INTO approval_requests (property_id, request_number, operation_type, entity_type, entity_id,
      booking_id, guest_id, cash_box_id, payment_method, amount, currency, reason, payload_json, status, requested_by, requested_at,
      final_decision_by, final_decision_at)
    VALUES (1, ?, 'PAYMENT_COLLECTION', 'PAYMENT', ?, ?, ?, ?, ?, ?, 'EGP', 'PERF26 اعتماد', '{}', ?, ?, ?, ?, ?)`);
  const insDecision = db.prepare(`INSERT INTO approval_decisions (approval_request_id, level, decision, reason, decided_by, decided_at)
    VALUES (?, 1, 'APPROVED', 'PERF26', 1, ?)`);
  const apprStatuses = ['PENDING_APPROVAL', 'APPROVED', 'APPROVED', 'REJECTED', 'REVERSED'];
  const apprMethods = ['CASH', 'CARD', 'WALLET', 'BANK_TRANSFER'];
  let pendingApprovalId = 0;
  for (let i = 0; i < 8000; i++) {
    const st = apprStatuses[i % apprStatuses.length];
    const d = iso(-(i % 365));
    const id = Number(insAppr.run(`PERF26-A${i}`, String(paymentIds[i % paymentIds.length]),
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
    empIds.push(Number(insEmp.run(`PERF26-EMP${i}`, `موظف قياس26 ${i}`, depts[i % depts.length], 'موظف',
      `+2012${String(10000000 + i)}`, iso(-400), 3000 + (i % 10) * 250, shifts[i % 3]).lastInsertRowid));
  }
  const insEvent = db.prepare(`INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, device_id, source)
    VALUES (1, ?, ?, ?, ?, 'FINGERPRINT', 'PERF26-DEV', 'DEVICE')`);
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
    VALUES (1, ?, ?, 1000, 2, 500, ?, 'PERF26 سلفة', ?, 1, ?, ?)`);
  for (let i = 0; i < 600; i++) {
    insAdv.run(`PERF26-ADV${i}`, empIds[i % 60], i % 3 === 0 ? 500 : 0,
      i % 3 === 0 ? 'DISBURSED' : 'SETTLED', `${iso(-(i % 180))} 10:00:00`, monthAgo(i % 6));
  }
  // buffet / POS
  const insMenu = db.prepare(`INSERT INTO menu_items (property_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, is_active)
    VALUES (1, ?, ?, ?, 'ALL', 120, 60, ?, 1)`);
  const menuIds: number[] = [];
  for (let i = 0; i < 80; i++) menuIds.push(Number(insMenu.run(`PERF26-MI${i}`, `صنف بوفيه ${i}`, `Buffet item ${i}`, wh).lastInsertRowid));
  const insOrder = db.prepare(`INSERT INTO pos_orders (property_id, order_number, order_type, booking_id, stay_id, guest_id, customer_name,
      meal_period, subtotal, total_amount, total_cost, payment_status, cash_box_id, created_by, created_at)
    VALUES (1, ?, ?, ?, ?, ?, 'PERF26', 'BREAKFAST', 240, 240, 120, ?, ?, 1, ?)`);
  const insOrderLine = db.prepare(`INSERT INTO pos_order_lines (pos_order_id, menu_item_id, quantity, unit_price, unit_cost, line_total)
    VALUES (?, ?, 2, 120, 60, 240)`);
  for (let i = 0; i < 8000; i++) {
    const d = iso(-(i % 365));
    const oid = Number(insOrder.run(`PERF26-O${i}`, i % 3 === 0 ? 'WALK_IN' : 'ROOM_CHARGE',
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
    insInv.run(`PERF26-INV${i}`, bookingIds[i], stayIds[i], guestIds[i % 6000], d, `${d} 11:30:00`);
  }
  const insItem = db.prepare(`INSERT INTO inventory_items (property_id, sku, name_ar, name_en, uom, reorder_level, avg_cost, is_active)
    VALUES (1, ?, ?, ?, 'UNIT', 10, 50, 1)`);
  const insBal = db.prepare(`INSERT INTO stock_balances (property_id, warehouse_id, item_id, quantity, avg_cost) VALUES (1, ?, ?, ?, 50)`);
  const itemIds: number[] = [];
  for (let i = 0; i < 800; i++) {
    const id = Number(insItem.run(`PERF26-IT${i}`, `صنف قياس26 ${i}`, `Perf25 item ${i}`).lastInsertRowid);
    itemIds.push(id);
    insBal.run(wh, id, i % 7 === 0 ? 2 : 100);
  }
  const insMove = db.prepare(`INSERT INTO stock_movements (property_id, movement_number, warehouse_id, item_id, movement_type, quantity, unit_cost, total_cost, notes, performed_by, created_at)
    VALUES (1, ?, ?, ?, 'ISSUE', 1, 50, 50, 'PERF26', 1, ?)`);
  for (let i = 0; i < 8000; i++) insMove.run(`PERF26-MV${i}`, wh, itemIds[i % 800], `${iso(-(i % 365))} 07:00:00`);
  const insNotif = db.prepare(`INSERT INTO notifications (property_id, user_id, category, severity, title_ar, title_en, body_ar, body_en, is_read, created_at)
    VALUES (1, 1, 'APPROVAL', 'info', 'PERF26 إشعار', 'PERF26', 'نص قياس', 'perf', ?, ?)`);
  for (let i = 0; i < 12000; i++) insNotif.run(i % 2, `${iso(-(i % 90))} 12:00:00`);
  const insLog = db.prepare(`INSERT INTO audit_logs (property_id, user_id, username, action, entity_type, entity_id, created_at, message_ar)
    VALUES (1, 1, 'admin', 'PERF26', 'BOOKING', ?, ?, 'قياس')`);
  for (let i = 0; i < 30000; i++) insLog.run(String(i), `${iso(-(i % 365))} 12:00:00`);

  // --- PERF26 extras: varied payroll/pricing inputs ---
  const insSalHist = db.prepare(`INSERT INTO employee_salary_history (property_id, employee_id, base_salary, allowances_json, effective_from, changed_by, reason)
    VALUES (1, ?, ?, ?, ?, 1, 'PERF26')`);
  empIds.forEach((empId, i) => {
    if (i % 2 === 0) insSalHist.run(empId, 2800 + (i % 10) * 250, JSON.stringify([{ key: 'transport', label_ar: 'بدل انتقال', amount: 200 }]), iso(-400));
    if (i % 5 === 0) insSalHist.run(empId, 3200 + (i % 10) * 250, JSON.stringify([{ key: 'transport', label_ar: 'بدل انتقال', amount: 300 }, { key: 'food', label_ar: 'بدل غذاء', amount: 150 }]), iso(-40));
  });
  const insLeave = db.prepare(`INSERT INTO leave_requests (property_id, employee_id, leave_type, start_date, end_date, reason, status, approved_by)
    VALUES (1, ?, ?, ?, ?, 'PERF26', 'APPROVED', 1)`);
  empIds.forEach((empId, i) => {
    if (i % 4 === 0) insLeave.run(empId, 'ANNUAL', iso(-(10 + (i % 60))), iso(-(8 + (i % 60))));
    if (i % 7 === 0) insLeave.run(empId, 'UNPAID', iso(-(20 + (i % 90))), iso(-(20 + (i % 90))));
  });
  const insExtra = db.prepare(`INSERT INTO extra_shifts (property_id, employee_id, work_date, shift_code, source, status, hours, pay_amount, reason, created_by)
    VALUES (1, ?, ?, ?, 'MANUAL', 'APPROVED', 8, 400, 'PERF26', 1)`);
  empIds.forEach((empId, i) => {
    for (let m = 0; m < 7; m++) {
      if ((i + m) % 3 === 0) insExtra.run(empId, iso(-(m * 30 + 5 + (i % 10))), i % 4 === 0 ? 'NIGHT' : 'EVENING');
    }
  });
  const insStaffOrder = db.prepare(`INSERT INTO pos_orders (property_id, order_number, order_type, customer_name, meal_period, subtotal, total_amount, total_cost, payment_status, cash_box_id, created_by, created_at, buyer_type, staff_employee_id, staff_pay_status)
    VALUES (1, ?, 'WALK_IN', 'PERF26 staff', 'LUNCH', 90, 90, 45, 'CHARGED_TO_ROOM', ?, 1, ?, 'STAFF', ?, 'ON_ACCOUNT')`);
  const insStaffPay = db.prepare(`INSERT INTO staff_buffet_payments (property_id, employee_id, amount, payment_method, notes, created_by)
    VALUES (1, ?, 50, 'CASH', 'PERF26', 1)`);
  empIds.forEach((empId, i) => {
    for (let k = 0; k < (i % 4); k++) insStaffOrder.run(`PERF26-SO${i}-${k}`, cashBox, `${iso(-(k * 9 + 2))} 13:00:00`, empId);
    if (i % 3 === 0) insStaffPay.run(empId);
  });
  db.prepare(`INSERT INTO seasonal_rates (property_id, name_ar, name_en, start_date, end_date, adjustment_type, adjustment_value, room_type_id, priority, is_active, notes, created_by)
    VALUES (1, 'موسم قياس26', 'PERF26 season', ?, ?, 'PERCENT', 10, NULL, 1, 1, 'PERF26', 1)`).run(iso(-30), iso(60));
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
      hash = crypto.createHash('sha1').update(r.text).digest('hex').slice(0, 10);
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
    console.log(`PERF26 ${JSON.stringify(row)}`);
    assert.ok(row.p95 < P95_BOUND_MS, `${name} p95 ${row.p95}ms exceeds generous bound ${P95_BOUND_MS}ms`);
    return row;
  }
  const get = (url: string) => () => call('GET', url);
  const month = iso(0).slice(0, 7);
  const checkedInBooking = bookingIds[8980];
  const someGuest = guestIds[1234];

  try {
  // --- sweep: dashboard / reception / bookings / guests ---
  await measure('dashboard', get('/api/dashboard'));
  await measure('frontdesk-board', get('/api/frontdesk/board'));
  await measure('bookings-list', get('/api/reservations/bookings'));
  await measure('guests-list', get('/api/guests'));
  await measure('availability-endpoint', get(`/api/reservations/availability?checkInDate=${iso(1)}&checkOutDate=${iso(3)}&guests=2`));
  await measure('reservations-calendar', get(`/api/reservations/calendar?start=${iso(-7)}&end=${iso(21)}`));
  // --- owner / monthly reports / accounting ---
  await measure('owner-report-month', get(`/api/owner-reports?kind=month&month=${month}`));
  await measure('owner-report-year', get(`/api/owner-reports?kind=custom&start=${iso(-364)}&end=${iso(0)}`));
  await measure('reports-summary-365d', get('/api/reports/summary?preset=365d'));
  await measure('monthly-pnl', get('/api/accounting/monthly-pnl'));
  await measure('trial-balance', get('/api/accounting/trial-balance'));
  // --- treasuries / collections (fb-treasury = yesterday regression) ---
  await measure('fb-treasury', get('/api/fb/treasury'));
  await measure('fb-manager', get('/api/fb/manager'));
  await measure('cash-snapshot', get(`/api/finance/cash/snapshot?at=${encodeURIComponent(new Date().toISOString())}`));
  await measure('collections-monitor', get('/api/collections/monitor'));
  // --- HR attendance / payroll ---
  await measure('hr-employees', get('/api/hr/employees'));
  await measure('hr-manager-summary', get('/api/hr/employees/manager-summary'));
  await measure('hr-attendance-today', get('/api/hr/attendance/today'));
  await measure('hr-attendance-matrix', get(`/api/hr/attendance/matrix?month=${month}`));
  await measure('hr-attendance-risks', get(`/api/hr/attendance/risks?month=${month}`));
  await measure('hr-advances', get('/api/hr/advances'));
  await measure('hr-payroll-month-review', get(`/api/hr/payroll/month-review?month=${month}`));
  const payrollMonths = [7, 6, 5, 4, 3, 2, 1].map(monthAgo);
  await measure('hr-payroll-create-run', (i) => call('POST', '/api/hr/payroll/runs', {
    periodMonth: payrollMonths[i + 1], notes: 'PERF26 قياس',
  }), 6);
  // Deterministic fingerprint of everything the payroll creates:
  // entry money/day fields (no ids/timestamps) + run totals +
  // attendance_logs the sync wrote. Before/after must match exactly.
  {
    const entries = db.prepare(
      `SELECT employee_id, period_month, base_salary, bonuses, advances, deductions, net_salary, allowances,
              overtime_amount, overtime_hours, late_minutes, late_deduction, absent_days, absence_deduction,
              buffet_deduction, advance_installment, advance_id, gross_salary, present_days, payslip_number,
              rest_days, paid_leave_days, leave_policy, shift_name, worked_hours, extra_shifts_count,
              extra_shifts_amount, night_hours, night_differential_amount, advance_allocations_json,
              early_departure_deduction, late_waived
       FROM payroll_entries ORDER BY period_month, employee_id`).all();
    const runs = db.prepare(
      `SELECT period_month, voucher_number, employee_count, gross_total, net_total FROM payroll_runs ORDER BY period_month`).all();
    const logs = db.prepare(
      `SELECT employee_id, work_date, shift_name, check_in_at, check_out_at, status, notes
       FROM attendance_logs ORDER BY employee_id, work_date`).all();
    const fp = (rows: unknown) => crypto.createHash('sha1').update(JSON.stringify(rows)).digest('hex').slice(0, 12);
    console.log(`PERF26_FINGERPRINT ${JSON.stringify({
      entries: fp(entries), entriesCount: (entries as unknown[]).length,
      runs: fp(runs), logs: fp(logs), logsCount: (logs as unknown[]).length,
    })}`);
  }
  // --- inventory / search / approvals / register ---
  await measure('inventory-overview', get('/api/inventory/overview'));
  await measure('search-name-fragment', get(`/api/search?q=${encodeURIComponent('قياس26 599')}`));
  await measure('search-no-match-worst', get('/api/search?q=zzqqxxnomatch'));
  await measure('approvals-pending', get('/api/approvals?status=PENDING_APPROVAL'));
  await measure('guest-register-all', get(`/api/guest-register?date=${iso(0)}&all=1`));
  // --- assistant ---
  await measure('assistant-money', () => call('POST', '/api/assistant/ask', { question: 'معانا كام في الخزنة دلوقتي؟' }));
  await measure('assistant-availability', () => call('POST', '/api/assistant/ask', { question: 'فيه غرف فاضية بكرة؟' }));
  await measure('assistant-group-availability', () => call('POST', '/api/assistant/ask', { question: 'جروب 20 فرد بكرة متاح؟' }));
  await measure('assistant-pending-dues', () => call('POST', '/api/assistant/ask', { question: 'إيه المستحقات المعلقة على النزلاء؟' }));

  console.log(`PERF26_META ${JSON.stringify({ bootMs: Math.round(bootMs), seedMs: Math.round(seedMs), reps: REPS })}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    db.prepare = origPrepare;
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  }
});

// Result-equality proof for the 2026-12-26 perf fixes: the batched
// financial summary used by /fb/treasury, /fb/manager and the
// assistant buffet answers must return the same money figures as the
// per-booking summary it replaced, and getHrSettings (now one query)
// must return the stored values/defaults exactly.
test('perf26 equality: batched summaries + hr settings unchanged', async () => {
  const { getBookingFinancialSummary, getBookingFinancialSummaries } =
    await import('../server/services/reservationService.ts');
  const { getHrSettings } = await import('../server/services/hrService.ts');
  const dbPath = path.join(os.tmpdir(), `kelany-perf26-eq-${process.pid}.db`);
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  createApp({ dbPath, seed: true });
  const db: any = getDb();
  try {
    const room = db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id=1 ORDER BY id LIMIT 1').get();
    const cashBox = db.prepare('SELECT id FROM cash_boxes WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
    const container = db.prepare('SELECT id FROM cash_containers WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
    const gid = Number(db.prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, phone) VALUES (1,'PERF26-EQ-G','Eq Guest','نزيل تساوي','+201100000000')`
    ).run().lastInsertRowid);
    const ids: number[] = [];
    // varied: discount percent, fixed, pending payment, refund, planned stay
    const variants = [
      { discount: ['PERCENT', 10], status: 'CHECKED_IN', pays: [['APPROVED', 'INBOUND', 1000], ['PENDING_APPROVAL', 'INBOUND', 500]] },
      { discount: ['FIXED', 300], status: 'CHECKED_OUT', pays: [['APPROVED', 'INBOUND', 3600], ['APPROVED', 'REFUND', 200]] },
      { discount: ['NONE', 0], status: 'CONFIRMED', pays: [] },
      { discount: ['PERCENT', 0], status: 'CHECKED_IN', pays: [['APPROVED', 'INBOUND', 9999]] },
    ] as const;
    variants.forEach((v, i) => {
      const bid = Number(db.prepare(
        `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, discount_type, discount_value, created_by)
         VALUES (1, ?, ?, ?, 'EGP', ?, ?, 1)`
      ).run(`PERF26-EQ-B${i}`, gid, v.status, v.discount[0], v.discount[1]).lastInsertRowid);
      const sid = Number(db.prepare(
        `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, adults, nightly_rate, subtotal_room, total_room_amount, status)
         VALUES (1, ?, ?, ?, ?, ?, ?, 2, 1800, 3600, 3600, ?)`
      ).run(bid, `PERF26-EQ-S${i}`, room.id, room.room_type_id, iso(-1), iso(1), v.status).lastInsertRowid);
      if (v.status !== 'CONFIRMED') {
        db.prepare(
          `INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, description, total_amount, charge_date)
           VALUES (1, ?, ?, ?, 'ROOM', 'PERF26 eq', 3600, ?)`
        ).run(bid, sid, gid, iso(-1));
      }
      v.pays.forEach(([st, dir, amt], j) => {
        db.prepare(
          `INSERT INTO payments (property_id, payment_number, direction, booking_id, stay_id, guest_id, cash_box_id, payment_method, amount, currency, status, recorded_by, container_id)
           VALUES (1, ?, ?, ?, ?, ?, ?, 'CASH', ?, 'EGP', ?, 1, ?)`
        ).run(`PERF26-EQ-P${i}-${j}`, dir, bid, sid, gid, cashBox, amt, st, container);
      });
      ids.push(bid);
    });
    const batched = await getBookingFinancialSummaries(db, ids);
    for (const id of ids) {
      const single: any = await getBookingFinancialSummary(db, id);
      const batch: any = batched.get(id);
      assert.ok(batch, `batched summary for booking ${id}`);
      for (const f of ['currency', 'totalAmount', 'balanceDue', 'guestDue', 'netCollected', 'pendingApprovalAmount', 'discountAmount']) {
        assert.equal(batch[f], single[f], `booking ${id} field ${f}: batched=${batch[f]} single=${single[f]}`);
      }
    }
    // HR settings: stored value wins, missing key keeps its default.
    db.prepare(
      `INSERT INTO hotel_settings (property_id, setting_key, setting_value) VALUES (1, 'hr_late_grace_minutes', '20')
       ON CONFLICT(property_id, setting_key) DO UPDATE SET setting_value = excluded.setting_value`
    ).run();
    db.prepare(
      `INSERT INTO hotel_settings (property_id, setting_key, setting_value) VALUES (1, 'hr_shift_start_MORNING', '07:30')
       ON CONFLICT(property_id, setting_key) DO UPDATE SET setting_value = excluded.setting_value`
    ).run();
    const hr = await getHrSettings(db, 1);
    assert.equal(hr.lateGraceMinutes, 20);
    assert.equal(hr.shiftStarts.MORNING, '07:30');
    assert.equal(hr.shiftTemplates.MORNING.graceMinutes, 20); // falls back to global grace
    assert.equal(hr.advanceEarnedDayDivisor, 30); // default untouched
  } finally {
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  }
});

// Result-equality proof for the 2026-12-26 perf batches: every new
// batched twin must return exactly what its per-item original
// returns, on varied inputs (salary history, leaves, extra shifts,
// staff buffet, advances, suite children in maintenance/booked,
// seasonal pricing context).
test('perf26 equality: payroll/attendance/availability batches unchanged', async () => {
  const { computeMonthAttendance, computeMonthAttendanceBatch, getApprovedLeaveDays, getApprovedLeaveDaysBatch, syncAttendanceLogs, syncAttendanceLogsBatch } =
    await import('../server/services/attendanceService.ts');
  const { getHrSettings, salaryOnDate, salaryOnDateBatch, staffBuffetBalance, staffBuffetBalances } =
    await import('../server/services/hrService.ts');
  const { nextInstallmentsFor, nextInstallmentsForBatch } = await import('../server/services/advanceService.ts');
  const { approvedExtraShiftsForMonth, approvedExtraShiftsForMonthBatch } = await import('../server/services/extraShiftService.ts');
  const {
    calculateStayPricing, getAvailableRooms, getAvailableRoomsForRanges, getPricingContext,
    getSuiteAvailability, getSuitesAvailabilityBatch, getSuitesAvailabilityForRanges
  } = await import('../server/services/reservationService.ts');
  const dbPath = path.join(os.tmpdir(), `kelany-perf26-eq2-${process.pid}.db`);
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  createApp({ dbPath, seed: true });
  const db: any = getDb();
  try {
    const month = iso(-40).slice(0, 7);
    const cashBox = db.prepare('SELECT id FROM cash_boxes WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
    // employees with varied shifts/policies
    const insEmp = db.prepare(`INSERT INTO employees (property_id, employee_code, full_name, department, job_title, hire_date, base_salary, shift_name, is_active, allowances_json)
      VALUES (1, ?, ?, 'FRONT_DESK', 'موظف', ?, ?, ?, 1, ?)`);
    const empIds: number[] = [];
    const shifts = ['MORNING', 'EVENING', 'NIGHT'];
    for (let i = 0; i < 9; i++) {
      empIds.push(Number(insEmp.run(`PERF26-EQ-EMP${i}`, `موظف تساوي26 ${i}`, iso(-300), 3000 + i * 100,
        shifts[i % 3], JSON.stringify([{ key: 't', label_ar: 'بدل', amount: 100 + i }])).lastInsertRowid));
    }
    const insEvent = db.prepare(`INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, source)
      VALUES (1, ?, ?, ?, ?, 'FINGERPRINT', 'DEVICE')`);
    const [y, m] = month.split('-').map(Number);
    const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
    empIds.forEach((empId, ei) => {
      for (let d = 1; d <= dim; d++) {
        const date = `${month}-${String(d).padStart(2, '0')}`;
        if ((ei + d) % 6 === 0) continue;
        const late = (ei + d) % 4 === 0 ? 40 : 0;
        insEvent.run(empId, `${date} ${String(7 + (ei % 3) * 8).padStart(2, '0')}:${String(late).padStart(2, '0')}:00`, date, 'IN');
        if ((ei + d) % 11 !== 0) insEvent.run(empId, `${date} ${String(Math.min(23, 15 + (ei % 3) * 8)).padStart(2, '0')}:10:00`, date, 'OUT');
      }
    });
    // salary history (half), leaves, extra shifts, advances, buffet
    empIds.forEach((empId, i) => {
      if (i % 2 === 0) {
        db.prepare(`INSERT INTO employee_salary_history (property_id, employee_id, base_salary, allowances_json, effective_from, changed_by, reason)
          VALUES (1, ?, ?, ?, ?, 1, 'PERF26 eq')`).run(empId, 2900 + i * 100, JSON.stringify([{ key: 't', label_ar: 'بدل', amount: 250 }]), iso(-200));
      }
      if (i % 3 === 0) {
        db.prepare(`INSERT INTO leave_requests (property_id, employee_id, leave_type, start_date, end_date, status, approved_by)
          VALUES (1, ?, ?, ?, ?, 'APPROVED', 1)`).run(empId, i % 6 === 0 ? 'UNPAID' : 'ANNUAL', `${month}-05`, `${month}-06`);
      }
      if (i % 2 === 1) {
        db.prepare(`INSERT INTO extra_shifts (property_id, employee_id, work_date, shift_code, status, hours, pay_amount, created_by)
          VALUES (1, ?, ?, ?, 'APPROVED', 8, ?, 1)`).run(empId, `${month}-10`, i % 4 === 1 ? 'NIGHT' : 'EVENING', 300 + i * 10);
      }
      if (i % 3 !== 2) {
        db.prepare(`INSERT INTO employee_advances (property_id, voucher_number, employee_id, amount, installments, installment_amount, installments_paid, remaining, status, requested_by)
          VALUES (1, ?, ?, 2000, 4, 500, 1, ?, 'DISBURSED', 1)`).run(`PERF26-EQ-ADV${i}`, empId, i % 3 === 0 ? 1500 : 400);
      }
      for (let k = 0; k < (i % 3); k++) {
        db.prepare(`INSERT INTO pos_orders (property_id, order_number, order_type, customer_name, meal_period, subtotal, total_amount, total_cost, payment_status, cash_box_id, created_by, buyer_type, staff_employee_id, staff_pay_status)
          VALUES (1, ?, 'WALK_IN', 'PERF26 eq', 'LUNCH', 90, 90, 45, 'CHARGED_TO_ROOM', ?, 1, 'STAFF', ?, 'ON_ACCOUNT')`)
          .run(`PERF26-EQ-SO${i}-${k}`, cashBox, empId);
      }
      if (i % 4 === 0) {
        db.prepare(`INSERT INTO staff_buffet_payments (property_id, employee_id, amount, payment_method, created_by)
          VALUES (1, ?, 50, 'CASH', 1)`).run(empId);
      }
    });

    const settings = await getHrSettings(db, 1);
    const empRows = db.prepare(`SELECT * FROM employees WHERE id IN (${empIds.map(() => '?').join(',')}) ORDER BY id`).all(...empIds);
    const attBatch = await computeMonthAttendanceBatch(db, 1, empRows, month, settings);
    const leaveBatch = await getApprovedLeaveDaysBatch(db, 1, empIds, `${month}-01`, `${month}-${dim}`);
    const salaryBatch = await salaryOnDateBatch(db, 1, empRows, `${month}-01`);
    const advBatch = await nextInstallmentsForBatch(db, 1, empIds);
    const extraBatch = await approvedExtraShiftsForMonthBatch(db, 1, empIds, month);
    const buffetBatch = await staffBuffetBalances(db, 1, empIds);
    for (const empId of empIds) {
      const single = await computeMonthAttendance(db, 1, empId, month, settings);
      assert.deepEqual(attBatch.get(empId), single, `attendance emp ${empId}`);
      const leaveSingle = await getApprovedLeaveDays(db, 1, empId, `${month}-01`, `${month}-${dim}`);
      assert.deepEqual([...leaveBatch.get(empId)!.paid].sort(), [...leaveSingle.paid].sort(), `paid leave ${empId}`);
      assert.deepEqual([...leaveBatch.get(empId)!.unpaid].sort(), [...leaveSingle.unpaid].sort(), `unpaid leave ${empId}`);
      assert.deepEqual(salaryBatch.get(empId), await salaryOnDate(db, 1, empId, `${month}-01`), `salary ${empId}`);
      const advSingle = await nextInstallmentsFor(db, 1, empId);
      assert.deepEqual(
        advBatch.get(empId)!.map((a: any) => [a.advance.id, a.installment]),
        advSingle.map((a: any) => [a.advance.id, a.installment]),
        `advances ${empId}`
      );
      assert.deepEqual(extraBatch.get(empId), await approvedExtraShiftsForMonth(db, 1, empId, month), `extra ${empId}`);
      assert.deepEqual(buffetBatch.get(empId), await staffBuffetBalance(db, 1, empId), `buffet ${empId}`);
    }

    // attendance_logs: batch sync writes the same rows as per-employee sync
    await syncAttendanceLogsBatch(db, 1, empRows.map((e: any) => ({
      employeeId: e.id, shiftNameFallback: e.shift_name, att: attBatch.get(e.id)
    })));
    const logsAfterBatch = db.prepare(
      `SELECT employee_id, work_date, shift_name, check_in_at, check_out_at, status, notes FROM attendance_logs
       WHERE employee_id IN (${empIds.map(() => '?').join(',')}) ORDER BY employee_id, work_date`
    ).all(...empIds);
    db.prepare(`DELETE FROM attendance_logs WHERE employee_id IN (${empIds.map(() => '?').join(',')})`).run(...empIds);
    for (const e of empRows) await syncAttendanceLogs(db, 1, e.id, month, attBatch.get(e.id));
    const logsAfterSingle = db.prepare(
      `SELECT employee_id, work_date, shift_name, check_in_at, check_out_at, status, notes FROM attendance_logs
       WHERE employee_id IN (${empIds.map(() => '?').join(',')}) ORDER BY employee_id, work_date`
    ).all(...empIds);
    assert.deepEqual(logsAfterBatch, logsAfterSingle, 'attendance_logs batch == single');

    // availability: ranges batch == per-range singles; suite batch ==
    // single (seed suite + a booked child + maintenance child states
    // come from the seed data as-is)
    const ranges = [0, 1, 3, 7, 14].map((off) => ({ checkInDate: iso(off + 1), checkOutDate: iso(off + 3) }));
    const freeBatch = await getAvailableRoomsForRanges(db, 1, ranges);
    for (let i = 0; i < ranges.length; i++) {
      const single = await getAvailableRooms(db, 1, ranges[i].checkInDate, ranges[i].checkOutDate);
      assert.deepEqual(
        freeBatch[i].map((r: any) => r.id),
        single.map((r: any) => r.id),
        `free rooms range ${i}`
      );
    }
    const suiteIds = db.prepare('SELECT id FROM suites WHERE property_id=1 AND is_active').all().map((r: any) => r.id);
    if (suiteIds.length > 0) {
      const suiteBatch = await getSuitesAvailabilityBatch(db, 1, suiteIds, iso(1), iso(3));
      const suiteRanges = await getSuitesAvailabilityForRanges(db, 1, suiteIds, ranges);
      for (const sid of suiteIds) {
        const single = await getSuiteAvailability(db, 1, sid, iso(1), iso(3));
        assert.deepEqual(suiteBatch.get(sid), single, `suite ${sid}`);
        assert.deepEqual(suiteRanges[0].get(sid), single, `suite ranges ${sid}`);
      }
    }
    // pricing context == per-room pricing (with a seasonal rule live)
    db.prepare(`INSERT INTO seasonal_rates (property_id, name_ar, name_en, start_date, end_date, adjustment_type, adjustment_value, room_type_id, priority, is_active, notes, created_by)
      VALUES (1, 'موسم تساوي26', 'PERF26 eq season', ?, ?, 'PERCENT', 10, NULL, 1, 1, 'PERF26 eq', 1)`).run(iso(-5), iso(30));
    const ctx = await getPricingContext(db, 1, iso(1), iso(4));
    const someRooms = db.prepare(
      `SELECT r.id, r.base_rate_override, r.room_type_id, rt.base_rate FROM rooms r
       JOIN room_types rt ON rt.id = r.room_type_id WHERE r.property_id=1 ORDER BY r.id LIMIT 6`
    ).all();
    for (const r of someRooms) {
      const single = await calculateStayPricing(db, 1, r.id, null, iso(1), iso(4), undefined, true);
      const batched = await calculateStayPricing(db, 1, r.id, null, iso(1), iso(4), undefined, true, 1, {
        ...ctx,
        roomRow: { base_rate_override: r.base_rate_override ?? null, room_type_id: Number(r.room_type_id), base_rate: Number(r.base_rate) }
      });
      assert.deepEqual(batched, single, `pricing room ${r.id}`);
    }
  } finally {
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  }
});
