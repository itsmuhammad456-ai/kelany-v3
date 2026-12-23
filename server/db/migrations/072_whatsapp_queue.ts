import type { Migration } from '../connection.ts';

/**
 * Migration 072 — guest WhatsApp messages (رسائل واتساب آلية للنزيل).
 *
 * whatsapp_templates: the three editable Arabic templates per property
 * (booking confirmation / pre-arrival reminder / thank-you after
 * departure). Defaults are seeded lazily by whatsappQueueService so a
 * new property gets them without a data migration.
 * whatsapp_queue: one row per generated message — PENDING until the
 * receptionist taps the wa.me link (SENT) or dismisses it (SKIPPED,
 * with the reason: no valid phone, template disabled, manual skip…).
 * dedup_key is UNIQUE per property, so booking/checkout events and
 * the pre-arrival generator can fire any number of times and still
 * produce exactly one row per booking + template.
 * Permissions: whatsapp.view / whatsapp.send for the desk,
 * whatsapp.templates.manage for managers. No paid API anywhere —
 * sending is a manual wa.me deep link from the receptionist's device.
 */
export const migration072: Migration = {
  id: '072',
  name: 'whatsapp_queue',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS whatsapp_templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL CHECK (code IN ('BOOKING_CONFIRMATION','PRE_ARRIVAL','THANK_YOU')),
        name_ar TEXT NOT NULL,
        body_ar TEXT NOT NULL,
        is_enabled INTEGER NOT NULL DEFAULT 1,
        updated_by INTEGER REFERENCES users(id),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, code)
      );
      CREATE TABLE IF NOT EXISTS whatsapp_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        booking_id INTEGER NOT NULL REFERENCES bookings(id),
        guest_id INTEGER REFERENCES guests(id),
        template_code TEXT NOT NULL CHECK (template_code IN ('BOOKING_CONFIRMATION','PRE_ARRIVAL','THANK_YOU')),
        dedup_key TEXT NOT NULL,
        phone TEXT NOT NULL DEFAULT '',
        message_body TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT','SKIPPED')),
        skip_reason TEXT NOT NULL DEFAULT '',
        scheduled_for TEXT NOT NULL DEFAULT '',
        created_by INTEGER REFERENCES users(id),
        sent_by INTEGER REFERENCES users(id),
        sent_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, dedup_key)
      );
      CREATE INDEX IF NOT EXISTS idx_whatsapp_queue_list
        ON whatsapp_queue(property_id, status, scheduled_for, id);
      CREATE INDEX IF NOT EXISTS idx_whatsapp_queue_booking
        ON whatsapp_queue(property_id, booking_id);
    `);

    // Permissions for existing DBs (fresh DBs get them from the seed).
    const perms: Array<[string, string, string]> = [
      ['whatsapp.view', 'عرض طابور رسائل واتساب للنزلاء', 'View Guest WhatsApp Queue'],
      ['whatsapp.send', 'إرسال رسائل واتساب للنزلاء (رابط يدوي)', 'Send Guest WhatsApp Messages (manual link)'],
      ['whatsapp.templates.manage', 'تعديل قوالب رسائل واتساب', 'Manage WhatsApp Message Templates']
    ];
    const insertPerm = db.prepare(
      `INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en) VALUES (?, 'whatsapp', ?, ?)`
    );
    for (const [code, ar, en] of perms) insertPerm.run(code, ar, en);

    const grant = (roleCode: string, codes: string[]) => {
      const role = db.prepare('SELECT id FROM roles WHERE code = ?').get(roleCode) as { id: number } | undefined;
      if (!role) return;
      for (const code of codes) {
        const perm = db.prepare('SELECT id FROM permissions WHERE code = ?').get(code) as { id: number } | undefined;
        if (!perm) continue;
        db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)').run(role.id, perm.id);
      }
    };
    grant('SYSTEM_ADMIN', ['whatsapp.view', 'whatsapp.send', 'whatsapp.templates.manage']);
    grant('HOTEL_MANAGER', ['whatsapp.view', 'whatsapp.send', 'whatsapp.templates.manage']);
    grant('FRONT_DESK_MANAGER', ['whatsapp.view', 'whatsapp.send']);
    grant('RECEPTIONIST', ['whatsapp.view', 'whatsapp.send']);
  }
};
