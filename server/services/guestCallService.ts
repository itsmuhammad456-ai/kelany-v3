import type { Db } from '../db/database.ts';
import { isPostgres } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { writeArabicAuditLog } from '../middleware/auth.ts';
import { AccountingError } from './accountingService.ts';
import { emitNotification } from './notificationService.ts';
import { alertDepartments, resolvePortalToken } from './guestPortalService.ts';

/**
 * Guest voice call to reception (مكالمة صوتية من بوابة النزيل إلى
 * الريسبشن, migration 090).
 *
 * WebRTC audio browser-to-browser — no phone number and no paid
 * service. Signalling (SDP offer/answer + ICE candidates) rides this
 * existing server: production is Vercel serverless (no socket
 * server), so both sides poll the signals table about once a second,
 * the same near-real-time path as the guest-request alert window.
 * Media uses free public STUN only; if two networks cannot reach
 * each other directly (strict NAT), the call fails with a clear
 * Arabic message — a TURN relay is the paid option, deliberately
 * not wired in (free-first).
 *
 * Rules:
 * - The per-stay portal token is the credential; checkout/revoke
 *   kills calling with the link (resolvePortalToken).
 * - One ringing/active call per stay; at most MAX_CONCURRENT_CALLS
 *   ringing+active per property (a small front desk) — beyond that
 *   the guest hears «الريسبشن مشغول».
 * - Ringing times out after RING_TIMEOUT_SEC → MISSED, audited.
 * - Both sides heartbeat through their signal poll; an ACTIVE call
 *   whose other side vanished for PEER_GONE_SEC ends as SYSTEM.
 * - Anti-flood: per-stay start cap per 10 minutes + route rate
 *   limits. Audit log records start/answer/reject/missed/end with
 *   duration — audio is peer-to-peer and never recorded.
 */

export const RING_TIMEOUT_SEC = 45;
export const MAX_CONCURRENT_CALLS = 2;
const PEER_GONE_SEC = 25;
const MAX_STARTS_PER_10MIN = 6;
const MAX_SIGNAL_BYTES = 64 * 1024;
const MAX_SIGNALS_PER_CALL = 300;

export type CallStatus = 'RINGING' | 'ACTIVE' | 'ENDED' | 'REJECTED' | 'MISSED' | 'CANCELLED';

interface CallRow {
  id: number;
  property_id: number;
  stay_id: number;
  booking_id: number | null;
  guest_id: number | null;
  room_id: number | null;
  status: CallStatus;
  answered_by: number | null;
  ended_by: string | null;
  started_at: string;
  answered_at: string | null;
  ended_at: string | null;
  duration_sec: number;
  guest_last_seen_at: string | null;
  staff_last_seen_at: string | null;
  room_number?: string | null;
  answered_by_name?: string | null;
}

function callError(code: string, message: string, statusCode = 400): AccountingError {
  return new AccountingError(code, message, statusCode);
}

const nowIso = () => new Date().toISOString();
const ageSec = (iso: string | null | undefined): number =>
  iso ? (Date.now() - new Date(iso).getTime()) / 1000 : Number.POSITIVE_INFINITY;

async function loadCall(db: Db, callId: number): Promise<CallRow | undefined> {
  return (await db
    .prepare(
      `SELECT c.*, r.room_number, u.full_name AS answered_by_name
       FROM guest_portal_calls c
       LEFT JOIN rooms r ON r.id = c.room_id
       LEFT JOIN users u ON u.id = c.answered_by
       WHERE c.id = ?`
    )
    .get(callId)) as CallRow | undefined;
}

async function auditCall(
  db: Db,
  call: CallRow,
  action: string,
  messageAr: string,
  user?: AuthUser
): Promise<void> {
  await writeArabicAuditLog(db, {
    propertyId: call.property_id,
    userId: user?.id ?? null,
    username: user?.username || 'guest-portal',
    action,
    entityType: 'GUEST_PORTAL_CALL',
    entityId: call.id,
    messageAr,
    after: {
      status: call.status,
      roomNumber: call.room_number || '',
      durationSec: call.duration_sec || 0,
      endedBy: call.ended_by || null
    }
  });
}

