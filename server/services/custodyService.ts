import { roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { type AuthUser, writeArabicAuditLog } from '../middleware/auth.ts';
import { AccountingError } from './accountingService.ts';
import { getContainerOrThrow, getPortionBalance } from './cashContainerService.ts';
import { emitNotification } from './notificationService.ts';
import { broadcastEvent } from '../ws.ts';

/**
 * Explicit custody handover (migration 045, program item 4, GAP §4).
 *
 * V2's shift center hands custody to a NAMED employee: a container,
 * an amount, a custody ledger. v3 shifts (033) only had manager
 * receive of the whole envelope. This is the missing piece: one
 * employee hands a stated amount in a stated container to one named
 * employee, who accepts it (or a manager confirms on their behalf).
 *
 * ── ACCOUNTING RULE ──────────────────────────────────────────────
 * A custody handover is an OPERATIONAL custody record, NOT a money
 * movement. It creates NO journal entry (GL) and changes NO
 * container portion and NO cash-box balance — the trial balance and
 * every container portion are identical before and after create and
 * after accept (covered by tests/custody_handover.test.ts). The
 * amount guard at creation (amount ≤ the container's portion in the
 * shift's box, 409 otherwise) is a sanity check on the record, not
 * a reservation: it holds no funds and blocks no later handover.
 * ─────────────────────────────────────────────────────────────────
 *
 * Permissions (reused, no new permission): create needs shifts.open,
 * accept/list need shifts.view. Accept is additionally restricted in
 * this service to the NAMED recipient, or a holder of shifts.receive
 * (manager confirm) — anyone else gets 403.
 */

export type HandoverStatus = 'PENDING' | 'COMPLETED';

export interface HandoverRow {
  id: number;
  property_id: number;
  shift_id: number;
  shift_number: string;
  from_user_id: number;
  from_user_name: string;
  to_user_id: number;
  to_user_name: string;
  container_id: number;
  container_code: string;
  container_name_ar: string;
  amount: number;
  currency: string;
  note: string;
  status: HandoverStatus;
  created_by: number;
  accepted_by: number | null;
  accepted_by_name: string | null;
  accepted_at: string | null;
  created_at: string;
}

export interface ShiftEmployeeRow {
  id: number;
  username: string;
  full_name: string;
  role_code: string;
  department: string;
}

/** SQLite 'YYYY-MM-DD HH:MM:SS' (UTC, same as datetime('now')). */
function nowSql(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

async function userName(db: Db, userId: number | null | undefined): Promise<string> {
  if (!userId) return '—';
  const row = await db.prepare('SELECT full_name FROM users WHERE id = ?').get(userId) as { full_name: string } | undefined;
  return row?.full_name || '—';
}

const HANDOVER_SELECT = `
  SELECT ch.*,
         fs.shift_number AS shift_number,
         uf.full_name AS from_user_name,
         ut.full_name AS to_user_name,
         cc.code AS container_code, cc.name_ar AS container_name_ar
  FROM custody_handovers ch
  JOIN fd_shifts fs ON fs.id = ch.shift_id
  JOIN users uf ON uf.id = ch.from_user_id
  JOIN users ut ON ut.id = ch.to_user_id
  JOIN cash_containers cc ON cc.id = ch.container_id
`;

function toRow(r: Record<string, unknown>): HandoverRow {
  return {
    id: Number(r.id),
    property_id: Number(r.property_id),
    shift_id: Number(r.shift_id),
    shift_number: String(r.shift_number || ''),
    from_user_id: Number(r.from_user_id),
    from_user_name: String(r.from_user_name || '—'),
    to_user_id: Number(r.to_user_id),
    to_user_name: String(r.to_user_name || '—'),
    container_id: Number(r.container_id),
    container_code: String(r.container_code || ''),
    container_name_ar: String(r.container_name_ar || '—'),
    amount: roundMoney(Number(r.amount || 0)),
    currency: String(r.currency || 'EGP'),
    note: String(r.note || ''),
    status: String(r.status || 'PENDING') as HandoverStatus,
    created_by: Number(r.created_by),
    accepted_by: r.accepted_by ? Number(r.accepted_by) : null,
    accepted_by_name: null, // filled by withAcceptedName
    accepted_at: r.accepted_at ? String(r.accepted_at) : null,
    created_at: String(r.created_at || '')
  };
}

async function withAcceptedName(db: Db, row: HandoverRow): Promise<HandoverRow> {
  return { ...row, accepted_by_name: row.accepted_by ? await userName(db, row.accepted_by) : null };
}

async function getHandoverOrThrow(db: Db, propertyId: number, handoverId: number): Promise<HandoverRow> {
  const row = await db
    .prepare(`${HANDOVER_SELECT} WHERE ch.property_id = ? AND ch.id = ?`)
    .get(propertyId, handoverId) as Record<string, unknown> | undefined;
  if (!row) throw new AccountingError('HANDOVER_NOT_FOUND', 'تسليم العهدة غير موجود', 404);
  return await withAcceptedName(db, toRow(row));
}

// ---------------------------------------------------------------- create

export async function createHandover(
  db: Db,
  propertyId: number,
  user: AuthUser,
  input: { shiftId: number; toUserId: number; containerId: number; amount: unknown; currency?: string; note?: string }
): Promise<HandoverRow> {
  const shift = await db
    .prepare('SELECT id, shift_number, cash_box_id, status FROM fd_shifts WHERE id = ? AND property_id = ?')
    .get(Number(input.shiftId), propertyId) as
    | { id: number; shift_number: string; cash_box_id: number; status: string }
    | undefined;
  if (!shift) throw new AccountingError('SHIFT_NOT_FOUND', 'الوردية غير موجودة', 404);
  if (shift.status !== 'OPEN') {
    throw new AccountingError(
      'SHIFT_NOT_OPEN',
      'تسليم العهدة متاح أثناء الوردية المفتوحة فقط — هذه الوردية مغلقة أو مستلَمة',
      409
    );
  }
  const toUser = await db
    .prepare('SELECT id, full_name, is_active FROM users WHERE id = ? AND property_id = ?')
    .get(Number(input.toUserId), propertyId) as { id: number; full_name: string; is_active: number } | undefined;
  if (!toUser || !toUser.is_active) {
    throw new AccountingError('RECIPIENT_NOT_FOUND', 'الموظف المستلم غير موجود أو غير مفعّل', 404);
  }
  if (Number(input.toUserId) === user.id) {
    throw new AccountingError('HANDOVER_TO_SELF', 'لا يمكن تسليم العهدة لنفسك — اختر موظفاً آخر', 400);
  }
  const container = await getContainerOrThrow(db, propertyId, Number(input.containerId));
  if (!container.is_active) {
    throw new AccountingError('CONTAINER_INACTIVE', 'الحاوية غير مفعّلة', 400);
  }
  if (typeof input.amount !== 'number' || !Number.isFinite(input.amount)) {
    throw new AccountingError('INVALID_AMOUNT', 'المبلغ يجب أن يكون رقمًا — لا يقبل النصوص أو القيم الفارغة', 400);
  }
  const amount = roundMoney(input.amount);
  if (amount <= 0) {
    throw new AccountingError('INVALID_AMOUNT', 'المبلغ يجب أن يكون رقماً أكبر من صفر', 400);
  }
  const currency = input.currency ? String(input.currency).toUpperCase() : String(container.currency).toUpperCase();
  if (currency !== String(container.currency).toUpperCase()) {
    throw new AccountingError(
      'CURRENCY_MISMATCH',
      `عملة المبلغ (${currency}) لا تطابق عملة الحاوية (${container.currency})`,
      400
    );
  }
  // Sanity guard (NOT a reservation, NOT a money move): the stated
  // amount may not exceed what the container actually holds in the
  // shift's box right now. Custody is a record of who holds the
  // money — it cannot promise more than the drawer holds.
  const portion = await getPortionBalance(db, propertyId, container.id, shift.cash_box_id);
  if (amount > portion) {
    throw new AccountingError(
      'HANDOVER_EXCEEDS_BALANCE',
      `المبلغ (${amount} ${currency}) يتجاوز رصيد حصة الحاوية في صندوق الوردية (${portion} ${currency})`,
      409
    );
  }
  const note = String(input.note || '').trim().slice(0, 2000);
  const res = await db
    .prepare(
      `INSERT INTO custody_handovers
         (property_id, shift_id, from_user_id, to_user_id, container_id, amount, currency, note, status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`
    )
    .run(propertyId, shift.id, user.id, toUser.id, container.id, amount, currency, note, user.id);
  const handover = await getHandoverOrThrow(db, propertyId, Number(res.lastInsertRowid));

  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'CUSTODY_HANDOVER_CREATED',
    entityType: 'CUSTODY_HANDOVER',
    entityId: handover.id,
    entityLabel: `${shift.shift_number} — ${container.name_ar}`,
    messageAr: `سلّم ${user.fullName} عهدة ${amount} ${currency} من حاوية ${container.name_ar} إلى ${toUser.full_name} (وردية ${shift.shift_number}) — بانتظار قبول المستلم. تسليم عهدة تشغيلي: لا قيد محاسبي ولا تغيير في الأرصدة.`,
    after: {
      handoverId: handover.id, shiftId: shift.id, shiftNumber: shift.shift_number,
      fromUserId: user.id, toUserId: toUser.id, containerId: container.id,
      containerName: container.name_ar, amount, currency, note
    }
  });
  await emitNotification(db, {
    propertyId,
    type: 'SYSTEM',
    audience: { userId: toUser.id },
    titleAr: `تسليم عهدة بانتظار قبولك — ${amount} ${currency}`,
    titleEn: `Custody handover awaiting your acceptance — ${amount} ${currency}`,
    bodyAr: `${user.fullName} سلّمك عهدة ${amount} ${currency} من حاوية ${container.name_ar} (وردية ${shift.shift_number}) — اقبلها من صفحة الورديات`,
    bodyEn: `${user.fullName} handed you custody of ${amount} ${currency} from ${container.name_ar} (shift ${shift.shift_number}) — accept it from the Shifts page`,
    linkRoute: '/shifts',
    entityType: 'CUSTODY_HANDOVER',
    entityId: handover.id,
    dedupKey: `CUSTODY_HANDOVER:${handover.id}`
  });
  broadcastEvent(propertyId, 'CUSTODY_HANDOVER_CREATED', {
    handoverId: handover.id, shiftId: shift.id, toUserId: toUser.id, amount, currency
  });
  return handover;
}

