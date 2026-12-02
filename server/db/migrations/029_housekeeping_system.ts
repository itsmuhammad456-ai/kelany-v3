import type { Migration } from '../connection.ts';

/**
 * Migration 029 — Housekeeping system (full build).
 *
 * Design: ~/workspace/reservations/audit-housekeeping.md
 *
 * 1) Two-dimensional room state: `rooms.hk_status` (CLEAN/DIRTY/CLEANING/
 *    INSPECTED/READY) alongside the occupancy `rooms.status`. Backfill:
 *    AVAILABLE->CLEAN, DIRTY->DIRTY, CLEANING->CLEANING, OCCUPIED->CLEAN,
 *    MAINTENANCE/OOS->DIRTY. `rooms.status` keeps its sellability meaning
 *    (DIRTY/CLEANING rooms are not sellable); the check-in gate reads
 *    `hk_status` so a manual status flip can never smuggle a guest into
 *    a dirty room.
 * 2) `housekeeping_tasks` rebuilt (SQLite cannot widen a CHECK in place):
 *    new states SUBMITTED / NEEDS_RECLEAN / CANCELLED / ON_HOLD, new types
 *    TURNOVER / TOUCH_UP, plus work_date, shift_name, priority, due_at,
 *    submitted_at, inspection_score/notes, inspected_by, reclean_count,
 *    coverage_of. One open task per room (partial unique index).
 * 3) `housekeeping_task_history` — audit trail for every transition.
 * 4) `housekeeping_points_ledger` — append-only points events; the
 *    leaderboard is a SUM over this table, never a cached total.
 * 5) `lost_found_items` — one row per found item (HELD/CLAIMED/DISPOSED/
 *    HANDED_TO_GUEST); the old `lost_found_notes` column stays as the
 *    free-text line on the task.
 * 6) `housekeeping_checklist_templates` — per task-type checklist
 *    templates the manager edits without touching code.
 * 7) `stays.early_check_in_requested / early_check_in_time`.
 * 8) `hk_*` settings keys seeded (all points values live in
 *    hotel_settings, never hard-coded).
 * 9) New permissions housekeeping.assign / .inspect / .points_manage /
 *    .view_team, granted to HOTEL_MANAGER + SYSTEM_ADMIN (all) and to
 *    HOUSEKEEPING_STAFF (assign/inspect/view_team — the supervisor role).
 *
 * Idempotent: columns added only when missing, tables IF NOT EXISTS,
 * seed rows inserted only when the code is absent. Safe to re-run.
 */
