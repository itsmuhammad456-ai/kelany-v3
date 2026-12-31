import { formatDateISO, roundMoney, toMinorUnits } from '../utils/crypto.ts';
import { isPostgres, withTransaction } from '../db/database.ts';
import { lockFiscalExclusive, lockFiscalShared } from '../db/dayLockGuard.ts';
import type { Db } from '../db/database.ts';
import { writeAuditLog } from '../middleware/auth.ts';
import { getBaseCurrency, getStoredRate, sumInBaseCurrency } from './fxService.ts';

export class AccountingError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface JournalLineInput {
  accountId: number;
  costCenterId?: number | null;
  debit: number;
  credit: number;
  description?: string;
  partyType?: string;
  partyId?: number | null;
}

export async function getAccountIdByRole(db: Db, propertyId: number, systemRole: string): Promise<number> {
  const row = await db
    .prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND system_role = ? AND is_active = true LIMIT 1')
    .get(propertyId, systemRole) as { id: number } | undefined;
  if (!row) {
    throw new AccountingError('ACCOUNT_MISSING', `حساب نظام مفقود في دليل الحسابات (${systemRole}) — راجع إعداد الدليل قبل الترحيل`, 500);
  }
  return row.id;
}

/**
 * Business "today" in the property timezone (QA 2026-12-27): journal
 * entry dates used formatDateISO() = the UTC day, so anything posted
 * 00:00–02:00 Cairo on Jan 1 was dated Dec 31 — into the just-closed
 * December period (refused, or December revenue/expense if still
 * open). Every "today" journal date now resolves here.
 */
