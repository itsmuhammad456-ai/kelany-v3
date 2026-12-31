import { Router } from 'express';
import type { Response } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import { getDb, withTransaction } from '../db/database.ts';
import { STORAGE_BUCKETS, StorageError, normalizeStoredKey, putObject } from '../db/storage.ts';
import type { Db } from '../db/database.ts';
import { formatDateISO, parseStrictMoney, roundMoney } from '../utils/crypto.ts';
import { isSafePdf, sanitizeImageUpload, sniffUpload, uploadKeyBelongsToOtherProperty } from '../utils/uploadMagic.ts';
import { escapeLike } from '../../src/lib/guestSearch.ts';
import { pageParams } from '../utils/pagination.ts';
import {
  type AuthedRequest,
  requireAuth,
  requirePermission,
  runIdempotent,
  writeArabicAuditLog
} from '../middleware/auth.ts';

// CONV-MONEY: runIdempotent's callback becomes async when auth.ts converts
// (CONV-PEOPLE); until then the sync implementation cannot await it. This
// alias types the call in its final async form so call sites need no change
// at integration — only this alias is deleted then.

import { AccountingError } from '../services/accountingService.ts';
import { createApprovalRequest } from '../services/approvalService.ts';
import { assertDayOpen } from '../services/dayLockService.ts';
import {
  canPostDirectly,
  executeExpensePosting,
  findDuplicate,
  getCategoryOrThrow,
  getReceiptThreshold,
  getReceptionistCap,
  nextVoucherNumber,
  resolveExpenseBoxId,
  type ExpenseRow
} from '../services/expenseService.ts';
import { receiptEvidenceExists } from '../services/purchaseRequestService.ts';

/** Server-side POS ceiling — mirrors src/lib/expensePos POS_MAX_AMOUNT.
 * QA 2026-12-24: the cap lived only in the client, so a direct API
 * call recorded a 1e12 pending expense. */
export const EXPENSE_MAX_AMOUNT = 9_999_999.99;
import { getContainerOrThrow } from '../services/cashContainerService.ts';
import { getBaseCurrency } from '../services/fxService.ts';
import { broadcastEvent } from '../ws.ts';

/**
 * Expenses API (backend for the Expenses page).
 *
 * Money rules (see expenseService.ts):
 * - Base currency ONLY — no FX anywhere here.
 * - Recording creates NO journal entry and touches NO balance.
 * - A manager/admin recorder posts DIRECTLY (status APPROVED, JE +
 *   portion move, logged under their name).
 * - Anyone else records PENDING_APPROVAL + an approval_requests row
 *   (operation EXPENSE_PAYMENT, سند صرف) so the expense appears in
 *   the existing Approvals Center. Approval/rejection happen ONLY
 *   there, via POST /api/approvals/:id/decide — there is deliberately
 *   NO second approve endpoint here. Recorder ≠ approver is enforced
 *   by approvalService (SoD) and the EXPENSE_PAYMENT rule approver is
 *   HOTEL_MANAGER (migration 026).
 *
 * All routes requireAuth + property-scoped (req.user.propertyId).
 */

export const expenseRouter = Router();

const SECTIONS = ['BUFFET', 'OPERATIONS', 'FIXED'] as const;

type ExpenseShape = {
  id: number;
  voucher_number: string;
  section: string;
  category_id: number;
  category_name_ar: string;
  amount: number;
  currency: string;
  container_id: number;
  container_name: string;
  box_name: string;
  payee: string;
  expense_date: string;
  notes: string;
  receipt_path: string | null;
  no_receipt_reason: string | null;
  status: string;
  recorded_by: number;
  recorded_by_name: string;
  approved_by_name: string | null;
  created_at: string;
  journal_entry_id: number | null;
  duplicate_warning: number;
  approval_request_id: number | null;
};

