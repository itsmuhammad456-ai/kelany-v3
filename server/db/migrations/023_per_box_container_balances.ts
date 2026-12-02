import type { Migration } from '../connection.ts';

/**
 * Migration 023 — per-box balances for shared cash containers.
 *
 * The user's model (confirmed with his own example): a shared
 * container holds a DIFFERENT balance in each cashbox — e.g. the
 * shared cash is 1,000 in the buffet box + 10,000 in the reception
 * box, and the container total (11,000) is the sum of its per-box
 * portions. Opening the container shows the total with a per-box
 * breakdown; opening a regular box shows only its portion.
 *
 * What this migration does:
 * - Adds `balance` (REAL NOT NULL DEFAULT 0) to cash_box_containers:
 *   the portion of the container's money that physically sits in
 *   that box. The container total is the sum of its portions.
 * - Backfills every link's portion from movement history + the
 *   migration-021 merge journal, then recomputes each box's
 *   current_balance from its portions (see below).
 *
 * Backfill rule, per (container, box):
 *   portion = SUM(signed_amount) of cash_container_transactions for
 *   that (container, box), EXCLUDING the migration-021 merge
 *   ADJUSTMENT rows, PLUS the merge allocation from journal
 *   JE-MERGE-021.
 *
 * Why history alone is not enough: migration 021's merge ADJUSTMENT
 * rows (+15,000 FD, +3,000 LAUNDRY into the shared container) were
 * recorded with cash_box_id = the BUFFET box, not their source
 * boxes — so the movements would wrongly attribute all 23,000 to
 * FB. The merge journal JE-MERGE-021 (reference MERGE-CASH-021) is
 * the authoritative split: Dr GL 1103 (the shared container's own
 * account — the reclass receiving side, NOT a portion) 18,000 /
 * Cr GL 1102 15,000 + Cr GL 1104 3,000. Each CREDIT line maps to a
 * portion via the credited GL account's box (1102 → CB-FD,
 * 1104 → CB-LAUNDRY); the debit line is skipped. The correct split
 * on a migrated database is therefore FB 5,000 (its own OPENING
 * movement) + FD 15,000 (JE credit) + LAUNDRY 3,000 (JE credit) +
 * TOURS 0. Nothing is hardcoded: the 5,000 comes from the OPENING
 * movement, the 15,000 / 3,000 from the JE credit lines.
 * (Two corrections to the handoff notes: the JE lives in
 * journal_entries with entry_number 'JE-MERGE-021' and
 * reference_number 'MERGE-CASH-021', its lines in journal_lines —
 * there is no journal_entry_lines table; and the merge ADJUSTMENT
 * container rows carry NO journal_entry_id, so they are identified
 * by tx_type='ADJUSTMENT' + the 'migration 021' marker in their
 * description, with journal_entry_id = the merge JE as a second
 * match for safety.)
 *
 * RESIDUAL RULE: after computing portions for a container, if
 * SUM(portions) != the container's live total, the ENTIRE
 * difference goes on the PRIMARY box's portion, so totals stay
 * exact. This also absorbs any movement whose cash_box_id is NULL
 * or points at a box that no longer exists, and any box-side money
 * a mirror container picked up from its primary box (e.g. a direct
 * box transfer) that history cannot attribute to a portion.
 *
 * Box balances (first backfill only): a box's current_balance becomes the sum of the
 * portions of its linked containers (same currency as the box),
 * PLUS any "box-only" money the box holds that no container's
 * primary total explains (old balance − sum of live totals of
 * containers whose primary box is this box). On a standard
 * database the box-only term is 0 and the box grand total stays
 * 503,000 (FB 23,000 → 5,000, FD 0 → 15,000, LAUNDRY 0 → 3,000 —
 * net zero). On a database where a box transfer moved money
 * between boxes directly, that money is preserved in the box-only
 * term instead of being silently erased. Boxes with no linked
 * containers keep their balance untouched.
 *
 * The container's stored current_balance is set to the sum of its
 * portions (its cached total). No money is created or destroyed:
 * the container grand total is identical before/after.
 *
 * Idempotent: the backfill is a DETERMINISTIC recompute from
 * history + the merge JE, so re-running it reproduces the same
 * portions — every portion change applyContainerDelta makes is
 * itself logged as a movement row with its box, so history-derived
 * portions always equal the live portions (the residual absorbs
 * exactly the same unattributable difference). A re-run therefore
 * changes nothing, and it also repairs links that somehow exist
 * with unpopulated (zero) balances. The box-balance recompute,
 * however, runs ONLY on the first backfill (when the column was
 * just added): after that the box balances are already
 * portion-based, and recomputing them from the old mirror rule
 * would corrupt them. Likewise the container total used for the
 * residual is the mirror-aware live total on the first run (the
 * old model: a mirror container's total IS its primary box's
 * balance, so a direct box transfer is attributed through it) and
 * the container's stored current_balance on later runs (after
 * migration 023 the total is the sum of portions and no longer
 * follows the box). The migration runner also records 023 in
 * schema_migrations, so a normal restart never re-runs it at all.
 * The backfill logic itself is inlined here rather than imported
 * from the service layer, because migrations must not import
 * services (same rule as migration 022).
 */
