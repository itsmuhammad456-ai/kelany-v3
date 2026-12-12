/**
 * Dish costing — AI assistant (wave-3 item 17).
 *
 * Read-only answers about dish/recipe costs from the LIVE data — the
 * same sources as the Buffet page (GET /api/fb/menu + /fb/manage in
 * operationsRoutes.ts): menu_items, recipe_ingredients and
 * inventory_items with their purchase prices (avg_cost). The
 * assistant never changes a price, a recipe or inventory; never
 * posts, approves or moves money. Changing a price or a recipe stays
 * in the Buffet page (fb.manage) and the RATE_OVERRIDE approval
 * path; a what-if answer is a hypothetical computation only.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `menu_items`: code, name_ar, name_en, meal_period, sale_price,
 *   cost_price, item_type RECIPE / STOCK / NON_STOCK,
 *   inventory_item_id + stock_qty_per_sale (STOCK only), is_active.
 * - `recipe_ingredients`: menu_item_id, inventory_item_id,
 *   quantity — the quantity is in the inventory item's base unit
 *   (uom): grams for GRAM items, pieces for UNIT items.
 * - `inventory_items`: sku, name_ar, name_en, uom, avg_cost —
 *   avg_cost is the LIVE unit price (a moving average, updated on
 *   every receipt in inventoryService.ts), so a dish's cost moves
 *   when a purchase price moves.
 * - `menu_items.cost_price` is the STORED cost. For RECIPE items it
 *   is refreshed whenever the recipe is saved (PUT /fb/menu/:id/
 *   recipe recomputes it from recipeCostForItem); for STOCK and
 *   NON_STOCK items it is whatever was entered at creation.
 *
 * Cost rules (the same formula as /fb/manage — never a parallel
 * definition that could drift):
 * - Live cost = recipeCostForItem when the dish has ingredients:
 *   SUM over ingredients of (quantity × inventory avg_cost),
 *   rounded with roundMoney. Otherwise the stored cost_price.
 * - RECIPE: the breakdown lines ARE the total (they sum to the live
 *   cost by construction).
 * - STOCK: one breakdown line — the linked inventory item ×
 *   stock_qty_per_sale at its live avg_cost. The shown total is the
 *   stored cost_price (the page's formula); when the live line
 *   differs from the stored price the answer says so plainly
 *   instead of silently picking one.
 * - NON_STOCK: no recipe — the cost is the recorded outside
 *   purchase price (cost_price), and the answer says so.
 * - Margin = (sale_price − cost) / sale_price × 100, rounded with
 *   roundMoney; 0 when the sale price is 0 or less. Profit =
 *   sale_price − cost, in money.
 * - Rankings cover ALL active menu items (is_active), all
 *   three types together — a NON_STOCK dish can be the most
 *   expensive dish, and a STOCK dish can be the cheapest.
 *
 * Intents:
 * - dish_cost           — «تكلفة شاي حليب كام؟» / «شاي حليب بيكلف
 *   كام؟» — one dish, ingredient-by-ingredient breakdown (ingredient,
 *   quantity, unit price, line cost, total cost) + sale price,
 *   profit and margin.
 * - dish_most_expensive — «أغلى طبق من ناحية التكلفة؟» — top 5 by
 *   live cost, most expensive first.
 * - dish_cheapest       — «أرخص طبق؟» — top 5 by live cost,
 *   cheapest first.
 * - dish_margin         — «هامش شاي حليب كام؟» (one dish) or «أعلى
 *   الأطباق هامش؟» / «أقل طبق بيكسب؟» (ranking by margin).
 * - dish_uses_ingredient — «إيه الأطباق اللي فيها سكر؟» — every
 *   dish that uses one inventory item, with the quantity and the
 *   line cost it contributes.
 * - dish_whatif         — «لو السكر بقى 0.10، شاي حليب هيكلف كام؟»
 *   / «لو سعر السكر زاد 10%؟» — the dish's cost with the proposed
 *   ingredient price, old vs new + delta + new margin. A
 *   hypothetical only: NOTHING is written to the database.
 *
 * What is NOT built here (already answered elsewhere):
 * - «تكلفة وصفة الشاي كام؟» / «شاي أسود فتلة في البوفيه بيكسب
 *   كام؟» — 0c6 fb_recipe_cost (wave-1 item 8). Its trigger is
 *   (وصفة/صنف/هامش/بيكسب + بوفيه/تكلفة) and it runs BEFORE 0c29,
 *   so those phrasings keep their tested answer. The new intents
 *   own the direct dish-cost phrasings (no وصفة/صنف/بوفيه word)
 *   plus all the rankings, by-ingredient and what-if shapes that
 *   0c6 never covered.
 * - «سعر شاي حليب كام؟» (bare selling price, no cost word) — still
 *   0c7 price_suggest, the same known follow-up as «سعر السكر
 *   كام؟» (item 16). The dish_cost answer shows the sale price
 *   too, but routing a bare «سعر X» would need DB access inside
 *   detection.
 * - «أكتر حاجة بتتباع؟» — 0c6 fb_top_sellers (sales, not cost).
 * - «إيه اللي ناقص في البوفيه؟» — 0c6 fb_low_stock.
 * - Price-change imperatives («غيّر سعر شاي حليب لـ 30» / «عدّل
 *   التكلفة») — rule 0 money_action / price_action: refused, never
 *   applied. The what-if is conditional («لو…») and read-only.
 *
 * PRIVACY (binding):
 * - NO salaries ever — the service touches menu / recipe /
 *   inventory tables only (never employees / payroll_runs).
 * - NO national IDs — the service never selects id_number.
 * - Cost / profit / margin figures are manager + accountant-side
 *   only — the SAME rule as the existing buffet answers
 *   (canSeeBuffetProfit: accounting.view, HOTEL_MANAGER or
 *   RESTAURANT_MANAGER). A user who can see the Buffet page but
 *   not profit (reception, storekeeper, buffet staff, front-desk
 *   manager) gets sale prices only — no cost/profit/margin words or
 *   figures. Cost-based rankings show dish names + sale prices,
 *   ranked by cost, with the figures hidden; the what-if (which is
 *   entirely about a cost change) tells them costs are manager-only.
 * - Gate: fb.view — the same gate as GET /api/fb/menu and
 *   /fb/manage (the Buffet page). Roles holding it in the seed:
 *   SYSTEM_ADMIN, HOTEL_MANAGER, FRONT_DESK_MANAGER, RECEPTIONIST,
 *   STOREKEEPER, RESTAURANT_MANAGER, BUFFET_STAFF. Accountant,
 *   housekeeping, laundry, tours, maintenance and HR staff do NOT
 *   hold it and are refused with no figures.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getBaseCurrency } from './fxService.ts';
import { roundMoney } from '../utils/crypto.ts';

// ---------------------------------------------------------------- types

export type DishSection =
  | 'cost'
  | 'most_expensive'
  | 'cheapest'
  | 'margin'
  | 'uses_ingredient'
  | 'whatif';

export interface DishLineRow {
  ingredientName: string;
  sku: string;
  uom: string;
  quantity: number;
  unitCost: number;
  lineCost: number;
}

export interface DishRow {
  dishId: number;
  code: string;
  dishName: string;
  categoryNameAr: string;
  itemType: 'RECIPE' | 'STOCK' | 'NON_STOCK';
  salePrice: number;
  cost: number;
  profit: number;
  margin: number;
  /** Breakdown lines (RECIPE: all ingredients; STOCK: the one linked item; NON_STOCK: []). */
  lines: DishLineRow[];
  /** Live line total for STOCK items (qty x live avg_cost) — may differ from the stored cost. */
  liveLineTotal: number | null;
  /** Stored cost_price (the page's total when there is no recipe). */
  storedCost: number;
}

