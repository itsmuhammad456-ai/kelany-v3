import { Router } from 'express';
import * as XLSX from 'xlsx';
import { getDb, withTransaction } from '../db/connection.ts';
import { formatDateISO, roundMoney } from '../utils/crypto.ts';
import { type AuthedRequest, requireAuth, requirePermission, runIdempotent, writeArabicAuditLog } from '../middleware/auth.ts';
import { getAccountIdByRole, getFinancialStatements, getTrialBalance, nextSequenceNumber, postJournalEntry } from '../services/accountingService.ts';
import { getBookingFinancialSummary, ReservationError } from '../services/reservationService.ts';
import { recordStockMovement } from '../services/inventoryService.ts';
import { broadcastEvent } from '../ws.ts';

export const opsRouter = Router();

// ===== RESTAURANT & BUFFET (F&B) =====
opsRouter.get('/fb/menu', requireAuth, requirePermission('fb.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const categories = db.prepare('SELECT * FROM menu_categories WHERE property_id = ? ORDER BY sort_order').all(pid);
  const items = db
    .prepare(
      `SELECT mi.*, mc.name_ar AS category_name_ar, mc.name_en AS category_name_en
       FROM menu_items mi LEFT JOIN menu_categories mc ON mc.id = mi.category_id
       WHERE mi.property_id = ? ORDER BY mi.id`
    )
    .all(pid) as Array<{ id: number }>;

  // Cashier stock: how many servings can still be made from the recipe
  // ingredients on hand (stock_balances in the item's warehouse). Null =
  // no recipe, so no stock limit. The server still blocks overselling at
  // order time (NEGATIVE_STOCK_BLOCKED); this is only the display number.
  const fbWh = db.prepare("SELECT id FROM warehouses WHERE property_id = ? AND department = 'FB' LIMIT 1").get(pid) as
    | { id: number }
    | undefined;
  const enriched = items.map((it) => {
    const ingredients = db
      .prepare(
        `SELECT ri.*, ii.name_ar, ii.name_en, ii.uom
         FROM recipe_ingredients ri JOIN inventory_items ii ON ii.id = ri.inventory_item_id
         WHERE ri.menu_item_id = ?`
      )
      .all(it.id) as Array<{ inventory_item_id: number; quantity: number; name_ar: string; name_en: string; uom: string }>;
    let stockAvailable: number | null = null;
    if (ingredients.length > 0) {
      const whId = (it as { warehouse_id?: number | null }).warehouse_id || fbWh?.id || 1;
      stockAvailable = Infinity;
      for (const ing of ingredients) {
        const bal = db
          .prepare('SELECT quantity FROM stock_balances WHERE warehouse_id = ? AND item_id = ?')
          .get(whId, ing.inventory_item_id) as { quantity: number } | undefined;
        const servings = Math.floor((bal?.quantity || 0) / Number(ing.quantity || 1));
        if (servings < stockAvailable) stockAvailable = servings;
      }
      if (stockAvailable === Infinity) stockAvailable = 0;
    }
    return { ...it, ingredients, stock_available: stockAvailable, low_stock: stockAvailable !== null && stockAvailable <= 5 };
  });
  res.json({ categories, items: enriched });
});

