import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Db } from '../db/database.ts';
import { isPostgres, withTransaction } from '../db/database.ts';
import {
  STORAGE_BUCKETS,
  StorageError,
  deleteStoredObject,
  getStoredObject,
  putObject,
  storageMode
} from '../db/storage.ts';
import { getSetting } from './fxService.ts';

/**
 * Automatic backup + tested restore (نسخة احتياطية تلقائية واستعادة
 * مجربة) — migration 068.
 *
 * Why a JSON data snapshot instead of pg_dump / VACUUM INTO:
 * - The live deployment is Supabase Postgres on Vercel: no pg_dump
 *   binary, ephemeral filesystem, and the old endpoint honestly
 *   returned 501 there — meaning NO backup existed in production.
 * - One dialect-neutral snapshot format works on Postgres AND local
 *   SQLite, can be downloaded and inspected, and restores across
 *   backends (the pg adapter already normalises booleans to 0/1 and
 *   jsonb/timestamps to text, exactly like SQLite returns them).
 *
 * Where the snapshot bytes live (never silently lost):
 * 1. Supabase Storage private bucket `backups` when configured
 *    (storage.ts) — survives losing the database itself. The bucket
 *    must be created once (Private) in the Supabase dashboard.
 * 2. Local disk under the uploads dir in local mode (PC / dev).
 * 3. FALLBACK: the `backup_payloads` table when object storage is
 *    not configured / the bucket is missing. The backup still
 *    exists, downloads and restores — but it lives inside the same
 *    database, so the UI labels it «داخل قاعدة البيانات» and tells
 *    the manager to create the bucket + download a copy. Honest
 *    degradation, never a pretend success.
 *
 * Safety rules:
 * - Every snapshot carries a SHA-256 checksum over its tables
 *   payload; a corrupted/tampered file is rejected before restore.
 * - A restore DRILL restores the snapshot into a throwaway in-memory
 *   test copy and proves per-table row counts (and content hashes)
 *   match. Every created backup is drilled immediately, so
 *   `verified_at` is a recorded fact.
 * - Live restore is manager-only (route layer), needs a typed
 *   confirmation, and ALWAYS takes a `pre-restore` snapshot of the
 *   current data first — a bad restore is itself reversible.
 * - `user_sessions` is never snapshotted (tokens must not travel in
 *   a backup file) and is cleared by a live restore (everyone logs
 *   in again). `backups`/`backup_payloads` are excluded so a
 *   restore never deletes the backup list or the pre-restore copy.
 * - The file contains password HASHES (needed to restore logins) —
 *   treat it as sensitive: manager-only download, private bucket.
 *   Uploaded files (ID scans, receipts, room photos) live in object
 *   storage and are NOT inside the snapshot; their DB rows are.
 */

export const BACKUP_FORMAT = 'kelany-backup';
export const BACKUP_VERSION = 1;

/** Tables never included in a snapshot (see header). */
export const BACKUP_EXCLUDED_TABLES = ['backups', 'backup_payloads', 'user_sessions'] as const;

export type BackupKind = 'manual' | 'auto' | 'pre-restore';

export class BackupError extends Error {
  code: string;
  status: number;
  constructor(code: string, messageAr: string, status = 400) {
    super(messageAr);
    this.code = code;
    this.status = status;
  }
}

export interface BackupTableSnapshot {
  columns: string[];
  rows: unknown[][];
}

export interface BackupSnapshot {
  format: typeof BACKUP_FORMAT;
  version: number;
  createdAt: string;
  propertyId: number;
  dialect: 'postgres' | 'sqlite';
  excludedTables: string[];
  tableCount: number;
  rowCount: number;
  counts: Record<string, number>;
  tables: Record<string, BackupTableSnapshot>;
  checksum: string;
}

export interface BackupSettings {
  autoEnabled: boolean;
  retentionCount: number;
  dailyHourCairo: number;
}

export const BACKUP_DEFAULTS: BackupSettings = {
  autoEnabled: true,
  retentionCount: 14,
  dailyHourCairo: 3
};

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;
function assertIdent(name: string): string {
  if (!IDENT_RE.test(name)) {
    throw new BackupError('BACKUP_BAD_TABLE', `اسم جدول غير صالح في النسخة الاحتياطية: ${name}`);
  }
  return name;
}

