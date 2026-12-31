import { formatDateISO, parseStrictMoney, roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { type AuthUser, writeArabicAuditLog } from '../middleware/auth.ts';
import { AccountingError } from './accountingService.ts';
import { getActiveCurrencies, getBaseCurrency } from './fxService.ts';
import { getLiquidityDistribution } from './ownerTasksService.ts';
import { ESSENTIAL_SEED_ITEMS } from '../db/migrations/095_monthly_essentials.ts';

/**
 * Monthly essentials (المصروفات الأساسية الشهرية) — Muhammad
 * 2026-12-28: recurring monthly obligations (rent, electricity,
 * salaries…) with «فاضل عليّ كام الشهر ده» always visible, and
 * electricity as an estimate at month start that he later replaces
 * with the real bill amount.
 *
 * This is a TRACKING layer only. Money itself moves exactly once
 * through the existing paths (see monthlyEssentialsRoutes pay):
 * a real `expenses` row posted by expenseService (manager direct,
 * otherwise Approvals Center) — or, for salaries, the payroll run
 * that already owns that money. Nothing here writes a journal.
 *
 * Month rollover is lazy and idempotent: opening a month creates
 * one entry per active item (expected copied from the item THEN),
 * so editing an item or a later month never rewrites the past.
 */

export type EssentialKind = 'GENERAL' | 'ELECTRICITY' | 'PAYROLL';
export type EssentialStatus = 'NOT_SET' | 'UPCOMING' | 'DUE' | 'OVERDUE' | 'PARTIAL' | 'PAID';

export type EssentialItemRow = {
  id: number;
  property_id: number;
  name_ar: string;
  kind: EssentialKind;
  expected_amount: number;
  due_day: number;
  currency: string;
  category_id: number | null;
  department: string;
  note: string;
  is_active: number | boolean;
  sort_order: number;
};

export type EssentialEntryRow = {
  id: number;
  property_id: number;
  item_id: number;
  month: string;
  expected_amount: number;
  actual_amount: number | null;
  due_date: string;
  note: string;
  payroll_run_id: number | null;
};

const KINDS: EssentialKind[] = ['GENERAL', 'ELECTRICITY', 'PAYROLL'];
export const ESSENTIAL_MAX_AMOUNT = 9_999_999.99;
/** Warn this many days before the due date (تنبيه قبل الاستحقاق). */
export const DUE_SOON_DAYS = 3;

export function isValidMonth(s: string): boolean {
  if (!/^\d{4}-\d{2}$/.test(s)) return false;
  // QA31 2026-12-31: month=9999-12 (or 0001-01) passed and the lazy
  // rollover CREATED entries for that absurd month on a plain GET.
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(5, 7));
  return y >= 2000 && y <= 2100 && m >= 1 && m <= 12;
}

export function dueDateFor(month: string, dueDay: number): string {
  const [y, m] = month.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(Math.min(dueDay, daysInMonth)).padStart(2, '0')}`;
}

function dateOnly(v: unknown): string {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v || '').slice(0, 10);
}

function daysBetween(fromIso: string, toIso: string): number {
  const a = Date.parse(`${fromIso}T00:00:00Z`);
  const b = Date.parse(`${toIso}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

/**
 * Seed the six starter items (NO amounts) the first time a property
 * opens the feature — fresh DBs have no property at migration time.
 * Idempotent: only runs while the property has zero items, so a
 * manager who deletes/renames seeds never gets them back.
 */
export async function ensureSeedItems(db: Db, propertyId: number): Promise<void> {
  const existing = await db
    .prepare('SELECT COUNT(*) AS n FROM monthly_essential_items WHERE property_id = ?')
    .get(propertyId) as { n: number };
  if (Number(existing.n) > 0) return;
  const base = await getBaseCurrency(db, propertyId);
  for (let idx = 0; idx < ESSENTIAL_SEED_ITEMS.length; idx++) {
    const seed = ESSENTIAL_SEED_ITEMS[idx];
    let categoryId: number | null = null;
    if (seed.categorySection && seed.categoryNameAr) {
      const cat = await db
        .prepare('SELECT id FROM expense_categories WHERE property_id = ? AND section = ? AND name_ar = ?')
        .get(propertyId, seed.categorySection, seed.categoryNameAr) as { id: number } | undefined;
      categoryId = cat?.id ?? null;
    }
    await db
      .prepare(
        `INSERT INTO monthly_essential_items
           (property_id, name_ar, kind, expected_amount, due_day, currency, category_id, note, sort_order)
         VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)
         ON CONFLICT(property_id, name_ar) DO NOTHING`
      )
      .run(propertyId, seed.nameAr, seed.kind, seed.dueDay, base, categoryId, seed.note, idx);
  }
}

