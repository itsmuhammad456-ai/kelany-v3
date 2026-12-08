import type { DatabaseSync } from 'node:sqlite';
import type { Migration } from '../connection.ts';

/** Add a column only if it does not already exist (safe re-run). */
function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

/**
 * Migration 049 — guest flag reasons (AI Guest CRM, wave 1 item 4).
 *
 * `guests.vip_level` (STANDARD/GOLD/VIP) and `guests.is_blacklisted`
 * already exist (migration 002), but neither carries a reason — and the
 * assistant must answer «VIP ليه؟» / «في القائمة السوداء ليه؟» with the
 * actual reason, and the check-in warning must show it. This migration
 * adds only the two reason columns; the flags themselves are unchanged.
 *
 * - blacklist_reason: why the guest is blacklisted. Required (non-empty)
 *   by the flags endpoint when blacklisting; cleared on un-blacklisting.
 *   Legacy blacklisted rows keep '' — the UI/assistant then say
 *   «بدون سبب مسجل — راجع المدير» instead of inventing one.
 * - vip_reason: why the guest is VIP/GOLD (e.g. «عميل دائم منذ 2023»).
 *
 * Setting either flag/reason is manager-only (approvals.view), enforced
 * server-side in PATCH /api/guests/:id/flags. Idempotent: columns are
 * added only when missing. No money moves in this migration.
 */
export const migration049: Migration = {
  id: '049',
  name: 'guest_flags_reason',
  up: (db) => {
    addColumnIfMissing(db, 'guests', 'blacklist_reason', "TEXT NOT NULL DEFAULT ''");
    addColumnIfMissing(db, 'guests', 'vip_reason', "TEXT NOT NULL DEFAULT ''");
  }
};
