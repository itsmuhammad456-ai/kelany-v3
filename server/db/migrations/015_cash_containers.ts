import type { Migration } from '../connection.ts';

/**
 * Migration 015 — Cash containers (الحاويات) inside cash boxes.
 *
 * The user's model: a cash box (خزنة) is a group of containers
 * (حاويات). Each container has its own kind, currency and balance:
 *   - CASH نقدي، INSTAPAY إنستا باي، WALLET محفظة (فودافون/أورنج)،
 *     FAWRY ماكينة فوري، BANK بنك، OTHER أخرى.
 * - A container can be linked to several boxes (shared, e.g. one
 *   InstaPay wallet used by the hotel, laundry and buffet boxes) but
 *   it is ONE row with ONE balance — totals count it exactly once,
 *   however many boxes link to it.
 * - cash_containers.primary_box_id: the box the container was created
 *   from (1:1 mirror — one box is primary for at most one container).
 *   The container's live balance is read from its primary box, so
 *   every existing flow that moves a box balance (payments, POS,
 *   laundry, transfers) moves the container too, with zero drift.
 *   Containers created later without a free primary box keep their
 *   own stored balance.
 * - cash_box_containers: the many-to-many link (box ↔ container).
 * - cash_container_transactions: the per-container movement log —
 *   every movement records where the money came from and where it
 *   went (counter_container_id / box_id), the FX rate when a transfer
 *   crosses currencies, and the journal entry id.
 * - New GL account 3201 مسحوبات الأرباح (OWNER_DRAWINGS, EQUITY) for
 *   profit withdrawals: Dr OWNER_DRAWINGS / Cr container account.
 *
 * Migration of existing boxes (NOT EXISTS-guarded, safe to re-run):
 * - Every existing cash box gets ONE container carrying its own
 *   balance, currency and GL account (kind from provider/box_type).
 * - Shared wallets (is_shared=1, e.g. CB-INSTAPAY) become ONE shared
 *   container linked to the boxes of the departments it was linked
 *   to (FRONT_DESK→CB-FD, FB→CB-FB, LAUNDRY→CB-LAUNDRY,
 *   ADMIN→CB-MAIN). Its 20,000 is counted once in totals, not once
 *   per department.
 * - Every migrated container is a MIRROR (is_mirror=1) of its box:
 *   its live balance is read from the box, so every existing flow
 *   that moves a box balance (payments, POS, laundry, transfers)
 *   moves the container too, with zero drift. Containers created
 *   later are never mirrors — they keep their own stored balance.
 * - No money moves: the fresh-install grand total stays 503,000
 *   (containers sum to the same figure as boxes, each counted once).
 * - On a fresh DB the property does not exist yet when migrations
 *   run, so seed.ts creates the same containers after migrations.
 */
