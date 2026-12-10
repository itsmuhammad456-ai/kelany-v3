import type { Migration } from '../connection.ts';

/**
 * Migration 050 — assistant corrections + learned mappings (AI wave 3,
 * item 21: assistant learning from corrections).
 *
 * One table, `assistant_corrections`, is the assistant's memory of
 * what the user taught it — every row is a feedback record, never a
 * ledger write:
 *
 * - kind ALIAS: the user taught the assistant a name/label for a room
 *   or a dish/item («غرفة 101 اسمها الغرفة الذهبية»). from_text is the
 *   user's label (normalised), to_text the canonical reference the
 *   detectors already understand («غرفة 101» / the dish name). ACTIVE
 *   aliases are applied as a text substitution to later questions
 *   (longest first, token-sequence match), so «الغرفة الذهبية فاضية؟»
 *   is answered as «غرفة 101 فاضية؟» — with a provenance note in the
 *   answer («حسب ما قلتلي قبل كده»). Re-teaching the same label
 *   SUPERSEDES the old row (status), never deletes it.
 * - kind INTERPRETATION: the user taught a default reading of an
 *   ambiguous phrase («لما أقول الإيراد قصدي إيراد البوفيه»).
 *   from_text is the ambiguous term, to_text the clarified phrase;
 *   applied by the same substitution mechanism.
 * - kind MONEY_DISPUTE: the user corrected a money figure («لا،
 *   الإيراد مش 5000، الصح 7000»). claimed_value is the figure the
 *   user claims; the LIVE figure is NEVER overwritten — the dispute
 *   is a flag for the manager, and money answers keep coming from
 *   the live ledger while noting the dispute. original_answer keeps
 *   a truncated copy of the assistant answer being corrected.
 * - kind OTHER: any other correction («غرفة 101 مش دبل دي تريبل» —
 *   system data the assistant cannot change from chat; recorded so
 *   the manager can fix it in Rooms).
 *
 * - subject: what the correction is about (room number, dish/item
 *   name, or the metric word for a dispute) — used by the list and by
 *   the dispute note on later money answers.
 * - status: ACTIVE | SUPERSEDED | RESOLVED. A dispute is RESOLVED
 *   only by a manager marking it so (a future UI step); nothing in
 *   this migration resolves anything by itself.
 * - user_id: who taught it. The corrections LIST shows a manager
 *   (accounting.view) every row for the property; anyone else sees
 *   only their own rows.
 *
 * Privacy: the table stores the user's own words (correction_text)
 * and the assistant's own answer (original_answer) — never a salary,
 * never a national ID (the service refuses to record a dispute whose
 * subject is a salary word). The list answer never echoes raw
 * correction text — only structured fields (kind, subject, from→to,
 * claimed value, who, day+month date) — so an arbitrary number typed
 * in a correction can never leak through the list.
 *
 * Idempotent: CREATE TABLE / INDEX IF NOT EXISTS. Safe to re-run. No
 * money moves in this migration.
 */
export const migration050: Migration = {
  id: '050',
  name: 'assistant_corrections',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS assistant_corrections (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        user_id INTEGER REFERENCES users(id),
        kind TEXT NOT NULL CHECK (kind IN ('ALIAS', 'INTERPRETATION', 'MONEY_DISPUTE', 'OTHER')),
        subject TEXT NOT NULL DEFAULT '',
        from_text TEXT NOT NULL DEFAULT '',
        to_text TEXT NOT NULL DEFAULT '',
        correction_text TEXT NOT NULL DEFAULT '',
        original_answer TEXT NOT NULL DEFAULT '',
        claimed_value REAL,
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUPERSEDED', 'RESOLVED')),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_assistant_corrections_property
        ON assistant_corrections(property_id, status, created_at)
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_assistant_corrections_user
        ON assistant_corrections(property_id, user_id, created_at)
    `);
  }
};
