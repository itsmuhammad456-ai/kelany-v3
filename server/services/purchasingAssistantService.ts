/**
 * Purchasing / cheapest supplier — AI assistant (wave-3 item 16).
 *
 * Read-only answers about purchasing from the LIVE purchasing data —
 * the same sources as the Inventory page (GET /api/inventory/overview
 * and the purchase-order endpoints in operationsRoutes.ts). The
 * assistant never posts, approves, moves money, creates an order or
 * changes a price; ordering stays in the Inventory page under
 * inventory.operate.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `suppliers`: code, name, contact_person, phone, email,
 *   tax_number, balance, is_active. The seed has two: SUP-DELTA
 *   (شركة الدلتا للتوريدات الفندقية) and SUP-HORUS (حورس للسياحة
 *   والرحلات). NO purchase data in the seed at all.
 * - `inventory_items`: sku, name_ar, name_en, uom, avg_cost,
 *   reorder_level. Seed items: صدور دجاج طازجة، أرز بسمتي فاخر، حبوب
 *   قهوة إسبريسو، عصير مانجو طبيعي، محبس مياه نحاس، مناشف قطن
 *   فندقية، شاي أسود، لبن بودرة، سكر، أكياس شاي، جبنة نستو، عصير
 *   علبة، باتيه، عيش فينو، مربى، كانز مشروب غازي.
 * - `purchase_orders`: po_number PO-YYYY-NNNN, supplier_id,
 *   warehouse_id, order_date, expected_date, status DRAFT /
 *   REQUESTED / APPROVED / PARTIAL_RECEIVED / RECEIVED / CANCELLED,
 *   subtotal / tax_amount / total_amount, created_by, approved_by.
 * - `purchase_order_lines`: item_id, quantity, received_qty,
 *   unit_cost, line_total. This is the per-item price history:
 *   purchase_invoices have NO lines table, so an item's last price
 *   and a supplier's price for an item come from PO lines.
 * - `purchase_invoices`: invoice_number, supplier_id,
 *   purchase_order_id (nullable), invoice_date, total_amount,
 *   paid_amount, status POSTED / PARTIALLY_PAID / PAID / RETURNED.
 * - `stock_movements`: RECEIPT / ISSUE / ... with item_id,
 *   unit_cost, total_cost, created_at. A RECEIPT is the fallback
 *   source for an item's last price when no PO line exists (it
 *   carries no supplier, so it is never used for cheapest-supplier).
 *
 * Price-history rules (stated in the answers, never hidden):
 * - CANCELLED and DRAFT purchase orders are NOT price history: a
 *   draft was never requested and a cancelled order never happened.
 *   Only REQUESTED / APPROVED / PARTIAL_RECEIVED / RECEIVED lines
 *   count, newest first (order_date DESC, line id DESC).
 * - "Last price" = the newest qualifying PO line for the item; if
 *   the item has no PO line at all, the newest RECEIPT movement.
 *   The answer always names the source (أمر شراء / استلام مخزني)
 *   and the date.
 * - "Cheapest supplier" compares each supplier's NEWEST price for
 *   the item (not their cheapest-ever price — an old low price the
 *   supplier no longer honours would mislead). The full comparison
 *   table is shown, cheapest first.
 * - Month purchases = purchase_invoices by invoice_date plus
 *   purchase_orders by order_date in the month (CANCELLED POs and
 *   RETURNED invoices excluded from the totals). Amounts have no
 *   currency column — they are in the property base currency.
 * - Open POs = DRAFT / REQUESTED / APPROVED / PARTIAL_RECEIVED,
 *   oldest first (triage order, like work orders).
 *
 * Intents:
 * - purch_cheapest   — «أرخص مورد للصنف X؟» / «مين أرخص مورد ل…؟»
 * - purch_last_price — «آخر سعر اشترينا بيه صنف X؟»
 * - purch_month      — «اشترينا إيه الشهر ده؟» / «مشتريات الشهر»
 * - purch_open_pos   — «إيه أوامر الشراء المفتوحة؟»
 * - purch_supplier   — «المورد فلان ورد لنا إيه؟»
 * - purch_po_one     — one PO by number (PO-YYYY-NNNN or «أمر شراء
 *   رقم N»).
 *
 * What is NOT built here (already answered elsewhere):
 * - «علينا كام للموردين؟» — 0c8 money_payables (supplier payables
 *   from the GL). detectPurchIntent returns null for it: no item,
 *   no cheapest/last-price/open-PO/history trigger, only مورد +
 *   علينا/كام/مستحق. The 0c8 payables branch is guarded with
 *   !purchWord so a purchasing question never becomes payables.
 * - «قايمة الشراء» / «إيه اللي محتاجين نشتريه؟» / «إيه اللي ناقص
 *   في المخزن؟» — low_stock (rule 15 / 0c6 fb_low_stock): the
 *   shopping list, not purchase history. detectPurchIntent returns
 *   null for a bare shopping-list question.
 * - «سعر الغرفة كام؟» — 0c7 price_suggest (room prices).
 *   detectPurchIntent returns null without a purchasing context.
 * - «فاتورة» alone / an INV-… number — folio / 0c11 search.
 * - Buying / ordering imperatives («اشتري…»، «اعمل أمر شراء») —
 *   rule 0 money_action (اشتري is in MONEY_ACTION_TOKENS) and
 *   detectPurchIntent returns null for imperatives.
 *
 * PRIVACY (binding):
 * - NO salaries ever — the service touches purchasing tables only
 *   (never employees / payroll_runs / users' salary columns).
 * - NO national IDs — the service never selects id_number; it also
 *   never shows a supplier's tax_number, phone or email (business
 *   contact data is not part of a purchasing answer — only the
 *   supplier NAME + CODE + purchase figures).
 * - Dates are day + month labels only («9 ديسمبر»); PO / invoice
 *   numbers (PO-2026-0001) are operational numbers, shown like
 *   ticket numbers (MNT-2026-002 precedent).
 * - Gate: inventory.view — the same gate as GET
 *   /api/inventory/overview (the Inventory page). Roles holding it
 *   in the seed: SYSTEM_ADMIN, HOTEL_MANAGER, FRONT_DESK_MANAGER,
 *   ACCOUNTING_MANAGER, ACCOUNTANT, STOREKEEPER,
 *   RESTAURANT_MANAGER, MAINTENANCE_STAFF. Receptionist,
 *   housekeeping, HR staff and the rest do NOT hold it and are
 *   refused with no figures.
 */

import type { Db } from '../db/database.ts';
import { escapeLike } from '../../src/lib/guestSearch.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { todayInPropertyTimezone } from './collectionService.ts';
import { getBaseCurrency } from './fxService.ts';

// ---------------------------------------------------------------- types

export type PurchSection =
  | 'cheapest'
  | 'last_price'
  | 'month'
  | 'open_pos'
  | 'supplier'
  | 'po_one';
export type PurchPeriod = 'this_month' | 'last_month';

