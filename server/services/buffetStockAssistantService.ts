import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getBaseCurrency, storedRateOrNull } from './fxService.ts';
import { getBookingFinancialSummary, getBookingFinancialSummaries } from './reservationService.ts';
import { addDaysISO, formatDateISO, roundMoney } from '../utils/crypto.ts';


/**
 * Buffet & stock for the Kelany assistant (read-only).
 *
 * «إيه اللي ناقص في البوفيه؟» / «مبيعات البوفيه النهاردة كام؟» /
 * «إيه أكتر حاجة بتتباع؟» / «الطلبات اللي لسه متحصلة كام؟» /
 * «تكلفة وصفة الشاي كام؟» / «حسابات الموظفين في البوفيه إيه؟» —
 * one answer from the SAME sources the Buffet page uses, never a
 * parallel definition that could drift:
 * - Today's sales + due split: the exact queries `getBuffetToday`
 *   (assistantService) runs — the same numbers as /api/fb/manager
 *   (sales net of tax, cost, profit, discounts, orders count;
 *   guest due = open ROOM_CHARGE orders capped per booking at the
 *   folio's unpaid balance; staff due; credit due).
 * - Low stock: the exact query `getLowStock` runs (FB warehouses
 *   only, quantity <= reorder level) + the /fb/manager purchase
 *   list (target = 2x reorder level, packs where bought so,
 *   est. cost for whole packs) + tomorrow's forecast (covers +
 *   top recipe item's components). PLUS active menu items with
 *   zero servings left (same stock_available math as /fb/manage) —
 *   the cashier-facing «خلصت».
 * - Top sellers: the exact /fb/manager itemStats query (all time,
 *   or today when the question says so): qty, revenue, cost,
 *   profit, margin per menu item.
 * - Open invoices: open ROOM_CHARGE orders (is_archived = 0,
 *   payment_status != 'VOIDED') with per-order remaining =
 *   total − APPROVED per-order payments (migration 017 — the same
 *   subquery openRoomBuffetDue uses), room + guest per order; the
 *   headline guest due is the folio-capped total, and a note says
 *   so when the cap binds.
 * - Recipe cost: `recipeCostForItem` (sum of ingredient quantity
 *   × inventory avg cost) + the /fb/manage margin + stock_available
 *   math (RECIPE: min over ingredients of floor(stock / qty);
 *   STOCK: floor(fbStockTotal / stock_qty_per_sale)).
 * - Staff accounts: `staffBalance` (posted STAFF orders with
 *   payment_status CHARGED_TO_ROOM minus staff_buffet_payments)
 *   per employee — never a salary, never a stored balance.
 *
 * The hard rules (MEMORY.md, buffet):
 * - Buffet remaining is ALWAYS separate from the room folio — the
 *   guest due here is capped at what the guest still owes, and the
 *   answer says so.
 * - Orders are for checked-in guests only; walk-in orders are paid
 *   at the till and never open a card — the open-invoice list only
 *   ever shows ROOM_CHARGE orders (+ staff + credit summaries).
 * - Nothing is «محصَّل» until money actually arrived (APPROVED
 *   payments only; PENDING_GATEWAY excluded).
 * - Profit/cost/margin are manager + accountant-side only
 *   (canSeeBuffetProfit — the same rule as the existing
 *   buffet_sales answer): a receptionist sees sales, prices and
 *   quantities, never cost/profit/margin words.
 * - Salaries NEVER appear in any answer.
 *
 * The assistant executes nothing: placing orders, paying invoices,
 * settling staff accounts, editing recipes and buying stock stay in
 * the Buffet page.
 */

/** Local Arabic normaliser — same rules as the assistant's
 * normalizeArabic (kept local: this service must not import
 * assistantService, which imports this service). */
