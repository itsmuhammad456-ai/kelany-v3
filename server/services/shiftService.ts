import type { Db } from '../db/database.ts';
import { formatDateISO, roundMoney } from '../utils/crypto.ts';
import { type AuthUser, writeArabicAuditLog } from '../middleware/auth.ts';
import {
  AccountingError,
  getAccountIdByRole,
  nextSequenceNumber,
  postJournalEntry
} from './accountingService.ts';
import { decideApprovalRequest } from './approvalService.ts';
import {
  applyContainerDelta,
  assertContainerCurrency,
  getBoxIdByDepartment,
  getContainerOrThrow,
  getPortionBalance,
  resolvePortionBoxId,
  type ContainerRow
} from './cashContainerService.ts';
import { getBaseCurrency, getStoredRate } from './fxService.ts';
import { getShiftDrawerFloat } from './settingsService.ts';
import { emitNotification } from './notificationService.ts';
import { broadcastEvent } from '../ws.ts';
import { normalizeStoredKey } from '../db/storage.ts';
import { assertBusinessDayOpen, assertDayOpen } from './dayLockService.ts';

/**
 * Counted-cash validation shared by open/close (QA 2026-12-24):
 * JSON type confusion (null→0, "18000", true→1, [18000]) used to be
 * coerced by Number() into a plausible count, and there was no
 * ceiling — a giant close count becomes a giant variance journal at
 * receive. Same ceiling as the full handover (MAX_COUNTED there).
 */
export const MAX_SHIFT_COUNTED = 100_000_000;
export function assertCountedCash(value: unknown, labelAr: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AccountingError('INVALID_AMOUNT', `${labelAr} يجب أن يكون رقمًا — لا يقبل النصوص أو القيم الفارغة`, 400);
  }
  const counted = roundMoney(value);
  if (counted < 0) {
    throw new AccountingError('INVALID_AMOUNT', `${labelAr} يجب أن يكون رقمًا ≥ صفر`, 400);
  }
  if (counted > MAX_SHIFT_COUNTED) {
    throw new AccountingError(
      'COUNTED_TOO_LARGE',
      `${labelAr} كبير بشكل غير منطقي (الحد الأقصى ${MAX_SHIFT_COUNTED.toLocaleString('en-US')}) — راجع العدّ`,
      400
    );
  }
  return counted;
}

/**
 * Front-desk shifts (migration 033) — the digital envelope.
 *
 * Two boxes: the reception drawer (CB-FD) and the main treasury
 * (CB-MAIN). Every operation stays PENDING until the manager accepts
 * it into the treasury. The envelope is the frozen operation list of
 * one closed shift + computed per-method math; receiving reuses
 * decideApprovalRequest per operation (never a copy of it), then a
 * variance journal, then per-container FD→MAIN transfers.
 *
 * Money rules (standing): pending never reduces a due, pending never
 * moves a balance, FX never 1:1 (stored rate or refuse), base
 * currency from settings, change is never stored, SoD applies inside
 * bulk receive (a recorder's own operation is skipped, never
 * approved by him).
 *
 * Known edge (documented, v1): the expected-cash formula counts a
 * payment/expense at RECORD time (when the cash physically moved)
 * plus FD portion movements in the window. A payment recorded BEFORE
 * the shift opened but approved DURING it, or a previous shift's
 * variance catch-up posted during this window, shifts the expected
 * figure by that amount — the manager's variance reason covers it.
 * The one correction the formula DOES make: an expense approved
 * mid-shift posts against its container's PRIMARY box portion, not
 * the FD drawer (expenseService rule), so its amount is subtracted
 * explicitly — the cash physically left the drawer.
 */

export type ShiftStatus =
  | 'OPEN'
  | 'CLOSED'
  | 'RECEIVED'
  | 'PARTIALLY_RECEIVED'
  | 'RECEIVED_WITH_SHORTAGE'
  | 'RECEIVED_WITH_OVERAGE';

export interface ShiftRow {
  id: number;
  property_id: number;
  shift_number: string;
  shift_name: string;
  shift_date: string;
  cash_box_id: number;
  status: ShiftStatus;
  opened_by: number;
  opened_by_name?: string;
  opened_at: string;
  opening_cash_counted: number;
  opening_cash_system: number;
  closed_by: number | null;
  closed_by_name?: string;
  closed_at: string | null;
  counted_cash: number | null;
  expected_cash: number | null;
  variance: number | null;
  variance_reason: string;
  variance_journal_entry_id: number | null;
  method_breakdown_json: string;
  ledger_notes: string;
  ledger_unmatched_count: number;
  drawer_float: number;
  transfer_journal_ids_json: string;
  received_by: number | null;
  received_by_name?: string;
  received_at: string | null;
  created_at: string;
}

export interface ShiftOperationRow {
  id: number;
  shift_id: number;
  operation_type: 'PAYMENT' | 'EXPENSE';
  entity_type: string;
  entity_id: number;
  approval_request_id: number | null;
  payment_number: string;
  payment_method: string;
  container_id: number | null;
  direction: string;
  amount: number;
  currency: string;
  recorded_by: number | null;
  recorded_at: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'SKIPPED' | 'FAILED';
  decision_note: string;
  ledger_matched: number;
  matched_by: number | null;
  matched_at: string | null;
  // Joined for the envelope screen.
  recorded_by_name?: string;
  booking_number?: string | null;
  room_number?: string | null;
  guest_name?: string | null;
  container_name_ar?: string | null;
  container_kind?: string | null;
  gateway_reference?: string;
  proof_photo_path?: string | null;
  receipt_number?: string;
  payment_status?: string;
  payee?: string | null;
  /** The expense was posted against another box's portion (shared
   *  container primary box) — flag it on the envelope row. */
  cross_box_note?: string | null;
}

export interface MethodBucket {
  key: string;
  labelAr: string;
  labelEn: string;
  currency: string;
  rate: number | null;
  in: number;
  out: number;
  net: number;
  count: number;
  pending: number;
  approved: number;
}

export interface MethodBreakdown {
  buckets: MethodBucket[];
  baseCurrency: string;
}

const SHIFT_NAMES = ['MORNING', 'EVENING', 'NIGHT'] as const;

/** Container kind → envelope bucket (InstaPay vs Vodafone Cash are
 *  different buckets even though both are payment_method WALLET). */
export function bucketFor(containerKind: string | null, paymentMethod: string): { key: string; labelAr: string; labelEn: string } {
  const kind = String(containerKind || '').toUpperCase();
  switch (kind) {
    case 'CASH':
      return { key: 'CASH', labelAr: 'نقدي', labelEn: 'Cash' };
    case 'INSTAPAY':
      return { key: 'INSTAPAY', labelAr: 'إنستا باي', labelEn: 'InstaPay' };
    case 'WALLET':
      return { key: 'WALLET', labelAr: 'محفظة إلكترونية', labelEn: 'E-wallet' };
    case 'BANK':
      return { key: 'BANK', labelAr: 'إنستاباي / تحويل بنكي', labelEn: 'InstaPay / Bank Transfer' };
    case 'FAWRY':
      return { key: 'FAWRY', labelAr: 'فوري', labelEn: 'Fawry' };
    default: {
      // No container (or OTHER kind): fall back to the method.
      const m = String(paymentMethod || '').toUpperCase();
      if (m === 'CARD') return { key: 'BANK', labelAr: 'بنك / بطاقة', labelEn: 'Bank / Card' };
      if (m === 'BANK_TRANSFER') return { key: 'BANK', labelAr: 'إنستاباي / تحويل بنكي', labelEn: 'InstaPay / Bank Transfer' };
      if (m === 'WALLET') return { key: 'WALLET', labelAr: 'محفظة', labelEn: 'Wallet' };
      if (m === 'CHEQUE') return { key: 'OTHER', labelAr: 'شيك', labelEn: 'Cheque' };
      return { key: 'OTHER', labelAr: 'أخرى', labelEn: 'Other' };
    }
  }
}

/** payment_method derived from a container kind (D7). */
export function methodForContainerKind(kind: string, keepCurrent: string): string {
  switch (String(kind || '').toUpperCase()) {
    case 'CASH':
      return 'CASH';
    case 'INSTAPAY':
    case 'WALLET':
      return 'WALLET';
    case 'BANK':
      return 'BANK_TRANSFER';
    case 'FAWRY':
      return 'WALLET';
    default:
      return keepCurrent;
  }
}