opsRouter.post('/fb/menu', requireAuth, requirePermission('fb.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { categoryId, code, nameAr, nameEn, mealPeriod, salePrice, costPrice, warehouseId, ingredients } = req.body || {};
  const id = withTransaction(db, () => {
    const r = db
      .prepare(
        `INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(pid, categoryId ? Number(categoryId) : null, code, nameAr, nameEn, mealPeriod || 'ALL', Number(salePrice), Number(costPrice || 0), warehouseId ? Number(warehouseId) : null);
    const mid = Number(r.lastInsertRowid);
    if (Array.isArray(ingredients)) {
      for (const ing of ingredients) {
        db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, ?)').run(
          mid,
          Number(ing.inventoryItemId),
          Number(ing.quantity)
        );
      }
    }
    return mid;
  });
  res.status(201).json({ id });
});

opsRouter.get('/fb/buffet', requireAuth, requirePermission('fb.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const sessions = db
    .prepare('SELECT * FROM buffet_sessions WHERE property_id = ? ORDER BY session_date DESC, id DESC LIMIT 50')
    .all(req.user!.propertyId);
  res.json({ sessions });
});

opsRouter.post('/fb/buffet', requireAuth, requirePermission('fb.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const { sessionDate, mealType, includedCount, extraCount, notes } = req.body || {};
  const r = db
    .prepare(
      'INSERT INTO buffet_sessions (property_id, session_date, meal_type, included_count, extra_count, notes, recorded_by) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .run(req.user!.propertyId, sessionDate || formatDateISO(), mealType || 'BREAKFAST', Number(includedCount || 0), Number(extraCount || 0), notes || '', req.user!.id);
  res.status(201).json({ id: Number(r.lastInsertRowid) });
});

opsRouter.get('/fb/orders', requireAuth, requirePermission('fb.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const orders = db
    .prepare(
      `SELECT po.*, bk.booking_number, g.full_name_ar AS guest_name_ar
       FROM pos_orders po
       LEFT JOIN bookings bk ON bk.id = po.booking_id
       LEFT JOIN guests g ON g.id = po.guest_id
       WHERE po.property_id = ? ORDER BY po.id DESC LIMIT 100`
    )
    .all(req.user!.propertyId);
  res.json({ orders });
});

// ===== POS ROOM CARDS =====
// One card per occupied room/guest (= one booking with a CHECKED_IN stay),
// plus any booking that still has unarchived ROOM_CHARGE orders (e.g. a
// guest who checked out but whose F&B card was never closed). A card shows
// every posted order with its lines, live totals, and the booking's folio
// balance due — the cashier sees whether the guest actually settled
// before closing the card. Walk-in orders are paid at the till, so they
// never open a card: they go straight to the archive (see POST /fb/orders).
opsRouter.get('/fb/cards', requireAuth, requirePermission('fb.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;

  const bookings = db
    .prepare(
      `SELECT DISTINCT bk.id, bk.booking_number, bk.status AS booking_status, g.full_name_ar AS guest_name_ar
       FROM bookings bk
       JOIN guests g ON g.id = bk.primary_guest_id
       WHERE bk.property_id = ?
         AND (
           EXISTS (SELECT 1 FROM stays s WHERE s.booking_id = bk.id AND s.status = 'CHECKED_IN')
           OR EXISTS (SELECT 1 FROM pos_orders po WHERE po.booking_id = bk.id AND po.property_id = ? AND po.order_type = 'ROOM_CHARGE' AND po.is_archived = 0 AND po.payment_status != 'VOIDED')
           OR EXISTS (SELECT 1 FROM pos_orders po2 WHERE po2.booking_id = bk.id AND po2.property_id = ? AND po2.order_type = 'ROOM_CHARGE' AND po2.is_archived = 1 AND po2.payment_status != 'VOIDED')
         )
       ORDER BY bk.id DESC`
    )
    .all(pid, pid, pid) as Array<{ id: number; booking_number: string; booking_status: string; guest_name_ar: string }>;

  const cards = bookings.map((bk) => {
    const rooms = db
      .prepare(
        `SELECT r.room_number, s.status AS stay_status FROM stays s JOIN rooms r ON r.id = s.room_id
         WHERE s.booking_id = ? ORDER BY s.id`
      )
      .all(bk.id) as Array<{ room_number: string; stay_status: string }>;
    const orders = db
      .prepare(
        `SELECT * FROM pos_orders WHERE booking_id = ? AND property_id = ? AND payment_status != 'VOIDED' ORDER BY id ASC`
      )
      .all(bk.id, pid) as Array<{
        id: number;
        order_number: string;
        order_type: string;
        subtotal: number;
        discount_amount: number;
        tax_amount: number;
        total_amount: number;
        payment_status: string;
        is_archived: number;
        archived_at: string | null;
        created_at: string;
      }>;
    const withLines = orders.map((o) => ({
      ...o,
      lines: db
        .prepare(
          `SELECT pol.*, mi.name_ar, mi.name_en FROM pos_order_lines pol
           JOIN menu_items mi ON mi.id = pol.menu_item_id WHERE pol.pos_order_id = ?`
        )
        .all(o.id)
    }));
    const open = withLines.filter((o) => !o.is_archived);
    const archived = withLines.filter((o) => o.is_archived);
    const sum = (rows: typeof withLines, f: 'subtotal' | 'discount_amount' | 'tax_amount' | 'total_amount') =>
      roundMoney(rows.reduce((s, o) => s + Number(o[f] || 0), 0));
    const fin = getBookingFinancialSummary(db, bk.id);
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
      openSubtotal: sum(open, 'subtotal'),
      openDiscount: sum(open, 'discount_amount'),
      openTax: sum(open, 'tax_amount'),
      openTotal: sum(open, 'total_amount'),
      archivedTotal: sum(archived, 'total_amount'),
      // Card totals for the Cards tab (like Muhammad's live buffet page):
      // fbTotal = all F&B posted on this card, paid = approved net
      // collections on the booking folio, folioDue = remaining on the folio.
      fbTotal: roundMoney(sum(open, 'total_amount') + sum(archived, 'total_amount')),
      paid: fin.netCollected,
      folioDue: fin.balanceDue,
      folioServicesTotal: fin.servicesTotal
    };
  });

  const walkInOrders = db
    .prepare(
      `SELECT * FROM pos_orders WHERE property_id = ? AND order_type = 'WALK_IN' AND payment_status != 'VOIDED'
       ORDER BY id DESC LIMIT 50`
    )
    .all(pid) as Array<{ id: number }>;
  const walkInWithLines = walkInOrders.map((o) => ({
    ...o,
    lines: db
      .prepare(
        `SELECT pol.*, mi.name_ar, mi.name_en FROM pos_order_lines pol
         JOIN menu_items mi ON mi.id = pol.menu_item_id WHERE pol.pos_order_id = ?`
      )
      .all(o.id)
  }));

  res.json({ cards, walkInOrders: walkInWithLines });
});

// Close a room card: the cashier confirms the guest settled (folio payment
// in Reservations, or cash at the desk). NO money moves here — the folio
// charge + balanced journal were already posted when each order was
// created, and settlement itself is recorded through the booking payments
// flow, so posting anything again would double-count. Closing only moves
// the card to the archive; reopening restores it. Nothing is deleted.
opsRouter.post('/fb/cards/:bookingId/close', requireAuth, requirePermission('fb.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const bookingId = Number(req.params.bookingId);
  const booking = db.prepare('SELECT id FROM bookings WHERE id = ? AND property_id = ?').get(bookingId, pid);
  if (!booking) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Booking not found' });
    return;
  }
  const openCount = (
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM pos_orders WHERE booking_id = ? AND property_id = ? AND order_type = 'ROOM_CHARGE' AND is_archived = 0 AND payment_status != 'VOIDED'`
      )
      .get(bookingId, pid) as { cnt: number }
  ).cnt;
  if (openCount === 0) {
    res.status(400).json({ error: 'NO_OPEN_CARD', message: 'This booking has no open POS card to close' });
    return;
  }
  db.prepare(
    `UPDATE pos_orders SET is_archived = 1, archived_at = datetime('now')
     WHERE booking_id = ? AND property_id = ? AND order_type = 'ROOM_CHARGE' AND is_archived = 0 AND payment_status != 'VOIDED'`
  ).run(bookingId, pid);
  broadcastEvent(pid, 'FB_CARD_CLOSED', { bookingId, closedOrders: openCount });
  res.json({ ok: true, closedOrders: openCount });
});

opsRouter.post('/fb/cards/:bookingId/reopen', requireAuth, requirePermission('fb.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const bookingId = Number(req.params.bookingId);
  const booking = db.prepare('SELECT id FROM bookings WHERE id = ? AND property_id = ?').get(bookingId, pid);
  if (!booking) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Booking not found' });
    return;
  }
  const r = db
    .prepare(
      `UPDATE pos_orders SET is_archived = 0, archived_at = NULL
       WHERE booking_id = ? AND property_id = ? AND order_type = 'ROOM_CHARGE' AND is_archived = 1 AND payment_status != 'VOIDED'`
    )
    .run(bookingId, pid);
  broadcastEvent(pid, 'FB_CARD_REOPENED', { bookingId, reopenedOrders: r.changes });
  res.json({ ok: true, reopenedOrders: r.changes });
});

