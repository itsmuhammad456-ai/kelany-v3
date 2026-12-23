-- Migration 075 (room photos permission / رفع صور الغرف) ships separately:
-- the live cloud ledger holds 001-074, so 075 must apply alone.
-- No schema change: rooms.images_json (002) + private bucket
-- `room-photos` already exist. Seeds permission rooms.photos and
-- grants it to every role holding rooms.manage (routes accept
-- rooms.manage OR rooms.photos, so this is additive only).
INSERT INTO permissions (code, module, name_ar, name_en)
VALUES ('rooms.photos', 'rooms', 'رفع وترتيب وحذف صور الغرف', 'Upload, Reorder & Delete Room Photos')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT rp.role_id, p.id
FROM role_permissions rp
JOIN permissions manage ON manage.id = rp.permission_id AND manage.code = 'rooms.manage'
JOIN permissions p ON p.code = 'rooms.photos'
ON CONFLICT DO NOTHING;
