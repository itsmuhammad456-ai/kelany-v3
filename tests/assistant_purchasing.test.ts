import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { detectIntent } from '../server/services/assistantService.ts';
import { addDaysISO } from '../server/utils/crypto.ts';

/**
 * AI purchasing / cheapest supplier acceptance tests (wave-3 item 16).
 *
 * READ-ONLY. The assistant never posts, approves, moves money, creates
 * an order or changes a price: it reads the live purchasing data — the
 * same sources as the Inventory page (suppliers, purchase_orders +
 * purchase_order_lines, purchase_invoices, inventory_items,
 * stock_movements) — and answers which supplier is cheapest for an
 * item, the last price paid, this/last month's purchases, the open
 * purchase orders, one supplier's history, and one PO by number.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `suppliers` (migration 004): code, name, contact_person, phone,
 *   email, tax_number, balance, is_active. Seed: SUP-DELTA (شركة
 *   الدلتا للتوريدات الفندقية) and SUP-HORUS (حورس للسياحة والرحلات).
 *   The seed has NO purchase_orders or purchase_invoices at all.
 * - `purchase_orders`: po_number PO-YYYY-NNNN, supplier_id,
 *   warehouse_id, order_date, expected_date, status DRAFT /
 *   REQUESTED / APPROVED / PARTIAL_RECEIVED / RECEIVED / CANCELLED,
 *   subtotal / tax_amount / total_amount.
 * - `purchase_order_lines`: item_id, quantity, received_qty,
 *   unit_cost, line_total — the per-item price history (invoices
 *   have NO lines table).
 * - `purchase_invoices`: invoice_number PINV-YYYY-NNNN (prefix PINV,
 *   operationsRoutes.ts), supplier_id, purchase_order_id, invoice_date,
 *   total_amount, paid_amount, status POSTED / PARTIALLY_PAID / PAID /
 *   RETURNED.
 * - `inventory_items`: sku, name_ar, name_en, uom, avg_cost. Seed
 *   items include سكر (SUGAR, 0.05)، أرز بسمتي فاخر (FOOD-RICE, 75)،
 *   شاي أسود (TEA-BLACK, 0.4)، أكياس شاي (TEA-BAG, 2)، عصير مانجو
 *   طبيعي (BEV-JUICE, 45).
 * - `stock_movements`: RECEIPT / ISSUE / ... with item_id, unit_cost,
 *   total_cost, created_at — a RECEIPT has NO supplier column, so it
 *   is only the last-price fallback, never cheapest-supplier.
 * - Gate: inventory.view — the same gate as GET
 *   /api/inventory/overview. Seed holders: SYSTEM_ADMIN,
 *   HOTEL_MANAGER, FRONT_DESK_MANAGER, ACCOUNTING_MANAGER,
 *   ACCOUNTANT, STOREKEEPER, RESTAURANT_MANAGER, MAINTENANCE_STAFF.
 *   RECEPTIONIST, TREASURER, BUFFET_STAFF, LAUNDRY_STAFF, TOURS_STAFF,
 *   HOUSEKEEPING_STAFF and HR_STAFF do NOT hold it.
 *
 * Price-history rules asserted here:
 * - CANCELLED and DRAFT POs are NOT price history (a draft was never
 *   requested, a cancelled order never happened). Only REQUESTED /
 *   APPROVED / PARTIAL_RECEIVED / RECEIVED lines count.
 * - Cheapest compares each supplier's NEWEST price for the item.
 * - Last price = newest qualifying PO line; fallback = newest RECEIPT.
 * - Month = invoices by invoice_date + POs by order_date (CANCELLED
 *   POs / RETURNED invoices excluded from totals).
 *
 * Planted scenario (dates are relative to today, so the month
 * expectations are computed from the planted lists, not hard-coded):
 * - PO-2026-0001 (DELTA, today, APPROVED, total 1,660): سكر 1000 @
 *   0.06 = 60.00; أرز بسمتي 20kg @ 80.00 = 1,600.00.
 * - PO-2026-0002 (HORUS, 2 days ago, RECEIVED, total 475): سكر 500 @
 *   0.05 = 25.00; شاي أسود 1000g @ 0.45 = 450.00.
 * - PO-2026-0003 (DELTA, 5 days ago, DRAFT, total 780): أرز بسمتي
 *   10 @ 78.00 = 780.00. (open, but NOT price history)
 * - PO-2026-0004 (HORUS, 12 days ago, RECEIVED, total 900): شاي
 *   أسود 2000g @ 0.45 = 900.00.
 * - PINV-2026-0001 (HORUS, linked PO2, 2 days ago, total 475, paid
 *   475, PAID); PINV-2026-0002 (DELTA, linked PO1, today, total
 *   1,660, paid 0, POSTED).
 * - One RECEIPT movement for عصير مانجو طبيعي @ 42.00, 3 days ago,
 *   with NO PO line for that item (last-price fallback).
 *
 * Expected: cheapest سكر = حورس 0.05 (vs الدلتا 0.06); last price أرز
 * = 80.00 today (DELTA — the DRAFT 78.00 does NOT count); last price
 * شاي أسود = 0.45; last price عصير مانجو = 42.00 from a RECEIPT;
 * this-month invoices/POs computed from the planted dates; open POs
 * = PO3 (oldest) + PO1; DELTA totals POs 2,440 / invoices 1,660 /
 * paid 0 / open 2; HORUS totals POs 1,375 / invoices 475 / paid 475
 * / open 0; unknown item «زعفران» and unknown supplier «الأمل» →
 * honest not-found; seed-only → no POs/invoices: month «مفيش
 * مشتريات», cheapest سكر «مفيش سجل شراء», open POs «مفيش أوامر
 * شراء مفتوحة»; reception + housekeeping refused with no figures;
 * manager/accountant/storekeeper see.
 *
 * Privacy: no salary ever appears (seed salaries 9500/7800/8500/7500
 * asserted absent), no national ID number, no supplier contact data
 * (seed phones +201022334455 / +201155667788, emails
 * sales@deltasupply.example / ops@horustours.example, tax numbers
 * 302-991-441 / 409-120-771 asserted absent), dates day + month only.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-purch-${Date.now()}-${bootN}.db`);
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
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, text, json: json as Record<string, any> | null };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username} should succeed: ${res.text}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json!.token);
}

async function ask(api: ReturnType<typeof makeApi>, token: string, question: string) {
  const res = await api('/api/assistant/ask', { method: 'POST', token, body: { question } });
  assert.equal(res.status, 200, `ask should succeed: ${res.text}`);
  return res.json!;
}

/** Today in Africa/Cairo (the seed property timezone). */
function cairoToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