/** SQLite 'YYYY-MM-DD HH:MM:SS' (UTC, same as datetime('now')). */
export function nowSql(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

async function fdBoxIdOrThrow(db: Db, propertyId: number): Promise<number> {
  const id = await getBoxIdByDepartment(db, propertyId, 'FRONT_DESK');
  if (!id) throw new AccountingError('CASH_BOX_NOT_FOUND', 'خزينة الاستقبال غير موجودة', 404);
  return id;
}

async function mainBoxIdOrThrow(db: Db, propertyId: number): Promise<number> {
  const id = await getBoxIdByDepartment(db, propertyId, 'ADMIN');
  if (!id) throw new AccountingError('CASH_BOX_NOT_FOUND', 'الخزينة الرئيسية غير موجودة', 404);
  return id;
}

async function getShiftOrThrow(db: Db, propertyId: number, shiftId: number): Promise<ShiftRow> {
  const row = await db
    .prepare('SELECT * FROM fd_shifts WHERE id = ? AND property_id = ?')
    .get(shiftId, propertyId) as ShiftRow | undefined;
  if (!row) throw new AccountingError('SHIFT_NOT_FOUND', 'الوردية غير موجودة', 404);
  return row;
}

async function userName(db: Db, userId: number | null | undefined): Promise<string> {
  if (!userId) return '—';
  const row = await db.prepare('SELECT full_name FROM users WHERE id = ?').get(userId) as { full_name: string } | undefined;
  return row?.full_name || '—';
}

async function withNames(db: Db, shift: ShiftRow): Promise<ShiftRow> {
  return {
    ...shift,
    opened_by_name: await userName(db, shift.opened_by),
    closed_by_name: shift.closed_by ? await userName(db, shift.closed_by) : undefined,
    received_by_name: shift.received_by ? await userName(db, shift.received_by) : undefined
  };
}

/** FD portions of the base-currency CASH-kind containers (the drawer). */
async function fdBaseCashPortionTotal(db: Db, propertyId: number, fdBoxId: number): Promise<number> {
  const base = await getBaseCurrency(db, propertyId);
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(cbc.balance), 0) AS t
       FROM cash_box_containers cbc
       JOIN cash_containers cc ON cc.id = cbc.container_id
       WHERE cbc.property_id = ? AND cbc.cash_box_id = ? AND cc.kind = 'CASH' AND UPPER(cc.currency) = ?`
    )
    .get(propertyId, fdBoxId, base.toUpperCase()) as { t: number };
  return roundMoney(row?.t || 0);
}

// ---------------------------------------------------------------- open

/**
 * Opening watermarks (QA 2026-12-23 track A): the envelope window is
 * second-precision text timestamps, so a shift opened in the SAME
 * second the previous envelope was received used to swallow that
 * receive's FD->MAIN transfer into its own expected cash (observed:
 * evening expected -19,000 instead of 0). Row ids are monotonic, so
 * openShift freezes the current max payment/expense/container-tx ids
 * in method_breakdown_json (overwritten by the real breakdown at
 * close) and closeShift only snapshots rows ABOVE the watermarks.
 * Legacy shifts without watermarks keep the old window behaviour.
 */
interface OpeningWatermarks {
  paymentId: number;
  expenseId: number;
  containerTxId: number;
}

function parseOpeningWatermarks(shift: ShiftRow): OpeningWatermarks {
  try {
    const parsed = JSON.parse(String(shift.method_breakdown_json || '{}')) as {
      openingWatermarks?: Partial<OpeningWatermarks>;
    };
    const w = parsed.openingWatermarks;
    if (w) {
      return {
        paymentId: Number(w.paymentId || 0),
        expenseId: Number(w.expenseId || 0),
        containerTxId: Number(w.containerTxId || 0)
      };
    }
  } catch {
    // not JSON (legacy '') — fall through to zero watermarks
  }
  return { paymentId: 0, expenseId: 0, containerTxId: 0 };
}

export async function openShift(
  db: Db,
  propertyId: number,
  user: AuthUser,
  input: { shiftName: string; openingCashCounted: unknown }
): Promise<ShiftRow> {
  const shiftName = String(input.shiftName || '').toUpperCase();
  if (!SHIFT_NAMES.includes(shiftName as (typeof SHIFT_NAMES)[number])) {
    throw new AccountingError('INVALID_SHIFT_NAME', 'اسم الوردية يجب أن يكون MORNING أو EVENING أو NIGHT', 400);
  }
  const counted = assertCountedCash(input.openingCashCounted, 'عدّ الدرج عند الفتح');
  // Night-audit lock: no new shift inside a closed business day.
  await assertBusinessDayOpen(db, propertyId);
  const open = await db
    .prepare(
      `SELECT s.id, s.opened_at, u.full_name AS opened_by_name
       FROM fd_shifts s LEFT JOIN users u ON u.id = s.opened_by
       WHERE s.property_id = ? AND s.status = 'OPEN' LIMIT 1`
    )
    .get(propertyId) as { id: number; opened_at: string; opened_by_name: string | null } | undefined;
  if (open) {
    throw new AccountingError(
      'SHIFT_ALREADY_OPEN',
      `في وردية مفتوحة بالفعل باسم ${open.opened_by_name || 'زميلك'} من ${String(open.opened_at).slice(11, 16)} — مينفعش ورديتين مفتوحين في نفس الوقت. لازم تتقفل وتتسلم الأول قبل فتح وردية جديدة.`,
      409
    );
  }
  const fdBoxId = await fdBoxIdOrThrow(db, propertyId);
  const openingSystem = await fdBaseCashPortionTotal(db, propertyId, fdBoxId);
  const shiftNumber = await nextSequenceNumber(db, 'fd_shifts', 'shift_number', 'SH', propertyId);
  const wmRow = await db
    .prepare(
      `SELECT
         COALESCE((SELECT MAX(id) FROM payments WHERE property_id = ?), 0) AS payment_id,
         COALESCE((SELECT MAX(id) FROM expenses WHERE property_id = ?), 0) AS expense_id,
         COALESCE((SELECT MAX(id) FROM cash_container_transactions WHERE property_id = ?), 0) AS container_tx_id`
    )
    .get(propertyId, propertyId, propertyId) as { payment_id: number; expense_id: number; container_tx_id: number };
  const openingWatermarks: OpeningWatermarks = {
    paymentId: Number(wmRow.payment_id || 0),
    expenseId: Number(wmRow.expense_id || 0),
    containerTxId: Number(wmRow.container_tx_id || 0)
  };
  let res;
  try {
    res = await db
      .prepare(
        `INSERT INTO fd_shifts (property_id, shift_number, shift_name, shift_date, cash_box_id, status, opened_by, opened_at, opening_cash_counted, opening_cash_system, method_breakdown_json)
         VALUES (?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, ?)`
      )
      .run(propertyId, shiftNumber, shiftName, formatDateISO(), fdBoxId, user.id, nowSql(), counted, openingSystem, JSON.stringify({ buckets: [], openingWatermarks }));
  } catch (e) {
    // Concurrency backstop (migration 091 partial unique index):
    // two simultaneous opens — exactly one lands, the other gets
    // the same clear Arabic refusal naming the winner.
    const msg = String((e as Error)?.message || '');
    if (/unique|duplicate/i.test(msg)) {
      const winner = await db
        .prepare(
          `SELECT s.opened_at, u.full_name AS opened_by_name
           FROM fd_shifts s LEFT JOIN users u ON u.id = s.opened_by
           WHERE s.property_id = ? AND s.status = 'OPEN' LIMIT 1`
        )
        .get(propertyId) as { opened_at: string; opened_by_name: string | null } | undefined;
      throw new AccountingError(
        'SHIFT_ALREADY_OPEN',
        `في وردية مفتوحة بالفعل${winner ? ` باسم ${winner.opened_by_name || 'زميلك'} من ${String(winner.opened_at).slice(11, 16)}` : ''} — مينفعش ورديتين مفتوحين في نفس الوقت. لازم تتقفل وتتسلم الأول قبل فتح وردية جديدة.`,
        409
      );
    }
    throw e;
  }
  const shift = await getShiftOrThrow(db, propertyId, Number(res.lastInsertRowid));
  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'SHIFT_OPENED',
    entityType: 'FD_SHIFT',
    entityId: shift.id,
    entityLabel: shiftNumber,
    messageAr: `تم فتح وردية ${shiftName} (${shiftNumber}) — عدّ الدرج عند الفتح ${counted} ${await getBaseCurrency(db, propertyId)}، ورصيد النظام ${openingSystem}`,
    after: { shiftNumber, shiftName, openingCashCounted: counted, openingCashSystem: openingSystem }
  });
  await emitNotification(db, {
    propertyId,
    type: 'SHIFT_OPENED',
    audience: { roleCodes: ['HOTEL_MANAGER', 'FRONT_DESK_MANAGER'] },
    titleAr: `فُتحت وردية ${shiftName} (${shiftNumber})`,
    titleEn: `Shift ${shiftName} (${shiftNumber}) opened`,
    bodyAr: `${user.fullName} فتح الوردية — عدّ الدرج ${counted}`,
    bodyEn: `${user.fullName} opened the shift — drawer count ${counted}`,
    linkRoute: '/shifts',
    entityType: 'FD_SHIFT',
    entityId: shift.id,
    dedupKey: `SHIFT_OPENED:${shiftNumber}`
  });
  broadcastEvent(propertyId, 'SHIFT_OPENED', { shiftId: shift.id, shiftNumber });
  return await withNames(db, shift);
}

// ------------------------------------------------------- close helpers

type CloseOpDraft = {
  operationType: 'PAYMENT' | 'EXPENSE';
  entityId: number;
  approvalRequestId: number | null;
  paymentNumber: string;
  paymentMethod: string;
  containerId: number | null;
  containerKind: string | null;
  containerCurrency: string | null;
  direction: string;
  amount: number;
  originalAmount: number;
  exchangeRate: number | null;
  currency: string;
  recordedBy: number | null;
  recordedAt: string;
  liveStatus: 'PENDING' | 'APPROVED' | 'REJECTED';
};

function computeBreakdown(drafts: CloseOpDraft[], base: string): MethodBreakdown {
  const byKey = new Map<string, MethodBucket>();
  for (const d of drafts) {
    const b = bucketFor(d.containerKind, d.paymentMethod);
    // Foreign-currency buckets are shown in their own currency with
    // the stored rate beside them, never folded 1:1 into the base
    // total. Base buckets use the base amount.
    const foreign = d.containerCurrency && d.containerCurrency.toUpperCase() !== base.toUpperCase();
    const currency = foreign ? String(d.containerCurrency).toUpperCase() : base.toUpperCase();
    const value = foreign ? roundMoney(d.originalAmount) : roundMoney(d.amount);
    const rate = foreign ? (d.exchangeRate ?? null) : 1;
    let bucket = byKey.get(b.key);
    if (!bucket) {
      bucket = { key: b.key, labelAr: b.labelAr, labelEn: b.labelEn, currency, rate, in: 0, out: 0, net: 0, count: 0, pending: 0, approved: 0 };
      byKey.set(b.key, bucket);
    }
    const signed = d.direction === 'INBOUND' ? value : -value;
    if (signed >= 0) bucket.in = roundMoney(bucket.in + signed);
    else bucket.out = roundMoney(bucket.out + Math.abs(signed));
    bucket.net = roundMoney(bucket.net + signed);
    bucket.count += 1;
    if (d.liveStatus === 'PENDING') bucket.pending = roundMoney(bucket.pending + value);
    else if (d.liveStatus === 'APPROVED') bucket.approved = roundMoney(bucket.approved + value);
  }
  return { buckets: [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key)), baseCurrency: base };
}

// ---------------------------------------------------------------- close

export async function closeShift(
  db: Db,
  propertyId: number,
  user: AuthUser,
  shiftId: number,
  input: { countedCash: unknown; ledgerNotes?: string }
): Promise<{ shift: ShiftRow; envelope: Awaited<ReturnType<typeof buildEnvelope>> }> {
  const shift = await getShiftOrThrow(db, propertyId, shiftId);
  if (shift.status !== 'OPEN') {
    throw new AccountingError('SHIFT_NOT_OPEN', 'هذه الوردية ليست مفتوحة', 409);
  }
  // QA28 role-tampering: any shifts.open holder could close a
  // colleague's shift with a fake count. Only the opener closes his
  // own shift; closing another's needs shifts.receive (front-desk
  // manager) or a manager/admin role.
  if (
    Number(shift.opened_by) !== Number(user.id) &&
    !user.permissions.includes('shifts.receive') &&
    !['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(user.roleCode)
  ) {
    throw new AccountingError(
      'SHIFT_NOT_OWN',
      'لا يمكنك إغلاق وردية زميلك بعدّ من عندك — صاحب الوردية يغلقها، أو مدير الاستقبال بصلاحية الاستلام',
      403
    );
  }
  const counted = assertCountedCash(input.countedCash, 'عدّ الدرج عند الإغلاق');
  const base = await getBaseCurrency(db, propertyId);
  const fdBoxId = shift.cash_box_id;
  const closedAt = nowSql();
  const openedAt = shift.opened_at;
  const watermarks = parseOpeningWatermarks(shift);

  // --- Snapshot: every payment recorded against the FD box in the
  // window (any status — the snapshot records it; only PENDING rows
  // are receivable) + every expense created in the window.
  const payRows = await db
    .prepare(
      `SELECT p.*, cc.kind AS container_kind, cc.currency AS container_currency, cc.primary_box_id AS container_primary_box
       FROM payments p
       LEFT JOIN cash_containers cc ON cc.id = p.container_id
       WHERE p.property_id = ? AND p.cash_box_id = ? AND p.created_at >= ? AND p.created_at <= ? AND p.id > ?
       ORDER BY p.payment_number ASC`
    )
    .all(propertyId, fdBoxId, openedAt, closedAt, watermarks.paymentId) as Array<Record<string, unknown>>;
  const expRows = await db
    .prepare(
      `SELECT e.*, cc.kind AS container_kind, cc.currency AS container_currency, cc.primary_box_id AS container_primary_box
       FROM expenses e
       JOIN cash_containers cc ON cc.id = e.container_id
       WHERE e.property_id = ? AND e.created_at >= ? AND e.created_at <= ? AND e.id > ?
       ORDER BY e.voucher_number ASC`
    )
    .all(propertyId, openedAt, closedAt, watermarks.expenseId) as Array<Record<string, unknown>>;

  const drafts: CloseOpDraft[] = [];
  for (const p of payRows) {
    const status = String(p.status || '');
    drafts.push({
      operationType: 'PAYMENT',
      entityId: Number(p.id),
      approvalRequestId: p.approval_request_id ? Number(p.approval_request_id) : null,
      paymentNumber: String(p.payment_number || ''),
      paymentMethod: String(p.payment_method || ''),
      containerId: p.container_id ? Number(p.container_id) : null,
      containerKind: (p.container_kind as string | null) ?? null,
      containerCurrency: (p.container_currency as string | null) ?? null,
      direction: String(p.direction || 'INBOUND'),
      amount: roundMoney(Number(p.amount || 0)),
      originalAmount: roundMoney(Number(p.original_amount ?? p.amount ?? 0)),
      exchangeRate: p.exchange_rate ? Number(p.exchange_rate) : null,
      currency: String(p.currency || base),
      recordedBy: p.recorded_by ? Number(p.recorded_by) : null,
      recordedAt: String(p.created_at || ''),
      liveStatus: status === 'APPROVED' ? 'APPROVED' : status === 'REJECTED' ? 'REJECTED' : 'PENDING'
    });
  }
  for (const e of expRows) {
    const status = String(e.status || '');
    drafts.push({
      operationType: 'EXPENSE',
      entityId: Number(e.id),
      approvalRequestId: e.approval_request_id ? Number(e.approval_request_id) : null,
      paymentNumber: String(e.voucher_number || ''),
      paymentMethod: 'CASH',
      containerId: e.container_id ? Number(e.container_id) : null,
      containerKind: (e.container_kind as string | null) ?? null,
      containerCurrency: (e.container_currency as string | null) ?? null,
      direction: 'OUTBOUND',
      amount: roundMoney(Number(e.amount || 0)),
      originalAmount: roundMoney(Number(e.amount || 0)),
      exchangeRate: null,
      currency: String(e.currency || base),
      recordedBy: e.recorded_by ? Number(e.recorded_by) : null,
      recordedAt: String(e.created_at || ''),
      liveStatus: status === 'APPROVED' ? 'APPROVED' : status === 'REJECTED' ? 'REJECTED' : 'PENDING'
    });
  }

  // --- Expected cash (D3, base currency, CASH-kind containers only):
  // opening count + posted FD cash movements in the window + pending
  // cash operations in the window + the approved-expense correction
  // (an expense approved mid-shift posts against its container's
  // PRIMARY box portion, not the FD drawer, so its amount is
  // subtracted explicitly — the cash physically left the drawer).
  const postedRows = await db
    .prepare(
      `SELECT COALESCE(SUM(cct.signed_amount), 0) AS t
       FROM cash_container_transactions cct
       JOIN cash_containers cc ON cc.id = cct.container_id
       WHERE cct.property_id = ? AND cct.cash_box_id = ? AND cct.created_at >= ? AND cct.created_at <= ? AND cct.id > ?
         AND cc.kind = 'CASH' AND UPPER(cc.currency) = ?
         AND (cct.journal_entry_id IS NULL OR cct.journal_entry_id NOT IN (SELECT variance_journal_entry_id FROM fd_shifts WHERE property_id = ? AND variance_journal_entry_id IS NOT NULL))`
    )
    .get(propertyId, fdBoxId, openedAt, closedAt, watermarks.containerTxId, base.toUpperCase(), propertyId) as { t: number };
  const postedNet = roundMoney(postedRows?.t || 0);
  let pendingNet = 0;
  for (const d of drafts) {
    if (d.liveStatus !== 'PENDING') continue;
    if (String(d.containerKind || '').toUpperCase() !== 'CASH') continue;
    if (String(d.containerCurrency || base).toUpperCase() !== base.toUpperCase()) continue;
    pendingNet = roundMoney(pendingNet + (d.direction === 'INBOUND' ? d.amount : -d.amount));
  }
  let approvedExpenseCorrection = 0;
  for (const d of drafts) {
    if (d.operationType !== 'EXPENSE' || d.liveStatus !== 'APPROVED') continue;
    if (String(d.containerKind || '').toUpperCase() !== 'CASH') continue;
    if (String(d.containerCurrency || base).toUpperCase() !== base.toUpperCase()) continue;
    // The expense's settlement tx went to its container's primary
    // box — if that is not the FD drawer, it is not in postedNet.
    const primaryBox = (expRows.find((e) => Number(e.id) === d.entityId)?.container_primary_box as number | null) ?? null;
    if (primaryBox !== null && Number(primaryBox) !== Number(fdBoxId)) {
      approvedExpenseCorrection = roundMoney(approvedExpenseCorrection - d.amount);
    }
  }
  const expected = roundMoney(Number(shift.opening_cash_counted) + postedNet + pendingNet + approvedExpenseCorrection);
  const variance = roundMoney(counted - expected);
  const breakdown = computeBreakdown(drafts, base);

  // --- Freeze the snapshot rows.
  for (const d of drafts) {
    await db.prepare(
      `INSERT INTO fd_shift_operations (property_id, shift_id, operation_type, entity_type, entity_id, approval_request_id, payment_number, payment_method, container_id, direction, amount, currency, recorded_by, recorded_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      propertyId, shift.id, d.operationType, d.operationType, d.entityId, d.approvalRequestId, d.paymentNumber,
      d.paymentMethod, d.containerId, d.direction, d.amount, d.currency, d.recordedBy, d.recordedAt, d.liveStatus
    );
  }

  const closeUpd = await db.prepare(
    `UPDATE fd_shifts
     SET status = 'CLOSED', closed_by = ?, closed_at = ?, counted_cash = ?, expected_cash = ?, variance = ?,
         method_breakdown_json = ?, ledger_notes = ?
     WHERE id = ? AND property_id = ? AND status = 'OPEN'`
  ).run(user.id, closedAt, counted, expected, variance, JSON.stringify(breakdown), String(input.ledgerNotes || ''), shift.id, propertyId);
  // Concurrent double close: exactly one wins; the loser's whole
  // transaction (snapshot rows included) rolls back on this throw.
  if (closeUpd.changes !== 1) {
    throw new AccountingError('SHIFT_NOT_OPEN', 'هذه الوردية ليست مفتوحة — أُغلقت للتو', 409);
  }

  const closed = await withNames(db, await getShiftOrThrow(db, propertyId, shift.id));
  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'SHIFT_CLOSED',
    entityType: 'FD_SHIFT',
    entityId: shift.id,
    entityLabel: shift.shift_number,
    messageAr: `أُغلقت وردية ${shift.shift_name} (${shift.shift_number}) — المتوقع ${expected} ${base}، والمعدود ${counted} ${base}، والفرق ${variance} ${base} — ${drafts.length} عملية في الظرف`,
    after: { shiftNumber: shift.shift_number, expectedCash: expected, countedCash: counted, variance, operations: drafts.length, methodBreakdown: breakdown }
  });
  await emitNotification(db, {
    propertyId,
    type: 'SHIFT_CLOSED',
    audience: { roleCodes: ['HOTEL_MANAGER', 'FRONT_DESK_MANAGER'] },
    titleAr: `أُغلقت وردية ${shift.shift_name} (${shift.shift_number}) — بانتظار الاستلام`,
    titleEn: `Shift ${shift.shift_name} (${shift.shift_number}) closed — awaiting receive`,
    bodyAr: `المتوقع ${expected} ${base} • المعدود ${counted} ${base} • الفرق ${variance} ${base} • ${drafts.length} عملية`,
    bodyEn: `Expected ${expected} ${base} • Counted ${counted} ${base} • Variance ${variance} ${base} • ${drafts.length} operations`,
    linkRoute: '/shifts',
    entityType: 'FD_SHIFT',
    entityId: shift.id,
    dedupKey: `SHIFT_CLOSED:${shift.shift_number}`
  });
  if (variance !== 0) {
    await emitNotification(db, {
      propertyId,
      type: 'CASH_SHORTAGE',
      severity: variance < 0 ? 'error' : 'warning',
      audience: { roleCode: 'HOTEL_MANAGER' },
      titleAr: variance < 0 ? `عجز في وردية ${shift.shift_number}: ${Math.abs(variance)} ${base}` : `زيادة في وردية ${shift.shift_number}: ${variance} ${base}`,
      titleEn: variance < 0 ? `Shortage in shift ${shift.shift_number}: ${Math.abs(variance)} ${base}` : `Overage in shift ${shift.shift_number}: ${variance} ${base}`,
      bodyAr: `المتوقع ${expected} ${base} والمعدود ${counted} ${base} — راجع الوردية قبل الاستلام`,
      bodyEn: `Expected ${expected} ${base}, counted ${counted} ${base} — review the shift before receiving`,
      linkRoute: '/shifts',
      entityType: 'FD_SHIFT',
      entityId: shift.id,
      dedupKey: `CASH_SHORTAGE:${shift.shift_number}`
    });
  }
  broadcastEvent(propertyId, 'SHIFT_CLOSED', { shiftId: shift.id, shiftNumber: shift.shift_number, variance });
  return { shift: closed, envelope: await buildEnvelope(db, propertyId, closed) };
}

