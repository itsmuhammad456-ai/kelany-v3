import { Pool, types } from 'pg';
import type { PoolClient } from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';

types.setTypeParser(1700, (v) => parseFloat(v)); // numeric -> number
types.setTypeParser(20, (v) => parseInt(v, 10)); // int8 -> number
types.setTypeParser(16, (v) => (v === 't' ? 1 : 0)); // boolean -> 0/1, exactly like SQLite (node:sqlite returns INTEGER 0/1 for boolean columns). The whole app — server truthy checks AND the frontend's strict `=== 1` comparisons — relies on 0/1, so Postgres must not return native true/false here.
// timestamp/timestamptz -> house format 'YYYY-MM-DD HH:MM:SS' (UTC),
// exactly what SQLite datetime('now') produced and what every parser
// in the app expects. Raw PG text ('2026-12-23 13:16:15.128+00')
// broke them: '+00' is not a parseable offset for Date.parse after
// the space->T swap, so tentative-deadline extend read NaN, fell
// back to now, and shortened the deadline. Session timezone is UTC
// (see getPool options), so dropping the offset keeps the instant.
export function normalizePgTimestamp(v: string): string {
  return v.slice(0, 19);
}
types.setTypeParser(1114, normalizePgTimestamp); // timestamp
types.setTypeParser(1184, normalizePgTimestamp); // timestamptz
types.setTypeParser(1082, (v) => v); // date -> 'YYYY-MM-DD' string
types.setTypeParser(114, (v) => v); // json -> raw text
types.setTypeParser(3802, (v) => v); // jsonb -> raw text

export interface RunResult {
  changes: number;
  lastInsertRowid?: number;
}

export interface PreparedStatement {
  get(...params: unknown[]): Promise<any | undefined>;
  all(...params: unknown[]): Promise<any[]>;
  run(...params: unknown[]): Promise<RunResult>;
}

export interface PgAdapter {
  prepare(sql: string): PreparedStatement;
  exec(sql: string): Promise<void>;
}

interface TxContext {
  client: PoolClient;
  depth: number;
}

const txStore = new AsyncLocalStorage<TxContext>();

let pool: Pool | null = null;

function getPool(): Pool {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      'DATABASE_URL is not set — set it to the Postgres connection string (e.g. postgresql://postgres@127.0.0.1:5432/kelany) before using the database.'
    );
  }
  // Serverless (Vercel): many short-lived instances may exist at
  // once, each with its own pool. The Supabase SESSION pooler caps
  // total clients at pool_size 15, shared with Muhammad's PC
  // server — concurrent instances at max 2 exhausted it live
  // (EMAXCONNSESSION, 2026-12-19). Default 1 per instance and a
  // short idle timeout so frozen instances release clients fast.
  // The durable fix is the TRANSACTION pooler (same host, port
  // 6543) for the Vercel DATABASE_URL: this codebase keeps no
  // session state (no SET/LISTEN/advisory locks/temp tables;
  // timezone rides the startup `options` parameter, which
  // Supavisor passes in both modes; pg sends unnamed statements),
  // so transaction mode is compatible — see VERCEL-DEPLOY.md.
  // KELANY_PG_POOL_MAX overrides in both modes; local/always-on
  // behaviour is unchanged (max 10, 30 s idle).
  const serverless = Boolean(process.env.VERCEL);
  const poolMax = Number(process.env.KELANY_PG_POOL_MAX) || (serverless ? 1 : 10);
  pool = new Pool({
    connectionString,
    max: poolMax,
    idleTimeoutMillis: serverless ? 5000 : 30000,
    // 20s queue wait (track E stress): at 5s, a burst of ~50
    // concurrent requests on a 10-client pool mostly died with
    // pool-queue timeouts instead of queueing briefly. A dead DB
    // still fails fast on connect-refused; only queueing waits.
    connectionTimeoutMillis: 20000,
    // Let a frozen serverless instance release its sockets instead
    // of holding pooler sessions open between invocations.
    allowExitOnIdle: serverless,
    // Session timezone UTC, set at connection startup (no race): the
    // converted code keeps `date(col)` filters and space-format bounds,
    // which match the SQLite (UTC) behaviour only under a UTC session.
    options: '-c timezone=UTC',
  });
  // An idle client error (pooler restart, network drop) must never
  // crash the function process: pg emits 'error' on the pool and an
  // unhandled emission throws. Log and let the pool replace it.
  pool.on('error', (err) => {
    console.error('[Kelany HMS] pg pool idle client error:', err.message);
  });
  // Track E stress (2026-12-23): a checked-out client whose
  // connection dies mid-transaction (pooler restart, DB failover,
  // pg_terminate_backend) emits 'error' on the CLIENT. With no
  // listener that is an unhandled 'error' event and the whole
  // process crashes — one dropped connection took the server down
  // with every in-flight request. Attach a listener to every
  // client the pool creates; the failing query still rejects and
  // its transaction rolls back, the process survives.
  pool.on('connect', (client) => {
    client.on('error', (err) => {
      console.error('[Kelany HMS] pg client error (connection lost):', err.message);
    });
  });
  return pool;
}