async function shapeExpense(db: Db, propertyId: number, expenseId: number): Promise<ExpenseShape> {
  const row = await db
    .prepare(
      `SELECT e.*, ec.name_ar AS category_name_ar,
              cc.name_ar AS container_name, cb.name_ar AS box_name,
              u1.full_name AS recorded_by_name, u2.full_name AS approved_by_name
       FROM expenses e
       JOIN expense_categories ec ON ec.id = e.category_id
       JOIN cash_containers cc ON cc.id = e.container_id
       LEFT JOIN cash_boxes cb ON cb.id = cc.primary_box_id
       JOIN users u1 ON u1.id = e.recorded_by
       LEFT JOIN users u2 ON u2.id = e.approved_by
       WHERE e.id = ? AND e.property_id = ?`
    )
    .get(expenseId, propertyId) as
    | (ExpenseRow & {
        category_name_ar: string;
        container_name: string;
        box_name: string | null;
        recorded_by_name: string;
        approved_by_name: string | null;
      })
    | undefined;
  if (!row) throw new AccountingError('NOT_FOUND', 'المصروف غير موجود', 404);
  return {
    id: row.id,
    voucher_number: row.voucher_number,
    section: row.section,
    category_id: row.category_id,
    category_name_ar: row.category_name_ar,
    amount: roundMoney(row.amount),
    currency: row.currency,
    container_id: row.container_id,
    container_name: row.container_name,
    box_name: row.box_name || '',
    payee: row.payee,
    expense_date: row.expense_date,
    notes: row.notes,
    receipt_path: normalizeStoredKey(row.receipt_path),
    no_receipt_reason: row.no_receipt_reason,
    status: row.status,
    recorded_by: row.recorded_by,
    recorded_by_name: row.recorded_by_name,
    approved_by_name: row.approved_by_name,
    created_at: row.created_at,
    journal_entry_id: row.journal_entry_id,
    duplicate_warning: row.duplicate_warning ? 1 : 0,
    approval_request_id: row.approval_request_id
  };
}

function isValidDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  // QA31: year 0001/9999 expenses inserted pending rows whose journal
  // could never post (isRealEntryDate window 2000-2100).
  const y = Number(s.slice(0, 4));
  if (y < 2000 || y > 2100) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function isValidMonth(s: string): boolean {
  if (!/^\d{4}-\d{2}$/.test(s)) return false;
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(5, 7));
  return y >= 2000 && y <= 2100 && m >= 1 && m <= 12;
}

/** Shared record-time validation + insert (no money moves here).
 * Exported for monthly essentials payments, which must land on the
 * exact same expense path (no second money route). */
