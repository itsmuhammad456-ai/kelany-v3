import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb as getSqliteDb } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import {
  getBookingFinancialSummary,
  getBookingFinancialSummaries,
  getReceivablesBase
} from '../server/services/reservationService.ts';
import { getExchangeRate } from '../server/services/fxService.ts';

/**
 * Speed batch B (2026-12-22) — Muhammad: «سيستم سريع جدا جدا جدا».
 * Dashboard/board receivables = one SQL aggregate; bookings = true
 * server pagination (25/page) + batched enrichment; guests search/
 * filter/counts in SQL; home badges merged into /api/dashboard;
 * FX served from the stored-rate cache within its TTL.
 * Money rules unchanged: approved only, pending never collected,
 * tentative out of receivables, FX never 1:1. Synthetic data only.
 */

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-speed-b-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ }
      }
    }
  };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close };
}

function makeApi(baseUrl: string) {
  return async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, any> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}`);
  return String(res.json.token);
}

const today = new Date().toISOString().slice(0, 10);
const addDays = (n: number) => {
  const d = new Date(today + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

test('speed B: batched financials + SQL receivables equal the per-booking summary', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const db = getSqliteDb();
    const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
    const mgrId = Number((db.prepare("SELECT id FROM users WHERE username = 'manager'").get() as { id: number }).id);
    const room = db.prepare('SELECT id, room_type_id FROM rooms ORDER BY id LIMIT 1').get() as { id: number; room_type_id: number };
    const cashBox = Number((db.prepare('SELECT id FROM cash_boxes ORDER BY id LIMIT 1').get() as { id: number }).id);

    // 60 synthetic bookings: settled / owing / pending-covered /
    // percent-discount / tentative (excluded from receivables).
    const bookingIds: number[] = [];
    for (let i = 1; i <= 60; i++) {
      const gid = Number(db.prepare(
        `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, phone, created_by)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(pid, `GST-SB-${i}`, `Speed Guest ${i}`, `نزيل سرعة ${i}`, `0101111${String(i).padStart(4, '0')}`, mgrId).lastInsertRowid);
      const status = i % 10 === 0 ? 'TENTATIVE' : i % 3 === 0 ? 'CHECKED_IN' : i % 3 === 1 ? 'CONFIRMED' : 'CHECKED_OUT';
      const discount = i % 5 === 0 ? ['PERCENT', 10] : ['NONE', 0];
      const bid = Number(db.prepare(
        `INSERT INTO bookings (property_id, booking_number, primary_guest_id, booking_source_id, status, currency, collection_mode, discount_type, discount_value, created_by)
         VALUES (?, ?, ?, 1, ?, 'EGP', 'PROPERTY_COLLECTED', ?, ?, ?)`
      ).run(pid, `BK-SB-${i}`, gid, status, discount[0], discount[1], mgrId).lastInsertRowid);
      bookingIds.push(bid);
      const sid = Number(db.prepare(
        `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date, adults, nightly_rate, subtotal_room, total_room_amount, status, collection_mode, base_nightly_rate)
         VALUES (?, ?, ?, ?, ?, ?, ?, 2, 1000, 2000, 2000, ?, 'PROPERTY_COLLECTED', 1000)`
      ).run(pid, bid, `ST-SB-${i}`, room.id, room.room_type_id, addDays(-1), addDays(1), status).lastInsertRowid);
      if (status === 'CHECKED_IN' || status === 'CHECKED_OUT') {
        db.prepare(
          `INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, description, total_amount, charge_date, status, created_by)
           VALUES (?, ?, ?, ?, 'ROOM', 'إقامة', 2000, ?, 'POSTED', ?)`
        ).run(pid, bid, sid, gid, today, mgrId);
      }
      const paid = i % 4 === 0 ? 2000 : i % 4 === 1 ? 500 : 0;
      if (paid > 0) {
        db.prepare(
          `INSERT INTO payments (property_id, payment_number, booking_id, guest_id, cash_box_id, payment_method, amount, currency, status, recorded_by, amount_booking_currency, booking_currency)
           VALUES (?, ?, ?, ?, ?, 'CASH', ?, 'EGP', 'APPROVED', ?, ?, 'EGP')`
        ).run(pid, `PAY-SB-${i}`, bid, gid, cashBox, paid, mgrId, paid);
      }
      if (i % 4 === 2) {
        // Pending only: guestDue drops, official due does not.
        db.prepare(
          `INSERT INTO payments (property_id, payment_number, booking_id, guest_id, cash_box_id, payment_method, amount, currency, status, recorded_by, amount_booking_currency, booking_currency)
           VALUES (?, ?, ?, ?, ?, 'CASH', 700, 'EGP', 'PENDING_APPROVAL', ?, 700, 'EGP')`
        ).run(pid, `PAY-SBP-${i}`, bid, gid, cashBox, mgrId);
      }
    }

    const adb = getDb();
    const batch = await getBookingFinancialSummaries(adb, bookingIds);
    let expectedReceivables = 0;
    const allBookings = db.prepare('SELECT id, status FROM bookings WHERE property_id = ?').all(pid) as Array<{ id: number; status: string }>;
    for (const b of allBookings) {
      const single = await getBookingFinancialSummary(adb, b.id);
      if (bookingIds.includes(b.id)) {
        const batched = batch.get(b.id);
        assert.ok(batched, `batch missing booking ${b.id}`);
        assert.equal(batched.balanceDue, single.balanceDue, `balanceDue booking ${b.id}`);
        assert.equal(batched.guestDue, single.guestDue, `guestDue booking ${b.id}`);
        assert.equal(batched.totalAmount, single.totalAmount, `totalAmount booking ${b.id}`);
        assert.equal(batched.netCollected, single.netCollected, `netCollected booking ${b.id}`);
        assert.equal(batched.pendingApprovalAmount, single.pendingApprovalAmount, `pending booking ${b.id}`);
      }
      if (b.status !== 'TENTATIVE') expectedReceivables += Math.max(0, single.balanceDue);
    }
    expectedReceivables = Math.round(expectedReceivables * 100) / 100;

    const recv = await getReceivablesBase(adb, pid);
    assert.equal(recv.total, expectedReceivables, 'SQL receivables == per-booking loop');

    const dash = await api('/api/dashboard', { token: mgr });
    assert.equal(dash.status, 200);
    assert.equal(dash.json.receivables, expectedReceivables, 'dashboard receivables');
    assert.ok(dash.json.homeBadges, 'homeBadges merged into dashboard');
    assert.equal(dash.json.homeBadges.guestsCount, Number((db.prepare('SELECT COUNT(*) c FROM guests WHERE property_id = ? AND merged_into_guest_id IS NULL').get(pid) as { c: number }).c));
    assert.equal(dash.json.homeBadges.employeesCount, Number((db.prepare('SELECT COUNT(*) c FROM employees WHERE property_id = ?').get(pid) as { c: number }).c));
    assert.equal(dash.json.homeBadges.usersCount, Number((db.prepare('SELECT COUNT(*) c FROM users WHERE property_id = ?').get(pid) as { c: number }).c));

    const board = await api('/api/frontdesk/board', { token: mgr });
    assert.equal(board.status, 200);
    assert.equal(board.json.kpis.receivablesBase, expectedReceivables, 'board receivables == dashboard');
    assert.ok(board.json.checkedOutWithBalance.length <= 20);

    // True pagination: default 25, pages disjoint, honest total.
    const page1 = await api('/api/reservations/bookings', { token: mgr });
    assert.equal(page1.status, 200);
    assert.equal(page1.json.bookings.length, 25, 'default page is 25 enriched bookings');
    assert.equal(page1.json.total, allBookings.length);
    assert.equal(page1.json.summaryCounts.ALL, allBookings.length);
    const page2 = await api('/api/reservations/bookings?page=2&perPage=25', { token: mgr });
    const ids1 = new Set(page1.json.bookings.map((b: any) => b.id));
    assert.ok(page2.json.bookings.every((b: any) => !ids1.has(b.id)), 'pages are disjoint');
    // Payment filter + due sort run server-side.
    const due = await api('/api/reservations/bookings?payment=DUE&sort=due_desc&perPage=25', { token: mgr });
    assert.equal(due.status, 200);
    assert.ok(due.json.total > 0);
    assert.ok(due.json.bookings.every((b: any) => b.financials.guestDue > 0.01), 'DUE filter: guest still owes');
    const dues = due.json.bookings.map((b: any) => b.financials.guestDue);
    assert.deepEqual(dues, [...dues].sort((a: number, b: number) => b - a), 'due_desc order');
    const current = await api('/api/reservations/bookings?summary=CURRENT&perPage=100', { token: mgr });
    assert.equal(current.json.total, page1.json.summaryCounts.CURRENT, 'summary filter total == summary count');
  } finally {
    await close();
  }
});

