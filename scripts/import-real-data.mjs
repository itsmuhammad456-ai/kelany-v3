#!/usr/bin/env node
/**
 * import-real-data.mjs — انقل البيانات الحقيقية (من نسخة Vercel) إلى قاعدة بيانات v3
 * وامسح البيانات التجريبية القديمة.
 *
 * مصدر البيانات: ملف JSON يُسلَّم للمدير مباشرة (لا يأتي مع الريبو أبدًا) —
 * البيانات الحقيقية (أسماء موظفين ومرتبات) لا تُدفع إلى GitHub تحت أي ظرف،
 * وهذا السكريبت نفسه لا يحتوي أي بيانات حقيقية حرفية: يقرأها من الملف وقت التشغيل.
 *
 * ماذا يفعل:
 *  1) يتحقق من ملف البيانات (الأعداد، مجموع المرتبات، تفرد الأكواد، الترابط).
 *  2) يتحقق من قاعدة البيانات (مستوى الترحيلات 049 على الأقل، عملة الفندق EGP،
 *     وجود مستودع WH-FB، وجود مستخدم إداري للربط).
 *  3) يعمل نسخة احتياطية من ملف قاعدة البيانات أولًا (data/backups/).
 *  4) يمسح البيانات التجريبية القديمة: كل المعاملات + الغرف/الأنواع/المباني
 *     والموظفين/الرواتب/الحضور وأصناف البوفيه/المخزون — ويحافظ على الإعدادات
 *     والمستخدمين والأدوار ودليل الحسابات وهيكل الخزن والحاويات (رصيد صفر)
 *     والمستودعات ومصادر الحجز وخطط الأسعار والقنوات.
 *  5) يستورد الغرف (28) والأنواع (8) والموظفين (29: 14 نشط + 15 مغادر)
 *     ورواتب ديسمبر 2026 (14 قيدًا + 6 سلف) وحضور 2026-12-08 وأصناف البوفيه (50).
 *  6) يتحقق بعد الاستيراد (الأعداد، مجموع المرتبات، سلامة المراجع) ويطبع تقريرًا.
 *
 * الأمان:
 *  - من غير --yes يعرض الخطة والأعداد بس ولا يغيّر أي حاجة (يفتح قاعدة البيانات للقراءة فقط).
 *  - مع --yes ينفذ بعد النسخة الاحتياطية. أي خطأ أثناء التنفيذ يعمل rollback
 *    (والنسخة الاحتياطية تفضل موجودة).
 *  - أوقف السيرفر قبل التشغيل. لو ملف الـ WAL لسه فيه بيانات بعد الـ checkpoint
 *    يلغي التنفيذ (غالبًا السيرفر لسه شغال) إلا مع --force.
 *  - لو عملة الفندق مش EGP يلغي التنفيذ إلا مع --force (أسعار الملف بالجنيه).
 *
 * الاستخدام (من مجلد المشروع):
 *   node scripts/import-real-data.mjs --data C:\path\to\kelany-real-data.json
 *   node scripts/import-real-data.mjs --data <path> --yes
 *   node scripts/import-real-data.mjs --data <path> --yes --db data/kelany-prod.db
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const YES = args.includes('--yes');
const FORCE = args.includes('--force');
const dataArgIdx = args.indexOf('--data');
const dataArg = dataArgIdx >= 0 ? args[dataArgIdx + 1] : null;
const dbArgIdx = args.indexOf('--db');
const dbArg = dbArgIdx >= 0 ? args[dbArgIdx + 1] : null;

if (!dataArg) {
  console.error('لازم تحدد ملف البيانات: node scripts/import-real-data.mjs --data <path-to-kelany-real-data.json>');
  process.exit(1);
}
const dataPath = path.resolve(dataArg);
if (!fs.existsSync(dataPath)) {
  console.error(`ملف البيانات مش موجود: ${dataPath}`);
  process.exit(1);
}

// ---- الجداول اللي تتمسح كل صفوفها ----
const WIPE_TABLES = [
  'approval_decisions', 'approval_requests',
  'attendance_logs', 'attendance_events', 'qr_tokens', 'geofence_attempts',
  'audit_logs',
  'booking_groups', 'bookings',
  'buffet_sessions',
  'cash_box_transactions', 'cash_container_transactions', 'cash_reconciliations',
  'channel_blocks', 'channel_conflicts', 'channel_listings',
  'channel_payout_allocations', 'channel_payouts', 'channel_room_rates',
  'channel_settlement_lines', 'channel_settlements', 'channel_sync_runs',
  'collection_reminder_state',
  'currency_exchanges',
  'custody_handovers',
  'employee_advance_recoveries', 'employee_advances', 'employee_salary_history',
  'expenses',
  'fb_credit_customers', 'fb_credit_payments', 'fb_operations_log',
  'fb_settlements', 'fb_shifts', 'fb_stock_counts',
  'fd_shift_operations', 'fd_shifts',
  'folio_charges',
  'guest_credit_transactions',
  'guest_merge_logs', 'guest_notes', 'guests',
  'housekeeping_tasks', 'housekeeping_task_history', 'housekeeping_points_ledger',
  'idempotency_keys',
  'inventory_items', 'item_categories',
  'stock_balances', 'stock_batches', 'stock_movements',
  'invoice_lines', 'invoices',
  'journal_entries', 'journal_lines',
  'laundry_order_items', 'laundry_orders',
  'leave_requests',
  'lost_found_items',
  'maintenance_parts', 'maintenance_requests',
  'menu_items', 'menu_categories', 'recipe_ingredients',
  'notifications',
  'ocr_documents',
  'payments',
  'payroll_entries', 'payroll_runs', 'hr_month_closes',
  'pos_order_lines', 'pos_orders',
  'profit_distribution_lines', 'profit_distributions',
  'partner_share_history', 'partner_withdrawal_allocations', 'partner_withdrawals', 'partners',
  'purchase_invoices', 'purchase_order_lines', 'purchase_orders', 'suppliers',
  'role_change_logs',
  'room_status_history', 'rooms', 'room_types', 'buildings', 'floors', 'suites', 'suite_rooms',
  'shift_handovers',
  'staff_buffet_payments', 'staff_buffet_settlements',
  'stay_guests', 'stay_history', 'stays',
  'tour_bookings', 'tour_settlement_allocations', 'tour_supplier_settlements', 'tours',
  'user_sessions',
  'employees',
  'push_delivery_log', 'push_outbox', 'push_subscriptions',
  'pending_aging_escalations',
];

// ---- أدوات مساعدة ----
function resolveDbPath() {
  if (dbArg) return path.resolve(ROOT, dbArg);
  if (process.env.KELANY_DB_PATH) return path.resolve(process.env.KELANY_DB_PATH);
  const env = process.env.NODE_ENV || 'development';
  return path.resolve(ROOT, env === 'production' ? 'data/kelany-prod.db' : 'data/kelany-dev.db');
}
function tableExists(db, name) {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name);
}
function columnExists(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  } catch {
    return false;
  }
}
function countRows(db, table) {
  if (!tableExists(db, table)) return null;
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n);
}
function fail(msg) {
  console.error(`خطأ: ${msg}`);
  process.exit(1);
}

// ---- 1) قراءة ملف البيانات والتحقق منه ----
let data;
try {
  data = JSON.parse(fs.readFileSync(dataPath, 'utf-8'));
} catch (e) {
  fail(`ملف البيانات مش JSON سليم: ${e.message}`);
}
function validateData(d) {
  const errs = [];
  const need = (cond, msg) => { if (!cond) errs.push(msg); };
  need(Array.isArray(d.rooms) && d.rooms.length === 28, `الغرف: متوقع 28، لقيت ${d.rooms?.length}`);
  need(Array.isArray(d.roomTypes) && d.roomTypes.length === 8, `أنواع الغرف: متوقع 8، لقيت ${d.roomTypes?.length}`);
  need(new Set(d.rooms.map((r) => r.number)).size === 28, 'أرقام الغرف مش متفردة');
  need(new Set(d.roomTypes.map((t) => t.code)).size === 8, 'أكواد أنواع الغرف مش متفردة');
  for (const r of d.rooms) {
    need(d.roomTypes.some((t) => t.code === r.type), `غرفة ${r.number}: نوع مش معروف ${r.type}`);
    need(d.buildings.some((b) => b.code === r.building), `غرفة ${r.number}: مبنى مش معروف ${r.building}`);
  }
  const emps = (d.employees || []).filter((e) => e.import);
  need(emps.length === 29, `الموظفين المستوردين: متوقع 29، لقيت ${emps.length}`);
  need(emps.filter((e) => e.status === 'ACTIVE').length === 14, 'الموظفين النشطين مش 14');
  need(emps.filter((e) => e.status === 'TERMINATED').length === 15, 'الموظفين المغادرين مش 15');
  need(new Set(emps.map((e) => e.name)).size === 29, 'أسماء الموظفين المستوردين مش متفردة');
  const entries = d.payroll?.entries || [];
  need(entries.length === 14, `قيود الرواتب: متوقع 14، لقيت ${entries.length}`);
  // لا أرقام مالية حرفية هنا أبدًا (الريبو عام) — التحقق نسبي ومتقاطع فقط:
  // الصافي = الأساسي − السلفة − الخصم + الإضافة لكل قيد، ومجموع السلف في القيود
  // = مجموع ملف السلف. الأرقام المطلقة تُتحقق منها خارج الريبو (check-data.py).
  for (const x of entries) {
    need(x.net === x.base - x.advance - x.deduction + x.bonus, `قيد ${x.name}: الصافي مش = الأساسي − السلفة − الخصم + الإضافة`);
    need(emps.some((e) => e.name === x.name), `قيد ${x.name}: موظف مش مستورد`);
    const e = emps.find((e) => e.name === x.name);
    need(e && e.salary === x.base, `قيد ${x.name}: الأساسي مش = راتب الموظف`);
  }
  need((d.advances || []).length === 6, `السلف: متوقع 6، لقيت ${d.advances?.length}`);
  need(
    (d.advances || []).reduce((s, a) => s + a.amount, 0) === entries.reduce((s, x) => s + x.advance, 0),
    'مجموع السلف مش = مجموع عمود السلف في القيود'
  );
  for (const a of d.advances || []) {
    need(emps.some((e) => e.name === a.name), `سلفة ${a.name}: موظف مش مستورد`);
  }
  need((d.attendance?.present || []).length === 5, 'حضور 2026-12-08: متوقع 5 حاضرين');
  const items = d.buffet?.items || [];
  need(items.length === 50, `أصناف البوفيه: متوقع 50، لقيت ${items.length}`);
  need(items.filter((i) => i.active).length === 30, 'أصناف البوفيه المفعّلة مش 30');
  need(new Set(items.map((i) => i.code)).size === 50, 'أكواد أصناف البوفيه مش متفردة');
  for (const i of items) {
    need(['STOCK', 'RECIPE', 'NON_STOCK'].includes(i.model), `صنف ${i.code}: نموذج مش معروف ${i.model}`);
  }
  return errs;
}
const dataErrors = validateData(data);
if (dataErrors.length > 0) {
  console.error('ملف البيانات فيه مشاكل — مش هنكمل:');
  for (const e of dataErrors) console.error(`  - ${e}`);
  process.exit(1);
}
const importEmps = data.employees.filter((e) => e.import);
const payrollBase = data.payroll.entries.reduce((s, x) => s + x.base, 0);
const payrollNet = data.payroll.entries.reduce((s, x) => s + x.net, 0);
const payrollAdv = data.payroll.entries.reduce((s, x) => s + x.advance, 0);
const payrollDed = data.payroll.entries.reduce((s, x) => s + x.deduction, 0);
// ملخص صفحة Vercel مقابل مجموع الصفوف: قد يتطابق (ديسمبر 2026 متسق) أو يختلف
// (كما في القراءة الأولى) — الملاحظة والملاحظات مشروطة، لا تُطبع دائمًا.
const summaryMismatch = data.payroll.pageSummary.base !== payrollBase || data.payroll.pageSummary.net !== payrollNet;

// ---- 2) فتح قاعدة البيانات والتحقق منها (قراءة فقط في وضع الخطة) ----
const dbPath = resolveDbPath();
if (!fs.existsSync(dbPath)) fail(`قاعدة البيانات مش موجودة: ${dbPath}`);
const db = new DatabaseSync(dbPath, { readOnly: !YES, timeout: 10000 });
db.exec('PRAGMA busy_timeout = 10000');
if (!tableExists(db, 'schema_migrations')) fail('جدول schema_migrations مش موجود — قاعدة البيانات دي مش قاعدة كيلاني.');
const applied = new Set(db.prepare('SELECT id FROM schema_migrations').all().map((r) => r.id));
if (!applied.has('049')) {
  fail('الترحيلات مش لحد 049 — شغّل السيرفر مرة واحدة بعد السحب عشان الترحيلات تتطبق، وبعدين أوقفه وشغّل السكريبت.');
}
const prop = db.prepare(`SELECT id, code, name_ar, currency FROM properties WHERE is_active = 1 ORDER BY id LIMIT 1`).get();
if (!prop) fail('مفيش فندق (properties) في قاعدة البيانات — لازم الـ seed يكون اتنفذ.');
if (prop.currency !== 'EGP' && !FORCE) {
  fail(`عملة الفندق ${prop.currency} مش EGP وأسعار الملف بالجنيه — راجع العملة أو شغّل مع --force.`);
}
if (prop.currency !== 'EGP') console.log(`تحذير: عملة الفندق ${prop.currency} — بتكمل مع --force والأسعار بالجنيه.`);
const whFb = db.prepare(`SELECT id FROM warehouses WHERE code = 'WH-FB' AND property_id = ?`).get(prop.id);
if (!whFb) fail('مستودع WH-FB مش موجود — قاعدة البيانات مش مهيأة صح (الـ seed بيعمله).');
// مستخدم إداري للربط (requested_by / prepared_by / recorded_by)
const adminUser = db.prepare(`
  SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
  WHERE u.property_id = ? AND r.code IN ('SYSTEM_ADMIN', 'HOTEL_MANAGER')
  ORDER BY u.id LIMIT 1
`).get(prop.id)
  || db.prepare(`SELECT id FROM users WHERE property_id = ? ORDER BY id LIMIT 1`).get(prop.id);
if (!adminUser) fail('مفيش أي مستخدم في قاعدة البيانات — لازم الـ seed يكون اتنفذ.');
for (const t of ['buildings', 'floors', 'room_types', 'rooms', 'employees', 'payroll_runs', 'payroll_entries', 'employee_advances', 'attendance_logs', 'attendance_events', 'menu_categories', 'menu_items', 'inventory_items', 'stock_balances']) {
  if (!tableExists(db, t)) fail(`جدول ${t} مش موجود — الترحيلات مش كاملة.`);
}

// ---- 3) الخطة ----
const wipeCounts = {};
let wipeTotal = 0;
for (const t of WIPE_TABLES) {
  const n = countRows(db, t);
  if (n !== null && n > 0) { wipeCounts[t] = n; wipeTotal += n; }
}
const before = {
  bookings: countRows(db, 'bookings'),
  guests: countRows(db, 'guests'),
  rooms: countRows(db, 'rooms'),
  employees: countRows(db, 'employees'),
  menuItems: countRows(db, 'menu_items'),
  cashBoxes: db.prepare('SELECT COALESCE(SUM(current_balance),0) AS s FROM cash_boxes').get().s,
};
console.log('=== خطة نقل البيانات الحقيقية (Vercel ← v3) ===');
console.log(`قاعدة البيانات: ${dbPath}`);
console.log(`الفندق: ${prop.name_ar} (${prop.code}) — العملة: ${prop.currency}`);
console.log(`الحالة الحالية: حجوزات ${before.bookings} | ضيوف ${before.guests} | غرف ${before.rooms} | موظفين ${before.employees} | أصناف بوفيه ${before.menuItems} | إجمالي الخزن ${before.cashBoxes}`);
console.log(`هيتمسح: ${wipeTotal} صف من ${Object.keys(wipeCounts).length} جدول (كل المعاملات + الغرف والموظفين والبوفيه القدام)`);
console.log(`هيستورد: غرف 28 (مبنيان) | أنواع غرف 8 | موظفين 29 (14 نشط + 15 مغادر) | رواتب ديسمبر 2026: أساسي ${payrollBase} / صافي ${payrollNet} | سلف 6 (${payrollAdv}) | حضور 2026-12-08: 5 | أصناف بوفيه 50 (30 مفعّل)`);
console.log('هيتحافظ عليه: الإعدادات، المستخدمين والأدوار، دليل الحسابات، هيكل الخزن والحاويات (رصيد صفر)، المستودعات، مصادر الحجز وخطط الأسعار والقنوات.');
if (summaryMismatch) {
  console.log(`ملحوظة: ملخص صفحة رواتب Vercel (أساسي ${data.payroll.pageSummary.base} / صافي ${data.payroll.pageSummary.net}) مش مطابق لمجموع الصفوف (أساسي ${payrollBase} / صافي ${payrollNet}) — الاستيراد بياخد الصفوف، والملخص متسجل في ملاحظات دورة الرواتب.`);
} else {
  console.log(`ملحوظة: ملخص صفحة رواتب Vercel (أساسي ${data.payroll.pageSummary.base} / صافي ${data.payroll.pageSummary.net}) مطابق لمجموع الصفوف.`);
}

if (!YES) {
  console.log('\nدي الخطة بس — مفيش حاجة اتغيرت.');
  console.log('للتنفيذ: node scripts/import-real-data.mjs --data <path> --yes');
  console.log('(أوقف السيرفر الأول، والنسخة الاحتياطية هتتعمل تلقائيًا قبل المسح.)');
  db.close();
  process.exit(0);
}

// ---- 4) النسخة الاحتياطية ----
console.log('\n--- تنفيذ ---');
try {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
} catch (e) {
  console.log('تحذير: wal_checkpoint فشل (ممكن السيرفر شغال):', e.message);
}
const walPath = `${dbPath}-wal`;
if (fs.existsSync(walPath) && fs.statSync(walPath).size > 0 && !FORCE) {
  db.close();
  fail('ملف الـ WAL لسه فيه بيانات بعد الـ checkpoint — السيرفر غالبًا لسه شغال. أوقفه وحاول تاني (أو --force).');
}
db.close();
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const backupDir = path.resolve(ROOT, 'data', 'backups');
fs.mkdirSync(backupDir, { recursive: true });
const backupPath = path.join(backupDir, `kelany-real-import-${stamp}.db`);
fs.copyFileSync(dbPath, backupPath);
console.log(`نسخة احتياطية: ${backupPath}`);

// ---- 5) المسح + الاستيراد (معاملة واحدة) ----
const db2 = new DatabaseSync(dbPath, { timeout: 10000 });
db2.exec('PRAGMA busy_timeout = 10000');
const hasHkStatus = columnExists(db2, 'rooms', 'hk_status');
const hasBathroom = columnExists(db2, 'rooms', 'bathroom_type');
const hasEmpStatus = columnExists(db2, 'employees', 'employment_status');
const hasTerminatedAt = columnExists(db2, 'employees', 'terminated_at');
const hasNationalId = columnExists(db2, 'employees', 'national_id');
const hasAllowances = columnExists(db2, 'employees', 'allowances_json');
const hasSalaryFrom = columnExists(db2, 'employees', 'salary_effective_from');
const hasAdvanceId = columnExists(db2, 'payroll_entries', 'advance_id');
const hasAdvanceInst = columnExists(db2, 'payroll_entries', 'advance_installment');
const hasGross = columnExists(db2, 'payroll_entries', 'gross_salary');
const hasPresentDays = columnExists(db2, 'payroll_entries', 'present_days');
const hasRunId = columnExists(db2, 'payroll_entries', 'run_id');

try {
  db2.exec('PRAGMA foreign_keys = OFF');
  db2.exec('BEGIN IMMEDIATE');
  // 5.أ) المسح
  for (const t of WIPE_TABLES) {
    if (tableExists(db2, t)) db2.exec(`DELETE FROM "${t}"`);
  }
  db2.exec('UPDATE cash_boxes SET opening_balance = 0, current_balance = 0');
  db2.exec('UPDATE cash_containers SET opening_balance = 0, current_balance = 0');
  if (columnExists(db2, 'cash_box_containers', 'balance')) {
    db2.exec('UPDATE cash_box_containers SET balance = 0');
  }
  for (const t of WIPE_TABLES) {
    db2.prepare('DELETE FROM sqlite_sequence WHERE name = ?').run(t);
  }

  // 5.ب) المباني والأدوار وأنواع الغرف والغرف
  const buildingIds = {};
  for (const b of data.buildings) {
    const r = db2.prepare('INSERT INTO buildings (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)')
      .run(prop.id, b.code, b.nameAr, b.nameEn);
    buildingIds[b.code] = Number(r.lastInsertRowid);
    for (const fn of b.floors) {
      const fnameAr = fn === 1 ? 'الدور الأول' : fn === 2 ? 'الدور الثاني' : 'الدور الثالث';
      const fnameEn = fn === 1 ? '1st Floor' : fn === 2 ? '2nd Floor' : '3rd Floor';
      db2.prepare('INSERT INTO floors (property_id, building_id, floor_number, name_ar, name_en) VALUES (?, ?, ?, ?, ?)')
        .run(prop.id, buildingIds[b.code], fn, fnameAr, fnameEn);
    }
  }
  const floorId = (buildingCode, floorNum) => Number(db2.prepare(
    'SELECT f.id FROM floors f JOIN buildings b ON b.id = f.building_id WHERE b.code = ? AND f.floor_number = ? AND f.property_id = ?'
  ).get(buildingCode, floorNum, prop.id).id);
  const typeIds = {};
  for (const t of data.roomTypes) {
    const r = db2.prepare(`
      INSERT INTO room_types (property_id, code, name_ar, name_en, base_rate, max_adults, max_children, amenities_json, description_ar, description_en)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?)
    `).run(prop.id, t.code, t.nameAr, t.nameEn, t.baseRate, t.maxAdults, t.maxChildren, JSON.stringify(t.amenities || []), t.descriptionEn || '');
    typeIds[t.code] = Number(r.lastInsertRowid);
  }
  for (const rm of data.rooms) {
    const cols = ['property_id', 'building_id', 'floor_id', 'room_type_id', 'room_number', 'status'];
    const vals = [prop.id, buildingIds[rm.building], floorId(rm.building, rm.floor), typeIds[rm.type], rm.number, 'AVAILABLE'];
    if (hasHkStatus) { cols.push('hk_status'); vals.push('CLEAN'); }
    if (hasBathroom) { cols.push('bathroom_type'); vals.push(rm.bathroom); }
    cols.push('amenities_json');
    const t = data.roomTypes.find((x) => x.code === rm.type);
    vals.push(JSON.stringify(t.amenities || []));
    const q = cols.map(() => '?').join(', ');
    db2.prepare(`INSERT INTO rooms (${cols.join(', ')}) VALUES (${q})`).run(...vals);
  }

  // 5.ج) الموظفون
  const empIds = {};
  let empSeq = 0;
  for (const e of importEmps) {
    empSeq += 1;
    const code = `EMP-${String(empSeq).padStart(3, '0')}`;
    const cols = ['property_id', 'employee_code', 'user_id', 'full_name', 'department', 'job_title', 'phone', 'hire_date', 'base_salary', 'shift_name', 'is_active'];
    const vals = [prop.id, code, null, e.name, e.department, e.role, '', e.hireDate, e.salary, e.shiftCode, e.status === 'ACTIVE' ? 1 : 0];
    if (hasNationalId) { cols.push('national_id'); vals.push(''); }
    if (hasAllowances) { cols.push('allowances_json'); vals.push('[]'); }
    if (hasSalaryFrom) { cols.push('salary_effective_from'); vals.push(e.hireDate); }
    if (hasEmpStatus) { cols.push('employment_status'); vals.push(e.status); }
    if (hasTerminatedAt) { cols.push('terminated_at'); vals.push(e.leftDate || null); }
    const q = cols.map(() => '?').join(', ');
    const r = db2.prepare(`INSERT INTO employees (${cols.join(', ')}) VALUES (${q})`).run(...vals);
    empIds[e.name] = Number(r.lastInsertRowid);
  }

  // 5.د) سلف ديسمبر 2026
  // ربط قيد الرواتب بالسلفة: موظف واحد قد تكون له عدة سلف (مثلًا 200+200) —
  // نربط بأول سلفة له (قبلًا كان المفتاح الاسم+المبلغ، فكان يضيع عند تعدد السلف).
  const advIds = {};
  data.advances.forEach((a, idx) => {
    const voucher = `ADV-2026-${String(idx + 1).padStart(4, '0')}`;
    const r = db2.prepare(`
      INSERT INTO employee_advances (property_id, voucher_number, employee_id, amount, installments, installment_amount, installments_paid, remaining, reason, status, disbursed_at, requested_by, created_at)
      VALUES (?, ?, ?, ?, 1, ?, 0, ?, 'سلفة — مستورد من Vercel', 'DISBURSED', ?, ?, ?)
    `).run(prop.id, voucher, empIds[a.name], a.amount, a.amount, a.amount, a.date, adminUser.id, `${a.date} 09:00:00`);
    if (!(a.name in advIds)) advIds[a.name] = Number(r.lastInsertRowid);
  });

  // 5.هـ) دورة رواتب ديسمبر 2026 + القيود
  const runNotes = summaryMismatch
    ? `مستورد من kelany.vercel.app — قراءة 2026-12-08. ملخص صفحة Vercel (أساسي ${data.payroll.pageSummary.base} / صافي ${data.payroll.pageSummary.net}) لا يطابق مجموع الصفوف (أساسي ${payrollBase} / صافي ${payrollNet}) — الأرقام هنا من الصفوف. لم تُصرف بعد (0 دفعة في Vercel).`
    : `مستورد من kelany.vercel.app — قراءة 2026-12-08. ملخص صفحة Vercel (أساسي ${data.payroll.pageSummary.base} / صافي ${data.payroll.pageSummary.net}) مطابق لمجموع الصفوف. لم تُصرف بعد (0 دفعة في Vercel).`;
  const runRes = db2.prepare(`
    INSERT INTO payroll_runs (property_id, period_month, voucher_number, status, employee_count, gross_total, net_total, notes, settings_snapshot, prepared_by)
    VALUES (?, '2026-12', 'PAY-2026-0001', 'DRAFT', 14, ?, ?, ?, '{}', ?)
  `).run(prop.id, payrollBase, payrollNet, runNotes, adminUser.id);
  const runId = Number(runRes.lastInsertRowid);
  for (const x of data.payroll.entries) {
    const cols = ['property_id', 'employee_id', 'period_month', 'base_salary', 'bonuses', 'advances', 'deductions', 'net_salary', 'status', 'created_by'];
    const vals = [prop.id, empIds[x.name], '2026-12', x.base, x.bonus, x.advance, x.deduction, x.net, 'DRAFT', adminUser.id];
    if (hasRunId) { cols.push('run_id'); vals.push(runId); }
    if (hasGross) { cols.push('gross_salary'); vals.push(x.base); }
    if (hasPresentDays) { cols.push('present_days'); vals.push(0); }
    if (hasAdvanceInst) { cols.push('advance_installment'); vals.push(x.advance); }
    if (hasAdvanceId) { cols.push('advance_id'); vals.push(x.advance > 0 ? (advIds[x.name] ?? null) : null); }
    const q = cols.map(() => '?').join(', ');
    db2.prepare(`INSERT INTO payroll_entries (${cols.join(', ')}) VALUES (${q})`).run(...vals);
  }

  // 5.و) حضور 2026-12-08 (5 حاضرين)
  for (const p of data.attendance.present) {
    const emp = importEmps.find((e) => e.name === p.name);
    db2.prepare(`
      INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, device_id, device_label, recorded_by, verified_by, notes)
      VALUES (?, ?, ?, '2026-12-08', 'IN', 'MANUAL', '', 'Vercel import', ?, NULL, 'مستورد من Vercel — بانتظار الاعتماد')
    `).run(prop.id, empIds[p.name], `2026-12-08 ${p.checkIn}:00`, adminUser.id);
    db2.prepare(`
      INSERT INTO attendance_logs (property_id, employee_id, work_date, shift_name, check_in_at, check_out_at, status, notes)
      VALUES (?, ?, '2026-12-08', ?, ?, NULL, 'PRESENT', 'مستورد من Vercel — بانتظار الاعتماد')
    `).run(prop.id, empIds[p.name], emp.shiftCode, p.checkIn);
  }

  // 5.ز) البوفيه: التصنيفات + الأصناف (+ مخزون الأصناف المخزنية)
  const catIds = {};
  for (const c of data.buffet.categories) {
    const r = db2.prepare('INSERT INTO menu_categories (property_id, name_ar, name_en, sort_order) VALUES (?, ?, ?, ?)')
      .run(prop.id, c.nameAr, c.nameEn, c.sortOrder);
    catIds[c.code] = Number(r.lastInsertRowid);
  }
  const isAscii = (s) => /^[\x00-\x7F]*$/.test(s);
  for (const it of data.buffet.items) {
    const costPrice = it.model === 'STOCK' ? (it.avgCost ?? 0) : (it.cost ?? 0);
    const nameEn = isAscii(it.code) ? it.code : it.name;
    let invId = null;
    if (it.model === 'STOCK') {
      const r = db2.prepare(`
        INSERT INTO inventory_items (property_id, sku, barcode, name_ar, name_en, category_id, uom, reorder_level, avg_cost)
        VALUES (?, ?, '', ?, ?, NULL, 'UNIT', 5, ?)
      `).run(prop.id, `FB-${it.code}`, it.name, nameEn, costPrice);
      invId = Number(r.lastInsertRowid);
      db2.prepare('INSERT INTO stock_balances (property_id, warehouse_id, item_id, quantity, avg_cost) VALUES (?, ?, ?, ?, ?)')
        .run(prop.id, whFb.id, invId, it.available ?? 0, costPrice);
    }
    db2.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, is_active, item_type, inventory_item_id, stock_qty_per_sale)
      VALUES (?, ?, ?, ?, ?, 'ALL', ?, ?, ?, ?, ?, ?, 1)
    `).run(prop.id, it.category ? catIds[it.category] : null, it.code, it.name, nameEn, it.price, costPrice, whFb.id, it.active ? 1 : 0, it.model, invId);
  }

  db2.exec('COMMIT');
} catch (e) {
  try { db2.exec('ROLLBACK'); } catch { /* ignore */ }
  db2.exec('PRAGMA foreign_keys = ON');
  db2.close();
  console.error('فشل الاستيراد — اتعمل rollback ومفيش حاجة اتغيرت:', e.message);
  console.error(`النسخة الاحتياطية موجودة: ${backupPath}`);
  process.exit(1);
}
db2.exec('PRAGMA foreign_keys = ON');
try { db2.exec('VACUUM'); } catch { /* ignore */ }