function normalizeAr(s: string): string {
  const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
  return s
    .replace(/[٠-٩]/g, (d) => String(ARABIC_DIGITS.indexOf(d)))
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[ً-ٰٓـ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function fmtMoney(n: number, currency: string): string {
  const v = Number(n || 0);
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

function fmtQty(n: number): string {
  return Number(n || 0).toLocaleString('en-US');
}

export interface FbLowStockItem {
  itemId: number;
  nameAr: string;
  warehouseNameAr: string;
  quantity: number;
  totalQty: number;
  uom: string;
  reorderLevel: number;
  toBuy: number;
  packsToBuy: number;
  packUnit: string;
  estCost: number;
  forecastQty: number;
}

export interface FbZeroServingItem {
  id: number;
  code: string;
  nameAr: string;
  itemType: string;
  salePrice: number;
}

export interface FbTopSellerItem {
  id: number;
  code: string;
  nameAr: string;
  salePrice: number;
  qtySold: number;
  revenue: number;
  cost: number;
  profit: number;
  margin: number;
}

export interface FbOpenInvoiceItem {
  orderId: number;
  orderNumber: string;
  bookingNumber: string;
  roomNumber: string;
  guestName: string;
  total: number;
  paid: number;
  remaining: number;
  createdAt: string;
}

export interface FbRecipeIngredient {
  nameAr: string;
  quantity: number;
  uom: string;
  avgCost: number;
}

export interface FbRecipeItem {
  id: number;
  code: string;
  nameAr: string;
  categoryNameAr: string;
  itemType: string;
  salePrice: number;
  cost: number;
  profit: number;
  margin: number;
  recipeCost: number | null;
  stockAvailable: number | null;
  ingredients: FbRecipeIngredient[];
}

export interface FbStaffAccountItem {
  employeeId: number;
  employeeName: string;
  total: number;
  paid: number;
  remaining: number;
  ordersCount: number;
}

export interface FbCreditAccountItem {
  customerId: number;
  customerName: string;
  total: number;
  paid: number;
  remaining: number;
}

export interface BuffetRich {
  kind: 'buffet';
  section: 'low_stock' | 'sales' | 'top_sellers' | 'open_invoices' | 'recipe' | 'staff_accounts';
  date: string;
  baseCurrency: string;
  canSeeProfit: boolean;
  todayOnly: boolean;
  summary: {
    sales: number;
    cost: number;
    profit: number;
    discounts: number;
    ordersCount: number;
    dueGuests: number;
    dueStaff: number;
    dueCredit: number;
    dueTotal: number;
    lowCount: number;
    openInvoicesCount: number;
    openInvoicesTotal: number;
  };
  lowStock: FbLowStockItem[];
  zeroServing: FbZeroServingItem[];
  forecast: { date: string; covers: number; rooms: number; boxName: string } | null;
  topSellers: FbTopSellerItem[];
  invoices: FbOpenInvoiceItem[];
  recipe: FbRecipeItem | null;
  recipeTop: FbRecipeItem[];
  staffAccounts: FbStaffAccountItem[];
  creditAccounts: FbCreditAccountItem[];
  unconvertedCurrencies: string[];
}

export function canSeeBuffet(user: AuthUser): boolean {
  return user.permissions.includes('fb.view');
}

/* ------------------------- shared queries ------------------------- */

/** Today's orders — same query as getBuffetToday / /fb/manager. */
async function todaySales(db: Db, propertyId: number, today: string) {
  const orders = await db
    .prepare(
      `SELECT subtotal, discount_amount, tax_amount, total_amount, total_cost FROM pos_orders
       WHERE property_id = ? AND created_at >= ? AND created_at < ? AND payment_status != 'VOIDED'`
    )
    .all(propertyId, today, addDaysISO(today, 1)) as Array<{ subtotal: number; discount_amount: number; tax_amount: number; total_amount: number; total_cost: number }>;
  const sales = roundMoney(orders.reduce((s, o) => s + Number(o.total_amount || 0) - Number(o.tax_amount || 0), 0));
  const cost = roundMoney(orders.reduce((s, o) => s + Number(o.total_cost || 0), 0));
  return {
    sales,
    cost,
    profit: roundMoney(sales - cost),
    discounts: roundMoney(orders.reduce((s, o) => s + Number(o.discount_amount || 0), 0)),
    ordersCount: orders.length
  };
}

/** Due split — same queries as getBuffetToday / /fb/manager. */
async function buffetDueSplit(db: Db, propertyId: number) {
  const baseCurrency = await getBaseCurrency(db, propertyId);
  const guestRows = await db
    .prepare(
      `SELECT booking_id, COALESCE(SUM(total_amount - COALESCE(
         (SELECT SUM(CASE WHEN p.direction = 'REFUND' THEN -p.amount ELSE p.amount END) FROM payments p
          WHERE p.pos_order_id = po.id AND p.property_id = ?
            AND p.status = 'APPROVED' AND p.direction IN ('INBOUND', 'REFUND')
            AND p.gateway_status != 'PENDING_GATEWAY'), 0)), 0) AS t
       FROM pos_orders po
       WHERE property_id = ? AND order_type = 'ROOM_CHARGE' AND NOT is_archived AND payment_status != 'VOIDED'
       GROUP BY booking_id`
    )
    .all(propertyId, propertyId) as Array<{ booking_id: number; t: number }>;
  let dueGuests = 0;
  const unconverted = new Set<string>();
  // QA 2026-12-25 (perf): batched twin + one rate lookup per distinct
  // currency (was ~14 queries per booking with an open buffet order).
  // Identical values; missing booking keeps old defaults ('EGP', 0).
  const fins = await getBookingFinancialSummaries(db, guestRows.map((r) => Number(r.booking_id)));
  const rateByCurrency = new Map<string, number | null>();
  for (const r of guestRows) {
    const fin = fins.get(Number(r.booking_id));
    const orderRemaining = Number(r.t || 0);
    const finCurrency = fin ? String(fin.currency || baseCurrency) : 'EGP';
    if (!rateByCurrency.has(finCurrency)) {
      rateByCurrency.set(finCurrency, await storedRateOrNull(db, propertyId, finCurrency, baseCurrency));
    }
    const rate = rateByCurrency.get(finCurrency) ?? null;
    if (rate === null) {
      unconverted.add(finCurrency.toUpperCase());
      dueGuests = roundMoney(dueGuests + orderRemaining);
      continue;
    }
    dueGuests = roundMoney(dueGuests + Math.min(orderRemaining, roundMoney(Math.max(0, fin?.guestDue ?? 0) * rate)));
  }
  const staffDueRow = await db
    .prepare(
      `SELECT COALESCE(SUM(po.total_amount), 0) - COALESCE((SELECT SUM(amount) FROM staff_buffet_payments WHERE property_id = ?), 0) AS due
       FROM pos_orders po WHERE po.property_id = ? AND po.buyer_type = 'STAFF' AND po.payment_status = 'CHARGED_TO_ROOM'`
    )
    .get(propertyId, propertyId) as { due: number };
  const dueStaff = roundMoney(Math.max(0, Number(staffDueRow.due || 0)));
  const creditTot = await db
    .prepare(`SELECT COALESCE(SUM(total_amount), 0) AS t FROM pos_orders WHERE property_id = ? AND credit_customer_id IS NOT NULL AND payment_status != 'VOIDED'`)
    .get(propertyId) as { t: number };
  const creditPaid = await db
    .prepare(`SELECT COALESCE(SUM(amount), 0) AS p FROM fb_credit_payments WHERE property_id = ?`)
    .get(propertyId) as { p: number };
  const dueCredit = roundMoney(Math.max(0, Number(creditTot.t || 0) - Number(creditPaid.p || 0)));
  return {
    dueGuests,
    dueStaff,
    dueCredit,
    dueTotal: roundMoney(dueGuests + dueStaff + dueCredit),
    unconverted: [...unconverted].sort()
  };
}

/** Total stock of one inventory item across ALL buffet locations —
 * same as fbStockTotal in operationsRoutes. */
async function fbStockTotal(db: Db, propertyId: number, itemId: number): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(sb.quantity), 0) AS t FROM stock_balances sb
       JOIN warehouses w ON w.id = sb.warehouse_id
       WHERE w.property_id = ? AND w.department = 'FB' AND sb.item_id = ?`
    )
    .get(propertyId, itemId) as { t: number };
  return Number(row?.t || 0);
}

/** Recipe cost = sum over ingredients (quantity × inventory avg cost) —
 * same as recipeCostForItem in operationsRoutes. */
async function recipeCostForItem(db: Db, menuItemId: number): Promise<number> {
  const ings = await db
    .prepare(
      `SELECT ri.quantity, ii.avg_cost FROM recipe_ingredients ri
       JOIN inventory_items ii ON ii.id = ri.inventory_item_id
       WHERE ri.menu_item_id = ?`
    )
    .all(menuItemId) as Array<{ quantity: number; avg_cost: number }>;
  return roundMoney(ings.reduce((s, i) => s + Number(i.quantity || 0) * Number(i.avg_cost || 0), 0));
}

/** Tomorrow's forecast — same as /fb/manager (covers + top recipe
 * item's components). Returns per-inventory-item forecast quantities. */
async function tomorrowForecast(db: Db, propertyId: number, today: string) {
  const tomorrowDate = new Date(new Date(`${today}T00:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10);
  const stayRows = await db
    .prepare(
      `SELECT COALESCE(SUM(adults + children), 0) AS covers, COUNT(*) AS rooms,
              COALESCE(SUM(CASE WHEN check_in_date = ? THEN 1 ELSE 0 END), 0) AS arrivals
       FROM stays WHERE property_id = ? AND status IN ('CONFIRMED','CHECKED_IN')
         AND check_in_date <= ? AND check_out_date > ?`
    )
    .get(tomorrowDate, propertyId, tomorrowDate, tomorrowDate) as { covers: number; rooms: number; arrivals: number };
  const covers = Number(stayRows.covers || 0);
  const topRecipe = await db
    .prepare(
      `SELECT mi.id, mi.name_ar FROM menu_items mi
       JOIN pos_order_lines pol ON pol.menu_item_id = mi.id
       JOIN pos_orders po ON po.id = pol.pos_order_id
       WHERE mi.property_id = ? AND mi.item_type = 'RECIPE' AND po.property_id = ?
         AND po.created_at >= ?
       GROUP BY mi.id ORDER BY SUM(pol.quantity) DESC LIMIT 1`
    )
    .get(propertyId, propertyId, addDaysISO(today, -30)) as { id: number; name_ar: string } | undefined;
  const forecastByItem = new Map<number, number>();
  if (topRecipe && covers > 0) {
    const comps = await db
      .prepare(`SELECT ri.inventory_item_id, ri.quantity FROM recipe_ingredients ri WHERE ri.menu_item_id = ?`)
      .all(topRecipe.id) as Array<{ inventory_item_id: number; quantity: number }>;
    for (const c of comps) {
      forecastByItem.set(c.inventory_item_id, roundMoney(covers * Number(c.quantity || 0)));
    }
  }
  return {
    forecast: { date: tomorrowDate, covers, rooms: Number(stayRows.rooms || 0), boxName: topRecipe ? topRecipe.name_ar : '' },
    forecastByItem
  };
}