export interface DishWhatIfRow {
  dishId: number;
  dishName: string;
  oldCost: number;
  newCost: number;
  delta: number;
  oldMargin: number;
  newMargin: number;
  salePrice: number;
}

export interface DishCostingRich {
  kind: 'dish_costing';
  section: DishSection;
  dish: DishRow | null;
  /** Rankings (most expensive / cheapest / margin), best first. */
  ranked: DishRow[];
  /** Dishes using one ingredient (uses_ingredient section). */
  dishes: Array<{
    dishId: number;
    dishName: string;
    salePrice: number;
    cost: number;
    quantity: number;
    uom: string;
    lineCost: number;
    itemType: string;
  }>;
  ingredientName: string | null;
  ingredientSku: string | null;
  ingredientUom: string | null;
  ingredientOldPrice: number | null;
  ingredientNewPrice: number | null;
  whatifPercent: number | null;
  whatifRows: DishWhatIfRow[];
  baseCurrency: string;
  canSeeProfit: boolean;
  notFound: string | null;
  notes: string[];
}

export interface DishDetected {
  intent:
    | 'dish_cost'
    | 'dish_most_expensive'
    | 'dish_cheapest'
    | 'dish_margin'
    | 'dish_uses_ingredient'
    | 'dish_whatif';
  /** One-dish intents: the dish name the question names. */
  dishQuery?: string;
  /** Margin ranking only: 'highest' | 'lowest'. */
  marginDir?: 'highest' | 'lowest';
  /** uses_ingredient / whatif: the ingredient name the question names. */
  ingredientQuery?: string;
  /** whatif only: the proposed new unit price (absolute form). */
  newPrice?: number;
  /** whatif only: the proposed change in percent (+10 / -5). */
  percentChange?: number;
}

/** Same gate as GET /api/fb/menu and /fb/manage (the Buffet page). */
export function canSeeDishCosting(user: AuthUser): boolean {
  return user.permissions.includes('fb.view');
}

// ---------------------------------------------------------------- helpers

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

function fmtPct(n: number): string {
  const v = Number(n || 0);
  return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function sourcesFor(): string[] {
  return ['قائمة البوفيه • تكلفة الأطباق'];
}

function emptyRich(section: DishSection, base: string, canSeeProfit: boolean): DishCostingRich {
  return {
    kind: 'dish_costing',
    section,
    dish: null,
    ranked: [],
    dishes: [],
    ingredientName: null,
    ingredientSku: null,
    ingredientUom: null,
    ingredientOldPrice: null,
    ingredientNewPrice: null,
    whatifPercent: null,
    whatifRows: [],
    baseCurrency: base,
    canSeeProfit,
    notFound: null,
    notes: [],
  };
}

interface MenuItemRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  category_name_ar: string | null;
  item_type: string;
  sale_price: number;
  cost_price: number;
  inventory_item_id: number | null;
  stock_qty_per_sale: number;
}