// ---------------------------------------------------------------- accept

export async function acceptHandover(
  db: Db,
  propertyId: number,
  user: AuthUser,
  handoverId: number
): Promise<HandoverRow> {
  const handover = await getHandoverOrThrow(db, propertyId, handoverId);
  if (handover.status !== 'PENDING') {
    throw new AccountingError('HANDOVER_NOT_PENDING', 'هذا التسليم ليس معلقاً — سبق قبوله', 409);
  }
  const isRecipient = user.id === handover.to_user_id;
  // Manager confirm must never be the SENDER confirming their own
  // handover (QA 2026-12-24): a shifts.receive holder used to
  // complete a custody handover to anyone without the recipient.
  const isManagerConfirm =
    (user.permissions || []).includes('shifts.receive') && user.id !== handover.from_user_id;
  if (!isRecipient && !isManagerConfirm) {
    throw new AccountingError(
      'HANDOVER_NOT_RECIPIENT',
      'القبول من الموظف المستلم المسمّى فقط، أو تأكيد مدير (shifts.receive)',
      403
    );
  }
  const acceptedAt = nowSql();
  const acceptUpd = await db.prepare(
    `UPDATE custody_handovers SET status = 'COMPLETED', accepted_by = ?, accepted_at = ? WHERE id = ? AND property_id = ? AND status = 'PENDING'`
  ).run(user.id, acceptedAt, handoverId, propertyId);
  if (acceptUpd.changes !== 1) {
    throw new AccountingError('HANDOVER_NOT_PENDING', 'هذا التسليم ليس معلقاً — سبق قبوله', 409);
  }
  const done = await getHandoverOrThrow(db, propertyId, handoverId);

  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'CUSTODY_HANDOVER_ACCEPTED',
    entityType: 'CUSTODY_HANDOVER',
    entityId: handover.id,
    entityLabel: `${handover.shift_number} — ${handover.container_name_ar}`,
    messageAr: isRecipient
      ? `قبل ${user.fullName} عهدة ${handover.amount} ${handover.currency} من حاوية ${handover.container_name_ar} المسلَّمة من ${handover.from_user_name} (وردية ${handover.shift_number}) — تسليم مكتمل. لا قيد محاسبي ولا تغيير في الأرصدة.`
      : `أكّد ${user.fullName} (مدير) نيابةً عن ${handover.to_user_name} استلام عهدة ${handover.amount} ${handover.currency} من حاوية ${handover.container_name_ar} المسلَّمة من ${handover.from_user_name} (وردية ${handover.shift_number}) — تسليم مكتمل. لا قيد محاسبي ولا تغيير في الأرصدة.`,
    after: {
      handoverId: handover.id, shiftNumber: handover.shift_number,
      fromUserId: handover.from_user_id, toUserId: handover.to_user_id,
      containerId: handover.container_id, amount: handover.amount, currency: handover.currency,
      acceptedBy: user.id, managerConfirmed: !isRecipient, acceptedAt
    }
  });
  await emitNotification(db, {
    propertyId,
    type: 'SYSTEM',
    audience: { userId: handover.from_user_id },
    titleAr: `قُبل تسليم العهدة — ${handover.amount} ${handover.currency}`,
    titleEn: `Custody handover accepted — ${handover.amount} ${handover.currency}`,
    bodyAr: `${isRecipient ? handover.to_user_name : `${user.fullName} (تأكيد مدير)`} قبل عهدة ${handover.amount} ${handover.currency} من حاوية ${handover.container_name_ar} (وردية ${handover.shift_number})`,
    bodyEn: `${isRecipient ? handover.to_user_name : `${user.fullName} (manager confirm)`} accepted custody of ${handover.amount} ${handover.currency} from ${handover.container_name_ar} (shift ${handover.shift_number})`,
    linkRoute: '/shifts',
    entityType: 'CUSTODY_HANDOVER',
    entityId: handover.id,
    dedupKey: `CUSTODY_HANDOVER_ACCEPTED:${handover.id}`
  });
  broadcastEvent(propertyId, 'CUSTODY_HANDOVER_ACCEPTED', {
    handoverId: handover.id, shiftId: handover.shift_id, acceptedBy: user.id, managerConfirmed: !isRecipient
  });
  return done;
}

