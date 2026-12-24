import { Router, type Response } from 'express';
import { getDb } from '../db/database.ts';
import { storageMode } from '../db/storage.ts';
import {
  type AuthedRequest,
  requireAuth,
  requirePermission,
  writeArabicAuditLog
} from '../middleware/auth.ts';
import {
  BackupError,
  createBackup,
  deleteBackup,
  drillRestore,
  getBackupRow,
  getBackupSettings,
  listBackups,
  loadBackupSnapshot,
  restoreSnapshotToLive,
  verifyBackup,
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
function requireManagerRole(req: AuthedRequest, res: Response): boolean {
  if (!MANAGER_ROLES.includes(req.user!.roleCode)) {
    res.status(403).json({
      error: 'FORBIDDEN',
      message: 'العملية دي للمدير فقط (تنزيل/حذف النسخ الاحتياطية وإعداداتها) — ليس لديك صلاحية تنفيذها.'
    });
    return false;
  }
  return true;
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
  if (!requireManagerRole(req, res)) return;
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
  if (!requireManagerRole(req, res)) return;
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
  try {
    // Manager-only, explicitly — even if admin.settings is ever
    // granted to another role from the roles screen, overwriting
    // live data stays with the two manager roles.
    if (!MANAGER_ROLES.includes(req.user!.roleCode)) {
      res.status(403).json({
        error: 'FORBIDDEN',
        message: 'الاستعادة على البيانات الحية للمدير فقط — ليس لديك صلاحية تنفيذها.'
      });
      return;
    }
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
    // Validate + drill BEFORE touching live data.
    const snapshot = await loadBackupSnapshot(db, row);
    const drill = drillRestore(snapshot);
    if (!drill.ok) {
      res.status(422).json({
        error: 'BACKUP_VERIFY_FAILED',
        message: 'تجربة استعادة هذه النسخة لم تطابق الأعداد — تم إيقاف الاستعادة ولم يتغير أي شيء.'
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
    const result = await restoreSnapshotToLive(db, snapshot);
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

backupRouter.delete('/admin/backups/:id', ...guard, async (req: AuthedRequest, res) => {
  if (!requireManagerRole(req, res)) return;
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