interface IngredientRow {
  inventory_item_id: number;
  name_ar: string;
  sku: string;
  uom: string;
  quantity: number;
  avg_cost: number;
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

// ---------------------------------------------------------------- live cost

/** Recipe cost = sum over ingredients (quantity × inventory avg cost) —\n * the same formula as recipeCostForItem in operationsRoutes.ts. */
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

async function loadDishIngredients(db: Db, menuItemId: number): Promise<IngredientRow[]> {
  return await db
    .prepare(
      `SELECT ri.inventory_item_id, ri.quantity, ii.name_ar, ii.sku, ii.uom, ii.avg_cost
       FROM recipe_ingredients ri JOIN inventory_items ii ON ii.id = ri.inventory_item_id
       WHERE ri.menu_item_id = ? ORDER BY ri.id`
    )
    .all(menuItemId) as unknown as IngredientRow[];
}

/**
 * One dish with its LIVE cost — the same formula as /fb/manage:
 * recipe cost when it has ingredients, otherwise the stored
 * cost_price. Breakdown lines are the live ingredient lines
 * (RECIPE), the single linked-item line (STOCK), or none
 * (NON_STOCK).
 */
async function dishDetail(db: Db, propertyId: number, row: MenuItemRow): Promise<DishRow> {
  const salePrice = num(row.sale_price);
  const storedCost = num(row.cost_price);
  const type = (row.item_type === 'RECIPE' || row.item_type === 'STOCK' ? row.item_type : 'NON_STOCK') as DishRow['itemType'];
  const lines: DishLineRow[] = [];
  let liveLineTotal: number | null = null;
  let cost = storedCost;
  if (type === 'RECIPE') {
    const ings = await loadDishIngredients(db, row.id);
    for (const g of ings) {
      lines.push({
        ingredientName: g.name_ar,
        sku: g.sku,
        uom: g.uom,
        quantity: num(g.quantity),
        unitCost: num(g.avg_cost),
        lineCost: roundMoney(num(g.quantity) * num(g.avg_cost)),
      });
    }
    cost = await recipeCostForItem(db, row.id);
  } else if (type === 'STOCK' && row.inventory_item_id) {
    const linked = await db
      .prepare(`SELECT name_ar, sku, uom, avg_cost FROM inventory_items WHERE id = ? AND property_id = ?`)
      .get(row.inventory_item_id, propertyId) as
      | { name_ar: string; sku: string; uom: string; avg_cost: number }
      | undefined;
    if (linked) {
      const qty = num(row.stock_qty_per_sale || 1);
      const unit = num(linked.avg_cost);
      liveLineTotal = roundMoney(qty * unit);
      lines.push({
        ingredientName: linked.name_ar,
        sku: linked.sku,
        uom: linked.uom,
        quantity: qty,
        unitCost: unit,
        lineCost: liveLineTotal,
      });
    }
  }
  const profit = roundMoney(salePrice - cost);
  const margin = salePrice > 0 ? roundMoney(((salePrice - cost) / salePrice) * 100) : 0;
  return {
    dishId: row.id,
    code: row.code,
    dishName: row.name_ar,
    categoryNameAr: row.category_name_ar || '',
    itemType: type,
    salePrice: roundMoney(salePrice),
    cost: roundMoney(cost),
    profit,
    margin,
    lines,
    liveLineTotal,
    storedCost: roundMoney(storedCost),
  };
}

async function loadAllDishes(db: Db, propertyId: number): Promise<DishRow[]> {
  const rows = await db
    .prepare(
      `SELECT mi.*, mc.name_ar AS category_name_ar
       FROM menu_items mi LEFT JOIN menu_categories mc ON mc.id = mi.category_id
       WHERE mi.property_id = ? AND mi.is_active ORDER BY mi.id`
    )
    .all(propertyId) as unknown as MenuItemRow[];
  return await Promise.all(rows.map((r) => dishDetail(db, propertyId, r)));
}

// ---------------------------------------------------------------- resolving

/** Match a free-text query against dish names (ar/en) or code. */
async function resolveDish(
  db: Db,
  pid: number,
  query: string
): Promise<{ dish: DishRow } | { ambiguous: string[] } | { notFound: true }> {
  const q = normAr(query);
  if (!q) return { notFound: true };
  const dishes = await loadAllDishes(db, pid);
  const looseQ = looseWords(q);
  for (const d of dishes) {
    const code = normAr(d.code);
    if (
      normAr(d.dishName) === q ||
      looseWords(normAr(d.dishName)) === looseQ ||
      code === q
    ) {
      return { dish: d };
    }
  }
  const matches = dishes.filter((d) => {
    const ar = looseWords(normAr(d.dishName));
    const code = normAr(d.code);
    return ar.includes(looseQ) || looseQ.includes(ar) || code.includes(q) || q.includes(code);
  });
  if (matches.length === 0) return { notFound: true };
  if (matches.length === 1) return { dish: matches[0] };
  return { ambiguous: matches.slice(0, 5).map((m) => m.dishName) };
}

interface InventoryItemRow {
  id: number;
  sku: string;
  name_ar: string;
  name_en: string;
  uom: string;
  avg_cost: number;
}

/** Match a free-text query against inventory item names (ar/en) or SKU. */
async function resolveIngredient(
  db: Db,
  pid: number,
  query: string
): Promise<{ item: InventoryItemRow } | { ambiguous: string[] } | { notFound: true }> {
  const q = normAr(query);
  if (!q) return { notFound: true };
  const items = await db
    .prepare(
      `SELECT id, sku, name_ar, name_en, uom, avg_cost FROM inventory_items
       WHERE property_id = ? AND is_active`
    )
    .all(pid) as unknown as InventoryItemRow[];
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

/** Longest inventory-item name appearing in the question (what-if). */
async function findNamedIngredient(db: Db, pid: number, question: string): Promise<InventoryItemRow | null> {
  const q = normAr(question);
  const items = await db
    .prepare(
      `SELECT id, sku, name_ar, name_en, uom, avg_cost FROM inventory_items
       WHERE property_id = ? AND is_active`
    )
    .all(pid) as unknown as InventoryItemRow[];
  let best: { item: InventoryItemRow; len: number } | null = null;
  for (const it of items) {
    for (const cand of [it.name_ar, it.name_en, it.sku]) {
      const n = normAr(cand);
      if (n.length >= 2 && q.includes(n) && (!best || n.length > best.len)) {
        best = { item: it, len: n.length };
      }
    }
  }
  return best ? best.item : null;
}

/** Longest menu-item name appearing in the question (what-if's dish). */
async function findNamedDish(db: Db, pid: number, question: string): Promise<DishRow | null> {
  const q = normAr(question);
  const dishes = await loadAllDishes(db, pid);
  let best: { dish: DishRow; len: number } | null = null;
  for (const d of dishes) {
    for (const cand of [d.dishName, d.code]) {
      const n = normAr(cand);
      if (n.length >= 2 && q.includes(n) && (!best || n.length > best.len)) {
        best = { dish: d, len: n.length };
      }
    }
  }
  return best ? best.dish : null;
}

// ---------------------------------------------------------------- detection

/** Stop-words stripped when extracting the dish name from a question. */
const DISH_STOP = new Set([
  'تكلفه', 'تكلفة', 'التكلفه', 'التكلفة', 'بيكلف', 'بيكلفك', 'كلف',
  'كلفت', 'تكلفت', 'تكلفته', 'تكلفتها', 'كام', 'كم', 'بكام', 'بكم',
  'طبق', 'الطبق', 'طبقين', 'اطباق', 'الأطباق', 'الاطباق', 'صنف',
  'الصنف', 'اصناف', 'الأصناف', 'الاصناف', 'وصفه', 'وصفة', 'الوصفه',
  'الوصفة', 'وصفات', 'الوصفات', 'اكله', 'أكلة', 'الاكله', 'الأكلة',
  'ايه', 'إيه', 'مين', 'من', 'في', 'فى', 'ده', 'دي', 'اللي', 'هو',
  'هي', 'كان', 'كانت', 'اي', 'إي', 'ب', 'به', 'يعني', 'لو', 'سعره',
  'سعرها', 'سعر', 'ال', 'هامش', 'الهامش', 'بيكسب', 'بيكسبوا', 'ربح',
  'الربح', 'اغلي', 'أغلى', 'الاغلي', 'الأغلى', 'ارخص', 'أرخص',
  'الارخص', 'الأرخص', 'اعلي', 'أعلى', 'الاعلي', 'الأعلى', 'اقل',
  'أقل', 'الاقل', 'الأقل', 'اكتر', 'أكتر', 'الاكتر', 'الأكتر',
  'ترتيب', 'عندنا', 'عندكم', 'في', 'من', 'ناحيه', 'ناحية', 'بقي',
  'بقى', 'زاد', 'غلي', 'نقص', 'رخص', 'هيكلف', 'هتبقي', 'هتبقى',
]);

/** Stop-words stripped when extracting the ingredient name. */
const INGREDIENT_STOP = new Set([
  ...DISH_STOP,
  'فيها', 'فيه', 'بيستخدم', 'بيستخدموا', 'مستخدم', 'مستخدمه', 'مستخدمة',
  'داخل', 'مكون', 'مكونات', 'انهي', 'أنهم', 'أنهو', 'اللي', 'بيخش',
  'بيتحط', 'فيه', 'ايه', 'اطباق', 'الأطباق', 'طبق', 'الطبق',
]);

function extractDishQuery(rawQuestion: string): string {
  const q = normAr(rawQuestion);
  const tokens = tokenize(q).filter((t) => !DISH_STOP.has(t));
  return tokens.join(' ').trim();
}

function extractIngredientQuery(rawQuestion: string): string {
  const q = normAr(rawQuestion);
  const tokens = tokenize(q).filter((t) => !INGREDIENT_STOP.has(t));
  return tokens.join(' ').trim();
}

/** Arabic-Indic digits → Western digits for number parsing. */
function westernDigits(s: string): string {
  return s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
}

const NAMED_MONTH_RE =
  /(يناير|فبراير|مارس|ابريل|أبريل|مايو|يونيو|يوليو|اغسطس|أغسطس|سبتمبر|اكتوبر|أكتوبر|نوفمبر|ديسمبر)/;

export function detectDishIntent(rawQuestion: string): DishDetected | null {
  const q = normAr(rawQuestion);
  const toks = new Set(tokenize(q));
  const hasTokLoose = hasTokLooseFactory(toks);
  const has = (...words: string[]): boolean =>
    words.some((w) => q.includes(normAr(w)));
  const hasTok = (...words: string[]): boolean =>
    words.some((w) => toks.has(normAr(w)));

  // --- hard exclusions: another intent's family. Short words are
  // token-checked: «مورد» contains «ورد», and \b never matches
  // Arabic letters, so \b-anchored regexes are dead code for Arabic.
  if (has('تقييم', 'ريفيو', 'مراجعه', 'نجمه')) return null;
  if (has('مستند', 'شهاده', 'بطاقه', 'رخصه', 'جواز', 'وثيقه')) return null;
  if (has('موافقه', 'اعتماد', 'اعتمد')) return null;
  if (has('عيد ميلاد', 'ميلاد')) return null;
  if (has('شكوي', 'يشتكي', 'اشتكي')) return null;
  if (has('شرطه', 'بلاغ')) return null;
  if (has('غسيل', 'مغسله', 'مكوي', 'كوايه')) return null;
  if (has('رحله', 'جوله', 'سفاري', 'غوص', 'اسنوركل')) return null;
  if (has('صيانه', 'مكسور', 'سباكه', 'كهربا', 'تكيف')) return null;
  if (has('حجز', 'ضيف', 'نزيل', 'اقامه')) return null;
  if (has('غرف', 'غرفه', 'غرفة')) return null;
  if (has('دولار', 'يورو', 'صرف', 'عمله', 'عملة')) return null;
  if (has('مورد', 'توريد', 'مشتريات', 'اشترينا', 'شراء')) return null;
  if (NAMED_MONTH_RE.test(q)) return null;

  const dishWord = has('طبق', 'اطباق', 'أطباق', 'صنف', 'اصناف', 'أصناف', 'وصفه', 'وصفة', 'وصفات', 'اكله', 'أكلة');
  const costWord = has('تكلفه', 'تكلفة', 'بيكلف', 'كلف');
  const marginWord = has('هامش', 'بيكسب', 'ربح');

  // --- what-if: «لو السكر بقى 0.10 …» / «لو سعر السكر زاد 10% …».
  // Conditional only («لو») — an imperative price change («غيّر
  // سعر…») is rule 0 / price_action, never a what-if.
  if (hasTokLoose('لو')) {
    const changeWord = has('بقي', 'بقى', 'زاد', 'غلي', 'غلا', 'نقص', 'نزل', 'رخص', 'ارتفع', 'انخفض', 'سعر');
    if (changeWord) {
      const wq = westernDigits(rawQuestion);
      const pctMatch = wq.match(/(\d+(?:\.\d+)?)\s*[٪%]/);
      if (pctMatch) {
        const pct = Number(pctMatch[1]);
        const down = has('نقص', 'نزل', 'رخص', 'انخفض', 'قل');
        return { intent: 'dish_whatif', percentChange: down ? -pct : pct };
      }
      const numMatch = wq.match(/(\d+(?:\.\d+)?)/);
      if (numMatch) {
        return { intent: 'dish_whatif', newPrice: Number(numMatch[1]) };
      }
      // «لو السكر غلي…» with no number — the answer asks for it.
      return { intent: 'dish_whatif' };
    }
  }

  // --- which dishes use one ingredient.
  if (
    (has('فيها', 'فيه', 'بيستخدم', 'مستخدم', 'داخل', 'مكونات', 'مكون') &&
      (dishWord || has('ايه', 'إيه', 'انهي'))) ||
    (hasTok('بيستخدم') && has('ايه', 'إيه'))
  ) {
    const ingredientQuery = extractIngredientQuery(rawQuestion);
    return { intent: 'dish_uses_ingredient', ingredientQuery };
  }

  // --- margin ranking / one-dish margin.
  if (marginWord) {
    if (has('اعلي', 'أعلى', 'الاعلي', 'الأعلى', 'اكتر', 'أكتر', 'الاكتر', 'الأكتر', 'اغلي', 'أغلى')) {
      return { intent: 'dish_margin', marginDir: 'highest' };
    }
    if (has('اقل', 'أقل', 'الاقل', 'الأقل')) {
      return { intent: 'dish_margin', marginDir: 'lowest' };
    }
    const dishQuery = extractDishQuery(rawQuestion);
    return { intent: 'dish_margin', dishQuery };
  }

  // --- most / least expensive dishes (by live cost).
  if (has('اغلي', 'أغلى', 'الاغلي', 'الأغلى') && dishWord) {
    return { intent: 'dish_most_expensive' };
  }
  if ((has('ارخص', 'أرخص', 'الارخص', 'الأرخص') || has('اقل تكلفه', 'أقل تكلفة')) && dishWord) {
    return { intent: 'dish_cheapest' };
  }
  if (has('اعلي تكلفه', 'أعلى تكلفة', 'اكتر تكلفه', 'أكتر تكلفة') && dishWord) {
    return { intent: 'dish_most_expensive' };
  }

  // --- one dish's cost (with breakdown).
  if (costWord) {
    const dishQuery = extractDishQuery(rawQuestion);
    return { intent: 'dish_cost', dishQuery };
  }

  return null;
}

/** Token match allowing a leading ال/لل («المورد» counts as «مورد»). */
function hasTokLooseFactory(toks: Set<string>) {
  return (...words: string[]): boolean =>
    words.some(
      (w) =>
        toks.has(normAr(w)) ||
        toks.has(`ال${normAr(w)}`) ||
        toks.has(`لل${normAr(w)}`)
    );
}

// ---------------------------------------------------------------- answers

export interface DishAnswer {
  answer: string;
  rich: DishCostingRich;
  sources: string[];
  notFound?: string;
}

function marginText(d: DishRow, base: string): string {
  return `الربح ${fmtMoney(d.profit, base)} (هامش ${fmtPct(d.margin)}%)`;
}

function dishHeadline(d: DishRow, base: string, canSeeProfit: boolean): string {
  if (!canSeeProfit) return `${d.dishName}: سعر البيع ${fmtMoney(d.salePrice, base)}.`;
  return `${d.dishName}: سعر البيع ${fmtMoney(d.salePrice, base)}، التكلفة ${fmtMoney(d.cost, base)}، ${marginText(d, base)}.`;
}

export async function getDishCostAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  canSeeProfit: boolean,
  opts: { dishQuery?: string }
): Promise<DishAnswer> {
  const base = await getBaseCurrency(db, propertyId);
  const rich = emptyRich('cost', base, canSeeProfit);
  const query = (opts.dishQuery || '').trim();
  if (!query) {
    const dishes = await loadAllDishes(db, propertyId);
    rich.notFound = 'أنهي طبق؟';
    if (dishes.length === 0) {
      return {
        answer: 'مفيش أطباق مسجلة في قائمة البوفيه حاليًا.',
        rich,
        sources: sourcesFor(),
        notFound: rich.notFound,
      };
    }
    const list = dishes.map((d) => `• ${d.dishName} — سعر البيع ${fmtMoney(d.salePrice, base)}`).join('\n');
    return {
      answer: `أنهي طبق عايز تكلفته؟ قولي اسمه — الأطباق الحالية:\n${list}`,
      rich,
      sources: sourcesFor(),
      notFound: rich.notFound,
    };
  }
  const resolved = await resolveDish(db, propertyId, query);
  if ('notFound' in resolved) {
    rich.notFound = `مفيش طبق بالاسم «${query}»`;
    return {
      answer: `مفيش طبق بالاسم «${query}» في قائمة البوفيه — تأكد من الاسم وقولي تاني.`,
      rich,
      sources: sourcesFor(),
      notFound: rich.notFound,
    };
  }
  if ('ambiguous' in resolved) {
    rich.notFound = 'طبق غير محدد';
    return {
      answer: `الاسم «${query}» يطابق أكتر من طبق: ${resolved.ambiguous.join('، ')}. حدد لي أنهو واحد؟`,
      rich,
      sources: sourcesFor(),
      notFound: rich.notFound,
    };
  }
  const d = resolved.dish;
  rich.dish = d;
  if (!canSeeProfit) {
    return {
      answer: `${d.dishName}: سعر البيع ${fmtMoney(d.salePrice, base)}.\nملحوظة: التكلفة والهامش بيظهروا لمدير الفندق / مدير المطعم بس.`,
      rich,
      sources: sourcesFor(),
    };
  }
  const lines: string[] = [`تكلفة «${d.dishName}»: ${fmtMoney(d.cost, base)}`];
  if (d.itemType === 'RECIPE') {
    for (const l of d.lines) {
      lines.push(`• ${l.ingredientName}: ${fmtQty(l.quantity)} ${l.uom} × ${fmtMoney(l.unitCost, base)} = ${fmtMoney(l.lineCost, base)}`);
    }
    lines.push(`الإجمالي: ${fmtMoney(d.cost, base)} — سعر البيع ${fmtMoney(d.salePrice, base)}، ${marginText(d, base)}.`);
  } else if (d.itemType === 'STOCK') {
    const l = d.lines[0];
    if (l) {
      lines.push(`• ${l.ingredientName}: ${fmtQty(l.quantity)} ${l.uom} × ${fmtMoney(l.unitCost, base)} = ${fmtMoney(l.lineCost, base)} (مخزني جاهز — قطعة واحدة لكل بيع).`);
    }
    if (d.liveLineTotal !== null && d.liveLineTotal !== d.cost) {
      lines.push(`ملحوظة: الحساب الحي من متوسط التكلفة الحالي ${fmtMoney(d.liveLineTotal, base)}، والسعر المسجل في القائمة ${fmtMoney(d.cost, base)} — التكلفة المعروضة هي المسجلة زي صفحة البوفيه.`);
    }
    lines.push(`الإجمالي: ${fmtMoney(d.cost, base)} — سعر البيع ${fmtMoney(d.salePrice, base)}، ${marginText(d, base)}.`);
  } else {
    lines.push(`مفيش وصفة للطبق ده — التكلفة دي سعر الشراء الخارجي المسجل.`);
    lines.push(`الإجمالي: ${fmtMoney(d.cost, base)} — سعر البيع ${fmtMoney(d.salePrice, base)}، ${marginText(d, base)}.`);
  }
  lines.push('التكلفة محسوبة من متوسط سعر الشراء الحالي لكل خامة (بتتغير مع كل استلام جديد).');
  return { answer: lines.join('\n'), rich, sources: sourcesFor() };
}

async function rankingAnswer(
  db: Db,
  propertyId: number,
  canSeeProfit: boolean,
  section: DishSection,
  sorted: DishRow[],
  title: string
): Promise<DishAnswer> {
  const base = await getBaseCurrency(db, propertyId);
  const rich = emptyRich(section, base, canSeeProfit);
  if (sorted.length === 0) {
    rich.notFound = 'مفيش أطباق';
    return {
      answer: 'مفيش أطباق مسجلة في قائمة البوفيه حاليًا.',
      rich,
      sources: sourcesFor(),
      notFound: rich.notFound,
    };
  }
  const top = sorted.slice(0, 5);
  rich.ranked = top;
  const lines: string[] = [`${title}:`];
  top.forEach((d, i) => {
    if (canSeeProfit) {
      lines.push(`${i + 1}. ${d.dishName} — التكلفة ${fmtMoney(d.cost, base)}، سعر البيع ${fmtMoney(d.salePrice, base)}، ${marginText(d, base)}`);
    } else {
      lines.push(`${i + 1}. ${d.dishName} — سعر البيع ${fmtMoney(d.salePrice, base)}`);
    }
  });
  if (sorted.length > 5) lines.push(`— و${sorted.length - 5} أطباق أخرى — التفاصيل الكاملة في صفحة البوفيه.`);
  if (!canSeeProfit) {
    lines.push('ملحوظة: الترتيب حسب التكلفة، والتكلفة والهامش بيظهروا لمدير الفندق / مدير المطعم بس.');
  }
  return { answer: lines.join('\n'), rich, sources: sourcesFor() };
}

export async function getDishMostExpensiveAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  canSeeProfit: boolean
): Promise<DishAnswer> {
  const dishes = (await loadAllDishes(db, propertyId)).sort((a, b) => b.cost - a.cost || a.dishName.localeCompare(b.dishName, 'ar'));
  return await rankingAnswer(db, propertyId, canSeeProfit, 'most_expensive', dishes, 'أغلى الأطباق من ناحية التكلفة');
}

