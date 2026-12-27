import { Router, type NextFunction, type Request, type Response } from 'express';
import { getDb } from '../db/database.ts';
import { storageMode } from '../db/storage.ts';
import {
  type AuthedRequest,
  getAuthUserByToken,
  requireAuth,
  requirePermission,
  writeArabicAuditLog
} from '../middleware/auth.ts';
import {
  BackupError,
  buildRestorePlan,
  createBackup,
  currentSnapshotRowCount,
  deleteBackup,
  drillRestore,
  getBackupRow,
  getBackupSettings,
  listBackups,
  loadBackupSnapshot,
  restoreInProgress,
  restoreSnapshotToLive,
  verifyBackup,
  withCrossInstanceRestoreGate,
  withRestoreLock,
  type BackupRow
} from '../services/backupService.ts';
import { setSetting } from '../services/fxService.ts';

/**
 * Automatic backup + tested restore API (migration 068).
 *
 * Replaces the old SQLite-only /admin/backups stub that returned
 * 501 on Postgres. Every endpoint needs admin.settings (held only
 * by SYSTEM_ADMIN + HOTEL_MANAGER in the seed); live restore is
 * additionally restricted to those two manager roles explicitly,
 * needs the typed confirmation «استعادة», and always takes a
 * pre-restore safety snapshot first. All errors carry an Arabic
 * message for the UI — never a silent failure.
 */

export const backupRouter = Router();

const MANAGER_ROLES = ['SYSTEM_ADMIN', 'HOTEL_MANAGER'];
export const RESTORE_CONFIRM_TEXT = 'استعادة';

function fail(res: Response, err: unknown): void {
  if (err instanceof BackupError) {
    res.status(err.status).json({ error: err.code, message: err.message });
    return;
  }
  console.error('[backup] unexpected failure:', err instanceof Error ? err.message : err);
  res.status(500).json({
    error: 'BACKUP_FAILED',
    message: 'فشلت عملية النسخ الاحتياطي — لم يتغير أي شيء. أعد المحاولة، وإن تكرر الخطأ راجع سجل الخادم.'
  });
}

function publicRow(row: BackupRow) {
  return {
    id: row.id,
    fileName: row.file_name,
    sizeBytes: Number(row.size_bytes || 0),
    createdBy: row.created_by,
    notes: row.notes || '',
    createdAt: row.created_at,
    kind: row.kind,
    status: row.status,
    storageKind: row.storage_kind,
    checksum: row.checksum,
    tableCount: Number(row.table_count || 0),
    rowCount: Number(row.row_count || 0),
    cairoDate: row.cairo_date,
    verifiedAt: row.verified_at,
    verifyDetail: row.verify_detail
  };
}

const guard = [requireAuth, requirePermission('admin.settings')];

/**
 * QA 2026-12-24: admin.settings alone is not enough for the dangerous
 * ends — a permission holder who is not a manager could download the
 * full snapshot (password hashes inside), DELETE every safety copy,
 * or switch auto-backup off. Those stay with the two manager roles,
 * same as live restore. List/create/drill keep the permission.
 */
async function requireManagerRole(req: AuthedRequest, res: Response): Promise<boolean> {
  if (!MANAGER_ROLES.includes(req.user!.roleCode)) {
    res.status(403).json({
      error: 'FORBIDDEN',
      message: 'العملية دي للمدير فقط (تنزيل/حذف النسخ الاحتياطية وإعداداتها) — ليس لديك صلاحية تنفيذها.'
    });
    return false;
  }
  // QA 2026-12-26: a snapshot is a WHOLE-DATABASE disaster-recovery
  // file (every property in the DB). With more than one active
  // hotel, one hotel's manager must not download (password hashes
  // of every hotel) or restore (wipes every hotel) — those ends
  // become SYSTEM_ADMIN-only. Single-hotel installs unchanged.
  if (req.user!.roleCode !== 'SYSTEM_ADMIN') {
    const db = getDb();
    const row = (await db
      .prepare('SELECT COUNT(*) AS c FROM properties WHERE is_active = ?')
      .get(true)) as { c: number };
    if (Number(row?.c || 0) > 1) {
      res.status(403).json({
        error: 'FORBIDDEN_MULTI_PROPERTY',
        message: 'النسخة الاحتياطية تشمل كل الفنادق في قاعدة البيانات — تنزيلها أو استعادتها أو حذفها لمدير النظام فقط عند وجود أكثر من فندق.'
      });
      return false;
    }
  }
  return true;
}