// ------------------------------------------------------------ envelope

export async function buildEnvelope(db: Db, propertyId: number, shift: ShiftRow): Promise<{
  shift: ShiftRow;
  breakdown: MethodBreakdown;
  operations: ShiftOperationRow[];
  ledgerUnmatched: number;
  paySequenceGap: { hasGap: boolean; missing: string[] };
  fdBoxCode: string;
  mainBoxCode: string;
}> {
  const base = await getBaseCurrency(db, propertyId);
  const fdBox = await db.prepare('SELECT code FROM cash_boxes WHERE id = ?').get(shift.cash_box_id) as { code: string } | undefined;
  const mainBoxId = await getBoxIdByDepartment(db, propertyId, 'ADMIN');
  const mainBox = mainBoxId ? (await db.prepare('SELECT code FROM cash_boxes WHERE id = ?').get(mainBoxId) as { code: string } | undefined) : undefined;

  const rows = await db
    .prepare(
      `SELECT so.*,
              u.full_name AS recorded_by_name,
              cc.name_ar AS container_name_ar, cc.kind AS container_kind,
              p.gateway_reference AS gateway_reference, p.proof_photo_path AS proof_photo_path,
              p.receipt_number AS receipt_number, p.status AS payment_status,
              p.original_amount AS original_amount, p.currency AS pay_currency, p.exchange_rate AS exchange_rate,
              b.booking_number AS booking_number, g.full_name_ar AS guest_name,
              rm.room_number AS room_number,
              e.payee AS payee, e.voucher_number AS expense_voucher, e.status AS expense_status
       FROM fd_shift_operations so
       LEFT JOIN users u ON u.id = so.recorded_by
       LEFT JOIN cash_containers cc ON cc.id = so.container_id
       LEFT JOIN payments p ON so.operation_type = 'PAYMENT' AND p.id = so.entity_id
       LEFT JOIN bookings b ON p.booking_id = b.id
       LEFT JOIN guests g ON p.guest_id = g.id
       LEFT JOIN stays s ON p.stay_id = s.id
       LEFT JOIN rooms rm ON s.room_id = rm.id
       LEFT JOIN expenses e ON so.operation_type = 'EXPENSE' AND e.id = so.entity_id
       WHERE so.property_id = ? AND so.shift_id = ?
       ORDER BY so.id ASC`
    )
    .all(propertyId, shift.id) as Array<Record<string, unknown>>;

  // Live status: an operation approved/rejected individually after
  // close (via ApprovalsPage or the envelope's per-op review) shows
  // its live state, not the frozen one — the frozen row keeps the
  // close-time picture in `status` until receive updates it.
  // SKIPPED/FAILED are receive-time outcomes: only the snapshot row
  // can say those, so they win over the live entity status.
  const liveStatus = (r: Record<string, unknown>): ShiftOperationRow['status'] => {
    const frozen = r.status as ShiftOperationRow['status'];
    if (frozen === 'SKIPPED' || frozen === 'FAILED') return frozen;
    const ps = String(r.payment_status || r.expense_status || '').toUpperCase();
    if (ps === 'APPROVED') return 'APPROVED';
    if (ps === 'REJECTED') return 'REJECTED';
    if (ps === 'PENDING_APPROVAL') return 'PENDING';
    return frozen;
  };
  const operations: ShiftOperationRow[] = await Promise.all(rows.map(async (r) => {
    const container = r.container_id
      ? (await db.prepare('SELECT primary_box_id FROM cash_containers WHERE id = ?').get(Number(r.container_id)) as { primary_box_id: number | null } | undefined)
      : undefined;
    const crossBox =
      r.operation_type === 'EXPENSE' && container?.primary_box_id !== null && container?.primary_box_id !== undefined && Number(container.primary_box_id) !== Number(shift.cash_box_id)
        ? 'يُصرف من حصة خزنة أخرى (الحاوية مشتركة) — المبلغ خرج فعلياً من درج الاستقبال'
        : null;
    return {
      id: Number(r.id),
      shift_id: Number(r.shift_id),
      operation_type: r.operation_type as 'PAYMENT' | 'EXPENSE',
      entity_type: String(r.entity_type || ''),
      entity_id: Number(r.entity_id),
      approval_request_id: r.approval_request_id ? Number(r.approval_request_id) : null,
      payment_number: String(r.payment_number || ''),
      payment_method: String(r.payment_method || ''),
      container_id: r.container_id ? Number(r.container_id) : null,
      direction: String(r.direction || 'INBOUND'),
      amount: roundMoney(Number(r.amount || 0)),
      currency: String(r.currency || base),
      recorded_by: r.recorded_by ? Number(r.recorded_by) : null,
      recorded_at: String(r.recorded_at || ''),
      status: liveStatus(r),
      decision_note: String(r.decision_note || ''),
      ledger_matched: Number(r.ledger_matched || 0),
      matched_by: r.matched_by ? Number(r.matched_by) : null,
      matched_at: r.matched_at ? String(r.matched_at) : null,
      recorded_by_name: (r.recorded_by_name as string) || '—',
      booking_number: (r.booking_number as string | null) ?? null,
      room_number: (r.room_number as string | null) ?? null,
      guest_name: (r.guest_name as string | null) ?? null,
      container_name_ar: (r.container_name_ar as string | null) ?? null,
      container_kind: (r.container_kind as string | null) ?? null,
      gateway_reference: String(r.gateway_reference || ''),
      proof_photo_path: normalizeStoredKey(r.proof_photo_path as string | null),
      receipt_number: String(r.receipt_number || ''),
      payment_status: String(r.payment_status || ''),
      payee: (r.payee as string | null) ?? null,
      cross_box_note: crossBox
    };
  }));

  // Live per-method breakdown (pending/approved split follows the
  // operations' CURRENT state, so a single approval after close
  // moves its amount from pending to approved on the envelope).
  // Foreign buckets use the payment's original amount + stored rate
  // (the snapshot stores base amounts only).
  const payOriginals = new Map<number, { originalAmount: number; exchangeRate: number | null }>();
  for (const r of rows) {
    if (r.operation_type === 'PAYMENT') {
      payOriginals.set(Number(r.entity_id), {
        originalAmount: roundMoney(Number(r.original_amount ?? r.amount ?? 0)),
        exchangeRate: r.exchange_rate ? Number(r.exchange_rate as number) : null
      });
    }
  }
  const drafts: CloseOpDraft[] = operations.map((op) => {
    const orig = payOriginals.get(op.entity_id);
    return {
      operationType: op.operation_type,
      entityId: op.entity_id,
      approvalRequestId: op.approval_request_id,
      paymentNumber: op.payment_number,
      paymentMethod: op.payment_method,
      containerId: op.container_id,
      containerKind: op.container_kind ?? null,
      containerCurrency: null,
      direction: op.direction,
      amount: op.amount,
      originalAmount: orig ? orig.originalAmount : op.amount,
      exchangeRate: orig ? orig.exchangeRate : null,
      currency: op.currency,
      recordedBy: op.recorded_by,
      recordedAt: op.recorded_at,
      liveStatus: op.status === 'APPROVED' ? 'APPROVED' : op.status === 'REJECTED' ? 'REJECTED' : 'PENDING'
    };
  });
  // Currency/kind for the live breakdown come from the container
  // rows (the snapshot stores base amounts; foreign buckets need
  // the container currency).
  for (const d of drafts) {
    if (!d.containerId) continue;
    const c = await db.prepare('SELECT kind, currency FROM cash_containers WHERE id = ?').get(d.containerId) as
      | { kind: string; currency: string }
      | undefined;
    if (c) {
      d.containerKind = c.kind;
      d.containerCurrency = c.currency;
    }
  }
  const breakdown = computeBreakdown(drafts, base);

  const ledgerUnmatched = operations.filter((o) => !o.ledger_matched).length;

  // PAY-sequence gap check (D9): numbers are MAX-derived at insert,
  // so a rollback leaves NO gap — only a deletion does. A gap is
  // flagged "sequence gap — verify", never asserted as fraud. The
  // sequence is global per property, so the window query ignores the
  // cash box (a buffet payment recorded in the window takes a number
  // too — it is not a gap in the FD sequence).
  const payNumbers = await db
    .prepare(
      `SELECT payment_number FROM payments
       WHERE property_id = ? AND created_at >= ? AND created_at <= ? AND payment_number LIKE 'PAY-%'
       ORDER BY payment_number ASC`
    )
    .all(propertyId, shift.opened_at, shift.closed_at || nowSql()) as Array<{ payment_number: string }>;
  const seqNums = payNumbers
    .map((r) => {
      const m = /PAY-(\d{4})-(\d{4})$/.exec(String(r.payment_number));
      return m ? { year: m[1], n: Number(m[2]), raw: String(r.payment_number) } : null;
    })
    .filter((x): x is { year: string; n: number; raw: string } => x !== null);
  const missing: string[] = [];
  const byYear = new Map<string, number[]>();
  for (const s of seqNums) {
    const arr = byYear.get(s.year) || [];
    arr.push(s.n);
    byYear.set(s.year, arr);
  }
  for (const [year, nums] of byYear) {
    const set = new Set(nums);
    const min = Math.min(...nums);
    const max = Math.max(...nums);
    for (let n = min; n <= max; n++) {
      if (!set.has(n)) missing.push(`PAY-${year}-${String(n).padStart(4, '0')}`);
    }
  }

  return {
    shift: await withNames(db, shift),
    breakdown,
    operations,
    ledgerUnmatched,
    paySequenceGap: { hasGap: missing.length > 0, missing },
    fdBoxCode: fdBox?.code || 'CB-FD',
    mainBoxCode: mainBox?.code || 'CB-MAIN'
  };
}

