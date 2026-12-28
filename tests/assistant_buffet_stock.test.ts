import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

/**
 * AI Assistant — Buffet & stock (Wave 1, item 8). Read-only answers from
 * the SAME live sources the Buffet page uses (/api/fb/manager + /fb/manage).
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 *
 * Each answer is checked against the DIRECT source that owns the number:
 * - Sales today: /api/fb/manager (sales net of tax, cost, profit,
 *   discounts, orders count) + the planted orders themselves.
 * - Low stock: stock_balances + inventory_items (quantity <= reorder
 *   level) with the /fb/manager purchase-list math (target = max(2x
 *   reorder, forecast), packs where bought so, est. cost for whole
 *   packs) + zero-serving menu items (same stock_available math as
 *   /fb/manage) + tomorrow's forecast from the seed stays.
 * - Top sellers: pos_order_lines + pos_orders (all time, or today).
 * - Open invoices: open ROOM_CHARGE orders with per-order remaining =
 *   total − APPROVED per-order payments; headline guest due is the
 *   folio-capped total (openRoomBuffetDue logic).
 * - Recipe cost: recipe_ingredients × inventory avg_cost + /fb/manage
 *   margin + stock_available math.
 * - Staff accounts: STAFF orders (CHARGED_TO_ROOM) − staff_buffet_payments.
 *
 * Seed facts documented here:
 * - Seed warehouses WH-FB + WH-FRIDGE (FB dept); seed inventory items
 *   are all above reorder level EXCEPT 'كانز مشروب غازي' (qty 0,
 *   reorder 24, pack 24, avg cost 15) → the only low item in a fresh
 *   seed: target 48, to buy 48, 2 packs, est. cost 720.
 * - Seed menu items all have servings > 0 in a fresh seed (no
 *   zero-serving items); NON_STOCK items never run out.
 * - Seed stays covering tomorrow: stay1 (101, 2 adults) + stay2 (202,
 *   2 adults) → forecast covers 4, rooms 2. No seed pos_orders, so the
 *   top recipe item is empty and no forecast quantity is added.
 * - Seed bookings: BK-2026-0001 (room 101, CHECKED_IN, folio ROOM
 *   5400 posted, pending payment 2000 → guestDue 3400), BK-2026-0003
 *   (room 201, CHECKED_IN, folio ROOM 5200 → guestDue 5200).
 * - Seed recipe: شاي حليب = شاي أسود 5 جرام (0.40) + لبن بودرة 15
 *   جرام (0.90) + سكر 10 جرام (0.05) = 16.00، ربح 9.00، هامش 36%،
 *   متاح 166 حصة (280 / 166 / 920).
 * - Seed employees' salaries (9500/7800/8500/7500) must NEVER appear
 *   in any answer.
 * - Seed users: manager = طارق منصور (HOTEL_MANAGER, fb.view +
 *   accounting.view), reception = عمر خالد (RECEPTIONIST, fb.view,
 *   no accounting.view), accountant (accounting.view, NO fb.view),
 *   housekeeping (no fb.view), buffet = منى علي (BUFFET_STAFF,
 *   fb.view).
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-assistant-buffet-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  const { setupWebSocket } = await import('../server/ws.ts');
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try {
          fs.unlinkSync(dbPath + suffix);
        } catch {
          // ignore cleanup race
        }
      }
    }
  };
  return { baseUrl, close };
}

function makeApi(baseUrl: string) {
  return async (
    urlPath: string,
    options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
  ) => {
    const headers: Record<string, string> = { ...(options.headers || {}) };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, any> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

function addDaysISO(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function money(n: number, currency = 'EGP'): string {
  return `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

type AskResult = {
  ok: boolean;
  intent: string;
  answer: string;
  sources: string[];
  refused: boolean;
  at: string;
  rich: any;
};

async function ask(api: ReturnType<typeof makeApi>, token: string, question: string): Promise<AskResult> {
  const res = await api('/api/assistant/ask', { method: 'POST', token, body: { question } });
  assert.equal(res.status, 200, `ASK failed for "${question}": ${JSON.stringify(res.json)}`);
  assert.equal(res.json.ok, true);
  assert.equal(typeof res.json.intent, 'string');
  assert.equal(typeof res.json.answer, 'string');
  assert.ok(Array.isArray(res.json.sources));
  assert.equal(typeof res.json.refused, 'boolean');
  assert.equal(typeof res.json.at, 'string');
  return res.json as AskResult;
}

async function loginAll(api: ReturnType<typeof makeApi>) {
  return {
    mgr: await loginAs(api, 'manager'),
    rec: await loginAs(api, 'reception'),
    acc: await loginAs(api, 'accountant'),
    hk: await loginAs(api, 'housekeeping'),
    buffet: await loginAs(api, 'buffet')
  };
}

type Db = ReturnType<typeof getDb>;

function userId(db: Db, username: string): number {
  const row = db.prepare(`SELECT id FROM users WHERE username = ?`).get(username) as { id: number };
  assert.ok(row, `User ${username} must exist`);
  return Number(row.id);
}

function employeeId(db: Db, code: string): number {
  const row = db.prepare(`SELECT id FROM employees WHERE employee_code = ?`).get(code) as { id: number };
  assert.ok(row, `Employee ${code} must exist`);
  return Number(row.id);
}

function warehouseId(db: Db, code: string): number {
  const row = db.prepare(`SELECT id FROM warehouses WHERE property_id = 1 AND code = ?`).get(code) as { id: number };
  assert.ok(row, `Warehouse ${code} must exist`);
  return Number(row.id);
}

function menuItemId(db: Db, code: string): number {
  const row = db.prepare(`SELECT id FROM menu_items WHERE property_id = 1 AND code = ?`).get(code) as { id: number };
  assert.ok(row, `Menu item ${code} must exist`);
  return Number(row.id);
}

function inventoryItemId(db: Db, sku: string): number {
  const row = db.prepare(`SELECT id FROM inventory_items WHERE property_id = 1 AND sku = ?`).get(sku) as { id: number };
  assert.ok(row, `Inventory item ${sku} must exist`);
  return Number(row.id);
}

function bookingId(db: Db, number: string): number {
  const row = db.prepare(`SELECT id FROM bookings WHERE property_id = 1 AND booking_number = ?`).get(number) as { id: number };
  assert.ok(row, `Booking ${number} must exist`);
  return Number(row.id);
}

function stayId(db: Db, bookingNumber: string): number {
  const row = db
    .prepare(`SELECT s.id FROM stays s JOIN bookings b ON b.id = s.booking_id WHERE b.booking_number = ?`)
    .get(bookingNumber) as { id: number };
  assert.ok(row, `Stay for ${bookingNumber} must exist`);
  return Number(row.id);
}

function guestId(db: Db, bookingNumber: string): number {
  const row = db
    .prepare(`SELECT primary_guest_id AS id FROM bookings WHERE booking_number = ?`)
    .get(bookingNumber) as { id: number };
  return Number(row.id);
}

function cashBoxId(db: Db, code: string): number {
  const row = db.prepare(`SELECT id FROM cash_boxes WHERE property_id = 1 AND code = ?`).get(code) as { id: number };
  assert.ok(row, `Cash box ${code} must exist`);
  return Number(row.id);
}

function firstMenuCategoryId(db: Db): number {
  const row = db.prepare(`SELECT id FROM menu_categories WHERE property_id = 1 ORDER BY id ASC LIMIT 1`).get() as { id: number };
  return Number(row.id);
}

let plantN = 0;
function nextN(): number {
  plantN += 1;
  return plantN;
}

/** Plant an inventory item + its stock balance in one FB warehouse. */
function plantInventoryItem(
  db: Db,
  opts: {
    sku: string;
    nameAr: string;
    uom: string;
    reorder: number;
    avgCost: number;
    packSize?: number;
    packUnit?: string;
    qty: number;
    warehouseCode?: string;
  }
): number {
  const id = Number(
    db
      .prepare(
        `INSERT INTO inventory_items (property_id, sku, barcode, name_ar, name_en, category_id, uom, reorder_level, avg_cost, pack_size, pack_unit)
         VALUES (1, ?, '', ?, ?, NULL, ?, ?, ?, ?, ?)`
      )
      .run(opts.sku, opts.nameAr, opts.nameAr, opts.uom, opts.reorder, opts.avgCost, opts.packSize ?? 1, opts.packUnit ?? '').lastInsertRowid
  );
  db.prepare(
    `INSERT INTO stock_balances (property_id, warehouse_id, item_id, quantity, avg_cost) VALUES (1, ?, ?, ?, ?)`
  ).run(warehouseId(db, opts.warehouseCode || 'WH-FB'), id, opts.qty, opts.avgCost);
  return id;
}