export async function getDishCheapestAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  canSeeProfit: boolean
): Promise<DishAnswer> {
  const dishes = (await loadAllDishes(db, propertyId)).sort((a, b) => a.cost - b.cost || a.dishName.localeCompare(b.dishName, 'ar'));
  return await rankingAnswer(db, propertyId, canSeeProfit, 'cheapest', dishes, 'أرخص الأطباق من ناحية التكلفة');
}

export async function getDishMarginAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  canSeeProfit: boolean,
  opts: { dishQuery?: string; marginDir?: 'highest' | 'lowest' }
): Promise<DishAnswer> {
  const base = await getBaseCurrency(db, propertyId);
  const query = (opts.dishQuery || '').trim();
  if (query) {
    const rich = emptyRich('margin', base, canSeeProfit);
    const resolved = await resolveDish(db, propertyId, query);
    if ('notFound' in resolved) {
      rich.notFound = `مفيش طبق بالاسم «${query}»`;
      return {
        answer: `مفيش طبق بالاسم «${query}» في قائمة البوفيه — تأكد من الاسم وقولي تاني.`,
        rich,
        sources: sourcesFor(),
        notFound: rich.notFound,
      };
    }
    if ('ambiguous' in resolved) {
      rich.notFound = 'طبق غير محدد';
      return {
        answer: `الاسم «${query}» يطابق أكتر من طبق: ${resolved.ambiguous.join('، ')}. حدد لي أنهو واحد؟`,
        rich,
        sources: sourcesFor(),
        notFound: rich.notFound,
      };
    }
    const d = resolved.dish;
    rich.dish = d;
    if (!canSeeProfit) {
      return {
        answer: `${d.dishName}: سعر البيع ${fmtMoney(d.salePrice, base)}.\nملحوظة: التكلفة والهامش بيظهروا لمدير الفندق / مدير المطعم بس.`,
        rich,
        sources: sourcesFor(),
      };
    }
    return {
      answer: `هامش «${d.dishName}»: ${fmtPct(d.margin)}% — التكلفة ${fmtMoney(d.cost, base)}، سعر البيع ${fmtMoney(d.salePrice, base)}، ${marginText(d, base)}.`,
      rich,
      sources: sourcesFor(),
    };
  }
  const dir = opts.marginDir || 'highest';
  const dishes = (await loadAllDishes(db, propertyId)).sort((a, b) =>
    dir === 'highest' ? b.margin - a.margin || b.cost - a.cost : a.margin - b.margin || a.cost - b.cost
  );
  return await rankingAnswer(
    db,
    propertyId,
    canSeeProfit,
    'margin',
    dishes,
    dir === 'highest' ? 'أعلى الأطباق هامشًا' : 'أقل الأطباق هامشًا'
  );
}