const MONTH_NAMES_AR = [
  'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
  'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'
];

/** No national ID, no salary word/figure, no supplier contact data. */
function assertNoPiiOrSalary(answer: string) {
  assert.doesNotMatch(answer, /\d{14}/, `answer must not contain a national ID number: ${answer}`);
  assert.doesNotMatch(answer, /مرتب|راتب|صافي الراتب/, `answer must not mention salaries: ${answer}`);
  assert.doesNotMatch(answer, /9,?500|7,?800|8,?500|7,?500/, `answer must not contain a seed salary figure: ${answer}`);
}

function assertNoSupplierContact(payload: unknown) {
  const s = JSON.stringify(payload);
  for (const secret of [
    '+201022334455', '+201155667788',
    'sales@deltasupply.example', 'ops@horustours.example',
    '302-991-441', '409-120-771',
    'سمير جلال', 'وائل عزت'
  ]) {
    assert.ok(!s.includes(secret), `payload must not contain supplier contact data ${secret}: ${s.slice(0, 400)}`);
  }
  assert.doesNotMatch(s, /\d{14}/, 'payload must not contain a national ID number');
  assert.doesNotMatch(s, /9,?500|7,?800|8,?500|7,?500/, 'payload must not contain a seed salary figure');
}

interface PlantedPo {
  number: string;
  supplierCode: string;
  date: string;
  status: string;
  total: number;
}
interface PlantedInvoice {
  number: string;
  supplierCode: string;
  date: string;
  total: number;
  paid: number;
}

