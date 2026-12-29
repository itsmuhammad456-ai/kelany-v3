import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Kelany 1 December tours migration (097): historical collected /
 * supplier-paid create no journal or container movement, open guest
 * and supplier dues are real, re-import never duplicates, later
 * collection/settlement post balanced journals once, and reception
 * never sees cost/profit/company due. Synthetic rows only.
 */

const dbPath = path.resolve(`./data/kelany-tours-k1-${Date.now()}.db`);
let server: http.Server;
let baseUrl: string;

async function api(urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) {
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
}
async function login(u: string): Promise<string> {
  const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
  assert.equal(r.status, 200, `login ${u}: ${JSON.stringify(r.json)}`);
  return String(r.json.token);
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
    if (fs.existsSync(dbPath + suffix)) {
      try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup race */ }
    }
  }
});

test('kelany1 tours migration: idempotent import, no historical journals, later collect/settle once', async () => {
  const db = getDb();
  const manager = await login('manager');
  const reception = await login('reception');

  const rows = [
    {
      tourDate: '2026-12-27', tourName: 'ابو سمبل شير', supplierName: 'حنا',
      guestName: 'نزيل تجريبي', roomNumber: '101',
      saleAmount: 1350, costAmount: 600, guestCollected: 1346.96, collectedCurrency: 'EGP',
      guestRemaining: 3.04, supplierPaid: 600, supplierRemaining: 0, employeeName: 'خالد'
    },
    {
      tourDate: '2026-12-29', tourName: '2 ابو سمبل شير', supplierName: 'عمار',
      guestName: 'عميل تجريبي', roomNumber: '',
      saleAmount: 4000, costAmount: 2000, guestCollected: 4000, collectedCurrency: 'EGP',
      guestRemaining: 0, supplierPaid: 0, supplierRemaining: 2000, employeeName: 'موظف غير موجود'
    }
  ];

  const journalsBefore = Number(((await db.prepare('SELECT COUNT(*) AS n FROM journal_entries').get()) as any).n);
  const boxesBefore = JSON.stringify(await db.prepare('SELECT id, current_balance FROM cash_boxes ORDER BY id').all());
  const containersBefore = JSON.stringify(await db.prepare('SELECT id, balance FROM cash_box_containers ORDER BY id').all());

  // Reception may not import.
  const forbidden = await api('/api/tours/import/kelany1', { method: 'POST', token: reception, body: { rows } });
  assert.equal(forbidden.status, 403, JSON.stringify(forbidden.json));

  const first = await api('/api/tours/import/kelany1', { method: 'POST', token: manager, body: { rows } });
  assert.equal(first.status, 201, JSON.stringify(first.json));
  assert.equal(first.json.imported, 2);
  assert.equal(first.json.skippedExisting, 0);
  assert.equal(first.json.totals.revenue, 5350);
  assert.equal(first.json.totals.profit, 2750);
  assert.equal(first.json.totals.guestDue, 3.04);
  assert.equal(first.json.totals.supplierDue, 2000);

  // Historical money: zero journals, zero container movement.
  assert.equal(Number(((await db.prepare('SELECT COUNT(*) AS n FROM journal_entries').get()) as any).n), journalsBefore);
  assert.equal(JSON.stringify(await db.prepare('SELECT id, current_balance FROM cash_boxes ORDER BY id').all()), boxesBefore);
  assert.equal(JSON.stringify(await db.prepare('SELECT id, balance FROM cash_box_containers ORDER BY id').all()), containersBefore);

  // Re-import is a no-op.
  const second = await api('/api/tours/import/kelany1', { method: 'POST', token: manager, body: { rows } });
  assert.equal(second.status, 201, JSON.stringify(second.json));
  assert.equal(second.json.imported, 0);
  assert.equal(second.json.skippedExisting, 2);
  assert.equal(Number(((await db.prepare("SELECT COUNT(*) AS n FROM tour_bookings WHERE source_system = 'KELANY1'").get()) as any).n), 2);

  // Overview December: exact numbers, migrated label, guest due.
  const overview = await api('/api/tours/overview?from=2026-12-01&to=2026-12-31', { token: manager });
  assert.equal(overview.status, 200, JSON.stringify(overview.json));
  assert.equal(overview.json.kpis.periodBookings, 2);
  assert.equal(overview.json.kpis.periodRevenue, 5350);
  assert.equal(overview.json.kpis.periodProfit, 2750);
  assert.equal(overview.json.kpis.periodGuestDue, 3.04);
  assert.equal(overview.json.kpis.openDue, 2000);
  const migrated = (overview.json.rows as any[]).filter((r) => r.sourceLabel === 'مرحّلة من كيلاني 1');
  assert.equal(migrated.length, 2);
  const dueRow = migrated.find((r) => r.guestDue === 3.04);
  assert.ok(dueRow);
  assert.equal(dueRow.collected, 1346.96);
  assert.equal(dueRow.adults, 0, 'participant count never invented');

  // Reception: no cost/profit/company due, guest due visible.
  const recOverview = await api('/api/tours/overview?from=2026-12-01&to=2026-12-31', { token: reception });
  assert.equal(recOverview.status, 200);
  assert.equal(recOverview.json.kpis.periodProfit, null);
  assert.equal(recOverview.json.kpis.openDue, null);
  const recRow = (recOverview.json.rows as any[]).find((r) => r.id === dueRow.id);
  assert.equal(recRow.totalCost, null);
  assert.equal(recRow.due, null);
  assert.equal(recRow.historicalSupplierPaid, null);
  assert.equal(recRow.guestDue, 3.04);

  // Later collection of the 3.04: journal + container, exactly once.
  const egpContainers = await api('/api/cash/containers/picker', { token: manager });
  const egpCash = (egpContainers.json.containers as any[]).find((c) => c.currency === 'EGP' && c.kind === 'CASH');
  assert.ok(egpCash);
  const over = await api(`/api/tours/bookings/${dueRow.id}/collect-migrated-due`, {
    method: 'POST', token: manager, body: { amount: 4, containerId: egpCash.id }
  });
  assert.equal(over.status, 409, JSON.stringify(over.json));
  const collect = await api(`/api/tours/bookings/${dueRow.id}/collect-migrated-due`, {
    method: 'POST', token: manager, body: { amount: 3.04, containerId: egpCash.id }
  });
  assert.equal(collect.status, 201, JSON.stringify(collect.json));
  assert.equal(collect.json.guestDueAfter, 0);
  const je = await db.prepare('SELECT * FROM journal_entries WHERE id = ?').get(Number(collect.json.journalEntryId)) as any;
  assert.ok(je);
  const lines = (await db.prepare('SELECT debit, credit FROM journal_lines WHERE journal_entry_id = ?').all(Number(je.id))) as any[];
  assert.equal(lines.reduce((s, l) => s + Number(l.debit), 0), 3.04);
  assert.equal(lines.reduce((s, l) => s + Number(l.credit), 0), 3.04);
  const again = await api(`/api/tours/bookings/${dueRow.id}/collect-migrated-due`, {
    method: 'POST', token: manager, body: { amount: 3.04, containerId: egpCash.id }
  });
  assert.equal(again.status, 409, 'second collection of the same due refuses');

  // Later supplier settlement of the open 2000 through the normal path.
  // The migrated due is paid from real Kelany-3 cash: fund the tours
  // portion first (opening test cash), exactly as a transfer would.
  const toursBox = await db.prepare("SELECT id FROM cash_boxes WHERE code = 'CB-TOURS'").get() as any;
  await db.prepare('UPDATE cash_box_containers SET balance = balance + 5000 WHERE container_id = ? AND cash_box_id = ?').run(egpCash.id, toursBox.id);
  await db.prepare('UPDATE cash_boxes SET current_balance = current_balance + 5000 WHERE id = ?').run(toursBox.id);
  const openRow = migrated.find((r) => r.due === 2000);
  assert.ok(openRow);
  const settle = await api('/api/tours/settlements', {
    method: 'POST', token: manager,
    body: { supplierId: openRow.supplierId, tourBookingId: openRow.id, amount: 2000, containerId: egpCash.id }
  });
  assert.equal(settle.status, 201, JSON.stringify(settle.json));
  const after = await api('/api/tours/overview?from=2026-12-01&to=2026-12-31', { token: manager });
  assert.equal(after.json.kpis.openDue, 0);
  assert.equal(after.json.kpis.periodGuestDue, 0);

  // Profit report GL cross-check stays exact despite migrated history.
  const report = await api('/api/tours/profit-report?from=2026-12-01&to=2026-12-31', { token: manager });
  assert.equal(report.status, 200, JSON.stringify(report.json));
  assert.equal(report.json.totals.revenue, 5350);
  assert.equal(report.json.totals.profit, 2750);
  assert.equal(report.json.glCheck.revenueDiff, 0);
  assert.equal(report.json.glCheck.settledDiff, 0);

  // Migrated rows cannot be cancelled away; a native labelled booking can.
  const cancelMigrated = await api(`/api/tours/bookings/${dueRow.id}/cancel`, {
    method: 'POST', token: manager, body: { reason: 'تجربة إلغاء' }
  });
  assert.equal(cancelMigrated.status, 409, JSON.stringify(cancelMigrated.json));
  const catalog = await api('/api/tours', { token: manager });
  const seedTour = (catalog.json.tours as any[]).find((x) => Number(x.adult_price) > 0);
  assert.ok(seedTour);
  const native = await api('/api/tours/bookings', {
    method: 'POST', token: manager,
    body: { tourId: seedTour.id, tourDate: '2026-12-30', customerName: 'تجريبي معلّم', adults: 1, children: 0, billingMode: 'DIRECT_PAYMENT', containerId: egpCash.id }
  });
  assert.equal(native.status, 201, JSON.stringify(native.json));
  const cancelled = await api(`/api/tours/bookings/${native.json.tourBookingId}/cancel`, {
    method: 'POST', token: manager, body: { reason: 'تنظيف حجز تجريبي معلّم' }
  });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
  const finalOverview = await api('/api/tours/overview?from=2026-12-01&to=2026-12-31', { token: manager });
  assert.equal(finalOverview.json.kpis.periodBookings, 2, 'cancelled native booking leaves period numbers');
  assert.equal(finalOverview.json.kpis.periodRevenue, 5350);
});
