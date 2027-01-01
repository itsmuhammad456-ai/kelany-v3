import type { Db } from '../db/database.ts';
import { roundMoney } from '../utils/crypto.ts';
import { getGuestCreditBalance, type GuestCreditBalance } from './guestCreditService.ts';

/**
 * Batch A (approved 2026-12-20) — guest merge safety + national-ID masking.
 *
 * MASKING RULE (server-side, never UI-only): the full national ID
 * (guests.id_number and guests.spouse_id_number) is returned only to
 * holders of `ocr.view_pii` — in the seeded RBAC that is exactly the
 * people who work guest files: SYSTEM_ADMIN, HOTEL_MANAGER,
 * FRONT_DESK_MANAGER; RECEPTIONIST sees last 4 only. Buffet / laundry / tours staff
 * hold only `guests.view`, so every guest payload they receive carries
 * the ID masked to its last 4 characters. No new permission was added:
 * `guests.manage` already draws precisely the manager/reception line,
 * and a custom role granted it is a role that edits guest files.
 *
 * MERGE RULE: merging must never hide money or clean a blacklist.
 * Every table that references a guest (audited against all migrations:
 * every `REFERENCES guests(id)` column, the two guest_id columns with
 * no FK — approval_requests and currency_exchanges — journal_lines
 * party rows, and guest notifications) is repointed from source to
 * target in one transaction, including the guest-credit ledger, so
 * the survivor's credit balance is exactly source + target. If either
 * profile is blacklisted the survivor stays blacklisted with both
 * reasons kept. A preview shows exactly what moves before the merge,
 * and the merge itself requires explicit confirmation.
 */

export const FULL_NATIONAL_ID_PERMISSION = 'ocr.view_pii';

export function canViewFullNationalId(permissions: string[] | undefined | null): boolean {
  return Array.isArray(permissions) && permissions.includes(FULL_NATIONAL_ID_PERMISSION);
}

/** Mask all but the last 4 characters. Empty stays empty; a value of
 * 4 characters or fewer is masked entirely (showing it would show all). */
export function maskNationalId(value: unknown): string {
  if (value === null || value === undefined) return '';
  const s = String(value).trim();
  if (!s) return '';
  if (s.length <= 4) return '••••';
  return `${'•'.repeat(Math.min(s.length - 4, 10))}${s.slice(-4)}`;
}

/** Return a copy of a guest row with national IDs masked unless the
 * caller may see them in full. Adds `national_id_masked` so the UI can
 * label the value honestly instead of pretending it is complete. */
export function maskGuestRow<T extends Record<string, unknown>>(
  row: T,
  permissions: string[] | undefined | null
): T & { national_id_masked: boolean } {
  // QA28 roles P0: masked BY DEFAULT for everyone (owner/reception
  // received the full 14 digits live). The full number is available
  // only through POST /guests/:id/reveal-national-id — ocr.view_pii +
  // a recorded reason + audit log. `permissions` kept for call-site
  // compatibility; it no longer unmasks list/detail payloads.
  void permissions;
  const out: Record<string, unknown> = { ...row, national_id_masked: true };
  // QA0101: internal stored-search columns (migration 103) never
  // leave the server — search_digits contains the full national-ID
  // digits, which would undo the masking below.
  delete out.search_text;
  delete out.search_digits;
  delete out.search_code_digits;
  if ('id_number' in out) out.id_number = maskNationalId(out.id_number);
  if ('spouse_id_number' in out) out.spouse_id_number = maskNationalId(out.spouse_id_number);
  return out as T & { national_id_masked: boolean };
}

export class GuestMergeError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

type GuestRow = Record<string, unknown> & { id: number };

function isTruthyFlag(v: unknown): boolean {
  return v === true || Number(v || 0) === 1;
}