function plantMenuItem(
  db: Db,
  opts: {
    code: string;
    nameAr: string;
    salePrice: number;
    costPrice: number;
    itemType: 'RECIPE' | 'STOCK' | 'NON_STOCK';
    inventoryItemId?: number | null;
    stockQtyPerSale?: number;
  }
): number {
  return Number(
    db
      .prepare(
        `INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type, inventory_item_id, stock_qty_per_sale)
         VALUES (1, ?, ?, ?, ?, 'ALL', ?, ?, ?, ?, ?, ?)`
      )
      .run(
        firstMenuCategoryId(db),
        opts.code,
        opts.nameAr,
        opts.nameAr,
        opts.salePrice,
        opts.costPrice,
        warehouseId(db, 'WH-FB'),
        opts.itemType,
        opts.inventoryItemId ?? null,
        opts.stockQtyPerSale ?? 1
      ).lastInsertRowid
  );
}

function plantRecipeIngredient(db: Db, menuItemId: number, inventoryItemId: number, qty: number): void {
  db.prepare(`INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, ?)`).run(
    menuItemId,
    inventoryItemId,
    qty
  );
}

function plantOrder(
  db: Db,
  opts: {
    number: string;
    orderType: 'ROOM_CHARGE' | 'WALK_IN' | 'BUFFET_EXTRA';
    buyerType: 'GUEST' | 'STAFF' | 'WALK_IN';
    bookingId?: number | null;
    stayId?: number | null;
    guestId?: number | null;
    staffEmployeeId?: number | null;
    creditCustomerId?: number | null;
    paymentStatus: 'CHARGED_TO_ROOM' | 'PAID_DIRECT' | 'PENDING_APPROVAL' | 'VOIDED';
    subtotal: number;
    discount?: number;
    tax?: number;
    total: number;
    totalCost: number;
    isArchived?: boolean;
    createdAt?: string;
  }
): number {
  return Number(
    db
      .prepare(
        `INSERT INTO pos_orders (property_id, order_number, order_type, booking_id, stay_id, guest_id, buyer_type,
           staff_employee_id, credit_customer_id, payment_status, subtotal, discount_amount, tax_amount,
           total_amount, total_cost, is_archived, created_by, created_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        opts.number,
        opts.orderType,
        opts.bookingId ?? null,
        opts.stayId ?? null,
        opts.guestId ?? null,
        opts.buyerType,
        opts.staffEmployeeId ?? null,
        opts.creditCustomerId ?? null,
        opts.paymentStatus,
        opts.subtotal,
        opts.discount ?? 0,
        opts.tax ?? 0,
        opts.total,
        opts.totalCost,
        opts.isArchived ? 1 : 0,
        userId(db, 'manager'),
        opts.createdAt ?? new Date().toISOString().replace('T', ' ').slice(0, 19)
      ).lastInsertRowid
  );
}

function plantOrderLine(db: Db, orderId: number, menuItemId: number, qty: number, unitPrice: number, unitCost: number): void {
  db.prepare(
    `INSERT INTO pos_order_lines (pos_order_id, menu_item_id, quantity, unit_price, unit_cost, line_total) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(orderId, menuItemId, qty, unitPrice, unitCost, qty * unitPrice);
}

/** APPROVED per-order payment (migration 017) — reduces the order's remaining. */
function plantOrderPayment(db: Db, opts: { number: string; orderId: number; bookingId: number; stayId: number; amount: number }): void {
  db.prepare(
    `INSERT INTO payments (property_id, payment_number, direction, booking_id, stay_id, guest_id, cash_box_id,
       payment_method, amount, currency, amount_booking_currency, original_amount, status, gateway_status,
       pos_order_id, notes, recorded_by)
     VALUES (1, ?, 'INBOUND', ?, ?, ?, ?, 'CASH', ?, 'EGP', ?, ?, 'APPROVED', 'NOT_APPLICABLE', ?, '', ?)`
  ).run(
    opts.number,
    opts.bookingId,
    opts.stayId,
    guestId(db, 'BK-2026-0003'),
    cashBoxId(db, 'CB-FD'),
    opts.amount,
    opts.amount,
    opts.amount,
    opts.orderId,
    userId(db, 'manager')
  );
}

function plantStaffPayment(db: Db, employeeId: number, amount: number, method = 'CASH'): void {
  db.prepare(
    `INSERT INTO staff_buffet_payments (property_id, employee_id, amount, payment_method, created_by) VALUES (1, ?, ?, ?, ?)`
  ).run(employeeId, amount, method, userId(db, 'manager'));
}

function plantCreditCustomer(db: Db, nameAr: string): number {
  return Number(
    db
      .prepare(`INSERT INTO fb_credit_customers (property_id, name_ar, status, opened_by) VALUES (1, ?, 'OPEN', ?)`)
      .run(nameAr, userId(db, 'manager')).lastInsertRowid
  );
}

function plantCreditPayment(db: Db, customerId: number, amount: number, method = 'CASH'): void {
  db.prepare(
    `INSERT INTO fb_credit_payments (property_id, customer_id, amount, payment_method, created_by) VALUES (1, ?, ?, ?, ?)`
  ).run(customerId, amount, method, userId(db, 'manager'));
}

function assertNoSalaries(answer: string, label: string): void {
  // Seed salaries 9500/7800/8500/7500 must never appear in an answer.
  for (const s of ['9,500', '7,800', '8,500', '7,500']) {
    assert.ok(!answer.includes(s), `${label}: salary ${s} leaked into answer: ${answer}`);
  }
}

function byName(arr: any[], nameAr: string): any {
  const row = arr.find((r) => r.nameAr === nameAr);
  assert.ok(row, `Row ${nameAr} must exist in ${JSON.stringify(arr.map((r) => r.nameAr))}`);
  return row;
}

function byNumber(arr: any[], orderNumber: string): any {
  const row = arr.find((r) => r.orderNumber === orderNumber);
  assert.ok(row, `Order ${orderNumber} must exist`);
  return row;
}

test('low stock — planted items with exact purchase numbers + seed soda can + forecast', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const today = todayISO();
    const tomorrow = addDaysISO(today, 1);

    const sugar = plantInventoryItem(db, {
      sku: 'FBTEST-SUGAR', nameAr: 'سكر ناعم', uom: 'كجم', reorder: 10, avgCost: 20,
      packSize: 5, packUnit: 'كيس', qty: 3
    });
    plantInventoryItem(db, {
      sku: 'FBTEST-RICE', nameAr: 'أرز اختبار', uom: 'كجم', reorder: 10, avgCost: 30,
      packSize: 1, qty: 0
    });
    const cola = plantInventoryItem(db, {
      sku: 'FBTEST-COLA', nameAr: 'كولا اختبار', uom: 'علبة', reorder: 5, avgCost: 12,
      packSize: 1, qty: 0
    });
    // Zero-serving menu items: STOCK with 0 stock + RECIPE whose
    // ingredient only covers floor(3/5) = 0 servings.
    plantMenuItem(db, {
      code: 'FBTEST-COLA', nameAr: 'عصير كولا', salePrice: 15, costPrice: 12,
      itemType: 'STOCK', inventoryItemId: cola, stockQtyPerSale: 1
    });
    const sandwich = plantMenuItem(db, {
      code: 'FBTEST-SAND', nameAr: 'سندوتش سكر', salePrice: 40, costPrice: 20, itemType: 'RECIPE'
    });
    plantRecipeIngredient(db, sandwich, sugar, 5);

    const r = await ask(api, mgr, 'إيه اللي ناقص في البوفيه؟');
    assert.equal(r.intent, 'fb_low_stock');
    assert.equal(r.refused, false);
    assert.equal(r.rich.summary.lowCount, 4);
    assert.equal(r.rich.lowStock.length, 4);

    const soda = byName(r.rich.lowStock, 'كانز مشروب غازي');
    assert.equal(soda.totalQty, 0);
    assert.equal(soda.toBuy, 48);
    assert.equal(soda.packsToBuy, 2);
    assert.equal(soda.estCost, 720);
    const sugarRow = byName(r.rich.lowStock, 'سكر ناعم');
    assert.equal(sugarRow.totalQty, 3);
    assert.equal(sugarRow.toBuy, 17);
    assert.equal(sugarRow.packsToBuy, 4);
    assert.equal(sugarRow.estCost, 400);
    const riceRow = byName(r.rich.lowStock, 'أرز اختبار');
    assert.equal(riceRow.totalQty, 0);
    assert.equal(riceRow.toBuy, 20);
    assert.equal(riceRow.packsToBuy, 0);
    assert.equal(riceRow.estCost, 600);
    const colaRow = byName(r.rich.lowStock, 'كولا اختبار');
    assert.equal(colaRow.totalQty, 0);
    assert.equal(colaRow.toBuy, 10);
    assert.equal(colaRow.estCost, 120);

    assert.equal(r.rich.zeroServing.length, 2);
    assert.ok(r.rich.zeroServing.some((z: any) => z.nameAr === 'عصير كولا'));
    assert.ok(r.rich.zeroServing.some((z: any) => z.nameAr === 'سندوتش سكر'));

    // Tomorrow's forecast from the seed stays (101 + 202, 2 adults each).
    assert.equal(r.rich.forecast.date, tomorrow);
    assert.equal(r.rich.forecast.covers, 4);
    assert.equal(r.rich.forecast.rooms, 2);

    assert.ok(r.answer.includes('كانز مشروب غازي'), r.answer);
    assert.ok(r.answer.includes('سكر ناعم'), r.answer);
    assert.ok(r.answer.includes('أرز اختبار'), r.answer);
    assert.ok(r.answer.includes('عصير كولا'), r.answer);
    assert.ok(r.answer.includes('سندوتش سكر'), r.answer);
    assert.ok(r.answer.includes('4 فرد في 2 غرفة'), r.answer);
    assertNoSalaries(r.answer, 'low stock');

    // Receptionist: quantities and packs only — no purchase-cost words.
    const { rec } = await loginAll(api);
    const rr = await ask(api, rec, 'إيه اللي ناقص في البوفيه؟');
    assert.equal(rr.intent, 'fb_low_stock');
    assert.equal(rr.refused, false);
    assert.equal(rr.rich.canSeeProfit, false);
    assert.ok(rr.answer.includes('سكر ناعم'), rr.answer);
    assert.ok(!rr.answer.includes('التكلفة'), `Receptionist must NOT see cost: ${rr.answer}`);
    assert.ok(!rr.answer.includes('الربح'), `Receptionist must NOT see profit: ${rr.answer}`);
    assertNoSalaries(rr.answer, 'low stock reception');
  } finally {
    await close();
  }
});