export interface PurchPriceRow {
  supplierName: string;
  supplierCode: string;
  price: number;
  priceDate: string; // YYYY-MM-DD
  dateLabel: string; // e.g. «9 ديسمبر» — day + month only
  poNumber: string;
}

export interface PurchPoRow {
  poNumber: string;
  supplierName: string;
  orderDate: string; // YYYY-MM-DD
  dateLabel: string;
  status: string;
  statusAr: string;
  total: number;
  itemsCount: number;
  orderedQty: number;
  receivedQty: number;
}

export interface PurchInvoiceRow {
  invoiceNumber: string;
  supplierName: string;
  invoiceDate: string; // YYYY-MM-DD
  dateLabel: string;
  total: number;
  paid: number;
  status: string;
  statusAr: string;
}

export interface PurchLineRow {
  itemName: string;
  sku: string;
  uom: string;
  quantity: number;
  receivedQty: number;
  unitCost: number;
  lineTotal: number;
}

export interface PurchLastPrice {
  price: number;
  priceDate: string;
  dateLabel: string;
  supplierName: string | null;
  poNumber: string | null;
  source: 'PO' | 'RECEIPT';
}

export interface PurchSupplierTotals {
  poCount: number;
  poTotal: number;
  invoiceCount: number;
  invoiceTotal: number;
  paidTotal: number;
  openPoCount: number;
  cancelledPoCount: number;
  returnedInvoiceCount: number;
}

export interface PurchasingRich {
  kind: 'purchasing';
  section: PurchSection;
  itemName: string | null;
  itemSku: string | null;
  supplierName: string | null;
  supplierCode: string | null;
  /** Cheapest comparison, cheapest first (one row per supplier). */
  priceRows: PurchPriceRow[];
  /** Last price of the item (or null when there is no history). */
  lastPrice: PurchLastPrice | null;
  monthLabel: string | null;
  monthInvoiceTotal: number;
  monthInvoiceCount: number;
  monthPaidTotal: number;
  monthPoTotal: number;
  monthPoCount: number;
  monthInvoices: PurchInvoiceRow[];
  monthPos: PurchPoRow[];
  openPos: PurchPoRow[];
  supplierTotals: PurchSupplierTotals | null;
  supplierPos: PurchPoRow[];
  supplierInvoices: PurchInvoiceRow[];
  poOne: { po: PurchPoRow; lines: PurchLineRow[] } | null;
  baseCurrency: string;
  notFound: string | null;
  notes: string[];
}

export interface PurchDetected {
  intent:
    | 'purch_cheapest'
    | 'purch_last_price'
    | 'purch_month'
    | 'purch_open_pos'
    | 'purch_supplier'
    | 'purch_po_one';
  /** Item name the question names (cheapest / last-price). */
  itemQuery?: string;
  /** Supplier name the question names (supplier history). */
  supplierQuery?: string;
  /** Month purchases only: this_month / last_month. */
  period?: PurchPeriod;
  /** One PO only: PO-YYYY-NNNN, or __BY_SUFFIX__:N. */
  poNumber?: string;
}

/** Same gate as GET /api/inventory/overview (the Inventory page). */
export function canSeePurchasing(user: AuthUser): boolean {
  return user.permissions.includes('inventory.view');
}

// ---------------------------------------------------------------- helpers

const MONTH_NAMES_AR = [
  'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
  'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر',
];

const PO_STATUS_AR: Record<string, string> = {
  DRAFT: 'مسودة',
  REQUESTED: 'مطلوب',
  APPROVED: 'معتمد',
  PARTIAL_RECEIVED: 'مستلم جزئيًا',
  RECEIVED: 'مستلم',
  CANCELLED: 'ملغي',
};

const INVOICE_STATUS_AR: Record<string, string> = {
  POSTED: 'مرحّلة',
  PARTIALLY_PAID: 'مدفوعة جزئيًا',
  PAID: 'مدفوعة',
  RETURNED: 'مرتجعة',
};

/** Open PO statuses — everything that is not received / cancelled. */
const OPEN_PO_STATUSES = ['DRAFT', 'REQUESTED', 'APPROVED', 'PARTIAL_RECEIVED'];
/** PO statuses whose lines count as price history. */
const PRICED_PO_STATUSES = ['REQUESTED', 'APPROVED', 'PARTIAL_RECEIVED', 'RECEIVED'];

