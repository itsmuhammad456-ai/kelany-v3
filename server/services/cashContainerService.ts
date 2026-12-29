import { currencyDecimals, roundMoneyDecimals } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { AccountingError, getAccountIdByRole } from './accountingService.ts';
import { getBaseCurrency } from './fxService.ts';

/**
 * Shared container helpers (migration 015 model) — used by the payment
 * flows (financeRoutes, approvalService, operationsRoutes) so that a
 * payment picks a CONTAINER, never a cash box directly:
 *
 * - The user chooses a container (cash, InstaPay, wallet, Fawry, bank…).
 * - The cash box is derived from the container (primary_box_id) and is
 *   never chosen by the user, unless a caller passes an explicit
 *   cashBoxId: then the money lands in THAT box's portion of the
 *   container (the link is auto-created with portion 0 when the
 *   container was not linked there yet).
 * - A shared container (one cash pot for the hotel + laundry +
 *   buffet + tours boxes) is ONE row whose TOTAL is the sum of its
 *   per-box portions (cash_box_containers.balance). Totals count it
 *   exactly once, however many boxes link to it.
 * - A box's own total is the sum of the portions of the containers
 *   linked to it (same currency). cash_boxes.current_balance is
 *   maintained as that box total by applyContainerDelta, so the
 *   legacy box views (reconciliation, box list, box transfers) stay
 *   consistent with the portion model.
 * - Old callers that still send cashBoxId keep working: the box's
 *   default (mirror) container is resolved for them.
 */

export type ContainerPortion = {
  box_id: number;
  box_code: string;
  box_name_ar: string;
  balance: number;
};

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

export async function getContainerOrThrow(db: Db, propertyId: number, containerId: number): Promise<ContainerRow> {
  const c = await db.prepare('SELECT * FROM cash_containers WHERE id = ? AND property_id = ?').get(containerId, propertyId) as ContainerRow | undefined;
  if (!c) throw new AccountingError('NOT_FOUND', 'الحاوية غير موجودة', 404);
  return c;
}

async function loadBoxOrThrow(db: Db, propertyId: number, boxId: number): Promise<CashBoxLite> {
  const box = await db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(boxId, propertyId) as CashBoxLite | undefined;
  if (!box) throw new AccountingError('CASH_BOX_NOT_FOUND', 'الخزينة غير موجودة — حدّث الصفحة وحاول تاني', 404);
  return box;
}

/** The box's own (mirror) container — one per box from migration 015. */
export async function getDefaultContainerForBox(db: Db, propertyId: number, boxId: number): Promise<ContainerRow | null> {
  // Currency-first ordering (migration 024 fix): under the 4-box model
  // CB-MAIN owns 8 containers whose primary_box_id is CB-MAIN, and the
  // CASH-kind ones are CNT-USD-CASH (USD) and CNT-EUR-CASH (EUR).
  // Ordering CASH first used to pick USD cash as CB-MAIN's default, so
  // legacy box-based callers with an EGP payment/transfer landed in a
  // USD container. A container must never be the default when its
  // currency differs from the box currency while a same-currency
  // container exists for that box.
  const box = await db.prepare('SELECT currency FROM cash_boxes WHERE id = ? AND property_id = ?').get(boxId, propertyId) as
    | { currency: string }
    | undefined;
  const boxCurrency = String(box?.currency || '').toUpperCase();
  const primary = (await db
    .prepare(
      `SELECT * FROM cash_containers
       WHERE property_id = ? AND primary_box_id = ? AND is_active = true
       ORDER BY CASE WHEN UPPER(currency) = ? THEN 0 ELSE 1 END,
                CASE WHEN kind = 'CASH' THEN 0 ELSE 1 END, id ASC LIMIT 1`
    )
    .get(propertyId, boxId, boxCurrency) as ContainerRow | undefined) ?? null;
  if (primary) return primary;
  // Fallback (migration 021): a box with no own container may still be
  // served by a SHARED container linked to it — e.g. CB-FD / CB-TOURS
  // all use the one shared cash container. Legacy
  // box-based callers must land in the shared pot, not move the box
  // balance alone (that would drift away from the container totals).
  // Portion-first ordering (migration 023 fix): after share-all, EVERY
  // container is linked to every box — including other boxes' mirrors
  // with portion 0 here (e.g. CB-MAIN's mirror, id 1). Picking by
  // lowest id would land the box's money in an empty foreign mirror
  // and refuse every transfer. The box's default is the linked
  // container that actually holds the most of this box's money.
  return (await db
    .prepare(
      `SELECT cc.*, COALESCE(cbc.balance, 0) AS portion_balance FROM cash_containers cc
       JOIN cash_box_containers cbc ON cbc.container_id = cc.id
       WHERE cbc.property_id = ? AND cbc.cash_box_id = ? AND cc.is_active = true
       ORDER BY portion_balance DESC, CASE WHEN cc.kind = 'CASH' THEN 0 ELSE 1 END, cc.id ASC LIMIT 1`
    )
    .get(propertyId, boxId) as ContainerRow | undefined) ?? null;
}