test('speed B: guests search/filter/counts in SQL keep Arabic + phone semantics', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const db = getSqliteDb();
    const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
    const mgrId = Number((db.prepare("SELECT id FROM users WHERE username = 'manager'").get() as { id: number }).id);
    for (let i = 1; i <= 40; i++) {
      db.prepare(
        `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, id_number, phone, vip_level, is_blacklisted, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        pid, `GST-SG-${i}`, `Speed Guest ${i}`,
        i === 1 ? 'فاطمة الزهراء' : `نزيل بحث ${i}`,
        `2990101${String(i).padStart(7, '0')}`,
        i === 1 ? '+201012345678' : `0102222${String(i).padStart(4, '0')}`,
        i % 10 === 0 ? 'VIP' : 'STANDARD', i % 20 === 0 ? 1 : 0, mgrId
      );
    }
    // ة typed as ه still finds her; +20 phone found by local form.
    const byName = await api(`/api/guests?q=${encodeURIComponent('فاطمه الزهراء')}`, { token: mgr });
    assert.equal(byName.status, 200);
    assert.equal(byName.json.total, 1);
    assert.equal(byName.json.guests[0].full_name_ar, 'فاطمة الزهراء');
    const byPhone = await api('/api/guests?q=01012345678', { token: mgr });
    assert.equal(byPhone.json.total, 1, 'canonical phone search');
    const vip = await api('/api/guests?vip=1&perPage=100', { token: mgr });
    assert.equal(vip.json.total, vip.json.counts.vip, 'vip filter total == chip count');
    assert.ok(vip.json.guests.every((g: any) => g.vip_level && g.vip_level !== 'STANDARD'));
    const page2 = await api('/api/guests?page=2&perPage=25', { token: mgr });
    assert.equal(page2.json.page, 2);
    assert.ok(page2.json.guests.length > 0 && page2.json.guests.length <= 25);
  } finally {
    await close();
  }
});

test('speed B: FX cache — fresh stored rate needs no network, stale falls back', async () => {
  const { close } = await bootFresh();
  const realFetch = globalThis.fetch;
  try {
    const db = getSqliteDb();
    const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
    const adb = getDb();
    // Fresh stored rate (5 minutes old): served from cache, no fetch.
    db.prepare(
      `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual)
       VALUES (?, 'USD', 'EGP', 50, 'test', ?, 0)`
    ).run(pid, new Date(Date.now() - 5 * 60000).toISOString());
    let fetchCalls = 0;
    globalThis.fetch = (async () => { fetchCalls += 1; throw new Error('offline'); }) as typeof fetch;
    const cached = await getExchangeRate(adb, pid, 'USD', 'EGP');
    assert.equal(cached.rate, 50);
    assert.equal(cached.stale, false);
    assert.equal(fetchCalls, 0, 'fresh cache must not hit the network');

    // Old stored rate + network down: stale fallback, never a guess.
    db.prepare(
      `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual)
       VALUES (?, 'EUR', 'EGP', 55, 'test', ?, 0)`
    ).run(pid, new Date(Date.now() - 72 * 3600000).toISOString());
    const stale = await getExchangeRate(adb, pid, 'EUR', 'EGP');
    assert.equal(stale.rate, 55);
    assert.equal(stale.stale, true);
    assert.ok(fetchCalls > 0, 'expired cache tries a live refresh first');
  } finally {
    globalThis.fetch = realFetch;
    await close();
  }
});