export async function listItems(db: Db, propertyId: number): Promise<EssentialItemRow[]> {
  return (await db
    .prepare(
      `SELECT i.*, ec.name_ar AS category_name_ar, ec.section AS category_section
       FROM monthly_essential_items i
       LEFT JOIN expense_categories ec ON ec.id = i.category_id
       WHERE i.property_id = ? ORDER BY i.is_active DESC, i.sort_order ASC, i.id ASC`
    )
    .all(propertyId)) as EssentialItemRow[];
}

export async function getItemOrThrow(db: Db, propertyId: number, itemId: number): Promise<EssentialItemRow> {
  const row = (await db
    .prepare('SELECT * FROM monthly_essential_items WHERE id = ? AND property_id = ?')
    .get(itemId, propertyId)) as EssentialItemRow | undefined;
  if (!row) throw new AccountingError('NOT_FOUND', 'البند الأساسي غير موجود', 404);
  return row;
}

export async function getEntryOrThrow(db: Db, propertyId: number, entryId: number): Promise<EssentialEntryRow> {
  const row = (await db
    .prepare('SELECT * FROM monthly_essential_entries WHERE id = ? AND property_id = ?')
    .get(entryId, propertyId)) as EssentialEntryRow | undefined;
  if (!row) throw new AccountingError('NOT_FOUND', 'سجل البند لهذا الشهر غير موجود', 404);
  row.due_date = dateOnly(row.due_date);
  return row;
}

type ItemInput = {
  nameAr?: unknown;
  kind?: unknown;
  expectedAmount?: unknown;
  dueDay?: unknown;
  currency?: unknown;
  categoryId?: unknown;
  department?: unknown;
  note?: unknown;
  isActive?: unknown;
};

async function validateItemInput(
  db: Db,
  propertyId: number,
  input: ItemInput,
  current?: EssentialItemRow
): Promise<{
  nameAr: string; kind: EssentialKind; expectedAmount: number; dueDay: number;
  currency: string; categoryId: number | null; department: string; note: string; isActive: boolean;
}> {
  const nameAr = String(input.nameAr ?? current?.name_ar ?? '').trim();
  if (!nameAr || nameAr.length > 120) {
    throw new AccountingError('NAME_REQUIRED', 'اسم البند مطلوب (بحد أقصى 120 حرف)', 400);
  }
  const kind = String(input.kind ?? current?.kind ?? 'GENERAL').toUpperCase() as EssentialKind;
  if (!KINDS.includes(kind)) {
    throw new AccountingError('INVALID_KIND', 'نوع البند يجب أن يكون عادي أو كهرباء أو مرتبات', 400);
  }
  const expectedAmount = parseStrictMoney(input.expectedAmount ?? current?.expected_amount ?? 0, { allowZero: true });
  if (expectedAmount === null || expectedAmount > ESSENTIAL_MAX_AMOUNT) {
    throw new AccountingError('INVALID_AMOUNT', 'المبلغ المتوقع يجب أن يكون رقمًا صفرًا أو أكثر وبالقرش بالضبط', 400);
  }
  const dueDay = Number(input.dueDay ?? current?.due_day ?? 1);
  if (!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31) {
    throw new AccountingError('INVALID_DAY', 'يوم الاستحقاق يجب أن يكون بين 1 و 31', 400);
  }
  const currency = String(input.currency ?? current?.currency ?? (await getBaseCurrency(db, propertyId))).trim().toUpperCase();
  const active = await getActiveCurrencies(db, propertyId);
  if (!active.includes(currency)) {
    throw new AccountingError('INVALID_CURRENCY', `العملة ${currency} غير مفعلة في الفندق — العملات المفعلة: ${active.join('، ')}`, 400);
  }
  let categoryId: number | null = current?.category_id ?? null;
  if (input.categoryId !== undefined) {
    categoryId = input.categoryId === null || input.categoryId === '' ? null : Number(input.categoryId);
    if (categoryId !== null) {
      const cat = await db
        .prepare('SELECT id FROM expense_categories WHERE id = ? AND property_id = ? AND is_active = true')
        .get(categoryId, propertyId) as { id: number } | undefined;
      if (!cat) throw new AccountingError('CATEGORY_NOT_FOUND', 'فئة المصروف غير موجودة أو غير مفعلة', 404);
    }
  }
  const department = String(input.department ?? current?.department ?? '').trim().slice(0, 80);
  const note = String(input.note ?? current?.note ?? '').trim().slice(0, 500);
  const isActive = input.isActive !== undefined ? Boolean(input.isActive) : current ? Boolean(current.is_active) : true;
  return { nameAr, kind, expectedAmount, dueDay, currency, categoryId, department, note, isActive };
}