opsRouter.post('/fb/orders', requireAuth, requirePermission('fb.operate'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const pid = req.user!.propertyId;
    const { orderType, bookingId, stayId, customerName, cashBoxId, items, discountAmount, applyTax } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('Order items are required');
    }

    // F&B/POS tax is opt-in like booking tax: only when the hotel enabled
    // it in Settings (pos_tax_enabled) AND the cashier ticked the VAT box
    // on this order. applyTax absent = old behaviour (tax when enabled).
    const prop = db.prepare('SELECT tax_rate, pos_tax_enabled FROM properties WHERE id = ?').get(pid) as { tax_rate: number; pos_tax_enabled: number };
    const taxWanted = applyTax === undefined ? true : Boolean(applyTax);
    const defaultWh = db.prepare("SELECT id FROM warehouses WHERE property_id = ? AND department = 'FB' LIMIT 1").get(pid) as { id: number } | undefined;

    let subtotal = 0;
    let totalCost = 0;
    const resolvedLines: Array<{ menuItemId: number; nameAr: string; qty: number; unitPrice: number; unitCost: number; lineTotal: number; whId: number }> = [];

    for (const line of items) {
      const mi = db.prepare('SELECT * FROM menu_items WHERE id = ? AND property_id = ?').get(Number(line.menuItemId), pid) as
        | { id: number; name_ar: string; sale_price: number; cost_price: number; warehouse_id: number | null }
        | undefined;
      if (!mi) throw new Error(`Menu item ${line.menuItemId} not found`);
      const qty = Number(line.quantity || 1);
      const lineTotal = roundMoney(mi.sale_price * qty);
      subtotal = roundMoney(subtotal + lineTotal);

      // Deduct recipe ingredients from inventory!
      const ingredients = db.prepare('SELECT * FROM recipe_ingredients WHERE menu_item_id = ?').all(mi.id) as Array<{
        inventory_item_id: number;
        quantity: number;
      }>;
      const whId = mi.warehouse_id || defaultWh?.id || 1;
      let lineRecipeCost = 0;
      for (const ing of ingredients) {
        const mov = recordStockMovement(db, {
          propertyId: pid,
          warehouseId: whId,
          itemId: ing.inventory_item_id,
          movementType: 'POS_DEDUCTION',
          quantity: roundMoney(ing.quantity * qty),
          sourceModule: 'FB_POS',
          notes: `POS: ${mi.name_ar} x${qty}`,
          user: req.user!,
          postAccounting: false
        });
        lineRecipeCost = roundMoney(lineRecipeCost + mov.totalCost);
      }
      const computedCost = lineRecipeCost > 0 ? lineRecipeCost : roundMoney(mi.cost_price * qty);
      totalCost = roundMoney(totalCost + computedCost);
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

    const disc = roundMoney(Number(discountAmount || 0));
    if (disc < 0) throw new Error('Discount cannot be negative');
    if (disc > subtotal) throw new Error('Discount cannot exceed the subtotal');
    const netSub = Math.max(0, roundMoney(subtotal - disc));
    const taxAmount = prop.pos_tax_enabled && taxWanted ? roundMoney((netSub * prop.tax_rate) / 100) : 0;
    const totalAmount = roundMoney(netSub + taxAmount);

    let guestId: number | null = null;
    let fbBookingNumber = '';
    let fbBookingCurrency = '';
    if (orderType === 'ROOM_CHARGE') {
      const bk = db.prepare('SELECT primary_guest_id, booking_number, currency FROM bookings WHERE id = ? AND property_id = ?').get(Number(bookingId), pid) as
        | { primary_guest_id: number; booking_number: string; currency: string }
        | undefined;
      if (!bk) throw new Error('Valid bookingId required for ROOM_CHARGE');
      guestId = bk.primary_guest_id;
      fbBookingNumber = bk.booking_number;
      fbBookingCurrency = bk.currency;
      // Guest eligibility (strict, server-side): a buffet order may only
      // be charged to a guest who is CHECKED_IN right now. A guest who is
      // only CONFIRMED (booked, not yet arrived) or already CHECKED_OUT
      // must never appear in the picker — and even a forged request is
      // rejected here, not only hidden in the UI.
      const inHouse = db.prepare("SELECT 1 AS ok FROM stays WHERE booking_id = ? AND status = 'CHECKED_IN' LIMIT 1").get(Number(bookingId)) as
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

    const orderNumber = nextSequenceNumber(db, 'pos_orders', 'order_number', 'POS', pid);
    const payStatus = orderType === 'ROOM_CHARGE' ? 'CHARGED_TO_ROOM' : 'PAID_DIRECT';

    // Accounting Journal: Debit Guest AR (or Cash Box) -> Credit F&B Rev + VAT; plus COGS -> Inventory
    const debitAccountId =
      orderType === 'ROOM_CHARGE'
        ? getAccountIdByRole(db, pid, 'GUEST_AR')
        : (
            db.prepare('SELECT account_id FROM cash_boxes WHERE id = ? AND property_id = ?').get(Number(cashBoxId || 1), pid) as {
              account_id: number;
            }
          ).account_id;

    const jeLines = [
      { accountId: debitAccountId, debit: totalAmount, credit: 0, description: orderNumber, partyType: guestId ? 'GUEST' : '', partyId: guestId },
      { accountId: getAccountIdByRole(db, pid, 'REV_FB'), debit: 0, credit: netSub, description: `مبيعات بوفيه/مطعم ${orderNumber}` }
    ];
    if (taxAmount > 0) {
      jeLines.push({ accountId: getAccountIdByRole(db, pid, 'VAT_PAYABLE'), debit: 0, credit: taxAmount, description: 'ضريبة مبيعات مطعم', partyType: '', partyId: null });
    }
    if (totalCost > 0) {
      jeLines.push({ accountId: getAccountIdByRole(db, pid, 'COGS_FB'), debit: totalCost, credit: 0, description: `تكلفة خامات ${orderNumber}`, partyType: '', partyId: null });
      jeLines.push({ accountId: getAccountIdByRole(db, pid, 'INVENTORY'), debit: 0, credit: totalCost, description: `خصم مخزون مطعم ${orderNumber}`, partyType: '', partyId: null });
    }

    const je = postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'FB_POS',
      referenceNumber: orderNumber,
      description: `طلب مطعم/بوفيه ${orderNumber}`,
      createdBy: req.user!.id,
      lines: jeLines
    });

    const ordRes = db
      .prepare(
        `INSERT INTO pos_orders (
          property_id, order_number, order_type, booking_id, stay_id, guest_id, customer_name,
          subtotal, discount_amount, tax_amount, total_amount, total_cost, payment_status, cash_box_id, journal_entry_id, created_by,
          is_archived, archived_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, CASE WHEN ? = 1 THEN datetime('now') ELSE NULL END)`
      )
      .run(
        pid,
        orderNumber,
        orderType || 'ROOM_CHARGE',
        bookingId ? Number(bookingId) : null,
        stayId ? Number(stayId) : null,
        guestId,
        customerName || '',
        subtotal,
        disc,
        taxAmount,
        totalAmount,
        totalCost,
        payStatus,
        cashBoxId ? Number(cashBoxId) : null,
        je.id,
        req.user!.id,
        // Walk-in = paid at the till, so its card is archived from birth.
        orderType === 'WALK_IN' ? 1 : 0,
        orderType === 'WALK_IN' ? 1 : 0
      );

    const orderId = Number(ordRes.lastInsertRowid);
    for (const rl of resolvedLines) {
      db.prepare('INSERT INTO pos_order_lines (pos_order_id, menu_item_id, quantity, unit_price, unit_cost, line_total) VALUES (?, ?, ?, ?, ?, ?)').run(
        orderId,
        rl.menuItemId,
        rl.qty,
        rl.unitPrice,
        rl.unitCost,
        rl.lineTotal
      );
    }

    if (orderType === 'ROOM_CHARGE' && bookingId) {
      db.prepare(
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
        netSub,
        taxAmount,
        totalAmount,
        formatDateISO(),
        je.id,
        req.user!.id
      );
      // Arabic audit on the booking, so the buffet charge shows in the
      // booking's audit view.
      writeArabicAuditLog(db, {
        propertyId: pid,
        userId: req.user!.id,
        username: req.user!.username,
        action: 'FOLIO_CHARGE_ADDED',
        entityType: 'BOOKING',
        entityId: Number(bookingId),
        entityLabel: fbBookingNumber,
        messageAr: `تمت إضافة طلب بوفيه/مطعم ${orderNumber} بقيمة ${totalAmount} ${fbBookingCurrency} إلى فاتورة الحجز ${fbBookingNumber}`,
        after: { orderNumber, totalAmount, chargeType: 'BUFFET' }
      });
    } else if (cashBoxId) {
      const cb = db.prepare('SELECT current_balance FROM cash_boxes WHERE id = ?').get(Number(cashBoxId)) as { current_balance: number };
      const newBal = roundMoney(cb.current_balance + totalAmount);
      db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, Number(cashBoxId));
      db.prepare(
        `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, reference_type, reference_id, description, journal_entry_id, created_by)
         VALUES (?, ?, 'RECEIPT', ?, ?, ?, 'POS_ORDER', ?, ?, ?, ?)`
      ).run(pid, Number(cashBoxId), totalAmount, totalAmount, newBal, String(orderId), `مبيعات POS ${orderNumber}`, je.id, req.user!.id);
    }

    broadcastEvent(pid, 'FB_ORDER_CREATED', { orderId, orderNumber, totalAmount });
    return { statusCode: 201, body: { orderId, orderNumber, totalAmount, totalCost, journalEntryId: je.id } };
  });
});

opsRouter.post('/fb/waste', requireAuth, requirePermission('fb.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const { warehouseId, itemId, quantity, notes } = req.body || {};
  const mov = withTransaction(db, () =>
    recordStockMovement(db, {
      propertyId: req.user!.propertyId,
      warehouseId: Number(warehouseId),
      itemId: Number(itemId),
      movementType: 'WASTE',
      quantity: Number(quantity),
      sourceModule: 'FB_WASTE',
      notes: notes || 'Kitchen waste',
      user: req.user!,
      postAccounting: true
    })
  );
  res.status(201).json(mov);
});

