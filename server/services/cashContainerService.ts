import type { DatabaseSync } from 'node:sqlite';
import { roundMoney } from '../utils/crypto.ts';
import { AccountingError, getAccountIdByRole } from './accountingService.ts';
import { getBaseCurrency } from './fxService.ts';

/**
 * Shared container helpers (migration 015 model) — used by the payment
 * flows (financeRoutes, approvalService, operationsRoutes) so that a
 * payment picks a CONTAINER, never a cash box directly:
 *
 * - The user chooses a container (cash, InstaPay, wallet, Fawry, bank…).
 * - The cash box is derived from the container (primary_box_id) and is
 *   never chosen by the user. A shared container (one InstaPay for the
 *   hotel + laundry + buffet boxes) is ONE row with ONE balance, so
 *   there is no ambiguity about which box the money lands in.
 * - Old callers that still send cashBoxId keep working: the box's
 *   default (mirror) container is resolved for them.
 */

export type ContainerRow = {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  kind: string;
  currency: string;
  account_id: number;
  account_code?: string;
  account_name_ar?: string;
  opening_balance: number;
  current_balance: number;
  primary_box_id: number | null;
  provider: string;
  account_ref: string;
  is_shared: number;
  is_mirror: number;
  is_active: number;
};

export type CashBoxLite = {
  id: number;
  account_id: number;
  current_balance: number;
  currency: string;
  name_ar: string;
  name_en?: string;
  code?: string;
};

export type ResolvedCashTarget = {
  /** The chosen container, or the box's default (mirror) container for legacy cashBoxId callers. */
  container: ContainerRow | null;
  /** The cash box derived from the container (primary_box_id) or the caller-picked box. */
  box: CashBoxLite;
  /** GL account that receives/pays the cash: the container's own account, else the box account. */
  cashAccountId: number;
};

export function getContainerOrThrow(db: DatabaseSync, propertyId: number, containerId: number): ContainerRow {
  const c = db.prepare('SELECT * FROM cash_containers WHERE id = ? AND property_id = ?').get(containerId, propertyId) as ContainerRow | undefined;
  if (!c) throw new AccountingError('NOT_FOUND', 'الحاوية غير موجودة', 404);
  return c;
}

function loadBoxOrThrow(db: DatabaseSync, propertyId: number, boxId: number): CashBoxLite {
  const box = db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(boxId, propertyId) as CashBoxLite | undefined;
  if (!box) throw new AccountingError('CASH_BOX_NOT_FOUND', 'Cash box not found', 404);
  return box;
}

/** The box's own (mirror) container — one per box from migration 015. */
export function getDefaultContainerForBox(db: DatabaseSync, propertyId: number, boxId: number): ContainerRow | null {
  const primary = (db
    .prepare(
      `SELECT * FROM cash_containers
       WHERE property_id = ? AND primary_box_id = ? AND is_active = 1
       ORDER BY CASE WHEN kind = 'CASH' THEN 0 ELSE 1 END, id ASC LIMIT 1`
    )
    .get(propertyId, boxId) as ContainerRow | undefined) ?? null;
  if (primary) return primary;
  // Fallback (migration 021): a box with no own container may still be
  // served by a SHARED container linked to it — e.g. CB-FD / CB-LAUNDRY
  // / CB-TOURS all use the one shared cash container. Legacy
  // box-based callers must land in the shared pot, not move the box
  // balance alone (that would drift away from the container totals).
  return (db
    .prepare(
      `SELECT cc.* FROM cash_containers cc
       JOIN cash_box_containers cbc ON cbc.container_id = cc.id
       WHERE cbc.property_id = ? AND cbc.cash_box_id = ? AND cc.is_active = 1
       ORDER BY CASE WHEN cc.kind = 'CASH' THEN 0 ELSE 1 END, cc.id ASC LIMIT 1`
    )
    .get(propertyId, boxId) as ContainerRow | undefined) ?? null;
}

export function containerLiveBalance(db: DatabaseSync, propertyId: number, c: ContainerRow): number {
  if (c.is_mirror && c.primary_box_id) {
    const box = db.prepare('SELECT current_balance FROM cash_boxes WHERE id = ? AND property_id = ?').get(c.primary_box_id, propertyId) as
      | { current_balance: number }
      | undefined;
    if (box) return roundMoney(box.current_balance);
  }
  return roundMoney(c.current_balance);
}

/**
 * Resolve the cash target for a payment from a container id (preferred)
 * or a legacy cash-box id. Returns null when neither was given — the
 * caller decides the error (some flows have a default box).
 */