export async function getEnvelope(db: Db, propertyId: number, shiftId: number) {
  const shift = await getShiftOrThrow(db, propertyId, shiftId);
  return await buildEnvelope(db, propertyId, shift);
}

export async function listShifts(
  db: Db,
  propertyId: number,
  query: { status?: string; date?: string; shiftName?: string; page?: number; pageSize?: number }
): Promise<{ shifts: ShiftRow[]; total: number; page: number; pageSize: number }> {
  const page = Math.max(1, Number(query.page || 1));
  const pageSize = Math.min(50, Math.max(1, Number(query.pageSize || 10)));
  const where: string[] = ['property_id = ?'];
  const params: Array<string | number> = [propertyId];
  if (query.status) {
    where.push('status = ?');
    params.push(String(query.status));
  }
  if (query.date) {
    where.push('shift_date = ?');
    params.push(String(query.date));
  }
  if (query.shiftName) {
    where.push('shift_name = ?');
    params.push(String(query.shiftName).toUpperCase());
  }
  const totalRow = await db
    .prepare(`SELECT COUNT(*) AS c FROM fd_shifts WHERE ${where.join(' AND ')}`)
    .get(...params) as { c: number };
  const rows = await db
    .prepare(
      `SELECT * FROM fd_shifts WHERE ${where.join(' AND ')} ORDER BY opened_at DESC, id DESC LIMIT ? OFFSET ?`
    )
    .all(...params, pageSize, (page - 1) * pageSize) as unknown as ShiftRow[];
  return { shifts: await Promise.all(rows.map(async (s) => await withNames(db, s))), total: Number(totalRow?.c || 0), page, pageSize };
}