function guestSummary(g: GuestRow, permissions: string[]) {
  const masked = maskGuestRow(g, permissions);
  return {
    id: Number(g.id),
    guest_code: g.guest_code ?? null,
    full_name: g.full_name ?? null,
    full_name_ar: g.full_name_ar ?? null,
    phone: g.phone ?? null,
    email: g.email ?? null,
    id_number: masked.id_number ?? null,
    national_id_masked: masked.national_id_masked,
    vip_level: g.vip_level ?? 'STANDARD',
    vip_reason: g.vip_reason ?? '',
    is_blacklisted: isTruthyFlag(g.is_blacklisted),
    blacklist_reason: g.blacklist_reason ?? '',
  };
}

/**
 * Every guest-linked table. `where` is the source-guest predicate with
 * two placeholders (propertyId, sourceGuestId) — except stay_guests and
 * journal_lines, which have no property_id of their own and scope
 * through their parent. `amountExpr` (optional) sums the money that
 * moves with those rows for the preview.
 */
interface LinkedTable {
  key: string;
  labelAr: string;
  countSql: string;
  updateSql: string;
  /** params for countSql: (pid, src); for updateSql: (tgt, src, pid) unless noted */
  updateParams: 'tgt-src-pid' | 'tgt-src';
}

const LINKED: LinkedTable[] = [
  {
    key: 'bookings', labelAr: 'حجوزات (النزيل الأساسي)',
    countSql: 'SELECT COUNT(*) AS c FROM bookings WHERE property_id = ? AND primary_guest_id = ?',
    updateSql: 'UPDATE bookings SET primary_guest_id = ? WHERE primary_guest_id = ? AND property_id = ?',
    updateParams: 'tgt-src-pid',
  },
  {
    key: 'bookingGroups', labelAr: 'مجموعات حجوزات (القائد)',
    countSql: 'SELECT COUNT(*) AS c FROM booking_groups WHERE property_id = ? AND leader_guest_id = ?',
    updateSql: 'UPDATE booking_groups SET leader_guest_id = ? WHERE leader_guest_id = ? AND property_id = ?',
    updateParams: 'tgt-src-pid',
  },
  {
    key: 'folioCharges', labelAr: 'رسوم فاتورة (فوليو)',
    countSql: 'SELECT COUNT(*) AS c, COALESCE(SUM(total_amount),0) AS amt FROM folio_charges WHERE property_id = ? AND guest_id = ?',
    updateSql: 'UPDATE folio_charges SET guest_id = ? WHERE guest_id = ? AND property_id = ?',
    updateParams: 'tgt-src-pid',
  },
  {
    key: 'payments', labelAr: 'مدفوعات',
    countSql: "SELECT COUNT(*) AS c, COALESCE(SUM(CASE WHEN status = 'APPROVED' THEN amount ELSE 0 END),0) AS amt FROM payments WHERE property_id = ? AND guest_id = ?",
    updateSql: 'UPDATE payments SET guest_id = ? WHERE guest_id = ? AND property_id = ?',
    updateParams: 'tgt-src-pid',
  },
  {
    key: 'invoices', labelAr: 'فواتير',
    countSql: "SELECT COUNT(*) AS c, COALESCE(SUM(CASE WHEN status NOT IN ('VOIDED','DRAFT') THEN total_amount - paid_amount ELSE 0 END),0) AS amt FROM invoices WHERE property_id = ? AND guest_id = ?",
    updateSql: 'UPDATE invoices SET guest_id = ? WHERE guest_id = ? AND property_id = ?',
    updateParams: 'tgt-src-pid',
  },
  {
    key: 'approvalRequests', labelAr: 'طلبات موافقة',
    countSql: 'SELECT COUNT(*) AS c, COALESCE(SUM(amount),0) AS amt FROM approval_requests WHERE property_id = ? AND guest_id = ?',
    updateSql: 'UPDATE approval_requests SET guest_id = ? WHERE guest_id = ? AND property_id = ?',
    updateParams: 'tgt-src-pid',
  },
  {
    key: 'guestCreditTransactions', labelAr: 'حركات الرصيد الائتماني',
    countSql: 'SELECT COUNT(*) AS c FROM guest_credit_transactions WHERE property_id = ? AND guest_id = ?',
    updateSql: 'UPDATE guest_credit_transactions SET guest_id = ? WHERE guest_id = ? AND property_id = ?',
    updateParams: 'tgt-src-pid',
  },
  {
    key: 'posOrders', labelAr: 'طلبات بوفيه',
    countSql: 'SELECT COUNT(*) AS c, COALESCE(SUM(total_amount),0) AS amt FROM pos_orders WHERE property_id = ? AND guest_id = ?',
    updateSql: 'UPDATE pos_orders SET guest_id = ? WHERE guest_id = ? AND property_id = ?',
    updateParams: 'tgt-src-pid',
  },
  {
    key: 'laundryOrders', labelAr: 'طلبات لاندري',
    countSql: 'SELECT COUNT(*) AS c, COALESCE(SUM(total_amount),0) AS amt FROM laundry_orders WHERE property_id = ? AND guest_id = ?',
    updateSql: 'UPDATE laundry_orders SET guest_id = ? WHERE guest_id = ? AND property_id = ?',
    updateParams: 'tgt-src-pid',
  },
  {
    key: 'tourBookings', labelAr: 'حجوزات رحلات',
    countSql: 'SELECT COUNT(*) AS c, COALESCE(SUM(total_amount),0) AS amt FROM tour_bookings WHERE property_id = ? AND guest_id = ?',
    updateSql: 'UPDATE tour_bookings SET guest_id = ? WHERE guest_id = ? AND property_id = ?',
    updateParams: 'tgt-src-pid',
  },
  {
    key: 'currencyExchanges', labelAr: 'عمليات صرافة',
    countSql: 'SELECT COUNT(*) AS c, COALESCE(SUM(base_amount),0) AS amt FROM currency_exchanges WHERE property_id = ? AND guest_id = ?',
    updateSql: 'UPDATE currency_exchanges SET guest_id = ? WHERE guest_id = ? AND property_id = ?',
    updateParams: 'tgt-src-pid',
  },
  {
    key: 'guestNotes', labelAr: 'ملاحظات وشكاوى',
    countSql: 'SELECT COUNT(*) AS c FROM guest_notes WHERE property_id = ? AND guest_id = ?',
    updateSql: 'UPDATE guest_notes SET guest_id = ? WHERE guest_id = ? AND property_id = ?',
    updateParams: 'tgt-src-pid',
  },
  {
    key: 'ocrDocuments', labelAr: 'مستندات هوية ممسوحة',
    countSql: 'SELECT COUNT(*) AS c FROM ocr_documents WHERE property_id = ? AND guest_id = ?',
    updateSql: 'UPDATE ocr_documents SET guest_id = ? WHERE guest_id = ? AND property_id = ?',
    updateParams: 'tgt-src-pid',
  },
  {
    key: 'journalLines', labelAr: 'سطور قيود محاسبية (طرف النزيل)',
    countSql: `SELECT COUNT(*) AS c, COALESCE(SUM(jl.debit - jl.credit),0) AS amt
               FROM journal_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id
               WHERE je.property_id = ? AND jl.party_type = 'GUEST' AND jl.party_id = ?`,
    updateSql: `UPDATE journal_lines SET party_id = ? WHERE party_type = 'GUEST' AND party_id = ?
                AND journal_entry_id IN (SELECT id FROM journal_entries WHERE property_id = ?)`,
    updateParams: 'tgt-src-pid',
  },
  {
    key: 'notifications', labelAr: 'إشعارات مرتبطة بالنزيل',
    countSql: "SELECT COUNT(*) AS c FROM notifications WHERE property_id = ? AND entity_type = 'GUEST' AND entity_id = ?",
    updateSql: "UPDATE notifications SET entity_id = ? WHERE entity_type = 'GUEST' AND entity_id = ? AND property_id = ?",
    updateParams: 'tgt-src-pid',
  },
  {
    key: 'previouslyMergedGuests', labelAr: 'ملفات مدمجة سابقًا في المصدر',
    countSql: 'SELECT COUNT(*) AS c FROM guests WHERE property_id = ? AND merged_into_guest_id = ?',
    updateSql: 'UPDATE guests SET merged_into_guest_id = ? WHERE merged_into_guest_id = ? AND property_id = ? AND id != ?',
    updateParams: 'tgt-src', // special-cased below (needs src twice)
  },
];

