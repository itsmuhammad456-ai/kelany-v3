import type { Migration } from '../connection.ts';

/**
 * Migration 096 — assistant learning v2 (Muhammad, 2026-12-28:
 * «عايز ذكاء الاصطناعي بتع سيستم يتعلم» + role-scoped questions).
 *
 * Extends the wave-3 corrections memory (050) into a governed
 * learning store — still NEVER a ledger write:
 *
 * - assistant_corrections gains kinds PREFERENCE (reply style:
 *   brief / address-me-as) and OPERATING_RULE (a manager-decided
 *   operating rule the assistant may REMIND about, never execute),
 *   statuses PENDING (an employee proposal awaiting a manager —
 *   NOT applied), DISABLED (manager switched it off) and REJECTED,
 *   plus category / scope (PROPERTY vs PERSONAL preference) /
 *   source (CHAT / FEEDBACK / MANAGER_PAGE) / reviewed_by/at /
 *   updated_at. SQLite cannot alter a CHECK, so the table is
 *   rebuilt (pattern of 018/092) preserving every row.
 * - assistant_feedback: صح/غلط + suggestion rating per answer.
 *   Stores intent + verdict + rating only — never the question or
 *   answer text, never a name, salary or national ID.
 * - assistant_learning_audit: every learning change (teach,
 *   propose, approve, reject, edit, disable, enable, delete,
 *   clear-all, feedback) with actor + structured detail.
 * - assistant_usage_stats: AGGREGATE question counts per
 *   property/day/hour/intent/role — no user id, no text — the raw
 *   material for the manager's pattern suggestions. Guest-service
 *   patterns are aggregated from guest_service_requests at read
 *   time (counts by type/hour only, no guest data).
 *
 * PG twin: server/db/migrations-pg/schema-ap.sql.
 */
export const migration096: Migration = {
  id: '096',
  name: 'assistant_learning_v2',
  up: (db) => {
    const sqlRow = db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='assistant_corrections'")
      .get() as { sql: string } | undefined;
    if (sqlRow && !sqlRow.sql.includes('PREFERENCE')) {
      db.exec('PRAGMA foreign_keys=OFF');
      try {
        db.exec(`
          CREATE TABLE assistant_corrections_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            property_id INTEGER NOT NULL REFERENCES properties(id),
            user_id INTEGER REFERENCES users(id),
            kind TEXT NOT NULL CHECK (kind IN ('ALIAS','INTERPRETATION','MONEY_DISPUTE','OTHER','PREFERENCE','OPERATING_RULE')),
            subject TEXT NOT NULL DEFAULT '',
            from_text TEXT NOT NULL DEFAULT '',
            to_text TEXT NOT NULL DEFAULT '',
            correction_text TEXT NOT NULL DEFAULT '',
            original_answer TEXT NOT NULL DEFAULT '',
            claimed_value REAL,
            status TEXT NOT NULL DEFAULT 'ACTIVE'
              CHECK (status IN ('ACTIVE','SUPERSEDED','RESOLVED','PENDING','DISABLED','REJECTED')),
            category TEXT NOT NULL DEFAULT '',
            scope TEXT NOT NULL DEFAULT 'PROPERTY' CHECK (scope IN ('PROPERTY','PERSONAL')),
            source TEXT NOT NULL DEFAULT 'CHAT' CHECK (source IN ('CHAT','FEEDBACK','MANAGER_PAGE')),
            reviewed_by INTEGER REFERENCES users(id),
            reviewed_at TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT
          );
          INSERT INTO assistant_corrections_new
            (id, property_id, user_id, kind, subject, from_text, to_text,
             correction_text, original_answer, claimed_value, status, created_at)
          SELECT id, property_id, user_id, kind, subject, from_text, to_text,
                 correction_text, original_answer, claimed_value, status, created_at
          FROM assistant_corrections;
          DROP TABLE assistant_corrections;
          ALTER TABLE assistant_corrections_new RENAME TO assistant_corrections;
        `);
      } finally {
        db.exec('PRAGMA foreign_keys=ON');
      }
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_assistant_corrections_property
        ON assistant_corrections(property_id, status, created_at);
      CREATE INDEX IF NOT EXISTS idx_assistant_corrections_user
        ON assistant_corrections(property_id, user_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_assistant_corrections_kind
        ON assistant_corrections(property_id, kind, status);

      CREATE TABLE IF NOT EXISTS assistant_feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        user_id INTEGER REFERENCES users(id),
        intent TEXT NOT NULL DEFAULT '',
        verdict TEXT NOT NULL CHECK (verdict IN ('CORRECT','WRONG','SUGGESTION')),
        rating INTEGER,
        correction_id INTEGER,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_assistant_feedback_property
        ON assistant_feedback(property_id, created_at);

      CREATE TABLE IF NOT EXISTS assistant_learning_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        correction_id INTEGER,
        actor_user_id INTEGER REFERENCES users(id),
        action TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_assistant_learning_audit_property
        ON assistant_learning_audit(property_id, created_at);

      CREATE TABLE IF NOT EXISTS assistant_usage_stats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        day TEXT NOT NULL,
        hour INTEGER NOT NULL,
        intent TEXT NOT NULL,
        role_code TEXT NOT NULL DEFAULT '',
        ask_count INTEGER NOT NULL DEFAULT 0,
        UNIQUE (property_id, day, hour, intent, role_code)
      );
      CREATE INDEX IF NOT EXISTS idx_assistant_usage_stats_property
        ON assistant_usage_stats(property_id, day);
    `);
  }
};