/** Close a call row (idempotent) and audit the outcome once. */
async function closeCall(
  db: Db,
  call: CallRow,
  status: Exclude<CallStatus, 'RINGING' | 'ACTIVE'>,
  endedBy: 'GUEST' | 'STAFF' | 'SYSTEM',
  user?: AuthUser
): Promise<CallRow> {
  if (call.status !== 'RINGING' && call.status !== 'ACTIVE') return call;
  const endedAt = nowIso();
  const durationSec = call.answered_at
    ? Math.max(0, Math.round((new Date(endedAt).getTime() - new Date(call.answered_at).getTime()) / 1000))
    : 0;
  const res = await db
    .prepare(
      `UPDATE guest_portal_calls
       SET status = ?, ended_by = ?, ended_at = ?, duration_sec = ?, updated_at = ?
       WHERE id = ? AND status IN ('RINGING','ACTIVE')`
    )
    .run(status, endedBy, endedAt, durationSec, endedAt, call.id);
  const changed = Number((res as { changes?: number }).changes ?? 0) > 0;
  const fresh = (await loadCall(db, call.id)) || call;
  if (!changed) return fresh;
  const room = fresh.room_number ? `غرفة ${fresh.room_number}` : `إقامة ${fresh.stay_id}`;
  const messages: Record<string, [string, string]> = {
    ENDED: ['GUEST_CALL_ENDED', `انتهت مكالمة نزيل ${room} — المدة ${durationSec} ثانية (أنهاها ${endedBy === 'GUEST' ? 'النزيل' : endedBy === 'STAFF' ? 'الموظف' : 'النظام لانقطاع الطرف الآخر'})`],
    REJECTED: ['GUEST_CALL_REJECTED', `الريسبشن رفض مكالمة نزيل ${room}`],
    MISSED: ['GUEST_CALL_MISSED', `مكالمة نزيل ${room} فاتت — محدش رد خلال ${RING_TIMEOUT_SEC} ثانية`],
    CANCELLED: ['GUEST_CALL_CANCELLED', `نزيل ${room} لغى المكالمة قبل الرد`]
  };
  const [action, messageAr] = messages[status];
  await auditCall(db, fresh, action, messageAr, user);
  return fresh;
}

/**
 * Lazy housekeeping on every touch: a ringing call nobody answered
 * becomes MISSED; an active call whose peer stopped polling ends.
 * (No cron needed — the next poll from either side, or the next
 * call attempt, settles it; staff alert polls run every few seconds
 * while the app is open.)
 */
export async function settleStaleCalls(db: Db, propertyId: number): Promise<void> {
  const open = (await db
    .prepare(
      `SELECT c.*, r.room_number FROM guest_portal_calls c
       LEFT JOIN rooms r ON r.id = c.room_id
       WHERE c.property_id = ? AND c.status IN ('RINGING','ACTIVE') ORDER BY c.id LIMIT 20`
    )
    .all(propertyId)) as CallRow[];
  for (const call of open) {
    if (call.status === 'RINGING' && ageSec(call.started_at) > RING_TIMEOUT_SEC) {
      await closeCall(db, call, 'MISSED', 'SYSTEM');
    } else if (
      call.status === 'ACTIVE' &&
      ageSec(call.guest_last_seen_at) > PEER_GONE_SEC &&
      ageSec(call.staff_last_seen_at) > PEER_GONE_SEC
    ) {
      await closeCall(db, call, 'ENDED', 'SYSTEM');
    }
  }
}

function publicCall(call: CallRow) {
  return {
    id: call.id,
    status: call.status,
    roomNumber: call.room_number || '',
    startedAt: call.started_at,
    answeredAt: call.answered_at,
    endedAt: call.ended_at,
    durationSec: Number(call.duration_sec || 0),
    endedBy: call.ended_by,
    ringTimeoutSec: RING_TIMEOUT_SEC
  };
}

/* ------------------------------------------------------------------ */
/* Guest side (portal token)                                           */
/* ------------------------------------------------------------------ */

