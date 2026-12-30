import type { Request, Response, NextFunction } from 'express';
import { getDb, isPostgres, withTransaction } from '../db/database.ts';
import type { Db } from '../db/database.ts';
import { sha256 } from '../utils/crypto.ts';
import { emitNotification, type NotificationType } from '../services/notificationService.ts';

export interface AuthUser {
  id: number;
  propertyId: number;
  username: string;
  fullName: string;
  roleId: number;
  roleCode: string;
  roleNameAr: string;
  roleNameEn: string;
  department: string;
  preferredLang: string;
  permissions: string[];
}

export interface AuthedRequest extends Request {
  user?: AuthUser;
  sessionToken?: string;
}

export async function getAuthUserByToken(db: Db, token: string): Promise<AuthUser | null> {
  const row = await db
    .prepare(
      `SELECT u.id, u.property_id, u.username, u.full_name, u.role_id, u.department, u.preferred_lang,
              r.code AS role_code, r.name_ar AS role_name_ar, r.name_en AS role_name_en,
              s.expires_at
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       JOIN roles r ON r.id = u.role_id
       WHERE s.token = ? AND s.revoked_at IS NULL AND u.is_active = true`
    )
    .get(token) as
    | {
        id: number;
        property_id: number;
        username: string;
        full_name: string;
        role_id: number;
        department: string;
        preferred_lang: string;
        role_code: string;
        role_name_ar: string;
        role_name_en: string;
        expires_at: string;
      }
    | undefined;

  if (!row) return null;
  // Session expiry was `s.expires_at > datetime('now')` in SQL; compared
  // here in JS on the same 'YYYY-MM-DD HH:MM:SS' UTC strings
  // (expires_at is stored in that format — see POST /auth/login).
  if (row.expires_at <= new Date().toISOString().slice(0, 19).replace('T', ' ')) return null;

  const permRows = await db
    .prepare(
      `SELECT p.code FROM role_permissions rp
       JOIN permissions p ON p.id = rp.permission_id
       WHERE rp.role_id = ?`
    )
    .all(row.role_id) as { code: string }[];

  return {
    id: row.id,
    propertyId: row.property_id,
    username: row.username,
    fullName: row.full_name,
    roleId: row.role_id,
    roleCode: row.role_code,
    roleNameAr: row.role_name_ar,
    roleNameEn: row.role_name_en,
    department: row.department,
    preferredLang: row.preferred_lang,
    permissions: permRows.map((p) => p.code)
  };
}

/** Load an active user (with role + permissions) by id — used when a
 *  server-side flow must act as a known staff member (e.g. a paid
 *  buffet order placed by the guest through the portal QR is booked
 *  under the receptionist who issued the link). */
export async function getAuthUserById(db: Db, userId: number): Promise<AuthUser | null> {
  const row = await db
    .prepare(
      `SELECT u.id, u.property_id, u.username, u.full_name, u.role_id, u.department, u.preferred_lang,
              r.code AS role_code, r.name_ar AS role_name_ar, r.name_en AS role_name_en
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE u.id = ? AND u.is_active = true`
    )
    .get(userId) as
    | {
        id: number;
        property_id: number;
        username: string;
        full_name: string;
        role_id: number;
        department: string;
        preferred_lang: string;
        role_code: string;
        role_name_ar: string;
        role_name_en: string;
      }
    | undefined;
  if (!row) return null;
  const permRows = await db
    .prepare(
      `SELECT p.code FROM role_permissions rp
       JOIN permissions p ON p.id = rp.permission_id
       WHERE rp.role_id = ?`
    )
    .all(row.role_id) as { code: string }[];
  return {
    id: row.id,
    propertyId: row.property_id,
    username: row.username,
    fullName: row.full_name,
    roleId: row.role_id,
    roleCode: row.role_code,
    roleNameAr: row.role_name_ar,
    roleNameEn: row.role_name_en,
    department: row.department,
    preferredLang: row.preferred_lang,
    permissions: permRows.map((p) => p.code)
  };
}

