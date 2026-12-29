/**
 * Pagination parameter parsing (QA 2026-12-27, auditor/tamper round).
 *
 * `Math.min(Math.max(Number(limit), 1), cap)` propagates NaN for
 * `limit=abc` (LIMIT NaN -> Postgres 500, SQLite nonsense) and lets
 * fractional limits (`limit=1.5`) reach SQL. Every list endpoint now
 * parses through here: non-numeric/non-finite -> default, fractional
 * -> floor, always clamped to [1, cap] / offset [0, MAX_OFFSET].
 */
export const MAX_OFFSET = 1_000_000;

function clampInt(raw: unknown, def: number, min: number, max: number): number {
  // Absent/empty means "use the default" — Number('') is 0, which used
  // to clamp every no-limit list to a single row (employees 1/37).
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return def;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** limit/page pair -> { limit, page, offset } with hard caps. */
export function pageParams(
  query: Record<string, unknown>,
  opts: { defaultLimit?: number; maxLimit?: number; limitKey?: string; pageKey?: string } = {}
): { limit: number; page: number; offset: number } {
  const maxLimit = opts.maxLimit ?? 100;
  const limit = clampInt(query[opts.limitKey ?? 'limit'], opts.defaultLimit ?? 25, 1, maxLimit);
  const page = clampInt(query[opts.pageKey ?? 'page'], 1, 1, Math.floor(MAX_OFFSET / limit) + 1);
  return { limit, page, offset: Math.min(MAX_OFFSET, (page - 1) * limit) };
}

/** limit/offset pair (offset-style endpoints). */
export function limitOffsetParams(
  query: Record<string, unknown>,
  opts: { defaultLimit?: number; maxLimit?: number } = {}
): { limit: number; offset: number } {
  const limit = clampInt(query.limit, opts.defaultLimit ?? 25, 1, opts.maxLimit ?? 100);
  const offset = clampInt(query.offset, 0, 0, MAX_OFFSET);
  return { limit, offset };
}

export { clampInt as clampPaginationInt };