export async function insertExpenseRecord(
  db: Db,
  propertyId: number,
  user: NonNullable<AuthedRequest['user']>,
  input: {
    section: string;
    categoryId: number;
    amount: unknown;
    containerId: number;
    payee: string;
    date: string;
    notes: string;
    receiptPath: string | null;
    noReceiptReason: string | null;
    generatedFromTemplateId?: number | null;
    generatedMonth?: string | null;
    /** Template-generated fixed drafts (rent, salaries): the manager-
     * approved template IS the evidence, so the receipt hard block
     * above the threshold does not apply — the written no-receipt
     * reason below still does. */
    skipReceiptThreshold?: boolean;
  }
): Promise<{ expenseId: number; duplicateWarning: boolean }> {
  const base = await getBaseCurrency(db, propertyId);
  if (uploadKeyBelongsToOtherProperty(input.receiptPath ? String(input.receiptPath).trim() : null, propertyId)) {
    throw new AccountingError('RECEIPT_OTHER_PROPERTY', 'صورة الإيصال المرفقة تخص فندقًا آخر — ارفع إيصال هذا المصروف من جديد', 400);
  }
  if (!SECTIONS.includes(input.section as (typeof SECTIONS)[number])) {
    throw new AccountingError('INVALID_SECTION', 'قسم المصروف غير صحيح — يجب أن يكون بوفيه أو تشغيل أو ثابت', 400);
  }
  const category = await getCategoryOrThrow(db, propertyId, input.categoryId);
  if (category.section !== input.section) {
    throw new AccountingError('CATEGORY_SECTION_MISMATCH', `الفئة ${category.name_ar} لا تنتمي إلى قسم ${input.section}`, 400);
  }
  // Strict money (QA 2026-12-25): true/[100]/'0x10'/'1e9' used to
  // coerce into expense amounts; sub-piastre fractions are refused,
  // never silently rounded into a different amount (10.999 -> 11.00).
  const amount = parseStrictMoney(input.amount);
  if (amount === null) {
    throw new AccountingError('INVALID_AMOUNT', 'مبلغ المصروف يجب أن يكون رقمًا أكبر من صفر وبالقرش بالضبط (خانتان عشريتان كحد أقصى)', 400);
  }
  if (amount <= 0 || amount > EXPENSE_MAX_AMOUNT) {
    throw new AccountingError('INVALID_AMOUNT', `مبلغ المصروف يجب أن يكون أكبر من صفر وبحد أقصى ${EXPENSE_MAX_AMOUNT.toLocaleString('en-US')} — راجع الرقم`, 400);
  }
  if (!isValidDate(input.date)) {
    throw new AccountingError('INVALID_DATE', 'تاريخ المصروف غير صحيح — الصيغة YYYY-MM-DD', 400);
  }
  // A paid expense cannot be dated in the future. Template-generated
  // fixed drafts are the one exception (they stay pending).
  if (!input.generatedFromTemplateId && input.date > formatDateISO()) {
    throw new AccountingError('EXPENSE_DATE_FUTURE', 'تاريخ المصروف في المستقبل — المصروف المدفوع لا يُسجَّل بتاريخ لاحق', 400);
  }
  // Night-audit lock (migration 071): no expense may be backdated
  // into a closed day.
  await assertDayOpen(db, propertyId, input.date);
  const payee = String(input.payee || '').trim();
  if (!payee) {
    throw new AccountingError('PAYEE_REQUIRED', 'اسم المستفيد (الجهة المدفوع لها) مطلوب', 400);
  }
  if (payee.length > 200 || String(input.notes || '').length > 1000) {
    throw new AccountingError('VALIDATION_ERROR', 'اسم المستفيد بحد أقصى 200 حرف والملاحظات 1000 حرف', 400);
  }
  const container = await getContainerOrThrow(db, propertyId, input.containerId);
  if (Number(container.is_active) !== 1) {
    throw new AccountingError('CONTAINER_INACTIVE', `الحاوية ${container.name_ar} غير مفعلة — اختر حاوية مفعلة`, 409);
  }
  if (String(container.currency || '').toUpperCase() !== base.toUpperCase()) {
    throw new AccountingError(
      'CURRENCY_MISMATCH',
      `المصروفات بالعملة الأساسية فقط (${base}) — الحاوية ${container.name_ar} بعملة ${container.currency}`,
      409
    );
  }

  // Per-expense cap for non-manager recorders (setting
  // expense_receptionist_cap; null = OFF / "بدون حد", the default).
  const receptionistCap = await getReceptionistCap(db, propertyId);
  if (receptionistCap !== null && !canPostDirectly(user) && amount > receptionistCap) {
    throw new AccountingError(
      'EXPENSE_CAP_EXCEEDED',
      `المبلغ ${amount} ${base} يتجاوز الحد المسموح به للمصروف الواحد (${receptionistCap} ${base}) — اطلب من المدير تسجيله أو اعتماده`,
      409
    );
  }

  // Evidence is mandatory: receipt photo at/above the threshold
  // (setting expense_receipt_threshold; null = OFF / "بدون حد", the
  // default) is a HARD block; a written no-receipt reason (≥ 10 chars)
  // is ALWAYS required when no receipt is attached, limit or no limit.
  const receiptPath = input.receiptPath ? String(input.receiptPath).trim() : null;
  const noReceiptReason = input.noReceiptReason ? String(input.noReceiptReason).trim() : null;
  const threshold = await getReceiptThreshold(db, propertyId);
  // QA 2026-12-24: a forged receiptPath string satisfied the hard
  // block — the uploaded object must actually exist in storage.
  if (threshold !== null && amount >= threshold && !input.skipReceiptThreshold && !(await receiptEvidenceExists(receiptPath))) {
    throw new AccountingError(
      'RECEIPT_REQUIRED',
      `المبلغ ${amount} ${base} يساوي أو يتجاوز حد الإيصال (${threshold} ${base}) — إرفاق صورة الإيصال إلزامي (ارفع الصورة أولًا ثم سجّل)`,
      409
    );
  }
  if (!receiptPath && (!noReceiptReason || noReceiptReason.length < 10)) {
    throw new AccountingError(
      'NO_RECEIPT_REASON_REQUIRED',
      'بدون إيصال يجب كتابة سبب واضح (10 أحرف على الأقل) — مثال: لا يوجد إيصال، بائع متجول في السوق',
      400
    );
  }

  const duplicateWarning = await findDuplicate(db, propertyId, input.categoryId, amount, input.date);
  const voucher = await nextVoucherNumber(db, propertyId, input.date);
  const ins = await db
    .prepare(
      `INSERT INTO expenses (
        property_id, voucher_number, section, category_id, amount, currency, container_id,
        payee, expense_date, notes, receipt_path, no_receipt_reason, status,
        recorded_by, generated_from_template_id, generated_month, duplicate_warning
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, ?, ?, ?)`
    )
    .run(
      propertyId,
      voucher,
      input.section,
      input.categoryId,
      amount,
      base,
      input.containerId,
      payee,
      input.date,
      String(input.notes || ''),
      receiptPath,
      noReceiptReason,
      user.id,
      input.generatedFromTemplateId ?? null,
      input.generatedMonth ?? null,
      duplicateWarning ? true : false
    );
  return { expenseId: Number(ins.lastInsertRowid), duplicateWarning };
}