/** Local normaliser — the service must NOT import assistantService.ts. */
function normAr(s: string): string {
  return s
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ـ/g, '')
    .replace(/[ًٌٍَُِّْ~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(q: string): string[] {
  return q
    .replace(/[؟?]/g, ' ')
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean);
}

/** Same output format as assistantService fmtMoney (2 decimals + currency). */
function fmtMoney(n: number, currency: string): string {
  const v = Number(n || 0);
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

function fmtQty(n: number): string {
  const v = Number(n || 0);
  return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function dayMonthLabel(iso: string): string {
  if (!iso || iso.length < 10) return '';
  const d = Number(iso.slice(8, 10));
  const m = Number(iso.slice(5, 7));
  return `${d} ${MONTH_NAMES_AR[m - 1] || ''}`.trim();
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function sourcesFor(today: string): string[] {
  return [`المشتريات والموردين • ${dayMonthLabel(today)}`];
}

function emptyRich(section: PurchSection, base: string): PurchasingRich {
  return {
    kind: 'purchasing',
    section,
    itemName: null,
    itemSku: null,
    supplierName: null,
    supplierCode: null,
    priceRows: [],
    lastPrice: null,
    monthLabel: null,
    monthInvoiceTotal: 0,
    monthInvoiceCount: 0,
    monthPaidTotal: 0,
    monthPoTotal: 0,
    monthPoCount: 0,
    monthInvoices: [],
    monthPos: [],
    openPos: [],
    supplierTotals: null,
    supplierPos: [],
    supplierInvoices: [],
    poOne: null,
    baseCurrency: base,
    notFound: null,
    notes: [],
  };
}

interface ItemRow {
  id: number;
  sku: string;
  name_ar: string;
  name_en: string;
  uom: string;
}

interface SupplierRow {
  id: number;
  code: string;
  name: string;
  is_active: number;
}

/** Strip a leading definite article / preposition (ال / لل / ل) for loose matching. */
function stripAl(s: string): string {
  let out = s;
  if (out.startsWith('لل')) out = out.slice(2);
  else if (out.startsWith('ال')) out = out.slice(2);
  else if (out.startsWith('ل')) out = out.slice(1);
  return out;
}

/** Strip ال/لل from the start of EVERY word («الشاي الأسود» → «شاي اسود»). */
function looseWords(s: string): string {
  return s
    .split(' ')
    .map(stripAl)
    .join(' ');
}

/** Match a free-text query against item names (ar/en) or SKU. */
async function resolveItem(
  db: Db,
  pid: number,
  query: string
): Promise<{ item: ItemRow } | { ambiguous: string[] } | { notFound: true }> {
  const q = normAr(query);
  if (!q) return { notFound: true };
  const items = await db
    .prepare(
      `SELECT id, sku, name_ar, name_en, uom FROM inventory_items
       WHERE property_id = ? AND is_active`
    )
    .all(pid) as unknown as ItemRow[];
  // Exact match first (name or SKU), loose (ال-stripped) included.
  const looseQ = looseWords(q);
  for (const it of items) {
    if (
      normAr(it.name_ar) === q ||
      looseWords(normAr(it.name_ar)) === looseQ ||
      normAr(it.name_en) === q ||
      looseWords(normAr(it.name_en)) === looseQ ||
      normAr(it.sku) === q
    ) {
      return { item: it };
    }
  }
  const matches = items.filter((it) => {
    const ar = looseWords(normAr(it.name_ar));
    const en = looseWords(normAr(it.name_en));
    const sku = normAr(it.sku);
    return (
      ar.includes(looseQ) || looseQ.includes(ar) ||
      en.includes(looseQ) || looseQ.includes(en) ||
      sku.includes(q) || q.includes(sku)
    );
  });
  if (matches.length === 0) return { notFound: true };
  if (matches.length === 1) return { item: matches[0] };
  return { ambiguous: matches.slice(0, 5).map((m) => m.name_ar) };
}

/** Match a free-text query against supplier names (or code). */
async function resolveSupplier(
  db: Db,
  pid: number,
  query: string
): Promise<{ supplier: SupplierRow } | { ambiguous: string[] } | { notFound: true }> {
  const q = normAr(query);
  if (!q) return { notFound: true };
  const suppliers = await db
    .prepare(
      `SELECT id, code, name, is_active FROM suppliers WHERE property_id = ?`
    )
    .all(pid) as unknown as SupplierRow[];
  const looseQ = looseWords(q);
  for (const s of suppliers) {
    if (
      normAr(s.name) === q ||
      looseWords(normAr(s.name)) === looseQ ||
      normAr(s.code) === q
    ) {
      return { supplier: s };
    }
  }
  const matches = suppliers.filter((s) => {
    const name = looseWords(normAr(s.name));
    const code = normAr(s.code);
    return (
      name.includes(looseQ) || looseQ.includes(name) ||
      code.includes(q) || q.includes(code)
    );
  });
  if (matches.length === 0) return { notFound: true };
  if (matches.length === 1) return { supplier: matches[0] };
  return { ambiguous: matches.slice(0, 5).map((m) => m.name) };
}

interface PoLinePriceRow {
  supplier_id: number;
  supplier_name: string;
  supplier_code: string;
  price: number;
  price_date: string;
  po_number: string;
}

/** Newest qualifying PO line per supplier for one item. */
async function latestPricePerSupplier(
  db: Db,
  pid: number,
  itemId: number
): Promise<PoLinePriceRow[]> {
  const placeholders = PRICED_PO_STATUSES.map(() => '?').join(', ');
  const rows = await db
    .prepare(
      `SELECT s.id AS supplier_id, s.name AS supplier_name, s.code AS supplier_code,
              pol.unit_cost AS price, po.order_date AS price_date, po.po_number AS po_number
       FROM purchase_order_lines pol
       JOIN purchase_orders po ON po.id = pol.purchase_order_id
       JOIN suppliers s ON s.id = po.supplier_id
       WHERE po.property_id = ? AND pol.item_id = ? AND po.status IN (${placeholders})
       ORDER BY po.order_date DESC, pol.id DESC`
    )
    .all(pid, itemId, ...PRICED_PO_STATUSES) as unknown as PoLinePriceRow[];
  const seen = new Set<number>();
  const out: PoLinePriceRow[] = [];
  for (const r of rows) {
    if (seen.has(r.supplier_id)) continue;
    seen.add(r.supplier_id);
    out.push(r);
  }
  return out;
}

/** Newest qualifying PO line for one item (any supplier). */
async function latestPoLine(
  db: Db,
  pid: number,
  itemId: number
): Promise<PoLinePriceRow | null> {
  const rows = await latestPricePerSupplier(db, pid, itemId);
  if (rows.length === 0) return null;
  // latestPricePerSupplier is ordered newest-first overall (the SQL
  // order is global), so the first row is the newest line overall.
  // Re-derive strictly: the rows list is grouped per supplier in
  // newest-first order, so the overall newest is the max by date.
  let best = rows[0];
  for (const r of rows) {
    if (r.price_date > best.price_date) best = r;
  }
  return best;
}

/** Newest RECEIPT movement for one item (fallback last-price source). */
async function latestReceipt(
  db: Db,
  pid: number,
  itemId: number
): Promise<{ price: number; priceDate: string } | null> {
  const row = await db
    .prepare(
      `SELECT unit_cost AS price, created_at AS price_date
       FROM stock_movements
       WHERE property_id = ? AND item_id = ? AND movement_type = 'RECEIPT'
       ORDER BY created_at DESC, id DESC LIMIT 1`
    )
    .get(pid, itemId) as { price: number; price_date: string } | undefined;
  if (!row) return null;
  return { price: num(row.price), priceDate: String(row.price_date || '').slice(0, 10) };
}

async function toPoRow(
  db: Db,
  po: {
    po_number: string;
    supplier_name: string;
    order_date: string;
    status: string;
    total_amount: number;
    id: number;
  }
): Promise<PurchPoRow> {
  const agg = await db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(quantity), 0) AS oq, COALESCE(SUM(received_qty), 0) AS rq
       FROM purchase_order_lines WHERE purchase_order_id = ?`
    )
    .get(po.id) as { n: number; oq: number; rq: number };
  return {
    poNumber: po.po_number,
    supplierName: po.supplier_name,
    orderDate: po.order_date,
    dateLabel: dayMonthLabel(po.order_date),
    status: po.status,
    statusAr: PO_STATUS_AR[po.status] || po.status,
    total: num(po.total_amount),
    itemsCount: num(agg.n),
    orderedQty: num(agg.oq),
    receivedQty: num(agg.rq),
  };
}

function toInvoiceRow(inv: {
  invoice_number: string;
  supplier_name: string;
  invoice_date: string;
  total_amount: number;
  paid_amount: number;
  status: string;
}): PurchInvoiceRow {
  return {
    invoiceNumber: inv.invoice_number,
    supplierName: inv.supplier_name,
    invoiceDate: inv.invoice_date,
    dateLabel: dayMonthLabel(inv.invoice_date),
    total: num(inv.total_amount),
    paid: num(inv.paid_amount),
    status: inv.status,
    statusAr: INVOICE_STATUS_AR[inv.status] || inv.status,
  };
}

// ---------------------------------------------------------------- detection

/** Stop-words stripped when extracting the item name from a question. */
const ITEM_STOP = new Set([
  'ارخص', 'أرخص', 'اقل', 'أقل', 'سعر', 'اسعار', 'أسعار', 'اخر', 'آخر',
  'اشترينا', 'بيه', 'بكام', 'كام', 'كم', 'مورد', 'موردين', 'المورد',
  'الموردين', 'توريد', 'توريدات', 'شراء', 'الشراء', 'مشتريات',
  'صنف', 'الصنف', 'اصناف', 'الاصناف', 'صنفين',
  'ايه', 'إيه', 'مين', 'من', 'عند', 'ل', 'لل', 'لصنف', 'للمورد',
  'في', 'فى', 'الشهر', 'شهر', 'ده', 'دي', 'اللي', 'فات', 'الفات',
  'ورد', 'وردلنا', 'لنا', 'جاب', 'اوامر', 'أوامر', 'طلبات', 'فاتوره',
  'فاتورة', 'شركه', 'الشركه', 'شركة', 'رقم', 'وصل', 'وصلنا', 'سجل',
  'تاريخ', 'تعامل', 'اي', 'إي', 'ايه', 'ب', 'به', 'يعني', 'هو', 'هي',
  'كان', 'كانت', 'لو', 'سعره', 'سعرها', 'سعرهم', 'اشتري', 'اشترى',
  'نشتري', 'نشتريه', 'ال', 'فلان',
]);

/** Stop-words stripped when extracting the supplier name. */
const SUPPLIER_STOP = new Set([
  'مورد', 'موردين', 'المورد', 'الموردين', 'ورد', 'وردلنا', 'لنا', 'جاب',
  'وصل', 'وصلنا', 'اشترينا', 'منه', 'من', 'عند', 'سجل', 'تاريخ',
  'تعامل', 'تعاملنا', 'ايه', 'إيه', 'في', 'فى', 'الشهر', 'شهر', 'ده',
  'دي', 'اللي', 'فات', 'الفات', 'شركه', 'الشركه', 'شركة', 'فلان',
  'اي', 'إي', 'ايه', 'وردلنا', 'جابولنا', 'جابولنا', 'ايه', 'هو',
  'كان', 'كانت', 'لو', 'ليه', 'لينا', 'لنا',
]);

function extractItemQuery(rawQuestion: string): string {
  const q = normAr(rawQuestion);
  const tokens = tokenize(q).filter((t) => !ITEM_STOP.has(t));
  return tokens.join(' ').trim();
}

function extractSupplierQuery(rawQuestion: string): string {
  const q = normAr(rawQuestion);
  const tokens = tokenize(q).filter((t) => !SUPPLIER_STOP.has(t));
  return tokens.join(' ').trim();
}

const NAMED_MONTH_RE =
  /(يناير|فبراير|مارس|ابريل|أبريل|مايو|يونيو|يوليو|اغسطس|أغسطس|سبتمبر|اكتوبر|أكتوبر|نوفمبر|ديسمبر)/;
const DATE_RE = /20\d{2}-\d{2}-\d{2}/;

export function detectPurchIntent(rawQuestion: string): PurchDetected | null {
  const q = normAr(rawQuestion);
  const toks = new Set(tokenize(q));
  const has = (...words: string[]): boolean =>
    words.some((w) => q.includes(normAr(w)));
  const hasTok = (...words: string[]): boolean =>
    words.some((w) => toks.has(normAr(w)));
  /** Token match allowing a leading ال/لل («المورد» counts as «مورد»). */
  const hasTokLoose = (...words: string[]): boolean =>
    words.some(
      (w) =>
        toks.has(normAr(w)) ||
        toks.has(`ال${normAr(w)}`) ||
        toks.has(`لل${normAr(w)}`)
    );

  // --- hard exclusions: another intent's family (same family as
  // shift-recon's detectShiftReconIntent guards). Short words are
  // token-checked: «مورد» contains «ورد», «توريدات» contains «تور»,
  // and \b never matches Arabic letters, so \b-anchored regexes are
  // dead code for Arabic — never use them here.
  if (has('تقييم', 'ريفيو', 'مراجعه', 'نجمه')) return null;
  if (has('مستند', 'شهاده', 'بطاقه', 'رخصه', 'جواز', 'وثيقه') || hasTokLoose('عقد')) return null;
  if (has('موافقه', 'اعتماد', 'اعتمد')) return null;
  if (has('عيد ميلاد', 'ميلاد')) return null;
  if (has('شكوي', 'يشتكي', 'اشتكي')) return null;
  if (has('شرطه', 'بلاغ') || hasTokLoose('قسم')) return null;
  if (has('غسيل', 'مغسله', 'مكوي', 'كوايه')) return null;
  if (has('رحله', 'جوله', 'سفاري', 'غوص', 'اسنوركل') || hasTokLoose('تور')) return null;
  if (has('صيانه', 'مكسور', 'سباكه', 'كهربا', 'تكيف') || hasTokLoose('عطل')) return null;
  if (has('حجز', 'ضيف', 'نزيل', 'اقامه')) return null;
  // Named months are never answered with this month's numbers (0c8
  // rule): a question about «مشتريات مارس» returns null so it never
  // gets this month's totals by mistake.
  if (NAMED_MONTH_RE.test(q) || DATE_RE.test(q)) return null;

  const asksAbout = /^(مين|من|متي|متى|فين|اين|كم|ايه|ما|هل|ليه|ازاي|كيف)/.test(q);
  // Imperatives ordering a purchase — a money action, not a question.
  // (Rule 0 also refuses these; this is defence in depth.)
  if (
    !asksAbout &&
    hasTok('اشتري', 'اشتريلي', 'اطلب', 'اعمل', 'سجل', 'انشئ', 'اضف', 'هات', 'جيب', 'جب')
  ) {
    return null;
  }

  const purchContext =
    has('مورد', 'توريد', 'مشتريات', 'اشترينا', 'شراء', 'فاتوره شراء', 'فاتورة شراء') ||
    (has('صنف', 'اصناف') && has('سعر', 'اسعار', 'ارخص'));

  // --- one PO by number (PO-YYYY-NNNN or «أمر شراء رقم N»).
  const poNum = rawQuestion.match(/PO-\d{4}-\d{4}/i)?.[0]?.toUpperCase();
  if (poNum) return { intent: 'purch_po_one', poNumber: poNum };
  const poSuffix = q.match(/امر شراء رقم\s*(\d{1,4})/)?.[1] ?? q.match(/امر الشراء رقم\s*(\d{1,4})/)?.[1];
  if (poSuffix) return { intent: 'purch_po_one', poNumber: `__BY_SUFFIX__:${poSuffix}` };

  // --- cheapest supplier for an item.
  if (has('ارخص', 'أرخص', 'اقل سعر', 'أقل سعر', 'الارخص', 'ارخص سعر')) {
    if (!purchContext && !has('صنف', 'اصناف')) return null;
    const itemQuery = extractItemQuery(rawQuestion);
    return { intent: 'purch_cheapest', itemQuery };
  }

  // --- last purchase price of one item.
  if (
    has('اخر سعر', 'آخر سعر', 'سعر الشراء', 'سعر شراء') ||
    (has('اشترينا') && has('بكام', 'كم', 'كام', 'سعره', 'سعرها')) ||
    (has('اشترينا') && has('سعر'))
  ) {
    if (!purchContext && !has('صنف', 'اصناف')) return null;
    const itemQuery = extractItemQuery(rawQuestion);
    return { intent: 'purch_last_price', itemQuery };
  }

  // --- purchases this / last month.
  if (has('مشتريات', 'اشترينا')) {
    if (has('الشهر اللي فات', 'الشهر الماضي', 'الشهر الفات', 'الشهر السابق')) {
      return { intent: 'purch_month', period: 'last_month' };
    }
    if (has('الشهر ده', 'الشهر الحالي', 'الشهر', 'شهر')) {
      return { intent: 'purch_month', period: 'this_month' };
    }
    // Bare «اشترينا إيه؟» — this month by default.
    if (has('اشترينا')) {
      return { intent: 'purch_month', period: 'this_month' };
    }
    return null;
  }

  // --- open purchase orders.
  if (has('اوامر الشراء', 'أوامر الشراء', 'طلبات الشراء', 'اوامر شراء', 'أوامر شراء', 'طلبات شراء')) {
    return { intent: 'purch_open_pos' };
  }

  // --- one supplier's purchase history. «ورد» is token-checked:
  // «مورد» itself contains «ورد» as a substring, so a substring
  // check would route «المورد الدلتا عليه كام؟» (payables) here.
  if (
    has('مورد', 'موردين') &&
    (hasTokLoose('ورد') ||
      has('جاب', 'وصل', 'اشترينا', 'سجل', 'تعامل', 'تاريخ') ||
      has('ايه', 'إيه'))
  ) {
    const supplierQuery = extractSupplierQuery(rawQuestion);
    return { intent: 'purch_supplier', supplierQuery };
  }

  return null;
}

// ---------------------------------------------------------------- answers

export interface PurchAnswer {
  answer: string;
  rich: PurchasingRich;
  sources: string[];
  notFound?: string;
}

function monthRange(today: string, period: PurchPeriod): { from: string; to: string; label: string } {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  let yy = y;
  let mm = m;
  if (period === 'last_month') {
    mm -= 1;
    if (mm === 0) {
      mm = 12;
      yy -= 1;
    }
  }
  const from = `${yy}-${String(mm).padStart(2, '0')}-01`;
  const lastDay = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  const to = `${yy}-${String(mm).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  const label = period === 'this_month' ? `شهر ${MONTH_NAMES_AR[mm - 1]}` : `شهر ${MONTH_NAMES_AR[mm - 1]} (اللي فات)`;
  return { from, to, label };
}

export async function getPurchCheapestAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  opts: { itemQuery?: string }
): Promise<PurchAnswer> {
  const base = await getBaseCurrency(db, propertyId);
  const today = await todayInPropertyTimezone(db, propertyId);
  const rich = emptyRich('cheapest', base);
  const query = (opts.itemQuery || '').trim();
  if (!query) {
    rich.notFound = 'أنهي صنف؟';
    return {
      answer: 'أنهي صنف عايز أرخص مورد ليه؟ قولي اسم الصنف — مثلًا: «أرخص مورد للسكر؟».',
      rich,
      sources: sourcesFor(today),
      notFound: 'أنهي صنف؟',
    };
  }
  const resolved = await resolveItem(db, propertyId, query);
  if ('notFound' in resolved) {
    rich.notFound = `مفيش صنف بالاسم «${query}»`;
    return {
      answer: `مفيش صنف بالاسم «${query}» في المخزون — تأكد من الاسم وقولي تاني. (لو الصنف جديد ومفيش له فواتير، قولي وأنا أقولك آخر سعر متاح.)`,
      rich,
      sources: sourcesFor(today),
      notFound: rich.notFound,
    };
  }
  if ('ambiguous' in resolved) {
    rich.notFound = 'صنف غير محدد';
    return {
      answer: `الاسم «${query}» يطابق أكتر من صنف: ${resolved.ambiguous.join('، ')}. حدد لي أنهو واحد؟`,
      rich,
      sources: sourcesFor(today),
      notFound: rich.notFound,
    };
  }
  const item = resolved.item;
  rich.itemName = item.name_ar;
  rich.itemSku = item.sku;
  const perSupplier = await latestPricePerSupplier(db, propertyId, item.id);
  if (perSupplier.length === 0) {
    rich.notFound = `مفيش سجل شراء للصنف «${item.name_ar}»`;
    return {
      answer: `الصنف «${item.name_ar}» مفيش له أي سجل شراء (لا أوامر شراء ولا استلام مخزني) — فمفيش سعر أقارن بيه.`,
      rich,
      sources: sourcesFor(today),
      notFound: rich.notFound,
    };
  }
  const rows: PurchPriceRow[] = perSupplier.map((r) => ({
    supplierName: r.supplier_name,
    supplierCode: r.supplier_code,
    price: num(r.price),
    priceDate: r.price_date,
    dateLabel: dayMonthLabel(r.price_date),
    poNumber: r.po_number,
  }));
  rows.sort((a, b) => a.price - b.price || a.priceDate.localeCompare(b.priceDate));
  rich.priceRows = rows;
  const cheapest = rows[0];
  const lines: string[] = [
    `أرخص مورد لـ«${item.name_ar}» هو **${cheapest.supplierName}** — ${fmtMoney(cheapest.price, base)} للوحدة (آخر سعر من أمر ${cheapest.poNumber} بتاريخ ${cheapest.dateLabel}).`,
  ];
  if (rows.length > 1) {
    lines.push('');
    lines.push('المقارنة (أحدث سعر لكل مورد):');
    for (const r of rows) {
      lines.push(`• ${r.supplierName}: ${fmtMoney(r.price, base)} — أمر ${r.poNumber} (${r.dateLabel})`);
    }
  } else {
    lines.push('');
    lines.push('ده المورد الوحيد اللي اشترينا منه الصنف ده — مفيش مورد تاني أقارن بيه.');
  }
  lines.push('');
  lines.push('ملحوظة: المقارنة على أحدث سعر لكل مورد، مش أرخص سعر قديم — سعر قديم ممكن ما يكونش ساري دلوقتي. أوامر المسودة والملغاة مش محسوبة.');
  return { answer: lines.join('\n'), rich, sources: sourcesFor(today) };
}

export async function getPurchLastPriceAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  opts: { itemQuery?: string }
): Promise<PurchAnswer> {
  const base = await getBaseCurrency(db, propertyId);
  const today = await todayInPropertyTimezone(db, propertyId);
  const rich = emptyRich('last_price', base);
  const query = (opts.itemQuery || '').trim();
  if (!query) {
    rich.notFound = 'أنهي صنف؟';
    return {
      answer: 'أنهي صنف عايز آخر سعر ليه؟ قولي اسم الصنف — مثلًا: «آخر سعر اشترينا بيه الرز؟».',
      rich,
      sources: sourcesFor(today),
      notFound: 'أنهي صنف؟',
    };
  }
  const resolved = await resolveItem(db, propertyId, query);
  if ('notFound' in resolved) {
    rich.notFound = `مفيش صنف بالاسم «${query}»`;
    return {
      answer: `مفيش صنف بالاسم «${query}» في المخزون — تأكد من الاسم وقولي تاني.`,
      rich,
      sources: sourcesFor(today),
      notFound: rich.notFound,
    };
  }
  if ('ambiguous' in resolved) {
    rich.notFound = 'صنف غير محدد';
    return {
      answer: `الاسم «${query}» يطابق أكتر من صنف: ${resolved.ambiguous.join('، ')}. حدد لي أنهو واحد؟`,
      rich,
      sources: sourcesFor(today),
      notFound: rich.notFound,
    };
  }
  const item = resolved.item;
  rich.itemName = item.name_ar;
  rich.itemSku = item.sku;
  const line = await latestPoLine(db, propertyId, item.id);
  if (line) {
    rich.lastPrice = {
      price: num(line.price),
      priceDate: line.price_date,
      dateLabel: dayMonthLabel(line.price_date),
      supplierName: line.supplier_name,
      poNumber: line.po_number,
      source: 'PO',
    };
    return {
      answer: `آخر سعر اشترينا بيه «${item.name_ar}» هو ${fmtMoney(line.price, base)} للوحدة — من ${line.supplier_name}، أمر ${line.po_number} بتاريخ ${dayMonthLabel(line.price_date)}.`,
      rich,
      sources: sourcesFor(today),
    };
  }
  const receipt = await latestReceipt(db, propertyId, item.id);
  if (receipt) {
    rich.lastPrice = {
      price: receipt.price,
      priceDate: receipt.priceDate,
      dateLabel: dayMonthLabel(receipt.priceDate),
      supplierName: null,
      poNumber: null,
      source: 'RECEIPT',
    };
    rich.notes.push('مفيش أمر شراء للصنف ده — السعر ده من آخر استلام مخزني، والمورد مش مسجل عليه.');
    return {
      answer: `آخر سعر اشترينا بيه «${item.name_ar}» هو ${fmtMoney(receipt.price, base)} للوحدة — من آخر استلام مخزني بتاريخ ${dayMonthLabel(receipt.priceDate)}. (مفيش أمر شراء مسجل للصنف ده، فالمورد مش معروف من الاستلام.)`,
      rich,
      sources: sourcesFor(today),
    };
  }
  rich.notFound = `مفيش سجل شراء للصنف «${item.name_ar}»`;
  return {
    answer: `الصنف «${item.name_ar}» مفيش له أي سجل شراء — لا أمر شراء ولا استلام مخزني.`,
    rich,
    sources: sourcesFor(today),
    notFound: rich.notFound,
  };
}

export async function getPurchMonthAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  opts: { period: PurchPeriod }
): Promise<PurchAnswer> {
  const base = await getBaseCurrency(db, propertyId);
  const today = await todayInPropertyTimezone(db, propertyId);
  const rich = emptyRich('month', base);
  const { from, to, label } = monthRange(today, opts.period);
  rich.monthLabel = label;
  const invoices = await db
    .prepare(
      `SELECT pi.invoice_number, s.name AS supplier_name, pi.invoice_date,
              pi.total_amount, pi.paid_amount, pi.status
       FROM purchase_invoices pi
       JOIN suppliers s ON s.id = pi.supplier_id
       WHERE pi.property_id = ? AND pi.invoice_date >= ? AND pi.invoice_date <= ?
         AND pi.status != 'RETURNED'
       ORDER BY pi.invoice_date DESC, pi.id DESC`
    )
    .all(propertyId, from, to) as unknown as {
      invoice_number: string;
      supplier_name: string;
      invoice_date: string;
      total_amount: number;
      paid_amount: number;
      status: string;
    }[];
  const pos = await db
    .prepare(
      `SELECT po.id, po.po_number, s.name AS supplier_name, po.order_date,
              po.status, po.total_amount
       FROM purchase_orders po
       JOIN suppliers s ON s.id = po.supplier_id
       WHERE po.property_id = ? AND po.order_date >= ? AND po.order_date <= ?
         AND po.status != 'CANCELLED'
       ORDER BY po.order_date DESC, po.id DESC`
    )
    .all(propertyId, from, to) as unknown as {
      id: number;
      po_number: string;
      supplier_name: string;
      order_date: string;
      status: string;
      total_amount: number;
    }[];
  rich.monthInvoices = invoices.map(toInvoiceRow);
  rich.monthPos = await Promise.all(pos.map((p) => toPoRow(db, p)));
  rich.monthInvoiceTotal = invoices.reduce((s, i) => s + num(i.total_amount), 0);
  rich.monthInvoiceCount = invoices.length;
  rich.monthPaidTotal = invoices.reduce((s, i) => s + num(i.paid_amount), 0);
  rich.monthPoTotal = pos.reduce((s, p) => s + num(p.total_amount), 0);
  rich.monthPoCount = pos.length;
  if (invoices.length === 0 && pos.length === 0) {
    rich.notFound = `مفيش مشتريات ${label}`;
    return {
      answer: `مفيش مشتريات ${label} — لا فواتير شراء ولا أوامر شراء مسجلة في الفترة دي.`,
      rich,
      sources: sourcesFor(today),
      notFound: rich.notFound,
    };
  }
  const lines: string[] = [
    `مشتريات ${label}:`,
    `• فواتير شراء: ${invoices.length} فاتورة بإجمالي ${fmtMoney(rich.monthInvoiceTotal, base)} — منها مدفوع ${fmtMoney(rich.monthPaidTotal, base)}.`,
    `• أوامر شراء: ${pos.length} أمر بإجمالي ${fmtMoney(rich.monthPoTotal, base)}.`,
  ];
  if (invoices.length > 0) {
    lines.push('');
    lines.push('الفواتير:');
    for (const inv of rich.monthInvoices) {
      lines.push(`• ${inv.invoiceNumber} — ${inv.supplierName}: ${fmtMoney(inv.total, base)} (مدفوع ${fmtMoney(inv.paid, base)}) — ${inv.dateLabel}`);
    }
  }
  if (pos.length > 0) {
    lines.push('');
    lines.push('أوامر الشراء:');
    for (const po of rich.monthPos) {
      lines.push(`• ${po.poNumber} — ${po.supplierName}: ${fmtMoney(po.total, base)} (${po.statusAr}) — ${po.dateLabel}`);
    }
  }
  return { answer: lines.join('\n'), rich, sources: sourcesFor(today) };
}

export async function getPurchOpenPosAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser
): Promise<PurchAnswer> {
  const base = await getBaseCurrency(db, propertyId);
  const today = await todayInPropertyTimezone(db, propertyId);
  const rich = emptyRich('open_pos', base);
  const placeholders = OPEN_PO_STATUSES.map(() => '?').join(', ');
  const pos = await db
    .prepare(
      `SELECT po.id, po.po_number, s.name AS supplier_name, po.order_date,
              po.status, po.total_amount
       FROM purchase_orders po
       JOIN suppliers s ON s.id = po.supplier_id
       WHERE po.property_id = ? AND po.status IN (${placeholders})
       ORDER BY po.order_date ASC, po.id ASC
       LIMIT 10`
    )
    .all(propertyId, ...OPEN_PO_STATUSES) as unknown as {
      id: number;
      po_number: string;
      supplier_name: string;
      order_date: string;
      status: string;
      total_amount: number;
    }[];
  rich.openPos = await Promise.all(pos.map((p) => toPoRow(db, p)));
  if (pos.length === 0) {
    rich.notFound = 'مفيش أوامر شراء مفتوحة';
    return {
      answer: 'مفيش أوامر شراء مفتوحة دلوقتي — كل الأوامر إما مستلمة أو ملغاة.',
      rich,
      sources: sourcesFor(today),
      notFound: rich.notFound,
    };
  }
  const total = rich.openPos.reduce((s, p) => s + p.total, 0);
  const lines: string[] = [
    `أوامر الشراء المفتوحة (${pos.length}${pos.length >= 10 ? ' — أول 10' : ''}) بإجمالي ${fmtMoney(total, base)}:`,
    '',
  ];
  for (const po of rich.openPos) {
    lines.push(
      `• ${po.poNumber} — ${po.supplierName}: ${fmtMoney(po.total, base)} (${po.statusAr}) — ${po.dateLabel} — مستلم ${fmtQty(po.receivedQty)} من ${fmtQty(po.orderedQty)}`
    );
  }
  return { answer: lines.join('\n'), rich, sources: sourcesFor(today) };
}

