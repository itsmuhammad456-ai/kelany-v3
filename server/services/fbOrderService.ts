// ===== BUFFET ORDER CREATION (shared by the route and the approval executor) =====
// POST /fb/orders used to own this whole flow inline, which meant a
// >10% discount could only hard-block with a 403: the cashier was
// stuck mid-rush and the manager had to log in and re-enter the
// order. Now the creation core lives here, so the route can submit a
// >10% discount as a draft approval request (FB_ORDER_DISCOUNT) and
// the approval executor creates the order with exactly the same code
// (same pricing, stock deduction, journal, folio charge, cash move)
// when the manager approves. The route file keeps importing the four
// helpers below, so every other handler is untouched.
import type { Db } from '../db/database.ts';
import { formatDateISO, parseStrictDecimal, parseStrictMoney, roundMoney } from '../utils/crypto.ts';
import { type AuthUser, writeArabicAuditLog } from '../middleware/auth.ts';
import { getAccountIdByRole, getCostCenterIdByCode, nextSequenceNumber, postJournalEntry, type JournalLineInput } from './accountingService.ts';
import { ReservationError } from './reservationService.ts';
import { getBaseCurrency, getStoredRate } from './fxService.ts';
import { recordStockMovement } from './inventoryService.ts';
import { applyContainerDelta, getBoxIdByDepartment, resolveCashTarget, type ResolvedCashTarget } from './cashContainerService.ts';
import { assertPosContainerCurrency, payFxResponse, posFxColumns, posFxLabelAr, resolvePosPaymentFx, settlePosFx, type PosFx } from './paymentFxService.ts';
import { broadcastEvent } from '../ws.ts';
import { assertBusinessDayOpen } from './dayLockService.ts';
import { assertMethodContainerLink } from './paymentMethodService.ts';


export type FbOrderUser = AuthUser;