/** Create the Approvals Center row for a pending expense. */
export async function createExpenseApproval(
  db: Db,
  propertyId: number,
  user: NonNullable<AuthedRequest['user']>,
  expense: ExpenseRow,
  categoryNameAr: string
): Promise<number> {
  const container = await getContainerOrThrow(db, propertyId, expense.container_id);
  const boxId = await resolveExpenseBoxId(db, propertyId, container, expense.section);
  const category = await getCategoryOrThrow(db, propertyId, expense.category_id);
  const approval = await createApprovalRequest(db, {
    propertyId,
    operationType: 'EXPENSE_PAYMENT',
    entityType: 'EXPENSE',
    entityId: expense.id,
    cashBoxId: boxId,
    amount: expense.amount,
    currency: expense.currency,
    reason: `سند صرف ${expense.voucher_number} — ${categoryNameAr} — ${expense.payee}`,
    payload: {
      expenseId: expense.id,
      voucherNumber: expense.voucher_number,
      categoryId: expense.category_id,
      containerId: expense.container_id,
      expenseAccountId: category.gl_account_id
    },
    requestedBy: user.id
  });
  await db.prepare('UPDATE expenses SET approval_request_id = ? WHERE id = ?').run(approval.id, expense.id);
  return approval.id;
}

// ===== LIST / DETAIL =====
expenseRouter.get('/expenses', requireAuth, requirePermission('expenses.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const section = req.query.section ? String(req.query.section) : '';
  const status = req.query.status ? String(req.query.status) : '';
  const categoryId = req.query.categoryId ? Number(req.query.categoryId) : 0;
  const recorderId = req.query.recorderId ? Number(req.query.recorderId) : 0;
  const from = req.query.from ? String(req.query.from) : '';
  const to = req.query.to ? String(req.query.to) : '';
  const q = req.query.q ? String(req.query.q).trim() : '';
  const { limit: pageSize, page, offset } = pageParams(req.query as Record<string, unknown>, { defaultLimit: 10, maxLimit: 100, limitKey: 'pageSize' });

  const where = ['e.property_id = ?'];
  const params: Array<string | number> = [pid];
  // QA28: expenses.view alone (reception, restaurant manager) listed
  // EVERY hotel expense with payees. Without a money/oversight view
  // a recorder sees only his own vouchers.
  const perms = req.user!.permissions || [];
  const canAllExpenses = perms.some((p) => ['expenses.manage', 'accounting.view', 'approvals.decide'].includes(p))
    || ['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(req.user!.roleCode);
  if (!canAllExpenses) {
    where.push('e.recorded_by = ?');
    params.push(req.user!.id);
  }
  if (section) {
    where.push('e.section = ?');
    params.push(section);
  }
  if (status) {
    where.push('e.status = ?');
    params.push(status);
  }
  if (categoryId) {
    where.push('e.category_id = ?');
    params.push(categoryId);
  }
  if (recorderId) {
    where.push('e.recorded_by = ?');
    params.push(recorderId);
  }
  if (from) {
    where.push('e.expense_date >= ?');
    params.push(from);
  }
  if (to) {
    where.push('e.expense_date <= ?');
    params.push(to);
  }
  if (q) {
    // QA 2026-12-26: LIKE wildcards in q stay literal (no enumeration).
    where.push("(lower(e.voucher_number) LIKE lower(?) ESCAPE '\\' OR lower(e.payee) LIKE lower(?) ESCAPE '\\' OR lower(e.notes) LIKE lower(?) ESCAPE '\\')");
    const like = `%${escapeLike(q)}%`;
    params.push(like, like, like);
  }
  const whereSql = where.join(' AND ');
  const totalRow = await db.prepare(`SELECT COUNT(*) AS n FROM expenses e WHERE ${whereSql}`).get(...params) as { n: number };
  const rows = await db
    .prepare(
      `SELECT e.id FROM expenses e WHERE ${whereSql} ORDER BY e.created_at DESC, e.id DESC LIMIT ? OFFSET ?`
    )
    .all(...params, pageSize, offset) as Array<{ id: number }>;
  const expenses = await Promise.all(rows.map(async (r) => await shapeExpense(db, pid, r.id)));
  res.json({ expenses, total: Number(totalRow.n || 0), page, pageSize });
});

expenseRouter.get('/expenses/summary', requireAuth, requirePermission('expenses.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const month = req.query.month ? String(req.query.month) : formatDateISO().slice(0, 7);
  if (!isValidMonth(month)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'month غير صحيح — الصيغة YYYY-MM' });
    return;
  }
  // APPROVED only: pending expenses never count as spent.
  const monthStart = `${month}-01`;
  const [mYear, mNum] = month.split('-').map(Number);
  const nextMonthStart = mNum === 12 ? `${mYear + 1}-01-01` : `${mYear}-${String(mNum + 1).padStart(2, '0')}-01`;
  // QA28: same own-only scoping as the list (see GET /expenses).
  const perms = req.user!.permissions || [];
  const canAllExpenses = perms.some((p) => ['expenses.manage', 'accounting.view', 'approvals.decide'].includes(p))
    || ['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(req.user!.roleCode);
  const ownSql = canAllExpenses ? '' : ' AND recorded_by = ?';
  const ownParams = canAllExpenses ? [] : [req.user!.id];
  const bySection = await db
    .prepare(
      `SELECT section, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
       FROM expenses WHERE property_id = ? AND status = 'APPROVED' AND expense_date >= ? AND expense_date < ?${ownSql}
       GROUP BY section ORDER BY section ASC`
    )
    .all(pid, monthStart, nextMonthStart, ...ownParams) as Array<{ section: string; total: number; count: number }>;
  const byCategory = await db
    .prepare(
      `SELECT e.category_id AS categoryId, ec.name_ar AS name_ar,
              COALESCE(SUM(e.amount), 0) AS total, COUNT(*) AS count
       FROM expenses e JOIN expense_categories ec ON ec.id = e.category_id
       WHERE e.property_id = ? AND e.status = 'APPROVED' AND e.expense_date >= ? AND e.expense_date < ?${ownSql.replace('recorded_by', 'e.recorded_by')}
       GROUP BY e.category_id, ec.name_ar ORDER BY total DESC`
    )
    .all(pid, monthStart, nextMonthStart, ...ownParams) as Array<{ categoryId: number; name_ar: string; total: number; count: number }>;
  const monthTotal = roundMoney(bySection.reduce((s, r) => s + Number(r.total || 0), 0));
  res.json({
    bySection: bySection.map((r) => ({ section: r.section, total: roundMoney(r.total), count: r.count })),
    byCategory: byCategory.map((r) => ({ categoryId: r.categoryId, name_ar: r.name_ar, total: roundMoney(r.total), count: r.count })),
    monthTotal
  });
});

