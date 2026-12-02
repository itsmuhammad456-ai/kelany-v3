import type { Migration } from '../connection.ts';

/**
 * Migration 024 — four cashboxes + container catalog.
 *
 * Muhammad's target model (confirmed 2026-12-02): exactly FOUR
 * cashboxes — CB-MAIN (الخزينة الرئيسية, the aggregate box), CB-FD
 * (reception, incl. laundry), CB-FB (buffet) and CB-TOURS — and NINE
 * containers, each linked to all four boxes:
 *
 *   1. النقدية المشتركة      CNT-CB-FB       CASH     EGP  shared, primary CB-FB
 *   2. الحساب البنكي الرئيسي CNT-CB-BANK     BANK     EGP  primary CB-MAIN
 *   3. إنستا باي             CNT-CB-INSTAPAY INSTAPAY EGP  primary CB-MAIN
 *   4. محفظة فودافون كاش    CNT-CB-VODACASH WALLET   EGP  primary CB-MAIN
 *   5. تسوية البطاقات        CNT-CB-POS      OTHER    EGP  primary CB-MAIN
 *   6. ماكينة فوري           CNT-FAWRY       FAWRY    EGP  primary CB-MAIN (NEW, GL 1113)
 *   7. دولار نقدي            CNT-USD-CASH    CASH     USD  primary CB-MAIN (NEW, GL 1121)
 *   8. يورو نقدي             CNT-EUR-CASH    CASH     EUR  primary CB-MAIN (NEW, GL 1122)
 *   9. دولار بنكي            CNT-USD-BANK    BANK     USD  primary CB-MAIN (NEW, GL 1123)
 *
 * The five removed boxes (CB-LAUNDRY, CB-BANK, CB-POS, CB-INSTAPAY,
 * CB-VODACASH) are deleted; their GL accounts are KEPT (history).
 * CNT-CB-MAIN (the old 100,000 main-treasury container) is merged
 * into the shared cash container — its GL account 1101 is NOT
 * deleted, it is also CB-MAIN's box account.
 *
 * Steps (per property):
 *  1. No rows in cash_boxes at all → return (fresh DB: the seed
 *     creates the target structure directly).
 *  2. Removed boxes already gone AND the 4 new containers exist →
 *     return (already migrated — idempotent).
 *  3. Create the 4 new GL accounts (1113/1121/1122/1123, only if the
 *     code does not exist yet) + the 4 new containers, linked to the
 *     4 surviving boxes with portion 0, primary CB-MAIN, is_shared 0
 *     (same convention as the seed: only the shared cash pot carries
 *     is_shared=1; the other multi-box containers are 0).
 *  4. Merge CNT-CB-MAIN into the shared container: its
 *     cash_container_transactions rows are re-pointed to the shared
 *     container with cash_box_id = CB-MAIN, payment rows pointing at
 *     it are re-pointed to the shared container, then its row is
 *     deleted.
 *  5. Recompute portions for every surviving container from
 *     cash_container_transactions history per (container, box),
 *     applying the box-removal mapping (LAUNDRY→FD, BANK→MAIN,
 *     POS→MAIN, INSTAPAY→MAIN, VODACASH→MAIN), then the 023
 *     residual-to-primary rule so totals stay exact; each
 *     container's stored current_balance becomes the sum of its
 *     portions; links are rebuilt to all 4 surviving boxes.
 *  6. primary_box_id of CNT-CB-BANK / CNT-CB-POS / CNT-CB-INSTAPAY /
 *     CNT-CB-VODACASH becomes CB-MAIN.
 *  7. Delete the 5 removed boxes (after re-pointing every row that
 *     references them — FK enforcement is ON). Keep their GL
 *     accounts.
 *  8. Recompute every surviving box's current_balance from its
 *     portions (same-currency portions only, like 023), preserving
 *     any pre-existing "box-only" money via the removal mapping so
 *     the box grand total is unchanged.
 *  9. Guard: the container grand total and the box grand total must
 *     be identical before/after, otherwise the migration throws and
 *     the whole transaction rolls back — no money is ever created
 *     or destroyed here, and no journal entry is needed (money only
 *     moves between boxes/containers; every GL account keeps its
 *     balance, so the trial balance stays balanced).
 *
 * The 021 merge rows (migration 023's backfill pattern): the two
 * ADJUSTMENT rows that merged FD/LAUNDRY cash into the shared
 * container were logged with cash_box_id = the BUFFET box, not
 * their source boxes — summing history naively would put all
 * 23,000 in FB and 0 in FD. Like 023, those rows are EXCLUDED from
 * the per-box sums and the JE-MERGE-021 credit lines carry the true
 * split instead (1102 → FD 15,000, 1104 → LAUNDRY 3,000, mapped to
 * FD). That is the only exclusion; every other movement row is
 * counted. Without it the specified split (MAIN 100,000 / FD
 * 18,000 / FB 5,000 / TOURS 0) is unreachable from history.
 *
 * On the standard old-seed database the expected result is:
 * shared cash 123,000 (MAIN 100,000 / FD 18,000 / FB 5,000 /
 * TOURS 0), bank 350,000 (MAIN), InstaPay 20,000 (MAIN), Vodafone
 * Cash 10,000 (MAIN), POS 0, Fawry/USD/EUR/USD-bank 0 — container
 * grand total 503,000, boxes MAIN 480,000 / FD 18,000 / FB 5,000 /
 * TOURS 0 = 503,000.
 *
 * Idempotent: the step-2 guard makes a re-run a no-op, and the
 * portion recompute itself is deterministic from history, so even
 * a forced re-run (guard bypassed) reproduces the same portions.
 * Migrations must not import services — all logic is inlined here.
 */