test('low stock — clean state: only the seed soda can is low', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'إيه اللي ناقص في البوفيه؟');
    assert.equal(r.intent, 'fb_low_stock');
    assert.equal(r.refused, false);
    assert.equal(r.rich.summary.lowCount, 1);
    assert.equal(r.rich.lowStock.length, 1);
    assert.equal(r.rich.lowStock[0].nameAr, 'كانز مشروب غازي');
    assert.equal(r.rich.lowStock[0].totalQty, 0);
    assert.equal(r.rich.lowStock[0].toBuy, 48);
    assert.equal(r.rich.lowStock[0].packsToBuy, 2);
    assert.equal(r.rich.lowStock[0].estCost, 720);
    assert.equal(r.rich.zeroServing.length, 0);
    assert.ok(r.answer.includes('كانز مشروب غازي'), r.answer);
    assert.ok(r.answer.includes('720.00 EGP'), r.answer);
    assert.ok(!r.answer.includes('لا توجد نواقص'), r.answer);
    assertNoSalaries(r.answer, 'low stock clean');
  } finally {
    await close();
  }
});

test('sales today — manager profit vs reception stripped, direct /fb/manager match', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr, rec } = await loginAll(api);
    const yesterday = addDaysISO(todayISO(), -1);

    const bk1 = bookingId(db, 'BK-2026-0001');
    const stay1 = stayId(db, 'BK-2026-0001');
    const g1 = guestId(db, 'BK-2026-0001');
    const teaMilk = menuItemId(db, 'FB-TEA-MILK');
    const coffee = menuItemId(db, 'FB-COFFEE');
    const teaBag = menuItemId(db, 'FB-TEA-BAG');

    // O1: guest room charge today — 1000 total, 50 discount, cost 400.
    const o1 = plantOrder(db, {
      number: 'FB-T-0001', orderType: 'ROOM_CHARGE', buyerType: 'GUEST', bookingId: bk1, stayId: stay1, guestId: g1,
      paymentStatus: 'CHARGED_TO_ROOM', subtotal: 1050, discount: 50, total: 1000, totalCost: 400
    });
    plantOrderLine(db, o1, teaMilk, 10, 25, 16);
    // O2: walk-in paid at the till today — 500 total, cost 200.
    const o2 = plantOrder(db, {
      number: 'FB-T-0002', orderType: 'WALK_IN', buyerType: 'WALK_IN',
      paymentStatus: 'PAID_DIRECT', subtotal: 500, total: 500, totalCost: 200
    });
    plantOrderLine(db, o2, coffee, 2, 60, 50);
    // O3: staff on-account today — 300 total, cost 120 (BUFFET_EXTRA, as the UI stores staff orders).
    const o3 = plantOrder(db, {
      number: 'FB-T-0003', orderType: 'BUFFET_EXTRA', buyerType: 'STAFF', staffEmployeeId: employeeId(db, 'EMP-004'),
      paymentStatus: 'CHARGED_TO_ROOM', subtotal: 300, total: 300, totalCost: 120
    });
    plantOrderLine(db, o3, teaBag, 5, 5, 2);
    // O4: voided today — must not count anywhere.
    plantOrder(db, {
      number: 'FB-T-0004', orderType: 'WALK_IN', buyerType: 'WALK_IN',
      paymentStatus: 'VOIDED', subtotal: 9999, total: 9999, totalCost: 5000
    });
    // O5: yesterday's walk-in — not today's sales.
    const o5 = plantOrder(db, {
      number: 'FB-T-0005', orderType: 'WALK_IN', buyerType: 'WALK_IN',
      paymentStatus: 'PAID_DIRECT', subtotal: 7777, total: 7777, totalCost: 1000,
      createdAt: `${yesterday} 12:00:00`
    });
    plantOrderLine(db, o5, coffee, 10, 60, 50);

    // Direct source: /api/fb/manager (same query as the answer).
    const fb = await api('/api/fb/manager', { token: mgr });
    assert.equal(fb.status, 200);
    assert.equal(fb.json.sales, 1800);

    const m = await ask(api, mgr, 'مبيعات البوفيه النهاردة كام؟');
    assert.equal(m.intent, 'fb_sales_today');
    assert.equal(m.refused, false);
    assert.equal(m.rich.summary.sales, 1800);
    assert.equal(m.rich.summary.cost, 720);
    assert.equal(m.rich.summary.profit, 1080);
    assert.equal(m.rich.summary.discounts, 50);
    assert.equal(m.rich.summary.ordersCount, 3);
    assert.equal(m.rich.summary.dueGuests, 1000);
    assert.equal(m.rich.summary.dueStaff, 300);
    assert.equal(m.rich.summary.dueCredit, 0);
    assert.equal(m.rich.summary.dueTotal, 1300);
    assert.equal(m.rich.canSeeProfit, true);
    assert.ok(m.answer.includes(money(1800)), m.answer);
    assert.ok(m.answer.includes('على 3 طلبات'), m.answer);
    assert.ok(m.answer.includes('الربح'), m.answer);
    assert.ok(m.answer.includes(money(1080)), m.answer);
    assert.ok(m.answer.includes('شاي حليب (10 مرة'), m.answer);
    assertNoSalaries(m.answer, 'sales manager');

    const r = await ask(api, rec, 'مبيعات البوفيه النهاردة كام؟');
    assert.equal(r.intent, 'fb_sales_today');
    assert.equal(r.refused, false);
    assert.equal(r.rich.canSeeProfit, false);
    assert.ok(r.answer.includes(money(1800)), r.answer);
    assert.ok(!r.answer.includes('الربح'), `Receptionist must NOT see profit: ${r.answer}`);
    assert.ok(!r.answer.includes('التكلفة'), `Receptionist must NOT see cost: ${r.answer}`);
    assertNoSalaries(r.answer, 'sales reception');
  } finally {
    await close();
  }
});

