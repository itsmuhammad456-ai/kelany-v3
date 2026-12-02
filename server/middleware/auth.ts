import type { Request, Response, NextFunction } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { getDb, withTransaction } from '../db/connection.ts';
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

export function getAuthUserByToken(db: DatabaseSync, token: string): AuthUser | null {
  const row = db
    .prepare(
      `SELECT u.id, u.property_id, u.username, u.full_name, u.role_id, u.department, u.preferred_lang,
              r.code AS role_code, r.name_ar AS role_name_ar, r.name_en AS role_name_en
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       JOIN roles r ON r.id = u.role_id
       WHERE s.token = ? AND s.revoked_at IS NULL AND s.expires_at > datetime('now') AND u.is_active = 1`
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
      }
    | undefined;

  if (!row) return null;

  const permRows = db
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

export function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  // Security: tokens are accepted only via the Authorization header.
  // Query-string tokens leak into logs, browser history and referrers.
  const authHeader = req.headers.authorization;
  let token = '';
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  }

  if (!token) {
    res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Authentication token required' });
    return;
  }

  const db = getDb();
  const user = getAuthUserByToken(db, token);
  if (!user) {
    res.status(401).json({ error: 'SESSION_EXPIRED', message: 'Invalid or expired session' });
    return;
  }

  req.user = user;
  req.sessionToken = token;
  next();
}

export function requirePermission(...requiredPerms: string[]) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'UNAUTHENTICATED', message: 'Authentication required' });
      return;
    }
    const hasAny = requiredPerms.some((p) => req.user!.permissions.includes(p));
    if (!hasAny) {
      res.status(403).json({
        error: 'FORBIDDEN',
        message: `Missing required permission: ${requiredPerms.join(' or ')}`
      });
      return;
    }
    next();
  };
}

export function writeAuditLog(
  db: DatabaseSync,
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
): void {
  db.prepare(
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

export function writeArabicAuditLog(
  db: DatabaseSync,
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
): void {
  db.prepare(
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
export function createNotification(
  db: DatabaseSync,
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
): void {
  const audience = params.userId
    ? { userId: params.userId }
    : params.targetRoleCode
      ? { roleCode: params.targetRoleCode }
      : { broadcast: true as const };
  emitNotification(db, {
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
export function runIdempotent<T>(
  req: AuthedRequest,
  res: Response,
  fn: (db: DatabaseSync) => { statusCode?: number; body: T }
): void {
  const user = req.user!;
  const db = getDb();
  const idemKey = (req.headers['idempotency-key'] as string | undefined)?.trim();

  if (!idemKey) {
    const result = withTransaction(db, () => fn(db));
    res.status(result.statusCode || 200).json(result.body);
    return;
  }

  const reqHash = sha256(JSON.stringify(req.body || {}));
  const method = req.method.toUpperCase();
  const routePath = req.baseUrl + req.path;

  const outcome = withTransaction(db, () => {
    const existing = db
      .prepare(
        `SELECT request_hash, status_code, response_json FROM idempotency_keys
         WHERE property_id = ? AND user_id = ? AND idem_key = ? AND method = ? AND path = ?`
      )
      .get(user.propertyId, user.id, idemKey, method, routePath) as
      | { request_hash: string; status_code: number; response_json: string }
      | undefined;

    if (existing) {
      if (existing.request_hash !== reqHash) {
        return {
          statusCode: 409,
          body: {
            error: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency-Key reused with different request payload'
          }
        };
      }
      return {
        statusCode: existing.status_code,
        body: JSON.parse(existing.response_json)
      };
    }

    const fresh = fn(db);
    const status = fresh.statusCode || 200;
    db.prepare(
      `INSERT INTO idempotency_keys (property_id, user_id, idem_key, method, path, request_hash, status_code, response_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(user.propertyId, user.id, idemKey, method, routePath, reqHash, status, JSON.stringify(fresh.body));

    return { statusCode: status, body: fresh.body };
  });

  res.status(outcome.statusCode).json(outcome.body);
}