// ===== LAUNDRY =====
opsRouter.get('/laundry/services', requireAuth, requirePermission('laundry.view'), (req: AuthedRequest, res) => {
  const services = getDb().prepare('SELECT * FROM laundry_services WHERE property_id = ?').all(req.user!.propertyId);
  res.json({ services });
});

opsRouter.get('/laundry/orders', requireAuth, requirePermission('laundry.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const orders = db
    .prepare(
      `SELECT lo.*, r.room_number, g.full_name_ar AS guest_name_ar, bk.booking_number
       FROM laundry_orders lo
       LEFT JOIN rooms r ON r.id = lo.room_id
       LEFT JOIN guests g ON g.id = lo.guest_id
       LEFT JOIN bookings bk ON bk.id = lo.booking_id
       WHERE lo.property_id = ? ORDER BY lo.id DESC LIMIT 100`
    )
    .all(req.user!.propertyId) as Array<{ id: number }>;
  const enriched = orders.map((o) => ({
    ...o,
    items: db.prepare('SELECT * FROM laundry_order_items WHERE laundry_order_id = ?').all(o.id)
  }));
  res.json({ orders: enriched });
});

opsRouter.post('/laundry/orders', requireAuth, requirePermission('laundry.operate'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const pid = req.user!.propertyId;
    const { bookingId, stayId, expectedDeliveryDate, billingMode, items } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) throw new Error('Laundry items required');
    // A ROOM_CHARGE order must have a booking to charge — otherwise the
    // folio charge would have nowhere to go and the journal would debit
    // Guest AR with no guest attached.
    if ((billingMode || 'ROOM_CHARGE') !== 'DIRECT_PAYMENT' && !bookingId) {
      throw new Error('A booking is required for room-charge laundry');
    }
    // Derive guest + room from the booking when the caller did not pass
    // them (the old UI only sent bookingId, so room/guest stayed NULL and
    // grouping by guest/room never worked).
    let { roomId, guestId } = req.body || {};
    let lndBookingNumber = '';
    let lndBookingCurrency = '';
    if (bookingId) {
      const bk = db.prepare('SELECT primary_guest_id, booking_number, currency FROM bookings WHERE id = ? AND property_id = ?').get(Number(bookingId), pid) as
        | { primary_guest_id: number; booking_number: string; currency: string }
        | undefined;
      if (!bk) throw new Error('Booking not found');
      lndBookingNumber = bk.booking_number;
      lndBookingCurrency = bk.currency;
      if (!guestId) guestId = bk.primary_guest_id;
      if (!roomId) {
        const stay = db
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
      const svc = db.prepare('SELECT * FROM laundry_services WHERE id = ? AND property_id = ?').get(Number(it.serviceId), pid) as
        | { id: number; name_ar: string; price: number; cost_estimate: number }
        | undefined;
      if (!svc) throw new Error('Laundry service not found');
      const qty = Number(it.quantity || 1);
      const lt = roundMoney(svc.price * qty);
      totalAmount = roundMoney(totalAmount + lt);
      totalCost = roundMoney(totalCost + svc.cost_estimate * qty);
      resolved.push({ serviceId: svc.id, desc: it.description || svc.name_ar, qty, price: svc.price, lineTotal: lt });
    }

    const orderNumber = nextSequenceNumber(db, 'laundry_orders', 'order_number', 'LND', pid);
    const debitAcc = billingMode === 'DIRECT_PAYMENT' ? getAccountIdByRole(db, pid, 'CASH_FRONT_DESK') : getAccountIdByRole(db, pid, 'GUEST_AR');
    const je = postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'LAUNDRY',
      referenceNumber: orderNumber,
      description: `خدمة لاندري ${orderNumber}`,
      createdBy: req.user!.id,
      lines: [
        { accountId: debitAcc, debit: totalAmount, credit: 0, partyType: guestId ? 'GUEST' : '', partyId: guestId ? Number(guestId) : null },
        { accountId: getAccountIdByRole(db, pid, 'REV_LAUNDRY'), debit: 0, credit: totalAmount }
      ]
    });

    const ins = db
      .prepare(
        `INSERT INTO laundry_orders (
          property_id, order_number, booking_id, stay_id, room_id, guest_id, received_date,
          expected_delivery_date, billing_mode, total_amount, total_cost, journal_entry_id, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        req.user!.id
      );

    const oid = Number(ins.lastInsertRowid);
    for (const rl of resolved) {
      db.prepare('INSERT INTO laundry_order_items (laundry_order_id, laundry_service_id, item_description, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, ?, ?)').run(
        oid,
        rl.serviceId,
        rl.desc,
        rl.qty,
        rl.price,
        rl.lineTotal
      );
    }

    if (billingMode !== 'DIRECT_PAYMENT' && bookingId) {
      db.prepare(
        `INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id, description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by)
         VALUES (?, ?, ?, ?, 'LAUNDRY', 'LAUNDRY', ?, ?, 1, ?, 0, ?, ?, ?, ?)`
      ).run(pid, Number(bookingId), stayId ? Number(stayId) : null, guestId ? Number(guestId) : null, String(oid), `لاندري (${orderNumber})`, totalAmount, totalAmount, formatDateISO(), je.id, req.user!.id);
      // Arabic audit on the booking, so the laundry charge shows in the
      // booking's audit view.
      writeArabicAuditLog(db, {
        propertyId: pid,
        userId: req.user!.id,
        username: req.user!.username,
        action: 'FOLIO_CHARGE_ADDED',
        entityType: 'BOOKING',
        entityId: Number(bookingId),
        entityLabel: lndBookingNumber,
        messageAr: `تمت إضافة طلب لاندري ${orderNumber} بقيمة ${totalAmount} ${lndBookingCurrency} إلى فاتورة الحجز ${lndBookingNumber}`,
        after: { orderNumber, totalAmount, chargeType: 'LAUNDRY' }
      });
    }

    broadcastEvent(pid, 'LAUNDRY_CHANGED', { orderId: oid });
    return { statusCode: 201, body: { orderId: oid, orderNumber, totalAmount } };
  });
});

opsRouter.patch('/laundry/orders/:id/status', requireAuth, requirePermission('laundry.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const { status, incidentNotes } = req.body || {};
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
    res.status(400).json({ error: 'INVALID_STATUS', message: `Unknown laundry status: ${status}` });
    return;
  }
  const order = db
    .prepare('SELECT status FROM laundry_orders WHERE id = ? AND property_id = ?')
    .get(Number(req.params.id), req.user!.propertyId) as { status: string } | undefined;
  if (!order) {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Laundry order not found' });
    return;
  }
  if (status !== order.status && !NEXT[order.status]?.includes(status)) {
    res.status(400).json({ error: 'INVALID_TRANSITION', message: `Cannot move laundry from ${order.status} to ${status}` });
    return;
  }
  db.prepare(
    `UPDATE laundry_orders SET status = ?,
     processing_at = CASE WHEN ? = 'PROCESSING' AND processing_at IS NULL THEN datetime('now') ELSE processing_at END,
     ready_at = CASE WHEN ? = 'READY' AND ready_at IS NULL THEN datetime('now') ELSE ready_at END,
     delivered_at = CASE WHEN ? = 'DELIVERED' THEN datetime('now') ELSE delivered_at END,
     incident_notes = COALESCE(NULLIF(?, ''), incident_notes),
     has_incident = CASE WHEN ? != '' THEN 1 ELSE has_incident END
     WHERE id = ? AND property_id = ?`
  ).run(status, status, status, status, incidentNotes || '', incidentNotes || '', Number(req.params.id), req.user!.propertyId);
  broadcastEvent(req.user!.propertyId, 'LAUNDRY_CHANGED', { orderId: Number(req.params.id), status });
  res.json({ ok: true });
});

// ===== TOURS =====
opsRouter.get('/tours', requireAuth, requirePermission('tours.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const tours = db
    .prepare(
      `SELECT t.*, s.name AS supplier_name FROM tours t LEFT JOIN suppliers s ON s.id = t.supplier_id WHERE t.property_id = ?`
    )
    .all(req.user!.propertyId);
  res.json({ tours });
});

opsRouter.get('/tours/bookings', requireAuth, requirePermission('tours.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const bookings = db
    .prepare(
      `SELECT tb.*, t.name_ar AS tour_name_ar, t.name_en AS tour_name_en, t.guide_name, t.transport_info, bk.booking_number
       FROM tour_bookings tb
       JOIN tours t ON t.id = tb.tour_id
       LEFT JOIN bookings bk ON bk.id = tb.booking_id
       WHERE tb.property_id = ? ORDER BY tb.tour_date DESC, tb.id DESC LIMIT 100`
    )
    .all(req.user!.propertyId);
  res.json({ bookings });
});

opsRouter.post('/tours/bookings', requireAuth, requirePermission('tours.operate'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const pid = req.user!.propertyId;
    const { tourId, tourDate, bookingId, stayId, guestId, customerName, adults, children, billingMode, cashBoxId, participants } = req.body || {};
    const tour = db.prepare('SELECT * FROM tours WHERE id = ? AND property_id = ?').get(Number(tourId), pid) as
      | { id: number; name_ar: string; capacity: number; adult_price: number; child_price: number; cost_per_person: number; commission_percent: number }
      | undefined;
    if (!tour) throw new Error('Tour not found');

    const ad = Number(adults || 1);
    const ch = Number(children || 0);
    const bookedCount = (
      db
        .prepare("SELECT COALESCE(SUM(adults + children), 0) AS cnt FROM tour_bookings WHERE tour_id = ? AND tour_date = ? AND status != 'CANCELLED'")
        .get(tour.id, tourDate) as { cnt: number }
    ).cnt;
    if (bookedCount + ad + ch > tour.capacity) {
      throw new Error(`Tour capacity exceeded (remaining seats: ${tour.capacity - bookedCount})`);
    }

    const totalAmount = roundMoney(ad * tour.adult_price + ch * tour.child_price);
    const totalCost = roundMoney((ad + ch) * tour.cost_per_person);
    const commissionAmount = roundMoney((totalAmount * tour.commission_percent) / 100);
    const num = nextSequenceNumber(db, 'tour_bookings', 'tour_booking_number', 'TUR', pid);

    const debitAcc = billingMode === 'DIRECT_PAYMENT' ? getAccountIdByRole(db, pid, 'CASH_FRONT_DESK') : getAccountIdByRole(db, pid, 'GUEST_AR');
    const je = postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'TOURS',
      referenceNumber: num,
      description: `حجز رحلة ${tour.name_ar} (${num})`,
      createdBy: req.user!.id,
      lines: [
        { accountId: debitAcc, debit: totalAmount, credit: 0, partyType: guestId ? 'GUEST' : '', partyId: guestId ? Number(guestId) : null },
        { accountId: getAccountIdByRole(db, pid, 'REV_TOURS'), debit: 0, credit: totalAmount }
      ]
    });

    const ins = db
      .prepare(
        `INSERT INTO tour_bookings (
          property_id, tour_booking_number, tour_id, tour_date, booking_id, stay_id, guest_id, customer_name,
          adults, children, total_amount, total_cost, commission_amount, billing_mode, participants_json, journal_entry_id, created_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        pid,
        num,
        tour.id,
        tourDate || formatDateISO(),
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
        req.user!.id
      );

    const tid = Number(ins.lastInsertRowid);
    if (billingMode !== 'DIRECT_PAYMENT' && bookingId) {
      db.prepare(
        `INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id, description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by)
         VALUES (?, ?, ?, ?, 'TOUR', 'TOURS', ?, ?, 1, ?, 0, ?, ?, ?, ?)`
      ).run(pid, Number(bookingId), stayId ? Number(stayId) : null, guestId ? Number(guestId) : null, String(tid), `رحلة ${tour.name_ar} (${num})`, totalAmount, totalAmount, formatDateISO(), je.id, req.user!.id);
    } else if (billingMode === 'DIRECT_PAYMENT' && cashBoxId) {
      const cb = db.prepare('SELECT current_balance FROM cash_boxes WHERE id = ?').get(Number(cashBoxId)) as { current_balance: number };
      const newBal = roundMoney(cb.current_balance + totalAmount);
      db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, Number(cashBoxId));
      db.prepare(
        `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, reference_type, reference_id, description, journal_entry_id, created_by)
         VALUES (?, ?, 'RECEIPT', ?, ?, ?, 'TOUR', ?, ?, ?, ?)`
      ).run(pid, Number(cashBoxId), totalAmount, totalAmount, newBal, String(tid), `تحصيل رحلة ${num}`, je.id, req.user!.id);
    }

    return { statusCode: 201, body: { tourBookingId: tid, tourBookingNumber: num, totalAmount, commissionAmount } };
  });
});