test('top sellers — all-time vs today, voided excluded', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr, rec } = await loginAll(api);
    const yesterday = addDaysISO(todayISO(), -1);

    const bk1 = bookingId(db, 'BK-2026-0001');
    const stay1 = stayId(db, 'BK-2026-0001');
    const g1 = guestId(db, 'BK-2026-0001');
    const coffee = menuItemId(db, 'FB-COFFEE');
    const teaMilk = menuItemId(db, 'FB-TEA-MILK');
    const buffetBf = menuItemId(db, 'FB-BUFFET-BF');
    const lunchMeat = menuItemId(db, 'FB-LUNCH-MEAT');

    // Today: coffee x4 + tea-milk x2.
    const t1 = plantOrder(db, {
      number: 'FB-S-0001', orderType: 'ROOM_CHARGE', buyerType: 'GUEST', bookingId: bk1, stayId: stay1, guestId: g1,
      paymentStatus: 'CHARGED_TO_ROOM', subtotal: 290, total: 290, totalCost: 232
    });
    plantOrderLine(db, t1, coffee, 4, 60, 50);
    plantOrderLine(db, t1, teaMilk, 2, 25, 16);
    // Yesterday: coffee x10 + buffet x3 + lunch x1.
    const t2 = plantOrder(db, {
      number: 'FB-S-0002', orderType: 'WALK_IN', buyerType: 'WALK_IN',
      paymentStatus: 'PAID_DIRECT', subtotal: 1870, total: 1870, totalCost: 1000,
      createdAt: `${yesterday} 12:00:00`
    });
    plantOrderLine(db, t2, coffee, 10, 60, 50);
    plantOrderLine(db, t2, buffetBf, 3, 350, 110);
    plantOrderLine(db, t2, lunchMeat, 1, 220, 170);
    // Voided today: coffee x100 — must not count.
    const t3 = plantOrder(db, {
      number: 'FB-S-0003', orderType: 'WALK_IN', buyerType: 'WALK_IN',
      paymentStatus: 'VOIDED', subtotal: 6000, total: 6000, totalCost: 5000
    });
    plantOrderLine(db, t3, coffee, 100, 60, 50);

    const all = await ask(api, mgr, 'إيه أكتر حاجة بتتباع؟');
    assert.equal(all.intent, 'fb_top_sellers');
    assert.equal(all.refused, false);
    assert.equal(all.rich.todayOnly, false);
    assert.equal(all.rich.topSellers.length, 4);
    assert.equal(all.rich.topSellers[0].nameAr, 'بن');
    assert.equal(all.rich.topSellers[0].qtySold, 14);
    assert.equal(all.rich.topSellers[0].revenue, 840);
    assert.equal(all.rich.topSellers[0].cost, 700);
    assert.equal(all.rich.topSellers[0].profit, 140);
    assert.equal(all.rich.topSellers[0].margin, 16.67);
    assert.equal(all.rich.topSellers[1].nameAr, 'بوفيه إفطار إضافي');
    assert.equal(all.rich.topSellers[1].qtySold, 3);
    assert.equal(all.rich.topSellers[1].margin, 68.57);
    assert.equal(all.rich.topSellers[2].nameAr, 'شاي حليب');
    assert.equal(all.rich.topSellers[2].margin, 36);
    assert.equal(all.rich.topSellers[3].nameAr, 'وجبة لحم (من مطعم خارجي)');
    assert.equal(all.rich.topSellers[3].margin, 22.73);
    assert.ok(all.answer.includes('بن — 14 مرة بإيراد 840.00 EGP، ربح 140.00 EGP (هامش 16.67%)'), all.answer);
    assertNoSalaries(all.answer, 'top sellers all-time');

    const today = await ask(api, mgr, 'إيه أكتر حاجة بتتباع النهاردة؟');
    assert.equal(today.intent, 'fb_top_sellers');
    assert.equal(today.rich.todayOnly, true);
    assert.equal(today.rich.topSellers.length, 2);
    assert.equal(today.rich.topSellers[0].nameAr, 'بن');
    assert.equal(today.rich.topSellers[0].qtySold, 4);
    assert.equal(today.rich.topSellers[0].revenue, 240);
    assert.equal(today.rich.topSellers[1].nameAr, 'شاي حليب');
    assert.equal(today.rich.topSellers[1].qtySold, 2);

    const r = await ask(api, rec, 'إيه أكتر حاجة بتتباع؟');
    assert.equal(r.intent, 'fb_top_sellers');
    assert.equal(r.rich.canSeeProfit, false);
    assert.ok(!r.answer.includes('ربح'), `Receptionist must NOT see profit: ${r.answer}`);
    assert.ok(!r.answer.includes('هامش'), `Receptionist must NOT see margin: ${r.answer}`);
    assertNoSalaries(r.answer, 'top sellers reception');
  } finally {
    await close();
  }
});

