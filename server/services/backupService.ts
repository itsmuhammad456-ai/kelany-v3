import { createHash, randomBytes } from 'node:crypto';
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
 * - QA 2026-12-26: `push_config` (VAPID PRIVATE key — migration 038
 *   says it is never returned by any API, yet the downloadable
 *   snapshot carried it in plaintext), `push_subscriptions`
 *   (endpoint+p256dh+auth) and `schema_migrations` (restoring it
 *   rolled the migration registry back under a newer schema) are
 *   excluded too; a restore leaves all three untouched. Live
 *   secret COLUMNS in otherwise-backed-up tables (channel iCal
 *   export token, device/review token hashes) are blanked on
 *   export and preserved from live data on restore.
 * - The file contains password HASHES (needed to restore logins) —
 *   treat it as sensitive: manager-only download, private bucket.
 *   Uploaded files (ID scans, receipts, room photos) live in object
 *   storage and are NOT inside the snapshot; their DB rows are.
 */

export const BACKUP_FORMAT = 'kelany-backup';
export const BACKUP_VERSION = 1;

/** Tables never included in a snapshot (see header). A restore
 *  leaves these untouched (never cleared as "missing"). */
export const BACKUP_EXCLUDED_TABLES = [
  'backups', 'backup_payloads', 'user_sessions',
  'push_config', 'push_subscriptions', 'schema_migrations',
  // QA 2026-12-27: the cross-instance restore gate — a snapshot must
  // never carry or overwrite the live lease row mid-restore.
  'restore_gate',
  // Short-code device pairing rows carry an encrypted device token
  // for minutes — never snapshot them.
  'device_pairing_codes',
  // QA30: transient queues/ledgers of in-flight work. Restoring
  // them resurrects already-delivered effects: idempotency_keys
  // replays a stored payment response for money the restored
  // ledger never received (and carries response payloads in the
  // file), whatsapp_queue/push_outbox re-send messages guests and
  // staff already got, and call signals carry SDP/IP of dead calls.
  'idempotency_keys', 'whatsapp_queue', 'push_outbox',
  'guest_portal_call_signals'
] as const;

/** Tables whose PRESENCE in a snapshot proves tampering (they were
 *  excluded from the very first backup build). The QA-2026-12-26
 *  additions above may legitimately appear in older snapshots —
 *  those restore fine, the tables are simply ignored. */
export const BACKUP_FORBIDDEN_TABLES = ['backups', 'backup_payloads', 'user_sessions'] as const;

/** Live secret columns blanked on export, preserved from the live
 *  row (same id) on restore — a downloaded file must not carry a
 *  working iCal token or device credential hash. */
export const BACKUP_SECRET_COLUMNS: Record<string, string[]> = {
  channel_listings: ['export_token'],
  attendance_devices: ['token_hash'],
  guest_review_invites: ['token_hash'],
  guest_portal_tokens: ['token_hash']
};

/** Hard size ceiling for parsing/loading a snapshot (QA 2026-12-26):
 *  a corrupt or hostile multi-GB payload must be refused with an
 *  Arabic reason instead of OOM-killing the server mid-restore.
 *  512MB is far beyond a single hotel's JSON snapshot (measured:
 *  ~24k rows ≈ a few MB). */
export const MAX_BACKUP_BYTES = 512 * 1024 * 1024;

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
  /** NOT NULL columns with no default/identity: a snapshot missing
   *  one can never insert — refuse pre-flight (QA 2026-12-26). */
  requiredColumns: Set<string>;
}