/**
 * Errors that happen BEFORE a statement executes — the pooler
 * refused the connection (EMAXCONNSESSION / SQLSTATE 53300) or the
 * pool could not hand out a client in time. Retrying these is safe
 * for any statement, including writes: nothing ran. Mid-query
 * failures (ECONNRESET etc.) are deliberately NOT retried — the
 * outcome of the statement would be unknown.
 */
export function isConnectRefusedError(err: unknown): boolean {
  const e = err as { message?: string; code?: string } | null;
  const msg = e?.message ?? '';
  return (
    e?.code === '53300' ||
    msg.includes('EMAXCONNSESSION') ||
    msg.includes('max clients reached')
    // NOTE: pool-queue timeout ('timeout exceeded when trying to
    // connect') is deliberately NOT retried — retrying it only
    // deepens the queue (retry storm, track E). It surfaces as a
    // retryable 503 to the caller instead.
  );
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Run `fn`, retrying connect-refused errors with backoff
 * (250/500/1000/2000 ms + jitter). Only outside an explicit
 * transaction — inside one the client is already connected and a
 * retry would corrupt the transaction boundary.
 */
export async function withConnectRetry<T>(fn: () => Promise<T>): Promise<T> {
  const delays = [250, 500, 1000, 2000];
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (
        attempt >= delays.length ||
        txStore.getStore() ||
        !isConnectRefusedError(err)
      ) {
        throw err;
      }
      await sleep(delays[attempt] + Math.random() * 100);
    }
  }
}

function getExecutor(): Pool | PoolClient {
  return txStore.getStore()?.client ?? getPool();
}

/**
 * Translate SQLite-style `?` placeholders to Postgres `$1..$n`.
 * The scanner understands SQL text so a `?` inside a single-quoted
 * string, a double-quoted identifier, a `--` / `/* ... *\/` comment,
 * or a dollar-quoted body (`$$...$$`, `$tag$...$tag$`) is left alone.
 */