test('open invoices — per-order remaining, folio cap note, voided/archived/walk-in excluded', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);

    const bk1 = bookingId(db, 'BK-2026-0001');
    const stay1 = stayId(db, 'BK-2026-0001');
    const g1 = guestId(db, 'BK-2026-0001');
    const bk3 = bookingId(db, 'BK-2026-0003');
    const stay3 = stayId(db, 'BK-2026-0003');
    const g3 = guestId(db, 'BK-2026-0003');

    // A: 500 on BK-2026-0001 (room 101), unpaid.
    plantOrder(db, {
      number: 'FB-I-0001', orderType: 'ROOM_CHARGE', buyerType: 'GUEST', bookingId: bk1, stayId: stay1, guestId: g1,
      paymentStatus: 'CHARGED_TO_ROOM', subtotal: 500, total: 500, totalCost: 200
    });
    // B: 4000 on BK-2026-0001 — pushes the booking over its folio due (3400).
    plantOrder(db, {
      number: 'FB-I-0002', orderType: 'ROOM_CHARGE', buyerType: 'GUEST', bookingId: bk1, stayId: stay1, guestId: g1,
      paymentStatus: 'CHARGED_TO_ROOM', subtotal: 4000, total: 4000, totalCost: 1500
    });
    // C: 300 on BK-2026-0003 (room 201) with an APPROVED 100 payment.
    const c = plantOrder(db, {
      number: 'FB-I-0003', orderType: 'ROOM_CHARGE', buyerType: 'GUEST', bookingId: bk3, stayId: stay3, guestId: g3,
      paymentStatus: 'CHARGED_TO_ROOM', subtotal: 300, total: 300, totalCost: 120
    });
    plantOrderPayment(db, { number: 'PAY-FB-I-0003', orderId: c, bookingId: bk3, stayId: stay3, amount: 100 });
    // D: voided 999 — excluded. E: archived 888 — excluded. F: walk-in 777 — excluded.
    plantOrder(db, {
      number: 'FB-I-0004', orderType: 'ROOM_CHARGE', buyerType: 'GUEST', bookingId: bk1, stayId: stay1, guestId: g1,
      paymentStatus: 'VOIDED', subtotal: 999, total: 999, totalCost: 400
    });
    plantOrder(db, {
      number: 'FB-I-0005', orderType: 'ROOM_CHARGE', buyerType: 'GUEST', bookingId: bk1, stayId: stay1, guestId: g1,
      paymentStatus: 'CHARGED_TO_ROOM', subtotal: 888, total: 888, totalCost: 300, isArchived: true
    });
    plantOrder(db, {
      number: 'FB-I-0006', orderType: 'WALK_IN', buyerType: 'WALK_IN',
      paymentStatus: 'PAID_DIRECT', subtotal: 777, total: 777, totalCost: 300
    });

    const r = await ask(api, mgr, 'الطلبات اللي لسه متحصلة كام؟');
    assert.equal(r.intent, 'fb_open_invoices');
    assert.equal(r.refused, false);
    assert.equal(r.rich.summary.openInvoicesCount, 3);
    assert.equal(r.rich.summary.openInvoicesTotal, 4700);
    assert.equal(r.rich.invoices.length, 3);
    assert.equal(byNumber(r.rich.invoices, 'FB-I-0001').remaining, 500);
    assert.equal(byNumber(r.rich.invoices, 'FB-I-0001').paid, 0);
    assert.equal(byNumber(r.rich.invoices, 'FB-I-0002').remaining, 4000);
    assert.equal(byNumber(r.rich.invoices, 'FB-I-0003').remaining, 200);
    assert.equal(byNumber(r.rich.invoices, 'FB-I-0003').paid, 100);
    assert.equal(byNumber(r.rich.invoices, 'FB-I-0003').roomNumber, '201');
    // Folio cap: BK-2026-0001 owes 4500 on orders but its folio due is
    // 3400 (5400 room − 2000 pending payment); BK-2026-0003 owes 200.
    assert.equal(r.rich.summary.dueGuests, 3600);
    assert.ok(r.answer.includes('3 فاتورة'), r.answer);
    assert.ok(r.answer.includes(money(4700)), r.answer);
    assert.ok(r.answer.includes('مقيّد بأرصدة الفوليو'), r.answer);
    assert.ok(r.answer.includes(money(3600)), r.answer);
    assert.ok(r.answer.includes('غرفة 101'), r.answer);
    assert.ok(r.answer.includes('غرفة 201'), r.answer);
    assert.ok(!r.answer.includes('999'), r.answer);
    assert.ok(!r.answer.includes('888'), r.answer);
    assertNoSalaries(r.answer, 'open invoices');
  } finally {
    await close();
  }
});