/* ------------------------- low stock ------------------------- */

async function lowStockList(db: Db, propertyId: number): Promise<{ items: FbLowStockItem[]; forecast: { date: string; covers: number; rooms: number; boxName: string } }> {
  const today = formatDateISO();
  const { forecast, forecastByItem } = await tomorrowForecast(db, propertyId, today);
  const rows = await db
    .prepare(
      `SELECT sb.warehouse_id, w.name_ar AS warehouse_name_ar, w.code AS warehouse_code,
              ii.id AS item_id, ii.sku, ii.name_ar, ii.uom, ii.reorder_level, ii.avg_cost, ii.pack_size, ii.pack_unit,
              sb.quantity
       FROM stock_balances sb
       JOIN warehouses w ON w.id = sb.warehouse_id
       JOIN inventory_items ii ON ii.id = sb.item_id
       WHERE sb.property_id = ? AND w.department = 'FB' AND sb.quantity <= ii.reorder_level
       ORDER BY sb.quantity ASC`
    )
    .all(propertyId) as Array<{
    warehouse_id: number; warehouse_name_ar: string; warehouse_code: string;
    item_id: number; sku: string; name_ar: string; uom: string;
    reorder_level: number; avg_cost: number; pack_size: number; pack_unit: string; quantity: number;
  }>;
  // One line per item (an item low in two locations appears once),
  // target = max(2x reorder level, tomorrow's forecast) — same as
  // /fb/manager's purchaseList.
  const purchaseRows = new Map<number, (typeof rows)[number]>();
  for (const r of rows) if (!purchaseRows.has(r.item_id)) purchaseRows.set(r.item_id, r);
  for (const [itemId, fq] of forecastByItem) {
    if (purchaseRows.has(itemId)) continue;
    const totalQty = await fbStockTotal(db, propertyId, itemId);
    if (fq <= totalQty) continue;
    const info = await db
      .prepare(`SELECT id AS item_id, sku, name_ar, uom, reorder_level, avg_cost, pack_size, pack_unit FROM inventory_items WHERE id = ? AND property_id = ?`)
      .get(itemId, propertyId) as
      | { item_id: number; sku: string; name_ar: string; uom: string; reorder_level: number; avg_cost: number; pack_size: number; pack_unit: string }
      | undefined;
    if (info) purchaseRows.set(itemId, { ...info, warehouse_id: 0, warehouse_name_ar: '', warehouse_code: '', quantity: totalQty });
  }
  const items = await Promise.all([...purchaseRows.values()].map(async (r) => {
    const totalQty = await fbStockTotal(db, propertyId, r.item_id);
    const forecastQty = forecastByItem.get(r.item_id) || 0;
    const target = Math.max(Number(r.reorder_level || 0) * 2, forecastQty > 0 ? Math.ceil(forecastQty) : 0);
    const toBuy = Math.max(0, roundMoney(target - totalQty));
    const packs = Number(r.pack_size || 0) > 1 ? Math.ceil(toBuy / Number(r.pack_size)) : 0;
    return {
      itemId: r.item_id,
      nameAr: r.name_ar,
      warehouseNameAr: r.warehouse_name_ar,
      quantity: Number(r.quantity || 0),
      totalQty,
      uom: r.uom,
      reorderLevel: Number(r.reorder_level || 0),
      toBuy,
      packsToBuy: packs,
      packUnit: r.pack_unit || '',
      estCost: roundMoney((packs > 0 ? packs * Number(r.pack_size || 0) : toBuy) * Number(r.avg_cost || 0)),
      forecastQty
    };
  }));
  return { items, forecast };
}