/** Plant the purchasing scenario straight into the DB. */
function plantScenario(): { today: string; monthName: string; pos: PlantedPo[]; invoices: PlantedInvoice[] } {
  const db = getDb();
  const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
  const manager = Number((db.prepare("SELECT id FROM users WHERE username = 'manager'").get() as { id: number }).id);
  const wh = Number((db.prepare("SELECT id FROM warehouses WHERE code = 'WH-MAIN'").get() as { id: number }).id);
  const delta = Number((db.prepare("SELECT id FROM suppliers WHERE code = 'SUP-DELTA'").get() as { id: number }).id);
  const horus = Number((db.prepare("SELECT id FROM suppliers WHERE code = 'SUP-HORUS'").get() as { id: number }).id);
  const itemId = (sku: string) =>
    Number((db.prepare('SELECT id FROM inventory_items WHERE sku = ?').get(sku) as { id: number }).id);
  const sugar = itemId('SUGAR');
  const rice = itemId('FOOD-RICE');
  const tea = itemId('TEA-BLACK');
  const juice = itemId('BEV-JUICE');

  const today = cairoToday();
  const twoDaysAgo = addDaysISO(today, -2);
  const threeDaysAgo = addDaysISO(today, -3);
  const fiveDaysAgo = addDaysISO(today, -5);
  const twelveDaysAgo = addDaysISO(today, -12);
  const monthName = MONTH_NAMES_AR[Number(today.slice(5, 7)) - 1];

  const insertPo = (po: Record<string, string | number | null>): number => {
    const cols = Object.keys(po);
    return Number(
      db.prepare(`INSERT INTO purchase_orders (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .run(...cols.map((c) => po[c])).lastInsertRowid
    );
  };
  const insertLine = (poId: number, item: number, qty: number, received: number, cost: number) => {
    db.prepare(
      'INSERT INTO purchase_order_lines (purchase_order_id, item_id, quantity, received_qty, unit_cost, line_total) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(poId, item, qty, received, cost, qty * cost);
  };
  const insertInvoice = (inv: Record<string, string | number | null>) => {
    const cols = Object.keys(inv);
    db.prepare(`INSERT INTO purchase_invoices (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
      .run(...cols.map((c) => inv[c]));
  };

  // PO-2026-0001 — DELTA, today, APPROVED: سكر 1000 @ 0.06 + أرز 20 @ 80.
  const po1 = insertPo({
    property_id: pid, po_number: 'PO-2026-0001', supplier_id: delta, warehouse_id: wh,
    order_date: today, expected_date: addDaysISO(today, 2), status: 'APPROVED',
    subtotal: 1660, tax_amount: 0, total_amount: 1660, notes: '',
    created_by: manager, approved_by: manager
  });
  insertLine(po1, sugar, 1000, 0, 0.06);
  insertLine(po1, rice, 20, 0, 80);

  // PO-2026-0002 — HORUS, 2 days ago, RECEIVED: سكر 500 @ 0.05 + شاي 1000 @ 0.45.
  const po2 = insertPo({
    property_id: pid, po_number: 'PO-2026-0002', supplier_id: horus, warehouse_id: wh,
    order_date: twoDaysAgo, expected_date: twoDaysAgo, status: 'RECEIVED',
    subtotal: 475, tax_amount: 0, total_amount: 475, notes: '',
    created_by: manager, approved_by: manager
  });
  insertLine(po2, sugar, 500, 500, 0.05);
  insertLine(po2, tea, 1000, 1000, 0.45);

  // PO-2026-0003 — DELTA, 5 days ago, DRAFT: أرز 10 @ 78. (open, NOT price history)
  const po3 = insertPo({
    property_id: pid, po_number: 'PO-2026-0003', supplier_id: delta, warehouse_id: wh,
    order_date: fiveDaysAgo, expected_date: addDaysISO(today, 1), status: 'DRAFT',
    subtotal: 780, tax_amount: 0, total_amount: 780, notes: '',
    created_by: manager, approved_by: null
  });
  insertLine(po3, rice, 10, 0, 78);

  // PO-2026-0004 — HORUS, 12 days ago, RECEIVED: شاي 2000 @ 0.45.
  const po4 = insertPo({
    property_id: pid, po_number: 'PO-2026-0004', supplier_id: horus, warehouse_id: wh,
    order_date: twelveDaysAgo, expected_date: twelveDaysAgo, status: 'RECEIVED',
    subtotal: 900, tax_amount: 0, total_amount: 900, notes: '',
    created_by: manager, approved_by: manager
  });
  insertLine(po4, tea, 2000, 2000, 0.45);

  // Invoices: PINV-2026-0001 (HORUS, PO2, 2 days ago, PAID 475/475),
  // PINV-2026-0002 (DELTA, PO1, today, POSTED 1660/0).
  insertInvoice({
    property_id: pid, invoice_number: 'PINV-2026-0001', supplier_id: horus,
    purchase_order_id: po2, warehouse_id: wh, invoice_date: twoDaysAgo,
    subtotal: 475, tax_amount: 0, total_amount: 475, paid_amount: 475,
    status: 'PAID', journal_entry_id: null, created_by: manager
  });
  insertInvoice({
    property_id: pid, invoice_number: 'PINV-2026-0002', supplier_id: delta,
    purchase_order_id: po1, warehouse_id: wh, invoice_date: today,
    subtotal: 1660, tax_amount: 0, total_amount: 1660, paid_amount: 0,
    status: 'POSTED', journal_entry_id: null, created_by: manager
  });

  // RECEIPT movement for عصير مانجو @ 42.00, 3 days ago — no PO line.
  db.prepare(
    `INSERT INTO stock_movements (property_id, movement_number, warehouse_id, item_id,
       movement_type, quantity, unit_cost, total_cost, source_module, performed_by, created_at)
     VALUES (?, 'SM-2026-0001', ?, ?, 'RECEIPT', 50, 42, 2100, 'PURCHASING', ?, ?)`
  ).run(pid, wh, juice, manager, `${threeDaysAgo} 10:00:00`);

  return {
    today,
    monthName,
    pos: [
      { number: 'PO-2026-0001', supplierCode: 'SUP-DELTA', date: today, status: 'APPROVED', total: 1660 },
      { number: 'PO-2026-0002', supplierCode: 'SUP-HORUS', date: twoDaysAgo, status: 'RECEIVED', total: 475 },
      { number: 'PO-2026-0003', supplierCode: 'SUP-DELTA', date: fiveDaysAgo, status: 'DRAFT', total: 780 },
      { number: 'PO-2026-0004', supplierCode: 'SUP-HORUS', date: twelveDaysAgo, status: 'RECEIVED', total: 900 }
    ],
    invoices: [
      { number: 'PINV-2026-0001', supplierCode: 'SUP-HORUS', date: twoDaysAgo, total: 475, paid: 475 },
      { number: 'PINV-2026-0002', supplierCode: 'SUP-DELTA', date: today, total: 1660, paid: 0 }
    ]
  };
}

/** Month expectations computed from the planted lists (dates are relative). */
function monthExpectations(planted: { pos: PlantedPo[]; invoices: PlantedInvoice[] }, today: string, period: 'this_month' | 'last_month') {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const mm = period === 'this_month' ? m : m === 1 ? 12 : m - 1;
  const yy = period === 'this_month' ? y : m === 1 ? y - 1 : y;
  const prefix = `${yy}-${String(mm).padStart(2, '0')}`;
  const pos = planted.pos.filter((p) => p.date.startsWith(prefix) && p.status !== 'CANCELLED');
  const invoices = planted.invoices.filter((i) => i.date.startsWith(prefix));
  return {
    poCount: pos.length,
    poTotal: pos.reduce((s, p) => s + p.total, 0),
    invCount: invoices.length,
    invTotal: invoices.reduce((s, i) => s + i.total, 0),
    paidTotal: invoices.reduce((s, i) => s + i.paid, 0)
  };
}

// ---------------------------------------------------------------- detection

test('detection: purchasing questions route to purch_* intents', () => {
  assert.equal(detectIntent('أرخص مورد للسكر؟').intent, 'purch_cheapest');
  assert.equal(detectIntent('مين أرخص مورد للرز؟').intent, 'purch_cheapest');
  assert.equal(detectIntent('آخر سعر اشترينا بيه الرز؟').intent, 'purch_last_price');
  assert.equal(detectIntent('بكام اشترينا السكر؟').intent, 'purch_last_price');
  assert.equal(detectIntent('اشترينا إيه الشهر ده؟').intent, 'purch_month');
  assert.equal(detectIntent('مشتريات الشهر ده؟').intent, 'purch_month');
  assert.equal(detectIntent('مشتريات الشهر اللي فات؟').intent, 'purch_month');
  assert.equal(detectIntent('إيه أوامر الشراء المفتوحة؟').intent, 'purch_open_pos');
  assert.equal(detectIntent('طلبات الشراء المفتوحة؟').intent, 'purch_open_pos');
  assert.equal(detectIntent('المورد الدلتا ورد لنا إيه؟').intent, 'purch_supplier');
  assert.equal(detectIntent('أمر شراء رقم 1').intent, 'purch_po_one');
  assert.equal(detectIntent('PO-2026-0002 دي إيه؟').intent, 'purch_po_one');
  assert.equal(detectIntent('اشترينا إيه الشهر ده؟').purchPeriod, 'this_month');
  assert.equal(detectIntent('مشتريات الشهر اللي فات؟').purchPeriod, 'last_month');
  assert.equal(detectIntent('أمر شراء رقم 1').purchPoNumber, '__BY_SUFFIX__:1');
  assert.equal(detectIntent('PO-2026-0002 دي إيه؟').purchPoNumber, 'PO-2026-0002');
});

test('detection negatives: neighbouring intents keep their questions', () => {
  // Supplier payables stay 0c8 — never become purchasing.
  assert.equal(detectIntent('علينا كام للموردين؟').intent, 'money_payables');
  assert.equal(detectIntent('المورد الدلتا عليه كام؟').intent, 'money_payables');
  // Room price stays 0c7.
  assert.equal(detectIntent('سعر الغرفة كام؟').intent, 'price_suggest');
  // The shopping list stays low_stock / fb_low_stock.
  assert.equal(detectIntent('قايمة الشراء فيها إيه؟').intent, 'low_stock');
  assert.equal(detectIntent('إيه اللي ناقص في المخزن؟').intent, 'fb_low_stock');
  assert.equal(detectIntent('إيه اللي محتاجين نشتريه؟').intent, 'low_stock');
  // Buying imperatives are refused as money actions, never routed.
  assert.equal(detectIntent('اشتري 10 كيلو رز').intent, 'money_action');
  assert.equal(detectIntent('اعمل أمر شراء').intent, 'money_action');
  // A named month is never answered with this month's numbers.
  assert.notEqual(detectIntent('مشتريات مارس؟').intent, 'purch_month');
  assert.notEqual(detectIntent('اشترينا إيه في ديسمبر؟').intent, 'purch_month');
  // Searching for a supplier is not a purchasing question.
  const search = detectIntent('دوّر على المورد الدلتا');
  assert.ok(!search.intent.startsWith('purch_'), `searching a supplier must not route to purchasing, got ${search.intent}`);
});

// ---------------------------------------------------------------- live (planted)

test('live: cheapest supplier for سكر is حورس 0.05 (DELTA 0.06)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'أرخص مورد للسكر؟');
    assert.equal(res.intent, 'purch_cheapest');
    assertNoPiiOrSalary(res.answer);
    assertNoSupplierContact(res.rich);
    assert.ok(res.answer.includes('حورس'), `cheapest must name حورس: ${res.answer}`);
    assert.ok(res.answer.includes('0.05'), `cheapest price must be 0.05: ${res.answer}`);
    assert.equal(res.rich.kind, 'purchasing');
    assert.equal(res.rich.section, 'cheapest');
    assert.equal(res.rich.priceRows.length, 2);
    assert.equal(res.rich.priceRows[0].supplierName, 'حورس للسياحة والرحلات');
    assert.equal(res.rich.priceRows[0].price, 0.05);
    assert.equal(res.rich.priceRows[0].poNumber, 'PO-2026-0002');
    assert.equal(res.rich.priceRows[1].supplierName, 'شركة الدلتا للتوريدات الفندقية');
    assert.equal(res.rich.priceRows[1].price, 0.06);
  } finally {
    await close();
  }
});

test('live: last price of أرز is 80.00 today — the DRAFT 78.00 does NOT count', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'آخر سعر اشترينا بيه الرز؟');
    assert.equal(res.intent, 'purch_last_price');
    assertNoPiiOrSalary(res.answer);
    assertNoSupplierContact(res.rich);
    assert.ok(res.answer.includes('80.00'), `last price must be 80.00: ${res.answer}`);
    assert.ok(!res.answer.includes('78.00'), `the DRAFT 78.00 must not appear: ${res.answer}`);
    assert.equal(res.rich.lastPrice.price, 80);
    assert.equal(res.rich.lastPrice.source, 'PO');
    assert.equal(res.rich.lastPrice.poNumber, 'PO-2026-0001');
    assert.equal(res.rich.lastPrice.supplierName, 'شركة الدلتا للتوريدات الفندقية');
  } finally {
    await close();
  }
});

