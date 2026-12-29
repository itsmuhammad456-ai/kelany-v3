import type { Migration } from '../connection.ts';

/**
 * Migration 100 — payment hierarchy (Muhammad, 2026-12-29).
 *
 * CB-MAIN (الخزينة الرئيسية) is the mother safe for aggregation /
 * display only; department safes sit inside it (parent_box_id) and
 * hold method+currency containers as portions. The employee picks a
 * method and a currency only — never a container, never «النقدية
 * المشتركة»:
 *  - shared EGP cash is renamed «نقدي مصري» (portions unchanged);
 *  - InstaPay is NOT a separate container: each active INSTAPAY
 *    container merges into the same-currency BANK account (the
 *    account carrying InstaPay), portion by portion into the same
 *    boxes, with a balanced Dr bank / Cr InstaPay journal when the
 *    GL accounts differ, then deactivates and unlinks. Box balances
 *    do not move (same box, same currency, total preserved). When
 *    no same-currency bank account exists the container is left
 *    untouched rather than stranding its balance;
 *  - the EGP bank account is named «إنستاباي / تحويل بنكي», the USD
 *    bank account «حساب بوكينج الدولاري»;
 *  - a sole Vodafone wallet becomes «محفظة اتصالات كاش» (only when
 *    it is the ONLY active wallet — with several wallets the names
 *    are the employee's choice labels and stay);
 *  - EUR containers with zero balance unlink + deactivate; EUR
 *    links and kind-mismatched method links are removed (the
 *    employee hierarchy lists/resolves EGP/USD only);
 *  - CHEQUE method deactivates; known method order is pinned
 *    (cash first/default, folio second, bank/InstaPay one, Fawry,
 *    wallet, card, corporate).
 * No money is created or destroyed: container totals and box totals
 * are preserved exactly; history rows keep pointing at the merged
 * container. PG twin: server/db/migrations-pg/schema-aw.sql.
 */

