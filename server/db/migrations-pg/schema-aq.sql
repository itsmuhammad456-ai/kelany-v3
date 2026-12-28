-- Migration 094: tours page redesign. Direct tour collections freeze
-- their FX terms on the booking row (same pay_* shape as 092), the
-- operating company is snapshotted on the booking so catalog edits
-- never move a past due, and tours.manage gates catalog edits to
-- the manager. Boolean columns are real booleans; the service binds
-- JS booleans (never 0/1). Twin of 094_tours_catalog_fx.ts.

ALTER TABLE tour_bookings ADD COLUMN IF NOT EXISTS supplier_id bigint;
ALTER TABLE tour_bookings ADD COLUMN IF NOT EXISTS pay_currency text;
ALTER TABLE tour_bookings ADD COLUMN IF NOT EXISTS pay_original_amount numeric(19,4);
ALTER TABLE tour_bookings ADD COLUMN IF NOT EXISTS pay_exchange_rate numeric(19,8);
ALTER TABLE tour_bookings ADD COLUMN IF NOT EXISTS pay_exchange_rate_source text NOT NULL DEFAULT '';
ALTER TABLE tour_bookings ADD COLUMN IF NOT EXISTS pay_exchange_rate_at timestamptz;
ALTER TABLE tour_bookings ADD COLUMN IF NOT EXISTS pay_exchange_rate_stale boolean NOT NULL DEFAULT false;
ALTER TABLE tour_bookings ADD COLUMN IF NOT EXISTS pay_manual_rate_override boolean NOT NULL DEFAULT false;

UPDATE tour_bookings tb SET supplier_id = t.supplier_id
FROM tours t WHERE t.id = tb.tour_id AND tb.supplier_id IS NULL;

INSERT INTO permissions (code, module, name_ar, name_en)
VALUES ('tours.manage', 'tours', 'إدارة كتالوج الرحلات', 'Manage Tour Catalog')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r, permissions p
WHERE r.code IN ('SYSTEM_ADMIN', 'HOTEL_MANAGER') AND p.code = 'tours.manage'
ON CONFLICT DO NOTHING;