test('live: last price of شاي أسود is 0.45; of عصير مانجو is 42.00 from a RECEIPT', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    const token = await loginAs(api, 'manager');
    const tea = await ask(api, token, 'آخر سعر اشترينا بيه الشاي الأسود؟');
    assert.equal(tea.intent, 'purch_last_price');
    assert.equal(tea.rich.lastPrice.price, 0.45);
    assert.equal(tea.rich.lastPrice.source, 'PO');
    assert.equal(tea.rich.lastPrice.poNumber, 'PO-2026-0002');
    const juice = await ask(api, token, 'آخر سعر اشترينا بيه عصير المانجو؟');
    assert.equal(juice.intent, 'purch_last_price');
    assert.equal(juice.rich.lastPrice.price, 42);
    assert.equal(juice.rich.lastPrice.source, 'RECEIPT');
    assert.equal(juice.rich.lastPrice.supplierName, null);
    assert.ok(juice.answer.includes('استلام مخزني'), `receipt fallback must be named: ${juice.answer}`);
  } finally {
    await close();
  }
});

test('live: bare «شاي» is ambiguous (شاي أسود / أكياس شاي)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'أرخص مورد للشاي؟');
    assert.equal(res.intent, 'purch_cheapest');
    assert.ok(res.answer.includes('شاي أسود') && res.answer.includes('أكياس شاي'), `ambiguity must list both teas: ${res.answer}`);
    assert.equal(res.rich.notFound, 'صنف غير محدد');
  } finally {
    await close();
  }
});