export const migration029: Migration = {
  id: '029',
  name: 'housekeeping_system',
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
      if (!tableCols(table).has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`);
    };

    // ---- 1) rooms.hk_status ----
    addColumn('rooms', 'hk_status', "TEXT NOT NULL DEFAULT 'CLEAN' CHECK (hk_status IN ('CLEAN','DIRTY','CLEANING','INSPECTED','READY'))");
    db.exec(`
      UPDATE rooms SET hk_status = CASE
        WHEN status = 'DIRTY' THEN 'DIRTY'
        WHEN status = 'CLEANING' THEN 'CLEANING'
        WHEN status IN ('MAINTENANCE','OUT_OF_SERVICE') THEN 'DIRTY'
        ELSE 'CLEAN' END
      WHERE hk_status = 'CLEAN' AND status IN ('DIRTY','CLEANING','MAINTENANCE','OUT_OF_SERVICE');
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_rooms_hk_status ON rooms(property_id, hk_status)`);

    // ---- 2) housekeeping_tasks rebuild (widen CHECKs + new columns) ----
    const cols = tableCols('housekeeping_tasks');
    const needsRebuild =
      cols.size > 0 &&
      (!cols.has('work_date') ||
        !cols.has('priority') ||
        !cols.has('inspection_score'));
    if (needsRebuild) {
      db.exec(`
        ALTER TABLE housekeeping_tasks RENAME TO housekeeping_tasks_old;
        CREATE TABLE housekeeping_tasks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          property_id INTEGER NOT NULL REFERENCES properties(id),
          room_id INTEGER NOT NULL REFERENCES rooms(id),
          stay_id INTEGER REFERENCES stays(id),
          task_type TEXT NOT NULL DEFAULT 'CHECKOUT_CLEAN' CHECK (task_type IN ('CHECKOUT_CLEAN','STAYOVER','DEEP_CLEAN','INSPECTION','TURNOVER','TOUCH_UP')),
          assigned_to INTEGER REFERENCES users(id),
          status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','IN_PROGRESS','SUBMITTED','INSPECTED','READY','NEEDS_RECLEAN','CANCELLED','ON_HOLD')),
          checklist_json TEXT NOT NULL DEFAULT '[]',
          lost_found_notes TEXT DEFAULT '',
          notes TEXT DEFAULT '',
          started_at TEXT,
          completed_at TEXT,
          approved_by INTEGER REFERENCES users(id),
          approved_at TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          work_date TEXT,
          shift_name TEXT NOT NULL DEFAULT 'MORNING',
          priority TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('HIGH','MEDIUM','LOW')),
          due_at TEXT,
          submitted_at TEXT,
          inspection_score INTEGER,
          inspection_notes TEXT DEFAULT '',
          inspected_by INTEGER REFERENCES users(id),
          reclean_count INTEGER NOT NULL DEFAULT 0,
          coverage_of INTEGER REFERENCES housekeeping_tasks(id)
        );
        INSERT INTO housekeeping_tasks (
          id, property_id, room_id, stay_id, task_type, assigned_to, status,
          checklist_json, lost_found_notes, notes, started_at, completed_at,
          approved_by, approved_at, created_at
        ) SELECT
          id, property_id, room_id, stay_id, task_type, assigned_to, status,
          checklist_json, lost_found_notes, notes, started_at, completed_at,
          approved_by, approved_at, created_at
        FROM housekeeping_tasks_old;
        DROP TABLE housekeeping_tasks_old;
      `);
      // Backfill work_date from created_at for pre-existing tasks.
      db.exec(`UPDATE housekeeping_tasks SET work_date = date(created_at) WHERE work_date IS NULL`);
    }
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_hk_one_open_task
        ON housekeeping_tasks(property_id, room_id)
        WHERE status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD');
    `);

    // ---- 3) task history ----
    db.exec(`
      CREATE TABLE IF NOT EXISTS housekeeping_task_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        task_id INTEGER NOT NULL REFERENCES housekeeping_tasks(id) ON DELETE CASCADE,
        old_status TEXT,
        new_status TEXT NOT NULL,
        actor_id INTEGER REFERENCES users(id),
        note TEXT DEFAULT '',
        score INTEGER,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_hk_history_task ON housekeeping_task_history(task_id, created_at);
    `);

    // ---- 4) points ledger (append-only) ----
    db.exec(`
      CREATE TABLE IF NOT EXISTS housekeeping_points_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        user_id INTEGER REFERENCES users(id),
        task_id INTEGER REFERENCES housekeeping_tasks(id),
        event_type TEXT NOT NULL,
        points INTEGER NOT NULL,
        period_day TEXT NOT NULL,
        settings_snapshot TEXT NOT NULL DEFAULT '{}',
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_hk_points_emp_day ON housekeeping_points_ledger(property_id, employee_id, period_day);
    `);

    // ---- 5) lost & found items ----
    db.exec(`
      CREATE TABLE IF NOT EXISTS lost_found_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        room_id INTEGER REFERENCES rooms(id),
        stay_id INTEGER REFERENCES stays(id),
        task_id INTEGER REFERENCES housekeeping_tasks(id),
        item_name TEXT NOT NULL,
        description TEXT DEFAULT '',
        photo_path TEXT DEFAULT '',
        found_by INTEGER REFERENCES users(id),
        found_at TEXT NOT NULL DEFAULT (datetime('now')),
        status TEXT NOT NULL DEFAULT 'HELD' CHECK (status IN ('HELD','CLAIMED','DISPOSED','HANDED_TO_GUEST')),
        claimed_by_name TEXT DEFAULT '',
        claimed_at TEXT,
        handed_to TEXT DEFAULT '',
        notes TEXT DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_lost_found_status ON lost_found_items(property_id, status);
    `);

    // ---- 6) checklist templates ----
    db.exec(`
      CREATE TABLE IF NOT EXISTS housekeeping_checklist_templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        room_type_id INTEGER REFERENCES room_types(id),
        task_type TEXT NOT NULL,
        item_label_ar TEXT NOT NULL,
        item_label_en TEXT NOT NULL DEFAULT '',
        is_required INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1
      );
    `);

    // ---- 7) early check-in on stays ----
    addColumn('stays', 'early_check_in_requested', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('stays', 'early_check_in_time', 'TEXT');

    // ---- 8) hk_* settings (defaults; the code also defaults when absent) ----
    const HK_DEFAULTS: Array<[string, string]> = [
      ['hk_points_enabled', '1'],
      ['hk_points_checkout_clean', '10'],
      ['hk_points_stayover', '4'],
      ['hk_points_deep_clean', '20'],
      ['hk_points_turnover', '15'],
      ['hk_points_touch_up', '3'],
      ['hk_points_blocking_bonus', '5'],
      ['hk_points_early_bonus', '2'],
      ['hk_points_early_minutes', '30'],
      ['hk_points_score_bonus', '3'],
      ['hk_points_score_threshold', '90'],
      ['hk_points_fail_penalty', '5'],
      ['hk_points_late_penalty', '2'],
      ['hk_points_cover_bonus', '3'],
      ['hk_inspection_required', '1'],
      ['hk_inspection_pass_score', '70'],
      ['hk_max_rooms_per_housekeeper_per_shift', '12'],
      ['hk_default_deadline_time', '14:00'],
      ['hk_sla_minutes_turnover', '120'],
      ['hk_zones', '[]'],
      ['hk_require_clean_for_checkin', '1']
    ];
    const insSetting = db.prepare(
      `INSERT OR IGNORE INTO hotel_settings (property_id, setting_key, setting_value)
       SELECT id, ?, ? FROM properties`
    );
    for (const [k, v] of HK_DEFAULTS) insSetting.run(k, v);

    // ---- 6b) default checklist templates (per property) ----
    const TEMPLATES: Array<[string, string, string, number, number]> = [
      ['CHECKOUT_CLEAN', 'تغيير الملاءات', 'Change bed linen', 1, 1],
      ['CHECKOUT_CLEAN', 'تعقيم الحمام', 'Sanitise bathroom', 1, 2],
      ['CHECKOUT_CLEAN', 'فحص المفقودات', 'Check for lost items', 1, 3],
      ['CHECKOUT_CLEAN', 'فحص الميني بار', 'Check minibar', 0, 4],
      ['CHECKOUT_CLEAN', 'ترتيب الستائر والأثاث', 'Arrange curtains & furniture', 0, 5],
      ['TURNOVER', 'تغيير الملاءات', 'Change bed linen', 1, 1],
      ['TURNOVER', 'تعقيم الحمام', 'Sanitise bathroom', 1, 2],
      ['TURNOVER', 'فحص المفقودات', 'Check for lost items', 1, 3],
      ['TURNOVER', 'فحص الميني بار', 'Check minibar', 0, 4],
      ['STAYOVER', 'ترتيب السرير', 'Make the bed', 1, 1],
      ['STAYOVER', 'تغيير المناشف', 'Change towels', 1, 2],
      ['STAYOVER', 'إفراغ سلة المهملات', 'Empty bins', 0, 3],
      ['DEEP_CLEAN', 'تغيير الملاءات', 'Change bed linen', 1, 1],
      ['DEEP_CLEAN', 'تعقيم الحمام', 'Sanitise bathroom', 1, 2],
      ['DEEP_CLEAN', 'تنظيف عميق للأرضيات والسجاد', 'Deep clean floors & carpet', 1, 3],
      ['DEEP_CLEAN', 'غسيل الستائر', 'Wash curtains', 0, 4],
      ['DEEP_CLEAN', 'فحص التكييف والإضاءة', 'Check AC & lighting', 0, 5],
      ['DEEP_CLEAN', 'فحص المفقودات', 'Check for lost items', 1, 6]
    ];
    const insTpl = db.prepare(
      `INSERT INTO housekeeping_checklist_templates (property_id, task_type, item_label_ar, item_label_en, is_required, sort_order)
       SELECT p.id, ?, ?, ?, ?, ? FROM properties p
       WHERE NOT EXISTS (
         SELECT 1 FROM housekeeping_checklist_templates t
         WHERE t.property_id = p.id AND t.task_type = ? AND t.item_label_ar = ?
       )`
    );
    for (const [tt, ar, en, req, ord] of TEMPLATES) insTpl.run(tt, ar, en, req, ord, tt, ar);

    // ---- 9) new permissions + role grants ----
    const NEW_PERMS: Array<[string, string, string, string]> = [
      ['housekeeping.assign', 'housekeeping', 'تعيين مهام النظافة وتوزيع اليوم', 'Assign Housekeeping Tasks & Day Board'],
      ['housekeeping.inspect', 'housekeeping', 'فحص الغرف واعتماد الجاهزية وتسجيل الدرجات', 'Inspect Rooms & Approve Readiness'],
      ['housekeeping.points_manage', 'housekeeping', 'إدارة إعدادات النقاط والمكافآت', 'Manage Points Settings & Rewards'],
      ['housekeeping.view_team', 'housekeeping', 'عرض فريق النظافة ولوحة النقاط الكاملة', 'View Housekeeping Team & Full Leaderboard']
    ];
    const insPerm = db.prepare(
      `INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en) VALUES (?, ?, ?, ?)`
    );
    for (const [code, mod, ar, en] of NEW_PERMS) insPerm.run(code, mod, ar, en);
    const grant = db.prepare(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
       SELECT r.id, p.id FROM roles r, permissions p
       WHERE r.code = ? AND p.code = ?`
    );
    for (const role of ['SYSTEM_ADMIN', 'HOTEL_MANAGER']) {
      for (const [code] of NEW_PERMS) grant.run(role, code);
    }
    for (const code of ['housekeeping.assign', 'housekeeping.inspect', 'housekeeping.view_team']) {
      grant.run('HOUSEKEEPING_STAFF', code);
    }
  }
};