/**
 * Write gate while a live restore runs (QA 2026-12-26): other
 * mutations get an Arabic 503 instead of being acknowledged and
 * then wiped by the restore (absent even from the pre-restore
 * safety copy). Reads and the restore itself pass.
 */
export function restoreWriteGate(req: Request, res: Response, next: NextFunction): void {
  if (
    restoreInProgress() &&
    !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
    !/^\/admin\/backups\/\d+\/restore$/.test(req.path)
  ) {
    res.status(503).json({
      error: 'RESTORE_IN_PROGRESS',
      message: 'جارية استعادة نسخة احتياطية على البيانات الحية الآن — لم يتم الحفظ. أعد المحاولة بعد دقيقة.'
    });
    return;
  }
  next();
}

backupRouter.get('/admin/backups', ...guard, async (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const pid = req.user!.propertyId;
    const page = Number(req.query.page || 1);
    const pageSize = Number(req.query.pageSize || 10);
    const list = await listBackups(db, pid, page, pageSize);
    const settings = await getBackupSettings(db, pid);
    const lastAuto = (await db
      .prepare(
        `SELECT * FROM backups WHERE property_id = ? AND kind = 'auto' ORDER BY id DESC LIMIT 1`
      )
      .get(pid)) as BackupRow | undefined;
    res.json({
      backups: list.backups.map(publicRow),
      total: list.total,
      page: list.page,
      pageSize: list.pageSize,
      settings,
      storageMode: storageMode(),
      lastAuto: lastAuto ? publicRow(lastAuto) : null
    });
  } catch (err) {
    fail(res, err);
  }
});

backupRouter.post('/admin/backups', ...guard, async (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const pid = req.user!.propertyId;
    const created = await createBackup(db, {
      propertyId: pid,
      kind: 'manual',
      createdBy: req.user!.id,
      notes: typeof req.body?.notes === 'string' ? req.body.notes.slice(0, 200) : undefined
    });
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'BACKUP_CREATED',
      entityType: 'backup',
      entityId: created.row.id,
      messageAr: `إنشاء نسخة احتياطية يدوية (${created.row.table_count} جدول، ${created.row.row_count} صف) — استعادة مجربة بنجاح`
    });
    res.status(201).json({
      backup: publicRow(created.row),
      drill: {
        ok: created.drill.ok,
        tableCount: created.drill.tableCount,
        totalExpected: created.drill.totalExpected,
        totalActual: created.drill.totalActual
      },
      storageWarningAr: created.storageWarningAr,
      message: 'تم إنشاء النسخة الاحتياطية وتجربة استعادتها بنجاح — الأعداد مطابقة.'
    });
  } catch (err) {
    fail(res, err);
  }
});

