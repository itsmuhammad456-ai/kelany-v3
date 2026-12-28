import type { Migration } from '../connection.ts';
import { DEFAULT_ROUTING } from '../../services/notificationRouting.ts';

/**
 * Migration 088 — guest service portal (بوابة خدمات النزيل بالـQR).
 *
 * Inspired by smart-room GRMS demos but fitted to this hotel: no
 * smart lights/curtains/AC, just a per-stay QR link the guest opens
 * on their phone (no login) to request cleaning, DND, amenities,
 * maintenance, front-desk help, a paid buffet order charged to the
 * room, a message to management, or SOS — and to follow each
 * request's status.
 *
 * - `guest_portal_tokens`: one row per stay (UNIQUE stay_id). Only
 *   the SHA-256 hash of the link token is stored; re-issuing rotates
 *   it (old QR dies at once). The link dies at checkout/cancel —
 *   enforced in the service against the stay status, plus expires_at.
 * - `guest_service_requests`: every guest request as a task routed
 *   to a department (FRONT_DESK / HOUSEKEEPING / MAINTENANCE /
 *   BUFFET / MANAGEMENT) with status NEW → RECEIVED → IN_PROGRESS →
 *   DONE (or REJECTED / CANCELLED). DND is a request row whose open
 *   state IS the do-not-disturb flag. Paid buffet orders link to the
 *   pos_orders row created on the room account (fb_order_id).
 * - Permissions guest_portal.view / .issue / .manage. Department
 *   scoping is enforced server-side in the service (housekeeping
 *   sees only its queue, buffet only its orders, management
 *   messages only for managers).
 * - Notification routing for GUEST_SERVICE_REQUEST (bell) and
 *   GUEST_SOS (phone push for manager/front-desk/reception).
 *
 * Guide settings (Wi-Fi, buffet times, front-desk phone, info) live
 * in hotel_settings KV — empty by default, never invented.
 */
export const migration088: Migration = {
  id: '088',
  name: 'guest_portal',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS guest_portal_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        stay_id INTEGER NOT NULL UNIQUE REFERENCES stays(id),
        booking_id INTEGER NOT NULL REFERENCES bookings(id),
        guest_id INTEGER REFERENCES guests(id),
        token_hash TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'ACTIVE'
          CHECK (status IN ('ACTIVE','REVOKED')),
        expires_at TEXT NOT NULL,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT,
        revoked_at TEXT,
        revoked_by INTEGER REFERENCES users(id)
      );
      CREATE INDEX IF NOT EXISTS idx_guest_portal_tokens_property
        ON guest_portal_tokens(property_id, status, expires_at);

      CREATE TABLE IF NOT EXISTS guest_service_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        stay_id INTEGER NOT NULL REFERENCES stays(id),
        booking_id INTEGER NOT NULL REFERENCES bookings(id),
        guest_id INTEGER REFERENCES guests(id),
        room_id INTEGER REFERENCES rooms(id),
        type TEXT NOT NULL,
        department TEXT NOT NULL
          CHECK (department IN ('FRONT_DESK','HOUSEKEEPING','MAINTENANCE','BUFFET','MANAGEMENT')),
        status TEXT NOT NULL DEFAULT 'NEW'
          CHECK (status IN ('NEW','RECEIVED','IN_PROGRESS','DONE','REJECTED','CANCELLED')),
        title_ar TEXT NOT NULL DEFAULT '',
        title_en TEXT NOT NULL DEFAULT '',
        details TEXT NOT NULL DEFAULT '',
        scheduled_at TEXT,
        payload_json TEXT NOT NULL DEFAULT '{}',
        amount REAL NOT NULL DEFAULT 0,
        fb_order_id INTEGER,
        staff_note TEXT NOT NULL DEFAULT '',
        handled_by INTEGER REFERENCES users(id),
        handled_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_guest_requests_board
        ON guest_service_requests(property_id, status, department, created_at);
      CREATE INDEX IF NOT EXISTS idx_guest_requests_stay
        ON guest_service_requests(stay_id, created_at);
    `);

    const perms: Array<[string, string, string, string[]]> = [
      [
        'guest_portal.view',
        'عرض طلبات بوابة النزيل',
        'View Guest Portal Requests',
        ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'FRONT_DESK_MANAGER', 'RECEPTIONIST', 'HOUSEKEEPING_SUPERVISOR', 'HOUSEKEEPING_STAFF', 'MAINTENANCE_STAFF', 'BUFFET_STAFF', 'RESTAURANT_MANAGER']
      ],
      [
        'guest_portal.issue',
        'إصدار رابط بوابة النزيل QR',
        'Issue Guest Portal QR Link',
        ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'FRONT_DESK_MANAGER', 'RECEPTIONIST']
      ],
      [
        'guest_portal.manage',
        'متابعة طلبات بوابة النزيل وتغيير حالتها',
        'Handle Guest Portal Requests',
        ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'FRONT_DESK_MANAGER', 'RECEPTIONIST', 'HOUSEKEEPING_SUPERVISOR', 'HOUSEKEEPING_STAFF', 'MAINTENANCE_STAFF', 'BUFFET_STAFF', 'RESTAURANT_MANAGER']
      ]
    ];
    for (const [code, nameAr, nameEn, roles] of perms) {
      db.prepare(
        `INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en) VALUES (?, 'guest_portal', ?, ?)`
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
      if (rule.type === 'GUEST_SERVICE_REQUEST' || rule.type === 'GUEST_SOS') {
        insRule.run(rule.type, rule.roleCode, rule.channel);
      }
    }
  }
};