// ---- 6) التحقق بعد الاستيراد ----
const v = {};
v.rooms = countRows(db2, 'rooms');
v.roomTypes = countRows(db2, 'room_types');
v.buildings = countRows(db2, 'buildings');
v.employees = countRows(db2, 'employees');
v.activeEmp = Number(db2.prepare(`SELECT COUNT(*) AS n FROM employees WHERE employment_status = 'ACTIVE'`).get().n);
v.termEmp = Number(db2.prepare(`SELECT COUNT(*) AS n FROM employees WHERE employment_status = 'TERMINATED'`).get().n);
v.payrollRuns = countRows(db2, 'payroll_runs');
v.payrollEntries = countRows(db2, 'payroll_entries');
const paySums = db2.prepare(`SELECT COALESCE(SUM(base_salary),0) AS b, COALESCE(SUM(net_salary),0) AS n, COALESCE(SUM(advances),0) AS a, COALESCE(SUM(deductions),0) AS d FROM payroll_entries WHERE period_month = '2026-12'`).get();
v.advances = countRows(db2, 'employee_advances');
v.advTotal = Number(db2.prepare(`SELECT COALESCE(SUM(amount),0) AS s FROM employee_advances`).get().s);
v.attEvents = Number(db2.prepare(`SELECT COUNT(*) AS n FROM attendance_events WHERE event_date = '2026-12-08'`).get().n);
v.attLogs = Number(db2.prepare(`SELECT COUNT(*) AS n FROM attendance_logs WHERE work_date = '2026-12-08'`).get().n);
v.menuItems = countRows(db2, 'menu_items');
v.menuActive = Number(db2.prepare(`SELECT COUNT(*) AS n FROM menu_items WHERE is_active = 1`).get().n);
v.stockBalances = countRows(db2, 'stock_balances');
v.inventoryItems = countRows(db2, 'inventory_items');
v.bookings = countRows(db2, 'bookings');
v.guests = countRows(db2, 'guests');
v.payments = countRows(db2, 'payments');
v.journal = countRows(db2, 'journal_entries');
const fkBad = db2.prepare('PRAGMA foreign_key_check').all();
const integ = db2.prepare('PRAGMA integrity_check').get();
db2.close();