export function resolveCashTarget(
  db: DatabaseSync,
  propertyId: number,
  opts: { containerId?: unknown; cashBoxId?: unknown; defaultRole?: string }
): ResolvedCashTarget | null {
  const pid = propertyId;
  if (opts.containerId !== undefined && opts.containerId !== null && opts.containerId !== '') {
    const container = getContainerOrThrow(db, pid, Number(opts.containerId));
    let boxId = container.primary_box_id;
    if (!boxId) {
      const link = db.prepare(
        'SELECT cash_box_id FROM cash_box_containers WHERE property_id = ? AND container_id = ? ORDER BY cash_box_id ASC LIMIT 1'
      ).get(pid, container.id) as { cash_box_id: number } | undefined;
      boxId = link?.cash_box_id ?? null;
    }
    if (!boxId) {
      throw new AccountingError('CASH_BOX_NOT_FOUND', `الحاوية ${container.name_ar} غير مرتبطة بأي خزنة`, 404);
    }
    const box = loadBoxOrThrow(db, pid, boxId);
    return { container, box, cashAccountId: container.account_id };
  }
  let box: CashBoxLite | undefined;
  if (opts.cashBoxId !== undefined && opts.cashBoxId !== null && opts.cashBoxId !== '') {
    box = loadBoxOrThrow(db, pid, Number(opts.cashBoxId));
  } else if (opts.defaultRole) {
    const roleAcc = getAccountIdByRole(db, pid, opts.defaultRole);
    box = db.prepare('SELECT * FROM cash_boxes WHERE property_id = ? AND account_id = ?').get(pid, roleAcc) as CashBoxLite | undefined;
  }
  if (!box) return null;
  const container = getDefaultContainerForBox(db, pid, box.id);
  return { container, box, cashAccountId: container ? container.account_id : box.account_id };
}

/**
 * A container may only receive/pay money in the hotel base currency or
 * in its own currency — the same rule as cash boxes, never 1:1 across
 * currencies.
 */
export function assertContainerCurrency(db: DatabaseSync, propertyId: number, container: ContainerRow, payCurrency: string): void {
  const base = getBaseCurrency(db, propertyId);
  const cur = String(container.currency || base).toUpperCase();
  const pay = String(payCurrency || base).toUpperCase();
  if (cur !== base.toUpperCase() && cur !== pay) {
    throw new AccountingError(
      'CURRENCY_MISMATCH',
      `لا يمكن تسجيل دفعة بعملة ${pay} على حاوية ${container.name_ar} (${container.currency}) — اختر حاوية بنفس عملة الدفعة أو بالعملة الأساسية (${base})`,
      409
    );
  }
}

/** Amount of a payment expressed in the container's own currency. */
export function containerAmountForPayment(
  db: DatabaseSync,
  propertyId: number,
  container: ContainerRow,
  payment: { amount: number; currency?: string | null; original_amount?: number | null }
): number {
  const base = getBaseCurrency(db, propertyId);
  const cur = String(container.currency || base).toUpperCase();
  if (cur === base.toUpperCase()) return roundMoney(payment.amount);
  if (payment.currency && cur === String(payment.currency).toUpperCase()) {
    return roundMoney(Number(payment.original_amount ?? payment.amount));
  }
  throw new AccountingError(
    'CURRENCY_MISMATCH',
    `لا يمكن تحصيل دفعة بعملة ${payment.currency || base} على حاوية ${container.name_ar} (${container.currency}) — اختر حاوية بنفس عملة الدفعة أو بالعملة الأساسية (${base})`,
    409
  );
}

/**
 * Move a container balance by `delta` (signed) and log everything:
 * - the container's stored balance (cache — mirrors read live),
 * - the primary box balance for mirror containers (plus a
 *   cash_box_transactions row, so legacy box totals stay in sync),
 * - a cash_container_transactions row (from where / to where).
 * Throws INSUFFICIENT_CASH when the move would take the balance below 0.
 */
export function applyContainerDelta(
  db: DatabaseSync,
  propertyId: number,
  c: ContainerRow,
  delta: number,
  opts: {
    txType: string;
    boxTxType?: string;
    description: string;
    journalEntryId?: number | null;
    counterContainerId?: number | null;
    boxId?: number | null;
    fxRate?: number | null;
    fxSource?: string;
    amountConverted?: number | null;
    referenceType?: string | null;
    referenceId?: string | null;
    userId: number;
  }
): number {
  const before = containerLiveBalance(db, propertyId, c);
  const after = roundMoney(before + delta);
  if (after < 0) {
    throw new AccountingError('INSUFFICIENT_CASH', `رصيد ${c.name_ar} غير كافٍ (${before} ${c.currency})`, 409);
  }
  db.prepare('UPDATE cash_containers SET current_balance = ? WHERE id = ?').run(after, c.id);
  if (c.is_mirror && c.primary_box_id) {
    db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(after, c.primary_box_id);
    if (opts.boxTxType) {
      db.prepare(
        `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, reference_type, reference_id, description, journal_entry_id, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        propertyId, c.primary_box_id, opts.boxTxType, Math.abs(delta), delta, after,
        opts.referenceType ?? null, opts.referenceId ?? null, opts.description, opts.journalEntryId ?? null, opts.userId
      );
    }
  }
  db.prepare(
    `INSERT INTO cash_container_transactions (property_id, container_id, cash_box_id, counter_container_id, tx_type, amount, signed_amount, balance_after, currency, fx_rate, fx_source, amount_converted, description, journal_entry_id, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    propertyId, c.id, opts.boxId ?? c.primary_box_id ?? null, opts.counterContainerId ?? null, opts.txType,
    Math.abs(delta), delta, after, c.currency, opts.fxRate ?? null, opts.fxSource || '', opts.amountConverted ?? null,
    opts.description, opts.journalEntryId ?? null, opts.userId
  );
  return after;
}
