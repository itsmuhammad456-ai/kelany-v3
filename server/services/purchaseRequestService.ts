import type { Db } from '../db/database.ts';
import { formatDateISO, parseStrictDecimal, roundMoney } from '../utils/crypto.ts';
import { type AuthUser, writeArabicAuditLog } from '../middleware/auth.ts';
import { emitNotification } from './notificationService.ts';
import { getAccountIdByRole, nextSequenceNumber, postJournalEntry } from './accountingService.ts';
import { InventoryError, evaluateLowStock, recordStockMovement } from './inventoryService.ts';
import { createApprovalRequest } from './approvalService.ts';
import { getReceiptThreshold, nextVoucherNumber, resolveExpenseBoxId } from './expenseService.ts';
import { getContainerOrThrow } from './cashContainerService.ts';
import { getBaseCurrency } from './fxService.ts';
import { broadcastEvent } from '../ws.ts';
import { getStoredObject, normalizeStoredKey } from '../db/storage.ts';
import { uploadKeyBelongsToOtherProperty } from '../utils/uploadMagic.ts';

/** QA 2026-12-24: a receiptPath string alone is not evidence — the
 * object must actually exist in the expense-receipts bucket (it is
 * only created by the authenticated upload endpoint). */
export async function receiptEvidenceExists(receiptPath: string | null): Promise<boolean> {
  if (!receiptPath) return false;
  const key = normalizeStoredKey(receiptPath);
  if (!key || !key.startsWith('expense-receipts/')) return false;
  try {
    return (await getStoredObject(key)) !== null;
  } catch {
    return false;
  }
}

/**
 * طلبات الشراء (migration 066): REQUESTED → APPROVED/REJECTED →
 * PARTIAL_RECEIVED → RECEIVED. The requester never approves his own
 * request (separation of duties); SYSTEM_ADMIN may, and it is logged
 * as SELF_APPROVAL_BY_SYSTEM_ADMIN. Receiving posts stock + a
 * purchase invoice + Dr INVENTORY / Cr SUPPLIER_AP per batch, so a
 * partial receipt is fully accounted. When a cash container is
 * chosen at receipt, a linked supplier-payment expense (سند صرف,
 * category mapped to SUPPLIER_AP) is created PENDING_APPROVAL in the
 * Approvals Center — paying it settles the payable, it never
 * double-counts the inventory cost. Receipt evidence follows the
 * expenses rule: receipt photo or a written no-receipt reason.
 */

export interface PurchaseLineInput {
  itemId: number;
  quantity: number;
  unitCost: number;
}

async function resolveSupplier(
  db: Db,
  propertyId: number,
  supplierId: unknown,
  supplierName: unknown
): Promise<{ id: number; name: string }> {
  const id = Number(supplierId || 0);
  if (id > 0) {
    const row = (await db
      .prepare('SELECT id, name FROM suppliers WHERE id = ? AND property_id = ?')
      .get(id, propertyId)) as { id: number; name: string } | undefined;
    if (!row) throw new InventoryError('SUPPLIER_NOT_FOUND', 'المورد المختار غير موجود — حدّث الصفحة واختر موردًا تاني', 404);
    return row;
  }
  const name = String(supplierName || '').trim();
  if (!name) throw new InventoryError('SUPPLIER_REQUIRED', 'اختر المورد أو اكتب اسم مورد جديد أولاً');
  const existing = (await db
    .prepare('SELECT id, name FROM suppliers WHERE property_id = ? AND lower(name) = lower(?) LIMIT 1')
    .get(propertyId, name)) as { id: number; name: string } | undefined;
  if (existing) return existing;
  const code = await nextSequenceNumber(db, 'suppliers', 'code', 'SUP', propertyId);
  const r = await db
    .prepare('INSERT INTO suppliers (property_id, code, name) VALUES (?, ?, ?)')
    .run(propertyId, code, name);
  return { id: Number(r.lastInsertRowid), name };
}