/** Active menu items with zero servings left — same stock_available
 * math as /fb/manage (RECIPE: min over ingredients of
 * floor(stock / qty); STOCK: floor(fbStockTotal / stock_qty_per_sale)). */
async function zeroServingItems(db: Db, propertyId: number): Promise<FbZeroServingItem[]> {
  const items = await db
    .prepare(
      `SELECT id, code, name_ar, item_type, sale_price, inventory_item_id, stock_qty_per_sale
       FROM menu_items WHERE property_id = ? AND is_active ORDER BY id`
    )
    .all(propertyId) as Array<{ id: number; code: string; name_ar: string; item_type: string; sale_price: number; inventory_item_id: number | null; stock_qty_per_sale: number }>;
  const out: FbZeroServingItem[] = [];
  for (const it of items) {
    const ingredients = await db
      .prepare(`SELECT ri.inventory_item_id, ri.quantity FROM recipe_ingredients ri WHERE ri.menu_item_id = ?`)
      .all(it.id) as Array<{ inventory_item_id: number; quantity: number }>;
    let stockAvailable: number | null = null;
    if (ingredients.length > 0) {
      stockAvailable = Infinity;
      for (const ing of ingredients) {
        stockAvailable = Math.min(stockAvailable, Math.floor(await fbStockTotal(db, propertyId, ing.inventory_item_id) / Number(ing.quantity || 1)));
      }
      if (stockAvailable === Infinity) stockAvailable = 0;
    } else if (it.item_type === 'STOCK' && it.inventory_item_id) {
      stockAvailable = Math.floor(await fbStockTotal(db, propertyId, it.inventory_item_id) / Number(it.stock_qty_per_sale || 1));
    }
    if (stockAvailable !== null && stockAvailable <= 0) {
      out.push({ id: it.id, code: it.code, nameAr: it.name_ar, itemType: it.item_type, salePrice: Number(it.sale_price || 0) });
    }
  }
  return out;
}

async function richBase(
  db: Db,
  propertyId: number,
  section: BuffetRich['section'],
  todayOnly: boolean,
  canSeeProfit: boolean
): Promise<BuffetRich> {
  const today = formatDateISO();
  const base = await getBaseCurrency(db, propertyId);
  const sales = await todaySales(db, propertyId, today);
  const due = await buffetDueSplit(db, propertyId);
  const { items } = await lowStockList(db, propertyId);
  const invoices = await openInvoicesList(db, propertyId);
  return {
    kind: 'buffet',
    section,
    date: today,
    baseCurrency: base,
    canSeeProfit,
    todayOnly,
    summary: {
      sales: sales.sales,
      cost: sales.cost,
      profit: sales.profit,
      discounts: sales.discounts,
      ordersCount: sales.ordersCount,
      dueGuests: due.dueGuests,
      dueStaff: due.dueStaff,
      dueCredit: due.dueCredit,
      dueTotal: due.dueTotal,
      lowCount: items.length,
      openInvoicesCount: invoices.length,
      openInvoicesTotal: roundMoney(invoices.reduce((s, i) => s + i.remaining, 0))
    },
    lowStock: items,
    zeroServing: await zeroServingItems(db, propertyId),
    forecast: null,
    topSellers: [],
    invoices,
    recipe: null,
    recipeTop: [],
    staffAccounts: [],
    creditAccounts: [],
    unconvertedCurrencies: due.unconverted
  };
}