expenseRouter.get('/expenses/categories', requireAuth, requirePermission('expenses.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const section = req.query.section ? String(req.query.section) : '';
  const rows = await db
    .prepare(
      `SELECT id, section, name_ar, gl_account_id FROM expense_categories
       WHERE property_id = ? AND is_active = true AND (? = '' OR section = ?)
       ORDER BY section ASC, id ASC`
    )
    .all(pid, section, section) as Array<{ id: number; section: string; name_ar: string; gl_account_id: number }>;
  res.json({ categories: rows });
});

// ===== RECORD =====
expenseRouter.post('/expenses', requireAuth, requirePermission('expenses.record'), async (req: AuthedRequest, res) => {
  const b = req.body || {};
  await runIdempotent(req, res, async (db) => {
    const user = req.user!;
    const pid = user.propertyId;
    const { expenseId, duplicateWarning } = await insertExpenseRecord(db, pid, user, {
      section: String(b.section || ''),
      categoryId: Number(b.categoryId),
      amount: b.amount,
      containerId: Number(b.containerId),
      payee: String(b.payee || ''),
      date: String(b.date || b.expenseDate || formatDateISO()),
      notes: String(b.notes || ''),
      receiptPath: b.receiptPath ? String(b.receiptPath) : null,
      noReceiptReason: b.noReceiptReason ? String(b.noReceiptReason) : null
    });
    const expense = await db.prepare('SELECT * FROM expenses WHERE id = ?').get(expenseId) as ExpenseRow;
    const category = await getCategoryOrThrow(db, pid, expense.category_id);

    if (canPostDirectly(user)) {
      // Manager/admin: posts directly under their own name — no
      // approval row, no pending state. executeExpensePosting does
      // the JE + portion move + APPROVED status in this transaction.
      const exec = await executeExpensePosting(db, pid, expense, user);
      await writeArabicAuditLog(db, {
        propertyId: pid,
        userId: user.id,
        username: user.username,
        action: 'EXPENSE_RECORDED_DIRECT',
        entityType: 'EXPENSE',
        entityId: expense.id,
        entityLabel: expense.voucher_number,
        messageAr: `سجّل المدير مصروفًا مباشرًا ${expense.voucher_number} — ${category.name_ar} — ${expense.payee} بقيمة ${expense.amount} ${expense.currency} — قيد ${exec.journalNumber}`,
        after: { voucherNumber: expense.voucher_number, amount: expense.amount, journalEntryId: exec.journalEntryId }
      });
      return { statusCode: 201, body: { expense: await shapeExpense(db, pid, expenseId), duplicateWarning } };
    }

    const approvalId = await createExpenseApproval(db, pid, user, expense, category.name_ar);
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: user.id,
      username: user.username,
      action: 'EXPENSE_RECORDED_PENDING',
      entityType: 'EXPENSE',
      entityId: expense.id,
      entityLabel: expense.voucher_number,
      messageAr: `تم تسجيل مصروف ${expense.voucher_number} — ${category.name_ar} — ${expense.payee} بقيمة ${expense.amount} ${expense.currency} — بانتظار الاعتماد (لم يتحرك أي رصيد)`,
      after: { voucherNumber: expense.voucher_number, amount: expense.amount, status: 'PENDING_APPROVAL', approvalRequestId: approvalId }
    });
    broadcastEvent(pid, 'EXPENSE_RECORDED', { expenseId, voucherNumber: expense.voucher_number });
    return { statusCode: 201, body: { expense: await shapeExpense(db, pid, expenseId), duplicateWarning } };
  });
});