export async function getDishUsesIngredientAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  canSeeProfit: boolean,
  opts: { ingredientQuery?: string }
): Promise<DishAnswer> {
  const base = await getBaseCurrency(db, propertyId);
  const rich = emptyRich('uses_ingredient', base, canSeeProfit);
  const query = (opts.ingredientQuery || '').trim();
  if (!query) {
    rich.notFound = 'أنهي خامة؟';
    return {
      answer: 'أنهي خامة عايز تعرف الأطباق اللي بتستخدمها؟ قولي اسم الخامة — مثلًا: «إيه الأطباق اللي فيها سكر؟».',
      rich,
      sources: sourcesFor(),
      notFound: rich.notFound,
    };
  }
  const resolved = await resolveIngredient(db, propertyId, query);
  if ('notFound' in resolved) {
    rich.notFound = `مفيش خامة بالاسم «${query}»`;
    return {
      answer: `مفيش خامة بالاسم «${query}» في المخزون — تأكد من الاسم وقولي تاني.`,
      rich,
      sources: sourcesFor(),
      notFound: rich.notFound,
    };
  }
  if ('ambiguous' in resolved) {
    rich.notFound = 'خامة غير محددة';
    return {
      answer: `الاسم «${query}» يطابق أكتر من خامة: ${resolved.ambiguous.join('، ')}. حدد لي أنهو واحدة؟`,
      rich,
      sources: sourcesFor(),
      notFound: rich.notFound,
    };
  }
  const item = resolved.item;
  rich.ingredientName = item.name_ar;
  rich.ingredientSku = item.sku;
  rich.ingredientUom = item.uom;
  rich.ingredientOldPrice = num(item.avg_cost);
  const dishes = await loadAllDishes(db, propertyId);
  const used: DishCostingRich['dishes'] = [];
  for (const d of dishes) {
    for (const l of d.lines) {
      if (l.sku === item.sku) {
        used.push({
          dishId: d.dishId,
          dishName: d.dishName,
          salePrice: d.salePrice,
          cost: d.cost,
          quantity: l.quantity,
          uom: l.uom,
          lineCost: l.lineCost,
          itemType: d.itemType,
        });
      }
    }
  }
  rich.dishes = used;
  if (used.length === 0) {
    rich.notFound = `«${item.name_ar}» مش مستخدم في أي طبق`;
    return {
      answer: `«${item.name_ar}» مش مستخدم في أي طبق حاليًا — لا في وصفة ولا كمخزني جاهز.`,
      rich,
      sources: sourcesFor(),
      notFound: rich.notFound,
    };
  }
  const lines: string[] = [
    `«${item.name_ar}» مستخدم في ${used.length === 1 ? 'طبق واحد' : `${used.length} أطباق`}:`,
  ];
  for (const u of used) {
    if (canSeeProfit) {
      lines.push(`• ${u.dishName}: ${fmtQty(u.quantity)} ${u.uom} (تكلفة الخط ${fmtMoney(u.lineCost, base)}) — تكلفة الطبق ${fmtMoney(u.cost, base)}، سعر البيع ${fmtMoney(u.salePrice, base)}`);
    } else {
      lines.push(`• ${u.dishName}: ${fmtQty(u.quantity)} ${u.uom} — سعر البيع ${fmtMoney(u.salePrice, base)}`);
    }
  }
  if (!canSeeProfit) {
    lines.push('ملحوظة: تكلفة الخط والتكلفة بيظهروا لمدير الفندق / مدير المطعم بس.');
  }
  return { answer: lines.join('\n'), rich, sources: sourcesFor() };
}