/**
 * Per-box portions of a container (migration 023): the money of this
 * container that physically sits in each linked box. Only linked
 * boxes appear; a box with no link has no portion (0 by definition).
 */
export async function getContainerPortions(db: Db, propertyId: number, containerId: number): Promise<ContainerPortion[]> {
  const rows = await db
    .prepare(
      `SELECT cbc.cash_box_id AS box_id, cb.code AS box_code, cb.name_ar AS box_name_ar,
              COALESCE(cbc.balance, 0) AS balance
       FROM cash_box_containers cbc
       JOIN cash_boxes cb ON cb.id = cbc.cash_box_id
       WHERE cbc.property_id = ? AND cbc.container_id = ?
       ORDER BY cb.id ASC`
    )
    .all(propertyId, containerId) as Array<{ box_id: number; box_code: string; box_name_ar: string; balance: number }>;
  return rows.map((r) => ({ box_id: r.box_id, box_code: r.box_code, box_name_ar: r.box_name_ar, balance: roundMoneyDecimals(r.balance, 3) }));
}

/**
 * The cash box that owns a department's money (migration 023 portion
 * model): every money movement allocates to a specific (container,
 * box) portion, and the box is derived from the SOURCE of the money,
 * never picked by the user at payment time:
 *   FRONT_DESK (booking payments) -> CB-FD
 *   FB         (buffet / POS)     -> CB-FB
 *   LAUNDRY    (laundry)          -> CB-LAUNDRY (its own box, 098;
 *                                   CB-MAIN is only the aggregate)
 *   TOURS      (tours)            -> CB-TOURS
 *   ADMIN      (treasury/payroll) -> CB-MAIN
 * Lookup is by the box's department column first, with the canonical
 * box code as fallback (a hotel that renamed a box keeps working).
 * Returns null when no box serves the department.
 */
export async function getBoxIdByDepartment(db: Db, propertyId: number, department: string): Promise<number | null> {
  const dept = String(department || '').toUpperCase();
  const byDept = await db
    .prepare('SELECT id FROM cash_boxes WHERE property_id = ? AND UPPER(department) = ? ORDER BY id ASC LIMIT 1')
    .get(propertyId, dept) as { id: number } | undefined;
  if (byDept) return Number(byDept.id);
  const codeByDept: Record<string, string> = {
    FRONT_DESK: 'CB-FD',
    FB: 'CB-FB',
    LAUNDRY: 'CB-LAUNDRY',
    TOURS: 'CB-TOURS',
    ADMIN: 'CB-MAIN'
  };
  const code = codeByDept[dept];
  if (!code) return null;
  const byCode = await db.prepare('SELECT id FROM cash_boxes WHERE property_id = ? AND code = ?').get(propertyId, code) as
    | { id: number }
    | undefined;
  return byCode ? Number(byCode.id) : null;
}

/** Box id by code (CB-MAIN, CB-FD, …), null when unknown. */
export async function getBoxIdByCode(db: Db, propertyId: number, code: string): Promise<number | null> {
  const row = await db.prepare('SELECT id FROM cash_boxes WHERE property_id = ? AND code = ?').get(propertyId, code) as
    | { id: number }
    | undefined;
  return row ? Number(row.id) : null;
}

