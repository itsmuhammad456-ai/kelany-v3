import { Router } from 'express';
import { getDb, withTransaction } from '../db/database.ts';
import { formatDateISO, parseStrictMoney, roundMoney } from '../utils/crypto.ts';
import {
  type AuthedRequest,
  requireAuth,
  requirePermission,
  runIdempotent,
  writeArabicAuditLog
} from '../middleware/auth.ts';
import { AccountingError, reverseJournalEntry } from '../services/accountingService.ts';
import {
  canPostDirectly,
  executeExpensePosting,
  getCategoryOrThrow,
  getExpenseOrThrow,
  resolveExpenseBoxId
} from '../services/expenseService.ts';
import { applyContainerDelta, getContainerOrThrow } from '../services/cashContainerService.ts';
import { getBaseCurrency } from '../services/fxService.ts';
import { createExpenseApproval, insertExpenseRecord } from './expenseRoutes.ts';
import {
  createItem,
  ensureMonthEntries,
  ensureSeedItems,
  getEntryOrThrow,
  getItemOrThrow,
  getMonthView,
  getReport,
  isValidMonth,
  listItems,
  setEntryActual,
  updateItem,
  ESSENTIAL_MAX_AMOUNT
} from '../services/monthlyEssentialsService.ts';

/**
 * Monthly essentials API (المصروفات الأساسية الشهرية).
 *
 * Manager / senior finance ONLY: every route requires
 * monthly_essentials.manage (HOTEL_MANAGER, SYSTEM_ADMIN,
 * ACCOUNTING_MANAGER) — reception gets 403, including the liquidity
 * comparison on the month view.
 *
 * Paying an entry creates ONE real expense through the existing
 * expense path (insertExpenseRecord + executeExpensePosting for a
 * manager, Approvals Center سند صرف otherwise) and links it 1:1.
 * Paid totals derive from that expense's status, so pending never
 * counts and reversal un-counts. Salaries are never paid here —
 * the payroll run owns that money.
 */

export const monthlyEssentialsRouter = Router();

const guard = [requireAuth, requirePermission('monthly_essentials.manage')] as const;
const viewGuard = [requireAuth, requirePermission('monthly_essentials.manage', 'monthly_essentials.view')] as const;

// ===== Month dashboard («فاضل عليك كام الشهر ده») =====
monthlyEssentialsRouter.get('/monthly-essentials', ...viewGuard, async (req: AuthedRequest, res) => {
  const month = req.query.month ? String(req.query.month) : formatDateISO().slice(0, 7);
  if (!isValidMonth(month)) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'الشهر غير صحيح — الصيغة YYYY-MM' });
    return;
  }
  const db = getDb();
  const pid = req.user!.propertyId;
  // Rollover: opening a month creates its entries from active items.
  await withTransaction(async () => {
    await ensureMonthEntries(db, pid, month);
  });
  res.json(await getMonthView(db, pid, month));
});

// ===== Items (recurring definitions) =====
monthlyEssentialsRouter.get('/monthly-essentials/items', ...viewGuard, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  await withTransaction(async () => {
    await ensureSeedItems(db, pid);
  });
  res.json({ items: await listItems(db, pid), baseCurrency: await getBaseCurrency(db, pid) });
});

monthlyEssentialsRouter.post('/monthly-essentials/items', ...guard, async (req: AuthedRequest, res) => {
  const db = getDb();
  const item = await withTransaction(async () => createItem(db, req.user!.propertyId, req.user!, req.body || {}));
  res.status(201).json({ item });
});

monthlyEssentialsRouter.put('/monthly-essentials/items/:id', ...guard, async (req: AuthedRequest, res) => {
  const db = getDb();
  const item = await withTransaction(async () =>
    updateItem(db, req.user!.propertyId, req.user!, Number(req.params.id), req.body || {})
  );
  res.json({ item });
});

