import type { Migration } from '../connection.ts';

/**
 * Migration 075 — room photos uploader (رفع صور الغرف من الشاشة).
 *
 * No schema change: rooms.images_json (migration 002) already holds
 * the ordered photo keys and the private Supabase bucket
 * `room-photos` already exists. This only seeds the fine-grained
 * permission `rooms.photos` (رفع وترتيب وحذف صور الغرف) and grants
 * it to every role that already holds `rooms.manage`, so nobody who
 * could manage rooms loses anything and the manager can later give
 * photo-only access (e.g. housekeeping) from the roles screen
 * without handing over room prices. The routes accept
 * `rooms.manage` OR `rooms.photos`, so the feature also works on a
 * DB where this migration has not run yet.
 */
export const migration075: Migration = {
  id: '075',
  name: 'room_photos_permission',
  up: (db) => {
    const perms = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'permissions'`).get() as
      | { name: string }
      | undefined;
    if (!perms) return;
    db.prepare(
      `INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en) VALUES (?, ?, ?, ?)`
    ).run('rooms.photos', 'rooms', 'رفع وترتيب وحذف صور الغرف', 'Upload, Reorder & Delete Room Photos');
    db.exec(`
      INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
      SELECT rp.role_id, p.id
      FROM role_permissions rp
      JOIN permissions manage ON manage.id = rp.permission_id AND manage.code = 'rooms.manage'
      JOIN permissions p ON p.code = 'rooms.photos'
    `);
  }
};