test('live: this-month and last-month purchases with computed totals', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const planted = plantScenario();
    const token = await loginAs(api, 'manager');
    const thisMonth = monthExpectations(planted, planted.today, 'this_month');
    const res = await ask(api, token, 'اشترينا إيه الشهر ده؟');
    assert.equal(res.intent, 'purch_month');
    assertNoPiiOrSalary(res.answer);
    assertNoSupplierContact(res.rich);
    assert.equal(res.rich.section, 'month');
    assert.equal(res.rich.monthInvoiceCount, thisMonth.invCount);
    assert.equal(res.rich.monthInvoiceTotal, thisMonth.invTotal);
    assert.equal(res.rich.monthPaidTotal, thisMonth.paidTotal);
    assert.equal(res.rich.monthPoCount, thisMonth.poCount);
    assert.equal(res.rich.monthPoTotal, thisMonth.poTotal);
    assert.ok(res.answer.includes(planted.monthName), `month name must appear: ${res.answer}`);
    const lastMonth = monthExpectations(planted, planted.today, 'last_month');
    const resLast = await ask(api, token, 'مشتريات الشهر اللي فات؟');
    assert.equal(resLast.intent, 'purch_month');
    assert.equal(resLast.rich.monthInvoiceCount, lastMonth.invCount);
    assert.equal(resLast.rich.monthInvoiceTotal, lastMonth.invTotal);
    assert.equal(resLast.rich.monthPoCount, lastMonth.poCount);
    assert.equal(resLast.rich.monthPoTotal, lastMonth.poTotal);
  } finally {
    await close();
  }
});