export async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  // Security: tokens are accepted only via the Authorization header.
  // Query-string tokens leak into logs, browser history and referrers.
  const authHeader = req.headers.authorization;
  let token = '';
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  }

  if (!token) {
    res.status(401).json({ error: 'UNAUTHENTICATED', message: 'انتهت الجلسة — سجّل الدخول من جديد.' });
    return;
  }

  const db = getDb();
  const user = await getAuthUserByToken(db, token);
  if (!user) {
    res.status(401).json({ error: 'SESSION_EXPIRED', message: 'انتهت الجلسة — سجّل الدخول من جديد.' });
    return;
  }

  req.user = user;
  req.sessionToken = token;

  // QA 2026-12-27: OWNER is read-only BY ROLE, enforced centrally.
  // Per-route permission checks alone leaked writes through read
  // permissions OWNER legitimately holds (reservations.view ->
  // channel collect + collections mark-shown, owner_reports.view ->
  // snapshot store) and through requireAuth-only routes (training
  // ops). Any non-GET by an OWNER is refused except self-service
  // (own notifications/push/logout, training exit) and pure
  // calculations/previews that move no money and store nothing.
  if (user.roleCode === 'OWNER' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const path = String(req.originalUrl || req.url || '').split('?')[0].replace(/\/+$/, '');
    const selfService =
      path === '/api/auth/logout' ||
      path === '/api/notifications/read' ||
      /^\/api\/notifications\/\d+\/unread$/.test(path) ||
      path === '/api/notifications/digests' ||
      path === '/api/notifications/push/subscribe' ||
      /^\/api\/notifications\/push\/devices\/\d+(\/test)?$/.test(path) ||
      path === '/api/assistant/ask' ||
      path === '/api/assistant/feedback' ||
      path === '/api/reservations/calculate' ||
      /^\/api\/reservations\/bookings\/\d+\/preview$/.test(path) ||
      path === '/api/cash/containers/transfer/preview' ||
      path === '/api/training/exit';
    if (!selfService) {
      res.status(403).json({
        error: 'OWNER_READ_ONLY',
        message: 'دور المالك للعرض فقط — لا يمكن تنفيذ أي تعديل أو عملية مالية من هذا الحساب'
      });
      return;
    }
  }
  // Muhammad, 2026-12-28: «موظف الاستقبال يبقى قراءة فقط لزم يكون
  // وردية مفتوحه» — a receptionist without an OPEN shift in his own
  // name is read-only server-side across EVERY write feature his
  // permissions allow (booking, buffet order, payment, expense,
  // check-in/out, guest requests, notes/tasks…): he cannot work the
  // desk until he opens/receives his shift. Reading, searching and
  // navigation stay open. Exempt: HOTEL_MANAGER / SYSTEM_ADMIN (no
  // shift, per Muhammad), FRONT_DESK_MANAGER (supervision — receives
  // envelopes and closes colleagues' shifts), and every other role
  // (housekeeping/maintenance/buffet/accountant keep their own work;
  // the gate is on the receptionist role only). Allowed while gated:
  // opening/closing/receiving/handing over a shift, self-service
  // (logout, own notifications/push), and pure calculations/previews
  // that store nothing.
  if (user.roleCode === 'RECEPTIONIST' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const path = String(req.originalUrl || req.url || '').split('?')[0].replace(/\/+$/, '');
    const allowed =
      path === '/api/auth/logout' ||
      path === '/api/notifications/read' ||
      /^\/api\/notifications\/\d+\/unread$/.test(path) ||
      path === '/api/notifications/digests' ||
      path === '/api/notifications/push/subscribe' ||
      /^\/api\/notifications\/push\/devices\/\d+(\/test)?$/.test(path) ||
      path === '/api/assistant/ask' ||
      path === '/api/assistant/feedback' ||
      path === '/api/reservations/calculate' ||
      /^\/api\/reservations\/bookings\/\d+\/preview$/.test(path) ||
      path === '/api/cash/containers/transfer/preview' ||
      path === '/api/ocr/check-frame' ||
      path === '/api/shifts/open' ||
      path === '/api/shifts/close-old' ||
      /^\/api\/shifts\/\d+\/(close|receive|handovers|full-handover)$/.test(path) ||
      // Accepting custody / recording the handover is part of
      // receiving the shift itself — the incoming receptionist
      // cannot have his own open shift yet (one open at a time).
      /^\/api\/shifts\/handovers\/\d+\/accept$/.test(path) ||
      path === '/api/frontdesk/handovers';
    if (!allowed) {
      const open = await db
        .prepare(
          `SELECT s.id, s.opened_by, s.opened_at, u.full_name AS opened_by_name
           FROM fd_shifts s LEFT JOIN users u ON u.id = s.opened_by
           WHERE s.property_id = ? AND s.status = 'OPEN' ORDER BY s.opened_at DESC LIMIT 1`
        )
        .get(user.propertyId) as
        | { id: number; opened_by: number; opened_at: string; opened_by_name: string | null }
        | undefined;
      if (!open || Number(open.opened_by) !== Number(user.id)) {
        res.status(403).json({
          error: 'SHIFT_REQUIRED',
          message: open
            ? `أنت في وضع القراءة فقط — الوردية المفتوحة دلوقتي باسم ${open.opened_by_name || 'زميلك'} من ${String(open.opened_at).slice(11, 16)}. لازم تستلم/تفتح ورديتك الأول من صفحة الورديات عشان تقدر تعمل حجز أو طلب بوفيه أو أي عملية.`
            : 'أنت في وضع القراءة فقط — مفيش وردية مفتوحة باسمك. افتح ورديتك الأول من صفحة الورديات (عدّ الدرج واستلم) عشان تقدر تعمل حجز أو طلب بوفيه أو أي عملية.'
        });
        return;
      }
    }
  }
  next();
}

