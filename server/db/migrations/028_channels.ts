import type { Migration } from '../connection.ts';

/**
 * Migration 028 — Channel sync (iCal) + channel money.
 *
 * Step (a) of the channel-sync design (~/workspace/reservations/design-channel-sync.md):
 * - channels / channel_listings / channel_blocks / channel_sync_runs / channel_conflicts
 * - channel_room_rates + rate_plans.channel_code (per-channel pricing)
 * - bookings.channel_id / collection_mode / external_reservation_code
 * - stays channel money snapshot (gross / commission / net) + collection_mode + extension link
 * - channel_settlements / lines / payouts / allocations (monthly Booking.com + per-reservation Airbnb)
 * - GL accounts: 1205 Booking.com receivable, 1206 Airbnb receivable,
 *   5205 channel commission expense, 2110 channel commission payable,
 *   5290 channel settlement differences.
 *
 * Idempotent: CREATE TABLE IF NOT EXISTS, columns added only when missing,
 * seed rows inserted only when the code is absent. Safe to re-run.
 */
export const migration028: Migration = {
  id: '028',
  name: 'channels_ical_settlements',
  up: (db) => {
    const tableCols = (table: string): Set<string> => {
      try {
        const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        return new Set(rows.map((r) => r.name));
      } catch {
        return new Set();
      }
    };
    const addColumn = (table: string, name: string, ddl: string) => {
      const cols = tableCols(table);
      if (!cols.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
    };

    db.exec(`
      CREATE TABLE IF NOT EXISTS channels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL,
        commission_rate REAL NOT NULL DEFAULT 0,
        settlement_mode TEXT NOT NULL DEFAULT 'PER_RESERVATION'
          CHECK (settlement_mode IN ('MONTHLY','PER_RESERVATION')),
        default_collection_mode TEXT NOT NULL DEFAULT 'CHANNEL_COLLECTED'
          CHECK (default_collection_mode IN ('CHANNEL_COLLECTED','PROPERTY_COLLECTED')),
        payout_container_id INTEGER REFERENCES cash_containers(id),
        booking_source_id INTEGER REFERENCES booking_sources(id),
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, code)
      );

      CREATE TABLE IF NOT EXISTS channel_listings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        channel_id INTEGER NOT NULL REFERENCES channels(id),
        room_id INTEGER REFERENCES rooms(id),
        suite_id INTEGER REFERENCES suites(id),
        external_listing_id TEXT DEFAULT '',
        external_listing_name TEXT DEFAULT '',
        feed_import_url TEXT DEFAULT '',
        export_token TEXT NOT NULL DEFAULT '',
        last_import_at TEXT,
        last_import_status TEXT DEFAULT 'NEVER' CHECK (last_import_status IN ('NEVER','OK','FAILED')),
        last_error TEXT DEFAULT '',
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, channel_id, room_id, suite_id)
      );

      CREATE TABLE IF NOT EXISTS channel_blocks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        channel_listing_id INTEGER NOT NULL REFERENCES channel_listings(id),
        external_uid TEXT NOT NULL,
        room_id INTEGER NOT NULL REFERENCES rooms(id),
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'RESERVATION' CHECK (kind IN ('RESERVATION','BLOCK')),
        indistinguishable INTEGER NOT NULL DEFAULT 0,
        summary TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'ACTIVE'
          CHECK (status IN ('ACTIVE','RELEASED','CONFLICT')),
        first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
        released_at TEXT,
        release_reason TEXT DEFAULT '',
        released_by INTEGER REFERENCES users(id),
        CHECK (end_date > start_date),
        -- One row per (listing, UID, room): a suite listing creates one
        -- row per child room with the SAME external UID, so the unique
        -- key must include room_id (design §6.6).
        UNIQUE(property_id, channel_listing_id, external_uid, room_id)
      );
      CREATE INDEX IF NOT EXISTS idx_channel_blocks_room ON channel_blocks(property_id, room_id, status, start_date, end_date);
      CREATE INDEX IF NOT EXISTS idx_channel_blocks_listing ON channel_blocks(channel_listing_id, status);

      CREATE TABLE IF NOT EXISTS channel_sync_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        channel_listing_id INTEGER REFERENCES channel_listings(id),
        trigger TEXT NOT NULL DEFAULT 'SCHEDULE' CHECK (trigger IN ('SCHEDULE','MANUAL','APP_OPEN')),
        started_at TEXT NOT NULL DEFAULT (datetime('now')),
        finished_at TEXT,
        status TEXT NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING','SUCCESS','PARTIAL','FAILED')),
        http_status INTEGER,
        events_seen INTEGER NOT NULL DEFAULT 0,
        events_new INTEGER NOT NULL DEFAULT 0,
        events_updated INTEGER NOT NULL DEFAULT 0,
        events_released INTEGER NOT NULL DEFAULT 0,
        conflicts_new INTEGER NOT NULL DEFAULT 0,
        error_text TEXT DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS channel_conflicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        channel_block_id INTEGER NOT NULL REFERENCES channel_blocks(id),
        stay_id INTEGER NOT NULL REFERENCES stays(id),
        room_id INTEGER NOT NULL REFERENCES rooms(id),
        overlap_start TEXT NOT NULL,
        overlap_end TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'OPEN'
          CHECK (status IN ('OPEN','RESOLVED_KEEP_KELANY','RESOLVED_CANCEL_KELANY','RESOLVED_MOVED')),
        detected_at TEXT NOT NULL DEFAULT (datetime('now')),
        resolved_by INTEGER REFERENCES users(id),
        resolved_at TEXT,
        resolution_note TEXT DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_channel_conflicts_open ON channel_conflicts(property_id, status, detected_at);

      CREATE TABLE IF NOT EXISTS channel_room_rates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        channel_id INTEGER NOT NULL REFERENCES channels(id),
        room_type_id INTEGER NOT NULL REFERENCES room_types(id),
        nightly_rate REAL NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'EGP',
        valid_from TEXT,
        valid_to TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, channel_id, room_type_id, valid_from)
      );

      CREATE TABLE IF NOT EXISTS channel_settlements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        channel_id INTEGER NOT NULL REFERENCES channels(id),
        period_month TEXT NOT NULL,
        stay_id INTEGER REFERENCES stays(id),
        status TEXT NOT NULL DEFAULT 'DRAFT'
          CHECK (status IN ('DRAFT','ISSUED','PARTIALLY_RECEIVED','SETTLED','VARIANCE_OPEN')),
        gross_total REAL NOT NULL DEFAULT 0,
        commission_total REAL NOT NULL DEFAULT 0,
        net_expected REAL NOT NULL DEFAULT 0,
        received_total REAL NOT NULL DEFAULT 0,
        variance REAL NOT NULL DEFAULT 0,
        issued_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, channel_id, period_month, stay_id)
      );

      CREATE TABLE IF NOT EXISTS channel_settlement_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        settlement_id INTEGER NOT NULL REFERENCES channel_settlements(id),
        stay_id INTEGER NOT NULL REFERENCES stays(id),
        booking_id INTEGER NOT NULL REFERENCES bookings(id),
        gross REAL NOT NULL DEFAULT 0,
        commission_rate REAL NOT NULL DEFAULT 0,
        commission REAL NOT NULL DEFAULT 0,
        net_expected REAL NOT NULL DEFAULT 0,
        received REAL NOT NULL DEFAULT 0,
        variance REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'EXPECTED'
          CHECK (status IN ('EXPECTED','PARTIAL','RECEIVED','VARIANCE')),
        UNIQUE(property_id, settlement_id, stay_id)
      );

      CREATE TABLE IF NOT EXISTS channel_payouts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        channel_id INTEGER NOT NULL REFERENCES channels(id),
        settlement_id INTEGER REFERENCES channel_settlements(id),
        amount REAL NOT NULL,
        currency TEXT NOT NULL DEFAULT 'EGP',
        amount_booking_currency REAL NOT NULL,
        fx_rate REAL,
        reference TEXT NOT NULL,
        received_date TEXT NOT NULL,
        container_id INTEGER REFERENCES cash_containers(id),
        recorded_by INTEGER NOT NULL REFERENCES users(id),
        note TEXT DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS channel_payout_allocations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        payout_id INTEGER NOT NULL REFERENCES channel_payouts(id),
        settlement_line_id INTEGER NOT NULL REFERENCES channel_settlement_lines(id),
        amount REAL NOT NULL,
        UNIQUE(payout_id, settlement_line_id)
      );
    `);

    // Existing tables gain channel fields (SQLite: ADD COLUMN only when missing).
    addColumn('rate_plans', 'channel_code', "TEXT NOT NULL DEFAULT 'DIRECT'");
    addColumn('bookings', 'channel_id', 'INTEGER REFERENCES channels(id)');
    addColumn('bookings', 'collection_mode', "TEXT NOT NULL DEFAULT 'CHANNEL_COLLECTED' CHECK (collection_mode IN ('CHANNEL_COLLECTED','PROPERTY_COLLECTED'))");
    addColumn('bookings', 'external_reservation_code', "TEXT DEFAULT ''");
    addColumn('stays', 'channel_gross', 'REAL NOT NULL DEFAULT 0');
    addColumn('stays', 'channel_commission', 'REAL NOT NULL DEFAULT 0');
    addColumn('stays', 'channel_commission_rate', 'REAL NOT NULL DEFAULT 0');
    addColumn('stays', 'channel_net_receivable', 'REAL NOT NULL DEFAULT 0');
    addColumn('stays', 'collection_mode', "TEXT NOT NULL DEFAULT 'CHANNEL_COLLECTED' CHECK (collection_mode IN ('CHANNEL_COLLECTED','PROPERTY_COLLECTED'))");
    addColumn('stays', 'extension_of_stay_id', 'INTEGER REFERENCES stays(id)');
    addColumn('stays', 'channel_cancel_treatment', "TEXT DEFAULT ''");
    addColumn('stays', 'channel_cancel_amount', 'REAL NOT NULL DEFAULT 0');

    // GL accounts for channel money (insert only when the code is absent).
    const prop = db.prepare('SELECT id FROM properties ORDER BY id ASC LIMIT 1').get() as { id: number } | undefined;
    if (prop) {
      const pid = prop.id;
      const gl: Array<[string, string, string, string, string]> = [
        ['1205', 'ذمم بوكينج دوت كوم', 'Booking.com Receivable', 'ASSET', 'CHANNEL_AR_BOOKING_COM'],
        ['1206', 'ذمم إير بي إن بي', 'Airbnb Receivable', 'ASSET', 'CHANNEL_AR_AIRBNB'],
        ['5205', 'عمولات قنوات الحجز', 'Channel Commission Expense', 'EXPENSE', 'EXP_CHANNEL_COMMISSION'],
        ['2110', 'عمولات قنوات مستحقة', 'Channel Commission Payable', 'LIABILITY', 'CHANNEL_COMMISSION_PAYABLE'],
        ['5290', 'فروقات تسوية القنوات', 'Channel Settlement Differences', 'EXPENSE', 'EXP_CHANNEL_VARIANCE']
      ];
      for (const [code, nameAr, nameEn, type, role] of gl) {
        const exists = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(pid, code);
        if (!exists) {
          db.prepare(
            `INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, is_postable, system_role)
             VALUES (?, ?, ?, ?, ?, 1, ?)`
          ).run(pid, code, nameAr, nameEn, type, role);
        }
      }

      // Airbnb booking source (Booking.com already seeded at 15% in seed.ts).
      const airbnbSrc = db.prepare("SELECT id FROM booking_sources WHERE property_id = ? AND code = 'AIRBNB'").get(pid) as { id: number } | undefined;
      let airbnbSourceId = airbnbSrc?.id;
      if (!airbnbSourceId) {
        airbnbSourceId = Number(
          db.prepare(
            "INSERT INTO booking_sources (property_id, code, name_ar, name_en, commission_rate) VALUES (?, 'AIRBNB', 'إير بي إن بي', 'Airbnb', 3)"
          ).run(pid).lastInsertRowid
        );
      }
      const bookingComSrc = db.prepare("SELECT id FROM booking_sources WHERE property_id = ? AND code = 'BOOKING_COM'").get(pid) as { id: number } | undefined;

      // Seed the two channels (rates are settings — 15% / 3% are the
      // worked-example starting values from the design, editable in Settings).
      const channels: Array<[string, string, string, number, string, string, number | null]> = [
        ['BOOKING_COM', 'بوكينج دوت كوم', 'Booking.com', 15, 'MONTHLY', 'CHANNEL_COLLECTED', bookingComSrc?.id ?? null],
        ['AIRBNB', 'إير بي إن بي', 'Airbnb', 3, 'PER_RESERVATION', 'CHANNEL_COLLECTED', airbnbSourceId ?? null]
      ];
      for (const [code, nameAr, nameEn, rate, mode, coll, srcId] of channels) {
        const exists = db.prepare('SELECT id FROM channels WHERE property_id = ? AND code = ?').get(pid, code);
        if (!exists) {
          db.prepare(
            `INSERT INTO channels (property_id, code, name_ar, name_en, commission_rate, settlement_mode, default_collection_mode, booking_source_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(pid, code, nameAr, nameEn, rate, mode, coll, srcId);
        }
      }
    }
  }
};