export async function getFbLowStockAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  canSeeProfit: boolean
): Promise<{ answer: string; rich: BuffetRich; sources: string[] }> {
  const today = formatDateISO();
  const base = await getBaseCurrency(db, propertyId);
  const { items, forecast } = await lowStockList(db, propertyId);
  const zero = await zeroServingItems(db, propertyId);
  const rich = await richBase(db, propertyId, 'low_stock', false, canSeeProfit);
  rich.lowStock = items;
  rich.zeroServing = zero;
  rich.forecast = forecast;
  const lines: string[] = [];
  if (items.length === 0 && zero.length === 0) {
    return {
      answer: 'لا توجد نواقص في مخزن البوفيه حاليًا — كل الأصناف فوق حد إعادة الطلب، وكل أصناف القائمة متاحة للبيع.',
      rich,
      sources: [`مدير البوفيه • ${today}`]
    };
  }
  lines.push(`النواقص في مخزن البوفيه: ${items.length} صنف${zero.length > 0 ? `، و${zero.length} صنف من القائمة نفدت حصصه` : ''}.`);
  for (const i of items.slice(0, 5)) {
    // Purchase cost is manager-side only: reception sees quantities
    // and packs, never the «تكلفة تقديرية» words.
    const costPart = canSeeProfit ? ` بتكلفة تقديرية ${fmtMoney(i.estCost, base)}` : '';
    lines.push(
      `• ${i.nameAr}${i.warehouseNameAr ? ` (${i.warehouseNameAr})` : ''}: المتبقي ${fmtQty(i.totalQty)} ${i.uom} — نشتري ${fmtQty(i.toBuy)} ${i.uom}${i.packsToBuy > 0 ? ` (${i.packsToBuy} ${i.packUnit || 'عبوة'})` : ''}${costPart}${i.forecastQty > 0 ? ` — منها ${fmtQty(i.forecastQty)} ${i.uom} لتغطية بكرة` : ''}.`
    );
  }
  if (items.length > 5) lines.push(`— والإجمالي ${items.length} صنف ناقص.`);
  if (zero.length > 0) {
    lines.push(`أصناف نفدت من القائمة (صفر حصة متاحة): ${zero.slice(0, 5).map((z) => `${z.nameAr} (${fmtMoney(z.salePrice, base)})`).join('، ')}${zero.length > 5 ? ` — والإجمالي ${zero.length} صنف` : ''}.`);
  }
  if (forecast.covers > 0) {
    lines.push(`توقع بكرة (${forecast.date}): ${forecast.covers} فرد في ${forecast.rooms} غرفة${forecast.boxName ? ` — وأكتر وجبة بتتباع «${forecast.boxName}»` : ''} — والكميات أعلاه مغطية التوقع.`);
  }
  lines.push('قايمة الشراء الكاملة في صفحة البوفيه.');
  return { answer: lines.join('\n'), rich, sources: [`مدير البوفيه • ${today}`] };
}

/* ------------------------- sales today ------------------------- */

export async function getFbSalesAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  canSeeProfit: boolean
): Promise<{ answer: string; rich: BuffetRich; sources: string[] }> {
  const today = formatDateISO();
  const base = await getBaseCurrency(db, propertyId);
  const sales = await todaySales(db, propertyId, today);
  const due = await buffetDueSplit(db, propertyId);
  const top = (await topSellers(db, propertyId, true)).slice(0, 3);
  const rich = await richBase(db, propertyId, 'sales', true, canSeeProfit);
  rich.topSellers = (await topSellers(db, propertyId, true)).slice(0, 5);
  const profitPart = canSeeProfit
    ? ` والتكلفة ${fmtMoney(sales.cost, base)} والربح ${fmtMoney(sales.profit, base)}`
    : '';
  const dueNote = due.unconverted.length > 0
    ? ` تنبيه: فيه مستحق بوفيه بعملة ${due.unconverted.join('، ')} لم تُحسب لعدم وجود سعر صرف.`
    : '';
  const lines = [
    `مبيعات البوفيه النهاردة ${fmtMoney(sales.sales, base)} على ${sales.ordersCount} طلبات${profitPart}. المستحق من البوفيه ${fmtMoney(due.dueTotal, base)} (ضيوف ${fmtMoney(due.dueGuests, base)}، موظفين ${fmtMoney(due.dueStaff, base)}، آجلين ${fmtMoney(due.dueCredit, base)}) — بوفيه فقط، لا يختلط بفوليو الغرف.${dueNote}`
  ];
  if (sales.discounts > 0) lines.push(`الخصومات النهاردة ${fmtMoney(sales.discounts, base)}.`);
  if (top.length > 0) {
    lines.push(`أكتر حاجة اتباعت النهاردة: ${top.map((t) => `${t.nameAr} (${fmtQty(t.qtySold)} مرة — ${fmtMoney(t.revenue, base)})`).join('، ')}.`);
  }
  return { answer: lines.join('\n'), rich, sources: [`مدير البوفيه • ${today}`] };
}

/* ------------------------- top sellers ------------------------- */

async function topSellers(db: Db, propertyId: number, todayOnly: boolean): Promise<FbTopSellerItem[]> {
  const today = formatDateISO();
  const rows = await db
    .prepare(
      `SELECT mi.id, mi.code, mi.name_ar, mi.sale_price,
              COALESCE(SUM(pol.quantity), 0) AS qty_sold,
              COALESCE(SUM(pol.line_total), 0) AS revenue,
              COALESCE(SUM(pol.unit_cost * pol.quantity), 0) AS cost
       FROM pos_order_lines pol
       JOIN pos_orders po ON po.id = pol.pos_order_id
       JOIN menu_items mi ON mi.id = pol.menu_item_id
       WHERE po.property_id = ? AND po.payment_status != 'VOIDED'
         ${todayOnly ? 'AND po.created_at >= ? AND po.created_at < ?' : ''}
       GROUP BY mi.id ORDER BY qty_sold DESC, revenue DESC`
    )
    .all(propertyId, ...(todayOnly ? [today, addDaysISO(today, 1)] : [])) as Array<{ id: number; code: string; name_ar: string; sale_price: number; qty_sold: number; revenue: number; cost: number }>;
  return rows.map((s) => {
    const revenue = roundMoney(Number(s.revenue || 0));
    const cost = roundMoney(Number(s.cost || 0));
    return {
      id: s.id,
      code: s.code,
      nameAr: s.name_ar,
      salePrice: Number(s.sale_price || 0),
      qtySold: Number(s.qty_sold || 0),
      revenue,
      cost,
      profit: roundMoney(revenue - cost),
      margin: revenue > 0 ? roundMoney(((revenue - cost) / revenue) * 100) : 0
    };
  });
}