// Every buffet operation is written to fb_operations_log (date, type,
// amount, Arabic description, the employee who did it) — the operations
// log Muhammad's first system showed. The audit log is per-entity; this
// log is the buffet's own day book.
export async function logFbOperation(
  db: Db,
  params: {
    propertyId: number;
    type: 'ORDER' | 'STAFF_PAYMENT' | 'STAFF_SETTLEMENT' | 'BUFFET_SETTLEMENT' | 'STOCK' | 'WASTE' | 'EXPENSE' | 'CREDIT_PAYMENT';
    reference: string;
    amount: number;
    descriptionAr: string;
    userId?: number | null;
  }
): Promise<void> {
  await db.prepare(
    `INSERT INTO fb_operations_log (property_id, operation_type, reference_number, amount, description_ar, employee_id)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(params.propertyId, params.type, params.reference, roundMoney(params.amount), params.descriptionAr, params.userId ?? null);
}

// Folio charges are summed by getBookingFinancialSummary() in the
// BOOKING currency, but service prices (buffet / laundry / tours) are
// priced in the BASE currency. Copying the base amount 1:1 into a
// foreign-currency folio was the screenshot bug again (a 240 EGP buffet
// order on a USD booking showed as 240 USD, over by ~235 USD). Convert
// once, at the latest stored base→booking rate; refuse when no rate is
// known instead of silently mis-adding. The journal entry stays in
// base currency (the GL is base-denominated) — only the folio row is
// converted, because the folio is read in the booking currency.
export async function folioAmountInBookingCurrency(
  db: Db,
  pid: number,
  bookingCurrency: string,
  baseAmount: number
): Promise<number> {
  const base = await getBaseCurrency(db, pid);
  if (!bookingCurrency || bookingCurrency.toUpperCase() === base.toUpperCase()) return roundMoney(baseAmount);
  const stored = await getStoredRate(db, pid, base, bookingCurrency);
  if (!stored) {
    throw new ReservationError(
      'FX_RATE_UNKNOWN',
      `لا يوجد سعر صرف معروف من ${base} إلى ${bookingCurrency} — لا يمكن ترحيل المبلغ على فاتورة الحجز`,
      400
    );
  }
  return roundMoney(baseAmount * stored.rate);
}

export async function deductFbStock(
  db: Db,
  params: { propertyId: number; itemId: number; quantity: number; menuItemName: string; preferredWarehouseId?: number | null; sourceId?: string; user: Parameters<typeof recordStockMovement>[1]['user'] }
): Promise<number> {
  const qty = roundMoney(params.quantity);
  if (qty <= 0) return 0;
  const warehouses = await db
    .prepare(
      `SELECT id FROM warehouses WHERE property_id = ? AND department = 'FB'
       ORDER BY CASE WHEN code = 'WH-FRIDGE' THEN 0 WHEN code = 'WH-FB' THEN 1 ELSE 2 END, id`
    )
    .all(params.propertyId) as Array<{ id: number }>;
  const ordered = [...warehouses];
  if (params.preferredWarehouseId && !ordered.some((w) => w.id === params.preferredWarehouseId)) {
    ordered.unshift({ id: params.preferredWarehouseId });
  }
  let total = 0;
  for (const w of ordered) {
    const bal = await db.prepare('SELECT quantity FROM stock_balances WHERE warehouse_id = ? AND item_id = ?').get(w.id, params.itemId) as
      | { quantity: number }
      | undefined;
    total = roundMoney(total + (bal?.quantity || 0));
  }
  if (total < qty) {
    const item = await db.prepare('SELECT name_ar FROM inventory_items WHERE id = ?').get(params.itemId) as { name_ar: string } | undefined;
    throw new ReservationError(
      'NEGATIVE_STOCK_BLOCKED',
      `الرصيد غير كافٍ من ${item?.name_ar || ''} في كل مواقع البوفيه (المتاح: ${total}، المطلوب: ${qty})`,
      409
    );
  }
  let remaining = qty;
  let totalCost = 0;
  for (const w of ordered) {
    if (remaining <= 0) break;
    const bal = await db.prepare('SELECT quantity FROM stock_balances WHERE warehouse_id = ? AND item_id = ?').get(w.id, params.itemId) as
      | { quantity: number }
      | undefined;
    const take = Math.min(remaining, bal?.quantity || 0);
    if (take <= 0) continue;
    const mov = await recordStockMovement(db, {
      propertyId: params.propertyId,
      warehouseId: w.id,
      itemId: params.itemId,
      movementType: 'POS_DEDUCTION',
      quantity: take,
      sourceModule: 'FB_POS',
      sourceId: params.sourceId || '',
      notes: `POS: ${params.menuItemName}`,
      user: params.user,
      postAccounting: false
    });
    totalCost = roundMoney(totalCost + mov.totalCost);
    remaining = roundMoney(remaining - take);
  }
  return totalCost;
}

// Recipe-link guard (program item 7, GAP §7): a RECIPE item with no
// ingredients — or a STOCK item with no linked raw material — used to
// sell silently with NO stock deduction at all (the ingredient loop
// simply ran over zero rows and the cost fell back to cost_price).
// That breaks "recipes deduct stock exactly": the sale looks fine
// while the store never moves. Refuse 409 with a clear Arabic message
// so the manager fixes the recipe/link instead of the stock drifting.
// Called by createFbOrder AND the PATCH edit path (same rule twice).
export async function assertMenuItemStockLinked(
  db: Db,
  mi: { id: number; name_ar: string; item_type: string; inventory_item_id: number | null }
): Promise<void> {
  if (mi.item_type === 'RECIPE') {
    const n = await db.prepare('SELECT COUNT(*) AS c FROM recipe_ingredients WHERE menu_item_id = ?').get(mi.id) as { c: number };
    if (Number(n?.c || 0) === 0) {
      throw new ReservationError(
        'RECIPE_MISSING',
        `الصنف «${mi.name_ar}» من نوع وصفة لكن ليس له وصفة (لا مكونات) — لا يمكن بيعه قبل أن يحدد المدير مكوناته وكمياتها من تبويب الأصناف والوصفات`,
        409
      );
    }
  } else if (mi.item_type === 'STOCK' && !mi.inventory_item_id) {
    throw new ReservationError(
      'STOCK_LINK_MISSING',
      `الصنف «${mi.name_ar}» من نوع مخزني لكنه غير مربوط بخامة — لا يمكن بيعه قبل أن يربطه المدير بخامة من تبويب الأصناف والوصفات`,
      409
    );
  }
}

// Last confirmed (non-voided) ROOM_CHARGE order of a booking, with its
// lines — the source of "repeat last order". Archived orders count:
// a closed card's last order is still the guest's last order.
export async function getLastFbOrderForBooking(
  db: Db,
  propertyId: number,
  bookingId: number
): Promise<{ id: number; orderNumber: string; totalAmount: number; createdAt: string; lines: Array<{ menuItemId: number; nameAr: string; nameEn: string; quantity: number; unitPrice: number }> } | null> {
  const ord = await db
    .prepare(
      `SELECT id, order_number, total_amount, created_at FROM pos_orders
       WHERE property_id = ? AND booking_id = ? AND order_type = 'ROOM_CHARGE' AND payment_status != 'VOIDED'
       ORDER BY id DESC LIMIT 1`
    )
    .get(propertyId, bookingId) as { id: number; order_number: string; total_amount: number; created_at: string } | undefined;
  if (!ord) return null;
  const lines = await db
    .prepare(
      `SELECT pol.menu_item_id, pol.quantity, pol.unit_price, mi.name_ar, mi.name_en
       FROM pos_order_lines pol JOIN menu_items mi ON mi.id = pol.menu_item_id
       WHERE pol.pos_order_id = ? ORDER BY pol.id`
    )
    .all(ord.id) as Array<{ menu_item_id: number; quantity: number; unit_price: number; name_ar: string; name_en: string }>;
  return {
    id: ord.id,
    orderNumber: ord.order_number,
    totalAmount: Number(ord.total_amount || 0),
    createdAt: ord.created_at,
    lines: lines.map((l) => ({ menuItemId: l.menu_item_id, nameAr: l.name_ar, nameEn: l.name_en, quantity: Number(l.quantity || 0), unitPrice: Number(l.unit_price || 0) }))
  };
}

// Repeat the guest's last order (program item 7, GAP §7): copies the
// last confirmed order's items + quantities as a NEW order through the
// exact same createFbOrder path (same in-house check, same pricing
// from the current menu, same recipe deduction, same journal/folio).
// Deliberately NOT copied: the discount (a discount needs its own
// reason — and >10% its own manager approval — per order) and the tax
// tick (the order is taxed by the current Settings rule, like a fresh
// order). A menu item that was deleted or deactivated since the last
// order refuses 409 naming it, instead of silently dropping a line
// the guest expects.
export async function repeatLastFbOrder(
  db: Db,
  pid: number,
  user: FbOrderUser,
  bookingId: number
): Promise<{ statusCode: number; body: { orderId: number; orderNumber: string; totalAmount: number; totalCost: number; journalEntryId: number | null; lossWarning: boolean; repeatedFromOrderNumber: string; lines: Array<{ menuItemId: number; nameAr: string; nameEn: string; quantity: number; unitPrice: number }> } }> {
  const last = await getLastFbOrderForBooking(db, pid, bookingId);
  if (!last || last.lines.length === 0) {
    throw new ReservationError(
      'NO_PREVIOUS_ORDER',
      'لا يوجد طلب سابق لهذا النزيل يمكن تكراره — سجّل طلباً جديداً من القائمة أولاً',
      404
    );
  }
  for (const line of last.lines) {
    const mi = await db.prepare('SELECT id, name_ar, is_active FROM menu_items WHERE id = ? AND property_id = ?').get(line.menuItemId, pid) as
      | { id: number; name_ar: string; is_active: boolean }
      | undefined;
    if (!mi) {
      throw new ReservationError(
        'REPEAT_ITEM_MISSING',
        `لا يمكن تكرار الطلب — الصنف «${line.nameAr}» لم يعد موجوداً في القائمة — عدّل الطلب الجديد من القائمة الحالية`,
        409
      );
    }
    if (!mi.is_active) {
      throw new ReservationError(
        'REPEAT_ITEM_UNAVAILABLE',
        `لا يمكن تكرار الطلب — الصنف «${line.nameAr}» موقوف حالياً في القائمة — فعّله المدير أو بدّله من القائمة الحالية`,
        409
      );
    }
  }
  const stay = await db.prepare("SELECT id FROM stays WHERE booking_id = ? AND status = 'CHECKED_IN' ORDER BY id DESC LIMIT 1").get(bookingId) as
    | { id: number }
    | undefined;
  const created = await createFbOrder(db, pid, user, {
    orderType: 'ROOM_CHARGE',
    bookingId,
    stayId: stay ? stay.id : null,
    items: last.lines.map((l) => ({ menuItemId: l.menuItemId, quantity: l.quantity }))
  });
  return {
    statusCode: created.statusCode,
    body: { ...created.body, repeatedFromOrderNumber: last.orderNumber, lines: last.lines.map((l) => ({ menuItemId: l.menuItemId, nameAr: l.nameAr, nameEn: l.nameEn, quantity: l.quantity, unitPrice: l.unitPrice })) }
  };
}

// Credit-customer balance (migration 013), same rule as staffBalance:
// computed from posted orders minus recorded payments — never stored,
// so it can never drift from the ledger. remaining = total ordered
// (not voided) − total paid. A card is OPEN until remaining hits 0.
export async function creditBalance(db: Db, propertyId: number, customerId: number): Promise<{ total: number; paid: number; remaining: number }> {
  const tot = await db
    .prepare(
      `SELECT COALESCE(SUM(total_amount), 0) AS t FROM pos_orders
       WHERE property_id = ? AND credit_customer_id = ? AND payment_status != 'VOIDED'`
    )
    .get(propertyId, customerId) as { t: number };
  const paid = await db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) AS p FROM fb_credit_payments
       WHERE property_id = ? AND customer_id = ?`
    )
    .get(propertyId, customerId) as { p: number };
  const total = roundMoney(Number(tot.t || 0));
  const paidAmt = roundMoney(Number(paid.p || 0));
  return { total, paid: paidAmt, remaining: roundMoney(total - paidAmt) };
}