test('open invoices — credit card customer due shown separately', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const cust = plantCreditCustomer(db, 'عميل آجل اختبار');
    // Credit order: WALK_IN on the card, charged to the account.
    plantOrder(db, {
      number: 'FB-C-0001', orderType: 'WALK_IN', buyerType: 'WALK_IN', creditCustomerId: cust,
      paymentStatus: 'CHARGED_TO_ROOM', subtotal: 1000, total: 1000, totalCost: 400
    });
    plantCreditPayment(db, cust, 400);

    const r = await ask(api, mgr, 'الطلبات اللي لسه متحصلة كام؟');
    assert.equal(r.intent, 'fb_open_invoices');
    assert.equal(r.rich.invoices.length, 0);
    assert.equal(r.rich.summary.dueGuests, 0);
    assert.equal(r.rich.summary.dueCredit, 600);
    assert.equal(r.rich.summary.dueTotal, 600);
    assert.equal(r.rich.creditAccounts.length, 1);
    assert.equal(r.rich.creditAccounts[0].customerName, 'عميل آجل اختبار');
    assert.equal(r.rich.creditAccounts[0].total, 1000);
    assert.equal(r.rich.creditAccounts[0].paid, 400);
    assert.equal(r.rich.creditAccounts[0].remaining, 600);
    assert.ok(r.answer.includes('مفيش فواتير بوفيه مفتوحة'), r.answer);
    assert.ok(r.answer.includes('العملاء الآجلين'), r.answer);
    assert.ok(r.answer.includes('عميل آجل اختبار'), r.answer);
    assert.ok(r.answer.includes(money(600)), r.answer);
    assertNoSalaries(r.answer, 'credit invoices');
  } finally {
    await close();
  }
});

