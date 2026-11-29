import type { Migration } from '../connection.ts';

/**
 * Migration 014 — wire in the two dead settings (audit item J).
 *
 * Until now `city_tax_enabled` / `city_tax_rate` and
 * `no_show_fee_nights` existed in Settings and were editable, but no
 * code ever read them — a setting that promises behaviour it never
 * performs. Both are now real, and both stay OPT-IN / DEFAULT-OFF,
 * like every other tax in Kelany (Muhammad charges no tax by default):
 *
 * - City tax: when `city_tax_enabled` is on, each stay adds
 *   `city_tax_rate`% of its room subtotal as a separate line
 *   (`stays.city_tax_amount`), inside the stay total so the booking
 *   total, the folio and the invoice all include it — and shown as its
 *   own line whenever it is > 0, never silently folded in. At check-in
 *   it is credited to the new liability account 2203 CITY_TAX_PAYABLE
 *   (money owed to the city, not VAT), mirroring the VAT/service lines.
 *   When the setting is off (the fresh-install default) the amount is
 *   exactly 0 and no line appears anywhere.
 * - No-show fee: no schema change — it reuses the cancellation-fee
 *   path. The new mark-no-show action (reservationService.markStayNoShow)
 *   charges `no_show_fee_nights` × the stay's nightly rate as a folio
 *   charge with a balanced journal entry, and writes an Arabic audit
 *   row. With the default of 1 night the fee is one night's rate.
 */
export const migration014: Migration = {
  id: '014',
  name: 'city_tax_no_show',
  up: (db) => {
    const cols = db.prepare("PRAGMA table_info(stays)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'city_tax_amount')) {
      db.exec("ALTER TABLE stays ADD COLUMN city_tax_amount REAL NOT NULL DEFAULT 0");
    }

    // City-tax payable account (fresh installs get it from seed.ts too).
    const props = db.prepare('SELECT id FROM properties').all() as Array<{ id: number }>;
    for (const prop of props) {
      const ex = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(prop.id, '2203') as
        | { id: number }
        | undefined;
      if (!ex) {
        db.prepare(
          "INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, is_postable, system_role) VALUES (?, '2203', 'ضريبة المدينة المستحقة', 'City Tax Payable', 'LIABILITY', 1, 'CITY_TAX_PAYABLE')"
        ).run(prop.id);
      }
    }
  }
};
