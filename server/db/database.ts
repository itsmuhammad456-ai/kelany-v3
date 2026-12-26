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
import { AsyncLocalStorage } from 'node:async_hooks';
import { assertDayStillOpenInTx, currentDayGuard } from './dayLockGuard.ts';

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

// --- SQLite transaction isolation (track E stress, 2026-12-23) -----
// ONE shared DatabaseSync connection means every statement issued
// while a transaction is open physically joins that transaction.
// The old code detected nesting with a GLOBAL depth counter, so a
// CONCURRENT request starting during another request's transaction
// was treated as nested (savepoint / plain statement inside the
// foreign transaction): when the outer transaction rolled back, the
// concurrent request's already-acknowledged write vanished with it
// (deterministic repro: tests/track_e_tx_isolation.test.ts).
// Fix: AsyncLocalStorage tells true nesting (same async context)
// apart from concurrency. Concurrent outer transactions queue on a
// mutex; plain writes (.run/exec) issued outside the open
// transaction wait for it to finish instead of joining it. Reads
// still pass (they may see uncommitted rows for the milliseconds a
// transaction is open — pre-existing, transient, never money loss).
interface SqliteTxContext { depth: number }
const sqliteTxStore = new AsyncLocalStorage<SqliteTxContext>();
let sqliteTxMutex: Promise<void> = Promise.resolve();
let sqliteTxGate: Promise<void> | null = null;
let sqliteSavepointSeq = 0;

async function waitForForeignSqliteTx(): Promise<void> {
  while (sqliteTxGate && !sqliteTxStore.getStore()) {
    await sqliteTxGate;
  }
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
          await waitForForeignSqliteTx();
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
      await waitForForeignSqliteTx();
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
// SQLite: outer transactions serialized on the mutex above; nested
// calls (same async context) use SAVEPOINTs. Postgres delegates to
// ./pg.ts (AsyncLocalStorage + pool client per transaction).

async function withSqliteTransaction<T>(fn: () => Promise<T>): Promise<T> {
  const db = getSqliteDb();
  const ambient = sqliteTxStore.getStore();
  if (ambient) {
    const savepoint = `sp_${++sqliteSavepointSeq}`;
    db.exec(`SAVEPOINT ${savepoint};`);
    try {
      const result = await sqliteTxStore.run({ depth: ambient.depth + 1 }, fn);
      db.exec(`RELEASE SAVEPOINT ${savepoint};`);
      return result;
    } catch (err) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint};`);
        db.exec(`RELEASE SAVEPOINT ${savepoint};`);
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
  const previous = sqliteTxMutex;
  sqliteTxMutex = previous.then(() => gate);
  await previous;
  sqliteTxGate = gate;
  try {
    db.exec('BEGIN IMMEDIATE;');
    try {
      const result = await sqliteTxStore.run({ depth: 1 }, fn);
      db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // ignore rollback errors
      }
      throw err;
    }
  } finally {
    sqliteTxGate = null;
    release();
  }
}

// --- After-commit side effects (QA 2026-12-26 interruption) -------
// Broadcasts/push-drain scheduling fired INSIDE a transaction escaped
// before COMMIT: a fault later in the same transaction (or a killed
// DB backend) rolled the money back, but clients had already received
// NOTIFICATION_CREATED / refresh events for rows that never existed,
// and the live-version marker had already moved. deferAfterCommit
// queues the side effect on the ambient transaction; it runs only
// after the outermost COMMIT succeeds and is discarded on rollback.
// Nested (savepoint) rollback discards callbacks registered at that
// depth or deeper. Outside any transaction it runs immediately.
interface AfterCommitContext {
  depth: number;
  callbacks: Array<{ depth: number; fn: () => void }>;
}
const afterCommitStore = new AsyncLocalStorage<AfterCommitContext>();

export function deferAfterCommit(fn: () => void): void {
  const ctx = afterCommitStore.getStore();
  if (!ctx) {
    fn();
    return;
  }
  ctx.callbacks.push({ depth: ctx.depth, fn });
}

export async function withTransaction<T>(fn: () => Promise<T>): Promise<T> {
  // Day-close race guard (QA 2026-12-25, see dayLockGuard.ts): a
  // middleware-guarded money route carries a day-guard context; the
  // first statement of its transaction takes the shared advisory
  // lock (Postgres) and re-checks the day is still open, so a close
  // that committed after the middleware check refuses the movement
  // instead of letting it land in a closed day. Nested calls
  // re-check cheaply (same transaction already holds the lock).
  const guard = currentDayGuard();
  const wrapped = guard
    ? async (): Promise<T> => {
        await assertDayStillOpenInTx(getDb(), guard);
        return await fn();
      }
    : fn;
  const run = async (): Promise<T> =>
    isPostgres() ? await withPgTransaction(null, wrapped) : await withSqliteTransaction(wrapped);

  const ambient = afterCommitStore.getStore();
  if (ambient) {
    ambient.depth += 1;
    const depth = ambient.depth;
    try {
      return await run();
    } catch (err) {
      ambient.callbacks = ambient.callbacks.filter((c) => c.depth < depth);
      throw err;
    } finally {
      ambient.depth -= 1;
    }
  }
  const ctx: AfterCommitContext = { depth: 1, callbacks: [] };
  const result = await afterCommitStore.run(ctx, run);
  // COMMIT succeeded — flush side effects. A failing callback must
  // never turn a committed operation into an error response.
  for (const c of ctx.callbacks) {
    try {
      c.fn();
    } catch {
      // side-channel only; the committed write stands
    }
  }
  return result;
}

/**
 * Run `fn` outside any ambient transaction (Postgres: pool
 * connection instead of the transaction client; SQLite: exit the
 * tx context so its writes queue behind the open transaction
 * instead of joining it — fire-and-forget callers only, awaiting
 * this inside the transaction it must outlive would deadlock).
 * For side writes whose failure must never poison the caller's
 * transaction (25P02).
 */
export async function runOutsideTransaction<T>(fn: () => Promise<T>): Promise<T> {
  if (isPostgres()) return await runOutsidePgTransaction(fn);
  return await sqliteTxStore.exit(fn);
}

/** Close whichever backend is active (pool end for Postgres, close for SQLite). */
export async function closeDatabase(): Promise<void> {
  if (isPostgres()) {
    await closePool();
    return;
  }
  closeSqliteDb();
}
