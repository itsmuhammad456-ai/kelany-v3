-- Migration 082 (QA27 2026-12-27): settings-mid-flight snapshots.
-- Freeze the effective tax/service/city/half-day/cancel/no-show policy
-- and channel commission on each stay at booking creation, and the
-- approver roles + effective SoD on each approval request, so a
-- settings change mid-flight never reprices or redirects open work.
-- NULL = legacy row (derive/fall back as documented in the SQLite
-- migration 082). Idempotent.
ALTER TABLE stays ADD COLUMN IF NOT EXISTS tax_rate_snapshot double precision;
ALTER TABLE stays ADD COLUMN IF NOT EXISTS service_rate_snapshot double precision;
ALTER TABLE stays ADD COLUMN IF NOT EXISTS city_tax_rate_snapshot double precision;
ALTER TABLE stays ADD COLUMN IF NOT EXISTS half_day_percent_snapshot double precision;
ALTER TABLE stays ADD COLUMN IF NOT EXISTS cancel_free_days_snapshot double precision;
ALTER TABLE stays ADD COLUMN IF NOT EXISTS cancel_fee_nights_snapshot double precision;
ALTER TABLE stays ADD COLUMN IF NOT EXISTS no_show_fee_nights_snapshot double precision;
ALTER TABLE stays ADD COLUMN IF NOT EXISTS channel_commission_rate_snapshot double precision;
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS approver_role_code_snapshot text;
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS second_approver_role_code_snapshot text;
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS require_sod_snapshot boolean;