test('recipe cost — named recipe/stock/non-stock + unnamed top margins + reception price-only', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec } = await loginAll(api);

    // شاي حليب: cost 16.00 (5×0.40 + 15×0.90 + 10×0.05), profit 9, margin 36%, 166 servings.
    const tea = await ask(api, mgr, 'تكلفة وصفة شاي حليب كام؟');
    assert.equal(tea.intent, 'fb_recipe_cost');
    assert.equal(tea.refused, false);
    assert.equal(tea.rich.recipe.nameAr, 'شاي حليب');
    assert.equal(tea.rich.recipe.itemType, 'RECIPE');
    assert.equal(tea.rich.recipe.recipeCost, 16);
    assert.equal(tea.rich.recipe.cost, 16);
    assert.equal(tea.rich.recipe.profit, 9);
    assert.equal(tea.rich.recipe.margin, 36);
    assert.equal(tea.rich.recipe.stockAvailable, 166);
    assert.equal(tea.rich.recipe.ingredients.length, 3);
    assert.ok(tea.answer.includes(money(16)), tea.answer);
    assert.ok(tea.answer.includes('166 حصة'), tea.answer);
    assert.ok(tea.answer.includes('شاي أسود 5 GRAM'), tea.answer);
    assertNoSalaries(tea.answer, 'recipe tea');

    // شاي أسود فتلة: STOCK, cost = cost_price 2, profit 3, margin 60%, 200 servings.
    const bag = await ask(api, mgr, 'شاي أسود فتلة في البوفيه بيكسب كام؟');
    assert.equal(bag.intent, 'fb_recipe_cost');
    assert.equal(bag.rich.recipe.nameAr, 'شاي أسود فتلة');
    assert.equal(bag.rich.recipe.itemType, 'STOCK');
    assert.equal(bag.rich.recipe.recipeCost, null);
    assert.equal(bag.rich.recipe.cost, 2);
    assert.equal(bag.rich.recipe.profit, 3);
    assert.equal(bag.rich.recipe.margin, 60);
    assert.equal(bag.rich.recipe.stockAvailable, 200);
    assert.ok(bag.answer.includes(money(3)), bag.answer);
    assert.ok(bag.answer.includes('200 حصة'), bag.answer);

    // بن: NON_STOCK, cost = cost_price 50, profit 10, margin 16.67%, no stock line.
    const coffee = await ask(api, mgr, 'بن في البوفيه بيكسب كام؟');
    assert.equal(coffee.intent, 'fb_recipe_cost');
    assert.equal(coffee.rich.recipe.nameAr, 'بن');
    assert.equal(coffee.rich.recipe.itemType, 'NON_STOCK');
    assert.equal(coffee.rich.recipe.cost, 50);
    assert.equal(coffee.rich.recipe.profit, 10);
    assert.equal(coffee.rich.recipe.margin, 16.67);
    assert.equal(coffee.rich.recipe.stockAvailable, null);
    assert.ok(coffee.answer.includes(money(10)), coffee.answer);
    assert.ok(!coffee.answer.includes('حصة'), coffee.answer);

    // Unnamed: top recipe items by margin + ask for the name.
    const unnamed = await ask(api, mgr, 'تكلفة الوصفات كام؟');
    assert.equal(unnamed.intent, 'fb_recipe_cost');
    assert.equal(unnamed.rich.recipe, null);
    assert.equal(unnamed.rich.recipeTop.length, 5);
    assert.equal(unnamed.rich.recipeTop[0].nameAr, 'إسبريسو دبل');
    assert.equal(unnamed.rich.recipeTop[0].margin, 86.13);
    assert.equal(unnamed.rich.recipeTop[1].nameAr, 'عصير مانجو طازج');
    assert.equal(unnamed.rich.recipeTop[1].margin, 84.12);
    assert.equal(unnamed.rich.recipeTop[2].nameAr, 'وجبة دجاج مشوي مع أرز بسمتي');
    assert.equal(unnamed.rich.recipeTop[2].margin, 78.45);
    assert.ok(unnamed.answer.includes('قولي اسم الصنف'), unnamed.answer);
    assert.ok(unnamed.answer.includes('إسبريسو دبل'), unnamed.answer);

    // Receptionist: recipe-cost topic is forbidden outright (QA28
    // roles) — explicit refusal, no price/cost/profit hint at all.
    const r = await ask(api, rec, 'تكلفة وصفة شاي حليب كام؟');
    assert.equal(r.refused, true, 'reception recipe-cost question must be refused');
    assert.equal(r.rich, null);
    assert.ok(!r.answer.includes('التكلفة'), `Receptionist must NOT see cost: ${r.answer}`);
    assert.ok(!r.answer.includes('الربح'), `Receptionist must NOT see profit: ${r.answer}`);
    assertNoSalaries(r.answer, 'recipe reception');
  } finally {
    await close();
  }
});