// ===== INVENTORY & PROCUREMENT =====
opsRouter.get('/inventory/overview', requireAuth, requirePermission('inventory.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const warehouses = db.prepare('SELECT * FROM warehouses WHERE property_id = ?').all(pid);
  const categories = db.prepare('SELECT * FROM item_categories WHERE property_id = ?').all(pid);
  const items = db
    .prepare(
      `SELECT ii.*, ic.name_ar AS category_name_ar,
              COALESCE((SELECT SUM(sb.quantity) FROM stock_balances sb WHERE sb.item_id = ii.id), 0) AS total_qty
       FROM inventory_items ii LEFT JOIN item_categories ic ON ic.id = ii.category_id
       WHERE ii.property_id = ? ORDER BY ii.id`
    )
    .all(pid);
  const balances = db
    .prepare(
      `SELECT sb.*, w.name_ar AS warehouse_name_ar, ii.sku, ii.name_ar AS item_name_ar, ii.uom, ii.reorder_level
       FROM stock_balances sb
       JOIN warehouses w ON w.id = sb.warehouse_id
       JOIN inventory_items ii ON ii.id = sb.item_id
       WHERE sb.property_id = ? ORDER BY w.id, ii.id`
    )
    .all(pid);
  const movements = db
    .prepare(
      `SELECT sm.*, w.name_ar AS warehouse_name_ar, ii.name_ar AS item_name_ar, u.full_name AS user_name
       FROM stock_movements sm
       JOIN warehouses w ON w.id = sm.warehouse_id
       JOIN inventory_items ii ON ii.id = sm.item_id
       LEFT JOIN users u ON u.id = sm.performed_by
       WHERE sm.property_id = ? ORDER BY sm.id DESC LIMIT 80`
    )
    .all(pid);
  const suppliers = db.prepare('SELECT * FROM suppliers WHERE property_id = ?').all(pid);
  const purchaseOrders = db
    .prepare(
      `SELECT po.*, s.name AS supplier_name, w.name_ar AS warehouse_name_ar
       FROM purchase_orders po
       JOIN suppliers s ON s.id = po.supplier_id
       JOIN warehouses w ON w.id = po.warehouse_id
       WHERE po.property_id = ? ORDER BY po.id DESC LIMIT 50`
    )
    .all(pid);
  res.json({ warehouses, categories, items, balances, movements, suppliers, purchaseOrders });
});

