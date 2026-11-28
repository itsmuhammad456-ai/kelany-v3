import type { Migration } from '../connection.ts';

export const migration002: Migration = {
  id: '002',
  name: 'rooms_guests_ocr_reservations_frontdesk',
  up: (db) => {
    db.exec(`
      CREATE TABLE buildings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, code)
      );

      CREATE TABLE floors (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        building_id INTEGER NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
        floor_number INTEGER NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        UNIQUE(building_id, floor_number)
      );

      CREATE TABLE room_types (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        base_rate REAL NOT NULL DEFAULT 0,
        max_adults INTEGER NOT NULL DEFAULT 2,
        max_children INTEGER NOT NULL DEFAULT 1,
        amenities_json TEXT NOT NULL DEFAULT '[]',
        description_ar TEXT DEFAULT '',
        description_en TEXT DEFAULT '',
        UNIQUE(property_id, code)
      );

      CREATE TABLE rooms (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        building_id INTEGER NOT NULL REFERENCES buildings(id),
        floor_id INTEGER NOT NULL REFERENCES floors(id),
        room_type_id INTEGER NOT NULL REFERENCES room_types(id),
        room_number TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (
          status IN ('AVAILABLE','RESERVED','OCCUPIED','DIRTY','CLEANING','MAINTENANCE','OUT_OF_SERVICE')
        ),
        amenities_json TEXT NOT NULL DEFAULT '[]',
        images_json TEXT NOT NULL DEFAULT '[]',
        base_rate_override REAL,
        notes TEXT DEFAULT '',
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, room_number)
      );
      CREATE INDEX idx_rooms_status ON rooms(property_id, status);

      CREATE TABLE room_status_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        room_id INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        old_status TEXT,
        new_status TEXT NOT NULL,
        reason TEXT DEFAULT '',
        changed_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE booking_sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        commission_rate REAL NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, code)
      );

      CREATE TABLE corporate_accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        contact_person TEXT DEFAULT '',
        phone TEXT DEFAULT '',
        email TEXT DEFAULT '',
        tax_number TEXT DEFAULT '',
        credit_limit REAL NOT NULL DEFAULT 0,
        discount_percent REAL NOT NULL DEFAULT 0,
        payment_terms_days INTEGER NOT NULL DEFAULT 30,
        account_id INTEGER,
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, code)
      );

      CREATE TABLE rate_plans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        meal_plan TEXT NOT NULL DEFAULT 'RO' CHECK (meal_plan IN ('RO','BB','HB','FB','AI')),
        room_type_id INTEGER REFERENCES room_types(id),
        corporate_account_id INTEGER REFERENCES corporate_accounts(id),
        multiplier REAL NOT NULL DEFAULT 1.0,
        fixed_rate REAL,
        start_date TEXT,
        end_date TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, code)
      );

      CREATE TABLE guests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        guest_code TEXT NOT NULL,
        full_name TEXT NOT NULL,
        full_name_ar TEXT DEFAULT '',
        document_type TEXT DEFAULT 'NATIONAL_ID',
        id_number TEXT DEFAULT '',
        nationality TEXT DEFAULT '',
        date_of_birth TEXT DEFAULT '',
        id_issue_date TEXT DEFAULT '',
        id_expiry_date TEXT DEFAULT '',
        gender TEXT DEFAULT '',
        phone TEXT DEFAULT '',
        email TEXT DEFAULT '',
        address TEXT DEFAULT '',
        company_id INTEGER REFERENCES corporate_accounts(id),
        vip_level TEXT DEFAULT 'STANDARD',
        preferences_json TEXT NOT NULL DEFAULT '{}',
        is_blacklisted INTEGER NOT NULL DEFAULT 0,
        merged_into_guest_id INTEGER REFERENCES guests(id),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, guest_code)
      );
      CREATE INDEX idx_guests_lookup ON guests(property_id, id_number, phone, full_name);

      CREATE TABLE guest_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        guest_id INTEGER NOT NULL REFERENCES guests(id) ON DELETE CASCADE,
        note_type TEXT NOT NULL DEFAULT 'NOTE' CHECK (note_type IN ('NOTE','PREFERENCE','COMPLAINT','REQUEST')),
        title TEXT NOT NULL,
        details TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','IN_PROGRESS','RESOLVED')),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE guest_merge_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        source_guest_id INTEGER NOT NULL REFERENCES guests(id),
        target_guest_id INTEGER NOT NULL REFERENCES guests(id),
        merged_by INTEGER NOT NULL REFERENCES users(id),
        reason TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE ocr_documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        guest_id INTEGER REFERENCES guests(id),
        booking_id INTEGER,
        document_type TEXT NOT NULL DEFAULT 'NATIONAL_ID',
        image_path TEXT NOT NULL,
        raw_text TEXT DEFAULT '',
        extracted_json TEXT NOT NULL DEFAULT '{}',
        confidence_json TEXT NOT NULL DEFAULT '{}',
        overall_confidence REAL NOT NULL DEFAULT 0,
        corrected_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'PENDING_REVIEW' CHECK (status IN ('PENDING_REVIEW','APPROVED','REJECTED')),
        requires_human_review INTEGER NOT NULL DEFAULT 1,
        scanned_by INTEGER NOT NULL REFERENCES users(id),
        reviewed_by INTEGER REFERENCES users(id),
        approved_by INTEGER REFERENCES users(id),
        reviewed_at TEXT,
        approved_at TEXT,
        notes TEXT DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE booking_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        group_code TEXT NOT NULL,
        group_name TEXT NOT NULL,
        corporate_account_id INTEGER REFERENCES corporate_accounts(id),
        leader_guest_id INTEGER REFERENCES guests(id),
        contact_phone TEXT DEFAULT '',
        contact_email TEXT DEFAULT '',
        notes TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CONFIRMED','CHECKED_IN','CHECKED_OUT','CANCELLED')),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, group_code)
      );

      CREATE TABLE bookings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        booking_number TEXT NOT NULL,
        booking_group_id INTEGER REFERENCES booking_groups(id),
        primary_guest_id INTEGER NOT NULL REFERENCES guests(id),
        booking_source_id INTEGER REFERENCES booking_sources(id),
        corporate_account_id INTEGER REFERENCES corporate_accounts(id),
        rate_plan_id INTEGER REFERENCES rate_plans(id),
        status TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (
          status IN ('DRAFT','CONFIRMED','PARTIAL_IN','CHECKED_IN','PARTIAL_OUT','CHECKED_OUT','CANCELLED','NO_SHOW')
        ),
        currency TEXT NOT NULL DEFAULT 'EGP',
        discount_type TEXT NOT NULL DEFAULT 'NONE' CHECK (discount_type IN ('NONE','PERCENT','FIXED')),
        discount_value REAL NOT NULL DEFAULT 0,
        deposit_expected REAL NOT NULL DEFAULT 0,
        tax_exempt INTEGER NOT NULL DEFAULT 0,
        notes TEXT DEFAULT '',
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, booking_number)
      );
      CREATE INDEX idx_bookings_number ON bookings(property_id, booking_number);

      CREATE TABLE stays (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        stay_number TEXT NOT NULL,
        room_id INTEGER NOT NULL REFERENCES rooms(id),
        room_type_id INTEGER NOT NULL REFERENCES room_types(id),
        rate_plan_id INTEGER REFERENCES rate_plans(id),
        meal_plan TEXT NOT NULL DEFAULT 'RO',
        check_in_date TEXT NOT NULL,
        check_out_date TEXT NOT NULL,
        actual_check_in_at TEXT,
        actual_check_out_at TEXT,
        adults INTEGER NOT NULL DEFAULT 1,
        children INTEGER NOT NULL DEFAULT 0,
        nightly_rate REAL NOT NULL DEFAULT 0,
        discount_amount REAL NOT NULL DEFAULT 0,
        subtotal_room REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        service_charge_amount REAL NOT NULL DEFAULT 0,
        total_room_amount REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (
          status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT','CANCELLED','NO_SHOW')
        ),
        notes TEXT DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        CHECK (check_out_date > check_in_date),
        UNIQUE(property_id, stay_number)
      );
      CREATE INDEX idx_stays_room_dates ON stays(property_id, room_id, status, check_in_date, check_out_date);
      CREATE INDEX idx_stays_dates ON stays(property_id, check_in_date, check_out_date);

      CREATE TABLE stay_guests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        stay_id INTEGER NOT NULL REFERENCES stays(id) ON DELETE CASCADE,
        guest_id INTEGER NOT NULL REFERENCES guests(id),
        is_primary INTEGER NOT NULL DEFAULT 0,
        UNIQUE(stay_id, guest_id)
      );

      CREATE TABLE stay_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        stay_id INTEGER REFERENCES stays(id) ON DELETE CASCADE,
        action TEXT NOT NULL,
        details TEXT NOT NULL,
        old_data_json TEXT,
        new_data_json TEXT,
        performed_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE folio_charges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        booking_id INTEGER NOT NULL REFERENCES bookings(id),
        stay_id INTEGER REFERENCES stays(id),
        guest_id INTEGER REFERENCES guests(id),
        charge_type TEXT NOT NULL CHECK (
          charge_type IN ('ROOM','BUFFET','POS','LAUNDRY','TOUR','EXTRA','TAX','SERVICE_CHARGE','DISCOUNT','ADJUSTMENT','CANCELLATION_FEE')
        ),
        source_module TEXT NOT NULL DEFAULT 'FRONT_DESK',
        source_id TEXT DEFAULT '',
        description TEXT NOT NULL,
        quantity REAL NOT NULL DEFAULT 1,
        unit_price REAL NOT NULL DEFAULT 0,
        tax_amount REAL NOT NULL DEFAULT 0,
        total_amount REAL NOT NULL DEFAULT 0,
        charge_date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOIDED','PENDING_APPROVAL')),
        journal_entry_id INTEGER,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX idx_folio_booking_stay ON folio_charges(booking_id, stay_id, status);

      CREATE TABLE shift_handovers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        department TEXT NOT NULL DEFAULT 'FRONT_DESK',
        outgoing_user_id INTEGER NOT NULL REFERENCES users(id),
        incoming_user_id INTEGER REFERENCES users(id),
        shift_name TEXT NOT NULL,
        shift_date TEXT NOT NULL,
        cash_box_id INTEGER,
        expected_cash REAL NOT NULL DEFAULT 0,
        counted_cash REAL NOT NULL DEFAULT 0,
        variance REAL NOT NULL DEFAULT 0,
        open_issues TEXT DEFAULT '',
        notes TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','ACCEPTED')),
        accepted_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  }
};