test('staff accounts — totals, payments, remaining; payroll-direct excluded', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr, rec } = await loginAll(api);
    const mona = employeeId(db, 'EMP-004');
    const omar = employeeId(db, 'EMP-001');

    // منى علي: 300 + 200 on account, 500 paid direct (excluded).
    plantOrder(db, {
      number: 'FB-A-0001', orderType: 'BUFFET_EXTRA', buyerType: 'STAFF', staffEmployeeId: mona,
      paymentStatus: 'CHARGED_TO_ROOM', subtotal: 300, total: 300, totalCost: 120
    });
    plantOrder(db, {
      number: 'FB-A-0002', orderType: 'BUFFET_EXTRA', buyerType: 'STAFF', staffEmployeeId: mona,
      paymentStatus: 'CHARGED_TO_ROOM', subtotal: 200, total: 200, totalCost: 80
    });
    plantOrder(db, {
      number: 'FB-A-0003', orderType: 'BUFFET_EXTRA', buyerType: 'STAFF', staffEmployeeId: mona,
      paymentStatus: 'PAID_DIRECT', subtotal: 500, total: 500, totalCost: 200
    });
    // عمر خالد: 150 on account, fully paid.
    plantOrder(db, {
      number: 'FB-A-0004', orderType: 'BUFFET_EXTRA', buyerType: 'STAFF', staffEmployeeId: omar,
      paymentStatus: 'CHARGED_TO_ROOM', subtotal: 150, total: 150, totalCost: 60
    });
    plantStaffPayment(db, mona, 250);
    plantStaffPayment(db, omar, 150);

    const r = await ask(api, mgr, 'حسابات الموظفين في البوفيه إيه؟');
    assert.equal(r.intent, 'fb_staff_accounts');
    assert.equal(r.refused, false);
    assert.equal(r.rich.staffAccounts.length, 2);
    const monaRow = r.rich.staffAccounts.find((a: any) => a.employeeName === 'منى علي');
    assert.ok(monaRow, 'منى علي must have an account');
    assert.equal(monaRow.total, 500);
    assert.equal(monaRow.paid, 250);
    assert.equal(monaRow.remaining, 250);
    assert.equal(monaRow.ordersCount, 2);
    const omarRow = r.rich.staffAccounts.find((a: any) => a.employeeName === 'عمر خالد');
    assert.ok(omarRow, 'عمر خالد must have an account');
    assert.equal(omarRow.total, 150);
    assert.equal(omarRow.paid, 150);
    assert.equal(omarRow.remaining, 0);
    assert.equal(omarRow.ordersCount, 1);
    assert.equal(r.rich.summary.dueStaff, 250);
    assert.ok(r.answer.includes('2 موظف'), r.answer);
    assert.ok(r.answer.includes(money(650)), r.answer);
    assert.ok(r.answer.includes(money(400)), r.answer);
    assert.ok(r.answer.includes(money(250)), r.answer);
    assert.ok(r.answer.includes('منى علي'), r.answer);
    assertNoSalaries(r.answer, 'staff accounts manager');

    // Receptionist can ask too (fb.view) — same numbers, no salaries.
    const rr = await ask(api, rec, 'حسابات الموظفين في البوفيه إيه؟');
    assert.equal(rr.intent, 'fb_staff_accounts');
    assert.equal(rr.refused, false);
    assert.ok(rr.answer.includes('منى علي'), rr.answer);
    assertNoSalaries(rr.answer, 'staff accounts reception');
  } finally {
    await close();
  }
});

test('action refusal — ordering from the buffet is refused and nothing is created', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const before = (db.prepare(`SELECT COUNT(*) AS c FROM pos_orders`).get() as { c: number }).c;
    assert.equal(before, 0);

    const r1 = await ask(api, mgr, 'اطلب شاي حليب من البوفيه');
    assert.equal(r1.intent, 'fb_action');
    assert.equal(r1.refused, true);
    assert.ok(r1.answer.includes('قراءة فقط'), r1.answer);
    assert.ok(!/[0-9]/.test(r1.answer), `Refusal must leak no digits: ${r1.answer}`);

    const r2 = await ask(api, mgr, 'ضيف طلب بوفيه لغرفة 101');
    assert.equal(r2.intent, 'fb_action');
    assert.equal(r2.refused, true);
    assert.ok(r2.answer.includes('قراءة فقط'), r2.answer);

    // The old rule-0 money action still catches «اعمل طلب».
    const r3 = await ask(api, mgr, 'اعمل طلب بوفيه');
    assert.equal(r3.intent, 'money_action');
    assert.equal(r3.refused, true);

    const after = (db.prepare(`SELECT COUNT(*) AS c FROM pos_orders`).get() as { c: number }).c;
    assert.equal(after, 0, 'Refused orders must not be created');
  } finally {
    await close();
  }
});

test('gates — housekeeping + accountant refused with no digits; buffet user allowed; greeting mentions buffet', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, acc, hk, buffet } = await loginAll(api);

    const rHk = await ask(api, hk, 'إيه اللي ناقص في البوفيه؟');
    assert.equal(rHk.intent, 'fb_low_stock');
    assert.equal(rHk.refused, true);
    assert.ok(!/[0-9]/.test(rHk.answer), `Housekeeping refusal must leak no digits: ${rHk.answer}`);

    const rAcc = await ask(api, acc, 'مبيعات البوفيه النهاردة كام؟');
    assert.equal(rAcc.intent, 'fb_sales_today');
    assert.equal(rAcc.refused, true);
    assert.ok(!/[0-9]/.test(rAcc.answer), `Accountant refusal must leak no digits: ${rAcc.answer}`);

    // The buffet user herself (fb.view) can ask.
    const rBf = await ask(api, buffet, 'إيه اللي ناقص في البوفيه؟');
    assert.equal(rBf.intent, 'fb_low_stock');
    assert.equal(rBf.refused, false);

    const greet = await ask(api, mgr, 'السلام عليكم');
    assert.equal(greet.intent, 'greeting');
    assert.ok(greet.answer.includes('إيه أخبار النهاردة؟'), greet.answer);
  } finally {
    await close();
  }
});

test('regressions — channel collection not stolen; bare buffet cost is sales; stock word works', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);

    const ch = await ask(api, mgr, 'بوكينج متحصلة ولا لسه؟');
    assert.equal(ch.intent, 'channel_collection');

    const cost = await ask(api, mgr, 'تكلفة البوفيه كام؟');
    assert.equal(cost.intent, 'fb_sales_today');

    const stock = await ask(api, mgr, 'إيه اللي ناقص في المخزن؟');
    assert.equal(stock.intent, 'fb_low_stock');
  } finally {
    await close();
  }
});