export async function getFbTopSellersAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  canSeeProfit: boolean,
  todayOnly: boolean
): Promise<{ answer: string; rich: BuffetRich; sources: string[] }> {
  const today = formatDateISO();
  const base = await getBaseCurrency(db, propertyId);
  const items = (await topSellers(db, propertyId, todayOnly)).slice(0, 10);
  const rich = await richBase(db, propertyId, 'top_sellers', todayOnly, canSeeProfit);
  rich.topSellers = items;
  if (items.length === 0) {
    return {
      answer: todayOnly
        ? 'لسه مفيش مبيعات بوفيه النهاردة — مفيش حاجة اتباعت لحد دلوقتي.'
        : 'مفيش مبيعات بوفيه مسجلة لحد دلوقتي — مفيش حاجة اتباعت.',
      rich,
      sources: [`مدير البوفيه • ${today}`]
    };
  }
  const scope = todayOnly ? 'النهاردة' : 'على كل الفترات';
  const lines = [`أكتر حاجة بتتباع في البوفيه (${scope}):`];
  for (const t of items.slice(0, 5)) {
    lines.push(
      `• ${t.nameAr} — ${fmtQty(t.qtySold)} مرة بإيراد ${fmtMoney(t.revenue, base)}${canSeeProfit ? `، ربح ${fmtMoney(t.profit, base)} (هامش ${t.margin}%)` : ''}.`
    );
  }
  if (items.length > 5) lines.push(`— والإجمالي ${items.length} صنف مباع.`);
  return { answer: lines.join('\n'), rich, sources: [`مدير البوفيه • ${today}`] };
}

/* ------------------------- open invoices ------------------------- */