export async function startGuestCall(db: Db, token: unknown) {
  const ctx = await resolvePortalToken(db, token);
  // QA30: serialize call starts per property on Postgres so the
  // one-per-stay and max-concurrent checks cannot race.
  if (isPostgres()) {
    await db.prepare('SELECT pg_advisory_xact_lock(727031, hashtext(?))')
      .get(`guest-call-property:${ctx.propertyId}`);
  }
  await settleStaleCalls(db, ctx.propertyId);

  const mine = (await db
    .prepare(
      `SELECT c.*, r.room_number FROM guest_portal_calls c
       LEFT JOIN rooms r ON r.id = c.room_id
       WHERE c.stay_id = ? AND c.status IN ('RINGING','ACTIVE') ORDER BY c.id DESC LIMIT 1`
    )
    .get(ctx.stay.id)) as CallRow | undefined;
  if (mine) {
    throw callError(
      'CALL_ALREADY_ACTIVE',
      'في مكالمة شغالة من غرفتك بالفعل — استنى لما تخلص أو اقفلها وحاول تاني',
      409
    );
  }

  const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const recent = (await db
    .prepare('SELECT COUNT(*) AS c FROM guest_portal_calls WHERE stay_id = ? AND started_at >= ?')
    .get(ctx.stay.id, since)) as { c: number };
  if (Number(recent.c) >= MAX_STARTS_PER_10MIN) {
    throw callError(
      'CALL_TOO_MANY',
      'حاولت الاتصال كذا مرة في وقت قصير — استنى شوية وحاول تاني، أو ابعت طلب من البوابة وهنرد عليك',
      429
    );
  }

  const concurrent = (await db
    .prepare(
      `SELECT COUNT(*) AS c FROM guest_portal_calls
       WHERE property_id = ? AND status IN ('RINGING','ACTIVE')`
    )
    .get(ctx.propertyId)) as { c: number };
  if (Number(concurrent.c) >= MAX_CONCURRENT_CALLS) {
    throw callError(
      'CALL_BUSY',
      'الريسبشن مشغول في مكالمة تانية دلوقتي — استنى دقيقة وحاول تاني، أو ابعت طلب من البوابة',
      409
    );
  }

  const startedAt = nowIso();
  const ins = await db
    .prepare(
      `INSERT INTO guest_portal_calls
         (property_id, stay_id, booking_id, guest_id, room_id, status,
          started_at, guest_last_seen_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'RINGING', ?, ?, ?)`
    )
    .run(
      ctx.propertyId, ctx.stay.id, ctx.stay.booking_id, ctx.stay.guest_id,
      ctx.stay.room_id, startedAt, startedAt, startedAt
    );
  const callId = Number((ins as { lastInsertRowid?: number | bigint }).lastInsertRowid ?? 0);
  const call = (await loadCall(db, callId))!;
  await auditCall(db, call, 'GUEST_CALL_STARTED',
    `نزيل غرفة ${ctx.stay.room_number} بيتصل بالريسبشن من بوابة النزيل`);
  // Push/bell for reception + managers (the ringing window itself is
  // the staff client's fast poll; this covers a closed page).
  await emitNotification(db, {
    propertyId: ctx.propertyId,
    type: 'GUEST_CALL',
    severity: 'warning',
    audience: { roleCodes: ['RECEPTIONIST', 'FRONT_DESK_MANAGER', 'HOTEL_MANAGER', 'SYSTEM_ADMIN'] },
    titleAr: `📞 مكالمة نزيل — غرفة ${ctx.stay.room_number}`,
    titleEn: `Guest call — room ${ctx.stay.room_number}`,
    bodyAr: 'نزيل بيتصل بالريسبشن من بوابة النزيل — افتح النظام ورد عليه',
    bodyEn: 'A guest is calling reception from the guest portal — open the system and answer',
    linkRoute: '/guest_requests',
    entityType: 'GUEST_PORTAL_CALL',
    entityId: callId,
    dedupKey: `GUEST_CALL:${callId}`
  });
  return { call: publicCall(call) };
}

async function guestCallContext(db: Db, token: unknown, callId: number): Promise<CallRow> {
  const ctx = await resolvePortalToken(db, token);
  // QA30: serialize call starts per property on Postgres so the
  // one-per-stay and max-concurrent checks cannot race.
  if (isPostgres()) {
    await db.prepare('SELECT pg_advisory_xact_lock(727031, hashtext(?))')
      .get(`guest-call-property:${ctx.propertyId}`);
  }
  await settleStaleCalls(db, ctx.propertyId);
  const call = await loadCall(db, callId);
  if (!call || call.stay_id !== ctx.stay.id) {
    throw callError('CALL_NOT_FOUND', 'المكالمة غير موجودة — حاول الاتصال من جديد', 404);
  }
  return call;
}

export async function guestCallState(db: Db, token: unknown, callId: number, afterSignalId: number) {
  let call = await guestCallContext(db, token, callId);
  if (call.status === 'RINGING' || call.status === 'ACTIVE') {
    await db.prepare('UPDATE guest_portal_calls SET guest_last_seen_at = ? WHERE id = ?')
      .run(nowIso(), call.id);
    // Peer vanished mid-call: staff side stopped polling.
    if (call.status === 'ACTIVE' && ageSec(call.staff_last_seen_at) > PEER_GONE_SEC) {
      call = await closeCall(db, call, 'ENDED', 'SYSTEM');
    }
  }
  const signals = await listSignals(db, call.id, 'STAFF', afterSignalId);
  return { call: publicCall(call), signals };
}