// ===== Actual bill amount (electricity receipt) =====
monthlyEssentialsRouter.put('/monthly-essentials/entries/:id/actual', ...guard, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const entryId = Number(req.params.id);
  await withTransaction(async () => {
    await setEntryActual(db, pid, req.user!, entryId, req.body || {});
  });
  const entry = await getEntryOrThrow(db, pid, entryId);
  res.json({ entry, view: await getMonthView(db, pid, entry.month) });
});

// ===== Pay (full or partial) through the real expense path =====
monthlyEssentialsRouter.post('/monthly-essentials/entries/:id/pay', ...guard, async (req: AuthedRequest, res) => {
  const b = req.body || {};
  await runIdempotent(req, res, async (db) => {
    const user = req.user!;
    const pid = user.propertyId;
    const entryId = Number(req.params.id);
    const entry = await getEntryOrThrow(db, pid, entryId);
    const item = await getItemOrThrow(db, pid, entry.item_id);

    if (item.kind === 'PAYROLL') {
      throw new AccountingError(
        'PAYROLL_FROM_RUN',
        'المرتبات تُصرف من مسير الرواتب نفسه — الدفع من هنا هيعمل مصروف مرتبات مكرر، فممنوع',
        409
      );
    }
    const base = await getBaseCurrency(db, pid);
    if (String(item.currency).toUpperCase() !== base.toUpperCase()) {
      throw new AccountingError(
        'CURRENCY_MISMATCH',
        `بند «${item.name_ar}» بعملة ${item.currency} والمصروفات تُرحَّل بالعملة الأساسية فقط (${base}) — غيّر عملة البند أو سجّلها يدويًا بعد الصرافة`,
        409
      );
    }
    if (!item.category_id) {
      throw new AccountingError(
        'CATEGORY_REQUIRED',
        `بند «${item.name_ar}» لسه من غير فئة مصروف — اختر الفئة من تعديل البند قبل الدفع عشان يترحّل على الحساب الصح`,
        409
      );
    }
    const category = await getCategoryOrThrow(db, pid, item.category_id);

    const amount = parseStrictMoney(b.amount);
    if (amount === null || amount <= 0 || amount > ESSENTIAL_MAX_AMOUNT) {
      throw new AccountingError('INVALID_AMOUNT', 'مبلغ الدفع يجب أن يكون رقمًا أكبر من صفر وبالقرش بالضبط', 400);
    }

    // Remaining check against the live view (actual ?? expected,
    // minus approved payments). Overpaying an obligation is refused
    // loudly — a typo must not quietly become an expense.
    const view = await getMonthView(db, pid, entry.month);
    const line = view.entries.find((e) => e.entryId === entryId);
    if (!line) throw new AccountingError('NOT_FOUND', 'سجل البند لهذا الشهر غير موجود', 404);
    if (line.dueAmount <= 0) {
      throw new AccountingError(
        'NO_AMOUNT_DUE',
        `بند «${item.name_ar}» لسه من غير مبلغ لشهر ${entry.month} — حط المبلغ المتوقع أو الفعلي (الإيصال) الأول`,
        409
      );
    }
    const collectable = roundMoney(line.remainingAmount - line.pendingAmount);
    if (amount > collectable) {
      throw new AccountingError(
        'OVERPAYMENT',
        `المبلغ ${amount} ${base} أكبر من الفاضل على بند «${item.name_ar}» (${collectable} ${base}${line.pendingAmount > 0 ? ` — وفيه ${line.pendingAmount} بانتظار الاعتماد` : ''}) — راجع الرقم`,
        409
      );
    }

    const containerId = Number(b.containerId);
    if (!Number.isInteger(containerId) || containerId <= 0) {
      throw new AccountingError('CONTAINER_REQUIRED', 'اختر حاوية الدفع (نقدي/بنك/محفظة) الأول', 400);
    }
    const payDate = String(b.date || formatDateISO());
    const payee = String(b.payee || item.name_ar).trim();
    const notes = String(b.notes || `أساسيات شهرية — ${item.name_ar} — شهر ${entry.month}`).trim();

    const { expenseId, duplicateWarning } = await insertExpenseRecord(db, pid, user, {
      section: category.section,
      categoryId: category.id,
      amount,
      containerId,
      payee,
      date: payDate,
      notes,
      receiptPath: b.receiptPath ? String(b.receiptPath) : null,
      // The manager-configured essential item is the evidence, stated
      // in writing — same rule as fixed-expense templates.
      noReceiptReason: b.receiptPath
        ? null
        : 'مصروف أساسي شهري من بند معتمد من المدير — بدون إيصال شراء',
      skipReceiptThreshold: true
    });
    const expense = await getExpenseOrThrow(db, pid, expenseId);

    let journalNumber: string | null = null;
    let approvalRequestId: number | null = null;
    if (canPostDirectly(user)) {
      const exec = await executeExpensePosting(db, pid, expense, user);
      journalNumber = exec.journalNumber;
    } else {
      approvalRequestId = await createExpenseApproval(db, pid, user, expense, category.name_ar);
    }

    const ins = await db
      .prepare(
        `INSERT INTO monthly_essential_payments
           (property_id, entry_id, expense_id, amount, container_id, status, created_by)
         VALUES (?, ?, ?, ?, ?, 'PAID', ?)`
      )
      .run(pid, entryId, expenseId, amount, containerId, user.id);
    const paymentId = Number(ins.lastInsertRowid);

    await writeArabicAuditLog(db, {
      propertyId: pid, userId: user.id, username: user.username,
      action: 'MONTHLY_ESSENTIAL_PAID', entityType: 'MONTHLY_ESSENTIAL_ENTRY', entityId: entryId,
      entityLabel: `${item.name_ar} — ${entry.month}`,
      messageAr: journalNumber
        ? `دفع ${amount} ${base} من بند «${item.name_ar}» شهر ${entry.month} — سند صرف ${expense.voucher_number} — قيد ${journalNumber}`
        : `سجّل دفع ${amount} ${base} من بند «${item.name_ar}» شهر ${entry.month} — سند صرف ${expense.voucher_number} بانتظار اعتماد المدير (لا يُحسب مدفوعًا قبل الاعتماد)`,
      after: { paymentId, expenseId, voucherNumber: expense.voucher_number, amount, journalNumber, approvalRequestId }
    });

    return {
      statusCode: 201,
      body: {
        payment: { id: paymentId, expenseId, voucherNumber: expense.voucher_number, amount, journalNumber, approvalRequestId },
        duplicateWarning,
        view: await getMonthView(db, pid, entry.month)
      }
    };
  });
});