const checks = [
  ['الغرف', v.rooms, 28],
  ['أنواع الغرف', v.roomTypes, 8],
  ['المباني', v.buildings, 2],
  ['الموظفون', v.employees, 29],
  ['موظفون نشطون', v.activeEmp, 14],
  ['موظفون مغادرون', v.termEmp, 15],
  ['دورات الرواتب', v.payrollRuns, 1],
  ['قيود رواتب ديسمبر', v.payrollEntries, 14],
  ['أساسي الرواتب', paySums.b, payrollBase],
  ['صافي الرواتب', paySums.n, payrollNet],
  ['سلف الرواتب', paySums.a, payrollAdv],
  ['خصومات الرواتب', paySums.d, payrollDed],
  ['السلف', v.advances, 6],
  ['إجمالي السلف', v.advTotal, payrollAdv],
  ['أحداث حضور 2026-12-08', v.attEvents, 5],
  ['سجلات حضور 2026-12-08', v.attLogs, 5],
  ['أصناف البوفيه', v.menuItems, 50],
  ['أصناف مفعّلة', v.menuActive, 30],
  ['أرصدة مخزون (أصناف مخزنية)', v.stockBalances, 16],
  ['أصناف مخزنية', v.inventoryItems, 16],
  ['حجوزات قديمة (لازم 0)', v.bookings, 0],
  ['ضيوف قدام (لازم 0)', v.guests, 0],
  ['مدفوعات قديمة (لازم 0)', v.payments, 0],
  ['قيود محاسبية قديمة (لازم 0)', v.journal, 0],
];
console.log('\n=== تم الاستيراد — التحقق ===');
let failed = false;
for (const [label, got, want] of checks) {
  const ok = got === want;
  if (!ok) failed = true;
  console.log(`${ok ? '✓' : '✗'} ${label}: ${got} (المتوقع ${want})`);
}
if (fkBad.length > 0) {
  failed = true;
  console.log(`✗ سلامة المراجع: ${fkBad.length} مخالفة:`);
  for (const r of fkBad.slice(0, 10)) console.log('   ', JSON.stringify(r));
} else {
  console.log('✓ سلامة المراجع: نظيفة (foreign_key_check)');
}
const integOk = integ && (integ.integrity_check === 'ok' || JSON.stringify(integ).includes('ok'));
console.log(`${integOk ? '✓' : '✗'} سلامة قاعدة البيانات: ${integOk ? 'ok' : JSON.stringify(integ)}`);
if (!integOk) failed = true;
console.log(`\nالنسخة الاحتياطية: ${backupPath}`);
if (failed) {
  console.error('\nالتحقق فيه مشاكل — راجع الأرقام فوق. قاعدة البيانات القديمة محفوظة في النسخة الاحتياطية.');
  console.error(`للرجوع: أوقف السيرفر وانسخ ${backupPath} مكان ${dbPath} (وامسح ملفات -wal/-shm لو موجودة).`);
  process.exit(1);
}
console.log('\nخلص — شغّل السيرفر وافتح صفحات الغرف والموظفين والبوفيه وتأكد من البيانات.');
console.log('ملاحظات: كل الغرف متاحة الآن (حالة الإشغال من Vercel مش مستوردة — مفيش حجوزات).');
console.log('الموظفون المستوردون بلا حسابات دخول — اربطهم/أنشئ حساباتهم من صفحة المستخدمين.');
console.log('ملفات مرفوعة قديمة (data/uploads) من البيانات التجريبية لسه على القرص — امسحها يدويًا لو حابب.');
