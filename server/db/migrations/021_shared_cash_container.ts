import type { Migration } from '../connection.ts';

/**
 * Migration 021 — one shared cash container for FD + FB + LAUNDRY + TOURS.
 *
 * Muhammad's reality: he has ONE cash container (the buffet's cash,
 * used for everything), and it is shared by four boxes — the
 * accommodation box (CB-FD, front desk), the buffet box (CB-FB),
 * the laundry box (CB-LAUNDRY) and the new tours box (CB-TOURS).
 * Before this migration every box had its own mirror cash container
 * (CNT-CB-FD 15,000 / CNT-CB-FB 5,000 / CNT-CB-LAUNDRY 3,000).
 *
 * What this migration does (existing databases only; fresh installs
 * get the same shape from seed.ts):
 * - Creates GL account 1105 'خزينة الرحلات' (next free code in the
 *   110x cash series) and the CB-TOURS box (sub-box of CB-MAIN,
 *   department TOURS, opening 0).
 * - CNT-CB-FB becomes THE shared cash container: renamed
 *   'النقدية المشتركة' / 'Shared Cash', is_shared=1, linked to all
 *   four boxes. It stays a mirror of CB-FB, so its live balance is
 *   read from CB-FB — the merged money is moved into CB-FB.
 * - CNT-CB-FD and CNT-CB-LAUNDRY are deleted and their balances are
 *   merged into the shared container: 5,000 + 15,000 + 3,000 = 23,000.
 *   No money is created or destroyed: the container grand total stays
 *   503,000 (100,000 MAIN + 350,000 BANK + 0 POS + 23,000 shared cash
 *   + 20,000 InstaPay + 10,000 Vodafone Cash).
 * - The box balances move with the money (CB-FB → 23,000, CB-FD → 0,
 *   CB-LAUNDRY → 0) so the legacy box grand total also stays 503,000.
 * - The merge is logged: two ADJUSTMENT rows on the shared container
 *   (+15,000 from FD, +3,000 from LAUNDRY) and one balanced GL
 *   reclass journal entry (Dr 1103 / Cr 1102 + 1104) so the GL cash
 *   accounts match the boxes again.
 * - Any payment rows that pointed at the deleted containers are
 *   re-pointed at the shared container before the delete.
 *
 * Idempotent: every step is guarded (NOT EXISTS / INSERT OR IGNORE /
 * existence checks), so re-running it is a no-op — the deleted
 * containers are gone, the links exist, the JE reference exists.
 */