test('live: open POs are PO-2026-0003 (oldest) then PO-2026-0001', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'إيه أوامر الشراء المفتوحة؟');
    assert.equal(res.intent, 'purch_open_pos');
    assertNoPiiOrSalary(res.answer);
    assertNoSupplierContact(res.rich);
    assert.equal(res.rich.openPos.length, 2);
    assert.equal(res.rich.openPos[0].poNumber, 'PO-2026-0003');
    assert.equal(res.rich.openPos[0].status, 'DRAFT');
    assert.equal(res.rich.openPos[1].poNumber, 'PO-2026-0001');
    assert.equal(res.rich.openPos[1].status, 'APPROVED');
    assert.ok(res.answer.includes('2,440.00'), `open total 780 + 1660 = 2,440.00: ${res.answer}`);
  } finally {
    await close();
  }
});

test('live: supplier history — الدلتا and حورس totals', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    const token = await loginAs(api, 'manager');
    const delta = await ask(api, token, 'المورد الدلتا ورد لنا إيه؟');
    assert.equal(delta.intent, 'purch_supplier');
    assertNoPiiOrSalary(delta.answer);
    assertNoSupplierContact(delta.rich);
    assert.equal(delta.rich.supplierTotals.poCount, 2);
    assert.equal(delta.rich.supplierTotals.poTotal, 2440);
    assert.equal(delta.rich.supplierTotals.invoiceCount, 1);
    assert.equal(delta.rich.supplierTotals.invoiceTotal, 1660);
    assert.equal(delta.rich.supplierTotals.paidTotal, 0);
    assert.equal(delta.rich.supplierTotals.openPoCount, 2);
    const horus = await ask(api, token, 'المورد حورس ورد لنا إيه؟');
    assert.equal(horus.intent, 'purch_supplier');
    assert.equal(horus.rich.supplierTotals.poCount, 2);
    assert.equal(horus.rich.supplierTotals.poTotal, 1375);
    assert.equal(horus.rich.supplierTotals.invoiceCount, 1);
    assert.equal(horus.rich.supplierTotals.invoiceTotal, 475);
    assert.equal(horus.rich.supplierTotals.paidTotal, 475);
    assert.equal(horus.rich.supplierTotals.openPoCount, 0);
  } finally {
    await close();
  }
});