export async function createItem(db: Db, propertyId: number, user: AuthUser, input: ItemInput): Promise<EssentialItemRow> {
  const v = await validateItemInput(db, propertyId, input);
  const dup = await db
    .prepare('SELECT id FROM monthly_essential_items WHERE property_id = ? AND name_ar = ?')
    .get(propertyId, v.nameAr) as { id: number } | undefined;
  if (dup) throw new AccountingError('DUPLICATE_ITEM', `يوجد بند باسم «${v.nameAr}» بالفعل — عدّله بدل إنشاء نسخة ثانية`, 409);
  const maxRow = await db
    .prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM monthly_essential_items WHERE property_id = ?')
    .get(propertyId) as { m: number };
  const ins = await db
    .prepare(
      `INSERT INTO monthly_essential_items
         (property_id, name_ar, kind, expected_amount, due_day, currency, category_id, department, note, is_active, sort_order, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(propertyId, v.nameAr, v.kind, v.expectedAmount, v.dueDay, v.currency, v.categoryId, v.department, v.note, v.isActive, Number(maxRow.m) + 1, user.id);
  const item = await getItemOrThrow(db, propertyId, Number(ins.lastInsertRowid));
  await writeArabicAuditLog(db, {
    propertyId, userId: user.id, username: user.username,
    action: 'MONTHLY_ESSENTIAL_ITEM_CREATED', entityType: 'MONTHLY_ESSENTIAL_ITEM', entityId: item.id,
    entityLabel: item.name_ar,
    messageAr: `أضاف بندًا أساسيًا شهريًا «${item.name_ar}» — متوقع ${v.expectedAmount} ${v.currency} — استحقاق يوم ${v.dueDay}`,
    after: { itemId: item.id, kind: v.kind, expectedAmount: v.expectedAmount, currency: v.currency, dueDay: v.dueDay }
  });
  return item;
}

export async function updateItem(
  db: Db, propertyId: number, user: AuthUser, itemId: number, input: ItemInput
): Promise<EssentialItemRow> {
  const current = await getItemOrThrow(db, propertyId, itemId);
  const v = await validateItemInput(db, propertyId, input, current);
  if (v.nameAr !== current.name_ar) {
    const dup = await db
      .prepare('SELECT id FROM monthly_essential_items WHERE property_id = ? AND name_ar = ? AND id != ?')
      .get(propertyId, v.nameAr, itemId) as { id: number } | undefined;
    if (dup) throw new AccountingError('DUPLICATE_ITEM', `يوجد بند آخر باسم «${v.nameAr}» بالفعل`, 409);
  }
  await db
    .prepare(
      `UPDATE monthly_essential_items
       SET name_ar = ?, kind = ?, expected_amount = ?, due_day = ?, currency = ?, category_id = ?,
           department = ?, note = ?, is_active = ?, updated_at = ?
       WHERE id = ? AND property_id = ?`
    )
    .run(v.nameAr, v.kind, v.expectedAmount, v.dueDay, v.currency, v.categoryId, v.department, v.note, v.isActive, new Date().toISOString(), itemId, propertyId);
  // NOTE: existing month entries keep their copied expected/due —
  // the edit applies from the next month opened, never backwards.
  await writeArabicAuditLog(db, {
    propertyId, userId: user.id, username: user.username,
    action: v.isActive === Boolean(current.is_active) ? 'MONTHLY_ESSENTIAL_ITEM_UPDATED' : 'MONTHLY_ESSENTIAL_ITEM_TOGGLED',
    entityType: 'MONTHLY_ESSENTIAL_ITEM', entityId: itemId, entityLabel: v.nameAr,
    messageAr: v.isActive === Boolean(current.is_active)
      ? `عدّل البند الأساسي «${v.nameAr}» — متوقع ${v.expectedAmount} ${v.currency} — استحقاق يوم ${v.dueDay} (يُطبق من الشهر الجديد، الشهور السابقة لا تتغير)`
      : `${v.isActive ? 'فعّل' : 'أوقف'} البند الأساسي «${v.nameAr}»`,
    before: { expectedAmount: roundMoney(current.expected_amount), dueDay: current.due_day, isActive: Boolean(current.is_active) },
    after: { expectedAmount: v.expectedAmount, dueDay: v.dueDay, isActive: v.isActive }
  });
  return getItemOrThrow(db, propertyId, itemId);
}

/**
 * Open a month: create one entry per ACTIVE item that has none yet
 * (rollover). Existing entries are never touched. Returns how many
 * were created.
 */
export async function ensureMonthEntries(db: Db, propertyId: number, month: string): Promise<number> {
  if (!isValidMonth(month)) {
    throw new AccountingError('VALIDATION_ERROR', 'الشهر غير صحيح — الصيغة YYYY-MM', 400);
  }
  await ensureSeedItems(db, propertyId);
  const items = (await db
    .prepare('SELECT * FROM monthly_essential_items WHERE property_id = ? AND is_active = true ORDER BY sort_order ASC, id ASC')
    .all(propertyId)) as EssentialItemRow[];
  // QA30 (perf): opening an already-open month used to fire one
  // INSERT ... ON CONFLICT per item on every GET. Check what exists
  // first — steady state is one SELECT, inserts only for the missing.
  const existing = (await db
    .prepare('SELECT item_id FROM monthly_essential_entries WHERE property_id = ? AND month = ?')
    .all(propertyId, month)) as Array<{ item_id: number }>;
  const existingIds = new Set(existing.map((r) => Number(r.item_id)));
  let created = 0;
  for (const item of items) {
    if (existingIds.has(Number(item.id))) continue;
    const ins = await db
      .prepare(
        `INSERT INTO monthly_essential_entries
           (property_id, item_id, month, expected_amount, due_date)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(property_id, item_id, month) DO NOTHING`
      )
      .run(propertyId, item.id, month, roundMoney(item.expected_amount), dueDateFor(month, item.due_day));
    if (Number(ins.changes) === 1) created += 1;
  }
  return created;
}

type PayrollLink = {
  runId: number;
  voucherNumber: string;
  status: string;
  netTotal: number;
  paid: number;
};

/** The month's payroll run that owns salary money (approved or paid). */
async function payrollForMonth(db: Db, propertyId: number, month: string): Promise<PayrollLink | null> {
  const run = await db
    .prepare(
      `SELECT id, voucher_number, status, net_total FROM payroll_runs
       WHERE property_id = ? AND period_month = ? AND status IN ('APPROVED','PAID')
       ORDER BY id DESC LIMIT 1`
    )
    .get(propertyId, month) as { id: number; voucher_number: string; status: string; net_total: number } | undefined;
  if (!run) return null;
  const netTotal = roundMoney(run.net_total);
  return {
    runId: run.id,
    voucherNumber: run.voucher_number,
    status: run.status,
    netTotal,
    paid: run.status === 'PAID' ? netTotal : 0
  };
}

export type EssentialEntryView = {
  entryId: number;
  itemId: number;
  nameAr: string;
  kind: EssentialKind;
  currency: string;
  department: string;
  note: string;
  categoryId: number | null;
  categoryNameAr: string | null;
  month: string;
  dueDate: string;
  expectedAmount: number;
  actualAmount: number | null;
  /** actual − expected when the real bill is known (electricity). */
  difference: number | null;
  /** What is owed this month: actual if known, else expected
   *  (payroll: the approved run's net total when a run exists). */
  dueAmount: number;
  paidAmount: number;
  /** Recorded but awaiting manager approval — never counts as paid. */
  pendingAmount: number;
  remainingAmount: number;
  status: EssentialStatus;
  statusAr: string;
  daysToDue: number;
  dueSoon: boolean;
  overdue: boolean;
  payroll: PayrollLink | null;
  payments: Array<{
    id: number; expenseId: number; voucherNumber: string; amount: number;
    containerId: number; containerNameAr: string; expenseStatus: string;
    status: string; createdAt: string;
  }>;
};

const STATUS_AR: Record<EssentialStatus, string> = {
  UPCOMING: 'قادم',
  DUE: 'مستحق',
  OVERDUE: 'متأخر',
  PARTIAL: 'مدفوع جزئيًا',
  PAID: 'مدفوع',
  NOT_SET: 'لم يُدخل المبلغ بعد'
};

export function entryStatus(dueAmount: number, paidAmount: number, dueDate: string, today: string): EssentialStatus {
  // A zero amount means Muhammad has not entered it yet — never a
  // false overdue alarm with nothing remaining.
  if (dueAmount <= 0 && paidAmount <= 0) return 'NOT_SET';
  if (dueAmount > 0 && paidAmount >= dueAmount) return 'PAID';
  if (paidAmount > 0) return 'PARTIAL';
  if (dueDate < today) return 'OVERDUE';
  if (dueDate === today) return 'DUE';
  return 'UPCOMING';
}

/** Full month view: entries + derived paid/remaining/status + totals. */
export async function getMonthView(db: Db, propertyId: number, month: string, today = formatDateISO(), opts: { includeLiquidity?: boolean } = {}) {
  if (!isValidMonth(month)) {
    throw new AccountingError('VALIDATION_ERROR', 'الشهر غير صحيح — الصيغة YYYY-MM', 400);
  }
  const base = await getBaseCurrency(db, propertyId);
  const rows = (await db
    .prepare(
      `SELECT e.*, i.name_ar, i.kind, i.currency, i.department, i.note AS item_note,
              i.category_id, ec.name_ar AS category_name_ar
       FROM monthly_essential_entries e
       JOIN monthly_essential_items i ON i.id = e.item_id
       LEFT JOIN expense_categories ec ON ec.id = i.category_id
       WHERE e.property_id = ? AND e.month = ?
       ORDER BY e.due_date ASC, i.sort_order ASC, e.id ASC`
    )
    .all(propertyId, month)) as Array<
    EssentialEntryRow & {
      name_ar: string; kind: EssentialKind; currency: string; department: string;
      item_note: string; category_id: number | null; category_name_ar: string | null;
    }
  >;

  const payroll = await payrollForMonth(db, propertyId, month);
  const entries: EssentialEntryView[] = [];

  // QA30 (perf): payments were one query PER entry (N+1 — the month
  // GET fired ~126 statements at 40 items, the year report ~999).
  // One grouped pass for the whole month, same rows, same order.
  type PayRow = {
    id: number; entry_id: number; expense_id: number; amount: number; container_id: number;
    status: string; created_at: string; voucher_number: string; expense_status: string;
    container_name_ar: string;
  };
  const paymentsByEntry = new Map<number, PayRow[]>();
  if (rows.length > 0) {
    const ph = rows.map(() => '?').join(',');
    const allPayRows = (await db
      .prepare(
        `SELECT p.id, p.entry_id, p.expense_id, p.amount, p.container_id, p.status, p.created_at,
                ex.voucher_number, ex.status AS expense_status, cc.name_ar AS container_name_ar
         FROM monthly_essential_payments p
         JOIN expenses ex ON ex.id = p.expense_id
         JOIN cash_containers cc ON cc.id = p.container_id
         WHERE p.property_id = ? AND p.entry_id IN (${ph})
         ORDER BY p.id ASC`
      )
      .all(propertyId, ...rows.map((r) => r.id))) as PayRow[];
    for (const p of allPayRows) {
      const list = paymentsByEntry.get(Number(p.entry_id)) ?? [];
      list.push(p);
      paymentsByEntry.set(Number(p.entry_id), list);
    }
  }

  for (const row of rows) {
    const dueDate = dateOnly(row.due_date);
    const expected = roundMoney(row.expected_amount);
    const actual = row.actual_amount === null || row.actual_amount === undefined ? null : roundMoney(row.actual_amount);
    const isPayroll = row.kind === 'PAYROLL';
    const link = isPayroll ? payroll : null;

    const payRows = paymentsByEntry.get(Number(row.id)) ?? [];

    // Paid is derived from the linked expense: APPROVED only.
    // Pending approvals show separately; rejected/reversed vanish.
    let paid = 0;
    let pending = 0;
    for (const p of payRows) {
      if (p.status !== 'PAID') continue;
      if (p.expense_status === 'APPROVED') paid = roundMoney(paid + Number(p.amount));
      else if (p.expense_status === 'PENDING_APPROVAL') pending = roundMoney(pending + Number(p.amount));
    }

    let dueAmount = actual !== null ? actual : expected;
    if (isPayroll && link) {
      // The approved run IS the salary obligation — no duplicate
      // expense, and its PAID state is the paid amount.
      dueAmount = link.netTotal;
      paid = link.paid;
      pending = 0;
      if (row.payroll_run_id !== link.runId) {
        await db.prepare('UPDATE monthly_essential_entries SET payroll_run_id = ? WHERE id = ?').run(link.runId, row.id);
      }
    }
    const remaining = roundMoney(Math.max(0, dueAmount - paid));
    const status = entryStatus(dueAmount, paid, dueDate, today);
    const daysToDue = daysBetween(today, dueDate);
    entries.push({
      entryId: row.id,
      itemId: row.item_id,
      nameAr: row.name_ar,
      kind: row.kind,
      currency: row.currency,
      department: row.department || '',
      note: row.note || row.item_note || '',
      categoryId: row.category_id,
      categoryNameAr: row.category_name_ar,
      month,
      dueDate,
      expectedAmount: expected,
      actualAmount: actual,
      difference: actual !== null ? roundMoney(actual - expected) : null,
      dueAmount,
      paidAmount: paid,
      pendingAmount: pending,
      remainingAmount: remaining,
      status,
      statusAr: STATUS_AR[status],
      daysToDue,
      dueSoon: status !== 'PAID' && status !== 'NOT_SET' && daysToDue >= 0 && daysToDue <= DUE_SOON_DAYS,
      overdue: status === 'OVERDUE' || (status === 'PARTIAL' && dueDate < today),
      payroll: link,
      payments: payRows.map((p) => ({
        id: p.id,
        expenseId: p.expense_id,
        voucherNumber: p.voucher_number,
        amount: roundMoney(p.amount),
        containerId: p.container_id,
        containerNameAr: p.container_name_ar,
        expenseStatus: p.expense_status,
        status: p.status,
        createdAt: String(p.created_at)
      }))
    });
  }

  // Totals per currency — never add currencies 1:1. Headline = base.
  const byCurrency = new Map<string, { currency: string; totalDue: number; totalPaid: number; totalRemaining: number; totalExpected: number }>();
  for (const e of entries) {
    const t = byCurrency.get(e.currency) ?? { currency: e.currency, totalDue: 0, totalPaid: 0, totalRemaining: 0, totalExpected: 0 };
    t.totalDue = roundMoney(t.totalDue + e.dueAmount);
    t.totalPaid = roundMoney(t.totalPaid + e.paidAmount);
    t.totalRemaining = roundMoney(t.totalRemaining + e.remainingAmount);
    t.totalExpected = roundMoney(t.totalExpected + e.expectedAmount);
    byCurrency.set(e.currency, t);
  }
  const headline = byCurrency.get(base) ?? { currency: base, totalDue: 0, totalPaid: 0, totalRemaining: 0, totalExpected: 0 };

  // Confirmed liquidity comparison (manager-only surface): the same
  // container-portion total the Cash page uses — no second formula.
  // The year report only needs totals — skip the liquidity walk there.
  const liquidity = opts.includeLiquidity === false
    ? { grandTotalBase: 0, fxUnconvertedCurrencies: [] as string[] }
    : await getLiquidityDistribution(db, propertyId);
  const confirmedLiquidity = liquidity.grandTotalBase;

  return {
    month,
    baseCurrency: base,
    entries,
    totals: headline,
    totalsByCurrency: [...byCurrency.values()],
    alerts: {
      overdue: entries.filter((e) => e.overdue).map((e) => ({ entryId: e.entryId, nameAr: e.nameAr, dueDate: e.dueDate, remainingAmount: e.remainingAmount, currency: e.currency })),
      dueSoon: entries.filter((e) => e.dueSoon).map((e) => ({ entryId: e.entryId, nameAr: e.nameAr, dueDate: e.dueDate, remainingAmount: e.remainingAmount, currency: e.currency, daysToDue: e.daysToDue }))
    },
    liquidity: {
      confirmedLiquidity,
      currency: base,
      remainingAfterEssentials: roundMoney(confirmedLiquidity - headline.totalRemaining),
      coversRemaining: headline.totalRemaining > 0 && confirmedLiquidity >= headline.totalRemaining,
      fxUnconvertedCurrencies: liquidity.fxUnconvertedCurrencies
    }
  };
}

/** Set/clear the real bill amount on one month entry (electricity). */
export async function setEntryActual(
  db: Db, propertyId: number, user: AuthUser, entryId: number,
  input: { actualAmount?: unknown; note?: unknown }
): Promise<void> {
  const entry = await getEntryOrThrow(db, propertyId, entryId);
  const item = await getItemOrThrow(db, propertyId, entry.item_id);
  if (item.kind === 'PAYROLL') {
    throw new AccountingError('PAYROLL_FROM_RUN', 'المرتبات بتتاخد من مسير رواتب الشهر المعتمد — لا يُعدَّل مبلغها من هنا', 409);
  }
  let actual: number | null = entry.actual_amount === null ? null : roundMoney(entry.actual_amount);
  if (input.actualAmount !== undefined) {
    if (input.actualAmount === null || input.actualAmount === '') {
      actual = null;
    } else {
      const parsed = parseStrictMoney(input.actualAmount, { allowZero: true });
      if (parsed === null || parsed > ESSENTIAL_MAX_AMOUNT) {
        throw new AccountingError('INVALID_AMOUNT', 'المبلغ الفعلي يجب أن يكون رقمًا صفرًا أو أكثر وبالقرش بالضبط', 400);
      }
      actual = parsed;
    }
  }
  const note = input.note !== undefined ? String(input.note || '').trim().slice(0, 500) : entry.note;
  await db
    .prepare('UPDATE monthly_essential_entries SET actual_amount = ?, note = ?, updated_at = ? WHERE id = ? AND property_id = ?')
    .run(actual, note, new Date().toISOString(), entryId, propertyId);
  const expected = roundMoney(entry.expected_amount);
  await writeArabicAuditLog(db, {
    propertyId, userId: user.id, username: user.username,
    action: 'MONTHLY_ESSENTIAL_ACTUAL_SET', entityType: 'MONTHLY_ESSENTIAL_ENTRY', entityId: entryId,
    entityLabel: `${item.name_ar} — ${entry.month}`,
    messageAr: actual === null
      ? `مسح المبلغ الفعلي لبند «${item.name_ar}» شهر ${entry.month} — رجع للتقديري ${expected} ${item.currency}`
      : `سجّل المبلغ الفعلي لبند «${item.name_ar}» شهر ${entry.month}: ${actual} ${item.currency} (التقديري كان ${expected} — الفرق ${roundMoney(actual - expected)})`,
    before: { actualAmount: entry.actual_amount },
    after: { actualAmount: actual, expectedAmount: expected, difference: actual === null ? null : roundMoney(actual - expected) }
  });
}

/** Simple month/year report: due vs paid per month (base currency). */
export async function getReport(db: Db, propertyId: number, year: number) {
  const base = await getBaseCurrency(db, propertyId);
  const months: Array<{ month: string; totalDue: number; totalPaid: number; totalRemaining: number }> = [];
  for (let m = 1; m <= 12; m++) {
    const month = `${year}-${String(m).padStart(2, '0')}`;
    const exists = await db
      .prepare('SELECT COUNT(*) AS n FROM monthly_essential_entries WHERE property_id = ? AND month = ?')
      .get(propertyId, month) as { n: number };
    if (Number(exists.n) === 0) continue;
    const view = await getMonthView(db, propertyId, month, formatDateISO(), { includeLiquidity: false });
    months.push({
      month,
      totalDue: view.totals.totalDue,
      totalPaid: view.totals.totalPaid,
      totalRemaining: view.totals.totalRemaining
    });
  }
  return {
    year,
    baseCurrency: base,
    months,
    yearTotals: {
      totalDue: roundMoney(months.reduce((s, x) => s + x.totalDue, 0)),
      totalPaid: roundMoney(months.reduce((s, x) => s + x.totalPaid, 0)),
      totalRemaining: roundMoney(months.reduce((s, x) => s + x.totalRemaining, 0))
    }
  };
}