// ===== RECEIPT UPLOAD =====
// Durable storage (Vercel batch 2): Supabase Storage bucket
// `expense-receipts` when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY are
// set, local disk (data/uploads/expense-receipts/) otherwise. The DB
// stores only the storage key `expense-receipts/<name>`; downloads go
// through the auth-gated GET /api/files/expense-receipts/:name proxy.
const receiptUpload = multer({
  storage: multer.memoryStorage(),
  // QA 2026-12-26: bound every multipart dimension, not just the
  // file — unbounded fields/parts are a memory DoS with a valid login.
  limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 5, parts: 10, fieldSize: 1024 },
  // No mimetype filter: the declared type is untrusted either way —
  // sniffUpload (magic bytes) in the handler is the real gate.
  fileFilter: (_req, _file, cb) => cb(null, true)
});

function uploadReceipt(req: AuthedRequest, res: Response, next: () => void): void {
  receiptUpload.single('file')(req, res, (err: unknown) => {
    if (!err) { next(); return; }
    if ((err as { code?: string }).code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({ error: 'FILE_TOO_LARGE', message: 'ملف الإيصال أكبر من الحد المسموح (10 ميجا) — صغّر الصورة أو الملف وحاول تاني' });
      return;
    }
    res.status(400).json({ error: 'UPLOAD_INVALID', message: 'تعذّرت قراءة ملف الإيصال المرفوع — اختر الملف تاني وحاول مرة أخرى' });
  });
}