backupRouter.put('/admin/backups/settings', ...guard, async (req: AuthedRequest, res) => {
  if (!(await requireManagerRole(req, res))) return;
  try {
    const db = getDb();
    const pid = req.user!.propertyId;
    const { autoEnabled, retentionCount, dailyHourCairo } = req.body || {};
    if (autoEnabled !== undefined && typeof autoEnabled !== 'boolean') {
      res.status(400).json({ error: 'INVALID_SETTING', message: 'قيمة تشغيل النسخ التلقائي غير صالحة.' });
      return;
    }
    if (
      retentionCount !== undefined &&
      (!Number.isFinite(Number(retentionCount)) || Number(retentionCount) < 1 || Number(retentionCount) > 365)
    ) {
      res.status(400).json({ error: 'INVALID_SETTING', message: 'عدد النسخ المحفوظة يجب أن يكون بين 1 و365.' });
      return;
    }
    if (
      dailyHourCairo !== undefined &&
      (!Number.isFinite(Number(dailyHourCairo)) || Number(dailyHourCairo) < 0 || Number(dailyHourCairo) > 23)
    ) {
      res.status(400).json({ error: 'INVALID_SETTING', message: 'ساعة النسخ اليومي يجب أن تكون بين 0 و23 (بتوقيت القاهرة).' });
      return;
    }
    if (autoEnabled !== undefined) {
      await setSetting(db, pid, 'backup_auto_enabled', autoEnabled ? '1' : '0', req.user!.id);
    }
    if (retentionCount !== undefined) {
      await setSetting(db, pid, 'backup_retention_count', String(Math.round(Number(retentionCount))), req.user!.id);
    }
    if (dailyHourCairo !== undefined) {
      await setSetting(db, pid, 'backup_daily_hour', String(Math.round(Number(dailyHourCairo))), req.user!.id);
    }
    const settings = await getBackupSettings(db, pid);
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'BACKUP_SETTINGS_UPDATED',
      entityType: 'backup_settings',
      entityId: pid,
      messageAr: `تعديل إعدادات النسخ الاحتياطي: تلقائي ${settings.autoEnabled ? 'مفعّل' : 'متوقف'}، الاحتفاظ بـ ${settings.retentionCount} نسخة، الساعة ${settings.dailyHourCairo}:00 بتوقيت القاهرة`
    });
    res.json({ settings, message: 'تم حفظ إعدادات النسخ الاحتياطي.' });
  } catch (err) {
    fail(res, err);
  }
});

backupRouter.get('/admin/backups/:id/download', ...guard, async (req: AuthedRequest, res) => {
  if (!(await requireManagerRole(req, res))) return;
  try {
    const db = getDb();
    const pid = req.user!.propertyId;
    const row = await getBackupRow(db, pid, Number(req.params.id));
    if (!row) {
      res.status(404).json({ error: 'BACKUP_NOT_FOUND', message: 'النسخة الاحتياطية غير موجودة.' });
      return;
    }
    // Validate before handing the file out: a corrupt snapshot is
    // reported here, not discovered during a real emergency.
    const snapshot = await loadBackupSnapshot(db, row);
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'BACKUP_DOWNLOADED',
      entityType: 'backup',
      entityId: row.id,
      messageAr: `تنزيل نسخة احتياطية (${row.file_name})`
    });
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${row.file_name}"`);
    res.send(JSON.stringify(snapshot));
  } catch (err) {
    fail(res, err);
  }
});

backupRouter.post('/admin/backups/:id/drill', ...guard, async (req: AuthedRequest, res) => {
  try {
    const db = getDb();
    const pid = req.user!.propertyId;
    const { row, drill } = await verifyBackup(db, pid, Number(req.params.id));
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'BACKUP_DRILL',
      entityType: 'backup',
      entityId: row.id,
      messageAr: drill.ok
        ? `تجربة استعادة ناجحة: ${drill.tableCount} جدول، ${drill.totalActual}/${drill.totalExpected} صف مطابق`
        : `تجربة استعادة فاشلة: جداول غير مطابقة ${drill.mismatches.map((m) => m.table).join(', ')}`
    });
    res.json({
      backup: publicRow(row),
      drill: {
        ok: drill.ok,
        tableCount: drill.tableCount,
        totalExpected: drill.totalExpected,
        totalActual: drill.totalActual,
        mismatches: drill.mismatches,
        durationMs: drill.durationMs
      },
      message: drill.ok
        ? `الاستعادة مجربة: ${drill.tableCount} جدول و${drill.totalActual} صف — كل الأعداد مطابقة للنسخة.`
        : 'تجربة الاستعادة لم تطابق الأعداد — لا تعتمد على هذه النسخة.'
    });
  } catch (err) {
    fail(res, err);
  }
});