export const migration015: Migration = {
  id: '015',
  name: 'cash_containers',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cash_containers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'CASH' CHECK (kind IN ('CASH','INSTAPAY','WALLET','FAWRY','BANK','OTHER')),
        currency TEXT NOT NULL DEFAULT 'EGP',
        account_id INTEGER NOT NULL REFERENCES chart_of_accounts(id),
        opening_balance REAL NOT NULL DEFAULT 0,
        current_balance REAL NOT NULL DEFAULT 0,
        primary_box_id INTEGER REFERENCES cash_boxes(id),
        provider TEXT NOT NULL DEFAULT '',
        account_ref TEXT NOT NULL DEFAULT '',
        is_shared INTEGER NOT NULL DEFAULT 0,
        is_mirror INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, code)
      );
      CREATE INDEX IF NOT EXISTS idx_cc_property ON cash_containers(property_id);
      CREATE INDEX IF NOT EXISTS idx_cc_primary_box ON cash_containers(primary_box_id);

      CREATE TABLE IF NOT EXISTS cash_box_containers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        cash_box_id INTEGER NOT NULL REFERENCES cash_boxes(id),
        container_id INTEGER NOT NULL REFERENCES cash_containers(id),
        UNIQUE(property_id, cash_box_id, container_id)
      );
      CREATE INDEX IF NOT EXISTS idx_cbc_box ON cash_box_containers(cash_box_id);
      CREATE INDEX IF NOT EXISTS idx_cbc_container ON cash_box_containers(container_id);

      CREATE TABLE IF NOT EXISTS cash_container_transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        container_id INTEGER NOT NULL REFERENCES cash_containers(id),
        cash_box_id INTEGER REFERENCES cash_boxes(id),
        counter_container_id INTEGER REFERENCES cash_containers(id),
        tx_type TEXT NOT NULL CHECK (tx_type IN ('OPENING','DEPOSIT','WITHDRAWAL','TRANSFER_IN','TRANSFER_OUT','PROFIT_WITHDRAWAL','ADJUSTMENT')),
        amount REAL NOT NULL CHECK (amount > 0),
        signed_amount REAL NOT NULL,
        balance_after REAL NOT NULL,
        currency TEXT NOT NULL DEFAULT 'EGP',
        fx_rate REAL,
        fx_source TEXT DEFAULT '',
        amount_converted REAL,
        description TEXT NOT NULL,
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_cct_container ON cash_container_transactions(container_id);
      CREATE INDEX IF NOT EXISTS idx_cct_property ON cash_container_transactions(property_id);
    `);

    const prop = db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number } | undefined;
    if (!prop) return; // fresh DB: seed.ts creates the same rows after migrations
    const pid = prop.id;

    // New GL account 3201 — مسحوبات الأرباح (owner drawings, EQUITY).
    const equityHeader = db.prepare("SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = '3000'").get(pid) as
      | { id: number }
      | undefined;
    db.prepare(
      `INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, parent_id, is_postable, system_role)
       SELECT ?, '3201', 'مسحوبات الأرباح', 'Owner Drawings / Profit Withdrawals', 'EQUITY', ?, 1, 'OWNER_DRAWINGS'
       WHERE NOT EXISTS (SELECT 1 FROM chart_of_accounts WHERE property_id = ? AND code = '3201')`
    ).run(pid, equityHeader?.id ?? null, pid);

    const boxes = db.prepare('SELECT * FROM cash_boxes WHERE property_id = ? ORDER BY id ASC').all(pid) as Array<{
      id: number; code: string; name_ar: string; name_en: string; box_type: string;
      currency: string; account_id: number; opening_balance: number; current_balance: number;
      provider: string; account_ref: string; is_shared: number;
    }>;
    if (boxes.length === 0) return;
    const byCode = new Map(boxes.map((b) => [b.code, b]));
    const boxIdByCode = (code: string): number | undefined => byCode.get(code)?.id;

    // Department → the box that holds that department's cash, used to
    // link a shared wallet container to the boxes of its departments.
    const deptBoxCode: Record<string, string> = {
      FRONT_DESK: 'CB-FD',
      FB: 'CB-FB',
      LAUNDRY: 'CB-LAUNDRY',
      ADMIN: 'CB-MAIN'
    };

    for (const box of boxes) {
      const containerCode = `CNT-${box.code}`;
      const existing = db.prepare('SELECT id FROM cash_containers WHERE property_id = ? AND code = ?').get(pid, containerCode) as
        | { id: number }
        | undefined;
      if (existing) continue;

      const kind =
        box.provider === 'INSTAPAY' ? 'INSTAPAY'
        : box.provider ? 'WALLET'
        : box.box_type === 'BANK' ? 'BANK'
        : box.box_type === 'POS_SETTLEMENT' ? 'OTHER'
        : 'CASH';
      const ins = db.prepare(
        `INSERT INTO cash_containers (property_id, code, name_ar, name_en, kind, currency, account_id, opening_balance, current_balance, primary_box_id, provider, account_ref, is_shared, is_mirror)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
      ).run(
        pid, containerCode, box.name_ar, box.name_en, kind, box.currency, box.account_id,
        box.opening_balance, box.current_balance, box.id, box.provider, box.account_ref, box.is_shared
      );
      const containerId = Number(ins.lastInsertRowid);

      // Link the container to its own box, plus — for a shared wallet —
      // to the boxes of every department it serves.
      const linkBoxIds = new Set<number>([box.id]);
      if (box.is_shared) {
        const depts = db.prepare('SELECT department FROM cash_box_departments WHERE property_id = ? AND cash_box_id = ?').all(pid, box.id) as Array<{ department: string }>;
        for (const d of depts) {
          const target = deptBoxCode[d.department] ? boxIdByCode(deptBoxCode[d.department]) : undefined;
          if (target) linkBoxIds.add(target);
        }
      }
      for (const boxId of linkBoxIds) {
        db.prepare('INSERT OR IGNORE INTO cash_box_containers (property_id, cash_box_id, container_id) VALUES (?, ?, ?)').run(pid, boxId, containerId);
      }

      if (box.opening_balance > 0) {
        db.prepare(
          `INSERT INTO cash_container_transactions (property_id, container_id, cash_box_id, tx_type, amount, signed_amount, balance_after, currency, description)
           VALUES (?, ?, ?, 'OPENING', ?, ?, ?, ?, ?)`
        ).run(pid, containerId, box.id, box.opening_balance, box.opening_balance, box.current_balance, box.currency, `رصيد افتتاحي — حاوية ${box.name_ar} (${containerCode})`);
      }
    }
  }
};