// ------------------------------------------------------------------ list

export async function listHandovers(
  db: Db,
  propertyId: number,
  query: { shiftId?: number; status?: string; toUserId?: number; page?: number; pageSize?: number }
): Promise<{ handovers: HandoverRow[]; total: number; page: number; pageSize: number }> {
  const page = Math.max(1, Number(query.page || 1));
  const pageSize = Math.min(50, Math.max(1, Number(query.pageSize || 10)));
  const where: string[] = ['ch.property_id = ?'];
  const params: Array<string | number> = [propertyId];
  if (query.shiftId) {
    where.push('ch.shift_id = ?');
    params.push(Number(query.shiftId));
  }
  if (query.status) {
    where.push('ch.status = ?');
    params.push(String(query.status).toUpperCase());
  }
  if (query.toUserId) {
    where.push('ch.to_user_id = ?');
    params.push(Number(query.toUserId));
  }
  const totalRow = await db
    .prepare(`SELECT COUNT(*) AS c FROM custody_handovers ch WHERE ${where.join(' AND ')}`)
    .get(...params) as { c: number };
  const rows = await db
    .prepare(
      `${HANDOVER_SELECT} WHERE ${where.join(' AND ')} ORDER BY ch.created_at DESC, ch.id DESC LIMIT ? OFFSET ?`
    )
    .all(...params, pageSize, (page - 1) * pageSize) as Array<Record<string, unknown>>;
  return {
    handovers: await Promise.all(rows.map(async (r) => await withAcceptedName(db, toRow(r)))),
    total: Number(totalRow?.c || 0),
    page,
    pageSize
  };
}

