#!/usr/bin/env node
/**
 * reset-test-data.mjs — امسح كل البيانات التجريبية من قاعدة بيانات كيلاني
 * وابدأ من الصفر، مع الحفاظ على الإعدادات والهيكل.
 *
 * ماذا يمسح:
 *  - كل المعاملات: الحجوزات والإقامات والضيوف والمدفوعات والفواتير
 *    والقيود المحاسبية وسجل التدقيق والطلبات والموافقات
 *  - كل حركات الخزن والحاويات والبوفيه واللاندري والرحلات والمخزون
 *    والمشتريات والرواتب والصيانة والورديات
 *  - كل الأرصدة ترجع صفر (الخزن والحاويات وحصصها والمخزون)
 *  - حالة الغرف المشغولة/المحجوزة ترجع متاحة
 *  - عدّادات الأرقام المتسلسلة ترجع من الأول (الحجز الجاي يبقى BK-2026-0001)
 *
 * ماذا يحافظ عليه (لا يمسه):
 *  - الفندق والإعدادات (العملة، الضريبة صفر، المواعيد...)
 *  - المستخدمين والأدوار والصلاحيات (الدخول زي ما هو)
 *  - الغرف والأدوار والمباني والسويتات
 *  - هيكل الخزن والحاويات (الأسماء والأنواع والربط) — بس الرصيد صفر
 *  - دليل الحسابات والفئات والخطط والأسعار والمصادر
 *  - أصناف البوفيه والمخزون والوصفات والمورّدين (الكمية صفر)
 *  - خدمات اللاندري والرحلات والموظفين وأسعار الصرف
 *
 * الأمان:
 *  - من غير --yes يعرض الخطة والأعداد بس ولا يغيّر أي حاجة.
 *  - مع --yes يعمل نسخة احتياطية من ملف قاعدة البيانات أولًا
 *    (data/backups/) وبعدين يمسح.
 *  - أوقف السيرفر قبل التشغيل.
 *
 * الاستخدام (من مجلد المشروع):
 *   node scripts/reset-test-data.mjs            (عرض الخطة فقط)
 *   node scripts/reset-test-data.mjs --yes      (تنفيذ المسح)
 *   node scripts/reset-test-data.mjs --yes --db data/kelany-prod.db
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const YES = args.includes('--yes');
const dbArgIdx = args.indexOf('--db');
const dbArg = dbArgIdx >= 0 ? args[dbArgIdx + 1] : null;

// ---- الجداول اللي تتمسح كل صفوفها (معاملات وبيانات تجريبية) ----
const WIPE_TABLES = [
  'approval_decisions', 'approval_requests',
  'attendance_logs', 'audit_logs',
  'booking_groups', 'bookings',
  'buffet_sessions',
  'cash_box_transactions', 'cash_container_transactions', 'cash_reconciliations',
  'fb_credit_customers', 'fb_credit_payments', 'fb_operations_log',
  'fb_settlements', 'fb_shifts', 'fb_stock_counts',
  'folio_charges',
  'guest_merge_logs', 'guest_notes', 'guests',
  'housekeeping_tasks', 'housekeeping_task_history', 'housekeeping_points_ledger',
  'lost_found_items',
  'idempotency_keys',
  'invoice_lines', 'invoices',
  'journal_entries', 'journal_lines',
  'laundry_order_items', 'laundry_orders',
  'leave_requests',
  'maintenance_parts', 'maintenance_requests',
  'notifications',
  'ocr_documents',
  'payments',
  'payroll_entries',
  'pos_order_lines', 'pos_orders',
  'purchase_invoices', 'purchase_order_lines', 'purchase_orders',
  'room_status_history',
  'shift_handovers',
  'staff_buffet_payments', 'staff_buffet_settlements',
  'stay_guests', 'stay_history', 'stays',
  'stock_balances', 'stock_batches', 'stock_movements',
  'tour_bookings',
  'user_sessions',
];

function resolveDbPath() {
  if (dbArg) return path.resolve(ROOT, dbArg);
  if (process.env.KELANY_DB_PATH) return path.resolve(process.env.KELANY_DB_PATH);
  const env = process.env.NODE_ENV || 'development';
  return path.resolve(ROOT, env === 'production' ? 'data/kelany-prod.db' : 'data/kelany-dev.db');
}

function tableExists(db, name) {
  const row = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name);
  return !!row;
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

const dbPath = resolveDbPath();
if (!fs.existsSync(dbPath)) {
  console.error(`قاعدة البيانات مش موجودة: ${dbPath}`);
  process.exit(1);
}

const db = new DatabaseSync(dbPath, { timeout: 10000 });
db.exec('PRAGMA busy_timeout = 10000');

const counts = {};
for (const t of WIPE_TABLES) counts[t] = countRows(db, t);
const totalRows = Object.values(counts).reduce((s, n) => s + (n || 0), 0);
const boxes = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(current_balance),0) AS s FROM cash_boxes').get();
const containers = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(current_balance),0) AS s FROM cash_containers').get();
const bookings = countRows(db, 'bookings');
const guests = countRows(db, 'guests');

console.log('=== خطة مسح البيانات التجريبية ===');
console.log(`قاعدة البيانات: ${dbPath}`);
console.log(`حجوزات: ${bookings} | ضيوف: ${guests} | خزن: ${boxes.n} (إجمالي ${boxes.s}) | حاويات: ${containers.n} (إجمالي ${containers.s})`);
console.log(`إجمالي الصفوف اللي هتتمسح: ${totalRows} صف من ${WIPE_TABLES.length} جدول`);
console.log('هيتحافظ على: الإعدادات، المستخدمين، الغرف، هيكل الخزن والحاويات (رصيد صفر)، دليل الحسابات، أصناف البوفيه والمخزون.');

if (!YES) {
  console.log('\nدي الخطة بس — مفيش حاجة اتغيرت.');
  console.log('للتنفيذ: node scripts/reset-test-data.mjs --yes');
  console.log('(أوقف السيرفر الأول، والنسخة الاحتياطية هتتعمل تلقائيًا قبل المسح.)');
  db.close();
  process.exit(0);
}

// ---- تنفيذ المسح ----
console.log('\n--- تنفيذ ---');
// 1) checkpoint للـ WAL وبعدين نسخة احتياطية من الملف
try {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
} catch (e) {
  console.log('تحذير: wal_checkpoint فشل (ممكن السيرفر شغال):', e.message);
}
db.close();
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const backupDir = path.resolve(ROOT, 'data', 'backups');
fs.mkdirSync(backupDir, { recursive: true });
const backupPath = path.join(backupDir, `kelany-${stamp}.db`);
fs.copyFileSync(dbPath, backupPath);
console.log(`نسخة احتياطية: ${backupPath}`);

const db2 = new DatabaseSync(dbPath, { timeout: 10000 });
db2.exec('PRAGMA busy_timeout = 10000');
db2.exec('PRAGMA foreign_keys = OFF');
try {
  db2.exec('BEGIN');
  for (const t of WIPE_TABLES) {
    if (tableExists(db2, t)) db2.exec(`DELETE FROM "${t}"`);
  }
  // الأرصدة صفر (الهيكل يفضل)
  db2.exec('UPDATE cash_boxes SET opening_balance = 0, current_balance = 0');
  db2.exec('UPDATE cash_containers SET opening_balance = 0, current_balance = 0');
  if (columnExists(db2, 'cash_box_containers', 'balance')) {
    db2.exec('UPDATE cash_box_containers SET balance = 0');
  }
  // الغرف المشغولة/المحجوزة ترجع متاحة (حالة النظافة والصيانة تفضل زي ما هي)
  db2.exec(`UPDATE rooms SET status = 'AVAILABLE' WHERE status IN ('OCCUPIED', 'RESERVED')`);
  // عدّادات الأرقام المتسلسلة ترجع من الأول
  for (const t of WIPE_TABLES) {
    db2.prepare('DELETE FROM sqlite_sequence WHERE name = ?').run(t);
  }
  db2.exec('COMMIT');
} catch (e) {
  try { db2.exec('ROLLBACK'); } catch { /* ignore */ }
  console.error('فشل المسح — اتعمل rollback ومفيش حاجة اتغيرت:', e.message);
  db2.close();
  process.exit(1);
}
db2.exec('PRAGMA foreign_keys = ON');
try { db2.exec('VACUUM'); } catch { /* ignore */ }

// ---- تحقق بعد المسح ----
const after = {
  bookings: countRows(db2, 'bookings'),
  guests: countRows(db2, 'guests'),
  payments: countRows(db2, 'payments'),
  journal: countRows(db2, 'journal_entries'),
  rooms: countRows(db2, 'rooms'),
  boxes: countRows(db2, 'cash_boxes'),
  containers: countRows(db2, 'cash_containers'),
};
const totals = db2.prepare('SELECT COALESCE(SUM(current_balance),0) AS s FROM cash_boxes').get();
const props = countRows(db2, 'properties');
db2.close();

console.log('\n=== تم المسح ===');
console.log(`حجوزات: ${after.bookings} | ضيوف: ${after.guests} | مدفوعات: ${after.payments} | قيود: ${after.journal}`);
console.log(`غرف محفوظة: ${after.rooms} | خزن: ${after.boxes} | حاويات: ${after.containers} | إجمالي الخزن: ${totals.s}`);
console.log(`فندق/إعدادات: ${props} (موجود — فمفيش إعادة seed)`);
console.log(`النسخة الاحتياطية: ${backupPath}`);
console.log('خلص — شغّل السيرفر تاني وهتلاقي كل حاجة صفر.');
