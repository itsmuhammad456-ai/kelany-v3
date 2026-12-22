// Kelany v3 — unified async database access (Supabase cutover).
//
// ONE `Db` interface for both backends, so the same app code runs on
// local SQLite (dev + tests, the default) and on Supabase Postgres
// (when DATABASE_URL is set):
// - SQLite: async facade over node:sqlite `DatabaseSync` (the active
//   DB opened by ./connection.ts). `await` on its methods just passes
//   the synchronous result through — so converted code works here
//   with zero behaviour change.
// - Postgres: the pg adapter (./pg.ts) — `?` placeholders are
//   rewritten to `$n`, INSERTs get `RETURNING id` for lastInsertRowid,
//   transactions use AsyncLocalStorage + SAVEPOINT nesting.
//
// Rules for all app code (routes/services/middleware/ws):
// - Import `getDb` / `withTransaction` / `isPostgres` from THIS module
//   only. Never import ./connection.ts or ./pg.ts directly (boot code
//   and this module are the only exceptions).
// - Every db call is awaited; every function touching the db is async.
// - SQL must run on BOTH backends (dialect-neutral): `?` placeholders
//   only; no `datetime('now')` / `strftime` / `PRAGMA` / `ILIKE` /
//   `::casts` in SQL — bind JS values instead; `ON CONFLICT DO NOTHING`
//   instead of `INSERT OR IGNORE`; JS booleans (true/false) for
//   boolean columns, never 0/1; `lower(col) LIKE lower(?)` for
//   case-insensitive search; no `==` in SQL.
// - `withTransaction(fn)` takes ONLY the callback (no db argument);
//   nested calls use savepoints on both backends.
import {
  getDb as getPgDb,
  withTransaction as withPgTransaction,
  runOutsideTransaction as runOutsidePgTransaction,
  closePool,
} from './pg.ts';
import {
  getDb as getSqliteDb,
  closeDatabase as closeSqliteDb,
} from './connection.ts';
import type { SQLInputValue } from 'node:sqlite';

export interface RunResult {
  changes: number;
  lastInsertRowid?: number;
}

export interface DbStatement {
  get(...params: unknown[]): Promise<any | undefined>;
  all(...params: unknown[]): Promise<any[]>;
  run(...params: unknown[]): Promise<RunResult>;
}

export interface Db {
  prepare(sql: string): DbStatement;
  exec(sql: string): Promise<void>;
}

/** True when the server runs against Supabase Postgres (DATABASE_URL set). */
export function isPostgres(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

function wrapSqlite(): Db {
  return {
    prepare(sql: string): DbStatement {
      return {
        async get(...params: unknown[]): Promise<any | undefined> {
          return getSqliteDb()
            .prepare(sql)
            .get(...(params as SQLInputValue[])) as any;
        },
        async all(...params: unknown[]): Promise<any[]> {
          return getSqliteDb()
            .prepare(sql)
            .all(...(params as SQLInputValue[])) as any[];
        },
        async run(...params: unknown[]): Promise<RunResult> {
          const res = getSqliteDb()
            .prepare(sql)
            .run(...(params as SQLInputValue[])) as unknown as {
            changes: number;
            lastInsertRowid: number | bigint;
          };
          return {
            changes: res.changes,
            lastInsertRowid:
              typeof res.lastInsertRowid === 'bigint'
                ? Number(res.lastInsertRowid)
                : res.lastInsertRowid,
          };
        },
      };
    },
    async exec(sql: string): Promise<void> {
      getSqliteDb().exec(sql);
    },
  };
}

/**
 * The active database. In SQLite mode the returned facade resolves the
 * active DatabaseSync lazily on every call, so test files that rotate
 * temp DBs via createApp({ dbPath }) keep working. In Postgres mode
 * this returns the pg pool adapter (and throws if DATABASE_URL is
 * missing — callers must only reach here when isPostgres() is true,
 * which the boot path guarantees).
 */
export function getDb(): Db {
  if (isPostgres()) return getPgDb();
  return wrapSqlite();
}

// --- Transactions -------------------------------------------------------
// SQLite has ONE shared DatabaseSync connection, so outer transactions
// are serialized with a module-level promise mutex; nested calls use
// SAVEPOINTs (same semantics as the old sync withTransaction in
// ./connection.ts). Postgres delegates to ./pg.ts (AsyncLocalStorage).

let txMutex: Promise<void> = Promise.resolve();
let txDepth = 0;

async function withSqliteTransaction<T>(fn: () => Promise<T>): Promise<T> {
  const db = getSqliteDb();
  if (txDepth > 0) {
    const savepoint = `sp_${txDepth}`;
    txDepth++;
    db.exec(`SAVEPOINT ${savepoint};`);
    try {
      const result = await fn();
      txDepth--;
      db.exec(`RELEASE SAVEPOINT ${savepoint};`);
      return result;
    } catch (err) {
      txDepth--;
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint};`);
      } catch {
        // ignore rollback errors; the original error is what matters
      }
      throw err;
    }
  }

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = txMutex;
  txMutex = previous.then(() => gate);
  await previous;
  txDepth = 1;
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = await fn();
    txDepth = 0;
    db.exec('COMMIT;');
    return result;
  } catch (err) {
    txDepth = 0;
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore rollback errors
    }
    throw err;
  } finally {
    release();
  }
}

export async function withTransaction<T>(fn: () => Promise<T>): Promise<T> {
  if (isPostgres()) return await withPgTransaction(null, fn);
  return await withSqliteTransaction(fn);
}

/**
 * Run `fn` outside any ambient transaction (Postgres: pool
 * connection instead of the transaction client; SQLite: the one
 * shared connection, where a failed statement does not abort the
 * surrounding transaction). For fire-and-forget side writes whose
 * failure must never poison the caller's transaction (25P02).
 */
export async function runOutsideTransaction<T>(fn: () => Promise<T>): Promise<T> {
  if (isPostgres()) return await runOutsidePgTransaction(fn);
  return await fn();
}

/** Close whichever backend is active (pool end for Postgres, close for SQLite). */
export async function closeDatabase(): Promise<void> {
  if (isPostgres()) {
    await closePool();
    return;
  }
  closeSqliteDb();
}