// ------------------------------------------------- handovers of one day
// (program item 18, GAP §18): the "تسليم" counter on the front-desk
// arrivals/departures view. SAME single source as the custody ledger
// (listHandovers above) — today's rows only, newest first. The day is
// the board's UTC calendar day (formatDateISO), matching
// date(created_at) because created_at is datetime('now') in UTC — the
// same convention the board already uses for payments created today.
// No money moves here: this only reads the operational custody rows.

export interface HandoversTodaySummary {
  total: number;
  completed: number;
  pending: number;
  handovers: HandoverRow[];
}

export async function listHandoversToday(
  db: Db,
  propertyId: number,
  today: string
): Promise<HandoversTodaySummary> {
  const rows = await db
    .prepare(
      `${HANDOVER_SELECT} WHERE ch.property_id = ? AND date(ch.created_at) = ? ORDER BY ch.created_at DESC, ch.id DESC`
    )
    .all(propertyId, today) as Array<Record<string, unknown>>;
  const handovers = await Promise.all(rows.map(async (r) => await withAcceptedName(db, toRow(r))));
  return {
    total: handovers.length,
    completed: handovers.filter((h) => h.status === 'COMPLETED').length,
    pending: handovers.filter((h) => h.status === 'PENDING').length,
    handovers
  };
}

// ------------------------------------------------------- employee picker

export async function listShiftEmployees(db: Db, propertyId: number): Promise<ShiftEmployeeRow[]> {
  const rows = await db
    .prepare(
      `SELECT u.id, u.username, u.full_name, r.code AS role_code, u.department
       FROM users u JOIN roles r ON r.id = u.role_id
       WHERE u.property_id = ? AND u.is_active = true
         AND r.code IN ('RECEPTIONIST', 'FRONT_DESK_MANAGER', 'HOTEL_MANAGER', 'SYSTEM_ADMIN')
       ORDER BY u.full_name ASC`
    )
    .all(propertyId) as Array<{ id: number; username: string; full_name: string; role_code: string; department: string }>;
  return rows.map((r) => ({
    id: r.id,
    username: r.username,
    full_name: r.full_name,
    role_code: r.role_code,
    department: r.department
  }));
}