backupRouter.post('/admin/backups/:id/restore', ...guard, async (req: AuthedRequest, res) => {
  // Serialised (QA 2026-12-26): a queued twin restore re-validates
  // its session inside the lock — the winner cleared all sessions,
  // so the twin is refused instead of silently overwriting it.
  // QA 2026-12-27: the in-process lock cannot see a second Vercel
  // instance, so the whole flow also holds the DB lease gate
  // (migration 085); a twin on another instance is refused fast
  // (409) and the session revalidation below runs only AFTER this
  // instance owns the gate.
  await withRestoreLock(async () => {
  const gated = await withCrossInstanceRestoreGate(getDb(), async () => {
  try {
    const stillValid = req.sessionToken
      ? await getAuthUserByToken(getDb(), req.sessionToken)
      : null;
    if (!stillValid || stillValid.id !== req.user!.id) {
      res.status(401).json({
        error: 'SESSION_EXPIRED',
        message: 'انتهت الجلسة (ربما تمت استعادة أخرى قبل لحظات) — سجّل الدخول من جديد ولم يتغير أي شيء من هذه المحاولة.'
      });
      return;
    }
    // Kill-switch (QA 2026-12-26): a test/dev server pointed at a
    // live DATABASE_URL by misconfiguration can be fenced with
    // KELANY_RESTORE_DISABLED=1 — backup/drill/download still work.
    if (process.env.KELANY_RESTORE_DISABLED === '1') {
      res.status(403).json({
        error: 'RESTORE_DISABLED',
        message: 'الاستعادة على البيانات الحية معطّلة على هذا الخادم (KELANY_RESTORE_DISABLED) — لم يتغير أي شيء.'
      });
      return;
    }
    // Manager-only, explicitly — even if admin.settings is ever
    // granted to another role from the roles screen, overwriting
    // live data stays with the two manager roles (and, with more
    // than one hotel in the DB, SYSTEM_ADMIN only — see above).
    if (!(await requireManagerRole(req, res))) return;
    if (String(req.body?.confirmText || '').trim() !== RESTORE_CONFIRM_TEXT) {
      res.status(400).json({
        error: 'CONFIRM_REQUIRED',
        message: `للتأكيد اكتب كلمة «${RESTORE_CONFIRM_TEXT}» بالضبط — لم يتغير أي شيء.`
      });
      return;
    }
    const db = getDb();
    const pid = req.user!.propertyId;
    const row = await getBackupRow(db, pid, Number(req.params.id));
    if (!row) {
      res.status(404).json({ error: 'BACKUP_NOT_FOUND', message: 'النسخة الاحتياطية غير موجودة.' });
      return;
    }
    // Validate + drill + pre-flight BEFORE touching live data or
    // burning a pre-restore snapshot (identity, core tables,
    // required columns — QA 2026-12-26).
    const snapshot = await loadBackupSnapshot(db, row);
    const drill = drillRestore(snapshot);
    if (!drill.ok) {
      res.status(422).json({
        error: 'BACKUP_VERIFY_FAILED',
        message: 'تجربة استعادة هذه النسخة لم تطابق الأعداد — تم إيقاف الاستعادة ولم يتغير أي شيء.'
      });
      return;
    }
    const property = (await db
      .prepare('SELECT code FROM properties WHERE id = ?')
      .get(pid)) as { code: string } | undefined;
    const guardOpts = { expectedPropertyId: pid, expectedPropertyCode: property?.code };
    await buildRestorePlan(db, snapshot, guardOpts);
    // Stale-restore acknowledgement (QA 2026-12-26): restoring a
    // snapshot older than a day over newer live data needs an
    // explicit overwrite acknowledgement, with the numbers shown.
    const createdAtMs = Date.parse(String(row.created_at).replace(' ', 'T') + (String(row.created_at).includes('T') ? '' : 'Z'));
    const ageMs = Number.isFinite(createdAtMs) ? Date.now() - createdAtMs : 0;
    if (ageMs > 24 * 60 * 60 * 1000 && req.body?.acknowledgeOverwrite !== true) {
      const currentRows = await currentSnapshotRowCount(db);
      res.status(409).json({
        error: 'BACKUP_STALE_CONFIRM',
        message:
          `هذه النسخة أقدم من يوم (بتاريخ ${row.created_at}) والبيانات الحية أحدث منها — الاستعادة ستستبدل الحالية كلها ` +
          `(${currentRows} صف حالي مقابل ${snapshot.rowCount} صف في النسخة) وسيضيع كل ما أُدخل بعدها من البيانات الحية ` +
          '(ستُحفظ نسخة أمان قبلها). لو متأكد، أكّد الاستبدال صراحة ثم أعد المحاولة.',
        snapshotRows: snapshot.rowCount,
        currentRows,
        snapshotCreatedAt: row.created_at
      });
      return;
    }
    // Safety snapshot of CURRENT data first — the restore itself is
    // reversible from the «قبل الاستعادة» copy.
    const preRestore = await createBackup(db, {
      propertyId: pid,
      kind: 'pre-restore',
      createdBy: req.user!.id,
      notes: `نسخة أمان قبل استعادة النسخة رقم ${row.id} (${row.file_name})`
    });
    const result = await restoreSnapshotToLive(db, snapshot, guardOpts);
    // Audit AFTER restore (audit_logs itself was just overwritten by
    // the snapshot — this row is the record of the restore event).
    // QA 2026-12-24: if this write fails the restore has still
    // COMMITTED — reporting a generic 500 «لم يتغير أي شيء» would be
    // a lie. Warn in the response instead.
    let auditWarningAr: string | null = null;
    try {
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'BACKUP_RESTORED',
      entityType: 'backup',
      entityId: row.id,
      messageAr: `استعادة النسخة الاحتياطية رقم ${row.id} على البيانات الحية: ${result.restoredTables} جدول، ${result.restoredRows} صف. نسخة الأمان قبل الاستعادة رقم ${preRestore.row.id}.`
    });
    } catch {
      auditWarningAr = 'تنبيه: الاستعادة تمت فعلًا لكن كتابة سجل التدقيق فشلت — وثّقها يدويًا.';
    }
    res.json({
      auditWarningAr,
      restored: result,
      preRestoreBackupId: preRestore.row.id,
      message:
        `تمت الاستعادة: ${result.restoredTables} جدول و${result.restoredRows} صف. ` +
        (result.missingTablesCleared.length
          ? `جداول أحدث من النسخة تم تفريغها (${result.missingTablesCleared.join(', ')}). `
          : '') +
        (result.skippedTables.length
          ? `جداول في النسخة غير موجودة حاليًا تم تخطيها (${result.skippedTables.join(', ')}). `
          : '') +
        `حُفظت نسخة أمان من البيانات السابقة (رقم ${preRestore.row.id}) لو احتجت ترجع. ` +
        'تم تسجيل خروج كل المستخدمين — سجّل الدخول من جديد.'
    });
  } catch (err) {
    fail(res, err);
  }
  });
  if (!gated.acquired) {
    res.status(409).json({
      error: 'RESTORE_IN_PROGRESS',
      message: 'جارية استعادة نسخة احتياطية على خادم آخر الآن — لم يتم أي شيء من هذه المحاولة. انتظر حتى تنتهي ثم سجّل الدخول وحاول من جديد.'
    });
  }
  });
});

backupRouter.delete('/admin/backups/:id', ...guard, async (req: AuthedRequest, res) => {
  if (!(await requireManagerRole(req, res))) return;
  try {
    const db = getDb();
    const pid = req.user!.propertyId;
    const row = await getBackupRow(db, pid, Number(req.params.id));
    if (!row) {
      res.status(404).json({ error: 'BACKUP_NOT_FOUND', message: 'النسخة الاحتياطية غير موجودة.' });
      return;
    }
    await deleteBackup(db, row);
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'BACKUP_DELETED',
      entityType: 'backup',
      entityId: row.id,
      messageAr: `حذف نسخة احتياطية (${row.file_name})`
    });
    res.json({ message: 'تم حذف النسخة الاحتياطية.' });
  } catch (err) {
    fail(res, err);
  }
});
