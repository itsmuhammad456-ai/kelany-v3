import type { Db } from '../db/database.ts';
import { addDaysISO, roundMoney, verifyPassword } from '../utils/crypto.ts';
import { type AuthUser, writeArabicAuditLog } from '../middleware/auth.ts';
import { AccountingError, nextSequenceNumber } from './accountingService.ts';
import { getBaseCurrency } from './fxService.ts';
import { todayInPropertyTimezone } from './collectionService.ts';
import { getBookingFinancialSummaries } from './reservationService.ts';
import { emitNotification } from './notificationService.ts';
import { broadcastEvent } from '../ws.ts';

/**
 * Complete end-of-shift handover — تسليم الورديات (migration 067).
 *
 * Reuses what exists, duplicates nothing:
 * - fd_shifts envelope (033) stays the money path: close counts the
 *   drawer total, manager receive posts variance + transfers. This
 *   handover is the receptionist→receptionist record BEFORE/without
 *   that: counted vs expected PER front-desk container, pending
 *   payments still in the drawer, arrivals/departures due next
 *   shift, guests with dues, dirty/maintenance rooms, open issues
 *   and notes carried forward — frozen in one immutable snapshot.
 * - Custody handovers (045) stay the single-container custody ledger.
 * - Guest dues come from getBookingFinancialSummaries (the booking
 *   card's own SQL source): guestDue = collectable now (pending
 *   flagged separately, pending never counts as collected).
 *
 * Expected per container (container currency) =
 *   FD portion balance (posted money physically in the drawer)
 *   + pending net recorded in this shift window at the FD box
 *     (PENDING_APPROVAL payments signed, pending expenses out)
 *   − approved expenses in the window whose portion box is not the
 *     FD drawer (cash left the drawer, portion sits elsewhere —
 *     same correction closeShift makes for the drawer total).
 * Containers listed: active containers linked to the FD box with a
 * non-zero FD portion, pending activity in the window, or the
 * base-currency cash container (the drawer itself, always counted).
 * Totals sum base-currency containers only — foreign containers keep
 * their own currency, never folded 1:1.
 *
 * Sign-off: outgoing (authenticated) re-enters own password;
 * incoming re-enters OWN password, or — incoming absent — a manager
 * (shifts.receive holder, not the outgoing) approves with own
 * password. One handover per shift (UNIQUE shift_id): a second one
 * is a 409 Arabic conflict. Dates are property-timezone (Cairo)
 * dates, so a night shift crossing midnight hands over on the new
 * Cairo day with that day's arrivals/departures.
 *
 * Operational record only: NO journal, NO balance change.
 */

export const MAX_COUNTED = 100_000_000;

export interface HandoverContainerLine {
  containerId: number;
  code: string;
  nameAr: string;
  kind: string;
  currency: string;
  portionBalance: number;
  pendingNet: number;
  expected: number;
  counted: number | null;
  discrepancy: number | null;
}

export interface HandoverPreview {
  shift: { id: number; shiftNumber: string; shiftName: string; shiftDate: string; status: string; openedByName: string; openedAt: string };
  handoverDate: string;
  nextDate: string;
  baseCurrency: string;
  alreadyHandedOver: boolean;
  containers: HandoverContainerLine[];
  totalExpected: number;
  pendingPayments: Array<Record<string, unknown>>;
  pendingTotal: number;
  arrivals: Array<Record<string, unknown>>;
  departures: Array<Record<string, unknown>>;
  dues: Array<Record<string, unknown>>;
  roomsAttention: Array<Record<string, unknown>>;
  openIssues: Array<Record<string, unknown>>;
  carriedOpenItems: string[];
}