const VIP_RANK: Record<string, number> = { STANDARD: 0, GOLD: 1, VIP: 2 };

function mergeBlacklist(src: GuestRow, tgt: GuestRow): { isBlacklisted: boolean; reason: string } {
  const srcBl = isTruthyFlag(src.is_blacklisted);
  const tgtBl = isTruthyFlag(tgt.is_blacklisted);
  if (!srcBl && !tgtBl) return { isBlacklisted: false, reason: '' };
  const reasons = [tgtBl ? String(tgt.blacklist_reason || '').trim() : '', srcBl ? String(src.blacklist_reason || '').trim() : '']
    .filter(Boolean);
  const unique = [...new Set(reasons)];
  return { isBlacklisted: true, reason: unique.join(' | ').slice(0, 500) };
}

function mergeVip(src: GuestRow, tgt: GuestRow): { level: string; reason: string } {
  const srcLevel = String(src.vip_level || 'STANDARD').toUpperCase();
  const tgtLevel = String(tgt.vip_level || 'STANDARD').toUpperCase();
  if ((VIP_RANK[srcLevel] ?? 0) > (VIP_RANK[tgtLevel] ?? 0)) {
    return { level: srcLevel, reason: String(src.vip_reason || tgt.vip_reason || '') };
  }
  return { level: tgtLevel, reason: String(tgt.vip_reason || src.vip_reason || '') };
}