opsRouter.post('/inventory/items', requireAuth, requirePermission('inventory.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const { sku, barcode, nameAr, nameEn, categoryId, uom, reorderLevel, avgCost } = req.body || {};
  const r = db
    .prepare(
      'INSERT INTO inventory_items (property_id, sku, barcode, name_ar, name_en, category_id, uom, reorder_level, avg_cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(req.user!.propertyId, sku, barcode || '', nameAr, nameEn, categoryId ? Number(categoryId) : null, uom || 'UNIT', Number(reorderLevel || 5), Number(avgCost || 0));
  res.status(201).json({ id: Number(r.lastInsertRowid) });
});

opsRouter.post('/inventory/movements', requireAuth, requirePermission('inventory.operate'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const { warehouseId, itemId, movementType, quantity, unitCost, batchNumber, expiryDate, notes } = req.body || {};
    const mov = recordStockMovement(db, {
      propertyId: req.user!.propertyId,
      warehouseId: Number(warehouseId),
      itemId: Number(itemId),
      movementType,
      quantity: Number(quantity),
      unitCost: unitCost !== undefined ? Number(unitCost) : undefined,
      batchNumber,
      expiryDate,
      notes,
      user: req.user!,
      postAccounting: true
    });
    return { statusCode: 201, body: mov };
  });
});

opsRouter.post('/inventory/transfer', requireAuth, requirePermission('inventory.operate'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const { fromWarehouseId, toWarehouseId, itemId, quantity, notes } = req.body || {};
    const out = recordStockMovement(db, {
      propertyId: req.user!.propertyId,
      warehouseId: Number(fromWarehouseId),
      targetWarehouseId: Number(toWarehouseId),
      itemId: Number(itemId),
      movementType: 'TRANSFER_OUT',
      quantity: Number(quantity),
      notes: notes || 'Warehouse transfer out',
      user: req.user!
    });
    const inn = recordStockMovement(db, {
      propertyId: req.user!.propertyId,
      warehouseId: Number(toWarehouseId),
      targetWarehouseId: Number(fromWarehouseId),
      itemId: Number(itemId),
      movementType: 'TRANSFER_IN',
      quantity: Number(quantity),
      unitCost: out.unitCost,
      notes: notes || 'Warehouse transfer in',
      user: req.user!
    });
    return { statusCode: 201, body: { out, inn } };
  });
});

opsRouter.post('/inventory/suppliers', requireAuth, requirePermission('inventory.operate'), (req: AuthedRequest, res) => {
  const { code, name, contactPerson, phone, email, taxNumber } = req.body || {};
  const r = getDb()
    .prepare('INSERT INTO suppliers (property_id, code, name, contact_person, phone, email, tax_number) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(req.user!.propertyId, code, name, contactPerson || '', phone || '', email || '', taxNumber || '');
  res.status(201).json({ id: Number(r.lastInsertRowid) });
});

opsRouter.post('/inventory/pos', requireAuth, requirePermission('inventory.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { supplierId, warehouseId, expectedDate, lines, notes } = req.body || {};
  if (!Array.isArray(lines) || lines.length === 0) {
    res.status(400).json({ error: 'LINES_REQUIRED', message: 'PO lines required' });
    return;
  }
  const out = withTransaction(db, () => {
    const poNumber = nextSequenceNumber(db, 'purchase_orders', 'po_number', 'PO', pid);
    const subtotal = roundMoney(lines.reduce((s: number, l: { quantity: number; unitCost: number }) => s + Number(l.quantity) * Number(l.unitCost), 0));
    const poRes = db
      .prepare(
        `INSERT INTO purchase_orders (property_id, po_number, supplier_id, warehouse_id, order_date, expected_date, status, subtotal, total_amount, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, 'APPROVED', ?, ?, ?, ?)`
      )
      .run(pid, poNumber, Number(supplierId), Number(warehouseId), formatDateISO(), expectedDate || formatDateISO(), subtotal, subtotal, notes || '', req.user!.id);
    const poId = Number(poRes.lastInsertRowid);
    for (const l of lines) {
      const lt = roundMoney(Number(l.quantity) * Number(l.unitCost));
      db.prepare('INSERT INTO purchase_order_lines (purchase_order_id, item_id, quantity, unit_cost, line_total) VALUES (?, ?, ?, ?, ?)').run(
        poId,
        Number(l.itemId),
        Number(l.quantity),
        Number(l.unitCost),
        lt
      );
    }
    return { poId, poNumber, totalAmount: subtotal };
  });
  res.status(201).json(out);
});

opsRouter.post('/inventory/pos/:id/receive', requireAuth, requirePermission('inventory.operate'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const pid = req.user!.propertyId;
    const poId = Number(req.params.id);
    const po = db.prepare('SELECT * FROM purchase_orders WHERE id = ? AND property_id = ?').get(poId, pid) as
      | { id: number; po_number: string; supplier_id: number; warehouse_id: number; status: string; total_amount: number }
      | undefined;
    if (!po || po.status === 'RECEIVED') throw new Error('PO not found or already received');

    const lines = db.prepare('SELECT * FROM purchase_order_lines WHERE purchase_order_id = ?').all(poId) as Array<{
      id: number;
      item_id: number;
      quantity: number;
      unit_cost: number;
      line_total: number;
    }>;

    let totalReceived = 0;
    for (const l of lines) {
      const mov = recordStockMovement(db, {
        propertyId: pid,
        warehouseId: po.warehouse_id,
        itemId: l.item_id,
        movementType: 'RECEIPT',
        quantity: l.quantity,
        unitCost: l.unit_cost,
        sourceModule: 'PROCUREMENT',
        sourceId: po.po_number,
        notes: `استلام أمر شراء ${po.po_number}`,
        user: req.user!,
        postAccounting: false
      });
      totalReceived = roundMoney(totalReceived + mov.totalCost);
      db.prepare('UPDATE purchase_order_lines SET received_qty = quantity WHERE id = ?').run(l.id);
    }

    const je = postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'PROCUREMENT',
      sourceId: po.id,
      referenceNumber: po.po_number,
      description: `فاتورة مشتريات واستلام مخزني لأمر شراء ${po.po_number}`,
      createdBy: req.user!.id,
      lines: [
        { accountId: getAccountIdByRole(db, pid, 'INVENTORY'), debit: totalReceived, credit: 0 },
        { accountId: getAccountIdByRole(db, pid, 'SUPPLIER_AP'), debit: 0, credit: totalReceived, partyType: 'SUPPLIER', partyId: po.supplier_id }
      ]
    });

    const invNum = nextSequenceNumber(db, 'purchase_invoices', 'invoice_number', 'PINV', pid);
    db.prepare(
      `INSERT INTO purchase_invoices (property_id, invoice_number, supplier_id, purchase_order_id, warehouse_id, invoice_date, subtotal, total_amount, journal_entry_id, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(pid, invNum, po.supplier_id, po.id, po.warehouse_id, formatDateISO(), totalReceived, totalReceived, je.id, req.user!.id);

    db.prepare('UPDATE suppliers SET balance = balance + ? WHERE id = ?').run(totalReceived, po.supplier_id);
    db.prepare("UPDATE purchase_orders SET status = 'RECEIVED' WHERE id = ?").run(po.id);

    return { body: { ok: true, invoiceNumber: invNum, totalReceived, journalEntryId: je.id } };
  });
});

// ===== MAINTENANCE & HOUSEKEEPING =====
opsRouter.get('/maintenance/tickets', requireAuth, requirePermission('maintenance.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const tickets = db
    .prepare(
      `SELECT mr.*, r.room_number, u.full_name AS assigned_name
       FROM maintenance_requests mr
       LEFT JOIN rooms r ON r.id = mr.room_id
       LEFT JOIN users u ON u.id = mr.assigned_to
       WHERE mr.property_id = ? ORDER BY mr.id DESC LIMIT 100`
    )
    .all(req.user!.propertyId);
  res.json({ tickets });
});

opsRouter.post('/maintenance/tickets', requireAuth, requirePermission('maintenance.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { roomId, category, priority, title, description, stopSaleRoom, isPreventive, scheduledDate } = req.body || {};
  const out = withTransaction(db, () => {
    const num = nextSequenceNumber(db, 'maintenance_requests', 'ticket_number', 'MNT', pid);
    const ins = db
      .prepare(
        `INSERT INTO maintenance_requests (
          property_id, ticket_number, room_id, category, priority, title, description, stop_sale_room, is_preventive, scheduled_date, reported_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(pid, num, roomId ? Number(roomId) : null, category || 'GENERAL', priority || 'MEDIUM', title, description || '', stopSaleRoom ? 1 : 0, isPreventive ? 1 : 0, scheduledDate || null, req.user!.id);
    if (roomId && stopSaleRoom) {
      db.prepare("UPDATE rooms SET status = 'MAINTENANCE' WHERE id = ? AND property_id = ?").run(Number(roomId), pid);
    }
    return { id: Number(ins.lastInsertRowid), ticketNumber: num };
  });
  broadcastEvent(pid, 'MAINTENANCE_CHANGED', out);
  res.status(201).json(out);
});

