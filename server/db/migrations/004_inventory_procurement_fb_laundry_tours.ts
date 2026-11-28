import type { Migration } from '../connection.ts';

export const migration004: Migration = {
  id: '004',
  name: 'inventory_procurement_fb_laundry_tours',
  up: (db) => {
    db.exec(`
      CREATE TABLE warehouses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        department TEXT NOT NULL DEFAULT 'GENERAL',
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, code)
      );

      CREATE TABLE item_categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        UNIQUE(property_id, code)
      );

      CREATE TABLE inventory_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        sku TEXT NOT NULL,
        barcode TEXT DEFAULT '',
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        category_id INTEGER REFERENCES item_categories(id),
        uom TEXT NOT NULL DEFAULT 'UNIT',
        reorder_level REAL NOT NULL DEFAULT 5,
        avg_cost REAL NOT NULL DEFAULT 0,
        track_expiry INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, sku)
      );

      CREATE TABLE stock_balances (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
        item_id INTEGER NOT NULL REFERENCES inventory_items(id),
        quantity REAL NOT NULL DEFAULT 0,
        avg_cost REAL NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(warehouse_id, item_id)
      );

      CREATE TABLE stock_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
        item_id INTEGER NOT NULL REFERENCES inventory_items(id),
        batch_number TEXT NOT NULL,
        expiry_date TEXT,
        quantity REAL NOT NULL DEFAULT 0,
        unit_cost REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE stock_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        movement_number TEXT NOT NULL,
        warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
        target_warehouse_id INTEGER REFERENCES warehouses(id),
        item_id INTEGER NOT NULL REFERENCES inventory_items(id),
        movement_type TEXT NOT NULL CHECK (
          movement_type IN ('RECEIPT','ISSUE','TRANSFER_OUT','TRANSFER_IN','ADJUSTMENT','WASTE','POS_DEDUCTION','RETURN_SUPPLIER')
        ),
        quantity REAL NOT NULL,
        unit_cost REAL NOT NULL DEFAULT 0,
        total_cost REAL NOT NULL DEFAULT 0,
        batch_number TEXT DEFAULT '',
        source_module TEXT DEFAULT '',
        source_id TEXT DEFAULT '',
        notes TEXT DEFAULT '',
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        performed_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE suppliers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        contact_person TEXT DEFAULT '',
        phone TEXT DEFAULT '',
        email TEXT DEFAULT '',
        tax_number TEXT DEFAULT '',
        address TEXT DEFAULT '',
        balance REAL NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, code)
      );

      CREATE TABLE purchase_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        po_number TEXT NOT NULL,
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
        warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
        order_date TEXT NOT NULL,
        expected_date TEXT,
        status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','REQUESTED','APPROVED','PARTIAL_RECEIVED','RECEIVED','CANCELLED')),
        subtotal REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL DEFAULT 0,
        notes TEXT DEFAULT '',
        created_by INTEGER REFERENCES users(id),
        approved_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, po_number)
      );

      CREATE TABLE purchase_order_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        purchase_order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
        item_id INTEGER NOT NULL REFERENCES inventory_items(id),
        quantity REAL NOT NULL,
        received_qty REAL NOT NULL DEFAULT 0,
        unit_cost REAL NOT NULL,
        line_total REAL NOT NULL
      );

      CREATE TABLE purchase_invoices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        invoice_number TEXT NOT NULL,
        supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
        purchase_order_id INTEGER REFERENCES purchase_orders(id),
        warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
        invoice_date TEXT NOT NULL,
        subtotal REAL NOT NULL,
        tax_amount REAL NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL,
        paid_amount REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','PARTIALLY_PAID','PAID','RETURNED')),
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, invoice_number)
      );

      -- Restaurant & Buffet
      CREATE TABLE menu_categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE menu_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        category_id INTEGER REFERENCES menu_categories(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        meal_period TEXT NOT NULL DEFAULT 'ALL' CHECK (meal_period IN ('ALL','BREAKFAST','LUNCH','DINNER','DRINKS')),
        sale_price REAL NOT NULL DEFAULT 0,
        cost_price REAL NOT NULL DEFAULT 0,
        warehouse_id INTEGER REFERENCES warehouses(id),
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, code)
      );

      CREATE TABLE recipe_ingredients (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        menu_item_id INTEGER NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
        inventory_item_id INTEGER NOT NULL REFERENCES inventory_items(id),
        quantity REAL NOT NULL CHECK (quantity > 0),
        UNIQUE(menu_item_id, inventory_item_id)
      );

      CREATE TABLE buffet_sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        session_date TEXT NOT NULL,
        meal_type TEXT NOT NULL CHECK (meal_type IN ('BREAKFAST','LUNCH','DINNER')),
        included_count INTEGER NOT NULL DEFAULT 0,
        extra_count INTEGER NOT NULL DEFAULT 0,
        notes TEXT DEFAULT '',
        recorded_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE pos_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        order_number TEXT NOT NULL,
        order_type TEXT NOT NULL DEFAULT 'ROOM_CHARGE' CHECK (order_type IN ('ROOM_CHARGE','WALK_IN','BUFFET_EXTRA')),
        booking_id INTEGER REFERENCES bookings(id),
        stay_id INTEGER REFERENCES stays(id),
        guest_id INTEGER REFERENCES guests(id),
        customer_name TEXT DEFAULT '',
        meal_period TEXT DEFAULT 'ALL',
        subtotal REAL NOT NULL DEFAULT 0,
        discount_amount REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL DEFAULT 0,
        total_cost REAL NOT NULL DEFAULT 0,
        payment_status TEXT NOT NULL DEFAULT 'CHARGED_TO_ROOM' CHECK (payment_status IN ('CHARGED_TO_ROOM','PAID_DIRECT','PENDING_APPROVAL','VOIDED')),
        cash_box_id INTEGER REFERENCES cash_boxes(id),
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, order_number)
      );

      CREATE TABLE pos_order_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pos_order_id INTEGER NOT NULL REFERENCES pos_orders(id) ON DELETE CASCADE,
        menu_item_id INTEGER NOT NULL REFERENCES menu_items(id),
        quantity REAL NOT NULL,
        unit_price REAL NOT NULL,
        unit_cost REAL NOT NULL DEFAULT 0,
        line_total REAL NOT NULL
      );

      -- Laundry
      CREATE TABLE laundry_services (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        price REAL NOT NULL DEFAULT 0,
        cost_estimate REAL NOT NULL DEFAULT 0,
        UNIQUE(property_id, code)
      );

      CREATE TABLE laundry_orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        order_number TEXT NOT NULL,
        booking_id INTEGER REFERENCES bookings(id),
        stay_id INTEGER REFERENCES stays(id),
        room_id INTEGER REFERENCES rooms(id),
        guest_id INTEGER REFERENCES guests(id),
        received_date TEXT NOT NULL,
        expected_delivery_date TEXT NOT NULL,
        delivered_at TEXT,
        status TEXT NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED','PROCESSING','READY','DELIVERED','CANCELLED')),
        billing_mode TEXT NOT NULL DEFAULT 'ROOM_CHARGE' CHECK (billing_mode IN ('ROOM_CHARGE','DIRECT_PAYMENT')),
        total_amount REAL NOT NULL DEFAULT 0,
        total_cost REAL NOT NULL DEFAULT 0,
        incident_notes TEXT DEFAULT '',
        has_incident INTEGER NOT NULL DEFAULT 0,
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, order_number)
      );

      CREATE TABLE laundry_order_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        laundry_order_id INTEGER NOT NULL REFERENCES laundry_orders(id) ON DELETE CASCADE,
        laundry_service_id INTEGER NOT NULL REFERENCES laundry_services(id),
        item_description TEXT NOT NULL,
        quantity INTEGER NOT NULL DEFAULT 1,
        unit_price REAL NOT NULL,
        line_total REAL NOT NULL
      );

      -- Tours & Activities
      CREATE TABLE tours (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        supplier_id INTEGER REFERENCES suppliers(id),
        guide_name TEXT DEFAULT '',
        transport_info TEXT DEFAULT '',
        capacity INTEGER NOT NULL DEFAULT 20,
        adult_price REAL NOT NULL DEFAULT 0,
        child_price REAL NOT NULL DEFAULT 0,
        cost_per_person REAL NOT NULL DEFAULT 0,
        commission_percent REAL NOT NULL DEFAULT 10,
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, code)
      );

      CREATE TABLE tour_bookings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        tour_booking_number TEXT NOT NULL,
        tour_id INTEGER NOT NULL REFERENCES tours(id),
        tour_date TEXT NOT NULL,
        booking_id INTEGER REFERENCES bookings(id),
        stay_id INTEGER REFERENCES stays(id),
        guest_id INTEGER REFERENCES guests(id),
        customer_name TEXT NOT NULL,
        adults INTEGER NOT NULL DEFAULT 1,
        children INTEGER NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL DEFAULT 0,
        total_cost REAL NOT NULL DEFAULT 0,
        commission_amount REAL NOT NULL DEFAULT 0,
        billing_mode TEXT NOT NULL DEFAULT 'ROOM_CHARGE' CHECK (billing_mode IN ('ROOM_CHARGE','DIRECT_PAYMENT')),
        status TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED','COMPLETED','CANCELLED')),
        participants_json TEXT NOT NULL DEFAULT '[]',
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, tour_booking_number)
      );
    `);
  }
};
