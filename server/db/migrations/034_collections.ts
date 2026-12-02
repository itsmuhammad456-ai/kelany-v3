import type { Migration } from '../connection.ts';

/**
 * Migration 034 — Daily collection reminders (تذكير التحصيل اليومي).
 *
 * Real case: a guest books 4 days and pays DAY BY DAY. The reminder is a
 * neat, organized window the receptionist closes himself — never a modal
 * that traps focus or blocks the screen behind it. Management sets HOW
 * MANY TIMES it appears (per day or per shift); the badge + openable
 * list stay available in between.
 *
 * - bookings.payment_schedule: 'FULL' | 'DEPOSIT_BALANCE' | 'PER_DAY'
 *   (first-class, chosen in the wizard, shown on the card).
 * - bookings.reminder_interval_days: per-booking reminder rhythm
 *   (1 = daily, default; e.g. 3 = remind every 3 days).
 * - bookings.last_reminder_at: date (YYYY-MM-DD, hotel timezone) the
 *   booking was last included in a shown reminder window / bell.
 * - bookings.pay_later: trusted guest — pays later (e.g. a company
 *   will pay, date unknown). Reminder becomes a MANAGER follow-up,
 *   never a receptionist collection nag. The balance due stays real
 *   and visible everywhere — this flag only changes the reminder tone.
 * - bookings.pay_later_note: who will pay / any note (e.g. company name).
 * - collection_reminder_state: one row per property — the shown-count
 *   for the current period (day = calendar date, shift = open fd_shift
 *   id), so the management-set count is enforced server-side and
 *   resets when the period changes.
 * - hotel_settings key `collection_reminder_frequency` (KV, no DDL):
 *   'day1' | 'day2' | 'day3' | 'shift1' | 'shift2' — default 'day2'.
 *   Read/written through settingsService; see getCollectionReminderFrequency.
 *
 * Idempotent: columns are added only when missing, the state table uses
 * IF NOT EXISTS. Safe to re-run. No money moves in this migration.
 */
export const migration034: Migration = {
  id: '034',
  name: 'daily_collection_reminders',
  up: (db) => {
    const tableCols = (table: string): Set<string> => {
      try {
        const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        return new Set(rows.map((r) => r.name));
      } catch {
        return new Set();
      }
    };
    const addColumn = (table: string, name: string, ddl: string) => {
      if (!tableCols(table).has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
    };

    addColumn('bookings', 'payment_schedule', "TEXT NOT NULL DEFAULT 'FULL' CHECK (payment_schedule IN ('FULL','DEPOSIT_BALANCE','PER_DAY'))");
    addColumn('bookings', 'reminder_interval_days', 'INTEGER NOT NULL DEFAULT 1');
    addColumn('bookings', 'last_reminder_at', 'TEXT');
    addColumn('bookings', 'pay_later', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('bookings', 'pay_later_note', "TEXT NOT NULL DEFAULT ''");

    db.exec(`
      CREATE TABLE IF NOT EXISTS collection_reminder_state (
        property_id INTEGER PRIMARY KEY REFERENCES properties(id),
        period_key TEXT NOT NULL DEFAULT '',
        shown_count INTEGER NOT NULL DEFAULT 0,
        last_shown_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
  }
};
