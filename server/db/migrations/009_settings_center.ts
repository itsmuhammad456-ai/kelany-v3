import type { Migration } from '../connection.ts';

/**
 * Migration 009 — Settings Center: every hotel policy that used to be a
 * hardcoded assumption now has a home on the property row, so the same
 * code can serve ANY hotel.
 *
 * What was hardcoded before this migration (Phase 0 audit):
 * - Cancellation fee: "no fee if >1 day before check-in, else one night"
 *   (reservationService.cancelStay) — now cancel_free_days / cancel_fee_nights.
 * - No-show fee: same 1-night rule — now no_show_fee_nights.
 * - Deposit: always blocks check-in when unpaid — now deposit_block_checkin,
 *   plus a hotel-wide default deposit_percent (per-booking override wins).
 * - Tax/service: rates on properties, but no on/off switch — now
 *   tax_enabled / service_charge_enabled / city_tax_enabled. Rates of 0
 *   already meant "off"; the switch makes the intent explicit and lets the
 *   UI hide the toggle when the hotel never charges tax.
 * - F&B/POS tax: operationsRoutes always applied properties.tax_rate —
 *   now pos_tax_enabled (default off, matching the booking rule).
 * - Half-day times: only a percent existed (hotel_settings.half_day_percent)
 *   — now half_day_checkin_time / half_day_checkout_time.
 * - FX provider order: open.er-api.com then frankfurter, fixed in code —
 *   now fx_source_primary / fx_source_fallback.
 * - Payment methods: fixed list CASH/CARD/BANK_TRANSFER/CHEQUE/CORPORATE_AR
 *   in the payments CHECK constraint and in the UI — enabling/disabling is
 *   a hotel_settings key (payment_methods_enabled, JSON list), no schema
 *   change needed; the CHECK stays as the allowed universe.
 * - Default language / guest capacity: 'ar' and 2 adults hardcoded in the
 *   UI — now default_language / default_adults / default_children.
 * - Onboarding: hotel_settings key onboarding_completed (default '1' for
 *   existing properties, seeded here, so existing hotels are never nagged;
 *   a new hotel runs the setup wizard and flips it to '1').
 *
 * Defaults reproduce the previous behaviour exactly, except tax/service
 * which were already defaulted to 0/0 in migration 001 + seed. Existing
 * bookings keep their stored amounts — these columns only steer FUTURE
 * pricing; nothing here rewrites a stay or a payment.
 */
const NEW_COLUMNS: Array<{ name: string; ddl: string }> = [
  { name: 'tax_enabled', ddl: 'tax_enabled INTEGER NOT NULL DEFAULT 0' },
  { name: 'service_charge_enabled', ddl: 'service_charge_enabled INTEGER NOT NULL DEFAULT 0' },
  { name: 'city_tax_enabled', ddl: 'city_tax_enabled INTEGER NOT NULL DEFAULT 0' },
  { name: 'pos_tax_enabled', ddl: 'pos_tax_enabled INTEGER NOT NULL DEFAULT 0' },
  { name: 'deposit_percent', ddl: 'deposit_percent REAL NOT NULL DEFAULT 0' },
  { name: 'deposit_block_checkin', ddl: 'deposit_block_checkin INTEGER NOT NULL DEFAULT 1' },
  { name: 'cancel_free_days', ddl: 'cancel_free_days INTEGER NOT NULL DEFAULT 1' },
  { name: 'cancel_fee_nights', ddl: 'cancel_fee_nights REAL NOT NULL DEFAULT 1' },
  { name: 'no_show_fee_nights', ddl: 'no_show_fee_nights REAL NOT NULL DEFAULT 1' },
  { name: 'half_day_checkin_time', ddl: "half_day_checkin_time TEXT NOT NULL DEFAULT '08:00'" },
  { name: 'half_day_checkout_time', ddl: "half_day_checkout_time TEXT NOT NULL DEFAULT '18:00'" },
  { name: 'default_language', ddl: "default_language TEXT NOT NULL DEFAULT 'ar'" },
  { name: 'default_adults', ddl: 'default_adults INTEGER NOT NULL DEFAULT 2' },
  { name: 'default_children', ddl: 'default_children INTEGER NOT NULL DEFAULT 0' },
  { name: 'fx_source_primary', ddl: "fx_source_primary TEXT NOT NULL DEFAULT 'open.er-api.com'" },
  { name: 'fx_source_fallback', ddl: "fx_source_fallback TEXT NOT NULL DEFAULT 'frankfurter'" }
];

export const migration009: Migration = {
  id: '009',
  name: 'settings_center_policies',
  up: (db) => {
    const existing = new Set(
      (db.prepare('PRAGMA table_info(properties)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    for (const col of NEW_COLUMNS) {
      if (!existing.has(col.name)) {
        db.exec(`ALTER TABLE properties ADD COLUMN ${col.ddl}`);
      }
    }
    // Existing hotels are already set up: never nag them with onboarding.
    db.prepare(
      `INSERT OR IGNORE INTO hotel_settings (property_id, setting_key, setting_value)
       SELECT id, 'onboarding_completed', '1' FROM properties`
    ).run();
  }
};