/** The portion of a container's money sitting in one box (0 when unlinked). */
export async function getPortionBalance(db: Db, propertyId: number, containerId: number, boxId: number): Promise<number> {
  const row = await db
    .prepare('SELECT COALESCE(balance, 0) AS balance FROM cash_box_containers WHERE property_id = ? AND container_id = ? AND cash_box_id = ?')
    .get(propertyId, containerId, boxId) as { balance: number } | undefined;
  return roundMoneyDecimals(row?.balance ?? 0, 3);
}

/**
 * A container's TOTAL = the sum of its portions. A container with no
 * links (created before migration 023 ran, or unlinked everywhere)
 * falls back to its stored current_balance.
 */
export async function getContainerTotal(db: Db, propertyId: number, containerId: number): Promise<number> {
  const row = await db
    .prepare('SELECT COALESCE(SUM(balance), 0) AS total, COUNT(*) AS cnt FROM cash_box_containers WHERE property_id = ? AND container_id = ?')
    .get(propertyId, containerId) as { total: number; cnt: number };
  if (row.cnt > 0) return roundMoneyDecimals(row.total, 3);
  const c = await db.prepare('SELECT current_balance FROM cash_containers WHERE id = ? AND property_id = ?').get(containerId, propertyId) as
    | { current_balance: number }
    | undefined;
  return roundMoneyDecimals(c?.current_balance ?? 0, 3);
}

/**
 * A container's live total. Migration 023 retired the old mirror
 * rule (a mirror container reading its primary box's balance): the
 * box balance is now the box's OWN total (sum of its containers'
 * portions), which for a shared container is NOT the container
 * total, so reading the box would understate the container. The
 * portions are the single source of truth; the stored
 * current_balance is a cache of their sum, kept by
 * applyContainerDelta.
 */
export async function containerLiveBalance(db: Db, propertyId: number, c: ContainerRow): Promise<number> {
  return await getContainerTotal(db, propertyId, c.id);
}

/**
 * Resolve the cash target for a payment from a container id (preferred)
 * or a legacy cash-box id. When BOTH are given, the explicit box wins:
 * the returned box is the portion box the money lands in. Returns null
 * when neither was given — the caller decides the error (some flows
 * have a default box).
 */
export async function resolveCashTarget(
  db: Db,
  propertyId: number,
  opts: { containerId?: unknown; cashBoxId?: unknown; defaultRole?: string }
): Promise<ResolvedCashTarget | null> {
  const pid = propertyId;
  if (opts.containerId !== undefined && opts.containerId !== null && opts.containerId !== '') {
    const container = await getContainerOrThrow(db, pid, Number(opts.containerId));
    // An explicit box wins over the primary box: the money lands in
    // THAT box's portion of the container (migration 023). The link
    // itself is auto-created by applyContainerDelta when missing, so
    // no linkage check is needed here — only that the box exists.
    let boxId: number | null = null;
    if (opts.cashBoxId !== undefined && opts.cashBoxId !== null && opts.cashBoxId !== '') {
      boxId = Number(opts.cashBoxId);
      await loadBoxOrThrow(db, pid, boxId);
    } else {
      boxId = container.primary_box_id;
    }
    if (!boxId) {
      const link = await db.prepare(
        'SELECT cash_box_id FROM cash_box_containers WHERE property_id = ? AND container_id = ? ORDER BY cash_box_id ASC LIMIT 1'
      ).get(pid, container.id) as { cash_box_id: number } | undefined;
      boxId = link?.cash_box_id ?? null;
    }
    if (!boxId) {
      throw new AccountingError('CASH_BOX_NOT_FOUND', `الحاوية ${container.name_ar} غير مرتبطة بأي خزنة`, 404);
    }
    const box = await loadBoxOrThrow(db, pid, boxId);
    return { container, box, cashAccountId: container.account_id };
  }
  let box: CashBoxLite | undefined;
  if (opts.cashBoxId !== undefined && opts.cashBoxId !== null && opts.cashBoxId !== '') {
    box = await loadBoxOrThrow(db, pid, Number(opts.cashBoxId));
  } else if (opts.defaultRole) {
    const roleAcc = await getAccountIdByRole(db, pid, opts.defaultRole);
    box = await db.prepare('SELECT * FROM cash_boxes WHERE property_id = ? AND account_id = ?').get(pid, roleAcc) as CashBoxLite | undefined;
  }
  if (!box) return null;
  const container = await getDefaultContainerForBox(db, pid, box.id);
  return { container, box, cashAccountId: container ? container.account_id : box.account_id };
}

