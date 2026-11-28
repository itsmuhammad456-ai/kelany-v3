import type { Migration } from '../connection.ts';

export const migration005: Migration = {
  id: '005',
  name: 'maintenance_housekeeping_hr',
  up: (db) => {
    db.exec(`
      CREATE TABLE maintenance_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        ticket_number TEXT NOT NULL,
        room_id INTEGER REFERENCES rooms(id),
        location_text TEXT DEFAULT '',
        category TEXT NOT NULL DEFAULT 'GENERAL',
        priority TEXT NOT NULL DEFAULT 'MEDIUM' CHECK (priority IN ('LOW','MEDIUM','HIGH','URGENT')),
        title TEXT NOT NULL,
        description TEXT DEFAULT '',
        assigned_to INTEGER REFERENCES users(id),
        stop_sale_room INTEGER NOT NULL DEFAULT 0,
        is_preventive INTEGER NOT NULL DEFAULT 0,
        scheduled_date TEXT,
        parts_cost REAL NOT NULL DEFAULT 0,
        labor_cost REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','IN_PROGRESS','COMPLETED','CANCELLED')),
        reported_by INTEGER REFERENCES users(id),
        completed_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, ticket_number)
      );

      CREATE TABLE maintenance_parts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        maintenance_request_id INTEGER NOT NULL REFERENCES maintenance_requests(id) ON DELETE CASCADE,
        warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
        item_id INTEGER NOT NULL REFERENCES inventory_items(id),
        quantity REAL NOT NULL,
        unit_cost REAL NOT NULL,
        total_cost REAL NOT NULL
      );

      CREATE TABLE housekeeping_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        room_id INTEGER NOT NULL REFERENCES rooms(id),
        stay_id INTEGER REFERENCES stays(id),
        task_type TEXT NOT NULL DEFAULT 'CHECKOUT_CLEAN' CHECK (task_type IN ('CHECKOUT_CLEAN','STAYOVER','DEEP_CLEAN','INSPECTION')),
        assigned_to INTEGER REFERENCES users(id),
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','IN_PROGRESS','INSPECTED','READY')),
        checklist_json TEXT NOT NULL DEFAULT '[]',
        lost_found_notes TEXT DEFAULT '',
        notes TEXT DEFAULT '',
        started_at TEXT,
        completed_at TEXT,
        approved_by INTEGER REFERENCES users(id),
        approved_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE employees (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        employee_code TEXT NOT NULL,
        user_id INTEGER REFERENCES users(id),
        full_name TEXT NOT NULL,
        department TEXT NOT NULL,
        job_title TEXT NOT NULL,
        phone TEXT DEFAULT '',
        hire_date TEXT NOT NULL,
        base_salary REAL NOT NULL DEFAULT 0,
        shift_name TEXT NOT NULL DEFAULT 'MORNING',
        is_active INTEGER NOT NULL DEFAULT 1,
        UNIQUE(property_id, employee_code)
      );

      CREATE TABLE attendance_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        work_date TEXT NOT NULL,
        shift_name TEXT NOT NULL,
        check_in_at TEXT,
        check_out_at TEXT,
        status TEXT NOT NULL DEFAULT 'PRESENT' CHECK (status IN ('PRESENT','LATE','ABSENT','LEAVE')),
        notes TEXT DEFAULT '',
        UNIQUE(employee_id, work_date)
      );

      CREATE TABLE leave_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
        leave_type TEXT NOT NULL CHECK (leave_type IN ('ANNUAL','SICK','UNPAID','EMERGENCY')),
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        reason TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
        approved_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE payroll_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        period_month TEXT NOT NULL,
        base_salary REAL NOT NULL DEFAULT 0,
        bonuses REAL NOT NULL DEFAULT 0,
        advances REAL NOT NULL DEFAULT 0,
        deductions REAL NOT NULL DEFAULT 0,
        net_salary REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','APPROVED','PAID')),
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(employee_id, period_month)
      );
    `);
  }
};