/* ------------------------------------------------------------------ */
/* Cairo clock (same wall-clock rule as cronService)                   */
/* ------------------------------------------------------------------ */

export function cairoDateAndHour(now: Date): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')) % 24
  };
}

/* ------------------------------------------------------------------ */
/* Schema introspection (both dialects)                                */
/* ------------------------------------------------------------------ */

export interface TableSchema {
  name: string;
  columns: string[];
  booleanColumns: Set<string>;
  /** Columns backed by a sequence/identity (Postgres reset on restore). */
  sequenceColumns: string[];
}

export async function introspectSchema(db: Db): Promise<Map<string, TableSchema>> {
  const out = new Map<string, TableSchema>();
  if (isPostgres()) {
    const rows = (await db
      .prepare(
        `SELECT table_name, column_name, data_type, is_identity, column_default
         FROM information_schema.columns
         WHERE table_schema = 'public'
         ORDER BY table_name, ordinal_position`
      )
      .all()) as Array<{
      table_name: string;
      column_name: string;
      data_type: string;
      is_identity: string;
      column_default: string | null;
    }>;
    for (const r of rows) {
      if (!IDENT_RE.test(r.table_name) || !IDENT_RE.test(r.column_name)) continue;
      let t = out.get(r.table_name);
      if (!t) {
        t = { name: r.table_name, columns: [], booleanColumns: new Set(), sequenceColumns: [] };
        out.set(r.table_name, t);
      }
      t.columns.push(r.column_name);
      if (r.data_type === 'boolean') t.booleanColumns.add(r.column_name);
      if (r.is_identity === 'YES' || (r.column_default || '').includes('nextval')) {
        t.sequenceColumns.push(r.column_name);
      }
    }
    return out;
  }
  const tables = (await db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
    )
    .all()) as Array<{ name: string }>;
  for (const { name } of tables) {
    if (!IDENT_RE.test(name)) continue;
    const cols = (await db.prepare(`PRAGMA table_info(${name})`).all()) as Array<{
      name: string;
      type: string;
    }>;
    const t: TableSchema = {
      name,
      columns: [],
      booleanColumns: new Set(),
      sequenceColumns: []
    };
    for (const c of cols) {
      if (!IDENT_RE.test(c.name)) continue;
      t.columns.push(c.name);
      if (/bool/i.test(c.type || '')) t.booleanColumns.add(c.name);
    }
    out.set(name, t);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Snapshot export / validation                                        */
/* ------------------------------------------------------------------ */

function normalizeValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return Number(v);
  if (v instanceof Date) return v.toISOString();
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
    return { __b64: Buffer.from(v as Uint8Array).toString('base64') };
  }
  return v;
}

export function snapshotChecksum(tables: Record<string, BackupTableSnapshot>): string {
  return createHash('sha256').update(JSON.stringify(tables)).digest('hex');
}

export async function exportSnapshot(
  db: Db,
  propertyId: number,
  now: Date = new Date()
): Promise<BackupSnapshot> {
  const schema = await introspectSchema(db);
  const tables: Record<string, BackupTableSnapshot> = {};
  const counts: Record<string, number> = {};
  let rowCount = 0;
  for (const name of [...schema.keys()].sort()) {
    if ((BACKUP_EXCLUDED_TABLES as readonly string[]).includes(name)) continue;
    const t = schema.get(name)!;
    const orderBy = t.columns.includes('id') ? ' ORDER BY id' : '';
    const rows = (await db
      .prepare(`SELECT ${t.columns.map((c) => `"${c}"`).join(', ')} FROM "${name}"${orderBy}`)
      .all()) as Array<Record<string, unknown>>;
    tables[name] = {
      columns: t.columns,
      rows: rows.map((r) => t.columns.map((c) => normalizeValue(r[c])))
    };
    counts[name] = rows.length;
    rowCount += rows.length;
  }
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: now.toISOString(),
    propertyId,
    dialect: isPostgres() ? 'postgres' : 'sqlite',
    excludedTables: [...BACKUP_EXCLUDED_TABLES],
    tableCount: Object.keys(tables).length,
    rowCount,
    counts,
    tables,
    checksum: snapshotChecksum(tables)
  };
}