/** Fields copied from source only where the target is empty — a merge
 * never overwrites a value the surviving profile already has. */
const FILL_FIELDS = [
  'phone', 'email', 'address', 'id_number', 'document_type', 'nationality',
  'date_of_birth', 'id_issue_date', 'id_expiry_date', 'gender',
  'spouse_full_name', 'spouse_id_number', 'company_id', 'marital_status',
] as const;

function fieldConflicts(src: GuestRow, tgt: GuestRow, permissions: string[]) {
  const labels: Record<string, string> = {
    full_name_ar: 'الاسم بالعربي', full_name: 'الاسم', phone: 'الهاتف', email: 'البريد',
    id_number: 'الرقم القومي', spouse_id_number: 'رقم الزوج/الزوجة القومي',
    date_of_birth: 'تاريخ الميلاد', nationality: 'الجنسية', address: 'العنوان',
    spouse_full_name: 'اسم الزوج/الزوجة', company_id: 'الشركة',
    marital_status: 'الحالة الاجتماعية',
  };
  const conflicts: Array<{ field: string; labelAr: string; source: string; target: string; resolutionAr: string }> = [];
  const fills: Array<{ field: string; labelAr: string }> = [];
  for (const field of Object.keys(labels)) {
    const s = src[field] === null || src[field] === undefined ? '' : String(src[field]).trim();
    const t = tgt[field] === null || tgt[field] === undefined ? '' : String(tgt[field]).trim();
    if (s && !t && (FILL_FIELDS as readonly string[]).includes(field)) {
      fills.push({ field, labelAr: labels[field] });
    } else if (s && t && s !== t) {
      const show = (v: string) =>
        (field === 'id_number' || field === 'spouse_id_number') && !canViewFullNationalId(permissions)
          ? maskNationalId(v)
          : v;
      conflicts.push({
        field, labelAr: labels[field], source: show(s), target: show(t),
        resolutionAr: 'يبقى قيمة الملف الأساسي (الهدف) — قيمة المصدر محفوظة في سجل الدمج',
      });
    }
  }
  return { conflicts, fills };
}

async function loadGuest(db: Db, pid: number, id: number): Promise<GuestRow | undefined> {
  return (await db.prepare('SELECT * FROM guests WHERE id = ? AND property_id = ?').get(id, pid)) as GuestRow | undefined;
}

