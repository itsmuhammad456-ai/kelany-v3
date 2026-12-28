/**
 * Assistant learning administration (migration 096) — the manager's
 * «ما تعلمه أسترو» surface, per-answer feedback, and aggregate
 * operating patterns.
 *
 * Boundaries (binding):
 * - Only a manager / system admin (role-based) reads or changes the
 *   learning memory. Everyone else gets a refusal from the route;
 *   this service re-checks so no caller can bypass it.
 * - Every query is scoped by property_id — hotels never see each
 *   other's memory.
 * - Feedback (صح/غلط + optional correction + suggestion rating):
 *   a manager's correction teaches directly; an employee's becomes
 *   a PENDING proposal and changes nothing until approved. The
 *   feedback row itself stores intent + verdict only.
 * - Patterns are AGGREGATE counts only (guest-service types by
 *   hour, repeated question intents by role) — no guest names, no
 *   national IDs, no salaries, no free text. Suggestions are for
 *   the manager to act on; nothing executes itself.
 * - Every change writes the learning audit + the system audit log.
 */
import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import {
  auditLearning,
  categoryOf,
  detectLearningIntent,
  getCorrectionCapturedAnswer,
  insertCorrection,
  isAssistantManager,
  teachingRejection,
  type LearnDetected
} from './assistantLearningService.ts';
import { scrubSensitiveText, stripInvisibleControls } from '../utils/sensitiveText.ts';

export class LearningError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function requireManager(user: AuthUser): void {
  if (!isAssistantManager(user)) {
    throw new LearningError(403, 'ذاكرة تعلم أسترو للمدير ومدير النظام فقط.');
  }
}

export interface LearningItem {
  id: number;
  kind: string;
  category: string;
  subject: string;
  fromText: string;
  toText: string;
  claimedValue: number | null;
  status: string;
  scope: string;
  source: string;
  taughtBy: string;
  taughtByRole: string;
  reviewedBy: string;
  createdAt: string;
  updatedAt: string | null;
}

interface ItemRow {
  id: number; kind: string; category: string; subject: string;
  from_text: string; to_text: string; claimed_value: number | null;
  status: string; scope: string; source: string;
  taught_by: string; taught_role: string; reviewed_by_name: string;
  created_at: string; updated_at: string | null;
}

const ITEM_SELECT = `
  SELECT c.id, c.kind, c.category, c.subject, c.from_text, c.to_text,
         c.claimed_value, c.status, c.scope, c.source, c.created_at, c.updated_at,
         COALESCE(u.full_name, u.username, '') AS taught_by,
         COALESCE(r.name_ar, '') AS taught_role,
         COALESCE(rv.full_name, rv.username, '') AS reviewed_by_name
  FROM assistant_corrections c
  LEFT JOIN users u ON u.id = c.user_id
  LEFT JOIN roles r ON r.id = u.role_id
  LEFT JOIN users rv ON rv.id = c.reviewed_by`;

function toItem(r: ItemRow): LearningItem {
  return {
    id: Number(r.id),
    kind: r.kind,
    category: r.category || categoryOf(r.kind),
    subject: r.subject,
    fromText: r.from_text,
    toText: r.to_text,
    claimedValue: r.claimed_value === null || r.claimed_value === undefined ? null : Number(r.claimed_value),
    status: r.status,
    scope: r.scope,
    source: r.source,
    taughtBy: r.taught_by,
    taughtByRole: r.taught_role,
    reviewedBy: r.reviewed_by_name,
    createdAt: String(r.created_at),
    updatedAt: r.updated_at ? String(r.updated_at) : null
  };
}

