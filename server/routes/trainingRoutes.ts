import { Router, type NextFunction, type Response } from 'express';
import { getDb, isPostgres, withTransaction } from '../db/database.ts';
import { getAuthUserByToken, requireAuth, writeAuditLog, type AuthedRequest } from '../middleware/auth.ts';
import {
  applyTrainingOp, canManageTraining, seedTrainingState, TrainingError,
  type TrainingOp, type TrainingState
} from '../services/trainingService.ts';

/**
 * Training mode routes (وضع التدريب).
 * The ONLY table written here is training_workspaces (+ an audit row
 * for enable/exit/reset so the manager sees who trained when).
 * A write-guard (below) additionally blocks a trainee who is inside
 * training mode from ANY real-system write, so even a direct API call
 * cannot create a real booking/payment while training is active.
 */
export const trainingRouter = Router();

interface WorkspaceRow { id: number; user_id: number; enabled_by: number | null; status: string; state_json: string }

async function getWorkspace(userId: number, forUpdate = false): Promise<WorkspaceRow | undefined> {
  // QA 2026-12-24: concurrent training ops read-modify-wrote
  // state_json and lost each other's updates (10x pay 10 landed as
  // less). Ops now run in a transaction; Postgres also row-locks.
  const lock = forUpdate && isPostgres() ? ' FOR UPDATE' : '';
  return await getDb().prepare(`SELECT id, user_id, enabled_by, status, state_json FROM training_workspaces WHERE user_id = ?${lock}`).get(userId) as WorkspaceRow | undefined;
}

/** Target user must belong to the caller's property (cross-hotel guard). */
async function targetInProperty(userId: number, propertyId: number): Promise<boolean> {
  const row = await getDb().prepare('SELECT id FROM users WHERE id = ? AND property_id = ?')
    .get(userId, propertyId) as { id: number } | undefined;
  return Boolean(row);
}
function parseState(row: WorkspaceRow): TrainingState {
  try {
    const s = JSON.parse(row.state_json) as TrainingState;
    if (s && s.version === 1 && Array.isArray(s.rooms) && Array.isArray(s.bookings)
      && Array.isArray(s.employees) && Array.isArray(s.menu) && Array.isArray(s.ledger)
      && Array.isArray(s.log) && s.cashbox && typeof s.cashbox.balance === 'number') return s;
  } catch { /* fall through to fresh seed */ }
  return seedTrainingState();
}
function nowIso(): string { return new Date().toISOString(); }

function requireManager(req: AuthedRequest, res: Response): boolean {
  if (!req.user || !canManageTraining(req.user)) {
    res.status(403).json({ error: 'FORBIDDEN', message: 'وضع التدريب بيفتحه المدير بس — اطلب من مدير الفندق يفعّله ليك' });
    return false;
  }
  return true;
}

/** Current user's training status (drives the banner + forced training screen). */
trainingRouter.get('/training/me', requireAuth, async (req: AuthedRequest, res: Response) => {
  const user = req.user!;
  const ws = await getWorkspace(user.id);
  const active = ws?.status === 'ACTIVE';
  res.json({
    active,
    canManage: canManageTraining(user),
    state: active && ws ? parseState(ws) : null
  });
});

/** Manager: every user + whether training is on for them. */
trainingRouter.get('/training/users', requireAuth, async (req: AuthedRequest, res: Response) => {
  if (!requireManager(req, res)) return;
  const rows = await getDb().prepare(
    `SELECT u.id, u.username, u.full_name, r.name_ar AS role_name_ar,
            COALESCE(t.status, 'OFF') AS training_status
     FROM users u
     JOIN roles r ON r.id = u.role_id
     LEFT JOIN training_workspaces t ON t.user_id = u.id
     WHERE u.property_id = ? AND u.is_active = true
     ORDER BY u.full_name`
  ).all(req.user!.propertyId);
  res.json({ users: rows });
});

