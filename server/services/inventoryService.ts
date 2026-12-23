import type { Db } from '../db/database.ts';
import { formatDateISO, roundMoney } from '../utils/crypto.ts';
import { type AuthUser, writeAuditLog } from '../middleware/auth.ts';
import { emitNotification } from './notificationService.ts';
import { getAccountIdByRole, getCostCenterIdByCode, nextSequenceNumber, postJournalEntry } from './accountingService.ts';
import { broadcastEvent } from '../ws.ts';


export class InventoryError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export async function recordStockMovement(
  db: Db,
  params: {
    propertyId: number;
    warehouseId: number;
    targetWarehouseId?: number | null;
    itemId: number;
    movementType: 'RECEIPT' | 'ISSUE' | 'TRANSFER_OUT' | 'TRANSFER_IN' | 'ADJUSTMENT' | 'WASTE' | 'POS_DEDUCTION' | 'RETURN_SUPPLIER';
    quantity: number;
    unitCost?: number;
    batchNumber?: string;
    expiryDate?: string;
    sourceModule?: string;
    sourceId?: string;
    notes?: string;
    supplierId?: number | null;
    user: AuthUser;
    postAccounting?: boolean;
  }
) {
  const qty = roundMoney(params.quantity);
  if (qty === 0) throw new InventoryError('INVALID_QTY', 'كمية الحركة لا يمكن أن تكون صفرًا');

  const item = (await db
    .prepare('SELECT * FROM inventory_items WHERE id = ? AND property_id = ?')
    .get(params.itemId, params.propertyId)) as
    | { id: number; sku: string; name_ar: string; avg_cost: number; reorder_level: number }
    | undefined;
  if (!item) throw new InventoryError('ITEM_NOT_FOUND', 'الصنف غير موجود في المخزون', 404);

  const prop = (await db
    .prepare('SELECT allow_negative_stock FROM properties WHERE id = ?')
    .get(params.propertyId)) as { allow_negative_stock: boolean };

  const bal = (await db
    .prepare('SELECT id, quantity, avg_cost FROM stock_balances WHERE warehouse_id = ? AND item_id = ?')
    .get(params.warehouseId, params.itemId)) as { id: number; quantity: number; avg_cost: number } | undefined;

  const currentQty = bal ? bal.quantity : 0;
  const currentAvgCost = bal && bal.avg_cost > 0 ? bal.avg_cost : item.avg_cost;

  const isInbound = params.movementType === 'RECEIPT' || params.movementType === 'TRANSFER_IN' || (params.movementType === 'ADJUSTMENT' && qty > 0);
  const absQty = Math.abs(qty);
  const delta = isInbound ? absQty : -absQty;
  const newQty = roundMoney(currentQty + delta);

  const canNegative = prop.allow_negative_stock && params.user.permissions.includes('inventory.negative_override');
  if (newQty < 0 && !canNegative) {
    throw new InventoryError(
      'NEGATIVE_STOCK_BLOCKED',
      `الرصيد لا يكفي لصرف «${item.name_ar}» — المتاح ${currentQty} والمطلوب ${absQty}، والمخزون لا ينزل تحت الصفر`,
      409
    );
  }

  const effectiveUnitCost = params.unitCost !== undefined && params.unitCost > 0 ? roundMoney(params.unitCost) : roundMoney(currentAvgCost);
  const totalCost = roundMoney(absQty * effectiveUnitCost);

  let newAvgCost = currentAvgCost;
  if (isInbound && newQty > 0) {
    const prevValue = Math.max(0, currentQty) * currentAvgCost;
    newAvgCost = roundMoney((prevValue + totalCost) / newQty);
    await db.prepare('UPDATE inventory_items SET avg_cost = ? WHERE id = ?').run(newAvgCost, item.id);
  }

  if (bal) {
    const now = new Date().toISOString();
    await db.prepare("UPDATE stock_balances SET quantity = ?, avg_cost = ?, updated_at = ? WHERE id = ?").run(
      newQty,
      newAvgCost,
      now,
      bal.id
    );
  } else {
    await db.prepare(
      'INSERT INTO stock_balances (property_id, warehouse_id, item_id, quantity, avg_cost) VALUES (?, ?, ?, ?, ?)'
    ).run(params.propertyId, params.warehouseId, params.itemId, newQty, newAvgCost);
  }

  if (isInbound && params.batchNumber) {
    await db.prepare(
      'INSERT INTO stock_batches (property_id, warehouse_id, item_id, batch_number, expiry_date, quantity, unit_cost) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(params.propertyId, params.warehouseId, params.itemId, params.batchNumber, params.expiryDate || null, absQty, effectiveUnitCost);
  }

  let journalEntryId: number | null = null;
  if (params.postAccounting && totalCost > 0) {
    const invAcc = await getAccountIdByRole(db, params.propertyId, 'INVENTORY');
    if (params.movementType === 'WASTE' || (params.movementType === 'ADJUSTMENT' && delta < 0)) {
      const wasteAcc = await getAccountIdByRole(db, params.propertyId, 'EXP_WASTE');
      const je = await postJournalEntry(db, {
        propertyId: params.propertyId,
        entryDate: formatDateISO(),
        sourceModule: 'INVENTORY',
        sourceId: item.id,
        description: `${params.movementType}: ${item.name_ar} (${absQty})`,
        createdBy: params.user.id,
        lines: [
          { accountId: wasteAcc, debit: totalCost, credit: 0, costCenterId: await getCostCenterIdByCode(db, params.propertyId, 'CC-FB') },
          { accountId: invAcc, debit: 0, credit: totalCost }
        ]
      });
      journalEntryId = je.id;
    } else if (params.movementType === 'ADJUSTMENT' && delta > 0) {
      // Stock count found MORE than the system: physical stock rises,
      // so GL inventory must rise too — the mirror of the shortage
      // entry (Dr INVENTORY / Cr EXP_WASTE). Without this, GL
      // inventory understated the real stock after every surplus count.
      const wasteAcc = await getAccountIdByRole(db, params.propertyId, 'EXP_WASTE');
      const je = await postJournalEntry(db, {
        propertyId: params.propertyId,
        entryDate: formatDateISO(),
        sourceModule: 'INVENTORY',
        sourceId: item.id,
        description: `ADJUSTMENT: ${item.name_ar} (${absQty})`,
        createdBy: params.user.id,
        lines: [
          { accountId: invAcc, debit: totalCost, credit: 0 },
          { accountId: wasteAcc, debit: 0, credit: totalCost, costCenterId: await getCostCenterIdByCode(db, params.propertyId, 'CC-FB') }
        ]
      });
      journalEntryId = je.id;
    } else if (params.movementType === 'ISSUE') {
      const cogsAcc = await getAccountIdByRole(db, params.propertyId, 'EXP_MAINTENANCE');
      const je = await postJournalEntry(db, {
        propertyId: params.propertyId,
        entryDate: formatDateISO(),
        sourceModule: 'INVENTORY',
        sourceId: item.id,
        description: `صرف مخزني: ${item.name_ar} (${absQty})`,
        createdBy: params.user.id,
        lines: [
          { accountId: cogsAcc, debit: totalCost, credit: 0, costCenterId: await getCostCenterIdByCode(db, params.propertyId, 'CC-ADMIN') },
          { accountId: invAcc, debit: 0, credit: totalCost }
        ]
      });
      journalEntryId = je.id;
    } else if (params.movementType === 'RECEIPT') {
      // A direct receipt IS a purchase: physical stock rises, so GL
      // inventory must rise too — the old code had no branch here, so
      // a receipt raised stock_balances with no journal entry at all
      // and GL inventory drifted below the real stock (the audit's
      // −720 gap). Mirror the PO-receive path: Dr INVENTORY /
      // Cr SUPPLIER_AP (unpaid purchase); the supplier balance moves
      // only when a supplier was picked.
      const apAcc = await getAccountIdByRole(db, params.propertyId, 'SUPPLIER_AP');
      const je = await postJournalEntry(db, {
        propertyId: params.propertyId,
        entryDate: formatDateISO(),
        sourceModule: 'INVENTORY',
        sourceId: item.id,
        description: `استلام مخزني: ${item.name_ar} (${absQty})`,
        createdBy: params.user.id,
        lines: [
          { accountId: invAcc, debit: totalCost, credit: 0 },
          { accountId: apAcc, debit: 0, credit: totalCost, partyType: params.supplierId ? 'SUPPLIER' : '', partyId: params.supplierId ?? null }
        ]
      });
      journalEntryId = je.id;
      if (params.supplierId) {
        await db.prepare('UPDATE suppliers SET balance = balance + ? WHERE id = ? AND property_id = ?').run(totalCost, params.supplierId, params.propertyId);
      }
    } else if (params.movementType === 'RETURN_SUPPLIER') {
      // Goods back to the supplier: stock and the payable both fall.
      const apAcc = await getAccountIdByRole(db, params.propertyId, 'SUPPLIER_AP');
      const je = await postJournalEntry(db, {
        propertyId: params.propertyId,
        entryDate: formatDateISO(),
        sourceModule: 'INVENTORY',
        sourceId: item.id,
        description: `مرتجع لمورد: ${item.name_ar} (${absQty})`,
        createdBy: params.user.id,
        lines: [
          { accountId: apAcc, debit: totalCost, credit: 0, partyType: params.supplierId ? 'SUPPLIER' : '', partyId: params.supplierId ?? null },
          { accountId: invAcc, debit: 0, credit: totalCost }
        ]
      });
      journalEntryId = je.id;
      if (params.supplierId) {
        await db.prepare('UPDATE suppliers SET balance = balance - ? WHERE id = ? AND property_id = ?').run(totalCost, params.supplierId, params.propertyId);
      }
    }
  }

  const movNum = await nextSequenceNumber(db, 'stock_movements', 'movement_number', 'MOV', params.propertyId);
  await db.prepare(
    `INSERT INTO stock_movements (
      property_id, movement_number, warehouse_id, target_warehouse_id, item_id, movement_type,
      quantity, unit_cost, total_cost, batch_number, source_module, source_id, notes, journal_entry_id, performed_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    params.propertyId,
    movNum,
    params.warehouseId,
    params.targetWarehouseId ?? null,
    params.itemId,
    params.movementType,
    delta,
    effectiveUnitCost,
    totalCost,
    params.batchNumber || '',
    params.sourceModule || 'INVENTORY',
    params.sourceId || '',
    params.notes || '',
    journalEntryId,
    params.user.id
  );

  // One alert per low-stock episode (migration 066): the flag is set
  // when the alert fires and cleared only when total stock rises
  // back above the reorder level — repeated issues below the level
  // never spam the bell/push again.
  await evaluateLowStock(db, params.propertyId, item.id);

  await writeAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: `STOCK_${params.movementType}`,
    entityType: 'INVENTORY_ITEM',
    entityId: item.id,
    after: { movementNumber: movNum, warehouseId: params.warehouseId, delta, newQty, totalCost }
  });

  broadcastEvent(params.propertyId, 'INVENTORY_CHANGED', { itemId: item.id, warehouseId: params.warehouseId, newQty });
  return { movementNumber: movNum, newQty, unitCost: effectiveUnitCost, totalCost, journalEntryId };
}

/**
 * Low-stock episode check for one item (total across warehouses).
 * Fires exactly once when the item enters low stock
 * (reorder_level > 0 and total <= level); re-arms after restock
 * above the level. Reorder level 0 disables the alert.
 */
export async function evaluateLowStock(
  db: Db,
  propertyId: number,
  itemId: number
): Promise<{ low: boolean; notified: boolean; totalQty: number; reorderLevel: number }> {
  const item = (await db
    .prepare('SELECT id, name_ar, reorder_level, low_stock_alert_active FROM inventory_items WHERE id = ? AND property_id = ?')
    .get(itemId, propertyId)) as
    | { id: number; name_ar: string; reorder_level: number; low_stock_alert_active: boolean | number }
    | undefined;
  if (!item) return { low: false, notified: false, totalQty: 0, reorderLevel: 0 };
  const row = (await db
    .prepare('SELECT COALESCE(SUM(quantity), 0) AS qty FROM stock_balances WHERE property_id = ? AND item_id = ?')
    .get(propertyId, itemId)) as { qty: number };
  const totalQty = roundMoney(Number(row.qty || 0));
  const reorderLevel = Number(item.reorder_level || 0);
  const low = reorderLevel > 0 && totalQty <= reorderLevel;
  const active = item.low_stock_alert_active === true || Number(item.low_stock_alert_active) === 1;
  if (!low) {
    if (active) {
      await db.prepare('UPDATE inventory_items SET low_stock_alert_active = ? WHERE id = ?').run(false, item.id);
    }
    return { low: false, notified: false, totalQty, reorderLevel };
  }
  if (active) return { low: true, notified: false, totalQty, reorderLevel };
  await db.prepare('UPDATE inventory_items SET low_stock_alert_active = ? WHERE id = ?').run(true, item.id);
  await emitNotification(db, {
    propertyId,
    type: 'LOW_STOCK',
    audience: { roleCodes: ['STOREKEEPER', 'RESTAURANT_MANAGER', 'HOTEL_MANAGER'] },
    titleAr: `تنبيه نقص مخزون: ${item.name_ar}`,
    titleEn: `Low Stock Alert: ${item.name_ar}`,
    bodyAr: `الرصيد الحالي ${totalQty} وصل لحد إعادة الطلب (${reorderLevel}) أو أقل — اعمل طلب شراء من صفحة المخزون`,
    bodyEn: `Current stock ${totalQty} is at or below reorder level (${reorderLevel})`,
    linkRoute: '/inventory',
    entityType: 'INVENTORY_ITEM',
    entityId: item.id,
    data: { itemId: item.id, quantity: totalQty, reorderLevel },
    dedupKey: `LOW_STOCK:${item.id}`
  });
  return { low: true, notified: true, totalQty, reorderLevel };
}