export async function createFbOrder(
  db: Db,
  pid: number,
  user: FbOrderUser,
  body: Record<string, unknown>
): Promise<{ statusCode: number; body: { orderId: number; orderNumber: string; totalAmount: number; totalCost: number; journalEntryId: number | null; lossWarning: boolean; payment?: ReturnType<typeof payFxResponse> } }> {
  // Night-audit lock (QA 2026-12-24): no buffet order may be created
  // into a closed business day — route, repeat and discount-approval
  // execution all pass through here.
  await assertBusinessDayOpen(db, pid);
  const b = body as Record<string, any>;
  const { orderType, bookingId, stayId, customerName, cashBoxId, containerId, items, discountAmount, applyTax, staffEmployeeId, payMode, creditCustomerId } = b;
  if (!Array.isArray(items) || items.length === 0) {
    throw new ReservationError('VALIDATION_ERROR', 'أضف صنفًا واحدًا على الأقل للطلب.', 400);
  }
  // CREDIT orders (migration 013): a walk-in customer with his own
  // card (sitting in reception) — the employee records the order on
  // the card now, the customer pays when he leaves. The card must be
  // OPEN; a closed card takes no more orders.
  const isCredit = orderType === 'CREDIT';
  let creditCustomer: { id: number; name_ar: string; phone: string; credit_limit: number } | undefined;
  if (isCredit) {
    creditCustomer = await db.prepare("SELECT id, name_ar, phone, credit_limit FROM fb_credit_customers WHERE id = ? AND property_id = ? AND status = 'OPEN'").get(Number(creditCustomerId), pid) as
      | { id: number; name_ar: string; phone: string; credit_limit: number }
      | undefined;
    if (!creditCustomer) {
      throw new ReservationError(
        'CREDIT_CARD_NOT_OPEN',
        'لا يمكن تسجيل طلب على كارت عميل آجل: الكارت غير موجود أو مغلق — افتح كارتاً جديداً للعميل أولاً',
        409
      );
    }
  }
  // STAFF orders (migration 012): a staff member orders from the
  // buffet. payMode PAY_NOW = paid at the till like a walk-in;
  // ON_ACCOUNT = charged to the staff account, collected later or
  // deducted at month end. Stored as order_type 'BUFFET_EXTRA'
  // (the previously unused CHECK value) with buyer_type 'STAFF'.
  const isStaff = orderType === 'STAFF';
  const staffOnAccount = isStaff && (payMode || 'ON_ACCOUNT') === 'ON_ACCOUNT';
  let staffEmployee: { id: number; full_name: string } | undefined;
  if (isStaff) {
    staffEmployee = await db.prepare('SELECT id, full_name FROM employees WHERE id = ? AND property_id = ? AND is_active = true').get(Number(staffEmployeeId), pid) as
      | { id: number; full_name: string }
      | undefined;
    if (!staffEmployee) throw new ReservationError('VALIDATION_ERROR', 'اختر الموظف صاحب طلب البوفيه أولاً', 400);
    if (!staffOnAccount && !cashBoxId && !containerId) throw new ReservationError('VALIDATION_ERROR', 'اختر الحاوية أولاً لإتمام الدفع.', 400);
  }

  // F&B/POS tax is opt-in like booking tax: only when the hotel enabled
  // it in Settings (pos_tax_enabled) AND the cashier ticked the VAT box
  // on this order. applyTax absent = old behaviour (tax when enabled).
  const prop = await db.prepare('SELECT tax_rate, pos_tax_enabled FROM properties WHERE id = ?').get(pid) as { tax_rate: number; pos_tax_enabled: boolean };
  const taxWanted = applyTax === undefined ? true : Boolean(applyTax);
  const defaultWh = await db.prepare("SELECT id FROM warehouses WHERE property_id = ? AND department = 'FB' LIMIT 1").get(pid) as { id: number } | undefined;

  let subtotal = 0;
  let totalCost = 0;
  // stockedCost = cost of RECIPE/STOCK lines only. NON_STOCK cost
  // (e.g. a lunch meal bought from an outside restaurant) is already
  // expensed when the restaurant is paid (POST /fb/external-purchase),
  // so the order journal must NOT post COGS for it again — that would
  // double-count the cost. totalCost still carries the FULL cost for
  // profit reporting (sale − cost per line).
  let stockedCost = 0;
  let lossWarning = false;
  const resolvedLines: Array<{ menuItemId: number; nameAr: string; qty: number; unitPrice: number; unitCost: number; lineTotal: number; whId: number }> = [];

  // Allocate the order number BEFORE the lines loop so the stock
  // deductions can carry it as their source — the void flow then
  // restores each item to the exact warehouse it was drawn from
  // (fridge vs store), instead of dumping everything into the
  // item's default warehouse.
  const orderNumber = await nextSequenceNumber(db, 'pos_orders', 'order_number', 'POS', pid);

  for (const line of items) {
    const mi = await db.prepare('SELECT * FROM menu_items WHERE id = ? AND property_id = ?').get(Number(line.menuItemId), pid) as
      | {
          id: number;
          name_ar: string;
          sale_price: number;
          cost_price: number;
          warehouse_id: number | null;
          item_type: string;
          inventory_item_id: number | null;
          stock_qty_per_sale: number;
        }
      | undefined;
    if (!mi) throw new ReservationError('VALIDATION_ERROR', 'صنف القائمة غير موجود — حدّث القائمة واختر صنفًا تاني.', 400);
    // A deactivated menu item must not sell through ANY path (till,
    // repeat-last, guest portal) — is_active is the manager's off
    // switch and the portal menu already hides it; the order core is
    // the last line of defence.
    if (!(mi as { is_active?: boolean | number }).is_active) {
      throw new ReservationError(
        'MENU_ITEM_INACTIVE',
        `الصنف «${mi.name_ar}» موقوف في قائمة البوفيه — لا يمكن بيعه قبل أن يفعّله المدير`,
        409
      );
    }
    // QA 2026-12-26: quantity multiplies money and stock — a
    // negative/NaN/[2]/'0x2' quantity must never become an order.
    const qty = parseStrictDecimal(line.quantity ?? 1, { max: 100_000 });
    if (qty === null) throw new ReservationError('VALIDATION_ERROR', 'كمية كل صنف يجب أن تكون رقمًا أكبر من صفر', 400);
    const lineTotal = roundMoney(mi.sale_price * qty);
    subtotal = roundMoney(subtotal + lineTotal);
    // A recipe/stock item with no link must never sell silently with
    // no deduction (see assertMenuItemStockLinked).
    await assertMenuItemStockLinked(db, mi);

    // Stock deduction, by item type (migration 012), across ALL
    // buffet locations (fridge first, then the kitchen store):
    // - RECIPE: deduct every recipe ingredient.
    // - STOCK: deduct the linked raw material (qty per sale × qty).
    // - NON_STOCK: deduct nothing; cost comes from cost_price.
    // deductFbStock blocks overselling (NEGATIVE_STOCK_BLOCKED 409)
    // — a sale can never drive stock negative.
    const ingredients = await db.prepare('SELECT * FROM recipe_ingredients WHERE menu_item_id = ?').all(mi.id) as Array<{
      inventory_item_id: number;
      quantity: number;
    }>;
    const whId = mi.warehouse_id || defaultWh?.id || 1;
    let lineRecipeCost = 0;
    if (mi.item_type === 'STOCK' && mi.inventory_item_id) {
      lineRecipeCost = await deductFbStock(db, {
        propertyId: pid,
        itemId: mi.inventory_item_id,
        quantity: roundMoney(Number(mi.stock_qty_per_sale || 1) * qty),
        menuItemName: `${mi.name_ar} x${qty}`,
        preferredWarehouseId: mi.warehouse_id,
        sourceId: orderNumber,
        user: user
      });
    } else if (mi.item_type !== 'NON_STOCK') {
      for (const ing of ingredients) {
        lineRecipeCost = roundMoney(
          lineRecipeCost +
            await deductFbStock(db, {
              propertyId: pid,
              itemId: ing.inventory_item_id,
              quantity: roundMoney(ing.quantity * qty),
              menuItemName: `${mi.name_ar} x${qty}`,
              preferredWarehouseId: mi.warehouse_id,
              sourceId: orderNumber,
              user: user
            })
        );
      }
    }
    const computedCost = lineRecipeCost > 0 ? lineRecipeCost : roundMoney(mi.cost_price * qty);
    totalCost = roundMoney(totalCost + computedCost);
    if (mi.item_type !== 'NON_STOCK') stockedCost = roundMoney(stockedCost + computedCost);
    // Loss-making sale: the cashier is warned in the UI and the
    // response flags it — selling below cost needs a manager's eyes.
    if (mi.sale_price < roundMoney(computedCost / qty)) lossWarning = true;
    resolvedLines.push({
      menuItemId: mi.id,
      nameAr: mi.name_ar,
      qty,
      unitPrice: mi.sale_price,
      unitCost: roundMoney(computedCost / qty),
      lineTotal,
      whId
    });
  }

  // Strict (QA 2026-12-25): a NaN discount slipped both comparisons
  // below and poisoned the order total; true/[50] coerced to money.
  const disc = discountAmount === undefined || discountAmount === null || discountAmount === ''
    ? 0
    : parseStrictMoney(discountAmount, { allowZero: true });
  if (disc === null) throw new ReservationError('VALIDATION_ERROR', 'الخصم يجب أن يكون رقمًا صفرًا أو أكبر وبالقرش بالضبط.', 400);
  if (disc > subtotal) throw new ReservationError('VALIDATION_ERROR', 'الخصم أكبر من إجمالي الطلب — قلّل الخصم.', 400);
  // Manager control on discounts: every discount needs a reason, and
  // a discount above 10% of the subtotal needs a manager (fb.manage
  // permission — the restaurant manager or the hotel manager). The
  // cashier (BUFFET_STAFF) cannot grant big discounts alone.
  const discountReason = String(b?.discountReason || '').trim();
  if (disc > 0 && !discountReason) {
    throw new ReservationError('DISCOUNT_REASON_REQUIRED', 'الخصم يحتاج سبباً — اكتب سبب الخصم قبل الحفظ', 400);
  }
  if (disc > roundMoney(subtotal * 0.1) && !user.permissions.includes('fb.manage')) {
    throw new ReservationError(
      'DISCOUNT_NEEDS_MANAGER',
      'خصم أكبر من 10% يحتاج مديراً — اطلب من مدير المطعم أو مدير الفندق اعتماده',
      403
    );
  }
  const netSub = Math.max(0, roundMoney(subtotal - disc));
  const taxAmount = prop.pos_tax_enabled && taxWanted ? roundMoney((netSub * prop.tax_rate) / 100) : 0;
  const totalAmount = roundMoney(netSub + taxAmount);

  // P2-5 (Track 2): optional per-customer credit limit (0 =
  // unlimited). A new order that would push the card over its limit
  // is refused — the manager raises the limit instead of the debt
  // growing without bound.
  if (isCredit && creditCustomer && Number(creditCustomer.credit_limit || 0) > 0) {
    const balBefore = await creditBalance(db, pid, creditCustomer.id);
    if (roundMoney(balBefore.remaining + totalAmount) > Number(creditCustomer.credit_limit)) {
      throw new ReservationError(
        'CREDIT_LIMIT_EXCEEDED',
        `حد الائتمان للعميل ${creditCustomer.name_ar} هو ${creditCustomer.credit_limit} — المتبقي عليه ${balBefore.remaining} وهذا الطلب ${totalAmount} يتجاوز الحد — اطلب من المدير رفع الحد أولاً`,
        409
      );
    }
  }

  let guestId: number | null = null;
  let fbBookingNumber = '';
  let fbBookingCurrency = '';
  if (orderType === 'ROOM_CHARGE') {
    const bk = await db.prepare('SELECT primary_guest_id, booking_number, currency FROM bookings WHERE id = ? AND property_id = ?').get(Number(bookingId), pid) as
      | { primary_guest_id: number; booking_number: string; currency: string }
      | undefined;
    if (!bk) throw new ReservationError('BOOKING_NOT_FOUND', 'حجز النزيل غير موجود — اختر نزيلًا مقيمًا من القائمة وحدّث الصفحة', 404);
    guestId = bk.primary_guest_id;
    fbBookingNumber = bk.booking_number;
    fbBookingCurrency = bk.currency;
    // Guest eligibility (strict, server-side): a buffet order may only
    // be charged to a guest who is CHECKED_IN right now. A guest who is
    // only CONFIRMED (booked, not yet arrived) or already CHECKED_OUT
    // must never appear in the picker — and even a forged request is
    // rejected here, not only hidden in the UI.
    const inHouse = await db.prepare("SELECT 1 AS ok FROM stays WHERE booking_id = ? AND status = 'CHECKED_IN' LIMIT 1").get(Number(bookingId)) as
      | { ok: number }
      | undefined;
    if (!inHouse) {
      throw new ReservationError(
        'GUEST_NOT_CHECKED_IN',
        'لا يمكن عمل طلب بوفيه لهذا النزيل: لم يتم تسجيل دخوله بعد أو أنه غادر الفندق — الطلبات متاحة فقط للنزلاء المسجل دخولهم حالياً',
        409
      );
    }
  }

  // payment_status vocabulary is fixed by the pos_orders CHECK, so a
  // staff on-account order uses 'CHARGED_TO_ROOM' (charged to an
  // account — the staff account, not a room folio); the real
  // distinction lives in buyer_type / staff_pay_status. A credit
  // order uses the same convention: 'CHARGED_TO_ROOM' with
  // credit_pay_status 'ON_ACCOUNT' until the card is fully paid.
  const payStatus = orderType === 'ROOM_CHARGE' || staffOnAccount || isCredit ? 'CHARGED_TO_ROOM' : 'PAID_DIRECT';
  const dbOrderType = orderType === 'ROOM_CHARGE' ? 'ROOM_CHARGE' : isStaff ? 'BUFFET_EXTRA' : 'WALK_IN';

  // Direct-pay orders must land in a real cash box. The box is the
  // BUFFET box (migration 023): a walk-in / pay-now staff order is
  // buffet money, so it lands in the FB portion of the picked
  // container — never the front-desk drawer the old defaultRole
  // (CASH_FRONT_DESK) used to resolve. If the caller picked no
  // container, the FB box's default container (the shared cash pot)
  // is the till default. The box must be base-currency: order
  // amounts are base currency, and crediting a foreign box 1:1
  // misstates it.
  let effectiveCashTarget: ResolvedCashTarget | null = null;
  // Direct collection in an enabled currency (migration 092): the
  // guest may hand over dollars for a base-priced order. The rate
  // is resolved/frozen here (source + time), the collection is
  // capped at the order total, and the change is information only
  // — returned in the response, never stored. A tender that does
  // not cover the total refuses: a direct order is paid in full at
  // the till (partial lives on room/staff/credit accounts).
  let directFx: PosFx | null = null;
  if (payStatus === 'PAID_DIRECT' && totalAmount > 0) {
    const baseCurrency = await getBaseCurrency(db, pid);
    const payCurrency = String(b.paymentCurrency || b.currency || baseCurrency).trim().toUpperCase();
    if (payCurrency !== baseCurrency.toUpperCase() && b.tenderedAmount === undefined && b.originalAmount === undefined) {
      throw new ReservationError('VALIDATION_ERROR', `اكتب المبلغ المستلم بعملة ${payCurrency} أولاً — إجمالي الطلب ${totalAmount} ${baseCurrency}`, 400);
    }
    const resolved = await resolvePosPaymentFx(db, pid, user, {
      currency: payCurrency,
      tenderedAmount: b.tenderedAmount,
      originalAmount: b.originalAmount,
      amount: payCurrency === baseCurrency.toUpperCase() ? (b.amount ?? totalAmount) : undefined,
      exchangeRate: b.exchangeRate,
      staleRateConfirmed: b.staleRateConfirmed === true
    });
    directFx = settlePosFx(resolved, baseCurrency, resolved.tenderedAmount, totalAmount);
    if (directFx.tenderedBaseAmount < totalAmount - 0.005) {
      const needed = directFx.currency === baseCurrency
        ? `${totalAmount} ${baseCurrency}`
        : `${Math.ceil((totalAmount / directFx.exchangeRate) * 100) / 100} ${directFx.currency} تقريبًا بسعر ${directFx.exchangeRate}`;
      throw new ReservationError(
        'INSUFFICIENT_TENDER',
        `المبلغ المستلم ${directFx.tenderedAmount} ${directFx.currency} (= ${directFx.tenderedBaseAmount} ${baseCurrency}) لا يغطي إجمالي الطلب ${totalAmount} ${baseCurrency} — المطلوب ${needed}، أو سجّل الطلب على حساب الغرفة/الموظف/الآجل للدفع الجزئي`,
        409
      );
    }
    const fbBoxId = await getBoxIdByDepartment(db, pid, 'FB');
    effectiveCashTarget = await resolveCashTarget(db, pid, { containerId, cashBoxId: fbBoxId ?? cashBoxId });
    if (!effectiveCashTarget) throw new ReservationError('VALIDATION_ERROR', 'اختر الحاوية أولاً لإتمام الدفع.', 400);
    assertPosContainerCurrency(effectiveCashTarget, directFx);
    // QA29 (098): walk-in buffet cash lands only in a container
    // explicitly linked to CASH for FB — the laundry container and
    // the bank/wallet pots refuse instead of absorbing buffet money.
    if (effectiveCashTarget.container) {
      await assertMethodContainerLink(db, pid, { storedMethod: 'CASH', containerId: effectiveCashTarget.container.id, department: 'FB', currency: directFx.currency });
    }
  }
  const effectiveCashBox = effectiveCashTarget?.box;
  const effectiveContainer = effectiveCashTarget?.container ?? null;

  // Accounting Journal: Debit Guest AR / Staff AR / Credit AR / Cash
  // Box -> Credit F&B Rev + VAT; plus COGS -> Inventory.
  const debitAccountId = isCredit
    ? await getAccountIdByRole(db, pid, 'CREDIT_AR')
    : isStaff && staffOnAccount
      ? await getAccountIdByRole(db, pid, 'STAFF_AR')
      : orderType === 'ROOM_CHARGE'
        ? await getAccountIdByRole(db, pid, 'GUEST_AR')
        : effectiveCashTarget!.cashAccountId;

  // A fully-discounted (free/comped) order has total 0: posting a
  // zero debit line is rejected by postJournalEntry, so the revenue
  // lines are added only when they are positive, and when the order
  // is entirely free (no stocked cost either) there is simply no
  // journal entry — the stock deduction below still happens.
  const jeLines: JournalLineInput[] = [];
  if (totalAmount > 0) {
    jeLines.push({
      accountId: debitAccountId,
      debit: totalAmount,
      credit: 0,
      description: orderNumber,
      partyType: isCredit ? 'CREDIT_CUSTOMER' : isStaff ? 'EMPLOYEE' : guestId ? 'GUEST' : '',
      partyId: isCredit ? creditCustomer!.id : isStaff ? staffEmployee!.id : guestId
    });
  }
  if (netSub > 0) {
    jeLines.push({ accountId: await getAccountIdByRole(db, pid, 'REV_FB'), debit: 0, credit: netSub, description: `مبيعات بوفيه/مطعم ${orderNumber}`, costCenterId: await getCostCenterIdByCode(db, pid, 'CC-FB') });
  }
  if (taxAmount > 0) {
    jeLines.push({ accountId: await getAccountIdByRole(db, pid, 'VAT_PAYABLE'), debit: 0, credit: taxAmount, description: 'ضريبة مبيعات مطعم', partyType: '', partyId: null });
  }
  // COGS is posted ONLY for stocked cost (recipe ingredients / stock
  // items actually taken out of inventory). NON_STOCK cost was already
  // expensed at external purchase time — posting it here too would
  // double-count it.
  if (stockedCost > 0) {
    jeLines.push({ accountId: await getAccountIdByRole(db, pid, 'COGS_FB'), debit: stockedCost, credit: 0, description: `تكلفة خامات ${orderNumber}`, partyType: '', partyId: null, costCenterId: await getCostCenterIdByCode(db, pid, 'CC-FB') });
    jeLines.push({ accountId: await getAccountIdByRole(db, pid, 'INVENTORY'), debit: 0, credit: stockedCost, description: `خصم مخزون مطعم ${orderNumber}`, partyType: '', partyId: null });
  }

  const je =
    jeLines.length > 0
      ? await postJournalEntry(db, {
          propertyId: pid,
          entryDate: formatDateISO(),
          sourceModule: 'FB_POS',
          referenceNumber: orderNumber,
          description: directFx && directFx.currency !== directFx.baseCurrency ? `طلب مطعم/بوفيه ${orderNumber} — دُفع ${posFxLabelAr(directFx)}` : `طلب مطعم/بوفيه ${orderNumber}`,
          createdBy: user.id,
          lines: jeLines
        })
      : null;

  // Staff on-account orders stay OPEN (not archived) until the staff
  // balance is collected/settled; pay-now staff and walk-in orders are
  // paid at the till, so their card is archived from birth.
  const archivedNow = orderType === 'WALK_IN' || (isStaff && !staffOnAccount) ? true : false;
  const ordRes = await db
    .prepare(
      `INSERT INTO pos_orders (
        property_id, order_number, order_type, booking_id, stay_id, guest_id, customer_name,
        subtotal, discount_amount, discount_reason, tax_amount, total_amount, total_cost, payment_status, cash_box_id, journal_entry_id, created_by,
        buyer_type, staff_employee_id, staff_pay_status, credit_customer_id, credit_pay_status,
        is_archived, archived_at,
        pay_currency, pay_original_amount, pay_exchange_rate, pay_exchange_rate_source,
        pay_exchange_rate_at, pay_exchange_rate_stale, pay_manual_rate_override
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      pid,
      orderNumber,
      dbOrderType,
      bookingId ? Number(bookingId) : null,
      stayId ? Number(stayId) : null,
      guestId,
      isCredit ? creditCustomer!.name_ar : isStaff ? staffEmployee!.full_name : customerName || '',
      subtotal,
      disc,
      discountReason,
      taxAmount,
      totalAmount,
      totalCost,
      payStatus,
      effectiveCashBox ? effectiveCashBox.id : null,
      je ? je.id : null,
      user.id,
      isStaff ? 'STAFF' : orderType === 'WALK_IN' || isCredit ? 'WALK_IN' : 'GUEST',
      isStaff ? staffEmployee!.id : null,
      isStaff ? (staffOnAccount ? 'ON_ACCOUNT' : 'SETTLED') : 'SETTLED',
      isCredit ? creditCustomer!.id : null,
      isCredit ? 'ON_ACCOUNT' : 'SETTLED',
      archivedNow,
      archivedNow ? new Date().toISOString() : null,
      ...(directFx
        ? (() => { const c = posFxColumns(directFx); return [c.pay_currency, c.pay_original_amount, c.pay_exchange_rate, c.pay_exchange_rate_source, c.pay_exchange_rate_at, c.pay_exchange_rate_stale, c.pay_manual_rate_override]; })()
        : [null, null, null, '', null, false, false])
    );

  const orderId = Number(ordRes.lastInsertRowid);
  for (const rl of resolvedLines) {
    await db.prepare('INSERT INTO pos_order_lines (pos_order_id, menu_item_id, quantity, unit_price, unit_cost, line_total) VALUES (?, ?, ?, ?, ?, ?)').run(
      orderId,
      rl.menuItemId,
      rl.qty,
      rl.unitPrice,
      rl.unitCost,
      rl.lineTotal
    );
  }

  if (orderType === 'ROOM_CHARGE' && bookingId) {
    // Folio amounts are in the BOOKING currency (converted from the
    // base-currency order total) — see folioAmountInBookingCurrency.
    const folioUnit = await folioAmountInBookingCurrency(db, pid, fbBookingCurrency, netSub);
    const folioTax = await folioAmountInBookingCurrency(db, pid, fbBookingCurrency, taxAmount);
    const folioTotal = await folioAmountInBookingCurrency(db, pid, fbBookingCurrency, totalAmount);
    await db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, ?, 'BUFFET', 'FB_POS', ?, ?, 1, ?, ?, ?, ?, ?, ?)`
    ).run(
      pid,
      Number(bookingId),
      stayId ? Number(stayId) : null,
      guestId,
      String(orderId),
      `مطعم وبوفيه (${orderNumber})`,
      folioUnit,
      folioTax,
      folioTotal,
      formatDateISO(),
      je ? je.id : null,
      user.id
    );
    // Arabic audit on the booking, so the buffet charge shows in the
    // booking's audit view.
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: user.id,
      username: user.username,
      action: 'FOLIO_CHARGE_ADDED',
      entityType: 'BOOKING',
      entityId: Number(bookingId),
      entityLabel: fbBookingNumber,
      messageAr: `تمت إضافة طلب بوفيه/مطعم ${orderNumber} بقيمة ${folioTotal} ${fbBookingCurrency} إلى فاتورة الحجز ${fbBookingNumber}`,
      after: { orderNumber, totalAmount: folioTotal, chargeType: 'BUFFET' }
    });
  } else if (payStatus === 'PAID_DIRECT' && totalAmount > 0) {
    // Cash only moves for direct-pay orders (walk-in at the till,
    // staff pay-now). On-account orders — staff OR credit customers —
    // post to a receivable instead; crediting the cash box here would
    // invent cash that was never received. (This also fixes the same
    // latent case for staff on-account orders, which used to reach
    // this branch whenever a cash box was selected.)
    // A fully-discounted (free) order moves no cash: inserting a
    // zero-amount receipt violates the cash_box_transactions
    // CHECK (amount > 0), so the whole movement is skipped.
    // The box is always resolved now (front-desk box when the caller
    // picked none), so the balance and the GL move together.
    // The container/box moves by the COLLECTED amount in its own
    // currency (2.40 USD into the USD container); the journal above
    // stays base-currency (120 EGP) and the container transaction
    // carries the frozen rate + converted amount — never 1:1.
    const collectedOriginal = directFx ? directFx.originalAmount : totalAmount;
    if (effectiveContainer) {
      await applyContainerDelta(db, pid, effectiveContainer, collectedOriginal, {
        txType: 'DEPOSIT', boxTxType: 'RECEIPT',
        description: directFx && directFx.currency !== directFx.baseCurrency
          ? `مبيعات POS ${orderNumber} — ${posFxLabelAr(directFx)}`
          : `مبيعات POS ${orderNumber}`,
        journalEntryId: je ? je.id : null, boxId: effectiveCashBox!.id, userId: user.id,
        referenceType: 'POS_ORDER', referenceId: String(orderId),
        fxRate: directFx && directFx.currency !== directFx.baseCurrency ? directFx.exchangeRate : null,
        fxSource: directFx ? directFx.exchangeRateSource : '',
        amountConverted: totalAmount
      });
    } else {
      const newBal = roundMoney(effectiveCashBox!.current_balance + collectedOriginal);
      await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, effectiveCashBox!.id);
      await db.prepare(
        `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, reference_type, reference_id, description, journal_entry_id, created_by)
         VALUES (?, ?, 'RECEIPT', ?, ?, ?, 'POS_ORDER', ?, ?, ?, ?)`
      ).run(pid, effectiveCashBox!.id, collectedOriginal, collectedOriginal, newBal, String(orderId), `مبيعات POS ${orderNumber}`, je ? je.id : null, user.id);
    }
  }

  // Operations log (the buffet day book) + Arabic audit for staff and
  // credit orders.
  const buyerLabel = isCredit
    ? `عميل آجل: ${creditCustomer!.name_ar} (كارت ${creditCustomer!.id})`
    : isStaff
      ? `موظف: ${staffEmployee!.full_name} (${staffOnAccount ? 'على الحساب' : 'دفع فوري'})`
      : orderType === 'ROOM_CHARGE'
        ? `نزيل: ${fbBookingNumber}`
        : 'عميل عام';
  await logFbOperation(db, {
    propertyId: pid,
    type: 'ORDER',
    reference: orderNumber,
    amount: totalAmount,
    descriptionAr: `طلب بوفيه ${orderNumber} — ${buyerLabel} — ${resolvedLines.map((l) => `${l.nameAr} × ${l.qty}`).join('، ')} — الإجمالي ${totalAmount}${directFx && directFx.currency !== directFx.baseCurrency ? ` — دُفع ${posFxLabelAr(directFx)}` : ''}`,
    userId: user.id
  });
  if (isCredit) {
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: user.id,
      username: user.username,
      action: 'CREDIT_BUFFET_ORDER',
      entityType: 'CREDIT_CUSTOMER',
      entityId: creditCustomer!.id,
      entityLabel: creditCustomer!.name_ar,
      messageAr: `تم تسجيل طلب بوفيه ${orderNumber} بقيمة ${totalAmount} على كارت العميل الآجل ${creditCustomer!.name_ar} (على الحساب — يدفع عند المغادرة)`,
      after: { orderNumber, totalAmount, onAccount: true }
    });
  }
  if (isStaff) {
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: user.id,
      username: user.username,
      action: 'STAFF_BUFFET_ORDER',
      entityType: 'EMPLOYEE',
      entityId: staffEmployee!.id,
      entityLabel: staffEmployee!.full_name,
      messageAr: staffOnAccount
        ? `تم تسجيل طلب بوفيه ${orderNumber} بقيمة ${totalAmount} على حساب الموظف ${staffEmployee!.full_name} (على الحساب)`
        : `تم تسجيل طلب بوفيه ${orderNumber} بقيمة ${totalAmount} للموظف ${staffEmployee!.full_name} (دفع فوري)`,
      after: { orderNumber, totalAmount, onAccount: staffOnAccount }
    });
  }

  broadcastEvent(pid, 'FB_ORDER_CREATED', { orderId, orderNumber, totalAmount });
  return { statusCode: 201, body: { orderId, orderNumber, totalAmount, totalCost, journalEntryId: je ? je.id : null, lossWarning, ...(directFx ? { payment: payFxResponse(directFx) } : {}) } };
}