export async function listLearning(
  db: Db,
  user: AuthUser,
  opts: { q?: string; category?: string; status?: string } = {}
): Promise<{ items: LearningItem[]; counts: Record<string, number> }> {
  requireManager(user);
  const pid = user.propertyId;
  const rows = (await db
    .prepare(`${ITEM_SELECT} WHERE c.property_id = ? ORDER BY c.created_at DESC, c.id DESC LIMIT 300`)
    .all(pid)) as unknown as ItemRow[];
  let items = rows.map(toItem);
  if (opts.category) items = items.filter((i) => i.category === opts.category);
  if (opts.status) items = items.filter((i) => i.status === opts.status);
  const needle = (opts.q || '').trim();
  if (needle) {
    items = items.filter((i) =>
      `${i.subject} ${i.fromText} ${i.toText} ${i.taughtBy}`.includes(needle)
    );
  }
  const countRows = (await db
    .prepare('SELECT status, COUNT(*) AS n FROM assistant_corrections WHERE property_id = ? GROUP BY status')
    .all(pid)) as { status: string; n: number }[];
  const counts: Record<string, number> = {};
  for (const r of countRows) counts[r.status] = Number(r.n);
  return { items, counts };
}

async function getItem(db: Db, pid: number, id: number): Promise<ItemRow> {
  const row = (await db
    .prepare(`${ITEM_SELECT} WHERE c.property_id = ? AND c.id = ?`)
    .get(pid, id)) as unknown as ItemRow | undefined;
  if (!row) throw new LearningError(404, 'عنصر التعلم ده مش موجود في الفندق ده.');
  return row;
}

/** Approve / reject an employee proposal, disable / enable, edit,
    delete — manager only, property-scoped, audit-logged. Approving
    a mapping supersedes any older ACTIVE mapping of the same label. */
export async function mutateLearning(
  db: Db,
  user: AuthUser,
  id: number,
  action: 'approve' | 'reject' | 'disable' | 'enable' | 'delete' | 'edit',
  edit?: { fromText?: string; toText?: string; subject?: string }
): Promise<{ ok: true; item?: LearningItem }> {
  requireManager(user);
  const pid = user.propertyId;
  const row = await getItem(db, pid, id);
  const now = new Date().toISOString();

  if (action === 'delete') {
    await db.prepare('DELETE FROM assistant_corrections WHERE property_id = ? AND id = ?').run(pid, id);
    await auditLearning(db, pid, user, 'DELETE', id, `${row.kind} subject=${row.subject} from=${row.from_text} to=${row.to_text}`);
    return { ok: true };
  }

  if (action === 'edit') {
    const fromText = scrubSensitiveText(stripInvisibleControls(String(edit?.fromText ?? row.from_text))).slice(0, 200);
    const toText = scrubSensitiveText(stripInvisibleControls(String(edit?.toText ?? row.to_text))).slice(0, 300);
    const subject = scrubSensitiveText(stripInvisibleControls(String(edit?.subject ?? row.subject))).slice(0, 200);
    const rejection = teachingRejection(`${fromText} ${toText} ${subject}`, row.kind);
    if (rejection) throw new LearningError(400, rejection);
    if ((row.kind === 'ALIAS' || row.kind === 'INTERPRETATION') && (!fromText || !toText)) {
      throw new LearningError(400, 'الاسم والمعنى لازم يكونوا موجودين.');
    }
    await db.prepare(
      'UPDATE assistant_corrections SET from_text = ?, to_text = ?, subject = ?, updated_at = ? WHERE property_id = ? AND id = ?'
    ).run(fromText, toText, subject, now, pid, id);
    await auditLearning(db, pid, user, 'EDIT', id, `${row.kind} from=${fromText} to=${toText}`);
    return { ok: true, item: toItem(await getItem(db, pid, id)) };
  }

  const nextStatus =
    action === 'approve' || action === 'enable' ? 'ACTIVE'
    : action === 'reject' ? 'REJECTED'
    : 'DISABLED';
  if (action === 'approve' && row.status !== 'PENDING') {
    throw new LearningError(400, 'الاعتماد للاقتراحات المعلقة بس.');
  }
  if (nextStatus === 'ACTIVE' && (row.kind === 'ALIAS' || row.kind === 'INTERPRETATION') && row.from_text) {
    await db.prepare(
      `UPDATE assistant_corrections SET status = 'SUPERSEDED', updated_at = ?
       WHERE property_id = ? AND kind = ? AND from_text = ? AND status = 'ACTIVE' AND id <> ?`
    ).run(now, pid, row.kind, row.from_text, id);
  }
  await db.prepare(
    'UPDATE assistant_corrections SET status = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE property_id = ? AND id = ?'
  ).run(nextStatus, user.id, now, now, pid, id);
  await auditLearning(db, pid, user, action.toUpperCase(), id, `${row.kind} ${row.status}->${nextStatus} subject=${row.subject}`);
  return { ok: true, item: toItem(await getItem(db, pid, id)) };
}

