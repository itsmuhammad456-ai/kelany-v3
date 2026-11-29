import type { Migration } from '../connection.ts';

/**
 * Migration 012 — Expanded Buffet (from the general idea of Muhammad's
 * first working system, rebuilt cleaner — not a copy of its errors).
 *
 * No table rebuild: pos_orders keeps its CHECK constraints
 * (order_type IN ('ROOM_CHARGE','WALK_IN','BUFFET_EXTRA'),
 * payment_status IN ('CHARGED_TO_ROOM','PAID_DIRECT','PENDING_APPROVAL','VOIDED'))
 * because it is referenced by pos_order_lines and folio charges.
 *
 * - menu_items.item_type: RECIPE (sells by deducting recipe ingredients),
 *   STOCK (sells by deducting one linked inventory item), NON_STOCK
 *   (no stock deduction; cost comes from cost_price). Backfill: an item
 *   with recipe rows becomes RECIPE, otherwise NON_STOCK.
 * - menu_items.inventory_item_id / stock_qty_per_sale: the linked raw
 *   material and how much of it one sale consumes (STOCK items only).
 * - pos_orders.buyer_type / staff_employee_id / staff_pay_status:
 *   staff orders are pos_orders rows with order_type='BUFFET_EXTRA'
 *   (the previously unused CHECK value), buyer_type='STAFF', linked to
 *   an HR employee (employees.id — any employee can order on account,
 *   not only system users). payment_status is 'CHARGED_TO_ROOM' for
 *   on-account orders (charged to an account — the staff account) and
 *   'PAID_DIRECT' for pay-now. staff_pay_status is ON_ACCOUNT until the
 *   balance is collected/settled, then SETTLED.
 * - fb_operations_log: every buffet operation (order, staff payment,
 *   staff settlement, buffet settlement, waste, stock adjustment) with
 *   date, type, amount, Arabic description and the employee who did it.
 * - staff_buffet_payments / staff_buffet_settlements: staff collections
 *   and month-end settlements (one row per employee settled).
 * - fb_settlements: Buffet Wallet -> Hotel Treasury settlement transfers.
 * - COA 1203 ذمم الموظفين (بوفيه), role STAFF_AR — the receivable
 *   debited when a staff member orders on account; 2302 رواتب مستحقة
 *   للموظفين, role SALARY_PAYABLE — debited when the month-end
 *   settlement is a payroll deduction instead of cash.
 * - Warehouse WH-FRIDGE ثلاجة البوفيه (FB department) for cold storage.
 *
 * Warehouse locations are SIMPLE: stock_balances already splits one
 * item by warehouse, so the same item can sit in the fridge and in
 * outside storage at the same time. Purchases can be entered in packs
 * / cartons (inventory_items.pack_size + pack_unit) and are always
 * converted to base units (e.g. 2 packs × 24 cans = 48 cans). Moving
 * stock fridge <-> storage is the existing /inventory/transfer — one
 * call, no process around it.
 *
 * Item types are exactly three, as Muhammad defined them:
 * (a) RECIPE — ليه وصفة (tea, coffee, breakfast box: ALL components
 *     are deducted from stock when sold);
 * (b) STOCK — مخزني (a ready item linked to one raw material);
 * (c) NON_STOCK — غير مخزني (bought from outside, e.g. a lunch meal
 *     from a restaurant: no stock deduction, but the payment to the
 *     restaurant is recorded as an external purchase from the cashbox).
 *
 * Permissions: the MANAGER has ALL permissions open by default. The
 * backfill below grants the HOTEL_MANAGER role every permission code
 * (and SYSTEM_ADMIN too, for safety), and the Admin page now has an
 * editable roles/permissions screen — the manager decides who can do
 * what; nothing about permissions is hard-coded in the UI.
 *
 * Seed (only when a property row already exists — on a fresh DB the
 * property does not exist yet when migrations run, and seed.ts creates
 * the same rows after migrations; every insert is NOT EXISTS-guarded
 * so re-running is safe):
 * - Raw materials (FB warehouse): شاي أسود 1,400 جرام @ 0.40,
 *   لبن بودرة 2,500 جرام @ 0.90, سكر 9,200 جرام @ 0.05,
 *   أكياس شاي 200 قطعة @ 2.00.
 * - Breakfast (mostly dry items, bought by carton; bread bought day
 *   by day in small quantities): جبنة نستو 120 قطعة @ 8 (كرتونة 24),
 *   عصير علبة 100 علبة @ 12 (كرتونة 12), باتيه 80 قطعة @ 10
 *   (كرتونة 12), عيش فينو 50 رغيف @ 3 (كيس 10), مربى 60 باكيت
 *   @ 5 (كرتونة 12).
 * - علبة إفطار (FB-BF-BOX, RECIPE, sale 60): نستو 1 (8) + عصير 1
 *   (12) + باتيه 1 (10) + فينو 1 (3) + مربى 1 (5) = cost 38.00,
 *   profit 22.00.
 * - شاي حليب (FB-TEA-MILK, RECIPE, sale 25): شاي أسود 5 جرام (2.00)
 *   + لبن بودرة 15 جرام (13.50) + سكر 10 جرام (0.50) = cost 16.00,
 *   profit 9.00 (36%).
 * - شاي أسود فتلة (FB-TEA-BAG, STOCK, sale 5): 1 × كيس شاي = cost
 *   2.00, profit 3.00 (60%).
 * - وجبة لحم (FB-LUNCH-MEAT, NON_STOCK, sale 220, cost 170): bought
 *   from an outside restaurant — cost 170 is paid from the cashbox
 *   via an external purchase, profit 50.
 * - كانز مشروب غازي (CAN-SODA, علبة, باكيت 24, @ 15): bought in
 *   packs, tracked in cans, split fridge / outside storage.
 */
