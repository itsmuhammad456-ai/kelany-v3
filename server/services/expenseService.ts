import { formatDateISO, roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { type AuthUser, writeArabicAuditLog } from '../middleware/auth.ts';
import { AccountingError, getCostCenterIdByCode, postJournalEntry } from './accountingService.ts';
import {
  applyContainerDelta,
  getBoxIdByDepartment,
  getContainerOrThrow,
  getPortionBalance,
  resolvePortionBoxId,
  type ContainerRow
} from './cashContainerService.ts';
import { assertDayOpen } from './dayLockService.ts';
import { getBaseCurrency, getSetting } from './fxService.ts';
import { broadcastEvent } from '../ws.ts';

/**
 * Expenses service — the money half of the Expenses page.
 *
 * Recording an expense NEVER moves money: it only inserts a
 * PENDING_APPROVAL row (plus an approval_requests row so it appears
 * in the Approvals Center as سند صرف). Money moves exactly once, in
 * executeExpensePosting, called either:
 *  (a) directly at record time when the recorder is the manager/admin
 *      (HOTEL_MANAGER / SYSTEM_ADMIN — they ARE the approver), or
 *  (b) from the existing Approvals Center decide path
 *      (decideApprovalRequest → executeApprovedOperation), where
 *      separation of duties (recorder ≠ approver) and the
 *      HOTEL_MANAGER approval rule are enforced by approvalService.
 *
 * Posting is ONE balanced journal (Dr expense GL / Cr the
 * container's GL, base currency only) + ONE portion move out of the
 * container's primary box — the same applyContainerDelta pattern as
 * the container transfer and the currency exchange. The portion
 * sufficiency check names the box and the available amount (409)
 * before anything is written, so a short drawer can never go
 * negative and a failed approval leaves no half-posted state.
 * The whole posting runs inside the caller's transaction.
 */

export type ExpenseRow = {
  id: number;
  property_id: number;
  voucher_number: string;
  section: string;
  category_id: number;
  amount: number;
  currency: string;
  container_id: number;
  payee: string;
  expense_date: string;
  notes: string;
  receipt_path: string | null;
  no_receipt_reason: string | null;
  status: string;
  recorded_by: number;
  approved_by: number | null;
  journal_entry_id: number | null;
  approval_request_id: number | null;
  rejection_reason: string | null;
  generated_from_template_id: number | null;
  generated_month: string | null;
  duplicate_warning: number;
  created_at: string;
  updated_at: string;
};

export async function getExpenseOrThrow(db: Db, propertyId: number, expenseId: number): Promise<ExpenseRow> {
  const row = await db.prepare('SELECT * FROM expenses WHERE id = ? AND property_id = ?').get(expenseId, propertyId) as
    | ExpenseRow
    | undefined;
  if (!row) throw new AccountingError('NOT_FOUND', 'المصروف غير موجود', 404);
  return row;
}

/**
 * Which box's portion an expense draws (QA 2026-12-24). The shared
 * cash container's primary box is the buffet drawer (CB-FB), so the
 * old primary-box rule made every OPERATIONS expense eat the buffet
 * portion (and block above it) while the main portion sat untouched.
 * Rule: BUFFET expenses draw the FB portion; every other section
 * draws the ADMIN (main) portion when the container is linked there,
 * and never the FB portion.
 */
export async function resolveExpenseBoxId(
  db: Db,
  propertyId: number,
  container: ContainerRow,
  section: string
): Promise<number | null> {
  const primary = await resolvePortionBoxId(db, propertyId, container, null);
  const fbBoxId = await getBoxIdByDepartment(db, propertyId, 'FB');
  if (String(section || '').toUpperCase() === 'BUFFET') {
    if (fbBoxId) {
      const linked = await db
        .prepare('SELECT cash_box_id FROM cash_box_containers WHERE property_id = ? AND container_id = ? AND cash_box_id = ?')
        .get(propertyId, container.id, fbBoxId) as { cash_box_id: number } | undefined;
      if (linked) return fbBoxId;
    }
    return primary;
  }
  if (primary !== null && fbBoxId !== null && primary === fbBoxId) {
    const adminBoxId = await getBoxIdByDepartment(db, propertyId, 'ADMIN');
    if (adminBoxId) {
      const linked = await db
        .prepare('SELECT cash_box_id FROM cash_box_containers WHERE property_id = ? AND container_id = ? AND cash_box_id = ?')
        .get(propertyId, container.id, adminBoxId) as { cash_box_id: number } | undefined;
      if (linked) return adminBoxId;
    }
  }
  return primary;
}

/** Manager/admin post directly; everyone else goes to approval. */
export function canPostDirectly(user: AuthUser): boolean {
  return user.roleCode === 'HOTEL_MANAGER' || user.roleCode === 'SYSTEM_ADMIN';
}

/** Per-expense cap for non-manager recorders (base currency). */
export async function getReceptionistCap(db: Db, propertyId: number): Promise<number | null> {
  // 0 or absent = «بدون حد» (no limit), exactly as the Settings UI
  // promises — never a hidden default cap.
  const raw = Number(await getSetting(db, propertyId, 'expense_receptionist_cap', '0'));
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

/** At/above this amount a receipt photo is a hard block. */
export async function getReceiptThreshold(db: Db, propertyId: number): Promise<number | null> {
  // 0 or absent = «بدون حد» (no limit), exactly as the Settings UI
  // promises — never a hidden default threshold.
  const raw = Number(await getSetting(db, propertyId, 'expense_receipt_threshold', '0'));
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

/**
 * Next voucher number: EXP-YYYY-NNNN, sequential per property per
 * year, MAX+1. Must run inside the recording transaction
 * (withTransaction BEGIN IMMEDIATE serialises writers), so two
 * concurrent records can never take the same number. A gap after a
 * rolled-back transaction is an exception, never reused.
 */
export async function nextVoucherNumber(db: Db, propertyId: number, documentDate?: string): Promise<string> {
  // QA31 2026-12-31: the voucher year followed the SERVER clock
  // (new Date().getFullYear() = UTC on Vercel), so an expense dated
  // 2027-01-01 recorded 00:30 Cairo Jan 1 took EXP-2026-#### — and a
  // backdated December expense recorded in January took the new
  // year's sequence. Numbering follows the document date, like every
  // other sequence (QA27); default is the Cairo year, never server.
  const docYear = /^\d{4}-\d{2}-\d{2}$/.test(String(documentDate || ''))
    ? Number(String(documentDate).slice(0, 4)) : Number.NaN;
  const year = Number.isInteger(docYear) && docYear >= 2000 && docYear <= 2100
    ? docYear : Number(formatDateISO().slice(0, 4));
  const prefix = `EXP-${year}-`;
  const rows = await db
    .prepare('SELECT voucher_number FROM expenses WHERE property_id = ? AND voucher_number LIKE ?')
    .all(propertyId, `${prefix}%`) as Array<{ voucher_number: string }>;
  let max = 0;
  for (const r of rows) {
    const n = Number(String(r.voucher_number).slice(prefix.length));
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(4, '0')}`;
}

/** Duplicate warning (not a block): same amount + category + date, not rejected. */
export async function findDuplicate(db: Db, propertyId: number, categoryId: number, amount: number, expenseDate: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT id FROM expenses
       WHERE property_id = ? AND category_id = ? AND amount = ? AND expense_date = ? AND status != 'REJECTED'
       LIMIT 1`
    )
    .get(propertyId, categoryId, roundMoney(amount), expenseDate) as { id: number } | undefined;
  return Boolean(row);
}

export async function getCategoryOrThrow(
  db: Db,
  propertyId: number,
  categoryId: number
): Promise<{ id: number; section: string; name_ar: string; gl_account_id: number; is_active: number }> {
  const row = await db.prepare('SELECT * FROM expense_categories WHERE id = ? AND property_id = ?').get(categoryId, propertyId) as
    | { id: number; section: string; name_ar: string; gl_account_id: number; is_active: number }
    | undefined;
  if (!row) throw new AccountingError('CATEGORY_NOT_FOUND', 'فئة المصروف غير موجودة', 404);
  if (!row.is_active) throw new AccountingError('CATEGORY_INACTIVE', 'فئة المصروف غير مفعلة', 400);
  return row;
}

/**
 * Execute an APPROVED expense: balanced JE + portion move + status.
 * Throws 409 (Arabic, box + available amount named) when the
 * container's portion in its box cannot cover the amount, and 409
 * when the expense is not PENDING_APPROVAL (double execution).
 * Caller owns the transaction — on any throw nothing is written.
 */
export async function executeExpensePosting(
  db: Db,
  propertyId: number,
  expense: ExpenseRow,
  approver: AuthUser
): Promise<{ journalEntryId: number; journalNumber: string }> {
  if (expense.status !== 'PENDING_APPROVAL') {
    throw new AccountingError(
      'INVALID_EXPENSE_STATE',
      `المصروف ${expense.voucher_number} ليس في حالة انتظار الاعتماد`,
      409
    );
  }
  const base = await getBaseCurrency(db, propertyId);
  if (String(expense.currency || '').toUpperCase() !== base.toUpperCase()) {
    throw new AccountingError(
      'CURRENCY_MISMATCH',
      `المصروف ${expense.voucher_number} بعملة ${expense.currency} وليس بالعملة الأساسية (${base}) — المصروفات بالعملة الأساسية فقط`,
      409
    );
  }
  const category = await getCategoryOrThrow(db, propertyId, expense.category_id);
  const container: ContainerRow = await getContainerOrThrow(db, propertyId, expense.container_id);
  if (Number(container.is_active) !== 1) {
    throw new AccountingError('CONTAINER_INACTIVE', `الحاوية ${container.name_ar} غير مفعلة — لا يمكن الصرف منها`, 409);
  }
  // QA 2026-12-24: the JE is dated the EXPENSE date (summary and GL
  // must agree on the month), so posting re-checks the day lock and
  // refuses future-dated expenses — approval after night close can
  // no longer slip money into a closed day under today's date.
  if (expense.expense_date > formatDateISO()) {
    throw new AccountingError('EXPENSE_DATE_FUTURE', `تاريخ المصروف ${expense.expense_date} في المستقبل — لا يمكن ترحيله قبل تاريخه`, 409);
  }
  await assertDayOpen(db, propertyId, expense.expense_date);
  if (String(container.currency || '').toUpperCase() !== base.toUpperCase()) {
    throw new AccountingError(
      'CURRENCY_MISMATCH',
      `لا يمكن صرف مبلغ بالعملة الأساسية (${base}) من حاوية ${container.name_ar} (${container.currency}) — اختر حاوية بالعملة الأساسية`,
      409
    );
  }
  const amount = roundMoney(expense.amount);

  // The box the money leaves: the container's primary box (the box
  // the container belongs to). The sufficiency check is against
  // THAT portion — money sitting in another box's portion is not in
  // this drawer.
  const portionBoxId = await resolveExpenseBoxId(db, propertyId, container, expense.section);
  if (!portionBoxId) {
    throw new AccountingError('CASH_BOX_NOT_FOUND', `الحاوية ${container.name_ar} غير مرتبطة بأي خزنة`, 404);
  }
  const box = await db.prepare('SELECT name_ar FROM cash_boxes WHERE id = ? AND property_id = ?').get(portionBoxId, propertyId) as
    | { name_ar: string }
    | undefined;
  const portion = await getPortionBalance(db, propertyId, container.id, portionBoxId);
  if (portion < amount) {
    throw new AccountingError(
      'INSUFFICIENT_CASH',
      `الحصة المتاحة من حاوية ${container.name_ar} في خزنة ${box?.name_ar || ''} هي ${portion} ${container.currency} والمبلغ المطلوب ${amount} ${container.currency}`,
      409
    );
  }

  const je = await postJournalEntry(db, {
    propertyId,
    entryDate: expense.expense_date,
    sourceModule: 'EXPENSES',
    sourceId: expense.id,
    referenceNumber: expense.voucher_number,
    description: `سند صرف ${expense.voucher_number} — ${category.name_ar} — ${expense.payee || ''}`,
    createdBy: expense.recorded_by,
    approvedBy: approver.id,
    lines: [
      { accountId: category.gl_account_id, debit: amount, credit: 0, description: `${category.name_ar} — ${expense.payee || ''}`, costCenterId: await getCostCenterIdByCode(db, propertyId, category.section === 'BUFFET' ? 'CC-FB' : 'CC-ADMIN') },
      { accountId: container.account_id, debit: 0, credit: amount, description: expense.voucher_number }
    ]
  });

  await applyContainerDelta(db, propertyId, container, -amount, {
    txType: 'WITHDRAWAL',
    boxTxType: 'PAYMENT',
    description: `سند صرف ${expense.voucher_number} — ${category.name_ar} — ${expense.payee || ''}`,
    journalEntryId: je.id,
    boxId: portionBoxId,
    referenceType: 'EXPENSE',
    referenceId: String(expense.id),
    userId: approver.id
  });

  const upd = await db
    .prepare(
      `UPDATE expenses
       SET status = 'APPROVED', approved_by = ?, journal_entry_id = ?, updated_at = ?
       WHERE id = ? AND property_id = ? AND status = 'PENDING_APPROVAL'`
    )
    .run(approver.id, je.id, new Date().toISOString(), expense.id, propertyId);
  if (upd.changes !== 1) {
    throw new AccountingError('CONCURRENT_APPROVAL', 'تغيّرت حالة المصروف أثناء الاعتماد', 409);
  }

  await writeArabicAuditLog(db, {
    propertyId,
    userId: approver.id,
    username: approver.username,
    action: 'EXPENSE_APPROVED',
    entityType: 'EXPENSE',
    entityId: expense.id,
    entityLabel: expense.voucher_number,
    messageAr: `تم اعتماد سند الصرف ${expense.voucher_number} — ${category.name_ar} — ${expense.payee || ''} بقيمة ${amount} ${base} من حاوية ${container.name_ar} (خزنة ${box?.name_ar || ''}) — قيد ${je.entryNumber}`,
    after: { expenseId: expense.id, voucherNumber: expense.voucher_number, amount, journalEntryId: je.id, journalNumber: je.entryNumber }
  });

  broadcastEvent(propertyId, 'EXPENSE_APPROVED', { expenseId: expense.id, voucherNumber: expense.voucher_number });
  return { journalEntryId: je.id, journalNumber: je.entryNumber };
}