expenseRouter.post(
  '/expenses/receipts',
  requireAuth,
  requirePermission('expenses.record'),
  uploadReceipt,
  async (req: AuthedRequest & { file?: Express.Multer.File }, res) => {
    if (!req.file) {
      res.status(400).json({ error: 'VALIDATION_ERROR', message: 'ملف الإيصال مطلوب (حقل file)' });
      return;
    }
    // Magic bytes decide, not the declared mimetype/filename: an
    // SVG/HTML disguised as a receipt photo/PDF is rejected here,
    // and the stored extension/type come from the sniffed kind.
    // QA 2026-12-26: sniffing is not enough — images are decoded
    // (pixel-capped) and RE-ENCODED so a fake header, a dimension
    // bomb, a polyglot tail and EXIF never reach storage; PDFs
    // must be plain documents (EOF at end, no active content).
    const sniffed = sniffUpload(req.file.buffer, { allowPdf: true });
    const clean = !sniffed
      ? null
      : sniffed.kind === 'pdf'
        ? (isSafePdf(req.file.buffer) ? req.file.buffer : null)
        : await sanitizeImageUpload(req.file.buffer, sniffed.kind);
    if (!sniffed || !clean) {
      res.status(400).json({ error: 'INVALID_FILE_TYPE', message: 'ملف الإيصال يجب أن يكون صورة حقيقية سليمة (JPG أو PNG أو WebP) أو PDF بسيط بدون أكواد — الملف ده مش سليم، اختر ملف تاني' });
      return;
    }
    // Property-scoped name: the download proxy refuses another
    // hotel's key even before the receipt is attached to an expense.
    const name = `exp-p${req.user!.propertyId}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${sniffed.ext}`;
    try {
      const key = await putObject(
        STORAGE_BUCKETS.expenseReceipts,
        name,
        clean,
        sniffed.contentType
      );
      res.status(201).json({ path: key });
    } catch (err) {
      if (err instanceof StorageError) {
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      throw err;
    }
  }
);

// ===== TEMPLATES (fixed / recurring expenses) =====
expenseRouter.get('/expenses/templates', requireAuth, requirePermission('expenses.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const rows = await db
    .prepare(
      `SELECT t.*, ec.name_ar AS category_name_ar, ec.section AS section,
              cc.name_ar AS container_name
       FROM expense_templates t
       JOIN expense_categories ec ON ec.id = t.category_id
       JOIN cash_containers cc ON cc.id = t.container_id
       WHERE t.property_id = ? ORDER BY t.active DESC, t.id ASC`
    )
    .all(req.user!.propertyId);
  res.json({ templates: rows });
});

async function validateTemplateInput(db: Db, pid: number, b: Record<string, unknown>) {
  const categoryId = Number(b.categoryId);
  const category = await getCategoryOrThrow(db, pid, categoryId);
  const amount = parseStrictMoney(b.amount);
  if (amount === null) {
    throw new AccountingError('INVALID_AMOUNT', 'مبلغ القالب يجب أن يكون رقمًا أكبر من صفر وبالقرش بالضبط', 400);
  }
  if (amount > EXPENSE_MAX_AMOUNT) {
    throw new AccountingError('INVALID_AMOUNT', `مبلغ القالب أكبر من الحد الأقصى للمصروف الواحد (${EXPENSE_MAX_AMOUNT.toLocaleString('en-US')})`, 400);
  }
  const day = Number(b.day_of_month ?? b.dayOfMonth);
  if (!Number.isInteger(day) || day < 1 || day > 31) {
    throw new AccountingError('INVALID_DAY', 'يوم الشهر يجب أن يكون بين 1 و 31', 400);
  }
  const containerId = Number(b.containerId);
  const container = await getContainerOrThrow(db, pid, containerId);
  const base = await getBaseCurrency(db, pid);
  if (String(container.currency || '').toUpperCase() !== base.toUpperCase()) {
    throw new AccountingError('CURRENCY_MISMATCH', `قوالب المصروفات بالعملة الأساسية فقط (${base})`, 409);
  }
  const nameAr = String(b.name_ar || b.nameAr || '').trim();
  if (!nameAr) throw new AccountingError('NAME_REQUIRED', 'اسم القالب مطلوب', 400);
  return { category, categoryId, amount, day, containerId, nameAr };
}

expenseRouter.post('/expenses/templates', requireAuth, requirePermission('expenses.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const out = await withTransaction(async () => {
    const v = await validateTemplateInput(db, req.user!.propertyId, req.body || {});
    const ins = await db
      .prepare(
        `INSERT INTO expense_templates (property_id, name_ar, category_id, amount, day_of_month, container_id, active)
         VALUES (?, ?, ?, ?, ?, ?, true)`
      )
      .run(req.user!.propertyId, v.nameAr, v.categoryId, v.amount, v.day, v.containerId);
    return await db.prepare('SELECT * FROM expense_templates WHERE id = ?').get(Number(ins.lastInsertRowid));
  });
  res.status(201).json({ template: out });
});

expenseRouter.put('/expenses/templates/:id', requireAuth, requirePermission('expenses.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const b = req.body || {};
  const out = await withTransaction(async () => {
    const pid = req.user!.propertyId;
    const tpl = await db.prepare('SELECT * FROM expense_templates WHERE id = ? AND property_id = ?').get(Number(req.params.id), pid) as
      | { id: number; category_id: number; amount: number; day_of_month: number; container_id: number; name_ar: string; active: number }
      | undefined;
    if (!tpl) throw new AccountingError('NOT_FOUND', 'القالب غير موجود', 404);
    const merged = {
      categoryId: b.categoryId !== undefined ? b.categoryId : tpl.category_id,
      amount: b.amount !== undefined ? b.amount : tpl.amount,
      day_of_month: b.day_of_month !== undefined ? b.day_of_month : b.dayOfMonth !== undefined ? b.dayOfMonth : tpl.day_of_month,
      containerId: b.containerId !== undefined ? b.containerId : tpl.container_id,
      name_ar: b.name_ar !== undefined ? b.name_ar : b.nameAr !== undefined ? b.nameAr : tpl.name_ar
    };
    const v = await validateTemplateInput(db, pid, merged);
    const active = b.active !== undefined ? (b.active ? true : false) : Boolean(tpl.active);
    await db.prepare(
      `UPDATE expense_templates
       SET name_ar = ?, category_id = ?, amount = ?, day_of_month = ?, container_id = ?, active = ?, updated_at = ?
       WHERE id = ? AND property_id = ?`
    ).run(v.nameAr, v.categoryId, v.amount, v.day, v.containerId, active, new Date().toISOString(), tpl.id, pid);
    return await db.prepare('SELECT * FROM expense_templates WHERE id = ?').get(tpl.id);
  });
  res.json({ template: out });
});