export async function getCurrentShift(db: Db, propertyId: number): Promise<ShiftRow | null> {
  const open = await db
    .prepare(`SELECT * FROM fd_shifts WHERE property_id = ? AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1`)
    .get(propertyId) as ShiftRow | undefined;
  if (open) return await withNames(db, open);
  const closed = await db
    .prepare(`SELECT * FROM fd_shifts WHERE property_id = ? AND status = 'CLOSED' ORDER BY opened_at DESC LIMIT 1`)
    .get(propertyId) as ShiftRow | undefined;
  if (closed) return await withNames(db, closed);
  const latest = await db
    .prepare(`SELECT * FROM fd_shifts WHERE property_id = ? ORDER BY opened_at DESC, id DESC LIMIT 1`)
    .get(propertyId) as ShiftRow | undefined;
  return latest ? await withNames(db, latest) : null;
}

// --------------------------------------------------------------- receive

export interface ReceiveOpResult {
  operationId: number;
  paymentNumber: string;
  status: 'APPROVED' | 'REJECTED' | 'SKIPPED' | 'FAILED' | 'PENDING';
  note: string;
}

export interface ReceiveTransferResult {
  containerId: number;
  containerCode: string;
  containerNameAr: string;
  currency: string;
  portionBefore: number;
  transferAmount: number;
  floatKept: number;
  crossBoxCorrection: number;
  journalEntryId: number | null;
  fxUnconverted: boolean;
}