/** Manager teaches directly from the page (terminology / preference
    / operating rule). Same safety gate as chat. */
export async function teachFromPage(
  db: Db,
  user: AuthUser,
  input: { kind: string; subject?: string; fromText?: string; toText?: string }
): Promise<{ ok: true; id: number }> {
  requireManager(user);
  const kind = String(input.kind || '');
  if (!['ALIAS', 'INTERPRETATION', 'PREFERENCE', 'OPERATING_RULE', 'OTHER'].includes(kind)) {
    throw new LearningError(400, 'نوع تعليم غير معروف.');
  }
  const det: LearnDetected = {
    intent: 'learn_correction',
    kind: kind as LearnDetected['kind'],
    subject: String(input.subject || '').slice(0, 200),
    fromText: String(input.fromText || '').slice(0, 200),
    toText: String(input.toText || '').slice(0, 300)
  };
  const rejection = teachingRejection(`${det.subject} ${det.fromText} ${det.toText}`, kind);
  if (rejection) throw new LearningError(400, rejection);
  if ((kind === 'ALIAS' || kind === 'INTERPRETATION') && (!det.fromText || !det.toText)) {
    throw new LearningError(400, 'اكتب المصطلح ومعناه.');
  }
  if (kind === 'OPERATING_RULE' && (det.toText || '').length < 8) {
    throw new LearningError(400, 'اكتب قاعدة التشغيل كاملة.');
  }
  if (kind === 'ALIAS' || kind === 'INTERPRETATION') {
    await db.prepare(
      `UPDATE assistant_corrections SET status = 'SUPERSEDED', updated_at = ?
       WHERE property_id = ? AND kind = ? AND from_text = ? AND status = 'ACTIVE'`
    ).run(new Date().toISOString(), user.propertyId, kind, det.fromText);
  }
  const id = await insertCorrection(db, user.propertyId, user, det, 'تعليم من صفحة ما تعلمه أسترو', '', {
    status: 'ACTIVE',
    source: 'MANAGER_PAGE'
  });
  return { ok: true, id };
}

/** Clear the whole memory — manager only, explicit confirmation. */
export async function clearLearning(db: Db, user: AuthUser, confirm: string): Promise<{ ok: true; deleted: number }> {
  requireManager(user);
  if (confirm !== 'امسح كل ما تعلمه أسترو') {
    throw new LearningError(400, 'لازم تأكيد صريح: اكتب «امسح كل ما تعلمه أسترو».');
  }
  const res = await db.prepare('DELETE FROM assistant_corrections WHERE property_id = ?').run(user.propertyId);
  await auditLearning(db, user.propertyId, user, 'CLEAR_ALL', null, `deleted=${res.changes}`);
  return { ok: true, deleted: res.changes };
}

export async function learningAuditTrail(db: Db, user: AuthUser, limit = 50) {
  requireManager(user);
  const rows = (await db.prepare(
    `SELECT a.id, a.correction_id, a.action, a.detail, a.created_at,
            COALESCE(u.full_name, u.username, '') AS actor
     FROM assistant_learning_audit a LEFT JOIN users u ON u.id = a.actor_user_id
     WHERE a.property_id = ? ORDER BY a.created_at DESC, a.id DESC LIMIT ?`
  ).all(user.propertyId, Math.min(200, Math.max(1, limit)))) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id),
    correctionId: r.correction_id === null ? null : Number(r.correction_id),
    action: String(r.action),
    detail: String(r.detail),
    actor: String(r.actor),
    createdAt: String(r.created_at)
  }));
}

