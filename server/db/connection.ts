import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export interface Migration {
  id: string;
  name: string;
  up: (db: DatabaseSync) => void;
  /**
   * Set when `up()` rebuilds tables (CREATE *_new + copy + DROP +
   * RENAME), the documented SQLite procedure for ALTER-ing a CHECK.
   * `PRAGMA foreign_keys` is a no-op INSIDE a transaction, and
   * runMigrations wraps every migration in one — so a rebuild that
   * toggles the pragma inside `up()` never actually disables FK
   * enforcement, and DROP-ing a parent table with live child rows
   * fails with `FOREIGN KEY constraint failed` (migration 040 on a
   * real DB). When this flag is set, runMigrations disables FK
   * enforcement OUTSIDE the transaction and restores it afterwards.
   */
  needsForeignKeysOff?: boolean;
}

let activeDb: DatabaseSync | null = null;
let activeDbPath: string = '';

export function resolveDbPath(): string {
  const env = process.env.NODE_ENV || 'development';
  if (process.env.KELANY_DB_PATH) {
    return path.resolve(process.env.KELANY_DB_PATH);
  }
  if (env === 'test') {
    return path.resolve(`./data/kelany-test-${process.pid}.db`);
  }
  if (env === 'production') {
    return path.resolve('./data/kelany-prod.db');
  }
  return path.resolve('./data/kelany-dev.db');
}

export function initDatabase(customPath?: string): DatabaseSync {
  const targetPath = customPath ? path.resolve(customPath) : resolveDbPath();
  if (activeDb && activeDbPath === targetPath) {
    return activeDb;
  }
  if (activeDb) {
    try {
      activeDb.close();
    } catch {
      // ignore close errors
    }
  }

  if (targetPath !== ':memory:') {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  }

  const db = new DatabaseSync(targetPath);
  // busy_timeout MUST be set before journal_mode to take effect correctly
  db.exec('PRAGMA busy_timeout = 8000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA cache_size = -8000;'); // 8 MB page cache

  activeDb = db;
  activeDbPath = targetPath;
  return db;
}

export function getDb(): DatabaseSync {
  if (!activeDb) {
    return initDatabase();
  }
  return activeDb;
}

export function getDbPath(): string {
  return activeDbPath || resolveDbPath();
}

export function closeDatabase(): void {
  if (activeDb) {
    try {
      activeDb.close();
    } catch {
      // ignore
    }
    activeDb = null;
    activeDbPath = '';
  }
}

/**
 * Execute a synchronous atomic transaction using BEGIN IMMEDIATE
 * to guarantee serialized write safety (preventing double-booking and race conditions).
 */
let txDepth = 0;

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const isOuter = txDepth === 0;
  const savepointName = `sp_${txDepth}`;
  if (isOuter) {
    db.exec('BEGIN IMMEDIATE;');
  } else {
    db.exec(`SAVEPOINT ${savepointName};`);
  }
  txDepth++;
  try {
    const result = fn();
    txDepth--;
    if (isOuter) {
      db.exec('COMMIT;');
    } else {
      db.exec(`RELEASE SAVEPOINT ${savepointName};`);
    }
    return result;
  } catch (err) {
    txDepth--;
    try {
      if (isOuter) {
        db.exec('ROLLBACK;');
      } else {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepointName};`);
      }
    } catch {
      // ignore rollback errors
    }
    throw err;
  }
}

export function runMigrations(db: DatabaseSync, migrations: Migration[]): string[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const appliedRows = db.prepare('SELECT id FROM schema_migrations').all() as { id: string }[];
  const appliedSet = new Set(appliedRows.map((r) => r.id));
  const newlyApplied: string[] = [];

  for (const migration of migrations) {
    if (appliedSet.has(migration.id)) continue;
    // Table rebuilds need FK enforcement OFF, but PRAGMA foreign_keys
    // is a no-op inside a transaction — so it must be toggled OUTSIDE
    // the withTransaction() below. Restored in `finally`, even on
    // failure, so the connection never stays with FK enforcement off.
    const fkOff = migration.needsForeignKeysOff === true;
    if (fkOff) db.exec('PRAGMA foreign_keys=OFF');
    try {
      withTransaction(db, () => {
        migration.up(db);
        db.prepare('INSERT INTO schema_migrations (id, name) VALUES (?, ?)').run(
          migration.id,
          migration.name
        );
      });
    } finally {
      if (fkOff) db.exec('PRAGMA foreign_keys=ON');
    }
    newlyApplied.push(migration.id);
  }

  return newlyApplied;
}

export function createDatabaseBackup(destFile: string): string {
  const db = getDb();
  const resolvedDest = path.resolve(destFile);
  fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
  if (fs.existsSync(resolvedDest)) {
    fs.unlinkSync(resolvedDest);
  }
  // VACUUM INTO creates a clean, consistent transactional snapshot even in WAL mode
  const escaped = resolvedDest.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}';`);
  return resolvedDest;
}