/** Manager enables training for a user (or for himself). Fresh fake data if none. */
trainingRouter.post('/training/enable', requireAuth, async (req: AuthedRequest, res: Response) => {
  if (!requireManager(req, res)) return;
  const targetId = Number(req.body?.userId) || req.user!.id;
  const target = await getDb().prepare('SELECT id, full_name FROM users WHERE id = ? AND property_id = ? AND is_active = true')
    .get(targetId, req.user!.propertyId) as { id: number; full_name: string } | undefined;
  if (!target) { res.status(404).json({ error: 'USER_NOT_FOUND', message: 'المستخدم مش موجود' }); return; }
  const existing = await getWorkspace(targetId);
  const state = existing ? parseState(existing) : seedTrainingState();
  await withTransaction(async () => {
    const db = getDb();
    if (existing) {
      await db.prepare("UPDATE training_workspaces SET status = 'ACTIVE', property_id = ?, enabled_by = ?, state_json = ?, updated_at = ? WHERE user_id = ?")
        .run(req.user!.propertyId, req.user!.id, JSON.stringify(state), nowIso(), targetId);
    } else {
      await db.prepare('INSERT INTO training_workspaces (property_id, user_id, enabled_by, status, state_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(req.user!.propertyId, targetId, req.user!.id, 'ACTIVE', JSON.stringify(state), nowIso(), nowIso());
    }
    await writeAuditLog(db, {
      propertyId: req.user!.propertyId, userId: req.user!.id, username: req.user!.username,
      action: 'TRAINING_ENABLED', entityType: 'training', entityId: targetId,
      reason: `تفعيل وضع التدريب لـ ${target.full_name} (بيانات وهمية معزولة)`
    });
  });
  res.json({ ok: true, message: `وضع التدريب اتفتح لـ ${target.full_name} — بيانات وهمية معزولة تمامًا عن النظام الحقيقي`, state: targetId === req.user!.id ? state : undefined });
});

/** Exit training (self), or manager switches it off for someone. Data kept until reset. */
trainingRouter.post('/training/exit', requireAuth, async (req: AuthedRequest, res: Response) => {
  const targetId = Number(req.body?.userId) || req.user!.id;
  if (targetId !== req.user!.id && !requireManager(req, res)) return;
  if (targetId !== req.user!.id && !(await targetInProperty(targetId, req.user!.propertyId))) {
    res.status(404).json({ error: 'USER_NOT_FOUND', message: 'المستخدم مش موجود' }); return;
  }
  await withTransaction(async () => {
    const db = getDb();
    await db.prepare("UPDATE training_workspaces SET status = 'EXITED', updated_at = ? WHERE user_id = ?").run(nowIso(), targetId);
    await writeAuditLog(db, {
      propertyId: req.user!.propertyId, userId: req.user!.id, username: req.user!.username,
      action: 'TRAINING_EXITED', entityType: 'training', entityId: targetId,
      reason: 'الخروج من وضع التدريب والرجوع للنظام الحقيقي'
    });
  });
  res.json({ ok: true, message: 'خرجت من وضع التدريب — رجعت للنظام الحقيقي' });
});

/** Reset the fake dataset to the seed (trainee for himself, manager for anyone). */
trainingRouter.post('/training/reset', requireAuth, async (req: AuthedRequest, res: Response) => {
  const targetId = Number(req.body?.userId) || req.user!.id;
  if (targetId !== req.user!.id && !requireManager(req, res)) return;
  if (targetId !== req.user!.id && !(await targetInProperty(targetId, req.user!.propertyId))) {
    res.status(404).json({ error: 'USER_NOT_FOUND', message: 'المستخدم مش موجود' }); return;
  }
  const ws = await getWorkspace(targetId);
  if (!ws) { res.status(404).json({ error: 'TRAINING_NOT_FOUND', message: 'وضع التدريب مش مفعّل للمستخدم ده' }); return; }
  const state = seedTrainingState();
  await withTransaction(async () => {
    const db = getDb();
    await db.prepare('UPDATE training_workspaces SET state_json = ?, updated_at = ? WHERE user_id = ?')
      .run(JSON.stringify(state), nowIso(), targetId);
    await writeAuditLog(db, {
      propertyId: req.user!.propertyId, userId: req.user!.id, username: req.user!.username,
      action: 'TRAINING_RESET', entityType: 'training', entityId: targetId,
      reason: 'تصفير بيانات التدريب الوهمية والبدء من جديد'
    });
  });
  res.json({ ok: true, message: 'بيانات التدريب اتصفّرت — بداية جديدة ببيانات وهمية نظيفة', state: targetId === req.user!.id ? state : undefined });
});

/**
 * One training operation against the caller's OWN fake dataset only.
 * Read-modify-write inside one transaction (QA 2026-12-24 concurrent
 * ops lost updates); status is re-checked under the lock so an exit
 * racing an op cannot resurrect training state.
 */
trainingRouter.post('/training/op', requireAuth, async (req: AuthedRequest, res: Response) => {
  try {
    const out = await withTransaction(async () => {
      const ws = await getWorkspace(req.user!.id, true);
      if (!ws || ws.status !== 'ACTIVE') return null;
      const state = parseState(ws);
      const message = applyTrainingOp(state, (req.body || {}) as TrainingOp);
      await getDb().prepare('UPDATE training_workspaces SET state_json = ?, updated_at = ? WHERE user_id = ?')
        .run(JSON.stringify(state), nowIso(), req.user!.id);
      return { message, state };
    });
    if (!out) {
      res.status(403).json({ error: 'TRAINING_NOT_ACTIVE', message: 'وضع التدريب مش مفعّل ليك — المدير يفعّله الأول' });
      return;
    }
    res.json({ ok: true, message: out.message, state: out.state });
  } catch (e) {
    if (e instanceof TrainingError) { res.status(e.status).json({ error: 'TRAINING_OP_REJECTED', message: e.message }); return; }
    throw e;
  }
});

/**
 * Write-guard: while training is ACTIVE for a user, every real-system
 * write (POST/PUT/PATCH/DELETE outside /training, /auth) is refused.
 * Reads stay open (the UI hides them behind the training screen), and
 * unauthenticated/secret-based calls (cron, device sync) pass through
 * to their own auth — they carry no user Bearer token.
 */
export async function trainingWriteGuard(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const p = req.path || '';
    // Exports/downloads are GETs but exfiltrate real data (official
    // guest register, backups, reports) — blocked while training too.
    // QA 2026-12-25: /reports/:tab/csv and the official guest
    // register slipped past the old regex (no 'export' in the path).
    const isExport = /export|download|guest-register\/export|\/csv$|\.csv$|\.xlsx$/.test(p); // view stays per 2026-12-24 matrix; trainee-read policy is Muhammad's pending decision
    if ((req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') && !isExport) return next();
    if (p === '/training' || p.startsWith('/training/') || p.startsWith('/auth/')) return next();
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) return next();
    const user = await getAuthUserByToken(getDb(), header.slice(7).trim());
    if (!user) return next(); // requireAuth downstream will refuse
    const ws = await getWorkspace(user.id);
    if (ws?.status === 'ACTIVE') {
      res.status(403).json({
        error: 'TRAINING_MODE_ACTIVE',
        message: 'إنت في وضع التدريب — البيانات وهمية، وأي عملية حقيقية مقفولة لحد ما تخرج من التدريب'
      });
      return;
    }
    next();
  } catch {
    // QA 2026-12-24: fail CLOSED. The old catch called next(), so any
    // guard error silently opened real writes to a trainee. Reads are
    // unaffected (GET returns above); a write during a DB hiccup
    // would fail downstream anyway — refuse it honestly instead.
    res.status(503).json({
      error: 'TRAINING_GUARD_UNAVAILABLE',
      message: 'تعذّر التحقق من وضع التدريب دلوقتي — العملية اتوقفت احتياطيًا، حاول تاني بعد لحظات'
    });
  }
}