export const migration021: Migration = {
  id: '021',
  name: 'shared_cash_container',
  up: (db) => {
    const prop = db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number } | undefined;
    if (!prop) return; // fresh DB: seed.ts creates the same shape after migrations
    const pid = prop.id;

    const accountId = (code: string): number | undefined => {
      const row = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(pid, code) as
        | { id: number }
        | undefined;
      return row?.id;
    };
    const boxByCode = (code: string) =>
      db.prepare('SELECT * FROM cash_boxes WHERE property_id = ? AND code = ?').get(pid, code) as
        | { id: number; code: string; current_balance: number; account_id: number }
        | undefined;
    const containerByCode = (code: string) =>
      db.prepare('SELECT * FROM cash_containers WHERE property_id = ? AND code = ?').get(pid, code) as
        | {
            id: number; code: string; kind: string; currency: string;
            current_balance: number; primary_box_id: number | null;
            account_id: number; is_mirror: number; is_shared: number;
          }
        | undefined;

    // 1. GL account 1105 — خزينة الرحلات (next free code, 1101-1104 taken).
    const assetsHeader = db.prepare("SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = '1000'").get(pid) as
      | { id: number }
      | undefined;
    db.prepare(
      `INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, parent_id, is_postable, system_role)
       SELECT ?, '1105', 'خزينة الرحلات', 'Tours Cash Box', 'ASSET', ?, 1, ''
       WHERE NOT EXISTS (SELECT 1 FROM chart_of_accounts WHERE property_id = ? AND code = '1105')`
    ).run(pid, assetsHeader?.id ?? null, pid);
    const toursAccId = accountId('1105');

    // 2. CB-TOURS box (sub-box of CB-MAIN, like FB / LAUNDRY).
    let toursBox = boxByCode('CB-TOURS');
    if (!toursBox && toursAccId) {
      const mainBox = boxByCode('CB-MAIN');
      const ins = db.prepare(
        `INSERT INTO cash_boxes (property_id, code, name_ar, name_en, box_type, currency, account_id, opening_balance, current_balance, parent_box_id, department, provider, account_ref, is_shared)
         VALUES (?, 'CB-TOURS', 'خزينة الرحلات', 'Tours Cash Box', 'CASH', 'EGP', ?, 0, 0, ?, 'TOURS', '', '', 0)`
      ).run(pid, toursAccId, mainBox?.id ?? null);
      toursBox = { id: Number(ins.lastInsertRowid), code: 'CB-TOURS', current_balance: 0, account_id: toursAccId };
    }
    if (toursBox) {
      db.prepare(
        'INSERT OR IGNORE INTO cash_box_departments (property_id, cash_box_id, department, is_default) VALUES (?, ?, ?, 1)'
      ).run(pid, toursBox.id, 'TOURS');
    }

    // 3. The shared cash container: CNT-CB-FB. If it does not exist
    // there is nothing to merge (non-standard DB) — stop here.
    const shared = containerByCode('CNT-CB-FB');
    if (!shared) return;

    const liveBalance = (c: { current_balance: number; primary_box_id: number | null; is_mirror: number }): number => {
      if (c.is_mirror && c.primary_box_id) {
        const box = db.prepare('SELECT current_balance FROM cash_boxes WHERE id = ? AND property_id = ?').get(c.primary_box_id, pid) as
          | { current_balance: number }
          | undefined;
        if (box) return Number(box.current_balance) || 0;
      }
      return Number(c.current_balance) || 0;
    };

    const fbBox = boxByCode('CB-FB');
    const fdBox = boxByCode('CB-FD');
    const laundryBox = boxByCode('CB-LAUNDRY');
    const sharedBal = liveBalance(shared);

    // Only merge same-currency containers (all EGP in the standard
    // install). A foreign-currency container is left untouched.
    const mergeOne = (code: string): number => {
      const c = containerByCode(code);
      if (!c || c.id === shared.id) return 0;
      if (String(c.currency || '').toUpperCase() !== String(shared.currency || '').toUpperCase()) return 0;
      return liveBalance(c);
    };
    const fdMoved = mergeOne('CNT-CB-FD');
    const laundryMoved = mergeOne('CNT-CB-LAUNDRY');
    const mergedTotal = Math.round((sharedBal + fdMoved + laundryMoved) * 100) / 100;

    // 4. Re-point any payment rows at the containers being deleted,
    // then delete their links + transactions + the containers.
    const tablesWithContainer = ['payments', 'fb_credit_payments', 'staff_buffet_payments'];
    for (const code of ['CNT-CB-FD', 'CNT-CB-LAUNDRY']) {
      const c = containerByCode(code);
      if (!c || c.id === shared.id) continue;
      // Foreign-currency container: leave it alone entirely.
      if (String(c.currency || '').toUpperCase() !== String(shared.currency || '').toUpperCase()) continue;
      for (const table of tablesWithContainer) {
        const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        if (cols.some((col) => col.name === 'container_id')) {
          db.prepare(`UPDATE ${table} SET container_id = ? WHERE property_id = ? AND container_id = ?`).run(
            shared.id, pid, c.id
          );
        }
      }
      db.prepare('DELETE FROM cash_box_containers WHERE property_id = ? AND container_id = ?').run(pid, c.id);
      db.prepare('DELETE FROM cash_container_transactions WHERE property_id = ? AND container_id = ?').run(pid, c.id);
      db.prepare('DELETE FROM cash_containers WHERE id = ? AND property_id = ?').run(c.id, pid);
    }

    // 5. Move the box balances with the money: the shared pot lives in
    // CB-FB now; CB-FD / CB-LAUNDRY hold no separate cash any more.
    // (opening_balance is history and is left untouched.)
    if (fbBox) {
      db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ? AND property_id = ?').run(mergedTotal, fbBox.id, pid);
    }
    if (fdMoved > 0 && fdBox) {
      db.prepare('UPDATE cash_boxes SET current_balance = 0 WHERE id = ? AND property_id = ?').run(fdBox.id, pid);
    }
    if (laundryMoved > 0 && laundryBox) {
      db.prepare('UPDATE cash_boxes SET current_balance = 0 WHERE id = ? AND property_id = ?').run(laundryBox.id, pid);
    }

    // 6. The shared container: new name, is_shared=1, stored balance =
    // merged total, linked to all four boxes.
    db.prepare(
      `UPDATE cash_containers
       SET name_ar = 'النقدية المشتركة', name_en = 'Shared Cash',
           is_shared = 1, current_balance = ?
       WHERE id = ? AND property_id = ?`
    ).run(mergedTotal, shared.id, pid);
    const linkBoxCodes = ['CB-FD', 'CB-FB', 'CB-LAUNDRY', 'CB-TOURS'];
    for (const code of linkBoxCodes) {
      const box = boxByCode(code);
      if (box) {
        db.prepare(
          'INSERT OR IGNORE INTO cash_box_containers (property_id, cash_box_id, container_id) VALUES (?, ?, ?)'
        ).run(pid, box.id, shared.id);
      }
    }

    // 7. Audit trail on the shared container (ADJUSTMENT rows).
    let running = Math.round(sharedBal * 100) / 100;
    const logMove = (amount: number, fromCode: string, fromName: string) => {
      if (amount <= 0) return;
      running = Math.round((running + amount) * 100) / 100;
      db.prepare(
        `INSERT INTO cash_container_transactions (property_id, container_id, cash_box_id, tx_type, amount, signed_amount, balance_after, currency, description)
         VALUES (?, ?, ?, 'ADJUSTMENT', ?, ?, ?, ?, ?)`
      ).run(
        pid, shared.id, fbBox?.id ?? null, amount, amount, running, shared.currency,
        `دمج حاوية نقدية ${fromName} (${fromCode}) في الحاوية النقدية المشتركة — migration 021`
      );
    };
    logMove(fdMoved, 'CNT-CB-FD', 'خزينة الاستقبال');
    logMove(laundryMoved, 'CNT-CB-LAUNDRY', 'خزينة اللاندري');

    // 8. Balanced GL reclass so the GL cash accounts match the boxes
    // again: Dr 1103 (shared pot) / Cr 1102 (FD) + 1104 (LAUNDRY).
    const movedTotal = Math.round((fdMoved + laundryMoved) * 100) / 100;
    if (movedTotal > 0) {
      const jeExists = db.prepare(
        "SELECT id FROM journal_entries WHERE property_id = ? AND reference_number = 'MERGE-CASH-021'"
      ).get(pid);
      const acc1103 = accountId('1103');
      const acc1102 = fdMoved > 0 ? accountId('1102') : undefined;
      const acc1104 = laundryMoved > 0 ? accountId('1104') : undefined;
      const accountsOk = acc1103 && (fdMoved === 0 || acc1102) && (laundryMoved === 0 || acc1104);
      if (!jeExists && accountsOk) {
        const user = db.prepare('SELECT id FROM users WHERE property_id = ? ORDER BY id ASC LIMIT 1').get(pid) as
          | { id: number }
          | undefined;
        const today = new Date().toISOString().slice(0, 10);
        const je = db.prepare(
          `INSERT INTO journal_entries (property_id, entry_number, entry_date, source_module, reference_number, description, status, total_debit, total_credit, created_by, approved_by)
           VALUES (?, 'JE-MERGE-021', ?, 'ACCOUNTING', 'MERGE-CASH-021', 'دمج الحاوية النقدية المشتركة — نقل رصيد نقدية الاستقبال واللاندري إلى الحاوية النقدية المشتركة', 'POSTED', ?, ?, ?, ?)`
        ).run(pid, today, movedTotal, movedTotal, user?.id ?? null, user?.id ?? null);
        const jeId = Number(je.lastInsertRowid);
        db.prepare(
          'INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, 0, ?)'
        ).run(jeId, acc1103, movedTotal, 'نقل إلى الحاوية النقدية المشتركة');
        if (fdMoved > 0 && acc1102) {
          db.prepare(
            'INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, 0, ?, ?)'
          ).run(jeId, acc1102, fdMoved, 'نقل نقدية الاستقبال إلى الحاوية المشتركة');
        }
        if (laundryMoved > 0 && acc1104) {
          db.prepare(
            'INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, 0, ?, ?)'
          ).run(jeId, acc1104, laundryMoved, 'نقل نقدية اللاندري إلى الحاوية المشتركة');
        }
      }
    }
  }
};