function assertMergeable(src: GuestRow | undefined, tgt: GuestRow | undefined, srcId: number, tgtId: number) {
  if (!Number.isInteger(srcId) || !Number.isInteger(tgtId) || srcId <= 0 || tgtId <= 0 || srcId === tgtId) {
    throw new GuestMergeError('INVALID_MERGE', 'اختر ملفين مختلفين للدمج');
  }
  if (!src || !tgt) throw new GuestMergeError('NOT_FOUND', 'النزيل غير موجود', 404);
  if (src.merged_into_guest_id) {
    throw new GuestMergeError('ALREADY_MERGED', 'الملف المصدر مدمج بالفعل في ملف آخر — ادمج الملف الأساسي بدلًا منه', 409);
  }
  if (tgt.merged_into_guest_id) {
    throw new GuestMergeError('ALREADY_MERGED', 'الملف الهدف مدمج بالفعل في ملف آخر — اختر الملف الأساسي هدفًا', 409);
  }
}

export interface GuestMergePreview {
  source: ReturnType<typeof guestSummary>;
  target: ReturnType<typeof guestSummary>;
  moves: Array<{ key: string; labelAr: string; count: number; amount: number | null }>;
  stayGuests: { count: number; duplicates: number };
  credit: { source: GuestCreditBalance; target: GuestCreditBalance; combinedBalance: number; combinedAvailable: number };
  blacklist: { source: boolean; target: boolean; result: boolean; resultReason: string; warningAr: string | null };
  vip: { source: string; target: string; result: string };
  conflicts: ReturnType<typeof fieldConflicts>['conflicts'];
  fills: ReturnType<typeof fieldConflicts>['fills'];
  warningsAr: string[];
}

