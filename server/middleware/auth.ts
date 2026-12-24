import type { Request, Response, NextFunction } from 'express';
import { getDb, withTransaction } from '../db/database.ts';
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

  if (!idemKey) {
    const result = await withTransaction(async () => {
      const db = getDb();
      return await fn(db);
    });
    res.status(result.statusCode || 200).json(result.body);
    return;
  }

  const reqHash = sha256(JSON.stringify(req.body || {}));
  const method = req.method.toUpperCase();
  const routePath = req.baseUrl + req.path;

  let outcome: { statusCode: number; body: unknown };
  try {
    outcome = await withTransaction(async () => {
    const db = getDb();
    const existing = await db
      .prepare(
        `SELECT request_hash, status_code, response_json FROM idempotency_keys
         WHERE property_id = ? AND user_id = ? AND idem_key = ? AND method = ? AND path = ?`
      )
      .get(user.propertyId, user.id, idemKey, method, routePath) as
      | { request_hash: string; status_code: number; response_json: string }
      | undefined;

    if (!existing) {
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
        if (otherUser.request_hash !== reqHash) {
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
      if (existing.request_hash !== reqHash) {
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

    const fresh = await fn(db);
    const status = fresh.statusCode || 200;
    await db.prepare(
      `INSERT INTO idempotency_keys (property_id, user_id, idem_key, method, path, request_hash, status_code, response_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(user.propertyId, user.id, idemKey, method, routePath, reqHash, status, JSON.stringify(fresh.body));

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
    if (!existing) throw err;
    outcome = existing.request_hash !== reqHash
      ? { statusCode: 409, body: { error: 'IDEMPOTENCY_CONFLICT', message: 'تم إرسال نفس العملية ببيانات مختلفة — حدّث الصفحة وتأكد من النتيجة قبل إعادة المحاولة' } }
      : { statusCode: existing.status_code, body: JSON.parse(existing.response_json) };
  }

  res.status(outcome.statusCode).json(outcome.body);
}
