import type { Migration } from '../connection.ts';

/**
 * Migration 099 — laundry collects into its OWN container (QA29 roles
 * audit, 2026-12-29). Migration 098 linked the shared base-currency
 * cash container to the LAUNDRY department, so laundry cash could be
 * picked into the general till. Unlink exactly that row per property:
 * CASH method, LAUNDRY department, a cash container that is not
 * CNT-LAUNDRY-CASH and whose currency equals the laundry box currency.
 * Foreign-currency containers stay linked (explicit container =
 * currency may appear), and no balances or history move.
 * PG twin: server/db/migrations-pg/schema-av.sql.
 */
export const migration099: Migration = {
  id: '099',
  name: 'laundry_own_container_link',
  up: (db) => {
    db.exec(`
      DELETE FROM payment_method_containers
      WHERE method_code = 'CASH'
        AND department = 'LAUNDRY'
        AND container_id IN (
          SELECT cc.id FROM cash_containers cc
          JOIN cash_boxes lb
            ON lb.property_id = cc.property_id AND lb.code = 'CB-LAUNDRY'
          WHERE cc.property_id = payment_method_containers.property_id
            AND cc.kind = 'CASH'
            AND cc.code <> 'CNT-LAUNDRY-CASH'
            AND UPPER(cc.currency) = UPPER(lb.currency)
        );
    `);
  },
};