type ContainerRow = {
  id: number; property_id: number; code: string; kind: string;
  currency: string; account_id: number; current_balance: number;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

export const migration100: Migration = {
  id: '100',
  name: 'payment_hierarchy',
  up: (db) => {
    const props = db.prepare('SELECT id FROM properties').all() as Array<{ id: number }>;
    for (const { id: pid } of props) {
      // Department safes inside the mother treasury (display tree;
      // balances and portions untouched).
      const main = db.prepare("SELECT id FROM cash_boxes WHERE property_id = ? AND code = 'CB-MAIN'").get(pid) as
        | { id: number } | undefined;
      if (main) {
        db.prepare(
          `UPDATE cash_boxes SET parent_box_id = ?
           WHERE property_id = ? AND id <> ? AND parent_box_id IS NULL
             AND code IN ('CB-FD', 'CB-FB', 'CB-TOURS', 'CB-LAUNDRY')`
        ).run(main.id, pid, main.id);
      }

      // «النقدية المشتركة» -> «نقدي مصري» (name only).
      db.prepare(
        `UPDATE cash_containers SET name_ar = 'نقدي مصري', name_en = 'Egyptian Cash'
         WHERE property_id = ? AND kind = 'CASH' AND UPPER(currency) = 'EGP'
           AND (code = 'CNT-CB-FB' OR name_ar = 'النقدية المشتركة')`
      ).run(pid);

      // Bank account names: EGP = InstaPay/transfer, USD = Booking.
      const egpBank = db.prepare(
        `SELECT id FROM cash_containers
         WHERE property_id = ? AND kind = 'BANK' AND UPPER(currency) = 'EGP' AND is_active = 1
         ORDER BY CASE WHEN code = 'CNT-CB-BANK' THEN 0 ELSE 1 END, id ASC LIMIT 1`
      ).get(pid) as { id: number } | undefined;
      if (egpBank) {
        db.prepare(
          `UPDATE cash_containers SET name_ar = 'إنستاباي / تحويل بنكي', name_en = 'InstaPay / Bank Transfer'
           WHERE id = ? AND property_id = ?`
        ).run(egpBank.id, pid);
      }
      const usdBanks = db.prepare(
        `SELECT id, code FROM cash_containers
         WHERE property_id = ? AND kind = 'BANK' AND UPPER(currency) = 'USD' AND is_active = 1
         ORDER BY id ASC`
      ).all(pid) as Array<{ id: number; code: string }>;
      const bookingBank = usdBanks.find((b) => b.code === 'CNT-USD-BANK')
        || (usdBanks.length === 1 ? usdBanks[0] : undefined);
      if (bookingBank) {
        db.prepare(
          `UPDATE cash_containers SET name_ar = 'حساب بوكينج الدولاري', name_en = 'Booking USD Account'
           WHERE id = ? AND property_id = ?`
        ).run(bookingBank.id, pid);
      }

      // Sole Vodafone wallet -> Etisalat (his one wallet).
      const wallets = db.prepare(
        `SELECT id, code, name_ar, provider FROM cash_containers
         WHERE property_id = ? AND kind = 'WALLET' AND is_active = 1`
      ).all(pid) as Array<{ id: number; code: string; name_ar: string; provider: string }>;
      if (wallets.length === 1) {
        const w = wallets[0];
        if (/VODAFONE/i.test(`${w.provider} ${w.code}`) || w.name_ar.includes('فودافون')) {
          db.prepare(
            `UPDATE cash_containers
             SET name_ar = 'محفظة اتصالات كاش', name_en = 'Etisalat Cash Wallet', provider = 'ETISALAT_CASH'
             WHERE id = ? AND property_id = ?`
          ).run(w.id, pid);
        }
      }

      // Merge each separate INSTAPAY container into the bank account.
      const instapays = db.prepare(
        `SELECT id, property_id, code, kind, currency, account_id, current_balance
         FROM cash_containers
         WHERE property_id = ? AND kind = 'INSTAPAY' AND is_active = 1 ORDER BY id ASC`
      ).all(pid) as ContainerRow[];
      for (const insta of instapays) {
        const bank = db.prepare(
          `SELECT id, property_id, code, kind, currency, account_id, current_balance
           FROM cash_containers
           WHERE property_id = ? AND kind = 'BANK' AND UPPER(currency) = UPPER(?) AND is_active = 1
           ORDER BY CASE WHEN code = 'CNT-CB-BANK' THEN 0 ELSE 1 END, id ASC LIMIT 1`
        ).get(pid, insta.currency) as ContainerRow | undefined;
        if (!bank) continue; // no safe target: leave balance where it is
        const portions = db.prepare(
          'SELECT cash_box_id, balance FROM cash_box_containers WHERE property_id = ? AND container_id = ?'
        ).all(pid, insta.id) as Array<{ cash_box_id: number; balance: number }>;
        const total = round2(portions.reduce((s, p) => s + Number(p.balance || 0), 0));
        // Portion-by-portion into the same boxes: box totals preserved.
        for (const p of portions) {
          db.prepare(
            `INSERT INTO cash_box_containers (property_id, cash_box_id, container_id, balance)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(property_id, cash_box_id, container_id)
             DO UPDATE SET balance = ROUND(balance + excluded.balance, 2)`
          ).run(pid, p.cash_box_id, bank.id, round2(Number(p.balance || 0)));
          db.prepare(
            'UPDATE cash_box_containers SET balance = 0 WHERE property_id = ? AND container_id = ? AND cash_box_id = ?'
          ).run(pid, insta.id, p.cash_box_id);
        }
        const bankTotal = round2(Number((db.prepare(
          'SELECT COALESCE(SUM(balance), 0) AS t FROM cash_box_containers WHERE property_id = ? AND container_id = ?'
        ).get(pid, bank.id) as { t: number }).t));
        db.prepare('UPDATE cash_containers SET current_balance = ? WHERE id = ?').run(bankTotal, bank.id);
        db.prepare('UPDATE cash_containers SET current_balance = 0, is_active = 0 WHERE id = ?').run(insta.id);
        db.prepare('DELETE FROM payment_method_containers WHERE property_id = ? AND container_id = ?').run(pid, insta.id);

        if (total !== 0) {
          // Balanced reclass Dr bank / Cr InstaPay (reversed when the
          // merged balance is negative) unless both already share
          // one GL account.
          let journalId: number | null = null;
          if (bank.account_id !== insta.account_id) {
            const user = db.prepare('SELECT id FROM users WHERE property_id = ? ORDER BY id ASC LIMIT 1').get(pid) as
              | { id: number } | undefined;
            const today = new Date().toISOString().slice(0, 10);
            const amount = Math.abs(total);
            const je = db.prepare(
              `INSERT INTO journal_entries (property_id, entry_number, entry_date, source_module, reference_number, description, status, total_debit, total_credit, created_by, approved_by)
               VALUES (?, ?, ?, 'ACCOUNTING', ?, 'دمج حاوية إنستاباي المنفصلة في الحساب البنكي اللي عليه الإنستا — migration 100', 'POSTED', ?, ?, ?, ?)`
            ).run(pid, `JE-MERGE-100-${pid}-${insta.id}`, today, `MERGE-INSTAPAY-100-${insta.id}`,
              amount, amount, user?.id ?? null, user?.id ?? null);
            journalId = Number(je.lastInsertRowid);
            const debitAcc = total > 0 ? bank.account_id : insta.account_id;
            const creditAcc = total > 0 ? insta.account_id : bank.account_id;
            db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, 0, ?)')
              .run(journalId, debitAcc, amount, 'نقل رصيد إنستاباي إلى الحساب البنكي');
            db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, 0, ?, ?)')
              .run(journalId, creditAcc, amount, 'إقفال حاوية إنستاباي المنفصلة');
          }
          const primaryBox = (db.prepare('SELECT primary_box_id FROM cash_containers WHERE id = ?').get(bank.id) as
            { primary_box_id: number | null }).primary_box_id;
          db.prepare(
            `INSERT INTO cash_container_transactions
               (property_id, container_id, cash_box_id, counter_container_id, tx_type, amount, signed_amount, balance_after, currency, description, journal_entry_id)
             VALUES (?, ?, ?, ?, 'TRANSFER_OUT', ?, ?, 0, ?, 'دمج حاوية إنستاباي في الحساب البنكي — migration 100', ?)`
          ).run(pid, insta.id, primaryBox, bank.id, Math.abs(total), -total, insta.currency, journalId);
          db.prepare(
            `INSERT INTO cash_container_transactions
               (property_id, container_id, cash_box_id, counter_container_id, tx_type, amount, signed_amount, balance_after, currency, description, journal_entry_id)
             VALUES (?, ?, ?, ?, 'TRANSFER_IN', ?, ?, ?, ?, 'استلام رصيد إنستاباي المدمج — migration 100', ?)`
          ).run(pid, bank.id, primaryBox, insta.id, Math.abs(total), total, bankTotal, bank.currency, journalId);
        }
        // The bank account collects BANK_INSTAPAY in every department.
        for (const dept of ['FRONT_DESK', 'FB', 'LAUNDRY', 'TOURS', 'GENERAL']) {
          db.prepare(
            `INSERT INTO payment_method_containers (property_id, method_code, container_id, department, is_default)
             VALUES (?, 'BANK_INSTAPAY', ?, ?, ?)
             ON CONFLICT(property_id, method_code, container_id, department)
             DO UPDATE SET is_default = excluded.is_default`
          ).run(pid, bank.id, dept, String(bank.currency).toUpperCase() === 'EGP' ? 1 : 0);
        }
      }

      // EUR zero containers: unlink + deactivate; EUR links go and
      // any kind-mismatched method link goes (each method collects
      // only into its own kind; EGP/USD-only is list/resolve).
      db.prepare(
        `UPDATE cash_containers SET is_active = 0
         WHERE property_id = ? AND UPPER(currency) = 'EUR' AND ROUND(current_balance, 2) = 0
           AND NOT EXISTS (
             SELECT 1 FROM cash_box_containers cbc
             WHERE cbc.property_id = cash_containers.property_id
               AND cbc.container_id = cash_containers.id AND ROUND(cbc.balance, 2) <> 0
           )`
      ).run(pid);
      db.prepare(
        `DELETE FROM payment_method_containers
         WHERE property_id = ? AND container_id IN (
           SELECT id FROM cash_containers
           WHERE property_id = ? AND UPPER(currency) = 'EUR'
         )`
      ).run(pid, pid);
      db.prepare(
        `DELETE FROM payment_method_containers
         WHERE property_id = ? AND container_id IN (
           SELECT cc.id FROM cash_containers cc
           WHERE cc.property_id = payment_method_containers.property_id AND (
             (payment_method_containers.method_code = 'CASH' AND cc.kind <> 'CASH')
             OR (payment_method_containers.method_code = 'BANK_INSTAPAY' AND cc.kind <> 'BANK')
             OR (payment_method_containers.method_code = 'FAWRY' AND cc.kind <> 'FAWRY')
             OR (payment_method_containers.method_code = 'WALLET' AND cc.kind <> 'WALLET')
             OR (payment_method_containers.method_code = 'CARD' AND cc.kind <> 'OTHER')
           )
         )`
      ).run(pid);

      // No cheque; pin the known order (cash default first, folio 2nd).
      db.prepare("UPDATE payment_methods SET is_active = 0 WHERE property_id = ? AND code = 'CHEQUE'").run(pid);
      const order: Array<[string, number]> = [
        ['CASH', 1], ['FOLIO', 2], ['BANK_INSTAPAY', 3], ['FAWRY', 4],
        ['WALLET', 5], ['CARD', 6], ['CORPORATE_AR', 7],
      ];
      for (const [code, sort] of order) {
        db.prepare(
          'UPDATE payment_methods SET sort_order = ?, is_default = ? WHERE property_id = ? AND code = ?'
        ).run(sort, code === 'CASH' ? 1 : 0, pid, code);
      }
    }
  },
};