test('live: one PO by number and by suffix; unknown PO is honest not-found', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    const token = await loginAs(api, 'manager');
    const byNumber = await ask(api, token, 'أمر الشراء PO-2026-0002 دي إيه؟');
    assert.equal(byNumber.intent, 'purch_po_one');
    assertNoPiiOrSalary(byNumber.answer);
    assertNoSupplierContact(byNumber.rich);
    assert.equal(byNumber.rich.poOne.po.poNumber, 'PO-2026-0002');
    assert.equal(byNumber.rich.poOne.po.status, 'RECEIVED');
    assert.equal(byNumber.rich.poOne.lines.length, 2);
    assert.equal(byNumber.rich.poOne.lines[0].itemName, 'سكر');
    assert.equal(byNumber.rich.poOne.lines[0].unitCost, 0.05);
    assert.equal(byNumber.rich.poOne.lines[1].itemName, 'شاي أسود');
    const bySuffix = await ask(api, token, 'أمر شراء رقم 1');
    assert.equal(bySuffix.intent, 'purch_po_one');
    assert.equal(bySuffix.rich.poOne.po.poNumber, 'PO-2026-0001');
    assert.equal(bySuffix.rich.poOne.lines.length, 2);
    const missing = await ask(api, token, 'أمر شراء رقم 9999');
    assert.equal(missing.intent, 'purch_po_one');
    assert.ok(missing.answer.includes('مفيش أمر شراء'), `unknown PO must be honest: ${missing.answer}`);
  } finally {
    await close();
  }
});

