// QA 2026-12-24 — إدارة الأداء والسرعة.
// Local-only benchmark on a throwaway SQLite DB seeded with large,
// clearly-marked test data (PERF24-*). Measures p50/p95 + response
// size + SQL statement count for old pages and the new capabilities
// (night audit, shift handover, owner reports, inventory/purchase
// requests, POS expense, reviews, WhatsApp queue, seasonal rates,
// maintenance). Run: node --test tests/qa_2026_12_24_perf.test.ts
// Prints one PERF24 JSON line per operation. No assertion on speed
// (hardware varies); asserts only that every measured call succeeds.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

const REPS = Number(process.env.PERF_REPS || 15);

function iso(daysFromToday: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + daysFromToday);
  return d.toISOString().slice(0, 10);
}
function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

test('perf24: large-data latency of old + new operations', async () => {
  const dbPath = path.join(os.tmpdir(), `kelany-perf24-${process.pid}.db`);
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  const tBoot = performance.now();
  const app = createApp({ dbPath, seed: true });
  const bootMs = performance.now() - tBoot;
  const db: any = getDb();

  // ---------- bulk seed (marked PERF24 test data) ----------
  const tSeed = performance.now();
  const rooms = db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id=1').all();
  const cashBox = db.prepare('SELECT id FROM cash_boxes WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
  const container = db.prepare('SELECT id FROM cash_containers WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
  const cats = db.prepare('SELECT id, section FROM expense_categories WHERE property_id=1').all();
  const revAcct = db.prepare("SELECT id FROM chart_of_accounts WHERE account_type='REVENUE' ORDER BY id LIMIT 1").get()?.id ?? 1;
  const expAcct = db.prepare("SELECT id FROM chart_of_accounts WHERE account_type='EXPENSE' ORDER BY id LIMIT 1").get()?.id ?? 1;
  const wh = db.prepare('SELECT id FROM warehouses WHERE property_id=1 ORDER BY id LIMIT 1').get().id;
  const supplier = db.prepare('SELECT id FROM suppliers WHERE property_id=1 ORDER BY id LIMIT 1').get().id;

  db.exec('BEGIN');
  const insGuest = db.prepare(`INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, phone, nationality, created_at)
    VALUES (1, ?, ?, ?, ?, 'Egyptian', ?)`);
  const guestIds: number[] = [];
  for (let i = 0; i < 4000; i++) {
    const r = insGuest.run(`PERF24-G${i}`, `Perf Guest ${i}`, `نزيل قياس ${i}`, `+2010${String(10000000 + i)}`, `${iso(-(i % 365))} 10:00:00`);
    guestIds.push(Number(r.lastInsertRowid));
  }
  const insBooking = db.prepare(`INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, notes, created_by, created_at)
    VALUES (1, ?, ?, ?, 'EGP', 'PERF24', 1, ?)`);
  const insStay = db.prepare(`INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date,
      actual_check_in_at, actual_check_out_at, adults, nightly_rate, subtotal_room, total_room_amount, status, created_at)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 2, 1800, 3600, 3600, ?, ?)`);
  const insPay = db.prepare(`INSERT INTO payments (property_id, payment_number, direction, booking_id, stay_id, guest_id, cash_box_id,
      payment_method, amount, currency, status, notes, recorded_by, container_id, created_at)
    VALUES (1, ?, 'INBOUND', ?, ?, ?, ?, 'CASH', 1800, 'EGP', 'APPROVED', 'PERF24', 1, ?, ?)`);
  const bookingIds: number[] = [];
  const stayIds: number[] = [];
  for (let i = 0; i < 6000; i++) {
    // spread over the past year; last 25 checked-in today, next 50 future
    let status = 'CHECKED_OUT', inD = -(i % 360) - 3, outD = inD + 2;
    if (i >= 5975) { status = 'CHECKED_IN'; inD = -1; outD = 2; }
    else if (i >= 5925) { status = 'CONFIRMED'; inD = 1 + (i % 30); outD = inD + 2; }
    const gid = guestIds[i % guestIds.length];
    const b = insBooking.run(`PERF24-B${i}`, gid, status, `${iso(inD)} 09:00:00`);
    const bid = Number(b.lastInsertRowid);
    const room = rooms[i % rooms.length];
    const s = insStay.run(bid, `PERF24-S${i}`, room.id, room.room_type_id, iso(inD), iso(outD),
      status === 'CONFIRMED' ? null : `${iso(inD)} 12:00:00`,
      status === 'CHECKED_OUT' ? `${iso(outD)} 11:00:00` : null,
      status, `${iso(inD)} 09:00:00`);
    const sid = Number(s.lastInsertRowid);
    bookingIds.push(bid); stayIds.push(sid);
    insPay.run(`PERF24-P${i}a`, bid, sid, gid, cashBox, container, `${iso(inD)} 12:30:00`);
    insPay.run(`PERF24-P${i}b`, bid, sid, gid, cashBox, container, `${iso(outD)} 10:30:00`);
  }
  const insJe = db.prepare(`INSERT INTO journal_entries (property_id, entry_number, entry_date, source_module, description, status, total_debit, total_credit, created_by, created_at)
    VALUES (1, ?, ?, 'PERF24', 'قيد قياس PERF24', 'POSTED', 1800, 1800, 1, ?)`);
  const insJl = db.prepare(`INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, ?, 'PERF24')`);
  for (let i = 0; i < 6000; i++) {
    const d = iso(-(i % 365));
    const je = Number(insJe.run(`PERF24-JE${i}`, d, `${d} 13:00:00`).lastInsertRowid);
    insJl.run(je, revAcct, 0, 1800);
    insJl.run(je, i % 3 === 0 ? expAcct : revAcct, 1800, 0);
  }
  const insExp = db.prepare(`INSERT INTO expenses (property_id, voucher_number, section, category_id, amount, currency, container_id, payee, expense_date, notes, status, recorded_by, created_at)
    VALUES (1, ?, ?, ?, ?, 'EGP', ?, 'PERF24 payee', ?, 'PERF24', 'APPROVED', 1, ?)`);
  for (let i = 0; i < 3000; i++) {
    const c = cats[i % cats.length];
    const d = iso(-(i % 365));
    insExp.run(`PERF24-E${i}`, c.section, c.id, 100 + (i % 900), container, d, `${d} 14:00:00`);
  }
  const insInvite = db.prepare(`INSERT INTO guest_review_invites (property_id, stay_id, booking_id, guest_id, token_hash, status, expires_at, created_by, created_at)
    VALUES (1, ?, ?, ?, ?, 'SUBMITTED', ?, 1, ?)`);
  const insReview = db.prepare(`INSERT INTO guest_reviews (property_id, stay_id, booking_id, guest_id, invite_id, overall_rating, cleanliness_rating, staff_rating, comment, submitted_at)
    VALUES (1, ?, ?, ?, ?, ?, 5, 5, 'PERF24 review comment text', ?)`);
  for (let i = 0; i < 2000; i++) {
    const inv = Number(insInvite.run(stayIds[i], bookingIds[i], guestIds[i % 4000], `perf24hash${i}`, iso(30), `${iso(-(i % 300))} 15:00:00`).lastInsertRowid);
    insReview.run(stayIds[i], bookingIds[i], guestIds[i % 4000], inv, 3 + (i % 3), `${iso(-(i % 300))} 16:00:00`);
  }
  const insWa = db.prepare(`INSERT INTO whatsapp_queue (property_id, booking_id, guest_id, template_code, dedup_key, phone, message_body, status, scheduled_for, created_at)
    VALUES (1, ?, ?, 'PRE_ARRIVAL', ?, '+201000000000', 'PERF24 whatsapp message body', ?, ?, ?)`);
  for (let i = 0; i < 3000; i++) {
    insWa.run(bookingIds[i % 6000], guestIds[i % 4000], `perf24wa${i}`,
      i % 3 === 0 ? 'PENDING' : 'SENT', `${iso(0)} 09:00:00`, `${iso(-(i % 90))} 09:00:00`);
  }
  const insMaint = db.prepare(`INSERT INTO maintenance_requests (property_id, ticket_number, room_id, category, priority, title, description, status, reported_by, created_at)
    VALUES (1, ?, ?, 'GENERAL', ?, 'PERF24 عطل قياس', 'وصف', ?, 1, ?)`);
  for (let i = 0; i < 1500; i++) {
    insMaint.run(`PERF24-M${i}`, rooms[i % rooms.length].id, i % 10 === 0 ? 'URGENT' : 'MEDIUM',
      i % 3 === 0 ? 'OPEN' : i % 3 === 1 ? 'IN_PROGRESS' : 'COMPLETED', `${iso(-(i % 180))} 08:00:00`);
  }
  const insItem = db.prepare(`INSERT INTO inventory_items (property_id, sku, name_ar, name_en, uom, reorder_level, avg_cost, is_active)
    VALUES (1, ?, ?, ?, 'UNIT', 10, 50, 1)`);
  const insBal = db.prepare(`INSERT INTO stock_balances (property_id, warehouse_id, item_id, quantity, avg_cost) VALUES (1, ?, ?, ?, 50)`);
  const itemIds: number[] = [];
  for (let i = 0; i < 500; i++) {
    const id = Number(insItem.run(`PERF24-IT${i}`, `صنف قياس ${i}`, `Perf item ${i}`).lastInsertRowid);
    itemIds.push(id);
    insBal.run(wh, id, i % 7 === 0 ? 2 : 100); // ~1/7 low stock
  }
  const insMove = db.prepare(`INSERT INTO stock_movements (property_id, movement_number, warehouse_id, item_id, movement_type, quantity, unit_cost, total_cost, notes, performed_by, created_at)
    VALUES (1, ?, ?, ?, 'ISSUE', 1, 50, 50, 'PERF24', 1, ?)`);
  for (let i = 0; i < 5000; i++) insMove.run(`PERF24-MV${i}`, wh, itemIds[i % 500], `${iso(-(i % 365))} 07:00:00`);
  const insPo = db.prepare(`INSERT INTO purchase_orders (property_id, po_number, supplier_id, warehouse_id, order_date, status, subtotal, total_amount, notes, created_by, created_at)
    VALUES (1, ?, ?, ?, ?, ?, 1000, 1000, 'PERF24', 1, ?)`);
  const insPoLine = db.prepare(`INSERT INTO purchase_order_lines (purchase_order_id, item_id, quantity, unit_cost, line_total) VALUES (?, ?, 10, 50, 500)`);
  for (let i = 0; i < 800; i++) {
    const d = iso(-(i % 365));
    const po = Number(insPo.run(`PERF24-PO${i}`, supplier, wh, d, i % 4 === 0 ? 'REQUESTED' : 'APPROVED', `${d} 06:00:00`).lastInsertRowid);
    insPoLine.run(po, itemIds[i % 500]);
    insPoLine.run(po, itemIds[(i + 1) % 500]);
  }
  const insSeason = db.prepare(`INSERT INTO seasonal_rates (property_id, name_ar, start_date, end_date, adjustment_type, adjustment_value, priority, is_active, created_by)
    VALUES (1, ?, ?, ?, 'PERCENT', 20, ?, 1, 1)`);
  for (let i = 0; i < 60; i++) insSeason.run(`PERF24 موسم ${i}`, iso(-180 + i * 6), iso(-175 + i * 6), i);
  const insShift = db.prepare(`INSERT INTO fd_shifts (property_id, shift_number, shift_name, shift_date, cash_box_id, status, opened_by, opened_at, closed_by, closed_at, counted_cash, expected_cash, variance, created_at)
    VALUES (1, ?, 'MORNING', ?, ?, 'CLOSED', 4, ?, 4, ?, 10000, 10000, 0, ?)`);
  const insSnap = db.prepare(`INSERT INTO shift_handover_snapshots (property_id, shift_id, handover_number, outgoing_user_id, incoming_user_id, handover_date, total_expected, total_counted, snapshot_json, created_at)
    VALUES (1, ?, ?, 4, 3, ?, 10000, 10000, ?, ?)`);
  const snapJson = JSON.stringify({ containers: Array.from({ length: 9 }, (_, k) => ({ containerId: k + 1, expected: 1000, counted: 1000 })), note: 'PERF24' });
  for (let i = 0; i < 900; i++) {
    const d = iso(-(i % 300));
    const sh = Number(insShift.run(`PERF24-SH${i}`, d, cashBox, `${d} 07:00:00`, `${d} 15:00:00`, `${d} 07:00:00`).lastInsertRowid);
    insSnap.run(sh, `PERF24-HO${i}`, d, snapJson, `${d} 15:00:00`);
  }
  // one OPEN shift for handover-preview
  const openShiftId = Number(db.prepare(`INSERT INTO fd_shifts (property_id, shift_number, shift_name, shift_date, cash_box_id, status, opened_by, opened_at, created_at)
    VALUES (1, 'PERF24-OPEN', 'MORNING', ?, ?, 'OPEN', 4, datetime('now'), datetime('now'))`).run(iso(0), cashBox).lastInsertRowid);
  const insAuditDay = db.prepare(`INSERT INTO night_audits (property_id, audit_date, status, revenue_total, collected_total, pending_total, dues_total, occupancy_pct, snapshot_json, closed_by, closed_at, created_at)
    VALUES (1, ?, 'CLOSED', 20000, 18000, 500, 1500, 60, ?, 2, ?, ?)`);
  for (let i = 1; i <= 300; i++) {
    const d = iso(-i);
    insAuditDay.run(d, snapJson, `${d} 23:00:00`, `${d} 23:00:00`);
  }
  const insLog = db.prepare(`INSERT INTO audit_logs (property_id, user_id, username, action, entity_type, entity_id, created_at, message_ar)
    VALUES (1, 1, 'admin', 'PERF24', 'BOOKING', ?, ?, 'قياس')`);
  for (let i = 0; i < 20000; i++) insLog.run(String(i), `${iso(-(i % 365))} 12:00:00`);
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
    let bytes = 0, queries = 0, status = 0;
    for (let i = 0; i < reps; i++) {
      sqlCount = 0;
      const r = await fn(i);
      times.push(r.ms); bytes = r.bytes; status = r.status;
      queries = Math.max(queries, sqlCount);
      assert.ok(r.status >= 200 && r.status < 300, `${name} rep${i} -> ${r.status} ${r.text.slice(0, 200)}`);
    }
    times.sort((a, b) => a - b);
    const row = {
      op: name, status, reps,
      p50: Math.round(pct(times, 50) * 10) / 10,
      p95: Math.round(pct(times, 95) * 10) / 10,
      max: Math.round(times[times.length - 1] * 10) / 10,
      kb: Math.round((bytes / 1024) * 10) / 10,
      sql: queries,
    };
    results.push(row);
    console.log(`PERF24 ${JSON.stringify(row)}`);
  }
  const get = (url: string) => () => call('GET', url);
  const month = iso(0).slice(0, 7);

  // old pages (baseline 2026-12-22: 25/113/38/27ms @3003 bookings)
  await measure('dashboard', get('/api/dashboard'));
  await measure('frontdesk-board', get('/api/frontdesk/board'));
  await measure('guests-list', get('/api/guests'));
  await measure('bookings-list', get('/api/reservations/bookings'));
  // new capabilities
  await measure('night-audit-review', get(`/api/night-audit/review?date=${iso(0)}`));
  await measure('night-audit-history', get('/api/night-audit/history'));
  await measure('handover-list', get('/api/shifts/full-handovers'));
  await measure('handover-preview', get(`/api/shifts/${openShiftId}/handover-preview`));
  await measure('shifts-list', get('/api/shifts'));
  await measure('owner-report-month', get(`/api/owner-reports?kind=month&month=${month}`));
  await measure('owner-report-year', get(`/api/owner-reports?kind=custom&start=${iso(-364)}&end=${iso(0)}`));
  await measure('owner-snapshots', get('/api/owner-reports/snapshots'));
  await measure('inventory-overview', get('/api/inventory/overview'));
  await measure('inventory-low-stock', get('/api/inventory/low-stock'));
  await measure('purchase-requests', get('/api/inventory/purchase-requests'));
  await measure('expenses-list', get('/api/expenses'));
  await measure('expenses-summary', get(`/api/expenses/summary?month=${month}`));
  await measure('reviews-list', get('/api/reviews'));
  await measure('reviews-pending', get('/api/reviews/pending'));
  await measure('whatsapp-queue', get('/api/whatsapp/queue'));
  await measure('whatsapp-templates', get('/api/whatsapp/templates'));
  await measure('seasonal-rates', get('/api/settings/seasonal-rates'));
  await measure('maintenance-tickets', get('/api/maintenance/tickets'));
  await measure('maintenance-summary', get('/api/maintenance/summary'));
  // writes (POS expense = the new fast path; night close on distinct past dates)
  const cat = cats[0];
  await measure('pos-expense-create', (i) => call('POST', '/api/expenses', {
    section: cat.section, categoryId: cat.id, amount: 55 + Math.abs(i), containerId: container,
    payee: `PERF24 POS ${i}-${Date.now()}`, expenseDate: iso(0), notes: 'PERF24', noReceiptReason: 'PERF24 قياس أداء بدون إيصال',
  }), 10);
  // Close today for real: seeded audits end yesterday and the open
  // shift (already preview-measured) must not hard-block the close.
  // Each rep deletes the close row first so it re-closes cleanly.
  db.prepare("UPDATE fd_shifts SET status='CLOSED' WHERE id=?").run(openShiftId);
  await measure('night-audit-close', () => {
    db.prepare('DELETE FROM night_audits WHERE property_id=1 AND audit_date=?').run(iso(0));
    return call('POST', '/api/night-audit/close', {
      date: iso(0), confirmations: { cashCounted: true, arrivalsReviewed: true, duesReviewed: true }, overrideReason: 'PERF24 قياس أداء إقفال',
    });
  }, 5);

  console.log(`PERF24_META ${JSON.stringify({ bootMs: Math.round(bootMs), seedMs: Math.round(seedMs), reps: REPS })}`);
  await new Promise<void>((r) => server.close(() => r()));
  db.prepare = origPrepare;
  closeDatabase();
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
});