export async function guestCallSignal(db: Db, token: unknown, callId: number, kind: unknown, payload: unknown) {
  const call = await guestCallContext(db, token, callId);
  await insertSignal(db, call, 'GUEST', kind, payload);
  return { sent: true };
}

export async function guestEndCall(db: Db, token: unknown, callId: number) {
  const call = await guestCallContext(db, token, callId);
  const closed = call.status === 'RINGING'
    ? await closeCall(db, call, 'CANCELLED', 'GUEST')
    : await closeCall(db, call, 'ENDED', 'GUEST');
  return { call: publicCall(closed) };
}

/* ------------------------------------------------------------------ */
/* Staff side                                                          */
/* ------------------------------------------------------------------ */

/** Only front-desk-facing roles hear/answer guest calls. */
export function canAnswerGuestCalls(user: AuthUser): boolean {
  return alertDepartments(user).includes('FRONT_DESK');
}

function assertCanAnswer(user: AuthUser): void {
  if (!canAnswerGuestCalls(user)) {
    throw callError('CALL_FORBIDDEN', 'مكالمات النزلاء للريسبشن والإدارة بس', 403);
  }
}

/** Ringing calls for the alert window (polled every ~3 s). */
export async function listRingingCalls(db: Db, user: AuthUser) {
  if (!canAnswerGuestCalls(user)) return { calls: [] };
  await settleStaleCalls(db, user.propertyId);
  const rows = (await db
    .prepare(
      `SELECT c.*, r.room_number FROM guest_portal_calls c
       LEFT JOIN rooms r ON r.id = c.room_id
       WHERE c.property_id = ? AND c.status = 'RINGING' ORDER BY c.id ASC LIMIT 10`
    )
    .all(user.propertyId)) as CallRow[];
  return {
    calls: rows.map((c) => ({
      id: c.id,
      roomNumber: c.room_number || '',
      startedAt: c.started_at,
      ringTimeoutSec: RING_TIMEOUT_SEC
    }))
  };
}

async function staffCallContext(db: Db, user: AuthUser, callId: number): Promise<CallRow> {
  assertCanAnswer(user);
  await settleStaleCalls(db, user.propertyId);
  const call = await loadCall(db, callId);
  if (!call || call.property_id !== user.propertyId) {
    throw callError('CALL_NOT_FOUND', 'المكالمة غير موجودة أو خلصت', 404);
  }
  return call;
}

export async function answerGuestCall(db: Db, user: AuthUser, callId: number) {
  const call = await staffCallContext(db, user, callId);
  if (call.status === 'ACTIVE') {
    throw callError(
      'CALL_ALREADY_ANSWERED',
      call.answered_by === user.id
        ? 'المكالمة دي مفتوحة عندك بالفعل'
        : `زميلك ${call.answered_by_name || ''} رد على المكالمة دي خلاص`.trim(),
      409
    );
  }
  if (call.status !== 'RINGING') {
    throw callError('CALL_ENDED', 'المكالمة دي خلصت — النزيل لغاها أو فاتت مهلة الرنين', 409);
  }
  const at = nowIso();
  const res = await db
    .prepare(
      `UPDATE guest_portal_calls
       SET status = 'ACTIVE', answered_by = ?, answered_at = ?, staff_last_seen_at = ?, updated_at = ?
       WHERE id = ? AND status = 'RINGING'`
    )
    .run(user.id, at, at, at, call.id);
  if (Number((res as { changes?: number }).changes ?? 0) === 0) {
    throw callError('CALL_ALREADY_ANSWERED', 'زميل رد على المكالمة دي قبلك', 409);
  }
  const fresh = (await loadCall(db, call.id))!;
  await auditCall(db, fresh, 'GUEST_CALL_ANSWERED',
    `رد ${user.username} على مكالمة نزيل غرفة ${fresh.room_number || ''}`.trim(), user);
  return { call: publicCall(fresh) };
}

export async function rejectGuestCall(db: Db, user: AuthUser, callId: number) {
  const call = await staffCallContext(db, user, callId);
  if (call.status !== 'RINGING') {
    throw callError('CALL_ENDED', 'المكالمة دي مش بترن دلوقتي', 409);
  }
  const closed = await closeCall(db, call, 'REJECTED', 'STAFF', user);
  return { call: publicCall(closed) };
}

export async function staffEndCall(db: Db, user: AuthUser, callId: number) {
  const call = await staffCallContext(db, user, callId);
  const closed = await closeCall(db, call, 'ENDED', 'STAFF', user);
  return { call: publicCall(closed) };
}