export function translatePlaceholders(sql: string): string {
  let out = '';
  let n = 0;
  let i = 0;
  const len = sql.length;

  const isIdentChar = (ch: string): boolean =>
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    (ch >= '0' && ch <= '9') ||
    ch === '_' ||
    ch === '$';

  while (i < len) {
    const ch = sql[i];
    const next = i + 1 < len ? sql[i + 1] : '';

    // -- line comment (to end of line, newline kept)
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? len : end;
      out += sql.slice(i, stop);
      i = stop;
      continue;
    }

    // /* block comment */
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      const stop = end === -1 ? len : end + 2;
      out += sql.slice(i, stop);
      i = stop;
      continue;
    }

    // Dollar-quoted string: $tag$ ... $tag$ (tag may be empty)
    if (ch === '$') {
      const m = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i));
      if (m) {
        const delim = m[0];
        const end = sql.indexOf(delim, i + delim.length);
        const stop = end === -1 ? len : end + delim.length;
        out += sql.slice(i, stop);
        i = stop;
        continue;
      }
    }

    // Single-quoted string '...' ('' is an escaped quote; E'...' uses backslash escapes)
    if (ch === "'") {
      const prev = i > 0 ? sql[i - 1] : '';
      const prevPrev = i > 1 ? sql[i - 2] : '';
      const isEscapeString =
        (prev === 'E' || prev === 'e') && !isIdentChar(prevPrev);
      let j = i + 1;
      while (j < len) {
        const c = sql[j];
        if (isEscapeString && c === '\\') {
          j += 2;
          continue;
        }
        if (c === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    // Double-quoted identifier "..." ("" is an escaped quote)
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }

    if (ch === '?') {
      n += 1;
      out += `$${n}`;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

const INSERT_RE = /^\s*INSERT\b/i;
const RETURNING_RE = /\bRETURNING\b/i;
const ON_CONFLICT_RE = /\bON\s+CONFLICT\b/i;

/**
 * SQL actually sent for `.run()`: plain INSERTs get `RETURNING id`
 * so lastInsertRowid works like SQLite. Upserts (any ON CONFLICT)
 * never do — several upsert targets have no `id` column at all
 * (live_version, hotel_settings, collection_reminder_state,
 * cron_runs…), so appending RETURNING id made the statement fail;
 * inside a transaction that poisoned every following statement
 * with 25P02 (employee creation broke live 2026-12-22: the
 * fire-and-forget live_version bump failed quietly inside the
 * create transaction, then the read-back threw 25P02). No upsert
 * call site reads lastInsertRowid; one that ever needs the row
 * writes its own explicit RETURNING.
 */
export function pgRunSql(sql: string): string {
  const pgSql = translatePlaceholders(sql);
  const needsReturningId =
    INSERT_RE.test(sql) && !RETURNING_RE.test(sql) && !ON_CONFLICT_RE.test(sql);
  return needsReturningId ? `${pgSql} RETURNING id` : pgSql;
}

function prepareStatement(sql: string): PreparedStatement {
  const pgSql = translatePlaceholders(sql);
  const isInsert = INSERT_RE.test(sql);
  const runSql = pgRunSql(sql);

  return {
    async get(...params: unknown[]): Promise<any | undefined> {
      const res = await withConnectRetry(() => getExecutor().query(pgSql, [...params]));
      return res.rows[0] ?? undefined;
    },
    async all(...params: unknown[]): Promise<any[]> {
      const res = await withConnectRetry(() => getExecutor().query(pgSql, [...params]));
      return res.rows;
    },
    async run(...params: unknown[]): Promise<RunResult> {
      const res = await withConnectRetry(() => getExecutor().query(runSql, [...params]));
      const changes = res.rowCount ?? 0;
      if (isInsert) {
        const row = res.rows?.[0];
        const lastInsertRowid =
          row && typeof row.id === 'number' ? row.id : undefined;
        return lastInsertRowid === undefined
          ? { changes }
          : { changes, lastInsertRowid };
      }
      return { changes };
    },
  };
}

export function getDb(): PgAdapter {
  // Force pool creation (and the DATABASE_URL check) up front.
  getPool();
  return {
    prepare: prepareStatement,
    exec: async (sql: string): Promise<void> => {
      // Must run on the transaction client when inside one —
      // getPool() here silently executed OUTSIDE the transaction
      // (autocommit on another connection), breaking atomicity.
      await withConnectRetry(() => getExecutor().query(sql));
    },
  };
}

export async function withTransaction<T>(
  db: unknown,
  fn: () => Promise<T>
): Promise<T> {
  void db; // signature kept for call-site compatibility; the client comes from AsyncLocalStorage
  const existing = txStore.getStore();
  if (existing) {
    const depth = existing.depth + 1;
    const savepoint = `sp_${depth}`;
    await existing.client.query(`SAVEPOINT ${savepoint}`);
    try {
      const result = await txStore.run(
        { client: existing.client, depth },
        fn
      );
      await existing.client.query(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (err) {
      await existing.client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      throw err;
    }
  }

  const client = await withConnectRetry(() => getPool().connect());
  let clientBroken = false;
  const markBroken = () => {
    clientBroken = true;
  };
  client.once('error', markBroken);
  try {
    await client.query('BEGIN');
    const result = await txStore.run({ client, depth: 1 }, fn);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // already aborted / connection gone; original error matters
      clientBroken = true;
    }
    throw err;
  } finally {
    client.removeListener('error', markBroken);
    // A client whose connection died must be destroyed, never
    // handed to the next request from the pool.
    if (clientBroken) client.release(new Error('connection lost during transaction'));
    else client.release();
  }
}

/**
 * Run `fn` OUTSIDE any ambient transaction: its statements use a
 * pool connection, never the transaction's client. For
 * fire-and-forget side writes (live_version bump) whose failure
 * must not poison the caller's transaction — a failed statement
 * inside a Postgres transaction aborts it, and every following
 * statement then throws 25P02, masking the real error.
 */
export function runOutsideTransaction<T>(fn: () => Promise<T>): Promise<T> {
  return txStore.exit(fn);
}

export async function closePool(): Promise<void> {
  if (pool) {
    const p = pool;
    pool = null;
    await p.end();
  }
}
