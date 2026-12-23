import type { Migration } from '../connection.ts';
import { DEFAULT_ROUTING } from '../../services/notificationRouting.ts';

/**
 * Migration 076 — guest reviews after checkout (تقييمات النزلاء).
 *
 * - `guest_review_invites`: one row per stay (UNIQUE stay_id). Only the
 *   SHA-256 hash of the link token is stored — the plaintext token is
 *   shown once when reception (re)issues the link and never persisted,
 *   so a DB leak cannot mint review links. Re-issuing rotates the hash
 *   (the old link dies at once). `expires_at` is an ISO-8601 UTC string
 *   compared in JS, identical on SQLite and Postgres (text column in
 *   the PG twin, schema-ad.sql).
 * - `guest_reviews`: the submitted review. UNIQUE(stay_id) and
 *   UNIQUE(invite_id) are the hard one-review-per-stay guarantee — the
 *   service checks first for a friendly Arabic error, the constraint
 *   wins any race. Category ratings are optional (NULL = skipped).
 *   The comment is stored as plain text and only ever rendered as a
 *   React text node (never innerHTML), so markup in it is inert.
 * - Permissions `reviews.view` (manager list/averages) and
 *   `reviews.invite` (issue/revoke links, sees guest phone for the
 *   WhatsApp share). SYSTEM_ADMIN/HOTEL_MANAGER hold all by seed map;
 *   explicit grants cover existing DBs. FRONT_DESK_MANAGER gets both,
 *   RECEPTIONIST only `reviews.invite` (can send the link, cannot read
 *   the reviews — a low rating is the manager's to see first).
 * - Notification routing rows for GUEST_REVIEW_LOW (migration 043
 *   pattern; fresh DBs fall back to DEFAULT_ROUTING).
 *
 * Settings live in hotel_settings KV (no columns): review_enabled,
 * review_invite_days, review_low_threshold, review_whatsapp_template.
 */
export const migration076: Migration = {
  id: '076',
  name: 'guest_reviews',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS guest_review_invites (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        stay_id INTEGER NOT NULL UNIQUE REFERENCES stays(id),
        booking_id INTEGER NOT NULL REFERENCES bookings(id),
        guest_id INTEGER REFERENCES guests(id),
        token_hash TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'PENDING'
          CHECK (status IN ('PENDING','SUBMITTED','REVOKED')),
        expires_at TEXT NOT NULL,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT,
        submitted_at TEXT,
        revoked_at TEXT,
        revoked_by INTEGER REFERENCES users(id)
      );
      CREATE INDEX IF NOT EXISTS idx_review_invites_property
        ON guest_review_invites(property_id, status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_review_invites_booking
        ON guest_review_invites(property_id, booking_id);

      CREATE TABLE IF NOT EXISTS guest_reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        stay_id INTEGER NOT NULL UNIQUE REFERENCES stays(id),
        booking_id INTEGER NOT NULL REFERENCES bookings(id),
        guest_id INTEGER REFERENCES guests(id),
        invite_id INTEGER NOT NULL UNIQUE REFERENCES guest_review_invites(id),
        overall_rating INTEGER NOT NULL CHECK (overall_rating BETWEEN 1 AND 5),
        cleanliness_rating INTEGER CHECK (cleanliness_rating IS NULL OR cleanliness_rating BETWEEN 1 AND 5),
        staff_rating INTEGER CHECK (staff_rating IS NULL OR staff_rating BETWEEN 1 AND 5),
        comfort_rating INTEGER CHECK (comfort_rating IS NULL OR comfort_rating BETWEEN 1 AND 5),
        food_rating INTEGER CHECK (food_rating IS NULL OR food_rating BETWEEN 1 AND 5),
        value_rating INTEGER CHECK (value_rating IS NULL OR value_rating BETWEEN 1 AND 5),
        comment TEXT NOT NULL DEFAULT '',
        ip_hash TEXT NOT NULL DEFAULT '',
        submitted_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_guest_reviews_property
        ON guest_reviews(property_id, submitted_at);
      CREATE INDEX IF NOT EXISTS idx_guest_reviews_rating
        ON guest_reviews(property_id, overall_rating);
    `);

    const perms: Array<[string, string, string, string[]]> = [
      ['reviews.view', 'عرض تقييمات النزلاء', 'View Guest Reviews', ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'FRONT_DESK_MANAGER']],
      ['reviews.invite', 'إرسال روابط تقييم النزلاء', 'Send Guest Review Links', ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'FRONT_DESK_MANAGER', 'RECEPTIONIST']]
    ];
    for (const [code, nameAr, nameEn, roles] of perms) {
      db.prepare(
        `INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en) VALUES (?, 'reviews', ?, ?)`
      ).run(code, nameAr, nameEn);
      for (const roleCode of roles) {
        db.prepare(
          `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
           SELECT r.id, p.id FROM roles r, permissions p
           WHERE r.code = ? AND p.code = ?`
        ).run(roleCode, code);
      }
    }

    const insRule = db.prepare(
      `INSERT OR IGNORE INTO notification_routing_rules (property_id, type, target_role_code, channel)
       SELECT p.id, ?, ?, ? FROM properties p`
    );
    for (const rule of DEFAULT_ROUTING) {
      if (rule.type === 'GUEST_REVIEW_LOW') insRule.run(rule.type, rule.roleCode, rule.channel);
    }
  }
};