export async function receiveShift(
  db: Db,
  propertyId: number,
  manager: AuthUser,
  shiftId: number,
  input: { varianceReason?: string; ledgerNotes?: string }
): Promise<{
  shift: ShiftRow;
  received: boolean;
  results: ReceiveOpResult[];
  transfers: ReceiveTransferResult[];
  varianceJournalEntryId: number | null;
  ledgerUnmatchedCount: number;
  summary: { approved: number; rejected: number; skipped: number; failed: number; stillPending: number };
}> {
  const shift = await getShiftOrThrow(db, propertyId, shiftId);
  if (shift.status !== 'CLOSED') {
    if (['RECEIVED', 'PARTIALLY_RECEIVED', 'RECEIVED_WITH_SHORTAGE', 'RECEIVED_WITH_OVERAGE'].includes(shift.status)) {
      throw new AccountingError('SHIFT_ALREADY_RECEIVED', 'هذه الوردية مستلَمة بالفعل — لا يمكن استلامها مرتين', 409);
    }
    throw new AccountingError('SHIFT_NOT_CLOSED', 'الوردية ليست مغلقة بعد — أغلقها أولاً قبل الاستلام', 409);
  }
  // Night-audit lock (QA 2026-12-24): receive approves pending ops,
  // posts the variance journal and transfers portions — all dated
  // today. Into a closed day it rewrote the frozen snapshot.
  await assertBusinessDayOpen(db, propertyId);
  const base = await getBaseCurrency(db, propertyId);
  const variance = roundMoney(Number(shift.variance || 0));
  const varianceReason = String(input.varianceReason || '').trim();
  if (variance !== 0 && varianceReason.length < 10) {
    throw new AccountingError(
      'VARIANCE_REASON_REQUIRED',
      'فرق العدّ غير صفر — اكتب سبب الفرق (10 أحرف على الأقل) قبل الاستلام',
      400
    );
  }
  const fdBoxId = shift.cash_box_id;
  const mainBoxId = await mainBoxIdOrThrow(db, propertyId);

  const ops = await db
    .prepare('SELECT * FROM fd_shift_operations WHERE property_id = ? AND shift_id = ? ORDER BY id ASC')
    .all(propertyId, shift.id) as Array<Record<string, unknown>>;

  // --- Step 1: approve every still-pending operation through the
  // existing decideApprovalRequest (SoD, levels, journal entries and
  // receipt numbers stay intact). Failures are recorded per
  // operation and never abort the rest.
  const results: ReceiveOpResult[] = [];
  let approved = 0;
  let rejected = 0;
  let skipped = 0;
  let failed = 0;
  let stillPending = 0;
  const approvedExpenseByContainer = new Map<number, number>();
  for (const op of ops) {
    const opId = Number(op.id);
    const paymentNumber = String(op.payment_number || '');
    const opStatus = String(op.status || '');
    if (opStatus !== 'PENDING') {
      // Already decided (individually via ApprovalsPage, or in a
      // previous partial pass) — mirror the frozen outcome.
      if (opStatus === 'APPROVED') {
        approved += 1;
        results.push({ operationId: opId, paymentNumber, status: 'APPROVED', note: 'اعتُمدت منفرداً قبل الاستلام' });
      } else if (opStatus === 'REJECTED') {
        rejected += 1;
        results.push({ operationId: opId, paymentNumber, status: 'REJECTED', note: String(op.decision_note || 'مرفوضة') });
      } else {
        results.push({ operationId: opId, paymentNumber, status: opStatus as ReceiveOpResult['status'], note: String(op.decision_note || '') });
      }
      if (opStatus === 'APPROVED' && op.operation_type === 'EXPENSE' && op.container_id) {
        approvedExpenseByContainer.set(Number(op.container_id), roundMoney((approvedExpenseByContainer.get(Number(op.container_id)) || 0) + Number(op.amount || 0)));
      }
      continue;
    }
    const approvalId = op.approval_request_id ? Number(op.approval_request_id) : null;
    if (!approvalId) {
      failed += 1;
      await db.prepare(`UPDATE fd_shift_operations SET status = 'FAILED', decision_note = ? WHERE id = ?`).run('لا يوجد طلب اعتماد مرتبط بهذه العملية', opId);
      results.push({ operationId: opId, paymentNumber, status: 'FAILED', note: 'لا يوجد طلب اعتماد مرتبط بهذه العملية' });
      continue;
    }
    // The request may already have been decided individually between
    // close and receive — mirror it instead of re-deciding.
    const reqRow = await db.prepare('SELECT status, rejection_reason FROM approval_requests WHERE id = ? AND property_id = ?').get(approvalId, propertyId) as
      | { status: string; rejection_reason: string | null }
      | undefined;
    if (reqRow && reqRow.status === 'APPROVED') {
      approved += 1;
      await db.prepare(`UPDATE fd_shift_operations SET status = 'APPROVED', decision_note = ? WHERE id = ?`).run('اعتُمدت منفرداً قبل الاستلام', opId);
      results.push({ operationId: opId, paymentNumber, status: 'APPROVED', note: 'اعتُمدت منفرداً قبل الاستلام' });
      if (op.operation_type === 'EXPENSE' && op.container_id) {
        approvedExpenseByContainer.set(Number(op.container_id), roundMoney((approvedExpenseByContainer.get(Number(op.container_id)) || 0) + Number(op.amount || 0)));
      }
      continue;
    }
    if (reqRow && reqRow.status === 'REJECTED') {
      rejected += 1;
      const note = `رُفضت منفرداً: ${reqRow.rejection_reason || ''}`.trim();
      await db.prepare(`UPDATE fd_shift_operations SET status = 'REJECTED', decision_note = ? WHERE id = ?`).run(note, opId);
      results.push({ operationId: opId, paymentNumber, status: 'REJECTED', note });
      continue;
    }
    try {
      const decided = await decideApprovalRequest(db, {
        propertyId,
        approvalId,
        decision: 'APPROVED',
        reason: `استلام وردية ${shift.shift_number}`,
        user: manager
      });
      if (decided.executed) {
        approved += 1;
        await db.prepare(`UPDATE fd_shift_operations SET status = 'APPROVED', decision_note = ? WHERE id = ?`).run('اعتُمدت ضمن استلام الوردية', opId);
        results.push({ operationId: opId, paymentNumber, status: 'APPROVED', note: 'اعتُمدت ضمن استلام الوردية' });
        if (op.operation_type === 'EXPENSE' && op.container_id) {
          approvedExpenseByContainer.set(Number(op.container_id), roundMoney((approvedExpenseByContainer.get(Number(op.container_id)) || 0) + Number(op.amount || 0)));
        }
      } else {
        // Multi-level approval (e.g. REFUND level 1 of 2): the
        // operation stays pending for the next level.
        stillPending += 1;
        await db.prepare(`UPDATE fd_shift_operations SET status = 'PENDING', decision_note = ? WHERE id = ?`).run('اعتُمد المستوى الأول — بانتظار المستوى الثاني', opId);
        results.push({ operationId: opId, paymentNumber, status: 'PENDING', note: 'اعتُمد المستوى الأول — بانتظار المستوى الثاني' });
      }
    } catch (err) {
      const e = err as { code?: string; message?: string };
      const code = String(e.code || '');
      const msg = String(e.message || 'تعذّر الاعتماد');
      if (code === 'SOD_VIOLATION') {
        skipped += 1;
        await db.prepare(`UPDATE fd_shift_operations SET status = 'SKIPPED', decision_note = ? WHERE id = ?`).run('SELF_RECORDED — سجّلها المستلم نفسه؛ تبقى معلقة لمدير آخر', opId);
        results.push({ operationId: opId, paymentNumber, status: 'SKIPPED', note: 'SELF_RECORDED — سجّلها المستلم نفسه؛ تبقى معلقة لمدير آخر' });
      } else if (code === 'ROLE_NOT_AUTHORIZED') {
        skipped += 1;
        await db.prepare(`UPDATE fd_shift_operations SET status = 'SKIPPED', decision_note = ? WHERE id = ?`).run('ROLE_NOT_AUTHORIZED — دور المستلم لا يخوّل اعتماد هذا النوع من العمليات', opId);
        results.push({ operationId: opId, paymentNumber, status: 'SKIPPED', note: 'ROLE_NOT_AUTHORIZED — دور المستلم لا يخوّل اعتماد هذا النوع' });
      } else if (code === 'ALREADY_DECIDED') {
        // Race: re-read the request and mirror the real outcome.
        const again = await db.prepare('SELECT status, rejection_reason FROM approval_requests WHERE id = ?').get(approvalId) as
          | { status: string; rejection_reason: string | null }
          | undefined;
        if (again?.status === 'APPROVED') {
          approved += 1;
          await db.prepare(`UPDATE fd_shift_operations SET status = 'APPROVED', decision_note = ? WHERE id = ?`).run('اعتُمدت منفرداً قبل الاستلام', opId);
          results.push({ operationId: opId, paymentNumber, status: 'APPROVED', note: 'اعتُمدت منفرداً قبل الاستلام' });
        } else if (again?.status === 'REJECTED') {
          rejected += 1;
          await db.prepare(`UPDATE fd_shift_operations SET status = 'REJECTED', decision_note = ? WHERE id = ?`).run(`رُفضت منفرداً: ${again.rejection_reason || ''}`, opId);
          results.push({ operationId: opId, paymentNumber, status: 'REJECTED', note: `رُفضت منفرداً: ${again.rejection_reason || ''}` });
        } else {
          failed += 1;
          await db.prepare(`UPDATE fd_shift_operations SET status = 'FAILED', decision_note = ? WHERE id = ?`).run(msg, opId);
          results.push({ operationId: opId, paymentNumber, status: 'FAILED', note: msg });
        }
      } else {
        failed += 1;
        await db.prepare(`UPDATE fd_shift_operations SET status = 'FAILED', decision_note = ? WHERE id = ?`).run(msg, opId);
        results.push({ operationId: opId, paymentNumber, status: 'FAILED', note: msg });
      }
    }
  }

  const pendingOps = ops.filter((o) => String(o.status || '') === 'PENDING').length;
  // Nothing was approved and there were pending operations: the
  // receive did not take effect — keep the shift CLOSED, post no
  // journal, move no money. (A front desk manager whose role cannot
  // approve payment receipts lands here with per-op skips.)
  if (pendingOps > 0 && approved === 0) {
    return {
      shift: await withNames(db, await getShiftOrThrow(db, propertyId, shift.id)),
      received: false,
      results,
      transfers: [],
      varianceJournalEntryId: null,
      ledgerUnmatchedCount: ops.filter((o) => Number(o.ledger_matched || 0) === 0).length,
      summary: { approved, rejected, skipped, failed, stillPending }
    };
  }

  // --- Step 2: variance journal (cash container only). The FD
  // portion ends exactly at the counted cash — a shortage is never
  // silently absorbed into the transfer.
  let varianceJeId: number | null = null;
  const ledgerUnmatchedCount = ops.filter((o) => Number(o.ledger_matched || 0) === 0).length;
  if (variance !== 0) {
    // The drawer is the base-currency CASH container holding the
    // largest FD portion (in practice the shared cash pot).
    const cashContainers = await db
      .prepare(
        `SELECT cc.*, COALESCE(cbc.balance, 0) AS fd_portion
         FROM cash_containers cc
         LEFT JOIN cash_box_containers cbc ON cbc.container_id = cc.id AND cbc.cash_box_id = ? AND cbc.property_id = ?
         WHERE cc.property_id = ? AND cc.kind = 'CASH' AND UPPER(cc.currency) = ? AND cc.is_active = true
         ORDER BY fd_portion DESC, cc.id ASC`
      )
      .all(fdBoxId, propertyId, propertyId, base.toUpperCase()) as Array<ContainerRow & { fd_portion: number }>;
    const drawer = cashContainers[0];
    if (!drawer) {
      throw new AccountingError('VARIANCE_NO_CASH_CONTAINER', 'لا توجد حاوية نقدية بالعملة الأساسية لتسوية فرق العدّ', 400);
    }
    const absVar = Math.abs(variance);
    const shortage = variance < 0;
    const shortageAcc = await getAccountIdByRole(db, propertyId, 'CASH_COUNT_SHORTAGE');
    const overageAcc = await getAccountIdByRole(db, propertyId, 'CASH_COUNT_GAIN');
    const je = await postJournalEntry(db, {
      propertyId,
      entryDate: formatDateISO(),
      sourceModule: 'SHIFT_RECEIVE',
      sourceId: shift.id,
      referenceNumber: shift.shift_number,
      description: shortage
        ? `عجز جرد وردية ${shift.shift_number} (${Math.abs(variance)} ${base}) — ${varianceReason}`
        : `زيادة جرد وردية ${shift.shift_number} (${variance} ${base}) — ${varianceReason}`,
      createdBy: manager.id,
      approvedBy: manager.id,
      lines: shortage
        ? [
            { accountId: shortageAcc, debit: absVar, credit: 0, description: `عجز وردية ${shift.shift_number}` },
            { accountId: drawer.account_id, debit: 0, credit: absVar, description: `عجز وردية ${shift.shift_number} — ${drawer.name_ar}` }
          ]
        : [
            { accountId: drawer.account_id, debit: absVar, credit: 0, description: `زيادة وردية ${shift.shift_number} — ${drawer.name_ar}` },
            { accountId: overageAcc, debit: 0, credit: absVar, description: `زيادة وردية ${shift.shift_number}` }
          ]
    });
    varianceJeId = je.id;
    // The portion moves with the journal so the FD portion equals
    // the counted cash (delta = variance: shortage reduces it).
    await applyContainerDelta(db, propertyId, drawer, variance, {
      txType: 'ADJUSTMENT',
      boxTxType: 'ADJUSTMENT',
      description: shortage
        ? `تسوية عجز وردية ${shift.shift_number} (${absVar} ${base}) — ${varianceReason}`
        : `تسوية زيادة وردية ${shift.shift_number} (${absVar} ${base}) — ${varianceReason}`,
      journalEntryId: je.id,
      boxId: fdBoxId,
      userId: manager.id
    });
  }

  // --- Step 3: per-container FD→MAIN transfers. For each container
  // with an FD portion, the transfer is portion − cross-box expense
  // correction − float (float applies to the base cash container
  // only). The cross-box correction is a pure portion re-attribution
  // inside the SAME container (an approved envelope expense posts
  // against its container's primary box portion, but the cash
  // physically left the FD drawer): it moves FD→primary with no GL
  // effect, so the FD portion ends at the float and the primary
  // portion is made whole.
  const float = await getShiftDrawerFloat(db, propertyId);
  const transfers: ReceiveTransferResult[] = [];
  const transferJeIds: number[] = [];
  const containers = await db
    .prepare(
      `SELECT cc.*, COALESCE(cbc.balance, 0) AS fd_portion
       FROM cash_containers cc
       JOIN cash_box_containers cbc ON cbc.container_id = cc.id AND cbc.cash_box_id = ? AND cbc.property_id = ?
       WHERE cc.property_id = ? AND cc.is_active = true AND COALESCE(cbc.balance, 0) != 0
       ORDER BY cc.id ASC`
    )
    .all(fdBoxId, propertyId, propertyId) as Array<ContainerRow & { fd_portion: number }>;
  for (const c of containers) {
    const portionBefore = roundMoney(Number(c.fd_portion || 0));
    if (portionBefore <= 0) continue;
    const isBaseCash = String(c.kind || '').toUpperCase() === 'CASH' && String(c.currency || '').toUpperCase() === base.toUpperCase();
    // Cross-box expense correction for this container: approved
    // envelope expenses whose posting box (primary) is not FD.
    let crossBox = 0;
    const expTotal = approvedExpenseByContainer.get(c.id) || 0;
    if (expTotal > 0) {
      const primaryBox = await resolvePortionBoxId(db, propertyId, c, null);
      if (primaryBox !== null && Number(primaryBox) !== Number(fdBoxId)) crossBox = roundMoney(expTotal);
    }
    const floatKept = isBaseCash ? Math.min(float, portionBefore) : 0;
    let transferAmt = roundMoney(portionBefore - crossBox - floatKept);
    if (transferAmt < 0) transferAmt = 0;
    let jeId: number | null = null;
    let fxUnconverted = false;
    if (transferAmt > 0) {
      // One balanced journal per container (same precedent as POST
      // /api/cash/containers/transfer). Same container both sides:
      // the GL total does not change — the money changes drawers,
      // not accounts. A foreign-currency container with no stored
      // rate moves its portions without a journal and is flagged.
      const cur = String(c.currency || '').toUpperCase();
      let baseAmount: number | null = null;
      if (cur === base.toUpperCase()) baseAmount = transferAmt;
      else {
        const stored = await getStoredRate(db, propertyId, cur, base);
        if (stored) baseAmount = roundMoney(transferAmt * stored.rate);
        else fxUnconverted = true;
      }
      if (baseAmount !== null) {
        const je = await postJournalEntry(db, {
          propertyId,
          entryDate: formatDateISO(),
          sourceModule: 'SHIFT_RECEIVE',
          sourceId: shift.id,
          referenceNumber: shift.shift_number,
          description: `استلام وردية ${shift.shift_number} — نقل ${transferAmt} ${c.currency} من خزينة الاستقبال إلى الخزينة الرئيسية (${c.name_ar})`,
          createdBy: manager.id,
          approvedBy: manager.id,
          lines: [
            { accountId: c.account_id, debit: baseAmount, credit: 0, description: `استلام وردية ${shift.shift_number} — ${c.name_ar}` },
            { accountId: c.account_id, debit: 0, credit: baseAmount, description: `استلام وردية ${shift.shift_number} — ${c.name_ar}` }
          ]
        });
        jeId = je.id;
        transferJeIds.push(je.id);
      }
      await applyContainerDelta(db, propertyId, c, -transferAmt, {
        txType: 'TRANSFER_OUT',
        boxTxType: 'TRANSFER_OUT',
        description: `استلام وردية ${shift.shift_number} — نقل إلى الخزينة الرئيسية`,
        journalEntryId: jeId,
        counterContainerId: c.id,
        boxId: fdBoxId,
        userId: manager.id
      });
      await applyContainerDelta(db, propertyId, c, transferAmt, {
        txType: 'TRANSFER_IN',
        boxTxType: 'TRANSFER_IN',
        description: `استلام وردية ${shift.shift_number} — وارد من خزينة الاستقبال`,
        journalEntryId: jeId,
        counterContainerId: c.id,
        boxId: mainBoxId,
        userId: manager.id
      });
    }
    if (crossBox > 0) {
      const primaryBox = await resolvePortionBoxId(db, propertyId, c, null);
      if (primaryBox !== null && Number(primaryBox) !== Number(fdBoxId)) {
        const primaryNameRow = await db.prepare('SELECT name_ar FROM cash_boxes WHERE id = ?').get(primaryBox) as { name_ar: string } | undefined;
        await applyContainerDelta(db, propertyId, c, -crossBox, {
          txType: 'TRANSFER_OUT',
          boxTxType: 'TRANSFER_OUT',
          description: `تصحيح حصة مصروف وردية ${shift.shift_number} — المبلغ خرج فعلياً من درج الاستقبال وسُجل على حصة ${primaryNameRow?.name_ar || ''}`,
          journalEntryId: null,
          counterContainerId: c.id,
          boxId: fdBoxId,
          userId: manager.id
        });
        await applyContainerDelta(db, propertyId, c, crossBox, {
          txType: 'TRANSFER_IN',
          boxTxType: 'TRANSFER_IN',
          description: `تصحيح حصة مصروف وردية ${shift.shift_number} — إعادة المبلغ إلى حصة ${primaryNameRow?.name_ar || ''}`,
          journalEntryId: null,
          counterContainerId: c.id,
          boxId: primaryBox,
          userId: manager.id
        });
      }
    }
    transfers.push({
      containerId: c.id,
      containerCode: c.code,
      containerNameAr: c.name_ar,
      currency: c.currency,
      portionBefore,
      transferAmount: transferAmt,
      floatKept,
      crossBoxCorrection: crossBox,
      journalEntryId: jeId,
      fxUnconverted
    });
  }

  // --- Step 4: mark the shift.
  const partial = skipped > 0 || failed > 0 || stillPending > 0 || rejected > 0;
  const finalStatus: ShiftStatus = partial
    ? 'PARTIALLY_RECEIVED'
    : variance < 0
      ? 'RECEIVED_WITH_SHORTAGE'
      : variance > 0
        ? 'RECEIVED_WITH_OVERAGE'
        : 'RECEIVED';
  const receiveUpd = await db.prepare(
    `UPDATE fd_shifts
     SET status = ?, received_by = ?, received_at = ?, variance_journal_entry_id = ?, transfer_journal_ids_json = ?,
         drawer_float = ?, ledger_unmatched_count = ?, ledger_notes = ?
     WHERE id = ? AND property_id = ? AND status = 'CLOSED'`
  ).run(
    finalStatus, manager.id, nowSql(), varianceJeId, JSON.stringify(transferJeIds),
    float, ledgerUnmatchedCount, String(input.ledgerNotes ?? shift.ledger_notes ?? ''), shift.id, propertyId
  );
  // Concurrent double receive: exactly one wins; the loser's
  // variance journal + transfers roll back with this throw.
  if (receiveUpd.changes !== 1) {
    throw new AccountingError('SHIFT_ALREADY_RECEIVED', 'هذه الوردية مستلَمة بالفعل — لا يمكن استلامها مرتين', 409);
  }
  const receivedShift = await withNames(db, await getShiftOrThrow(db, propertyId, shift.id));

  await writeArabicAuditLog(db, {
    propertyId,
    userId: manager.id,
    username: manager.username,
    action: 'SHIFT_RECEIVED',
    entityType: 'FD_SHIFT',
    entityId: shift.id,
    entityLabel: shift.shift_number,
    messageAr: `تم استلام وردية ${shift.shift_name} (${shift.shift_number}) — معتمد ${approved}، مرفوض ${rejected}، متخطَّى ${skipped}، فاشل ${failed}، معلق ${stillPending} — الفرق ${variance} ${base} — بلا مطابقة دفتر ${ledgerUnmatchedCount}`,
    reason: varianceReason || undefined,
    after: {
      shiftNumber: shift.shift_number, status: finalStatus, approved, rejected, skipped, failed, stillPending,
      variance, varianceJournalEntryId: varianceJeId, transfers, ledgerUnmatchedCount, drawerFloat: float
    }
  });

  // Notify the recorders (their operations were received) + the
  // opener; a shortage re-fires CASH_SHORTAGE on the same dedup key
  // (it updates the unread row the close already created).
  const recorderIds = [...new Set(ops.map((o) => Number(o.recorded_by)).filter((n) => Number.isFinite(n) && n > 0))];
  for (const rid of recorderIds) {
    await emitNotification(db, {
      propertyId,
      type: 'SHIFT_RECEIVED',
      audience: { userId: rid },
      titleAr: `تم استلام وردية ${shift.shift_number}`,
      titleEn: `Shift ${shift.shift_number} received`,
      bodyAr: `استلم ${manager.fullName} الوردية — ${approved} عملية معتمدة، الفرق ${variance} ${base}`,
      bodyEn: `${manager.fullName} received the shift — ${approved} operations approved, variance ${variance} ${base}`,
      linkRoute: '/shifts',
      entityType: 'FD_SHIFT',
      entityId: shift.id,
      dedupKey: `SHIFT_RECEIVED:${shift.shift_number}:U${rid}`
    });
  }
  if (variance < 0) {
    await emitNotification(db, {
      propertyId,
      type: 'CASH_SHORTAGE',
      severity: 'error',
      audience: { roleCode: 'HOTEL_MANAGER' },
      titleAr: `استُلمت وردية ${shift.shift_number} بعجز ${Math.abs(variance)} ${base}`,
      titleEn: `Shift ${shift.shift_number} received with shortage ${Math.abs(variance)} ${base}`,
      bodyAr: `قُيد العجز كمصروف عجز جرد — السبب: ${varianceReason}`,
      bodyEn: `Shortage posted as cash-count shortage expense — Reason: ${varianceReason}`,
      linkRoute: '/shifts',
      entityType: 'FD_SHIFT',
      entityId: shift.id,
      dedupKey: `CASH_SHORTAGE:${shift.shift_number}`
    });
  }
  broadcastEvent(propertyId, 'SHIFT_RECEIVED', { shiftId: shift.id, shiftNumber: shift.shift_number, status: finalStatus });

  return {
    shift: receivedShift,
    received: true,
    results,
    transfers,
    varianceJournalEntryId: varianceJeId,
    ledgerUnmatchedCount,
    summary: { approved, rejected, skipped, failed, stillPending }
  };
}