export const migration012: Migration = {
  id: '012',
  name: 'buffet_expanded',
  up: (db) => {
    // Packs / cartons: purchases are entered in packs and converted to
    // base units (pack_size units per pack). pack_size 1 = sold by the unit.
    const invCols = new Set(
      (db.prepare('PRAGMA table_info(inventory_items)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    if (!invCols.has('pack_size')) {
      db.exec('ALTER TABLE inventory_items ADD COLUMN pack_size REAL NOT NULL DEFAULT 1');
    }
    if (!invCols.has('pack_unit')) {
      db.exec("ALTER TABLE inventory_items ADD COLUMN pack_unit TEXT NOT NULL DEFAULT ''");
    }

    // Manager = full access by default: grant HOTEL_MANAGER (and
    // SYSTEM_ADMIN, for safety) every permission code that exists.
    // The manager can change this later from the Admin page — the
    // permissions screen is editable, not hard-coded.
    const managerRole = db.prepare("SELECT id FROM roles WHERE code = 'HOTEL_MANAGER'").get() as { id: number } | undefined;
    const adminRole = db.prepare("SELECT id FROM roles WHERE code = 'SYSTEM_ADMIN'").get() as { id: number } | undefined;
    for (const role of [managerRole, adminRole]) {
      if (!role) continue;
      db.prepare(
        `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
         SELECT ?, id FROM permissions`
      ).run(role.id);
    }

    const menuCols = new Set(
      (db.prepare('PRAGMA table_info(menu_items)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    if (!menuCols.has('item_type')) {
      db.exec(
        "ALTER TABLE menu_items ADD COLUMN item_type TEXT NOT NULL DEFAULT 'RECIPE' CHECK (item_type IN ('RECIPE','STOCK','NON_STOCK'))"
      );
    }
    if (!menuCols.has('inventory_item_id')) {
      db.exec('ALTER TABLE menu_items ADD COLUMN inventory_item_id INTEGER REFERENCES inventory_items(id)');
    }
    if (!menuCols.has('stock_qty_per_sale')) {
      db.exec('ALTER TABLE menu_items ADD COLUMN stock_qty_per_sale REAL NOT NULL DEFAULT 1');
    }
    // Backfill the type from what already exists: recipe rows -> RECIPE,
    // anything else -> NON_STOCK (its cost comes from cost_price and
    // selling it deducts nothing, exactly like before).
    db.exec(`
      UPDATE menu_items SET item_type = 'RECIPE'
      WHERE id IN (SELECT DISTINCT menu_item_id FROM recipe_ingredients);
      UPDATE menu_items SET item_type = 'NON_STOCK'
      WHERE id NOT IN (SELECT DISTINCT menu_item_id FROM recipe_ingredients);
    `);

    const posCols = new Set(
      (db.prepare('PRAGMA table_info(pos_orders)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    if (!posCols.has('buyer_type')) {
      db.exec(
        "ALTER TABLE pos_orders ADD COLUMN buyer_type TEXT NOT NULL DEFAULT 'GUEST' CHECK (buyer_type IN ('GUEST','STAFF','WALK_IN'))"
      );
    }
    if (!posCols.has('staff_employee_id')) {
      db.exec('ALTER TABLE pos_orders ADD COLUMN staff_employee_id INTEGER REFERENCES employees(id)');
    }
    if (!posCols.has('staff_pay_status')) {
      db.exec(
        "ALTER TABLE pos_orders ADD COLUMN staff_pay_status TEXT NOT NULL DEFAULT 'SETTLED' CHECK (staff_pay_status IN ('SETTLED','ON_ACCOUNT'))"
      );
    }
    // Existing walk-in orders are walk-in buyers; room charges are guests.
    db.exec(`
      UPDATE pos_orders SET buyer_type = 'WALK_IN' WHERE order_type = 'WALK_IN';
      UPDATE pos_orders SET buyer_type = 'GUEST' WHERE order_type IN ('ROOM_CHARGE', 'BUFFET_EXTRA');
    `);
    // Discounts need a reason (manager control): recorded on the order.
    if (!posCols.has('discount_reason')) {
      db.exec("ALTER TABLE pos_orders ADD COLUMN discount_reason TEXT NOT NULL DEFAULT ''");
    }

    // Buffet shifts: open with the cash counted in the drawer, close by
    // counting the drawer again — expected = opening + cash sales during
    // the shift, difference = shortage / overage. One open shift at a time.
    // Stock counts: the counted quantity vs the system quantity, with the
    // difference — applying an adjustment needs a manager (HOTEL_MANAGER
    // or SYSTEM_ADMIN); anyone else only files the count as PENDING.
    db.exec(`
      CREATE TABLE IF NOT EXISTS fb_shifts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        opened_by INTEGER NOT NULL REFERENCES users(id),
        opened_at TEXT NOT NULL DEFAULT (datetime('now')),
        opening_cash REAL NOT NULL DEFAULT 0,
        cash_box_id INTEGER REFERENCES cash_boxes(id),
        closed_by INTEGER REFERENCES users(id),
        closed_at TEXT,
        counted_cash REAL,
        expected_cash REAL,
        difference REAL,
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED'))
      );
      CREATE TABLE IF NOT EXISTS fb_stock_counts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        item_id INTEGER NOT NULL REFERENCES inventory_items(id),
        warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
        system_qty REAL NOT NULL,
        counted_qty REAL NOT NULL,
        difference REAL NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPLIED','REJECTED')),
        counted_by INTEGER REFERENCES users(id),
        approved_by INTEGER REFERENCES users(id),
        notes TEXT DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_fsc_status ON fb_stock_counts(property_id, status);
    `);

    db.exec(`
      CREATE TABLE IF NOT EXISTS fb_operations_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        log_date TEXT NOT NULL DEFAULT (datetime('now')),
        operation_type TEXT NOT NULL CHECK (operation_type IN ('ORDER','STAFF_PAYMENT','STAFF_SETTLEMENT','BUFFET_SETTLEMENT','STOCK','WASTE','EXPENSE')),
        reference_number TEXT NOT NULL DEFAULT '',
        amount REAL NOT NULL DEFAULT 0,
        description_ar TEXT NOT NULL DEFAULT '',
        employee_id INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_fb_log_prop ON fb_operations_log(property_id, id DESC);

      CREATE TABLE IF NOT EXISTS staff_buffet_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        amount REAL NOT NULL,
        payment_method TEXT NOT NULL DEFAULT 'CASH' CHECK (payment_method IN ('CASH','PAYROLL','WALLET')),
        cash_box_id INTEGER REFERENCES cash_boxes(id),
        settlement_id INTEGER REFERENCES staff_buffet_settlements(id),
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        notes TEXT DEFAULT '',
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_sbp_emp ON staff_buffet_payments(property_id, employee_id);

      CREATE TABLE IF NOT EXISTS staff_buffet_settlements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        employee_id INTEGER REFERENCES employees(id),
        period_start TEXT NOT NULL,
        period_end TEXT NOT NULL,
        total_amount REAL NOT NULL,
        settlement_mode TEXT NOT NULL DEFAULT 'CASH' CHECK (settlement_mode IN ('CASH','PAYROLL')),
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS fb_settlements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        settlement_number TEXT NOT NULL,
        from_box_id INTEGER NOT NULL REFERENCES cash_boxes(id),
        to_box_id INTEGER NOT NULL REFERENCES cash_boxes(id),
        amount REAL NOT NULL,
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        notes TEXT DEFAULT '',
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, settlement_number)
      );
    `);

    const prop = db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number } | undefined;
    if (!prop) return;
    const pid = prop.id;

    // New GL accounts (insert if missing; fresh installs get them from seed.ts).
    const ensureCoa = (code: string, nameAr: string, nameEn: string, type: string, role: string) => {
      const ex = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(pid, code) as
        | { id: number }
        | undefined;
      if (ex) return ex.id;
      return Number(
        db
          .prepare(
            'INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, is_postable, system_role) VALUES (?, ?, ?, ?, ?, 1, ?)'
          )
          .run(pid, code, nameAr, nameEn, type, role).lastInsertRowid
      );
    };
    ensureCoa('1203', 'ذمم الموظفين (بوفيه)', 'Staff Receivable (Buffet)', 'ASSET', 'STAFF_AR');
    ensureCoa('2302', 'رواتب مستحقة للموظفين', 'Salaries Payable', 'LIABILITY', 'SALARY_PAYABLE');

    // Fridge warehouse for cold storage (FB department).
    let fridgeId: number | undefined;
    const whFridge = db.prepare("SELECT id FROM warehouses WHERE property_id = ? AND code = 'WH-FRIDGE'").get(pid) as
      | { id: number }
      | undefined;
    if (whFridge) {
      fridgeId = whFridge.id;
    } else {
      fridgeId = Number(
        db
          .prepare("INSERT INTO warehouses (property_id, code, name_ar, name_en, department) VALUES (?, 'WH-FRIDGE', 'ثلاجة البوفيه', 'Buffet Fridge', 'FB')")
          .run(pid).lastInsertRowid
      );
    }

    const whFb = db.prepare("SELECT id FROM warehouses WHERE property_id = ? AND department = 'FB' AND code = 'WH-FB'").get(pid) as
      | { id: number }
      | undefined;
    const fbWhId = whFb?.id ?? fridgeId;
    if (!fbWhId) return;

    const catBev = db.prepare("SELECT id FROM item_categories WHERE property_id = ? AND code = 'BEV'").get(pid) as
      | { id: number }
      | undefined;
    const catFood = db.prepare("SELECT id FROM item_categories WHERE property_id = ? AND code = 'FOOD'").get(pid) as
      | { id: number }
      | undefined;

    // Raw materials (insert if missing, with opening balances).
    // packSize/packUnit: how the item is BOUGHT (e.g. 24 cans per pack)
    // — stock itself is always tracked in base units (uom).
    const ensureInv = (
      sku: string,
      nameAr: string,
      nameEn: string,
      catId: number | undefined,
      uom: string,
      reorder: number,
      cost: number,
      qty: number,
      packSize = 1,
      packUnit = ''
    ) => {
      const ex = db.prepare('SELECT id FROM inventory_items WHERE property_id = ? AND sku = ?').get(pid, sku) as
        | { id: number }
        | undefined;
      if (ex) return ex.id;
      const id = Number(
        db
          .prepare(
            'INSERT INTO inventory_items (property_id, sku, barcode, name_ar, name_en, category_id, uom, reorder_level, avg_cost, pack_size, pack_unit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
          )
          .run(pid, sku, '', nameAr, nameEn, catId ?? null, uom, reorder, cost, packSize, packUnit).lastInsertRowid
      );
      db.prepare('INSERT INTO stock_balances (property_id, warehouse_id, item_id, quantity, avg_cost) VALUES (?, ?, ?, ?, ?)')
        .run(pid, fbWhId, id, qty, cost);
      return id;
    };
    const teaBlack = ensureInv('TEA-BLACK', 'شاي أسود', 'Black Tea', catBev?.id, 'GRAM', 500, 0.4, 1400);
    const milkPowder = ensureInv('MILK-POWDER', 'لبن بودرة', 'Milk Powder', catBev?.id, 'GRAM', 500, 0.9, 2500);
    const sugar = ensureInv('SUGAR', 'سكر', 'Sugar', catFood?.id, 'GRAM', 1000, 0.05, 9200);
    const teaBag = ensureInv('TEA-BAG', 'أكياس شاي', 'Tea Bags', catBev?.id, 'UNIT', 20, 2, 200);
    // Breakfast dry items (bought by carton; bread day by day, small qty).
    const nesto = ensureInv('CHEESE-NESTO', 'جبنة نستو', 'Nesto Cheese', catFood?.id, 'UNIT', 24, 8, 120, 24, 'كرتونة');
    const juiceBox = ensureInv('JUICE-BOX', 'عصير علبة', 'Juice Box', catBev?.id, 'UNIT', 12, 12, 100, 12, 'كرتونة');
    const patty = ensureInv('PATTY', 'باتيه', 'Patty', catFood?.id, 'UNIT', 12, 10, 80, 12, 'كرتونة');
    const fino = ensureInv('FINO', 'عيش فينو', 'Fino Bread', catFood?.id, 'UNIT', 10, 3, 50, 10, 'كيس');
    const jam = ensureInv('JAM', 'مربى', 'Jam', catFood?.id, 'UNIT', 12, 5, 60, 12, 'كرتونة');
    // Cans: bought in packs of 24, tracked in cans, split fridge/storage.
    ensureInv('CAN-SODA', 'كانز مشروب غازي', 'Soda Can', catBev?.id, 'UNIT', 24, 15, 0, 24, 'باكيت');

    // Menu items (insert if missing).
    const mcDrinks = db.prepare("SELECT id FROM menu_categories WHERE property_id = ? AND name_ar = 'المشروبات والقهوة'").get(pid) as
      | { id: number }
      | undefined;
    if (mcDrinks) {
      const exTea = db.prepare("SELECT id FROM menu_items WHERE property_id = ? AND code = 'FB-TEA-MILK'").get(pid) as
        | { id: number }
        | undefined;
      if (!exTea) {
        const mid = Number(
          db
            .prepare(
              "INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type) VALUES (?, ?, 'FB-TEA-MILK', 'شاي حليب', 'Tea with Milk', 'DRINKS', 25, 16, ?, 'RECIPE')"
            )
            .run(pid, mcDrinks.id, fbWhId).lastInsertRowid
        );
        // Recipe cost: 5g tea (2.00) + 15g milk (13.50) + 10g sugar (0.50) = 16.00.
        db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 5)').run(mid, teaBlack);
        db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 15)').run(mid, milkPowder);
        db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 10)').run(mid, sugar);
      }
      const exBag = db.prepare("SELECT id FROM menu_items WHERE property_id = ? AND code = 'FB-TEA-BAG'").get(pid) as
        | { id: number }
        | undefined;
      if (!exBag) {
        db.prepare(
          "INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type, inventory_item_id, stock_qty_per_sale) VALUES (?, ?, 'FB-TEA-BAG', 'شاي أسود فتلة', 'Black Tea Bag', 'DRINKS', 5, 2, ?, 'STOCK', ?, 1)"
        ).run(pid, mcDrinks.id, fbWhId, teaBag);
      }
    }
    // Breakfast box (RECIPE bundle — selling it deducts ALL components)
    // and the outside-restaurant lunch meal (NON_STOCK).
    const mcMain = db.prepare("SELECT id FROM menu_categories WHERE property_id = ? AND name_ar = 'الأطباق الرئيسية والبوفيه'").get(pid) as
      | { id: number }
      | undefined;
    if (mcMain) {
      const exBox = db.prepare("SELECT id FROM menu_items WHERE property_id = ? AND code = 'FB-BF-BOX'").get(pid) as
        | { id: number }
        | undefined;
      if (!exBox) {
        const mid = Number(
          db
            .prepare(
              "INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type) VALUES (?, ?, 'FB-BF-BOX', 'علبة إفطار', 'Breakfast Box', 'BREAKFAST', 60, 38, ?, 'RECIPE')"
            )
            .run(pid, mcMain.id, fbWhId).lastInsertRowid
        );
        // Bundle cost: نستو 8 + عصير 12 + باتيه 10 + فينو 3 + مربى 5 = 38.
        db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(mid, nesto);
        db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(mid, juiceBox);
        db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(mid, patty);
        db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(mid, fino);
        db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(mid, jam);
      }
      const exLunch = db.prepare("SELECT id FROM menu_items WHERE property_id = ? AND code = 'FB-LUNCH-MEAT'").get(pid) as
        | { id: number }
        | undefined;
      if (!exLunch) {
        // Lunch from an outside restaurant: bought for 170, sold for 220,
        // profit 50. NON_STOCK — no stock deduction; the 170 is recorded
        // as an external purchase from the cashbox (see /fb/external-purchase).
        db.prepare(
          "INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type) VALUES (?, ?, 'FB-LUNCH-MEAT', 'وجبة لحم (من مطعم خارجي)', 'Meat Meal (outside restaurant)', 'LUNCH', 220, 170, ?, 'NON_STOCK')"
        ).run(pid, mcMain.id, fbWhId);
      }
    }
  }
};