async function openInvoicesList(db: Db, propertyId: number): Promise<FbOpenInvoiceItem[]> {
  const rows = await db
    .prepare(
      `SELECT po.id, po.order_number, po.total_amount, po.created_at,
              bk.booking_number,
              COALESCE(g.full_name_ar, pg.full_name_ar, '') AS guest_name,
              r.room_number
       FROM pos_orders po
       LEFT JOIN bookings bk ON bk.id = po.booking_id
       LEFT JOIN guests g ON g.id = po.guest_id
       LEFT JOIN guests pg ON pg.id = bk.primary_guest_id
       LEFT JOIN stays st ON st.id = po.stay_id
       LEFT JOIN rooms r ON r.id = st.room_id
       WHERE po.property_id = ? AND po.order_type = 'ROOM_CHARGE' AND NOT po.is_archived AND po.payment_status != 'VOIDED'
       ORDER BY po.created_at DESC`
    )
    .all(propertyId) as Array<{ id: number; order_number: string; total_amount: number; created_at: string; booking_number: string | null; guest_name: string; room_number: string | null }>;
  return await Promise.all(rows.map(async (o) => {
    const paidRow = await db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN direction = 'REFUND' THEN -amount ELSE amount END), 0) AS p FROM payments
         WHERE pos_order_id = ? AND property_id = ? AND status = 'APPROVED' AND direction IN ('INBOUND', 'REFUND') AND gateway_status != 'PENDING_GATEWAY'`
      )
      .get(o.id, propertyId) as { p: number };
    const paid = roundMoney(Number(paidRow.p || 0));
    return {
      orderId: o.id,
      orderNumber: o.order_number,
      bookingNumber: o.booking_number || '',
      roomNumber: o.room_number || '',
      guestName: o.guest_name || '',
      total: roundMoney(Number(o.total_amount || 0)),
      paid,
      remaining: roundMoney(Math.max(0, Number(o.total_amount || 0) - paid)),
      createdAt: String(o.created_at || '').slice(0, 10)
    };
  }));
}

async function staffAccountsList(db: Db, propertyId: number): Promise<FbStaffAccountItem[]> {
  const rows = await db
    .prepare(
      `SELECT e.id AS employee_id, e.full_name AS name,
              COALESCE(SUM(po.total_amount), 0) AS total, COUNT(po.id) AS orders_count
       FROM pos_orders po JOIN employees e ON e.id = po.staff_employee_id
       WHERE po.property_id = ? AND po.buyer_type = 'STAFF' AND po.payment_status = 'CHARGED_TO_ROOM'
       GROUP BY e.id ORDER BY total DESC`
    )
    .all(propertyId) as Array<{ employee_id: number; name: string; total: number; orders_count: number }>;
  return await Promise.all(rows.map(async (r) => {
    const paidRow = await db
      .prepare(`SELECT COALESCE(SUM(amount), 0) AS p FROM staff_buffet_payments WHERE property_id = ? AND employee_id = ?`)
      .get(propertyId, r.employee_id) as { p: number };
    const total = roundMoney(Number(r.total || 0));
    const paid = roundMoney(Number(paidRow.p || 0));
    return {
      employeeId: r.employee_id,
      employeeName: r.name,
      total,
      paid,
      remaining: roundMoney(total - paid),
      ordersCount: Number(r.orders_count || 0)
    };
  }));
}

async function creditAccountsList(db: Db, propertyId: number): Promise<FbCreditAccountItem[]> {
  const rows = await db
    .prepare(
      `SELECT c.id, c.name_ar,
              COALESCE(SUM(po.total_amount), 0) AS total,
              COALESCE((SELECT SUM(amount) FROM fb_credit_payments WHERE customer_id = c.id), 0) AS paid
       FROM fb_credit_customers c
       LEFT JOIN pos_orders po ON po.credit_customer_id = c.id AND po.payment_status != 'VOIDED'
       WHERE c.property_id = ?
       GROUP BY c.id ORDER BY total DESC`
    )
    .all(propertyId) as Array<{ id: number; name_ar: string; total: number; paid: number }>;
  return rows
    .map((r) => {
      const total = roundMoney(Number(r.total || 0));
      const paid = roundMoney(Number(r.paid || 0));
      return { customerId: r.id, customerName: r.name_ar, total, paid, remaining: roundMoney(Math.max(0, total - paid)) };
    })
    .filter((r) => r.total > 0 || r.paid > 0);
}

export async function getFbOpenInvoicesAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  canSeeProfit: boolean
): Promise<{ answer: string; rich: BuffetRich; sources: string[] }> {
  const today = formatDateISO();
  const base = await getBaseCurrency(db, propertyId);
  const invoices = await openInvoicesList(db, propertyId);
  const due = await buffetDueSplit(db, propertyId);
  const staff = await staffAccountsList(db, propertyId);
  const credit = await creditAccountsList(db, propertyId);
  const rich = await richBase(db, propertyId, 'open_invoices', false, canSeeProfit);
  rich.invoices = invoices;
  rich.staffAccounts = staff;
  rich.creditAccounts = credit;
  const openTotal = roundMoney(invoices.reduce((s, i) => s + i.remaining, 0));
  const lines: string[] = [];
  if (invoices.length === 0) {
    lines.push('مفيش فواتير بوفيه مفتوحة على الغرف حاليًا — كل طلبات النزلاء متحصلة أو مقفولة.');
  } else {
    lines.push(`الفواتير المفتوحة في البوفيه: ${invoices.length} فاتورة بإجمالي متبقٍّ ${fmtMoney(openTotal, base)} (قبل قيد الفوليو).`);
    for (const inv of invoices.slice(0, 5)) {
      lines.push(
        `• ${inv.roomNumber ? `غرفة ${inv.roomNumber}` : inv.bookingNumber} — ${inv.guestName || 'نزيل'} — طلب ${inv.orderNumber} (${inv.createdAt}): إجمالي ${fmtMoney(inv.total, base)}، مدفوع ${fmtMoney(inv.paid, base)}، المتبقي ${fmtMoney(inv.remaining, base)}.`
      );
    }
    if (invoices.length > 5) lines.push(`— و${invoices.length - 5} فواتير أخرى — التفاصيل الكاملة في صفحة البوفيه.`);
    if (openTotal > due.dueGuests) {
      lines.push(`المستحق القابل للتحصيل من الضيوف ${fmtMoney(due.dueGuests, base)} — مقيّد بأرصدة الفوليو (البوفيه لا يختلط بفوليو الغرف).`);
    }
  }
  if (due.dueStaff > 0) {
    const staffOpen = staff.filter((s) => s.remaining > 0);
    lines.push(`حسابات الموظفين: ${fmtMoney(due.dueStaff, base)} على ${staffOpen.length} موظف${staffOpen.length > 0 ? ` — ${staffOpen.slice(0, 3).map((s) => `${s.employeeName} (${fmtMoney(s.remaining, base)})`).join('، ')}` : ''}.`);
  }
  if (due.dueCredit > 0) {
    lines.push(`العملاء الآجلين (كروت خارجية): ${fmtMoney(due.dueCredit, base)}${credit.length > 0 ? ` — ${credit.filter((c) => c.remaining > 0).slice(0, 3).map((c) => `${c.customerName} (${fmtMoney(c.remaining, base)})`).join('، ')}` : ''}.`);
  }
  return { answer: lines.join('\n'), rich, sources: [`مدير البوفيه • ${today}`] };
}

/* ------------------------- recipe cost ------------------------- */

async function menuItemDetail(db: Db, propertyId: number, menuItemId: number): Promise<FbRecipeItem | null> {
  const it = await db
    .prepare(
      `SELECT mi.id, mi.code, mi.name_ar, mi.item_type, mi.sale_price, mi.cost_price, mc.name_ar AS category_name_ar
       FROM menu_items mi LEFT JOIN menu_categories mc ON mc.id = mi.category_id
       WHERE mi.id = ? AND mi.property_id = ?`
    )
    .get(menuItemId, propertyId) as
    | { id: number; code: string; name_ar: string; item_type: string; sale_price: number; cost_price: number; category_name_ar: string | null }
    | undefined;
  if (!it) return null;
  const ingredients = await db
    .prepare(
      `SELECT ri.quantity, ii.name_ar, ii.uom, ii.avg_cost FROM recipe_ingredients ri
       JOIN inventory_items ii ON ii.id = ri.inventory_item_id
       WHERE ri.menu_item_id = ?`
    )
    .all(menuItemId) as Array<{ quantity: number; name_ar: string; uom: string; avg_cost: number }>;
  const recipeCost = ingredients.length > 0 ? await recipeCostForItem(db, menuItemId) : null;
  const cost = recipeCost !== null ? recipeCost : Number(it.cost_price || 0);
  const salePrice = Number(it.sale_price || 0);
  let stockAvailable: number | null = null;
  if (ingredients.length > 0) {
    // Same math as /fb/manage: min over ingredients of floor(stock / qty).
    const ings = await db
      .prepare(`SELECT ri.inventory_item_id, ri.quantity FROM recipe_ingredients ri WHERE ri.menu_item_id = ?`)
      .all(menuItemId) as Array<{ inventory_item_id: number; quantity: number }>;
    stockAvailable = Infinity;
    for (const ing of ings) {
      stockAvailable = Math.min(stockAvailable, Math.floor(await fbStockTotal(db, propertyId, ing.inventory_item_id) / Number(ing.quantity || 1)));
    }
    if (stockAvailable === Infinity) stockAvailable = 0;
  } else if (it.item_type === 'STOCK') {
    const link = await db
      .prepare(`SELECT inventory_item_id, stock_qty_per_sale FROM menu_items WHERE id = ?`)
      .get(menuItemId) as { inventory_item_id: number | null; stock_qty_per_sale: number } | undefined;
    if (link?.inventory_item_id) {
      stockAvailable = Math.floor(await fbStockTotal(db, propertyId, link.inventory_item_id) / Number(link.stock_qty_per_sale || 1));
    }
  }
  return {
    id: it.id,
    code: it.code,
    nameAr: it.name_ar,
    categoryNameAr: it.category_name_ar || '',
    itemType: it.item_type,
    salePrice,
    cost: roundMoney(cost),
    profit: roundMoney(salePrice - cost),
    margin: salePrice > 0 ? roundMoney(((salePrice - cost) / salePrice) * 100) : 0,
    recipeCost,
    stockAvailable,
    ingredients: ingredients.map((g) => ({ nameAr: g.name_ar, quantity: Number(g.quantity || 0), uom: g.uom, avgCost: Number(g.avg_cost || 0) }))
  };
}

/** Longest active menu-item name (or code) appearing in the question —
 * the item the user means. Returns null when nothing matches. */
async function findNamedMenuItem(db: Db, propertyId: number, question: string): Promise<FbRecipeItem | null> {
  const q = normalizeAr(question);
  const items = await db
    .prepare(`SELECT id FROM menu_items WHERE property_id = ? AND is_active`)
    .all(propertyId) as Array<{ id: number }>;
  let best: { detail: FbRecipeItem; len: number } | null = null;
  for (const row of items) {
    const detail = await menuItemDetail(db, propertyId, row.id);
    if (!detail) continue;
    for (const cand of [detail.nameAr, detail.code]) {
      const n = normalizeAr(cand);
      if (n.length >= 2 && q.includes(n) && (!best || n.length > best.len)) {
        best = { detail, len: n.length };
      }
    }
  }
  return best ? best.detail : null;
}

export async function getFbRecipeAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  canSeeProfit: boolean,
  question: string
): Promise<{ answer: string; rich: BuffetRich; sources: string[] }> {
  const today = formatDateISO();
  const base = await getBaseCurrency(db, propertyId);
  const rich = await richBase(db, propertyId, 'recipe', false, canSeeProfit);
  const named = await findNamedMenuItem(db, propertyId, question);
  if (named) {
    rich.recipe = named;
    const costPart = canSeeProfit
      ? `، التكلفة ${fmtMoney(named.cost, base)}، الربح ${fmtMoney(named.profit, base)} (هامش ${named.margin}%)`
      : '';
    const lines = [
      `${named.nameAr} (${named.itemType === 'RECIPE' ? 'مرتبط بوصفة' : named.itemType === 'STOCK' ? 'مخزني جاهز' : 'غير مخزني'}): سعر البيع ${fmtMoney(named.salePrice, base)}${costPart}.`
    ];
    if (named.ingredients.length > 0) {
      lines.push(`الوصفة: ${named.ingredients.map((g) => `${g.nameAr} ${fmtQty(g.quantity)} ${g.uom}`).join(' + ')}.`);
    }
    if (named.stockAvailable !== null) {
      lines.push(named.stockAvailable <= 0 ? 'المتاح حاليًا: صفر حصة — الصنف خلص.' : `المتاح حاليًا: ${fmtQty(named.stockAvailable)} حصة.`);
    }
    return { answer: lines.join('\n'), rich, sources: [`قائمة البوفيه • ${today}`] };
  }
  // No item named — top recipe items by margin + ask for the name.
  const all = await db
    .prepare(`SELECT id FROM menu_items WHERE property_id = ? AND is_active AND item_type = 'RECIPE'`)
    .all(propertyId) as Array<{ id: number }>;
  const details = (await Promise.all(all.map(async (r) => await menuItemDetail(db, propertyId, r.id))))
    .filter((d): d is FbRecipeItem => d !== null)
    .sort((a, b) => b.margin - a.margin);
  rich.recipeTop = details.slice(0, 5);
  if (details.length === 0) {
    return {
      answer: 'مفيش أصناف وصفات مسجلة في قائمة البوفيه حاليًا — قولي اسم الصنف لو عايز تفاصيله.',
      rich,
      sources: [`قائمة البوفيه • ${today}`]
    };
  }
  const lines = ['قولي اسم الصنف وأنا أجيبلك تكلفته وربحه — مثلًا «تكلفة وصفة الشاي كام؟». أعلى الوصفات هامشًا:'];
  for (const d of details.slice(0, 5)) {
    lines.push(`• ${d.nameAr} — سعر ${fmtMoney(d.salePrice, base)}${canSeeProfit ? `، هامش ${d.margin}%` : ''}.`);
  }
  return { answer: lines.join('\n'), rich, sources: [`قائمة البوفيه • ${today}`] };
}

/* ------------------------- staff accounts ------------------------- */

export async function getFbStaffAccountsAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  canSeeProfit: boolean
): Promise<{ answer: string; rich: BuffetRich; sources: string[] }> {
  const today = formatDateISO();
  const base = await getBaseCurrency(db, propertyId);
  const accounts = await staffAccountsList(db, propertyId);
  const rich = await richBase(db, propertyId, 'staff_accounts', false, canSeeProfit);
  rich.staffAccounts = accounts;
  const open = accounts.filter((a) => a.remaining > 0);
  if (accounts.length === 0) {
    return {
      answer: 'مفيش حسابات موظفين في البوفيه حاليًا — مفيش طلبات على حساب موظفين.',
      rich,
      sources: [`حسابات موظفي البوفيه • ${today}`]
    };
  }
  const total = roundMoney(accounts.reduce((s, a) => s + a.total, 0));
  const paid = roundMoney(accounts.reduce((s, a) => s + a.paid, 0));
  const remaining = roundMoney(accounts.reduce((s, a) => s + a.remaining, 0));
  const lines = [
    `حسابات موظفي البوفيه: ${accounts.length} موظف — إجمالي الطلبات ${fmtMoney(total, base)}، المدفوع ${fmtMoney(paid, base)}، المتبقي ${fmtMoney(remaining, base)}.`
  ];
  for (const a of open.slice(0, 8)) {
    lines.push(`• ${a.employeeName} — ${a.ordersCount} طلب: إجمالي ${fmtMoney(a.total, base)}، مدفوع ${fmtMoney(a.paid, base)}، المتبقي ${fmtMoney(a.remaining, base)}.`);
  }
  if (open.length > 8) lines.push(`— و${open.length - 8} موظفين آخرين — التفاصيل الكاملة في صفحة البوفيه.`);
  lines.push('تسوية حسابات الموظفين تتم من صفحة البوفيه (تُخصم من الراتب أو تُدفع نقدًا).');
  return { answer: lines.join('\n'), rich, sources: [`حسابات موظفي البوفيه • ${today}`] };
}
