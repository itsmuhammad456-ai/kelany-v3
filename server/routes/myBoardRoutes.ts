import { Router, type Response } from 'express';
import { getDb, withTransaction } from '../db/database.ts';
import {
  type AuthedRequest,
  type AuthUser,
  getAuthUserByToken,
  requireAuth,
  requirePermission
} from '../middleware/auth.ts';
import {
  boardCheckInOut,
  employeeSeesOwnSalary,
  getEmployeeForUser,
  getLatestOwnPayslip,
  getMyBoard,
  type BoardCheckKind
} from '../services/myBoardService.ts';
import { verifyQrToken } from '../services/qrService.ts';
import { getEmployeeOrThrow } from '../services/hrService.ts';

export const myBoardRouter = Router();

/** Resolve the caller's linked employee or answer 404 (no board). */
async function requireLinkedEmployee(req: AuthedRequest, res: Response) {
  const db = getDb();
  const emp = await getEmployeeForUser(db, req.user!.propertyId, req.user!.id);
  if (!emp) {
    res.status(404).json({
      error: 'EMPLOYEE_NOT_LINKED',
      message: 'حساب الدخول غير مرتبط بملف موظف — اطلب من المدير ربط حسابك بملف موظف'
    });
    return null;
  }
  return emp;
}

myBoardRouter.get('/board/me', requireAuth, requirePermission('board.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const emp = await requireLinkedEmployee(req, res);
  if (!emp) return;
  res.json(await getMyBoard(db, req.user!.propertyId, emp));
});

myBoardRouter.get('/board/me/payslip', requireAuth, requirePermission('board.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const emp = await requireLinkedEmployee(req, res);
  if (!emp) return;
  if (!await employeeSeesOwnSalary(db, req.user!.propertyId)) {
    res.status(403).json({
      error: 'SALARY_HIDDEN',
      message: 'عرض المرتب معطّل من الإدارة — راجع المدير أو الموارد البشرية'
    });
    return;
  }
  const slip = await getLatestOwnPayslip(db, req.user!.propertyId, emp.id);
  if (!slip) {
    res.status(404).json({ error: 'NO_PAYSLIP', message: 'لا يوجد مسير رواتب لك بعد' });
    return;
  }
  res.json({ payslip: slip });
});

// ---------- public check-in link verification (read-only) ----------

/**
 * GET /api/board/check-in/verify?token=...
 * Public, read-only: the /check-in page shows the employee's name
 * before he taps check-in/out. Verifies the kel1 QR token (HMAC +
 * expiry + revocation, same verifyQrToken the check-in uses) WITHOUT
 * marking it used and WITHOUT recording anything. Returns only the
 * employee name + code — never the token, never any other data.
 * Invalid/expired/revoked token → 401 INVALID_QR.
 */
myBoardRouter.get('/board/check-in/verify', async (req: AuthedRequest, res: Response) => {
  const db = getDb();
  const token = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  if (!token) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'رابط التسجيل غير صالح — لا يوجد رمز في الرابط' });
    return;
  }
  const pid = await propertyIdForToken(db, token);
  if (pid === null) {
    res.status(401).json({ error: 'INVALID_QR', message: 'رابط التسجيل منتهي أو ملغى — اطلب رابطًا جديدًا من الاستقبال' });
    return;
  }
  try {
    const verified = await verifyQrToken(db, pid, token);
    const emp = await getEmployeeOrThrow(db, pid, verified.employeeId);
    res.json({ employee: { name: emp.full_name, code: emp.employee_code } });
  } catch (err) {
    const e = err as { code?: string; statusCode?: number; message?: string };
    if (e.code === 'EMPLOYEE_INACTIVE') {
      res.status(409).json({ error: 'EMPLOYEE_INACTIVE', message: 'الموظف غير نشط' });
      return;
    }
    res.status(401).json({ error: 'INVALID_QR', message: 'رابط التسجيل منتهي أو ملغى — اطلب رابطًا جديدًا من الاستقبال' });
  }
});

// ---------- self check-in / check-out (auth OR QR-token link) ----------

/**
 * Optional auth: a Bearer session when the employee taps from their
 * board, a `token` from the reception-issued link when they open it
 * without logging in. A Bearer header that is present but invalid is
 * a 401 — never silently ignored.
 */
async function authFromHeader(req: AuthedRequest): Promise<AuthUser | null> {
  const h = req.headers.authorization || '';
  if (!h) return null;
  if (!h.startsWith('Bearer ')) {
    const err = new Error('Invalid authorization header') as Error & { statusCode: number; code: string };
    err.statusCode = 401;
    err.code = 'UNAUTHENTICATED';
    throw err;
  }
  const user = await getAuthUserByToken(getDb(), h.slice('Bearer '.length).trim());
  if (!user) {
    const err = new Error('Invalid or expired session') as Error & { statusCode: number; code: string };
    err.statusCode = 401;
    err.code = 'SESSION_EXPIRED';
    throw err;
  }
  return user;
}

/**
 * Token-only callers carry no session, so the property comes from the
 * token payload's employee row. This lookup only finds WHICH property
 * to verify against — the token itself is never trusted here; a bad
 * token still fails HMAC verification inside boardCheckInOut.
 */
async function propertyIdForToken(db: ReturnType<typeof getDb>, token: string | undefined): Promise<number | null> {
  if (!token) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'kel1') return null;
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as {
      eid?: number;
    };
    if (!payload.eid) return null;
    const row = await db.prepare('SELECT property_id FROM employees WHERE id = ?').get(Number(payload.eid)) as
      | { property_id: number }
      | undefined;
    return row ? row.property_id : null;
  } catch {
    return null;
  }
}

function boardCheckHandler(kind: BoardCheckKind) {
  return async (req: AuthedRequest, res: Response) => {
    const db = getDb();
    let actor: AuthUser | null;
    try {
      actor = await authFromHeader(req);
    } catch (err) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      res.status(e.statusCode || 401).json({ error: e.code || 'UNAUTHENTICATED', message: e.message || 'Authentication required' });
      return;
    }
    const b = req.body || {};
    const token = typeof b.token === 'string' && b.token.trim() ? b.token.trim() : undefined;
    if (!actor && !token) {
      res.status(401).json({ error: 'UNAUTHENTICATED', message: 'سجّل دخولك أو استخدم رابط الحضور الصادر من الاستقبال' });
      return;
    }
    if (actor && !actor.permissions.includes('board.view')) {
      res.status(403).json({ error: 'FORBIDDEN', message: 'Missing required permission: board.view' });
      return;
    }
    const pid = actor ? actor.propertyId : await propertyIdForToken(db, token);
    if (pid === null) {
      res.status(401).json({ error: 'UNAUTHENTICATED', message: 'رابط الحضور غير صالح' });
      return;
    }
    const authedEmployeeId = actor ? (await getEmployeeForUser(db, actor.propertyId, actor.id))?.id ?? null : null;
    const out = await withTransaction(async () => {
      const db = getDb();
      return await boardCheckInOut(db, pid, {
        kind,
        authedEmployeeId,
        actor,
        token,
        latitude: b.latitude,
        longitude: b.longitude,
        deviceLabel: typeof b.deviceLabel === 'string' ? b.deviceLabel : undefined,
        userAgent: req.headers['user-agent'] || ''
      });
    });
    if (!out.ok) {
      res.status(out.status).json(out.body);
      return;
    }
    res.json(out.body);
  };
}

myBoardRouter.post('/board/me/check-in', boardCheckHandler('IN'));
myBoardRouter.post('/board/me/check-out', boardCheckHandler('OUT'));