// ------------------------------------------------- method correction (D7)

export async function correctPaymentMethod(
  db: Db,
  propertyId: number,
  manager: AuthUser,
  operationId: number,
  input: { containerId: number; gatewayReference?: string; proofPhotoPath?: string; reason: string }
): Promise<{ operation: ShiftOperationRow; payment: Record<string, unknown> }> {
  const reason = String(input.reason || '').trim();
  if (reason.length < 3) {
    throw new AccountingError('REASON_REQUIRED', 'سبب التصحيح مطلوب (3 أحرف على الأقل)', 400);
  }
  const op = await db
    .prepare('SELECT * FROM fd_shift_operations WHERE id = ? AND property_id = ?')
    .get(operationId, propertyId) as Record<string, unknown> | undefined;
  if (!op) throw new AccountingError('OPERATION_NOT_FOUND', 'العملية غير موجودة', 404);
  if (String(op.operation_type) !== 'PAYMENT') {
    throw new AccountingError('NOT_A_PAYMENT', 'تصحيح الطريقة متاح للدفعات فقط', 400);
  }
  const payment = await db
    .prepare('SELECT * FROM payments WHERE id = ? AND property_id = ?')
    .get(Number(op.entity_id), propertyId) as Record<string, unknown> | undefined;
  if (!payment) throw new AccountingError('PAYMENT_NOT_FOUND', 'الدفعة غير موجودة', 404);
  if (String(payment.status) !== 'PENDING_APPROVAL') {
    throw new AccountingError('PAYMENT_NOT_PENDING', 'لا يمكن تصحيح دفعة معتمدة أو مرفوضة — التصحيح للدفعات المعلقة فقط', 409);
  }
  // Night-audit lock: re-pointing a closed day's pending payment at
  // another container rewrites that day's drawer composition.
  await assertDayOpen(db, propertyId, String(payment.created_at || '').slice(0, 10));
  await assertBusinessDayOpen(db, propertyId);
  const container = await getContainerOrThrow(db, propertyId, Number(input.containerId));
  await assertContainerCurrency(db, propertyId, container, String(payment.currency || await getBaseCurrency(db, propertyId)));
  const oldMethod = String(payment.payment_method || '');
  const oldContainerId = payment.container_id ? Number(payment.container_id) : null;
  const oldContainer = oldContainerId ? (await db.prepare('SELECT name_ar FROM cash_containers WHERE id = ?').get(oldContainerId) as { name_ar: string } | undefined) : undefined;
  const newMethod = methodForContainerKind(container.kind, oldMethod);
  const newReference = input.gatewayReference !== undefined ? String(input.gatewayReference) : String(payment.gateway_reference || '');
  const newPhoto = input.proofPhotoPath !== undefined ? String(input.proofPhotoPath) : String((payment as { proof_photo_path?: string }).proof_photo_path || '');

  await db.prepare(
    `UPDATE payments SET container_id = ?, payment_method = ?, gateway_reference = ?, proof_photo_path = ? WHERE id = ? AND property_id = ?`
  ).run(container.id, newMethod, newReference, newPhoto, Number(payment.id), propertyId);

  // Keep the approval request's display payload consistent (the
  // executor re-reads the live payment row, so this is display-only).
  if (payment.approval_request_id) {
    const reqRow = await db.prepare('SELECT payload_json FROM approval_requests WHERE id = ?').get(Number(payment.approval_request_id)) as
      | { payload_json: string }
      | undefined;
    if (reqRow) {
      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(reqRow.payload_json || '{}') as Record<string, unknown>;
      } catch {
        payload = {};
      }
      payload.containerId = container.id;
      await db.prepare('UPDATE approval_requests SET payload_json = ?, payment_method = ? WHERE id = ?').run(
        JSON.stringify(payload), newMethod, Number(payment.approval_request_id)
      );
    }
  }
  // Keep the envelope snapshot consistent too.
  await db.prepare('UPDATE fd_shift_operations SET container_id = ?, payment_method = ? WHERE id = ?').run(
    container.id, newMethod, operationId
  );

  await writeArabicAuditLog(db, {
    propertyId,
    userId: manager.id,
    username: manager.username,
    action: 'METHOD_CORRECTED',
    entityType: 'PAYMENT',
    entityId: Number(payment.id),
    entityLabel: String(payment.payment_number || ''),
    messageAr: `صحّح ${manager.fullName} طريقة الدفعة ${payment.payment_number}: من ${oldContainer?.name_ar || oldContainerId || '—'} (${oldMethod}) إلى ${container.name_ar} (${newMethod}) — السبب: ${reason}`,
    reason,
    after: {
      paymentNumber: payment.payment_number, oldContainerId, oldMethod, newContainerId: container.id,
      newContainerName: container.name_ar, newMethod, gatewayReference: newReference
    }
  });
  await emitNotification(db, {
    propertyId,
    type: 'SYSTEM',
    audience: { userId: Number(payment.recorded_by) },
    titleAr: `صُححت طريقة دفعتك ${payment.payment_number}`,
    titleEn: `Your payment ${payment.payment_number} method was corrected`,
    bodyAr: `${manager.fullName} غيّر الحاوية إلى ${container.name_ar} (${newMethod}) — السبب: ${reason}`,
    bodyEn: `${manager.fullName} changed the container to ${container.name_ar} (${newMethod}) — Reason: ${reason}`,
    linkRoute: '/shifts',
    entityType: 'PAYMENT',
    entityId: Number(payment.id),
    dedupKey: `METHOD_CORRECTED:${payment.payment_number}`
  });

  const updatedPayment = await db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(payment.id)) as Record<string, unknown>;
  const envelope = await buildEnvelope(db, propertyId, await getShiftOrThrow(db, propertyId, Number(op.shift_id)));
  const updatedOp = envelope.operations.find((o) => o.id === operationId);
  if (!updatedOp) throw new AccountingError('OPERATION_NOT_FOUND', 'العملية غير موجودة', 404);
  return { operation: updatedOp, payment: updatedPayment };
}