test('live: unknown item and unknown supplier are honest not-found', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    const token = await loginAs(api, 'manager');
    const item = await ask(api, token, 'أرخص مورد للزعفران؟');
    assert.equal(item.intent, 'purch_cheapest');
    assert.ok(item.answer.includes('مفيش صنف'), `unknown item must be honest: ${item.answer}`);
    assert.equal(item.rich.priceRows.length, 0);
    const supplier = await ask(api, token, 'المورد الأمل ورد لنا إيه؟');
    assert.equal(supplier.intent, 'purch_supplier');
    assert.ok(supplier.answer.includes('مفيش مورد'), `unknown supplier must be honest: ${supplier.answer}`);
    assert.ok(supplier.answer.includes('الدلتا') && supplier.answer.includes('حورس'), `not-found lists the real suppliers: ${supplier.answer}`);
    assertNoSupplierContact(supplier.rich);
  } finally {
    await close();
  }
});

test('live: seed-only — no purchase history at all', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const month = await ask(api, token, 'اشترينا إيه الشهر ده؟');
    assert.equal(month.intent, 'purch_month');
    assert.ok(month.answer.includes('مفيش مشتريات'), `seed-only month: ${month.answer}`);
    const cheapest = await ask(api, token, 'أرخص مورد للسكر؟');
    assert.equal(cheapest.intent, 'purch_cheapest');
    assert.ok(cheapest.answer.includes('مفيش له أي سجل شراء'), `seed-only cheapest: ${cheapest.answer}`);
    const open = await ask(api, token, 'إيه أوامر الشراء المفتوحة؟');
    assert.equal(open.intent, 'purch_open_pos');
    assert.ok(open.answer.includes('مفيش أوامر شراء مفتوحة'), `seed-only open POs: ${open.answer}`);
  } finally {
    await close();
  }
});

test('live: reception and housekeeping are refused with no figures; manager, accountant, storekeeper see', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    for (const username of ['reception', 'housekeeping']) {
      const token = await loginAs(api, username);
      const res = await ask(api, token, 'أرخص مورد للسكر؟');
      assert.equal(res.intent, 'purch_cheapest');
      assert.equal(res.refused, true, `${username} must be refused`);
      assert.ok(res.answer.includes('مش قادر أساعدك في النقطة دي'), `${username} refusal text: ${res.answer}`);
      assert.doesNotMatch(res.answer, /0\.05|0\.06|حورس|الدلتا/, `${username} refusal must show no figures: ${res.answer}`);
      assert.ok(!res.rich, `${username} refusal must carry no rich payload`);
    }
    for (const username of ['manager', 'accountant', 'storekeeper']) {
      const token = await loginAs(api, username);
      const res = await ask(api, token, 'أرخص مورد للسكر؟');
      assert.equal(res.refused, false, `${username} must see purchasing`);
      assert.equal(res.rich.priceRows[0].price, 0.05);
    }
  } finally {
    await close();
  }
});