export async function buildGuestMergePreview(
  db: Db, pid: number, sourceGuestId: number, targetGuestId: number, permissions: string[]
): Promise<GuestMergePreview> {
  const src = await loadGuest(db, pid, sourceGuestId);
  const tgt = await loadGuest(db, pid, targetGuestId);
  assertMergeable(src, tgt, sourceGuestId, targetGuestId);

  const moves: GuestMergePreview['moves'] = [];
  for (const t of LINKED) {
    const param = t.key === 'notifications' ? String(sourceGuestId) : sourceGuestId;
    const row = (await db.prepare(t.countSql).get(pid, param)) as { c: number; amt?: number };
    moves.push({
      key: t.key, labelAr: t.labelAr, count: Number(row.c || 0),
      amount: row.amt === undefined ? null : roundMoney(Number(row.amt || 0)),
    });
  }

  const stayCount = (await db.prepare(
    `SELECT COUNT(*) AS c FROM stay_guests sg JOIN stays s ON s.id = sg.stay_id
     WHERE s.property_id = ? AND sg.guest_id = ?`
  ).get(pid, sourceGuestId)) as { c: number };
  const dupCount = (await db.prepare(
    `SELECT COUNT(*) AS c FROM stay_guests sg
     WHERE sg.guest_id = ? AND EXISTS (SELECT 1 FROM stay_guests sg2 WHERE sg2.stay_id = sg.stay_id AND sg2.guest_id = ?)`
  ).get(sourceGuestId, targetGuestId)) as { c: number };

  const [srcCredit, tgtCredit] = await Promise.all([
    getGuestCreditBalance(db, pid, sourceGuestId),
    getGuestCreditBalance(db, pid, targetGuestId),
  ]);

  const bl = mergeBlacklist(src!, tgt!);
  const vip = mergeVip(src!, tgt!);
  const { conflicts, fills } = fieldConflicts(src!, tgt!, permissions);

  const warningsAr: string[] = [];
  if (bl.isBlacklisted) {
    warningsAr.push(
      isTruthyFlag(src!.is_blacklisted) && !isTruthyFlag(tgt!.is_blacklisted)
        ? 'تنبيه: الملف المصدر في القائمة السوداء — بعد الدمج سيبقى الملف الأساسي في القائمة السوداء، الدمج لا يلغي الحظر أبدًا'
        : 'تنبيه: أحد الملفين في القائمة السوداء — الملف الأساسي سيبقى محظورًا بعد الدمج'
    );
  }
  if (srcCredit.balance !== 0 || srcCredit.pendingTopUp !== 0 || srcCredit.reserved !== 0) {
    warningsAr.push(
      `رصيد ائتماني للمصدر ${srcCredit.balance} ${srcCredit.currency} سينتقل كاملًا للملف الأساسي (المجموع بعد الدمج ${roundMoney(srcCredit.balance + tgtCredit.balance)} ${srcCredit.currency})`
    );
  }
  const pendingApprovals = (await db.prepare(
    "SELECT COUNT(*) AS c FROM approval_requests WHERE property_id = ? AND guest_id = ? AND status = 'PENDING_APPROVAL'"
  ).get(pid, sourceGuestId)) as { c: number };
  if (Number(pendingApprovals.c) > 0) {
    warningsAr.push(`يوجد ${pendingApprovals.c} طلب موافقة معلّق على المصدر — سينتقل للملف الأساسي ويبقى معلّقًا كما هو`);
  }
  const activeStays = (await db.prepare(
    `SELECT COUNT(*) AS c FROM stays s JOIN stay_guests sg ON sg.stay_id = s.id
     WHERE s.property_id = ? AND sg.guest_id = ? AND s.status = 'CHECKED_IN'`
  ).get(pid, sourceGuestId)) as { c: number };
  if (Number(activeStays.c) > 0) {
    warningsAr.push(`المصدر مقيم حاليًا (${activeStays.c} إقامة نشطة) — الإقامة ستنتقل للملف الأساسي دون أي تغيير في الغرفة أو الحساب`);
  }
  if (Number(dupCount.c) > 0) {
    warningsAr.push(`الملفان مسجلان معًا كمرافقين في ${dupCount.c} إقامة — ستُدمج الروابط المكررة في رابط واحد دون فقدان صفة النزيل الأساسي`);
  }

  return {
    source: guestSummary(src!, permissions),
    target: guestSummary(tgt!, permissions),
    moves,
    stayGuests: { count: Number(stayCount.c || 0), duplicates: Number(dupCount.c || 0) },
    credit: {
      source: srcCredit, target: tgtCredit,
      combinedBalance: roundMoney(srcCredit.balance + tgtCredit.balance),
      combinedAvailable: roundMoney(Math.max(0, srcCredit.balance + tgtCredit.balance - srcCredit.reserved - tgtCredit.reserved)),
    },
    blacklist: {
      source: isTruthyFlag(src!.is_blacklisted),
      target: isTruthyFlag(tgt!.is_blacklisted),
      result: bl.isBlacklisted,
      resultReason: bl.reason,
      warningAr: bl.isBlacklisted ? 'الملف الأساسي سيبقى في القائمة السوداء بعد الدمج' : null,
    },
    vip: { source: String(src!.vip_level || 'STANDARD'), target: String(tgt!.vip_level || 'STANDARD'), result: vip.level },
    conflicts,
    fills,
    warningsAr,
  };
}

/**
 * Execute the merge. Caller wraps in withTransaction and writes the
 * audit log + merge log from the returned snapshot. Re-validates inside
 * the transaction so a preview can never be acted on stale.
 */