export async function staffCallState(db: Db, user: AuthUser, callId: number, afterSignalId: number) {
  let call = await staffCallContext(db, user, callId);
  if (call.status === 'ACTIVE' && call.answered_by === user.id) {
    await db.prepare('UPDATE guest_portal_calls SET staff_last_seen_at = ? WHERE id = ?')
      .run(nowIso(), call.id);
    if (ageSec(call.guest_last_seen_at) > PEER_GONE_SEC) {
      call = await closeCall(db, call, 'ENDED', 'SYSTEM', user);
    }
  }
  const signals = await listSignals(db, call.id, 'GUEST', afterSignalId);
  return { call: publicCall(call), signals };
}

export async function staffCallSignal(db: Db, user: AuthUser, callId: number, kind: unknown, payload: unknown) {
  const call = await staffCallContext(db, user, callId);
  // QA30: only the staff member who actually answered may signal,
  // and only once ACTIVE — before this, any front-desk account
  // could inject an ANSWER/ICE into a still-ringing call (or a
  // colleague's call) and hijack the guest's peer connection.
  if (call.status !== 'ACTIVE' || call.answered_by !== user.id) {
    throw callError(
      'CALL_ALREADY_ANSWERED',
      call.status === 'ACTIVE'
        ? 'المكالمة دي بيرد عليها زميل تاني'
        : 'لازم ترد على المكالمة الأول قبل ما تبعت إشاراتها',
      409
    );
  }
  await insertSignal(db, call, 'STAFF', kind, payload);
  return { sent: true };
}

/* ------------------------------------------------------------------ */
/* Signalling                                                          */
/* ------------------------------------------------------------------ */

async function insertSignal(
  db: Db,
  call: CallRow,
  fromSide: 'GUEST' | 'STAFF',
  kind: unknown,
  payload: unknown
): Promise<void> {
  if (call.status !== 'RINGING' && call.status !== 'ACTIVE') {
    throw callError('CALL_ENDED', 'المكالمة خلصت', 409);
  }
  const k = typeof kind === 'string' ? kind.toUpperCase() : '';
  // QA30: each side has its own kinds — the guest offers, staff
  // answers, both trickle ICE. A guest ANSWER (or staff OFFER)
  // is a signalling forgery, refused before it reaches the peer.
  const allowedKinds = fromSide === 'GUEST' ? ['OFFER', 'ICE'] : ['ANSWER', 'ICE'];
  if (!allowedKinds.includes(k)) {
    throw callError('CALL_SIGNAL_INVALID', 'إشارة مكالمة غير صالحة', 400);
  }
  if (payload === null || typeof payload !== 'object') {
    throw callError('CALL_SIGNAL_INVALID', 'إشارة مكالمة غير صالحة', 400);
  }
  const json = JSON.stringify(payload);
  if (json.length > MAX_SIGNAL_BYTES) {
    throw callError('CALL_SIGNAL_TOO_BIG', 'إشارة مكالمة كبيرة زيادة', 400);
  }
  const count = (await db
    .prepare('SELECT COUNT(*) AS c FROM guest_portal_call_signals WHERE call_id = ?')
    .get(call.id)) as { c: number };
  if (Number(count.c) >= MAX_SIGNALS_PER_CALL) {
    throw callError('CALL_SIGNAL_LIMIT', 'إشارات مكالمة كتير — اقفل وحاول تاني', 429);
  }
  await db
    .prepare(
      `INSERT INTO guest_portal_call_signals (call_id, from_side, kind, payload_json)
       VALUES (?, ?, ?, ?)`
    )
    .run(call.id, fromSide, k, json);
  const seenCol = fromSide === 'GUEST' ? 'guest_last_seen_at' : 'staff_last_seen_at';
  await db.prepare(`UPDATE guest_portal_calls SET ${seenCol} = ? WHERE id = ?`).run(nowIso(), call.id);
}

async function listSignals(db: Db, callId: number, fromSide: 'GUEST' | 'STAFF', afterId: number) {
  const rows = (await db
    .prepare(
      `SELECT id, kind, payload_json FROM guest_portal_call_signals
       WHERE call_id = ? AND from_side = ? AND id > ? ORDER BY id ASC LIMIT 100`
    )
    .all(callId, fromSide, Number.isFinite(afterId) ? Math.max(0, Math.floor(afterId)) : 0)) as Array<{
    id: number;
    kind: string;
    payload_json: string;
  }>;
  return rows.map((r) => {
    let payload: unknown = null;
    try { payload = JSON.parse(r.payload_json); } catch { payload = null; }
    return { id: Number(r.id), kind: r.kind, payload };
  });
}