opsRouter.patch('/maintenance/tickets/:id', requireAuth, requirePermission('maintenance.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const tid = Number(req.params.id);
  const { status, laborCost, sparePartItemId, sparePartWarehouseId, sparePartQty } = req.body || {};
  withTransaction(db, () => {
    const tk = db.prepare('SELECT * FROM maintenance_requests WHERE id = ? AND property_id = ?').get(tid, pid) as
      | { id: number; room_id: number | null; stop_sale_room: number; parts_cost: number }
      | undefined;
    if (!tk) throw new Error('Ticket not found');

    let addedPartsCost = 0;
    if (sparePartItemId && sparePartWarehouseId && sparePartQty) {
      const mov = recordStockMovement(db, {
        propertyId: pid,
        warehouseId: Number(sparePartWarehouseId),
        itemId: Number(sparePartItemId),
        movementType: 'ISSUE',
        quantity: Number(sparePartQty),
        sourceModule: 'MAINTENANCE',
        sourceId: String(tid),
        notes: `قطع غيار تذكرة صيانة #${tid}`,
        user: req.user!,
        postAccounting: true
      });
      addedPartsCost = mov.totalCost;
    }

    db.prepare(
      `UPDATE maintenance_requests SET
         status = COALESCE(?, status),
         labor_cost = COALESCE(?, labor_cost),
         parts_cost = parts_cost + ?,
         completed_at = CASE WHEN ? = 'COMPLETED' THEN datetime('now') ELSE completed_at END
       WHERE id = ?`
    ).run(status ?? null, laborCost !== undefined ? Number(laborCost) : null, addedPartsCost, status || '', tid);

    if (status === 'COMPLETED' && tk.room_id && tk.stop_sale_room) {
      db.prepare("UPDATE rooms SET status = 'DIRTY' WHERE id = ? AND status = 'MAINTENANCE'").run(tk.room_id);
    }
  });
  broadcastEvent(pid, 'MAINTENANCE_CHANGED', { ticketId: tid, status });
  res.json({ ok: true });
});

opsRouter.get('/housekeeping/tasks', requireAuth, requirePermission('housekeeping.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const tasks = db
    .prepare(
      `SELECT ht.*, r.room_number, r.status AS room_status, u1.full_name AS assigned_name, u2.full_name AS approved_name
       FROM housekeeping_tasks ht
       JOIN rooms r ON r.id = ht.room_id
       LEFT JOIN users u1 ON u1.id = ht.assigned_to
       LEFT JOIN users u2 ON u2.id = ht.approved_by
       WHERE ht.property_id = ? ORDER BY CASE WHEN ht.status != 'READY' THEN 0 ELSE 1 END, ht.id DESC LIMIT 100`
    )
    .all(req.user!.propertyId);
  res.json({ tasks });
});

opsRouter.patch('/housekeeping/tasks/:id', requireAuth, requirePermission('housekeeping.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const taskId = Number(req.params.id);
  const { status, checklistJson, lostFoundNotes, notes } = req.body || {};
  withTransaction(db, () => {
    const task = db.prepare('SELECT * FROM housekeeping_tasks WHERE id = ? AND property_id = ?').get(taskId, pid) as
      | { id: number; room_id: number }
      | undefined;
    if (!task) throw new Error('Task not found');

    db.prepare(
      `UPDATE housekeeping_tasks SET
         status = COALESCE(?, status),
         checklist_json = COALESCE(?, checklist_json),
         lost_found_notes = COALESCE(?, lost_found_notes),
         notes = COALESCE(?, notes),
         started_at = CASE WHEN ? = 'IN_PROGRESS' AND started_at IS NULL THEN datetime('now') ELSE started_at END,
         completed_at = CASE WHEN ? IN ('INSPECTED','READY') THEN datetime('now') ELSE completed_at END,
         approved_by = CASE WHEN ? = 'READY' THEN ? ELSE approved_by END,
         approved_at = CASE WHEN ? = 'READY' THEN datetime('now') ELSE approved_at END
       WHERE id = ?`
    ).run(status ?? null, checklistJson ?? null, lostFoundNotes ?? null, notes ?? null, status || '', status || '', status || '', req.user!.id, status || '', taskId);

    if (status === 'IN_PROGRESS') {
      db.prepare("UPDATE rooms SET status = 'CLEANING' WHERE id = ? AND status = 'DIRTY'").run(task.room_id);
    } else if (status === 'READY') {
      db.prepare("UPDATE rooms SET status = 'AVAILABLE' WHERE id = ? AND status IN ('DIRTY','CLEANING')").run(task.room_id);
    }
  });
  broadcastEvent(pid, 'HOUSEKEEPING_CHANGED', { taskId, status });
  res.json({ ok: true });
});

// ===== HR & PAYROLL =====
opsRouter.get('/hr/overview', requireAuth, requirePermission('hr.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const employees = db.prepare('SELECT * FROM employees WHERE property_id = ? ORDER BY id').all(pid);
  const attendance = db
    .prepare(
      `SELECT al.*, e.full_name, e.department FROM attendance_logs al JOIN employees e ON e.id = al.employee_id
       WHERE al.property_id = ? ORDER BY al.work_date DESC LIMIT 100`
    )
    .all(pid);
  const leaves = db
    .prepare(
      `SELECT lr.*, e.full_name, e.department FROM leave_requests lr JOIN employees e ON e.id = lr.employee_id
       WHERE lr.property_id = ? ORDER BY lr.id DESC LIMIT 50`
    )
    .all(pid);
  const payroll = db
    .prepare(
      `SELECT pe.*, e.full_name, e.department FROM payroll_entries pe JOIN employees e ON e.id = pe.employee_id
       WHERE pe.property_id = ? ORDER BY pe.period_month DESC, pe.id DESC LIMIT 100`
    )
    .all(pid);
  res.json({ employees, attendance, leaves, payroll });
});