export async function introspectSchema(db: Db): Promise<Map<string, TableSchema>> {
  const out = new Map<string, TableSchema>();
  if (isPostgres()) {
    const rows = (await db
      .prepare(
        `SELECT table_name, column_name, data_type, is_identity, column_default, is_nullable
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
      is_nullable: string;
    }>;
    for (const r of rows) {
      if (!IDENT_RE.test(r.table_name) || !IDENT_RE.test(r.column_name)) continue;
      let t = out.get(r.table_name);
      if (!t) {
        t = { name: r.table_name, columns: [], booleanColumns: new Set(), sequenceColumns: [], requiredColumns: new Set() };
        out.set(r.table_name, t);
      }
      t.columns.push(r.column_name);
      if (r.data_type === 'boolean') t.booleanColumns.add(r.column_name);
      if (r.is_identity === 'YES' || (r.column_default || '').includes('nextval')) {
        t.sequenceColumns.push(r.column_name);
      } else if (r.is_nullable === 'NO' && !r.column_default) {
        t.requiredColumns.add(r.column_name);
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
      notnull: number;
      dflt_value: string | null;
      pk: number;
    }>;
    const t: TableSchema = {
      name,
      columns: [],
      booleanColumns: new Set(),
      sequenceColumns: [],
      requiredColumns: new Set()
    };
    for (const c of cols) {
      if (!IDENT_RE.test(c.name)) continue;
      t.columns.push(c.name);
      if (/bool/i.test(c.type || '')) t.booleanColumns.add(c.name);
      // INTEGER PRIMARY KEY is the rowid alias (auto-assigned), never required.
      if (c.notnull && c.dflt_value === null && !(c.pk && /int/i.test(c.type || ''))) {
        t.requiredColumns.add(c.name);
      }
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
  // ONE transaction for the whole export (QA 2026-12-24): table-by-table
  // reads outside a transaction produced a Frankenstein snapshot under
  // concurrent writes (booking from after, payment from before) that
  // still passed the drill. SQLite BEGIN IMMEDIATE queues writers;
  // Postgres REPEATABLE READ pins one snapshot. Must not be called
  // inside an existing Postgres transaction (SET TRANSACTION rule) —
  // no caller does.
  return withTransaction(async () => {
  if (isPostgres()) {
    await db.prepare('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY').run();
  }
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
    const secretCols = BACKUP_SECRET_COLUMNS[name] || [];
    tables[name] = {
      columns: t.columns,
      rows: rows.map((r) =>
        t.columns.map((c) => (secretCols.includes(c) ? '' : normalizeValue(r[c])))
      )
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
  });
}

/**
 * Parse + fully validate a snapshot payload. Any structural damage,
 * count mismatch or checksum mismatch is a hard rejection with an
 * Arabic reason — a corrupt backup must never reach a restore.
 */
export function parseAndValidateSnapshot(payload: string | Buffer): BackupSnapshot {
  const byteLen = Buffer.isBuffer(payload) ? payload.length : Buffer.byteLength(payload, 'utf8');
  if (byteLen > MAX_BACKUP_BYTES) {
    throw new BackupError(
      'BACKUP_TOO_LARGE',
      `حجم النسخة الاحتياطية (${Math.round(byteLen / (1024 * 1024))} ميجابايت) أكبر من الحد المسموح (${MAX_BACKUP_BYTES / (1024 * 1024)} ميجابايت) — تم رفضها ولم يتغير أي شيء.`,
      413
    );
  }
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
  // QA 2026-12-24 hardening: metadata is mandatory and must agree with
  // the payload. An empty-tables snapshot used to parse + drill OK and
  // "restore" as a silent no-op (sessions cleared); counts/rowCount
  // were optional; excluded tables could be injected; duplicate/zero
  // columns crashed the drill with a raw sqlite error.
  const tableNames = Object.keys(obj.tables);
  if (tableNames.length === 0) throw bad('لا جداول — نسخة فارغة');
  if (!Number.isInteger(obj.propertyId) || obj.propertyId <= 0) throw bad('رقم الفندق غير صالح');
  if (typeof obj.createdAt !== 'string' || !obj.createdAt) throw bad('لا تاريخ إنشاء');
  if (!obj.counts || typeof obj.counts !== 'object' || Array.isArray(obj.counts)) throw bad('لا أعداد صفوف');
  if (Object.keys(obj.counts).length !== tableNames.length) throw bad('أعداد الصفوف لا تطابق الجداول');
  if (obj.tableCount !== tableNames.length) throw bad('عدد الجداول لا يطابق');
  if (!Number.isInteger(obj.rowCount) || obj.rowCount < 0) throw bad('إجمالي الصفوف غير صالح');
  let rowCount = 0;
  for (const [name, t] of Object.entries<any>(obj.tables)) {
    if (!IDENT_RE.test(name)) throw bad(`اسم جدول غير صالح: ${name}`);
    if ((BACKUP_FORBIDDEN_TABLES as readonly string[]).includes(name)) {
      throw bad(`جدول ${name} لا يدخل النسخ الاحتياطية أصلًا — وجوده يعني ملفًا معدّلًا`);
    }
    if (!t || !Array.isArray(t.columns) || !Array.isArray(t.rows)) throw bad(`جدول ${name} ناقص`);
    if (t.columns.length === 0) throw bad(`جدول ${name} بلا أعمدة`);
    if (new Set(t.columns).size !== t.columns.length) throw bad(`أعمدة مكررة في ${name}`);
    for (const c of t.columns) if (!IDENT_RE.test(String(c))) throw bad(`عمود غير صالح في ${name}`);
    for (const row of t.rows) {
      if (!Array.isArray(row) || row.length !== t.columns.length) throw bad(`صف ناقص في جدول ${name}`);
      for (const cell of row) {
        const okCell = cell === null || typeof cell === 'string' || typeof cell === 'boolean'
          || (typeof cell === 'number' && Number.isFinite(cell))
          || (cell !== null && typeof cell === 'object' && !Array.isArray(cell)
            && Object.keys(cell).length === 1 && typeof cell.__b64 === 'string'
            && /^[A-Za-z0-9+/]*={0,2}$/.test(cell.__b64) && cell.__b64.length % 4 === 0);
        if (!okCell) throw bad(`قيمة غير صالحة في جدول ${name}`);
      }
    }
    if (obj.counts[name] !== t.rows.length) {
      throw bad(`عدد صفوف ${name} لا يطابق المسجل`);
    }
    rowCount += t.rows.length;
  }
  if (obj.rowCount !== rowCount) throw bad('إجمالي الصفوف لا يطابق');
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
  /** Live tables absent from the snapshot (added after it): emptied. */
  missingTablesCleared: string[];
  /** Snapshot columns that no longer exist live: values dropped. */
  droppedColumns: string[];
  perTable: Record<string, number>;
}

/**
 * Tables a snapshot must contain to be restorable at all (QA
 * 2026-12-24). A snapshot missing `payments` used to restore
 * "successfully" leaving today's payments on yesterday's bookings —
 * a Frankenstein ledger. Missing NON-core tables (features added
 * after the snapshot) are emptied instead: at snapshot time they did
 * not exist, so empty is the snapshot-time truth, and it is reported.
 */
export const BACKUP_CORE_TABLES = [
  'properties', 'users', 'roles', 'rooms', 'guests', 'bookings', 'stays',
  'payments', 'cash_boxes', 'cash_containers', 'journal_entries',
  'journal_lines', 'employees', 'hotel_settings'
] as const;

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
export interface RestorePlan {
  plan: Array<{ name: string; columns: string[]; rows: unknown[][]; schema: TableSchema }>;
  skippedTables: string[];
  droppedColumns: string[];
  missingTablesCleared: string[];
  schema: Map<string, TableSchema>;
}

export interface RestoreGuardOptions {
  /** The hotel this restore is for: snapshot identity must match. */
  expectedPropertyId?: number;
  expectedPropertyCode?: string;
}

/**
 * Pre-flight validation of a restore WITHOUT touching live data
 * (QA 2026-12-26): core tables present, every NOT NULL/no-default
 * live column present in the snapshot (an older snapshot missing
 * one used to die mid-transaction with a generic 500), and the
 * snapshot really belongs to THIS hotel (a foreign Kelany snapshot
 * with fixed-up metadata used to overwrite the hotel identity).
 * The route runs this before burning a pre-restore snapshot.
 */
export async function buildRestorePlan(
  db: Db,
  snapshot: BackupSnapshot,
  guard: RestoreGuardOptions = {}
): Promise<RestorePlan> {
  const schema = await introspectSchema(db);
  if (guard.expectedPropertyId !== undefined) {
    const props = snapshot.tables.properties;
    const idIdx = props?.columns.indexOf('id') ?? -1;
    const codeIdx = props?.columns.indexOf('code') ?? -1;
    const row = idIdx >= 0 ? props.rows.find((r) => Number(r[idIdx]) === guard.expectedPropertyId) : undefined;
    if (!row || (guard.expectedPropertyCode && codeIdx >= 0 && String(row[codeIdx]) !== guard.expectedPropertyCode)) {
      throw new BackupError(
        'BACKUP_WRONG_HOTEL',
        'هوية الفندق في هذه النسخة لا تطابق هذا الفندق — يبدو أنها نسخة من فندق أو نظام آخر، فتم رفض الاستعادة ولم يتغير أي شيء.',
        422
      );
    }
  }
  const skippedTables: string[] = [];
  const droppedColumns: string[] = [];
  const plan: RestorePlan['plan'] = [];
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
    for (const c of t.columns) if (!live.columns.includes(c)) droppedColumns.push(`${name}.${c}`);
    if (keepIdx.length === 0) {
      throw new BackupError(
        'BACKUP_CORRUPT',
        `جدول ${name} في النسخة لا يطابق أي عمود حالي — تم رفض الاستعادة ولم يتغير أي شيء.`
      );
    }
    const keptColumns = keepIdx.map((i) => t.columns[i]);
    const missingRequired = [...live.requiredColumns].filter((c) => !keptColumns.includes(c));
    if (missingRequired.length > 0) {
      throw new BackupError(
        'BACKUP_MISSING_COLUMNS',
        `النسخة ناقصة أعمدة إلزامية في جدول ${name} (${missingRequired.join(', ')}) — غالبًا نسخة من إصدار أقدم لا يمكن استعادتها هنا، فتم رفضها ولم يتغير أي شيء.`,
        422
      );
    }
    plan.push({
      name,
      columns: keptColumns,
      rows: t.rows.map((r) => keepIdx.map((i) => r[i])),
      schema: live
    });
  }
  const planned = new Set(plan.map((p) => p.name));
  const missingCore = BACKUP_CORE_TABLES.filter((t) => schema.has(t) && !planned.has(t));
  if (missingCore.length > 0) {
    throw new BackupError(
      'BACKUP_MISSING_TABLES',
      `النسخة ناقصة جداول أساسية (${missingCore.join(', ')}) — الاستعادة الجزئية تخلط بيانات يومين، فتم رفضها ولم يتغير أي شيء. أنشئ نسخة كاملة جديدة.`
    );
  }
  const missingTablesCleared = [...schema.keys()]
    .filter((name) => !planned.has(name)
      && !(BACKUP_EXCLUDED_TABLES as readonly string[]).includes(name))
    .sort();
  return { plan, skippedTables, droppedColumns, missingTablesCleared, schema };
}

export async function restoreSnapshotToLive(
  db: Db,
  snapshot: BackupSnapshot,
  guard: RestoreGuardOptions = {}
): Promise<LiveRestoreResult> {
  const targetPostgres = isPostgres();
  const { plan, skippedTables, droppedColumns, missingTablesCleared, schema } =
    await buildRestorePlan(db, snapshot, guard);
  // Preserve live secret-column values (blanked in the snapshot):
  // read them BEFORE the delete, keyed by row id.
  for (const p of plan) {
    const secretCols = (BACKUP_SECRET_COLUMNS[p.name] || []).filter((c) => p.columns.includes(c));
    if (secretCols.length === 0 || !p.columns.includes('id')) continue;
    const liveRows = (await db
      .prepare(`SELECT "id", ${secretCols.map((c) => `"${c}"`).join(', ')} FROM "${p.name}"`)
      .all()) as Array<Record<string, unknown>>;
    const byId = new Map(liveRows.map((r) => [Number(r.id), r]));
    const idIdx = p.columns.indexOf('id');
    for (const row of p.rows) {
      const live = byId.get(Number(row[idIdx]));
      if (!live) continue;
      for (const c of secretCols) {
        const ci = p.columns.indexOf(c);
        if ((row[ci] === '' || row[ci] === null) && live[c]) row[ci] = live[c];
      }
    }
  }

  const run = async (): Promise<LiveRestoreResult> => {
    // NOTE: db.exec() on the pg adapter runs on a pool connection,
    // OUTSIDE the transaction — so every statement here goes through
    // prepare(), which uses the transaction client.
    if (targetPostgres) {
      // QA 2026-12-24: lock every touched table first so a concurrent
      // write/restore cannot interleave with the delete+insert (it
      // queues until commit instead of landing as an orphan/lost row).
      const touched = [...plan.map((p) => p.name), ...missingTablesCleared,
        ...(schema.has('user_sessions') ? ['user_sessions'] : [])].sort();
      for (const name of touched) {
        await db.prepare(`LOCK TABLE "${name}" IN ACCESS EXCLUSIVE MODE`).run();
      }
      for (const name of touched) {
        await db.prepare(`ALTER TABLE "${name}" DISABLE TRIGGER ALL`).run();
      }
    }
    try {
      const perTable: Record<string, number> = {};
      let restoredRows = 0;
      for (const p of plan) {
        await db.prepare(`DELETE FROM "${p.name}"`).run();
      }
      for (const name of missingTablesCleared) {
        await db.prepare(`DELETE FROM "${name}"`).run();
      }
      // Sessions never travel in a backup; clear them so nobody
      // keeps a token minted against the pre-restore data.
      if (schema.has('user_sessions')) await db.prepare(`DELETE FROM "user_sessions"`).run();
      for (const p of plan) {
        // Stay under sqlite/PG bind-parameter limits on wide tables.
        const CHUNK = Math.max(1, Math.min(200, Math.floor(20000 / Math.max(1, p.columns.length))));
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
      return { restoredTables: plan.length, restoredRows, skippedTables, missingTablesCleared, droppedColumns, perTable };
    } finally {
      if (targetPostgres) {
        const touched = [...plan.map((p) => p.name), ...missingTablesCleared,
          ...(schema.has('user_sessions') ? ['user_sessions'] : [])].sort();
        for (const name of touched) {
          await db.prepare(`ALTER TABLE "${name}" ENABLE TRIGGER ALL`).run();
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
  // QA 2026-12-24: second-precision names collided — five manual
  // backups in one second overwrote ONE storage object, so deleting
  // any row destroyed the bytes behind the other four.
  return `kelany-backup-${stamp}-${kind}-${randomBytes(4).toString('hex')}.json`;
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

/**
 * Load + validate the snapshot behind a metadata row. The payload's
 * own checksum is unkeyed — anyone who can edit the file can recompute
 * it (QA 2026-12-24 proved an edited amount + fixed checksum drilled
 * OK). The metadata row recorded at creation is the anchor: payload
 * checksum/counts/property must match it exactly.
 */
export async function loadBackupSnapshot(db: Db, row: BackupRow): Promise<BackupSnapshot> {
  if (Number(row.size_bytes || 0) > MAX_BACKUP_BYTES) {
    throw new BackupError(
      'BACKUP_TOO_LARGE',
      `حجم النسخة الاحتياطية المسجل (${Math.round(Number(row.size_bytes) / (1024 * 1024))} ميجابايت) أكبر من الحد المسموح — تم رفضها ولم يتغير أي شيء.`,
      413
    );
  }
  let snapshot: BackupSnapshot;
  if (row.storage_kind === 'db') {
    const p = (await db
      .prepare('SELECT payload FROM backup_payloads WHERE backup_id = ?')
      .get(row.id)) as { payload: string } | undefined;
    if (!p) {
      throw new BackupError('BACKUP_MISSING', 'محتوى النسخة الاحتياطية غير موجود — لا يمكن استعادتها.', 404);
    }
    snapshot = parseAndValidateSnapshot(p.payload);
  } else if (row.storage_kind === 'storage' && row.storage_key) {
    const obj = await getStoredObject(row.storage_key);
    if (!obj) {
      throw new BackupError(
        'BACKUP_MISSING',
        'ملف النسخة الاحتياطية غير موجود في التخزين — لا يمكن استعادتها. أنشئ نسخة جديدة الآن.',
        404
      );
    }
    snapshot = parseAndValidateSnapshot(obj.buffer);
  } else {
    throw new BackupError(
      'BACKUP_LEGACY',
      'هذه نسخة قديمة بصيغة ملف قاعدة بيانات محلي قبل نظام النسخ الجديد — لا تُستعاد من هنا. أنشئ نسخة جديدة بصيغة JSON.',
      422
    );
  }
  if ((row.checksum && snapshot.checksum !== row.checksum)
    || snapshot.tableCount !== Number(row.table_count)
    || snapshot.rowCount !== Number(row.row_count)
    || snapshot.propertyId !== Number(row.property_id)) {
    throw new BackupError(
      'BACKUP_CORRUPT',
      'محتوى النسخة الاحتياطية لا يطابق بصمتها المسجلة وقت إنشائها — معدّلة أو تالفة، فتم رفضها ولم يتغير أي شيء.'
    );
  }
  return snapshot;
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

  const id = await withTransaction(async () => {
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
    const newId = Number(ins.lastInsertRowid);
    if (storageKind === 'db') {
      await db
        .prepare('INSERT INTO backup_payloads (backup_id, payload) VALUES (?, ?) RETURNING backup_id')
        .run(newId, payload);
    }
    return newId;
  });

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
let dailyBackupChain: Promise<unknown> = Promise.resolve();

export function runDailyAutoBackup(
  db: Db,
  propertyId: number,
  now: Date = new Date()
): Promise<DailyBackupResult> {
  // QA 2026-12-24: check-then-create raced under concurrent cron
  // ticks on one instance (two autos for one Cairo day). Serialise
  // in-process; cross-instance Postgres still relies on the day check.
  const run = dailyBackupChain.then(() => runDailyAutoBackupInner(db, propertyId, now));
  dailyBackupChain = run.catch(() => undefined);
  return run;
}

async function runDailyAutoBackupInner(
  db: Db,
  propertyId: number,
  now: Date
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

/* ------------------------------------------------------------------ */
/* Restore serialisation + write gate (QA 2026-12-26)                  */
/* ------------------------------------------------------------------ */

/**
 * Two restores at once (different backups) used to BOTH report
 * success — the second silently overwrote the first manager's
 * restore. Restores now serialise in-process and the route
 * re-validates the session inside the lock (the first restore
 * clears all sessions, so the queued twin is refused 401 instead
 * of restoring over the winner). While a restore runs, the write
 * gate refuses other mutations with an Arabic 503 — a write
 * acknowledged during the pre-restore snapshot window used to be
 * wiped by the restore and absent from the safety copy.
 * Cross-instance (Vercel) concurrency: the DB lease gate below
 * (migration 085, QA 2026-12-27) refuses a twin restore on another
 * instance; the Postgres ACCESS EXCLUSIVE locks inside the restore
 * transaction remain the last line against interleaving writes.
 */
let restoreChain: Promise<unknown> = Promise.resolve();
let restoreGateCount = 0;

/**
 * Cross-instance restore gate (QA 2026-12-27, migration 085): the
 * in-process lock above cannot see a second Vercel instance. The
 * gate is one DB row claimed by a single atomic upsert that only
 * succeeds when no live lease exists — exactly one instance (or
 * process) restores at a time; the twin is refused fast with an
 * Arabic 409 instead of queueing and silently overwriting the
 * winner. The holder renews its lease while working; a crashed
 * holder's lease expires (10 min) rather than blocking restores
 * forever. Claim/renew/release are single statements, safe under
 * the Supabase transaction pooler (no session state).
 */
export const RESTORE_GATE_LEASE_MS = 10 * 60 * 1000;

export async function claimRestoreGate(
  db: Db, holder: string, now: Date = new Date()
): Promise<boolean> {
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + RESTORE_GATE_LEASE_MS).toISOString();
  const row = await db.prepare(
    `INSERT INTO restore_gate (id, holder, acquired_at, expires_at)
     VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       holder = excluded.holder,
       acquired_at = excluded.acquired_at,
       expires_at = excluded.expires_at
     WHERE restore_gate.expires_at <= ?
     RETURNING holder`
  ).get(holder, nowIso, expiresIso, nowIso) as { holder: string } | undefined;
  return row?.holder === holder;
}

export async function renewRestoreGate(
  db: Db, holder: string, now: Date = new Date()
): Promise<boolean> {
  const expiresIso = new Date(now.getTime() + RESTORE_GATE_LEASE_MS).toISOString();
  const row = await db.prepare(
    `UPDATE restore_gate SET expires_at = ? WHERE id = 1 AND holder = ?
     RETURNING holder`
  ).get(expiresIso, holder) as { holder: string } | undefined;
  return row?.holder === holder;
}

export async function releaseRestoreGate(db: Db, holder: string): Promise<void> {
  await db.prepare('DELETE FROM restore_gate WHERE id = 1 AND holder = ?').run(holder);
}

/**
 * Run `fn` holding the cross-instance gate, renewing the lease in
 * the background. Returns { acquired: false } without running `fn`
 * when another instance holds a live lease.
 */
export async function withCrossInstanceRestoreGate<T>(
  db: Db, fn: () => Promise<T>
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const holder = `restore-${process.pid}-${randomBytes(8).toString('hex')}`;
  if (!(await claimRestoreGate(db, holder))) return { acquired: false };
  const renew = setInterval(() => {
    void renewRestoreGate(db, holder).catch(() => undefined);
  }, 60_000);
  renew.unref?.();
  try {
    return { acquired: true, value: await fn() };
  } finally {
    clearInterval(renew);
    await releaseRestoreGate(db, holder).catch(() => undefined);
  }
}

export function restoreInProgress(): boolean {
  return restoreGateCount > 0;
}

export function withRestoreLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = restoreChain.then(async () => {
    restoreGateCount += 1;
    try {
      return await fn();
    } finally {
      restoreGateCount -= 1;
    }
  });
  restoreChain = run.catch(() => undefined);
  return run;
}

/** Total live rows across snapshot-covered tables (stale-restore
 *  acknowledgement numbers). */
export async function currentSnapshotRowCount(db: Db): Promise<number> {
  const schema = await introspectSchema(db);
  let total = 0;
  for (const name of schema.keys()) {
    if ((BACKUP_EXCLUDED_TABLES as readonly string[]).includes(name)) continue;
    const r = (await db.prepare(`SELECT COUNT(*) AS c FROM "${name}"`).get()) as { c: number };
    total += Number(r?.c || 0);
  }
  return total;
}