// ---------------------------------------------------------- ledger tick

export async function setLedgerMatched(
  db: Db,
  propertyId: number,
  user: AuthUser,
  operationId: number,
  matched: boolean
): Promise<ShiftOperationRow> {
  const op = await db
    .prepare('SELECT * FROM fd_shift_operations WHERE id = ? AND property_id = ?')
    .get(operationId, propertyId) as Record<string, unknown> | undefined;
  if (!op) throw new AccountingError('OPERATION_NOT_FOUND', 'العملية غير موجودة', 404);
  const shift = await getShiftOrThrow(db, propertyId, Number(op.shift_id));
  if (shift.status !== 'CLOSED') {
    throw new AccountingError('SHIFT_NOT_CLOSED', 'مطابقة الدفتر متاحة للورديات المغلقة بانتظار الاستلام فقط', 409);
  }
  await db.prepare(
    `UPDATE fd_shift_operations SET ledger_matched = ?, matched_by = ?, matched_at = ? WHERE id = ?`
  ).run(matched ? 1 : 0, user.id, matched ? nowSql() : null, operationId);
  const envelope = await buildEnvelope(db, propertyId, shift);
  const updated = envelope.operations.find((o) => o.id === operationId);
  if (!updated) throw new AccountingError('OPERATION_NOT_FOUND', 'العملية غير موجودة', 404);
  return updated;
}

// ------------------------------------------------- daily reconciliation

export async function dailyReconciliation(
  db: Db,
  propertyId: number,
  date: string
): Promise<{
  date: string;
  baseCurrency: string;
  buckets: Array<{
    key: string;
    labelAr: string;
    labelEn: string;
    currency: string;
    in: number;
    out: number;
    net: number;
    count: number;
    posted: number;
    pending: number;
    containerPortionFd: number;
    containerPortionMain: number;
  }>;
  mismatches: Array<{ code: string; messageAr: string; messageEn: string; paymentNumber?: string; containerCode?: string }>;
}> {
  const base = await getBaseCurrency(db, propertyId);
  const dayStart = `${date} 00:00:00`;
  const dayEnd = `${date} 23:59:59`;
  const fdBoxId = await getBoxIdByDepartment(db, propertyId, 'FRONT_DESK');
  const mainBoxId = await getBoxIdByDepartment(db, propertyId, 'ADMIN');

  const payRows = await db
    .prepare(
      `SELECT p.*, cc.kind AS container_kind, cc.currency AS container_currency, cc.code AS container_code
       FROM payments p
       LEFT JOIN cash_containers cc ON cc.id = p.container_id
       WHERE p.property_id = ? AND p.created_at >= ? AND p.created_at <= ?
       ORDER BY p.created_at ASC`
    )
    .all(propertyId, dayStart, dayEnd) as Array<Record<string, unknown>>;
  const expRows = await db
    .prepare(
      `SELECT e.*, cc.kind AS container_kind, cc.currency AS container_currency, cc.code AS container_code
       FROM expenses e
       JOIN cash_containers cc ON cc.id = e.container_id
       WHERE e.property_id = ? AND e.created_at >= ? AND e.created_at <= ?`
    )
    .all(propertyId, dayStart, dayEnd) as Array<Record<string, unknown>>;

  const buckets = new Map<string, {
    key: string; labelAr: string; labelEn: string; currency: string;
    in: number; out: number; net: number; count: number; posted: number; pending: number;
    containerIds: Set<number>;
  }>();
  const mismatches: Array<{ code: string; messageAr: string; messageEn: string; paymentNumber?: string; containerCode?: string }> = [];

  const bucketForRow = (kind: string | null, method: string) => bucketFor(kind, method);
  for (const p of payRows) {
    const b = bucketForRow((p.container_kind as string | null) ?? null, String(p.payment_method || ''));
    const foreign = p.container_currency && String(p.container_currency).toUpperCase() !== base.toUpperCase();
    const currency = foreign ? String(p.container_currency).toUpperCase() : base.toUpperCase();
    const value = foreign ? roundMoney(Number(p.original_amount ?? p.amount ?? 0)) : roundMoney(Number(p.amount || 0));
    let bucket = buckets.get(b.key);
    if (!bucket) {
      bucket = { key: b.key, labelAr: b.labelAr, labelEn: b.labelEn, currency, in: 0, out: 0, net: 0, count: 0, posted: 0, pending: 0, containerIds: new Set() };
      buckets.set(b.key, bucket);
    }
    const dir = String(p.direction || 'INBOUND');
    const signed = dir === 'INBOUND' ? value : -value;
    if (signed >= 0) bucket.in = roundMoney(bucket.in + signed);
    else bucket.out = roundMoney(bucket.out + Math.abs(signed));
    bucket.net = roundMoney(bucket.net + signed);
    bucket.count += 1;
    if (String(p.status) === 'APPROVED') bucket.posted = roundMoney(bucket.posted + value);
    else if (String(p.status) === 'PENDING_APPROVAL') bucket.pending = roundMoney(bucket.pending + value);
    if (p.container_id) bucket.containerIds.add(Number(p.container_id));
    // Method/container mismatch: the recorded method does not match
    // the container kind (e.g. InstaPay recorded on the BANK
    // container, or WALLET method on a CASH container).
    const kind = String(p.container_kind || '').toUpperCase();
    const method = String(p.payment_method || '').toUpperCase();
    const expected = kind === 'CASH' ? 'CASH' : kind === 'BANK' ? 'BANK_TRANSFER' : kind === 'INSTAPAY' || kind === 'WALLET' || kind === 'FAWRY' ? 'WALLET' : null;
    if (expected !== null && method !== expected && method !== 'CARD') {
      mismatches.push({
        code: 'METHOD_CONTAINER_MISMATCH',
        messageAr: `الدفعة ${p.payment_number} مسجلة بطريقة ${method} على حاوية ${p.container_code || ''} (${kind}) — راجعها وصحّحها قبل الاستلام`,
        messageEn: `Payment ${p.payment_number} recorded as ${method} on container ${p.container_code || ''} (${kind}) — review and correct before receiving`,
        paymentNumber: String(p.payment_number || ''),
        containerCode: String(p.container_code || '')
      });
    }
  }
  for (const e of expRows) {
    const b = bucketForRow((e.container_kind as string | null) ?? null, 'CASH');
    let bucket = buckets.get(b.key);
    if (!bucket) {
      bucket = { key: b.key, labelAr: b.labelAr, labelEn: b.labelEn, currency: base, in: 0, out: 0, net: 0, count: 0, posted: 0, pending: 0, containerIds: new Set() };
      buckets.set(b.key, bucket);
    }
    const amt = roundMoney(Number(e.amount || 0));
    bucket.out = roundMoney(bucket.out + amt);
    bucket.net = roundMoney(bucket.net - amt);
    bucket.count += 1;
    if (String(e.status) === 'APPROVED') bucket.posted = roundMoney(bucket.posted + amt);
    else if (String(e.status) === 'PENDING_APPROVAL') bucket.pending = roundMoney(bucket.pending + amt);
    if (e.container_id) bucket.containerIds.add(Number(e.container_id));
  }

  // Approved-vs-moved check (CARD excluded: gateway settlement holds
  // in clearing and moves no portion). A container whose approved
  // payments today do not match its portion movements today is
  // flagged — e.g. a payment recorded on the wrong container.
  const containers = await db
    .prepare('SELECT id, code, name_ar, kind, currency FROM cash_containers WHERE property_id = ? AND is_active = true')
    .all(propertyId) as Array<{ id: number; code: string; name_ar: string; kind: string; currency: string }>;
  for (const c of containers) {
    const approvedIn = payRows
      .filter((p) => Number(p.container_id) === c.id && String(p.status) === 'APPROVED' && String(p.direction) === 'INBOUND' && String(p.payment_method) !== 'CARD')
      .reduce((s, p) => s + roundMoney(Number(p.amount || 0)), 0);
    const approvedOut = payRows
      .filter((p) => Number(p.container_id) === c.id && String(p.status) === 'APPROVED' && String(p.direction) !== 'INBOUND' && String(p.payment_method) !== 'CARD')
      .reduce((s, p) => s + roundMoney(Number(p.amount || 0)), 0);
    const approvedExp = expRows
      .filter((e) => Number(e.container_id) === c.id && String(e.status) === 'APPROVED')
      .reduce((s, e) => s + roundMoney(Number(e.amount || 0)), 0);
    const expectedMove = roundMoney(approvedIn - approvedOut - approvedExp);
    // Portion movements today for this container (all boxes): the
    // settlement tx rows. Container amounts are in the container's
    // own currency; approved payment amounts are base — compare only
    // when the container is base currency.
    if (String(c.currency || '').toUpperCase() !== base.toUpperCase()) continue;
    const movedRow = await db
      .prepare(
        `SELECT COALESCE(SUM(signed_amount), 0) AS t FROM cash_container_transactions
         WHERE property_id = ? AND container_id = ? AND created_at >= ? AND created_at <= ?
           AND tx_type IN ('DEPOSIT', 'WITHDRAWAL')`
      )
      .get(propertyId, c.id, dayStart, dayEnd) as { t: number };
    const moved = roundMoney(movedRow?.t || 0);
    if (Math.abs(roundMoney(expectedMove - moved)) > 0.01 && (Math.abs(expectedMove) > 0 || Math.abs(moved) > 0)) {
      mismatches.push({
        code: 'CONTAINER_MOVEMENT_MISMATCH',
        messageAr: `حاوية ${c.name_ar} (${c.code}): مدفوعات معتمدة اليوم ${expectedMove} ${base} لكن حركة الحاوية ${moved} ${base} — راجع الدفعات المسجلة على حاوية خاطئة`,
        messageEn: `Container ${c.name_ar} (${c.code}): approved payments today ${expectedMove} ${base} but container movement ${moved} ${base} — review payments recorded on the wrong container`,
        containerCode: c.code
      });
    }
  }

  const out = await Promise.all([...buckets.values()].map(async (bk) => {
    let fd = 0;
    let main = 0;
    for (const cid of bk.containerIds) {
      if (fdBoxId) fd = roundMoney(fd + await getPortionBalance(db, propertyId, cid, fdBoxId));
      if (mainBoxId) main = roundMoney(main + await getPortionBalance(db, propertyId, cid, mainBoxId));
    }
    return {
      key: bk.key, labelAr: bk.labelAr, labelEn: bk.labelEn, currency: bk.currency,
      in: bk.in, out: bk.out, net: bk.net, count: bk.count, posted: bk.posted, pending: bk.pending,
      containerPortionFd: fd, containerPortionMain: main
    };
  }));
  return { date, baseCurrency: base, buckets: out.sort((a, b) => a.key.localeCompare(b.key)), mismatches };
}