expenseRouter.delete('/expenses/templates/:id', requireAuth, requirePermission('expenses.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const out = await withTransaction(async () => {
    const pid = req.user!.propertyId;
    const upd = await db
      .prepare("UPDATE expense_templates SET active = false, updated_at = ? WHERE id = ? AND property_id = ? AND active = true")
      .run(new Date().toISOString(), Number(req.params.id), pid);
    if (upd.changes !== 1) throw new AccountingError('NOT_FOUND', 'القالب غير موجود أو معطّل بالفعل', 404);
    return { ok: true };
  });
  res.json(out);
});

// ===== GENERATE MONTH (templates -> PENDING drafts, never auto-post) =====
expenseRouter.post('/expenses/generate-month', requireAuth, requirePermission('expenses.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const month = String(req.body?.month || '');
  if (!isValidMonth(month)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'month غير صحيح — الصيغة YYYY-MM' });
    return;
  }
  const out = await withTransaction(async () => {
    const pid = req.user!.propertyId;
    const user = req.user!;
    const [y, m] = month.split('-').map(Number);
    const daysInMonth = new Date(y, m, 0).getDate();
    const templates = await db
      .prepare('SELECT * FROM expense_templates WHERE property_id = ? AND active = true ORDER BY id ASC')
      .all(pid) as Array<{
      id: number; name_ar: string; category_id: number; amount: number; day_of_month: number; container_id: number;
    }>;
    let created = 0;
    let skipped = 0;
    for (const tpl of templates) {
      const existing = await db
        .prepare(
          'SELECT id FROM expenses WHERE property_id = ? AND generated_from_template_id = ? AND generated_month = ? LIMIT 1'
        )
        .get(pid, tpl.id, month) as { id: number } | undefined;
      if (existing) {
        skipped += 1;
        continue;
      }
      const day = Math.min(tpl.day_of_month, daysInMonth);
      const date = `${month}-${String(day).padStart(2, '0')}`;
      const category = await getCategoryOrThrow(db, pid, tpl.category_id);
      try {
        const { expenseId } = await insertExpenseRecord(db, pid, user, {
          section: category.section,
          categoryId: tpl.category_id,
          amount: tpl.amount,
          containerId: tpl.container_id,
          payee: tpl.name_ar,
          date,
          notes: `مصروف ثابت شهري — قالب: ${tpl.name_ar}`,
          receiptPath: null,
          // Fixed monthly expenses (rent, salaries, internet) are
          // manager-configured and carry no shop receipt; the
          // template itself is the evidence, stated in writing here.
          noReceiptReason: 'مصروف ثابت شهري من قالب معتمد من المدير — بدون إيصال شراء',
          generatedFromTemplateId: tpl.id,
          generatedMonth: month,
          skipReceiptThreshold: true
        });
        const expense = await db.prepare('SELECT * FROM expenses WHERE id = ?').get(expenseId) as ExpenseRow;
        await createExpenseApproval(db, pid, user, expense, category.name_ar);
        created += 1;
      } catch (err) {
        // Unique-index race (two generates at once): the other run
        // created it — count as skipped, not a failure.
        if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE' || (err as { code?: string }).code === '23505' || String((err as Error).message || '').includes('UNIQUE constraint failed')) {
          skipped += 1;
          continue;
        }
        throw err;
      }
    }
    return { created, skipped };
  });
  res.status(201).json(out);
});

// ===== DETAIL (after the specific /expenses/* routes) =====
expenseRouter.get('/expenses/:id', requireAuth, requirePermission('expenses.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const expense = await shapeExpense(db, req.user!.propertyId, Number(req.params.id));
  // QA28: detail by id bypassed the list scoping — own-only recorders
  // cannot open a colleague's voucher by guessing its id.
  const perms = req.user!.permissions || [];
  const canAllExpenses = perms.some((p) => ['expenses.manage', 'accounting.view', 'approvals.decide'].includes(p))
    || ['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(req.user!.roleCode);
  if (!canAllExpenses && Number((expense as { recorded_by?: number }).recorded_by) !== Number(req.user!.id)) {
    return res.status(403).json({ error: 'FORBIDDEN', message: 'هذا المصروف مسجل بواسطة زميل — لا يمكنك فتحه بصلاحيتك الحالية' });
  }
  res.json({ expense });
});