export async function getPurchSupplierAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  opts: { supplierQuery?: string }
): Promise<PurchAnswer> {
  const base = await getBaseCurrency(db, propertyId);
  const today = await todayInPropertyTimezone(db, propertyId);
  const rich = emptyRich('supplier', base);
  const query = (opts.supplierQuery || '').trim();
  if (!query) {
    rich.notFound = 'أنهي مورد؟';
    return {
      answer: 'أنهي مورد عايز تعرف ورد لنا إيه؟ قولي اسم المورد — مثلًا: «المورد الدلتا ورد لنا إيه؟».',
      rich,
      sources: sourcesFor(today),
      notFound: 'أنهي مورد؟',
    };
  }
  const resolved = await resolveSupplier(db, propertyId, query);
  if ('notFound' in resolved) {
    rich.notFound = `مفيش مورد بالاسم «${query}»`;
    return {
      answer: `مفيش مورد بالاسم «${query}» — تأكد من الاسم وقولي تاني. الموردين المسجلين دلوقتي: ${(await db
        .prepare(`SELECT name FROM suppliers WHERE property_id = ? AND is_active ORDER BY name`)
        .all(propertyId))
        .map((r) => (r as { name: string }).name)
        .join('، ') || 'مفيش موردين مسجلين'}.`,
      rich,
      sources: sourcesFor(today),
      notFound: rich.notFound,
    };
  }
  if ('ambiguous' in resolved) {
    rich.notFound = 'مورد غير محدد';
    return {
      answer: `الاسم «${query}» يطابق أكتر من مورد: ${resolved.ambiguous.join('، ')}. حدد لي أنهو واحد؟`,
      rich,
      sources: sourcesFor(today),
      notFound: rich.notFound,
    };
  }
  const supplier = resolved.supplier;
  rich.supplierName = supplier.name;
  rich.supplierCode = supplier.code;
  const pos = await db
    .prepare(
      `SELECT po.id, po.po_number, s.name AS supplier_name, po.order_date,
              po.status, po.total_amount
       FROM purchase_orders po
       JOIN suppliers s ON s.id = po.supplier_id
       WHERE po.property_id = ? AND po.supplier_id = ?
       ORDER BY po.order_date DESC, po.id DESC LIMIT 5`
    )
    .all(propertyId, supplier.id) as unknown as {
      id: number;
      po_number: string;
      supplier_name: string;
      order_date: string;
      status: string;
      total_amount: number;
    }[];
  const invoices = await db
    .prepare(
      `SELECT pi.invoice_number, s.name AS supplier_name, pi.invoice_date,
              pi.total_amount, pi.paid_amount, pi.status
       FROM purchase_invoices pi
       JOIN suppliers s ON s.id = pi.supplier_id
       WHERE pi.property_id = ? AND pi.supplier_id = ?
       ORDER BY pi.invoice_date DESC, pi.id DESC LIMIT 5`
    )
    .all(propertyId, supplier.id) as unknown as {
      invoice_number: string;
      supplier_name: string;
      invoice_date: string;
      total_amount: number;
      paid_amount: number;
      status: string;
    }[];
  const totals = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM purchase_orders WHERE property_id = ? AND supplier_id = ? AND status != 'CANCELLED') AS po_count,
         (SELECT COALESCE(SUM(total_amount), 0) FROM purchase_orders WHERE property_id = ? AND supplier_id = ? AND status != 'CANCELLED') AS po_total,
         (SELECT COUNT(*) FROM purchase_orders WHERE property_id = ? AND supplier_id = ? AND status IN ('DRAFT','REQUESTED','APPROVED','PARTIAL_RECEIVED')) AS open_count,
         (SELECT COUNT(*) FROM purchase_orders WHERE property_id = ? AND supplier_id = ? AND status = 'CANCELLED') AS cancelled_count,
         (SELECT COUNT(*) FROM purchase_invoices WHERE property_id = ? AND supplier_id = ? AND status != 'RETURNED') AS inv_count,
         (SELECT COALESCE(SUM(total_amount), 0) FROM purchase_invoices WHERE property_id = ? AND supplier_id = ? AND status != 'RETURNED') AS inv_total,
         (SELECT COALESCE(SUM(paid_amount), 0) FROM purchase_invoices WHERE property_id = ? AND supplier_id = ? AND status != 'RETURNED') AS paid_total,
         (SELECT COUNT(*) FROM purchase_invoices WHERE property_id = ? AND supplier_id = ? AND status = 'RETURNED') AS returned_count`
    )
    .get(
      propertyId, supplier.id,
      propertyId, supplier.id,
      propertyId, supplier.id,
      propertyId, supplier.id,
      propertyId, supplier.id,
      propertyId, supplier.id,
      propertyId, supplier.id,
      propertyId, supplier.id
    ) as {
      po_count: number;
      po_total: number;
      open_count: number;
      cancelled_count: number;
      inv_count: number;
      inv_total: number;
      paid_total: number;
      returned_count: number;
    };
  rich.supplierTotals = {
    poCount: num(totals.po_count),
    poTotal: num(totals.po_total),
    invoiceCount: num(totals.inv_count),
    invoiceTotal: num(totals.inv_total),
    paidTotal: num(totals.paid_total),
    openPoCount: num(totals.open_count),
    cancelledPoCount: num(totals.cancelled_count),
    returnedInvoiceCount: num(totals.returned_count),
  };
  rich.supplierPos = await Promise.all(pos.map((p) => toPoRow(db, p)));
  rich.supplierInvoices = invoices.map(toInvoiceRow);
  if (num(totals.po_count) === 0 && num(totals.inv_count) === 0) {
    rich.notFound = `المورد ${supplier.name} مفيش له أي تعامل شراء مسجل`;
    return {
      answer: `المورد «${supplier.name}» مسجل عندنا، بس مفيش له أي أمر شراء ولا فاتورة شراء مسجلة لحد دلوقتي.`,
      rich,
      sources: sourcesFor(today),
      notFound: rich.notFound,
    };
  }
  const lines: string[] = [
    `المورد «${supplier.name}» ورد لنا:`,
    `• أوامر شراء: ${totals.po_count} أمر بإجمالي ${fmtMoney(totals.po_total, base)} (منها ${totals.open_count} مفتوح).`,
    `• فواتير شراء: ${totals.inv_count} فاتورة بإجمالي ${fmtMoney(totals.inv_total, base)} — مدفوع منها ${fmtMoney(totals.paid_total, base)}.`,
  ];
  if (num(totals.cancelled_count) > 0) {
    lines.push(`• ملحوظة: فيه ${totals.cancelled_count} أمر ملغي مش محسوب في الإجمالي.`);
  }
  if (pos.length > 0) {
    lines.push('');
    lines.push('آخر أوامر الشراء:');
    for (const po of rich.supplierPos) {
      lines.push(`• ${po.poNumber}: ${fmtMoney(po.total, base)} (${po.statusAr}) — ${po.dateLabel}`);
    }
  }
  if (invoices.length > 0) {
    lines.push('');
    lines.push('آخر الفواتير:');
    for (const inv of rich.supplierInvoices) {
      lines.push(`• ${inv.invoiceNumber}: ${fmtMoney(inv.total, base)} (مدفوع ${fmtMoney(inv.paid, base)}) — ${inv.dateLabel}`);
    }
  }
  return { answer: lines.join('\n'), rich, sources: sourcesFor(today) };
}

export async function getPurchPoOneAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  opts: { poNumber?: string }
): Promise<PurchAnswer> {
  const base = await getBaseCurrency(db, propertyId);
  const today = await todayInPropertyTimezone(db, propertyId);
  const rich = emptyRich('po_one', base);
  const raw = (opts.poNumber || '').trim();
  if (!raw) {
    rich.notFound = 'أنهي أمر شراء؟';
    return {
      answer: 'أنهي أمر شراء؟ قولي رقمه — مثلًا: «أمر شراء رقم 1» أو «PO-2026-0001».',
      rich,
      sources: sourcesFor(today),
      notFound: 'أنهي أمر شراء؟',
    };
  }
  let po: {
    id: number;
    po_number: string;
    supplier_name: string;
    order_date: string;
    expected_date: string | null;
    status: string;
    subtotal: number;
    tax_amount: number;
    total_amount: number;
    notes: string | null;
  } | undefined;
  if (raw.startsWith('__BY_SUFFIX__:')) {
    // Zero-pad the suffix like shift recon does: «رقم 1» means
    // PO-YYYY-0001, and LIKE '%-1' would never match it.
    const suffix = raw.slice('__BY_SUFFIX__:'.length).padStart(4, '0');
    po = await db
      .prepare(
        `SELECT po.id, po.po_number, s.name AS supplier_name, po.order_date,
                po.expected_date, po.status, po.subtotal, po.tax_amount,
                po.total_amount, po.notes
         FROM purchase_orders po
         JOIN suppliers s ON s.id = po.supplier_id
         WHERE po.property_id = ? AND po.po_number LIKE ? ESCAPE '\\'
         ORDER BY po.po_number DESC LIMIT 1`
      )
      .get(propertyId, `%-${escapeLike(suffix)}`) as typeof po;
  } else {
    po = await db
      .prepare(
        `SELECT po.id, po.po_number, s.name AS supplier_name, po.order_date,
                po.expected_date, po.status, po.subtotal, po.tax_amount,
                po.total_amount, po.notes
         FROM purchase_orders po
         JOIN suppliers s ON s.id = po.supplier_id
         WHERE po.property_id = ? AND po.po_number = ?`
      )
      .get(propertyId, raw) as typeof po;
  }
  if (!po) {
    rich.notFound = `مفيش أمر شراء برقم «${raw.replace('__BY_SUFFIX__:', '')}»`;
    return {
      answer: `مفيش أمر شراء برقم «${raw.replace('__BY_SUFFIX__:', '')}» — تأكد من الرقم وقولي تاني.`,
      rich,
      sources: sourcesFor(today),
      notFound: rich.notFound,
    };
  }
  const poRow = await toPoRow(db, {
    po_number: po.po_number,
    supplier_name: po.supplier_name,
    order_date: po.order_date,
    status: po.status,
    total_amount: po.total_amount,
    id: po.id,
  });
  const lines = await db
    .prepare(
      `SELECT i.name_ar AS item_name, i.sku AS sku, i.uom AS uom,
              pol.quantity, pol.received_qty, pol.unit_cost, pol.line_total
       FROM purchase_order_lines pol
       JOIN inventory_items i ON i.id = pol.item_id
       WHERE pol.purchase_order_id = ?
       ORDER BY pol.id ASC`
    )
    .all(po.id) as unknown as {
      item_name: string;
      sku: string;
      uom: string;
      quantity: number;
      received_qty: number;
      unit_cost: number;
      line_total: number;
    }[];
  const richLines: PurchLineRow[] = lines.map((l) => ({
    itemName: l.item_name,
    sku: l.sku,
    uom: l.uom,
    quantity: num(l.quantity),
    receivedQty: num(l.received_qty),
    unitCost: num(l.unit_cost),
    lineTotal: num(l.line_total),
  }));
  rich.poOne = { po: poRow, lines: richLines };
  rich.supplierName = po.supplier_name;
  const textLines: string[] = [
    `أمر الشراء ${po.po_number} — ${po.supplier_name} (${poRow.statusAr}) — بتاريخ ${poRow.dateLabel}${po.expected_date ? ` — متوقع ${dayMonthLabel(po.expected_date)}` : ''}:`,
    `• الإجمالي: ${fmtMoney(po.total_amount, base)} (قبل الضريبة ${fmtMoney(po.subtotal, base)} + ضريبة ${fmtMoney(po.tax_amount, base)}) — مستلم ${fmtQty(poRow.receivedQty)} من ${fmtQty(poRow.orderedQty)}.`,
  ];
  if (richLines.length > 0) {
    textLines.push('');
    textLines.push('الأصناف:');
    for (const l of richLines) {
      textLines.push(
        `• ${l.itemName}: ${fmtQty(l.quantity)} ${l.uom} × ${fmtMoney(l.unitCost, base)} = ${fmtMoney(l.lineTotal, base)} (مستلم ${fmtQty(l.receivedQty)})`
      );
    }
  } else {
    textLines.push('');
    textLines.push('الأمر ده مفيش عليه أصناف مسجلة.');
  }
  return { answer: textLines.join('\n'), rich, sources: sourcesFor(today) };
}