/**
 * A container may only receive/pay money in the hotel base currency or
 * in its own currency — the same rule as cash boxes, never 1:1 across
 * currencies.
 */
export async function assertContainerCurrency(db: Db, propertyId: number, container: ContainerRow, payCurrency: string): Promise<void> {
  const base = await getBaseCurrency(db, propertyId);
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
export async function containerAmountForPayment(
  db: Db,
  propertyId: number,
  container: ContainerRow,
  payment: { amount: number; currency?: string | null; original_amount?: number | null }
): Promise<number> {
  const base = await getBaseCurrency(db, propertyId);
  const cur = String(container.currency || base).toUpperCase();
  if (cur === base.toUpperCase()) return roundMoneyDecimals(payment.amount, currencyDecimals(cur));
  if (payment.currency && cur === String(payment.currency).toUpperCase()) {
    return roundMoneyDecimals(Number(payment.original_amount ?? payment.amount), currencyDecimals(cur));
  }
  throw new AccountingError(
    'CURRENCY_MISMATCH',
    `لا يمكن تحصيل دفعة بعملة ${payment.currency || base} على حاوية ${container.name_ar} (${container.currency}) — اختر حاوية بنفس عملة الدفعة أو بالعملة الأساسية (${base})`,
    409
  );
}

/**
 * Resolve the portion box id for a container movement: an explicit
 * box wins, else the container's primary box, else its first linked
 * box. Returns null when the container has no box at all.
 */
export async function resolvePortionBoxId(
  db: Db,
  propertyId: number,
  c: ContainerRow,
  explicitBoxId?: number | null
): Promise<number | null> {
  if (explicitBoxId !== undefined && explicitBoxId !== null) return Number(explicitBoxId);
  if (c.primary_box_id) return c.primary_box_id;
  const link = await db.prepare(
    'SELECT cash_box_id FROM cash_box_containers WHERE property_id = ? AND container_id = ? ORDER BY cash_box_id ASC LIMIT 1'
  ).get(propertyId, c.id) as { cash_box_id: number } | undefined;
  return link?.cash_box_id ?? null;
}

/**
 * Move a container balance by `delta` (signed) and log everything —
 * per-box portions (migration 023):
 * - The portion box is opts.boxId when given, else the container's
 *   primary box, else its first linked box. The cash_box_containers
 *   link is auto-created with balance 0 when the container was not
 *   linked to that box yet.
 * - The PORTION moves: the sufficiency check is against the portion
 *   balance (money in another box's portion is not in this drawer),
 *   and only that portion changes — other boxes' portions are
 *   untouched. The container total is recomputed as the sum of its
 *   portions, so it cannot drift from them; cash_containers.
 *   current_balance is a cache of that sum.
 * - The portion box's own balance (cash_boxes.current_balance) moves
 *   by the same delta when the box and the container share a
 *   currency, so the box total stays the sum of its containers'
 *   portions. A foreign-currency portion never moves a
 *   base-currency box balance 1:1 — that box update is skipped.
 * - A cash_container_transactions row records the portion box and
 *   the container running total (balance_after); a
 *   cash_box_transactions row records the box's own new balance
 *   when opts.boxTxType is set (previously this only happened for
 *   mirror containers and used the container total as the box
 *   balance — both are fixed here).
 * Throws INSUFFICIENT_CASH when the move would take the portion
 * below 0. The returned value is the container TOTAL after the
 * move (unchanged return semantics).
 */
export async function applyContainerDelta(
  db: Db,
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
): Promise<number> {
  // (a) Resolve the portion box: explicit box wins, else the
  // container's primary box, else its first linked box.
  const portionBoxId = await resolvePortionBoxId(db, propertyId, c, opts.boxId ?? null);
  if (!portionBoxId) {
    throw new AccountingError('CASH_BOX_NOT_FOUND', `الحاوية ${c.name_ar} غير مرتبطة بأي خزنة`, 404);
  }
  const portionBox = await db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(portionBoxId, propertyId) as
    | { id: number; name_ar: string; currency: string; current_balance: number }
    | undefined;
  if (!portionBox) {
    throw new AccountingError('CASH_BOX_NOT_FOUND', 'الخزينة غير موجودة — حدّث الصفحة وحاول تاني', 404);
  }

  // (b) Auto-create the link with portion 0 when the container was
  // not linked to this box yet.
  await db.prepare(
    'INSERT INTO cash_box_containers (property_id, cash_box_id, container_id, balance) VALUES (?, ?, ?, 0) ON CONFLICT DO NOTHING'
  ).run(propertyId, portionBoxId, c.id);

  // (c) Move the portion — the sufficiency check is against the
  // portion, not the container total.
  const portionBefore = await getPortionBalance(db, propertyId, c.id, portionBoxId);
  // Atomic conditional move (QA 2026-12-25): read-modify-write let
  // two concurrent Postgres transfers both pass the sufficiency
  // check from the same snapshot and overwrite each other (lost
  // update / negative portion). The UPDATE itself now carries the
  // floor: it only lands while the portion still covers the delta,
  // and the row lock serializes contenders on the same portion.
  const dec = currencyDecimals(c.currency);
  const moved = await db.prepare(
    `UPDATE cash_box_containers
     SET balance = ROUND(balance + ?, ${dec})
     WHERE property_id = ? AND container_id = ? AND cash_box_id = ?
       AND ROUND(balance + ?, ${dec}) >= 0`
  ).run(delta, propertyId, c.id, portionBoxId, delta);
  if (moved.changes !== 1) {
    const now = await getPortionBalance(db, propertyId, c.id, portionBoxId);
    throw new AccountingError(
      'INSUFFICIENT_CASH',
      `رصيد ${c.name_ar} في خزنة ${portionBox.name_ar} غير كافٍ (${now} ${c.currency})`,
      409
    );
  }
  void portionBefore;

  // (d) The container total is the sum of its portions — recomputed,
  // never incremented, so it cannot drift from them.
  const after = await getContainerTotal(db, propertyId, c.id);
  await db.prepare('UPDATE cash_containers SET current_balance = ? WHERE id = ?').run(after, c.id);

  // (e) The portion box's own balance moves by the same delta when
  // it shares the container's currency (a foreign-currency portion
  // never moves a base-currency box balance 1:1).
  let boxBalanceAfter: number | null = null;
  if (String(portionBox.currency || '').toUpperCase() === String(c.currency || '').toUpperCase()) {
    // Atomic increment (same race as the portion above): never
    // read-modify-write a box balance under concurrency.
    await db.prepare(`UPDATE cash_boxes SET current_balance = ROUND(current_balance + ?, ${dec}) WHERE id = ?`).run(delta, portionBoxId);
    boxBalanceAfter = roundMoneyDecimals(Number(
      (await db.prepare('SELECT current_balance FROM cash_boxes WHERE id = ?').get(portionBoxId) as { current_balance: number }).current_balance
    ), dec);
    if (opts.boxTxType) {
      await db.prepare(
        `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, reference_type, reference_id, description, journal_entry_id, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        propertyId, portionBoxId, opts.boxTxType, Math.abs(delta), delta, boxBalanceAfter,
        opts.referenceType ?? null, opts.referenceId ?? null, opts.description, opts.journalEntryId ?? null, opts.userId
      );
    }
  }

  await db.prepare(
    `INSERT INTO cash_container_transactions (property_id, container_id, cash_box_id, counter_container_id, tx_type, amount, signed_amount, balance_after, currency, fx_rate, fx_source, amount_converted, description, journal_entry_id, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    propertyId, c.id, portionBoxId, opts.counterContainerId ?? null, opts.txType,
    Math.abs(delta), delta, after, c.currency, opts.fxRate ?? null, opts.fxSource || '', opts.amountConverted ?? null,
    opts.description, opts.journalEntryId ?? null, opts.userId
  );
  return after;
}