export function requirePermission(...requiredPerms: string[]) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'UNAUTHENTICATED', message: 'انتهت الجلسة — سجّل الدخول من جديد.' });
      return;
    }
    const hasAny = requiredPerms.some((p) => req.user!.permissions.includes(p));
    if (!hasAny) {
      res.status(403).json({
        error: 'FORBIDDEN',
        message: 'ليس لديك صلاحية لتنفيذ هذا الإجراء — التحكم للمدير أو من له صلاحية'
      });
      return;
    }
    next();
  };
}

export async function writeAuditLog(
  db: Db,
  params: {
    propertyId: number;
    userId?: number | null;
    username?: string;
    action: string;
    entityType: string;
    entityId: string | number;
    reason?: string;
    before?: unknown;
    after?: unknown;
    ipAddress?: string;
  }
): Promise<void> {
  await db.prepare(
    `INSERT INTO audit_logs (
      property_id, user_id, username, action, entity_type, entity_id, reason, before_json, after_json, ip_address
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    params.propertyId,
    params.userId ?? null,
    params.username || 'system',
    params.action,
    params.entityType,
    String(params.entityId),
    params.reason || '',
    params.before !== undefined ? JSON.stringify(params.before) : null,
    params.after !== undefined ? JSON.stringify(params.after) : null,
    params.ipAddress || ''
  );
}

export async function writeArabicAuditLog(
  db: Db,
  params: {
    propertyId: number;
    userId?: number | null;
    username?: string;
    action: string;
    entityType: string;
    entityId: string | number;
    entityLabel?: string;
    messageAr: string;
    reason?: string;
    before?: unknown;
    after?: unknown;
    ipAddress?: string;
  }
): Promise<void> {
  await db.prepare(
    `INSERT INTO audit_logs (
      property_id, user_id, username, action, entity_type, entity_id, entity_label, message_ar,
      reason, before_json, after_json, ip_address
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    params.propertyId,
    params.userId ?? null,
    params.username || 'system',
    params.action,
    params.entityType,
    String(params.entityId),
    params.entityLabel || '',
    params.messageAr,
    params.reason || '',
    params.before !== undefined ? JSON.stringify(params.before) : null,
    params.after !== undefined ? JSON.stringify(params.after) : null,
    params.ipAddress || ''
  );
}

/**
 * Back-compat alias for the original emit helper. New code calls
 * emitNotification() in server/services/notificationService.ts
 * directly (typed catalog codes, dedup keys, multi-role audiences).
 * The old signature is preserved so existing call sites keep working;
 * the row is now written + broadcast (full row, audience-scoped) by
 * the service. Note: no dedup key here — legacy callers that still
 * use this alias get one row per call, exactly as before.
 */
export async function createNotification(
  db: Db,
  params: {
    propertyId: number;
    userId?: number | null;
    targetRoleCode?: string | null;
    category: string;
    severity?: 'info' | 'warning' | 'error' | 'success';
    titleAr: string;
    titleEn: string;
    bodyAr: string;
    bodyEn: string;
    linkRoute?: string;
    entityType?: string;
    entityId?: string | number;
  }
): Promise<void> {
  const audience = params.userId
    ? { userId: params.userId }
    : params.targetRoleCode
      ? { roleCode: params.targetRoleCode }
      : { broadcast: true as const };
  await emitNotification(db, {
    propertyId: params.propertyId,
    type: params.category as NotificationType,
    severity: params.severity,
    audience,
    titleAr: params.titleAr,
    titleEn: params.titleEn,
    bodyAr: params.bodyAr,
    bodyEn: params.bodyEn,
    linkRoute: params.linkRoute,
    entityType: params.entityType,
    entityId: params.entityId
  });
}

const IDEMPOTENCY_CONFLICT_BODY = {
  error: 'IDEMPOTENCY_CONFLICT',
  message: 'تم إرسال نفس العملية ببيانات مختلفة — حدّث الصفحة وتأكد من النتيجة قبل إعادة المحاولة'
};
const OFFLINE_DUPLICATE_BODY = {
  error: 'DUPLICATE_SUSPECTED',
  message: 'نفس الدفعة بنفس البيانات اتسجلت من جهاز تاني في نفس الوقت تقريبًا — لم تُسجَّل مرة ثانية حتى لا يتكرر المال. تأكد من قائمة الدفعات أولًا، ولو دي دفعة ثانية فعلًا غيّر الملاحظة وأعد إدخالها'
};

/**
 * The only paths a device offline-queue can replay under a
 * DIFFERENT user after a shift change on the shared reception
 * device (mirrors QUEUEABLE in src/lib/offlineQueue.ts). Cross-user
 * replay is restricted to these (QA 2026-12-26): everywhere else
 * the same key from another user is an independent operation —
 * a two-level approval decided at level 1 with key K, then level 2
 * presented with the same K by the second approver, used to replay
 * the level-1 response and silently never execute level 2.
 */
const CROSS_USER_REPLAY_PATHS = new Set([
  '/api/reservations/bookings',
  '/api/payments',
  '/api/payments/split'
]);

/**
 * Replay check BEFORE route validation (QA 2026-12-26): payment and
 * booking routes resolve FX before runIdempotent, so a retry of an
 * already-recorded operation could die on FX_RATE_STALE / a revoked
 * FX-override permission and the offline op was marked failed even
 * though the money had landed. If this key+payload already executed
 * (any user of the property — shift change), answer from the stored
 * response immediately. Returns true when the response was sent.
 */
export async function tryIdempotentReplay(req: AuthedRequest, res: Response): Promise<boolean> {
  const user = req.user!;
  const idemKey = (req.headers['idempotency-key'] as string | undefined)?.trim();
  if (!idemKey) return false;
  const db = getDb();
  // QA30: cross-user replay is ONLY for the offline-queue paths
  // (shift change on the shared device). This pre-check used to
  // replay ANY user's stored response on every route that calls
  // it (FB pay/refund, laundry) — a second identical operation by
  // another staff member under the same key was silently answered
  // with the first one's response and never executed.
  const routePath = req.baseUrl + req.path;
  const crossUser = CROSS_USER_REPLAY_PATHS.has(routePath);
  const existing = await db
    .prepare(
      crossUser
        ? `SELECT request_hash, status_code, response_json FROM idempotency_keys
           WHERE property_id = ? AND idem_key = ? AND method = ? AND path = ?
           ORDER BY id ASC LIMIT 1`
        : `SELECT request_hash, status_code, response_json FROM idempotency_keys
           WHERE property_id = ? AND user_id = ? AND idem_key = ? AND method = ? AND path = ?
           ORDER BY id ASC LIMIT 1`
    )
    .get(...(crossUser
      ? [user.propertyId, idemKey, req.method.toUpperCase(), routePath]
      : [user.propertyId, user.id, idemKey, req.method.toUpperCase(), routePath])) as
    | { request_hash: string; status_code: number; response_json: string }
    | undefined;
  if (!existing) return false;
  if (!hashMatches(existing.request_hash, requestHashes(req.body))) {
    res.status(409).json(IDEMPOTENCY_CONFLICT_BODY);
    return true;
  }
  res.status(existing.status_code).json(JSON.parse(existing.response_json));
  return true;
}

/** Offline-created timestamp header, sanity-bounded (clock skew / ancient queue). */
function offlineCreatedAtMs(req: AuthedRequest): number | null {
  const raw = req.headers['x-offline-created-at'];
  const ts = typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isInteger(ts)) return null;
  const now = Date.now();
  if (ts < now - 366 * 86_400_000 || ts > now + 86_400_000) return null;
  return ts;
}