export async function executeGuestMerge(
  db: Db, pid: number, sourceGuestId: number, targetGuestId: number, permissions: string[]
): Promise<{
  preview: GuestMergePreview;
  sourceSnapshot: GuestRow;
  targetBefore: GuestRow;
  survivor: GuestRow;
  movedCounts: Record<string, number>;
}> {
  const src = await loadGuest(db, pid, sourceGuestId);
  const tgt = await loadGuest(db, pid, targetGuestId);
  assertMergeable(src, tgt, sourceGuestId, targetGuestId);
  const preview = await buildGuestMergePreview(db, pid, sourceGuestId, targetGuestId, permissions);

  const movedCounts: Record<string, number> = {};

  // Companion links first: remember stays where the source was primary
  // and the target is already linked, so dedupe never demotes him.
  const primaryDupStays = (await db.prepare(
    `SELECT sg.stay_id AS stay_id FROM stay_guests sg
     WHERE sg.guest_id = ? AND sg.is_primary = true
       AND EXISTS (SELECT 1 FROM stay_guests sg2 WHERE sg2.stay_id = sg.stay_id AND sg2.guest_id = ?)`
  ).all(sourceGuestId, targetGuestId)) as Array<{ stay_id: number }>;
  const sgMoved = await db.prepare(
    `UPDATE stay_guests SET guest_id = ? WHERE guest_id = ?
       AND NOT EXISTS (SELECT 1 FROM stay_guests sg2 WHERE sg2.stay_id = stay_guests.stay_id AND sg2.guest_id = ?)`
  ).run(targetGuestId, sourceGuestId, targetGuestId);
  const sgDeleted = await db.prepare('DELETE FROM stay_guests WHERE guest_id = ?').run(sourceGuestId);
  for (const row of primaryDupStays) {
    await db.prepare('UPDATE stay_guests SET is_primary = true WHERE stay_id = ? AND guest_id = ?')
      .run(Number(row.stay_id), targetGuestId);
  }
  movedCounts.stayGuests = Number(sgMoved.changes || 0);
  movedCounts.stayGuestsDeduped = Number(sgDeleted.changes || 0);

  for (const t of LINKED) {
    let res;
    if (t.key === 'previouslyMergedGuests') {
      res = await db.prepare(t.updateSql).run(targetGuestId, sourceGuestId, pid, sourceGuestId);
    } else if (t.key === 'notifications') {
      res = await db.prepare(t.updateSql).run(String(targetGuestId), String(sourceGuestId), pid);
    } else {
      res = await db.prepare(t.updateSql).run(targetGuestId, sourceGuestId, pid);
    }
    movedCounts[t.key] = Number(res.changes || 0);
  }

  // Pending approvals may also carry the guest inside payload_json —
  // rewrite those references so an executor reading the payload can
  // never resurrect the merged-away profile.
  const payloadRows = (await db.prepare(
    'SELECT id, payload_json FROM approval_requests WHERE property_id = ? AND guest_id = ?'
  ).all(pid, targetGuestId)) as Array<{ id: number; payload_json: string }>;
  let payloadsRewritten = 0;
  for (const row of payloadRows) {
    try {
      const payload = JSON.parse(row.payload_json || '{}') as Record<string, unknown>;
      let changed = false;
      for (const k of ['guestId', 'guest_id']) {
        if (Number(payload[k]) === sourceGuestId) { payload[k] = targetGuestId; changed = true; }
      }
      if (changed) {
        await db.prepare('UPDATE approval_requests SET payload_json = ? WHERE id = ?')
          .run(JSON.stringify(payload), Number(row.id));
        payloadsRewritten += 1;
      }
    } catch { /* unparseable payload: guest_id column already moved */ }
  }
  movedCounts.approvalPayloads = payloadsRewritten;

  // Survivor fields: fill blanks from source, blacklist = OR (never
  // cleaned by a merge), VIP = the higher level.
  const bl = mergeBlacklist(src!, tgt!);
  const vip = mergeVip(src!, tgt!);
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const field of FILL_FIELDS) {
    const t = tgt![field];
    const s = src![field];
    const tEmpty = t === null || t === undefined || String(t).trim() === '';
    const sFull = s !== null && s !== undefined && String(s).trim() !== '';
    if (tEmpty && sFull) { sets.push(`${field} = ?`); vals.push(s); }
  }
  sets.push('is_blacklisted = ?', 'blacklist_reason = ?', 'vip_level = ?', 'vip_reason = ?');
  vals.push(bl.isBlacklisted, bl.reason, vip.level, vip.reason.slice(0, 500));
  await db.prepare(`UPDATE guests SET ${sets.join(', ')}, updated_at = ? WHERE id = ? AND property_id = ?`)
    .run(...vals, new Date().toISOString().slice(0, 19).replace('T', ' '), targetGuestId, pid);

  await db.prepare('UPDATE guests SET merged_into_guest_id = ?, updated_at = ? WHERE id = ? AND property_id = ?')
    .run(targetGuestId, new Date().toISOString().slice(0, 19).replace('T', ' '), sourceGuestId, pid);

  const survivor = (await loadGuest(db, pid, targetGuestId))!;
  return { preview, sourceSnapshot: src!, targetBefore: tgt!, survivor, movedCounts };
}