export const migration023: Migration = {
  id: '023',
  name: 'per_box_container_balances',
  up: (db) => {
    const cols = db.prepare(`PRAGMA table_info(cash_box_containers)`).all() as Array<{ name: string }>;
    const hasBalance = cols.some((c) => c.name === 'balance');
    const firstRun = !hasBalance;
    if (firstRun) {
      db.exec(`ALTER TABLE cash_box_containers ADD COLUMN balance REAL NOT NULL DEFAULT 0`);
    }

    const round2 = (n: number): number => Math.round((Number(n) || 0) * 100) / 100;

    const properties = db.prepare('SELECT id FROM properties').all() as Array<{ id: number }>;
    for (const prop of properties) {
      const pid = prop.id;

      // ---- The migration-021 merge journal (per property) ----
      // Entry JE-MERGE-021 / reference MERGE-CASH-021. Only its
      // CREDIT lines allocate portions, mapped by GL account → box.
      let mergeJeId: number | null = null;
      const mergeAlloc = new Map<number, number>(); // boxId -> amount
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
            `SELECT jl.account_id, jl.debit, jl.credit, coa.code AS account_code
             FROM journal_lines jl
             JOIN chart_of_accounts coa ON coa.id = jl.account_id
             WHERE jl.journal_entry_id = ?`
          )
          .all(mergeJeId) as Array<{ account_id: number; debit: number; credit: number; account_code: string }>;
        // The container the merge fed: the DEBIT line's account is
        // the shared container's own GL account.
        const debitAccounts = new Set(lines.filter((l) => Number(l.debit) > 0).map((l) => l.account_id));
        const mergedContainer = db
          .prepare(`SELECT id FROM cash_containers WHERE property_id = ? AND account_id IN (${[...debitAccounts].map(() => '?').join(',') || 'NULL'}) LIMIT 1`)
          .get(pid, ...[...debitAccounts]) as { id: number } | undefined;
        const boxByAccount = new Map<number, number>();
        for (const b of db.prepare('SELECT id, account_id FROM cash_boxes WHERE property_id = ?').all(pid) as Array<{ id: number; account_id: number }>) {
          boxByAccount.set(b.account_id, b.id);
        }
        for (const line of lines) {
          if (Number(line.credit) <= 0) continue; // debits are the reclass receiving side, not a portion
          const boxId = boxByAccount.get(line.account_id);
          if (!boxId) continue;
          // Only allocate to the merged container (credits to a box
          // account that is not linked to it fall through to the
          // residual rule instead).
          if (mergedContainer) {
            const linked = db
              .prepare('SELECT 1 FROM cash_box_containers WHERE property_id = ? AND container_id = ? AND cash_box_id = ?')
              .get(pid, mergedContainer.id, boxId);
            if (!linked) continue;
          }
          mergeAlloc.set(boxId, round2((mergeAlloc.get(boxId) || 0) + Number(line.credit)));
        }
        // The allocation map is per-JE and belongs to ONE container
        // (the one the merge fed, found via the debit line). If the
        // debit account matches no container, nothing is allocated —
        // the residual rule absorbs it into the primary portion.
        if (mergedContainer) {
          (mergeAlloc as Map<number, number> & { __containerId?: number }).__containerId = mergedContainer.id;
        } else {
          mergeAlloc.clear();
        }
      }
      const mergeAllocFor = (containerId: number): Map<number, number> => {
        if (!mergeJeId) return new Map();
        const cid = (mergeAlloc as Map<number, number> & { __containerId?: number }).__containerId;
        if (cid === undefined || cid !== containerId) return new Map();
        return mergeAlloc;
      };

      // ---- Portions per container ----
      const containers = db
        .prepare('SELECT * FROM cash_containers WHERE property_id = ? ORDER BY id ASC')
        .all(pid) as Array<{
          id: number; code: string; currency: string; current_balance: number;
          primary_box_id: number | null; is_mirror: number;
        }>;
      const boxById = new Map<number, { id: number; code: string; currency: string; current_balance: number }>();
      for (const b of db.prepare('SELECT * FROM cash_boxes WHERE property_id = ?').all(pid) as Array<{ id: number; code: string; currency: string; current_balance: number }>) {
        boxById.set(b.id, b);
      }

      for (const c of containers) {
        const links = db
          .prepare('SELECT cash_box_id FROM cash_box_containers WHERE property_id = ? AND container_id = ? ORDER BY cash_box_id ASC')
          .all(pid, c.id) as Array<{ cash_box_id: number }>;
        if (links.length === 0) continue;

        // Live total. On the FIRST backfill a mirror container's
        // total is its primary box's balance (the old rule — every
        // legacy flow moved the box, so the box is the truth, and a
        // direct box transfer is attributed through it). On later
        // re-runs the stored current_balance is the truth: after
        // migration 023 the total is the sum of portions and no
        // longer follows the box.
        let total = round2(c.current_balance);
        if (firstRun && c.is_mirror && c.primary_box_id) {
          const box = boxById.get(c.primary_box_id);
          if (box) total = round2(box.current_balance);
        }

        const alloc = mergeAllocFor(c.id);
        const portions = new Map<number, number>();
        for (const link of links) {
          const boxId = link.cash_box_id;
          // Movements for this (container, box), EXCLUDING the
          // migration-021 merge ADJUSTMENT rows (they were logged
          // against the buffet box, not their source boxes; the JE
          // credits above carry the true split). Merge rows are
          // identified by the 'migration 021' marker in their
          // description, or by pointing at the merge JE.
          const sumRow = db
            .prepare(
              `SELECT COALESCE(SUM(signed_amount), 0) AS s
               FROM cash_container_transactions
               WHERE property_id = ? AND container_id = ? AND cash_box_id = ?
                 AND NOT (tx_type = 'ADJUSTMENT' AND (description LIKE '%migration 021%' ${mergeJeId ? 'OR journal_entry_id = ?' : ''}))`
            )
            .get(pid, c.id, boxId, ...(mergeJeId ? [mergeJeId] : [])) as { s: number };
          let portion = round2(sumRow.s + (alloc.get(boxId) || 0));
          portions.set(boxId, portion);
        }

        // RESIDUAL RULE: any unattributable difference lands on the
        // primary box's portion so the total stays exact.
        const derivedSum = round2([...portions.values()].reduce((s, v) => s + v, 0));
        const residual = round2(total - derivedSum);
        if (residual !== 0) {
          const primaryId = c.primary_box_id && portions.has(c.primary_box_id)
            ? c.primary_box_id
            : links[0].cash_box_id;
          portions.set(primaryId, round2((portions.get(primaryId) || 0) + residual));
        }

        for (const [boxId, portion] of portions) {
          db.prepare('UPDATE cash_box_containers SET balance = ? WHERE property_id = ? AND container_id = ? AND cash_box_id = ?')
            .run(round2(portion), pid, c.id, boxId);
        }
        // Cached total = sum of portions (exact by construction).
        const totalAfter = round2([...portions.values()].reduce((s, v) => s + v, 0));
        db.prepare('UPDATE cash_containers SET current_balance = ? WHERE id = ? AND property_id = ?').run(totalAfter, c.id, pid);
      }

      // ---- Box balances (FIRST RUN ONLY): portions + preserved
      // box-only money. On later re-runs the box balances are
      // already portion-based and must not be recomputed from the
      // old mirror rule.
      if (firstRun) {
      // Snapshot the OLD box balances and container totals first:
      // mirror totals read the primary box, so they must be taken
      // before any box is rewritten.
      const oldBoxBalance = new Map<number, number>();
      for (const b of boxById.values()) oldBoxBalance.set(b.id, round2(b.current_balance));
      const liveTotalOf = (c: { current_balance: number; primary_box_id: number | null; is_mirror: number }): number => {
        if (c.is_mirror && c.primary_box_id) {
          const box = boxById.get(c.primary_box_id);
          if (box) return round2(box.current_balance);
        }
        return round2(c.current_balance);
      };
      const allContainers = db
        .prepare('SELECT * FROM cash_containers WHERE property_id = ?')
        .all(pid) as Array<{ id: number; currency: string; current_balance: number; primary_box_id: number | null; is_mirror: number }>;
      for (const box of boxById.values()) {
        const boxCur = String(box.currency || '').toUpperCase();
        // Sum of the portions now sitting in this box (same
        // currency as the box; a foreign-currency portion is not
        // added 1:1 to a base-currency box balance).
        const portionRows = db
          .prepare(
            `SELECT COALESCE(SUM(cbc.balance), 0) AS s
             FROM cash_box_containers cbc
             JOIN cash_containers cc ON cc.id = cbc.container_id
             WHERE cbc.property_id = ? AND cbc.cash_box_id = ? AND UPPER(cc.currency) = ?`
          )
          .get(pid, box.id, boxCur) as { s: number };
        const portionTotal = round2(portionRows.s);
        // Old-model total for this box: the live totals of the
        // containers it is primary for (same currency).
        let primaryTotal = 0;
        for (const c of allContainers) {
          if (c.primary_box_id === box.id && String(c.currency || '').toUpperCase() === boxCur) {
            primaryTotal = round2(primaryTotal + liveTotalOf(c));
          }
        }
        const boxOnly = round2((oldBoxBalance.get(box.id) || 0) - primaryTotal);
        const newBalance = round2(portionTotal + boxOnly);
        db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ? AND property_id = ?').run(newBalance, box.id, pid);
      }
      } // end firstRun box-balance recompute
    }
  }
};