// ---------------------------------------------------------------- feedback

export interface FeedbackInput {
  intent?: string;
  verdict: 'CORRECT' | 'WRONG' | 'SUGGESTION';
  rating?: number;
  correctionText?: string;
  question?: string;
  answer?: string;
}

/**
 * صح/غلط on an answer (+ optional correction, + suggestion rating).
 * Any authenticated employee may rate; a correction teaches only
 * through the governed path (manager direct / employee PENDING).
 * A correction that is not a recognisable teaching shape is stored
 * as an OTHER note under the same governance.
 */
export async function recordFeedback(db: Db, user: AuthUser, input: FeedbackInput) {
  const pid = user.propertyId;
  const verdict = input.verdict;
  if (!['CORRECT', 'WRONG', 'SUGGESTION'].includes(verdict)) {
    throw new LearningError(400, 'تقييم غير معروف.');
  }
  const rating = input.rating === undefined ? null : Math.max(1, Math.min(5, Math.floor(Number(input.rating) || 0))) || null;
  const intent = String(input.intent || '').slice(0, 60);

  let correctionId: number | null = null;
  let message = verdict === 'CORRECT'
    ? 'تمام، سجلت إن الرد صح — شكرًا.'
    : verdict === 'SUGGESTION'
      ? 'تمام، سجلت تقييمك للاقتراح.'
      : 'تمام، سجلت إن الرد غلط.';
  let learnedStatus: string | null = null;

  const correctionText = String(input.correctionText || '').trim().slice(0, 500);
  if (verdict === 'WRONG' && correctionText) {
    const rejection = teachingRejection(correctionText);
    if (rejection) {
      message = rejection;
    } else {
      const det = detectLearningIntent(correctionText);
      if (det && det.intent === 'learn_correction') {
        const r = await getCorrectionCapturedAnswer(db, pid, user, det, correctionText, input.answer || '');
        message = r.answer;
        learnedStatus = r.stored ? (isAssistantManager(user) ? 'ACTIVE' : 'PENDING') : null;
      } else {
        const status = isAssistantManager(user) ? 'ACTIVE' : 'PENDING';
        correctionId = await insertCorrection(
          db, pid, user,
          { intent: 'learn_correction', kind: 'OTHER', subject: intent },
          correctionText, input.answer || '',
          { status, source: 'FEEDBACK' }
        );
        learnedStatus = status;
        message = isAssistantManager(user)
          ? 'تمام، سجلت تصحيحك في ذاكرة التعلم.'
          : 'تمام، سجلت تصحيحك اقتراحًا للمدير — مش هيغيّر ردود الفندق غير لما يعتمده.';
      }
    }
  }

  await db.prepare(
    `INSERT INTO assistant_feedback (property_id, user_id, intent, verdict, rating, correction_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(pid, user.id, intent, verdict, rating, correctionId, new Date().toISOString());
  await auditLearning(db, pid, user, 'FEEDBACK', correctionId, `intent=${intent} verdict=${verdict} rating=${rating ?? ''}`);
  return { ok: true, message, learnedStatus };
}

// ---------------------------------------------------------------- patterns

const GUEST_TYPE_AR: Record<string, string> = {
  CLEANING: 'تنظيف', DND: 'عدم إزعاج', AMENITIES: 'مستلزمات', MAINTENANCE: 'صيانة',
  FRONT_DESK: 'مساعدة استقبال', BUFFET: 'بوفيه', MANAGER_MESSAGE: 'رسالة للإدارة',
  SOS: 'طوارئ', LATE_CHECKOUT: 'مغادرة متأخرة', TAXI: 'تاكسي', WAKE_UP: 'إيقاظ',
  LUGGAGE: 'أمتعة', EXTENSION: 'تمديد إقامة', ITEMS: 'طلب أصناف'
};

/**
 * Aggregate operating patterns for the manager: guest-service
 * request types by hour (last 30 days) + repeated assistant
 * question intents by role (usage stats). Counts only — the
 * suggestions never execute themselves.
 */
export async function learningPatterns(db: Db, user: AuthUser) {
  requireManager(user);
  const pid = user.propertyId;
  const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();

  const guestRows = (await db.prepare(
    `SELECT type, department, created_at FROM guest_service_requests
     WHERE property_id = ? AND created_at >= ?`
  ).all(pid, since)) as { type: string; department: string; created_at: string }[];
  const byType = new Map<string, { type: string; labelAr: string; count: number; byHour: Record<string, number> }>();
  for (const r of guestRows) {
    const key = String(r.type || 'OTHER');
    const entry = byType.get(key) || { type: key, labelAr: GUEST_TYPE_AR[key] || key, count: 0, byHour: {} };
    entry.count += 1;
    const hour = String(r.created_at).slice(11, 13);
    if (/^\d{2}$/.test(hour)) entry.byHour[hour] = (entry.byHour[hour] || 0) + 1;
    byType.set(key, entry);
  }
  const guestPatterns = [...byType.values()].sort((a, b) => b.count - a.count);

  const usageRows = (await db.prepare(
    `SELECT intent, role_code, SUM(ask_count) AS n FROM assistant_usage_stats
     WHERE property_id = ? GROUP BY intent, role_code ORDER BY n DESC LIMIT 30`
  ).all(pid)) as { intent: string; role_code: string; n: number }[];
  const questionPatterns = usageRows.map((r) => ({
    intent: r.intent, roleCode: r.role_code, count: Number(r.n)
  }));

  const feedbackRows = (await db.prepare(
    `SELECT intent, verdict, COUNT(*) AS n FROM assistant_feedback
     WHERE property_id = ? GROUP BY intent, verdict`
  ).all(pid)) as { intent: string; verdict: string; n: number }[];

  const suggestions: string[] = [];
  for (const g of guestPatterns.slice(0, 3)) {
    const peak = Object.entries(g.byHour).sort((a, b) => b[1] - a[1])[0];
    if (g.count >= 5 && peak) {
      suggestions.push(
        `طلبات «${g.labelAr}» اتكررت ${g.count} مرة في آخر 30 يوم، وذروتها حوالين الساعة ${peak[0]}:00 — فكّر تزود تغطية القسم في الوقت ده. (اقتراح بس، ما بيتنفذش لوحده)`
      );
    }
  }
  const wrongByIntent = new Map<string, number>();
  for (const f of feedbackRows) {
    if (f.verdict === 'WRONG') wrongByIntent.set(f.intent, (wrongByIntent.get(f.intent) || 0) + Number(f.n));
  }
  for (const [intent, n] of [...wrongByIntent.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)) {
    if (n >= 3) {
      suggestions.push(`ردود «${intent}» اتقيّمت غلط ${n} مرة — راجع اقتراحات التعليم المعلقة، يمكن مصطلح ناقص أسترو.`);
    }
  }
  if (suggestions.length === 0) {
    suggestions.push('لسه مفيش نمط واضح — الأنماط بتظهر مع تكرار طلبات النزلاء وأسئلة الموظفين.');
  }

  return { guestPatterns, questionPatterns, suggestions };
}

/** Record one aggregate usage tick (no user id, no text). Best
    effort — a stats failure never breaks an answer. */
export async function recordUsageTick(db: Db, user: AuthUser, intent: string): Promise<void> {
  try {
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const hour = now.getUTCHours();
    const updated = await db.prepare(
      `UPDATE assistant_usage_stats SET ask_count = ask_count + 1
       WHERE property_id = ? AND day = ? AND hour = ? AND intent = ? AND role_code = ?`
    ).run(user.propertyId, day, hour, intent.slice(0, 60), user.roleCode);
    if (!updated.changes) {
      await db.prepare(
        `INSERT INTO assistant_usage_stats (property_id, day, hour, intent, role_code, ask_count)
         VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT DO NOTHING`
      ).run(user.propertyId, day, hour, intent.slice(0, 60), user.roleCode);
    }
  } catch {
    /* aggregate stats are advisory only */
  }
}