export async function propertyToday(db: Db, propertyId: number, now: Date = new Date()): Promise<string> {
  const prop = await db.prepare('SELECT timezone FROM properties WHERE id = ?').get(propertyId) as
    | { timezone: string }
    | undefined;
  const timezone = prop?.timezone || 'Africa/Cairo';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function isRealEntryDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return false;
  const y = Number(m[1]);
  if (y < 2000 || y > 2100) return false;
  const d = new Date(Date.UTC(y, Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === y && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

/**
 * Fiscal periods for a year, created idempotently (QA 2026-12-27):
 * only the seed year ever existed, so on Jan 1 the new year had NO
 * monthly periods — January could never be closed and its profit
 * never distributed, with no UI or route to create them. Ensuring is
 * safe anywhere: ON CONFLICT DO NOTHING on the
 * (property, start, end) unique key, existing CLOSED rows untouched.
 */
export async function ensureFiscalYearPeriods(db: Db, propertyId: number, year: number): Promise<void> {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return;
  // Fast path: December's row proves the year was ensured (this runs
  // on every journal posting — one indexed select, not 13 inserts).
  const existing = await db
    .prepare('SELECT id FROM fiscal_periods WHERE property_id = ? AND period_name = ? LIMIT 1')
    .get(propertyId, `${year}-12`);
  if (existing) return;
  const ins = db.prepare(
    `INSERT INTO fiscal_periods (property_id, period_name, start_date, end_date, status)
     VALUES (?, ?, ?, ?, 'OPEN') ON CONFLICT DO NOTHING`
  );
  await ins.run(propertyId, `FY ${year}`, `${year}-01-01`, `${year}-12-31`);
  for (let m = 1; m <= 12; m++) {
    const mm = String(m).padStart(2, '0');
    const lastDay = new Date(Date.UTC(year, m, 0)).getUTCDate();
    await ins.run(propertyId, `${year}-${mm}`, `${year}-${mm}-01`, `${year}-${mm}-${String(lastDay).padStart(2, '0')}`);
  }
}

/** Ensure the Cairo current + next year so January is closable before its first journal. */
export async function ensureCurrentFiscalYears(db: Db, propertyId: number): Promise<void> {
  const year = Number((await propertyToday(db, propertyId)).slice(0, 4));
  await ensureFiscalYearPeriods(db, propertyId, year);
  await ensureFiscalYearPeriods(db, propertyId, year + 1);
}

export async function assertOpenFiscalPeriod(db: Db, propertyId: number, entryDate: string): Promise<void> {
  if (!isRealEntryDate(entryDate)) {
    throw new AccountingError('VALIDATION_ERROR', 'تاريخ القيد لازم يكون يومًا حقيقيًا بصيغة YYYY-MM-DD', 400);
  }
  // First journal of a new year creates that year's periods (above).
  await ensureFiscalYearPeriods(db, propertyId, Number(entryDate.slice(0, 4)));
  // A CLOSED period locks its own span AND everything before it
  // (QA 2026-12-27, same rule as the night audit): closing December
  // while November was still open used to leave November writable —
  // a backdated November journal then rewrote the closed year's
  // opening balances with no trace in December's snapshot. The
  // correction path is reopen (latest first) or a reversal dated in
  // an open period.
  const closed = await db
    .prepare(
      `SELECT id, period_name, end_date FROM fiscal_periods
       WHERE property_id = ? AND end_date >= ? AND status = 'CLOSED'
       ORDER BY end_date ASC LIMIT 1`
    )
    .get(propertyId, entryDate) as { id: number; period_name: string; end_date: string } | undefined;

  if (closed) {
    throw new AccountingError(
      'PERIOD_CLOSED',
      `الفترة المحاسبية ${closed.period_name} مقفلة وتقفل كل ما قبلها — لا يمكن ترحيل قيد بتاريخ ${entryDate}. التصحيح بعكس العملية بتاريخ في فترة مفتوحة، أو يعيد المدير فتح الفترة بسبب موثّق`,
      409
    );
  }
}

export async function nextSequenceNumber(db: Db, table: string, col: string, prefix: string, propertyId: number, yearOverride?: number): Promise<string> {
  // Atomic counter (migration 063, track E stress 2026-12-23).
  // The old SELECT-all + MAX+1 in JS had no lock: on Postgres
  // concurrent transactions cannot see each other's uncommitted
  // rows, so concurrent bookings/payments/approvals all computed
  // the SAME number and died on the UNIQUE constraint (23505) —
  // 46 of 50 concurrent bookings failed. Now one counter row per
  // (property, table.column.prefix.year) is incremented with a
  // single atomic upsert on both backends. The counter initialises
  // lazily from the existing MAX on first use (two racers on first
  // use: one inserts base+1, the other conflicts and increments —
  // still distinct). Inside a transaction the increment rolls back
  // with it, so a failed document never burns its number.
  // QA 2026-12-27: a journal dated Jan 1 (Cairo) posted in the first
  // UTC hours of the year took a previous-year JE number; callers
  // with a document date pass its year so numbering follows the
  // document, not the server clock. Default is the Cairo year
  // (formatDateISO is Cairo), never the server/UTC year.
  const year = yearOverride && Number.isInteger(yearOverride) ? yearOverride : Number(formatDateISO().slice(0, 4));
  const seqKey = `${table}.${col}.${prefix}.${year}`;
  const existing = await db
    .prepare('SELECT last_seq FROM doc_sequences WHERE property_id = ? AND seq_key = ?')
    .get(propertyId, seqKey) as { last_seq: number } | undefined;
  let base = 0;
  if (!existing) {
    const like = `${prefix}-${year}-%`;
    const rows = await db
      .prepare(`SELECT ${col} AS c FROM ${table} WHERE property_id = ? AND ${col} LIKE ?`)
      .all(propertyId, like) as Array<{ c: string }>;
    for (const r of rows) {
      const tail = String(r.c || '').split('-').pop() || '';
      const n = parseInt(tail, 10);
      if (Number.isFinite(n) && n > base) base = n;
    }
  }
  const row = await db
    .prepare(
      `INSERT INTO doc_sequences (property_id, seq_key, last_seq) VALUES (?, ?, ?)
       ON CONFLICT(property_id, seq_key) DO UPDATE SET last_seq = doc_sequences.last_seq + 1
       RETURNING last_seq`
    )
    .get(propertyId, seqKey, base + 1) as { last_seq: number };
  const seq = Number(row.last_seq);
  return `${prefix}-${year}-${String(seq).padStart(4, '0')}`;
}

export async function postJournalEntry(
  db: Db,
  params: {
    propertyId: number;
    entryDate?: string;
    sourceModule: string;
    sourceId?: string | number;
    referenceNumber?: string;
    description: string;
    isManual?: boolean;
    reversalOfEntryId?: number | null;
    createdBy: number;
    approvedBy?: number | null;
    approvalRequestId?: number | null;
    // G4: manual journals are created DRAFT and only become POSTED when
    // a different user approves them (postDraftJournalEntry). A DRAFT
    // entry is balanced and stored with its lines, but the trial
    // balance / statements only ever count POSTED and REVERSED entries,
    // so a draft can never move money before approval.
    status?: 'DRAFT' | 'POSTED';
    /** Internal: caller already holds the fiscal exclusive lock (period close). */
    skipFiscalLock?: boolean;
    lines: JournalLineInput[];
  }
): Promise<{ id: number; entryNumber: string; totalDebit: number; totalCredit: number; status: string }> {
  const entryDate = params.entryDate || (await propertyToday(db, params.propertyId));
  if (!isRealEntryDate(entryDate)) {
    throw new AccountingError('VALIDATION_ERROR', 'تاريخ القيد لازم يكون يومًا حقيقيًا بصيغة YYYY-MM-DD', 400);
  }

  if (!params.lines || params.lines.length < 2) {
    throw new AccountingError('INVALID_JOURNAL', 'القيد المحاسبي لازم يحتوي على سطرين على الأقل (مدين ودائن)');
  }

  let debitMinor = 0;
  let creditMinor = 0;

  for (const line of params.lines) {
    const d = roundMoney(Number(line.debit || 0));
    const c = roundMoney(Number(line.credit || 0));
    // QA 2026-12-25: NaN slipped every comparison below (d<0, d>0,
    // d===0 all false) and Infinity "balanced" against itself
    // (Infinity === Infinity), posting a journal with an infinite /
    // NULL total. The ledger refuses non-finite money at the root,
    // whatever surface produced it.
    if (!Number.isFinite(d) || !Number.isFinite(c)) {
      throw new AccountingError('INVALID_JOURNAL', 'قيمة القيد غير صحيحة — المبلغ يجب أن يكون رقمًا محدودًا بالقرش');
    }
    if (d < 0 || c < 0) {
      throw new AccountingError('NEGATIVE_AMOUNT', 'مدين أو دائن سطر القيد لا يمكن أن يكون سالبًا — راجع اتجاه السطر');
    }
    if ((d > 0 && c > 0) || (d === 0 && c === 0)) {
      throw new AccountingError('INVALID_LINE', 'كل سطر في القيد لازم يكون مدينًا أو دائنًا فقط بمبلغ أكبر من صفر');
    }
    const acc = await db
      .prepare('SELECT id, is_postable, is_active FROM chart_of_accounts WHERE id = ? AND property_id = ?')
      .get(line.accountId, params.propertyId) as { id: number; is_postable: number; is_active: number } | undefined;
    if (!acc || !acc.is_active) {
      throw new AccountingError('INVALID_ACCOUNT', `الحساب رقم ${line.accountId} غير موجود أو غير نشط — لا يمكن الترحيل عليه`);
    }
    if (!acc.is_postable) {
      throw new AccountingError('NON_POSTABLE_ACCOUNT', `الحساب رقم ${line.accountId} حساب رئيسي لا يُرحَّل عليه مباشرة — اختر حسابًا فرعيًا`);
    }
    debitMinor += toMinorUnits(d);
    creditMinor += toMinorUnits(c);
  }

  if (!Number.isSafeInteger(debitMinor) || !Number.isSafeInteger(creditMinor)) {
    throw new AccountingError('INVALID_JOURNAL', 'قيمة القيد أكبر من أن تُسجَّل بدقة القرش — راجع المبلغ والأصفار');
  }
  if (debitMinor === 0 || debitMinor !== creditMinor) {
    throw new AccountingError(
      'UNBALANCED_JOURNAL',
      `القيد المحاسبي غير متوازن: المدين ${debitMinor / 100} ≠ الدائن ${creditMinor / 100} — الفرق بالقرش لازم يكون صفرًا`
    );
  }

  const totalDebit = roundMoney(debitMinor / 100);
  const totalCredit = roundMoney(creditMinor / 100);
  const status = params.status === 'DRAFT' ? 'DRAFT' : 'POSTED';
  // A draft has NO approver yet — never default approved_by to the
  // creator (that was the G4 self-approval hole). A posted entry keeps
  // the old default (approved_by = created_by when not given).
  const approvedBy = status === 'DRAFT' ? null : (params.approvedBy ?? params.createdBy);
  // P1-13: the header + its lines post atomically. withTransaction
  // nests via SAVEPOINT when a caller already opened a transaction,
  // so a mid-post failure can no longer leave a header with totals
  // and zero lines behind. QA 2026-12-27: the fiscal shared lock +
  // period re-check live INSIDE the transaction — a period close
  // (exclusive lock) can no longer commit between the check and the
  // insert, landing a journal inside a closed month.
  return await withTransaction(async () => {
    if (!params.skipFiscalLock) await lockFiscalShared(db, params.propertyId);
    await assertOpenFiscalPeriod(db, params.propertyId, entryDate);
    const entryNumber = await nextSequenceNumber(
      db, 'journal_entries', 'entry_number', 'JE', params.propertyId, Number(entryDate.slice(0, 4))
    );
    const res = await db
      .prepare(
        `INSERT INTO journal_entries (
          property_id, entry_number, entry_date, source_module, source_id, reference_number,
          description, status, is_manual, reversal_of_entry_id, total_debit, total_credit, created_by, approved_by, approval_request_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        params.propertyId,
        entryNumber,
        entryDate,
        params.sourceModule,
        params.sourceId !== undefined ? String(params.sourceId) : '',
        params.referenceNumber || '',
        params.description,
        status,
        params.isManual ? true : false,
        params.reversalOfEntryId ?? null,
        totalDebit,
        totalCredit,
        params.createdBy,
        approvedBy,
        params.approvalRequestId ?? null
      );

    const entryId = Number(res.lastInsertRowid);
    const insertLine = db.prepare(
      `INSERT INTO journal_lines (journal_entry_id, account_id, cost_center_id, debit, credit, description, party_type, party_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const l of params.lines) {
      await insertLine.run(
        entryId,
        l.accountId,
        l.costCenterId ?? null,
        roundMoney(Number(l.debit || 0)),
        roundMoney(Number(l.credit || 0)),
        l.description || params.description,
        l.partyType || '',
        l.partyId ?? null
      );
    }

    return { id: entryId, entryNumber, totalDebit, totalCredit, status };
  });
}

/**
 * Post a DRAFT manual journal: the approval moment (G4). Re-checks
 * the fiscal period (it may have closed since the draft was written),
 * re-verifies the stored lines still balance to the piastre, then
 * flips DRAFT → POSTED with the approver recorded. The draft's lines
 * are never re-inserted — the entry already exists; only its status
 * changes, so the entry number and the audit trail stay stable.
 */
export async function postDraftJournalEntry(
  db: Db,
  propertyId: number,
  entryId: number,
  approverId: number,
  approverUsername = ''
): Promise<{ id: number; entryNumber: string; totalDebit: number; totalCredit: number }> {
  const entry = await db
    .prepare('SELECT * FROM journal_entries WHERE id = ? AND property_id = ?')
    .get(entryId, propertyId) as
    | { id: number; entry_number: string; entry_date: string; status: string; total_debit: number; total_credit: number }
    | undefined;
  if (!entry) throw new AccountingError('NOT_FOUND', 'القيد المحاسبي غير موجود', 404);
  if (entry.status !== 'DRAFT') {
    throw new AccountingError('NOT_DRAFT', `القيد ${entry.entry_number} حالته ${entry.status} وليس مسودة — لا يمكن ترحيله من جديد`, 409);
  }
  await assertOpenFiscalPeriod(db, propertyId, entry.entry_date);
  const sums = await db
    .prepare('SELECT COALESCE(SUM(debit), 0) AS d, COALESCE(SUM(credit), 0) AS c FROM journal_lines WHERE journal_entry_id = ?')
    .get(entryId) as { d: number; c: number };
  if (toMinorUnits(roundMoney(sums.d)) !== toMinorUnits(roundMoney(sums.c)) || toMinorUnits(roundMoney(sums.d)) === 0) {
    throw new AccountingError('UNBALANCED_JOURNAL', `مسودة القيد ${entry.entry_number} لم تعد متوازنة بالقرش — رُفض الترحيل`, 400);
  }
  if (toMinorUnits(roundMoney(sums.d)) !== toMinorUnits(entry.total_debit)) {
    throw new AccountingError('JOURNAL_CHANGED', `إجمالي مسودة القيد ${entry.entry_number} تغيّر منذ إنشائها — رُفض الترحيل، راجع القيد أولًا`, 409);
  }

  return await withTransaction(async () => {
    await lockFiscalShared(db, propertyId);
    await assertOpenFiscalPeriod(db, propertyId, entry.entry_date);
    const upd = await db.prepare(`UPDATE journal_entries SET status = 'POSTED', approved_by = ? WHERE id = ? AND property_id = ? AND status = 'DRAFT'`).run(
      approverId,
      entryId,
      propertyId
    );
    if (upd.changes !== 1) {
      throw new AccountingError('NOT_DRAFT', `القيد ${entry.entry_number} لم يعد مسودة — تغيّرت حالته أثناء الترحيل`, 409);
    }
    await writeAuditLog(db, {
      propertyId,
      userId: approverId,
      username: approverUsername,
      action: 'MANUAL_JOURNAL_POSTED',
      entityType: 'JOURNAL_ENTRY',
      entityId: entryId,
      after: { entryNumber: entry.entry_number, totalDebit: entry.total_debit, totalCredit: entry.total_credit }
    });
    return { id: entry.id, entryNumber: entry.entry_number, totalDebit: entry.total_debit, totalCredit: entry.total_credit };
  });
}

/** Cost-center id by code (CC-ROOMS, CC-FB, …), null when unknown. */
export async function getCostCenterIdByCode(db: Db, propertyId: number, code: string): Promise<number | null> {
  const row = await db
    .prepare('SELECT id FROM cost_centers WHERE property_id = ? AND code = ? AND is_active = true')
    .get(propertyId, code) as { id: number } | undefined;
  return row ? Number(row.id) : null;
}

export async function reverseJournalEntry(
  db: Db,
  propertyId: number,
  entryId: number,
  userId: number,
  username: string,
  reason: string
) {
  if (!reason || reason.trim().length < 3) {
    throw new AccountingError('REASON_REQUIRED', 'سبب عكس القيد مطلوب — اكتب السبب أولاً');
  }
  // QA 2026-12-27: whole reversal in ONE transaction with the
  // original row locked (Postgres FOR UPDATE; SQLite serialises
  // writers) + a CAS claim below. Two concurrent reversals used to
  // both pass the status read and post two reversal entries —
  // the money moved twice. A failed claim now rolls the reversal
  // entry back with it instead of orphaning it.
  return await withTransaction(async () => {
  const lock = isPostgres() ? ' FOR UPDATE' : '';
  const orig = await db
    .prepare(`SELECT * FROM journal_entries WHERE id = ? AND property_id = ?${lock}`)
    .get(entryId, propertyId) as
    | {
        id: number;
        entry_number: string;
        entry_date: string;
        source_module: string;
        source_id: string;
        description: string;
        status: string;
        reversal_of_entry_id: number | null;
        reversed_by_entry_id: number | null;
      }
    | undefined;

  if (!orig) throw new AccountingError('NOT_FOUND', 'القيد المحاسبي غير موجود', 404);
  if (orig.status === 'DRAFT') {
    throw new AccountingError('JOURNAL_DRAFT', 'القيد المسودة لم يُرحَّل — لا يمكن عكسه', 409);
  }
  if (orig.status === 'REVERSED' || orig.reversed_by_entry_id) {
    throw new AccountingError('ALREADY_REVERSED', 'تم عكس هذا القيد بالفعل', 409);
  }
  if (orig.reversal_of_entry_id) {
    throw new AccountingError('REVERSAL_OF_REVERSAL', 'هذا القيد نفسه قيد عكس — لا يُعكس العكس؛ صحّح بقيد يدوي جديد باعتماد مدير آخر', 409);
  }
  // QA 2026-12-27: reversing a CLOSING journal directly reopened the
  // revenue/expense accounts in the GL while the period stayed
  // CLOSED and its distributable profit silently vanished. The only
  // correction path is reopening the period (reason, audited), then
  // a corrective entry, then re-closing.
  if (orig.source_module === 'CLOSING') {
    throw new AccountingError(
      'CLOSING_JOURNAL_LOCKED',
      `القيد ${orig.entry_number} قيد إقفال فترة محاسبية — لا يُعكس مباشرة. أعد فتح الفترة بسبب موثّق أولًا، ثم صحّح بقيد جديد وأعد الإقفال`,
      409
    );
  }

  const lines = await db
    .prepare('SELECT * FROM journal_lines WHERE journal_entry_id = ?')
    .all(entryId) as Array<{
    account_id: number;
    cost_center_id: number | null;
    debit: number;
    credit: number;
    description: string;
    party_type: string;
    party_id: number | null;
  }>;

  // Atomic (QA 2026-12-27): two concurrent reversals both passed the
  // status check and both posted mirror journals; the guarded update
  // inside the same transaction makes exactly one win and rolls the
  // loser's mirror back. The reversal is dated in the property
  // timezone — Jan 1 00:30 Cairo is January, not closed December.
  // (Merge QA27: single transaction — dept C's outer wrapper already
  // covers dept A's reversal body; no nested withTransaction.)
  // QA31 (SIM-10D year-end): a reversal must never predate its
  // original. Reversing a journal dated in the new year (Jan 2028)
  // after the Dec 2027 close dated the mirror at real "today"
  // (Dec 2026), which the closed period rightly locked — the
  // correction path the lock message itself promises was impossible.
  // Date the mirror at max(today, original date): past journals keep
  // today's date, future-dated ones reverse on their own date.
  const today = await propertyToday(db, propertyId);
  const rev = await postJournalEntry(db, {
    propertyId,
    entryDate: orig.entry_date > today ? orig.entry_date : today,
    sourceModule: orig.source_module,
    sourceId: orig.source_id,
    referenceNumber: `REV-${orig.entry_number}`,
    description: `عكس قيد ${orig.entry_number}: ${reason}`,
    isManual: true,
    reversalOfEntryId: orig.id,
    createdBy: userId,
    approvedBy: userId,
    lines: lines.map((l) => ({
      accountId: l.account_id,
      costCenterId: l.cost_center_id,
      debit: l.credit,
      credit: l.debit,
      description: `عكس: ${l.description}`,
      partyType: l.party_type,
      partyId: l.party_id
    }))
  });

  const updRev = await db.prepare(
    `UPDATE journal_entries SET status = 'REVERSED', reversed_by_entry_id = ?
     WHERE id = ? AND property_id = ? AND status = 'POSTED' AND reversed_by_entry_id IS NULL`
  ).run(rev.id, orig.id, propertyId);
  if (updRev.changes !== 1) {
    throw new AccountingError('ALREADY_REVERSED', 'تم عكس هذا القيد بالفعل من عملية متزامنة — لم يُرحَّل عكس ثانٍ', 409);
  }

  await writeAuditLog(db, {
    propertyId,
    userId,
    username,
    action: 'JOURNAL_REVERSED',
    entityType: 'JOURNAL_ENTRY',
    entityId: orig.id,
    reason,
    after: { reversedByEntryId: rev.id, reversalEntryNumber: rev.entryNumber }
  });

  return rev;
  });
}

/**
 * Guard for cash postings whose amount is in the hotel base currency
 * (POS sales, laundry/tours direct pay, staff/credit collections,
 * external purchases, gateway settlements, payroll): the receiving box
 * must be a base-currency box. Crediting a USD box with an EGP figure
 * (or vice versa) silently misstates the box balance 1:1 — the same
 * bug class as the FX screenshot bug. A cross-currency receipt is a
 * payment + FX conversion, not a plain posting, so refuse it loudly.
 */
export async function assertCashBoxBaseCurrency(
  db: Db,
  propertyId: number,
  box: { currency?: string | null; name_ar?: string | null }
): Promise<void> {
  const base = await getBaseCurrency(db, propertyId);
  const cur = String(box.currency || base).toUpperCase();
  if (cur !== base.toUpperCase()) {
    throw new AccountingError(
      'CURRENCY_MISMATCH',
      `لا يمكن تحصيل/دفع مبلغ بالعملة الأساسية (${base}) من/إلى خزينة بعملة مختلفة (${box.currency}) — ${box.name_ar || ''} — اختر خزينة بنفس عملة المبلغ`,
      409
    );
  }
}

/**
 * Trial balance — G2 fix: a trial balance is a BALANCE snapshot, not a
 * movement report. `total_debit` / `total_credit` are now always the
 * CUMULATIVE balances up to `endDate` (the 2026-01-01 opening JE is
 * included even in a February-only range), and the in-range movements
 * ride alongside as `period_debit` / `period_credit` with the opening
 * balance (`opening_debit` / `opening_credit`) derived from the two.
 * DRAFT journals never count (only POSTED / REVERSED).
 *
 * When no range is given, period == cumulative (old behaviour).
 */
export async function getTrialBalance(db: Db, propertyId: number, startDate?: string, endDate?: string) {
  const filters: string[] = ['coa.property_id = ?', 'coa.is_postable = true'];
  // Cumulative: everything up to endDate. Period: only inside the range.
  const cumFilter = ["je.status IN ('POSTED','REVERSED')"];
  const cumParams: (string | number)[] = [];
  if (endDate) {
    cumFilter.push('je.entry_date <= ?');
    cumParams.push(endDate);
  }
  const perFilter = ["je.status IN ('POSTED','REVERSED')"];
  const perParams: (string | number)[] = [];
  if (startDate) {
    perFilter.push('je.entry_date >= ?');
    perParams.push(startDate);
  }
  if (endDate) {
    perFilter.push('je.entry_date <= ?');
    perParams.push(endDate);
  }
  // Each CASE is interpolated twice (debit sum + credit sum), so each
  // parameter list is supplied twice — the same past-bug trap as
  // before, now explicit in the two lists.
  const params: (string | number)[] = [...cumParams, ...cumParams, ...perParams, ...perParams, propertyId];

  const rows = await db
    .prepare(
      `SELECT coa.id, coa.code, coa.name_ar, coa.name_en, coa.account_type,
              COALESCE(SUM(CASE WHEN ${cumFilter.join(' AND ')} THEN jl.debit ELSE 0 END), 0) AS total_debit,
              COALESCE(SUM(CASE WHEN ${cumFilter.join(' AND ')} THEN jl.credit ELSE 0 END), 0) AS total_credit,
              COALESCE(SUM(CASE WHEN ${perFilter.join(' AND ')} THEN jl.debit ELSE 0 END), 0) AS period_debit,
              COALESCE(SUM(CASE WHEN ${perFilter.join(' AND ')} THEN jl.credit ELSE 0 END), 0) AS period_credit
       FROM chart_of_accounts coa
       LEFT JOIN journal_lines jl ON jl.account_id = coa.id
       LEFT JOIN journal_entries je ON je.id = jl.journal_entry_id
       WHERE ${filters.join(' AND ')}
       GROUP BY coa.id
       ORDER BY coa.code ASC`
    )
    .all(...params) as Array<{
    id: number;
    code: string;
    name_ar: string;
    name_en: string;
    account_type: string;
    total_debit: number;
    total_credit: number;
    period_debit: number;
    period_credit: number;
  }>;

  let grandDebit = 0;
  let grandCredit = 0;
  let periodGrandDebit = 0;
  let periodGrandCredit = 0;
  const accounts = rows.map((r) => {
    const td = roundMoney(r.total_debit);
    const tc = roundMoney(r.total_credit);
    const pd = roundMoney(r.period_debit);
    const pc = roundMoney(r.period_credit);
    grandDebit = roundMoney(grandDebit + td);
    grandCredit = roundMoney(grandCredit + tc);
    periodGrandDebit = roundMoney(periodGrandDebit + pd);
    periodGrandCredit = roundMoney(periodGrandCredit + pc);
    const net = roundMoney(td - tc);
    const periodNet = roundMoney(pd - pc);
    return {
      ...r,
      total_debit: td,
      total_credit: tc,
      period_debit: pd,
      period_credit: pc,
      // Opening balance = cumulative before the range started.
      opening_debit: roundMoney(td - pd),
      opening_credit: roundMoney(tc - pc),
      opening_balance: roundMoney(net - periodNet),
      net_balance: net,
      debit_balance: net > 0 ? net : 0,
      credit_balance: net < 0 ? Math.abs(net) : 0,
      period_net_balance: periodNet
    };
  });

  return {
    accounts,
    totals: {
      total_debit: grandDebit,
      total_credit: grandCredit,
      is_balanced: toMinorUnits(grandDebit) === toMinorUnits(grandCredit),
      period_debit: periodGrandDebit,
      period_credit: periodGrandCredit,
      period_is_balanced: toMinorUnits(periodGrandDebit) === toMinorUnits(periodGrandCredit)
    }
  };
}

export async function getFinancialStatements(db: Db, propertyId: number, startDate?: string, endDate?: string) {
  // getTrialBalance now returns CUMULATIVE balances (up to endDate) in
  // total_debit/total_credit and the in-range movements in
  // period_debit/period_credit. The income statement is period-based
  // (mapped onto the period columns so existing readers of
  // total_credit - total_debit keep working); the balance sheet is a
  // point-in-time statement on the cumulative balances.
  const tb = await getTrialBalance(db, propertyId, startDate, endDate);
  const periodView = (a: (typeof tb.accounts)[number]) => {
    const periodNet = roundMoney(a.period_debit - a.period_credit);
    return {
      ...a,
      total_debit: a.period_debit,
      total_credit: a.period_credit,
      net_balance: periodNet,
      debit_balance: periodNet > 0 ? periodNet : 0,
      credit_balance: periodNet < 0 ? Math.abs(periodNet) : 0
    };
  };
  const revenues = tb.accounts.filter((a) => a.account_type === 'REVENUE').map(periodView);
  const expenses = tb.accounts.filter((a) => a.account_type === 'EXPENSE').map(periodView);
  const revenuesAsOf = tb.accounts.filter((a) => a.account_type === 'REVENUE');
  const expensesAsOf = tb.accounts.filter((a) => a.account_type === 'EXPENSE');
  const assets = tb.accounts.filter((a) => a.account_type === 'ASSET');
  const liabilities = tb.accounts.filter((a) => a.account_type === 'LIABILITY');
  const equity = tb.accounts.filter((a) => a.account_type === 'EQUITY');
  const netIncomeAsOf = roundMoney(
    revenuesAsOf.reduce((s, a) => s + (a.total_credit - a.total_debit), 0) -
      expensesAsOf.reduce((s, a) => s + (a.total_debit - a.total_credit), 0)
  );

  const totalRevenue = roundMoney(revenues.reduce((s, a) => s + (a.total_credit - a.total_debit), 0));
  const totalExpense = roundMoney(expenses.reduce((s, a) => s + (a.total_debit - a.total_credit), 0));
  const netIncome = roundMoney(totalRevenue - totalExpense);

  const totalAssets = roundMoney(assets.reduce((s, a) => s + (a.total_debit - a.total_credit), 0));
  const totalLiabilities = roundMoney(liabilities.reduce((s, a) => s + (a.total_credit - a.total_debit), 0));
  const totalEquityBase = roundMoney(equity.reduce((s, a) => s + (a.total_credit - a.total_debit), 0));
  // Identity uses the CUMULATIVE net income (as of endDate), not the
  // period one — otherwise a ranged balance sheet never balances.
  const totalEquityWithNet = roundMoney(totalEquityBase + netIncomeAsOf);

  // Cash flow summary from cash_box_transactions — converted to the
  // base currency per box (a USD box's transactions are USD, an EGP
  // box's are EGP; summing the raw figures 1:1 mixes currencies).
  const cfFilters = ['cbt.property_id = ?'];
  const cfParams: (string | number)[] = [propertyId];
  if (startDate) {
    cfFilters.push("date(cbt.created_at) >= ?");
    cfParams.push(startDate);
  }
  if (endDate) {
    cfFilters.push("date(cbt.created_at) <= ?");
    cfParams.push(endDate);
  }
  const baseCurrency = await getBaseCurrency(db, propertyId);
  // GROUP BY 1 = group by the COALESCE(cb.currency, ?) output column.
  // Spelling the expression again in GROUP BY binds a SECOND parameter,
  // which Postgres treats as a different expression and rejects
  // ("column cb.currency must appear in the GROUP BY clause" — the
  // /api/reports/summary crash). Ordinal grouping is exact in both
  // dialects: null-currency rows still merge into the base currency.
  const cfRows = await db
    .prepare(
      `SELECT COALESCE(cb.currency, ?) AS currency,
         COALESCE(SUM(CASE WHEN cbt.signed_amount > 0 AND cbt.tx_type != 'TRANSFER_IN' THEN cbt.signed_amount ELSE 0 END), 0) AS cash_inflows,
         COALESCE(SUM(CASE WHEN cbt.signed_amount < 0 AND cbt.tx_type != 'TRANSFER_OUT' THEN ABS(cbt.signed_amount) ELSE 0 END), 0) AS cash_outflows
       FROM cash_box_transactions cbt
       LEFT JOIN cash_boxes cb ON cb.id = cbt.cash_box_id
       WHERE ${cfFilters.join(' AND ')}
       GROUP BY 1`
    )
    .all(baseCurrency, ...cfParams) as Array<{ currency: string; cash_inflows: number; cash_outflows: number }>;
  // Cash-flow totals are in the base currency, converted at the latest
  // stored rate per box currency. A currency with NO stored rate is
  // EXCLUDED from the totals (never added 1:1) and listed in
  // fxUnconvertedCurrencies, so the report warns instead of showing a
  // wrong total. Rate 1 applies only to the base currency itself.
  const { total: cashInflows, unconvertedCurrencies: cfUnconverted } = await sumInBaseCurrency(
    db,
    propertyId,
    cfRows.map((row) => ({ amount: Number(row.cash_inflows || 0), currency: String(row.currency) }))
  );
  const { total: cashOutflows } = await sumInBaseCurrency(
    db,
    propertyId,
    cfRows.map((row) => ({ amount: Number(row.cash_outflows || 0), currency: String(row.currency) }))
  );

  return {
    incomeStatement: {
      revenues,
      expenses,
      totalRevenue,
      totalExpense,
      netIncome
    },
    balanceSheet: {
      assets,
      liabilities,
      equity,
      totalAssets,
      totalLiabilities,
      totalEquityBase,
      netIncome,
      netIncomeCumulative: netIncomeAsOf,
      totalLiabilitiesAndEquity: roundMoney(totalLiabilities + totalEquityWithNet)
    },
    cashFlow: {
      cashInflows: roundMoney(cashInflows),
      cashOutflows: roundMoney(cashOutflows),
      netCashFlow: roundMoney(cashInflows - cashOutflows),
      // Currencies whose cash flows were left OUT of the totals above
      // because no stored FX rate exists for them — show a "no rate"
      // warning in the UI, never a silently wrong total.
      fxUnconvertedCurrencies: cfUnconverted
    }
  };
}

/* ================================================================== */
/* Track 3 reports — monthly P&L, AR aging, department P&L, cash     */
/* drift, integrity check, real month-end close.                      */
/* ================================================================== */

export type MonthlyPnlRow = {
  month: string;
  revenue: number;
  expense: number;
  netIncome: number;
};

/** P1-1: P&L by month — revenue / expense / net per YYYY-MM. */
export async function getMonthlyPnL(db: Db, propertyId: number, months = 12): Promise<{ months: MonthlyPnlRow[]; accounts: Array<{ id: number; code: string; name_ar: string; account_type: string; monthly: Record<string, number> }> }> {
  const n = Math.min(Math.max(Number(months) || 12, 1), 24);
  // Fill months with no movement so the table shows a continuous run.
  // Current month in the property timezone (QA 2026-12-27): on Jan 1
  // 00:30 Cairo the server clock still said December, so the new
  // year's first month never appeared in the table.
  const todayIso = await propertyToday(db, propertyId);
  const curY = Number(todayIso.slice(0, 4));
  const curM = Number(todayIso.slice(5, 7));
  const allMonths: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(curY, curM - 1 - i, 1));
    allMonths.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  const rows = await db
    .prepare(
      `SELECT je.entry_date AS entry_date, coa.id AS account_id, coa.code, coa.name_ar, coa.account_type,
              COALESCE(SUM(jl.debit), 0) AS d, COALESCE(SUM(jl.credit), 0) AS c
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.status IN ('POSTED','REVERSED')
         AND coa.account_type IN ('REVENUE','EXPENSE')
         AND je.entry_date >= ?
       GROUP BY je.entry_date, coa.id
       ORDER BY je.entry_date ASC, coa.code ASC`
    )
    .all(propertyId, `${allMonths[0]}-01`) as Array<{
    entry_date: string;
    account_id: number;
    code: string;
    name_ar: string;
    account_type: string;
    d: number;
    c: number;
  }>;

  const monthTotals = new Map<string, MonthlyPnlRow>();
  const byAccount = new Map<number, { id: number; code: string; name_ar: string; account_type: string; monthly: Record<string, number> }>();
  for (const r of rows) {
    // Month derived in JS (strftime is SQLite-only); entry_date is a
    // date, 'YYYY-MM-DD' in both dialects.
    const month = r.entry_date.slice(0, 7);
    const net = r.account_type === 'REVENUE' ? roundMoney(r.c - r.d) : roundMoney(r.d - r.c);
    const m = monthTotals.get(month) || { month, revenue: 0, expense: 0, netIncome: 0 };
    if (r.account_type === 'REVENUE') m.revenue = roundMoney(m.revenue + net);
    else m.expense = roundMoney(m.expense + net);
    m.netIncome = roundMoney(m.revenue - m.expense);
    monthTotals.set(month, m);
    const acc = byAccount.get(r.account_id) || { id: r.account_id, code: r.code, name_ar: r.name_ar, account_type: r.account_type, monthly: {} };
    acc.monthly[month] = roundMoney((acc.monthly[month] || 0) + net);
    byAccount.set(r.account_id, acc);
  }
  const monthsOut = allMonths.map((m) => monthTotals.get(m) || { month: m, revenue: 0, expense: 0, netIncome: 0 });
  return { months: monthsOut, accounts: [...byAccount.values()] };
}

export type ArAgingRow = {
  accountId: number;
  accountCode: string;
  accountNameAr: string;
  partyType: string;
  partyId: number | null;
  partyName: string;
  current: number;
  d31: number;
  d61: number;
  d91: number;
  total: number;
  checkedOutWithBalance: boolean;
};

/** P1-3: AR aging by party — current / 31-60 / 61-90 / 90+ days. */
export async function getArAging(db: Db, propertyId: number): Promise<{ rows: ArAgingRow[]; totals: { current: number; d31: number; d61: number; d91: number; total: number } }> {
  const lines = await db
    .prepare(
      `SELECT jl.account_id, coa.code AS account_code, coa.name_ar AS account_name_ar,
              jl.party_type, jl.party_id, je.entry_date,
              COALESCE(SUM(jl.debit - jl.credit), 0) AS net
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.status IN ('POSTED','REVERSED')
         AND coa.code IN ('1201','1202','1203','1204','1205','1206')
       GROUP BY jl.account_id, coa.id, jl.party_type, jl.party_id, je.entry_date`
    )
    .all(propertyId) as Array<{
    account_id: number;
    account_code: string;
    account_name_ar: string;
    party_type: string;
    party_id: number | null;
    entry_date: string;
    net: number;
  }>;

  const labelMaps: Record<string, Map<number, string>> = {};
  const loadLabels = async (table: string, idCol: string, nameSql: string): Promise<Map<number, string>> => {
    const m = new Map<number, string>();
    try {
      const rows = await db.prepare(`SELECT ${idCol} AS id, ${nameSql} AS nm FROM ${table} WHERE property_id = ?`).all(propertyId) as Array<{ id: number; nm: string }>;
      for (const r of rows) m.set(Number(r.id), String(r.nm || ''));
    } catch {
      // table may not exist on an older DB — labels fall back below.
    }
    return m;
  };
  labelMaps.GUEST = await loadLabels('guests', 'id', "COALESCE(NULLIF(full_name_ar, ''), full_name)");
  labelMaps.CHANNEL = await loadLabels('channels', 'id', 'name_ar');
  labelMaps.CREDIT_CUSTOMER = await loadLabels('fb_credit_customers', 'id', 'name_ar');
  labelMaps.EMPLOYEE = await loadLabels('employees', 'id', 'full_name');
  labelMaps.SUPPLIER = await loadLabels('suppliers', 'id', 'name');

  // Guests with a CHECKED_OUT stay — the "checked-out still owing" list
  // from the shifts design: their AR balance is money that walked out.
  const checkedOut = new Set<number>();
  try {
    const rows = await db
      .prepare(
        `SELECT DISTINCT b.guest_id AS gid FROM stays s JOIN bookings b ON b.id = s.booking_id
         WHERE s.property_id = ? AND s.status = 'CHECKED_OUT' AND b.guest_id IS NOT NULL`
      )
      .all(propertyId) as Array<{ gid: number }>;
    for (const r of rows) checkedOut.add(Number(r.gid));
  } catch {
    // stays/bookings shape differs — leave the set empty.
  }

  const today = new Date(`${await propertyToday(db, propertyId)}T00:00:00Z`);
  const bucket = (entryDate: string): 'current' | 'd31' | 'd61' | 'd91' => {
    const ageDays = Math.floor((today.getTime() - new Date(entryDate + 'T00:00:00Z').getTime()) / 86400000);
    if (ageDays <= 30) return 'current';
    if (ageDays <= 60) return 'd31';
    if (ageDays <= 90) return 'd61';
    return 'd91';
  };

  const byKey = new Map<string, ArAgingRow>();
  for (const l of lines) {
    const net = roundMoney(l.net);
    if (net === 0) continue;
    const key = `${l.account_id}|${l.party_type}|${l.party_id ?? ''}`;
    let row = byKey.get(key);
    if (!row) {
      const partyName =
        labelMaps[l.party_type]?.get(Number(l.party_id)) ||
        (l.party_id ? `${l.party_type} #${l.party_id}` : 'بدون طرف محدد');
      row = {
        accountId: l.account_id,
        accountCode: l.account_code,
        accountNameAr: l.account_name_ar,
        partyType: l.party_type || '',
        partyId: l.party_id,
        partyName,
        current: 0,
        d31: 0,
        d61: 0,
        d91: 0,
        total: 0,
        checkedOutWithBalance: l.party_type === 'GUEST' && l.party_id !== null && checkedOut.has(Number(l.party_id))
      };
      byKey.set(key, row);
    }
    const b = bucket(l.entry_date);
    row[b] = roundMoney(row[b] + net);
    row.total = roundMoney(row.total + net);
  }
  const outRows = [...byKey.values()].filter((r) => r.total !== 0).sort((a, b) => Math.abs(b.total) - Math.abs(a.total));
  const totals = outRows.reduce(
    (s, r) => ({
      current: roundMoney(s.current + r.current),
      d31: roundMoney(s.d31 + r.d31),
      d61: roundMoney(s.d61 + r.d61),
      d91: roundMoney(s.d91 + r.d91),
      total: roundMoney(s.total + r.total)
    }),
    { current: 0, d31: 0, d61: 0, d91: 0, total: 0 }
  );
  return { rows: outRows, totals };
}

/**
 * P1-2: department P&L from the cost centers on journal lines.
 * `unassigned` is the P&L of lines that carry no cost center, so the
 * manager can see exactly how much is still unallocated.
 */
export async function getDepartmentPnL(
  db: Db,
  propertyId: number,
  startDate?: string,
  endDate?: string,
  costCenterId?: number
): Promise<{
  centers: Array<{ id: number | null; code: string; name_ar: string; revenue: number; expense: number; netIncome: number; accounts: Array<{ id: number; code: string; name_ar: string; account_type: string; net: number }> }>;
  totals: { revenue: number; expense: number; netIncome: number };
}> {
  const filters: string[] = ["je.property_id = ?", "je.status IN ('POSTED','REVERSED')"];
  const params: (string | number)[] = [propertyId];
  if (startDate) {
    filters.push('je.entry_date >= ?');
    params.push(startDate);
  }
  if (endDate) {
    filters.push('je.entry_date <= ?');
    params.push(endDate);
  }
  if (costCenterId) {
    filters.push('jl.cost_center_id = ?');
    params.push(costCenterId);
  }
  const rows = await db
    .prepare(
      `SELECT jl.cost_center_id, cc.code AS cc_code, cc.name_ar AS cc_name,
              coa.id AS account_id, coa.code AS account_code, coa.name_ar AS account_name_ar, coa.account_type,
              COALESCE(SUM(jl.debit), 0) AS d, COALESCE(SUM(jl.credit), 0) AS c
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       LEFT JOIN cost_centers cc ON cc.id = jl.cost_center_id
       WHERE ${filters.join(' AND ')} AND coa.account_type IN ('REVENUE','EXPENSE')
       GROUP BY jl.cost_center_id, cc.id, coa.id
       ORDER BY cc.code ASC, coa.code ASC`
    )
    .all(...params) as Array<{
    cost_center_id: number | null;
    cc_code: string | null;
    cc_name: string | null;
    account_id: number;
    account_code: string;
    account_name_ar: string;
    account_type: string;
    d: number;
    c: number;
  }>;

  const byCenter = new Map<string, { id: number | null; code: string; name_ar: string; revenue: number; expense: number; netIncome: number; accounts: Array<{ id: number; code: string; name_ar: string; account_type: string; net: number }> }>();
  for (const r of rows) {
    const key = r.cost_center_id === null ? 'UNASSIGNED' : String(r.cost_center_id);
    let center = byCenter.get(key);
    if (!center) {
      center = {
        id: r.cost_center_id,
        code: r.cc_code || 'UNASSIGNED',
        name_ar: r.cc_name || 'بدون مركز تكلفة',
        revenue: 0,
        expense: 0,
        netIncome: 0,
        accounts: []
      };
      byCenter.set(key, center);
    }
    const net = r.account_type === 'REVENUE' ? roundMoney(r.c - r.d) : roundMoney(r.d - r.c);
    if (r.account_type === 'REVENUE') center.revenue = roundMoney(center.revenue + net);
    else center.expense = roundMoney(center.expense + net);
    center.netIncome = roundMoney(center.revenue - center.expense);
    center.accounts.push({ id: r.account_id, code: r.account_code, name_ar: r.account_name_ar, account_type: r.account_type, net });
  }
  const centers = [...byCenter.values()];
  const totals = centers.reduce(
    (s, c) => ({ revenue: roundMoney(s.revenue + c.revenue), expense: roundMoney(s.expense + c.expense), netIncome: roundMoney(s.netIncome + c.netIncome) }),
    { revenue: 0, expense: 0, netIncome: 0 }
  );
  return { centers, totals };
}

export type CashDriftRow = {
  containerId: number;
  containerCode: string;
  containerNameAr: string;
  currency: string;
  kind: string;
  containerTotalNative: number;
  containerTotalBase: number;
  glBalance: number;
  glCombined: number;
  difference: number;
  status: 'OK' | 'DRIFT' | 'FX_REVALUATION';
  note: string;
  fxUnconverted: boolean;
};

/**
 * P1-4: GL-cash vs container drift report. The GL is base-denominated,
 * so a container's GL balance is compared against its total converted
 * at the latest stored rate. Base-currency containers must match to
 * the piastre (anything else is real DRIFT — e.g. the old FX leak).
 * Foreign containers differ by FX revaluation whenever the rate moved
 * since the movements were posted — reported, not flagged as an error.
 * The shared cash container's money is split across GL accounts by
 * design (migration 024: the MAIN portion lives in 1101, the rest in
 * 1103), so its check uses the COMBINED balance of its account plus
 * the box accounts of the boxes holding its portions.
 */
export async function getCashDrift(db: Db, propertyId: number): Promise<{
  rows: CashDriftRow[];
  grandGlTotal: number;
  grandContainerTotalBase: number;
  grandDifference: number;
  isBalanced: boolean;
  fxUnconvertedCurrencies: string[];
}> {
  const base = await getBaseCurrency(db, propertyId);
  const containers = await db
    .prepare(
      `SELECT cc.*, coa.code AS account_code
       FROM cash_containers cc JOIN chart_of_accounts coa ON coa.id = cc.account_id
       WHERE cc.property_id = ? AND cc.is_active = true ORDER BY cc.id ASC`
    )
    .all(propertyId) as Array<{
    id: number;
    code: string;
    name_ar: string;
    currency: string;
    kind: string;
    account_id: number;
    account_code: string;
    is_shared: number;
  }>;

  // QA30 (perf): this used to fire 2+ queries PER container (GL sum +
  // portion sum, plus one default-container lookup per box and one
  // stored-rate lookup per foreign container) — ~30 statements on
  // every essentials month view / cash page. Same sums, grouped:
  // one GL pass over all accounts, one portion pass, one box-default
  // pass, one rate per distinct currency. Values identical.
  const glRows = await db
    .prepare(
      `SELECT jl.account_id AS account_id, COALESCE(SUM(jl.debit - jl.credit), 0) AS net
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       WHERE je.property_id = ? AND je.status IN ('POSTED','REVERSED')
       GROUP BY jl.account_id`
    )
    .all(propertyId) as Array<{ account_id: number; net: number }>;
  const glByAccount = new Map(glRows.map((r) => [Number(r.account_id), roundMoney(r.net)]));
  const glBalanceOf = async (accountId: number): Promise<number> => glByAccount.get(Number(accountId)) ?? 0;
  const portionRows = await db
    .prepare(
      `SELECT container_id, COALESCE(SUM(balance), 0) AS total, COUNT(*) AS cnt
       FROM cash_box_containers WHERE property_id = ? GROUP BY container_id`
    )
    .all(propertyId) as Array<{ container_id: number; total: number; cnt: number }>;
  const portionByContainer = new Map(portionRows.map((r) => [Number(r.container_id), r]));
  const containerById = new Map(containers.map((c) => [Number(c.id), c as typeof c & { current_balance?: number }]));
  const containerTotal = async (containerId: number): Promise<number> => {
    const row = portionByContainer.get(Number(containerId));
    if (row && Number(row.cnt) > 0) return roundMoney(row.total);
    return roundMoney(containerById.get(Number(containerId))?.current_balance ?? 0);
  };
  const rateByCurrency = new Map<string, Awaited<ReturnType<typeof getStoredRate>>>();
  const storedRate = async (currency: string) => {
    const key = String(currency).toUpperCase();
    if (!rateByCurrency.has(key)) rateByCurrency.set(key, await getStoredRate(db, propertyId, currency, base));
    return rateByCurrency.get(key) ?? null;
  };

  const rows: CashDriftRow[] = [];
  let grandGl = 0;
  let grandGlConverted = 0;
  let grandContainerBase = 0;
  const fxUnconvertedCurrencies: string[] = [];

  // A box's own GL account (1101/1102/1105…) belongs to exactly ONE
  // container: the box's default CASH container — the container whose
  // portion the box account actually carries (migration 024: the MAIN
  // portion of the shared cash pot lives in GL 1101, the FD portion
  // in 1103 after the merge, …). Adding a box account to EVERY
  // container linked to that box double-counts it (e.g. InstaPay
  // linked to all four boxes would inherit the whole 123,000 shared
  // pot). So resolve the top-up per box, once, and never when the box
  // account already IS the container's own account.
  const boxTopUp = new Map<number, number>();
  const topUpNote = new Map<number, string>();
  const countedAccounts = new Set<number>(containers.map((c) => c.account_id));
  const boxes = await db
    .prepare('SELECT id, code, name_ar, currency, account_id FROM cash_boxes WHERE property_id = ? AND is_active = true')
    .all(propertyId) as Array<{ id: number; code: string; name_ar: string; currency: string; account_id: number }>;
  const defRows = await db
    .prepare(
      `SELECT cbc.cash_box_id AS box_id, cc.id AS id, cc.account_id AS account_id, cc.code AS code,
              cc.currency AS currency, COALESCE(cbc.balance, 0) AS portion_balance
       FROM cash_containers cc
       JOIN cash_box_containers cbc ON cbc.container_id = cc.id
       WHERE cbc.property_id = ? AND cc.is_active = true AND cc.kind = 'CASH'
       ORDER BY COALESCE(cbc.balance, 0) DESC, cc.id ASC`
    )
    .all(propertyId) as Array<{ box_id: number; id: number; account_id: number; code: string; currency: string; portion_balance: number }>;
  for (const box of boxes) {
    const defContainer = defRows.find(
      (r) => Number(r.box_id) === Number(box.id) && String(r.currency || '').toUpperCase() === String(box.currency || '').toUpperCase()
    );
    if (!defContainer) continue;
    if (box.account_id === defContainer.account_id) continue;
    if (countedAccounts.has(box.account_id)) continue;
    countedAccounts.add(box.account_id);
    const boxGl = await glBalanceOf(box.account_id);
    boxTopUp.set(defContainer.id, roundMoney((boxTopUp.get(defContainer.id) || 0) + boxGl));
    if (boxGl !== 0) {
      const prev = topUpNote.get(defContainer.id) || '';
      topUpNote.set(
        defContainer.id,
        `${prev ? prev + '؛ ' : ''}يشمل حساب خزنة ${box.name_ar} (${boxGl})`
      );
    }
  }

  for (const c of containers) {
    const totalNative = await containerTotal(c.id);
    const gl = await glBalanceOf(c.account_id);
    const topUp = boxTopUp.get(c.id) || 0;
    const glCombined = roundMoney(gl + topUp);
    let note = topUpNote.get(c.id) || '';
    if (c.is_shared && !note) {
      note = 'حاوية مشتركة — رصيدها موزع على حصص في عدة خزائن؛ المقارنة على المجموع.';
    }
    let totalBase = totalNative;
    let fxUnconverted = false;
    if (String(c.currency).toUpperCase() !== base.toUpperCase()) {
      const stored = await storedRate(c.currency);
      if (stored) totalBase = roundMoney(totalNative * stored.rate);
      else {
        fxUnconverted = true;
        // Never add a foreign balance 1:1 into a base-currency total —
        // it is excluded from the grand total and listed instead.
        fxUnconvertedCurrencies.push(c.currency);
      }
    }
    const difference = roundMoney(glCombined - totalBase);
    const isForeign = String(c.currency).toUpperCase() !== base.toUpperCase();
    const status: CashDriftRow['status'] =
      difference === 0 ? 'OK' : isForeign ? 'FX_REVALUATION' : 'DRIFT';
    if (status === 'FX_REVALUATION' && !note) {
      note = 'فرق تقييم عملة — تحرك سعر الصرف بعد ترحيل الحركات؛ القيمة الدفترية بالتكلفة التاريخية.';
    }
    rows.push({
      containerId: c.id,
      containerCode: c.code,
      containerNameAr: c.name_ar,
      currency: c.currency,
      kind: c.kind,
      containerTotalNative: totalNative,
      containerTotalBase: totalBase,
      glBalance: gl,
      glCombined,
      difference,
      status,
      note,
      fxUnconverted
    });
    grandGl = roundMoney(grandGl + glCombined);
    if (!fxUnconverted) {
      grandGlConverted = roundMoney(grandGlConverted + glCombined);
      grandContainerBase = roundMoney(grandContainerBase + totalBase);
    }
  }
  // Grand totals count each shared box account once: the shared
  // container's combined GL already includes its box accounts, and
  // non-shared containers' accounts are distinct — but a box account
  // shared by two containers would double-count; in the 4-box model
  // each box account belongs to exactly one container's portions, so
  // the sum is exact.
  // The grand comparison only covers containers with a known rate —
  // an unconverted foreign container is listed in
  // fxUnconvertedCurrencies instead of corrupting the comparison.
  const grandDifference = roundMoney(grandGlConverted - grandContainerBase);
  return {
    rows,
    grandGlTotal: grandGl,
    grandContainerTotalBase: grandContainerBase,
    grandDifference,
    isBalanced: grandDifference === 0,
    fxUnconvertedCurrencies
  };
}

/** P1-13: integrity check — journal headers with zero lines (orphans). */
export async function checkJournalIntegrity(db: Db, propertyId: number): Promise<{ orphanHeaders: Array<{ id: number; entry_number: string; entry_date: string; description: string; total_debit: number; total_credit: number }> }> {
  const orphanHeaders = await db
    .prepare(
      `SELECT je.id, je.entry_number, je.entry_date, je.description, je.total_debit, je.total_credit
       FROM journal_entries je
       WHERE je.property_id = ? AND NOT EXISTS (SELECT 1 FROM journal_lines jl WHERE jl.journal_entry_id = je.id)`
    )
    .all(propertyId) as Array<{ id: number; entry_number: string; entry_date: string; description: string; total_debit: number; total_credit: number }>;
  return { orphanHeaders };
}

/* ------------------------- month-end close ------------------------ */

export type ClosePreview = {
  period: { id: number; period_name: string; start_date: string; end_date: string; status: string };
  trialBalanceBalanced: boolean;
  trialBalanceTotalDebit: number;
  trialBalanceTotalCredit: number;
  draftJournalsInPeriod: number;
  pendingApprovals: number;
  netIncome: number;
  closingLines: Array<{ accountId: number; code: string; name_ar: string; debit: number; credit: number }>;
  retainedEarningsAccount: { id: number; code: string; name_ar: string } | null;
};

/** P1-6: preview of the closing entries for a fiscal period. */
export async function getClosePreview(db: Db, propertyId: number, periodId: number): Promise<ClosePreview> {
  const period = await db.prepare('SELECT * FROM fiscal_periods WHERE id = ? AND property_id = ?').get(periodId, propertyId) as
    | { id: number; period_name: string; start_date: string; end_date: string; status: string }
    | undefined;
  if (!period) throw new AccountingError('NOT_FOUND', 'الفترة المحاسبية غير موجودة', 404);
  const tb = await getTrialBalance(db, propertyId, period.start_date, period.end_date);
  const reId = await getAccountIdByRole(db, propertyId, 'RETAINED_EARNINGS');
  const reRow = await db.prepare('SELECT id, code, name_ar FROM chart_of_accounts WHERE id = ?').get(reId) as
    | { id: number; code: string; name_ar: string }
    | undefined;
  const draftJournalsInPeriod = (
    await db.prepare(
      `SELECT COUNT(*) AS cnt FROM journal_entries WHERE property_id = ? AND status = 'DRAFT' AND entry_date >= ? AND entry_date <= ?`
    ).get(propertyId, period.start_date, period.end_date) as { cnt: number }
  ).cnt;
  const pendingApprovals = (
    await db.prepare(`SELECT COUNT(*) AS cnt FROM approval_requests WHERE property_id = ? AND status = 'PENDING_APPROVAL'`).get(propertyId) as { cnt: number }
  ).cnt;
  const closingLines: ClosePreview['closingLines'] = [];
  let netIncome = 0;
  for (const a of tb.accounts) {
    if (a.account_type !== 'REVENUE' && a.account_type !== 'EXPENSE') continue;
    // Period net: revenue is credit-nature (period_credit - period_debit),
    // expense is debit-nature (period_debit - period_credit).
    const periodNet = a.account_type === 'REVENUE' ? roundMoney(a.period_credit - a.period_debit) : roundMoney(a.period_debit - a.period_credit);
    if (periodNet === 0) continue;
    // QA 2026-12-27: an account whose period net runs AGAINST its
    // nature (refunds/cancellations exceeding revenue, expense
    // reversals exceeding expense) produced a NEGATIVE closing line
    // and the whole close died NEGATIVE_AMOUNT — a refund-heavy
    // December could never close. The closing line simply flips to
    // the other side; net income arithmetic is unchanged.
    if (a.account_type === 'REVENUE') {
      closingLines.push({
        accountId: a.id, code: a.code, name_ar: a.name_ar,
        debit: periodNet > 0 ? periodNet : 0,
        credit: periodNet < 0 ? Math.abs(periodNet) : 0
      });
      netIncome = roundMoney(netIncome + periodNet);
    } else {
      closingLines.push({
        accountId: a.id, code: a.code, name_ar: a.name_ar,
        debit: periodNet < 0 ? Math.abs(periodNet) : 0,
        credit: periodNet > 0 ? periodNet : 0
      });
      netIncome = roundMoney(netIncome - periodNet);
    }
  }
  return {
    period,
    trialBalanceBalanced: tb.totals.is_balanced,
    trialBalanceTotalDebit: tb.totals.total_debit,
    trialBalanceTotalCredit: tb.totals.total_credit,
    draftJournalsInPeriod,
    pendingApprovals,
    netIncome,
    closingLines,
    retainedEarningsAccount: reRow ? { id: reRow.id, code: reRow.code, name_ar: reRow.name_ar } : null
  };
}

/**
 * P1-6: real month-end / year-end close. Checks first (balanced TB,
 * no DRAFT journals in the period), then posts ONE closing journal:
 * every revenue/expense account closed to retained earnings (3102),
 * dated at the period end — then locks the period. A period with no
 * revenue/expense movement closes with no journal (nothing to close).
 */
export async function closeFiscalPeriod(
  db: Db,
  propertyId: number,
  periodId: number,
  userId: number,
  username: string
): Promise<{ periodId: number; periodName: string; journalEntryId: number | null; journalNumber: string | null; netIncome: number }> {
  // QA 2026-12-27: preview + closing journal + status flip are ONE
  // transaction under the fiscal exclusive lock. Before, the preview
  // was computed outside any lock and the status update had no
  // status guard — two concurrent closes both posted a closing
  // journal (retained earnings credited twice), and a journal
  // landing between preview and flip was silently left unclosed
  // inside a closed period.
  return await withTransaction(async () => {
    await lockFiscalExclusive(db, propertyId);
    const preview = await getClosePreview(db, propertyId, periodId);
    if (preview.period.status !== 'OPEN') {
      throw new AccountingError('PERIOD_NOT_OPEN', `الفترة المحاسبية ${preview.period.period_name} ليست مفتوحة — أُقفلت بالفعل`, 409);
    }
    // The FY row is a reporting frame containing the monthly periods
    // (seed comment: it must never be closed). Closing it posted a
    // year closing journal AND locked every month inside it, so the
    // monthly closes/distributions became impossible afterwards.
    const inner = await db
      .prepare(
        `SELECT period_name FROM fiscal_periods
         WHERE property_id = ? AND id != ? AND start_date >= ? AND end_date <= ?
           AND NOT (start_date = ? AND end_date = ?)
         ORDER BY start_date ASC LIMIT 1`
      )
      .get(propertyId, periodId, preview.period.start_date, preview.period.end_date, preview.period.start_date, preview.period.end_date) as
      | { period_name: string }
      | undefined;
    if (inner) {
      throw new AccountingError(
        'ANNUAL_FRAME_PERIOD',
        `الفترة ${preview.period.period_name} إطار سنوي يحتوي فترات شهرية (${inner.period_name} وغيرها) — الإقفال يكون للشهور واحدًا واحدًا، وإقفال الإطار السنوي يقفل السنة كلها ويمنع إقفال الشهور وتوزيع أرباحها`,
        409
      );
    }
    if (!preview.trialBalanceBalanced) {
      throw new AccountingError(
        'TB_UNBALANCED',
        `لا يمكن إقفال الفترة — ميزان المراجعة غير متوازن (مدين ${preview.trialBalanceTotalDebit} ≠ دائن ${preview.trialBalanceTotalCredit})`,
        409
      );
    }
    if (preview.draftJournalsInPeriod > 0) {
      throw new AccountingError(
        'DRAFT_JOURNALS_OPEN',
        `لا يمكن إقفال الفترة — يوجد ${preview.draftJournalsInPeriod} قيد يدوي مسودة داخل الفترة لم يُبت فيه`,
        409
      );
    }
    if (!preview.retainedEarningsAccount) {
      throw new AccountingError('ACCOUNT_MISSING', 'حساب الأرباح المحتجزة (RETAINED_EARNINGS) مفقود من دليل الحسابات', 500);
    }

    let journalEntryId: number | null = null;
    let journalNumber: string | null = null;
    if (preview.closingLines.length > 0) {
      const reId = preview.retainedEarningsAccount.id;
      const lines: JournalLineInput[] = [];
      for (const cl of preview.closingLines) {
        lines.push({ accountId: cl.accountId, debit: cl.debit, credit: cl.credit, description: `إقفال ${cl.code} — ${preview.period.period_name}` });
      }
      // Retained earnings takes the other side: net income credited
      // (or debited on a net loss) so the closing entry balances.
      const ni = preview.netIncome;
      if (ni > 0) lines.push({ accountId: reId, debit: 0, credit: ni, description: `صافي دخل ${preview.period.period_name} إلى الأرباح المحتجزة` });
      else if (ni < 0) lines.push({ accountId: reId, debit: Math.abs(ni), credit: 0, description: `صافي خسارة ${preview.period.period_name} إلى الأرباح المحتجزة` });
      const je = await postJournalEntry(db, {
        propertyId,
        entryDate: preview.period.end_date,
        sourceModule: 'CLOSING',
        sourceId: periodId,
        referenceNumber: `CLS-${preview.period.period_name}`,
        description: `قيد إقفال الفترة ${preview.period.period_name} — إغلاق الإيرادات والمصروفات في الأرباح المحتجزة`,
        createdBy: userId,
        approvedBy: userId,
        skipFiscalLock: true,
        lines
      });
      journalEntryId = je.id;
      journalNumber = je.entryNumber;
    }
    const upd = await db.prepare(
      `UPDATE fiscal_periods SET status = 'CLOSED', closed_by = ?, closed_at = ?
       WHERE id = ? AND property_id = ? AND status = 'OPEN'`
    ).run(userId, new Date().toISOString(), periodId, propertyId);
    if (upd.changes !== 1) {
      throw new AccountingError('PERIOD_NOT_OPEN', `الفترة المحاسبية ${preview.period.period_name} أُقفلت من عملية متزامنة — لم يُرحَّل قيد إقفال ثانٍ`, 409);
    }
    await writeAuditLog(db, {
      propertyId,
      userId,
      username,
      action: 'FISCAL_PERIOD_CLOSED',
      entityType: 'FISCAL_PERIOD',
      entityId: periodId,
      after: { periodName: preview.period.period_name, netIncome: preview.netIncome, journalEntryId, journalNumber }
    });
    return { periodId, periodName: preview.period.period_name, journalEntryId, journalNumber, netIncome: preview.netIncome };
  });
}

/**
 * Re-open a closed period (admin/manager only). QA 2026-12-27: a
 * recorded reason is now required (it was a silent flag flip), the
 * flip is status-guarded inside the fiscal exclusive lock, and
 * reopening goes latest-first — reopening December while January is
 * closed would leave December writable only on paper (January's
 * close locks everything before it) and silently unlock it later.
 * The closing journal stays; re-closing posts only the incremental
 * correction (the preview nets the original closing journal).
 */
export async function reopenFiscalPeriod(
  db: Db,
  propertyId: number,
  periodId: number,
  userId: number,
  username: string,
  reason?: string
): Promise<{ periodId: number; periodName: string }> {
  const cleanReason = String(reason || '').trim();
  if (cleanReason.length < 3 || cleanReason.length > 2000) {
    throw new AccountingError('REASON_REQUIRED', 'سبب إعادة فتح الفترة المحاسبية مطلوب وواضح — يُسجَّل في التدقيق', 400);
  }
  return await withTransaction(async () => {
    await lockFiscalExclusive(db, propertyId);
    const period = await db.prepare('SELECT * FROM fiscal_periods WHERE id = ? AND property_id = ?').get(periodId, propertyId) as
      | { id: number; period_name: string; start_date: string; end_date: string; status: string }
      | undefined;
    if (!period) throw new AccountingError('NOT_FOUND', 'الفترة المحاسبية غير موجودة', 404);
    if (period.status !== 'CLOSED') {
      throw new AccountingError('PERIOD_NOT_CLOSED', `الفترة المحاسبية ${period.period_name} ليست مقفلة — لا شيء يُعاد فتحه`, 409);
    }
    const later = await db
      .prepare(
        `SELECT period_name FROM fiscal_periods
         WHERE property_id = ? AND id != ? AND status = 'CLOSED' AND start_date > ?
         ORDER BY start_date ASC LIMIT 1`
      )
      .get(propertyId, periodId, period.end_date) as { period_name: string } | undefined;
    if (later) {
      throw new AccountingError(
        'COVERED_BY_LATER_CLOSE',
        `الفترة ${later.period_name} مقفلة وهي تقفل كل ما قبلها — أعد فتح ${later.period_name} أولًا، ثم ${period.period_name}`,
        409
      );
    }
    const upd = await db.prepare(
      `UPDATE fiscal_periods SET status = 'OPEN', closed_by = NULL, closed_at = NULL
       WHERE id = ? AND property_id = ? AND status = 'CLOSED'`
    ).run(periodId, propertyId);
    if (upd.changes !== 1) {
      throw new AccountingError('PERIOD_NOT_CLOSED', `الفترة المحاسبية ${period.period_name} ليست مقفلة — تغيّرت حالتها أثناء إعادة الفتح`, 409);
    }
    await writeAuditLog(db, {
      propertyId,
      userId,
      username,
      action: 'FISCAL_PERIOD_REOPENED',
      entityType: 'FISCAL_PERIOD',
      entityId: periodId,
      reason: cleanReason,
      after: { periodName: period.period_name }
    });
    return { periodId, periodName: period.period_name };
  });
}