function nowSql(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

async function getShiftOrThrow(db: Db, propertyId: number, shiftId: number) {
  const row = await db
    .prepare('SELECT * FROM fd_shifts WHERE id = ? AND property_id = ?')
    .get(shiftId, propertyId) as Record<string, unknown> | undefined;
  if (!row) throw new AccountingError('SHIFT_NOT_FOUND', 'الوردية غير موجودة', 404);
  return row;
}

async function userRow(db: Db, propertyId: number, userId: number) {
  return await db
    .prepare('SELECT id, username, full_name, password_hash, is_active FROM users WHERE id = ? AND property_id = ?')
    .get(userId, propertyId) as
    | { id: number; username: string; full_name: string; password_hash: string; is_active: unknown }
    | undefined;
}

async function userPermissions(db: Db, userId: number): Promise<string[]> {
  const rows = await db
    .prepare(
      `SELECT p.code AS code FROM users u
       JOIN role_permissions rp ON rp.role_id = u.role_id
       JOIN permissions p ON p.id = rp.permission_id
       WHERE u.id = ?`
    )
    .all(userId) as Array<{ code: string }>;
  return rows.map((r) => String(r.code));
}

const isActive = (v: unknown) => v === true || Number(v) === 1;

// ------------------------------------------------------------- preview

/**
 * Handover scope (QA 2026-12-24): the preview carries pending
 * payments, guest dues and phone numbers, and the snapshot names the
 * outgoing holder — so only the shift opener or a shifts.receive
 * holder (manager) may preview/create. Any other shifts.open user
 * used to read any shift's preview and forge a handover in their
 * own name for a drawer they never held. Mirrors the history/detail
 * scoping (own only; shifts.receive sees all).
 */
function assertHandoverScope(shift: Record<string, unknown>, user: AuthUser): void {
  const isOpener = Number(shift.opened_by) === user.id;
  const canReceive = (user.permissions || []).includes('shifts.receive');
  if (!isOpener && !canReceive) {
    throw new AccountingError(
      'HANDOVER_FORBIDDEN',
      'تسليم هذه الوردية لصاحبها (من فتحها) أو للمدير فقط — لا يمكنك معاينة أو تسليم وردية زميلك',
      403
    );
  }
}

export async function buildHandoverPreview(
  db: Db,
  propertyId: number,
  shiftId: number,
  user?: AuthUser
): Promise<HandoverPreview> {
  const shift = await getShiftOrThrow(db, propertyId, shiftId);
  if (user) assertHandoverScope(shift, user);
  const fdBoxId = Number(shift.cash_box_id);
  const openedAt = String(shift.opened_at);
  const base = await getBaseCurrency(db, propertyId);
  const handoverDate = await todayInPropertyTimezone(db, propertyId);
  const nextDate = addDaysISO(handoverDate, 1);

  const existing = await db
    .prepare('SELECT id FROM shift_handover_snapshots WHERE property_id = ? AND shift_id = ?')
    .get(propertyId, shiftId) as { id: number } | undefined;

  // --- containers: FD portions + pending net in the shift window.
  // QA0102: an INACTIVE container (e.g. the separate InstaPay
  // container migration 100 merged into the bank account and
  // deactivated) can still carry a pending payment or a residual
  // portion from before the merge. Filtering to active containers
  // made that money vanish from `expected` while the same pending
  // payment still appeared in pendingPayments/pendingTotal — the
  // handover totals disagreed with each other. Inactive containers
  // therefore stay visible whenever they hold a portion or pending
  // activity (filtered in the loop below); empty inactive ones and
  // the always-shown drawer-cash line keep the old behaviour.
  const portionRows = await db
    .prepare(
      `SELECT cc.id, cc.code, cc.name_ar, cc.kind, cc.currency, cc.primary_box_id,
              cc.is_active, cbc.balance AS portion_balance
       FROM cash_containers cc
       LEFT JOIN cash_box_containers cbc ON cbc.container_id = cc.id AND cbc.cash_box_id = ? AND cbc.property_id = ?
       WHERE cc.property_id = ?
       ORDER BY cc.kind ASC, cc.code ASC`
    )
    .all(fdBoxId, propertyId, propertyId) as Array<Record<string, unknown>>;

  const pendingPayRows = await db
    .prepare(
      `SELECT p.container_id, p.direction, p.amount, p.original_amount, p.currency, cc.currency AS container_currency
       FROM payments p LEFT JOIN cash_containers cc ON cc.id = p.container_id
       WHERE p.property_id = ? AND p.cash_box_id = ? AND p.status = 'PENDING_APPROVAL'
         AND p.created_at >= ? AND p.container_id IS NOT NULL`
    )
    .all(propertyId, fdBoxId, openedAt) as Array<Record<string, unknown>>;
  const pendingExpRows = await db
    .prepare(
      `SELECT e.container_id, e.amount, e.currency
       FROM expenses e
       WHERE e.property_id = ? AND e.status = 'PENDING_APPROVAL' AND e.created_at >= ?`
    )
    .all(propertyId, openedAt) as Array<Record<string, unknown>>;
  const approvedExpRows = await db
    .prepare(
      `SELECT e.container_id, e.amount, cc.primary_box_id
       FROM expenses e JOIN cash_containers cc ON cc.id = e.container_id
       WHERE e.property_id = ? AND e.status = 'APPROVED' AND e.created_at >= ?`
    )
    .all(propertyId, openedAt) as Array<Record<string, unknown>>;

  const pendingNetBy = new Map<number, number>();
  // Pending PAYMENTS recorded at this FD box, tracked separately:
  // they are the drawer money that must stay visible even on an
  // inactive/unlinked container (QA0102). A pending expense of
  // another department must not pull its container into this
  // handover, so expenses alone never force a line to appear.
  const pendingPayNetBy = new Map<number, number>();
  const addPending = (containerId: number, delta: number) =>
    pendingNetBy.set(containerId, roundMoney((pendingNetBy.get(containerId) || 0) + delta));
  for (const p of pendingPayRows) {
    const containerCurrency = String(p.container_currency || p.currency || base).toUpperCase();
    const value =
      String(p.currency || '').toUpperCase() === containerCurrency
        ? roundMoney(Number(p.original_amount ?? p.amount ?? 0))
        : roundMoney(Number(p.amount || 0));
    const signed = String(p.direction) === 'INBOUND' ? value : -value;
    addPending(Number(p.container_id), signed);
    pendingPayNetBy.set(
      Number(p.container_id),
      roundMoney((pendingPayNetBy.get(Number(p.container_id)) || 0) + signed)
    );
  }
  for (const e of pendingExpRows) addPending(Number(e.container_id), -roundMoney(Number(e.amount || 0)));
  for (const e of approvedExpRows) {
    // Cash left the drawer but the portion moved in another box.
    if (e.primary_box_id !== null && Number(e.primary_box_id) !== fdBoxId) {
      addPending(Number(e.container_id), -roundMoney(Number(e.amount || 0)));
    }
  }

  const containers: HandoverContainerLine[] = [];
  for (const c of portionRows) {
    const linked = c.portion_balance !== null && c.portion_balance !== undefined;
    const portion = roundMoney(Number(c.portion_balance || 0));
    const pendingNet = roundMoney(pendingNetBy.get(Number(c.id)) || 0);
    const isDrawerCash = isActive(c.is_active) && linked
      && String(c.kind).toUpperCase() === 'CASH' && String(c.currency).toUpperCase() === base.toUpperCase();
    const pendingPayNet = roundMoney(pendingPayNetBy.get(Number(c.id)) || 0);
    // Visible: FD-linked with money/pending, the drawer-cash line,
    // or ANY container (inactive/unlinked included) holding a
    // portion or pending drawer payments — money never vanishes.
    const visible = isDrawerCash || portion !== 0 || pendingPayNet !== 0
      || (linked && isActive(c.is_active) && pendingNet !== 0);
    if (!visible) continue;
    containers.push({
      containerId: Number(c.id),
      code: String(c.code),
      nameAr: String(c.name_ar),
      kind: String(c.kind),
      currency: String(c.currency).toUpperCase(),
      portionBalance: portion,
      pendingNet,
      expected: roundMoney(portion + pendingNet),
      counted: null,
      discrepancy: null
    });
  }
  const totalExpected = roundMoney(
    containers.filter((c) => c.currency === base.toUpperCase()).reduce((s, c) => s + c.expected, 0)
  );

  // --- pending payments still in the drawer (معلّق), any age.
  const pendingPayments = (await db
    .prepare(
      `SELECT p.id, p.payment_number, p.direction, p.amount, p.original_amount, p.currency,
              p.payment_method, p.created_at, p.notes,
              cc.name_ar AS container_name_ar,
              g.full_name_ar AS guest_name, g.full_name AS guest_name_en,
              b.booking_number, rm.room_number, u.full_name AS recorded_by_name
       FROM payments p
       LEFT JOIN cash_containers cc ON cc.id = p.container_id
       LEFT JOIN guests g ON g.id = p.guest_id
       LEFT JOIN bookings b ON b.id = p.booking_id
       LEFT JOIN stays s ON s.id = p.stay_id
       LEFT JOIN rooms rm ON rm.id = s.room_id
       LEFT JOIN users u ON u.id = p.recorded_by
       WHERE p.property_id = ? AND p.cash_box_id = ? AND p.status = 'PENDING_APPROVAL'
       ORDER BY p.created_at ASC LIMIT 100`
    )
    .all(propertyId, fdBoxId)) as Array<Record<string, unknown>>;
  const pendingTotal = roundMoney(
    pendingPayments.reduce(
      (s, p) => s + (String(p.direction) === 'INBOUND' ? Number(p.amount || 0) : -Number(p.amount || 0)),
      0
    )
  );

  // --- arrivals / departures due next shift (Cairo today + tomorrow;
  // overdue departures still in-house are flagged, never hidden).
  const arrivals = (await db
    .prepare(
      `SELECT s.id AS stay_id, s.check_in_date, s.check_out_date, s.adults, s.children,
              b.booking_number, b.status AS booking_status,
              g.full_name_ar AS guest_name, g.full_name AS guest_name_en, g.phone,
              rm.room_number
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN guests g ON g.id = b.primary_guest_id
       JOIN rooms rm ON rm.id = s.room_id
       WHERE s.property_id = ? AND s.status = 'CONFIRMED'
         AND s.check_in_date >= ? AND s.check_in_date <= ?
         AND b.status NOT IN ('CANCELLED', 'NO_SHOW', 'CHECKED_OUT')
       ORDER BY s.check_in_date ASC, rm.room_number ASC LIMIT 50`
    )
    .all(propertyId, handoverDate, nextDate)) as Array<Record<string, unknown>>;
  const departures = (await db
    .prepare(
      `SELECT s.id AS stay_id, s.check_in_date, s.check_out_date,
              b.booking_number,
              g.full_name_ar AS guest_name, g.full_name AS guest_name_en, g.phone,
              rm.room_number
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN guests g ON g.id = b.primary_guest_id
       JOIN rooms rm ON rm.id = s.room_id
       WHERE s.property_id = ? AND s.status = 'CHECKED_IN' AND s.check_out_date <= ?
       ORDER BY s.check_out_date ASC, rm.room_number ASC LIMIT 50`
    )
    .all(propertyId, nextDate)) as Array<Record<string, unknown>>;
  for (const d of departures) d.overdue = String(d.check_out_date) < handoverDate;

  // --- guests with dues: in-house + arriving by tomorrow.
  const dueBookingRows = (await db
    .prepare(
      `SELECT DISTINCT b.id AS booking_id, b.booking_number, b.currency,
              g.full_name_ar AS guest_name, g.full_name AS guest_name_en, g.phone,
              (SELECT rm.room_number FROM stays s2 JOIN rooms rm ON rm.id = s2.room_id
                WHERE s2.booking_id = b.id AND s2.status IN ('CHECKED_IN', 'CONFIRMED')
                ORDER BY s2.check_in_date ASC LIMIT 1) AS room_number
       FROM bookings b
       JOIN guests g ON g.id = b.primary_guest_id
       JOIN stays s ON s.booking_id = b.id
       WHERE b.property_id = ?
         AND b.status IN ('CONFIRMED', 'PARTIAL_IN', 'CHECKED_IN', 'PARTIAL_OUT')
         AND ((s.status = 'CHECKED_IN') OR (s.status = 'CONFIRMED' AND s.check_in_date <= ?))
       LIMIT 300`
    )
    .all(propertyId, nextDate)) as Array<Record<string, unknown>>;
  const summaries = await getBookingFinancialSummaries(
    db,
    dueBookingRows.map((r) => Number(r.booking_id))
  );
  const dues = dueBookingRows
    .map((r) => {
      const fin = summaries.get(Number(r.booking_id));
      return {
        bookingId: Number(r.booking_id),
        bookingNumber: String(r.booking_number),
        guestName: String(r.guest_name || r.guest_name_en || '—'),
        phone: String(r.phone || ''),
        roomNumber: r.room_number ? String(r.room_number) : null,
        currency: String(r.currency || base),
        collectableDue: roundMoney(fin?.guestDue || 0),
        balanceDue: roundMoney(fin?.balanceDue || 0),
        pendingAmount: roundMoney(fin?.pendingApprovalAmount || 0),
        hasPending: roundMoney(fin?.pendingApprovalAmount || 0) > 0.005
      };
    })
    .filter((d) => d.collectableDue > 0.005 || d.hasPending)
    .sort((a, b) => b.collectableDue - a.collectableDue)
    .slice(0, 50);

  // --- rooms dirty / cleaning / maintenance / out of service.
  const roomsAttention = (await db
    .prepare(
      `SELECT room_number, status, hk_status, notes FROM rooms
       WHERE property_id = ? AND is_active = ?
         AND (status IN ('DIRTY', 'CLEANING', 'MAINTENANCE', 'OUT_OF_SERVICE')
              OR hk_status IN ('DIRTY', 'CLEANING'))
       ORDER BY room_number ASC LIMIT 100`
    )
    .all(propertyId, true)) as Array<Record<string, unknown>>;

  // --- open issues: maintenance tickets + open guest notes.
  const maintenance = (await db
    .prepare(
      `SELECT mr.ticket_number, mr.title, mr.priority, mr.status, mr.created_at, rm.room_number
       FROM maintenance_requests mr LEFT JOIN rooms rm ON rm.id = mr.room_id
       WHERE mr.property_id = ? AND mr.status IN ('OPEN', 'IN_PROGRESS')
       ORDER BY mr.created_at ASC LIMIT 30`
    )
    .all(propertyId)) as Array<Record<string, unknown>>;
  const guestNotes = (await db
    .prepare(
      `SELECT gn.title, gn.details, gn.note_type, gn.status, gn.created_at,
              g.full_name_ar AS guest_name, g.full_name AS guest_name_en
       FROM guest_notes gn JOIN guests g ON g.id = gn.guest_id
       WHERE g.property_id = ? AND gn.status IN ('OPEN', 'IN_PROGRESS')
       ORDER BY gn.created_at ASC LIMIT 20`
    )
    .all(propertyId)) as Array<Record<string, unknown>>;
  const openIssues = [
    ...maintenance.map((m) => ({ kind: 'MAINTENANCE', ...m })),
    ...guestNotes.map((n) => ({ kind: 'GUEST_NOTE', ...n }))
  ];

  // --- carried open items from the previous handover snapshot.
  const prev = await db
    .prepare(
      `SELECT snapshot_json FROM shift_handover_snapshots
       WHERE property_id = ? AND shift_id != ? ORDER BY created_at DESC, id DESC LIMIT 1`
    )
    .get(propertyId, shiftId) as { snapshot_json: string } | undefined;
  let carriedOpenItems: string[] = [];
  if (prev) {
    try {
      const snap = JSON.parse(String(prev.snapshot_json || '{}')) as { openItems?: unknown };
      if (Array.isArray(snap.openItems)) {
        carriedOpenItems = snap.openItems.map((x) => String(x)).filter(Boolean).slice(0, 50);
      }
    } catch {
      carriedOpenItems = [];
    }
  }

  const opener = await userRow(db, propertyId, Number(shift.opened_by));
  return {
    shift: {
      id: Number(shift.id),
      shiftNumber: String(shift.shift_number),
      shiftName: String(shift.shift_name),
      shiftDate: String(shift.shift_date),
      status: String(shift.status),
      openedByName: opener?.full_name || '—',
      openedAt: String(shift.opened_at)
    },
    handoverDate,
    nextDate,
    baseCurrency: base,
    alreadyHandedOver: Boolean(existing),
    containers,
    totalExpected,
    pendingPayments,
    pendingTotal,
    arrivals,
    departures,
    dues,
    roomsAttention,
    openIssues,
    carriedOpenItems
  };
}

// -------------------------------------------------------------- create

export interface CreateHandoverInput {
  counts: Array<{ containerId: number; counted: number }>;
  discrepancyReason?: string;
  notes?: string;
  openItems?: string[];
  outgoingPassword: string;
  incomingUserId?: number | null;
  incomingPassword?: string;
  managerUserId?: number | null;
  managerPassword?: string;
}

const SHIFT_NAME_AR: Record<string, string> = { MORNING: 'صباحية', EVENING: 'مسائية', NIGHT: 'ليلية' };

export function handoverWhatsAppText(snap: Record<string, unknown>): string {
  const lines: string[] = [];
  const shift = snap.shift as Record<string, unknown>;
  lines.push(`تسليم وردية ${SHIFT_NAME_AR[String(shift.shiftName)] || shift.shiftName} (${shift.shiftNumber}) — ${snap.handoverDate}`);
  lines.push(`من: ${snap.outgoingName} ← إلى: ${snap.incomingName || 'اعتماد مدير: ' + String(snap.managerApproverName || '—')}`);
  for (const c of snap.containers as HandoverContainerLine[]) {
    const disc = Number(c.discrepancy || 0);
    lines.push(
      `• ${c.nameAr}: المتوقع ${c.expected} ${c.currency} — المعدود ${c.counted} ${c.currency}${disc !== 0 ? ` — الفرق ${disc > 0 ? '+' : ''}${disc}` : ' — مطابق ✓'}`
    );
  }
  lines.push(
    `الإجمالي (${snap.baseCurrency}): المتوقع ${snap.totalExpected} — المعدود ${snap.totalCounted} — الفرق ${Number(snap.totalDiscrepancy) > 0 ? '+' : ''}${snap.totalDiscrepancy}`
  );
  if (snap.discrepancyReason) lines.push(`سبب الفرق: ${snap.discrepancyReason}`);
  const pending = snap.pendingPayments as unknown[];
  lines.push(`عمليات معلّقة في الدرج: ${pending.length} بإجمالي ${snap.pendingTotal} ${snap.baseCurrency}`);
  lines.push(
    `وصول قادم: ${(snap.arrivals as unknown[]).length} — مغادرة مستحقة: ${(snap.departures as unknown[]).length} — نزلاء عليهم مستحقات: ${(snap.dues as unknown[]).length} — غرف تحتاج انتباه: ${(snap.roomsAttention as unknown[]).length}`
  );
  const items = (snap.openItems as string[]) || [];
  if (items.length) lines.push(`بنود مفتوحة للوردية الجاية:\n${items.map((i) => `- ${i}`).join('\n')}`);
  if (snap.notes) lines.push(`ملاحظات: ${snap.notes}`);
  lines.push(`رقم التسليم: ${snap.handoverNumber}`);
  return lines.join('\n');
}

export async function createShiftHandover(
  db: Db,
  propertyId: number,
  user: AuthUser,
  shiftId: number,
  input: CreateHandoverInput
) {
  const shift = await getShiftOrThrow(db, propertyId, shiftId);
  assertHandoverScope(shift, user);
  if (input.incomingUserId && input.managerUserId) {
    throw new AccountingError(
      'SIGNOFF_AMBIGUOUS',
      'توقيع واحد فقط: إما المستلم يدخل كلمة سره، أو مدير يعتمد لغياب المستلم — لا الاثنان معًا',
      400
    );
  }
  if (!['OPEN', 'CLOSED'].includes(String(shift.status))) {
    throw new AccountingError(
      'SHIFT_NOT_HANDOVERABLE',
      'تسليم الوردية متاح للوردية المفتوحة أو المغلقة بانتظار الاستلام فقط — هذه الوردية مستلَمة بالفعل',
      409
    );
  }
  const existing = await db
    .prepare('SELECT id, handover_number FROM shift_handover_snapshots WHERE property_id = ? AND shift_id = ?')
    .get(propertyId, shiftId) as { id: number; handover_number: string } | undefined;
  if (existing) {
    throw new AccountingError(
      'HANDOVER_ALREADY_DONE',
      `هذه الوردية اتسلّمت بالفعل برقم ${existing.handover_number} — لا يمكن تسليم نفس الوردية مرتين`,
      409
    );
  }

  // --- sign-off identities first (fail before any write).
  const outgoing = await userRow(db, propertyId, user.id);
  if (!outgoing || !verifyPassword(String(input.outgoingPassword || ''), outgoing.password_hash)) {
    throw new AccountingError('OUTGOING_PASSWORD_WRONG', 'كلمة سر المسلِّم غير صحيحة — أعد إدخال كلمة سرك للتأكيد', 403);
  }
  let incoming: Awaited<ReturnType<typeof userRow>> = undefined;
  let manager: Awaited<ReturnType<typeof userRow>> = undefined;
  let signoffMode: 'INCOMING_PASSWORD' | 'MANAGER_APPROVAL';
  if (input.incomingUserId) {
    if (Number(input.incomingUserId) === user.id) {
      throw new AccountingError('HANDOVER_TO_SELF', 'لا يمكن تسليم الوردية لنفسك — اختر الموظف المستلم', 400);
    }
    incoming = await userRow(db, propertyId, Number(input.incomingUserId));
    if (!incoming || !isActive(incoming.is_active)) {
      throw new AccountingError('RECIPIENT_NOT_FOUND', 'الموظف المستلم غير موجود أو غير مفعّل', 404);
    }
    if (!verifyPassword(String(input.incomingPassword || ''), incoming.password_hash)) {
      throw new AccountingError(
        'INCOMING_PASSWORD_WRONG',
        'كلمة سر الموظف المستلم غير صحيحة — المستلم يدخل كلمة سره بنفسه للتوقيع على الاستلام',
        403
      );
    }
    signoffMode = 'INCOMING_PASSWORD';
  } else if (input.managerUserId) {
    if (Number(input.managerUserId) === user.id) {
      throw new AccountingError('MANAGER_APPROVAL_SELF', 'لا يمكن أن تعتمد تسليمك بنفسك — الاعتماد من مدير آخر', 400);
    }
    manager = await userRow(db, propertyId, Number(input.managerUserId));
    if (!manager || !isActive(manager.is_active)) {
      throw new AccountingError('MANAGER_NOT_FOUND', 'المدير المعتمد غير موجود أو غير مفعّل', 404);
    }
    const perms = await userPermissions(db, manager.id);
    if (!perms.includes('shifts.receive')) {
      throw new AccountingError(
        'MANAGER_APPROVAL_FORBIDDEN',
        'اعتماد التسليم عند غياب المستلم للمدير أو من له صلاحية استلام الورديات فقط',
        403
      );
    }
    if (!verifyPassword(String(input.managerPassword || ''), manager.password_hash)) {
      throw new AccountingError('MANAGER_PASSWORD_WRONG', 'كلمة سر المدير المعتمد غير صحيحة', 403);
    }
    signoffMode = 'MANAGER_APPROVAL';
  } else {
    throw new AccountingError(
      'SIGNOFF_REQUIRED',
      'التوقيع مطلوب: إما المستلم يدخل كلمة سره، أو مدير يعتمد التسليم عند غياب المستلم',
      400
    );
  }

  // --- counts against the live preview (server expected, never client's).
  const preview = await buildHandoverPreview(db, propertyId, shiftId, user);
  const countsBy = new Map<number, number>();
  for (const c of input.counts || []) {
    // Type confusion (QA 2026-12-24): null→0, "18000", true→1 and
    // [18000] used to coerce into a plausible count via Number().
    if (typeof c.counted !== 'number' || !Number.isFinite(c.counted)) {
      throw new AccountingError('INVALID_COUNTED', 'المبلغ المعدود يجب أن يكون رقماً — لا يقبل النصوص أو القيم الفارغة', 400);
    }
    if (!Number.isInteger(Number(c.containerId)) || Number(c.containerId) <= 0) {
      throw new AccountingError('INVALID_COUNTED', 'حاوية العدّ غير صالحة', 400);
    }
    if (countsBy.has(Number(c.containerId))) {
      throw new AccountingError('COUNT_DUPLICATE_CONTAINER', 'نفس الحاوية مكررة في العدّ — عدّ كل حاوية مرة واحدة فقط', 400);
    }
    const counted = roundMoney(c.counted);
    if (counted < 0) {
      throw new AccountingError('INVALID_COUNTED', 'المبلغ المعدود يجب أن يكون رقماً صفراً أو أكبر — لا يقبل السالب', 400);
    }
    if (counted > MAX_COUNTED) {
      throw new AccountingError(
        'COUNTED_TOO_LARGE',
        `المبلغ المعدود كبير بشكل غير منطقي (الحد الأقصى ${MAX_COUNTED.toLocaleString('en-US')}) — راجع العدّ`,
        400
      );
    }
    countsBy.set(Number(c.containerId), counted);
  }
  const lines: HandoverContainerLine[] = preview.containers.map((line) => {
    if (!countsBy.has(line.containerId)) {
      throw new AccountingError(
        'COUNT_MISSING',
        `عدّ حاوية «${line.nameAr}» مطلوب — عدّ كل حاوية قبل التسليم`,
        400
      );
    }
    const counted = countsBy.get(line.containerId)!;
    return { ...line, counted, discrepancy: roundMoney(counted - line.expected) };
  });
  for (const id of countsBy.keys()) {
    if (!lines.some((l) => l.containerId === id)) {
      throw new AccountingError('COUNT_UNKNOWN_CONTAINER', 'توجد حاوية في العدّ ليست من حاويات درج الاستقبال في هذه الوردية', 400);
    }
  }
  const hasDiscrepancy = lines.some((l) => Number(l.discrepancy) !== 0);
  const discrepancyReason = String(input.discrepancyReason || '').trim();
  if (discrepancyReason.length > 2000) {
    throw new AccountingError('VALIDATION_ERROR', 'سبب الفرق بحد أقصى 2000 حرف', 400);
  }
  if (hasDiscrepancy && discrepancyReason.length < 3) {
    throw new AccountingError(
      'DISCREPANCY_REASON_REQUIRED',
      'يوجد فرق بين المتوقع والمعدود — اكتب سبب الفرق قبل التسليم، الفرق لا يُسلَّم بدون سبب',
      400
    );
  }
  const baseLines = lines.filter((l) => l.currency === preview.baseCurrency.toUpperCase());
  const totalExpected = roundMoney(baseLines.reduce((s, l) => s + l.expected, 0));
  const totalCounted = roundMoney(baseLines.reduce((s, l) => s + Number(l.counted || 0), 0));
  const totalDiscrepancy = roundMoney(totalCounted - totalExpected);
  const notes = String(input.notes || '').trim().slice(0, 4000);
  const openItems = (input.openItems || [])
    .map((x) => String(x).trim())
    .filter(Boolean)
    .slice(0, 50)
    .map((x) => x.slice(0, 500));

  const handoverNumber = await nextSequenceNumber(
    db,
    'shift_handover_snapshots',
    'handover_number',
    'HO',
    propertyId
  );
  const snapshot: Record<string, unknown> = {
    handoverNumber,
    handoverDate: preview.handoverDate,
    nextDate: preview.nextDate,
    createdAt: nowSql(),
    shift: preview.shift,
    baseCurrency: preview.baseCurrency,
    outgoingUserId: user.id,
    outgoingName: outgoing.full_name,
    incomingUserId: incoming?.id ?? null,
    incomingName: incoming?.full_name ?? null,
    managerApproverId: manager?.id ?? null,
    managerApproverName: manager?.full_name ?? null,
    signoffMode,
    containers: lines,
    totalExpected,
    totalCounted,
    totalDiscrepancy,
    hasDiscrepancy,
    discrepancyReason,
    notes,
    openItems,
    pendingPayments: preview.pendingPayments,
    pendingTotal: preview.pendingTotal,
    arrivals: preview.arrivals,
    departures: preview.departures,
    dues: preview.dues,
    roomsAttention: preview.roomsAttention,
    openIssues: preview.openIssues
  };
  snapshot.whatsappText = handoverWhatsAppText(snapshot);

  let insertedId: number;
  try {
    const res = await db
      .prepare(
        `INSERT INTO shift_handover_snapshots
           (property_id, shift_id, handover_number, outgoing_user_id, incoming_user_id,
            manager_approver_id, signoff_mode, handover_date, base_currency,
            total_expected, total_counted, total_discrepancy, has_discrepancy,
            discrepancy_reason, notes, snapshot_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        propertyId,
        shiftId,
        handoverNumber,
        user.id,
        incoming?.id ?? null,
        manager?.id ?? null,
        signoffMode,
        preview.handoverDate,
        preview.baseCurrency,
        totalExpected,
        totalCounted,
        totalDiscrepancy,
        hasDiscrepancy,
        discrepancyReason,
        notes,
        JSON.stringify(snapshot)
      );
    insertedId = Number(res.lastInsertRowid);
  } catch (err) {
    // UNIQUE(shift_id) race: two submits at once — one wins.
    const msg = String((err as Error)?.message || '');
    if (/unique|duplicate/i.test(msg)) {
      throw new AccountingError(
        'HANDOVER_ALREADY_DONE',
        'هذه الوردية اتسلّمت بالفعل — لا يمكن تسليم نفس الوردية مرتين',
        409
      );
    }
    throw err;
  }

  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'SHIFT_HANDOVER_CREATED',
    entityType: 'SHIFT_HANDOVER',
    entityId: insertedId,
    entityLabel: handoverNumber,
    messageAr:
      `تسليم وردية ${preview.shift.shiftNumber} (${handoverNumber}) من ${outgoing.full_name} ` +
      (incoming ? `إلى ${incoming.full_name} بتوقيع المستلم` : `باعتماد المدير ${manager?.full_name} لغياب المستلم`) +
      ` — المتوقع ${totalExpected} ${preview.baseCurrency}، المعدود ${totalCounted}، الفرق ${totalDiscrepancy}` +
      (hasDiscrepancy ? ` — ⚠ فرق مُبلَّغ بسبب: ${discrepancyReason}` : ' — مطابق بدون فروق') +
      ` — معلّق في الدرج ${preview.pendingPayments.length} عملية (${preview.pendingTotal})`,
    reason: discrepancyReason || undefined,
    after: { handoverNumber, totalExpected, totalCounted, totalDiscrepancy, hasDiscrepancy, signoffMode }
  });
  await emitNotification(db, {
    propertyId,
    type: hasDiscrepancy ? 'CASH_SHORTAGE' : 'SHIFT_CLOSED',
    severity: hasDiscrepancy ? 'warning' : undefined,
    audience: { roleCodes: ['HOTEL_MANAGER', 'FRONT_DESK_MANAGER'] },
    titleAr: hasDiscrepancy
      ? `⚠ تسليم وردية ${preview.shift.shiftNumber} بفرق ${totalDiscrepancy} ${preview.baseCurrency}`
      : `تسليم وردية ${preview.shift.shiftNumber} مطابق ✓`,
    titleEn: `Shift handover ${preview.shift.shiftNumber} ${hasDiscrepancy ? 'with discrepancy' : 'balanced'}`,
    bodyAr: `من ${outgoing.full_name}${incoming ? ` إلى ${incoming.full_name}` : ' باعتماد مدير'} — المتوقع ${totalExpected} والمعدود ${totalCounted} ${preview.baseCurrency}${discrepancyReason ? ` — السبب: ${discrepancyReason}` : ''}`,
    bodyEn: `Expected ${totalExpected}, counted ${totalCounted} ${preview.baseCurrency}`,
    linkRoute: '/shifts',
    entityType: 'SHIFT_HANDOVER',
    entityId: insertedId,
    dedupKey: `SHIFT_HANDOVER:${handoverNumber}`
  });
  broadcastEvent(propertyId, 'SHIFT_HANDOVER_CREATED', { handoverId: insertedId, shiftId, hasDiscrepancy });

  return { id: insertedId, handoverNumber, snapshot };
}

// ------------------------------------------------------------- history

function canSeeAll(user: AuthUser): boolean {
  return (user.permissions || []).includes('shifts.receive');
}

function toSummary(r: Record<string, unknown>) {
  return {
    id: Number(r.id),
    shiftId: Number(r.shift_id),
    shiftNumber: String(r.shift_number || ''),
    shiftName: String(r.shift_name || ''),
    handoverNumber: String(r.handover_number),
    handoverDate: String(r.handover_date).slice(0, 10),
    outgoingUserId: Number(r.outgoing_user_id),
    outgoingName: String(r.outgoing_name || '—'),
    incomingUserId: r.incoming_user_id ? Number(r.incoming_user_id) : null,
    incomingName: r.incoming_name ? String(r.incoming_name) : null,
    managerApproverName: r.manager_name ? String(r.manager_name) : null,
    signoffMode: String(r.signoff_mode),
    baseCurrency: String(r.base_currency),
    totalExpected: roundMoney(Number(r.total_expected || 0)),
    totalCounted: roundMoney(Number(r.total_counted || 0)),
    totalDiscrepancy: roundMoney(Number(r.total_discrepancy || 0)),
    hasDiscrepancy: r.has_discrepancy === true || Number(r.has_discrepancy) === 1,
    discrepancyReason: String(r.discrepancy_reason || ''),
    createdAt: String(r.created_at || '')
  };
}

const HANDOVER_SELECT = `
  SELECT h.*, fs.shift_number, fs.shift_name,
         uo.full_name AS outgoing_name, ui.full_name AS incoming_name, um.full_name AS manager_name
  FROM shift_handover_snapshots h
  JOIN fd_shifts fs ON fs.id = h.shift_id
  JOIN users uo ON uo.id = h.outgoing_user_id
  LEFT JOIN users ui ON ui.id = h.incoming_user_id
  LEFT JOIN users um ON um.id = h.manager_approver_id
`;

export async function listShiftHandovers(
  db: Db,
  propertyId: number,
  user: AuthUser,
  query: { date?: string; userId?: number; onlyDiscrepancy?: boolean; page?: number; pageSize?: number }
) {
  const page = Math.max(1, Number(query.page || 1));
  const pageSize = Math.min(50, Math.max(1, Number(query.pageSize || 10)));
  const where: string[] = ['h.property_id = ?'];
  const params: Array<string | number | boolean> = [propertyId];
  if (!canSeeAll(user)) {
    // Reception sees own handovers only (as outgoing or incoming).
    where.push('(h.outgoing_user_id = ? OR h.incoming_user_id = ?)');
    params.push(user.id, user.id);
  }
  if (query.date) {
    where.push('h.handover_date = ?');
    params.push(String(query.date));
  }
  if (query.userId) {
    where.push('(h.outgoing_user_id = ? OR h.incoming_user_id = ?)');
    params.push(Number(query.userId), Number(query.userId));
  }
  if (query.onlyDiscrepancy) {
    where.push('h.has_discrepancy = ?');
    params.push(true);
  }
  const totalRow = await db
    .prepare(`SELECT COUNT(*) AS c FROM shift_handover_snapshots h WHERE ${where.join(' AND ')}`)
    .get(...params) as { c: number };
  const rows = await db
    .prepare(
      `${HANDOVER_SELECT} WHERE ${where.join(' AND ')}
       ORDER BY h.created_at DESC, h.id DESC LIMIT ? OFFSET ?`
    )
    .all(...params, pageSize, (page - 1) * pageSize) as Array<Record<string, unknown>>;
  return {
    handovers: rows.map(toSummary),
    total: Number(totalRow?.c || 0),
    page,
    pageSize,
    canSeeAll: canSeeAll(user)
  };
}

export async function getShiftHandover(
  db: Db,
  propertyId: number,
  user: AuthUser,
  handoverId: number
) {
  const row = await db
    .prepare(`${HANDOVER_SELECT} WHERE h.property_id = ? AND h.id = ?`)
    .get(propertyId, handoverId) as Record<string, unknown> | undefined;
  if (!row) throw new AccountingError('HANDOVER_NOT_FOUND', 'تسليم الوردية غير موجود', 404);
  const isParty =
    Number(row.outgoing_user_id) === user.id || Number(row.incoming_user_id || 0) === user.id;
  if (!canSeeAll(user) && !isParty) {
    throw new AccountingError(
      'HANDOVER_FORBIDDEN',
      'تسليمات الورديات الأخرى للمدير أو من له صلاحية استلام الورديات فقط — أنت ترى تسليماتك فقط',
      403
    );
  }
  let snapshot: Record<string, unknown> = {};
  try {
    snapshot = JSON.parse(String(row.snapshot_json || '{}')) as Record<string, unknown>;
  } catch {
    snapshot = {};
  }
  return { ...toSummary(row), snapshot };
}

/** Latest full handover, scoped — for the assistant answer. */
export async function latestShiftHandover(db: Db, propertyId: number, user: AuthUser) {
  const list = await listShiftHandovers(db, propertyId, user, { page: 1, pageSize: 1 });
  return list.handovers[0] || null;
}
