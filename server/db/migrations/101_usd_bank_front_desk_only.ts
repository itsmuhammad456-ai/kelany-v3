import type { Migration } from '../connection.ts';

/**
 * Migration 101 — USD bank account belongs to accommodation only
 * (Muhammad, 2026-12-29): «انا اخترت دولار ليه ظهر ليه تحويل بنكي
 * انستا باي في البوفية؟ … الحساب الدولاري هيرتبط بخزنة الاقامة فقط».
 *
 * The Booking USD bank account was auto-linked to every department,
 * so BANK_INSTAPAY appeared in the buffet/laundry/tours when USD was
 * picked. InstaPay is EGP-only (the EGP account carrying InstaPay);
 * a USD transfer lands in the Booking dollar account, which is an
 * accommodation (FRONT_DESK) account only. Unlink every USD bank
 * link outside FRONT_DESK. Balances, portions and history rows are
 * untouched — only the collection links go.
 * PG twin: server/db/migrations-pg/schema-ax.sql.
 */
export const migration101: Migration = {
  id: '101',
  name: 'usd_bank_front_desk_only',
  up: (db) => {
    db.prepare(
      `DELETE FROM payment_method_containers
       WHERE method_code = 'BANK_INSTAPAY'
         AND department <> 'FRONT_DESK'
         AND container_id IN (
           SELECT id FROM cash_containers
           WHERE kind = 'BANK' AND UPPER(currency) = 'USD'
         )`
    ).run();
  },
};