/**
 * Parse + fully validate a snapshot payload. Any structural damage,
 * count mismatch or checksum mismatch is a hard rejection with an
 * Arabic reason — a corrupt backup must never reach a restore.
 */
export function parseAndValidateSnapshot(payload: string | Buffer): BackupSnapshot {
  let obj: any;
  try {
    obj = JSON.parse(Buffer.isBuffer(payload) ? payload.toString('utf8') : payload);
  } catch {
    throw new BackupError(
      'BACKUP_CORRUPT',
      'النسخة الاحتياطية تالفة: الملف ليس JSON صالحًا — تم رفضها ولم يتغير أي شيء.'
    );
  }
  const bad = (why: string) =>
    new BackupError('BACKUP_CORRUPT', `النسخة الاحتياطية تالفة أو معدّلة (${why}) — تم رفضها ولم يتغير أي شيء.`);
  if (!obj || typeof obj !== 'object') throw bad('بنية غير صالحة');
  if (obj.format !== BACKUP_FORMAT) throw bad('ليست نسخة كيلاني');
  if (obj.version !== BACKUP_VERSION) {
    throw new BackupError(
      'BACKUP_VERSION',
      `إصدار النسخة الاحتياطية (${obj.version}) غير مدعوم في هذا الإصدار من كيلاني — لم يتغير أي شيء.`
    );
  }
  if (!obj.tables || typeof obj.tables !== 'object' || Array.isArray(obj.tables)) throw bad('لا جداول');
  if (typeof obj.checksum !== 'string' || !obj.checksum) throw bad('لا بصمة تحقق');
  let rowCount = 0;
  for (const [name, t] of Object.entries<any>(obj.tables)) {
    if (!IDENT_RE.test(name)) throw bad(`اسم جدول غير صالح: ${name}`);
    if (!t || !Array.isArray(t.columns) || !Array.isArray(t.rows)) throw bad(`جدول ${name} ناقص`);
    for (const c of t.columns) if (!IDENT_RE.test(String(c))) throw bad(`عمود غير صالح في ${name}`);
    for (const row of t.rows) {
      if (!Array.isArray(row) || row.length !== t.columns.length) throw bad(`صف ناقص في جدول ${name}`);
    }
    if (obj.counts && obj.counts[name] !== t.rows.length) {
      throw bad(`عدد صفوف ${name} لا يطابق المسجل`);
    }
    rowCount += t.rows.length;
  }
  if (obj.rowCount !== undefined && obj.rowCount !== rowCount) throw bad('إجمالي الصفوف لا يطابق');
  if (snapshotChecksum(obj.tables) !== obj.checksum) throw bad('بصمة التحقق لا تطابق المحتوى');
  return obj as BackupSnapshot;
}

/* ------------------------------------------------------------------ */
/* Restore drill — into a throwaway TEST copy, counts must match       */
/* ------------------------------------------------------------------ */

export interface DrillTableResult {
  table: string;
  expected: number;
  actual: number;
  contentMatch: boolean;
  ok: boolean;
}

export interface DrillResult {
  ok: boolean;
  tableCount: number;
  totalExpected: number;
  totalActual: number;
  mismatches: DrillTableResult[];
  tables: DrillTableResult[];
  durationMs: number;
}