export const migration024: Migration = {
  id: '024',
  name: 'four_boxes_container_catalog',
  up: (db) => {
    const round2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;

    const SURVIVING_BOX_CODES = ['CB-MAIN', 'CB-FD', 'CB-FB', 'CB-TOURS'];
    const REMOVED_BOX_CODES = ['CB-LAUNDRY', 'CB-BANK', 'CB-POS', 'CB-INSTAPAY', 'CB-VODACASH'];
    // A movement / reference logged against a removed box lands on
    // its mapped surviving box.
    const BOX_MAP: Record<string, string> = {
      'CB-LAUNDRY': 'CB-FD',
      'CB-BANK': 'CB-MAIN',
      'CB-POS': 'CB-MAIN',
      'CB-INSTAPAY': 'CB-MAIN',
      'CB-VODACASH': 'CB-MAIN'
    };
    // Containers whose primary box moves to CB-MAIN.
    const REPOINT_PRIMARY_CODES = ['CNT-CB-BANK', 'CNT-CB-POS', 'CNT-CB-INSTAPAY', 'CNT-CB-VODACASH'];
    const SHARED_CONTAINER_CODE = 'CNT-CB-FB';
    const MAIN_CONTAINER_CODE = 'CNT-CB-MAIN';

    // The 4 new containers (same codes/names the seed uses).
    const NEW_CONTAINERS: Array<{
      code: string; name_ar: string; name_en: string;
      kind: string; currency: string; provider: string; glCode: string;
    }> = [
      { code: 'CNT-FAWRY', name_ar: 'ماكينة فوري', name_en: 'Fawry Machine', kind: 'FAWRY', currency: 'EGP', provider: 'FAWRY', glCode: '1113' },
      { code: 'CNT-USD-CASH', name_ar: 'دولار نقدي', name_en: 'USD Cash', kind: 'CASH', currency: 'USD', provider: '', glCode: '1121' },
      { code: 'CNT-EUR-CASH', name_ar: 'يورو نقدي', name_en: 'EUR Cash', kind: 'CASH', currency: 'EUR', provider: '', glCode: '1122' },
      { code: 'CNT-USD-BANK', name_ar: 'دولار بنكي', name_en: 'USD Bank', kind: 'BANK', currency: 'USD', provider: '', glCode: '1123' }
    ];

    // Tables whose cash_box_id references cash_boxes(id) — every row
    // pointing at a removed box is re-pointed to its mapped box
    // before the box is deleted (FK enforcement is ON).
    const BOX_REF_TABLES = [
      'cash_box_transactions',
      'cash_reconciliations',
      'approval_requests',
      'payments',
      'pos_orders',
      'fb_shifts',
      'staff_buffet_payments',
      'fb_credit_payments',
      'cash_container_transactions',
      'shift_handovers'
    ];
    // Tables whose container_id references cash_containers(id).
    const CONTAINER_REF_TABLES = ['payments', 'fb_credit_payments', 'staff_buffet_payments'];

    // Step 1: fresh DB — no boxes at all, the seed builds the target.
    const boxCount = db.prepare('SELECT COUNT(*) AS n FROM cash_boxes').get() as { n: number };
    if (!boxCount || Number(boxCount.n) === 0) return;

    // The link table gained its `balance` portion column in 023;
    // add it defensively if this migration ever runs without 023.
    const linkCols = db.prepare(`PRAGMA table_info(cash_box_containers)`).all() as Array<{ name: string }>;
    if (!linkCols.some((c) => c.name === 'balance')) {
      db.exec(`ALTER TABLE cash_box_containers ADD COLUMN balance REAL NOT NULL DEFAULT 0`);
    }

    const properties = db.prepare('SELECT id FROM properties').all() as Array<{ id: number }>;
    for (const prop of properties) {
      const pid = prop.id;

      const boxByCode = (code: string) =>
        db.prepare('SELECT * FROM cash_boxes WHERE property_id = ? AND code = ?').get(pid, code) as
          | { id: number; code: string; currency: string; current_balance: number; account_id: number }
          | undefined;
      const containerByCode = (code: string) =>
        db.prepare('SELECT * FROM cash_containers WHERE property_id = ? AND code = ?').get(pid, code) as
          | {
              id: number; code: string; kind: string; currency: string;
              current_balance: number; primary_box_id: number | null;
              account_id: number; is_mirror: number; is_shared: number;
            }
          | undefined;
      const accountId = (code: string): number | undefined => {
        const row = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(pid, code) as
          | { id: number }
          | undefined;
        return row?.id;
      };

      const boxes = db.prepare('SELECT * FROM cash_boxes WHERE property_id = ? ORDER BY id ASC').all(pid) as Array<{
        id: number; code: string; currency: string; current_balance: number; account_id: number;
      }>;
      if (boxes.length === 0) continue; // this property has no boxes; the seed builds its target
      const boxById = new Map<number, { id: number; code: string; currency: string; current_balance: number; account_id: number }>();
      for (const b of boxes) boxById.set(b.id, b);
      const survivingBoxes = SURVIVING_BOX_CODES
        .map((code) => boxByCode(code))
        .filter((b): b is NonNullable<typeof b> => Boolean(b));
      if (survivingBoxes.length === 0) continue; // non-standard DB: nothing to map onto

      // Step 2: already migrated?
      const removedGone = REMOVED_BOX_CODES.every((code) => !boxByCode(code));
      const newExist = NEW_CONTAINERS.every((c) => Boolean(containerByCode(c.code)));
      if (removedGone && newExist) continue;

      const mainBox = boxByCode('CB-MAIN');

      // ---- Snapshot the before-totals (step 9 guard) + the per-box
      // "box-only" money: old box balance minus the same-currency
      // portions currently linked to the box. On a standard DB this
      // is 0 for every box; a direct box transfer (which moves the
      // box balance with no container move) leaves a nonzero term
      // that must survive the migration instead of being erased.
      const containerTotalBefore = round2(
        (db.prepare('SELECT COALESCE(SUM(current_balance), 0) AS s FROM cash_containers WHERE property_id = ?').get(pid) as { s: number }).s
      );
      const boxTotalBefore = round2(
        (db.prepare('SELECT COALESCE(SUM(current_balance), 0) AS s FROM cash_boxes WHERE property_id = ?').get(pid) as { s: number }).s
      );
      const boxOnly = new Map<number, number>(); // boxId -> amount
      for (const b of boxes) {
        const boxCur = String(b.currency || '').toUpperCase();
        const portionRows = db
          .prepare(
            `SELECT COALESCE(SUM(cbc.balance), 0) AS s
             FROM cash_box_containers cbc
             JOIN cash_containers cc ON cc.id = cbc.container_id
             WHERE cbc.property_id = ? AND cbc.cash_box_id = ? AND UPPER(cc.currency) = ?`
          )
          .get(pid, b.id, boxCur) as { s: number };
        boxOnly.set(b.id, round2(b.current_balance - portionRows.s));
      }
      // Map a box id (surviving or removed) onto its surviving box
      // id; unmapped / unknown ids resolve to null (absorbed by the
      // residual rule, never silently dropped).
      const mappedBoxId = (boxId: number | null | undefined): number | null => {
        if (boxId === null || boxId === undefined) return null;
        const box = boxById.get(boxId);
        if (!box) return null;
        if (SURVIVING_BOX_CODES.includes(box.code)) return box.id;
        const targetCode = BOX_MAP[box.code];
        if (!targetCode) return null;
        const target = boxByCode(targetCode);
        return target ? target.id : null;
      };

      // ---- The migration-021 merge journal (same pattern as 023) ----
      // Entry JE-MERGE-021 / reference MERGE-CASH-021. Only its
      // CREDIT lines allocate portions, mapped by GL account → box,
      // then through the box-removal mapping. The allocation belongs
      // to ONE container: the one the merge fed (the JE's debit
      // line's account).
      let mergeJeId: number | null = null;
      let mergeAllocContainerId: number | undefined;
      const mergeAlloc = new Map<number, number>(); // surviving boxId -> amount
      const je = db
        .prepare(
          `SELECT id FROM journal_entries
           WHERE property_id = ? AND (reference_number = 'MERGE-CASH-021' OR entry_number = 'JE-MERGE-021')
           ORDER BY id ASC LIMIT 1`
        )
        .get(pid) as { id: number } | undefined;
      if (je) {
        mergeJeId = Number(je.id);
        const lines = db
          .prepare(
            `SELECT jl.account_id, jl.debit, jl.credit
             FROM journal_lines jl
             WHERE jl.journal_entry_id = ?`
          )
          .all(mergeJeId) as Array<{ account_id: number; debit: number; credit: number }>;
        const debitAccounts = new Set(lines.filter((l) => Number(l.debit) > 0).map((l) => l.account_id));
        const mergedContainer = db
          .prepare(`SELECT id FROM cash_containers WHERE property_id = ? AND account_id IN (${[...debitAccounts].map(() => '?').join(',') || 'NULL'}) LIMIT 1`)
          .get(pid, ...[...debitAccounts]) as { id: number } | undefined;
        const boxByAccount = new Map<number, number>();
        for (const b of boxes) boxByAccount.set(b.account_id, b.id);
        if (mergedContainer) {
          mergeAllocContainerId = mergedContainer.id;
          for (const line of lines) {
            if (Number(line.credit) <= 0) continue;
            const boxId = boxByAccount.get(line.account_id);
            if (!boxId) continue;
            const targetId = mappedBoxId(boxId);
            if (!targetId) continue;
            mergeAlloc.set(targetId, round2((mergeAlloc.get(targetId) || 0) + Number(line.credit)));
          }
        }
      }

      // ---- Step 3: the 4 new GL accounts + 4 new containers ----
      const assetsHeader = db.prepare("SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = '1000'").get(pid) as
        | { id: number }
        | undefined;
      for (const spec of NEW_CONTAINERS) {
        db.prepare(
          `INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, parent_id, is_postable, system_role)
           SELECT ?, ?, ?, ?, 'ASSET', ?, 1, ''
           WHERE NOT EXISTS (SELECT 1 FROM chart_of_accounts WHERE property_id = ? AND code = ?)`
        ).run(pid, spec.glCode, spec.name_ar, spec.name_en, assetsHeader?.id ?? null, pid, spec.glCode);
        const accId = accountId(spec.glCode);
        if (!accId) continue; // no GL account, cannot create the container
        let container = containerByCode(spec.code);
        if (!container) {
          db.prepare(
            `INSERT INTO cash_containers (property_id, code, name_ar, name_en, kind, currency, account_id, opening_balance, current_balance, primary_box_id, provider, account_ref, is_shared, is_mirror)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, '', 0, 0)`
          ).run(
            pid, spec.code, spec.name_ar, spec.name_en, spec.kind, spec.currency, accId,
            mainBox?.id ?? null, spec.provider
          );
          container = containerByCode(spec.code);
        }
        if (!container) continue; // insert failed; nothing to link
        // Primary is CB-MAIN; link to every surviving box at 0.
        if (mainBox) {
          db.prepare('UPDATE cash_containers SET primary_box_id = ? WHERE id = ? AND property_id = ?').run(mainBox.id, container.id, pid);
        }
        for (const b of survivingBoxes) {
          db.prepare(
            'INSERT OR IGNORE INTO cash_box_containers (property_id, cash_box_id, container_id, balance) VALUES (?, ?, ?, 0)'
          ).run(pid, b.id, container.id);
        }
      }

      // ---- Step 4: merge CNT-CB-MAIN into the shared container ----
      // Its total joins the shared container's total (the residual
      // step below accounts for it exactly).
      let mergedIntoShared = 0;
      const shared = containerByCode(SHARED_CONTAINER_CODE);
      const mainContainer = containerByCode(MAIN_CONTAINER_CODE);
      if (shared && mainContainer && mainBox) {
        const liveBalance = (c: { current_balance: number; primary_box_id: number | null; is_mirror: number }): number => {
          if (c.is_mirror && c.primary_box_id) {
            const box = boxById.get(c.primary_box_id);
            if (box) return round2(box.current_balance);
          }
          return round2(c.current_balance);
        };
        mergedIntoShared = liveBalance(mainContainer);
        // Its movements become shared-container movements at CB-MAIN.
        db.prepare(
          'UPDATE cash_container_transactions SET container_id = ?, cash_box_id = ? WHERE property_id = ? AND container_id = ?'
        ).run(shared.id, mainBox.id, pid, mainContainer.id);
        // It may be the counterparty of another container's transfer.
        db.prepare(
          'UPDATE cash_container_transactions SET counter_container_id = ? WHERE property_id = ? AND counter_container_id = ?'
        ).run(shared.id, pid, mainContainer.id);
        // Payment rows pointing at it move to the shared container.
        for (const table of CONTAINER_REF_TABLES) {
          const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
          if (cols.some((col) => col.name === 'container_id')) {
            db.prepare(`UPDATE ${table} SET container_id = ? WHERE property_id = ? AND container_id = ?`).run(
              shared.id, pid, mainContainer.id
            );
          }
        }
        db.prepare('DELETE FROM cash_box_containers WHERE property_id = ? AND container_id = ?').run(pid, mainContainer.id);
        // GL account 1101 is NOT deleted: it is CB-MAIN's box account.
        db.prepare('DELETE FROM cash_containers WHERE id = ? AND property_id = ?').run(mainContainer.id, pid);
      }

      // ---- Step 5: recompute portions for every surviving container ----
      const containers = db
        .prepare('SELECT * FROM cash_containers WHERE property_id = ? ORDER BY id ASC')
        .all(pid) as Array<{
          id: number; code: string; currency: string; current_balance: number;
          primary_box_id: number | null;
        }>;
      // Effective primary box for the residual: the step-6 target
      // when the container's current primary is a removed box.
      const effectivePrimaryId = (c: { code: string; primary_box_id: number | null }): number => {
        if (REPOINT_PRIMARY_CODES.includes(c.code) && mainBox) return mainBox.id;
        if (c.code === SHARED_CONTAINER_CODE) {
          const fb = boxByCode('CB-FB');
          if (fb) return fb.id;
        }
        const mapped = mappedBoxId(c.primary_box_id);
        if (mapped) return mapped;
        if (mainBox) return mainBox.id;
        return survivingBoxes[0].id;
      };

      for (const c of containers) {
        // Live total: stored balance (post-023 this is the sum of
        // portions), plus whatever was merged into this container
        // in step 4 (only the shared container).
        let total = round2(c.current_balance);
        if (shared && c.id === shared.id) total = round2(total + mergedIntoShared);

        const portions = new Map<number, number>();
        for (const b of survivingBoxes) {
          // Movements for this (container, box): every box that maps
          // onto b (b itself + removed boxes mapped to b), EXCLUDING
          // the migration-021 merge ADJUSTMENT rows (their JE
          // credits below carry the true split).
          const sourceBoxIds = boxes
            .filter((sb) => mappedBoxId(sb.id) === b.id)
            .map((sb) => sb.id);
          let portion = 0;
          if (sourceBoxIds.length > 0) {
            const placeholders = sourceBoxIds.map(() => '?').join(',');
            const sumRow = db
              .prepare(
                `SELECT COALESCE(SUM(signed_amount), 0) AS s
                 FROM cash_container_transactions
                 WHERE property_id = ? AND container_id = ? AND cash_box_id IN (${placeholders})
                   AND NOT (tx_type = 'ADJUSTMENT' AND (description LIKE '%migration 021%' ${mergeJeId ? 'OR journal_entry_id = ?' : ''}))`
              )
              .get(pid, c.id, ...sourceBoxIds, ...(mergeJeId ? [mergeJeId] : [])) as { s: number };
            portion = round2(sumRow.s);
          }
          // JE-MERGE-021 allocation for this container, if any.
          if (mergeAllocContainerId === c.id) {
            portion = round2(portion + (mergeAlloc.get(b.id) || 0));
          }
          portions.set(b.id, portion);
        }

        // RESIDUAL RULE: any unattributable difference (NULL-box
        // movements, unmapped boxes, rounding) lands on the
        // effective primary box's portion so the total stays exact.
        const derivedSum = round2([...portions.values()].reduce((s, v) => s + v, 0));
        const residual = round2(total - derivedSum);
        if (residual !== 0) {
          const primaryId = effectivePrimaryId(c);
          portions.set(primaryId, round2((portions.get(primaryId) || 0) + residual));
        }

        // Rebuild this container's links: exactly the 4 surviving
        // boxes, at their derived portions.
        db.prepare('DELETE FROM cash_box_containers WHERE property_id = ? AND container_id = ?').run(pid, c.id);
        for (const b of survivingBoxes) {
          db.prepare(
            'INSERT INTO cash_box_containers (property_id, cash_box_id, container_id, balance) VALUES (?, ?, ?, ?)'
          ).run(pid, b.id, c.id, round2(portions.get(b.id) || 0));
        }
        const totalAfter = round2([...portions.values()].reduce((s, v) => s + v, 0));
        db.prepare('UPDATE cash_containers SET current_balance = ? WHERE id = ? AND property_id = ?').run(totalAfter, c.id, pid);
      }

      // ---- Step 6: primaries move to CB-MAIN ----
      if (mainBox) {
        for (const code of REPOINT_PRIMARY_CODES) {
          db.prepare('UPDATE cash_containers SET primary_box_id = ? WHERE property_id = ? AND code = ?').run(
            mainBox.id, pid, code
          );
        }
      }

      // ---- Step 7: delete the 5 removed boxes ----
      // Re-point every referencing row first (FK enforcement is ON).
      // A removed box whose mapped box does not exist is left in
      // place rather than deleted with dangling references.
      const removedBoxes = REMOVED_BOX_CODES
        .map((code) => boxByCode(code))
        .filter((b): b is NonNullable<typeof b> => Boolean(b));
      const deletable: Array<{ id: number; code: string; mappedId: number }> = [];
      for (const rb of removedBoxes) {
        const targetCode = BOX_MAP[rb.code];
        const target = targetCode ? boxByCode(targetCode) : undefined;
        if (target) deletable.push({ id: rb.id, code: rb.code, mappedId: target.id });
      }
      for (const rb of deletable) {
        for (const table of BOX_REF_TABLES) {
          const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
          if (!cols.some((col) => col.name === 'cash_box_id')) continue;
          if (cols.some((col) => col.name === 'property_id')) {
            db.prepare(`UPDATE ${table} SET cash_box_id = ? WHERE property_id = ? AND cash_box_id = ?`).run(
              rb.mappedId, pid, rb.id
            );
          } else {
            db.prepare(`UPDATE ${table} SET cash_box_id = ? WHERE cash_box_id = ?`).run(rb.mappedId, rb.id);
          }
        }
        // A surviving box parented under a removed box loses its
        // parent (parents must be roots); nothing is parented under
        // a removed box on a standard DB.
        db.prepare('UPDATE cash_boxes SET parent_box_id = NULL WHERE property_id = ? AND parent_box_id = ?').run(pid, rb.id);
        db.prepare('DELETE FROM cash_box_departments WHERE property_id = ? AND cash_box_id = ?').run(pid, rb.id);
        db.prepare('DELETE FROM cash_box_containers WHERE property_id = ? AND cash_box_id = ?').run(pid, rb.id);
      }
      for (const rb of deletable) {
        // GL accounts are KEPT (history) — only the box row goes.
        db.prepare('DELETE FROM cash_boxes WHERE id = ? AND property_id = ?').run(rb.id, pid);
      }

      // ---- Step 8: recompute surviving box balances from portions ----
      for (const b of survivingBoxes) {
        const boxCur = String(b.currency || '').toUpperCase();
        const portionRows = db
          .prepare(
            `SELECT COALESCE(SUM(cbc.balance), 0) AS s
             FROM cash_box_containers cbc
             JOIN cash_containers cc ON cc.id = cbc.container_id
             WHERE cbc.property_id = ? AND cbc.cash_box_id = ? AND UPPER(cc.currency) = ?`
          )
          .get(pid, b.id, boxCur) as { s: number };
        // Preserve any box-only money: this box's own term plus the
        // terms of removed boxes mapped onto it AND actually deleted.
        let preserved = boxOnly.get(b.id) || 0;
        for (const rb of deletable) {
          if (BOX_MAP[rb.code] === b.code) preserved = round2(preserved + (boxOnly.get(rb.id) || 0));
        }
        const newBalance = round2(portionRows.s + preserved);
        db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ? AND property_id = ?').run(newBalance, b.id, pid);
      }

      // ---- Step 9: totals must be identical before/after ----
      const containerTotalAfter = round2(
        (db.prepare('SELECT COALESCE(SUM(current_balance), 0) AS s FROM cash_containers WHERE property_id = ?').get(pid) as { s: number }).s
      );
      const boxTotalAfter = round2(
        (db.prepare('SELECT COALESCE(SUM(current_balance), 0) AS s FROM cash_boxes WHERE property_id = ?').get(pid) as { s: number }).s
      );
      if (containerTotalAfter !== containerTotalBefore) {
        throw new Error(
          `migration 024: container grand total changed ${containerTotalBefore} -> ${containerTotalAfter} (property ${pid})`
        );
      }
      if (boxTotalAfter !== boxTotalBefore) {
        throw new Error(
          `migration 024: box grand total changed ${boxTotalBefore} -> ${boxTotalAfter} (property ${pid})`
        );
      }
    }
  }
};
