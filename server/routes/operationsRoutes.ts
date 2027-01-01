import { Router } from 'express';
import * as XLSX from 'xlsx';
import { getDb, withTransaction, type Db } from '../db/database.ts';
import { formatDateISO, parseStrictDecimal, parseStrictInteger, parseStrictMoney, parseStrictRate, roundMoney } from '../utils/crypto.ts';
import { sniffUpload } from '../utils/uploadMagic.ts';
import { safeSheetRow } from '../utils/spreadsheet.ts';
import { pageParams } from '../utils/pagination.ts';
import { escapeLike } from '../../src/lib/guestSearch.ts';
import { type AuthedRequest, requireAuth, requirePermission, runIdempotent, tryIdempotentReplay, writeArabicAuditLog } from '../middleware/auth.ts';
import { requireBusinessDayOpen } from '../services/dayLockService.ts';
import { assertCashBoxBaseCurrency, getAccountIdByRole, getCostCenterIdByCode, getFinancialStatements, getTrialBalance, nextSequenceNumber, postJournalEntry, reverseJournalEntry, type JournalLineInput } from '../services/accountingService.ts';
import { buildReportCsv, getReportsData, parseReportRange, REPORT_TABS, ReportRangeError, type ReportTab } from '../services/reportsService.ts';
import { getBookingFinancialSummary, getBookingFinancialSummaries, ReservationError } from '../services/reservationService.ts';
import { getBaseCurrency, storedRateOrNull, sumInBaseCurrency } from '../services/fxService.ts';
import { InventoryError, evaluateLowStock, recordStockMovement } from '../services/inventoryService.ts';
import { cancelPurchaseRequest, createPurchaseRequest, decidePurchaseRequest, receivePurchaseOrder } from '../services/purchaseRequestService.ts';
import { applyContainerDelta, assertContainerCurrency, containerAmountForPayment, containerLiveBalance, getBoxIdByDepartment, getDefaultContainerForBox, getPortionBalance, resolveCashTarget, type ContainerRow, type ResolvedCashTarget } from '../services/cashContainerService.ts';
import { assertMethodContainerLink } from '../services/paymentMethodService.ts';
import { assertPosContainerCurrency, payFxResponse, posFxColumns, posFxLabelAr, resolvePosPaymentFx, settlePosFx, type PosFx } from '../services/paymentFxService.ts';
import { broadcastEvent } from '../ws.ts';
import { emitNotification } from '../services/notificationService.ts';
import {
  applyTaskTransition,
  arrivalInfoForRoom,
  attendanceStatusFor,
  awardPointsForReady,
  buildDayBoard,
  checklistProgress,
  deriveDueAt,
  derivePriority,
  getChecklistTemplate,
  getHkSettings,
  getHkSettingsRaw,
  isBlockingArrival,
  leaderboard as hkLeaderboard,
  listHousekeepers,
  normalizeChecklist,
  suggestAssignment,
  suggestCoverage,
  validateTransition,
  HK_TASK_TYPES,
  type HkTaskRow
} from '../services/housekeepingService.ts';
import { createPaymentRecord, resolvePaymentFx } from './financeRoutes.ts';
import { assertMenuItemStockLinked, createFbOrder, creditBalance, deductFbStock, folioAmountInBookingCurrency, logFbOperation, repeatLastFbOrder } from '../services/fbOrderService.ts';
import { createApprovalRequest } from '../services/approvalService.ts';
import { createSpendTx, getGuestCreditBalance } from '../services/guestCreditService.ts';
import { getTourControl, getTourOverview, getTourProfitReport, listTourSettlements, recordSupplierSettlement } from '../services/tourControlService.ts';
import { cancelTourBooking, collectMigratedTourDue, importKelany1Tours, TourMigrationError } from '../services/tourMigrationService.ts';
import { canViewSalaries, createEmployee, stripSalaryFields } from '../services/hrService.ts';
import { todayBoard } from '../services/attendanceService.ts';
import { pointsLeaderboard } from '../services/payrollRunService.ts';
import { getSetting } from '../services/fxService.ts';
import {
  createFault, listFaults, maintenanceStaff, maintenanceSummary,
  MaintenanceError, outOfOrderConflicts, parsePhotoDataUrl, reencodeFaultPhoto,
  roomFaultHistory, updateFault
} from '../services/maintenanceService.ts';
import { getStoredObject, parseStoredKey, putObject, STORAGE_BUCKETS, StorageError } from '../db/storage.ts';
import crypto from 'node:crypto';


export const opsRouter = Router();

// Role scoping (069): a department direct-payment container must be
// active, base-currency (checked by caller) and either shared or
// primary-owned by that department's box. Picking the main bank /
// treasury wallet from laundry/tours is refused in Arabic.
async function assertDeptContainer(db: Db, pid: number, container: { id?: unknown; is_active?: unknown; is_shared?: unknown; primary_box_id?: unknown; name_ar?: string } | null, deptBoxId: number | null, deptAr: string): Promise<void> {
  if (!container) return;
  const active = container.is_active === true || Number(container.is_active) === 1;
  if (!active) throw new ReservationError('CONTAINER_INACTIVE', 'الحاوية المختارة غير نشطة — اختر حاوية أخرى', 409);
  const shared = container.is_shared === true || Number(container.is_shared) === 1;
  if (!shared && deptBoxId && Number(container.primary_box_id || 0) !== Number(deptBoxId)) {
    // A container LINKED to the department box by a portion row is a
    // department container too (migration 092: the seeded USD cash
    // container's primary box is the main treasury, but it carries a
    // portion for every department box — laundry USD must land in
    // the laundry/front-desk portion of it, not be refused).
    const portion = container.id
      ? await db.prepare('SELECT id FROM cash_box_containers WHERE property_id = ? AND container_id = ? AND cash_box_id = ?').get(pid, Number(container.id), deptBoxId)
      : undefined;
    if (!portion) {
      throw new ReservationError('CONTAINER_FORBIDDEN', `الحاوية «${container.name_ar || ''}» ليست من حاويات ${deptAr} — اختر النقدية المشتركة أو حاوية القسم`, 403);
    }
  }
}
const isManagerRole = (u: { roleCode?: string }) => u.roleCode === 'HOTEL_MANAGER' || u.roleCode === 'SYSTEM_ADMIN';
// QA28 roles round: cost fields (total_cost/unit_cost/cost_price) are
// manager/accounting data — an operator selling the item never needs
// what it cost the hotel. Strip them server-side for everyone else.
const COST_FIELDS = ['total_cost', 'unit_cost', 'cost_price', 'totalCost', 'unitCost', 'cost_estimate', 'costEstimate', 'cost', 'recipe_cost', 'margin', 'profit', 'avg_cost'];
function stripCosts<T extends Record<string, unknown>>(row: T): T {
  const c = { ...row } as Record<string, unknown>;
  for (const k of COST_FIELDS) delete c[k];
  return c as T;
}
const canSeeCosts = (req: AuthedRequest, managePerm: string) =>
  isManagerRole(req.user!) || (req.user!.permissions || []).some((p) => [managePerm, 'accounting.view', 'owner_reports.view'].includes(p));

/**
 * Buffet/laundry collection container backstop (migration 092):
 * the picked container must be in the payment currency itself
 * (USD into the USD container). createPaymentRecord alone would
 * also accept a base container (bank-settlement rule for booking
 * payments) — POS cash in dollars must never land converted in
 * the base till. No container picked + foreign currency refuses
 * in Arabic instead of silently defaulting to the base container.
 */
/**
 * Buffet collections in a period split BY CURRENCY (migration 092):
 * foreign originals stay in their currency with the base equivalent
 * alongside — never summed 1:1. Sources: per-order folio payments
 * (approved + pending, like methodFlow), credit collections, staff
 * collections, and PAID_DIRECT till sales (no payment row). Refunds
 * subtract in their own currency. Rows before 092 are base currency.
 */
async function fbCurrencyFlow(db: Db, pid: number, from: string, toExclusive: string) {
  const base = await getBaseCurrency(db, pid);
  const byCur = new Map<string, { currency: string; originalTotal: number; baseTotal: number; count: number }>();
  const add = (currency: string, original: number, baseAmt: number, count: number) => {
    const cur = String(currency || base).toUpperCase();
    const row = byCur.get(cur) || { currency: cur, originalTotal: 0, baseTotal: 0, count: 0 };
    row.originalTotal = roundMoney(row.originalTotal + original);
    row.baseTotal = roundMoney(row.baseTotal + baseAmt);
    row.count += count;
    byCur.set(cur, row);
  };
  const payRows = await db.prepare(
    `SELECT currency AS cur,
            COALESCE(SUM(CASE WHEN direction = 'REFUND' THEN -COALESCE(original_amount, amount) ELSE COALESCE(original_amount, amount) END), 0) AS orig,
            COALESCE(SUM(CASE WHEN direction = 'REFUND' THEN -amount ELSE amount END), 0) AS base_amt,
            COUNT(*) AS n
     FROM payments
     WHERE property_id = ? AND pos_order_id IS NOT NULL AND direction IN ('INBOUND', 'REFUND')
       AND status IN ('APPROVED', 'PENDING_APPROVAL') AND created_at >= ? AND created_at < ?
     GROUP BY currency`
  ).all(pid, from, toExclusive) as Array<{ cur: string; orig: number; base_amt: number; n: number }>;
  for (const r of payRows) add(r.cur, Number(r.orig || 0), Number(r.base_amt || 0), Number(r.n || 0));
  for (const table of ['fb_credit_payments', 'staff_buffet_payments']) {
    const rows = await db.prepare(
      `SELECT COALESCE(pay_currency, ?) AS cur,
              COALESCE(SUM(COALESCE(pay_original_amount, amount)), 0) AS orig,
              COALESCE(SUM(amount), 0) AS base_amt, COUNT(*) AS n
       FROM ${table} WHERE property_id = ? AND created_at >= ? AND created_at < ?
       GROUP BY 1`
    ).all(base, pid, from, toExclusive) as Array<{ cur: string; orig: number; base_amt: number; n: number }>;
    for (const r of rows) add(r.cur, Number(r.orig || 0), Number(r.base_amt || 0), Number(r.n || 0));
  }
  const directRows = await db.prepare(
    `SELECT COALESCE(pay_currency, ?) AS cur,
            COALESCE(SUM(COALESCE(pay_original_amount, total_amount)), 0) AS orig,
            COALESCE(SUM(total_amount), 0) AS base_amt, COUNT(*) AS n
     FROM pos_orders
     WHERE property_id = ? AND payment_status = 'PAID_DIRECT' AND created_at >= ? AND created_at < ?
     GROUP BY 1`
  ).all(base, pid, from, toExclusive) as Array<{ cur: string; orig: number; base_amt: number; n: number }>;
  for (const r of directRows) add(r.cur, Number(r.orig || 0), Number(r.base_amt || 0), Number(r.n || 0));
  const currencies = [...byCur.values()].sort((a, b) => a.currency.localeCompare(b.currency));
  return {
    baseCurrency: base,
    currencies,
    baseTotal: roundMoney(currencies.reduce((sum, c) => sum + c.baseTotal, 0))
  };
}

async function assertPosContainerChoice(db: Db, pid: number, containerId: unknown, fx: PosFx): Promise<void> {
  if (containerId === undefined || containerId === null || containerId === '') {
    if (fx.currency !== fx.baseCurrency) {
      throw new ReservationError(
        'CONTAINER_REQUIRED',
        `اختر حاوية بعملة ${fx.currency} أولاً — دفعة ${fx.currency} لازم تدخل حاوية ${fx.currency}، ولو مش موجودة أنشئها من صفحة الخزينة`,
        400
      );
    }
    return;
  }
  const container = await db.prepare('SELECT * FROM cash_containers WHERE id = ? AND property_id = ?').get(Number(containerId), pid) as ContainerRow | undefined;
  if (!container) throw new ReservationError('CONTAINER_NOT_FOUND', 'الحاوية غير موجودة — حدّث الصفحة واختر من جديد', 404);
  assertPosContainerCurrency({ container, box: { currency: fx.currency } }, fx);
  // 098: only containers explicitly linked to a payment method collect;
  // a currency with no linked container refuses here in Arabic.
  await assertMethodContainerLink(db, pid, { storedMethod: 'CASH', containerId: container.id, department: 'FB', currency: fx.currency });
}

// QA 2026-12-26 — strict client money (closes the 2026-12-25 open
// item): '0x10'/true/[50]/'1e9'/blank/Arabic-thousands used to
// coerce through Number(...) into buffet/laundry/tour money.
// Only a plain decimal number/string, piastre-exact, is money.
function strictMoneyOrThrow(v: unknown, labelAr: string, allowZero = false): number {
  const n = parseStrictMoney(v, { allowZero });
  if (n === null) {
    throw new ReservationError('VALIDATION_ERROR', `${labelAr} يجب أن يكون رقمًا ${allowZero ? 'صفرًا أو أكبر' : 'أكبر من صفر'} وبالقرش بالضبط — اكتبه رقمًا عاديًا (مثال: 100.50)`, 400);
  }
  return n;
}
function strictDecimalOrThrow(v: unknown, labelAr: string, max = 10_000_000): number {
  // Unit costs may carry sub-piastre precision; type strictness is
  // the same (no true/[5]/'0x5'/'1e9'), zero is allowed.
  const n = parseStrictDecimal(v, { allowZero: true, max });
  if (n === null) {
    throw new ReservationError('VALIDATION_ERROR', `${labelAr} يجب أن يكون رقمًا صفرًا أو أكبر — اكتبه رقمًا عاديًا`, 400);
  }
  return n;
}
function strictQtyOrThrow(v: unknown, labelAr = 'الكمية', allowZero = false): number {
  const n = allowZero ? parseStrictDecimal(v, { allowZero: true, max: 100_000 }) : parseStrictRate(v);
  if (n === null || n > 100_000) {
    throw new ReservationError('VALIDATION_ERROR', `${labelAr} يجب أن تكون رقمًا ${allowZero ? 'صفرًا أو أكبر' : 'أكبر من صفر'} — اكتبها رقمًا عاديًا`, 400);
  }
  return n;
}


// ===== EXPANDED BUFFET HELPERS (migration 012) =====
// Open buffet due on guest folios, capped per booking at the folio's
// own unpaid balance. A folio payment settles the WHOLE folio (room +
// buffet), not one department, so the buffet cannot be owed more than
// what is still unpaid on that folio: when the guest pays the whole
// invoice, the buffet remaining drops to 0 automatically — no manual
// card close needed. The old code summed every open ROOM_CHARGE order
// gross, so a fully-paid guest's buffet kept counting as overdue until
// someone archived the card by hand. Order totals are base currency;
// the folio due is in the booking currency, so it is converted to base
// at the latest stored rate before the min() — never compared 1:1.
// With NO stored rate the cap cannot be computed, so that booking
// contributes its uncapped order remaining (a real base-currency
// figure, no conversion guessed) and its currency is reported in
// fxUnconvertedCurrencies for the warning.
async function openRoomBuffetDue(
  db: Db,
  pid: number,
  // QA 2026-12-27 (perf): caller may pass summaries it already
  // computed for ALL bookings (fb treasury hotelDue) — the buffet
  // cap needs the same guestDue/currency for its subset, and
  // recomputing them was ~half the treasury latency at 9k bookings.
  prefetchedFins?: Awaited<ReturnType<typeof getBookingFinancialSummaries>>
): Promise<{ due: number; fxUnconvertedCurrencies: string[] }> {
  const baseCurrency = await getBaseCurrency(db, pid);
  // Per-order payments (migration 017): an order's remaining is its
  // total minus APPROVED payments linked to that order only — a folio
  // payment that is not linked to an order does not reduce one order.
  const rows = await db
    .prepare(
      `SELECT booking_id, COALESCE(SUM(total_amount - COALESCE(
         (SELECT SUM(CASE WHEN p.direction = 'REFUND' THEN -p.amount ELSE p.amount END) FROM payments p
          WHERE p.pos_order_id = po.id AND p.property_id = ?
            AND p.status = 'APPROVED' AND p.direction IN ('INBOUND', 'REFUND')
            AND p.gateway_status != 'PENDING_GATEWAY'), 0)), 0) AS t
       FROM pos_orders po
       WHERE property_id = ? AND order_type = 'ROOM_CHARGE' AND is_archived = false AND payment_status != 'VOIDED'
       GROUP BY booking_id`
    )
    .all(pid, pid) as Array<{ booking_id: number; t: number }>;
  let due = 0;
  const unconverted = new Set<string>();
  // QA 2026-12-25 (perf): batched twin + one rate lookup per distinct
  // currency. The per-booking loop ran ~14 queries x every booking
  // with an open buffet order (48k statements / 2.7s at 8k orders).
  // Values identical: getBookingFinancialSummaries is the documented
  // batched twin; a missing booking keeps the old defaults
  // (currency 'EGP', guestDue 0).
  const fins = prefetchedFins ?? await getBookingFinancialSummaries(db, rows.map((r) => Number(r.booking_id)));
  const rateByCurrency = new Map<string, number | null>();
  for (const r of rows) {
    const fin = fins.get(Number(r.booking_id));
    const orderRemaining = Number(r.t || 0);
    const finCurrency = fin ? String(fin.currency || baseCurrency) : 'EGP';
    if (!rateByCurrency.has(finCurrency)) {
      rateByCurrency.set(finCurrency, await storedRateOrNull(db, pid, finCurrency, baseCurrency));
    }
    const rate = rateByCurrency.get(finCurrency) ?? null;
    if (rate === null) {
      unconverted.add(finCurrency.toUpperCase());
      due = roundMoney(due + orderRemaining);
      continue;
    }
    // Cap per booking at the GUEST folio due (guestDue): a buffet order
    // is only chargeable against what the guest still owes on his
    // account — money already recorded as pending counts as paid there,
    // so it must not inflate the chargeable buffet due.
    const folioDueBase = roundMoney(Math.max(0, fin?.guestDue ?? 0) * rate);
    due = roundMoney(due + Math.min(orderRemaining, folioDueBase));
  }
  return { due, fxUnconvertedCurrencies: [...unconverted].sort() };
}

// Recipe cost = sum over ingredients (quantity × inventory avg cost).
// The menu item's cost_price is kept in sync with this number whenever
// a recipe is saved (PUT /fb/menu/:id/recipe).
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

// Stock deduction across buffet locations (migration 012): the same
// item can sit in the fridge and in outside storage at the same time,
// so a sale draws from every FB warehouse — fridge first (cold stock
// is served first), then the kitchen store, then any other FB store.
// The whole order runs inside one transaction, so a failure anywhere
// rolls the whole deduction back — a sale can never half-deduct.
// Total stock of one inventory item across ALL buffet locations
// (fridge + kitchen store + any other FB store) — the number the
// cashier sees, and the number a sale is checked against.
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

// Credit due across ALL open cards (migration 013) — the "credit" line
// of the buffet due split. Orders minus payments; closed cards have
// remaining 0 by construction, so they contribute nothing.
async function creditDueTotal(db: Db, propertyId: number): Promise<number> {
  const tot = await db
    .prepare(
      `SELECT COALESCE(SUM(total_amount), 0) AS t FROM pos_orders
       WHERE property_id = ? AND credit_customer_id IS NOT NULL AND payment_status != 'VOIDED'`
    )
    .get(propertyId) as { t: number };
  const paid = await db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) AS p FROM fb_credit_payments WHERE property_id = ?`
    )
    .get(propertyId) as { p: number };
  return roundMoney(Math.max(0, Number(tot.t || 0) - Number(paid.p || 0)));
}

// Staff buffet balance, computed from posted orders minus recorded
// payments — never stored, so it can never drift from the ledger.
// remaining = on-account total − total paid/collected. The total
// counts orders by payment_status = 'CHARGED_TO_ROOM': on-account
// orders keep that status for life, even after settlement — filtering
// on staff_pay_status = 'ON_ACCOUNT' instead dropped settled orders
// out of the total while their payments stayed, driving the balance
// negative after every settlement; and a plain != 'VOIDED' filter
// (treasury/manager copies) counted pay-now orders that were already
// paid at the till and never touched Staff AR, inventing a phantom
// debt that could be collected a second time.
async function staffBalance(db: Db, propertyId: number, employeeId: number): Promise<{ total: number; paid: number; remaining: number }> {
  const tot = await db
    .prepare(
      `SELECT COALESCE(SUM(total_amount), 0) AS t FROM pos_orders
       WHERE property_id = ? AND buyer_type = 'STAFF' AND staff_employee_id = ? AND payment_status = 'CHARGED_TO_ROOM'`
    )
    .get(propertyId, employeeId) as { t: number };
  const paid = await db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) AS p FROM staff_buffet_payments
       WHERE property_id = ? AND employee_id = ?`
    )
    .get(propertyId, employeeId) as { p: number };
  const total = roundMoney(Number(tot.t || 0));
  const paidAmt = roundMoney(Number(paid.p || 0));
  return { total, paid: paidAmt, remaining: roundMoney(total - paidAmt) };
}

// ===== RESTAURANT & BUFFET (F&B) =====
opsRouter.get('/fb/menu', requireAuth, requirePermission('fb.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const categories = await db.prepare('SELECT * FROM menu_categories WHERE property_id = ? ORDER BY sort_order').all(pid);
  const items = await db
    .prepare(
      `SELECT mi.*, mc.name_ar AS category_name_ar, mc.name_en AS category_name_en
       FROM menu_items mi LEFT JOIN menu_categories mc ON mc.id = mi.category_id
       WHERE mi.property_id = ? ORDER BY mi.id`
    )
    .all(pid) as Array<{
    id: number;
    item_type?: string;
    inventory_item_id?: number | null;
    stock_qty_per_sale?: number;
    warehouse_id?: number | null;
  }>;

  // Cashier stock: how many servings can still be made from the recipe
  // ingredients on hand, summed across ALL buffet locations (fridge +
  // kitchen store). Null = no recipe, so no stock limit. The server
  // still blocks overselling at order time (NEGATIVE_STOCK_BLOCKED);
  // this is only the display number.
  const enriched = await Promise.all(items.map(async (it) => {
    const ingredients = await db
      .prepare(
        `SELECT ri.*, ii.name_ar, ii.name_en, ii.uom
         FROM recipe_ingredients ri JOIN inventory_items ii ON ii.id = ri.inventory_item_id
         WHERE ri.menu_item_id = ?`
      )
      .all(it.id) as Array<{ inventory_item_id: number; quantity: number; name_ar: string; name_en: string; uom: string }>;
    // Stock is counted across ALL buffet locations (fridge + kitchen
    // store): an item split between the fridge and outside storage
    // shows its total, and a sale may draw from either location.
    let stockAvailable: number | null = null;
    if (ingredients.length > 0) {
      stockAvailable = Infinity;
      for (const ing of ingredients) {
        const servings = Math.floor(await fbStockTotal(db, pid, ing.inventory_item_id) / Number(ing.quantity || 1));
        if (servings < stockAvailable) stockAvailable = servings;
      }
      if (stockAvailable === Infinity) stockAvailable = 0;
    } else if ((it as { item_type?: string }).item_type === 'STOCK' && (it as { inventory_item_id?: number | null }).inventory_item_id) {
      // STOCK item: how many sales can still be made from the linked raw
      // material on hand (total balance ÷ qty consumed per sale).
      const perSale = Number((it as { stock_qty_per_sale?: number }).stock_qty_per_sale || 1);
      stockAvailable = Math.floor(await fbStockTotal(db, pid, (it as { inventory_item_id: number }).inventory_item_id) / perSale);
    }
    return { ...it, ingredients, stock_available: stockAvailable, low_stock: stockAvailable !== null && stockAvailable <= 5 };
  }));
  // QA29 roles: menu cost_price is manager/accounting data (same rule
  // as fb orders) — reception/buffet sell by sale_price only.
  res.json({ categories, items: canSeeCosts(req, 'fb.manage') ? enriched : enriched.map((it) => stripCosts(it as unknown as Record<string, unknown>)) });
});

opsRouter.post('/fb/menu', requireAuth, requirePermission('fb.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { categoryId, code, nameAr, nameEn, mealPeriod, salePrice, costPrice, warehouseId, ingredients, itemType, inventoryItemId, stockQtyPerSale } = req.body || {};
  const type = ['RECIPE', 'STOCK', 'NON_STOCK'].includes(itemType) ? itemType : Array.isArray(ingredients) && ingredients.length > 0 ? 'RECIPE' : 'NON_STOCK';
  const id = await withTransaction(async () => {
    const r = await db
      .prepare(
        `INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type, inventory_item_id, stock_qty_per_sale)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        pid,
        categoryId ? Number(categoryId) : null,
        code,
        nameAr,
        nameEn,
        mealPeriod || 'ALL',
        strictMoneyOrThrow(salePrice, 'سعر البيع', true),
        costPrice === undefined || costPrice === null || costPrice === '' ? 0 : strictMoneyOrThrow(costPrice, 'سعر التكلفة', true),
        warehouseId ? Number(warehouseId) : null,
        type,
        type === 'STOCK' && inventoryItemId ? Number(inventoryItemId) : null,
        type === 'STOCK' ? Number(stockQtyPerSale || 1) : 1
      );
    const mid = Number(r.lastInsertRowid);
    if (Array.isArray(ingredients)) {
      for (const ing of ingredients) {
        await db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, ?)').run(
          mid,
          Number(ing.inventoryItemId),
          Number(ing.quantity)
        );
      }
      if (type === 'RECIPE') {
        await db.prepare('UPDATE menu_items SET cost_price = ? WHERE id = ?').run(await recipeCostForItem(db, mid), mid);
      }
    }
    return mid;
  });
  res.status(201).json({ id });
});

// ===== BUFFET MANAGEMENT (migration 012) =====
// One overview for the management tabs: menu items with their type,
// recipe cost and margin, raw-material stock with low-stock flags,
// warehouses (incl. the fridge) and the staff list for staff accounts.
opsRouter.get('/fb/manage', requireAuth, requirePermission('fb.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const items = await db
    .prepare(
      `SELECT mi.*, mc.name_ar AS category_name_ar,
              ii.name_ar AS linked_item_name_ar, ii.uom AS linked_item_uom
       FROM menu_items mi
       LEFT JOIN menu_categories mc ON mc.id = mi.category_id
       LEFT JOIN inventory_items ii ON ii.id = mi.inventory_item_id
       WHERE mi.property_id = ? ORDER BY mi.id`
    )
    .all(pid) as Array<{
    id: number;
    item_type: string;
    sale_price: number;
    cost_price: number;
    warehouse_id: number | null;
    inventory_item_id: number | null;
    stock_qty_per_sale: number;
  }>;
  const menuItems = await Promise.all(items.map(async (it) => {
    const ingredients = await db
      .prepare(
        `SELECT ri.*, ii.name_ar, ii.name_en, ii.uom, ii.avg_cost
         FROM recipe_ingredients ri JOIN inventory_items ii ON ii.id = ri.inventory_item_id
         WHERE ri.menu_item_id = ?`
      )
      .all(it.id) as Array<{ inventory_item_id: number; quantity: number; avg_cost: number }>;
    const recipeCost = ingredients.length > 0 ? await recipeCostForItem(db, it.id) : null;
    const cost = recipeCost !== null ? recipeCost : Number(it.cost_price || 0);
    // Stock summed across ALL buffet locations (fridge + store).
    let stockAvailable: number | null = null;
    if (ingredients.length > 0) {
      stockAvailable = Infinity;
      for (const ing of ingredients) {
        stockAvailable = Math.min(stockAvailable, Math.floor(await fbStockTotal(db, pid, ing.inventory_item_id) / Number(ing.quantity || 1)));
      }
      if (stockAvailable === Infinity) stockAvailable = 0;
    } else if (it.item_type === 'STOCK' && it.inventory_item_id) {
      stockAvailable = Math.floor(await fbStockTotal(db, pid, it.inventory_item_id) / Number(it.stock_qty_per_sale || 1));
    }
    return {
      ...it,
      ingredients,
      recipe_cost: recipeCost,
      cost,
      margin: Number(it.sale_price || 0) > 0 ? roundMoney(((Number(it.sale_price) - cost) / Number(it.sale_price)) * 100) : 0,
      profit: roundMoney(Number(it.sale_price || 0) - cost),
      stock_available: stockAvailable,
      low_stock: stockAvailable !== null && stockAvailable <= 5
    };
  }));

  // Stock items: total across all locations + the split per location
  // (fridge vs outside storage) + pack info for carton purchases.
  const stockItemsRaw = await db
    .prepare(
      `SELECT ii.id, ii.sku, ii.barcode, ii.name_ar, ii.name_en, ii.category_id, ii.uom,
              ii.reorder_level, ii.avg_cost, ic.name_ar AS category_name_ar,
              COALESCE((SELECT SUM(sb.quantity) FROM stock_balances sb WHERE sb.item_id = ii.id), 0) AS total_qty,
              (SELECT w.name_ar FROM stock_balances sb JOIN warehouses w ON w.id = sb.warehouse_id
                WHERE sb.item_id = ii.id AND w.department = 'FB' ORDER BY w.code LIMIT 1) AS warehouse_name_ar,
              (SELECT w.code FROM stock_balances sb JOIN warehouses w ON w.id = sb.warehouse_id
                WHERE sb.item_id = ii.id AND w.department = 'FB' ORDER BY w.code LIMIT 1) AS warehouse_code
       FROM inventory_items ii
       LEFT JOIN item_categories ic ON ic.id = ii.category_id
       WHERE ii.property_id = ?
         AND (EXISTS (SELECT 1 FROM stock_balances sb JOIN warehouses w ON w.id = sb.warehouse_id
                       WHERE sb.item_id = ii.id AND w.department = 'FB')
              OR NOT EXISTS (SELECT 1 FROM stock_balances sb WHERE sb.item_id = ii.id))
       ORDER BY ii.id`
    )
    .all(pid) as Array<{ id: number; total_qty: number; reorder_level: number }>;
  const stockItems = await Promise.all(stockItemsRaw.map(async (it) => {
    const locations = await db
      .prepare(
        `SELECT sb.warehouse_id, w.name_ar AS warehouse_name_ar, w.code AS warehouse_code, sb.quantity
         FROM stock_balances sb JOIN warehouses w ON w.id = sb.warehouse_id
         WHERE sb.item_id = ? AND w.department = 'FB' ORDER BY w.code`
      )
      .all(it.id) as Array<{ warehouse_id: number; warehouse_name_ar: string; warehouse_code: string; quantity: number }>;
    return { ...it, locations, low_stock: Number(it.total_qty || 0) <= Number(it.reorder_level || 0) };
  }));
  const warehouses = await db.prepare("SELECT * FROM warehouses WHERE property_id = ? AND department = 'FB'").all(pid);
  const employees = await db
    .prepare('SELECT id, employee_code, full_name, department, job_title, is_active FROM employees WHERE property_id = ? ORDER BY full_name')
    .all(pid);
  // QA31 roles: /fb/manage is fb.view (reception/buffet sell), so
  // cost/profit/margin/avg_cost strip server-side exactly like
  // /fb/menu — a seller never needs what the item cost the hotel.
  if (canSeeCosts(req, 'fb.manage')) { res.json({ menuItems, stockItems, warehouses, employees }); return; }
  res.json({
    menuItems: menuItems.map((it) => ({ ...stripCosts(it as unknown as Record<string, unknown>), ingredients: (it.ingredients || []).map((ing) => stripCosts(ing as unknown as Record<string, unknown>)) })),
    stockItems: stockItems.map((it) => stripCosts(it as unknown as Record<string, unknown>)),
    warehouses, employees
  });
});

// Edit a menu item (popup): name, category, meal period, prices, type,
// linked raw material for STOCK items. Switching to RECIPE with an
// existing recipe re-syncs the cost from the recipe.
opsRouter.patch('/fb/menu/:id', requireAuth, requirePermission('fb.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const it = await db.prepare('SELECT * FROM menu_items WHERE id = ? AND property_id = ?').get(id, pid) as
    | { id: number; item_type: string }
    | undefined;
  if (!it) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'صنف القائمة غير موجود — حدّث القائمة واختر صنفًا تاني.' });
    return;
  }
  const { nameAr, nameEn, categoryId, mealPeriod, salePrice, costPrice, itemType, inventoryItemId, stockQtyPerSale, isActive, warehouseId } = req.body || {};
  const type = itemType && ['RECIPE', 'STOCK', 'NON_STOCK'].includes(itemType) ? itemType : it.item_type;
  // QA27: isActive:"false" kept the item selling; a category/warehouse
  // of another property could be attached. Strict switch + own scope.
  let isActiveN: boolean | null = null;
  if (isActive !== undefined) {
    if (isActive === true || isActive === 1 || isActive === '1' || isActive === 'true') isActiveN = true;
    else if (isActive === false || isActive === 0 || isActive === '0' || isActive === 'false') isActiveN = false;
    else { res.status(400).json({ error: 'VALIDATION_ERROR', message: 'حالة تفعيل الصنف غير صحيحة' }); return; }
  }
  if (categoryId) {
    const cat = await db.prepare('SELECT id FROM menu_categories WHERE id = ? AND property_id = ?').get(Number(categoryId), pid);
    if (!cat) { res.status(404).json({ error: 'NOT_FOUND', message: 'تصنيف القائمة غير موجود في هذا الفندق' }); return; }
  }
  if (warehouseId) {
    const wh = await db.prepare('SELECT id FROM warehouses WHERE id = ? AND property_id = ?').get(Number(warehouseId), pid);
    if (!wh) { res.status(404).json({ error: 'NOT_FOUND', message: 'المخزن غير موجود في هذا الفندق' }); return; }
  }
  await withTransaction(async () => {
    await db.prepare(
      `UPDATE menu_items SET
         name_ar = COALESCE(?, name_ar), name_en = COALESCE(?, name_en),
         category_id = COALESCE(?, category_id), meal_period = COALESCE(?, meal_period),
         sale_price = COALESCE(?, sale_price), cost_price = COALESCE(?, cost_price),
         item_type = ?, inventory_item_id = ?, stock_qty_per_sale = ?,
         is_active = COALESCE(?, is_active), warehouse_id = COALESCE(?, warehouse_id)
       WHERE id = ? AND property_id = ?`
    ).run(
      nameAr ?? null,
      nameEn ?? null,
      categoryId ? Number(categoryId) : null,
      mealPeriod ?? null,
      salePrice !== undefined ? strictMoneyOrThrow(salePrice, 'سعر البيع', true) : null,
      costPrice !== undefined ? strictMoneyOrThrow(costPrice, 'سعر التكلفة', true) : null,
      type,
      type === 'STOCK' && inventoryItemId ? Number(inventoryItemId) : null,
      type === 'STOCK' ? Number(stockQtyPerSale || 1) : 1,
      isActiveN,
      warehouseId ? Number(warehouseId) : null,
      id,
      pid
    );
    if (type === 'RECIPE') {
      await db.prepare('UPDATE menu_items SET cost_price = ? WHERE id = ?').run(await recipeCostForItem(db, id), id);
    }
  });
  res.json({ ok: true });
});

// Replace a recipe (popup): ingredients with quantities; the item cost
// is recomputed from ingredient costs and stored on the menu item.
opsRouter.put('/fb/menu/:id/recipe', requireAuth, requirePermission('fb.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const it = await db.prepare('SELECT * FROM menu_items WHERE id = ? AND property_id = ?').get(id, pid) as { id: number } | undefined;
  if (!it) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'صنف القائمة غير موجود — حدّث القائمة واختر صنفًا تاني.' });
    return;
  }
  const { ingredients } = req.body || {};
  if (!Array.isArray(ingredients)) {
    res.status(400).json({ error: 'INGREDIENTS_REQUIRED', message: 'ingredients array is required' });
    return;
  }
  const out = await withTransaction(async () => {
    await db.prepare('DELETE FROM recipe_ingredients WHERE menu_item_id = ?').run(id);
    for (const ing of ingredients) {
      const inv = await db.prepare('SELECT id FROM inventory_items WHERE id = ? AND property_id = ?').get(Number(ing.inventoryItemId), pid);
      if (!inv) throw new ReservationError('VALIDATION_ERROR', 'صنف المخزون غير موجود — حدّث الصفحة', 400);
      if (Number(ing.quantity) <= 0) throw new ReservationError('VALIDATION_ERROR', 'كمية المكوّن يجب أن تكون أكبر من صفر', 400);
      await db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, ?)').run(
        id,
        Number(ing.inventoryItemId),
        Number(ing.quantity)
      );
    }
    const cost = await recipeCostForItem(db, id);
    await db.prepare("UPDATE menu_items SET cost_price = ?, item_type = 'RECIPE' WHERE id = ?").run(cost, id);
    return { cost };
  });
  res.json({ ok: true, cost: out.cost });
});

opsRouter.get('/fb/buffet', requireAuth, requirePermission('fb.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const sessions = await db
    .prepare('SELECT * FROM buffet_sessions WHERE property_id = ? ORDER BY session_date DESC, id DESC LIMIT 50')
    .all(req.user!.propertyId);
  res.json({ sessions });
});

opsRouter.post('/fb/buffet', requireAuth, requirePermission('fb.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const { sessionDate, mealType, includedCount, extraCount, notes } = req.body || {};
  const r = await withTransaction(async () => await db
    .prepare(
      'INSERT INTO buffet_sessions (property_id, session_date, meal_type, included_count, extra_count, notes, recorded_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .run(req.user!.propertyId, sessionDate || formatDateISO(), mealType || 'BREAKFAST', Number(includedCount || 0), Number(extraCount || 0), notes || '', req.user!.id));
  res.status(201).json({ id: Number(r.lastInsertRowid) });
});

opsRouter.get('/fb/orders', requireAuth, requirePermission('fb.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const orders = await db
    .prepare(
      `SELECT po.*, bk.booking_number, g.full_name_ar AS guest_name_ar
       FROM pos_orders po
       LEFT JOIN bookings bk ON bk.id = po.booking_id
       LEFT JOIN guests g ON g.id = po.guest_id
       WHERE po.property_id = ? ORDER BY po.id DESC LIMIT 100`
    )
    .all(req.user!.propertyId) as Array<Record<string, unknown>>;
  res.json({ orders: canSeeCosts(req, 'fb.manage') ? orders : orders.map(stripCosts) });
});

// ===== POS ROOM CARDS =====
// One card per occupied room/guest (= one booking with a CHECKED_IN stay),
// plus any booking that still has unarchived ROOM_CHARGE orders (e.g. a
// guest who checked out but whose F&B card was never closed). A card shows
// every posted order with its lines, live totals, and the booking's folio
// balance due — the cashier sees whether the guest actually settled
// before closing the card. Walk-in orders are paid at the till, so they
// never open a card: they go straight to the archive (see POST /fb/orders).
opsRouter.get('/fb/cards', requireAuth, requirePermission('fb.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;

  // QA0101 (perf): ?archiveLimit=N caps how many ARCHIVE-ONLY cards
  // ride along (checked-out bookings whose orders are all archived,
  // and CLOSED credit cards) — the archive grows forever and was
  // 4.18MB / ~0.5s at 3,000 archived cards on the weak reception
  // device, while the POS archive tab shows 2 cards per page. Open
  // and in-house cards are NEVER capped. The response then also
  // carries archiveLimit + archivedCardsTotal + closedCreditTotal
  // so the UI can show the honest archive size and load more.
  // Without the parameter the response is byte-identical to before.
  const archiveLimitRaw = req.query.archiveLimit;
  const archiveLimit = archiveLimitRaw === undefined
    ? null
    : Math.min(5000, Math.max(0, Math.floor(Number(archiveLimitRaw)) || 0));

  const allBookings = await db
    .prepare(
      `SELECT DISTINCT bk.id, bk.booking_number, bk.status AS booking_status, g.full_name_ar AS guest_name_ar,
              EXISTS (SELECT 1 FROM stays si WHERE si.booking_id = bk.id AND si.status = 'CHECKED_IN') AS in_house,
              EXISTS (SELECT 1 FROM pos_orders poi WHERE poi.booking_id = bk.id AND poi.property_id = ? AND poi.order_type = 'ROOM_CHARGE' AND poi.is_archived = false AND poi.payment_status != 'VOIDED') AS has_open
       FROM bookings bk
       JOIN guests g ON g.id = bk.primary_guest_id
       WHERE bk.property_id = ?
         AND (
           EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CHECKED_IN')
           OR EXISTS (SELECT 1 FROM pos_orders po WHERE po.booking_id = bk.id AND po.property_id = ? AND po.order_type = 'ROOM_CHARGE' AND po.is_archived = false AND po.payment_status != 'VOIDED')
           OR EXISTS (SELECT 1 FROM pos_orders po2 WHERE po2.booking_id = bk.id AND po2.property_id = ? AND po2.order_type = 'ROOM_CHARGE' AND po2.is_archived = true AND po2.payment_status != 'VOIDED')
         )
       ORDER BY bk.id DESC`
    )
    .all(pid, pid, pid, pid) as Array<{ id: number; booking_number: string; booking_status: string; guest_name_ar: string; in_house: number; has_open: number }>;
  // Archive-only = not in house and no open order (the POS archive
  // tab's exact definition); most recent first (bk.id DESC above).
  const archivedCardsTotal = allBookings.filter((b) => !Number(b.in_house) && !Number(b.has_open)).length;
  let bookings = allBookings;
  if (archiveLimit !== null && archivedCardsTotal > archiveLimit) {
    let keptArchived = 0;
    bookings = allBookings.filter((b) => {
      if (Number(b.in_house) || Number(b.has_open)) return true;
      keptArchived++;
      return keptArchived <= archiveLimit;
    });
  }

  // QA 2026-12-28 (perf): this handler used to run ~7+ queries PER
  // card (rooms, orders, one lines query per order, and a full
  // getBookingFinancialSummary) — and the card list includes every
  // historical archived card, so it grows forever: 64,381 statements
  // / 7.5s / 16.6MB at 9k bookings. Same rows, same shape, same
  // order — fetched in 4,000-id chunks instead (bind params stay
  // below SQLite/Postgres limits), financials via the documented
  // batched twin getBookingFinancialSummaries.
  const chunks = <T,>(ids: T[], size = 4000): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
    return out;
  };
  const ph = (ids: unknown[]) => ids.map(() => '?').join(',');
  const bookingIds = bookings.map((b) => b.id);

  const roomsByBooking = new Map<number, Array<{ room_number: string; stay_status: string }>>();
  for (const ids of chunks(bookingIds)) {
    const rows = await db
      .prepare(
        `SELECT s.booking_id, r.room_number, s.status AS stay_status FROM stays s JOIN rooms r ON r.id = s.room_id
         WHERE s.booking_id IN (${ph(ids)}) ORDER BY s.id`
      )
      .all(...ids) as Array<{ booking_id: number; room_number: string; stay_status: string }>;
    for (const r of rows) {
      const list = roomsByBooking.get(Number(r.booking_id)) ?? [];
      list.push({ room_number: r.room_number, stay_status: r.stay_status });
      roomsByBooking.set(Number(r.booking_id), list);
    }
  }

  type CardOrder = {
    id: number; booking_id: number; order_number: string; order_type: string;
    subtotal: number; discount_amount: number; tax_amount: number; total_amount: number;
    payment_status: string; is_archived: number; archived_at: string | null; created_at: string;
    paid_amount: number; pending_amount: number;
    [key: string]: unknown;
  };
  const ordersByBooking = new Map<number, CardOrder[]>();
  const allOrders: CardOrder[] = [];
  for (const ids of chunks(bookingIds)) {
    const rows = await db
      .prepare(
        `SELECT po.id, po.booking_id, po.order_number, po.order_type, po.subtotal,
                po.discount_amount, po.tax_amount, po.total_amount, po.payment_status,
                po.is_archived, po.archived_at, po.created_at
         FROM pos_orders po
         WHERE po.booking_id IN (${ph(ids)}) AND po.property_id = ? AND po.payment_status != 'VOIDED'
         ORDER BY po.id ASC`
      )
      .all(...ids, pid) as CardOrder[];
    for (const o of rows) {
      o.paid_amount = 0;
      o.pending_amount = 0;
      allOrders.push(o);
      const list = ordersByBooking.get(Number(o.booking_id)) ?? [];
      list.push(o);
      ordersByBooking.set(Number(o.booking_id), list);
    }
  }
  // Per-order payments (migration 017) + guest-credit spends
  // (migration 041), aggregated per order in two grouped passes —
  // the exact sums the old correlated subqueries computed:
  // paid = APPROVED inbound − refunds (gateway-pending excluded) +
  // APPROVED credit spends; pending = PENDING_APPROVAL inbound +
  // pending credit spends. Change is never derived or returned.
  const orderById = new Map(allOrders.map((o) => [Number(o.id), o]));
  for (const ids of chunks(allOrders.map((o) => Number(o.id)))) {
    const payRows = await db
      .prepare(
        `SELECT pos_order_id,
           COALESCE(SUM(CASE WHEN status = 'APPROVED' AND gateway_status != 'PENDING_GATEWAY' AND direction = 'REFUND' THEN -amount
                             WHEN status = 'APPROVED' AND gateway_status != 'PENDING_GATEWAY' AND direction = 'INBOUND' THEN amount
                             ELSE 0 END), 0) AS paid,
           COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND direction = 'INBOUND' THEN amount ELSE 0 END), 0) AS pending
         FROM payments WHERE property_id = ? AND pos_order_id IN (${ph(ids)}) GROUP BY pos_order_id`
      )
      .all(pid, ...ids) as Array<{ pos_order_id: number; paid: number; pending: number }>;
    for (const r of payRows) {
      const o = orderById.get(Number(r.pos_order_id));
      if (o) { o.paid_amount = Number(o.paid_amount || 0) + Number(r.paid || 0); o.pending_amount = Number(o.pending_amount || 0) + Number(r.pending || 0); }
    }
    const credRows = await db
      .prepare(
        `SELECT service_order_id,
           COALESCE(SUM(CASE WHEN status = 'APPROVED' THEN amount ELSE 0 END), 0) AS paid,
           COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' THEN amount ELSE 0 END), 0) AS pending
         FROM guest_credit_transactions
         WHERE service_type = 'FB' AND property_id = ? AND type = 'SPEND' AND service_order_id IN (${ph(ids)})
         GROUP BY service_order_id`
      )
      .all(pid, ...ids) as Array<{ service_order_id: number; paid: number; pending: number }>;
    for (const r of credRows) {
      const o = orderById.get(Number(r.service_order_id));
      if (o) { o.paid_amount = Number(o.paid_amount || 0) + Number(r.paid || 0); o.pending_amount = Number(o.pending_amount || 0) + Number(r.pending || 0); }
    }
  }
  const linesByOrder = new Map<number, unknown[]>();
  for (const ids of chunks(allOrders.map((o) => Number(o.id)))) {
    const rows = await db
      .prepare(
        `SELECT pol.pos_order_id, pol.menu_item_id, pol.quantity, pol.unit_price, pol.line_total,
                mi.name_ar, mi.name_en FROM pos_order_lines pol
         JOIN menu_items mi ON mi.id = pol.menu_item_id WHERE pol.pos_order_id IN (${ph(ids)})
         ORDER BY pol.id`
      )
      .all(...ids) as Array<{ pos_order_id: number }>;
    for (const l of rows) {
      const list = linesByOrder.get(Number(l.pos_order_id)) ?? [];
      list.push(l);
      linesByOrder.set(Number(l.pos_order_id), list);
    }
  }
  const fins = await getBookingFinancialSummaries(db, bookingIds);

  const cards = bookings.map((bk) => {
    const rooms = roomsByBooking.get(bk.id) ?? [];
    const withLines = (ordersByBooking.get(bk.id) ?? []).map((o) => ({
      ...o,
      lines: linesByOrder.get(Number(o.id)) ?? []
    }));
    // Repeat-last-order (program item 7, GAP §7): the latest confirmed
    // order is what the card's «تكرار آخر طلب» button copies. Orders
    // are id-ascending, so the last element is the latest.
    const last = withLines.length > 0 ? withLines[withLines.length - 1] : null;
    const lastOrder = last
      ? {
          orderNumber: last.order_number,
          totalAmount: Number(last.total_amount || 0),
          createdAt: last.created_at,
          lines: (last.lines as Array<{ menu_item_id: number; name_ar: string; name_en: string; quantity: number }>).map((l) => ({
            menuItemId: l.menu_item_id,
            nameAr: l.name_ar,
            nameEn: l.name_en,
            quantity: Number(l.quantity || 0)
          }))
        }
      : null;
    const open = withLines.filter((o) => !o.is_archived);
    const archived = withLines.filter((o) => o.is_archived);
    const sum = (rows: typeof withLines, f: 'subtotal' | 'discount_amount' | 'tax_amount' | 'total_amount') =>
      roundMoney(rows.reduce((s, o) => s + Number(o[f] || 0), 0));
    const fin = fins.get(bk.id) ?? { netCollected: 0, guestDue: 0, balanceDue: 0, pendingApprovalAmount: 0, servicesTotal: 0 };
    // Buffet lines for the card details popup (migration 012): every
    // buffet item on this booking, flat, with its order — so the card
    // shows WHAT the guest ordered, not just a total. Buffet paid is
    // NOT allocated from folio payments (a folio payment settles the
    // whole folio, not one department), so the card shows the buffet
    // subtotal and the folio's paid/remaining as separate numbers.
    const buffetLines = withLines.flatMap((o) =>
      (o.lines as Array<{ name_ar: string; name_en: string; quantity: number; unit_price: number; line_total: number }>).map((l) => ({
        orderNumber: o.order_number,
        orderId: o.id,
        orderDate: o.created_at,
        itemNameAr: l.name_ar,
        itemNameEn: l.name_en,
        quantity: l.quantity,
        unitPrice: l.unit_price,
        lineTotal: l.line_total,
        archived: !!o.is_archived
      }))
    );
    return {
      bookingId: bk.id,
      bookingNumber: bk.booking_number,
      bookingStatus: bk.booking_status,
      guestNameAr: bk.guest_name_ar,
      rooms: rooms.map((r) => r.room_number),
      inHouse: rooms.some((r) => r.stay_status === 'CHECKED_IN'),
      orders: withLines,
      openOrders: open,
      archivedOrders: archived,
      lastOrder,
      buffetLines,
      buffetSubtotal: sum(withLines, 'subtotal'),
      buffetDiscount: sum(withLines, 'discount_amount'),
      buffetTax: sum(withLines, 'tax_amount'),
      openSubtotal: sum(open, 'subtotal'),
      openDiscount: sum(open, 'discount_amount'),
      openTax: sum(open, 'tax_amount'),
      // openTotal = open orders net of APPROVED per-order payments
      // (migration 017) — the buffet still owed on this card. Pending
      // (unapproved) payments do NOT reduce it yet.
      openTotal: roundMoney(open.reduce((s, o) => s + Number(o.total_amount || 0) - Number(o.paid_amount || 0), 0)),
      archivedTotal: sum(archived, 'total_amount'),
      // Card totals for the Cards tab (like Muhammad's live buffet page):
      // fbTotal = all F&B posted on this card, paid = approved net
      // collections on the booking folio, folioDue = remaining on the folio.
      fbTotal: roundMoney(sum(open, 'total_amount') + sum(archived, 'total_amount')),
      paid: fin.netCollected,
      // Guest-facing card: the guest's remaining (pending counts as paid
      // on his account). The official approved-only due travels alongside
      // it so the card can show the pending amount separately.
      folioDue: fin.guestDue,
      folioDueOfficial: fin.balanceDue,
      pendingApprovalAmount: fin.pendingApprovalAmount,
      folioServicesTotal: fin.servicesTotal
    };
  });

  const walkInOrders = await db
    .prepare(
      `SELECT id, order_number, order_type, customer_name, subtotal, discount_amount, tax_amount,
              total_amount, payment_status, is_archived, archived_at, created_at
       FROM pos_orders WHERE property_id = ? AND order_type = 'WALK_IN' AND credit_customer_id IS NULL AND payment_status != 'VOIDED'
       ORDER BY id DESC LIMIT 50`
    )
    .all(pid) as Array<{ id: number }>;
  const walkInLines = new Map<number, unknown[]>();
  if (walkInOrders.length > 0) {
    const rows = await db
      .prepare(
        `SELECT pol.pos_order_id, pol.menu_item_id, pol.quantity, pol.unit_price, pol.line_total,
                mi.name_ar, mi.name_en FROM pos_order_lines pol
         JOIN menu_items mi ON mi.id = pol.menu_item_id WHERE pol.pos_order_id IN (${ph(walkInOrders)})
         ORDER BY pol.id`
      )
      .all(...walkInOrders.map((o) => o.id)) as Array<{ pos_order_id: number }>;
    for (const l of rows) {
      const list = walkInLines.get(Number(l.pos_order_id)) ?? [];
      list.push(l);
      walkInLines.set(Number(l.pos_order_id), list);
    }
  }
  const walkInWithLines = walkInOrders.map((o) => ({ ...o, lines: walkInLines.get(Number(o.id)) ?? [] }));

  // Credit-customer cards (migration 013): a walk-in sitting in
  // reception with his own card — orders accumulate on it and he pays
  // when he leaves. Listed here alongside the guest cards, clearly
  // labelled; closed cards move to the Archive, never deleted.
  // QA 2026-12-28 (perf): batched like the room cards above —
  // balances are the same creditBalance sums, grouped.
  const allCreditRows = await db
    .prepare(
      `SELECT * FROM fb_credit_customers WHERE property_id = ? ORDER BY id DESC`
    )
    .all(pid) as Array<{
    id: number;
    name_ar: string;
    phone: string;
    status: string;
    opened_at: string;
    closed_at: string | null;
    notes: string;
  }>;
  // QA0101: closed credit cards are archive too — same cap, OPEN
  // credit cards are never capped (see archiveLimit above).
  const closedCreditTotal = allCreditRows.filter((c) => c.status === 'CLOSED').length;
  let creditRows = allCreditRows;
  if (archiveLimit !== null && closedCreditTotal > archiveLimit) {
    let keptClosed = 0;
    creditRows = allCreditRows.filter((c) => {
      if (c.status !== 'CLOSED') return true;
      keptClosed++;
      return keptClosed <= archiveLimit;
    });
  }
  const creditIds = creditRows.map((c) => c.id);
  const creditOrdersByCustomer = new Map<number, Array<Record<string, unknown> & { id: number }>>();
  const creditOrderIds: number[] = [];
  const creditTotals = new Map<number, number>();
  const creditPaid = new Map<number, number>();
  const creditPaymentsByCustomer = new Map<number, unknown[]>();
  for (const ids of chunks(creditIds)) {
    const rows = await db
      .prepare(
        `SELECT * FROM pos_orders WHERE credit_customer_id IN (${ph(ids)}) AND property_id = ? AND payment_status != 'VOIDED' ORDER BY id ASC`
      )
      .all(...ids, pid) as Array<Record<string, unknown> & { id: number; credit_customer_id: number }>;
    for (const o of rows) {
      creditOrderIds.push(Number(o.id));
      const list = creditOrdersByCustomer.get(Number(o.credit_customer_id)) ?? [];
      list.push(o);
      creditOrdersByCustomer.set(Number(o.credit_customer_id), list);
    }
    const totRows = await db
      .prepare(
        `SELECT credit_customer_id, COALESCE(SUM(total_amount), 0) AS t FROM pos_orders
         WHERE property_id = ? AND credit_customer_id IN (${ph(ids)}) AND payment_status != 'VOIDED'
         GROUP BY credit_customer_id`
      )
      .all(pid, ...ids) as Array<{ credit_customer_id: number; t: number }>;
    for (const r of totRows) creditTotals.set(Number(r.credit_customer_id), Number(r.t || 0));
    const paidRows = await db
      .prepare(
        `SELECT customer_id, COALESCE(SUM(amount), 0) AS p FROM fb_credit_payments
         WHERE property_id = ? AND customer_id IN (${ph(ids)}) GROUP BY customer_id`
      )
      .all(pid, ...ids) as Array<{ customer_id: number; p: number }>;
    for (const r of paidRows) creditPaid.set(Number(r.customer_id), Number(r.p || 0));
    const payRows = await db
      .prepare(`SELECT * FROM fb_credit_payments WHERE property_id = ? AND customer_id IN (${ph(ids)}) ORDER BY id DESC`)
      .all(pid, ...ids) as Array<{ customer_id: number }>;
    for (const p of payRows) {
      const list = creditPaymentsByCustomer.get(Number(p.customer_id)) ?? [];
      list.push(p);
      creditPaymentsByCustomer.set(Number(p.customer_id), list);
    }
  }
  const creditLinesByOrder = new Map<number, unknown[]>();
  for (const ids of chunks(creditOrderIds)) {
    const rows = await db
      .prepare(
        `SELECT pol.pos_order_id, pol.menu_item_id, pol.quantity, pol.unit_price, pol.line_total,
                mi.name_ar, mi.name_en FROM pos_order_lines pol
         JOIN menu_items mi ON mi.id = pol.menu_item_id WHERE pol.pos_order_id IN (${ph(ids)})
         ORDER BY pol.id`
      )
      .all(...ids) as Array<{ pos_order_id: number }>;
    for (const l of rows) {
      const list = creditLinesByOrder.get(Number(l.pos_order_id)) ?? [];
      list.push(l);
      creditLinesByOrder.set(Number(l.pos_order_id), list);
    }
  }
  const creditCards = creditRows.map((cc) => {
    const total = roundMoney(creditTotals.get(cc.id) ?? 0);
    const paidAmt = roundMoney(creditPaid.get(cc.id) ?? 0);
    const withLines = (creditOrdersByCustomer.get(cc.id) ?? []).map((o) => ({
      ...o,
      order_type: 'WALK_IN',
      lines: creditLinesByOrder.get(Number(o.id)) ?? []
    }));
    return {
      id: cc.id,
      nameAr: cc.name_ar,
      phone: cc.phone,
      status: cc.status,
      openedAt: cc.opened_at,
      closedAt: cc.closed_at,
      notes: cc.notes,
      total,
      paid: paidAmt,
      remaining: roundMoney(total - paidAmt),
      orders: withLines,
      payments: creditPaymentsByCustomer.get(cc.id) ?? []
    };
  });

  // QA31 (perf): ?compact=1 drops the fields that merely repeat
  // `orders` — openOrders/archivedOrders are the same order objects
  // split by is_archived, buffetLines is their lines flattened, and
  // lastOrder is the final order reshaped. At 3,200 orders the card
  // list was 7.06MB, over half of it those repeats; the POS page
  // derives them client-side from `orders` exactly. The default
  // response is unchanged for every other caller.
  const archiveMeta = archiveLimit === null
    ? {}
    : { archiveLimit, archivedCardsTotal, closedCreditTotal };
  if (String(req.query.compact || '') === '1') {
    const compactCards = cards.map((c) => {
      const { openOrders, archivedOrders, buffetLines, lastOrder, ...rest } = c;
      void openOrders; void archivedOrders; void buffetLines; void lastOrder;
      return rest;
    });
    res.json({ cards: compactCards, walkInOrders: walkInWithLines, creditCards, ...archiveMeta });
    return;
  }
  res.json({ cards, walkInOrders: walkInWithLines, creditCards, ...archiveMeta });
});

// Close a room card: the cashier confirms the guest settled (folio payment
// in Reservations, or cash at the desk). NO money moves here — the folio
// charge + balanced journal were already posted when each order was
// created, and settlement itself is recorded through the booking payments
// flow, so posting anything again would double-count. Closing only moves
// the card to the archive; reopening restores it. Nothing is deleted.
opsRouter.post('/fb/cards/:bookingId/close', requireAuth, requirePermission('fb.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const bookingId = Number(req.params.bookingId);
  const booking = await db.prepare('SELECT id FROM bookings WHERE id = ? AND property_id = ?').get(bookingId, pid);
  if (!booking) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'الحجز غير موجود — حدّث الصفحة وحاول تاني.' });
    return;
  }
  const openCount = (
    await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM pos_orders WHERE booking_id = ? AND property_id = ? AND order_type = 'ROOM_CHARGE' AND is_archived = false AND payment_status != 'VOIDED'`
      )
      .get(bookingId, pid) as { cnt: number }
  ).cnt;
  if (openCount === 0) {
    res.status(400).json({ error: 'NO_OPEN_CARD', message: 'لا يوجد كارت بوفيه مفتوح لهذا الحجز لإغلاقه' });
    return;
  }
  const openRow = await db.prepare(
    `SELECT COALESCE(SUM(total_amount - COALESCE((SELECT SUM(CASE WHEN p.direction='REFUND' THEN -p.amount ELSE p.amount END) FROM payments p WHERE p.pos_order_id=po.id AND p.property_id=? AND p.status='APPROVED' AND p.direction IN ('INBOUND','REFUND') AND p.gateway_status!='PENDING_GATEWAY'),0)),0) AS remaining
     FROM pos_orders po WHERE booking_id=? AND property_id=? AND order_type='ROOM_CHARGE' AND is_archived=false AND payment_status!='VOIDED'`
  ).get(pid, bookingId, pid) as { remaining: number };
  const fin = await getBookingFinancialSummary(db, bookingId);
  const cardRemaining = roundMoney(Math.min(Math.max(0, Number(openRow.remaining||0)), Math.max(0, fin.guestDue)));
  if (cardRemaining > 0.01) {
    res.status(409).json({ error: 'CARD_HAS_REMAINING', message: `لا يمكن إغلاق كارت البوفيه — ما زال عليه متبقٍ ${cardRemaining} ${fin.currency} — حصّل المتبقي أولاً`, remaining: cardRemaining });
    return;
  }
  await withTransaction(async () => {
    await db.prepare(
      `UPDATE pos_orders SET is_archived = true, archived_at = ?
       WHERE booking_id = ? AND property_id = ? AND order_type = 'ROOM_CHARGE' AND is_archived = false AND payment_status != 'VOIDED'`
    ).run(new Date().toISOString(), bookingId, pid);
  });
  broadcastEvent(pid, 'FB_CARD_CLOSED', { bookingId, closedOrders: openCount });
  res.json({ ok: true, closedOrders: openCount });
});

opsRouter.post('/fb/cards/:bookingId/reopen', requireAuth, requirePermission('fb.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const bookingId = Number(req.params.bookingId);
  const booking = await db.prepare('SELECT id FROM bookings WHERE id = ? AND property_id = ?').get(bookingId, pid);
  if (!booking) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'الحجز غير موجود — حدّث الصفحة وحاول تاني.' });
    return;
  }
  const r = await withTransaction(async () => await db
    .prepare(
      `UPDATE pos_orders SET is_archived = false, archived_at = NULL
       WHERE booking_id = ? AND property_id = ? AND order_type = 'ROOM_CHARGE' AND is_archived = true AND payment_status != 'VOIDED'`
    )
    .run(bookingId, pid));
  broadcastEvent(pid, 'FB_CARD_REOPENED', { bookingId, reopenedOrders: r.changes });
  res.json({ ok: true, reopenedOrders: r.changes });
});

// ===== CREDIT-CUSTOMER CARDS (migration 013) =====
// A walk-in customer sitting in reception gets his OWN card: the
// employee records his orders on the card right away, he pays when he
// finishes and leaves. Partial payments are allowed; the card closes
// AUTOMATICALLY when a payment brings the remaining to 0 (the orders
// are archived and the card moves to the Archive) — closing with a
// remaining balance is impossible by construction. A manual close
// exists only for an empty card opened by mistake (total 0); the
// server refuses it with 409 while anything is still owed.

// Open a credit card for a walk-in customer (name, phone if given).
opsRouter.post('/fb/credit-customers', requireAuth, requirePermission('fb.operate'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db) => {
    const pid = req.user!.propertyId;
    const { name, phone, notes, creditLimit } = req.body || {};
    const nameAr = String(name || '').trim();
    if (!nameAr) throw new ReservationError('VALIDATION_ERROR', 'اسم العميل مطلوب لفتح الكارت', 400);
    const limit = creditLimit === undefined || creditLimit === null || creditLimit === '' ? 0 : strictMoneyOrThrow(creditLimit, 'حد الائتمان', true);
    const r = await db
      .prepare(
        `INSERT INTO fb_credit_customers (property_id, name_ar, phone, notes, opened_by, credit_limit)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(pid, nameAr, String(phone || '').trim(), String(notes || '').trim(), req.user!.id, limit);
    const id = Number(r.lastInsertRowid);
    await logFbOperation(db, {
      propertyId: pid,
      type: 'ORDER',
      reference: `CRD-${id}`,
      amount: 0,
      descriptionAr: `فتح كارت عميل آجل للعميل ${nameAr}${phone ? ` (${String(phone).trim()})` : ''} — يدفع عند المغادرة`,
      userId: req.user!.id
    });
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CREDIT_CARD_OPENED',
      entityType: 'CREDIT_CUSTOMER',
      entityId: id,
      entityLabel: nameAr,
      messageAr: `تم فتح كارت عميل آجل للعميل ${nameAr} — الطلبات تتسجل على الكارت ويدفع عند المغادرة`,
      after: { customerId: id, name: nameAr }
    });
    return { statusCode: 201, body: { id, nameAr, status: 'OPEN', creditLimit: limit } };
  });
  return;
});

// List all credit cards with live balances, orders and payments.
opsRouter.get('/fb/credit-customers', requireAuth, requirePermission('fb.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const rows = await db
    .prepare(`SELECT * FROM fb_credit_customers WHERE property_id = ? ORDER BY id DESC`)
    .all(pid) as Array<{ id: number; name_ar: string; phone: string; status: string; opened_at: string; closed_at: string | null; notes: string; credit_limit: number }>;
  const cards = await Promise.all(rows.map(async (cc) => {
    const bal = await creditBalance(db, pid, cc.id);
    const orders = await db
      .prepare(`SELECT * FROM pos_orders WHERE credit_customer_id = ? AND property_id = ? AND payment_status != 'VOIDED' ORDER BY id ASC`)
      .all(cc.id, pid) as Array<{ id: number }>;
    const withLines = await Promise.all(orders.map(async (o) => ({
      ...o,
      lines: await db
        .prepare(
          `SELECT pol.*, mi.name_ar, mi.name_en FROM pos_order_lines pol
           JOIN menu_items mi ON mi.id = pol.menu_item_id WHERE pol.pos_order_id = ?`
        )
        .all(o.id)
    })));
    const payments = await db
      .prepare(`SELECT * FROM fb_credit_payments WHERE property_id = ? AND customer_id = ? ORDER BY id DESC`)
      .all(pid, cc.id);
    return { id: cc.id, nameAr: cc.name_ar, phone: cc.phone, status: cc.status, openedAt: cc.opened_at, closedAt: cc.closed_at, notes: cc.notes, creditLimit: Number(cc.credit_limit || 0), ...bal, orders: withLines, payments };
  }));
  res.json({ creditCards: cards });
});

// Pay against a credit card (partial allowed). Balanced journal: debit
// the cash box / wallet, credit Credit AR (1204). A payment can never
// exceed the remaining balance. When the remaining hits 0 the card
// closes automatically and its orders are archived.
opsRouter.post('/fb/credit-customers/:id/pay', requireAuth, requirePermission('fb.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  if (await tryIdempotentReplay(req, res)) return;
  await runIdempotent(req, res, async (db: Db) => {
    const pid = req.user!.propertyId;
    const customerId = Number(req.params.id);
    const { amount, cashBoxId, containerId, notes, paymentMethod, orderId } = req.body || {};
    // Payment method as chosen in the Sof-style pay window (Kelany rule:
    // CASH = cash container, CARD = bank container, WALLET = wallet /
    // InstaPay container). Stored on the payment row; the journal posts
    // immediately, like every direct buffet collection.
    const method = ['CASH', 'CARD', 'WALLET'].includes(String(paymentMethod || '')) ? String(paymentMethod) : 'CASH';
    const cc = await db.prepare("SELECT * FROM fb_credit_customers WHERE id = ? AND property_id = ?").get(customerId, pid) as
      | { id: number; name_ar: string; status: string }
      | undefined;
    if (!cc) throw new ReservationError('VALIDATION_ERROR', 'كارت العميل غير موجود — حدّث الصفحة', 400);
    if (cc.status !== 'OPEN') {
      throw new ReservationError('CREDIT_CARD_CLOSED', 'هذا الكارت مغلق بالفعل — لا يمكن الدفع عليه', 409);
    }
    const bal = await (await creditBalance(db, pid, customerId));
    // Enabled-currency collection (migration 092): resolve/freeze
    // the rate against the card remaining; amt is the BASE amount.
    let fx = await resolvePosPaymentFx(db, pid, req.user!, req.body || {}, { dueBase: bal.remaining });
    let amt = fx.accountingAmount;
    if (amt > bal.remaining) {
      throw new ReservationError(
        'PAYMENT_EXCEEDS_REMAINING',
        `المبلغ ${amt} أكبر من المتبقي على الكارت ${bal.remaining} — لا يمكن تحصيل أكثر من المتبقي`,
        409
      );
    }
    // P1-3 (Track 2): pay ONE order on the card, not the whole card.
    // The payment is linked to that order (pos_order_id); it may not
    // exceed the order's own linked remaining, and settling the order
    // archives only that order — the card stays open for the rest.
    const payOrderId = orderId ? Number(orderId) : null;
    let payOrder: { id: number; order_number: string; total_amount: number; payment_status: string; is_archived: number } | undefined;
    if (payOrderId) {
      payOrder = await db.prepare(
        `SELECT id, order_number, total_amount, payment_status, is_archived FROM pos_orders
         WHERE id = ? AND property_id = ? AND credit_customer_id = ?`
      ).get(payOrderId, pid, customerId) as typeof payOrder;
      if (!payOrder) throw new ReservationError('VALIDATION_ERROR', 'الطلب غير موجود على هذا الكارت', 400);
      if (payOrder.payment_status === 'VOIDED') {
        throw new ReservationError('ORDER_VOIDED', 'هذا الطلب ملغى ولا يمكن الدفع عليه', 409);
      }
      if (payOrder.is_archived) {
        throw new ReservationError('ORDER_ARCHIVED', 'هذا الطلب مؤرشف (مُسدد) ولا يمكن الدفع عليه', 409);
      }
      const linkedPaid = await db.prepare(
        `SELECT COALESCE(SUM(amount), 0) AS t FROM fb_credit_payments WHERE pos_order_id = ? AND property_id = ?`
      ).get(payOrderId, pid) as { t: number };
      const orderRemaining = roundMoney(Number(payOrder.total_amount || 0) - Number(linkedPaid.t || 0));
      // Paying ONE order: the tender caps at THIS order's remaining
      // (the excess is change), not at the whole card's.
      fx = settlePosFx(fx, fx.baseCurrency, fx.tenderedAmount, orderRemaining);
      amt = fx.accountingAmount;
      if (amt > orderRemaining) {
        throw new ReservationError(
          'PAYMENT_EXCEEDS_REMAINING',
          `المبلغ ${amt} أكبر من المتبقي على الطلب ${payOrder.order_number} (${orderRemaining}) — لا يمكن تحصيل أكثر من المتبقي`,
          409
        );
      }
    }
    // Buffet flow: the money lands in the FB box's portion of the
    // picked container (migration 023) — the box is derived from the
    // source (buffet), never from the container's primary box.
    const fbBoxId = await getBoxIdByDepartment(db, pid, 'FB');
    const target = await resolveCashTarget(db, pid, { containerId, cashBoxId: fbBoxId ?? cashBoxId });
    if (!target) throw new ReservationError('VALIDATION_ERROR', 'اختر الحاوية أولاً — الدفع بيتم من حاوية.', 400);
    const cb = target.box;
    const container = target.container;
    const cashName = container ? container.name_ar : cb.name_ar;
    assertPosContainerCurrency(target, fx);

    const je = await postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'FB_CREDIT',
      referenceNumber: `CRDPAY-${customerId}-${Date.now()}`,
      description: fx.currency !== fx.baseCurrency ? `تحصيل بوفيه آجل من العميل ${cc.name_ar} — ${posFxLabelAr(fx)}` : `تحصيل بوفيه آجل من العميل ${cc.name_ar}`,
      createdBy: req.user!.id,
      lines: [
        { accountId: target.cashAccountId, debit: amt, credit: 0, description: `تحصيل آجل — ${cc.name_ar}`, partyType: 'CREDIT_CUSTOMER', partyId: customerId },
        { accountId: await getAccountIdByRole(db, pid, 'CREDIT_AR'), debit: 0, credit: amt, description: `تحصيل آجل — ${cc.name_ar}`, partyType: 'CREDIT_CUSTOMER', partyId: customerId }
      ]
    });
    let newBal: number;
    if (container) {
      newBal = await applyContainerDelta(db, pid, container, fx.originalAmount, {
        txType: 'DEPOSIT', boxTxType: 'RECEIPT',
        description: fx.currency !== fx.baseCurrency ? `تحصيل بوفيه آجل ${cc.name_ar} — ${posFxLabelAr(fx)}` : `تحصيل بوفيه آجل ${cc.name_ar}`,
        journalEntryId: je.id, boxId: cb.id, userId: req.user!.id,
        referenceType: 'CREDIT_BUFFET', referenceId: String(customerId),
        fxRate: fx.currency !== fx.baseCurrency ? fx.exchangeRate : null,
        fxSource: fx.exchangeRateSource, amountConverted: amt
      });
    } else {
      newBal = roundMoney(cb.current_balance + fx.originalAmount);
      await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, cb.id);
      await db.prepare(
        `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, reference_type, reference_id, description, journal_entry_id, created_by)
         VALUES (?, ?, 'RECEIPT', ?, ?, ?, 'CREDIT_BUFFET', ?, ?, ?, ?)`
      ).run(pid, cb.id, fx.originalAmount, fx.originalAmount, newBal, String(customerId), `تحصيل بوفيه آجل ${cc.name_ar}`, je.id, req.user!.id);
    }
    const fxCols = posFxColumns(fx);
    await db.prepare(
      `INSERT INTO fb_credit_payments (property_id, customer_id, amount, payment_method, cash_box_id, container_id, journal_entry_id, notes, created_by, pos_order_id,
        pay_currency, pay_original_amount, pay_exchange_rate, pay_exchange_rate_source, pay_exchange_rate_at, pay_exchange_rate_stale, pay_manual_rate_override)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(pid, customerId, amt, method, cb.id, container ? container.id : null, je.id, notes || '', req.user!.id, payOrderId,
      fxCols.pay_currency, fxCols.pay_original_amount, fxCols.pay_exchange_rate, fxCols.pay_exchange_rate_source,
      fxCols.pay_exchange_rate_at, fxCols.pay_exchange_rate_stale, fxCols.pay_manual_rate_override);

    const after = await (await creditBalance(db, pid, customerId));
    let closed = false;
    let orderSettled = false;
    if (payOrderId && payOrder) {
      const linkedPaidAfter = await db.prepare(
        `SELECT COALESCE(SUM(amount), 0) AS t FROM fb_credit_payments WHERE pos_order_id = ? AND property_id = ?`
      ).get(payOrderId, pid) as { t: number };
      if (roundMoney(Number(linkedPaidAfter.t || 0)) >= roundMoney(Number(payOrder.total_amount || 0))) {
        await db.prepare(
          `UPDATE pos_orders SET credit_pay_status = 'SETTLED', is_archived = true, archived_at = ? WHERE id = ?`
        ).run(new Date().toISOString(), payOrderId);
        orderSettled = true;
      }
    } else if (after.remaining <= 0) {
      await db.prepare(
        `UPDATE fb_credit_customers SET status = 'CLOSED', closed_at = ?, closed_by = ? WHERE id = ?`
      ).run(new Date().toISOString(), req.user!.id, customerId);
      await db.prepare(
        `UPDATE pos_orders SET credit_pay_status = 'SETTLED', is_archived = true, archived_at = ?
         WHERE property_id = ? AND credit_customer_id = ? AND payment_status != 'VOIDED'`
      ).run(new Date().toISOString(), pid, customerId);
      closed = true;
    }
    await logFbOperation(db, {
      propertyId: pid,
      type: 'CREDIT_PAYMENT',
      reference: `CRD-${customerId}`,
      amount: amt,
      descriptionAr: closed
        ? `تحصيل بوفيه آجل ${amt} من العميل ${cc.name_ar} إلى ${cashName} — تم سداد الكارت بالكامل وإغلاقه`
        : `تحصيل بوفيه آجل ${amt} من العميل ${cc.name_ar} إلى ${cashName} — المتبقي عليه ${after.remaining}`,
      userId: req.user!.id
    });
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CREDIT_BUFFET_PAYMENT',
      entityType: 'CREDIT_CUSTOMER',
      entityId: customerId,
      entityLabel: cc.name_ar,
      messageAr: closed
        ? `تم تحصيل ${amt} من العميل الآجل ${cc.name_ar} — تم سداد الكارت بالكامل وإغلاقه`
        : `تم تحصيل ${amt} من العميل الآجل ${cc.name_ar} — المتبقي ${after.remaining}`,
      after: { amount: amt, remaining: after.remaining, closed }
    });
    broadcastEvent(pid, 'FB_CREDIT_PAID', { customerId, amount: amt, remaining: after.remaining, closed });
    return { body: { ok: true, remaining: after.remaining, closed, orderSettled, journalEntryId: je.id, payment: payFxResponse(fx) } };
  });
  return;
});

// Manual close: only for a card with NOTHING owed (an empty card opened
// by mistake, or one already at 0). While any balance remains the
// server refuses with 409 — a card can never be closed with a debt.
opsRouter.post('/fb/credit-customers/:id/close', requireAuth, requirePermission('fb.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db) => {
    const pid = req.user!.propertyId;
    const customerId = Number(req.params.id);
    const cc = await db.prepare("SELECT * FROM fb_credit_customers WHERE id = ? AND property_id = ?").get(customerId, pid) as
      | { id: number; name_ar: string; status: string }
      | undefined;
    if (!cc) throw new ReservationError('VALIDATION_ERROR', 'كارت العميل غير موجود — حدّث الصفحة', 400);
    if (cc.status !== 'OPEN') {
      throw new ReservationError('CREDIT_CARD_CLOSED', 'هذا الكارت مغلق بالفعل', 409);
    }
    const bal = await (await creditBalance(db, pid, customerId));
    if (bal.remaining > 0) {
      throw new ReservationError(
        'CARD_HAS_BALANCE',
        `لا يمكن إغلاق الكارت — ما زال عليه متبقي ${bal.remaining}. حصّل المتبقي أولاً، وسيُغلق الكارت تلقائياً عند اكتمال السداد`,
        409
      );
    }
    await db.prepare(
      `UPDATE fb_credit_customers SET status = 'CLOSED', closed_at = ?, closed_by = ? WHERE id = ?`
    ).run(new Date().toISOString(), req.user!.id, customerId);
    await db.prepare(
      `UPDATE pos_orders SET credit_pay_status = 'SETTLED', is_archived = true, archived_at = ?
       WHERE property_id = ? AND credit_customer_id = ? AND payment_status != 'VOIDED'`
    ).run(new Date().toISOString(), pid, customerId);
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CREDIT_CARD_CLOSED',
      entityType: 'CREDIT_CUSTOMER',
      entityId: customerId,
      entityLabel: cc.name_ar,
      messageAr: `تم إغلاق كارت العميل الآجل ${cc.name_ar} (بدون متبقي)`,
      after: { customerId, total: bal.total }
    });
    return { body: { ok: true, closed: true } };
  });
  return;
});

opsRouter.post('/fb/orders', requireAuth, requirePermission('fb.operate'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db): Promise<{ statusCode: number; body: Record<string, unknown> }> => {
    const pid = req.user!.propertyId;
    const body = (req.body || {}) as Record<string, unknown>;
    // P2-2 — discount >10% approval draft: a bare 403 stranded the
    // cashier mid-rush (the manager had to log in and re-enter the
    // whole order). Instead the order is submitted as a draft pending
    // manager approval (Approvals Center, FB_ORDER_DISCOUNT): nothing
    // is deducted, posted or charged until the manager approves, and
    // the executor then creates the order with the same createFbOrder
    // (same pricing, stock, journal, folio, cash move). The subtotal
    // is priced here from the menu so the 10% test is exact.
    const disc = body.discountAmount === undefined || body.discountAmount === null || body.discountAmount === '' ? 0 : strictMoneyOrThrow(body.discountAmount, 'الخصم', true);
    if (disc > 0 && !req.user!.permissions.includes('fb.manage')) {
      const items = body.items as Array<{ menuItemId: number; quantity: number }> | undefined;
      if (Array.isArray(items) && items.length > 0) {
        let subtotal = 0;
        for (const line of items) {
          const mi = await db.prepare('SELECT sale_price FROM menu_items WHERE id = ? AND property_id = ?').get(Number(line.menuItemId), pid) as
            | { sale_price: number }
            | undefined;
          if (!mi) throw new ReservationError('VALIDATION_ERROR', 'صنف القائمة غير موجود — حدّث القائمة واختر صنفًا تاني.', 400);
          subtotal = roundMoney(subtotal + Number(mi.sale_price || 0) * strictQtyOrThrow(line.quantity ?? 1));
        }
        if (disc > roundMoney(subtotal * 0.1)) {
          const reason = String(body.discountReason || '').trim();
          if (!reason) {
            throw new ReservationError('DISCOUNT_REASON_REQUIRED', 'الخصم يحتاج سبباً — اكتب سبب الخصم قبل الحفظ', 400);
          }
          const approval = await createApprovalRequest(db, {
            propertyId: pid,
            operationType: 'FB_ORDER_DISCOUNT',
            entityType: 'FB_ORDER',
            entityId: 'DRAFT',
            bookingId: body.bookingId ? Number(body.bookingId) : null,
            amount: disc,
            currency: await getBaseCurrency(db, pid),
            reason,
            payload: { draft: body, requestedBy: req.user!.id, requestedByUsername: req.user!.username },
            requestedBy: req.user!.id
          });
          return { statusCode: 202, body: { pendingApproval: true, requestNumber: approval.requestNumber, approvalId: approval.id, discountAmount: disc, subtotal } };
        }
      }
    }
    const out = await createFbOrder(db, pid, req.user!, body);
    return { statusCode: out.statusCode, body: canSeeCosts(req, 'fb.manage') ? out.body : stripCosts(out.body as unknown as Record<string, unknown>) };
  });
});

// ===== REPEAT LAST ORDER (program item 7, GAP §7) =====
// One tap re-orders the guest's last confirmed order (same items +
// quantities) as a brand-new order through createFbOrder — same
// in-house check, same current-menu pricing, same recipe deduction,
// same journal + folio. No discount is copied (each order's discount
// needs its own reason / manager approval). No previous order → 404
// (the UI disables the button in that case); a checked-out guest →
// the same GUEST_NOT_CHECKED_IN 409 as a fresh order.
opsRouter.post('/fb/orders/repeat', requireAuth, requirePermission('fb.operate'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db): Promise<{ statusCode: number; body: Record<string, unknown> }> => {
    const pid = req.user!.propertyId;
    const bookingId = Number((req.body as Record<string, unknown> | undefined)?.bookingId);
    if (!bookingId) throw new ReservationError('VALIDATION_ERROR', 'اختر الحجز أولاً', 400);
    const out = await repeatLastFbOrder(db, pid, req.user!, bookingId);
    return { statusCode: out.statusCode, body: canSeeCosts(req, 'fb.manage') ? out.body : stripCosts(out.body as unknown as Record<string, unknown>) };
  });
});

// ===== EDIT A POSTED BUFFET ORDER (P1-2, Track 2) =====
// A wrong line no longer means manager-only whole-order void +
// recreate. PATCH replaces the order's lines (add / remove / change
// quantity) BEFORE any payment exists on it:
// - Guards: VOIDED or archived orders cannot be edited; any linked
//   payment (approved/pending per-order payment, staff or credit
//   per-order collection) blocks the edit — refund/settle first.
// - Money going UP (new total > old total) needs a manager
//   (fb.manage), like a big discount does; fixing a mistake down
//   (remove a line, lower a quantity) is a cashier action.
// - Stock: the old deductions are restored to their exact warehouses
//   first, then the new lines are deducted with the same
//   deductFbStock guard (negative stock still blocked 409).
// - Money: the old journal is reversed, a new one posted for the new
//   totals (same COGS rules as creation — NON_STOCK never double
//   counts), the folio charge is replaced (converted to booking
//   currency, never 1:1), and a direct-pay order's cash moves by the
//   DELTA only (more collected / change returned), refusing when the
//   drawer no longer holds a negative delta.
opsRouter.patch('/fb/orders/:id', requireAuth, requirePermission('fb.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const orderId = Number(req.params.id);
  const order = await db.prepare('SELECT * FROM pos_orders WHERE id = ? AND property_id = ?').get(orderId, pid) as
    | {
        id: number; order_number: string; order_type: string; booking_id: number | null; stay_id: number | null; guest_id: number | null;
        customer_name: string; subtotal: number; discount_amount: number; discount_reason: string; tax_amount: number;
        total_amount: number; total_cost: number; payment_status: string; cash_box_id: number | null;
        journal_entry_id: number | null; buyer_type: string; staff_employee_id: number | null; staff_pay_status: string;
        credit_customer_id: number | null; credit_pay_status: string; is_archived: number; kot_status: string;
      }
    | undefined;
  if (!order) {
    res.status(404).json({ error: 'ORDER_NOT_FOUND', message: 'الطلب غير موجود' });
    return;
  }
  if (order.payment_status === 'VOIDED') {
    throw new ReservationError('ORDER_VOIDED', 'هذا الطلب ملغى ولا يمكن تعديله', 409);
  }
  if (order.is_archived) {
    throw new ReservationError('ORDER_ARCHIVED', 'هذا الطلب مؤرشف (الكارت مغلق) ولا يمكن تعديله', 409);
  }
  const { items, discountAmount, discountReason, applyTax } = (req.body || {}) as {
    items?: Array<{ menuItemId: number; quantity: number }>;
    discountAmount?: number; discountReason?: string; applyTax?: boolean;
  };
  if (!Array.isArray(items) || items.length === 0) throw new ReservationError('VALIDATION_ERROR', 'أضف صنفًا واحدًا على الأقل للطلب.', 400);
  const isManager = req.user!.permissions.includes('fb.manage') || ['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(req.user!.roleCode);
  // Linked payments block the edit (same rule as the void guard).
  const linkedPay = await db.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS t FROM payments WHERE pos_order_id = ? AND property_id = ? AND direction = 'INBOUND' AND status IN ('APPROVED', 'PENDING_APPROVAL')`
  ).get(orderId, pid) as { t: number };
  const linkedStaff = await db.prepare(`SELECT COALESCE(SUM(amount), 0) AS t FROM staff_buffet_payments WHERE pos_order_id = ? AND property_id = ?`).get(orderId, pid) as { t: number };
  const linkedCredit = await db.prepare(`SELECT COALESCE(SUM(amount), 0) AS t FROM fb_credit_payments WHERE pos_order_id = ? AND property_id = ?`).get(orderId, pid) as { t: number };
  if (roundMoney(Number(linkedPay.t || 0) + Number(linkedStaff.t || 0) + Number(linkedCredit.t || 0)) > 0) {
    throw new ReservationError(
      'ORDER_HAS_PAYMENTS',
      `لا يمكن تعديل الطلب ${order.order_number} — عليه دفعات مسجلة — ردّ المبلغ أو ألغِ الطلب وأنشئ طلباً جديداً`,
      409
    );
  }
  // Price the new lines (no stock touched yet) for the manager check.
  let previewSubtotal = 0;
  for (const line of items) {
    const mi = await db.prepare('SELECT sale_price FROM menu_items WHERE id = ? AND property_id = ?').get(Number(line.menuItemId), pid) as
      | { sale_price: number }
      | undefined;
    if (!mi) throw new ReservationError('VALIDATION_ERROR', 'صنف القائمة غير موجود — حدّث القائمة واختر صنفًا تاني.', 400);
    previewSubtotal = roundMoney(previewSubtotal + mi.sale_price * strictQtyOrThrow(line.quantity ?? 1));
  }
  const previewDisc = discountAmount !== undefined ? strictMoneyOrThrow(discountAmount, 'الخصم', true) : Math.min(Number(order.discount_amount || 0), previewSubtotal);
  const prop0 = await db.prepare('SELECT tax_rate, pos_tax_enabled FROM properties WHERE id = ?').get(pid) as { tax_rate: number; pos_tax_enabled: number };
  const previewTaxWanted = applyTax !== undefined ? Boolean(applyTax) : Number(order.tax_amount || 0) > 0;
  const previewNet = Math.max(0, roundMoney(previewSubtotal - previewDisc));
  const previewTax = prop0.pos_tax_enabled && previewTaxWanted ? roundMoney((previewNet * prop0.tax_rate) / 100) : 0;
  const previewTotal = roundMoney(previewNet + previewTax);
  if (previewTotal > roundMoney(Number(order.total_amount || 0)) + 0.005 && !isManager) {
    throw new ReservationError(
      'ORDER_EDIT_NEEDS_MANAGER',
      `تعديل الطلب يرفع الإجمالي من ${order.total_amount} إلى ${previewTotal} — زيادة المبلغ تحتاج مديراً`,
      403
    );
  }

  await runIdempotent(req, res, async (txDb: Db) => {
    const ord = await txDb.prepare('SELECT * FROM pos_orders WHERE id = ? AND property_id = ?').get(orderId, pid) as typeof order;
    if (!ord || ord.payment_status === 'VOIDED') throw new ReservationError('VALIDATION_ERROR', 'الطلب غير موجود أو ملغى', 400);
    const defaultWh = await txDb.prepare("SELECT id FROM warehouses WHERE property_id = ? AND department = 'FB' LIMIT 1").get(pid) as { id: number } | undefined;
    // 1. Restore the old deductions to their exact warehouses.
    const traced = await txDb
      .prepare(
        `SELECT warehouse_id, item_id, COALESCE(SUM(quantity), 0) AS qty FROM stock_movements
         WHERE property_id = ? AND source_module = 'FB_POS' AND source_id = ? AND movement_type = 'POS_DEDUCTION'
         GROUP BY warehouse_id, item_id`
      )
      .all(pid, ord.order_number) as Array<{ warehouse_id: number; item_id: number; qty: number }>;
    for (const t of traced) {
      await recordStockMovement(txDb, {
        propertyId: pid, warehouseId: t.warehouse_id, itemId: t.item_id, movementType: 'RECEIPT',
        quantity: roundMoney(Math.abs(Number(t.qty || 0))), sourceModule: 'FB_EDIT', sourceId: ord.order_number,
        notes: `تعديل طلب ${ord.order_number}: إرجاع مخزون قبل إعادة الخصم`, user: req.user!, postAccounting: false
      });
    }
    // 2. Reverse the old journal entry (balanced reversal).
    if (ord.journal_entry_id) {
      await reverseJournalEntry(txDb, pid, ord.journal_entry_id, req.user!.id, req.user!.username, `تعديل طلب بوفيه ${ord.order_number}`);
    }
    // 3. Remove the old folio charge (re-inserted below for ROOM_CHARGE).
    if (ord.order_type === 'ROOM_CHARGE' && ord.booking_id) {
      await txDb.prepare(`DELETE FROM folio_charges WHERE property_id = ? AND source_module = 'FB_POS' AND source_id = ?`).run(pid, String(orderId));
    }
    // 4. Re-price + re-deduct the new lines (same rules as creation).
    let subtotal = 0;
    let totalCost = 0;
    let stockedCost = 0;
    let lossWarning = false;
    const resolvedLines: Array<{ menuItemId: number; nameAr: string; qty: number; unitPrice: number; unitCost: number; lineTotal: number; whId: number }> = [];
    for (const line of items) {
      const mi = await txDb.prepare('SELECT * FROM menu_items WHERE id = ? AND property_id = ?').get(Number(line.menuItemId), pid) as
        | { id: number; name_ar: string; sale_price: number; cost_price: number; warehouse_id: number | null; item_type: string; inventory_item_id: number | null; stock_qty_per_sale: number }
        | undefined;
      if (!mi) throw new ReservationError('VALIDATION_ERROR', 'صنف القائمة غير موجود — حدّث القائمة واختر صنفًا تاني.', 400);
      const qty = strictQtyOrThrow(line.quantity ?? 1);
      if (qty <= 0) throw new ReservationError('VALIDATION_ERROR', 'الكمية يجب أن تكون أكبر من صفر.', 400);
      const lineTotal = roundMoney(mi.sale_price * qty);
      subtotal = roundMoney(subtotal + lineTotal);
      // Same recipe-link guard as creation: a recipe/stock item with
      // no link must never sell silently with no deduction.
      await assertMenuItemStockLinked(txDb, mi);
      const ingredients = await txDb.prepare('SELECT * FROM recipe_ingredients WHERE menu_item_id = ?').all(mi.id) as Array<{ inventory_item_id: number; quantity: number }>;
      const whId = mi.warehouse_id || defaultWh?.id || 1;
      let lineRecipeCost = 0;
      if (mi.item_type === 'STOCK' && mi.inventory_item_id) {
        lineRecipeCost = await (await deductFbStock(txDb, {
          propertyId: pid, itemId: mi.inventory_item_id,
          quantity: roundMoney(Number(mi.stock_qty_per_sale || 1) * qty),
          menuItemName: `${mi.name_ar} x${qty}`, preferredWarehouseId: mi.warehouse_id, sourceId: ord.order_number, user: req.user!
        }));
      } else if (mi.item_type !== 'NON_STOCK') {
        for (const ing of ingredients) {
          lineRecipeCost = roundMoney(lineRecipeCost + await (await deductFbStock(txDb, {
            propertyId: pid, itemId: ing.inventory_item_id, quantity: roundMoney(ing.quantity * qty),
            menuItemName: `${mi.name_ar} x${qty}`, preferredWarehouseId: mi.warehouse_id, sourceId: ord.order_number, user: req.user!
          })));
        }
      }
      const computedCost = lineRecipeCost > 0 ? lineRecipeCost : roundMoney(mi.cost_price * qty);
      totalCost = roundMoney(totalCost + computedCost);
      if (mi.item_type !== 'NON_STOCK') stockedCost = roundMoney(stockedCost + computedCost);
      if (mi.sale_price < roundMoney(computedCost / qty)) lossWarning = true;
      resolvedLines.push({ menuItemId: mi.id, nameAr: mi.name_ar, qty, unitPrice: mi.sale_price, unitCost: roundMoney(computedCost / qty), lineTotal, whId });
    }
    const disc = discountAmount !== undefined ? strictMoneyOrThrow(discountAmount, 'الخصم', true) : roundMoney(Number(ord.discount_amount || 0));
    if (disc < 0) throw new ReservationError('VALIDATION_ERROR', 'الخصم لا يمكن أن يكون سالبًا.', 400);
    if (disc > subtotal) throw new ReservationError('VALIDATION_ERROR', 'الخصم أكبر من إجمالي الطلب — قلّل الخصم.', 400);
    const discReason = String(discountReason !== undefined ? discountReason : ord.discount_reason || '').trim();
    if (disc > 0 && !discReason) {
      throw new ReservationError('DISCOUNT_REASON_REQUIRED', 'الخصم يحتاج سبباً — اكتب سبب الخصم قبل الحفظ', 400);
    }
    if (disc > roundMoney(subtotal * 0.1) && !req.user!.permissions.includes('fb.manage')) {
      throw new ReservationError('DISCOUNT_NEEDS_MANAGER', 'خصم أكبر من 10% يحتاج مديراً — اطلب من مدير المطعم أو مدير الفندق اعتماده', 403);
    }
    const netSub = Math.max(0, roundMoney(subtotal - disc));
    const prop = await txDb.prepare('SELECT tax_rate, pos_tax_enabled FROM properties WHERE id = ?').get(pid) as { tax_rate: number; pos_tax_enabled: number };
    const taxWanted = applyTax !== undefined ? Boolean(applyTax) : Number(ord.tax_amount || 0) > 0;
    const taxAmount = prop.pos_tax_enabled && taxWanted ? roundMoney((netSub * prop.tax_rate) / 100) : 0;
    const totalAmount = roundMoney(netSub + taxAmount);
    const oldTotal = roundMoney(Number(ord.total_amount || 0));
    // 5. New journal (same debit/credit pattern as creation).
    const isCredit = !!ord.credit_customer_id;
    const isStaff = ord.buyer_type === 'STAFF';
    const staffOnAccount = isStaff && ord.payment_status === 'CHARGED_TO_ROOM';
    let debitAccountId: number;
    let editContainer: ContainerRow | null = null;
    let editBoxId: number | null = ord.cash_box_id;
    if (isCredit) debitAccountId = await getAccountIdByRole(txDb, pid, 'CREDIT_AR');
    else if (staffOnAccount) debitAccountId = await getAccountIdByRole(txDb, pid, 'STAFF_AR');
    else if (ord.order_type === 'ROOM_CHARGE') debitAccountId = await getAccountIdByRole(txDb, pid, 'GUEST_AR');
    else {
      // PAID_DIRECT: the cash account of the container the sale landed in.
      const cTx = ord.journal_entry_id
        ? (await txDb.prepare(
            `SELECT container_id, cash_box_id FROM cash_container_transactions WHERE property_id = ? AND journal_entry_id = ? AND tx_type = 'DEPOSIT' ORDER BY id DESC LIMIT 1`
          ).get(pid, ord.journal_entry_id) as { container_id: number; cash_box_id: number } | undefined)
        : undefined;
      if (cTx) {
        editContainer = await txDb.prepare('SELECT * FROM cash_containers WHERE id = ? AND property_id = ?').get(cTx.container_id, pid) as ContainerRow | undefined ?? null;
        editBoxId = cTx.cash_box_id;
        debitAccountId = editContainer ? editContainer.account_id : await getAccountIdByRole(txDb, pid, 'CASH_FRONT_DESK');
      } else {
        const cb = ord.cash_box_id
          ? (await txDb.prepare('SELECT account_id FROM cash_boxes WHERE id = ?').get(ord.cash_box_id) as { account_id: number } | undefined)
          : undefined;
        debitAccountId = cb ? cb.account_id : await getAccountIdByRole(txDb, pid, 'CASH_FRONT_DESK');
      }
    }
    const jeLines: JournalLineInput[] = [];
    if (totalAmount > 0) {
      jeLines.push({
        accountId: debitAccountId, debit: totalAmount, credit: 0, description: ord.order_number,
        partyType: isCredit ? 'CREDIT_CUSTOMER' : isStaff ? 'EMPLOYEE' : ord.guest_id ? 'GUEST' : '',
        partyId: isCredit ? ord.credit_customer_id : isStaff ? ord.staff_employee_id : ord.guest_id
      });
    }
    if (netSub > 0) jeLines.push({ accountId: await getAccountIdByRole(txDb, pid, 'REV_FB'), debit: 0, credit: netSub, description: `مبيعات بوفيه/مطعم ${ord.order_number}`, costCenterId: await getCostCenterIdByCode(txDb, pid, 'CC-FB') });
    if (taxAmount > 0) jeLines.push({ accountId: await getAccountIdByRole(txDb, pid, 'VAT_PAYABLE'), debit: 0, credit: taxAmount, description: 'ضريبة مبيعات مطعم', partyType: '', partyId: null });
    if (stockedCost > 0) {
      jeLines.push({ accountId: await getAccountIdByRole(txDb, pid, 'COGS_FB'), debit: stockedCost, credit: 0, description: `تكلفة خامات ${ord.order_number}`, partyType: '', partyId: null, costCenterId: await getCostCenterIdByCode(txDb, pid, 'CC-FB') });
      jeLines.push({ accountId: await getAccountIdByRole(txDb, pid, 'INVENTORY'), debit: 0, credit: stockedCost, description: `خصم مخزون مطعم ${ord.order_number}`, partyType: '', partyId: null });
    }
    const je = jeLines.length > 0
      ? await postJournalEntry(txDb, {
          propertyId: pid, entryDate: formatDateISO(), sourceModule: 'FB_POS', referenceNumber: ord.order_number,
          description: `تعديل طلب مطعم/بوفيه ${ord.order_number}`, createdBy: req.user!.id, lines: jeLines
        })
      : null;
    // 6. Direct-pay cash moves by the DELTA only (never re-collects
    // the whole order). A negative delta returns cash to the drawer
    // only if the drawer holds it — applyContainerDelta refuses 409.
    if (ord.payment_status === 'PAID_DIRECT' && totalAmount !== oldTotal) {
      const delta = roundMoney(totalAmount - oldTotal);
      // Migration 092: a foreign-paid order's container holds the
      // foreign amount — the edit delta moves in THAT currency at
      // the frozen pay rate, never the base delta 1:1.
      const payRate = Number((ord as any).pay_exchange_rate || 0);
      const payCurrency = String((ord as any).pay_currency || '');
      const baseCur = await getBaseCurrency(txDb, pid);
      const foreignPaid = payCurrency && payCurrency !== baseCur && payRate > 0;
      const deltaOriginal = foreignPaid ? Math.round((delta / payRate) * 100) / 100 : delta;
      if (editContainer) {
        await applyContainerDelta(txDb, pid, editContainer, deltaOriginal, {
          txType: delta > 0 ? 'DEPOSIT' : 'WITHDRAWAL', boxTxType: delta > 0 ? 'RECEIPT' : 'PAYMENT',
          description: foreignPaid ? `تعديل طلب ${ord.order_number}: فرق ${deltaOriginal} ${payCurrency} بسعر ${payRate} = ${delta} ${baseCur}` : `تعديل طلب ${ord.order_number}: فرق ${delta}`,
          journalEntryId: je ? je.id : null, boxId: editBoxId ?? ord.cash_box_id ?? 1, userId: req.user!.id,
          referenceType: 'POS_ORDER_EDIT', referenceId: String(orderId),
          fxRate: foreignPaid ? payRate : null,
          fxSource: foreignPaid ? String((ord as any).pay_exchange_rate_source || '') : '',
          amountConverted: delta
        });
      } else if (ord.cash_box_id) {
        const cb = await txDb.prepare('SELECT current_balance, name_ar FROM cash_boxes WHERE id = ?').get(ord.cash_box_id) as { current_balance: number; name_ar: string };
        const newBal = roundMoney(cb.current_balance + deltaOriginal);
        if (newBal < 0) {
          throw new ReservationError('INSUFFICIENT_CASH', `لا يمكن تعديل الطلب — الرصيد في ${cb.name_ar} (${cb.current_balance}) أقل من فرق التعديل ${-deltaOriginal}`, 409);
        }
        await txDb.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, ord.cash_box_id);
        await txDb.prepare(
          `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, reference_type, reference_id, description, journal_entry_id, created_by)
           VALUES (?, ?, ?, ?, ?, ?, 'POS_ORDER_EDIT', ?, ?, ?, ?)`
        ).run(pid, ord.cash_box_id, delta > 0 ? 'RECEIPT' : 'PAYMENT', Math.abs(deltaOriginal), deltaOriginal, newBal, String(orderId), `تعديل طلب ${ord.order_number}: فرق ${deltaOriginal}`, je ? je.id : null, req.user!.id);
      }
      if (foreignPaid) {
        await txDb.prepare('UPDATE pos_orders SET pay_original_amount = ? WHERE id = ?')
          .run(Math.round((totalAmount / payRate) * 100) / 100, orderId);
      }
    }
    // 7. Replace lines + totals; kitchen ticket goes back to NEW.
    await txDb.prepare('DELETE FROM pos_order_lines WHERE pos_order_id = ?').run(orderId);
    for (const rl of resolvedLines) {
      await txDb.prepare('INSERT INTO pos_order_lines (pos_order_id, menu_item_id, quantity, unit_price, unit_cost, line_total) VALUES (?, ?, ?, ?, ?, ?)').run(
        orderId, rl.menuItemId, rl.qty, rl.unitPrice, rl.unitCost, rl.lineTotal
      );
    }
    await txDb.prepare(
      `UPDATE pos_orders SET subtotal = ?, discount_amount = ?, discount_reason = ?, tax_amount = ?, total_amount = ?, total_cost = ?, journal_entry_id = ?, kot_status = 'NEW' WHERE id = ?`
    ).run(subtotal, disc, discReason, taxAmount, totalAmount, totalCost, je ? je.id : null, orderId);
    // 8. Folio charge replaced (booking currency, converted — never 1:1).
    if (ord.order_type === 'ROOM_CHARGE' && ord.booking_id) {
      const bk = await txDb.prepare('SELECT currency FROM bookings WHERE id = ? AND property_id = ?').get(ord.booking_id, pid) as { currency: string } | undefined;
      const folioUnit = await (await folioAmountInBookingCurrency(txDb, pid, bk?.currency || await getBaseCurrency(txDb, pid), netSub));
      const folioTax = await (await folioAmountInBookingCurrency(txDb, pid, bk?.currency || await getBaseCurrency(txDb, pid), taxAmount));
      const folioTotal = await (await folioAmountInBookingCurrency(txDb, pid, bk?.currency || await getBaseCurrency(txDb, pid), totalAmount));
      await txDb.prepare(
        `INSERT INTO folio_charges (
          property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
          description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
        ) VALUES (?, ?, ?, ?, 'BUFFET', 'FB_POS', ?, ?, 1, ?, ?, ?, ?, ?, ?)`
      ).run(
        pid, ord.booking_id, ord.stay_id, ord.guest_id, String(orderId),
        `مطعم وبوفيه (${ord.order_number})`, folioUnit, folioTax, folioTotal, formatDateISO(), je ? je.id : null, req.user!.id
      );
    }
    await logFbOperation(txDb, {
      propertyId: pid, type: 'ORDER', reference: ord.order_number, amount: totalAmount,
      descriptionAr: `تعديل طلب بوفيه ${ord.order_number}: الإجمالي من ${oldTotal} إلى ${totalAmount} — ${resolvedLines.map((l) => `${l.nameAr} × ${l.qty}`).join('، ')} — بواسطة ${req.user!.fullName}`,
      userId: req.user!.id
    });
    await writeArabicAuditLog(txDb, {
      propertyId: pid, userId: req.user!.id, username: req.user!.username, action: 'FB_ORDER_EDITED',
      entityType: 'BOOKING', entityId: ord.booking_id ?? orderId, entityLabel: ord.order_number,
      messageAr: `تم تعديل طلب البوفيه ${ord.order_number}: الإجمالي من ${oldTotal} إلى ${totalAmount}`,
      after: { orderId, orderNumber: ord.order_number, oldTotal, newTotal: totalAmount }
    });
    broadcastEvent(pid, 'FB_ORDER_EDITED', { orderId, orderNumber: ord.order_number, totalAmount });
    return { body: canSeeCosts(req, 'fb.manage') ? { ok: true, orderId, orderNumber: ord.order_number, oldTotal, totalAmount, subtotal, discountAmount: disc, taxAmount, totalCost, lossWarning } : { ok: true, orderId, orderNumber: ord.order_number, oldTotal, totalAmount, subtotal, discountAmount: disc, taxAmount, lossWarning } };
  });
  return;
});

// ===== KITCHEN ORDER TICKET (KOT) STATUS (P1-2, Track 2) =====
// The kitchen works the ticket: NEW → PREPARING → READY → SERVED.
// The ticket itself is printed from the cashier (PrintModal) with
// items + room/guest + time + order number; this endpoint only moves
// its state so the cashier sees what the kitchen already served.
opsRouter.patch('/fb/orders/:id/kot', requireAuth, requirePermission('fb.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const orderId = Number(req.params.id);
  const { status } = req.body || {};
  if (!['NEW', 'PREPARING', 'READY', 'SERVED'].includes(String(status))) {
    res.status(400).json({ error: 'INVALID_KOT_STATUS', message: 'حالة تذكرة المطبخ غير صحيحة' });
    return;
  }
  const order = await db.prepare('SELECT * FROM pos_orders WHERE id = ? AND property_id = ?').get(orderId, pid) as
    | { id: number; order_number: string; payment_status: string }
    | undefined;
  if (!order) {
    res.status(404).json({ error: 'ORDER_NOT_FOUND', message: 'الطلب غير موجود' });
    return;
  }
  if (order.payment_status === 'VOIDED') {
    res.status(409).json({ error: 'ORDER_VOIDED', message: 'هذا الطلب ملغى' });
    return;
  }
  await db.prepare(`UPDATE pos_orders SET kot_status = ? WHERE id = ?`).run(String(status), orderId);
  await logFbOperation(db, {
    propertyId: pid, type: 'ORDER', reference: order.order_number, amount: 0,
    descriptionAr: `تذكرة مطبخ ${order.order_number}: الحالة ${status} — بواسطة ${req.user!.fullName}`,
    userId: req.user!.id
  });
  broadcastEvent(pid, 'FB_KOT_UPDATED', { orderId, kotStatus: String(status) });
  res.json({ ok: true, orderId, kotStatus: String(status) });
});

// ===== ONE ORDER WITH LINES + PAYMENTS (reprint / edit prefill) =====
opsRouter.get('/fb/orders/:id', requireAuth, requirePermission('fb.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const orderId = Number(req.params.id);
  const order = await db.prepare(
    `SELECT po.*, bk.booking_number, g.full_name_ar AS guest_name_ar, e.full_name AS staff_name, cc.name_ar AS credit_name
     FROM pos_orders po
     LEFT JOIN bookings bk ON bk.id = po.booking_id
     LEFT JOIN guests g ON g.id = po.guest_id
     LEFT JOIN employees e ON e.id = po.staff_employee_id
     LEFT JOIN fb_credit_customers cc ON cc.id = po.credit_customer_id
     WHERE po.id = ? AND po.property_id = ?`
  ).get(orderId, pid) as Record<string, unknown> | undefined;
  if (!order) {
    res.status(404).json({ error: 'ORDER_NOT_FOUND', message: 'الطلب غير موجود' });
    return;
  }
  const lines = await db.prepare(
    `SELECT pol.*, mi.name_ar, mi.name_en FROM pos_order_lines pol
     JOIN menu_items mi ON mi.id = pol.menu_item_id WHERE pol.pos_order_id = ?`
  ).all(orderId);
  const folioPayments = await db.prepare(
    `SELECT payment_number, amount, status, direction, payment_method, receipt_number, created_at FROM payments
     WHERE pos_order_id = ? AND property_id = ? ORDER BY id ASC`
  ).all(orderId, pid);
  const creditPayments = await db.prepare(
    `SELECT id, amount, payment_method, created_at FROM fb_credit_payments WHERE pos_order_id = ? AND property_id = ? ORDER BY id ASC`
  ).all(orderId, pid);
  const staffPayments = await db.prepare(
    `SELECT id, amount, payment_method, created_at FROM staff_buffet_payments WHERE pos_order_id = ? AND property_id = ? ORDER BY id ASC`
  ).all(orderId, pid);
  // Guest credit (migration 041): spends on this order, so the receipt
  // reprint counts what the guest paid from his credit too.
  const guestCreditSpends = await db.prepare(
    `SELECT id, amount, status, created_at FROM guest_credit_transactions
     WHERE service_type = 'FB' AND service_order_id = ? AND property_id = ? AND type = 'SPEND' ORDER BY id ASC`
  ).all(orderId, pid);
  res.json({ order: { ...order, lines }, folioPayments, creditPayments, staffPayments, guestCreditSpends });
});

// ===== EXTERNAL PURCHASES (lunch from outside restaurants) =====
// A lunch meal is bought from an outside restaurant: the cashier pays
// it from the cash he has on hand (a cashbox), then sells it with a
// profit. The payment is recorded here — balanced journal: debit
// F&B cost, credit the cash box — and the item's cost_price is set
// from the purchase, so the sale shows cost 170 / sale 220 / profit
// 50. The sale itself posts NO second COGS (see POST /fb/orders:
// NON_STOCK cost is already expensed here).
opsRouter.post('/fb/external-purchase', requireAuth, requirePermission('fb.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db) => {
    const pid = req.user!.propertyId;
    const { menuItemId, description, supplierName, quantity, unitCost, cashBoxId, containerId } = req.body || {};
    const qty = strictQtyOrThrow(quantity ?? 1);
    const unit = strictMoneyOrThrow(unitCost, 'تكلفة الوحدة');
    const total = roundMoney(qty * unit);
    // Buffet flow: the cashier pays from the BUFFET box's portion of
    // the picked container (migration 023) — the box is derived from
    // the source (buffet), never from the container's primary box.
    const fbBoxId = await getBoxIdByDepartment(db, pid, 'FB');
    const target = await resolveCashTarget(db, pid, { containerId, cashBoxId: fbBoxId ?? cashBoxId });
    if (!target) throw new ReservationError('VALIDATION_ERROR', 'اختر الحاوية أولاً — الدفع بيتم من حاوية.', 400);
    const cb = target.box;
    const container = target.container;
    const cashName = container ? container.name_ar : cb.name_ar;
    if (container) await assertContainerCurrency(db, pid, container, await getBaseCurrency(db, pid));
    else await assertCashBoxBaseCurrency(db, pid, cb);
    const liveBalance = container ? await containerLiveBalance(db, pid, container) : cb.current_balance;
    if (liveBalance < total) {
      throw new ReservationError('INSUFFICIENT_CASH', `الرصيد في ${cashName} غير كافٍ (${liveBalance})`, 409);
    }
    let itemName = '';
    if (menuItemId) {
      const mi = await db.prepare('SELECT name_ar FROM menu_items WHERE id = ? AND property_id = ?').get(Number(menuItemId), pid) as
        | { name_ar: string }
        | undefined;
      if (!mi) throw new ReservationError('VALIDATION_ERROR', 'صنف القائمة غير موجود — حدّث القائمة واختر صنفًا تاني.', 400);
      itemName = mi.name_ar;
      await db.prepare("UPDATE menu_items SET cost_price = ?, item_type = 'NON_STOCK' WHERE id = ?").run(unit, Number(menuItemId));
    }
    const ref = await nextSequenceNumber(db, 'fb_operations_log', 'reference_number', 'EXTPUR', pid);
    const je = await postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'FB_PURCHASE',
      referenceNumber: ref,
      description: `شراء خارجي بوفيه: ${description || itemName || ''} (${qty} × ${unit})${supplierName ? ` — ${supplierName}` : ''}`,
      createdBy: req.user!.id,
      lines: [
        { accountId: await getAccountIdByRole(db, pid, 'COGS_FB'), debit: total, credit: 0, description: `شراء خارجي: ${description || itemName}`, costCenterId: await getCostCenterIdByCode(db, pid, 'CC-FB') },
        { accountId: target.cashAccountId, debit: 0, credit: total, description: `دفع من ${cashName}` }
      ]
    });
    let newBal: number;
    if (container) {
      newBal = await applyContainerDelta(db, pid, container, -total, {
        txType: 'WITHDRAWAL', boxTxType: 'PAYMENT',
        description: `شراء خارجي بوفيه: ${description || itemName}`,
        journalEntryId: je.id, boxId: cb.id, userId: req.user!.id,
        referenceType: 'FB_EXTERNAL_PURCHASE', referenceId: ref
      });
    } else {
      newBal = roundMoney(cb.current_balance - total);
      await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, cb.id);
      await db.prepare(
        `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, reference_type, reference_id, description, journal_entry_id, created_by)
         VALUES (?, ?, 'PAYMENT', ?, ?, ?, 'FB_EXTERNAL_PURCHASE', ?, ?, ?, ?)`
      ).run(pid, cb.id, total, -total, newBal, ref, `شراء خارجي بوفيه: ${description || itemName}`, je.id, req.user!.id);
    }
    await logFbOperation(db, {
      propertyId: pid,
      type: 'EXPENSE',
      reference: ref,
      amount: total,
      descriptionAr: `شراء خارجي بوفيه: ${description || itemName} — ${qty} × ${unit} = ${total} — دُفع من ${cashName}${supplierName ? ` للمورد ${supplierName}` : ''}`,
      userId: req.user!.id
    });
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'FB_EXTERNAL_PURCHASE',
      entityType: 'MENU_ITEM',
      entityId: menuItemId ? Number(menuItemId) : 0,
      entityLabel: itemName || description || '',
      messageAr: `تم دفع ${total} من ${cashName} لشراء خارجي: ${description || itemName} (${qty} × ${unit})`,
      after: { reference: ref, total, quantity: qty, unitCost: unit }
    });
    return { body: { ok: true, reference: ref, total, newBalance: newBal, journalEntryId: je.id } };
  });
  return;
});

// ===== PAY ONE BUFFET ORDER (migration 017) =====
// A guest may pay ONE order now and defer another one: the cashier
// picks a single open order on the guest card and records a payment
// for that order alone (full or partial — the remaining is
// total − approved − pending). The payment is a normal folio payment
// (PENDING_APPROVAL, like every booking payment) linked to the order
// via payments.pos_order_id, so it settles through the same approval
// flow: a pending payment does NOT reduce the order's remaining until
// the manager approves it, and a rejected payment never counts.
// Unpaid orders simply stay in the card's remaining — that IS the
// deferral. The order total is priced in the BASE currency; the
// COLLECTION may be in any enabled currency (migration 092) — the
// rate is frozen on the payment row and the folio conversion to
// the booking currency is handled by resolvePosPaymentFx.
opsRouter.post('/fb/orders/:id/pay', requireAuth, requirePermission('fb.operate'), async (req: AuthedRequest, res) => {
  if (await tryIdempotentReplay(req, res)) return;
  const db = getDb();
  const pid = req.user!.propertyId;
  const orderId = Number(req.params.id);
  const order = await db.prepare(
    `SELECT po.*, bk.booking_number, bk.currency AS booking_currency FROM pos_orders po
     JOIN bookings bk ON bk.id = po.booking_id
     WHERE po.id = ? AND po.property_id = ?`
  ).get(orderId, pid) as
    | { id: number; order_number: string; order_type: string; total_amount: number; payment_status: string; is_archived: number; booking_id: number; guest_id: number | null; booking_number: string; booking_currency: string }
    | undefined;
  if (!order) {
    return res.status(404).json({ error: { code: 'ORDER_NOT_FOUND', message: 'الطلب غير موجود' } });
  }
  if (order.order_type !== 'ROOM_CHARGE') {
    throw new ReservationError('ORDER_NOT_ROOM_CHARGE', 'دفع طلب منفرد متاح فقط لطلبات النزلاء على كروت الغرف', 409);
  }
  if (order.payment_status === 'VOIDED') {
    throw new ReservationError('ORDER_VOIDED', 'هذا الطلب ملغى ولا يمكن الدفع عليه', 409);
  }
  if (order.is_archived) {
    throw new ReservationError('ORDER_ARCHIVED', 'هذا الطلب مؤرشف (الكارت مغلق) ولا يمكن الدفع عليه', 409);
  }
  const paidRow = await db.prepare(
    `SELECT COALESCE(SUM(CASE WHEN direction = 'REFUND' THEN -amount ELSE amount END), 0) AS t FROM payments
     WHERE pos_order_id = ? AND property_id = ? AND status = 'APPROVED' AND direction IN ('INBOUND', 'REFUND') AND gateway_status != 'PENDING_GATEWAY'`
  ).get(orderId, pid) as { t: number };
  const pendingRow = await db.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS t FROM payments
     WHERE pos_order_id = ? AND property_id = ? AND status = 'PENDING_APPROVAL' AND direction = 'INBOUND'`
  ).get(orderId, pid) as { t: number };
  // Guest credit (migration 041): approved + pending spends on this
  // order reduce its remaining exactly like payments — a pending spend
  // already reserved the credit, so the same order can never be paid
  // twice (once from credit, once in cash).
  const creditSpendRow = await db.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS t FROM guest_credit_transactions
     WHERE service_type = 'FB' AND service_order_id = ? AND property_id = ? AND type = 'SPEND' AND status IN ('PENDING_APPROVAL', 'APPROVED')`
  ).get(orderId, pid) as { t: number };
  const remaining = roundMoney(Number(order.total_amount || 0) - Number(paidRow?.t || 0) - Number(pendingRow?.t || 0) - Number(creditSpendRow?.t || 0));
  const base = await getBaseCurrency(db, pid);
  // FX resolved BEFORE the idempotent transaction (same pattern as
  // POST /payments): enabled currency only, rate frozen with source
  // + time, tender capped at the order remaining, change info only.
  const fx = await resolvePosPaymentFx(db, pid, req.user!, (req.body || {}) as Record<string, unknown>, {
    dueBase: remaining,
    bookingId: order.booking_id
  });
  const amt = fx.accountingAmount;
  if (!(amt > 0)) throw new ReservationError('VALIDATION_ERROR', 'المبلغ يجب أن يكون أكبر من صفر.', 400);
  if (amt > remaining) {
    throw new ReservationError(
      'PAYMENT_EXCEEDS_REMAINING',
      `المبلغ ${amt} ${base} أكبر من المتبقي على الطلب ${order.order_number} (${remaining} ${base}) — لا يمكن تحصيل أكثر من المتبقي`,
      409
    );
  }
  // ===== Pay from the guest's credit (migration 041) =====
  // No cash moves: the spend is recorded (reservation holds at once)
  // and the manager's approval posts the internal journal Dr 2304 /
  // Cr GUEST_AR. No container, no reference, no proof photo — there
  // is no money arriving, only the guest's own balance being used.
  if (String((req.body as Record<string, unknown>)?.paymentMethod || '') === 'GUEST_CREDIT') {
    if (fx.currency !== base) {
      throw new ReservationError('GUEST_CREDIT_BASE_ONLY', `رصيد العميل بالعملة الأساسية (${base}) فقط — اختر ${base} للدفع من الرصيد، أو ادفع نقدًا بعملة ${fx.currency}`, 409);
    }
    if (!order.guest_id) {
      throw new ReservationError('GUEST_CREDIT_NO_GUEST', 'هذا الطلب بلا ضيف — لا يوجد رصيد يُصرف منه', 409);
    }
    await runIdempotent(req, res, async (txDb: Db) => {
      const tx = await createSpendTx(txDb, {
        propertyId: pid,
        user: req.user!,
        guestId: order.guest_id!,
        bookingId: order.booking_id,
        amount: amt,
        serviceType: 'FB',
        serviceKind: 'FOLIO',
        serviceOrderId: orderId,
        serviceReference: order.order_number,
        notes: `دفع طلب بوفيه ${order.order_number} من رصيد العميل — حجز ${order.booking_number}`
      });
      const approval = await createApprovalRequest(txDb, {
        propertyId: pid,
        operationType: 'GUEST_CREDIT_SPEND',
        entityType: 'GUEST_CREDIT',
        entityId: tx.id,
        bookingId: order.booking_id,
        guestId: order.guest_id!,
        amount: amt,
        currency: base,
        reason: `صرف ${amt} ${base} من رصيد الضيف — طلب بوفيه ${order.order_number} (حجز ${order.booking_number})`,
        payload: { transactionId: tx.id, serviceType: 'FB', serviceOrderId: orderId },
        requestedBy: req.user!.id
      });
      await txDb.prepare('UPDATE guest_credit_transactions SET approval_request_id = ? WHERE id = ?').run(approval.id, tx.id);
      const bal = await getGuestCreditBalance(txDb, pid, order.guest_id!);
      await writeArabicAuditLog(txDb, {
        propertyId: pid,
        userId: req.user!.id,
        username: req.user!.username,
        action: 'FB_ORDER_CREDIT_PAYMENT',
        entityType: 'BOOKING',
        entityId: order.booking_id,
        entityLabel: order.booking_number,
        messageAr: `تم تسجيل دفع ${amt} ${base} من رصيد العميل لطلب البوفيه ${order.order_number} (حجز ${order.booking_number}) — بانتظار اعتماد المدير، المتبقي على الطلب بعد الدفع ${roundMoney(remaining - amt)}، رصيد الضيف المتاح ${bal.available} ${base}`,
        after: { orderId, orderNumber: order.order_number, amount: amt, remainingAfter: roundMoney(remaining - amt), creditAvailableAfter: bal.available, pendingApproval: true }
      });
      await logFbOperation(txDb, {
        propertyId: pid,
        type: 'ORDER',
        reference: order.order_number,
        amount: amt,
        descriptionAr: `دفع طلب بوفيه ${order.order_number} بقيمة ${amt} ${base} من رصيد العميل — بانتظار اعتماد المدير`,
        userId: req.user!.id
      });
      broadcastEvent(pid, 'FB_ORDER_PAID', { orderId, bookingId: order.booking_id, amount: amt, remainingAfter: roundMoney(remaining - amt), guestCredit: true });
      return {
        statusCode: 201,
        body: {
          orderId,
          orderNumber: order.order_number,
          amount: amt,
          remainingAfter: roundMoney(remaining - amt),
          pendingApproval: true,
          guestCredit: true,
          transactionId: tx.id,
          approvalRequestId: approval.id,
          creditAvailableAfter: bal.available
        }
      };
    });
    return;
  }
  // Buffet flow (migration 023): the payment is recorded against the
  // FB box — createPaymentRecord stores that box on the payment row,
  // and approval settlement moves the FB portion of the container.
  // The client-sent cashBoxId (if any) is ignored: the box comes from
  // the source, never from the payment window.
  const fbBoxId = await getBoxIdByDepartment(db, pid, 'FB');
  await assertPosContainerChoice(db, pid, (req.body as Record<string, unknown>)?.containerId, fx);
  await runIdempotent(req, res, async (txDb: Db) => {
    const pay = await createPaymentRecord(txDb, {
      propertyId: pid,
      department: 'FB',
      user: req.user!,
      body: {
        bookingId: order.booking_id,
        containerId: (req.body as Record<string, unknown>)?.containerId,
        cashBoxId: fbBoxId ?? (req.body as Record<string, unknown>)?.cashBoxId,
        paymentMethod: String((req.body as Record<string, unknown>)?.paymentMethod || 'CASH'),
        gatewayReference: String((req.body as Record<string, unknown>)?.gatewayReference || ''),
        proofPhotoPath: String((req.body as Record<string, unknown>)?.proofPhotoPath || ''),
        notes: `دفع طلب بوفيه ${order.order_number} — حجز ${order.booking_number}`,
        posOrderId: orderId
      },
      fx
    });
    await writeArabicAuditLog(txDb, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'FB_ORDER_PAYMENT',
      entityType: 'BOOKING',
      entityId: order.booking_id,
      entityLabel: order.booking_number,
      messageAr: `تم تسجيل دفع ${posFxLabelAr(fx)} لطلب البوفيه ${order.order_number} (حجز ${order.booking_number}) — بانتظار اعتماد المدير، المتبقي على الطلب بعد الدفع ${roundMoney(remaining - amt)} ${base}`,
      after: { orderId, orderNumber: order.order_number, amount: amt, remainingAfter: roundMoney(remaining - amt), pendingApproval: true }
    });
    await logFbOperation(txDb, {
      propertyId: pid,
      type: 'ORDER',
      reference: order.order_number,
      amount: amt,
      descriptionAr: `دفع طلب بوفيه ${order.order_number} بقيمة ${posFxLabelAr(fx)} — بانتظار اعتماد المدير`,
      userId: req.user!.id
    });
    broadcastEvent(pid, 'FB_ORDER_PAID', { orderId, bookingId: order.booking_id, amount: amt, remainingAfter: roundMoney(remaining - amt) });
    return {
      statusCode: 201,
      body: {
        ...pay,
        orderId,
        orderNumber: order.order_number,
        amount: amt,
        remainingAfter: roundMoney(remaining - amt),
        pendingApproval: true,
        payment: payFxResponse(fx)
      }
    };
  });
  return;
});

// ===== PARTIAL REFUND OF A BUFFET ORDER (P2-10) =====
// Returns part of what was collected for one order — a wrong dish, a
// guest complaint, a double charge. The refund is a REFUND payment
// linked to the order (same manager-approval flow as every payment):
// on approval the executor posts Dr GUEST_AR / Cr cash and takes the
// cash out of the FB box, and the folio's net collected drops so the
// guest owes the refunded amount again. The cap is what was actually
// collected for this order (approved inbound, or the order total for
// a PAID_DIRECT walk-in whose cash moved without a payment row)
// minus refunds already approved or still pending — a second refund
// can never return the same money twice. Staff on-account and credit
// orders are refused here: their money lives in the staff/credit
// account tables, not in folio payments. Offline / mobile POS is NOT
// built — it needs a sync queue and is a separate project.
opsRouter.post('/fb/orders/:id/refund', requireAuth, requirePermission('fb.operate'), async (req: AuthedRequest, res) => {
  if (await tryIdempotentReplay(req, res)) return;
  const db = getDb();
  const pid = req.user!.propertyId;
  const orderId = Number(req.params.id);
  const order = await db.prepare(
    `SELECT po.*, bk.booking_number, bk.currency AS booking_currency FROM pos_orders po
     LEFT JOIN bookings bk ON bk.id = po.booking_id
     WHERE po.id = ? AND po.property_id = ?`
  ).get(orderId, pid) as
    | { id: number; order_number: string; order_type: string; total_amount: number; payment_status: string; is_archived: number; booking_id: number | null; booking_number: string | null; booking_currency: string | null }
    | undefined;
  if (!order) {
    return res.status(404).json({ error: { code: 'ORDER_NOT_FOUND', message: 'الطلب غير موجود' } });
  }
  if (order.order_type !== 'ROOM_CHARGE' && order.order_type !== 'WALK_IN') {
    throw new ReservationError('REFUND_NOT_SUPPORTED', 'الاسترداد الجزئي متاح لطلبات النزلاء والعملاء العامين فقط — طلبات الموظفين والعملاء الآجلين تُسوَّى من حساباتهم', 409);
  }
  if (order.payment_status === 'VOIDED') {
    throw new ReservationError('ORDER_VOIDED', 'هذا الطلب ملغى ولا يمكن الاسترداد عليه', 409);
  }
  // NOTE: no is_archived guard on purpose — a fully-paid card
  // auto-archives, and a legitimate refund (wrong dish, complaint)
  // often comes AFTER the card closed. The refund posts against the
  // folio, so the refunded amount becomes due on the booking again
  // and is collected through the folio payment flow.
  const reason = String((req.body as Record<string, unknown>)?.reason || '').trim();
  if (!reason) {
    throw new ReservationError('REFUND_REASON_REQUIRED', 'الاسترداد يحتاج سبباً — اكتب سبب الاسترداد قبل الحفظ', 400);
  }
  const sums = await db.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'INBOUND' THEN amount ELSE 0 END), 0) AS approved_in,
       COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'REFUND' THEN amount ELSE 0 END), 0) AS approved_ref,
       COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND direction = 'REFUND' THEN amount ELSE 0 END), 0) AS pending_ref
     FROM payments WHERE pos_order_id = ? AND property_id = ?`
  ).get(orderId, pid) as { approved_in: number; approved_ref: number; pending_ref: number };
  // PAID_DIRECT walk-in orders moved cash without a payment row, so
  // their collected amount is the order total itself.
  const collected = order.payment_status === 'PAID_DIRECT' ? Number(order.total_amount || 0) : Number(sums.approved_in || 0);
  const refundable = roundMoney(collected - Number(sums.approved_ref || 0) - Number(sums.pending_ref || 0));
  const base = await getBaseCurrency(db, pid);
  const fbBoxId = await getBoxIdByDepartment(db, pid, 'FB');
  // Refund in an enabled currency too (migration 092): the foreign
  // amount leaves the same-currency container on approval; the
  // journal/folio stay base-currency at the frozen rate.
  const fx = await resolvePosPaymentFx(db, pid, req.user!, (req.body || {}) as Record<string, unknown>, {
    dueBase: refundable,
    bookingId: order.booking_id || undefined,
    noCap: true
  });
  const amt = fx.accountingAmount;
  if (!(amt > 0)) throw new ReservationError('VALIDATION_ERROR', 'المبلغ يجب أن يكون أكبر من صفر.', 400);
  if (amt > refundable) {
    throw new ReservationError(
      'REFUND_EXCEEDS_COLLECTED',
      `المبلغ ${amt} ${base} أكبر من المبلغ القابل للاسترداد على الطلب ${order.order_number} (${refundable} ${base}) — لا يمكن استرداد أكثر مما تم تحصيله`,
      409
    );
  }
  await assertPosContainerChoice(db, pid, (req.body as Record<string, unknown>)?.containerId, fx);
  await runIdempotent(req, res, async (txDb: Db) => {
    const pay = await createPaymentRecord(txDb, {
      propertyId: pid,
      department: 'FB',
      user: req.user!,
      body: {
        bookingId: order.booking_id || undefined,
        containerId: (req.body as Record<string, unknown>)?.containerId,
        cashBoxId: fbBoxId ?? (req.body as Record<string, unknown>)?.cashBoxId,
        paymentMethod: String((req.body as Record<string, unknown>)?.paymentMethod || 'CASH'),
        direction: 'REFUND',
        gatewayReference: String((req.body as Record<string, unknown>)?.gatewayReference || ''),
        proofPhotoPath: String((req.body as Record<string, unknown>)?.proofPhotoPath || ''),
        notes: `استرداد جزئي لطلب البوفيه ${order.order_number}${order.booking_number ? ` — حجز ${order.booking_number}` : ''} — السبب: ${reason}`,
        posOrderId: orderId
      },
      fx
    });
    await writeArabicAuditLog(txDb, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'FB_ORDER_REFUND',
      entityType: 'BOOKING',
      entityId: order.booking_id || orderId,
      entityLabel: order.booking_number || order.order_number,
      messageAr: `تم تسجيل استرداد جزئي ${posFxLabelAr(fx)} لطلب البوفيه ${order.order_number} — السبب: ${reason} — بانتظار اعتماد المدير، القابل للاسترداد بعد هذا الطلب ${roundMoney(refundable - amt)}`,
      after: { orderId, orderNumber: order.order_number, amount: amt, reason, refundableAfter: roundMoney(refundable - amt), pendingApproval: true }
    });
    await logFbOperation(txDb, {
      propertyId: pid,
      type: 'ORDER',
      reference: order.order_number,
      amount: -amt,
      descriptionAr: `استرداد جزئي لطلب بوفيه ${order.order_number} بقيمة ${posFxLabelAr(fx)} — ${reason} — بانتظار اعتماد المدير`,
      userId: req.user!.id
    });
    broadcastEvent(pid, 'FB_ORDER_REFUNDED', { orderId, bookingId: order.booking_id, amount: amt, refundableAfter: roundMoney(refundable - amt) });
    return {
      statusCode: 201,
      body: {
        ...pay,
        orderId,
        orderNumber: order.order_number,
        amount: amt,
        refundableAfter: roundMoney(refundable - amt),
        pendingApproval: true
      }
    };
  });
  return;
});

// ===== PAY A WHOLE BUFFET CARD (Sof-style "pay the card") =====
// Pays the card's BUFFET remaining (base currency, buffet only — never
// the room) by paying its open ROOM_CHARGE orders FIFO, oldest first.
// Each allocation is a normal per-order payment (same createPaymentRecord
// + manager-approval flow as POST /fb/orders/:id/pay), so approve/reject
// stays correct per order. The amount may not exceed the card's buffet
// remaining (open orders − approved − pending per-order payments).
// A folio payment that settled the whole invoice already reduces this
// remaining via the approved per-order payments — the card never asks
// for money that was already collected.
opsRouter.post('/fb/cards/:bookingId/pay', requireAuth, requirePermission('fb.operate'), async (req: AuthedRequest, res) => {
  if (await tryIdempotentReplay(req, res)) return;
  const db = getDb();
  const pid = req.user!.propertyId;
  const bookingId = Number(req.params.bookingId);
  const booking = await db.prepare(
    `SELECT bk.id, bk.booking_number, bk.currency AS booking_currency, g.full_name_ar AS guest_name_ar
     FROM bookings bk JOIN guests g ON g.id = bk.primary_guest_id
     WHERE bk.id = ? AND bk.property_id = ?`
  ).get(bookingId, pid) as
    | { id: number; booking_number: string; booking_currency: string; guest_name_ar: string }
    | undefined;
  if (!booking) {
    return res.status(404).json({ error: { code: 'BOOKING_NOT_FOUND', message: 'الحجز غير موجود' } });
  }
  const openOrders = await db.prepare(
    `SELECT po.*,
       COALESCE((SELECT SUM(CASE WHEN p.direction = 'REFUND' THEN -p.amount ELSE p.amount END) FROM payments p WHERE p.pos_order_id = po.id AND p.property_id = ?
         AND p.status = 'APPROVED' AND p.direction IN ('INBOUND', 'REFUND') AND p.gateway_status != 'PENDING_GATEWAY'), 0) AS paid_amount,
       COALESCE((SELECT SUM(amount) FROM payments p WHERE p.pos_order_id = po.id AND p.property_id = ?
         AND p.status = 'PENDING_APPROVAL' AND p.direction = 'INBOUND'), 0) AS pending_amount
     FROM pos_orders po
     WHERE po.booking_id = ? AND po.property_id = ? AND po.order_type = 'ROOM_CHARGE'
       AND po.payment_status != 'VOIDED' AND po.is_archived = false
     ORDER BY po.id ASC`
  ).all(pid, pid, bookingId, pid) as Array<{
    id: number; order_number: string; total_amount: number; paid_amount: number; pending_amount: number;
  }>;
  const withRemaining = openOrders
    .map((o) => ({ ...o, remaining: roundMoney(Number(o.total_amount || 0) - Number(o.paid_amount || 0) - Number(o.pending_amount || 0)) }))
    .filter((o) => o.remaining > 0);
  const cardRemaining = roundMoney(withRemaining.reduce((s, o) => s + o.remaining, 0));
  if (cardRemaining <= 0) {
    throw new ReservationError('CARD_ALREADY_PAID', 'لا يوجد متبقي بوفيه على هذه البطاقة', 409);
  }
  const base = await getBaseCurrency(db, pid);
  // Enabled-currency collection (migration 092): one frozen rate for
  // the whole card payment; amt is the BASE collected amount, capped
  // at the card remaining, the excess tender is change (info only).
  const fx = await resolvePosPaymentFx(db, pid, req.user!, (req.body || {}) as Record<string, unknown>, {
    dueBase: cardRemaining,
    bookingId
  });
  const amt = fx.accountingAmount;
  if (!(amt > 0)) throw new ReservationError('VALIDATION_ERROR', 'المبلغ يجب أن يكون أكبر من صفر.', 400);
  if (amt > cardRemaining) {
    throw new ReservationError(
      'PAYMENT_EXCEEDS_REMAINING',
      `المبلغ ${amt} ${base} أكبر من متبقي البوفيه على البطاقة (${cardRemaining} ${base}) — لا يمكن تحصيل أكثر من المتبقي`,
      409
    );
  }
  await assertPosContainerChoice(db, pid, (req.body as Record<string, unknown>)?.containerId, fx);
  // P2-1 — FIFO override: the cashier may name which orders a payment
  // covers (guest disputes one order, pays the others). When
  // `allocations` is given it must list open orders of this card, each
  // amount within that order's remaining, and sum exactly to `amount`.
  // Omitted → the old FIFO behaviour (oldest first).
  const rawAlloc = (req.body as Record<string, unknown>)?.allocations;
  let chosenAlloc: Array<{ id: number; order_number: string; remaining: number; amount: number }> | null = null;
  if (rawAlloc !== undefined && rawAlloc !== null) {
    if (!Array.isArray(rawAlloc) || rawAlloc.length === 0) {
      throw new ReservationError('INVALID_ALLOCATIONS', 'التوزيع المحدد غير صالح', 400);
    }
    const byId = new Map(withRemaining.map((o) => [o.id, o]));
    const seen = new Set<number>();
    let sum = 0;
    chosenAlloc = (rawAlloc as Array<Record<string, unknown>>).map((a) => {
      const oid = Number(a.orderId);
      const amount = parseStrictMoney(a.amount) ?? -1;
      const o = byId.get(oid);
      if (!o || seen.has(oid) || !(amount > 0) || amount > o.remaining) {
        throw new ReservationError(
          'INVALID_ALLOCATIONS',
          `التوزيع غير صالح للطلب ${o ? o.order_number : oid} — المبلغ يجب أن يكون أكبر من صفر وألا يتجاوز المتبقي عليه (${o ? o.remaining : 0})`,
          409
        );
      }
      seen.add(oid);
      sum = roundMoney(sum + amount);
      return { id: o.id, order_number: o.order_number, remaining: o.remaining, amount };
    });
    if (sum !== amt) {
      throw new ReservationError(
        'ALLOCATIONS_MISMATCH',
        `مجموع التوزيع المحدد (${sum}) لا يساوي مبلغ الدفع (${amt})`,
        409
      );
    }
  }
  // Buffet flow (migration 023): every allocation is recorded against
  // the FB box (see the per-order pay endpoint) — the client-sent
  // cashBoxId, if any, is ignored.
  const fbBoxId = await getBoxIdByDepartment(db, pid, 'FB');
  await runIdempotent(req, res, async (txDb: Db) => {
    let left = amt;
    const allocations: Array<{ orderId: number; orderNumber: string; amount: number; originalAmount: number; currency: string }> = [];
    // P2-1: a chosen allocation is honoured in the cashier's order;
    // otherwise the classic FIFO walk over the open orders.
    const walk = chosenAlloc
      ? chosenAlloc.map((a) => ({ ...a, remaining: a.amount }))
      : withRemaining;
    // Foreign original splits proportionally; the LAST allocation
    // takes the original remainder so no cent is lost or invented.
    let originalLeft = fx.originalAmount;
    const fxDecimals = fx.currency === 'KWD' || fx.currency === 'BHD' || fx.currency === 'OMR' || fx.currency === 'JOD' ? 3 : 2;
    const roundFx = (n: number) => Math.round(n * 10 ** fxDecimals) / 10 ** fxDecimals;
    for (let wi = 0; wi < walk.length; wi++) {
      const o = walk[wi];
      if (left <= 0) break;
      const alloc = roundMoney(Math.min(o.remaining, left));
      if (alloc <= 0) continue;
      const isLastAlloc = roundMoney(left - alloc) <= 0;
      const allocOriginal = fx.currency === base
        ? alloc
        : isLastAlloc
          ? roundFx(originalLeft)
          : roundFx((fx.originalAmount / amt) * alloc);
      originalLeft = roundFx(originalLeft - allocOriginal);
      await createPaymentRecord(txDb, {
        propertyId: pid,
        department: 'FB',
        user: req.user!,
        body: {
          bookingId,
          containerId: (req.body as Record<string, unknown>)?.containerId,
          cashBoxId: fbBoxId ?? (req.body as Record<string, unknown>)?.cashBoxId,
          paymentMethod: String((req.body as Record<string, unknown>)?.paymentMethod || 'CASH'),
          gatewayReference: String((req.body as Record<string, unknown>)?.gatewayReference || ''),
          proofPhotoPath: String((req.body as Record<string, unknown>)?.proofPhotoPath || ''),
          notes: `دفع بطاقة بوفيه ${booking.booking_number} — طلب ${o.order_number}`,
          posOrderId: o.id
        },
        fx: {
          // Per-allocation FX: accounting IS the allocation (base);
          // the foreign original splits proportionally (last takes
          // the remainder) and bookingAmount scales linearly.
          ...fx,
          originalAmount: allocOriginal,
          accountingAmount: alloc,
          bookingAmount: roundMoney((fx.bookingAmount / amt) * alloc)
        }
      });
      allocations.push({ orderId: o.id, orderNumber: o.order_number, amount: alloc, originalAmount: allocOriginal, currency: fx.currency });
      left = roundMoney(left - alloc);
    }
    await writeArabicAuditLog(txDb, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'FB_CARD_PAYMENT',
      entityType: 'BOOKING',
      entityId: bookingId,
      entityLabel: booking.booking_number,
      messageAr: `تم تسجيل دفع ${posFxLabelAr(fx)} على بطاقة بوفيه الحجز ${booking.booking_number} (${booking.guest_name_ar}) — موزعة على ${allocations.length} طلب (${allocations.map((a) => `${a.orderNumber}: ${a.amount}`).join('، ')}) — بانتظار اعتماد المدير، متبقي البوفيه على البطاقة بعد الدفع ${roundMoney(cardRemaining - amt)}`,
      after: { bookingId, bookingNumber: booking.booking_number, amount: amt, allocations, remainingAfter: roundMoney(cardRemaining - amt), pendingApproval: true }
    });
    await logFbOperation(txDb, {
      propertyId: pid,
      type: 'ORDER',
      reference: booking.booking_number,
      amount: amt,
      descriptionAr: `دفع بطاقة بوفيه ${booking.booking_number} بقيمة ${posFxLabelAr(fx)} — بانتظار اعتماد المدير`,
      userId: req.user!.id
    });
    broadcastEvent(pid, 'FB_CARD_PAID', { bookingId, amount: amt, remainingAfter: roundMoney(cardRemaining - amt) });
    return {
      statusCode: 201,
      body: {
        bookingId,
        bookingNumber: booking.booking_number,
        amount: amt,
        allocations,
        remainingAfter: roundMoney(cardRemaining - amt),
        pendingApproval: true,
        payment: payFxResponse(fx)
      }
    };
  });
  return;
});

// ===== VOID A BUFFET ORDER (manager control) =====
// Voiding needs a reason AND a manager (fb.manage permission). It
// reverses the original journal entry, puts the deducted stock back
// (recipe ingredients / stock item, into the item's default warehouse),
// marks the order VOIDED and archives it. Nothing is deleted — the
// voided order stays in the archive with its reason.
opsRouter.post('/fb/orders/:id/void', requireAuth, requirePermission('fb.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db) => {
    const pid = req.user!.propertyId;
    const orderId = Number(req.params.id);
    const { reason } = req.body || {};
    const isManager = req.user!.permissions.includes('fb.manage') || ['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(req.user!.roleCode);
    if (!isManager) {
      throw new ReservationError('VOID_NEEDS_MANAGER', 'إلغاء طلب يحتاج مديراً — اطلب من مدير المطعم أو مدير الفندق', 403);
    }
    const why = String(reason || '').trim();
    if (!why) {
      throw new ReservationError('VOID_REASON_REQUIRED', 'إلغاء الطلب يحتاج سبباً — اكتب سبب الإلغاء', 400);
    }
    const order = await db.prepare('SELECT * FROM pos_orders WHERE id = ? AND property_id = ?').get(orderId, pid) as
      | { id: number; order_number: string; payment_status: string; journal_entry_id: number | null; booking_id: number | null; total_amount: number; customer_name: string }
      | undefined;
    if (!order) throw new ReservationError('VALIDATION_ERROR', 'الطلب غير موجود — حدّث الصفحة', 400);
    if (order.payment_status === 'VOIDED') throw new ReservationError('VALIDATION_ERROR', 'الطلب ملغى بالفعل', 400);

    // P0-1 (Track 2): the void path NEVER looked at the order's
    // payments. A paid ROOM_CHARGE order could be voided — folio
    // charge deleted, journal reversed — while the approved payment
    // stayed on the booking (guest left overpaid), and a pending
    // payment could later be approved against a voided order.
    // - Any APPROVED linked payment → refuse 409 ORDER_HAS_PAYMENTS:
    //   the money must be refunded first (manager refund path), the
    //   void must never silently orphan it.
    // - PENDING_APPROVAL linked payments → cancelled here, inside
    //   this same transaction, with the void reason recorded; their
    //   approval requests are cancelled too, so the approval flow
    //   can never settle them afterwards (and decideApprovalRequest
    //   also refuses a payment whose order is VOIDED, as a backstop).
    // - Staff / credit per-order payments (pos_order_id, migration
    //   031) are checked the same way — they settle immediately, so
    //   any linked row blocks the void.
    const linkedPayments = await db
      .prepare(
        `SELECT id, payment_number, amount, status, approval_request_id FROM payments
         WHERE pos_order_id = ? AND property_id = ? AND direction = 'INBOUND' AND status IN ('APPROVED', 'PENDING_APPROVAL')`
      )
      .all(orderId, pid) as Array<{ id: number; payment_number: string; amount: number; status: string; approval_request_id: number | null }>;
    const approvedLinked = linkedPayments.filter((p) => p.status === 'APPROVED');
    if (approvedLinked.length > 0) {
      const total = roundMoney(approvedLinked.reduce((s, p) => s + Number(p.amount || 0), 0));
      throw new ReservationError(
        'ORDER_HAS_PAYMENTS',
        `لا يمكن إلغاء الطلب ${order.order_number} — عليه دفعات معتمدة بقيمة ${total} (${approvedLinked.map((p) => `${p.payment_number}: ${p.amount}`).join('، ')}) — ردّ المبلغ للنزيل أولاً (دفعة رد من صفحة الحجوزات) ثم ألغِ الطلب`,
        409
      );
    }
    const linkedStaffPaid = await db
      .prepare(`SELECT COALESCE(SUM(amount), 0) AS t FROM staff_buffet_payments WHERE pos_order_id = ? AND property_id = ?`)
      .get(orderId, pid) as { t: number };
    const linkedCreditPaid = await db
      .prepare(`SELECT COALESCE(SUM(amount), 0) AS t FROM fb_credit_payments WHERE pos_order_id = ? AND property_id = ?`)
      .get(orderId, pid) as { t: number };
    const linkedDirectPaid = roundMoney(Number(linkedStaffPaid.t || 0) + Number(linkedCreditPaid.t || 0));
    if (linkedDirectPaid > 0) {
      throw new ReservationError(
        'ORDER_HAS_PAYMENTS',
        `لا يمكن إلغاء الطلب ${order.order_number} — عليه تحصيل مباشر بقيمة ${linkedDirectPaid} (موظف / عميل آجل) — ردّ المبلغ أولاً ثم ألغِ الطلب`,
        409
      );
    }
    const pendingLinked = linkedPayments.filter((p) => p.status === 'PENDING_APPROVAL');
    let cancelledPending = 0;
    for (const p of pendingLinked) {
      await db.prepare(`UPDATE payments SET status = 'CANCELLED', rejection_reason = ? WHERE id = ?`).run(
        `أُلغيت مع إلغاء الطلب ${order.order_number}: ${why}`,
        p.id
      );
      if (p.approval_request_id) {
        await db.prepare(`UPDATE approval_requests SET status = 'CANCELLED' WHERE id = ? AND status = 'PENDING_APPROVAL'`).run(p.approval_request_id);
      }
      cancelledPending += 1;
    }

    // 1. Reverse the original journal entry (balanced reversal).
    if (order.journal_entry_id) {
      await reverseJournalEntry(db, pid, order.journal_entry_id, req.user!.id, req.user!.username, `إلغاء طلب بوفيه ${order.order_number}: ${why}`);
    }
    // 2. Put the deducted stock back (same quantities that were taken).
    // The original deductions carry this order's number as their
    // source, so restore each item to the EXACT warehouse it was
    // drawn from (fridge vs store) — the old code dumped everything
    // into the item's default warehouse and the fridge/store split
    // drifted after every void. Orders created before this fix have
    // no traced movements, so they fall back to the default warehouse.
    const traced = await db
      .prepare(
        `SELECT warehouse_id, item_id, COALESCE(SUM(quantity), 0) AS qty FROM stock_movements
         WHERE property_id = ? AND source_module = 'FB_POS' AND source_id = ? AND movement_type = 'POS_DEDUCTION'
         GROUP BY warehouse_id, item_id`
      )
      .all(pid, order.order_number) as Array<{ warehouse_id: number; item_id: number; qty: number }>;
    if (traced.length > 0) {
      for (const t of traced) {
        await recordStockMovement(db, {
          propertyId: pid,
          warehouseId: t.warehouse_id,
          itemId: t.item_id,
          movementType: 'RECEIPT',
          quantity: roundMoney(Math.abs(Number(t.qty || 0))),
          sourceModule: 'FB_VOID',
          sourceId: order.order_number,
          notes: `إلغاء طلب ${order.order_number}: إرجاع مخزون`,
          user: req.user!,
          postAccounting: false
        });
      }
    } else {
      const lines = await db.prepare('SELECT * FROM pos_order_lines WHERE pos_order_id = ?').all(orderId) as Array<{
        menu_item_id: number;
        quantity: number;
      }>;
      for (const l of lines) {
        const mi = await db.prepare('SELECT * FROM menu_items WHERE id = ?').get(l.menu_item_id) as
          | { name_ar: string; warehouse_id: number | null; item_type: string; inventory_item_id: number | null; stock_qty_per_sale: number }
          | undefined;
        if (!mi) continue;
        const whId = mi.warehouse_id || (await db.prepare("SELECT id FROM warehouses WHERE property_id = ? AND department = 'FB' LIMIT 1").get(pid) as { id: number } | undefined)?.id || 1;
        if (mi.item_type === 'STOCK' && mi.inventory_item_id) {
          await recordStockMovement(db, {
            propertyId: pid,
            warehouseId: whId,
            itemId: mi.inventory_item_id,
            movementType: 'RECEIPT',
            quantity: roundMoney(Number(mi.stock_qty_per_sale || 1) * l.quantity),
            sourceModule: 'FB_VOID',
            sourceId: order.order_number,
            notes: `إلغاء طلب ${order.order_number}: إرجاع مخزون ${mi.name_ar}`,
            user: req.user!,
            postAccounting: false
          });
        } else if (mi.item_type !== 'NON_STOCK') {
          const ings = await db.prepare('SELECT * FROM recipe_ingredients WHERE menu_item_id = ?').all(l.menu_item_id) as Array<{
            inventory_item_id: number;
            quantity: number;
          }>;
          for (const ing of ings) {
            await recordStockMovement(db, {
              propertyId: pid,
              warehouseId: whId,
              itemId: ing.inventory_item_id,
              movementType: 'RECEIPT',
              quantity: roundMoney(ing.quantity * l.quantity),
              sourceModule: 'FB_VOID',
              sourceId: order.order_number,
              notes: `إلغاء طلب ${order.order_number}: إرجاع مكون ${mi.name_ar}`,
              user: req.user!,
              postAccounting: false
            });
          }
        }
      }
    }
    // 3. If a walk-in / pay-now order was paid from a cash box, the
    // cash must go back out of the box (the sale is cancelled). The
    // refund must not drive the box negative: if the cash is already
    // gone (spent, settled), the void is refused instead of silently
    // creating a negative drawer while the journal is still reversed.
    if (order.payment_status === 'PAID_DIRECT') {
      // Migration 023: the sale moved a CONTAINER portion (the FB
      // portion of the picked container), so the void must take the
      // money back out of that same portion — moving the box balance
      // alone would leave the box total and its portions diverged.
      // cash_container_transactions has no reference columns; the
      // sale's DEPOSIT row is found by the order's journal entry
      // (the same JE the void reverses above), and that row carries
      // the portion box it landed in.
      const cTx = order.journal_entry_id
        ? (await db
            .prepare(
              `SELECT container_id, cash_box_id, signed_amount, fx_rate, fx_source, amount_converted FROM cash_container_transactions WHERE property_id = ? AND journal_entry_id = ? AND tx_type = 'DEPOSIT' ORDER BY id DESC LIMIT 1`
            )
            .get(pid, order.journal_entry_id) as { container_id: number; cash_box_id: number; signed_amount: number; fx_rate: number | null; fx_source: string; amount_converted: number | null } | undefined)
        : undefined;
      if (cTx) {
        const voidContainer = await db.prepare('SELECT * FROM cash_containers WHERE id = ? AND property_id = ?').get(cTx.container_id, pid) as ContainerRow | undefined;
        if (voidContainer) {
          // Collected amount in the container's OWN currency — a
          // USD-paid order voids its dollars out, never the base
          // total 1:1 (migration 092). pay_original_amount is kept
          // current by edits; legacy orders fall back to the sale
          // deposit row's signed amount.
          const payOriginal = Number((order as any).pay_original_amount || 0);
          const netOriginal = payOriginal > 0 ? payOriginal : Number(cTx.signed_amount || order.total_amount);
          // applyContainerDelta refuses (INSUFFICIENT_CASH 409) when
          // the portion holds less than the order — same guard as the
          // old box-balance check, now against the right drawer.
          await applyContainerDelta(db, pid, voidContainer, -netOriginal, {
            txType: 'WITHDRAWAL', boxTxType: 'PAYMENT',
            description: `إلغاء طلب ${order.order_number}: ${why}`,
            boxId: cTx.cash_box_id, userId: req.user!.id,
            referenceType: 'POS_VOID', referenceId: String(orderId),
            fxRate: cTx.fx_rate ?? null, fxSource: cTx.fx_source || '',
            amountConverted: cTx.amount_converted ?? null
          });
        }
      } else {
        // Orders sold before container portions existed: fall back to
        // the legacy box-only reversal.
        const cbTx = await db
          .prepare(
            `SELECT cash_box_id, signed_amount FROM cash_box_transactions WHERE property_id = ? AND reference_type = 'POS_ORDER' AND reference_id = ? ORDER BY id DESC LIMIT 1`
          )
          .get(pid, String(orderId)) as { cash_box_id: number; signed_amount: number } | undefined;
        if (cbTx) {
          const voidOriginal = Number(cbTx.signed_amount || order.total_amount);
          const cb = await db.prepare('SELECT current_balance, name_ar FROM cash_boxes WHERE id = ?').get(cbTx.cash_box_id) as { current_balance: number; name_ar: string };
          const newBal = roundMoney(cb.current_balance - voidOriginal);
          if (newBal < 0) {
            throw new ReservationError('INSUFFICIENT_CASH', `لا يمكن إلغاء الطلب — الرصيد في ${cb.name_ar} (${cb.current_balance}) أقل من قيمة الطلب ${voidOriginal}`, 409);
          }
          await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, cbTx.cash_box_id);
          await db.prepare(
            `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, reference_type, reference_id, description, created_by)
             VALUES (?, ?, 'PAYMENT', ?, ?, ?, 'POS_VOID', ?, ?, ?)`
          ).run(pid, cbTx.cash_box_id, voidOriginal, -voidOriginal, newBal, String(orderId), `إلغاء طلب ${order.order_number}: ${why}`, req.user!.id);
        }
      }
    }
    await db.prepare(
      `UPDATE pos_orders SET payment_status = 'VOIDED', is_archived = true, archived_at = ?, void_reason = ?, voided_by = ? WHERE id = ?`
    ).run(new Date().toISOString(), why, req.user!.id, orderId);
    if (order.booking_id) {
      await db.prepare(
        `DELETE FROM folio_charges WHERE property_id = ? AND source_module = 'FB_POS' AND source_id = ?`
      ).run(pid, String(orderId));
      await writeArabicAuditLog(db, {
        propertyId: pid,
        userId: req.user!.id,
        username: req.user!.username,
        action: 'FOLIO_CHARGE_REMOVED',
        entityType: 'BOOKING',
        entityId: order.booking_id,
        messageAr: `تم إلغاء طلب البوفيه ${order.order_number} وإزالته من الفاتورة — السبب: ${why}`,
        after: { orderNumber: order.order_number, reason: why }
      });
    }
    await logFbOperation(db, {
      propertyId: pid,
      type: 'ORDER',
      reference: order.order_number,
      amount: -order.total_amount,
      descriptionAr: `إلغاء طلب بوفيه ${order.order_number} بقيمة ${order.total_amount} — السبب: ${why} — بواسطة ${req.user!.fullName}${cancelledPending > 0 ? ` — أُلغيت ${cancelledPending} دفعة معلقة كانت على الطلب` : ''}`,
      userId: req.user!.id
    });
    return { body: { ok: true, orderNumber: order.order_number, cancelledPendingPayments: cancelledPending } };
  });
  return;
});

opsRouter.post('/fb/waste', requireAuth, requirePermission('fb.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const { warehouseId, itemId, quantity, notes } = req.body || {};
  const mov = await withTransaction(async () =>
    await recordStockMovement(db, {
      propertyId: req.user!.propertyId,
      warehouseId: Number(warehouseId),
      itemId: Number(itemId),
      movementType: 'WASTE',
      quantity: strictQtyOrThrow(quantity),
      sourceModule: 'FB_WASTE',
      notes: notes || 'Kitchen waste',
      user: req.user!,
      postAccounting: true
    })
  );
  const item = await db.prepare('SELECT name_ar FROM inventory_items WHERE id = ?').get(Number(itemId)) as { name_ar: string } | undefined;
  await logFbOperation(db, {
    propertyId: req.user!.propertyId,
    type: 'WASTE',
    reference: mov.movementNumber,
    amount: mov.totalCost,
    descriptionAr: `هالك بوفيه: ${item?.name_ar || ''} — ${quantity} — تكلفة ${mov.totalCost}${notes ? ` — ${notes}` : ''}`,
    userId: req.user!.id
  });
  res.status(201).json(mov);
});

// ===== BUFFET STAFF ACCOUNTS (migration 012) =====
// A staff member orders from the buffet on account: pay-now closes the
// order at the till; pay-later accumulates on the staff account and is
// collected (cash) or deducted (payroll) at month end. Staff orders are
// ALWAYS separate from guest orders — buyer_type = 'STAFF' — so a staff
// balance can never be mixed into a guest folio or hotel collections.
opsRouter.get('/fb/staff', requireAuth, requirePermission('fb.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const employees = await db
    .prepare('SELECT id, employee_code, full_name, department, job_title, is_active FROM employees WHERE property_id = ? ORDER BY full_name')
    .all(pid) as Array<{ id: number; employee_code: string; full_name: string; department: string; job_title: string; is_active: number }>;
  // QA 2026-12-28 (perf): was staffBalance (2 queries) + orders +
  // lines + payments PER employee (304 statements / 271ms at 91
  // employees). Same values: balances are the staffBalance sums
  // grouped by employee; latest-20 orders/payments per employee via
  // ROW_NUMBER windows; item summaries built in JS as before
  // (GROUP_CONCAT is SQLite-only, NULL when an order has no lines).
  const empIds = employees.map((e) => e.id);
  const ph = empIds.map(() => '?').join(',');
  const totals = new Map<number, number>();
  const paidByEmp = new Map<number, number>();
  const ordersByEmp = new Map<number, Array<Record<string, unknown> & { id: number }>>();
  const paymentsByEmp = new Map<number, unknown[]>();
  if (empIds.length > 0) {
    const totRows = await db
      .prepare(
        `SELECT staff_employee_id, COALESCE(SUM(total_amount), 0) AS t FROM pos_orders
         WHERE property_id = ? AND buyer_type = 'STAFF' AND staff_employee_id IN (${ph})
           AND payment_status = 'CHARGED_TO_ROOM' GROUP BY staff_employee_id`
      )
      .all(pid, ...empIds) as Array<{ staff_employee_id: number; t: number }>;
    for (const r of totRows) totals.set(Number(r.staff_employee_id), Number(r.t || 0));
    const paidRows = await db
      .prepare(
        `SELECT employee_id, COALESCE(SUM(amount), 0) AS p FROM staff_buffet_payments
         WHERE property_id = ? AND employee_id IN (${ph}) GROUP BY employee_id`
      )
      .all(pid, ...empIds) as Array<{ employee_id: number; p: number }>;
    for (const r of paidRows) paidByEmp.set(Number(r.employee_id), Number(r.p || 0));
    const orderRows = await db
      .prepare(
        `SELECT * FROM (
           SELECT po.*, ROW_NUMBER() OVER (PARTITION BY po.staff_employee_id ORDER BY po.id DESC) AS qa_rn
           FROM pos_orders po
           WHERE po.property_id = ? AND po.buyer_type = 'STAFF' AND po.staff_employee_id IN (${ph})
             AND po.payment_status != 'VOIDED'
         ) ranked WHERE qa_rn <= 20 ORDER BY staff_employee_id, id DESC`
      )
      .all(pid, ...empIds) as Array<Record<string, unknown> & { id: number; staff_employee_id: number; qa_rn: number }>;
    const orderIds: number[] = [];
    for (const o of orderRows) {
      delete (o as Record<string, unknown>).qa_rn;
      orderIds.push(Number(o.id));
      const list = ordersByEmp.get(Number(o.staff_employee_id)) ?? [];
      list.push(o);
      ordersByEmp.set(Number(o.staff_employee_id), list);
    }
    if (orderIds.length > 0) {
      const orderLines: Array<{ pos_order_id: number; name_ar: string; quantity: number }> = [];
      for (let i = 0; i < orderIds.length; i += 4000) {
        const slice = orderIds.slice(i, i + 4000);
        orderLines.push(...await db
          .prepare(
            `SELECT pol.pos_order_id, mi.name_ar, pol.quantity FROM pos_order_lines pol
             JOIN menu_items mi ON mi.id = pol.menu_item_id
             WHERE pol.pos_order_id IN (${slice.map(() => '?').join(',')})
             ORDER BY pol.pos_order_id DESC, pol.id`
          )
          .all(...slice) as Array<{ pos_order_id: number; name_ar: string; quantity: number }>);
      }
      const linesByOrder = new Map<number, string>();
      for (const l of orderLines) {
        const piece = `${l.name_ar} × ${l.quantity}`;
        linesByOrder.set(l.pos_order_id, linesByOrder.has(l.pos_order_id) ? `${linesByOrder.get(l.pos_order_id)}، ${piece}` : piece);
      }
      for (const list of ordersByEmp.values()) {
        for (const o of list) o.items_summary = linesByOrder.get(o.id) ?? null;
      }
    }
    const payRows = await db
      .prepare(
        `SELECT * FROM (
           SELECT sbp.*, ROW_NUMBER() OVER (PARTITION BY sbp.employee_id ORDER BY sbp.id DESC) AS qa_rn
           FROM staff_buffet_payments sbp
           WHERE sbp.property_id = ? AND sbp.employee_id IN (${ph})
         ) ranked WHERE qa_rn <= 20 ORDER BY employee_id, id DESC`
      )
      .all(pid, ...empIds) as Array<Record<string, unknown> & { employee_id: number; qa_rn: number }>;
    for (const p of payRows) {
      delete (p as Record<string, unknown>).qa_rn;
      const list = paymentsByEmp.get(Number(p.employee_id)) ?? [];
      list.push(p);
      paymentsByEmp.set(Number(p.employee_id), list);
    }
  }
  const accounts = employees.map((e) => {
    const total = roundMoney(totals.get(e.id) ?? 0);
    const paid = roundMoney(paidByEmp.get(e.id) ?? 0);
    return {
      ...e,
      total,
      paid,
      remaining: roundMoney(total - paid),
      orders: ordersByEmp.get(e.id) ?? [],
      payments: paymentsByEmp.get(e.id) ?? []
    };
  });
  // QA28 roles: an operator (reception/buffet) needs the picker and the
  // balance to charge/collect — not every colleague's order/payment
  // history. Full history is fb.manage / accounting / HR only.
  const canStaffHistory = isManagerRole(req.user!) || (req.user!.permissions || []).some((p) => ['fb.manage', 'accounting.view', 'hr.view'].includes(p));
  res.json({ accounts: canStaffHistory ? accounts : accounts.map((a) => ({ ...a, orders: [], payments: [] })) });
});

// Collect a payment from a staff member against their buffet balance.
// Balanced journal: debit the cash box, credit Staff AR (STAFF_AR).
// If the payment clears the whole remaining balance, the employee's
// open on-account orders flip to SETTLED.
opsRouter.post('/fb/staff/:employeeId/pay', requireAuth, requirePermission('fb.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  if (await tryIdempotentReplay(req, res)) return;
  await runIdempotent(req, res, async (db: Db) => {
    const pid = req.user!.propertyId;
    const employeeId = Number(req.params.employeeId);
    const { amount, cashBoxId, containerId, notes, paymentMethod, orderId } = req.body || {};
    // Payment method as chosen in the Sof-style pay window (Kelany rule:
    // CASH = cash container, CARD = bank container, WALLET = wallet /
    // InstaPay container). Stored on the payment row; the journal posts
    // immediately, like every direct buffet collection.
    const method = ['CASH', 'CARD', 'WALLET'].includes(String(paymentMethod || '')) ? String(paymentMethod) : 'CASH';
    const emp = await db.prepare('SELECT id, full_name FROM employees WHERE id = ? AND property_id = ? AND is_active = true').get(employeeId, pid) as
      | { id: number; full_name: string }
      | undefined;
    if (!emp) throw new ReservationError('VALIDATION_ERROR', 'الموظف غير موجود — حدّث الصفحة وحاول تاني', 400);
    const bal = await (await staffBalance(db, pid, employeeId));
    // Enabled-currency collection (migration 092); amt is BASE.
    let fx = await resolvePosPaymentFx(db, pid, req.user!, req.body || {}, { dueBase: bal.remaining });
    let amt = fx.accountingAmount;
    if (amt > bal.remaining) throw new ReservationError('VALIDATION_ERROR', `المبلغ أكبر من متبقي الموظف (${bal.remaining} ${fx.baseCurrency})`, 400);
    // P1-3 (Track 2): pay ONE staff order, linked via pos_order_id.
    const payOrderId = orderId ? Number(orderId) : null;
    let payOrder: { id: number; order_number: string; total_amount: number; payment_status: string; staff_pay_status: string; is_archived: number } | undefined;
    if (payOrderId) {
      payOrder = await db.prepare(
        `SELECT id, order_number, total_amount, payment_status, staff_pay_status, is_archived FROM pos_orders
         WHERE id = ? AND property_id = ? AND buyer_type = 'STAFF' AND staff_employee_id = ?`
      ).get(payOrderId, pid, employeeId) as typeof payOrder;
      if (!payOrder) throw new ReservationError('VALIDATION_ERROR', 'الطلب غير موجود على حساب هذا الموظف', 400);
      if (payOrder.payment_status === 'VOIDED') {
        throw new ReservationError('ORDER_VOIDED', 'هذا الطلب ملغى ولا يمكن الدفع عليه', 409);
      }
      if (payOrder.staff_pay_status !== 'ON_ACCOUNT' || payOrder.is_archived) {
        throw new ReservationError('ORDER_ARCHIVED', 'هذا الطلب مؤرشف (مُسدد) ولا يمكن الدفع عليه', 409);
      }
      const linkedPaid = await db.prepare(
        `SELECT COALESCE(SUM(amount), 0) AS t FROM staff_buffet_payments WHERE pos_order_id = ? AND property_id = ?`
      ).get(payOrderId, pid) as { t: number };
      const orderRemaining = roundMoney(Number(payOrder.total_amount || 0) - Number(linkedPaid.t || 0));
      fx = settlePosFx(fx, fx.baseCurrency, fx.tenderedAmount, orderRemaining);
      amt = fx.accountingAmount;
      if (amt > orderRemaining) {
        throw new ReservationError(
          'PAYMENT_EXCEEDS_REMAINING',
          `المبلغ ${amt} أكبر من المتبقي على الطلب ${payOrder.order_number} (${orderRemaining}) — لا يمكن تحصيل أكثر من المتبقي`,
          409
        );
      }
    }

    // Buffet flow: the collection lands in the FB box's portion of
    // the picked container (migration 023).
    const fbBoxId = await getBoxIdByDepartment(db, pid, 'FB');
    const target = await resolveCashTarget(db, pid, { containerId, cashBoxId: fbBoxId ?? cashBoxId });
    if (!target) throw new ReservationError('VALIDATION_ERROR', 'اختر الحاوية أولاً — الدفع بيتم من حاوية.', 400);
    const cb = target.box;
    const container = target.container;
    const cashName = container ? container.name_ar : cb.name_ar;
    assertPosContainerCurrency(target, fx);

    const je = await postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'FB_STAFF',
      referenceNumber: `STFPAY-${employeeId}-${Date.now()}`,
      description: fx.currency !== fx.baseCurrency ? `تحصيل بوفيه من الموظف ${emp.full_name} — ${posFxLabelAr(fx)}` : `تحصيل بوفيه من الموظف ${emp.full_name}`,
      createdBy: req.user!.id,
      lines: [
        { accountId: target.cashAccountId, debit: amt, credit: 0, description: `تحصيل بوفيه — ${emp.full_name}`, partyType: 'EMPLOYEE', partyId: employeeId },
        { accountId: await getAccountIdByRole(db, pid, 'STAFF_AR'), debit: 0, credit: amt, description: `تحصيل بوفيه — ${emp.full_name}`, partyType: 'EMPLOYEE', partyId: employeeId }
      ]
    });
    if (container) {
      await applyContainerDelta(db, pid, container, fx.originalAmount, {
        txType: 'DEPOSIT', boxTxType: 'RECEIPT',
        description: fx.currency !== fx.baseCurrency ? `تحصيل بوفيه موظف ${emp.full_name} — ${posFxLabelAr(fx)}` : `تحصيل بوفيه موظف ${emp.full_name}`,
        journalEntryId: je.id, boxId: cb.id, userId: req.user!.id,
        referenceType: 'STAFF_BUFFET', referenceId: String(employeeId),
        fxRate: fx.currency !== fx.baseCurrency ? fx.exchangeRate : null,
        fxSource: fx.exchangeRateSource, amountConverted: amt
      });
    } else {
      const newBal = roundMoney(cb.current_balance + fx.originalAmount);
      await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, cb.id);
      await db.prepare(
        `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, reference_type, reference_id, description, journal_entry_id, created_by)
         VALUES (?, ?, 'RECEIPT', ?, ?, ?, 'STAFF_BUFFET', ?, ?, ?, ?)`
      ).run(pid, cb.id, fx.originalAmount, fx.originalAmount, newBal, String(employeeId), `تحصيل بوفيه موظف ${emp.full_name}`, je.id, req.user!.id);
    }
    const fxCols = posFxColumns(fx);
    await db.prepare(
      `INSERT INTO staff_buffet_payments (property_id, employee_id, amount, payment_method, cash_box_id, container_id, journal_entry_id, notes, created_by, pos_order_id,
        pay_currency, pay_original_amount, pay_exchange_rate, pay_exchange_rate_source, pay_exchange_rate_at, pay_exchange_rate_stale, pay_manual_rate_override)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(pid, employeeId, amt, method, cb.id, container ? container.id : null, je.id, notes || '', req.user!.id, payOrderId,
      fxCols.pay_currency, fxCols.pay_original_amount, fxCols.pay_exchange_rate, fxCols.pay_exchange_rate_source,
      fxCols.pay_exchange_rate_at, fxCols.pay_exchange_rate_stale, fxCols.pay_manual_rate_override);

    const after = await (await staffBalance(db, pid, employeeId));
    // Auto-archive: when the payment clears the whole remaining
    // balance, the employee's open on-account orders flip to SETTLED
    // AND move to the archive — no manual archive step. A distinct
    // Arabic audit entry records the auto-close.
    // Per-order pay (P1-3): settling one order archives only it.
    let orderSettled = false;
    if (payOrderId && payOrder) {
      const linkedPaidAfter = await db.prepare(
        `SELECT COALESCE(SUM(amount), 0) AS t FROM staff_buffet_payments WHERE pos_order_id = ? AND property_id = ?`
      ).get(payOrderId, pid) as { t: number };
      if (roundMoney(Number(linkedPaidAfter.t || 0)) >= roundMoney(Number(payOrder.total_amount || 0))) {
        await db.prepare(
          `UPDATE pos_orders SET staff_pay_status = 'SETTLED', is_archived = true, archived_at = ? WHERE id = ?`
        ).run(new Date().toISOString(), payOrderId);
        orderSettled = true;
      }
    }
    const staffClosed = !payOrderId && after.remaining <= 0;
    if (staffClosed) {
      await db.prepare(
        `UPDATE pos_orders SET staff_pay_status = 'SETTLED', is_archived = true, archived_at = ?
         WHERE property_id = ? AND buyer_type = 'STAFF' AND staff_employee_id = ? AND staff_pay_status = 'ON_ACCOUNT'`
      ).run(new Date().toISOString(), pid, employeeId);
      await writeArabicAuditLog(db, {
        propertyId: pid,
        userId: req.user!.id,
        username: req.user!.username,
        action: 'STAFF_CARD_AUTO_CLOSED',
        entityType: 'EMPLOYEE',
        entityId: employeeId,
        entityLabel: emp.full_name,
        messageAr: `تم إغلاق حساب البوفيه للموظف ${emp.full_name} تلقائياً بعد اكتمال السداد ونقله إلى الأرشيف`,
        after: { amount: amt, remaining: after.remaining }
      });
    }
    await logFbOperation(db, {
      propertyId: pid,
      type: 'STAFF_PAYMENT',
      reference: `EMP-${employeeId}`,
      amount: amt,
      descriptionAr: staffClosed
        ? `تحصيل بوفيه ${amt} من الموظف ${emp.full_name} إلى ${cashName} — تم سداد الحساب بالكامل وإغلاقه تلقائياً`
        : `تحصيل بوفيه ${amt} من الموظف ${emp.full_name} إلى ${cashName} — المتبقي عليه ${after.remaining}`,
      userId: req.user!.id
    });
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'STAFF_BUFFET_PAYMENT',
      entityType: 'EMPLOYEE',
      entityId: employeeId,
      entityLabel: emp.full_name,
      messageAr: staffClosed
        ? `تم تحصيل ${amt} من حساب البوفيه للموظف ${emp.full_name} — تم سداد الحساب بالكامل وإغلاقه تلقائياً`
        : `تم تحصيل ${amt} من حساب البوفيه للموظف ${emp.full_name} — المتبقي ${after.remaining}`,
      after: { amount: amt, remaining: after.remaining, closed: staffClosed }
    });
    return { body: { ok: true, remaining: after.remaining, closed: staffClosed, orderSettled, journalEntryId: je.id, payment: payFxResponse(fx) } };
  });
  return;
});

// Month-end settlement: one action collects/deducts the WHOLE remaining
// balance of one staff member (or every staff member with a balance).
// CASH = the employee pays now into a cash box (default: Buffet Wallet
// CB-FB). PAYROLL = deducted from salary: debit Salaries Payable
// (SALARY_PAYABLE), credit Staff AR — no cash moves. One balanced
// journal entry per employee, one settlement row per employee.
opsRouter.post('/fb/staff/settle', requireAuth, requirePermission('fb.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db): Promise<{ statusCode?: number; body: any }> => {
    const pid = req.user!.propertyId;
    const { employeeId, mode, cashBoxId, containerId, periodStart, periodEnd } = req.body || {};
    const settleMode = mode === 'PAYROLL' ? 'PAYROLL' : 'CASH';
    const start = periodStart || formatDateISO().slice(0, 7) + '-01';
    const end = periodEnd || formatDateISO();

    let targets: Array<{ id: number; full_name: string }>;
    if (employeeId) {
      const emp = await db.prepare('SELECT id, full_name FROM employees WHERE id = ? AND property_id = ? AND is_active = true').get(Number(employeeId), pid) as
        | { id: number; full_name: string }
        | undefined;
      if (!emp) throw new ReservationError('VALIDATION_ERROR', 'الموظف غير موجود — حدّث الصفحة وحاول تاني', 400);
      targets = [emp];
    } else {
      targets = await db.prepare('SELECT id, full_name FROM employees WHERE property_id = ? AND is_active = true ORDER BY full_name').all(pid) as Array<{
        id: number;
        full_name: string;
      }>;
    }

    if (settleMode === 'PAYROLL' && !isManagerRole(req.user!)) {
      const items: Array<{employeeId:number;name:string;amount:number}> = [];
      for (const emp of targets) { const bal = await staffBalance(db, pid, emp.id); if (bal.remaining > 0) items.push({employeeId: emp.id, name: emp.full_name, amount: bal.remaining}); }
      if (items.length === 0) return { body: { ok: true, settled: [], totalSettled: 0 } };
      const total = roundMoney(items.reduce((x,i)=>x+i.amount,0));
      const dup = await db.prepare(`SELECT id FROM approval_requests WHERE property_id=? AND operation_type='FB_STAFF_PAYROLL_SETTLE' AND status='PENDING_APPROVAL' AND entity_id=?`).get(pid, items.map(i=>i.employeeId).join(','));
      if (dup) throw new ReservationError('APPROVAL_PENDING', 'يوجد طلب اعتماد معلّق بالفعل لتسوية بوفيه هؤلاء الموظفين من الراتب — انتظر قرار المدير', 409);
      const approval = await createApprovalRequest(db, {
        propertyId: pid, operationType: 'FB_STAFF_PAYROLL_SETTLE', entityType: 'STAFF_BUFFET', entityId: items.map(i=>i.employeeId).join(','),
        amount: total, currency: await getBaseCurrency(db, pid),
        reason: `خصم بوفيه من رواتب ${items.length} موظف بقيمة ${total} — يحتاج اعتماد المدير`,
        payload: { items, periodStart: start, periodEnd: end }, requestedBy: req.user!.id
      });
      return { statusCode: 202, body: { ok: true, pendingApproval: true, approvalRequestId: approval.id, requestNumber: approval.requestNumber, totalSettled: 0, message: 'أُرسل طلب خصم البوفيه من الراتب لاعتماد المدير — لم يُخصم شيء بعد' } };
    }
    // The user picks a CONTAINER for cash settlement; the box is the
    // BUFFET box (migration 023) — the settlement collects buffet
    // money, so it lands in the FB portion of the container.
    let cashTarget: ResolvedCashTarget | null = null;
    if (settleMode === 'CASH') {
      const cbId = await getBoxIdByDepartment(db, pid, 'FB') ?? (cashBoxId ? Number(cashBoxId) : null);
      cashTarget = await resolveCashTarget(db, pid, { containerId, cashBoxId: cbId });
      if (!cashTarget) throw new ReservationError('VALIDATION_ERROR', 'اختر الحاوية أولاً لإتمام التسوية النقدية.', 400);
      if (cashTarget.container) await assertContainerCurrency(db, pid, cashTarget.container, await getBaseCurrency(db, pid));
      else await assertCashBoxBaseCurrency(db, pid, cashTarget.box);
    }
    const cashBox = cashTarget?.box;
    const cashContainer = cashTarget?.container ?? null;

    const settled: Array<{ employeeId: number; name: string; amount: number; closed?: boolean }> = [];
    for (const emp of targets) {
      const bal = await (await staffBalance(db, pid, emp.id));
      if (bal.remaining <= 0) continue;
      const amt = bal.remaining;
      const debitAccountId = settleMode === 'CASH' ? cashTarget!.cashAccountId : await getAccountIdByRole(db, pid, 'SALARY_PAYABLE');
      const je = await postJournalEntry(db, {
        propertyId: pid,
        entryDate: formatDateISO(),
        sourceModule: 'FB_STAFF',
        referenceNumber: `STFSET-${emp.id}-${Date.now()}`,
        description:
          settleMode === 'CASH'
            ? `تسوية نهاية شهر — تحصيل بوفيه من الموظف ${emp.full_name} نقداً`
            : `تسوية نهاية شهر — خصم بوفيه من راتب الموظف ${emp.full_name}`,
        createdBy: req.user!.id,
        lines: [
          { accountId: debitAccountId, debit: amt, credit: 0, description: `تسوية بوفيه — ${emp.full_name}`, partyType: 'EMPLOYEE', partyId: emp.id },
          { accountId: await getAccountIdByRole(db, pid, 'STAFF_AR'), debit: 0, credit: amt, description: `تسوية بوفيه — ${emp.full_name}`, partyType: 'EMPLOYEE', partyId: emp.id }
        ]
      });
      if (settleMode === 'CASH') {
        if (cashContainer) {
          await applyContainerDelta(db, pid, cashContainer, amt, {
            txType: 'DEPOSIT', boxTxType: 'RECEIPT',
            description: `تسوية بوفيه موظف ${emp.full_name}`,
            journalEntryId: je.id, boxId: cashBox!.id, userId: req.user!.id,
            referenceType: 'STAFF_SETTLEMENT', referenceId: String(emp.id)
          });
        } else {
          const newBal = roundMoney(cashBox!.current_balance + amt);
          await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, cashBox!.id);
          cashBox!.current_balance = newBal;
          await db.prepare(
            `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, reference_type, reference_id, description, journal_entry_id, created_by)
             VALUES (?, ?, 'RECEIPT', ?, ?, ?, 'STAFF_SETTLEMENT', ?, ?, ?, ?)`
          ).run(pid, cashBox!.id, amt, amt, newBal, String(emp.id), `تسوية بوفيه موظف ${emp.full_name}`, je.id, req.user!.id);
        }
      }
      const setRes = await db
        .prepare(
          `INSERT INTO staff_buffet_settlements (property_id, employee_id, period_start, period_end, total_amount, settlement_mode, journal_entry_id, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(pid, emp.id, start, end, amt, settleMode, je.id, req.user!.id);
      await db.prepare(
        `INSERT INTO staff_buffet_payments (property_id, employee_id, amount, payment_method, cash_box_id, container_id, settlement_id, journal_entry_id, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        pid,
        emp.id,
        amt,
        settleMode === 'CASH' ? 'CASH' : 'PAYROLL',
        settleMode === 'CASH' ? cashBox!.id : null,
        settleMode === 'CASH' ? (cashContainer ? cashContainer.id : null) : null,
        Number(setRes.lastInsertRowid),
        je.id,
        settleMode === 'CASH' ? 'تسوية نهاية شهر — تحصيل نقدي' : 'تسوية نهاية شهر — خصم من الراتب',
        req.user!.id
      );
      // Auto-archive: a settled staff account's orders move to the
      // archive with it — no manual archive step.
      await db.prepare(
        `UPDATE pos_orders SET staff_pay_status = 'SETTLED', is_archived = true, archived_at = ?
         WHERE property_id = ? AND buyer_type = 'STAFF' AND staff_employee_id = ? AND staff_pay_status = 'ON_ACCOUNT'`
      ).run(new Date().toISOString(), pid, emp.id);
      await writeArabicAuditLog(db, {
        propertyId: pid,
        userId: req.user!.id,
        username: req.user!.username,
        action: 'STAFF_CARD_AUTO_CLOSED',
        entityType: 'EMPLOYEE',
        entityId: emp.id,
        entityLabel: emp.full_name,
        messageAr: `تم إغلاق حساب البوفيه للموظف ${emp.full_name} تلقائياً بعد تسوية نهاية الشهر ونقله إلى الأرشيف`,
        after: { amount: amt, mode: settleMode }
      });
      await logFbOperation(db, {
        propertyId: pid,
        type: 'STAFF_SETTLEMENT',
        reference: `STFSET-${emp.id}`,
        amount: amt,
        descriptionAr:
          settleMode === 'CASH'
            ? `تسوية نهاية شهر: تحصيل ${amt} بوفيه من الموظف ${emp.full_name} نقداً إلى ${cashBox!.name_ar}`
            : `تسوية نهاية شهر: خصم ${amt} بوفيه من راتب الموظف ${emp.full_name}`,
        userId: req.user!.id
      });
      await writeArabicAuditLog(db, {
        propertyId: pid,
        userId: req.user!.id,
        username: req.user!.username,
        action: 'STAFF_BUFFET_SETTLEMENT',
        entityType: 'EMPLOYEE',
        entityId: emp.id,
        entityLabel: emp.full_name,
        messageAr:
          settleMode === 'CASH'
            ? `تمت تسوية نهاية الشهر: تحصيل ${amt} بوفيه من الموظف ${emp.full_name} نقداً`
            : `تمت تسوية نهاية الشهر: خصم ${amt} بوفيه من راتب الموظف ${emp.full_name}`,
        after: { amount: amt, mode: settleMode }
      });
      settled.push({ employeeId: emp.id, name: emp.full_name, amount: amt, closed: true });
    }
    return { body: { ok: true, settled, totalSettled: roundMoney(settled.reduce((s, x) => s + x.amount, 0)) } };
  });
  return;
});

// ===== BUFFET TREASURY — MONEY KEPT SEPARATE =====
// The Buffet Wallet (CB-FB) and the Hotel Treasury (CB-MAIN) are shown
// with their own balances, and the two "due" numbers are NEVER lumped:
// - buffetDue = staff on-account remaining + open ROOM_CHARGE buffet
//   orders (food charged to folios, not yet collected) + open
//   credit-customer cards' remaining (migration 013). Buffet only.
// - hotelDue = total folio balance due across ALL bookings (rooms +
//   services + buffet). The whole hotel's collections.
// A settlement moves money from the Buffet Wallet to the Hotel Treasury
// (balanced journal, both boxes updated, recorded in fb_settlements and
// in the operations log). It creates no money and destroys none.
opsRouter.get('/fb/treasury', requireAuth, requirePermission('fb.manage', 'accounting.view', 'cash.view', 'owner_reports.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const box = async (code: string) =>
    await db.prepare('SELECT * FROM cash_boxes WHERE property_id = ? AND code = ?').get(pid, code) as
      | { id: number; code: string; name_ar: string; current_balance: number; currency: string }
      | undefined;
  const buffetWallet = await box('CB-FB');
  const hotelTreasury = await box('CB-MAIN');

  const staffDue = await db
    .prepare(
      `SELECT COALESCE(SUM(po.total_amount), 0) - COALESCE((SELECT SUM(amount) FROM staff_buffet_payments WHERE property_id = ?), 0) AS due
       FROM pos_orders po WHERE po.property_id = ? AND po.buyer_type = 'STAFF' AND po.payment_status = 'CHARGED_TO_ROOM'`
    )
    .get(pid, pid) as { due: number };
  // Same cap as the manager view: open buffet orders, but never more
  // than the folio's unpaid balance per booking — a fully-paid folio
  // contributes 0 here without anyone archiving the card.
  // QA 2026-12-27 (perf): one summaries pass for ALL bookings feeds
  // both the buffet cap below and hotelDue further down (was two
  // overlapping passes: buffet subset + every booking).
  const bookingIds = await db.prepare('SELECT id, currency FROM bookings WHERE property_id = ?').all(pid) as Array<{ id: number; currency: string }>;
  const hotelFins = await getBookingFinancialSummaries(db, bookingIds.map((b) => b.id));
  const openRoomBuffet = await openRoomBuffetDue(db, pid, hotelFins);
  // Credit customers (migration 013): open cards' remaining — real now,
  // not 0. Buffet-only, shown separately from guest and staff due.
  const creditDue = await creditDueTotal(db, pid);
  const buffetDue = roundMoney(Math.max(0, Number(staffDue.due || 0)) + openRoomBuffet.due + creditDue);

  // Hotel collections due: every booking's folio balance due, summed.
  // Computed booking by booking with the same summary the Reservations
  // page uses, so the two numbers can never disagree. Each booking's
  // due is in ITS currency, so it is converted to the base currency
  // at the latest stored rate before summing — adding a USD due 1:1
  // to EGP dues is the screenshot bug at hotel level. A booking in a
  // currency with NO stored rate is EXCLUDED from hotelDue and listed
  // in fxUnconvertedCurrencies, so the UI warns instead of showing a
  // wrong total. hotelDue stays the OFFICIAL (approved-only) total:
  // it is the hotel's unconfirmed receivable, and the pending total is
  // already reported separately on this page (openRoomBuffetDue's
  // pending is not part of it; see the buffet due split below).
  const baseCurrency = await getBaseCurrency(db, pid);
  // hotelFins/bookingIds computed above (shared with the buffet cap).
  const hotelDueItems = bookingIds.map((b) => ({
    amount: Math.max(0, hotelFins.get(Number(b.id))?.balanceDue ?? 0),
    currency: String(b.currency || baseCurrency)
  }));
  const { total: hotelDue, unconvertedCurrencies: hotelDueFxUnconverted } = await sumInBaseCurrency(
    db,
    pid,
    hotelDueItems
  );
  const fxUnconvertedCurrencies = [...new Set([...openRoomBuffet.fxUnconvertedCurrencies, ...hotelDueFxUnconverted])].sort();

  const canTreasury = req.user!.permissions.some((x:string)=>['cash.view','accounting.view','fb.manage','owner_reports.view'].includes(x)) || isManagerRole(req.user!);
  const settlements = canTreasury ? await db
    .prepare(
      `SELECT fs.*, cb1.name_ar AS from_name_ar, cb2.name_ar AS to_name_ar
       FROM fb_settlements fs
       JOIN cash_boxes cb1 ON cb1.id = fs.from_box_id
       JOIN cash_boxes cb2 ON cb2.id = fs.to_box_id
       WHERE fs.property_id = ? ORDER BY fs.id DESC LIMIT 20`
    )
    .all(pid) : [];
  const todayIso = formatDateISO();
  const tomorrowIso = new Date(new Date(`${todayIso}T00:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10);
  res.json({
    currencyFlowToday: await fbCurrencyFlow(db, pid, todayIso, tomorrowIso),
    buffetWallet: buffetWallet ? { id: buffetWallet.id, code: buffetWallet.code, nameAr: buffetWallet.name_ar, balance: buffetWallet.current_balance, currency: buffetWallet.currency } : null,
    hotelTreasury: canTreasury && hotelTreasury ? { id: hotelTreasury.id, code: hotelTreasury.code, nameAr: hotelTreasury.name_ar, balance: hotelTreasury.current_balance, currency: hotelTreasury.currency } : null,
    buffetDue,
    staffDue: roundMoney(Math.max(0, Number(staffDue.due || 0))),
    openRoomBuffet: roundMoney(openRoomBuffet.due),
    creditDue,
    hotelDue: canTreasury ? hotelDue : null,
    // Currencies with no stored FX rate: their dues were EXCLUDED from
    // hotelDue / capped buffet figures above — warn in the UI, never
    // show them converted 1:1.
    fxUnconvertedCurrencies,
    settlements
  });
});

opsRouter.post('/fb/settlement', requireAuth, requirePermission('fb.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db) => {
    const pid = req.user!.propertyId;
    const { fromBoxId, toBoxId, amount, notes } = req.body || {};
    const fbBox = await db.prepare("SELECT id FROM cash_boxes WHERE property_id = ? AND code = 'CB-FB'").get(pid) as { id: number } | undefined;
    const mainBox = await db.prepare("SELECT id FROM cash_boxes WHERE property_id = ? AND code = 'CB-MAIN'").get(pid) as { id: number } | undefined;
    const fromId = fbBox?.id; const toId = mainBox?.id;
    if ((fromBoxId && Number(fromBoxId) !== Number(fromId)) || (toBoxId && Number(toBoxId) !== Number(toId))) {
      throw new ReservationError('SETTLEMENT_BOX_FORBIDDEN', 'تسوية البوفيه من خزنة البوفيه إلى خزينة الفندق الرئيسية فقط — لا يمكن اختيار خزنة أخرى', 403);
    }
    const amt = strictMoneyOrThrow(amount, 'المبلغ');
    if (amt <= 0 || !fromId || !toId) {
      throw new ReservationError('VALIDATION_ERROR', 'أدخل مبلغ تسوية أكبر من صفر — التسوية من خزنة البوفيه إلى الخزينة الرئيسية', 400);
    }
    const fromBox = await db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(Number(fromId), pid) as
      | { id: number; account_id: number; current_balance: number; name_ar: string; currency: string }
      | undefined;
    const toBox = await db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(Number(toId), pid) as
      | { id: number; account_id: number; current_balance: number; name_ar: string; currency: string }
      | undefined;
    if (!fromBox || !toBox) throw new ReservationError('VALIDATION_ERROR', 'الخزنة غير موجودة — راجع إعدادات الخزائن', 400);
    if (fromBox.currency !== toBox.currency) {
      throw new ReservationError(
        'CURRENCY_MISMATCH',
        `لا يمكن التحويل بين عملتين مختلفتين: ${fromBox.name_ar} (${fromBox.currency}) و ${toBox.name_ar} (${toBox.currency})`,
        409
      );
    }
    if (fromBox.current_balance < amt) {
      throw new ReservationError('INSUFFICIENT_CASH', `الرصيد في ${fromBox.name_ar} غير كافٍ (${fromBox.current_balance})`, 409);
    }
    const je = await postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'FB_SETTLEMENT',
      description: `تسوية بوفيه: تحويل ${amt} من ${fromBox.name_ar} إلى ${toBox.name_ar}${notes ? ` — ${notes}` : ''}`,
      createdBy: req.user!.id,
      lines: [
        { accountId: toBox.account_id, debit: amt, credit: 0 },
        { accountId: fromBox.account_id, debit: 0, credit: amt }
      ]
    });
    // Migration 023: a box-to-box transfer must allocate to
    // (container, box) PORTIONS, or the box totals drift from the sum
    // of their portions. The money leaves the FROM box's default
    // container in the FROM box's portion and lands in the TO box's
    // default container in the TO box's portion — the same two GL
    // accounts the journal above moves between (fromBox.account_id is
    // the from-container's account, toBox.account_id the
    // to-container's), so JE and portions agree. When both boxes
    // share one container (e.g. FD→FB on the shared cash pot) the
    // money simply moves between that container's portions and its
    // total is unchanged. applyContainerDelta maintains each box's
    // current_balance and writes the TRANSFER_OUT / TRANSFER_IN box
    // transactions, so no direct box update is done here.
    const fromContainer = await getDefaultContainerForBox(db, pid, fromBox.id);
    const toContainer = await getDefaultContainerForBox(db, pid, toBox.id);
    if (!fromContainer || !toContainer) {
      throw new ReservationError(
        'CASH_CONTAINER_MISSING',
        `لا يمكن إتمام التسوية: ${!fromContainer ? fromBox.name_ar : toBox.name_ar} بلا حاوية — أنشئ حاوية للخزينة أولاً`,
        409
      );
    }
    const fromPortion = await getPortionBalance(db, pid, fromContainer.id, fromBox.id);
    if (fromPortion < amt) {
      throw new ReservationError(
        'INSUFFICIENT_CASH',
        `الرصيد في ${fromContainer.name_ar} بخزنة ${fromBox.name_ar} غير كافٍ للتسوية (${fromPortion} — والخزينة كلها ${fromBox.current_balance})`,
        409
      );
    }
    await applyContainerDelta(db, pid, fromContainer, -amt, {
      txType: 'TRANSFER_OUT', boxTxType: 'TRANSFER_OUT',
      description: `تسوية بوفيه إلى ${toBox.name_ar}`,
      journalEntryId: je.id, boxId: fromBox.id, counterContainerId: toContainer.id, userId: req.user!.id,
      referenceType: 'FB_SETTLEMENT', referenceId: ''
    });
    await applyContainerDelta(db, pid, toContainer, amt, {
      txType: 'TRANSFER_IN', boxTxType: 'TRANSFER_IN',
      description: `تسوية بوفيه من ${fromBox.name_ar}`,
      journalEntryId: je.id, boxId: toBox.id, counterContainerId: fromContainer.id, userId: req.user!.id,
      referenceType: 'FB_SETTLEMENT', referenceId: ''
    });
    const newFrom = roundMoney((await db.prepare('SELECT current_balance FROM cash_boxes WHERE id = ?').get(fromBox.id) as { current_balance: number }).current_balance);
    const newTo = roundMoney((await db.prepare('SELECT current_balance FROM cash_boxes WHERE id = ?').get(toBox.id) as { current_balance: number }).current_balance);
    const setNum = await nextSequenceNumber(db, 'fb_settlements', 'settlement_number', 'FBSET', pid);
    await db.prepare(
      `INSERT INTO fb_settlements (property_id, settlement_number, from_box_id, to_box_id, amount, journal_entry_id, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(pid, setNum, fromBox.id, toBox.id, amt, je.id, notes || '', req.user!.id);
    await logFbOperation(db, {
      propertyId: pid,
      type: 'BUFFET_SETTLEMENT',
      reference: setNum,
      amount: amt,
      descriptionAr: `تسوية بوفيه ${setNum}: تحويل ${amt} من ${fromBox.name_ar} إلى ${toBox.name_ar}`,
      userId: req.user!.id
    });
    return { body: { ok: true, settlementNumber: setNum, fromBalance: newFrom, toBalance: newTo, journalEntryId: je.id } };
  });
  return;
});

// ===== BUFFET OPERATIONS LOG =====
opsRouter.get('/fb/log', requireAuth, requirePermission('fb.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const rows = await db
    .prepare(
      `SELECT l.*, u.full_name AS employee_name
       FROM fb_operations_log l
       LEFT JOIN users u ON u.id = l.employee_id
       WHERE l.property_id = ? ORDER BY l.id DESC LIMIT 100`
    )
    .all(req.user!.propertyId);
  res.json({ log: rows });
});

// ===== BUFFET MANAGER VIEW (one daily screen) =====
// Today's sales + profit, buffet due split into guests / staff /
// credit customers, low-stock alerts, a ready purchase list built from
// low-stock items, best/least sellers, profit per item and today's waste.
opsRouter.get('/fb/manager', requireAuth, requirePermission('fb.manage', 'accounting.view', 'owner_reports.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  // P1-6 (Track 2): date range, not today-only. ?date= for one day,
  // ?from=&to= for a range (capped at 31 days); default is today.
  const today = formatDateISO();
  const q = req.query as Record<string, unknown>;
  let from = String(q.from || q.date || today);
  let to = String(q.to || from);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) from = today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(to)) to = from;
  if (to < from) to = from;
  const rangeDays = Math.round((new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / 86400000) + 1;
  if (rangeDays > 31) {
    to = new Date(new Date(`${from}T00:00:00Z`).getTime() + 30 * 86400000).toISOString().slice(0, 10);
  }
  const periodDays = Math.round((new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / 86400000) + 1;
  const prevTo = new Date(new Date(`${from}T00:00:00Z`).getTime() - 86400000).toISOString().slice(0, 10);
  const prevFrom = new Date(new Date(`${from}T00:00:00Z`).getTime() - periodDays * 86400000).toISOString().slice(0, 10);
  const toExclusive = new Date(new Date(`${to}T00:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10);

  const todayOrders = await db
    .prepare(
      `SELECT * FROM pos_orders WHERE property_id = ? AND created_at >= ? AND created_at < ? AND payment_status != 'VOIDED'`
    )
    .all(pid, from, toExclusive) as Array<{
    id: number;
    buyer_type: string;
    order_type: string;
    is_archived: number;
    subtotal: number;
    discount_amount: number;
    tax_amount: number;
    total_amount: number;
    total_cost: number;
  }>;
  const prevOrders = await db
    .prepare(
      `SELECT COALESCE(SUM(total_amount - tax_amount), 0) AS sales, COALESCE(SUM(total_amount - tax_amount - total_cost), 0) AS profit, COUNT(*) AS n
       FROM pos_orders WHERE property_id = ? AND created_at >= ? AND created_at < ? AND payment_status != 'VOIDED'`
    )
    .get(pid, prevFrom, from) as { sales: number; profit: number; n: number };
  // Per-method cash flow for the period (P1-6): recorded buffet
  // collections by method — folio per-order payments + credit
  // collections + staff collections. APPROVED and PENDING both count
  // as "recorded in the period" (the amounts are the cashier's
  // collections; approval status lives on the payment itself).
  const methodFlow: Record<string, number> = { cash: 0, card: 0, wallet: 0, payroll: 0, other: 0 };
  const addFlow = (rows: Array<{ m: string; t: number }>) => {
    for (const r of rows) {
      const m = String(r.m || '').toUpperCase();
      if (m === 'CASH') methodFlow.cash = roundMoney(methodFlow.cash + Number(r.t || 0));
      else if (m === 'CARD' || m === 'BANK_TRANSFER') methodFlow.card = roundMoney(methodFlow.card + Number(r.t || 0));
      else if (m === 'WALLET') methodFlow.wallet = roundMoney(methodFlow.wallet + Number(r.t || 0));
      else if (m === 'PAYROLL') methodFlow.payroll = roundMoney(methodFlow.payroll + Number(r.t || 0));
      else methodFlow.other = roundMoney(methodFlow.other + Number(r.t || 0));
    }
  };
  addFlow(await db.prepare(
    `SELECT payment_method AS m, COALESCE(SUM(amount), 0) AS t FROM payments
     WHERE property_id = ? AND pos_order_id IS NOT NULL AND direction = 'INBOUND' AND status IN ('APPROVED', 'PENDING_APPROVAL')
       AND created_at >= ? AND created_at < ? GROUP BY payment_method`
  ).all(pid, from, toExclusive) as Array<{ m: string; t: number }>);
  addFlow(await db.prepare(
    `SELECT payment_method AS m, COALESCE(SUM(amount), 0) AS t FROM fb_credit_payments
     WHERE property_id = ? AND created_at >= ? AND created_at < ? GROUP BY payment_method`
  ).all(pid, from, toExclusive) as Array<{ m: string; t: number }>);
  addFlow(await db.prepare(
    `SELECT payment_method AS m, COALESCE(SUM(amount), 0) AS t FROM staff_buffet_payments
     WHERE property_id = ? AND created_at >= ? AND created_at < ? GROUP BY payment_method`
  ).all(pid, from, toExclusive) as Array<{ m: string; t: number }>);
  // Sales and profit are both NET of VAT: total_amount includes tax,
  // and the tax collected is a liability, not revenue. (Profit was
  // already computed net of tax; sales was not, so sales − cost did
  // not equal the profit shown — a manager reading the three numbers
  // together would see them disagree.)
  const sales = roundMoney(todayOrders.reduce((s, o) => s + Number(o.total_amount || 0) - Number(o.tax_amount || 0), 0));
  const cost = roundMoney(todayOrders.reduce((s, o) => s + Number(o.total_cost || 0), 0));
  const profit = roundMoney(sales - cost);
  const discounts = roundMoney(todayOrders.reduce((s, o) => s + Number(o.discount_amount || 0), 0));

  // Due split — buffet only, never lumped with hotel collections:
  // guests = open ROOM_CHARGE buffet orders CAPPED per booking at the
  // folio's unpaid balance (openRoomBuffetDue) — when the guest pays
  // the whole invoice the buffet remaining drops to 0 on its own;
  // staff = on-account remaining; credit = open credit-customer
  // cards' remaining (migration 013 — real now: orders on credit
  // cards minus what those customers already paid).
  const guestDue = await openRoomBuffetDue(db, pid);
  const staffDueRow = await db
    .prepare(
      `SELECT COALESCE(SUM(po.total_amount), 0) - COALESCE((SELECT SUM(amount) FROM staff_buffet_payments WHERE property_id = ?), 0) AS due
       FROM pos_orders po WHERE po.property_id = ? AND po.buyer_type = 'STAFF' AND po.payment_status = 'CHARGED_TO_ROOM'`
    )
    .get(pid, pid) as { due: number };
  const staffDue = roundMoney(Math.max(0, Number(staffDueRow.due || 0)));
  const creditDue = await creditDueTotal(db, pid);

  // Low stock per item AND per location (an item can be fine in the
  // store but empty in the fridge — the manager sees both).
  const lowStock = await db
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
    .all(pid) as Array<{
    warehouse_id: number;
    warehouse_name_ar: string;
    warehouse_code: string;
    item_id: number;
    sku: string;
    name_ar: string;
    uom: string;
    reorder_level: number;
    avg_cost: number;
    pack_size: number;
    pack_unit: string;
    quantity: number;
  }>;
  // P2-7 — demand forecast for tomorrow: a quiet Tuesday and a
  // full-house Friday must NOT produce the same purchase list.
  // Covers = guests staying tomorrow night (adults + children on
  // stays covering tomorrow) — one breakfast box per cover. The
  // forecast scales the top-selling recipe item's components (the
  // breakfast box in practice); an item whose stock won't cover
  // tomorrow's boxes joins the purchase list even if it is above
  // reorder level, and the target rises to cover the forecast.
  const tomorrowDate = new Date(new Date(`${today}T00:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10);
  const stayRows = await db
    .prepare(
      `SELECT COALESCE(SUM(adults + children), 0) AS covers, COUNT(*) AS rooms,
              COALESCE(SUM(CASE WHEN check_in_date = ? THEN 1 ELSE 0 END), 0) AS arrivals
       FROM stays WHERE property_id = ? AND status IN ('CONFIRMED','CHECKED_IN')
         AND check_in_date <= ? AND check_out_date > ?`
    )
    .get(tomorrowDate, pid, tomorrowDate, tomorrowDate) as { covers: number; rooms: number; arrivals: number };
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
    .get(pid, pid, formatDateISO(new Date(Date.now() - 30 * 86400000))) as { id: number; name_ar: string } | undefined;
  const forecastByItem = new Map<number, number>();
  if (topRecipe && covers > 0) {
    const comps = await db
      .prepare(`SELECT ri.inventory_item_id, ri.quantity FROM recipe_ingredients ri WHERE ri.menu_item_id = ?`)
      .all(topRecipe.id) as Array<{ inventory_item_id: number; quantity: number }>;
    for (const c of comps) {
      forecastByItem.set(c.inventory_item_id, roundMoney(covers * Number(c.quantity || 0)));
    }
  }
  const forecast = {
    date: tomorrowDate,
    covers,
    rooms: Number(stayRows.rooms || 0),
    arrivals: Number(stayRows.arrivals || 0),
    boxName: topRecipe ? topRecipe.name_ar : ''
  };
  // Ready purchase list: ONE line per low item (an item low in two
  // locations still appears once) — how much to buy to reach 2× the
  // reorder level, in packs where the item is bought so — PLUS any
  // item whose stock won't cover tomorrow's forecast boxes.
  const purchaseRows = new Map(lowStock.map((r) => [r.item_id, r]));
  for (const [itemId, fq] of forecastByItem) {
    if (purchaseRows.has(itemId)) continue;
    const totalQty = await fbStockTotal(db, pid, itemId);
    if (fq <= totalQty) continue;
    const info = await db
      .prepare(`SELECT id AS item_id, sku, name_ar, uom, reorder_level, avg_cost, pack_size, pack_unit FROM inventory_items WHERE id = ? AND property_id = ?`)
      .get(itemId, pid) as
      | { item_id: number; sku: string; name_ar: string; uom: string; reorder_level: number; avg_cost: number; pack_size: number; pack_unit: string }
      | undefined;
    if (info) {
      purchaseRows.set(itemId, { ...info, warehouse_id: 0, warehouse_name_ar: '', warehouse_code: '', quantity: totalQty });
    }
  }
  const purchaseList = await Promise.all([...purchaseRows.values()].map(async (r) => {
    const totalQty = await fbStockTotal(db, pid, r.item_id);
    const forecastQty = forecastByItem.get(r.item_id) || 0;
    const target = Math.max(r.reorder_level * 2, forecastQty > 0 ? Math.ceil(forecastQty) : 0);
    const toBuy = Math.max(0, roundMoney(target - totalQty));
    const packs = r.pack_size > 1 ? Math.ceil(toBuy / r.pack_size) : 0;
    return {
      ...r,
      total_qty: totalQty,
      target_qty: target,
      to_buy: toBuy,
      packs_to_buy: packs,
      forecast_qty: forecastQty,
      // Estimated cost is for whole packs actually bought, not the exact
      // to-buy quantity: buying 2 packs of 24 costs 48 × avg_cost.
      est_cost: roundMoney((packs > 0 ? packs * r.pack_size : toBuy) * Number(r.avg_cost || 0))
    };
  }));

  // Best / least sellers + profit per item (all time, top/bottom 10).
  const itemStats = await db
    .prepare(
      `SELECT mi.id, mi.code, mi.name_ar, mi.sale_price,
              COALESCE(SUM(pol.quantity), 0) AS qty_sold,
              COALESCE(SUM(pol.line_total), 0) AS revenue,
              COALESCE(SUM(pol.unit_cost * pol.quantity), 0) AS cost
       FROM pos_order_lines pol
       JOIN pos_orders po ON po.id = pol.pos_order_id
       JOIN menu_items mi ON mi.id = pol.menu_item_id
       WHERE po.property_id = ? AND po.payment_status != 'VOIDED'
       GROUP BY mi.id ORDER BY qty_sold DESC`
    )
    .all(pid) as Array<{ id: number; code: string; name_ar: string; sale_price: number; qty_sold: number; revenue: number; cost: number }>;
  const profitPerItem = itemStats.map((s) => ({
    ...s,
    revenue: roundMoney(Number(s.revenue || 0)),
    cost: roundMoney(Number(s.cost || 0)),
    profit: roundMoney(Number(s.revenue || 0) - Number(s.cost || 0)),
    margin: Number(s.revenue || 0) > 0 ? roundMoney(((Number(s.revenue) - Number(s.cost)) / Number(s.revenue)) * 100) : 0
  }));
  const bestSellers = profitPerItem.slice(0, 10);
  const leastSellers = [...profitPerItem].reverse().slice(0, 10);

  const wasteToday = await db
    .prepare(
      `SELECT COALESCE(SUM(ABS(total_cost)), 0) AS t, COUNT(*) AS n FROM stock_movements
       WHERE property_id = ? AND movement_type = 'WASTE' AND created_at >= ? AND created_at < ?`
    )
    .get(pid, from, toExclusive) as { t: number; n: number };

  const currentShift = await db
    .prepare(`SELECT * FROM fb_shifts WHERE property_id = ? AND status = 'OPEN' ORDER BY id DESC LIMIT 1`)
    .get(pid);
  const pendingCounts = await db
    .prepare(`SELECT COUNT(*) AS n FROM fb_stock_counts WHERE property_id = ? AND status = 'PENDING'`)
    .get(pid) as { n: number };

  res.json({
    date: from,
    from,
    to,
    sales,
    cost,
    profit,
    discounts,
    ordersCount: todayOrders.length,
    comparison: {
      from: prevFrom,
      to: prevTo,
      sales: roundMoney(Number(prevOrders.sales || 0)),
      profit: roundMoney(Number(prevOrders.profit || 0)),
      ordersCount: Number(prevOrders.n || 0)
    },
    methodFlow: {
      cash: methodFlow.cash,
      card: methodFlow.card,
      wallet: methodFlow.wallet,
      payroll: methodFlow.payroll,
      other: methodFlow.other,
      total: roundMoney(methodFlow.cash + methodFlow.card + methodFlow.wallet + methodFlow.payroll + methodFlow.other)
    },
    currencyFlow: await fbCurrencyFlow(db, pid, from, toExclusive),
    dueSplit: { guests: guestDue.due, staff: staffDue, credit: creditDue, buffetDue: roundMoney(guestDue.due + staffDue + creditDue), fxUnconvertedCurrencies: guestDue.fxUnconvertedCurrencies },
    lowStock,
    purchaseList,
    forecast,
    bestSellers,
    leastSellers,
    profitPerItem,
    wasteToday: { amount: roundMoney(Number(wasteToday.t || 0)), count: wasteToday.n },
    currentShift: currentShift || null,
    pendingCounts: pendingCounts.n
  });
});

// P2-8 — QUICK PICKS: the 6 most-ordered items today, for the
// favourites row at the top of the order grid (visual-first POS).
// Photos are NOT stored yet — there is no Supabase Storage bucket
// (the planned DB), so no photo column was added; the quick row is
// the part that works today without a storage decision.
opsRouter.get('/fb/quick-picks', requireAuth, requirePermission('fb.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const rows = await db
    .prepare(
      `SELECT pol.menu_item_id AS id, COALESCE(SUM(pol.quantity), 0) AS qty_today
       FROM pos_order_lines pol JOIN pos_orders po ON po.id = pol.pos_order_id
       WHERE po.property_id = ? AND po.payment_status != 'VOIDED' AND po.created_at >= ? AND po.created_at < ?
       GROUP BY pol.menu_item_id ORDER BY qty_today DESC LIMIT 6`
    )
    .all(pid, formatDateISO(), formatDateISO(new Date(Date.now() + 86400000))) as Array<{ id: number; qty_today: number }>;
  return res.json({ picks: rows.map((r) => ({ id: Number(r.id), qtyToday: Number(r.qty_today || 0) })) });
});

// ===== MANAGER EXCEPTION REPORT (P1-7, Track 2) =====
// P2-4 — CHECKED-OUT GUESTS WITH BUFFET BALANCE: the fraud backstop
// for a pocketed payment — a guest who left still showing a buffet
// balance is the signal (a missing receipt serial leaves the balance
// due). ?from=&to= filters by scheduled check-out date, default the
// last 30 days. Only open ROOM_CHARGE orders count; approved payments
// reduce the balance, pending ones do not (they are shown separately).
opsRouter.get('/fb/reports/checked-out-due', requireAuth, requirePermission('fb.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const q = req.query as Record<string, unknown>;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(String(q.to || '')) ? String(q.to) : formatDateISO();
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(q.from || ''))
    ? String(q.from)
    : new Date(new Date(`${to}T00:00:00Z`).getTime() - 29 * 86400000).toISOString().slice(0, 10);
  const rows = await db
    .prepare(
      `SELECT bk.id AS booking_id, bk.booking_number,
         COALESCE(st.actual_out, st.co_date) AS checked_out_on,
         g.full_name_ar AS guest_name_ar, COALESCE(g.phone, '') AS phone,
         COALESCE(SUM(CASE WHEN po.total_amount - po.paid_amount - po.pending_amount > 0 THEN 1 ELSE 0 END), 0) AS open_orders,
         COALESCE(SUM(CASE WHEN po.total_amount - po.paid_amount - po.pending_amount > 0 THEN po.total_amount ELSE 0 END), 0) AS total,
         COALESCE(SUM(CASE WHEN po.total_amount - po.paid_amount - po.pending_amount > 0 THEN po.paid_amount ELSE 0 END), 0) AS paid,
         COALESCE(SUM(CASE WHEN po.total_amount - po.paid_amount - po.pending_amount > 0 THEN po.pending_amount ELSE 0 END), 0) AS pending,
         COALESCE(SUM(CASE WHEN po.total_amount - po.paid_amount - po.pending_amount > 0 THEN po.total_amount - po.paid_amount - po.pending_amount ELSE 0 END), 0) AS remaining,
         MIN(po.created_at) AS oldest_order
       FROM bookings bk
       JOIN guests g ON g.id = bk.primary_guest_id
       JOIN (
         SELECT booking_id, MAX(check_out_date) AS co_date, MAX(actual_check_out_at) AS actual_out
         FROM stays WHERE property_id = ? GROUP BY booking_id
       ) st ON st.booking_id = bk.id
       JOIN (
         SELECT po2.*,
           COALESCE((SELECT SUM(CASE WHEN p.direction = 'REFUND' THEN -p.amount ELSE p.amount END) FROM payments p WHERE p.pos_order_id = po2.id AND p.property_id = ?
             AND p.status = 'APPROVED' AND p.direction IN ('INBOUND', 'REFUND') AND p.gateway_status != 'PENDING_GATEWAY'), 0) AS paid_amount,
           COALESCE((SELECT SUM(amount) FROM payments p WHERE p.pos_order_id = po2.id AND p.property_id = ?
             AND p.status = 'PENDING_APPROVAL' AND p.direction = 'INBOUND'), 0) AS pending_amount
         FROM pos_orders po2
         WHERE po2.property_id = ? AND po2.order_type = 'ROOM_CHARGE'
           AND po2.payment_status != 'VOIDED' AND po2.is_archived = false
       ) po ON po.booking_id = bk.id
       WHERE bk.property_id = ? AND bk.status = 'CHECKED_OUT' AND st.co_date BETWEEN ? AND ?
       GROUP BY bk.id, st.co_date, st.actual_out, g.full_name_ar, g.phone
       HAVING COALESCE(SUM(CASE WHEN po.total_amount - po.paid_amount - po.pending_amount > 0 THEN po.total_amount - po.paid_amount - po.pending_amount ELSE 0 END), 0) > 0
       ORDER BY remaining DESC`
    )
    .all(pid, pid, pid, pid, pid, from, to) as Array<{
      booking_id: number; booking_number: string; checked_out_on: string;
      guest_name_ar: string; phone: string; open_orders: number;
      total: number; paid: number; pending: number; remaining: number; oldest_order: string;
    }>;
  // GROUP_CONCAT is SQLite-only: fetch the room numbers per booking in JS.
  const bookingIds = rows.map((r) => r.booking_id);
  const roomRows = bookingIds.length > 0 ? await db
    .prepare(
      `SELECT s.booking_id, r.room_number FROM stays s JOIN rooms r ON r.id = s.room_id
       WHERE s.property_id = ? AND s.booking_id IN (${bookingIds.map(() => '?').join(',')})
       ORDER BY s.booking_id, s.id`
    )
    .all(pid, ...bookingIds) as Array<{ booking_id: number; room_number: string }>
    : [];
  const roomsByBooking = new Map<number, string>();
  for (const rr of roomRows) {
    roomsByBooking.set(rr.booking_id, roomsByBooking.has(rr.booking_id) ? `${roomsByBooking.get(rr.booking_id)}، ${rr.room_number}` : rr.room_number);
  }
  const base = await getBaseCurrency(db, pid);
  return res.json({
    from, to, currency: base,
    guests: rows.map((r) => ({
      bookingId: r.booking_id, bookingNumber: r.booking_number, guestNameAr: r.guest_name_ar, phone: r.phone,
      rooms: roomsByBooking.get(r.booking_id) || '', checkedOutOn: r.checked_out_on ? String(r.checked_out_on).slice(0, 10) : r.checked_out_on, openOrders: Number(r.open_orders),
      total: roundMoney(Number(r.total || 0)), paid: roundMoney(Number(r.paid || 0)),
      pending: roundMoney(Number(r.pending || 0)), remaining: roundMoney(Number(r.remaining || 0)),
      oldestOrder: r.oldest_order ? String(r.oldest_order).slice(0, 10) : r.oldest_order
    })),
    totalRemaining: roundMoney(rows.reduce((s, r) => s + Number(r.remaining || 0), 0)),
    guestCount: rows.length
  });
});

// The data was already logged — voids, discounts, shift differences
// by person — but the manager had to page through the raw log to spot
// abuse. This groups it: voids by employee (count + amount + reasons),
// discounts by employee (count + amount, flagging >10%), shift
// differences by cashier. ?from=&to=, default today.
opsRouter.get('/fb/exceptions', requireAuth, requirePermission('fb.manage', 'accounting.view', 'owner_reports.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const today = formatDateISO();
  const q = req.query as Record<string, unknown>;
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(q.from || '')) ? String(q.from) : today;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(String(q.to || '')) ? String(q.to) : from;
  const toExclusive = new Date(new Date(`${to}T00:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10);
  const voidsByUser = await db
    .prepare(
      `SELECT COALESCE(u.full_name, '—') AS user_name, COUNT(*) AS count, COALESCE(SUM(po.total_amount), 0) AS amount
       FROM pos_orders po LEFT JOIN users u ON u.id = po.voided_by
       WHERE po.property_id = ? AND po.payment_status = 'VOIDED' AND po.archived_at >= ? AND po.archived_at < ?
       GROUP BY po.voided_by, u.full_name ORDER BY amount DESC`
    )
    .all(pid, from, toExclusive) as Array<{ user_name: string; count: number; amount: number }>;
  const voidsList = await db
    .prepare(
      `SELECT po.order_number, po.total_amount, po.void_reason, po.archived_at, COALESCE(u.full_name, '—') AS user_name
       FROM pos_orders po LEFT JOIN users u ON u.id = po.voided_by
       WHERE po.property_id = ? AND po.payment_status = 'VOIDED' AND po.archived_at >= ? AND po.archived_at < ?
       ORDER BY po.archived_at DESC LIMIT 20`
    )
    .all(pid, from, toExclusive);
  const discountRows = await db
    .prepare(
      `SELECT po.created_by, COALESCE(u.full_name, '—') AS user_name, po.discount_amount, po.subtotal
       FROM pos_orders po LEFT JOIN users u ON u.id = po.created_by
       WHERE po.property_id = ? AND po.discount_amount > 0 AND po.payment_status != 'VOIDED' AND po.created_at >= ? AND po.created_at < ?`
    )
    .all(pid, from, toExclusive) as Array<{ created_by: number; user_name: string; discount_amount: number; subtotal: number }>;
  const discountsByUser = [...new Map(discountRows.map((r) => [r.created_by, r.user_name])).entries()].map(([uid, name]) => {
    const rows = discountRows.filter((r) => r.created_by === uid);
    return {
      user_name: name,
      count: rows.length,
      amount: roundMoney(rows.reduce((s, r) => s + Number(r.discount_amount || 0), 0)),
      bigCount: rows.filter((r) => Number(r.discount_amount || 0) > roundMoney(Number(r.subtotal || 0) * 0.1)).length
    };
  }).sort((a, b) => b.amount - a.amount);
  const shiftsByUser = await db
    .prepare(
      `SELECT COALESCE(u.full_name, '—') AS user_name, COUNT(*) AS count,
              COALESCE(SUM(CASE WHEN s.difference < 0 THEN -s.difference ELSE 0 END), 0) AS shortage,
              COALESCE(SUM(CASE WHEN s.difference > 0 THEN s.difference ELSE 0 END), 0) AS overage
       FROM fb_shifts s LEFT JOIN users u ON u.id = s.closed_by
       WHERE s.property_id = ? AND s.status = 'CLOSED' AND s.closed_at >= ? AND s.closed_at < ?
       GROUP BY s.closed_by, u.full_name ORDER BY shortage DESC`
    )
    .all(pid, from, toExclusive) as Array<{ user_name: string; count: number; shortage: number; overage: number }>;
  res.json({ from, to, voidsByUser, voidsList, discountsByUser, shiftsByUser });
});

// ===== QUICK STOCK COUNT =====
// The storekeeper counts the actual quantity on the shelf; the system
// shows the difference vs system stock right away. The count is filed
// as PENDING — applying it (posting the ADJUSTMENT) needs a manager
// (HOTEL_MANAGER / SYSTEM_ADMIN). A manager applying their own count
// applies it immediately.
opsRouter.post('/fb/stock-count', requireAuth, requirePermission('fb.operate'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db) => {
    const pid = req.user!.propertyId;
    const { itemId, warehouseId, countedQty, notes } = req.body || {};
    const counted = strictQtyOrThrow(countedQty, 'الكمية المعدودة', true);
    const bal = await db.prepare('SELECT quantity FROM stock_balances WHERE warehouse_id = ? AND item_id = ?').get(Number(warehouseId), Number(itemId)) as
      | { quantity: number }
      | undefined;
    const systemQty = bal?.quantity || 0;
    const diff = roundMoney(counted - systemQty);
    const isManager = ['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(req.user!.roleCode);
    const r = await db
      .prepare(
        `INSERT INTO fb_stock_counts (property_id, item_id, warehouse_id, system_qty, counted_qty, difference, status, counted_by, approved_by, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(pid, Number(itemId), Number(warehouseId), systemQty, counted, diff, isManager ? 'APPLIED' : 'PENDING', req.user!.id, isManager ? req.user!.id : null, notes || '');
    const countId = Number(r.lastInsertRowid);
    if (isManager && diff !== 0) {
      await recordStockMovement(db, {
        propertyId: pid,
        warehouseId: Number(warehouseId),
        itemId: Number(itemId),
        movementType: 'ADJUSTMENT',
        quantity: diff,
        sourceModule: 'FB_COUNT',
        sourceId: String(countId),
        notes: `جرد بوفيه: الفعلي ${counted} مقابل النظام ${systemQty} — ${notes || ''}`,
        user: req.user!,
        postAccounting: true
      });
    }
    await logFbOperation(db, {
      propertyId: pid,
      type: 'STOCK',
      reference: `COUNT-${countId}`,
      amount: 0,
      descriptionAr: `جرد بوفيه: الفعلي ${counted} مقابل النظام ${systemQty} (الفرق ${diff}) — ${isManager ? 'طُبّق فوراً (مدير)' : 'بانتظار اعتماد المدير'}`,
      userId: req.user!.id
    });
    return { body: { ok: true, countId, systemQty, countedQty: counted, difference: diff, status: isManager ? 'APPLIED' : 'PENDING' } };
  });
  return;
});

opsRouter.get('/fb/stock-counts', requireAuth, requirePermission('fb.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const rows = await db
    .prepare(
      `SELECT sc.*, ii.name_ar AS item_name_ar, ii.uom, w.name_ar AS warehouse_name_ar, u.full_name AS counted_by_name
       FROM fb_stock_counts sc
       JOIN inventory_items ii ON ii.id = sc.item_id
       JOIN warehouses w ON w.id = sc.warehouse_id
       LEFT JOIN users u ON u.id = sc.counted_by
       WHERE sc.property_id = ? ORDER BY sc.id DESC LIMIT 50`
    )
    .all(req.user!.propertyId);
  res.json({ counts: rows });
});

opsRouter.post('/fb/stock-count/:id/apply', requireAuth, requirePermission('fb.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const isManager = ['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(req.user!.roleCode);
  if (!isManager) {
    res.status(403).json({ error: 'NEEDS_MANAGER', message: 'اعتماد الجرد يحتاج مديراً' });
    return;
  }
  const out = await withTransaction(async () => {
    const c = await db.prepare('SELECT * FROM fb_stock_counts WHERE id = ? AND property_id = ?').get(Number(req.params.id), pid) as
      | { id: number; item_id: number; warehouse_id: number; difference: number; status: string; counted_qty: number; system_qty: number }
      | undefined;
    if (!c) throw new ReservationError('VALIDATION_ERROR', 'جرد المخزون غير موجود', 400);
    if (c.status !== 'PENDING') throw new ReservationError('VALIDATION_ERROR', 'تم البت في هذا الجرد بالفعل', 400);
    if (c.difference !== 0) {
      await recordStockMovement(db, {
        propertyId: pid,
        warehouseId: c.warehouse_id,
        itemId: c.item_id,
        movementType: 'ADJUSTMENT',
        quantity: c.difference,
        sourceModule: 'FB_COUNT',
        sourceId: String(c.id),
        notes: `جرد بوفيه معتمد: الفعلي ${c.counted_qty} مقابل النظام ${c.system_qty}`,
        user: req.user!,
        postAccounting: true
      });
    }
    await db.prepare("UPDATE fb_stock_counts SET status = 'APPLIED', approved_by = ? WHERE id = ?").run(req.user!.id, c.id);
    return { ok: true };
  });
  res.json(out);
});

opsRouter.post('/fb/stock-count/:id/reject', requireAuth, requirePermission('fb.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const isManager = ['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(req.user!.roleCode);
  if (!isManager) {
    res.status(403).json({ error: 'NEEDS_MANAGER', message: 'رفض الجرد يحتاج مديراً' });
    return;
  }
  await db.prepare("UPDATE fb_stock_counts SET status = 'REJECTED', approved_by = ? WHERE id = ? AND property_id = ? AND status = 'PENDING'").run(
    req.user!.id,
    Number(req.params.id),
    pid
  );
  res.json({ ok: true });
});

// ===== BUFFET SHIFTS =====
// Open: count the cash in the drawer and start. Close: count the drawer
// again — expected = opening cash + cash sales during the shift
// (walk-in + staff pay-now + staff cash collections), difference =
// shortage (negative) or overage (positive). One open shift at a time.
opsRouter.post('/fb/shift/open', requireAuth, requirePermission('fb.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const existing = await db.prepare("SELECT id FROM fb_shifts WHERE property_id = ? AND status = 'OPEN' LIMIT 1").get(pid);
  if (existing) {
    res.status(409).json({ error: 'SHIFT_ALREADY_OPEN', message: 'يوجد وردية بوفيه مفتوحة بالفعل — أغلقها أولاً' });
    return;
  }
  const { openingCash, cashBoxId } = req.body || {};
  const opening = openingCash === undefined || openingCash === null || openingCash === '' ? 0 : strictMoneyOrThrow(openingCash, 'النقدية عند الفتح', true);
  const r = await db
    .prepare(
      `INSERT INTO fb_shifts (property_id, opened_by, opening_cash, cash_box_id) VALUES (?, ?, ?, ?)`
    )
    .run(pid, req.user!.id, opening, cashBoxId ? Number(cashBoxId) : null);
  await logFbOperation(db, {
    propertyId: pid,
    type: 'ORDER',
    reference: `SHIFT-${r.lastInsertRowid}`,
    amount: opening,
    descriptionAr: `فتح وردية بوفيه — النقدية في الدرج عند الفتح: ${opening} — بواسطة ${req.user!.fullName}`,
    userId: req.user!.id
  });
  res.status(201).json({ ok: true, shiftId: Number(r.lastInsertRowid) });
});

opsRouter.get('/fb/shift/current', requireAuth, requirePermission('fb.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const shift = await db
    .prepare(
      `SELECT s.*, u.full_name AS opened_by_name FROM fb_shifts s LEFT JOIN users u ON u.id = s.opened_by
       WHERE s.property_id = ? ORDER BY s.id DESC LIMIT 1`
    )
    .get(pid);
  res.json({ shift: shift || null });
});

opsRouter.get('/fb/shifts', requireAuth, requirePermission('fb.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const from = String((req.query as Record<string, unknown>).from || '');
  const to = String((req.query as Record<string, unknown>).to || '');
  const toExclusive = /^\d{4}-\d{2}-\d{2}$/.test(to) ? new Date(new Date(`${to}T00:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10) : null;
  const rows = await db
    .prepare(
      `SELECT s.*, u1.full_name AS opened_by_name, u2.full_name AS closed_by_name
       FROM fb_shifts s
       LEFT JOIN users u1 ON u1.id = s.opened_by
       LEFT JOIN users u2 ON u2.id = s.closed_by
       WHERE s.property_id = ? AND (? = '' OR s.opened_at >= ?) AND (? = '' OR s.opened_at < ?)
       ORDER BY s.id DESC LIMIT 60`
    )
    .all(pid, from, from, to, toExclusive) as Array<Record<string, unknown>>;
  res.json({
    shifts: rows.map((s) => ({
      ...s,
      methodBreakdown: (() => {
        try {
          return s.method_breakdown_json ? JSON.parse(String(s.method_breakdown_json)) : null;
        } catch {
          return null;
        }
      })()
    }))
  });
});

opsRouter.post('/fb/shift/close', requireAuth, requirePermission('fb.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const out = await withTransaction(async () => {
    const db = getDb();
    const pid = req.user!.propertyId;
    const shift = await db.prepare("SELECT * FROM fb_shifts WHERE property_id = ? AND status = 'OPEN' ORDER BY id DESC LIMIT 1").get(pid) as
      | { id: number; opened_at: string; opening_cash: number; cash_box_id: number | null }
      | undefined;
    if (!shift) throw new ReservationError('VALIDATION_ERROR', 'لا توجد وردية بوفيه مفتوحة', 400);
    const { countedCash } = req.body || {};
    const counted = countedCash === undefined || countedCash === null || countedCash === '' ? 0 : strictMoneyOrThrow(countedCash, 'النقدية المعدودة', true);
    // Cash in/out during the shift, in the shift window. When the shift
    // was opened on a specific cash box, only that box's money counts —
    // another box's sales must not inflate (or deflate) this drawer.
    // NULL box means "all boxes", as before. The filter is a
    // conditional clause, not `(? IS NULL OR cash_box_id = ?)`: that
    // leaves a parameter Postgres cannot type-infer.
    const boxId = shift.cash_box_id ?? null;
    const boxClause = (col: string) => (boxId === null ? '' : `AND ${col} = ?`);
    const boxParams = boxId === null ? [] : [boxId];
    const baseCurrency = await getBaseCurrency(db, pid);
    // P0-2 (Track 2): expected DRAWER CASH must count CASH-container
    // money ONLY, in the base currency, at stored FX (never 1:1).
    // The old code summed ALL credit payments (creditCash had no
    // payment_method filter) and ALL PAID_DIRECT orders regardless of
    // container kind — a card/wallet collection inflated the expected
    // drawer, so every shift with non-cash collection showed a phantom
    // shortage (or masked a real one) and fired false CASH_SHORTAGE
    // alerts. The container kind is read from the order/purchase
    // journal entry's cash_container_transactions row (the DEPOSIT /
    // WITHDRAWAL that moved the money); orders recorded before
    // container portions existed have no such row and keep the legacy
    // treatment (counted as cash — they were cash-box sales).
    // Direct-pay sales by container kind (walk-in + staff pay-now).
    // Traced in EVERY currency (migration 092): a USD till sale is
    // traced money in the USD container — it must not fall into the
    // legacy-cash bucket below and inflate the base drawer. Only
    // base-currency rows feed the drawer/kind figures; foreign rows
    // are reported separately in methodBreakdown.currencies.
    const directByKindAll = await db
      .prepare(
        `SELECT cc.kind AS kind, cc.currency AS cur,
                COALESCE(SUM(po.total_amount), 0) AS t,
                COALESCE(SUM(COALESCE(po.pay_original_amount, po.total_amount)), 0) AS orig
         FROM pos_orders po
         JOIN cash_container_transactions cct ON cct.journal_entry_id = po.journal_entry_id AND cct.tx_type = 'DEPOSIT'
         JOIN cash_containers cc ON cc.id = cct.container_id
         WHERE po.property_id = ? AND po.payment_status = 'PAID_DIRECT' AND po.created_at >= ?
           ${boxClause('po.cash_box_id')}
         GROUP BY cc.kind, cc.currency`
      )
      .all(pid, shift.opened_at, ...boxParams) as Array<{ kind: string; cur: string; t: number; orig: number }>;
    const directByKind = directByKindAll.filter((r) => String(r.cur || '').toUpperCase() === baseCurrency.toUpperCase());
    const directTotal = await db
      .prepare(
        `SELECT COALESCE(SUM(total_amount), 0) AS t FROM pos_orders
         WHERE property_id = ? AND payment_status = 'PAID_DIRECT' AND created_at >= ?
         ${boxClause('cash_box_id')}`
      )
      .get(pid, shift.opened_at, ...boxParams) as { t: number };
    const kindSum = (rows: Array<{ kind: string; t: number }>, kinds: string[]) =>
      roundMoney(rows.filter((r) => kinds.includes(r.kind)).reduce((s, r) => s + Number(r.t || 0), 0));
    const directTracedTotal = roundMoney(directByKindAll.reduce((s, r) => s + Number(r.t || 0), 0));
    // Untraced (legacy) direct sales are cash, as before.
    const directLegacyCash = roundMoney(Math.max(0, Number(directTotal.t || 0) - directTracedTotal));
    const directCash = roundMoney(kindSum(directByKind, ['CASH']) + directLegacyCash);
    const directCard = kindSum(directByKind, ['BANK']);
    const directWallet = kindSum(directByKind, ['WALLET', 'INSTAPAY', 'FAWRY']);
    const directOther = roundMoney(directTracedTotal - kindSum(directByKind, ['CASH', 'BANK', 'WALLET', 'INSTAPAY', 'FAWRY']));
    // Staff + credit collections, grouped by their recorded method
    // (CASH only reaches the drawer; CARD/WALLET go to bank/wallet).
    const byMethodAll = async (table: string) =>
      await db
        .prepare(
          `SELECT payment_method AS m, COALESCE(pay_currency, ?) AS cur,
                  COALESCE(SUM(amount), 0) AS t,
                  COALESCE(SUM(COALESCE(pay_original_amount, amount)), 0) AS orig
           FROM ${table}
           WHERE property_id = ? AND created_at >= ? ${boxClause('cash_box_id')}
           GROUP BY payment_method, COALESCE(pay_currency, ?)`
        )
        .all(baseCurrency, pid, shift.opened_at, ...boxParams, baseCurrency) as Array<{ m: string; cur: string; t: number; orig: number }>;
    const staffByMethodAll = await byMethodAll('staff_buffet_payments');
    const creditByMethodAll = await byMethodAll('fb_credit_payments');
    // Drawer figures are BASE-currency only; foreign collections sit
    // in their own container and are listed per currency below.
    const baseOnly = (rows: Array<{ m: string; cur: string; t: number; orig: number }>) =>
      rows.filter((r) => String(r.cur || '').toUpperCase() === baseCurrency.toUpperCase());
    const staffByMethod = baseOnly(staffByMethodAll);
    const creditByMethod = baseOnly(creditByMethodAll);
    const methodSum = (rows: Array<{ m: string; t: number }>, m: string) =>
      roundMoney(rows.filter((r) => r.m === m).reduce((s, r) => s + Number(r.t || 0), 0));
    const shiftCurrencies = (() => {
      const map = new Map<string, { currency: string; originalTotal: number; baseTotal: number }>();
      const add = (cur: string, orig: number, baseAmt: number) => {
        const c = String(cur || baseCurrency).toUpperCase();
        const row = map.get(c) || { currency: c, originalTotal: 0, baseTotal: 0 };
        row.originalTotal = roundMoney(row.originalTotal + orig);
        row.baseTotal = roundMoney(row.baseTotal + baseAmt);
        map.set(c, row);
      };
      for (const r of directByKindAll) add(r.cur, Number(r.orig || 0), Number(r.t || 0));
      for (const r of [...staffByMethodAll, ...creditByMethodAll]) add(r.cur, Number(r.orig || 0), Number(r.t || 0));
      return [...map.values()].sort((a, b) => a.currency.localeCompare(b.currency));
    })();
    const staffCash = methodSum(staffByMethod, 'CASH');
    const staffWallet = methodSum(staffByMethod, 'WALLET');
    const staffPayroll = methodSum(staffByMethod, 'PAYROLL');
    const creditCash = methodSum(creditByMethod, 'CASH');
    const creditCard = methodSum(creditByMethod, 'CARD');
    const creditWallet = methodSum(creditByMethod, 'WALLET');
    // External purchases: only the part paid from a CASH container
    // leaves the drawer (a card-paid purchase never touches it).
    const externalCash = await db
      .prepare(
        `SELECT COALESCE(SUM(cbt.amount), 0) AS t FROM cash_box_transactions cbt
         WHERE cbt.property_id = ? AND cbt.reference_type = 'FB_EXTERNAL_PURCHASE' AND cbt.created_at >= ?
         ${boxClause('cbt.cash_box_id')}
         AND (EXISTS (SELECT 1 FROM cash_container_transactions cct JOIN cash_containers cc ON cc.id = cct.container_id
                       WHERE cct.journal_entry_id = cbt.journal_entry_id AND cc.kind = 'CASH')
              OR NOT EXISTS (SELECT 1 FROM cash_container_transactions cct2 WHERE cct2.journal_entry_id = cbt.journal_entry_id))`
      )
      .get(pid, shift.opened_at, ...boxParams) as { t: number };
    const externalTotal = await db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS t FROM cash_box_transactions
         WHERE property_id = ? AND reference_type = 'FB_EXTERNAL_PURCHASE' AND created_at >= ?
         ${boxClause('cash_box_id')}`
      )
      .get(pid, shift.opened_at, ...boxParams) as { t: number };
    // Buffet settlements move cash OUT of the shift box to the hotel
    // treasury during the shift — ignoring them made the shift look
    // short by exactly the settled amount.
    const settlementsOut = await db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS t FROM fb_settlements
         WHERE property_id = ? AND created_at >= ?
         ${boxClause('from_box_id')}`
      )
      .get(pid, shift.opened_at, ...boxParams) as { t: number };
    const cashIn = roundMoney(directCash + staffCash + creditCash);
    const externalOutCash = roundMoney(Number(externalCash.t || 0));
    const settlementsOutAmt = roundMoney(Number(settlementsOut.t || 0));
    const expected = roundMoney(
      Number(shift.opening_cash || 0) + cashIn - externalOutCash - settlementsOutAmt
    );
    // Per-method expected figures (base currency): the manager sees
    // where the non-cash money went instead of it hiding in the drawer.
    const methodBreakdown = {
      currency: baseCurrency,
      cash: { in: cashIn, out: roundMoney(externalOutCash + settlementsOutAmt), net: roundMoney(cashIn - externalOutCash - settlementsOutAmt) },
      card: { in: roundMoney(directCard + creditCard) },
      wallet: { in: roundMoney(directWallet + creditWallet + staffWallet) },
      other: { in: directOther },
      payroll: { in: staffPayroll },
      direct: { cash: directCash, card: directCard, wallet: directWallet, other: directOther, legacyCash: directLegacyCash },
      staff: { cash: staffCash, wallet: staffWallet, payroll: staffPayroll },
      credit: { cash: creditCash, card: creditCard, wallet: creditWallet },
      externalPurchases: { cash: externalOutCash, total: roundMoney(Number(externalTotal.t || 0)) },
      settlementsOut: settlementsOutAmt,
      // Collections split by currency (original + base equivalent);
      // the expected drawer above is base-currency cash only.
      currencies: shiftCurrencies
    };
    const difference = roundMoney(counted - expected);
    await db.prepare(
      `UPDATE fb_shifts SET closed_by = ?, closed_at = ?, counted_cash = ?, expected_cash = ?, difference = ?, method_breakdown_json = ?, status = 'CLOSED' WHERE id = ?`
    ).run(req.user!.id, new Date().toISOString(), counted, expected, difference, JSON.stringify(methodBreakdown), shift.id);
    await logFbOperation(db, {
      propertyId: pid,
      type: 'ORDER',
      reference: `SHIFT-${shift.id}`,
      amount: counted,
      descriptionAr: `إغلاق وردية بوفيه — المتوقع نقداً ${expected} (افتتاحية ${shift.opening_cash} + نقدي داخل ${cashIn} − مشتريات نقدية ${externalOutCash} − تسويات ${settlementsOutAmt}) — بطاقات ${methodBreakdown.card.in} — محافظ ${methodBreakdown.wallet.in} — المعدود ${counted} — الفرق ${difference >= 0 ? `زيادة ${difference}` : `عجز ${-difference}`}`,
      userId: req.user!.id
    });
    // Cash shortage on shift close (error): counted cash ≠ expected
    // cash. Amounts are in the hotel base currency — the shift drawer
    // is base-currency cash.
    if (difference !== 0) {
      await emitNotification(db, {
        propertyId: pid,
        type: 'CASH_SHORTAGE',
        severity: 'error',
        audience: { roleCodes: ['HOTEL_MANAGER', 'TREASURER', 'ACCOUNTING_MANAGER'] },
        titleAr: difference < 0 ? `عجز نقدية وردية بوفيه — ${roundMoney(-difference)} ${baseCurrency}` : `زيادة نقدية وردية بوفيه — ${roundMoney(difference)} ${baseCurrency}`,
        titleEn: difference < 0 ? `Buffet shift cash shortage — ${roundMoney(-difference)} ${baseCurrency}` : `Buffet shift cash overage — ${roundMoney(difference)} ${baseCurrency}`,
        bodyAr: `وردية البوفيه ${shift.id}: المتوقع ${expected} ${baseCurrency} — المعدود ${counted} ${baseCurrency} — الفرق ${difference} ${baseCurrency} — أغلقها ${req.user!.fullName}`,
        bodyEn: `Buffet shift ${shift.id}: expected ${expected} ${baseCurrency} — counted ${counted} ${baseCurrency} — difference ${difference} ${baseCurrency} — closed by ${req.user!.fullName}`,
        linkRoute: '/cash',
        entityType: 'FB_SHIFT',
        entityId: shift.id,
        data: { shiftId: shift.id, expectedCash: expected, countedCash: counted, difference, currency: baseCurrency },
        dedupKey: `CASH_SHORTAGE:FB_SHIFT:${shift.id}`
      });
    }
    return { ok: true, shiftId: shift.id, openingCash: shift.opening_cash, cashSales: roundMoney(directCash + staffCash), creditCash: roundMoney(creditCash), cashIn, externalPurchases: externalOutCash, settlementsOut: settlementsOutAmt, methodBreakdown, expectedCash: expected, countedCash: counted, difference };
  });
  res.json(out);
});

// ===== LAUNDRY =====
opsRouter.get('/laundry/services', requireAuth, requirePermission('laundry.view'), async (req: AuthedRequest, res) => {
  const services = await getDb()
    .prepare(
      `SELECT s.*,
              (SELECT COUNT(*) FROM laundry_order_items WHERE laundry_service_id = s.id) AS orders_count
       FROM laundry_services s WHERE s.property_id = ? ORDER BY s.id`
    )
    .all(req.user!.propertyId) as Array<Record<string, unknown>>;
  res.json({ services: canSeeCosts(req, 'laundry.manage') ? services : services.map(stripCosts) });
});

// Laundry price list (GAP item 3 — V1 prices tab): create / edit /
// delete services. A price change only affects NEW orders — existing
// orders keep the unit_price snapshotted in laundry_order_items at
// creation, so no folio charge or journal is ever rewritten. Delete is
// refused while any order references the service (409), so order
// history never dangles. Price management uses the existing
// laundry.operate permission (laundry staff / receptionist / manager /
// admin) — no new permission, no migration.
// CONV-OPS BLOCKED: called only from the sync runIdempotent callback
// below (auth.ts, CONV-PEOPLE). Stays sync until that callback goes
// async — then this becomes async (db: Db) with an awaited query.
async function nextLaundryServiceCode(db: Db, propertyId: number): Promise<string> {
  const rows = await db
    .prepare(`SELECT code FROM laundry_services WHERE property_id = ? AND code LIKE 'LND-CUSTOM-%'`)
    .all(propertyId) as Array<{ code: string }>;
  let mx = 0;
  for (const r of rows) {
    const n = Number(r.code.slice('LND-CUSTOM-'.length));
    if (Number.isFinite(n)) mx = Math.max(mx, n);
  }
  return `LND-CUSTOM-${mx + 1}`;
}

function validLaundryMoney(v: unknown): number | null {
  // QA 2026-12-26: typeof-number alone stored sub-piastre and
  // astronomical prices verbatim; plain-decimal piastre-exact now.
  return parseStrictMoney(v, { allowZero: true });
}

opsRouter.post('/laundry/services', requireAuth, requirePermission('laundry.manage'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db): Promise<{ statusCode?: number; body: { ok?: boolean; serviceId?: number; code?: string; error?: string; message?: string } }> => {
    const pid = req.user!.propertyId;
    const { code, nameAr, nameEn, price, costEstimate } = req.body || {};
    const name_ar = typeof nameAr === 'string' ? nameAr.trim() : '';
    if (!name_ar) throw new ReservationError('VALIDATION_ERROR', 'اسم خدمة اللاندري بالعربي مطلوب', 400);
    const priceN = validLaundryMoney(price);
    if (priceN === null) throw new ReservationError('VALIDATION_ERROR', 'السعر يجب أن يكون رقمًا صفرًا أو أكبر وبالقرش بالضبط', 400);
    const cost_estimate = costEstimate === undefined ? 0 : validLaundryMoney(costEstimate);
    if (cost_estimate === null) throw new ReservationError('VALIDATION_ERROR', 'التكلفة التقديرية يجب أن تكون رقمًا صفرًا أو أكبر وبالقرش بالضبط', 400);
    const finalCode =
      typeof code === 'string' && code.trim() ? code.trim().toUpperCase() : await nextLaundryServiceCode(db, pid);
    if (!/^[A-Z0-9-]+$/.test(finalCode)) throw new ReservationError('VALIDATION_ERROR', 'كود الخدمة حروف وأرقام وشرطات فقط', 400);
    const dup = await db.prepare('SELECT id FROM laundry_services WHERE property_id = ? AND code = ?').get(pid, finalCode);
    if (dup) {
      return { statusCode: 409, body: { error: 'DUPLICATE_CODE', message: `كود خدمة اللاندري موجود بالفعل: ${finalCode}` } };
    }
    const ins = await db
      .prepare(
        'INSERT INTO laundry_services (property_id, code, name_ar, name_en, price, cost_estimate) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(pid, finalCode, name_ar, typeof nameEn === 'string' ? nameEn.trim() : '', priceN, cost_estimate);
    const serviceId = Number(ins.lastInsertRowid);
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'LAUNDRY_SERVICE_CREATED',
      entityType: 'LAUNDRY_SERVICE',
      entityId: serviceId,
      entityLabel: finalCode,
      messageAr: `تمت إضافة خدمة لاندري «${name_ar}» (${finalCode}) بسعر ${priceN}`,
      after: { code: finalCode, name_ar, price: priceN, cost_estimate }
    });
    return { statusCode: 201, body: { ok: true, serviceId, code: finalCode } };
  });
});

opsRouter.patch('/laundry/services/:id', requireAuth, requirePermission('laundry.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const svc = await db.prepare('SELECT * FROM laundry_services WHERE id = ? AND property_id = ?').get(Number(req.params.id), pid) as
    | { id: number; code: string; name_ar: string; name_en: string; price: number; cost_estimate: number }
    | undefined;
  if (!svc) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'خدمة اللاندري غير موجودة' });
    return;
  }
  // The code is the stable key printed on old orders — immutable.
  const { nameAr, nameEn, price, costEstimate } = req.body || {};
  const updates: string[] = [];
  const vals: Array<string | number> = [];
  const after: Record<string, unknown> = {};
  if (nameAr !== undefined) {
    const v = typeof nameAr === 'string' ? nameAr.trim() : '';
    if (!v) {
      res.status(400).json({ error: 'INVALID_NAME', message: 'اسم خدمة اللاندري بالعربي مطلوب' });
      return;
    }
    updates.push('name_ar = ?');
    vals.push(v);
    after.name_ar = v;
  }
  if (nameEn !== undefined) {
    updates.push('name_en = ?');
    vals.push(String(nameEn));
    after.name_en = String(nameEn);
  }
  if (price !== undefined) {
    const priceN = validLaundryMoney(price);
    if (priceN === null) {
      res.status(400).json({ error: 'INVALID_PRICE', message: 'السعر يجب أن يكون رقمًا صفرًا أو أكبر وبالقرش بالضبط' });
      return;
    }
    updates.push('price = ?');
    vals.push(priceN);
    after.price = priceN;
  }
  if (costEstimate !== undefined) {
    const costN = validLaundryMoney(costEstimate);
    if (costN === null) {
      res.status(400).json({ error: 'INVALID_COST', message: 'التكلفة التقديرية يجب أن تكون رقمًا صفرًا أو أكبر وبالقرش بالضبط' });
      return;
    }
    updates.push('cost_estimate = ?');
    vals.push(costN);
    after.cost_estimate = costN;
  }
  if (updates.length === 0) {
    res.status(400).json({ error: 'NO_CHANGES', message: 'لا توجد تعديلات للحفظ' });
    return;
  }
  await db.prepare(`UPDATE laundry_services SET ${updates.join(', ')} WHERE id = ?`).run(...vals, svc.id);
  await writeArabicAuditLog(db, {
    propertyId: pid,
    userId: req.user!.id,
    username: req.user!.username,
    action: 'LAUNDRY_SERVICE_UPDATED',
    entityType: 'LAUNDRY_SERVICE',
    entityId: svc.id,
    entityLabel: svc.code,
    messageAr: `تم تعديل خدمة اللاندري «${svc.name_ar}» (${svc.code}) — السعر الجديد ${after.price ?? svc.price} (يسري على الطلبات الجديدة فقط)`,
    before: { name_ar: svc.name_ar, name_en: svc.name_en, price: svc.price, cost_estimate: svc.cost_estimate },
    after
  });
  res.json({ ok: true });
});

opsRouter.delete('/laundry/services/:id', requireAuth, requirePermission('laundry.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const svc = await db.prepare('SELECT * FROM laundry_services WHERE id = ? AND property_id = ?').get(Number(req.params.id), pid) as
    | { id: number; code: string; name_ar: string; price: number }
    | undefined;
  if (!svc) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'خدمة اللاندري غير موجودة' });
    return;
  }
  const used = await db.prepare('SELECT COUNT(*) AS n FROM laundry_order_items WHERE laundry_service_id = ?').get(svc.id) as { n: number };
  if (used.n > 0) {
    res.status(409).json({
      error: 'LAUNDRY_SERVICE_IN_USE',
      message: `الخدمة ${svc.code} مستخدمة في ${used.n} طلب ولا يمكن حذفها — عدّل اسمها أو سعرها بدلاً من الحذف`
    });
    return;
  }
  await db.prepare('DELETE FROM laundry_services WHERE id = ?').run(svc.id);
  await writeArabicAuditLog(db, {
    propertyId: pid,
    userId: req.user!.id,
    username: req.user!.username,
    action: 'LAUNDRY_SERVICE_DELETED',
    entityType: 'LAUNDRY_SERVICE',
    entityId: svc.id,
    entityLabel: svc.code,
    messageAr: `تم حذف خدمة اللاندري «${svc.name_ar}» (${svc.code})`,
    before: { code: svc.code, name_ar: svc.name_ar, price: svc.price }
  });
  res.json({ ok: true });
});

opsRouter.get('/laundry/in-house', requireAuth, requirePermission('laundry.view'), async (req: AuthedRequest, res) => {
  const rows = await getDb().prepare(
    `SELECT b.id AS booking_id, b.booking_number, s.id AS stay_id, r.room_number, g.full_name_ar AS guest_name_ar, s.check_in_date, s.check_out_date
     FROM stays s JOIN bookings b ON b.id=s.booking_id JOIN rooms r ON r.id=s.room_id LEFT JOIN guests g ON g.id=b.primary_guest_id
     WHERE b.property_id=? AND s.status='CHECKED_IN' ORDER BY r.room_number LIMIT 200`
  ).all(req.user!.propertyId);
  res.json({ inHouse: rows });
});
opsRouter.get('/laundry/orders', requireAuth, requirePermission('laundry.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const orders = await db
    .prepare(
      `SELECT lo.*, r.room_number, g.full_name_ar AS guest_name_ar, bk.booking_number
       FROM laundry_orders lo
       LEFT JOIN rooms r ON r.id = lo.room_id
       LEFT JOIN guests g ON g.id = lo.guest_id
       LEFT JOIN bookings bk ON bk.id = lo.booking_id
       WHERE lo.property_id = ? ORDER BY lo.id DESC LIMIT 100`
    )
    .all(req.user!.propertyId) as Array<{ id: number }>;
  const seeCosts = canSeeCosts(req, 'laundry.manage');
  const enriched = await Promise.all(orders.map(async (o) => ({
    ...(seeCosts ? o : stripCosts(o as unknown as Record<string, unknown>)),
    items: ((await db.prepare('SELECT * FROM laundry_order_items WHERE laundry_order_id = ?').all(o.id)) as Array<Record<string, unknown>>)
      .map((it) => (seeCosts ? it : stripCosts(it)))
  })));
  // Today's direct collections split by currency (migration 092):
  // foreign originals stay in their currency, base total alongside —
  // never summed 1:1. Rows before 092 (pay_currency NULL) are base.
  const base = await getBaseCurrency(db, req.user!.propertyId);
  const currencyCollections = await db.prepare(
    `SELECT COALESCE(pay_currency, ?) AS currency,
            COALESCE(SUM(COALESCE(pay_original_amount, total_amount)), 0) AS original_total,
            COALESCE(SUM(total_amount), 0) AS base_total,
            COUNT(*) AS orders_count
     FROM laundry_orders
     WHERE property_id = ? AND billing_mode = 'DIRECT_PAYMENT' AND status != 'CANCELLED'
       AND received_date = ?
     GROUP BY 1
     ORDER BY currency`
  ).all(base, req.user!.propertyId, formatDateISO());
  res.json({ orders: enriched, baseCurrency: base, currencyCollections });
});

opsRouter.post('/laundry/orders', requireAuth, requirePermission('laundry.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  if (await tryIdempotentReplay(req, res)) return;
  await runIdempotent(req, res, async (db: Db) => {
    const pid = req.user!.propertyId;
    const { bookingId, stayId, expectedDeliveryDate, billingMode, items } = req.body || {};
    // QA29: billingMode vocabulary is fixed — a bogus/CHEQUE mode used
    // to fall through to a folio charge (or a journal with no guest).
    if (billingMode !== undefined && !['DIRECT_PAYMENT', 'ROOM_CHARGE', 'GUEST_CREDIT'].includes(String(billingMode))) {
      throw new ReservationError('VALIDATION_ERROR', 'طريقة سداد اللاندري غير صحيحة — نقدي مباشر أو على الفوليو أو من رصيد الضيف', 400);
    }
    if (!Array.isArray(items) || items.length === 0) throw new ReservationError('VALIDATION_ERROR', 'أضف صنف لاندري واحدًا على الأقل', 400);
    if (items.length > 50) throw new ReservationError('VALIDATION_ERROR', 'عدد أصناف اللاندري كبير جدًا — الحد الأقصى 50 صنفًا في الطلب', 400);
    // A ROOM_CHARGE order must have a booking to charge — otherwise the
    // folio charge would have nowhere to go and the journal would debit
    // Guest AR with no guest attached.
    if ((billingMode || 'ROOM_CHARGE') !== 'DIRECT_PAYMENT' && !bookingId) {
      throw new ReservationError('VALIDATION_ERROR', 'اختر حجز النزيل أولاً لإضافة اللاندري على الفاتورة', 400);
    }
    // Derive guest + room from the booking when the caller did not pass
    // them (the old UI only sent bookingId, so room/guest stayed NULL and
    // grouping by guest/room never worked).
    let { roomId, guestId } = req.body || {};
    let lndBookingNumber = '';
    let lndBookingCurrency = '';
    if (bookingId) {
      const bk = await db.prepare('SELECT primary_guest_id, booking_number, currency, status FROM bookings WHERE id = ? AND property_id = ?').get(Number(bookingId), pid) as
        | { primary_guest_id: number; booking_number: string; currency: string; status: string }
        | undefined;
      if (!bk) throw new ReservationError('VALIDATION_ERROR', 'الحجز غير موجود — حدّث الصفحة وحاول تاني', 400);
      if ((billingMode || 'ROOM_CHARGE') !== 'DIRECT_PAYMENT' && !['CHECKED_IN','CONFIRMED','PARTIAL_IN'].includes(bk.status)) {
        throw new ReservationError('BOOKING_NOT_IN_HOUSE', 'لا يمكن إضافة لاندري على حجز غير مقيم أو منتهٍ — اختر نزيلًا مقيمًا', 409);
      }
      if (guestId && Number(guestId) !== Number(bk.primary_guest_id)) {
        const stayGuest = await db.prepare('SELECT id FROM stays WHERE booking_id=? AND guest_id=? LIMIT 1').get(Number(bookingId), Number(guestId));
        if (!stayGuest) throw new ReservationError('GUEST_MISMATCH', 'الضيف المختار لا يطابق هذا الحجز — راجع النزيل والغرفة', 409);
      }
      if (stayId) {
        const st = await db.prepare('SELECT room_id, status FROM stays WHERE id=? AND booking_id=?').get(Number(stayId), Number(bookingId)) as {room_id:number;status:string}|undefined;
        if (!st) throw new ReservationError('STAY_MISMATCH', 'الإقامة المختارة لا تخص هذا الحجز', 409);
        if (roomId && Number(roomId) !== Number(st.room_id)) throw new ReservationError('ROOM_MISMATCH', 'الغرفة المختارة لا تطابق إقامة النزيل', 409);
        roomId = st.room_id;
      }
      lndBookingNumber = bk.booking_number;
      lndBookingCurrency = bk.currency;
      if (!guestId) guestId = bk.primary_guest_id;
      if (!roomId) {
        const stay = await db
          .prepare(
            `SELECT room_id FROM stays WHERE booking_id = ? AND status IN ('CHECKED_IN','CONFIRMED') ORDER BY CASE WHEN status = 'CHECKED_IN' THEN 0 ELSE 1 END, id LIMIT 1`
          )
          .get(Number(bookingId)) as { room_id: number } | undefined;
        if (stay) roomId = stay.room_id;
      }
    }

    let totalAmount = 0;
    let totalCost = 0;
    const resolved: Array<{ serviceId: number; desc: string; qty: number; price: number; lineTotal: number }> = [];
    for (const it of items) {
      const svc = await db.prepare('SELECT * FROM laundry_services WHERE id = ? AND property_id = ?').get(Number(it.serviceId), pid) as
        | { id: number; name_ar: string; price: number; cost_estimate: number }
        | undefined;
      if (!svc) throw new ReservationError('VALIDATION_ERROR', 'خدمة اللاندري غير موجودة — حدّث الصفحة', 400);
      const qty = parseStrictInteger(it.quantity ?? 1, { min: 1, max: 100 });
      if (qty === null) throw new ReservationError('INVALID_QUANTITY', 'كمية كل صنف لاندري يجب أن تكون عددًا صحيحًا من 1 إلى 100', 400);
      const lt = roundMoney(svc.price * qty);
      totalAmount = roundMoney(totalAmount + lt);
      totalCost = roundMoney(totalCost + svc.cost_estimate * qty);
      resolved.push({ serviceId: svc.id, desc: it.description || svc.name_ar, qty, price: svc.price, lineTotal: lt });
    }

    const orderNumber = await nextSequenceNumber(db, 'laundry_orders', 'order_number', 'LND', pid);
    // DIRECT_PAYMENT cash must land in a real container: the caller
    // picks a container, otherwise the front-desk container is the till
    // default. The old code debited the front-desk GL account but
    // updated NO box balance and left no cash transaction — cash
    // received existed only in GL 1102, invisible in every drawer.
    let laundryTarget: ResolvedCashTarget | null = null;
    let laundryFx: PosFx | null = null;
    if (billingMode === 'DIRECT_PAYMENT' && totalAmount > 0) {
      const { cashBoxId, containerId } = req.body || {};
      // Enabled-currency collection (migration 092): the guest may
      // hand over dollars for a base-priced laundry order. Rate
      // frozen (source + time), collection capped at the total,
      // change information only. A tender below the total refuses —
      // direct laundry is paid in full at the till; partial lives
      // on the room folio (ROOM_CHARGE).
      const base = await getBaseCurrency(db, pid);
      const payCurrency = String(req.body?.paymentCurrency || req.body?.currency || base).trim().toUpperCase();
      if (payCurrency !== base.toUpperCase() && req.body?.tenderedAmount === undefined && req.body?.originalAmount === undefined) {
        throw new ReservationError('VALIDATION_ERROR', `اكتب المبلغ المستلم بعملة ${payCurrency} أولاً — إجمالي اللاندري ${totalAmount} ${base}`, 400);
      }
      const resolvedFx = await resolvePosPaymentFx(db, pid, req.user!, {
        currency: payCurrency,
        tenderedAmount: req.body?.tenderedAmount,
        originalAmount: req.body?.originalAmount,
        amount: payCurrency === base.toUpperCase() ? (req.body?.amount ?? totalAmount) : undefined,
        exchangeRate: req.body?.exchangeRate,
        staleRateConfirmed: req.body?.staleRateConfirmed === true
      });
      laundryFx = settlePosFx(resolvedFx, base, resolvedFx.tenderedAmount, totalAmount);
      if (laundryFx.tenderedBaseAmount < totalAmount - 0.005) {
        const needed = laundryFx.currency === base
          ? `${totalAmount} ${base}`
          : `${Math.ceil((totalAmount / laundryFx.exchangeRate) * 100) / 100} ${laundryFx.currency} تقريبًا بسعر ${laundryFx.exchangeRate}`;
        throw new ReservationError(
          'INSUFFICIENT_TENDER',
          `المبلغ المستلم ${laundryFx.tenderedAmount} ${laundryFx.currency} (= ${laundryFx.tenderedBaseAmount} ${base}) لا يغطي إجمالي اللاندري ${totalAmount} ${base} — المطلوب ${needed}، أو سجّل الطلب على حساب الغرفة للدفع لاحقًا`,
          409
        );
      }
      // Laundry flow (migration 023): direct cash lands in the
      // LAUNDRY box's portion of the picked container — never the
      // front-desk drawer the old CASH_FRONT_DESK default resolved.
      const laundryBoxId = await getBoxIdByDepartment(db, pid, 'LAUNDRY');
      laundryTarget = await resolveCashTarget(db, pid, { containerId, cashBoxId: laundryBoxId ?? cashBoxId });
      if (!laundryTarget) throw new ReservationError('VALIDATION_ERROR', 'اختر الحاوية أولاً لتحصيل اللاندري نقدًا', 400);
      await assertDeptContainer(db, pid, laundryTarget.container, laundryBoxId, 'اللاندري');
      assertPosContainerCurrency(laundryTarget, laundryFx);
      // QA29 (098): direct laundry is cash into a container explicitly
      // linked to CASH for LAUNDRY (its own container by default); an
      // explicit non-cash method (cheque above all) refuses, never
      // silently records as cash.
      const lndMethod = String(req.body?.paymentMethod || 'CASH').trim().toUpperCase();
      if (lndMethod !== 'CASH') {
        throw new ReservationError('PAYMENT_METHOD_DISABLED', 'سداد اللاندري المباشر نقدي في حاوية اللاندري — الطرق الأخرى تكون على الفوليو ثم تُحصّل من الاستقبال', 400);
      }
      if (laundryTarget.container) {
        await assertMethodContainerLink(db, pid, { storedMethod: 'CASH', containerId: laundryTarget.container.id, department: 'LAUNDRY', currency: laundryFx.currency });
      }
    }
    const laundryBox = laundryTarget?.box;
    const laundryContainer = laundryTarget?.container ?? null;
    const debitAcc = billingMode === 'DIRECT_PAYMENT' ? laundryTarget!.cashAccountId : await getAccountIdByRole(db, pid, 'GUEST_AR');
    const je = await postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'LAUNDRY',
      referenceNumber: orderNumber,
      description: laundryFx && laundryFx.currency !== laundryFx.baseCurrency ? `خدمة لاندري ${orderNumber} — دُفع ${posFxLabelAr(laundryFx)}` : `خدمة لاندري ${orderNumber}`,
      createdBy: req.user!.id,
      lines: [
        { accountId: debitAcc, debit: totalAmount, credit: 0, partyType: guestId ? 'GUEST' : '', partyId: guestId ? Number(guestId) : null },
        { accountId: await getAccountIdByRole(db, pid, 'REV_LAUNDRY'), debit: 0, credit: totalAmount, costCenterId: await getCostCenterIdByCode(db, pid, 'CC-LAUNDRY') }
      ]
    });

    const ins = await db
      .prepare(
        `INSERT INTO laundry_orders (
          property_id, order_number, booking_id, stay_id, room_id, guest_id, received_date,
          expected_delivery_date, billing_mode, total_amount, total_cost, journal_entry_id, created_by,
          pay_currency, pay_original_amount, pay_exchange_rate, pay_exchange_rate_source,
          pay_exchange_rate_at, pay_exchange_rate_stale, pay_manual_rate_override
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        pid,
        orderNumber,
        bookingId ? Number(bookingId) : null,
        stayId ? Number(stayId) : null,
        roomId ? Number(roomId) : null,
        guestId ? Number(guestId) : null,
        formatDateISO(),
        expectedDeliveryDate || formatDateISO(),
        billingMode || 'ROOM_CHARGE',
        totalAmount,
        totalCost,
        je.id,
        req.user!.id,
        ...(laundryFx
          ? (() => { const c = posFxColumns(laundryFx); return [c.pay_currency, c.pay_original_amount, c.pay_exchange_rate, c.pay_exchange_rate_source, c.pay_exchange_rate_at, c.pay_exchange_rate_stale, c.pay_manual_rate_override]; })()
          : [null, null, null, '', null, false, false])
      );

    const oid = Number(ins.lastInsertRowid);
    for (const rl of resolved) {
      await db.prepare('INSERT INTO laundry_order_items (laundry_order_id, laundry_service_id, item_description, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, ?, ?)').run(
        oid,
        rl.serviceId,
        rl.desc,
        rl.qty,
        rl.price,
        rl.lineTotal
      );
    }

    if (billingMode === 'DIRECT_PAYMENT' && laundryBox && laundryFx) {
      if (laundryContainer) {
        await applyContainerDelta(db, pid, laundryContainer, laundryFx.originalAmount, {
          txType: 'DEPOSIT', boxTxType: 'RECEIPT',
          description: laundryFx.currency !== laundryFx.baseCurrency ? `تحصيل لاندري ${orderNumber} — ${posFxLabelAr(laundryFx)}` : `تحصيل لاندري ${orderNumber}`,
          journalEntryId: je.id, boxId: laundryBox.id, userId: req.user!.id,
          referenceType: 'LAUNDRY', referenceId: String(oid),
          fxRate: laundryFx.currency !== laundryFx.baseCurrency ? laundryFx.exchangeRate : null,
          fxSource: laundryFx.exchangeRateSource, amountConverted: totalAmount
        });
      } else {
        const newBal = roundMoney(laundryBox.current_balance + laundryFx.originalAmount);
        await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, laundryBox.id);
        await db.prepare(
          `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, reference_type, reference_id, description, journal_entry_id, created_by)
           VALUES (?, ?, 'RECEIPT', ?, ?, ?, 'LAUNDRY', ?, ?, ?, ?)`
        ).run(pid, laundryBox.id, laundryFx.originalAmount, laundryFx.originalAmount, newBal, String(oid), `تحصيل لاندري ${orderNumber}`, je.id, req.user!.id);
      }
    }

    if (billingMode !== 'DIRECT_PAYMENT' && bookingId) {
      // Folio amounts are in the BOOKING currency (converted from the
      // base-currency service price) — see folioAmountInBookingCurrency.
      const folioTotal = await (await folioAmountInBookingCurrency(db, pid, lndBookingCurrency, totalAmount));
      await db.prepare(
        `INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id, description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by)
         VALUES (?, ?, ?, ?, 'LAUNDRY', 'LAUNDRY', ?, ?, 1, ?, 0, ?, ?, ?, ?)`
      ).run(pid, Number(bookingId), stayId ? Number(stayId) : null, guestId ? Number(guestId) : null, String(oid), `لاندري (${orderNumber})`, folioTotal, folioTotal, formatDateISO(), je.id, req.user!.id);
      // Arabic audit on the booking, so the laundry charge shows in the
      // booking's audit view.
      await writeArabicAuditLog(db, {
        propertyId: pid,
        userId: req.user!.id,
        username: req.user!.username,
        action: 'FOLIO_CHARGE_ADDED',
        entityType: 'BOOKING',
        entityId: Number(bookingId),
        entityLabel: lndBookingNumber,
        messageAr: `تمت إضافة طلب لاندري ${orderNumber} بقيمة ${folioTotal} ${lndBookingCurrency} إلى فاتورة الحجز ${lndBookingNumber}`,
        after: { orderNumber, totalAmount: folioTotal, chargeType: 'LAUNDRY' }
      });
    }

    // Guest credit (migration 041): billingMode GUEST_CREDIT charges
    // the folio exactly like ROOM_CHARGE above, then records the spend
    // against it (reservation holds at once; the manager's approval
    // posts Dr 2304 / Cr GUEST_AR). Insufficient credit refuses the
    // whole creation — no order without its payment.
    let creditSpend: { transactionId: number; approvalRequestId: number } | null = null;
    if (billingMode === 'GUEST_CREDIT') {
      const tx = await createSpendTx(db, {
        propertyId: pid,
        user: req.user!,
        guestId: Number(guestId),
        bookingId: Number(bookingId),
        amount: totalAmount,
        serviceType: 'LAUNDRY',
        serviceKind: 'FOLIO',
        serviceOrderId: oid,
        serviceReference: orderNumber,
        notes: `طلب لاندري ${orderNumber} من رصيد العميل — حجز ${lndBookingNumber}`
      });
      const approval = await createApprovalRequest(db, {
        propertyId: pid,
        operationType: 'GUEST_CREDIT_SPEND',
        entityType: 'GUEST_CREDIT',
        entityId: tx.id,
        bookingId: Number(bookingId),
        guestId: Number(guestId),
        amount: totalAmount,
        currency: await getBaseCurrency(db, pid),
        reason: `صرف ${totalAmount} ${await getBaseCurrency(db, pid)} من رصيد الضيف — طلب لاندري ${orderNumber} (حجز ${lndBookingNumber})`,
        payload: { transactionId: tx.id, serviceType: 'LAUNDRY', serviceOrderId: oid },
        requestedBy: req.user!.id
      });
      await db.prepare('UPDATE guest_credit_transactions SET approval_request_id = ? WHERE id = ?').run(approval.id, tx.id);
      creditSpend = { transactionId: tx.id, approvalRequestId: approval.id };
    }

    broadcastEvent(pid, 'LAUNDRY_CHANGED', { orderId: oid });
    return { statusCode: 201, body: { orderId: oid, orderNumber, totalAmount, ...(laundryFx ? { payment: payFxResponse(laundryFx) } : {}), ...(creditSpend ? { guestCredit: true, ...creditSpend, pendingApproval: true } : {}) } };
  });
});

opsRouter.patch('/laundry/orders/:id/status', requireAuth, requirePermission('laundry.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const { status, incidentNotes, reason, cancelReason } = req.body || {};
  // Physical pipeline: RECEIVED (استلام) -> PROCESSING (قيد الغسيل) ->
  // READY (جاهز) -> DELIVERED (تم التسليم). CANCELLED is allowed from any
  // step before delivery. Steps only move forward — a delivered order can
  // never go back to washing — and each step stamps its own time so the
  // guest-facing list can show exactly when every step happened.
  const ALLOWED = ['RECEIVED', 'PROCESSING', 'READY', 'DELIVERED', 'CANCELLED'] as const;
  const NEXT: Record<string, string[]> = {
    RECEIVED: ['PROCESSING', 'CANCELLED'],
    PROCESSING: ['READY', 'CANCELLED'],
    READY: ['DELIVERED', 'CANCELLED'],
    DELIVERED: [],
    CANCELLED: []
  };
  if (!ALLOWED.includes(status)) {
    res.status(400).json({ error: 'INVALID_STATUS', message: 'حالة اللاندري غير صالحة — اختر حالة من القائمة' });
    return;
  }
  const order = await db
    .prepare('SELECT * FROM laundry_orders WHERE id = ? AND property_id = ?')
    .get(Number(req.params.id), req.user!.propertyId) as any;
  if (!order) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'طلب اللاندري غير موجود — حدّث الصفحة' });
    return;
  }
  if (status !== order.status && !NEXT[order.status]?.includes(status)) {
    res.status(400).json({ error: 'INVALID_TRANSITION', message: 'لا يمكن نقل طلب اللاندري لهذه الحالة من حالته الحالية' });
    return;
  }
  if (status === 'CANCELLED' && order.status !== 'CANCELLED') {
    const why = String(cancelReason || reason || incidentNotes || '').trim();
    if (!why) { res.status(400).json({ error: 'CANCEL_REASON_REQUIRED', message: 'سبب إلغاء طلب اللاندري مطلوب — اكتب السبب أولاً' }); return; }
    const pid = req.user!.propertyId; const oid = Number(req.params.id);
    // Guest-credit spend already approved cannot be silently unwound here.
    const credit = await db.prepare(`SELECT id,status FROM guest_credit_transactions WHERE property_id=? AND service_type='LAUNDRY' AND service_order_id=? ORDER BY id DESC LIMIT 1`).get(pid, oid) as {id:number;status:string}|undefined;
    if (credit && credit.status === 'APPROVED') { res.status(409).json({ error:'CREDIT_ALREADY_APPROVED', message:'لا يمكن إلغاء الطلب بعد اعتماد الصرف من رصيد الضيف — راجع المدير لعكس العملية' }); return; }
    await withTransaction(async () => { const tx = db;
      if (order.journal_entry_id) {
        try { await reverseJournalEntry(tx, pid, Number(order.journal_entry_id), req.user!.id, req.user!.username, `إلغاء طلب لاندري ${order.order_number} — ${why}`); }
        catch (e:any) { if (!String(e?.message||'').includes('already') && e?.code !== 'ALREADY_REVERSED') throw e; }
      }
      await tx.prepare(`UPDATE folio_charges SET total_amount=0, unit_price=0, quantity=0, description=description || ' (ملغى)' WHERE property_id=? AND source_module='LAUNDRY' AND source_id=?`).run(pid, String(oid));
      if (order.billing_mode === 'DIRECT_PAYMENT') {
        // Container movements carry no reference columns — the sale
        // deposit is found by the order's journal entry (same lookup
        // as the buffet void). The old reference_type query threw
        // "no such column" on SQLite, so cancelling a direct-paid
        // laundry order always failed.
        const ctx = order.journal_entry_id
          ? await tx.prepare(`SELECT * FROM cash_container_transactions WHERE property_id=? AND journal_entry_id=? AND signed_amount>0 ORDER BY id DESC LIMIT 1`).get(pid, order.journal_entry_id) as any
          : undefined;
        if (ctx) {
          const cont = await tx.prepare('SELECT * FROM cash_containers WHERE id=? AND property_id=?').get(ctx.container_id, pid) as any;
          // Reverse the ORIGINAL signed amount in the container's
          // currency (migration 092): a USD-paid order takes its
          // dollars back out, never the base total 1:1.
          if (cont) await applyContainerDelta(tx, pid, cont, -Number(ctx.signed_amount), { txType:'WITHDRAWAL', boxTxType:'PAYMENT', description:`إلغاء لاندري ${order.order_number} — ${why}`, journalEntryId: order.journal_entry_id, boxId: ctx.cash_box_id, userId: req.user!.id, referenceType:'LAUNDRY_CANCEL', referenceId:String(oid), fxRate: ctx.fx_rate ?? null, fxSource: ctx.fx_source || '', amountConverted: ctx.amount_converted ?? null });
        } else {
          const btx = await tx.prepare(`SELECT * FROM cash_box_transactions WHERE property_id=? AND reference_type='LAUNDRY' AND reference_id=? AND signed_amount>0 ORDER BY id DESC LIMIT 1`).get(pid, String(oid)) as any;
          if (btx) {
            const box = await tx.prepare('SELECT * FROM cash_boxes WHERE id=?').get(btx.cash_box_id) as any;
            const nb = roundMoney(Number(box.current_balance)-Number(btx.signed_amount));
            await tx.prepare('UPDATE cash_boxes SET current_balance=? WHERE id=?').run(nb, box.id);
            await tx.prepare(`INSERT INTO cash_box_transactions (property_id,cash_box_id,tx_type,amount,signed_amount,balance_after,reference_type,reference_id,description,journal_entry_id,created_by) VALUES (?,?, 'PAYMENT', ?, ?, ?, 'LAUNDRY_CANCEL', ?, ?, ?, ?)`).run(pid, box.id, btx.signed_amount, -Number(btx.signed_amount), nb, String(oid), `إلغاء لاندري ${order.order_number} — ${why}`, order.journal_entry_id, req.user!.id);
          }
        }
      }
      if (credit && credit.status === 'PENDING_APPROVAL') {
        await tx.prepare(`UPDATE guest_credit_transactions SET status='REJECTED' WHERE id=?`).run(credit.id);
        await tx.prepare(`UPDATE approval_requests SET status='REJECTED', rejection_reason=? WHERE property_id=? AND operation_type='GUEST_CREDIT_SPEND' AND entity_id=? AND status='PENDING_APPROVAL'`).run(`أُلغي طلب اللاندري — ${why}`, pid, String(credit.id));
      }
      await tx.prepare(`UPDATE laundry_orders SET status='CANCELLED', incident_notes=?, has_incident=true WHERE id=? AND property_id=?`).run(why, oid, pid);
      await writeArabicAuditLog(tx, { propertyId: pid, userId: req.user!.id, username: req.user!.username, action:'LAUNDRY_ORDER_CANCELLED', entityType:'LAUNDRY_ORDER', entityId: oid, entityLabel: order.order_number, messageAr:`تم إلغاء طلب اللاندري ${order.order_number} بقيمة ${order.total_amount} وعكس القيد والفاتورة — السبب: ${why}`, reason: why, after:{status:'CANCELLED', amount:order.total_amount} });
    });
    broadcastEvent(pid, 'LAUNDRY_CHANGED', { orderId: oid, status });
    res.json({ ok: true, cancelled: true });
    return;
  }
  await db.prepare(
    `UPDATE laundry_orders SET status = ?,
     processing_at = CASE WHEN ? = 'PROCESSING' AND processing_at IS NULL THEN ? ELSE processing_at END,
     ready_at = CASE WHEN ? = 'READY' AND ready_at IS NULL THEN ? ELSE ready_at END,
     delivered_at = CASE WHEN ? = 'DELIVERED' THEN ? ELSE delivered_at END,
     incident_notes = COALESCE(NULLIF(?, ''), incident_notes),
     has_incident = CASE WHEN ? != '' THEN true ELSE has_incident END
     WHERE id = ? AND property_id = ?`
  ).run(status, status, new Date().toISOString(), status, new Date().toISOString(), status, new Date().toISOString(), incidentNotes || '', incidentNotes || '', Number(req.params.id), req.user!.propertyId);
  broadcastEvent(req.user!.propertyId, 'LAUNDRY_CHANGED', { orderId: Number(req.params.id), status });
  res.json({ ok: true });
});

// ===== TOURS =====
const canSeeTourProfit = (req: AuthedRequest) =>
  req.user!.permissions.some((x: string) => ['tours.profit.view', 'tours.settle', 'accounting.view'].includes(x)) || isManagerRole(req.user!);

opsRouter.get('/tours', requireAuth, requirePermission('tours.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  // Booking cards offer ACTIVE tours only; the manager's catalog
  // (?all=1, tours.manage) also sees deactivated ones to reactivate.
  const wantAll = String((req.query as Record<string, string>).all || '') === '1';
  const canManage = req.user!.permissions.includes('tours.manage') || isManagerRole(req.user!);
  const tours = await db
    .prepare(
      `SELECT t.*, s.name AS supplier_name FROM tours t LEFT JOIN suppliers s ON s.id = t.supplier_id
       WHERE t.property_id = ? ${wantAll && canManage ? '' : 'AND t.is_active = true'}
       ORDER BY t.is_active DESC, t.name_ar`
    )
    .all(req.user!.propertyId) as Array<Record<string, unknown>>;
  const canProfit = canSeeTourProfit(req);
  res.json({ tours: canProfit ? tours : tours.map((t)=>{ const c={...t}; delete c.cost_per_person; delete c.commission_percent; return c; }) });
});

// ===== TOURS CATALOG (migration 094): manager adds/edits/deactivates.
// Prices/cost/company freeze on each booking row, so a catalog edit
// only ever affects FUTURE bookings. Deactivate, never delete: past
// bookings keep pointing at their tour.
function tourCatalogFields(body: Record<string, unknown>, partial: boolean) {
  const out: Record<string, unknown> = {};
  const money = (key: string, labelAr: string) => {
    if (body[key] === undefined) return;
    const n = parseStrictMoney(body[key], { allowZero: true });
    if (n === null) throw new ReservationError('INVALID_AMOUNT', `${labelAr} يجب أن يكون رقمًا صفرًا أو أكبر وبالقرش بالضبط`, 400);
    out[key] = n;
  };
  if (body.nameAr !== undefined || !partial) {
    const nameAr = String(body.nameAr || '').trim();
    if (!nameAr) throw new ReservationError('VALIDATION_ERROR', 'اسم الرحلة بالعربي مطلوب', 400);
    out.name_ar = nameAr.slice(0, 120);
  }
  if (body.nameEn !== undefined) out.name_en = String(body.nameEn || '').trim().slice(0, 120);
  if (body.guideName !== undefined) out.guide_name = String(body.guideName || '').trim().slice(0, 120);
  if (body.transportInfo !== undefined) out.transport_info = String(body.transportInfo || '').trim().slice(0, 200);
  if (body.supplierId !== undefined) {
    out.supplier_id = body.supplierId === null || body.supplierId === '' ? null : Number(body.supplierId);
    if (out.supplier_id !== null && (!Number.isInteger(out.supplier_id) || (out.supplier_id as number) <= 0)) {
      throw new ReservationError('VALIDATION_ERROR', 'شركة التنفيذ غير صحيحة — اختر شركة من الكروت', 400);
    }
  }
  if (body.capacity !== undefined) {
    const cap = parseStrictInteger(body.capacity, { min: 1, max: 500 });
    if (cap === null) throw new ReservationError('VALIDATION_ERROR', 'السعة يجب أن تكون عددًا صحيحًا من 1 إلى 500', 400);
    out.capacity = cap;
  }
  money('adultPrice', 'سعر البالغ'); if (out.adultPrice !== undefined) { out.adult_price = out.adultPrice; delete out.adultPrice; }
  money('childPrice', 'سعر الطفل'); if (out.childPrice !== undefined) { out.child_price = out.childPrice; delete out.childPrice; }
  money('costPerPerson', 'تكلفة الفرد'); if (out.costPerPerson !== undefined) { out.cost_per_person = out.costPerPerson; delete out.costPerPerson; }
  if (body.commissionPercent !== undefined) {
    const pct = parseStrictDecimal(body.commissionPercent, { allowZero: true, max: 100 });
    if (pct === null || pct < 0) throw new ReservationError('VALIDATION_ERROR', 'نسبة العمولة يجب أن تكون من 0 إلى 100', 400);
    out.commission_percent = pct;
  }
  if (body.isActive !== undefined) out.is_active = body.isActive === true;
  return out;
}

async function assertTourSupplier(db: Db, pid: number, supplierId: unknown) {
  if (supplierId === null || supplierId === undefined) return;
  const sup = await db.prepare('SELECT id FROM suppliers WHERE id = ? AND property_id = ?').get(Number(supplierId), pid);
  if (!sup) throw new ReservationError('VALIDATION_ERROR', 'شركة التنفيذ غير موجودة — حدّث الصفحة واختر من جديد', 400);
}

opsRouter.post('/tours', requireAuth, requirePermission('tours.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  try {
    const fields = tourCatalogFields(req.body || {}, false);
    await assertTourSupplier(db, pid, fields.supplier_id);
    const code = `TOUR-${Date.now().toString(36).toUpperCase()}`;
    const ins = await db.prepare(
      `INSERT INTO tours (property_id, code, name_ar, name_en, supplier_id, guide_name, transport_info, capacity, adult_price, child_price, cost_per_person, commission_percent, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(pid, code, fields.name_ar, fields.name_en || fields.name_ar, fields.supplier_id ?? null,
      fields.guide_name || '', fields.transport_info || '', fields.capacity ?? 20,
      fields.adult_price ?? 0, fields.child_price ?? 0, fields.cost_per_person ?? 0,
      fields.commission_percent ?? 0, fields.is_active === false ? false : true);
    const id = Number(ins.lastInsertRowid);
    await writeArabicAuditLog(db, {
      propertyId: pid, userId: req.user!.id, username: req.user!.username,
      action: 'TOUR_CATALOG_CREATED', entityType: 'TOUR', entityId: id, entityLabel: code,
      messageAr: `تمت إضافة رحلة «${fields.name_ar}» إلى الكتالوج بسعر بالغ ${fields.adult_price ?? 0}`,
      after: { code, ...fields }
    });
    res.status(201).json({ ok: true, tourId: id, code });
  } catch (err) {
    if (err instanceof ReservationError) { res.status(err.statusCode || 400).json({ error: err.code, message: err.message }); return; }
    throw err;
  }
});

opsRouter.patch('/tours/:id', requireAuth, requirePermission('tours.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  try {
    const tour = await db.prepare('SELECT * FROM tours WHERE id = ? AND property_id = ?').get(Number(req.params.id), pid) as Record<string, unknown> | undefined;
    if (!tour) { res.status(404).json({ error: 'NOT_FOUND', message: 'الرحلة غير موجودة في الكتالوج' }); return; }
    const fields = tourCatalogFields(req.body || {}, true);
    if (Object.keys(fields).length === 0) { res.status(400).json({ error: 'NO_CHANGES', message: 'لا توجد تعديلات للحفظ' }); return; }
    await assertTourSupplier(db, pid, fields.supplier_id);
    const cols = Object.keys(fields);
    await db.prepare(`UPDATE tours SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND property_id = ?`)
      .run(...cols.map((c) => fields[c] as string | number | boolean | null), Number(tour.id), pid);
    await writeArabicAuditLog(db, {
      propertyId: pid, userId: req.user!.id, username: req.user!.username,
      action: fields.is_active === false ? 'TOUR_CATALOG_DEACTIVATED' : 'TOUR_CATALOG_UPDATED',
      entityType: 'TOUR', entityId: Number(tour.id), entityLabel: String(tour.code),
      messageAr: fields.is_active === false
        ? `تم إيقاف رحلة «${tour.name_ar}» من الكتالوج — الحجوزات السابقة بأسعارها المجمدة كما هي`
        : `تم تعديل رحلة «${tour.name_ar}» في الكتالوج — يسري على الحجوزات الجديدة فقط`,
      before: { name_ar: tour.name_ar, adult_price: tour.adult_price, child_price: tour.child_price, cost_per_person: tour.cost_per_person, supplier_id: tour.supplier_id, is_active: tour.is_active },
      after: fields
    });
    res.json({ ok: true });
  } catch (err) {
    if (err instanceof ReservationError) { res.status(err.statusCode || 400).json({ error: err.code, message: err.message }); return; }
    throw err;
  }
});

// Numbers-first overview: KPIs + booking rows in ONE call. Profit/due
// figures are stripped server-side for viewers without profit rights.
opsRouter.get('/tours/overview', requireAuth, requirePermission('tours.view'), async (req: AuthedRequest, res) => {
  const q = req.query as Record<string, string | undefined>;
  const overview = await getTourOverview(getDb(), req.user!.propertyId, { from: q.from || undefined, to: q.to || undefined });
  if (canSeeTourProfit(req)) { res.json(overview); return; }
  res.json({
    ...overview,
    kpis: { ...overview.kpis, periodProfit: null, periodMarginPct: null, periodCommission: null, openDue: null, openDueBookings: null, overdueDue: null, overdueBookings: null },
    suppliers: overview.suppliers.map((x) => ({ id: x.id, name: x.name, openDue: null })),
    rows: overview.rows.map((r) => ({ ...r, totalCost: null, commissionAmount: null, settled: null, due: null, settlementStatus: null, historicalSupplierPaid: null }))
  });
});

opsRouter.get('/tours/bookings', requireAuth, requirePermission('tours.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const bookings = await db
    .prepare(
      `SELECT tb.id, tb.tour_booking_number, tb.tour_id, tb.tour_date, tb.booking_id, tb.stay_id,
              tb.guest_id, tb.customer_name, tb.adults, tb.children, tb.total_amount, tb.total_cost,
              tb.commission_amount, tb.billing_mode, tb.status, tb.supplier_id, tb.created_at,
              tb.source_system, tb.source_label, tb.source_room_number, tb.source_employee_name,
              tb.historical_collected_amount, tb.historical_supplier_paid_amount,
              tb.pay_currency, tb.pay_original_amount, tb.pay_exchange_rate,
              t.name_ar AS tour_name_ar, t.name_en AS tour_name_en, t.guide_name, t.transport_info, bk.booking_number
       FROM tour_bookings tb
       JOIN tours t ON t.id = tb.tour_id
       LEFT JOIN bookings bk ON bk.id = tb.booking_id
       WHERE tb.property_id = ? ORDER BY tb.tour_date DESC, tb.id DESC LIMIT 100`
    )
    .all(req.user!.propertyId) as Array<Record<string, unknown>>;
  const canProfit = req.user!.permissions.some((x:string)=>['tours.profit.view','tours.settle','accounting.view'].includes(x)) || isManagerRole(req.user!);
  res.json({ bookings: canProfit ? bookings : bookings.map((t)=>{ const c={...t}; delete c.total_cost; delete c.commission_amount; delete c.historical_supplier_paid_amount; return c; }) });
});

opsRouter.post('/tours/bookings', requireAuth, requirePermission('tours.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db) => {
    const pid = req.user!.propertyId;
    const { tourId, tourDate, bookingId, stayId, guestId, customerName, adults, children, billingMode, cashBoxId, containerId, participants } = req.body || {};
    // QA29: billingMode vocabulary is fixed — a bogus/CHEQUE mode used
    // to fall through to folio/AR with no collection at all.
    if (billingMode !== undefined && !['DIRECT_PAYMENT', 'ROOM_CHARGE', 'GUEST_CREDIT'].includes(String(billingMode))) {
      throw new ReservationError('VALIDATION_ERROR', 'طريقة سداد الرحلة غير صحيحة — مباشر أو على الفوليو أو من رصيد الضيف', 400);
    }
    const tour = await db.prepare('SELECT * FROM tours WHERE id = ? AND property_id = ?').get(Number(tourId), pid) as
      | { id: number; name_ar: string; supplier_id: number | null; is_active: boolean | number; capacity: number; adult_price: number; child_price: number; cost_per_person: number; commission_percent: number }
      | undefined;
    if (!tour) throw new ReservationError('VALIDATION_ERROR', 'الرحلة غير موجودة — حدّث الصفحة وحاول تاني', 400);
    if (!(tour.is_active === true || Number(tour.is_active) === 1)) {
      throw new ReservationError('TOUR_INACTIVE', `رحلة «${tour.name_ar}» موقوفة في الكتالوج — اختر رحلة مفعّلة أو فعّلها من الكتالوج أولاً`, 409);
    }

    const ad = parseStrictInteger(adults ?? 1, { min: 1, max: 200 });
    const ch = parseStrictInteger(children ?? 0, { min: 0, max: 200 });
    if (ad === null || ch === null) {
      throw new ReservationError('INVALID_PARTICIPANTS', 'عدد البالغين والأطفال يجب أن يكون أعدادًا صحيحة — بالغ واحد على الأقل', 400);
    }
    if (bookingId && (billingMode || 'ROOM_CHARGE') !== 'DIRECT_PAYMENT') {
      const bk = await db.prepare('SELECT primary_guest_id,status FROM bookings WHERE id=? AND property_id=?').get(Number(bookingId), pid) as {primary_guest_id:number;status:string}|undefined;
      if (!bk) throw new ReservationError('VALIDATION_ERROR', 'الحجز غير موجود — حدّث الصفحة وحاول تاني', 400);
      if (!['CHECKED_IN','CONFIRMED','PARTIAL_IN'].includes(bk.status)) throw new ReservationError('BOOKING_NOT_IN_HOUSE','لا يمكن حجز رحلة على حجز منتهٍ أو ملغى',409);
      if (guestId && Number(guestId)!==Number(bk.primary_guest_id)) {
        const sg = await db.prepare('SELECT id FROM stays WHERE booking_id=? AND guest_id=? LIMIT 1').get(Number(bookingId), Number(guestId));
        if (!sg) throw new ReservationError('GUEST_MISMATCH','الضيف المختار لا يطابق هذا الحجز',409);
      }
      if (stayId) { const st=await db.prepare('SELECT id FROM stays WHERE id=? AND booking_id=?').get(Number(stayId),Number(bookingId)); if(!st) throw new ReservationError('STAY_MISMATCH','الإقامة المختارة لا تخص هذا الحجز',409); }
    }
    // tourDate defaults to today (the insert below already did this,
    // but the capacity check passed the raw undefined through and
    // SQLite refused to bind it — a 500 on any booking without a date).
    const tourDateFinal = String(tourDate || formatDateISO()).slice(0,10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tourDateFinal) || Number.isNaN(Date.parse(tourDateFinal))) throw new ReservationError('INVALID_DATE','تاريخ الرحلة غير صالح — اختر تاريخًا صحيحًا',400);
    if (tourDateFinal < formatDateISO()) throw new ReservationError('PAST_DATE','لا يمكن حجز رحلة في تاريخ مضى — اختر اليوم أو تاريخًا قادمًا',400);
    const bookedCount = (
      await db
        .prepare("SELECT COALESCE(SUM(adults + children), 0) AS cnt FROM tour_bookings WHERE tour_id = ? AND tour_date = ? AND status != 'CANCELLED'")
        .get(tour.id, tourDateFinal) as { cnt: number }
    ).cnt;
    if (bookedCount + ad + ch > tour.capacity) {
      throw new ReservationError('CAPACITY_EXCEEDED', `عدد المشاركين أكبر من الأماكن المتبقية في الرحلة (${Math.max(0, tour.capacity - bookedCount)})`, 409);
    }

    const totalAmount = roundMoney(ad * tour.adult_price + ch * tour.child_price);
    const totalCost = roundMoney((ad + ch) * tour.cost_per_person);
    const commissionAmount = roundMoney((totalAmount * tour.commission_percent) / 100);
    const num = await nextSequenceNumber(db, 'tour_bookings', 'tour_booking_number', 'TUR', pid);

    // DIRECT_PAYMENT cash must land in the SAME container whose GL
    // account the journal debits. The old code always debited the
    // front-desk account (1102) while crediting whichever box the
    // caller picked — pick CB-MAIN and GL 1102 rose while box 1101
    // rose. Resolve the container first (caller-picked, else the
    // front-desk container) and debit that container's account; the
    // container must be base-currency.
    let tourTarget: ResolvedCashTarget | null = null;
    let tourFx: PosFx | null = null;
    if (billingMode === 'DIRECT_PAYMENT') {
      // Enabled-currency collection (migration 094, same rules as
      // buffet/laundry 092): the guest may hand over dollars for a
      // base-priced tour. Rate frozen with source + time, collection
      // capped at the total, change information only, and a tender
      // below the total refuses — direct is paid in full at the till;
      // paying later lives on the folio (ROOM_CHARGE).
      const base = await getBaseCurrency(db, pid);
      const payCurrency = String(req.body?.paymentCurrency || req.body?.currency || base).trim().toUpperCase();
      if (payCurrency !== base.toUpperCase() && req.body?.tenderedAmount === undefined && req.body?.originalAmount === undefined) {
        throw new ReservationError('VALIDATION_ERROR', `اكتب المبلغ المستلم بعملة ${payCurrency} أولاً — إجمالي الرحلة ${totalAmount} ${base}`, 400);
      }
      const resolvedFx = await resolvePosPaymentFx(db, pid, req.user!, {
        currency: payCurrency,
        tenderedAmount: req.body?.tenderedAmount,
        originalAmount: req.body?.originalAmount,
        amount: payCurrency === base.toUpperCase() ? (req.body?.amount ?? totalAmount) : undefined,
        exchangeRate: req.body?.exchangeRate,
        staleRateConfirmed: req.body?.staleRateConfirmed === true
      });
      tourFx = settlePosFx(resolvedFx, base, resolvedFx.tenderedAmount, totalAmount);
      if (tourFx.tenderedBaseAmount < totalAmount - 0.005) {
        const needed = tourFx.currency === base
          ? `${totalAmount} ${base}`
          : `${Math.ceil((totalAmount / tourFx.exchangeRate) * 100) / 100} ${tourFx.currency} تقريبًا بسعر ${tourFx.exchangeRate}`;
        throw new ReservationError(
          'INSUFFICIENT_TENDER',
          `المبلغ المستلم ${tourFx.tenderedAmount} ${tourFx.currency} (= ${tourFx.tenderedBaseAmount} ${base}) لا يغطي إجمالي الرحلة ${totalAmount} ${base} — المطلوب ${needed}، أو سجّل الرحلة على فاتورة النزيل للدفع لاحقًا`,
          409
        );
      }
      // Tours flow (migration 023): direct cash lands in the TOURS
      // box's portion of the picked container — never the front-desk
      // drawer the old CASH_FRONT_DESK default resolved.
      const toursBoxId = await getBoxIdByDepartment(db, pid, 'TOURS');
      tourTarget = await resolveCashTarget(db, pid, { containerId, cashBoxId: toursBoxId ?? cashBoxId });
      if (!tourTarget) throw new ReservationError('VALIDATION_ERROR', 'اختر الحاوية أولاً لتحصيل الرحلة نقدًا', 400);
      await assertDeptContainer(db, pid, tourTarget.container, toursBoxId, 'الرحلات');
      assertPosContainerCurrency(tourTarget, tourFx);
      // QA29 (098): direct tour collection is cash into a container
      // explicitly linked to CASH for TOURS — the bank/wallet pots
      // (portion-linked to the tours box since the seed) refuse, and
      // an explicit cheque/other method never records as cash.
      const tourMethod = String(req.body?.paymentMethod || 'CASH').trim().toUpperCase();
      if (tourMethod !== 'CASH') {
        throw new ReservationError('PAYMENT_METHOD_DISABLED', 'تحصيل الرحلة المباشر نقدي في حاوية الرحلات — الطرق الأخرى تكون على الفوليو ثم تُحصّل من الاستقبال', 400);
      }
      if (tourTarget.container) {
        await assertMethodContainerLink(db, pid, { storedMethod: 'CASH', containerId: tourTarget.container.id, department: 'TOURS', currency: tourFx.currency });
      }
    }
    const tourBox = tourTarget?.box;
    const tourContainer = tourTarget?.container ?? null;
    const debitAcc = billingMode === 'DIRECT_PAYMENT' ? tourTarget!.cashAccountId : await getAccountIdByRole(db, pid, 'GUEST_AR');
    const je = await postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'TOURS',
      referenceNumber: num,
      description: tourFx && tourFx.currency !== tourFx.baseCurrency ? `حجز رحلة ${tour.name_ar} (${num}) — دُفع ${posFxLabelAr(tourFx)}` : `حجز رحلة ${tour.name_ar} (${num})`,
      createdBy: req.user!.id,
      lines: [
        { accountId: debitAcc, debit: totalAmount, credit: 0, partyType: guestId ? 'GUEST' : '', partyId: guestId ? Number(guestId) : null },
        { accountId: await getAccountIdByRole(db, pid, 'REV_TOURS'), debit: 0, credit: totalAmount, costCenterId: await getCostCenterIdByCode(db, pid, 'CC-TOURS') }
      ]
    });

    const ins = await db
      .prepare(
        `INSERT INTO tour_bookings (
          property_id, tour_booking_number, tour_id, tour_date, booking_id, stay_id, guest_id, customer_name,
          adults, children, total_amount, total_cost, commission_amount, billing_mode, participants_json, journal_entry_id, created_by,
          supplier_id, pay_currency, pay_original_amount, pay_exchange_rate, pay_exchange_rate_source,
          pay_exchange_rate_at, pay_exchange_rate_stale, pay_manual_rate_override
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        pid,
        num,
        tour.id,
        tourDateFinal,
        bookingId ? Number(bookingId) : null,
        stayId ? Number(stayId) : null,
        guestId ? Number(guestId) : null,
        customerName || 'Guest',
        ad,
        ch,
        totalAmount,
        totalCost,
        commissionAmount,
        billingMode || 'ROOM_CHARGE',
        JSON.stringify(participants || []),
        je.id,
        req.user!.id,
        tour.supplier_id ?? null,
        ...(tourFx
          ? (() => { const c = posFxColumns(tourFx); return [c.pay_currency, c.pay_original_amount, c.pay_exchange_rate, c.pay_exchange_rate_source, c.pay_exchange_rate_at, c.pay_exchange_rate_stale, c.pay_manual_rate_override]; })()
          : [null, null, null, '', null, false, false])
      );

    const tid = Number(ins.lastInsertRowid);
    if (billingMode !== 'DIRECT_PAYMENT' && bookingId) {
      // Folio amounts are in the BOOKING currency (converted from the
      // base-currency tour price) — see folioAmountInBookingCurrency.
      const tourBk = await db.prepare('SELECT currency FROM bookings WHERE id = ? AND property_id = ?').get(Number(bookingId), pid) as
        | { currency: string }
        | undefined;
      const folioTotal = await (await folioAmountInBookingCurrency(db, pid, tourBk?.currency || '', totalAmount));
      await db.prepare(
        `INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id, description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by)
         VALUES (?, ?, ?, ?, 'TOUR', 'TOURS', ?, ?, 1, ?, 0, ?, ?, ?, ?)`
      ).run(pid, Number(bookingId), stayId ? Number(stayId) : null, guestId ? Number(guestId) : null, String(tid), `رحلة ${tour.name_ar} (${num})`, folioTotal, folioTotal, formatDateISO(), je.id, req.user!.id);
    } else if (billingMode === 'DIRECT_PAYMENT' && tourBox) {
      if (tourContainer && tourFx) {
        await applyContainerDelta(db, pid, tourContainer, tourFx.originalAmount, {
          txType: 'DEPOSIT', boxTxType: 'RECEIPT',
          description: tourFx.currency !== tourFx.baseCurrency ? `تحصيل رحلة ${num} — ${posFxLabelAr(tourFx)}` : `تحصيل رحلة ${num}`,
          journalEntryId: je.id, boxId: tourBox.id, userId: req.user!.id,
          referenceType: 'TOUR', referenceId: String(tid),
          fxRate: tourFx.currency !== tourFx.baseCurrency ? tourFx.exchangeRate : null,
          fxSource: tourFx.exchangeRateSource, amountConverted: totalAmount
        });
      } else {
        const newBal = roundMoney(tourBox.current_balance + (tourFx ? tourFx.originalAmount : totalAmount));
        await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, tourBox.id);
        await db.prepare(
          `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, reference_type, reference_id, description, journal_entry_id, created_by)
           VALUES (?, ?, 'RECEIPT', ?, ?, ?, 'TOUR', ?, ?, ?, ?)`
        ).run(pid, tourBox.id, tourFx ? tourFx.originalAmount : totalAmount, tourFx ? tourFx.originalAmount : totalAmount, newBal, String(tid), `تحصيل رحلة ${num}`, je.id, req.user!.id);
      }
    }

    // Guest credit (migration 041): billingMode GUEST_CREDIT charges
    // the folio exactly like ROOM_CHARGE above, then records the spend
    // against it (reservation holds at once; the manager's approval
    // posts Dr 2304 / Cr GUEST_AR). Insufficient credit refuses the
    // whole booking — no tour without its payment.
    let tourCreditSpend: { transactionId: number; approvalRequestId: number } | null = null;
    if (billingMode === 'GUEST_CREDIT') {
      if (!bookingId) throw new ReservationError('VALIDATION_ERROR', 'اختر حجز النزيل أولاً للصرف من رصيده', 400);
      const tourGuestId = guestId
        ? Number(guestId)
        : Number(
            (
              await db.prepare('SELECT primary_guest_id FROM bookings WHERE id = ? AND property_id = ?').get(Number(bookingId), pid) as
                | { primary_guest_id: number }
                | undefined
            )?.primary_guest_id || 0
          );
      if (!tourGuestId) throw new ReservationError('VALIDATION_ERROR', 'هذا الحجز بلا ضيف يُصرف من رصيده', 400);
      const tx = await createSpendTx(db, {
        propertyId: pid,
        user: req.user!,
        guestId: tourGuestId,
        bookingId: Number(bookingId),
        amount: totalAmount,
        serviceType: 'TOURS',
        serviceKind: 'FOLIO',
        serviceOrderId: tid,
        serviceReference: num,
        notes: `رحلة ${tour.name_ar} (${num}) من رصيد العميل`
      });
      const approval = await createApprovalRequest(db, {
        propertyId: pid,
        operationType: 'GUEST_CREDIT_SPEND',
        entityType: 'GUEST_CREDIT',
        entityId: tx.id,
        bookingId: Number(bookingId),
        guestId: tourGuestId,
        amount: totalAmount,
        currency: await getBaseCurrency(db, pid),
        reason: `صرف ${totalAmount} ${await getBaseCurrency(db, pid)} من رصيد الضيف — رحلة ${tour.name_ar} (${num})`,
        payload: { transactionId: tx.id, serviceType: 'TOURS', serviceOrderId: tid },
        requestedBy: req.user!.id
      });
      await db.prepare('UPDATE guest_credit_transactions SET approval_request_id = ? WHERE id = ?').run(approval.id, tx.id);
      tourCreditSpend = { transactionId: tx.id, approvalRequestId: approval.id };
    }

    const canProfit = req.user!.permissions.some((x:string)=>['tours.profit.view','tours.settle','accounting.view'].includes(x)) || isManagerRole(req.user!);
    return { statusCode: 201, body: { tourBookingId: tid, tourBookingNumber: num, totalAmount, ...(tourFx ? { payment: payFxResponse(tourFx) } : {}), ...(canProfit ? { commissionAmount, totalCost } : {}), ...(tourCreditSpend ? { guestCredit: true, ...tourCreditSpend, pendingApproval: true } : {}) } };
  });
});

// ===== TOURS — FINANCIAL CONTROL & PROFIT REPORT (migration 047, program item 12, GAP §12) =====
// The control view and the profit report read the SAME sources the rest of
// the system already uses (tour_bookings + the TOURS journal + the
// settlement allocations) — no second source of truth for any figure.
// A supplier settlement pays the supplier's stored total_cost out of the
// TOURS cash box with a balanced journal; it needs tours.settle (manager /
// accounting / treasurer), NOT tours.operate — a receptionist may book a
// tour but may never pay a supplier out of the safe.
opsRouter.get('/tours/control', requireAuth, requirePermission('tours.profit.view', 'tours.settle', 'accounting.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const q = req.query as Record<string, string | undefined>;
  res.json(
    await getTourControl(db, req.user!.propertyId, {
      from: q.from || undefined,
      to: q.to || undefined,
      supplierId: q.supplierId ? Number(q.supplierId) : undefined,
      status: q.status || undefined
    })
  );
});

opsRouter.get('/tours/profit-report', requireAuth, requirePermission('tours.profit.view', 'tours.settle', 'accounting.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const q = req.query as Record<string, string | undefined>;
  res.json(
    await getTourProfitReport(db, req.user!.propertyId, {
      from: q.from || undefined,
      to: q.to || undefined,
      supplierId: q.supplierId ? Number(q.supplierId) : undefined,
      tourId: q.tourId ? Number(q.tourId) : undefined
    })
  );
});

opsRouter.get('/tours/settlements', requireAuth, requirePermission('tours.profit.view', 'tours.settle', 'accounting.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const q = req.query as Record<string, string | undefined>;
  res.json({
    settlements: await listTourSettlements(db, req.user!.propertyId, {
      supplierId: q.supplierId ? Number(q.supplierId) : undefined,
      from: q.from || undefined,
      to: q.to || undefined
    })
  });
});

// Kelany 1 tours migration (097): manager-only import of December rows.
// Historical money creates no journal/container movement; re-running is
// a no-op per source_ref. Rows arrive in the request body only — guest
// names never enter the repo.
opsRouter.post('/tours/import/kelany1', requireAuth, requirePermission('tours.manage'), async (req: AuthedRequest, res) => {
  try {
    const out = await importKelany1Tours(getDb(), req.user!.propertyId, (req.body || {}).rows, {
      id: req.user!.id, username: req.user!.username
    });
    res.status(201).json({ ok: true, ...out });
  } catch (err) {
    if (err instanceof TourMigrationError) { res.status(err.statusCode).json({ error: err.code, message: err.message }); return; }
    throw err;
  }
});

// Collect the open guest due of a migrated tour inside Kelany 3 —
// balanced journal + tours container, exactly once per amount.
opsRouter.post('/tours/bookings/:id/collect-migrated-due', requireAuth, requirePermission('tours.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db) => {
    try {
      const out = await collectMigratedTourDue(db, req.user!.propertyId, {
        tourBookingId: Number(req.params.id),
        amount: (req.body || {}).amount,
        containerId: (req.body || {}).containerId ? Number((req.body || {}).containerId) : null,
        userId: req.user!.id, username: req.user!.username
      });
      return { statusCode: 201, body: { ok: true, ...out } };
    } catch (err) {
      if (err instanceof TourMigrationError) throw new ReservationError(err.code, err.message, err.statusCode);
      throw err;
    }
  });
});

// Manager cancellation of a native tour booking (journal reversed,
// folio charge removed, direct cash refunded). Migrated rows refuse.
opsRouter.post('/tours/bookings/:id/cancel', requireAuth, requirePermission('tours.manage'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db) => {
    try {
      const out = await cancelTourBooking(db, req.user!.propertyId, {
        tourBookingId: Number(req.params.id),
        reason: String((req.body || {}).reason || ''),
        userId: req.user!.id, username: req.user!.username
      });
      return { statusCode: 200, body: { ok: true, ...out } };
    } catch (err) {
      if (err instanceof TourMigrationError) throw new ReservationError(err.code, err.message, err.statusCode);
      throw err;
    }
  });
});

opsRouter.post('/tours/settlements', requireAuth, requirePermission('tours.settle'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db) => {
    const b = req.body || {};
    const out = await recordSupplierSettlement(db, req.user!.propertyId, {
      supplierId: Number(b.supplierId),
      tourBookingId: b.tourBookingId ? Number(b.tourBookingId) : null,
      amount: b.amount,
      containerId: b.containerId ? Number(b.containerId) : null,
      settlementDate: typeof b.settlementDate === 'string' ? b.settlementDate : undefined,
      note: typeof b.note === 'string' ? b.note : '',
      userId: req.user!.id
    });
    return { statusCode: 201, body: out };
  });
});

// ===== INVENTORY & PROCUREMENT =====
// Low-stock alerts + purchase requests (migration 066): reorder level
// per item, one notification per low episode, REQUESTED → APPROVED/
// REJECTED (requester ≠ approver, SYSTEM_ADMIN logged) → partial/full
// receive with stock + invoice + linked supplier-payment expense.
const LOW_STOCK_SQL = `
  SELECT ii.id, ii.sku, ii.name_ar, ii.uom, ii.reorder_level, ii.avg_cost,
         COALESCE((SELECT SUM(sb.quantity) FROM stock_balances sb
                   WHERE sb.item_id = ii.id AND sb.property_id = ii.property_id), 0) AS total_qty
  FROM inventory_items ii
  WHERE ii.property_id = ? AND ii.is_active = true AND ii.reorder_level > 0
    AND COALESCE((SELECT SUM(sb.quantity) FROM stock_balances sb
                  WHERE sb.item_id = ii.id AND sb.property_id = ii.property_id), 0) <= ii.reorder_level`;

async function purchaseRequestRows(db: Db, pid: number, where: string, params: Array<string | number>, limit: number, offset: number) {
  return await db
    .prepare(
      `SELECT po.*, s.name AS supplier_name, w.name_ar AS warehouse_name_ar,
              u1.full_name AS requested_by_name, u2.full_name AS approved_by_name,
              (SELECT COUNT(*) FROM purchase_order_lines pol WHERE pol.purchase_order_id = po.id) AS lines_count,
              (SELECT COALESCE(SUM(pol.received_qty * pol.unit_cost), 0) FROM purchase_order_lines pol WHERE pol.purchase_order_id = po.id) AS received_value,
              (SELECT pinv.invoice_number FROM purchase_invoices pinv WHERE pinv.purchase_order_id = po.id ORDER BY pinv.id DESC LIMIT 1) AS last_invoice_number,
              (SELECT e.voucher_number FROM expenses e WHERE e.purchase_order_id = po.id ORDER BY e.id DESC LIMIT 1) AS last_expense_voucher,
              (SELECT e.status FROM expenses e WHERE e.purchase_order_id = po.id ORDER BY e.id DESC LIMIT 1) AS last_expense_status
       FROM purchase_orders po
       JOIN suppliers s ON s.id = po.supplier_id
       JOIN warehouses w ON w.id = po.warehouse_id
       LEFT JOIN users u1 ON u1.id = po.created_by
       LEFT JOIN users u2 ON u2.id = po.approved_by
       WHERE po.property_id = ? ${where}
       ORDER BY po.id DESC LIMIT ? OFFSET ?`
    )
    .all(pid, ...params, limit, offset);
}

// QA 2026-12-24 perf: explicit columns only — SELECT * shipped
// 371KB at 500 items; the page uses a subset (see InventoryPage).
opsRouter.get('/inventory/overview', requireAuth, requirePermission('inventory.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const warehouses = await db.prepare('SELECT id, code, name_ar, name_en, department, is_active FROM warehouses WHERE property_id = ?').all(pid);
  const categories = await db.prepare('SELECT id, name_ar, name_en FROM item_categories WHERE property_id = ?').all(pid);
  const items = await db
    .prepare(
      `SELECT ii.id, ii.sku, ii.barcode, ii.name_ar, ii.name_en, ii.category_id, ii.uom,
              ii.reorder_level, ii.avg_cost, ic.name_ar AS category_name_ar,
              COALESCE((SELECT SUM(sb.quantity) FROM stock_balances sb WHERE sb.item_id = ii.id AND sb.property_id = ii.property_id), 0) AS total_qty
       FROM inventory_items ii LEFT JOIN item_categories ic ON ic.id = ii.category_id
       WHERE ii.property_id = ? AND ii.is_active = true ORDER BY ii.name_ar, ii.id`
    )
    .all(pid) as Array<Record<string, unknown>>;
  const balances = await db
    .prepare(
      `SELECT sb.id, sb.warehouse_id, sb.item_id, sb.quantity, sb.avg_cost,
              w.name_ar AS warehouse_name_ar, ii.name_ar AS item_name_ar, ii.uom
       FROM stock_balances sb
       JOIN warehouses w ON w.id = sb.warehouse_id
       JOIN inventory_items ii ON ii.id = sb.item_id
       WHERE sb.property_id = ? ORDER BY w.id, ii.name_ar`
    )
    .all(pid);
  const movements = await db
    .prepare(
      `SELECT sm.id, sm.movement_number, sm.warehouse_id, sm.item_id, sm.movement_type,
              sm.quantity, sm.unit_cost, sm.total_cost, sm.notes, sm.created_at,
              w.name_ar AS warehouse_name_ar, ii.name_ar AS item_name_ar, u.full_name AS user_name
       FROM stock_movements sm
       JOIN warehouses w ON w.id = sm.warehouse_id
       JOIN inventory_items ii ON ii.id = sm.item_id
       LEFT JOIN users u ON u.id = sm.performed_by
       WHERE sm.property_id = ? ORDER BY sm.id DESC LIMIT 80`
    )
    .all(pid);
  const suppliers = await db.prepare('SELECT id, code, name, phone, balance, is_active FROM suppliers WHERE property_id = ? ORDER BY name').all(pid);
  const purchaseOrders = await purchaseRequestRows(db, pid, '', [], 50, 0);
  const lowStock = items
    .filter((it) => Number(it.reorder_level) > 0 && Number(it.total_qty) <= Number(it.reorder_level))
    .map((it) => ({
      id: it.id, sku: it.sku, name_ar: it.name_ar, uom: it.uom,
      total_qty: Number(it.total_qty), reorder_level: Number(it.reorder_level),
      avg_cost: Number(it.avg_cost || 0),
      suggested_qty: Math.max(0, roundMoney(Number(it.reorder_level) * 2 - Number(it.total_qty)))
    }))
    .sort((a, b) => a.total_qty - a.reorder_level - (b.total_qty - b.reorder_level));
  const pendingRow = (await db
    .prepare("SELECT COUNT(*) AS n FROM purchase_orders WHERE property_id = ? AND status = 'REQUESTED'")
    .get(pid)) as { n: number };
  const containers = await db
    .prepare(
      `SELECT id, name_ar, currency FROM cash_containers
       WHERE property_id = ? AND is_active = true ORDER BY name_ar`
    )
    .all(pid)
    .catch(() => []);
  res.json({
    warehouses, categories, items, balances, movements, suppliers, purchaseOrders,
    lowStock, lowStockCount: lowStock.length,
    pendingPurchaseCount: Number(pendingRow.n || 0),
    containers
  });
});

// Paginated + searchable low-stock list (fast at any catalogue size).
opsRouter.get('/inventory/low-stock', requireAuth, requirePermission('inventory.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const q = String(req.query.search || '').trim();
  const { limit: pageSize, page } = pageParams(req.query as Record<string, unknown>, { defaultLimit: 20, maxLimit: 100, limitKey: 'pageSize' });
  const where = q ? "AND (lower(ii.name_ar) LIKE lower(?) ESCAPE '\\' OR lower(ii.sku) LIKE lower(?) ESCAPE '\\')" : '';
  const params: Array<string | number> = q ? [pid, `%${escapeLike(q)}%`, `%${escapeLike(q)}%`] : [pid];
  const totalRow = (await db
    .prepare(`SELECT COUNT(*) AS n FROM (${LOW_STOCK_SQL} ${where}) t`)
    .get(...params)) as { n: number };
  const rows = await db
    .prepare(`${LOW_STOCK_SQL} ${where} ORDER BY (total_qty - ii.reorder_level) ASC, ii.name_ar LIMIT ? OFFSET ?`)
    .all(...params, pageSize, (page - 1) * pageSize) as Array<Record<string, unknown>>;
  res.json({
    items: rows.map((r) => ({
      ...r,
      suggested_qty: Math.max(0, roundMoney(Number(r.reorder_level) * 2 - Number(r.total_qty)))
    })),
    total: Number(totalRow.n || 0), page, pageSize
  });
});

// Paginated + searchable purchase-request history.
opsRouter.get('/inventory/purchase-requests', requireAuth, requirePermission('inventory.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const q = String(req.query.search || '').trim();
  const status = String(req.query.status || '').trim().toUpperCase();
  const { limit: pageSize, page } = pageParams(req.query as Record<string, unknown>, { defaultLimit: 20, maxLimit: 100, limitKey: 'pageSize' });
  const conds: string[] = [];
  const params: Array<string | number> = [];
  if (status) { conds.push('AND po.status = ?'); params.push(status); }
  if (q) {
    conds.push("AND (lower(po.po_number) LIKE lower(?) ESCAPE '\\' OR lower(s.name) LIKE lower(?) ESCAPE '\\' OR lower(u1.full_name) LIKE lower(?) ESCAPE '\\')");
    const like = `%${escapeLike(q)}%`;
    params.push(like, like, like);
  }
  const where = conds.join(' ');
  const totalRow = (await db
    .prepare(
      `SELECT COUNT(*) AS n FROM purchase_orders po
       JOIN suppliers s ON s.id = po.supplier_id
       LEFT JOIN users u1 ON u1.id = po.created_by
       WHERE po.property_id = ? ${where}`
    )
    .get(pid, ...params)) as { n: number };
  const requests = await purchaseRequestRows(db, pid, where, params, pageSize, (page - 1) * pageSize);
  res.json({ requests, total: Number(totalRow.n || 0), page, pageSize });
});

opsRouter.get('/inventory/purchase-requests/:id', requireAuth, requirePermission('inventory.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const rows = (await purchaseRequestRows(db, pid, 'AND po.id = ?', [Number(req.params.id)], 1, 0)) as Array<Record<string, unknown>>;
  if (!rows[0]) {
    res.status(404).json({ error: 'PO_NOT_FOUND', message: 'طلب الشراء غير موجود — حدّث الصفحة وحاول تاني' });
    return;
  }
  const lines = await db
    .prepare(
      `SELECT pol.*, ii.name_ar AS item_name_ar, ii.sku, ii.uom,
              COALESCE((SELECT SUM(sb.quantity) FROM stock_balances sb WHERE sb.item_id = ii.id AND sb.property_id = ?), 0) AS total_qty,
              ii.reorder_level
       FROM purchase_order_lines pol JOIN inventory_items ii ON ii.id = pol.item_id
       WHERE pol.purchase_order_id = ? ORDER BY pol.id`
    )
    .all(pid, Number(req.params.id));
  const invoices = await db
    .prepare(
      `SELECT pinv.*, e.voucher_number AS expense_voucher, e.status AS expense_status
       FROM purchase_invoices pinv LEFT JOIN expenses e ON e.id = pinv.expense_id
       WHERE pinv.purchase_order_id = ? AND pinv.property_id = ? ORDER BY pinv.id`
    )
    .all(Number(req.params.id), pid);
  res.json({ request: rows[0], lines, invoices });
});

opsRouter.post('/inventory/items', requireAuth, requirePermission('inventory.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const { sku, barcode, nameAr, nameEn, categoryId, uom, reorderLevel, avgCost } = req.body || {};
  if (!String(sku || '').trim() || !String(nameAr || '').trim()) {
    res.status(400).json({ error: 'VALIDATION', message: 'كود الصنف واسمه بالعربي مطلوبان' });
    return;
  }
  const level = reorderLevel === undefined || reorderLevel === null || reorderLevel === '' ? 5 : strictDecimalOrThrow(reorderLevel, 'حد إعادة الطلب', 1_000_000);
  if (level < 0 || level > 1_000_000) {
    res.status(400).json({ error: 'INVALID_REORDER', message: 'حد إعادة الطلب يجب أن يكون بين صفر و 1,000,000 — صفر يعني إيقاف التنبيه' });
    return;
  }
  // QA 2026-12-24: negative/huge/NaN avgCost and forged category ids
  // were stored verbatim; duplicate SKU surfaced as a raw 500.
  const cost = avgCost === undefined || avgCost === null || avgCost === '' ? 0 : strictDecimalOrThrow(avgCost, 'متوسط التكلفة');
  if (cost < 0 || cost > 10_000_000) {
    res.status(400).json({ error: 'INVALID_COST', message: 'متوسط التكلفة يجب أن يكون رقمًا بين صفر و 10,000,000' });
    return;
  }
  if (categoryId) {
    const cat = await db.prepare('SELECT id FROM item_categories WHERE id = ? AND property_id = ?').get(Number(categoryId), req.user!.propertyId);
    if (!cat) {
      res.status(404).json({ error: 'CATEGORY_NOT_FOUND', message: 'فئة الصنف المختارة غير موجودة — حدّث الصفحة واختر فئة تانية' });
      return;
    }
  }
  const dupSku = await db.prepare('SELECT id FROM inventory_items WHERE property_id = ? AND sku = ?').get(req.user!.propertyId, String(sku).trim());
  if (dupSku) {
    res.status(409).json({ error: 'SKU_EXISTS', message: `كود الصنف ${String(sku).trim()} مستخدم بالفعل لصنف آخر — اختر كودًا مختلفًا` });
    return;
  }
  const r = await db
    .prepare(
      'INSERT INTO inventory_items (property_id, sku, barcode, name_ar, name_en, category_id, uom, reorder_level, avg_cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(req.user!.propertyId, String(sku).trim(), barcode || '', String(nameAr).trim(), nameEn || nameAr, categoryId ? Number(categoryId) : null, uom || 'UNIT', level, cost);
  res.status(201).json({ id: Number(r.lastInsertRowid) });
});

// Editable reorder level per item; raising it above current stock
// fires the (once-per-episode) low-stock alert immediately.
opsRouter.patch('/inventory/items/:id/reorder', requireAuth, requirePermission('inventory.operate'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db) => {
    const pid = req.user!.propertyId;
    const itemId = Number(req.params.id);
    const level = strictDecimalOrThrow((req.body || {}).reorderLevel, 'حد إعادة الطلب', 1_000_000);
    if (!Number.isFinite(level) || level < 0 || level > 1_000_000) {
      throw new InventoryError('INVALID_REORDER', 'حد إعادة الطلب يجب أن يكون بين صفر و 1,000,000 — صفر يعني إيقاف التنبيه');
    }
    const item = (await db
      .prepare('SELECT id, name_ar, reorder_level FROM inventory_items WHERE id = ? AND property_id = ?')
      .get(itemId, pid)) as { id: number; name_ar: string; reorder_level: number } | undefined;
    if (!item) throw new InventoryError('ITEM_NOT_FOUND', 'الصنف غير موجود في المخزون', 404);
    await db.prepare('UPDATE inventory_items SET reorder_level = ? WHERE id = ?').run(level, itemId);
    const check = await evaluateLowStock(db, pid, itemId);
    await writeArabicAuditLog(db, {
      propertyId: pid, userId: req.user!.id, username: req.user!.username,
      action: 'REORDER_LEVEL_UPDATED', entityType: 'INVENTORY_ITEM', entityId: itemId,
      entityLabel: item.name_ar,
      messageAr: `عدّل حد إعادة طلب «${item.name_ar}» من ${item.reorder_level} إلى ${level}`,
      before: { reorderLevel: Number(item.reorder_level) }, after: { reorderLevel: level, low: check.low }
    });
    broadcastEvent(pid, 'INVENTORY_CHANGED', { itemId, reorderLevel: level });
    return { body: { ok: true, itemId, reorderLevel: level, low: check.low, notified: check.notified, totalQty: check.totalQty } };
  });
});

opsRouter.post('/inventory/movements', requireAuth, requirePermission('inventory.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db) => {
    const { warehouseId, itemId, movementType, quantity, unitCost, batchNumber, expiryDate, notes, supplierId } = req.body || {};
    const mov = await recordStockMovement(db, {
      propertyId: req.user!.propertyId,
      warehouseId: Number(warehouseId),
      itemId: Number(itemId),
      movementType,
      quantity: movementType === 'ADJUSTMENT' ? (parseStrictDecimal(quantity, { allowNegative: true, max: 1_000_000 }) ?? (() => { throw new ReservationError('VALIDATION_ERROR', 'كمية التسوية يجب أن تكون رقمًا عاديًا غير صفر', 400); })()) : strictQtyOrThrow(quantity),
      unitCost: unitCost !== undefined && unitCost !== null && unitCost !== '' ? strictDecimalOrThrow(unitCost, 'تكلفة الوحدة') : undefined,
      batchNumber,
      expiryDate,
      notes,
      supplierId: supplierId ? Number(supplierId) : null,
      user: req.user!,
      postAccounting: true
    });
    return { statusCode: 201, body: mov };
  });
});

opsRouter.post('/inventory/transfer', requireAuth, requirePermission('inventory.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db) => {
    const { fromWarehouseId, toWarehouseId, itemId, quantity, notes } = req.body || {};
    if (Number(fromWarehouseId) === Number(toWarehouseId)) {
      throw new InventoryError('SAME_WAREHOUSE', 'لا يمكن التحويل من مخزن إلى نفسه — اختر مخزنًا مستهدفًا مختلفًا');
    }
    const out = await recordStockMovement(db, {
      propertyId: req.user!.propertyId,
      warehouseId: Number(fromWarehouseId),
      targetWarehouseId: Number(toWarehouseId),
      itemId: Number(itemId),
      movementType: 'TRANSFER_OUT',
      quantity: strictQtyOrThrow(quantity),
      notes: notes || 'تحويل مخزني صادر',
      user: req.user!
    });
    const inn = await recordStockMovement(db, {
      propertyId: req.user!.propertyId,
      warehouseId: Number(toWarehouseId),
      targetWarehouseId: Number(fromWarehouseId),
      itemId: Number(itemId),
      movementType: 'TRANSFER_IN',
      quantity: strictQtyOrThrow(quantity),
      unitCost: out.unitCost,
      notes: notes || 'تحويل مخزني وارد',
      user: req.user!
    });
    return { statusCode: 201, body: { out, inn } };
  });
});

opsRouter.post('/inventory/suppliers', requireAuth, requirePermission('inventory.operate'), async (req: AuthedRequest, res) => {
  const { code, name, contactPerson, phone, email, taxNumber } = req.body || {};
  if (!String(name || '').trim()) {
    res.status(400).json({ error: 'SUPPLIER_REQUIRED', message: 'اسم المورد مطلوب' });
    return;
  }
  const db = getDb();
  const supplierCode = String(code || '').trim()
    || (await nextSequenceNumber(db, 'suppliers', 'code', 'SUP', req.user!.propertyId));
  const r = await db
    .prepare('INSERT INTO suppliers (property_id, code, name, contact_person, phone, email, tax_number) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(req.user!.propertyId, supplierCode, name, contactPerson || '', phone || '', email || '', taxNumber || '');
  res.status(201).json({ id: Number(r.lastInsertRowid), code: supplierCode });
});

// New purchase request — always REQUESTED, never auto-approved.
// (/inventory/pos kept as the legacy alias with the same semantics.)
const createPurchaseRequestHandler = async (req: AuthedRequest, res: import('express').Response) => {
  await runIdempotent(req, res, async (db: Db) => {
    const b = req.body || {};
    const out = await createPurchaseRequest(db, req.user!, {
      supplierId: b.supplierId, supplierName: b.supplierName,
      warehouseId: b.warehouseId, expectedDate: b.expectedDate, notes: b.notes,
      lines: Array.isArray(b.lines)
        ? b.lines.map((l: Record<string, unknown>) => ({
            itemId: Number(l.itemId), quantity: strictQtyOrThrow(l.quantity),
            unitCost: strictDecimalOrThrow(l.unitCost ?? l.estimatedPrice ?? 0, 'تكلفة الوحدة')
          }))
        : []
    });
    return { statusCode: 201, body: out };
  });
};
opsRouter.post('/inventory/purchase-requests', requireAuth, requirePermission('inventory.operate'), createPurchaseRequestHandler);
opsRouter.post('/inventory/pos', requireAuth, requirePermission('inventory.operate'), createPurchaseRequestHandler);

opsRouter.post(
  '/inventory/purchase-requests/:id/decide',
  requireAuth,
  requirePermission('inventory.approve_purchase'),
  async (req: AuthedRequest, res) => {
    await runIdempotent(req, res, async (db: Db) => {
      const b = req.body || {};
      const out = await decidePurchaseRequest(
        db, req.user!, Number(req.params.id),
        String(b.decision || ''), String(b.reason || '')
      );
      return { body: out };
    });
  }
);

opsRouter.post('/inventory/purchase-requests/:id/cancel', requireAuth, requirePermission('inventory.operate'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db: Db) => {
    const out = await cancelPurchaseRequest(db, req.user!, Number(req.params.id), String((req.body || {}).reason || ''));
    return { body: out };
  });
});

// Receive (partial or full) an APPROVED request. Empty body receives
// everything remaining; lines[] receives exactly those quantities.
const receivePurchaseHandler = async (req: AuthedRequest, res: import('express').Response) => {
  await runIdempotent(req, res, async (db: Db) => {
    const b = req.body || {};
    const out = await receivePurchaseOrder(db, req.user!, Number(req.params.id), {
      lines: Array.isArray(b.lines) ? b.lines : undefined,
      containerId: b.containerId, receiptPath: b.receiptPath, noReceiptReason: b.noReceiptReason
    });
    return { body: out };
  });
};
opsRouter.post('/inventory/purchase-requests/:id/receive', requireAuth, requirePermission('inventory.operate'), receivePurchaseHandler);
opsRouter.post('/inventory/pos/:id/receive', requireAuth, requirePermission('inventory.operate'), receivePurchaseHandler);

// ===== MAINTENANCE & HOUSEKEEPING =====
// صيانة وأعطال الغرف (migration 074): report a fault (room, category,
// priority, optional photo), assign to staff, out-of-order blocks the
// room from booking (status MAINTENANCE — refused by checkRoomOverlap
// and excluded by getAvailableRooms/wizard), resolve returns the room.
// Permissions: maintenance.report (reception/HK report), .view (list /
// history / summary), .assign (assignment only), .operate (status /
// resolve / spare parts).
opsRouter.get('/maintenance/tickets', requireAuth, requirePermission('maintenance.view', 'maintenance.report'), async (req: AuthedRequest, res) => {
  const db = getDb();
  // Role scoping (069): without maintenance.costs / rooms.manage a
  // technician sees only tickets assigned to or reported by them,
  // and labor/parts costs are hidden without maintenance.costs.
  const canCosts = req.user!.permissions.includes('maintenance.costs') || isManagerRole(req.user!);
  const seeAll = canCosts || req.user!.permissions.includes('rooms.manage');
  const all = await listFaults(db, req.user!.propertyId, {
    status: String(req.query.status || '') || undefined,
    priority: String(req.query.priority || '') || undefined,
    roomId: req.query.roomId ? Number(req.query.roomId) : undefined,
    openOnly: String(req.query.open || '') === '1'
  });
  const scoped = seeAll ? all : all.filter((tk) => Number(tk.assigned_to || 0) === req.user!.id || Number(tk.reported_by || 0) === req.user!.id);
  const tickets = canCosts ? scoped : scoped.map((tk) => { const c = { ...tk }; delete c.labor_cost; delete c.parts_cost; return c; });
  res.json({ tickets });
});

opsRouter.get('/maintenance/summary', requireAuth, requirePermission('maintenance.view', 'dashboard.view'), async (req: AuthedRequest, res) => {
  res.json({ summary: await maintenanceSummary(getDb(), req.user!.propertyId) });
});

opsRouter.get('/maintenance/staff', requireAuth, requirePermission('maintenance.view', 'maintenance.report', 'maintenance.operate'), async (req: AuthedRequest, res) => {
  // QA28 roles: the picker is for assigning a fault — only assigners /
  // managers get the whole staff list; everyone else sees maintenance
  // department only (names/departments, never salaries).
  const seeAll = isManagerRole(req.user!) || (req.user!.permissions || []).some((p) => ['maintenance.assign', 'rooms.manage', 'hr.view'].includes(p));
  res.json({ staff: await maintenanceStaff(getDb(), req.user!.propertyId, seeAll) });
});

opsRouter.get('/maintenance/rooms/:roomId/history', requireAuth, requirePermission('maintenance.view'), async (req: AuthedRequest, res) => {
  res.json(await roomFaultHistory(getDb(), req.user!.propertyId, Number(req.params.roomId)));
});

opsRouter.get('/maintenance/tickets/:id/photo', requireAuth, requirePermission('maintenance.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const tk = await db
    .prepare('SELECT photo_path FROM maintenance_requests WHERE id = ? AND property_id = ?')
    .get(Number(req.params.id), req.user!.propertyId) as { photo_path: string | null } | undefined;
  if (!tk?.photo_path) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'لا توجد صورة لهذا البلاغ' });
    return;
  }
  // QA 2026-12-27: fault photos are generated as
  // room-photos/maintenance-* keys only; a planted foreign key
  // (guest ID scan, backup) is never served as a fault photo.
  const photoKey = parseStoredKey(tk.photo_path);
  if (!photoKey || photoKey.bucket !== STORAGE_BUCKETS.roomPhotos || !photoKey.name.startsWith('maintenance-')) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'صورة البلاغ غير موجودة في التخزين' });
    return;
  }
  try {
    const obj = await getStoredObject(tk.photo_path);
    if (!obj) {
      res.status(404).json({ error: 'NOT_FOUND', message: 'صورة البلاغ غير موجودة في التخزين' });
      return;
    }
    // Bytes decide the type (QA 2026-12-26): a planted non-image
    // under an image name is a 404, never sniffed into a document.
    const sniffed = sniffUpload(obj.buffer);
    if (!sniffed) {
      res.status(404).json({ error: 'NOT_FOUND', message: 'صورة البلاغ غير موجودة في التخزين' });
      return;
    }
    res.set('Content-Type', sniffed.contentType);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    res.set('Cache-Control', 'private, no-store');
    res.set('Content-Disposition', `inline; filename="fault-${req.params.id}${sniffed.ext}"`);
    res.send(obj.buffer);
  } catch (err) {
    if (err instanceof StorageError) {
      res.status(err.status).json({ error: err.code, message: err.message });
      return;
    }
    throw err;
  }
});

opsRouter.post('/maintenance/tickets', requireAuth, requirePermission('maintenance.report', 'maintenance.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  // Conflict warning BEFORE uploading the photo / writing anything:
  // out-of-order on a room with current/future stays needs explicit
  // confirmation; the UI shows the bookings and re-sends confirmed.
  // QA28 roles: anyone who can report a fault may stop the sale of a
  // broken room (flood/AC — reception/HK discover it first), but
  // CONFIRMING out-of-order over a live/future booking is
  // manager/front-desk-manager only (rooms.manage).
  if (b.stopSaleRoom && b.roomId && b.confirmOutOfOrder && !isManagerRole(req.user!) && !(req.user!.permissions || []).includes('rooms.manage')) {
    const conflicts = await outOfOrderConflicts(db, pid, Number(b.roomId));
    if (conflicts.length > 0) {
      const seeConflicts = isManagerRole(req.user!) || (req.user!.permissions || []).includes('reservations.view');
      res.status(403).json({ error: 'OOO_CONFIRM_FORBIDDEN', message: 'الغرفة عليها حجز حالي/قادم — تأكيد إخراجها من الخدمة للمدير أو مدير الاستقبال فقط', conflicts: seeConflicts ? conflicts : [], conflictCount: conflicts.length });
      return;
    }
  }
  if (b.stopSaleRoom && b.roomId && !b.confirmOutOfOrder) {
    const conflicts = await outOfOrderConflicts(db, pid, Number(b.roomId));
    if (conflicts.length > 0) {
      res.status(409).json({
        error: 'OOO_CONFLICT',
        message: `تنبيه: الغرفة عليها ${conflicts.length} حجز حالي/قادم — إخراجها من الخدمة سيمنع أي حجز جديد ولن يلغي الحجوزات الحالية. أكّد لو عايز تكمل.`,
        conflicts: (isManagerRole(req.user!) || (req.user!.permissions || []).includes('reservations.view')) ? conflicts : [],
        conflictCount: conflicts.length
      });
      return;
    }
  }
  let photoPath: string | null = null;
  const parsedPhoto = parsePhotoDataUrl(b.photoDataUrl);
  const photo = parsedPhoto ? await reencodeFaultPhoto(parsedPhoto) : null;
  if (photo) {
    try {
      // Reuse the existing private room-photos bucket (no new bucket to
      // create on Supabase); fault photos live under maintenance-*.
      photoPath = await putObject(
        STORAGE_BUCKETS.roomPhotos,
        `maintenance-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${photo.ext}`,
        photo.buffer,
        photo.mime
      );
    } catch (err) {
      if (err instanceof StorageError) {
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      throw err;
    }
  }
  const out = await withTransaction(async () =>
    createFault(db, pid, req.user!.id, {
      roomId: b.roomId ? Number(b.roomId) : null,
      category: b.category,
      priority: b.priority,
      title: b.title,
      description: b.description,
      assignedEmployeeId: b.assignedEmployeeId ? Number(b.assignedEmployeeId) : null,
      assignedTo: b.assignedTo ? Number(b.assignedTo) : null,
      stopSaleRoom: Boolean(b.stopSaleRoom),
      confirmOutOfOrder: Boolean(b.confirmOutOfOrder),
      oooFrom: b.oooFrom || null,
      oooUntil: b.oooUntil || null,
      isPreventive: Boolean(b.isPreventive),
      scheduledDate: b.scheduledDate || null,
      photoPath
    })
  );
  broadcastEvent(pid, 'MAINTENANCE_CHANGED', out);
  res.status(201).json(out);
});

opsRouter.patch('/maintenance/tickets/:id', requireAuth, requirePermission('maintenance.operate', 'maintenance.assign'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const tid = Number(req.params.id);
  const b = req.body || {};
  const perms = req.user!.permissions || [];
  const assignOnly = b.status === undefined && b.laborCost === undefined && !b.sparePartItemId;
  if (!assignOnly && !perms.includes('maintenance.operate')) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'تغيير حالة البلاغ أو إغلاقه يحتاج صلاحية تشغيل الصيانة' });
    return;
  }
  const out = await withTransaction(async () => {
    // Terminal check BEFORE any stock movement: a double resolve must
    // not consume spare parts a second time.
    const tk = await db.prepare('SELECT * FROM maintenance_requests WHERE id = ? AND property_id = ?').get(tid, pid) as
      | { status: string; assigned_to: number | null; reported_by: number | null }
      | undefined;
    if (!tk) throw new MaintenanceError('TICKET_NOT_FOUND', 'بلاغ الصيانة غير موجود', 404);
    // Role scoping (069): own tickets only unless costs/rooms.manage;
    // recording labor/parts costs needs maintenance.costs (or manager).
    const canCosts = perms.includes('maintenance.costs') || isManagerRole(req.user!);
    if (!canCosts && !perms.includes('rooms.manage') && Number(tk.assigned_to || 0) !== req.user!.id && Number(tk.reported_by || 0) !== req.user!.id) {
      throw new MaintenanceError('FORBIDDEN', 'لا يمكنك تعديل تذكرة صيانة ليست مسندة إليك', 403);
    }
    if ((b.laborCost !== undefined || b.sparePartItemId) && !canCosts) {
      throw new MaintenanceError('COSTS_FORBIDDEN', 'تسجيل تكاليف العمالة وقطع الغيار بصلاحية تكاليف الصيانة فقط', 403);
    }
    if (b.status && !['OPEN', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'].includes(String(b.status))) {
      throw new MaintenanceError('INVALID_STATUS', 'حالة تذكرة الصيانة غير صالحة', 400);
    }
    if (tk.status === 'COMPLETED' || tk.status === 'CANCELLED') {
      throw new MaintenanceError(
        tk.status === 'COMPLETED' ? 'ALREADY_RESOLVED' : 'ALREADY_CANCELLED',
        tk.status === 'COMPLETED' ? 'البلاغ ده اتقفل خلاص (تم الإصلاح)' : 'البلاغ ده ملغي خلاص',
        409
      );
    }
    let addedPartsCost = 0;
    if (b.sparePartItemId && b.sparePartWarehouseId && b.sparePartQty) {
      const mov = await recordStockMovement(db, {
        propertyId: pid,
        warehouseId: Number(b.sparePartWarehouseId),
        itemId: Number(b.sparePartItemId),
        movementType: 'ISSUE',
        quantity: Number(b.sparePartQty),
        sourceModule: 'MAINTENANCE',
        sourceId: String(tid),
        notes: `قطع غيار تذكرة صيانة #${tid}`,
        user: req.user!,
        postAccounting: true
      });
      addedPartsCost = mov.totalCost;
    }
    return updateFault(db, pid, req.user!.id, tid, {
      status: b.status,
      priority: b.priority,
      assignedEmployeeId: b.assignedEmployeeId !== undefined ? (b.assignedEmployeeId ? Number(b.assignedEmployeeId) : null) : undefined,
      assignedTo: b.assignedTo !== undefined ? (b.assignedTo ? Number(b.assignedTo) : null) : undefined,
      resolutionNotes: b.resolutionNotes,
      laborCost: b.laborCost !== undefined && b.laborCost !== null && b.laborCost !== '' ? strictMoneyOrThrow(b.laborCost, 'تكلفة العمالة', true) : undefined,
      addedPartsCost
    });
  });
  broadcastEvent(pid, 'MAINTENANCE_CHANGED', out);
  res.json({ ok: true, ...out });
});

// ===== HOUSEKEEPING SYSTEM (migration 029) =====
// Task machine: PENDING -> IN_PROGRESS -> SUBMITTED -> INSPECTED -> READY,
// with NEEDS_RECLEAN re-clean loop (max 2, then supervisor decides),
// CANCELLED / ON_HOLD side states. Inspection is a separate permission
// and NEVER self-approved (see housekeepingService.validateTransition).
// Points are awarded only at READY after a passed inspection, from
// hotel_settings hk_* keys, into the append-only ledger.

async function hkTaskRow(db: Db, pid: number, taskId: number) {
  return await db.prepare('SELECT * FROM housekeeping_tasks WHERE id = ? AND property_id = ?').get(taskId, pid) as HkTaskRow | undefined;
}

async function hkTaskView(db: Db, pid: number, t: Record<string, unknown>) {
  const items = normalizeChecklist(String(t.checklist_json || '[]'));
  const prog = checklistProgress(items);
  const workDate = String(t.work_date || formatDateISO());
  return {
    ...t,
    checklist: items,
    checklist_done: prog.done,
    checklist_total: prog.total,
    checklist_required_done: prog.requiredDone,
    checklist_required_total: prog.requiredTotal,
    checklist_complete: prog.allRequiredDone,
    blocking: await isBlockingArrival(db, pid, Number(t.room_id), workDate)
  };
}

function hkCanSeeAll(req: AuthedRequest): boolean {
  const perms = req.user!.permissions || [];
  // Frontline cleaners (operate without assign) see only their own tasks.
  if (perms.includes('housekeeping.operate') && !perms.includes('housekeeping.assign')) return false;
  return true;
}

async function assertHkUser(db: Db, pid: number, userId: number): Promise<void> {
  const u = await db.prepare(
    `SELECT u.id FROM users u JOIN roles r ON r.id=u.role_id
     WHERE u.id=? AND u.property_id=? AND u.is_active=true AND (r.code IN ('HOUSEKEEPING_STAFF','HOUSEKEEPING_SUPERVISOR')
       OR EXISTS (SELECT 1 FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id WHERE rp.role_id=r.id AND p.code='housekeeping.operate'))`
  ).get(userId, pid);
  if (!u) throw new ReservationError('NOT_HK_USER', 'لا يمكن إسناد مهمة النظافة إلا لمستخدم نظافة نشط', 400);
}
opsRouter.get('/housekeeping/tasks', requireAuth, requirePermission('housekeeping.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const mine = String(req.query.mine || '') === '1' || !hkCanSeeAll(req);
  const workDate = String(req.query.workDate || '');
  const status = String(req.query.status || '');
  const priority = String(req.query.priority || '');
  const floorId = String(req.query.floorId || '');
  const type = String(req.query.type || '');
  const search = String(req.query.search || '').trim();
  const conds: string[] = ['ht.property_id = ?'];
  const vals: Array<string | number | null> = [pid];
  if (mine) {
    // Own rooms plus unassigned open rooms she can claim herself —
    // work must not stop because no supervisor assigned it.
    conds.push("(ht.assigned_to = ? OR (ht.assigned_to IS NULL AND ht.status IN ('PENDING','NEEDS_RECLEAN','ON_HOLD')))");
    vals.push(req.user!.id);
  }
  if (workDate) {
    // Open tasks from earlier days stay visible instead of silently
    // blocking today's board for the same rooms.
    conds.push("(ht.work_date = ? OR (ht.work_date < ? AND ht.status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD','INSPECTED')))");
    vals.push(workDate, workDate);
  }
  if (status) {
    conds.push('ht.status = ?');
    vals.push(status);
  }
  if (priority) {
    conds.push('ht.priority = ?');
    vals.push(priority);
  }
  if (floorId) {
    conds.push('r.floor_id = ?');
    vals.push(Number(floorId));
  }
  if (type) {
    conds.push('ht.task_type = ?');
    vals.push(type);
  }
  if (search) {
    conds.push("(lower(r.room_number) LIKE lower(?) ESCAPE '\\' OR lower(u1.full_name) LIKE lower(?) ESCAPE '\\')");
    const like = `%${escapeLike(search)}%`;
    vals.push(like, like);
  }
  const today = formatDateISO();
  vals.unshift(today, today);
  const tasks = await db
    .prepare(
      `SELECT ht.*, r.room_number, r.status AS room_status, r.hk_status, r.floor_id, r.building_id,
              u1.full_name AS assigned_name, u2.full_name AS approved_name,
              (SELECT g.full_name_ar FROM stays s JOIN bookings b ON b.id = s.booking_id JOIN guests g ON g.id = b.primary_guest_id
                WHERE s.room_id = ht.room_id AND s.check_in_date = ? AND s.status = 'CONFIRMED' LIMIT 1) AS arrival_guest,
              (SELECT s.early_check_in_requested FROM stays s WHERE s.room_id = ht.room_id AND s.check_in_date = ? AND s.status = 'CONFIRMED' LIMIT 1) AS early_requested
       FROM housekeeping_tasks ht
       JOIN rooms r ON r.id = ht.room_id
       LEFT JOIN users u1 ON u1.id = ht.assigned_to
       LEFT JOIN users u2 ON u2.id = ht.approved_by
       WHERE ${conds.join(' AND ')}
       ORDER BY CASE ht.priority WHEN 'HIGH' THEN 0 WHEN 'MEDIUM' THEN 1 ELSE 2 END,
                ht.due_at ASC NULLS LAST, ht.id DESC LIMIT 200`
    )
    .all(...vals) as Array<Record<string, unknown>>;
  const seeGuest = hkCanSeeAll(req) || req.user!.permissions.includes('reservations.view');
  res.json({ tasks: await Promise.all(tasks.map(async (t) => await hkTaskView(db, pid, seeGuest ? t : { ...t, arrival_guest: null }))) });
});

opsRouter.post('/housekeeping/tasks', requireAuth, requirePermission('housekeeping.assign', 'housekeeping.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { roomId, taskType, assignedTo, workDate, dueAt, notes, stayId } = req.body || {};
  // QA28 roles: housekeeping.operate may create/claim own work, but
  // assigning a colleague is housekeeping.assign (supervisor) only.
  if (assignedTo && Number(assignedTo) !== req.user!.id && !(req.user!.permissions || []).includes('housekeeping.assign')) {
    return res.status(403).json({ error: 'ASSIGN_PERMISSION_REQUIRED', message: 'إسناد مهمة نظافة لزميل للمشرف فقط' });
  }
  const type = HK_TASK_TYPES.includes(taskType) ? taskType : 'CHECKOUT_CLEAN';
  const date = String(workDate || formatDateISO());
  const out = await withTransaction(async () => {
    if (assignedTo) await assertHkUser(db, pid, Number(assignedTo));
    // One open task per room: a new trigger while one is open upgrades
    // priority + attaches a note instead of duplicating.
    const open = await db
      .prepare(
        `SELECT * FROM housekeeping_tasks WHERE property_id = ? AND room_id = ?
         AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD') ORDER BY id DESC LIMIT 1`
      )
      .get(pid, Number(roomId)) as HkTaskRow | undefined;
    if (open) {
      const newPrio = await derivePriority(db, pid, Number(roomId), type, date) === 'HIGH' || open.priority === 'HIGH' ? 'HIGH' : open.priority;
      await db.prepare('UPDATE housekeeping_tasks SET priority = ?, notes = ? WHERE id = ?').run(
        newPrio,
        `${open.notes || ''}\n[${type}] ${notes || 'مهمة إضافية لنفس الغرفة'}`.trim(),
        open.id
      );
      // QA29 roles: supervisor explicitly picked an assignee — dedupe
      // must not silently keep the old assignee (the picked worker
      // never sees the task). Reassign pre-submit open tasks + log.
      if (assignedTo && Number(assignedTo) !== Number(open.assigned_to || 0)
        && (req.user!.permissions || []).includes('housekeeping.assign')
        && open.status !== 'SUBMITTED') {
        await db.prepare('UPDATE housekeeping_tasks SET assigned_to = ? WHERE id = ?').run(Number(assignedTo), open.id);
        await db.prepare(
          `INSERT INTO housekeeping_task_history (property_id, task_id, old_status, new_status, actor_id, note)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(pid, open.id, open.status, open.status, req.user!.id, `REASSIGNED: ${open.assigned_to ?? 'unassigned'} -> ${Number(assignedTo)}`);
      }
      return { task: await hkTaskView(db, pid, await hkTaskRow(db, pid, open.id) as unknown as Record<string, unknown>), deduped: true };
    }
    const room = await db.prepare('SELECT id FROM rooms WHERE id = ? AND property_id = ?').get(Number(roomId), pid) as { id: number } | undefined;
    if (!room) throw new ReservationError('VALIDATION_ERROR', 'الغرفة غير موجودة — حدّث الصفحة', 400);
    if (assignedTo) await assertHkUser(db, pid, Number(assignedTo));
    const items = await getChecklistTemplate(db, pid, type);
    const priority = await derivePriority(db, pid, Number(roomId), type, date);
    const due = dueAt ? String(dueAt) : await deriveDueAt(db, pid, Number(roomId), type, date);
    const ins = await db.prepare(
      `INSERT INTO housekeeping_tasks (property_id, room_id, stay_id, task_type, assigned_to, status, checklist_json, notes, work_date, priority, due_at)
       VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)`
    );
    const id = Number(
      (await ins.run(pid, Number(roomId), stayId ? Number(stayId) : null, type, assignedTo ? Number(assignedTo) : null, JSON.stringify(items), notes || '', date, priority, due)).lastInsertRowid
    );
    await db.prepare(
      `INSERT INTO housekeeping_task_history (property_id, task_id, old_status, new_status, actor_id, note) VALUES (?, ?, NULL, 'PENDING', ?, ?)`
    ).run(pid, id, req.user!.id, `Created ${type}`);
    return { task: await hkTaskView(db, pid, await hkTaskRow(db, pid, id) as unknown as Record<string, unknown>), deduped: false };
  });
  broadcastEvent(pid, 'HOUSEKEEPING_CHANGED', { taskId: (out.task as unknown as { id: number }).id });
  res.status(201).json(out);
});

opsRouter.post('/housekeeping/tasks/day-board', requireAuth, requirePermission('housekeeping.assign'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const workDate = String(req.body?.workDate || formatDateISO());
  const out = await withTransaction(async () => await buildDayBoard(db, pid, workDate));
  broadcastEvent(pid, 'HOUSEKEEPING_CHANGED', { dayBoard: workDate, created: out.created });
  res.json({ ...out, workDate });
});

opsRouter.post('/housekeeping/tasks/assign', requireAuth, requirePermission('housekeeping.assign'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { taskIds, userId, auto, workDate, coverageOf, assignments } = req.body || {};
  const ids: number[] = Array.isArray(taskIds) ? taskIds.map(Number) : [];
  if (ids.length === 0 && !Array.isArray(assignments)) return res.status(400).json({ error: 'NO_TASKS', message: 'اختر مهمة نظافة واحدة على الأقل' });
  const date = String(workDate || formatDateISO());
  const out = await withTransaction(async () => {
    let list: Array<{ taskId: number; userId: number }> = [];
    if (Array.isArray(assignments)) {
      // Explicit per-task mapping (coverage confirm): each cover keeps
      // coverage_of = the task itself, marking it as a covered room so
      // the cover bonus applies at READY.
      list = (assignments as Array<{ taskId: number; userId: number }>)
        .filter((a) => a && a.taskId && a.userId)
        .map((a) => ({ taskId: Number(a.taskId), userId: Number(a.userId) }));
    } else if (auto) {
      const { suggestions, unassigned } = await suggestAssignment(db, pid, ids, date);
      list = suggestions.map((s) => ({ taskId: s.taskId, userId: s.userId }));
      if (unassigned.length > 0) {
        return { applied: [] as Array<{ taskId: number; userId: number }>, unassigned, auto: true };
      }
    } else {
      if (!userId) throw new ReservationError('VALIDATION_ERROR', 'اختر عامل النظافة أولاً', 400);
      list = ids.map((taskId) => ({ taskId, userId: Number(userId) }));
    }
    const applied: Array<{ taskId: number; userId: number }> = [];
    for (const a of list) {
      const task = await hkTaskRow(db, pid, a.taskId);
      if (!task || task.status === 'READY' || task.status === 'CANCELLED') continue;
      if (['SUBMITTED','INSPECTED'].includes(task.status)) throw new ReservationError('REASSIGN_AFTER_SUBMIT', 'لا يمكن إعادة إسناد مهمة بعد تسليمها للفحص — حتى لا يفحص العامل عمله بنفسه', 409);
      await assertHkUser(db, pid, a.userId);
      const prev = task.assigned_to;
      const isCover = Boolean(coverageOf) || Array.isArray(assignments); // explicit mapping = coverage confirm
      await db.prepare('UPDATE housekeeping_tasks SET assigned_to = ?, coverage_of = CASE WHEN ? THEN id ELSE coverage_of END WHERE id = ?').run(
        a.userId,
        isCover ? true : false,
        a.taskId
      );
      await db.prepare(
        `INSERT INTO housekeeping_task_history (property_id, task_id, old_status, new_status, actor_id, note)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(pid, a.taskId, task.status, task.status, req.user!.id, `REASSIGNED${coverageOf ? '_COVERAGE' : ''}: ${prev ?? 'unassigned'} -> ${a.userId}`);
      applied.push(a);
    }
    return { applied, unassigned: [], auto: Boolean(auto) };
  });
  broadcastEvent(pid, 'HOUSEKEEPING_CHANGED', { assigned: out.applied.length });
  res.json(out);
});

opsRouter.post('/housekeeping/tasks/coverage-suggest', requireAuth, requirePermission('housekeeping.assign'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { absentUserId, workDate } = req.body || {};
  if (!absentUserId) return res.status(400).json({ error: 'ABSENT_USER_REQUIRED', message: 'اختر العامل الغائب أولاً' });
  const out = await suggestCoverage(db, pid, Number(absentUserId), String(workDate || formatDateISO()));
  res.json(out);
});

// Explicit inspect verb: score + pass/fail. The inspector is never the
// assignee (enforced in the service); score < pass threshold fails.
opsRouter.post('/housekeeping/tasks/:id/inspect', requireAuth, requirePermission('housekeeping.inspect'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const taskId = Number(req.params.id);
  const { score, note, pass } = req.body || {};
  const settings = await getHkSettings(db, pid);
  const numScore = score === undefined || score === null ? null : Number(score);
  const to = pass === undefined ? (numScore !== null && numScore >= settings.inspectionPassScore ? 'INSPECTED' : 'NEEDS_RECLEAN') : pass ? 'INSPECTED' : 'NEEDS_RECLEAN';
  const out = await withTransaction(async () => {
    const task = await hkTaskRow(db, pid, taskId);
    if (!task) throw new ReservationError('VALIDATION_ERROR', 'مهمة النظافة غير موجودة — حدّث الصفحة', 400);
    if (task.status === 'NEEDS_RECLEAN' && to === 'NEEDS_RECLEAN') throw new ReservationError('VALIDATION_ERROR', 'المهمة تحتاج إعادة تنظيف بالفعل', 400);
    // Third fail escalates: max 2 re-cleans, then the supervisor decides
    // (task stays NEEDS_RECLEAN with a flag note; no silent 3rd loop).
    if (to === 'NEEDS_RECLEAN' && task.reclean_count >= 2) {
      await db.prepare(
        `INSERT INTO housekeeping_task_history (property_id, task_id, old_status, new_status, actor_id, note, score)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(pid, taskId, task.status, 'NEEDS_RECLEAN', req.user!.id, `ESCALATED: 3rd fail — supervisor decision required. ${note || ''}`, numScore);
      return { task: await hkTaskView(db, pid, task as unknown as Record<string, unknown>), escalated: true, to };
    }
    const updated = await applyTaskTransition(db, pid, task, to, req.user!, { score: numScore, note: note || '' });
    return { task: await hkTaskView(db, pid, updated as unknown as Record<string, unknown>), escalated: false, to };
  });
  broadcastEvent(pid, 'HOUSEKEEPING_CHANGED', { taskId, status: to });
  res.json(out);
});

opsRouter.patch('/housekeeping/tasks/:id', requireAuth, requirePermission('housekeeping.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const taskId = Number(req.params.id);
  const { status, checklistJson, lostFoundNotes, notes, assignedTo, score, note } = req.body || {};
  const out = await withTransaction(async () => {
    let task = await hkTaskRow(db, pid, taskId);
    if (!task) throw new ReservationError('VALIDATION_ERROR', 'مهمة النظافة غير موجودة — حدّث الصفحة', 400);
    // QA28 roles: a worker edits only own (or unassigned) tasks —
    // checklist/notes/status of a colleague's task is supervisor work.
    {
      const perms = req.user!.permissions || [];
      const supervisor = perms.includes('housekeeping.assign') || perms.includes('housekeeping.inspect') || isManagerRole(req.user!);
      if (!supervisor && task.assigned_to && Number(task.assigned_to) !== req.user!.id) {
        throw new ReservationError('NOT_YOUR_TASK', 'المهمة دي مسندة لزميل — لا يمكنك تعديلها، المشرف فقط', 403);
      }
    }

    // Reassignment (manager/supervisor only) — logs history.
    if (assignedTo !== undefined && assignedTo !== null) {
      const perms = req.user!.permissions || [];
      if (!perms.includes('housekeeping.assign') && !perms.includes('housekeeping.operate')) {
        throw new ReservationError('ASSIGN_PERMISSION_REQUIRED', 'إعادة إسناد مهام النظافة للمشرف فقط', 403);
      }
      const selfClaim = Number(assignedTo) === req.user!.id && !task.assigned_to;
      if (!perms.includes('housekeeping.assign') && !selfClaim) throw new ReservationError('ASSIGN_PERMISSION_REQUIRED', 'إعادة إسناد مهام النظافة للمشرف فقط — تقدر تستلم غرفة بلا عامل بنفسك بس', 403);
      if (['SUBMITTED','INSPECTED','READY'].includes(task.status)) throw new ReservationError('REASSIGN_AFTER_SUBMIT', 'لا يمكن إعادة إسناد مهمة بعد تسليمها للفحص — حتى لا يفحص العامل عمله بنفسه', 409);
      await assertHkUser(db, pid, Number(assignedTo));
      const prev = task.assigned_to;
      await db.prepare('UPDATE housekeeping_tasks SET assigned_to = ? WHERE id = ?').run(Number(assignedTo), taskId);
      await db.prepare(
        `INSERT INTO housekeeping_task_history (property_id, task_id, old_status, new_status, actor_id, note)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(pid, taskId, task.status, task.status, req.user!.id, `REASSIGNED: ${prev ?? 'unassigned'} -> ${assignedTo}`);
      task = (await hkTaskRow(db, pid, taskId))!;
    }

    // Checklist ticking: stamp done_at/done_by for newly ticked items so
    // points splits by checklist share are computed, not guessed.
    if (checklistJson !== undefined && checklistJson !== null) {
      const incoming = normalizeChecklist(typeof checklistJson === 'string' ? checklistJson : JSON.stringify(checklistJson));
      const prev = normalizeChecklist(task.checklist_json);
      const prevById = new Map(prev.map((i) => [i.id, i]));
      const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
      const stamped = incoming.map((it) => {
        const old = prevById.get(it.id);
        if (it.done && !(old && old.done)) return { ...it, done_at: now, done_by: req.user!.id };
        if (!it.done) return { ...it, done_at: null, done_by: null };
        return { ...it, done_at: old?.done_at || now, done_by: old?.done_by ?? req.user!.id };
      });
      await db.prepare('UPDATE housekeeping_tasks SET checklist_json = ? WHERE id = ?').run(JSON.stringify(stamped), taskId);
      task = (await hkTaskRow(db, pid, taskId))!;
    }

    if (lostFoundNotes !== undefined && lostFoundNotes !== null) {
      await db.prepare('UPDATE housekeeping_tasks SET lost_found_notes = ? WHERE id = ?').run(String(lostFoundNotes), taskId);
    }
    if (notes !== undefined && notes !== null) {
      await db.prepare('UPDATE housekeeping_tasks SET notes = ? WHERE id = ?').run(String(notes), taskId);
    }

    if (status) {
      task = (await hkTaskRow(db, pid, taskId))!;
      // The old free dropdown is gone: every move goes through the state
      // machine (validateTransition), with inspector separation.
      const updated = await applyTaskTransition(db, pid, task, String(status), req.user!, {
        score: score === undefined ? null : Number(score),
        note: note || ''
      });
      broadcastEvent(pid, 'HOUSEKEEPING_CHANGED', { taskId, status });
      return { task: await hkTaskView(db, pid, updated as unknown as Record<string, unknown>) };
    }
    task = (await hkTaskRow(db, pid, taskId))!;
    return { task: await hkTaskView(db, pid, task as unknown as Record<string, unknown>) };
  });
  res.json(out);
});

opsRouter.get('/housekeeping/board', requireAuth, requirePermission('housekeeping.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const today = formatDateISO();
  const workDate = String(req.query.workDate || today);

  const roomStats = await db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN hk_status = 'CLEAN' THEN 1 ELSE 0 END) AS clean,
         SUM(CASE WHEN hk_status = 'READY' THEN 1 ELSE 0 END) AS ready,
         SUM(CASE WHEN hk_status = 'DIRTY' THEN 1 ELSE 0 END) AS dirty,
         SUM(CASE WHEN hk_status = 'CLEANING' THEN 1 ELSE 0 END) AS cleaning,
         SUM(CASE WHEN hk_status = 'INSPECTED' THEN 1 ELSE 0 END) AS inspected,
         SUM(CASE WHEN status IN ('MAINTENANCE','OUT_OF_SERVICE') THEN 1 ELSE 0 END) AS oos,
         SUM(CASE WHEN status = 'AVAILABLE' AND hk_status IN ('CLEAN','READY') THEN 1 ELSE 0 END) AS vacant_clean,
         SUM(CASE WHEN status IN ('AVAILABLE','DIRTY') AND hk_status = 'DIRTY' THEN 1 ELSE 0 END) AS vacant_dirty
       FROM rooms WHERE property_id = ? AND is_active = true`
    )
    .get(pid) as Record<string, number>;

  const taskStats = await db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'READY' THEN 1 ELSE 0 END) AS ready,
         SUM(CASE WHEN status = 'SUBMITTED' THEN 1 ELSE 0 END) AS submitted,
         SUM(CASE WHEN status = 'NEEDS_RECLEAN' THEN 1 ELSE 0 END) AS reclean,
         SUM(CASE WHEN status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD') THEN 1 ELSE 0 END) AS open
       FROM housekeeping_tasks WHERE property_id = ? AND work_date = ?`
    )
    .get(pid, workDate) as Record<string, number>;

  // Blocking arrivals: arrival today AND room not ready.
  const blocking = await db
    .prepare(
      `SELECT s.id AS stay_id, s.room_id, r.room_number, r.hk_status, g.full_name_ar AS guest_name,
              s.early_check_in_requested, s.early_check_in_time, g.vip_level,
              ht.id AS task_id, ht.status AS task_status, ht.assigned_to, u.full_name AS assigned_name, ht.due_at
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       JOIN guests g ON g.id = b.primary_guest_id
       LEFT JOIN housekeeping_tasks ht ON ht.room_id = s.room_id AND ht.work_date = ?
         AND ht.status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')
       LEFT JOIN users u ON u.id = ht.assigned_to
       WHERE s.property_id = ? AND s.check_in_date = ? AND s.status = 'CONFIRMED'
         AND r.hk_status IN ('DIRTY','CLEANING','INSPECTED')
       ORDER BY g.vip_level DESC, s.early_check_in_time ASC NULLS LAST, r.room_number`
    )
    .all(workDate, pid, workDate) as Array<Record<string, unknown>>;

  const earlyWaiting = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM stays s WHERE s.property_id = ? AND s.check_in_date = ? AND s.status = 'CONFIRMED'
       AND s.early_check_in_requested = true
       AND EXISTS (SELECT 1 FROM rooms r WHERE r.id = s.room_id AND r.hk_status IN ('DIRTY','CLEANING','INSPECTED'))`
    )
    .get(pid, workDate) as { c: number };

  const checkoutsPending = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM stays WHERE property_id = ? AND check_out_date = ? AND status = 'CHECKED_IN'`
    )
    .get(pid, workDate) as { c: number };

  const vipArrivals = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM stays s JOIN bookings b ON b.id = s.booking_id JOIN guests g ON g.id = b.primary_guest_id
       WHERE s.property_id = ? AND s.check_in_date = ? AND s.status = 'CONFIRMED' AND UPPER(COALESCE(g.vip_level, 'STANDARD')) NOT IN ('', 'STANDARD')`
    )
    .get(pid, workDate) as { c: number };

  const nowStamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const slaDue = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM housekeeping_tasks
       WHERE property_id = ? AND work_date = ? AND due_at IS NOT NULL AND due_at <= ?
         AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')`
    )
    .get(pid, workDate, nowStamp) as { c: number };

  // Average cleaning minutes, computed in JS (julianday is
  // SQLite-only). AVG ignores NULLs in SQL, so unparseable timestamps
  // are skipped and no countable rows average to null — exactly the
  // old AVG((julianday(completed_at)-julianday(started_at))*24*60).
  // Timestamps arrive as ISO (pg timestamptz, e.g. '... +00') or
  // legacy SQLite space-format (UTC) — normalise like reportsService.
  const parseTsMs = (s: string): number => {
    let t = String(s || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return new Date(`${t}T00:00:00Z`).getTime();
    if (!t.includes('T')) t = t.replace(' ', 'T');
    if (/[+-]\d{2}$/.test(t)) t += ':00';
    else if (!/[Zz]$/.test(t) && !/[+-]\d{2}:\d{2}$/.test(t)) t += 'Z';
    return new Date(t).getTime();
  };
  const avgRows = await db
    .prepare(
      `SELECT started_at, completed_at FROM housekeeping_tasks
       WHERE property_id = ? AND work_date = ? AND status = 'READY' AND started_at IS NOT NULL AND completed_at IS NOT NULL`
    )
    .all(pid, workDate) as Array<{ started_at: string; completed_at: string }>;
  let avgMinSum = 0;
  let avgMinCount = 0;
  for (const r of avgRows) {
    const ms = parseTsMs(r.completed_at) - parseTsMs(r.started_at);
    if (!Number.isFinite(ms)) continue;
    avgMinSum += ms / 60000;
    avgMinCount += 1;
  }
  const avgMin = avgMinCount > 0 ? avgMinSum / avgMinCount : null;

  const todayTotal = Number(taskStats.total || 0);
  const todayReady = Number(taskStats.ready || 0);
  const progressPct = todayTotal > 0 ? Math.round((todayReady / todayTotal) * 100) : 100;

  // Floor heat map: per floor, rooms by hk_status.
  const floors = await db
    .prepare(
      `SELECT f.id AS floor_id, f.name_ar AS floor_name, r.id AS room_id, r.room_number, r.hk_status, r.status
       FROM floors f JOIN rooms r ON r.floor_id = f.id
       WHERE f.property_id = ? AND r.property_id = ? AND r.is_active = true
       ORDER BY f.floor_number, r.room_number`
    )
    .all(pid, pid) as Array<{ floor_id: number; floor_name: string; room_id: number; room_number: string; hk_status: string; status: string }>;
  const heatMap: Array<{ floor_id: number; floor_name: string; rooms: Array<{ room_id: number; room_number: string; hk_status: string; status: string }> }> = [];
  for (const fl of floors) {
    let f = heatMap.find((x) => x.floor_id === fl.floor_id);
    if (!f) {
      f = { floor_id: fl.floor_id, floor_name: fl.floor_name, rooms: [] };
      heatMap.push(f);
    }
    f.rooms.push({ room_id: fl.room_id, room_number: fl.room_number, hk_status: fl.hk_status, status: fl.status });
  }

  res.json({
    workDate,
    kpis: {
      totalRooms: roomStats.total || 0,
      clean: roomStats.clean || 0,
      ready: roomStats.ready || 0,
      dirty: roomStats.dirty || 0,
      cleaning: roomStats.cleaning || 0,
      inspectedPending: Number(taskStats.submitted || 0),
      outOfService: roomStats.oos || 0,
      vacantClean: roomStats.vacant_clean || 0,
      vacantDirty: roomStats.vacant_dirty || 0,
      vipArrivals: vipArrivals.c || 0,
      blockingArrivals: blocking.length,
      earlyCheckinsWaiting: earlyWaiting.c || 0,
      checkoutsPending: checkoutsPending.c || 0,
      slaDueNow: slaDue.c || 0,
      tasksToday: todayTotal,
      tasksReadyToday: todayReady,
      todayProgressPct: progressPct,
      avgCleaningMinutes: avgMin !== null ? Math.round(avgMin) : null
    },
    blocking: hkCanSeeAll(req) ? blocking : blocking.map((b)=>({ ...b, guest_name: null })),
    heatMap
  });
});

opsRouter.get('/housekeeping/team', requireAuth, requirePermission('housekeeping.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const workDate = String(req.query.workDate || formatDateISO());
  const nextWorkDate = /^\d{4}-\d{2}-\d{2}$/.test(workDate) ? new Date(new Date(`${workDate}T00:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10) : workDate;
  const keepers = await listHousekeepers(db, pid);
  const team = await Promise.all(keepers.map(async (k) => {
    const attendance = await attendanceStatusFor(db, pid, k.employee_id, k.user_id, workDate);
    const load = k.user_id
      ? (await db.prepare(
          `SELECT COUNT(*) AS open, SUM(CASE WHEN status = 'READY' THEN 1 ELSE 0 END) AS done
           FROM housekeeping_tasks WHERE property_id = ? AND assigned_to = ? AND work_date = ?`
        ).get(pid, k.user_id, workDate) as { open: number; done: number })
      : { open: 0, done: 0 };
    const pts = k.employee_id
      ? (await db.prepare(
          `SELECT COALESCE(SUM(points), 0) AS p FROM housekeeping_points_ledger WHERE property_id = ? AND employee_id = ? AND period_day = ?`
        ).get(pid, k.employee_id, workDate) as { p: number }).p
      : 0;
    const avg = k.user_id
      ? (await db.prepare(
          `SELECT AVG(inspection_score) AS a FROM housekeeping_tasks WHERE property_id = ? AND assigned_to = ? AND status = 'READY' AND inspection_score IS NOT NULL AND completed_at >= ? AND completed_at < ?`
        ).get(pid, k.user_id, workDate, nextWorkDate) as { a: number | null }).a
      : null;
    return {
      employee_id: k.employee_id,
      user_id: k.user_id,
      full_name: k.full_name,
      shift_name: k.shift_name,
      attendance,
      open_tasks: Number(load.open || 0),
      done_tasks: Number(load.done || 0),
      points_today: Number(pts || 0),
      avg_score: avg !== null ? Math.round(avg * 10) / 10 : null
    };
  }));
  const seeTeam = req.user!.permissions.includes('housekeeping.view_team') || req.user!.permissions.includes('housekeeping.assign');
  res.json({ workDate, team: seeTeam ? team : team.filter((t)=>t.user_id===req.user!.id) });
});

opsRouter.get('/housekeeping/leaderboard', requireAuth, requirePermission('housekeeping.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const period = (String(req.query.period || 'day') === 'week' ? 'week' : String(req.query.period || 'day') === 'month' ? 'month' : 'day') as 'day' | 'week' | 'month';
  const refDate = String(req.query.date || formatDateISO());
  const board = await hkLeaderboard(db, pid, period, refDate);
  const settings = await getHkSettings(db, pid);
  // Housekeepers without view_team see only their own row.
  const perms = req.user!.permissions || [];
  const canSeeAll = perms.includes('housekeeping.view_team') || perms.includes('housekeeping.assign');
  const rows = canSeeAll ? board : board.filter((r) => r.user_id === req.user!.id);
  res.json({ period, refDate, pointsEnabled: settings.pointsEnabled, leaderboard: rows });
});

opsRouter.get('/housekeeping/points-settings', requireAuth, requirePermission('housekeeping.points_manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json({ settings: await getHkSettingsRaw(db, req.user!.propertyId) });
});

opsRouter.get('/housekeeping/templates', requireAuth, requirePermission('housekeeping.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const templates = await db
    .prepare(
      `SELECT * FROM housekeeping_checklist_templates WHERE property_id = ? AND is_active = true ORDER BY task_type, sort_order`
    )
    .all(req.user!.propertyId);
  res.json({ templates });
});

opsRouter.post('/housekeeping/templates', requireAuth, requirePermission('housekeeping.assign'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const { taskType, itemLabelAr, itemLabelEn, isRequired } = req.body || {};
  if (!taskType || !itemLabelAr) return res.status(400).json({ error: 'INVALID_TEMPLATE', message: 'نوع المهمة واسم البند بالعربي مطلوبان' });
  const maxOrd = await db
    .prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM housekeeping_checklist_templates WHERE property_id = ? AND task_type = ?')
    .get(req.user!.propertyId, taskType) as { m: number };
  const ins = await db
    .prepare(
      `INSERT INTO housekeeping_checklist_templates (property_id, task_type, item_label_ar, item_label_en, is_required, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(req.user!.propertyId, taskType, itemLabelAr, itemLabelEn || '', isRequired ? true : false, (maxOrd.m || 0) + 1);
  res.status(201).json({ id: Number(ins.lastInsertRowid) });
});

// ===== LOST & FOUND =====
opsRouter.get('/housekeeping/lost-found', requireAuth, requirePermission('housekeeping.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const status = String(req.query.status || '');
  const rows = await db
    .prepare(
      `SELECT lf.*, r.room_number, u.full_name AS found_by_name
       FROM lost_found_items lf
       LEFT JOIN rooms r ON r.id = lf.room_id
       LEFT JOIN users u ON u.id = lf.found_by
       WHERE lf.property_id = ? ${status ? 'AND lf.status = ?' : ''}
       ORDER BY lf.id DESC LIMIT 200`
    )
    .all(pid, ...(status ? [status] : []));
  res.json({ items: rows });
});

opsRouter.post('/housekeeping/lost-found', requireAuth, requirePermission('housekeeping.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { roomId, stayId, taskId, itemName, description, notes } = req.body || {};
  if (!itemName) return res.status(400).json({ error: 'ITEM_NAME_REQUIRED', message: 'اكتب اسم الحاجة اللي لقيتها أولاً' });
  const ins = await db
    .prepare(
      `INSERT INTO lost_found_items (property_id, room_id, stay_id, task_id, item_name, description, found_by, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      pid,
      roomId ? Number(roomId) : null,
      stayId ? Number(stayId) : null,
      taskId ? Number(taskId) : null,
      String(itemName),
      description || '',
      req.user!.id,
      notes || ''
    );
  broadcastEvent(pid, 'HOUSEKEEPING_CHANGED', { lostFoundId: Number(ins.lastInsertRowid) });
  res.status(201).json({ id: Number(ins.lastInsertRowid) });
});

opsRouter.patch('/housekeeping/lost-found/:id', requireAuth, requirePermission('housekeeping.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  const { status, claimedByName, handedTo, notes } = req.body || {};
  const item = await db.prepare('SELECT * FROM lost_found_items WHERE id = ? AND property_id = ?').get(id, pid) as { id: number } | undefined;
  if (!item) return res.status(404).json({ error: 'NOT_FOUND', message: 'عنصر المفقودات غير موجود — حدّث الصفحة وحاول تاني.' });
  if (status && !['HELD', 'CLAIMED', 'DISPOSED', 'HANDED_TO_GUEST'].includes(status)) {
    return res.status(400).json({ error: 'INVALID_STATUS', message: 'حالة المفقودات غير صالحة — اختر حالة من القائمة.' });
  }
  await db.prepare(
    `UPDATE lost_found_items SET
       status = COALESCE(?, status),
       claimed_by_name = COALESCE(?, claimed_by_name),
       claimed_at = CASE WHEN ? IN ('CLAIMED','HANDED_TO_GUEST') THEN ? ELSE claimed_at END,
       handed_to = COALESCE(?, handed_to),
       notes = COALESCE(?, notes)
     WHERE id = ?`
  ).run(status ?? null, claimedByName ?? null, status || '', new Date().toISOString(), handedTo ?? null, notes ?? null, id);
  res.json({ ok: true });
});

// ===== HR & PAYROLL =====
opsRouter.get('/hr/overview', requireAuth, requirePermission('hr.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const employees = await db.prepare('SELECT * FROM employees WHERE property_id = ? ORDER BY id').all(pid) as Array<Record<string, unknown>>;
  const attendance = await db
    .prepare(
      `SELECT al.*, e.full_name, e.department FROM attendance_logs al JOIN employees e ON e.id = al.employee_id
       WHERE al.property_id = ? ORDER BY al.work_date DESC LIMIT 100`
    )
    .all(pid);
  const leaves = await db
    .prepare(
      `SELECT lr.*, e.full_name, e.department FROM leave_requests lr JOIN employees e ON e.id = lr.employee_id
       WHERE lr.property_id = ? ORDER BY lr.id DESC LIMIT 50`
    )
    .all(pid);
  const payroll = await db
    .prepare(
      `SELECT pe.*, e.full_name, e.department FROM payroll_entries pe JOIN employees e ON e.id = pe.employee_id
       WHERE pe.property_id = ? ORDER BY pe.period_month DESC, pe.id DESC LIMIT 100`
    )
    .all(pid);
  // HR dashboard numbers (new overview fields; the legacy arrays above
  // keep feeding the old page until the frontend replaces it).
  const today = await todayBoard(db, pid);
  const currentMonth = formatDateISO().slice(0, 7); // Cairo month (QA 2026-12-27)
  const currentRun = await db
    .prepare(`SELECT * FROM payroll_runs WHERE property_id = ? AND period_month = ? ORDER BY id DESC LIMIT 1`)
    .get(pid, currentMonth) as { voucher_number?: string; status?: string; net_total?: number } | undefined;
  const openAdvances = await db
    .prepare(
      `SELECT a.*, e.full_name, e.employee_code FROM employee_advances a JOIN employees e ON e.id = a.employee_id
       WHERE a.property_id = ? AND a.status IN ('PENDING_APPROVAL','APPROVED','DISBURSED','RECOVERING') ORDER BY a.id DESC`
    )
    .all(pid);
  const payDay = Number(await getSetting(db, pid, 'hr_pay_day', '28'));
  res.json({
    employees: employees.map((e) => stripSalaryFields(e, req.user!)),
    attendance,
    leaves,
    payroll,
    today,
    payDay,
    currentRun: currentRun
      ? {
          voucherNumber: currentRun.voucher_number,
          status: currentRun.status,
          netTotal: canViewSalaries(req.user!) ? currentRun.net_total : undefined
        }
      : null,
    openAdvances,
    pointsTop5: (await pointsLeaderboard(db, pid, 'month')).slice(0, 5)
  });
});

opsRouter.post('/hr/employees', requireAuth, requirePermission('hr.manage'), async (req: AuthedRequest, res) => {
  // Delegates to the same service as POST /hr/employees in hrRoutes
  // (user linking, allowances, salary history) — whichever router
  // wins the mount order, the behaviour is identical.
  const db = getDb();
  const { employeeCode, fullName, department, jobTitle, phone, hireDate, baseSalary, shiftName, userId, nationalId, allowances, salaryEffectiveFrom, defaultContainerId } = req.body || {};
  try {
    const emp = await withTransaction(async () =>
      await createEmployee(db, req.user!.propertyId, {
        employeeCode, fullName, department, jobTitle, phone, hireDate,
        baseSalary: baseSalary ?? 0, shiftName, userId, nationalId,
        allowances, salaryEffectiveFrom, defaultContainerId
      }, req.user!)
    );
    res.status(201).json({ id: emp.id });
  } catch (err) {
    const e = err as { statusCode?: number; code?: string; message?: string };
    res.status(e.statusCode || 400).json({ error: e.code || 'SERVER_ERROR', message: e.message || 'Unexpected error' });
  }
});

opsRouter.post('/hr/attendance', requireAuth, requirePermission('hr.manage'), async (req: AuthedRequest, res) => {
  const { employeeId, workDate, shiftName, status, notes } = req.body || {};
  await getDb()
    .prepare(
      `INSERT INTO attendance_logs (property_id, employee_id, work_date, shift_name, check_in_at, status, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (employee_id, work_date) DO UPDATE SET
         property_id = excluded.property_id, shift_name = excluded.shift_name,
         check_in_at = excluded.check_in_at, status = excluded.status, notes = excluded.notes`
    )
    .run(req.user!.propertyId, Number(employeeId), workDate || formatDateISO(), shiftName || 'MORNING', new Date().toISOString(), status || 'PRESENT', notes || '');
  res.status(201).json({ ok: true });
});

// Legacy payroll endpoint DISABLED (Batch A critical guards): it
// posted salary money directly with no approval. Payroll now runs
// ONLY through the approved payroll run (POST /api/hr/payroll/runs
// -> submit -> approve -> pay). 410 Gone, Arabic, nothing written.
opsRouter.post('/hr/payroll', requireAuth, requirePermission('hr.manage'), async (_req: AuthedRequest, res) => {
  res.status(410).json({
    error: 'LEGACY_PAYROLL_DISABLED',
    message: 'صرف الرواتب من هذا المسار القديم موقوف نهائيًا — الرواتب تُصرف فقط من مسيّر رواتب معتمد (الموارد البشرية ← الرواتب ← إنشاء مسيّر ثم اعتماده ثم الصرف)'
  });
});

// ===== REPORTS CENTER & EXCEL EXPORT =====
// Professional reports (comparison program item 1): 9 V1-style tabs
// (no electricity tab), ready-made period presets, one CSV per tab,
// print. READ-ONLY — every figure comes from the same live sources
// the GL page uses (see server/services/reportsService.ts).
opsRouter.get('/reports/summary', requireAuth, requirePermission('reports.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  let range;
  try {
    range = parseReportRange(req.query as Record<string, unknown>);
  } catch (e) {
    if (e instanceof ReportRangeError) {
      return res.status(400).json({ error: 'INVALID_RANGE', message: e.message });
    }
    throw e;
  }
  const data = await getReportsData(db, pid, range);
  // Full original statements object (same functions, same range) so the
  // old shape stays exactly backward compatible.
  const statements = await getFinancialStatements(db, pid, range.startDate, range.endDate);

  // Money scoping: reports.view alone (HR, storekeeper, restaurant
  // manager) must not carry financial statements / cash / payments.
  // Full money sections need accounting.view or owner_reports.view.
  const perms = req.user!.permissions || [];
  const canMoney = perms.includes('accounting.view') || perms.includes('owner_reports.view');
  const body: Record<string, unknown> = {
    period: data.period,
    // QA28: `today` carried room revenue / collected / expenses to
    // reports.view-only roles (storekeeper, HR, restaurant) even
    // though hotelKpis was nulled — same money rule as below.
    today: canMoney ? data.today
      : { ...data.today, roomRevenue: null, collectedIn: null, expensesApproved: null },
    hotelKpis: canMoney ? data.hotelKpis
      : { ...data.hotelKpis, adr: null, revPar: null, totalRoomRevenue: null },
    revenueByRoom: canMoney ? data.revenueByRoom : [],
    // QA28 roles: roomPerformance carried revenue/ADR/RevPAR and
    // approvalStats/rejections carried amounts to reports.view-only
    // roles (storekeeper/restaurant/HR/treasurer) even though the
    // totals were nulled — same money rule, server-side.
    roomPerformance: canMoney ? data.roomPerformance
      : data.roomPerformance.map((r) => ({ ...r, revenue: null, adr: null, revPar: null })),
    occupancyDaily: data.occupancyDaily,
    roomStatus: data.roomStatus,
    // Payroll totals only for HR / money roles — reports.view alone
    // (storekeeper, restaurant) must not see salary aggregates.
    staff: (canMoney || perms.includes('hr.view')) ? data.staff
      : { attendance: data.staff.attendance, payrollRuns: [], openAdvances: { count: 0, remainingTotal: 0 } },
    bookingsBySource: data.bookingsBySource,
    approvalStats: canMoney ? data.approvalStats
      : data.approvalStats.map((r) => ({ ...r, total_amount: null })),
    rejections: canMoney ? data.rejections
      : data.rejections.map((r) => ({ ...r, amount: null }))
  };
  if (canMoney) {
    Object.assign(body, {
      financial: data.financial,
      expenses: data.expenses,
      payments: data.payments,
      transfers: data.transfers,
      cashBoxes: data.cashBoxes,
      fbSummary: data.fbSummary,
      laundrySummary: data.laundrySummary,
      toursSummary: data.toursSummary,
      fbRange: data.fbRange,
      laundryRange: data.laundryRange,
      toursRange: data.toursRange,
      trialBalance: data.financial.trialBalance,
      statements
    });
  } else {
    Object.assign(body, {
      financial: null, expenses: [], payments: [], transfers: [], cashBoxes: [],
      fbSummary: null, laundrySummary: null, toursSummary: null,
      fbRange: null, laundryRange: null, toursRange: null,
      trialBalance: null, statements: null
    });
  }
  res.json(body);
});

opsRouter.get('/reports/export', requireAuth, requirePermission('reports.export'), requirePermission('accounting.view', 'owner_reports.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const tb = await getTrialBalance(db, pid);
  const bookings = await db
    .prepare(
      `SELECT bk.booking_number, g.full_name_ar AS guest_name, bk.status, bk.created_at
       FROM bookings bk JOIN guests g ON g.id = bk.primary_guest_id WHERE bk.property_id = ? ORDER BY bk.id DESC`
    )
    .all(pid);
  const payments = await db
    .prepare('SELECT payment_number, direction, payment_method, amount, status, gateway_status, created_at FROM payments WHERE property_id = ? ORDER BY id DESC')
    .all(pid);

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet((tb.accounts as Array<Record<string, unknown>>).map(safeSheetRow)), 'TrialBalance');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet((bookings as Array<Record<string, unknown>>).map(safeSheetRow)), 'Bookings');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet((payments as Array<Record<string, unknown>>).map(safeSheetRow)), 'Payments');

  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="kelany-hms-report.xlsx"');
  res.send(buf);
});

// One CSV per report tab. Same range rules as /reports/summary.
opsRouter.get('/reports/:tab/csv', requireAuth, requirePermission('reports.export'), async (req: AuthedRequest, res) => {
  const tab = String(req.params.tab || '');
  if (!(REPORT_TABS as string[]).includes(tab)) {
    return res.status(400).json({ error: 'UNKNOWN_TAB', message: `tab must be one of: ${REPORT_TABS.join(', ')}` });
  }
  let range;
  try {
    range = parseReportRange(req.query as Record<string, unknown>);
  } catch (e) {
    if (e instanceof ReportRangeError) {
      return res.status(400).json({ error: 'INVALID_RANGE', message: e.message });
    }
    throw e;
  }
  const perms = req.user!.permissions || [];
  const canMoney = perms.includes('accounting.view') || perms.includes('owner_reports.view');
  const moneyTabs = ['overview', 'financial', 'cashflow', 'expenses', 'payments', 'transfers', 'room-performance'];
  if (!canMoney && moneyTabs.includes(tab)) {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'تقارير المال للمحاسبة أو المالك فقط' });
  }
  const data = await getReportsData(getDb(), req.user!.propertyId, range);
  // QA 2026-12-25: the staff CSV bypassed the summary route's money
  // scoping — reports.export alone (fd/restaurant manager) received
  // open-advance remaining totals. Same rule as /reports/summary.
  if (!(canMoney || perms.includes('hr.view'))) {
    data.staff = { attendance: data.staff.attendance, payrollRuns: [], openAdvances: { count: 0, remainingTotal: 0 } };
  }
  const csv = buildReportCsv(tab as ReportTab, data);
  const fileName = `kelany-report-${tab}-${range.startDate}_${range.endDate}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.send(csv);
});