/**
 * Canonical JSON for the idempotency fingerprint (QA 2026-12-26):
 * the same payload re-serialized with a different key order (a
 * retry built by another code path after a network drop) hashed
 * differently and was refused IDEMPOTENCY_CONFLICT — the operation
 * was stuck even though it was byte-for-byte the same operation
 * semantically. Keys are sorted recursively; array order is kept
 * (it is meaningful). The legacy (insertion-order) hash is still
 * accepted on lookup so keys stored before this deploy replay.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}
function requestHashes(body: unknown): { canonical: string; legacy: string } {
  return {
    canonical: sha256(canonicalJson(body || {})),
    legacy: sha256(JSON.stringify(body || {}))
  };
}
function hashMatches(stored: string, hashes: { canonical: string; legacy: string }): boolean {
  return stored === hashes.canonical || stored === hashes.legacy;
}

/**
 * Ensures idempotent execution for critical writes when Idempotency-Key header is sent.
 */
export async function runIdempotent<T>(
  req: AuthedRequest,
  res: Response,
  fn: (db: Db) => { statusCode?: number; body: T } | Promise<{ statusCode?: number; body: T }>
): Promise<void> {
  const user = req.user!;
  const db = getDb();
  const idemKey = (req.headers['idempotency-key'] as string | undefined)?.trim();
  if (idemKey && idemKey.length > 255) {
    res.status(400).json({
      error: 'IDEMPOTENCY_KEY_TOO_LONG',
      message: 'مفتاح منع التكرار طويل جدًا — حدّث الصفحة وحاول تاني'
    });
    return;
  }

  if (!idemKey) {
    // No-key duplicate guard (QA 2026-12-25): the UI/offline queue
    // always sends a stable Idempotency-Key, but a client that
    // re-sends an identical money request WITHOUT one (drop
    // mid-transaction, result never learned) duplicated the money —
    // 10 identical resends recorded 10 extra payments. For the
    // guest-money entry points only, an identical payload from the
    // same user inside a short window is refused with a specific
    // Arabic 409 (never silently replayed: without a key the server
    // cannot prove it is the same operation, and a genuinely second
    // identical installment must change its note/amount or wait).
    // The fingerprint rides the existing idempotency_keys table;
    // check + record happen inside the execution transaction, and
    // the unique key makes concurrent resends safe on Postgres too
    // (loser rolls back, then gets the same 409).
    const routePath0 = req.baseUrl + req.path;
    const moneyEntry = req.method.toUpperCase() === 'POST' && (
      routePath0 === '/api/payments' ||
      routePath0 === '/api/payments/split' ||
      /^\/api\/fb\/orders\/\d+\/(pay|refund)$/.test(routePath0) ||
      /^\/api\/fb\/cards\/\d+\/pay$/.test(routePath0) ||
      /^\/api\/fb\/credit-customers\/\d+\/pay$/.test(routePath0) ||
      /^\/api\/fb\/staff\/\d+\/pay$/.test(routePath0) ||
      // QA 2026-12-26: identical no-key resends also duplicated a
      // POS expense (journal + portion moved twice), a container
      // transfer (money moved twice) and a custody handover record.
      routePath0 === '/api/expenses' ||
      routePath0 === '/api/cash/containers/transfer' ||
      /^\/api\/shifts\/\d+\/handovers$/.test(routePath0)
      // Payroll pay is NOT here: the endpoint is naturally idempotent
      // (alreadyPaid no-op, one payment journal) — a concurrent
      // identical pay must answer 200/no-op, not a duplicate refusal.
    );
    if (!moneyEntry) {
      const result = await withTransaction(async () => {
        const db = getDb();
        return await fn(db);
      });
      res.status(result.statusCode || 200).json(result.body);
      return;
    }
    const WINDOW_MS = 60_000;
    const hashes0 = requestHashes(req.body);
    const fingerprint = `auto:${hashes0.canonical}`;
    const legacyFingerprint = `auto:${hashes0.legacy}`;
    const duplicateBody = {
      error: 'DUPLICATE_SUSPECTED',
      message: 'يبدو أن نفس العملية أُرسلت قبل قليل بنفس البيانات — لم تُسجَّل مرة ثانية حتى لا يتكرر المال. تأكد من قائمة الدفعات أولًا، وإن كانت عملية ثانية فعلًا غيّر الملاحظة أو انتظر دقيقة'
    };
    try {
      const outcome = await withTransaction(async () => {
        const db = getDb();
        const existing = await db.prepare(
          `SELECT created_at FROM idempotency_keys
           WHERE property_id = ? AND user_id = ? AND idem_key IN (?, ?) AND method = ? AND path = ?
           ORDER BY id DESC LIMIT 1`
        ).get(user.propertyId, user.id, fingerprint, legacyFingerprint, req.method.toUpperCase(), routePath0) as
          | { created_at: string } | undefined;
        if (existing) {
          const at = Date.parse(String(existing.created_at).replace(' ', 'T') + (String(existing.created_at).includes('T') ? '' : 'Z'));
          if (Number.isFinite(at) && Date.now() - at < WINDOW_MS) {
            return { statusCode: 409, body: duplicateBody };
          }
          await db.prepare(
            `DELETE FROM idempotency_keys
             WHERE property_id = ? AND user_id = ? AND idem_key IN (?, ?) AND method = ? AND path = ?`
          ).run(user.propertyId, user.id, fingerprint, legacyFingerprint, req.method.toUpperCase(), routePath0);
        }
        const fresh = await fn(db);
        const status = fresh.statusCode || 200;
        if (status < 300) {
          await db.prepare(
            `INSERT INTO idempotency_keys (property_id, user_id, idem_key, method, path, request_hash, status_code, response_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(user.propertyId, user.id, fingerprint, req.method.toUpperCase(), routePath0,
            hashes0.canonical, status, JSON.stringify(fresh.body));
        }
        return { statusCode: status, body: fresh.body };
      });
      res.status(outcome.statusCode).json(outcome.body);
    } catch (err) {
      const code = (err as { code?: string }).code || '';
      const msg = err instanceof Error ? err.message : '';
      if (code !== '23505' && !msg.includes('idempotency_keys')) throw err;
      res.status(409).json(duplicateBody);
    }
    return;
  }

  const hashes = requestHashes(req.body);
  const method = req.method.toUpperCase();
  const routePath = req.baseUrl + req.path;

  let outcome: { statusCode: number; body: unknown };
  try {
    outcome = await withTransaction(async () => {
    const db = getDb();
    // QA 2026-12-26 (proven on real Postgres): two users presenting
    // the SAME key concurrently (shift-change device queue syncing
    // while the first attempt is still in flight) both passed the
    // existence checks and BOTH executed — the unique key includes
    // user_id, so neither insert conflicted and the money doubled
    // (two 700 payments, one key). Serialize same-key requests on
    // a transaction-scoped advisory lock; the loser then sees the
    // winner's stored row and replays it. SQLite outer transactions
    // already serialize, so this is Postgres-only.
    if (isPostgres()) {
      await db
        .prepare('SELECT pg_advisory_xact_lock(727002, hashtext(?))')
        .get(`${user.propertyId}|${method}|${routePath}|${idemKey}`);
    }
    const existing = await db
      .prepare(
        `SELECT request_hash, status_code, response_json FROM idempotency_keys
         WHERE property_id = ? AND user_id = ? AND idem_key = ? AND method = ? AND path = ?`
      )
      .get(user.propertyId, user.id, idemKey, method, routePath) as
      | { request_hash: string; status_code: number; response_json: string }
      | undefined;

    if (!existing && CROSS_USER_REPLAY_PATHS.has(routePath)) {
      // QA 2026-12-24: shift change on the shared reception device —
      // user A queued a payment offline, it reached the server before
      // the drop, user B syncs the same op. User-scoped lookup missed
      // A's record and B executed a SECOND payment. Same property +
      // key + method + path + payload hash from any user replays the
      // stored response instead of re-executing money movement. The
      // key is an unguessable UUID held by the device queue.
      const otherUser = await db
        .prepare(
          `SELECT request_hash, status_code, response_json FROM idempotency_keys
           WHERE property_id = ? AND idem_key = ? AND method = ? AND path = ?
           ORDER BY id ASC LIMIT 1`
        )
        .get(user.propertyId, idemKey, method, routePath) as
        | { request_hash: string; status_code: number; response_json: string }
        | undefined;
      if (otherUser) {
        if (!hashMatches(otherUser.request_hash, hashes)) {
          return {
            statusCode: 409,
            body: {
              error: 'IDEMPOTENCY_CONFLICT',
              message: 'تم إرسال نفس العملية ببيانات مختلفة — حدّث الصفحة وتأكد من النتيجة قبل إعادة المحاولة'
            }
          };
        }
        return {
          statusCode: otherUser.status_code,
          body: JSON.parse(otherUser.response_json)
        };
      }
    }

    if (existing) {
      if (!hashMatches(existing.request_hash, hashes)) {
        return {
          statusCode: 409,
          body: {
            error: 'IDEMPOTENCY_CONFLICT',
            message: 'تم إرسال نفس العملية ببيانات مختلفة — حدّث الصفحة وتأكد من النتيجة قبل إعادة المحاولة'
          }
        };
      }
      return {
        statusCode: existing.status_code,
        body: JSON.parse(existing.response_json)
      };
    }

    // Cross-device duplicate guard (QA 2026-12-26): the same offline
    // payment entered on two devices carries two different keys, so
    // key-based replay cannot see it and the money recorded twice.
    // The queue stamps X-Offline-Created-At; an identical payload
    // created within 2 minutes of an already-recorded one is the
    // same cash recorded twice — refused loudly. A legitimately
    // repeated installment queued hours apart passes. The
    // fingerprint rides idempotency_keys (created-at encoded in the
    // key) inside this same transaction.
    const offlineTs = (routePath === '/api/payments' || routePath === '/api/payments/split')
      ? offlineCreatedAtMs(req) : null;
    const fpPrefix = `offline-fp:${hashes.canonical}:`;
    if (offlineTs !== null) {
      const fps = await db
        .prepare(
          `SELECT idem_key FROM idempotency_keys
           WHERE property_id = ? AND method = ? AND path = ? AND idem_key LIKE ?`
        )
        .all(user.propertyId, method, routePath, `${fpPrefix}%`) as Array<{ idem_key: string }>;
      const twin = fps.some((r) => {
        const ts = Number(r.idem_key.slice(fpPrefix.length));
        return Number.isInteger(ts) && Math.abs(ts - offlineTs) <= 120_000;
      });
      if (twin) return { statusCode: 409, body: OFFLINE_DUPLICATE_BODY };
    }

    const fresh = await fn(db);
    const status = fresh.statusCode || 200;
    // QA 2026-12-26: a returned refusal (>= 400) is NOT stored.
    // Storing it pinned the key to a stale refusal: the response
    // was lost in a drop, the blocking condition cleared, and the
    // same-key retry replayed the old 409 forever instead of
    // executing. Thrown refusals already rolled back unstored;
    // returned ones now behave the same.
    if (status < 400) {
      await db.prepare(
        `INSERT INTO idempotency_keys (property_id, user_id, idem_key, method, path, request_hash, status_code, response_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(user.propertyId, user.id, idemKey, method, routePath, hashes.canonical, status, JSON.stringify(fresh.body));
      if (offlineTs !== null && status < 300) {
        await db.prepare(
          `INSERT INTO idempotency_keys (property_id, user_id, idem_key, method, path, request_hash, status_code, response_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(user.propertyId, user.id, `${fpPrefix}${offlineTs}`, method, routePath, hashes.canonical, status, '{}');
      }
    }

    return { statusCode: status, body: fresh.body };
    });
  } catch (err) {
    // Postgres concurrency: two identical retries can both pass the
    // existence check; the loser's INSERT hits the unique key and its
    // whole transaction (including the duplicate financial effect)
    // rolls back. Replay the winner's stored response instead of a 500.
    const code = (err as { code?: string }).code || '';
    const msg = err instanceof Error ? err.message : '';
    if (code !== '23505' && !msg.includes('idempotency_keys')) throw err;
    const db2 = getDb();
    const existing = await db2
      .prepare(
        `SELECT request_hash, status_code, response_json FROM idempotency_keys
         WHERE property_id = ? AND user_id = ? AND idem_key = ? AND method = ? AND path = ?`
      )
      .get(user.propertyId, user.id, idemKey, method, routePath) as
      | { request_hash: string; status_code: number; response_json: string }
      | undefined;
    if (!existing) {
      // The unique hit may be the offline fingerprint row (same user,
      // same payload, same creation minute, different key): the twin
      // recorded first and this transaction rolled back — answer the
      // duplicate refusal, never a 500.
      const offlineTs = (routePath === '/api/payments' || routePath === '/api/payments/split')
        ? offlineCreatedAtMs(req) : null;
      if (offlineTs !== null) {
        const fpPrefix = `offline-fp:${hashes.canonical}:`;
        const fps = await db2
          .prepare(
            `SELECT idem_key FROM idempotency_keys
             WHERE property_id = ? AND method = ? AND path = ? AND idem_key LIKE ?`
          )
          .all(user.propertyId, method, routePath, `${fpPrefix}%`) as Array<{ idem_key: string }>;
        if (fps.some((r) => Math.abs(Number(r.idem_key.slice(fpPrefix.length)) - offlineTs) <= 120_000)) {
          res.status(409).json(OFFLINE_DUPLICATE_BODY);
          return;
        }
      }
      throw err;
    }
    outcome = !hashMatches(existing.request_hash, hashes)
      ? { statusCode: 409, body: IDEMPOTENCY_CONFLICT_BODY }
      : { statusCode: existing.status_code, body: JSON.parse(existing.response_json) };
  }

  res.status(outcome.statusCode).json(outcome.body);
}