export async function createPurchaseRequest(
  db: Db,
  user: AuthUser,
  input: {
    supplierId?: unknown;
    supplierName?: unknown;
    warehouseId: unknown;
    expectedDate?: unknown;
    notes?: unknown;
    lines: PurchaseLineInput[];
  }
) {
  const pid = user.propertyId;
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    throw new InventoryError('LINES_REQUIRED', 'أضف صنفًا واحدًا على الأقل لطلب الشراء');
  }
  if (input.lines.length > 50) throw new InventoryError('TOO_MANY_LINES', 'طلب الشراء بحد أقصى 50 صنفًا — قسّمه على طلبين');
  const warehouse = (await db
    .prepare('SELECT id, name_ar FROM warehouses WHERE id = ? AND property_id = ?')
    .get(Number(input.warehouseId), pid)) as { id: number; name_ar: string } | undefined;
  if (!warehouse) throw new InventoryError('WAREHOUSE_NOT_FOUND', 'المخزن المختار غير موجود — حدّث الصفحة واختر مخزنًا تاني', 404);
  const supplier = await resolveSupplier(db, pid, input.supplierId, input.supplierName);

  // Merge duplicate items (weighted estimated price) instead of
  // failing the storekeeper for picking the same item twice.
  const merged = new Map<number, { quantity: number; total: number }>();
  for (const l of input.lines) {
    const qtyRaw = parseStrictDecimal(l.quantity, { max: 1_000_000 });
    const costRaw = parseStrictDecimal(l.unitCost, { allowZero: true, max: 10_000_000 });
    if (qtyRaw === null) throw new InventoryError('INVALID_QTY', 'كمية كل صنف يجب أن تكون رقمًا عاديًا أكبر من صفر وبحد أقصى 1,000,000');
    if (costRaw === null) throw new InventoryError('INVALID_COST', 'السعر التقديري يجب أن يكون رقمًا عاديًا بين صفر و 10,000,000');
    const qty = roundMoney(qtyRaw);
    const cost = roundMoney(costRaw);
    const item = (await db
      .prepare('SELECT id, name_ar FROM inventory_items WHERE id = ? AND property_id = ? AND is_active = true')
      .get(Number(l.itemId), pid)) as { id: number; name_ar: string } | undefined;
    if (!item) throw new InventoryError('ITEM_NOT_FOUND', 'أحد الأصناف غير موجود أو غير مفعّل — حدّث القائمة وحاول تاني', 404);
    const cur = merged.get(item.id) || { quantity: 0, total: 0 };
    cur.quantity = roundMoney(cur.quantity + qty);
    cur.total = roundMoney(cur.total + qty * cost);
    merged.set(item.id, cur);
  }
  const lines = [...merged.entries()].map(([itemId, v]) => ({
    itemId,
    quantity: v.quantity,
    unitCost: v.quantity > 0 ? roundMoney(v.total / v.quantity) : 0,
    lineTotal: v.total
  }));
  const total = roundMoney(lines.reduce((s, l) => s + l.lineTotal, 0));
  if (!Number.isFinite(total) || total > 100_000_000) {
    throw new InventoryError('TOTAL_TOO_LARGE', 'إجمالي طلب الشراء أكبر من الحد الأقصى (100,000,000) — راجع الكميات والأسعار أو قسّم الطلب');
  }
  const poNumber = await nextSequenceNumber(db, 'purchase_orders', 'po_number', 'PO', pid);
  const expected = String(input.expectedDate || '').trim();
  if (expected) {
    const d = new Date(`${expected}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expected) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== expected) {
      throw new InventoryError('INVALID_DATE', 'تاريخ الاستلام المتوقع غير صحيح — الصيغة YYYY-MM-DD');
    }
  }
  const ins = await db
    .prepare(
      `INSERT INTO purchase_orders (property_id, po_number, supplier_id, warehouse_id, order_date, expected_date, status, subtotal, total_amount, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, 'REQUESTED', ?, ?, ?, ?)`
    )
    .run(pid, poNumber, supplier.id, warehouse.id, formatDateISO(), expected || null, total, total, String(input.notes || '').trim(), user.id);
  const poId = Number(ins.lastInsertRowid);
  for (const l of lines) {
    await db
      .prepare('INSERT INTO purchase_order_lines (purchase_order_id, item_id, quantity, unit_cost, line_total) VALUES (?, ?, ?, ?, ?)')
      .run(poId, l.itemId, l.quantity, l.unitCost, l.lineTotal);
  }
  await emitNotification(db, {
    propertyId: pid,
    type: 'PURCHASE_REQUESTED',
    audience: { roleCodes: ['HOTEL_MANAGER', 'SYSTEM_ADMIN', 'ACCOUNTING_MANAGER'] },
    titleAr: `طلب شراء جديد ${poNumber} بانتظار الاعتماد`,
    titleEn: `Purchase request ${poNumber} awaiting approval`,
    bodyAr: `المورد ${supplier.name} — ${lines.length} صنف — الإجمالي التقديري ${total} — طلبه ${user.fullName}`,
    bodyEn: `Supplier ${supplier.name} — ${lines.length} items — estimated total ${total}`,
    linkRoute: '/inventory',
    entityType: 'PURCHASE_ORDER',
    entityId: poId,
    data: { purchaseOrderId: poId, poNumber },
    dedupKey: `PURCHASE_REQUESTED:${poId}`
  });
  await writeArabicAuditLog(db, {
    propertyId: pid, userId: user.id, username: user.username,
    action: 'PURCHASE_REQUEST_CREATED', entityType: 'PURCHASE_ORDER', entityId: poId,
    entityLabel: poNumber,
    messageAr: `أنشأ طلب شراء ${poNumber} من المورد ${supplier.name} بإجمالي تقديري ${total}`,
    after: { poNumber, supplierId: supplier.id, warehouseId: warehouse.id, total, lines: lines.length }
  });
  broadcastEvent(pid, 'INVENTORY_CHANGED', { purchaseOrderId: poId, status: 'REQUESTED' });
  return { poId, poNumber, status: 'REQUESTED', totalAmount: total, supplierName: supplier.name };
}

interface PoRow {
  id: number; po_number: string; supplier_id: number; warehouse_id: number;
  status: string; total_amount: number; created_by: number | null; approved_by: number | null;
}

async function getPo(db: Db, pid: number, poId: number): Promise<PoRow> {
  const po = (await db
    .prepare('SELECT * FROM purchase_orders WHERE id = ? AND property_id = ?')
    .get(poId, pid)) as PoRow | undefined;
  if (!po) throw new InventoryError('PO_NOT_FOUND', 'طلب الشراء غير موجود — حدّث الصفحة وحاول تاني', 404);
  return po;
}

export async function decidePurchaseRequest(
  db: Db,
  user: AuthUser,
  poId: number,
  decision: string,
  reason: string
) {
  const pid = user.propertyId;
  const po = await getPo(db, pid, poId);
  if (po.status !== 'REQUESTED') {
    throw new InventoryError('PO_NOT_PENDING', `طلب الشراء ${po.po_number} ليس بانتظار الاعتماد — حالته الحالية لا تسمح بقرار جديد`, 409);
  }
  const approve = decision === 'APPROVE';
  if (!approve && decision !== 'REJECT') throw new InventoryError('INVALID_DECISION', 'القرار يجب أن يكون اعتماد أو رفض');
  if (!approve && String(reason || '').trim().length < 3) {
    throw new InventoryError('REASON_REQUIRED', 'اكتب سبب الرفض أولاً — السبب إجباري عشان طالب الشراء يعرف ليه اترفض');
  }
  const self = po.created_by !== null && Number(po.created_by) === user.id;
  if (self && user.roleCode !== 'SYSTEM_ADMIN') {
    throw new InventoryError(
      'SELF_APPROVAL_BLOCKED',
      'لا يمكنك اعتماد طلب الشراء الذي أنشأته بنفسك — فصل المهام: الاعتماد لشخص آخر',
      403
    );
  }
  const status = approve ? 'APPROVED' : 'REJECTED';
  // CAS on REQUESTED: two concurrent decisions (Postgres) cannot both land.
  const decided = await db
    .prepare("UPDATE purchase_orders SET status = ?, approved_by = ?, rejection_reason = ?, decided_at = ? WHERE id = ? AND status = 'REQUESTED'")
    .run(status, user.id, approve ? '' : String(reason).trim(), new Date().toISOString(), po.id);
  if (decided.changes !== 1) {
    throw new InventoryError('PO_NOT_PENDING', `طلب الشراء ${po.po_number} تم البت فيه بالفعل — حدّث الصفحة`, 409);
  }
  await writeArabicAuditLog(db, {
    propertyId: pid, userId: user.id, username: user.username,
    action: self ? (approve ? 'SELF_APPROVAL_BY_SYSTEM_ADMIN' : 'SELF_REJECTION_BY_SYSTEM_ADMIN') : approve ? 'PURCHASE_REQUEST_APPROVED' : 'PURCHASE_REQUEST_REJECTED',
    entityType: 'PURCHASE_ORDER', entityId: po.id, entityLabel: po.po_number,
    messageAr: approve
      ? `اعتمد طلب الشراء ${po.po_number}${self ? ' (اعتماد ذاتي كمدير نظام — مسجل)' : ''}`
      : `رفض طلب الشراء ${po.po_number} — السبب: ${String(reason).trim()}`,
    reason: String(reason || '').trim(),
    before: { status: po.status }, after: { status, selfApproval: self }
  });
  if (po.created_by && Number(po.created_by) !== user.id) {
    await emitNotification(db, {
      propertyId: pid,
      type: 'PURCHASE_DECIDED',
      severity: approve ? 'success' : 'error',
      audience: { userId: Number(po.created_by) },
      titleAr: approve ? `تم اعتماد طلب الشراء ${po.po_number}` : `تم رفض طلب الشراء ${po.po_number}`,
      titleEn: approve ? `Purchase request ${po.po_number} approved` : `Purchase request ${po.po_number} rejected`,
      bodyAr: approve
        ? 'يمكنك الآن استلام البضاعة من صفحة المخزون عند وصولها'
        : `سبب الرفض: ${String(reason).trim()}`,
      bodyEn: approve ? 'You can now receive the goods' : `Reason: ${String(reason).trim()}`,
      linkRoute: '/inventory',
      entityType: 'PURCHASE_ORDER',
      entityId: po.id,
      data: { purchaseOrderId: po.id, poNumber: po.po_number, status }
    });
  }
  broadcastEvent(pid, 'INVENTORY_CHANGED', { purchaseOrderId: po.id, status });
  return { ok: true, poId: po.id, poNumber: po.po_number, status, selfApproval: self };
}

export async function cancelPurchaseRequest(db: Db, user: AuthUser, poId: number, reason: string) {
  const pid = user.propertyId;
  const po = await getPo(db, pid, poId);
  if (po.status !== 'REQUESTED') {
    throw new InventoryError('PO_NOT_CANCELLABLE', 'الإلغاء متاح فقط لطلب شراء ما زال بانتظار الاعتماد', 409);
  }
  const isManager = ['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(user.roleCode);
  if (Number(po.created_by) !== user.id && !isManager) {
    throw new InventoryError('FORBIDDEN', 'إلغاء طلب الشراء لصاحبه أو المدير فقط', 403);
  }
  const cancelled = await db
    .prepare("UPDATE purchase_orders SET status = 'CANCELLED', rejection_reason = ?, decided_at = ? WHERE id = ? AND status = 'REQUESTED'")
    .run(String(reason || '').trim(), new Date().toISOString(), po.id);
  if (cancelled.changes !== 1) {
    throw new InventoryError('PO_NOT_CANCELLABLE', 'طلب الشراء لم يعد بانتظار الاعتماد — حدّث الصفحة', 409);
  }
  await writeArabicAuditLog(db, {
    propertyId: pid, userId: user.id, username: user.username,
    action: 'PURCHASE_REQUEST_CANCELLED', entityType: 'PURCHASE_ORDER', entityId: po.id,
    entityLabel: po.po_number, messageAr: `ألغى طلب الشراء ${po.po_number}`,
    reason: String(reason || '').trim(), before: { status: po.status }, after: { status: 'CANCELLED' }
  });
  broadcastEvent(pid, 'INVENTORY_CHANGED', { purchaseOrderId: po.id, status: 'CANCELLED' });
  return { ok: true, status: 'CANCELLED' };
}

export async function receivePurchaseOrder(
  db: Db,
  user: AuthUser,
  poId: number,
  input: {
    lines?: Array<{ lineId: number; quantity: number; unitCost?: number }>;
    containerId?: unknown;
    receiptPath?: unknown;
    noReceiptReason?: unknown;
  }
) {
  const pid = user.propertyId;
  // Row-lock the PO inside the caller's transaction (a no-op UPDATE
  // takes the row lock on Postgres; SQLite serialises writers), so
  // two concurrent receives cannot both read the same remaining qty.
  await db.prepare('UPDATE purchase_orders SET status = status WHERE id = ? AND property_id = ?').run(poId, pid);
  const po = await getPo(db, pid, poId);
  if (po.status === 'REQUESTED') {
    throw new InventoryError('PO_NOT_APPROVED', `طلب الشراء ${po.po_number} ما زال بانتظار الاعتماد — الاستلام بعد الاعتماد فقط`, 409);
  }
  if (po.status !== 'APPROVED' && po.status !== 'PARTIAL_RECEIVED') {
    throw new InventoryError('PO_NOT_RECEIVABLE', `طلب الشراء ${po.po_number} لا يمكن استلامه في حالته الحالية`, 409);
  }
  const allLines = (await db
    .prepare(
      `SELECT pol.*, ii.name_ar AS item_name_ar FROM purchase_order_lines pol
       JOIN inventory_items ii ON ii.id = pol.item_id WHERE pol.purchase_order_id = ? ORDER BY pol.id`
    )
    .all(po.id)) as Array<{
      id: number; item_id: number; quantity: number; received_qty: number;
      unit_cost: number; item_name_ar: string;
    }>;

  // No lines in the body = receive everything remaining (legacy flow).
  const requested: Array<{ lineId: number; quantity: number; unitCost?: number }> = Array.isArray(input.lines) && input.lines.length > 0
    ? input.lines
    : allLines
        .filter((l) => Number(l.quantity) - Number(l.received_qty || 0) > 0)
        .map((l) => ({ lineId: l.id, quantity: roundMoney(Number(l.quantity) - Number(l.received_qty || 0)) }));
  if (requested.length === 0) throw new InventoryError('NOTHING_TO_RECEIVE', 'لا توجد كمية متبقية للاستلام في هذا الطلب', 409);

  const plan: Array<{ line: (typeof allLines)[number]; quantity: number; unitCost: number }> = [];
  const seen = new Set<number>();
  for (const r of requested) {
    const line = allLines.find((l) => l.id === Number(r.lineId));
    if (!line) throw new InventoryError('LINE_NOT_FOUND', 'أحد بنود الاستلام لا ينتمي لهذا الطلب — حدّث الصفحة وحاول تاني', 404);
    if (seen.has(line.id)) throw new InventoryError('DUPLICATE_LINE', `الصنف «${line.item_name_ar}» مكرر في الاستلام — اجمع كميته في سطر واحد`);
    seen.add(line.id);
    const qtyRaw = parseStrictDecimal(r.quantity, { max: 1_000_000 });
    if (qtyRaw === null) throw new InventoryError('INVALID_QTY', `كمية استلام «${line.item_name_ar}» يجب أن تكون رقمًا عاديًا أكبر من صفر`);
    const qty = roundMoney(qtyRaw);
    const remaining = roundMoney(Number(line.quantity) - Number(line.received_qty || 0));
    if (qty > remaining) {
      throw new InventoryError(
        'OVER_RECEIVE',
        `كمية استلام «${line.item_name_ar}» (${qty}) أكبر من المتبقي في الطلب (${remaining}) — لا يمكن استلام أكثر من المعتمد`,
        409
      );
    }
    const unitCostRaw = r.unitCost !== undefined && r.unitCost !== null && String(r.unitCost) !== ''
      ? parseStrictDecimal(r.unitCost, { allowZero: true, max: 10_000_000 })
      : Number(line.unit_cost);
    if (unitCostRaw === null || !Number.isFinite(unitCostRaw) || unitCostRaw < 0 || unitCostRaw > 10_000_000) throw new InventoryError('INVALID_COST', `سعر استلام «${line.item_name_ar}» يجب أن يكون رقمًا عاديًا بين صفر و 10,000,000`);
    const unitCost = roundMoney(unitCostRaw);
    // QA 2026-12-24: the approved price is the ceiling. A receiver
    // (inventory.operate only) cannot inflate the payable above what
    // was approved; only an approver-role user may receive dearer.
    const approvedCost = roundMoney(Number(line.unit_cost));
    if (unitCost > approvedCost && !user.permissions.includes('inventory.approve_purchase')) {
      throw new InventoryError(
        'RECEIVE_PRICE_ABOVE_APPROVED',
        `سعر استلام «${line.item_name_ar}» (${unitCost}) أعلى من السعر المعتمد في الطلب (${approvedCost}) — الاستلام بسعر أعلى يحتاج مديرًا بصلاحية اعتماد الشراء`,
        409
      );
    }
    plan.push({ line, quantity: qty, unitCost });
  }
  const totalReceived = roundMoney(plan.reduce((s, p) => s + p.quantity * p.unitCost, 0));

  // Expense linkage validation happens BEFORE any stock moves, so a
  // missing receipt reason never leaves a half-received order.
  const containerId = Number(input.containerId || 0);
  const receiptPath = input.receiptPath ? String(input.receiptPath).trim() : null;
  if (uploadKeyBelongsToOtherProperty(receiptPath, pid)) {
    throw new InventoryError('RECEIPT_OTHER_PROPERTY', 'صورة إيصال المورد المرفقة تخص فندقًا آخر — ارفع إيصال هذا الاستلام من جديد', 400);
  }
  const noReceiptReason = input.noReceiptReason ? String(input.noReceiptReason).trim() : null;
  let container: Awaited<ReturnType<typeof getContainerOrThrow>> | null = null;
  if (containerId > 0) {
    if (totalReceived <= 0) throw new InventoryError('INVALID_AMOUNT', 'إجمالي الاستلام صفر — لا يوجد مبلغ لسداد المورد');
    container = await getContainerOrThrow(db, pid, containerId);
    if (Number(container.is_active) !== 1) {
      throw new InventoryError('CONTAINER_INACTIVE', `الحاوية ${container.name_ar} غير مفعلة — اختر حاوية مفعلة لسداد المورد`, 409);
    }
    const base = await getBaseCurrency(db, pid);
    if (String(container.currency || '').toUpperCase() !== base.toUpperCase()) {
      throw new InventoryError('CURRENCY_MISMATCH', `سداد المورد بالعملة الأساسية فقط (${base}) — الحاوية المختارة بعملة ${container.currency}`, 409);
    }
    const threshold = await getReceiptThreshold(db, pid);
    if (threshold !== null && totalReceived >= threshold && !(await receiptEvidenceExists(receiptPath))) {
      throw new InventoryError('RECEIPT_REQUIRED', `المبلغ ${totalReceived} يساوي أو يتجاوز حد الإيصال (${threshold}) — إرفاق صورة إيصال المورد إلزامي (ارفع الصورة أولًا ثم استلم)`, 409);
    }
    if (!receiptPath && (!noReceiptReason || noReceiptReason.length < 10)) {
      throw new InventoryError('NO_RECEIPT_REASON_REQUIRED', 'بدون إيصال مورد يجب كتابة سبب واضح (10 أحرف على الأقل) قبل الاستلام والسداد');
    }
  }

  for (const p of plan) {
    await recordStockMovement(db, {
      propertyId: pid,
      warehouseId: po.warehouse_id,
      itemId: p.line.item_id,
      movementType: 'RECEIPT',
      quantity: p.quantity,
      unitCost: p.unitCost,
      sourceModule: 'PROCUREMENT',
      sourceId: po.po_number,
      notes: `استلام طلب شراء ${po.po_number}`,
      user,
      postAccounting: false
    });
    const lineUpd = await db
      .prepare('UPDATE purchase_order_lines SET received_qty = received_qty + ? WHERE id = ? AND received_qty = ?')
      .run(p.quantity, p.line.id, Number(p.line.received_qty || 0));
    if (lineUpd.changes !== 1) {
      throw new InventoryError('RECEIVE_CHANGED_CONCURRENTLY', `تغيّرت كمية استلام «${p.line.item_name_ar}» أثناء الاستلام — حدّث الصفحة وحاول تاني`, 409);
    }
  }

  const je = totalReceived > 0 ? await postJournalEntry(db, {
    propertyId: pid,
    entryDate: formatDateISO(),
    sourceModule: 'PROCUREMENT',
    sourceId: po.id,
    referenceNumber: po.po_number,
    description: `فاتورة مشتريات واستلام مخزني لطلب شراء ${po.po_number}`,
    createdBy: user.id,
    lines: [
      { accountId: await getAccountIdByRole(db, pid, 'INVENTORY'), debit: totalReceived, credit: 0 },
      {
        accountId: await getAccountIdByRole(db, pid, 'SUPPLIER_AP'), debit: 0, credit: totalReceived,
        partyType: 'SUPPLIER', partyId: po.supplier_id
      }
    ]
  }) : { id: null as number | null };
  const invNum = await nextSequenceNumber(db, 'purchase_invoices', 'invoice_number', 'PINV', pid);
  const invIns = await db
    .prepare(
      `INSERT INTO purchase_invoices (property_id, invoice_number, supplier_id, purchase_order_id, warehouse_id, invoice_date, subtotal, total_amount, journal_entry_id, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(pid, invNum, po.supplier_id, po.id, po.warehouse_id, formatDateISO(), totalReceived, totalReceived, je.id, user.id);
  const invoiceId = Number(invIns.lastInsertRowid);
  await db.prepare('UPDATE suppliers SET balance = balance + ? WHERE id = ? AND property_id = ?').run(totalReceived, po.supplier_id, pid);

  const fresh = (await db
    .prepare('SELECT quantity, received_qty FROM purchase_order_lines WHERE purchase_order_id = ?')
    .all(po.id)) as Array<{ quantity: number; received_qty: number }>;
  const fullyReceived = fresh.every((l) => Number(l.received_qty || 0) >= Number(l.quantity) - 0.0001);
  const status = fullyReceived ? 'RECEIVED' : 'PARTIAL_RECEIVED';
  await db.prepare('UPDATE purchase_orders SET status = ? WHERE id = ?').run(status, po.id);

  // Linked supplier-payment expense (pending approval; paying it
  // settles the AP created above — see header comment).
  let expenseId: number | null = null;
  let expenseVoucher: string | null = null;
  if (container) {
    const supplier = (await db.prepare('SELECT name FROM suppliers WHERE id = ?').get(po.supplier_id)) as { name: string };
    let category = (await db
      .prepare(
        `SELECT id, gl_account_id FROM expense_categories
         WHERE property_id = ? AND section = 'OPERATIONS' AND name_ar = 'سداد مورد — مشتريات مخزون' AND is_active = true LIMIT 1`
      )
      .get(pid)) as { id: number; gl_account_id: number } | undefined;
    if (!category) {
      const apId = await getAccountIdByRole(db, pid, 'SUPPLIER_AP');
      const r = await db
        .prepare("INSERT INTO expense_categories (property_id, section, name_ar, gl_account_id) VALUES (?, 'OPERATIONS', 'سداد مورد — مشتريات مخزون', ?)")
        .run(pid, apId);
      category = { id: Number(r.lastInsertRowid), gl_account_id: apId };
    }
    const base = await getBaseCurrency(db, pid);
    expenseVoucher = await nextVoucherNumber(db, pid);
    const expIns = await db
      .prepare(
        `INSERT INTO expenses (
          property_id, voucher_number, section, category_id, amount, currency, container_id,
          payee, expense_date, notes, receipt_path, no_receipt_reason, status, recorded_by,
          purchase_order_id, purchase_invoice_id
        ) VALUES (?, ?, 'OPERATIONS', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, ?, ?)`
      )
      .run(
        pid, expenseVoucher, category.id, totalReceived, base, container.id,
        supplier.name, formatDateISO(),
        `سداد مورد عن استلام طلب شراء ${po.po_number} — فاتورة ${invNum}`,
        receiptPath, noReceiptReason, user.id, po.id, invoiceId
      );
    expenseId = Number(expIns.lastInsertRowid);
    const boxId = await resolveExpenseBoxId(db, pid, container, 'OPERATIONS');
    const approval = await createApprovalRequest(db, {
      propertyId: pid,
      operationType: 'EXPENSE_PAYMENT',
      entityType: 'EXPENSE',
      entityId: expenseId,
      cashBoxId: boxId,
      amount: totalReceived,
      currency: base,
      reason: `سند صرف ${expenseVoucher} — سداد مورد ${supplier.name} عن طلب شراء ${po.po_number}`,
      payload: {
        expenseId, voucherNumber: expenseVoucher, categoryId: category.id,
        containerId: container.id, expenseAccountId: category.gl_account_id,
        purchaseOrderId: po.id, purchaseInvoiceId: invoiceId
      },
      requestedBy: user.id
    });
    await db.prepare('UPDATE expenses SET approval_request_id = ? WHERE id = ?').run(approval.id, expenseId);
    await db.prepare('UPDATE purchase_invoices SET expense_id = ? WHERE id = ?').run(expenseId, invoiceId);
  }

  for (const p of plan) await evaluateLowStock(db, pid, p.line.item_id);
  await writeArabicAuditLog(db, {
    propertyId: pid, userId: user.id, username: user.username,
    action: 'PURCHASE_ORDER_RECEIVED', entityType: 'PURCHASE_ORDER', entityId: po.id,
    entityLabel: po.po_number,
    messageAr: `استلم ${fullyReceived ? 'كامل' : 'جزءًا من'} طلب الشراء ${po.po_number} بقيمة ${totalReceived} — فاتورة ${invNum}${expenseVoucher ? ` — سند صرف مرتبط ${expenseVoucher} بانتظار الاعتماد` : ''}`,
    after: { status, totalReceived, invoiceNumber: invNum, expenseId, expenseVoucher }
  });
  broadcastEvent(pid, 'INVENTORY_CHANGED', { purchaseOrderId: po.id, status });
  return {
    ok: true, poId: po.id, poNumber: po.po_number, status,
    invoiceId, invoiceNumber: invNum, totalReceived, journalEntryId: je.id,
    expenseId, expenseVoucher
  };
}