export async function getDishWhatIfAnswer(
  db: Db,
  propertyId: number,
  _user: AuthUser,
  canSeeProfit: boolean,
  rawQuestion: string,
  opts: { newPrice?: number; percentChange?: number }
): Promise<DishAnswer> {
  const base = await getBaseCurrency(db, propertyId);
  const rich = emptyRich('whatif', base, canSeeProfit);
  const item = await findNamedIngredient(db, propertyId, rawQuestion);
  if (!item) {
    rich.notFound = 'أنهي خامة؟';
    return {
      answer: 'أنهي خامة اللي سعرها هيتغير؟ قولي اسم الخامة والسعر الجديد — مثلًا: «لو السكر بقى 0.10، شاي حليب هيكلف كام؟».',
      rich,
      sources: sourcesFor(),
      notFound: rich.notFound,
    };
  }
  const oldPrice = num(item.avg_cost);
  rich.ingredientName = item.name_ar;
  rich.ingredientSku = item.sku;
  rich.ingredientUom = item.uom;
  rich.ingredientOldPrice = oldPrice;
  let newPrice: number | null = null;
  if (opts.newPrice !== undefined) {
    newPrice = roundMoney(opts.newPrice);
  } else if (opts.percentChange !== undefined) {
    rich.whatifPercent = opts.percentChange;
    newPrice = roundMoney(oldPrice * (1 + opts.percentChange / 100));
  }
  if (newPrice === null) {
    rich.notFound = 'بقى بكام؟';
    return {
      answer: `«${item.name_ar}» سعره الحالي ${fmtMoney(oldPrice, base)} للـ${item.uom} — قولي السعر الجديد أو نسبة التغيير (مثلًا «بقى 0.10» أو «زاد 10%»).`,
      rich,
      sources: sourcesFor(),
      notFound: rich.notFound,
    };
  }
  rich.ingredientNewPrice = newPrice;
  if (!canSeeProfit) {
    return {
      answer: `تأثير تغيير أسعار الخامات على التكلفة بيظهر لمدير الفندق / مدير المطعم بس — اسأل المدير عن «${item.name_ar}» لو محتاج الرقم.`,
      rich,
      sources: sourcesFor(),
    };
  }
  // Dishes using this ingredient (RECIPE lines + STOCK linked item).
  const dishes = await loadAllDishes(db, propertyId);
  const affected: DishWhatIfRow[] = [];
  for (const d of dishes) {
    for (const l of d.lines) {
      if (l.sku !== item.sku) continue;
      const oldLine = l.lineCost;
      const newLine = roundMoney(l.quantity * newPrice);
      // RECIPE: the total moves by the line delta. STOCK: the live
      // line is the cost; the stored cost_price is what the menu
      // shows (unchanged — this is hypothetical).
      const baseTotal = d.itemType === 'STOCK' && d.liveLineTotal !== null ? d.liveLineTotal : d.cost;
      const newCost = roundMoney(baseTotal - oldLine + newLine);
      const newMargin = d.salePrice > 0 ? roundMoney(((d.salePrice - newCost) / d.salePrice) * 100) : 0;
      affected.push({
        dishId: d.dishId,
        dishName: d.dishName,
        oldCost: roundMoney(baseTotal),
        newCost,
        delta: roundMoney(newCost - baseTotal),
        oldMargin: d.margin,
        newMargin,
        salePrice: d.salePrice,
      });
      break;
    }
  }
  if (affected.length === 0) {
    rich.notFound = `«${item.name_ar}» مش مستخدم في أي طبق`;
    return {
      answer: `«${item.name_ar}» مش مستخدم في أي طبق حاليًا — فتغيير سعره من ${fmtMoney(oldPrice, base)} لـ${fmtMoney(newPrice, base)} للـ${item.uom} مش هيأثر على تكلفة أي طبق.`,
      rich,
      sources: sourcesFor(),
      notFound: rich.notFound,
    };
  }
  // One dish named in the question → detail it; otherwise all affected.
  const named = await findNamedDish(db, propertyId, rawQuestion);
  const rows = named ? affected.filter((r) => r.dishId === named.dishId) : affected.slice(0, 5);
  rich.whatifRows = rows;
  const pricePart =
    opts.percentChange !== undefined
      ? `لو «${item.name_ar}» ${opts.percentChange > 0 ? 'زاد' : 'نقص'} ${Math.abs(opts.percentChange)}% (من ${fmtMoney(oldPrice, base)} لـ${fmtMoney(newPrice, base)} للـ${item.uom})`
      : `لو «${item.name_ar}» بقى ${fmtMoney(newPrice, base)} للـ${item.uom} (الحالي ${fmtMoney(oldPrice, base)})`;
  const lines: string[] = [`${pricePart}:`];
  for (const r of rows) {
    const dir = r.delta > 0 ? 'زيادة' : r.delta < 0 ? 'نقص' : 'من غير تغيير';
    lines.push(
      `• ${r.dishName}: التكلفة ${fmtMoney(r.oldCost, base)} ← ${fmtMoney(r.newCost, base)} (${dir} ${fmtMoney(Math.abs(r.delta), base)})، الهامش ${fmtPct(r.oldMargin)}% ← ${fmtPct(r.newMargin)}%`
    );
  }
  if (!named && affected.length > 5) lines.push(`— و${affected.length - 5} أطباق أخرى بتستخدم «${item.name_ar}» — التفاصيل الكاملة في صفحة البوفيه.`);
  lines.push('ده افتراض بس — مفيش حاجة اتغيرت في النظام، ولا سعر ولا وصفة.');
  return { answer: lines.join('\n'), rich, sources: sourcesFor() };
}