// ===== Reverse a payment (manager/admin only, reason required) =====
monthlyEssentialsRouter.post('/monthly-essentials/payments/:id/reverse', ...guard, async (req: AuthedRequest, res) => {
  const user = req.user!;
  if (user.roleCode !== 'HOTEL_MANAGER' && user.roleCode !== 'SYSTEM_ADMIN') {
    res.status(403).json({ error: 'FORBIDDEN', message: 'عكس دفعات الأساسيات مقصور على مدير الفندق ومدير النظام' });
    return;
  }
  const reason = String(req.body?.reason || '').trim();
  if (reason.length < 10) {
    res.status(400).json({ error: 'REASON_TOO_SHORT', message: 'سبب العكس إجباري — اكتب سببًا لا يقل عن 10 أحرف' });
    return;
  }
  const db = getDb();
  const pid = user.propertyId;
  const paymentId = Number(req.params.id);
  const out = await withTransaction(async () => {
    const payment = await db
      .prepare('SELECT * FROM monthly_essential_payments WHERE id = ? AND property_id = ?')
      .get(paymentId, pid) as
      | { id: number; entry_id: number; expense_id: number; amount: number; container_id: number; status: string }
      | undefined;
    if (!payment) throw new AccountingError('NOT_FOUND', 'دفعة الأساسيات غير موجودة', 404);
    if (payment.status !== 'PAID') {
      throw new AccountingError('ALREADY_REVERSED', 'هذه الدفعة معكوسة بالفعل — لا تُعكس مرتين', 409);
    }
    const entry = await getEntryOrThrow(db, pid, payment.entry_id);
    const item = await getItemOrThrow(db, pid, entry.item_id);
    const expense = await getExpenseOrThrow(db, pid, payment.expense_id);
    if (expense.status !== 'APPROVED' || !expense.journal_entry_id) {
      throw new AccountingError(
        'NOT_REVERSIBLE_STATE',
        `سند الصرف ${expense.voucher_number} حالته ${expense.status} — العكس للدفعات المرحّلة فقط (المعلّق يُرفض من مركز الموافقات)`,
        409
      );
    }
    // Balanced mirror journal (accountingService) + the money back
    // into the SAME container portion it left (resolveExpenseBoxId,
    // the box executeExpensePosting drew from).
    const rev = await reverseJournalEntry(db, pid, expense.journal_entry_id, user.id, user.username, reason);
    const container = await getContainerOrThrow(db, pid, expense.container_id);
    const portionBoxId = await resolveExpenseBoxId(db, pid, container, expense.section);
    await applyContainerDelta(db, pid, container, roundMoney(payment.amount), {
      txType: 'DEPOSIT',
      boxTxType: 'RECEIPT',
      description: `عكس دفع أساسيات — ${item.name_ar} — سند ${expense.voucher_number}`,
      journalEntryId: rev.id,
      boxId: portionBoxId,
      referenceType: 'EXPENSE',
      referenceId: String(expense.id),
      userId: user.id
    });
    await db.prepare("UPDATE expenses SET status = 'REVERSED', updated_at = ? WHERE id = ? AND status = 'APPROVED'")
      .run(new Date().toISOString(), expense.id);
    const upd = await db
      .prepare(
        `UPDATE monthly_essential_payments
         SET status = 'REVERSED', reversal_reason = ?, reversed_by = ?, reversed_at = ?
         WHERE id = ? AND property_id = ? AND status = 'PAID'`
      )
      .run(reason, user.id, new Date().toISOString(), paymentId, pid);
    if (upd.changes !== 1) {
      throw new AccountingError('ALREADY_REVERSED', 'تغيّرت حالة الدفعة أثناء العكس — لم يُعكس مرتين', 409);
    }
    await writeArabicAuditLog(db, {
      propertyId: pid, userId: user.id, username: user.username,
      action: 'MONTHLY_ESSENTIAL_PAYMENT_REVERSED', entityType: 'MONTHLY_ESSENTIAL_ENTRY', entityId: entry.id,
      entityLabel: `${item.name_ar} — ${entry.month}`,
      messageAr: `عكس دفع ${roundMoney(payment.amount)} من بند «${item.name_ar}» شهر ${entry.month} — سند ${expense.voucher_number} — قيد عكس ${rev.entryNumber} — السبب: ${reason}`,
      reason,
      after: { paymentId, expenseId: expense.id, reversalJournalEntryId: rev.id, reversalJournalNumber: rev.entryNumber }
    });
    return { paymentId, reversalJournalNumber: rev.entryNumber, view: await getMonthView(db, pid, entry.month) };
  });
  res.json(out);
});

// ===== Simple year report =====
monthlyEssentialsRouter.get('/monthly-essentials/report', ...viewGuard, async (req: AuthedRequest, res) => {
  const year = Number(req.query.year || formatDateISO().slice(0, 4));
  if (!Number.isInteger(year) || year < 2000 || year > 2100) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'السنة غير صحيحة' });
    return;
  }
  res.json(await getReport(getDb(), req.user!.propertyId, year));
});