opsRouter.post('/hr/employees', requireAuth, requirePermission('hr.manage'), (req: AuthedRequest, res) => {
  const { employeeCode, fullName, department, jobTitle, phone, hireDate, baseSalary, shiftName } = req.body || {};
  const r = getDb()
    .prepare(
      'INSERT INTO employees (property_id, employee_code, full_name, department, job_title, phone, hire_date, base_salary, shift_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    )
    .run(req.user!.propertyId, employeeCode, fullName, department, jobTitle, phone || '', hireDate || formatDateISO(), Number(baseSalary || 0), shiftName || 'MORNING');
  res.status(201).json({ id: Number(r.lastInsertRowid) });
});

opsRouter.post('/hr/attendance', requireAuth, requirePermission('hr.manage'), (req: AuthedRequest, res) => {
  const { employeeId, workDate, shiftName, status, notes } = req.body || {};
  getDb()
    .prepare(
      `INSERT OR REPLACE INTO attendance_logs (property_id, employee_id, work_date, shift_name, check_in_at, status, notes)
       VALUES (?, ?, ?, ?, datetime('now'), ?, ?)`
    )
    .run(req.user!.propertyId, Number(employeeId), workDate || formatDateISO(), shiftName || 'MORNING', status || 'PRESENT', notes || '');
  res.status(201).json({ ok: true });
});

opsRouter.post('/hr/payroll', requireAuth, requirePermission('hr.manage'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const pid = req.user!.propertyId;
    const { employeeId, periodMonth, bonuses, advances, deductions } = req.body || {};
    const emp = db.prepare('SELECT * FROM employees WHERE id = ? AND property_id = ?').get(Number(employeeId), pid) as
      | { id: number; full_name: string; base_salary: number }
      | undefined;
    if (!emp) throw new Error('Employee not found');

    const b = roundMoney(Number(bonuses || 0));
    const a = roundMoney(Number(advances || 0));
    const d = roundMoney(Number(deductions || 0));
    const net = roundMoney(emp.base_salary + b - a - d);

    const je = postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'HR_PAYROLL',
      referenceNumber: periodMonth,
      description: `استحقاق راتب ${emp.full_name} (${periodMonth})`,
      createdBy: req.user!.id,
      lines: [
        { accountId: getAccountIdByRole(db, pid, 'EXP_PAYROLL'), debit: net, credit: 0 },
        { accountId: getAccountIdByRole(db, pid, 'CASH_MAIN'), debit: 0, credit: net }
      ]
    });

    const ins = db
      .prepare(
        `INSERT INTO payroll_entries (property_id, employee_id, period_month, base_salary, bonuses, advances, deductions, net_salary, status, journal_entry_id, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PAID', ?, ?)`
      )
      .run(pid, emp.id, periodMonth, emp.base_salary, b, a, d, net, je.id, req.user!.id);
    return { statusCode: 201, body: { id: Number(ins.lastInsertRowid), netSalary: net, journalEntryId: je.id } };
  });
});

// ===== REPORTS CENTER & EXCEL EXPORT =====
opsRouter.get('/reports/summary', requireAuth, requirePermission('reports.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const startDate = String(req.query.startDate || formatDateISO().slice(0, 7) + '-01');
  const endDate = String(req.query.endDate || formatDateISO());

  const totalRooms = (db.prepare('SELECT COUNT(*) AS cnt FROM rooms WHERE property_id = ? AND is_active = 1').get(pid) as { cnt: number }).cnt || 1;
  const roomRevRow = db
    .prepare(
      `SELECT COALESCE(SUM(total_room_amount), 0) AS total_rev, COUNT(*) AS stays_count,
              COALESCE(AVG(nightly_rate), 0) AS avg_adr
       FROM stays WHERE property_id = ? AND status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT')
         AND check_in_date <= ? AND check_out_date >= ?`
    )
    .get(pid, endDate, startDate) as { total_rev: number; stays_count: number; avg_adr: number };

  const bookingsBySource = db
    .prepare(
      `SELECT COALESCE(bs.name_ar, 'غير محدد') AS source_name, COUNT(bk.id) AS count
       FROM bookings bk LEFT JOIN booking_sources bs ON bs.id = bk.booking_source_id
       WHERE bk.property_id = ? GROUP BY bs.id`
    )
    .all(pid);

  const approvalStats = db
    .prepare(
      `SELECT status, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS total_amount,
              COALESCE(AVG((julianday(final_decision_at) - julianday(requested_at)) * 24), 0) AS avg_hours
       FROM approval_requests WHERE property_id = ? GROUP BY status`
    )
    .all(pid);

  const rejections = db
    .prepare(
      `SELECT request_number, operation_type, amount, rejection_reason, final_decision_at
       FROM approval_requests WHERE property_id = ? AND status = 'REJECTED' ORDER BY id DESC LIMIT 20`
    )
    .all(pid);

  const fbSummary = db
    .prepare(
      `SELECT COUNT(*) AS orders_count, COALESCE(SUM(total_amount), 0) AS total_sales, COALESCE(SUM(total_cost), 0) AS total_cost
       FROM pos_orders WHERE property_id = ? AND payment_status != 'VOIDED'`
    )
    .get(pid) as { orders_count: number; total_sales: number; total_cost: number };

  const laundrySummary = db
    .prepare(
      `SELECT COUNT(*) AS orders_count, COALESCE(SUM(total_amount), 0) AS total_sales, COALESCE(SUM(total_cost), 0) AS total_cost
       FROM laundry_orders WHERE property_id = ? AND status != 'CANCELLED'`
    )
    .get(pid) as { orders_count: number; total_sales: number; total_cost: number };

  const toursSummary = db
    .prepare(
      `SELECT COUNT(*) AS bookings_count, COALESCE(SUM(adults + children), 0) AS participants,
              COALESCE(SUM(total_amount), 0) AS total_sales, COALESCE(SUM(total_cost), 0) AS total_cost,
              COALESCE(SUM(commission_amount), 0) AS total_commission
       FROM tour_bookings WHERE property_id = ? AND status != 'CANCELLED'`
    )
    .get(pid) as { bookings_count: number; participants: number; total_sales: number; total_cost: number; total_commission: number };

  const trialBalance = getTrialBalance(db, pid, startDate, endDate);
  const statements = getFinancialStatements(db, pid, startDate, endDate);

  res.json({
    period: { startDate, endDate },
    hotelKpis: {
      totalRooms,
      staysCount: roomRevRow.stays_count,
      adr: roundMoney(roomRevRow.avg_adr),
      revPar: roundMoney(roomRevRow.total_rev / totalRooms),
      totalRoomRevenue: roundMoney(roomRevRow.total_rev)
    },
    bookingsBySource,
    approvalStats,
    rejections,
    fbSummary,
    laundrySummary,
    toursSummary,
    trialBalance,
    statements
  });
});

opsRouter.get('/reports/export', requireAuth, requirePermission('reports.export'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const tb = getTrialBalance(db, pid);
  const bookings = db
    .prepare(
      `SELECT bk.booking_number, g.full_name_ar AS guest_name, bk.status, bk.created_at
       FROM bookings bk JOIN guests g ON g.id = bk.primary_guest_id WHERE bk.property_id = ? ORDER BY bk.id DESC`
    )
    .all(pid);
  const payments = db
    .prepare('SELECT payment_number, direction, payment_method, amount, status, gateway_status, created_at FROM payments WHERE property_id = ? ORDER BY id DESC')
    .all(pid);

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(tb.accounts), 'TrialBalance');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(bookings), 'Bookings');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(payments), 'Payments');

  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="kelany-hms-report.xlsx"');
  res.send(buf);
});