function drillCell(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function rowsContentHash(rows: unknown[][]): string {
  const h = createHash('sha256');
  for (const row of rows) h.update(JSON.stringify(row.map(drillCell)));
  return h.digest('hex');
}

/**
 * Restore the snapshot into an isolated in-memory SQLite test copy
 * (all-TEXT columns: the drill proves completeness — every table,
 * every row, exact content — without touching live data or needing
 * the live schema), then read it back and compare counts + content
 * hash per table. This is the «استعادة مجربة» proof.
 */
export function drillRestore(snapshot: BackupSnapshot): DrillResult {
  const started = Date.now();
  const test = new DatabaseSync(':memory:');
  try {
    test.exec('BEGIN');
    for (const [name, t] of Object.entries(snapshot.tables)) {
      assertIdent(name);
      const cols = t.columns.map((c) => `"${assertIdent(c)}" TEXT`).join(', ');
      test.exec(`CREATE TABLE "${name}" (${cols})`);
      if (t.rows.length === 0) continue;
      const stmt = test.prepare(
        `INSERT INTO "${name}" (${t.columns.map((c) => `"${c}"`).join(', ')}) VALUES (${t.columns.map(() => '?').join(', ')})`
      );
      for (const row of t.rows) stmt.run(...(row.map(drillCell) as any[]));
    }
    test.exec('COMMIT');

    const tables: DrillTableResult[] = [];
    let totalExpected = 0;
    let totalActual = 0;
    for (const [name, t] of Object.entries(snapshot.tables)) {
      const back = test
        .prepare(`SELECT ${t.columns.map((c) => `"${c}"`).join(', ')} FROM "${name}"`)
        .all() as Array<Record<string, unknown>>;
      const backRows = back.map((r) => t.columns.map((c) => r[c]));
      const contentMatch = rowsContentHash(backRows) === rowsContentHash(t.rows);
      const ok = back.length === t.rows.length && contentMatch;
      tables.push({ table: name, expected: t.rows.length, actual: back.length, contentMatch, ok });
      totalExpected += t.rows.length;
      totalActual += back.length;
    }
    const mismatches = tables.filter((t) => !t.ok);
    return {
      ok: mismatches.length === 0 && totalExpected === totalActual,
      tableCount: tables.length,
      totalExpected,
      totalActual,
      mismatches,
      tables,
      durationMs: Date.now() - started
    };
  } finally {
    test.close();
  }
}

/* ------------------------------------------------------------------ */
/* Live restore (manager-only at the route layer)                      */
/* ------------------------------------------------------------------ */

export interface LiveRestoreResult {
  restoredTables: number;
  restoredRows: number;
  skippedTables: string[];
  perTable: Record<string, number>;
}

function bindValue(v: unknown, isBooleanColumn: boolean, targetPostgres: boolean): unknown {
  if (v === null || v === undefined) return null;
  if (v && typeof v === 'object' && '__b64' in (v as any)) {
    return Buffer.from(String((v as any).__b64), 'base64');
  }
  if (isBooleanColumn && targetPostgres) {
    // DB rule: JS booleans for Postgres boolean columns, never 0/1.
    return v === true || v === 1 || v === '1' || v === 't' || v === 'true';
  }
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
}

/**
 * Overwrite live data with the snapshot, in ONE transaction: any
 * failure rolls everything back. FK enforcement is suspended inside
 * the transaction only (SQLite pragma outside the tx; Postgres
 * DISABLE TRIGGER ALL on owned tables, re-enabled before commit —
 * transactional DDL, so a rollback also restores the triggers).
 * Columns are intersected with the live schema, so an older
 * snapshot restores into a newer schema (new columns take their
 * defaults) and unknown tables are reported, never invented.
 */
export async function restoreSnapshotToLive(
  db: Db,
  snapshot: BackupSnapshot
): Promise<LiveRestoreResult> {
  const targetPostgres = isPostgres();
  const schema = await introspectSchema(db);
  const skippedTables: string[] = [];
  const plan: Array<{ name: string; columns: string[]; rows: unknown[][]; schema: TableSchema }> = [];
  for (const [name, t] of Object.entries(snapshot.tables)) {
    if ((BACKUP_EXCLUDED_TABLES as readonly string[]).includes(name)) continue;
    const live = schema.get(name);
    if (!live) {
      skippedTables.push(name);
      continue;
    }
    const keepIdx = t.columns
      .map((c, i) => (live.columns.includes(c) ? i : -1))
      .filter((i) => i >= 0);
    plan.push({
      name,
      columns: keepIdx.map((i) => t.columns[i]),
      rows: t.rows.map((r) => keepIdx.map((i) => r[i])),
      schema: live
    });
  }

  const run = async (): Promise<LiveRestoreResult> => {
    // NOTE: db.exec() on the pg adapter runs on a pool connection,
    // OUTSIDE the transaction — so every statement here goes through
    // prepare(), which uses the transaction client.
    if (targetPostgres) {
      for (const p of plan) await db.prepare(`ALTER TABLE "${p.name}" DISABLE TRIGGER ALL`).run();
      if (schema.has('user_sessions')) {
        await db.prepare(`ALTER TABLE "user_sessions" DISABLE TRIGGER ALL`).run();
      }
    }
    try {
      const perTable: Record<string, number> = {};
      let restoredRows = 0;
      for (const p of plan) {
        await db.prepare(`DELETE FROM "${p.name}"`).run();
      }
      // Sessions never travel in a backup; clear them so nobody
      // keeps a token minted against the pre-restore data.
      if (schema.has('user_sessions')) await db.prepare(`DELETE FROM "user_sessions"`).run();
      for (const p of plan) {
        const CHUNK = 200;
        for (let i = 0; i < p.rows.length; i += CHUNK) {
          const chunk = p.rows.slice(i, i + CHUNK);
          const placeholders = chunk
            .map(() => `(${p.columns.map(() => '?').join(', ')})`)
            .join(', ');
          const params: unknown[] = [];
          for (const row of chunk) {
            row.forEach((v, ci) => {
              params.push(bindValue(v, p.schema.booleanColumns.has(p.columns[ci]), targetPostgres));
            });
          }
          await db
            .prepare(
              `INSERT INTO "${p.name}" (${p.columns.map((c) => `"${c}"`).join(', ')}) VALUES ${placeholders} RETURNING "${p.columns[0]}"`
            )
            .run(...params);
        }
        perTable[p.name] = p.rows.length;
        restoredRows += p.rows.length;
      }
      if (targetPostgres) {
        for (const p of plan) {
          for (const col of p.schema.sequenceColumns) {
            await db
              .prepare(
                `SELECT setval(pg_get_serial_sequence('${p.name}', '${col}'), ` +
                  `COALESCE((SELECT MAX("${col}") FROM "${p.name}"), 1), ` +
                  `(SELECT MAX("${col}") IS NOT NULL FROM "${p.name}"))`
              )
              .get();
          }
        }
      }
      return { restoredTables: plan.length, restoredRows, skippedTables, perTable };
    } finally {
      if (targetPostgres) {
        for (const p of plan) await db.prepare(`ALTER TABLE "${p.name}" ENABLE TRIGGER ALL`).run();
        if (schema.has('user_sessions')) {
          await db.prepare(`ALTER TABLE "user_sessions" ENABLE TRIGGER ALL`).run();
        }
      }
    }
  };

  if (!targetPostgres) {
    // PRAGMA foreign_keys is a no-op inside a transaction — toggle
    // it outside, restore it in finally (same rule as migrations).
    await db.exec('PRAGMA foreign_keys=OFF');
    try {
      return await withTransaction(run);
    } finally {
      await db.exec('PRAGMA foreign_keys=ON');
    }
  }
  return await withTransaction(run);
}

/* ------------------------------------------------------------------ */
/* Settings (hotel_settings KV — editable, never hard-coded)           */
/* ------------------------------------------------------------------ */

export async function getBackupSettings(db: Db, propertyId: number): Promise<BackupSettings> {
  const enabled = await getSetting(db, propertyId, 'backup_auto_enabled', '1');
  const retention = Number(
    await getSetting(db, propertyId, 'backup_retention_count', String(BACKUP_DEFAULTS.retentionCount))
  );
  const hour = Number(
    await getSetting(db, propertyId, 'backup_daily_hour', String(BACKUP_DEFAULTS.dailyHourCairo))
  );
  return {
    autoEnabled: enabled !== '0',
    retentionCount:
      Number.isFinite(retention) && retention >= 1 && retention <= 365
        ? Math.round(retention)
        : BACKUP_DEFAULTS.retentionCount,
    dailyHourCairo:
      Number.isFinite(hour) && hour >= 0 && hour <= 23
        ? Math.round(hour)
        : BACKUP_DEFAULTS.dailyHourCairo
  };
}

/* ------------------------------------------------------------------ */
/* Create / list / load / prune                                        */
/* ------------------------------------------------------------------ */

export interface BackupRow {
  id: number;
  property_id: number;
  file_name: string;
  file_path: string;
  size_bytes: number;
  created_by: number | null;
  notes: string;
  created_at: string;
  kind: BackupKind;
  status: string;
  storage_kind: 'storage' | 'db' | 'file';
  storage_key: string | null;
  checksum: string | null;
  table_count: number;
  row_count: number;
  cairo_date: string | null;
  verified_at: string | null;
  verify_detail: string | null;
}

export interface CreatedBackup {
  row: BackupRow;
  drill: DrillResult;
  storageWarningAr: string | null;
  prunedIds: number[];
}

function backupFileName(kind: BackupKind, now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `kelany-backup-${stamp}-${kind}.json`;
}

export async function getBackupRow(
  db: Db,
  propertyId: number,
  id: number
): Promise<BackupRow | null> {
  const row = (await db
    .prepare('SELECT * FROM backups WHERE id = ? AND property_id = ?')
    .get(id, propertyId)) as BackupRow | undefined;
  return row ?? null;
}

export async function listBackups(
  db: Db,
  propertyId: number,
  page = 1,
  pageSize = 10
): Promise<{ backups: BackupRow[]; total: number; page: number; pageSize: number }> {
  const safePage = Math.max(1, Math.round(page) || 1);
  const safeSize = Math.min(50, Math.max(1, Math.round(pageSize) || 10));
  const totalRow = (await db
    .prepare('SELECT COUNT(*) AS cnt FROM backups WHERE property_id = ?')
    .get(propertyId)) as { cnt: number };
  const backups = (await db
    .prepare('SELECT * FROM backups WHERE property_id = ? ORDER BY id DESC LIMIT ? OFFSET ?')
    .all(propertyId, safeSize, (safePage - 1) * safeSize)) as BackupRow[];
  return { backups, total: Number(totalRow?.cnt || 0), page: safePage, pageSize: safeSize };
}

/** Load + validate the snapshot behind a metadata row. */
export async function loadBackupSnapshot(db: Db, row: BackupRow): Promise<BackupSnapshot> {
  if (row.storage_kind === 'db') {
    const p = (await db
      .prepare('SELECT payload FROM backup_payloads WHERE backup_id = ?')
      .get(row.id)) as { payload: string } | undefined;
    if (!p) {
      throw new BackupError('BACKUP_MISSING', 'محتوى النسخة الاحتياطية غير موجود — لا يمكن استعادتها.', 404);
    }
    return parseAndValidateSnapshot(p.payload);
  }
  if (row.storage_kind === 'storage' && row.storage_key) {
    const obj = await getStoredObject(row.storage_key);
    if (!obj) {
      throw new BackupError(
        'BACKUP_MISSING',
        'ملف النسخة الاحتياطية غير موجود في التخزين — لا يمكن استعادتها. أنشئ نسخة جديدة الآن.',
        404
      );
    }
    return parseAndValidateSnapshot(obj.buffer);
  }
  throw new BackupError(
    'BACKUP_LEGACY',
    'هذه نسخة قديمة بصيغة ملف قاعدة بيانات محلي قبل نظام النسخ الجديد — لا تُستعاد من هنا. أنشئ نسخة جديدة بصيغة JSON.',
    422
  );
}

export async function deleteBackup(db: Db, row: BackupRow): Promise<void> {
  await db.prepare('DELETE FROM backup_payloads WHERE backup_id = ?').run(row.id);
  await db.prepare('DELETE FROM backups WHERE id = ? AND property_id = ?').run(row.id, row.property_id);
  if (row.storage_kind === 'storage' && row.storage_key) {
    await deleteStoredObject(row.storage_key);
  }
}

/**
 * Retention: keep the newest N `auto` backups; older automatic ones
 * are deleted (bytes + metadata). Manual and pre-restore snapshots
 * are never auto-pruned — the manager deletes those explicitly.
 */
export async function pruneAutoBackups(
  db: Db,
  propertyId: number,
  keepN: number
): Promise<number[]> {
  const rows = (await db
    .prepare(
      `SELECT * FROM backups WHERE property_id = ? AND kind = 'auto' ORDER BY id DESC`
    )
    .all(propertyId)) as BackupRow[];
  const excess = rows.slice(Math.max(1, keepN));
  const pruned: number[] = [];
  for (const row of excess) {
    await deleteBackup(db, row);
    pruned.push(row.id);
  }
  return pruned;
}

export async function createBackup(
  db: Db,
  params: {
    propertyId: number;
    kind: BackupKind;
    createdBy?: number | null;
    notes?: string;
    cairoDate?: string | null;
    now?: Date;
    /** Run the restore drill immediately (default true). */
    drill?: boolean;
  }
): Promise<CreatedBackup> {
  const now = params.now ?? new Date();
  const snapshot = await exportSnapshot(db, params.propertyId, now);
  const payload = JSON.stringify(snapshot);
  const buffer = Buffer.from(payload, 'utf8');
  const fileName = backupFileName(params.kind, now);

  // 1) Object storage first (private Supabase bucket / local disk).
  // 2) Honest fallback into backup_payloads when storage is not
  //    configured or the bucket does not exist yet.
  let storageKind: 'storage' | 'db' = 'db';
  let storageKey: string | null = null;
  let storageWarningAr: string | null = null;
  try {
    storageKey = await putObject(STORAGE_BUCKETS.backups, fileName, buffer, 'application/json');
    storageKind = 'storage';
  } catch (err) {
    if (!(err instanceof StorageError)) throw err;
    storageWarningAr =
      storageMode() === 'supabase'
        ? 'النسخة محفوظة داخل قاعدة البيانات مؤقتًا لأن bucket «backups» غير موجود في Supabase Storage — أنشئه (Private) من لوحة Supabase، ونزّل نسخة على جهازك أيضًا.'
        : 'النسخة محفوظة داخل قاعدة البيانات لأن تخزين الملفات غير مهيأ على هذا الخادم — نزّل نسخة على جهازك أيضًا.';
  }

  const notes =
    params.notes ||
    (params.kind === 'auto'
      ? 'نسخة تلقائية يومية'
      : params.kind === 'pre-restore'
        ? 'نسخة أمان تلقائية قبل الاستعادة'
        : 'نسخة يدوية');

  const ins = await db
    .prepare(
      `INSERT INTO backups
         (property_id, file_name, file_path, size_bytes, created_by, notes,
          kind, status, storage_kind, storage_key, checksum, table_count, row_count, cairo_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      params.propertyId,
      fileName,
      storageKey || '',
      buffer.length,
      params.createdBy ?? null,
      notes,
      params.kind,
      storageKind,
      storageKey,
      snapshot.checksum,
      snapshot.tableCount,
      snapshot.rowCount,
      params.cairoDate ?? null
    );
  const id = Number(ins.lastInsertRowid);
  if (storageKind === 'db') {
    await db
      .prepare('INSERT INTO backup_payloads (backup_id, payload) VALUES (?, ?) RETURNING backup_id')
      .run(id, payload);
  }

  // Prove it restores before calling it a backup.
  let drill: DrillResult = {
    ok: true,
    tableCount: snapshot.tableCount,
    totalExpected: snapshot.rowCount,
    totalActual: snapshot.rowCount,
    mismatches: [],
    tables: [],
    durationMs: 0
  };
  if (params.drill !== false) {
    drill = drillRestore(snapshot);
    await db
      .prepare('UPDATE backups SET status = ?, verified_at = ?, verify_detail = ? WHERE id = ?')
      .run(
        drill.ok ? 'ready' : 'verify-failed',
        now.toISOString(),
        drill.ok
          ? `استعادة مجربة: ${drill.tableCount} جدول، ${drill.totalActual}/${drill.totalExpected} صف مطابق`
          : `فشل التحقق: ${drill.mismatches.map((m) => m.table).join(', ')}`,
        id
      );
    if (!drill.ok) {
      throw new BackupError(
        'BACKUP_VERIFY_FAILED',
        'أُنشئت النسخة لكن تجربة الاستعادة لم تطابق الأعداد — لا تعتمد عليها، وراجع السجل.',
        500
      );
    }
  }

  const settings = await getBackupSettings(db, params.propertyId);
  const prunedIds = await pruneAutoBackups(db, params.propertyId, settings.retentionCount);

  const row = await getBackupRow(db, params.propertyId, id);
  return { row: row!, drill, storageWarningAr, prunedIds };
}

/** Re-run the drill against a stored backup and record the result. */
export async function verifyBackup(
  db: Db,
  propertyId: number,
  id: number,
  now: Date = new Date()
): Promise<{ row: BackupRow; drill: DrillResult }> {
  const row = await getBackupRow(db, propertyId, id);
  if (!row) throw new BackupError('BACKUP_NOT_FOUND', 'النسخة الاحتياطية غير موجودة.', 404);
  const snapshot = await loadBackupSnapshot(db, row);
  const drill = drillRestore(snapshot);
  await db
    .prepare('UPDATE backups SET status = ?, verified_at = ?, verify_detail = ? WHERE id = ?')
    .run(
      drill.ok ? 'ready' : 'verify-failed',
      now.toISOString(),
      drill.ok
        ? `استعادة مجربة: ${drill.tableCount} جدول، ${drill.totalActual}/${drill.totalExpected} صف مطابق`
        : `فشل التحقق: ${drill.mismatches.map((m) => m.table).join(', ')}`,
      id
    );
  return { row: (await getBackupRow(db, propertyId, id))!, drill };
}

/* ------------------------------------------------------------------ */
/* Daily automatic backup (cron tick + local scheduler share this)     */
/* ------------------------------------------------------------------ */

export interface DailyBackupResult {
  created: boolean;
  reason: 'created' | 'disabled' | 'already-today' | 'before-hour';
  backupId?: number;
  cairoDate: string;
  prunedIds: number[];
  storageWarningAr?: string | null;
}

/**
 * Idempotent daily job: at most ONE `auto` backup per Africa/Cairo
 * day, only at/after the configured Cairo hour. Safe under the
 * cadence-agnostic cron tick (duplicate calls create nothing) and
 * under the local hourly scheduler.
 */
export async function runDailyAutoBackup(
  db: Db,
  propertyId: number,
  now: Date = new Date()
): Promise<DailyBackupResult> {
  const { date, hour } = cairoDateAndHour(now);
  const settings = await getBackupSettings(db, propertyId);
  if (!settings.autoEnabled) {
    return { created: false, reason: 'disabled', cairoDate: date, prunedIds: [] };
  }
  const existing = await db
    .prepare(
      `SELECT id FROM backups WHERE property_id = ? AND kind = 'auto' AND cairo_date = ? ORDER BY id DESC LIMIT 1`
    )
    .get(propertyId, date);
  if (existing) {
    return { created: false, reason: 'already-today', cairoDate: date, prunedIds: [] };
  }
  if (hour < settings.dailyHourCairo) {
    return { created: false, reason: 'before-hour', cairoDate: date, prunedIds: [] };
  }
  const created = await createBackup(db, {
    propertyId,
    kind: 'auto',
    createdBy: null,
    cairoDate: date,
    now
  });
  return {
    created: true,
    reason: 'created',
    backupId: created.row.id,
    cairoDate: date,
    prunedIds: created.prunedIds,
    storageWarningAr: created.storageWarningAr
  };
}

/**
 * Local-mode scheduler (PC server): hourly check running the same
 * idempotent daily job as the serverless cron tick. Main block only.
 */
export async function startBackupScheduler(
  db: Db
): Promise<ReturnType<typeof setInterval>> {
  const tick = async () => {
    try {
      const props = (await db
        .prepare('SELECT id FROM properties WHERE is_active = ?')
        .all(true)) as Array<{ id: number }>;
      for (const p of props) await runDailyAutoBackup(db, p.id);
    } catch (err) {
      console.error(
        '[backup] scheduler tick failed:',
        err instanceof Error ? err.message : err
      );
    }
  };
  await tick();
  const timer = setInterval(tick, 60 * 60_000);
  if (typeof (timer as unknown as { unref?: unknown }).unref === 'function') {
    (timer as unknown as { unref: () => void }).unref();
  }
  return timer;
}
