// Kelany v3 — Postgres seed (schema-only migration, Phase 2).
// Faithful async-pg translation of server/db/seed.ts (remote HEAD d74886b,
// 1002 lines, verified byte-identical to the remote blob before translating).
// Same rows and values: property, 15 roles / 77 permissions / 15 users,
// 63 GL accounts, 4 cash boxes / 9 containers with per-box portions,
// opening journal 503,000, 13 approval rules, buildings/floors, 15 rooms,
// 3 guests / 3 bookings / 3 stays, 44 settings keys.
//
// Translation notes (PLAN.md §2; adapter contract in ./pg.ts):
// - `getDb()` returns the adapter; `prepare(sql)` gives { get/all/run };
//   `?` placeholders are kept (the adapter rewrites them to $n); every
//   call is awaited; `withTransaction(db, async () => {...})` (first arg
//   is ignored by the adapter). `lastInsertRowid` works via RETURNING id.
// - `datetime('now')` -> `now()`; `datetime('now','-1 day')` ->
//   `now() - interval '1 day'` (same for -2 days / -20 minutes).
// - SQLite 0/1 flags -> Postgres booleans: 0/1 literals in SQL and in
//   bound params are written as true/false for boolean columns.
// - `INSERT OR IGNORE INTO hotel_settings` -> ON CONFLICT
//   (property_id, setting_key) DO NOTHING (the table's UNIQUE).
// - `role_permissions` has NO id column (composite PK), so its INSERT
//   carries an explicit `RETURNING role_id`: without it the adapter
//   would append `RETURNING id` and Postgres would fail the statement.
// - Migration-037 quirk (inventory §8.9): migration 037 grants `hr.view`
//   although it never creates it — the permission IS created here, in
//   PERMISSIONS_SEED, before any grant, so the seed covers it.
// - The seed is idempotent the same way the SQLite one is: it returns
//   immediately when a property row already exists; permissions are
//   looked up before insert; settings use ON CONFLICT DO NOTHING.
// - No `node:sqlite`, no `DatabaseSync` anywhere in this file.
import { getDb, withTransaction } from './pg.ts';
import { hashPassword, addDaysISO, formatDateISO } from '../utils/crypto.ts';

export const ROLES_SEED = [
  { code: 'SYSTEM_ADMIN', name_ar: 'مدير النظام', name_en: 'System Administrator' },
  { code: 'HOTEL_MANAGER', name_ar: 'مدير الفندق', name_en: 'Hotel Manager' },
  { code: 'FRONT_DESK_MANAGER', name_ar: 'مدير الاستقبال', name_en: 'Front Desk Manager' },
  { code: 'RECEPTIONIST', name_ar: 'موظف استقبال', name_en: 'Receptionist' },
  { code: 'ACCOUNTING_MANAGER', name_ar: 'مدير الحسابات', name_en: 'Accounting Manager' },
  { code: 'ACCOUNTANT', name_ar: 'محاسب', name_en: 'Accountant' },
  { code: 'TREASURER', name_ar: 'أمين خزنة', name_en: 'Treasurer' },
  { code: 'STOREKEEPER', name_ar: 'أمين مخزن', name_en: 'Storekeeper' },
  { code: 'RESTAURANT_MANAGER', name_ar: 'مدير المطعم', name_en: 'Restaurant Manager' },
  { code: 'BUFFET_STAFF', name_ar: 'موظف البوفيه', name_en: 'Buffet Staff' },
  { code: 'LAUNDRY_STAFF', name_ar: 'مسؤول اللاندري', name_en: 'Laundry Staff' },
  { code: 'TOURS_STAFF', name_ar: 'مسؤول الرحلات', name_en: 'Tours Coordinator' },
  { code: 'MAINTENANCE_STAFF', name_ar: 'الصيانة', name_en: 'Maintenance Technician' },
  { code: 'HOUSEKEEPING_STAFF', name_ar: 'عامل نظافة', name_en: 'Housekeeping Worker' },
  { code: 'HOUSEKEEPING_SUPERVISOR', name_ar: 'مشرف النظافة', name_en: 'Housekeeping Supervisor' },
  { code: 'OWNER', name_ar: 'المالك (عرض فقط)', name_en: 'Owner (Read Only)' },
  { code: 'HR_STAFF', name_ar: 'الموارد البشرية', name_en: 'HR Specialist' }
] as const;

export const PERMISSIONS_SEED = [
  // Dashboard & Search
  { code: 'dashboard.view', module: 'dashboard', name_ar: 'عرض لوحة التحكم', name_en: 'View Dashboard' },
  // Rooms & Property
  { code: 'rooms.view', module: 'rooms', name_ar: 'عرض الغرف', name_en: 'View Rooms' },
  { code: 'rooms.manage', module: 'rooms', name_ar: 'إدارة الغرف والأسعار', name_en: 'Manage Rooms & Rates' },
  { code: 'rooms.photos', module: 'rooms', name_ar: 'رفع وترتيب وحذف صور الغرف', name_en: 'Upload, Reorder & Delete Room Photos' },
  // Reservations & Calendar & Front Desk
  { code: 'reservations.view', module: 'reservations', name_ar: 'عرض الحجوزات', name_en: 'View Reservations' },
  { code: 'reservations.create', module: 'reservations', name_ar: 'إنشاء حجز', name_en: 'Create Reservation' },
  { code: 'reservations.edit', module: 'reservations', name_ar: 'تعديل الحجز والغرف والتواريخ', name_en: 'Edit Reservation & Stays' },
  { code: 'reservations.cancel', module: 'reservations', name_ar: 'إلغاء الحجز', name_en: 'Cancel Reservation' },
  { code: 'reservations.discount', module: 'reservations', name_ar: 'تطبيق خصومات', name_en: 'Apply Discounts' },
  { code: 'frontdesk.operate', module: 'frontdesk', name_ar: 'عمليات الاستقبال والوصول والمغادرة', name_en: 'Front Desk Check-in/Out' },
  // Front-desk shifts (digital envelopes, migration 033)
  { code: 'shifts.view', module: 'shifts', name_ar: 'عرض الورديات والظروف الرقمية', name_en: 'View Shifts & Envelopes' },
  { code: 'shifts.open', module: 'shifts', name_ar: 'فتح وإغلاق الوردية', name_en: 'Open & Close Shifts' },
  { code: 'shifts.receive', module: 'shifts', name_ar: 'استلام الوردية والدرج', name_en: 'Receive Shifts & Drawer' },
  // Guests & OCR
  { code: 'guests.view', module: 'guests', name_ar: 'عرض ملفات النزلاء', name_en: 'View Guests' },
  { code: 'guests.manage', module: 'guests', name_ar: 'إضافة وتعديل النزلاء', name_en: 'Manage Guests' },
  { code: 'guests.merge', module: 'guests', name_ar: 'دمج ملفات النزلاء', name_en: 'Merge Guest Profiles' },
  { code: 'ocr.scan', module: 'ocr', name_ar: 'مسح وقراءة البطاقات', name_en: 'Scan & Read OCR Documents' },
  { code: 'ocr.approve', module: 'ocr', name_ar: 'مراجعة واعتماد بيانات OCR', name_en: 'Review & Approve OCR' },
  { code: 'ocr.view_pii', module: 'ocr', name_ar: 'الاطلاع على صور البطاقات الحساسة', name_en: 'View Sensitive ID Images' },
  // Payments & Approvals
  { code: 'payments.view', module: 'payments', name_ar: 'عرض المدفوعات', name_en: 'View Payments' },
  { code: 'payments.record', module: 'payments', name_ar: 'تسجيل دفعة معلقة', name_en: 'Record Pending Payment' },
  { code: 'payments.gateway_settle', module: 'payments', name_ar: 'تأكيد تسوية بوابة الدفع والبنك', name_en: 'Confirm Card/Bank Settlement' },
  { code: 'payments.fx_override', module: 'payments', name_ar: 'تعديل سعر الصرف يدويًا', name_en: 'Override exchange rate manually' },
  { code: 'approvals.view', module: 'approvals', name_ar: 'عرض مركز الموافقات', name_en: 'View Approval Center' },
  { code: 'approvals.decide', module: 'approvals', name_ar: 'اعتماد أو رفض العمليات المعلقة', name_en: 'Approve / Reject Requests' },
  // Invoices & Accounting & Cash
  { code: 'invoices.view', module: 'accounting', name_ar: 'عرض الفواتير والحسابات', name_en: 'View Invoices & Ledgers' },
  { code: 'invoices.manage', module: 'accounting', name_ar: 'إصدار الفواتير والإشعارات', name_en: 'Issue Invoices & Notes' },
  { code: 'accounting.view', module: 'accounting', name_ar: 'عرض الحسابات والتقارير المالية', name_en: 'View Accounting' },
  { code: 'accounting.post_manual', module: 'accounting', name_ar: 'إنشاء قيود يدوية وعكسها', name_en: 'Post & Reverse Manual Journals' },
  { code: 'accounting.close_period', module: 'accounting', name_ar: 'إقفال الفترات المحاسبية', name_en: 'Close Fiscal Periods' },
  { code: 'cash.view', module: 'cash', name_ar: 'عرض الخزائن والبنوك', name_en: 'View Cash Boxes & Banks' },
  { code: 'cash.operate', module: 'cash', name_ar: 'سندات القبض والصرف والتحويل والجرد', name_en: 'Operate Cash & Reconcile' },
  // Expenses
  { code: 'expenses.view', module: 'expenses', name_ar: 'عرض المصروفات', name_en: 'View Expenses' },
  { code: 'expenses.record', module: 'expenses', name_ar: 'تسجيل مصروف', name_en: 'Record Expense' },
  { code: 'expenses.manage', module: 'expenses', name_ar: 'إدارة فئات وقوالب المصروفات', name_en: 'Manage Expense Categories & Templates' },
  { code: 'monthly_essentials.manage', module: 'expenses', name_ar: 'المصروفات الأساسية الشهرية', name_en: 'Monthly Essentials' },
  // F&B, Laundry, Tours
  { code: 'fb.view', module: 'fb', name_ar: 'عرض البوفيه والمطعم', name_en: 'View F&B' },
  { code: 'fb.operate', module: 'fb', name_ar: 'تشغيل البوفيه ونقطة البيع', name_en: 'Operate F&B POS' },
  { code: 'fb.manage', module: 'fb', name_ar: 'إدارة القوائم والوصفات', name_en: 'Manage Menus & Recipes' },
  { code: 'laundry.view', module: 'laundry', name_ar: 'عرض اللاندري', name_en: 'View Laundry' },
  { code: 'laundry.operate', module: 'laundry', name_ar: 'تشغيل طلبات اللاندري', name_en: 'Operate Laundry' },
  { code: 'laundry.manage', module: 'laundry', name_ar: 'إدارة أسعار اللاندري', name_en: 'Manage Laundry Prices' },
  { code: 'tours.view', module: 'tours', name_ar: 'عرض الرحلات', name_en: 'View Tours' },
  { code: 'tours.operate', module: 'tours', name_ar: 'حجز وإدارة الرحلات', name_en: 'Operate Tours' },
  { code: 'tours.profit.view', module: 'tours', name_ar: 'عرض تكلفة وأرباح الرحلات', name_en: 'View Tour Costs & Profit' },
  // Inventory & Procurement
  { code: 'inventory.view', module: 'inventory', name_ar: 'عرض المخازن والمشتريات', name_en: 'View Inventory & Procurement' },
  { code: 'inventory.operate', module: 'inventory', name_ar: 'استلام وصرف وتحويل وجرد المخزون', name_en: 'Operate Inventory & POs' },
  { code: 'inventory.negative_override', module: 'inventory', name_ar: 'صلاحية تجاوز الرصيد السالب', name_en: 'Override Negative Stock' },
  { code: 'inventory.approve_purchase', module: 'inventory', name_ar: 'اعتماد طلبات الشراء', name_en: 'Approve Purchase Requests' },
  // Maintenance, Housekeeping, HR
  { code: 'maintenance.view', module: 'maintenance', name_ar: 'عرض الصيانة', name_en: 'View Maintenance' },
  { code: 'maintenance.operate', module: 'maintenance', name_ar: 'تشغيل طلبات الصيانة', name_en: 'Operate Maintenance' },
  { code: 'maintenance.report', module: 'maintenance', name_ar: 'الإبلاغ عن عطل في غرفة', name_en: 'Report a Room Fault' },
  { code: 'maintenance.assign', module: 'maintenance', name_ar: 'تعيين أعطال الصيانة للموظفين', name_en: 'Assign Maintenance Faults to Staff' },
  { code: 'maintenance.costs', module: 'maintenance', name_ar: 'عرض وتسجيل تكاليف الصيانة', name_en: 'View & Record Maintenance Costs' },
  { code: 'housekeeping.view', module: 'housekeeping', name_ar: 'عرض النظافة', name_en: 'View Housekeeping' },
  { code: 'housekeeping.operate', module: 'housekeeping', name_ar: 'تحديث مهام النظافة واعتماد الجاهزية', name_en: 'Operate Housekeeping' },
  { code: 'housekeeping.assign', module: 'housekeeping', name_ar: 'تعيين مهام النظافة وتوزيع اليوم', name_en: 'Assign Housekeeping Tasks & Day Board' },
  { code: 'housekeeping.inspect', module: 'housekeeping', name_ar: 'فحص الغرف واعتماد الجاهزية وتسجيل الدرجات', name_en: 'Inspect Rooms & Approve Readiness' },
  { code: 'housekeeping.points_manage', module: 'housekeeping', name_ar: 'إدارة إعدادات النقاط والمكافآت', name_en: 'Manage Points Settings & Rewards' },
  { code: 'housekeeping.view_team', module: 'housekeeping', name_ar: 'عرض فريق النظافة ولوحة النقاط الكاملة', name_en: 'View Housekeeping Team & Full Leaderboard' },
  { code: 'hr.view', module: 'hr', name_ar: 'عرض الموظفين والرواتب', name_en: 'View HR & Payroll' },
  { code: 'hr.manage', module: 'hr', name_ar: 'إدارة الموظفين والحضور والرواتب', name_en: 'Manage HR & Payroll' },
  { code: 'users.view', module: 'admin', name_ar: 'عرض المستخدمين', name_en: 'View Users' },
  { code: 'users.manage', module: 'admin', name_ar: 'إدارة المستخدمين', name_en: 'Manage Users' },
  { code: 'roles.view', module: 'admin', name_ar: 'عرض الأدوار والصلاحيات', name_en: 'View Roles & Permissions' },
  { code: 'roles.manage', module: 'admin', name_ar: 'إدارة الأدوار والصلاحيات', name_en: 'Manage Roles & Permissions' },
  { code: 'hr.employees.manage', module: 'hr', name_ar: 'إدارة ملفات الموظفين', name_en: 'Manage Employee Records' },
  { code: 'hr.attendance.manage', module: 'hr', name_ar: 'تسجيل وتصحيح الحضور', name_en: 'Record & Correct Attendance' },
  { code: 'hr.attendance.manual', module: 'hr', name_ar: 'تسجيل الحضور يدويًا', name_en: 'Manual Attendance Entry' },
  { code: 'hr.attendance.correct', module: 'hr', name_ar: 'تصحيح الحضور', name_en: 'Correct Attendance' },
  { code: 'hr.attendance.approve', module: 'hr', name_ar: 'اعتماد الإجازات والورديات الإضافية', name_en: 'Approve Leaves & Extra Shifts' },
  { code: 'hr.devices.manage', module: 'hr', name_ar: 'إدارة أجهزة الحضور', name_en: 'Manage Attendance Devices' },
  { code: 'hr.attendance.view', module: 'hr', name_ar: 'عرض لوحة الحضور', name_en: 'View Attendance Board' },
  { code: 'hr.advances.request', module: 'hr', name_ar: 'طلب سلفة', name_en: 'Request Salary Advance' },
  { code: 'hr.advances.disburse', module: 'hr', name_ar: 'صرف سلفة', name_en: 'Disburse Salary Advance' },
  { code: 'hr.advances.exceed_cap', module: 'hr', name_ar: 'تجاوز حد السلفة المستحقة', name_en: 'Exceed Earned Advance Cap' },
  { code: 'hr.payroll.prepare', module: 'hr', name_ar: 'إعداد مسير الرواتب', name_en: 'Prepare Payroll Runs' },
  { code: 'hr.payroll.approve', module: 'hr', name_ar: 'اعتماد مسير الرواتب', name_en: 'Approve Payroll Runs' },
  { code: 'hr.payroll.pay', module: 'hr', name_ar: 'صرف الرواتب', name_en: 'Pay Salaries' },
  { code: 'hr.settings.manage', module: 'hr', name_ar: 'إدارة إعدادات الموارد البشرية', name_en: 'Manage HR Settings' },
  { code: 'hr.points.manage', module: 'hr', name_ar: 'إدارة نقاط الموظفين', name_en: 'Manage Employee Points' },
  { code: 'board.view', module: 'board', name_ar: 'عرض لوحتي الشخصية', name_en: 'View My Personal Board' },
  // Reports, Printing, Admin
  { code: 'reports.view', module: 'reports', name_ar: 'عرض التقارير', name_en: 'View Reports' },
  { code: 'reports.export', module: 'reports', name_ar: 'طباعة وتصدير التقارير', name_en: 'Print & Export Reports' },
  { code: 'admin.users', module: 'admin', name_ar: 'إدارة المستخدمين والصلاحيات', name_en: 'Manage Users & RBAC' },
  { code: 'admin.settings', module: 'admin', name_ar: 'إعدادات الفندق والنسخ الاحتياطي', name_en: 'Hotel Settings & Backups' },
  { code: 'admin.audit', module: 'admin', name_ar: 'عرض سجل التدقيق', name_en: 'View Audit Logs' },
  // Advanced notifications (migration 038): VAPID push + routing.
  { code: 'notifications.manage', module: 'notifications', name_ar: 'إدارة إعدادات الإشعارات والتوجيه', name_en: 'Manage Notification Settings & Routing' },
  // Night audit / day close (migration 071).
  { code: 'night_audit.view', module: 'night_audit', name_ar: 'عرض إقفال اليوم الليلي', name_en: 'View Night Audit' },
  { code: 'night_audit.close', module: 'night_audit', name_ar: 'إقفال اليوم وإعادة فتحه', name_en: 'Close / Reopen Business Day' },
  // Guest WhatsApp queue (migration 072).
  { code: 'whatsapp.view', module: 'whatsapp', name_ar: 'عرض طابور رسائل واتساب للنزلاء', name_en: 'View Guest WhatsApp Queue' },
  { code: 'whatsapp.send', module: 'whatsapp', name_ar: 'إرسال رسائل واتساب للنزلاء (رابط يدوي)', name_en: 'Send Guest WhatsApp Messages (manual link)' },
  { code: 'whatsapp.templates.manage', module: 'whatsapp', name_ar: 'تعديل قوالب رسائل واتساب', name_en: 'Manage WhatsApp Message Templates' },
  // Guest reviews after checkout (migration 076).
  { code: 'reviews.view', module: 'reviews', name_ar: 'عرض تقييمات النزلاء', name_en: 'View Guest Reviews' },
  { code: 'reviews.invite', module: 'reviews', name_ar: 'إرسال روابط تقييم النزلاء', name_en: 'Send Guest Review Links' },
  { code: 'guest_portal.view', module: 'guest_portal', name_ar: 'عرض طلبات بوابة النزيل', name_en: 'View Guest Portal Requests' },
  { code: 'guest_portal.issue', module: 'guest_portal', name_ar: 'إصدار رابط بوابة النزيل QR', name_en: 'Issue Guest Portal QR Link' },
  { code: 'guest_portal.manage', module: 'guest_portal', name_ar: 'متابعة طلبات بوابة النزيل وتغيير حالتها', name_en: 'Handle Guest Portal Requests' },
  { code: 'guest_portal.catalog', module: 'guest_portal', name_ar: 'إدارة كتالوج خدمات بوابة النزيل', name_en: 'Manage Guest Portal Service Catalog' }
] as const;

export const ROLE_PERMISSION_MAP: Record<string, string[]> = {
  SYSTEM_ADMIN: PERMISSIONS_SEED.map((p) => p.code),
  // The MANAGER has ALL permissions open by default (migration 012
  // backfills this for existing DBs). The manager decides who can do
  // what from the editable roles screen in Admin & Security.
  HOTEL_MANAGER: PERMISSIONS_SEED.map((p) => p.code),
  FRONT_DESK_MANAGER: [
    'board.view', 'dashboard.view', 'rooms.view', 'rooms.manage', 'rooms.photos', 'reservations.view', 'reservations.create',
    'reservations.edit', 'reservations.cancel', 'reservations.discount', 'frontdesk.operate',
    'guests.view', 'guests.manage', 'guests.merge', 'ocr.scan', 'ocr.approve', 'ocr.view_pii',
    'payments.view', 'payments.record', 'approvals.view', 'approvals.decide',
    'invoices.view', 'invoices.manage', 'cash.view', 'fb.view', 'laundry.view', 'tours.view',
    'housekeeping.view', 'maintenance.view', 'maintenance.report', 'maintenance.assign', 'reports.view', 'reports.export',
    'expenses.view', 'expenses.record', 'shifts.view', 'shifts.open', 'shifts.receive', 'night_audit.view',
    'hr.attendance.view', 'hr.attendance.manual', 'hr.attendance.correct', 'hr.attendance.approve',
    'whatsapp.view', 'whatsapp.send', 'reviews.view', 'reviews.invite', 'guest_portal.view', 'guest_portal.issue', 'guest_portal.manage'
  ],
  RECEPTIONIST: [
    'board.view', 'dashboard.view', 'rooms.view', 'reservations.view', 'reservations.create', 'reservations.edit',
    'reservations.cancel', 'frontdesk.operate', 'guests.view', 'guests.manage', 'ocr.scan',
    'payments.view', 'payments.record', 'invoices.view', 'fb.view', 'fb.operate', 'laundry.view', 'laundry.operate',
    'tours.view', 'tours.operate', 'housekeeping.view', 'maintenance.view', 'maintenance.report',
    'expenses.view', 'expenses.record', 'shifts.view', 'shifts.open',
    'whatsapp.view', 'whatsapp.send', 'reviews.invite', 'guest_portal.view', 'guest_portal.issue', 'guest_portal.manage'
  ],
  ACCOUNTING_MANAGER: [
    'board.view', 'dashboard.view', 'reservations.view', 'guests.view', 'payments.view', 'payments.record',
    'payments.fx_override', 'payments.gateway_settle', 'approvals.view', 'approvals.decide', 'invoices.view', 'invoices.manage',
    'accounting.view', 'accounting.post_manual', 'accounting.close_period', 'cash.view', 'cash.operate',
    'inventory.view', 'inventory.approve_purchase', 'hr.view', 'hr.payroll.prepare', 'reports.view', 'reports.export', 'admin.audit',
    'expenses.view', 'expenses.record', 'expenses.manage', 'monthly_essentials.manage', 'shifts.view', 'profit_distribution.manage', 'profit_distribution.view', 'tours.settle', 'tours.profit.view', 'maintenance.costs', 'laundry.manage', 'night_audit.view'
  ],
  ACCOUNTANT: [
    'board.view', 'dashboard.view', 'payments.view', 'payments.gateway_settle', 'approvals.view',
    'invoices.view', 'invoices.manage', 'accounting.view', 'accounting.post_manual',
    'cash.view', 'inventory.view', 'reports.view', 'reports.export', 'shifts.view', 'night_audit.view',
    'hr.view', 'hr.payroll.prepare', 'profit_distribution.view', 'expenses.view'
  ],
  TREASURER: [
    'board.view', 'dashboard.view', 'payments.view', 'payments.record', 'payments.gateway_settle',
    'approvals.view', 'cash.view', 'cash.operate', 'invoices.view', 'reports.view', 'reports.export',
    'expenses.view', 'expenses.record', 'shifts.view', 'night_audit.view',
    'hr.payroll.pay', 'hr.advances.disburse'
  ],
  STOREKEEPER: [
    'board.view', 'dashboard.view', 'inventory.view', 'inventory.operate', 'fb.view', 'maintenance.view', 'reports.view'
  ],
  RESTAURANT_MANAGER: [
    'board.view', 'dashboard.view', 'fb.view', 'fb.operate', 'fb.manage', 'inventory.view', 'inventory.operate',
    'approvals.view', 'approvals.decide', 'reports.view', 'reports.export',
    'expenses.view', 'expenses.record', 'guest_portal.view', 'guest_portal.manage'
  ],
  BUFFET_STAFF: [
    'board.view', 'dashboard.view', 'fb.view', 'fb.operate', 'guest_portal.view', 'guest_portal.manage'
  ],
  LAUNDRY_STAFF: [
    'board.view', 'dashboard.view', 'laundry.view', 'laundry.operate', 'rooms.view'
  ],
  TOURS_STAFF: [
    'board.view', 'dashboard.view', 'tours.view', 'tours.operate'
  ],
  MAINTENANCE_STAFF: [
    'board.view', 'dashboard.view', 'maintenance.view', 'maintenance.operate', 'maintenance.report', 'maintenance.assign', 'rooms.view', 'inventory.view', 'guest_portal.view', 'guest_portal.manage'
  ],
  HOUSEKEEPING_STAFF: [
    'board.view', 'dashboard.view', 'housekeeping.view', 'housekeeping.operate',
    'rooms.view', 'maintenance.operate', 'maintenance.report', 'guest_portal.view', 'guest_portal.manage'
  ],
  HOUSEKEEPING_SUPERVISOR: [
    'board.view', 'dashboard.view', 'housekeeping.view', 'housekeeping.operate', 'housekeeping.assign',
    'housekeeping.inspect', 'housekeeping.view_team', 'rooms.view', 'maintenance.view', 'maintenance.operate', 'guest_portal.view', 'guest_portal.manage'
  ],
  OWNER: [
    'board.view', 'dashboard.view', 'rooms.view', 'reservations.view', 'reports.view', 'reports.export',
    'accounting.view', 'invoices.view', 'expenses.view', 'cash.view', 'profit_distribution.view',
    'owner_reports.view', 'fb.view', 'laundry.view', 'tours.view', 'housekeeping.view',
    'maintenance.view', 'inventory.view'
  ],
  HR_STAFF: [
    'board.view', 'dashboard.view', 'hr.view', 'hr.manage', 'reports.view', 'reports.export',
    'hr.employees.manage', 'hr.attendance.manage', 'hr.attendance.view', 'hr.attendance.manual', 'hr.attendance.correct', 'hr.devices.manage',
    'hr.advances.request', 'hr.advances.disburse',
    'hr.payroll.prepare', 'hr.payroll.pay', 'hr.points.manage'
  ]
};

export async function seedPgDatabase(): Promise<void> {
  const db = getDb();
  const existingProp = await db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number } | undefined;
  if (existingProp) return;

  await withTransaction(db, async () => {
    // 1. Property
    const propRes = await db.prepare(`
      INSERT INTO properties (
        code, name_ar, name_en, currency, tax_rate, service_charge_rate, city_tax_rate,
        timezone, check_in_time, check_out_time, address, phone, email, tax_number,
        require_gateway_settlement_for_card, enable_separation_of_duties, allow_negative_stock
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, true, true, false)
    `).run(
      'KELANY-MAIN',
      'فندق ومنتجع كيلاني',
      'Kelany Grand Hotel & Resort',
      'EGP',
      // Tax / service rates are 0 by default: the hotel charges no tax
      // and no service charge unless it configures rates (PUT /api/settings,
      // admin.settings) AND a booking explicitly opts in.
      0.0,
      0.0,
      0.0,
      'Africa/Cairo',
      '14:00',
      '12:00',
      'كورنيش النيل، القاهرة',
      '+20-2-555-0100',
      'info@kelanyhotel.example',
      '100-450-890'
    );
    const propertyId = Number(propRes.lastInsertRowid);

    // 2. Roles & Permissions
    const roleIds: Record<string, number> = {};
    for (const r of ROLES_SEED) {
      const res = await db.prepare('INSERT INTO roles (code, name_ar, name_en) VALUES (?, ?, ?)').run(
        r.code,
        r.name_ar,
        r.name_en
      );
      roleIds[r.code] = Number(res.lastInsertRowid);
    }

    const permIds: Record<string, number> = {};
    for (const p of PERMISSIONS_SEED) {
      // Existence check: migration 006 may already have created a
      // permission (payments.fx_override) before the seed runs.
      const existing = await db.prepare('SELECT id FROM permissions WHERE code = ?').get(p.code) as { id: number } | undefined;
      if (existing) {
        permIds[p.code] = existing.id;
        continue;
      }
      const res = await db.prepare(
        'INSERT INTO permissions (code, module, name_ar, name_en) VALUES (?, ?, ?, ?)'
      ).run(p.code, p.module, p.name_ar, p.name_en);
      permIds[p.code] = Number(res.lastInsertRowid);
    }

    const insertRP = db.prepare('INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?) RETURNING role_id');
    for (const [roleCode, perms] of Object.entries(ROLE_PERMISSION_MAP)) {
      const rid = roleIds[roleCode];
      for (const pCode of perms) {
        if (permIds[pCode]) {
          await insertRP.run(rid, permIds[pCode]);
        }
      }
    }

    // 3. Users (synthetic operational accounts)
    const defaultPwdHash = hashPassword('Kelany@2026');
    const usersSeed = [
      { username: 'admin', fullName: 'أحمد الكيلاني (مدير النظام)', role: 'SYSTEM_ADMIN', dept: 'management' },
      { username: 'manager', fullName: 'طارق منصور (مدير الفندق)', role: 'HOTEL_MANAGER', dept: 'management' },
      { username: 'fd_manager', fullName: 'سارة حسن (مدير الاستقبال)', role: 'FRONT_DESK_MANAGER', dept: 'frontdesk' },
      { username: 'reception', fullName: 'عمر خالد (موظف استقبال)', role: 'RECEPTIONIST', dept: 'frontdesk' },
      { username: 'acc_manager', fullName: 'هدى سالم (مدير الحسابات)', role: 'ACCOUNTING_MANAGER', dept: 'accounting' },
      { username: 'accountant', fullName: 'يوسف نبيل (محاسب)', role: 'ACCOUNTANT', dept: 'accounting' },
      { username: 'treasurer', fullName: 'محمود فوزي (أمين الخزنة)', role: 'TREASURER', dept: 'cash' },
      { username: 'storekeeper', fullName: 'كريم عادل (أمين المخزن)', role: 'STOREKEEPER', dept: 'inventory' },
      { username: 'fb_manager', fullName: 'شريف رمزي (مدير المطعم)', role: 'RESTAURANT_MANAGER', dept: 'fb' },
      { username: 'buffet', fullName: 'منى علي (موظفة البوفيه)', role: 'BUFFET_STAFF', dept: 'fb' },
      { username: 'laundry', fullName: 'نادية إبراهيم (مسؤولة اللاندري)', role: 'LAUNDRY_STAFF', dept: 'laundry' },
      { username: 'tours', fullName: 'رامي سعيد (مسؤول الرحلات)', role: 'TOURS_STAFF', dept: 'tours' },
      { username: 'maintenance', fullName: 'مصطفى بدر (فني الصيانة)', role: 'MAINTENANCE_STAFF', dept: 'maintenance' },
      { username: 'housekeeping', fullName: 'فاطمة السيد (عاملة نظافة تجريبية)', role: 'HOUSEKEEPING_STAFF', dept: 'housekeeping' },
      { username: 'hr', fullName: 'دينا شوقي (الموارد البشرية)', role: 'HR_STAFF', dept: 'hr' }
    ];

    const userIds: Record<string, number> = {};
    for (const u of usersSeed) {
      const res = await db.prepare(`
        INSERT INTO users (property_id, username, password_hash, full_name, role_id, department, preferred_lang)
        VALUES (?, ?, ?, ?, ?, ?, 'ar')
      `).run(propertyId, u.username, defaultPwdHash, u.fullName, roleIds[u.role], u.dept);
      userIds[u.username] = Number(res.lastInsertRowid);
    }

    // 4. Chart of Accounts
    const coaSeed = [
      { code: '1000', name_ar: 'الأصول', name_en: 'Assets', type: 'ASSET', postable: 0, role: '' },
      { code: '1101', name_ar: 'الخزينة الرئيسية', name_en: 'Main Cash Box', type: 'ASSET', postable: 1, role: 'CASH_MAIN' },
      { code: '1102', name_ar: 'خزينة الاستقبال', name_en: 'Front Desk Cash Box', type: 'ASSET', postable: 1, role: 'CASH_FRONT_DESK' },
      { code: '1103', name_ar: 'خزينة البوفيه', name_en: 'Buffet Cash Box', type: 'ASSET', postable: 1, role: '' },
      { code: '1104', name_ar: 'خزينة اللاندري', name_en: 'Laundry Cash Box', type: 'ASSET', postable: 1, role: '' },
      { code: '1105', name_ar: 'خزينة الرحلات', name_en: 'Tours Cash Box', type: 'ASSET', postable: 1, role: '' },
      { code: '1111', name_ar: 'محفظة إنستا باي', name_en: 'InstaPay Wallet', type: 'ASSET', postable: 1, role: '' },
      { code: '1112', name_ar: 'محفظة فودافون كاش', name_en: 'Vodafone Cash Wallet', type: 'ASSET', postable: 1, role: '' },
      { code: '1113', name_ar: 'ماكينة فوري', name_en: 'Fawry Machine', type: 'ASSET', postable: 1, role: '' },
      { code: '1110', name_ar: 'البنك الأهلي المصري', name_en: 'National Bank Account', type: 'ASSET', postable: 1, role: 'BANK_MAIN' },
      { code: '1120', name_ar: 'ذمم تسوية البطاقات', name_en: 'Card Gateway Clearing', type: 'ASSET', postable: 1, role: 'CARD_CLEARING' },
      { code: '1121', name_ar: 'دولار نقدي', name_en: 'USD Cash', type: 'ASSET', postable: 1, role: '' },
      { code: '1122', name_ar: 'يورو نقدي', name_en: 'EUR Cash', type: 'ASSET', postable: 1, role: '' },
      { code: '1123', name_ar: 'دولار بنكي', name_en: 'USD Bank', type: 'ASSET', postable: 1, role: '' },
      { code: '1201', name_ar: 'ذمم النزلاء (Guest Ledger)', name_en: 'Guest Accounts Receivable', type: 'ASSET', postable: 1, role: 'GUEST_AR' },
      { code: '1202', name_ar: 'ذمم الشركات (City Ledger)', name_en: 'Corporate Receivable', type: 'ASSET', postable: 1, role: 'CORPORATE_AR' },
      { code: '1203', name_ar: 'ذمم الموظفين (بوفيه)', name_en: 'Staff Receivable (Buffet)', type: 'ASSET', postable: 1, role: 'STAFF_AR' },
      { code: '1207', name_ar: 'سلف الموظفين', name_en: 'Staff Advances', type: 'ASSET', postable: 1, role: 'STAFF_ADVANCES' },
      { code: '1204', name_ar: 'ذمم عملاء البوفيه الآجلين', name_en: 'Credit Customer Receivable (Buffet)', type: 'ASSET', postable: 1, role: 'CREDIT_AR' },
      { code: '1205', name_ar: 'ذمم بوكينج دوت كوم', name_en: 'Booking.com Receivable', type: 'ASSET', postable: 1, role: 'CHANNEL_AR_BOOKING_COM' },
      { code: '1206', name_ar: 'ذمم إير بي إن بي', name_en: 'Airbnb Receivable', type: 'ASSET', postable: 1, role: 'CHANNEL_AR_AIRBNB' },
      { code: '1301', name_ar: 'المخزون السلعي والغذائي', name_en: 'Inventory Asset', type: 'ASSET', postable: 1, role: 'INVENTORY' },
      { code: '2000', name_ar: 'الالتزامات', name_en: 'Liabilities', type: 'LIABILITY', postable: 0, role: '' },
      { code: '2101', name_ar: 'ذمم الموردين', name_en: 'Accounts Payable', type: 'LIABILITY', postable: 1, role: 'SUPPLIER_AP' },
      { code: '2110', name_ar: 'عمولات قنوات مستحقة', name_en: 'Channel Commission Payable', type: 'LIABILITY', postable: 1, role: 'CHANNEL_COMMISSION_PAYABLE' },
      { code: '2302', name_ar: 'رواتب مستحقة للموظفين', name_en: 'Salaries Payable', type: 'LIABILITY', postable: 1, role: 'SALARY_PAYABLE' },
      { code: '2201', name_ar: 'ضريبة القيمة المضافة المستحقة', name_en: 'VAT Payable', type: 'LIABILITY', postable: 1, role: 'VAT_PAYABLE' },
      { code: '2202', name_ar: 'رسوم الخدمة المستحقة', name_en: 'Service Charge Payable', type: 'LIABILITY', postable: 1, role: 'SERVICE_PAYABLE' },
      { code: '2203', name_ar: 'ضريبة المدينة المستحقة', name_en: 'City Tax Payable', type: 'LIABILITY', postable: 1, role: 'CITY_TAX_PAYABLE' },
      { code: '2301', name_ar: 'تأمينات وعربون النزلاء', name_en: 'Guest Deposits', type: 'LIABILITY', postable: 1, role: 'GUEST_DEPOSITS' },
      { code: '2304', name_ar: 'أرصدة ائتمانية للضيوف', name_en: 'Guest Credit Balances', type: 'LIABILITY', postable: 1, role: 'GUEST_CREDIT' },
      { code: '3000', name_ar: 'حقوق الملكية', name_en: 'Equity', type: 'EQUITY', postable: 0, role: '' },
      { code: '3101', name_ar: 'رأس المال والأرصدة الافتتاحية', name_en: 'Opening Capital', type: 'EQUITY', postable: 1, role: 'CAPITAL' },
      { code: '3201', name_ar: 'مسحوبات الأرباح', name_en: 'Owner Drawings / Profit Withdrawals', type: 'EQUITY', postable: 1, role: 'OWNER_DRAWINGS' },
      { code: '4000', name_ar: 'الإيرادات', name_en: 'Revenues', type: 'REVENUE', postable: 0, role: '' },
      { code: '4101', name_ar: 'إيرادات الغرف والإقامة', name_en: 'Room Revenue', type: 'REVENUE', postable: 1, role: 'REV_ROOM' },
      { code: '4201', name_ar: 'إيرادات البوفيه والمطعم', name_en: 'F&B Revenue', type: 'REVENUE', postable: 1, role: 'REV_FB' },
      { code: '4301', name_ar: 'إيرادات اللاندري', name_en: 'Laundry Revenue', type: 'REVENUE', postable: 1, role: 'REV_LAUNDRY' },
      { code: '4401', name_ar: 'إيرادات الرحلات والأنشطة', name_en: 'Tours Revenue', type: 'REVENUE', postable: 1, role: 'REV_TOURS' },
      { code: '4901', name_ar: 'إيرادات أخرى ورسوم إلغاء', name_en: 'Other & Cancellation Revenue', type: 'REVENUE', postable: 1, role: 'REV_OTHER' },
      { code: '5000', name_ar: 'المصروفات والتكاليف', name_en: 'Expenses & COGS', type: 'EXPENSE', postable: 0, role: '' },
      { code: '5101', name_ar: 'تكلفة مبيعات البوفيه والمطعم', name_en: 'F&B Cost of Goods Sold', type: 'EXPENSE', postable: 1, role: 'COGS_FB' },
      { code: '5102', name_ar: 'تكاليف اللاندري والرحلات', name_en: 'Laundry & Tours Cost', type: 'EXPENSE', postable: 1, role: 'COGS_SERVICES' },
      { code: '5201', name_ar: 'مصروفات الصيانة والتشغيل', name_en: 'Maintenance & Operations Expense', type: 'EXPENSE', postable: 1, role: 'EXP_MAINTENANCE' },
      { code: '5202', name_ar: 'مصروفات الكهرباء والمياه', name_en: 'Utilities Expense', type: 'EXPENSE', postable: 1, role: 'EXP_UTILITIES' },
      { code: '5203', name_ar: 'مصروفات الإيجار', name_en: 'Rent Expense', type: 'EXPENSE', postable: 1, role: 'EXP_RENT' },
      { code: '5204', name_ar: 'مصروفات الإنترنت والاشتراكات', name_en: 'Internet & Subscriptions Expense', type: 'EXPENSE', postable: 1, role: 'EXP_INTERNET' },
      { code: '5205', name_ar: 'عمولات قنوات الحجز', name_en: 'Channel Commission Expense', type: 'EXPENSE', postable: 1, role: 'EXP_CHANNEL_COMMISSION' },
      { code: '5290', name_ar: 'فروقات تسوية القنوات', name_en: 'Channel Settlement Differences', type: 'EXPENSE', postable: 1, role: 'EXP_CHANNEL_VARIANCE' },
      { code: '5301', name_ar: 'الرواتب والأجور', name_en: 'Payroll Expense', type: 'EXPENSE', postable: 1, role: 'EXP_PAYROLL' },
      { code: '5401', name_ar: 'الهالك والتالف وفروق الجرد', name_en: 'Waste & Inventory Variance', type: 'EXPENSE', postable: 1, role: 'EXP_WASTE' },
      { code: '5901', name_ar: 'خصومات مسموح بها', name_en: 'Allowed Discounts', type: 'EXPENSE', postable: 1, role: 'EXP_DISCOUNT' },
      // GL Track 3 (migration 032 backfills the same rows on existing DBs).
      { code: '4910', name_ar: 'أرباح فروقات صرف العملات', name_en: 'FX Gains', type: 'REVENUE', postable: 1, role: 'FX_GAIN' },
      { code: '5910', name_ar: 'خسائر فروقات صرف العملات', name_en: 'FX Losses', type: 'EXPENSE', postable: 1, role: 'FX_LOSS' },
      { code: '3102', name_ar: 'أرباح محتجزة', name_en: 'Retained Earnings', type: 'EQUITY', postable: 1, role: 'RETAINED_EARNINGS' },
      { code: '4911', name_ar: 'زيادة جرد الخزينة', name_en: 'Cash Count Overage', type: 'REVENUE', postable: 1, role: 'CASH_COUNT_GAIN' },
      { code: '1302', name_ar: 'مصروفات مدفوعة مقدمًا', name_en: 'Prepaid Expenses', type: 'ASSET', postable: 1, role: 'PREPAID_EXPENSES' },
      { code: '1510', name_ar: 'أصول ثابتة — معدات وأثاث', name_en: 'Fixed Assets — Equipment & Furniture', type: 'ASSET', postable: 1, role: 'FIXED_ASSETS' },
      { code: '1511', name_ar: 'مجمع إهلاك الأصول الثابتة', name_en: 'Accumulated Depreciation', type: 'ASSET', postable: 1, role: 'ACCUM_DEPRECIATION' },
      { code: '2303', name_ar: 'مصروفات مستحقة', name_en: 'Accrued Expenses', type: 'LIABILITY', postable: 1, role: 'ACCRUED_EXPENSES' },
      { code: '1999', name_ar: 'حساب وسيط — معلقات', name_en: 'Suspense Account', type: 'ASSET', postable: 1, role: 'SUSPENSE' },
      { code: '5911', name_ar: 'مصروف الإهلاك', name_en: 'Depreciation Expense', type: 'EXPENSE', postable: 1, role: 'EXP_DEPRECIATION' },
      // Shifts (migration 033 backfills the same row on existing DBs).
      { code: '5912', name_ar: 'عجز جرد الخزينة', name_en: 'Cash Count Shortage', type: 'EXPENSE', postable: 1, role: 'CASH_COUNT_SHORTAGE' }
    ];

    const coaIds: Record<string, number> = {};
    for (const acc of coaSeed) {
      const res = await db.prepare(`
        INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, is_postable, system_role)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(propertyId, acc.code, acc.name_ar, acc.name_en, acc.type, acc.postable === 1, acc.role);
      coaIds[acc.code] = Number(res.lastInsertRowid);
    }

    // Expense categories (migration 026 seeds the same rows on an
    // existing DB; the migration runs before the seed on a fresh DB,
    // when no GL accounts exist yet, so the seed does it here).
    const expenseCategoriesSeed: Array<[string, string, string]> = [
      ['OPERATIONS', 'سداد مورد — مشتريات مخزون', '2101'],
      ['BUFFET', 'مشتريات خضار/لحوم', '5101'],
      ['BUFFET', 'غداء من الخارج', '5101'],
      ['BUFFET', 'غاز وأنابيب', '5101'],
      ['BUFFET', 'مستلزمات بوفيه', '5101'],
      ['OPERATIONS', 'صيانة', '5201'],
      ['OPERATIONS', 'كهرباء ومياه', '5202'],
      ['OPERATIONS', 'نظافة', '5201'],
      ['OPERATIONS', 'أدوات ومستلزمات', '5201'],
      ['FIXED', 'إيجار', '5203'],
      ['FIXED', 'مرتبات', '5301'],
      ['FIXED', 'إنترنت', '5204'],
      ['FIXED', 'اشتراكات', '5204']
    ];
    for (const [section, nameAr, glCode] of expenseCategoriesSeed) {
      await db.prepare(
        'INSERT INTO expense_categories (property_id, section, name_ar, gl_account_id) VALUES (?, ?, ?, ?)'
      ).run(propertyId, section, nameAr, coaIds[glCode]);
    }

    // Cost Centers
    const ccSeed = [
      { code: 'CC-ROOMS', name_ar: 'مركز تكلفة الغرف', name_en: 'Rooms Division' },
      { code: 'CC-FB', name_ar: 'مركز تكلفة البوفيه والمطعم', name_en: 'Food & Beverage' },
      { code: 'CC-LAUNDRY', name_ar: 'مركز تكلفة اللاندري', name_en: 'Laundry' },
      { code: 'CC-TOURS', name_ar: 'مركز تكلفة الرحلات', name_en: 'Tours & Activities' },
      { code: 'CC-ADMIN', name_ar: 'الإدارة والصيانة', name_en: 'Admin & Maintenance' }
    ];
    for (const cc of ccSeed) {
      await db.prepare('INSERT INTO cost_centers (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(
        propertyId, cc.code, cc.name_ar, cc.name_en
      );
    }

    // Fiscal Period (current year open)
    const today = formatDateISO();
    const currentYear = today.slice(0, 4);
    await db.prepare(`
      INSERT INTO fiscal_periods (property_id, period_name, start_date, end_date, status)
      VALUES (?, ?, ?, ?, 'OPEN')
    `).run(propertyId, `FY ${currentYear}`, `${currentYear}-01-01`, `${currentYear}-12-31`);

    // Cash Boxes — the 4-box model (migration 024). There are exactly
    // FOUR boxes, and NO separate laundry / bank / wallet / POS boxes:
    // those are containers now, not boxes.
    // - CB-MAIN (الخزينة الرئيسية, ADMIN): the aggregate box. It
    //   holds the full portions of the bank account, InstaPay,
    //   Vodafone Cash and the zero-balance containers, PLUS the MAIN
    //   portion (100,000) of the shared cash — 480,000 in total.
    // - CB-FD (خزينة الاستقبال, FRONT_DESK): front desk AND laundry
    //   (there is no separate laundry box any more) — its only money
    //   is its 18,000 portion of the shared cash.
    // - CB-FB (خزينة البوفيه, FB): 5,000, its portion of the shared
    //   cash (and the shared container's primary box).
    // - CB-TOURS (خزينة الرحلات, TOURS): 0.
    // A box's balance is the sum of its containers' portions
    // (migration 023); the box grand total is 503,000 and no box is
    // a child of another (parent_box_id is NULL for all four).
    const cashBoxes = [
      { code: 'CB-MAIN', name_ar: 'الخزينة الرئيسية', name_en: 'Main Treasury', type: 'CASH', acc: '1101', open: 480000, parent: null as string | null, dept: 'ADMIN', provider: '', shared: 0, links: [['ADMIN', 1]] as Array<[string, number]> },
      { code: 'CB-FD', name_ar: 'خزينة الاستقبال', name_en: 'Front Desk Cash Drawer', type: 'CASH', acc: '1102', open: 18000, parent: 'CB-MAIN', dept: 'FRONT_DESK', provider: '', shared: 0, links: [['FRONT_DESK', 1]] as Array<[string, number]> },
      { code: 'CB-FB', name_ar: 'خزينة البوفيه', name_en: 'Buffet Cash Box', type: 'CASH', acc: '1103', open: 5000, parent: 'CB-MAIN', dept: 'FB', provider: '', shared: 0, links: [['FB', 1]] as Array<[string, number]> },
      { code: 'CB-TOURS', name_ar: 'خزينة الرحلات', name_en: 'Tours Cash Box', type: 'CASH', acc: '1105', open: 0, parent: 'CB-MAIN', dept: 'TOURS', provider: '', shared: 0, links: [['TOURS', 1]] as Array<[string, number]> }
    ];
    const cashBoxIds: Record<string, number> = {};
    for (const cb of cashBoxes) {
      const res = await db.prepare(`
        INSERT INTO cash_boxes (property_id, code, name_ar, name_en, box_type, currency, account_id, opening_balance, current_balance, parent_box_id, department, provider, account_ref, is_shared)
        VALUES (?, ?, ?, ?, ?, 'EGP', ?, ?, ?, ?, ?, ?, '', ?)
      `).run(propertyId, cb.code, cb.name_ar, cb.name_en, cb.type, coaIds[cb.acc], cb.open, cb.open, cb.parent ? cashBoxIds[cb.parent] : null, cb.dept, cb.provider, cb.shared === 1);
      const boxId = Number(res.lastInsertRowid);
      cashBoxIds[cb.code] = boxId;
      for (const [dept, isDefault] of cb.links) {
        await db.prepare('INSERT INTO cash_box_departments (property_id, cash_box_id, department, is_default) VALUES (?, ?, ?, ?)').run(
          propertyId, boxId, dept, isDefault === 1
        );
      }
    }

    // Cash containers — the 9-container catalog (migration 024).
    // Every container is linked to ALL FOUR boxes; each link carries
    // its portion in cash_box_containers.balance, and a container's
    // total is the sum of its portions (migration 023). Only the
    // shared cash pot is split across boxes — every other container
    // sits in full in its primary box (CB-MAIN) and at 0 elsewhere.
    // The old boxes CB-LAUNDRY / CB-BANK / CB-POS / CB-INSTAPAY /
    // CB-VODACASH and the old container CNT-CB-MAIN are NOT created:
    // the bank, InstaPay, Vodafone Cash and card clearing are
    // containers now, and the old CNT-CB-MAIN 100,000 is the MAIN
    // portion of the shared cash container. is_mirror is 0 for all:
    // the mirror rule is retired post-023 — a container keeps its
    // own stored balance (= sum of its portions).
    // Portions (MAIN / FD / FB / TOURS):
    //   CNT-CB-FB       shared cash  100,000 / 18,000 / 5,000 / 0  = 123,000
    //   CNT-CB-BANK     bank         350,000 / 0 / 0 / 0           = 350,000
    //   CNT-CB-INSTAPAY InstaPay      20,000 / 0 / 0 / 0           =  20,000
    //   CNT-CB-VODACASH Vodafone      10,000 / 0 / 0 / 0           =  10,000
    //   CNT-CB-POS      card clearing      0 / 0 / 0 / 0           =       0
    //   CNT-FAWRY       Fawry              0 / 0 / 0 / 0           =       0
    //   CNT-USD-CASH    USD cash           0 / 0 / 0 / 0           =       0
    //   CNT-EUR-CASH    EUR cash           0 / 0 / 0 / 0           =       0
    //   CNT-USD-BANK    USD bank           0 / 0 / 0 / 0           =       0
    //   Grand total = 503,000.
    const ALL_BOX_CODES = ['CB-MAIN', 'CB-FD', 'CB-FB', 'CB-TOURS'];
    const containersSeed: Array<{
      code: string; name_ar: string; name_en: string; kind: string; currency: string;
      acc: string; primary: string; provider: string; shared: number; active?: number;
      portions: Record<string, number>;
    }> = [
      { code: 'CNT-CB-FB', name_ar: 'نقدي مصري', name_en: 'Egyptian Cash', kind: 'CASH', currency: 'EGP', acc: '1103', primary: 'CB-FB', provider: '', shared: 1, portions: { 'CB-MAIN': 100000, 'CB-FD': 18000, 'CB-FB': 5000, 'CB-TOURS': 0 } },
      { code: 'CNT-CB-BANK', name_ar: 'إنستاباي / تحويل بنكي', name_en: 'InstaPay / Bank Transfer', kind: 'BANK', currency: 'EGP', acc: '1110', primary: 'CB-MAIN', provider: '', shared: 0, portions: { 'CB-MAIN': 370000, 'CB-FD': 0, 'CB-FB': 0, 'CB-TOURS': 0 } },
      { code: 'CNT-CB-INSTAPAY', name_ar: 'محفظة إنستا باي', name_en: 'InstaPay Wallet', kind: 'INSTAPAY', currency: 'EGP', acc: '1111', primary: 'CB-MAIN', provider: 'INSTAPAY', shared: 0, active: 0, portions: { 'CB-MAIN': 0, 'CB-FD': 0, 'CB-FB': 0, 'CB-TOURS': 0 } },
      { code: 'CNT-CB-VODACASH', name_ar: 'محفظة اتصالات كاش', name_en: 'Etisalat Cash Wallet', kind: 'WALLET', currency: 'EGP', acc: '1112', primary: 'CB-MAIN', provider: 'ETISALAT_CASH', shared: 0, portions: { 'CB-MAIN': 10000, 'CB-FD': 0, 'CB-FB': 0, 'CB-TOURS': 0 } },
      { code: 'CNT-CB-POS', name_ar: 'حساب تسوية البطاقات', name_en: 'Card Terminal Clearing', kind: 'OTHER', currency: 'EGP', acc: '1120', primary: 'CB-MAIN', provider: '', shared: 0, portions: { 'CB-MAIN': 0, 'CB-FD': 0, 'CB-FB': 0, 'CB-TOURS': 0 } },
      { code: 'CNT-FAWRY', name_ar: 'ماكينة فوري', name_en: 'Fawry Machine', kind: 'FAWRY', currency: 'EGP', acc: '1113', primary: 'CB-MAIN', provider: 'FAWRY', shared: 0, portions: { 'CB-MAIN': 0, 'CB-FD': 0, 'CB-FB': 0, 'CB-TOURS': 0 } },
      { code: 'CNT-USD-CASH', name_ar: 'دولار نقدي', name_en: 'USD Cash', kind: 'CASH', currency: 'USD', acc: '1121', primary: 'CB-MAIN', provider: '', shared: 0, portions: { 'CB-MAIN': 0, 'CB-FD': 0, 'CB-FB': 0, 'CB-TOURS': 0 } },
      { code: 'CNT-EUR-CASH', name_ar: 'يورو نقدي', name_en: 'EUR Cash', kind: 'CASH', currency: 'EUR', acc: '1122', primary: 'CB-MAIN', provider: '', shared: 0, active: 0, portions: { 'CB-MAIN': 0, 'CB-FD': 0, 'CB-FB': 0, 'CB-TOURS': 0 } },
      { code: 'CNT-USD-BANK', name_ar: 'حساب بوكينج الدولاري', name_en: 'Booking USD Account', kind: 'BANK', currency: 'USD', acc: '1123', primary: 'CB-MAIN', provider: '', shared: 0, portions: { 'CB-MAIN': 0, 'CB-FD': 0, 'CB-FB': 0, 'CB-TOURS': 0 } }
    ];
    for (const cnt of containersSeed) {
      const total = ALL_BOX_CODES.reduce((s, code) => s + (cnt.portions[code] || 0), 0);
      const res = await db.prepare(`
        INSERT INTO cash_containers (property_id, code, name_ar, name_en, kind, currency, account_id, opening_balance, current_balance, primary_box_id, provider, account_ref, is_shared, is_mirror, is_active)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, false, ?)
      `).run(
        propertyId, cnt.code, cnt.name_ar, cnt.name_en, cnt.kind, cnt.currency,
        coaIds[cnt.acc], total, total, cashBoxIds[cnt.primary], cnt.provider, cnt.shared === 1, cnt.active !== 0
      );
      const containerId = Number(res.lastInsertRowid);
      // One link per box (all four), carrying that box's portion,
      // and one OPENING movement per box with money in it, so the
      // portions are derivable from history alone (migration 023
      // pattern — no merge journal exists on a fresh seed).
      let running = 0;
      for (const boxCode of ALL_BOX_CODES) {
        const portion = cnt.portions[boxCode] || 0;
        await db.prepare('INSERT INTO cash_box_containers (property_id, cash_box_id, container_id, balance) VALUES (?, ?, ?, ?)').run(propertyId, cashBoxIds[boxCode], containerId, portion);
        if (portion <= 0) continue;
        running += portion;
        await db.prepare(`
          INSERT INTO cash_container_transactions (property_id, container_id, cash_box_id, tx_type, amount, signed_amount, balance_after, currency, description)
          VALUES (?, ?, ?, 'OPENING', ?, ?, ?, ?, ?)
        `).run(propertyId, containerId, cashBoxIds[boxCode], portion, portion, running, cnt.currency, `رصيد افتتاحي — حاوية ${cnt.name_ar} (${cnt.code}) — حصة ${boxCode}`);
      }
    }

    // Opening Capital Journal Entry (balanced!) — 503,000, debited
    // to the CONTAINERS' GL accounts: shared cash 123,000 (1103 —
    // MAIN 100,000 + FD 18,000 + FB 5,000; the old CNT-CB-MAIN
    // 100,000 now lives inside this container) + bank 350,000
    // (1110) + InstaPay 20,000 (1111) + Vodafone Cash 10,000
    // (1112). No 1101 line: CB-MAIN's 100,000 cash is the shared
    // container's MAIN portion, not a separate balance.
    const openTotal = 123000 + 350000 + 20000 + 10000;
    const jeOpen = await db.prepare(`
      INSERT INTO journal_entries (
        property_id, entry_number, entry_date, source_module, reference_number, description,
        status, total_debit, total_credit, created_by, approved_by
      ) VALUES (?, 'JE-OPEN-001', ?, 'ACCOUNTING', 'OPENING', 'قيد الأرصدة الافتتاحية للخزائن والبنوك', 'POSTED', ?, ?, ?, ?)
    `).run(propertyId, `${currentYear}-01-01`, openTotal, openTotal, userIds.admin, userIds.acc_manager);
    const jeOpenId = Number(jeOpen.lastInsertRowid);
    await db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, 0, ?)').run(jeOpenId, coaIds['1103'], 123000, 'رصيد افتتاحي نقدي مصري (رئيسية 100,000 + استقبال 18,000 + بوفيه 5,000)');
    await db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, 0, ?)').run(jeOpenId, coaIds['1110'], 370000, 'رصيد افتتاحي إنستاباي / تحويل بنكي');
    await db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, 0, ?)').run(jeOpenId, coaIds['1112'], 10000, 'رصيد افتتاحي محفظة اتصالات كاش');
    await db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, 0, ?, ?)').run(jeOpenId, coaIds['3101'], openTotal, 'رأس المال الافتتاحي');

    // Approval Rules
    const rules = [
      { op: 'PAYMENT_RECEIPT', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'EXPENSE_PAYMENT', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'CURRENCY_EXCHANGE', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'REFUND', min: 0, max: null, levels: 2, r1: 'FRONT_DESK_MANAGER', r2: 'ACCOUNTING_MANAGER', sod: 1 },
      { op: 'EXCEPTIONAL_DISCOUNT', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'INVOICE_VOID', min: 0, max: null, levels: 1, r1: 'ACCOUNTING_MANAGER', r2: null, sod: 1 },
      { op: 'RATE_OVERRIDE', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'CASH_ADJUSTMENT', min: 0, max: null, levels: 1, r1: 'ACCOUNTING_MANAGER', r2: null, sod: 1 },
      { op: 'INVENTORY_ADJUSTMENT', min: 0, max: null, levels: 1, r1: 'ACCOUNTING_MANAGER', r2: null, sod: 1 },
      { op: 'BOOKING_CANCEL_FEE', min: 0, max: null, levels: 1, r1: 'FRONT_DESK_MANAGER', r2: null, sod: 1 },
      { op: 'SALARY_ADVANCE', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'PAYROLL_RUN', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'LEAVE_REQUEST', min: 0, max: null, levels: 1, r1: 'FRONT_DESK_MANAGER', r2: null, sod: 1 }
    ];
    for (const r of rules) {
      await db.prepare(`
        INSERT INTO approval_rules (
          property_id, operation_type, min_amount, max_amount, required_levels,
          approver_role_code, second_approver_role_code, require_sod
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(propertyId, r.op, r.min, r.max, r.levels, r.r1, r.r2, r.sod === 1);
    }

    // 5. Buildings, Floors, Room Types, Rooms
    const b1 = Number((await db.prepare('INSERT INTO buildings (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(propertyId, 'MAIN', 'المبنى الرئيسي', 'Main Tower')).lastInsertRowid);
    const b2 = Number((await db.prepare('INSERT INTO buildings (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(propertyId, 'NILE', 'جناح النيل', 'Nile Wing')).lastInsertRowid);

    const f1 = Number((await db.prepare('INSERT INTO floors (property_id, building_id, floor_number, name_ar, name_en) VALUES (?, ?, 1, ?, ?)').run(propertyId, b1, 'الدور الأول', '1st Floor')).lastInsertRowid);
    const f2 = Number((await db.prepare('INSERT INTO floors (property_id, building_id, floor_number, name_ar, name_en) VALUES (?, ?, 2, ?, ?)').run(propertyId, b1, 'الدور الثاني', '2nd Floor')).lastInsertRowid);
    const f3 = Number((await db.prepare('INSERT INTO floors (property_id, building_id, floor_number, name_ar, name_en) VALUES (?, ?, 1, ?, ?)').run(propertyId, b2, 'الدور الأرضي - نيل', 'Nile Ground')).lastInsertRowid);

    const rtStd = Number((await db.prepare(`
      INSERT INTO room_types (property_id, code, name_ar, name_en, base_rate, max_adults, max_children, amenities_json, description_ar, description_en)
      VALUES (?, 'STD', 'غرفة قياسية', 'Standard Room', 1800, 2, 1, '["WiFi","AC","TV","MiniBar"]', 'غرفة مريحة مطلة على الحديقة', 'Comfortable garden view room')
    `).run(propertyId)).lastInsertRowid);
    const rtDlx = Number((await db.prepare(`
      INSERT INTO room_types (property_id, code, name_ar, name_en, base_rate, max_adults, max_children, amenities_json, description_ar, description_en)
      VALUES (?, 'DLX', 'غرفة ديلوكس مطلة على النيل', 'Deluxe Nile View', 2600, 2, 2, '["WiFi","AC","SmartTV","Balcony","Safe","CoffeeMaker"]', 'غرفة واسعة بإطلالة مباشرة على النيل', 'Spacious room with Nile view balcony')
    `).run(propertyId)).lastInsertRowid);
    const rtSuite = Number((await db.prepare(`
      INSERT INTO room_types (property_id, code, name_ar, name_en, base_rate, max_adults, max_children, amenities_json, description_ar, description_en)
      VALUES (?, 'SUITE', 'جناح ملكي', 'Royal Suite', 4800, 4, 2, '["WiFi","AC","SmartTV","Balcony","Jacuzzi","LivingRoom","Butler"]', 'جناح فاخر بصالة معيشة وجاكوزي', 'Luxury suite with living area and jacuzzi')
    `).run(propertyId)).lastInsertRowid);

    const roomsSeed = [
      { b: b1, f: f1, rt: rtStd, num: '101', status: 'OCCUPIED' },
      { b: b1, f: f1, rt: rtStd, num: '102', status: 'AVAILABLE' },
      { b: b1, f: f1, rt: rtStd, num: '103', status: 'DIRTY' },
      { b: b1, f: f1, rt: rtDlx, num: '104', status: 'AVAILABLE' },
      { b: b1, f: f2, rt: rtDlx, num: '201', status: 'OCCUPIED' },
      { b: b1, f: f2, rt: rtDlx, num: '202', status: 'RESERVED' },
      { b: b1, f: f2, rt: rtDlx, num: '203', status: 'AVAILABLE' },
      { b: b1, f: f2, rt: rtSuite, num: '204', status: 'CLEANING' },
      { b: b2, f: f3, rt: rtDlx, num: '301', status: 'AVAILABLE' },
      { b: b2, f: f3, rt: rtDlx, num: '302', status: 'MAINTENANCE' },
      { b: b2, f: f3, rt: rtSuite, num: '303', status: 'AVAILABLE' },
      { b: b2, f: f3, rt: rtSuite, num: '304', status: 'AVAILABLE' }
    ];
    const roomIds: Record<string, number> = {};
    for (const r of roomsSeed) {
      // hk_status (migration 029) mirrors the occupancy status at seed
      // time: DIRTY/CLEANING rooms are dirty, MAINTENANCE rooms are dirty
      // until fixed, everything else starts clean.
      const hkStatus = r.status === 'CLEANING' ? 'CLEANING' : r.status === 'DIRTY' || r.status === 'MAINTENANCE' ? 'DIRTY' : 'CLEAN';
      const res = await db.prepare(`
        INSERT INTO rooms (property_id, building_id, floor_id, room_type_id, room_number, status, hk_status, amenities_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, '["WiFi","AC","TV"]')
      `).run(propertyId, r.b, r.f, r.rt, r.num, r.status, hkStatus);
      roomIds[r.num] = Number(res.lastInsertRowid);
    }

    // Composite suite example (migration 008): 3 rooms, each with its own
    // price, and the whole suite with its own price. Every room has an
    // EXTERNAL bathroom (outside the room). Whole suite 3,000 < sum of
    // rooms 3,700, so booking the suite as one unit is cheaper.
    // Rule: a room is bookable if that room is free; the whole suite is
    // bookable ONLY when all 3 rooms are free for the dates.
    const suiteRoomIds: number[] = [];
    const suiteRoomsSeed = [
      { rt: rtStd, num: '401', rate: 1000 },
      { rt: rtDlx, num: '402', rate: 1200 },
      { rt: rtDlx, num: '403', rate: 1500 }
    ];
    for (const r of suiteRoomsSeed) {
      const res = await db.prepare(`
        INSERT INTO rooms (property_id, building_id, floor_id, room_type_id, room_number, status, amenities_json, base_rate_override, bathroom_type)
        VALUES (?, ?, ?, ?, ?, 'AVAILABLE', '["WiFi","AC","TV"]', ?, 'EXTERNAL')
      `).run(propertyId, b1, f2, r.rt, r.num, r.rate);
      const rid = Number(res.lastInsertRowid);
      roomIds[r.num] = rid;
      suiteRoomIds.push(rid);
    }
    const suiteId = Number((await db.prepare(`
      INSERT INTO suites (property_id, code, name_ar, name_en, building_id, floor_id, whole_rate, max_adults, max_children, description_ar, description_en)
      VALUES (?, 'SUITE-FAM', 'السويت العائلي', 'Family Suite', ?, ?, 3000, 6, 4, 'سويت من 3 غرف بحمام خارجي — يباع كاملاً أو غرفة غرفة', '3-room suite with external bathroom — bookable as a whole or room by room')
    `).run(propertyId, b1, f2)).lastInsertRowid);
    for (const [idx, rid] of suiteRoomIds.entries()) {
      await db.prepare('INSERT INTO suite_rooms (property_id, suite_id, room_id, sort_order) VALUES (?, ?, ?, ?)')
        .run(propertyId, suiteId, rid, idx);
    }

    // Booking Sources & Corporate Accounts & Rate Plans
    const srcDirect = Number((await db.prepare('INSERT INTO booking_sources (property_id, code, name_ar, name_en, commission_rate) VALUES (?, ?, ?, ?, 0)').run(propertyId, 'DIRECT', 'حجز مباشر', 'Direct Walk-in / Phone')).lastInsertRowid);
    const srcBookingCom = Number((await db.prepare('INSERT INTO booking_sources (property_id, code, name_ar, name_en, commission_rate) VALUES (?, ?, ?, ?, 15)').run(propertyId, 'BOOKING_COM', 'بوكينج دوت كوم', 'Booking.com')).lastInsertRowid);
    const srcAirbnb = Number((await db.prepare('INSERT INTO booking_sources (property_id, code, name_ar, name_en, commission_rate) VALUES (?, ?, ?, ?, 3)').run(propertyId, 'AIRBNB', 'إير بي إن بي', 'Airbnb')).lastInsertRowid);
    await db.prepare('INSERT INTO booking_sources (property_id, code, name_ar, name_en, commission_rate) VALUES (?, ?, ?, ?, 10)').run(propertyId, 'CORPORATE', 'تعاقد شركات', 'Corporate Contract');

    // Channels (migration 028): Booking.com monthly settlement at the
    // contract commission rate, Airbnb per-reservation at the host fee.
    // Rates are settings — 15% / 3% are the worked-example starting
    // values from the channel-sync design, editable in Settings.
    await db.prepare(
      `INSERT INTO channels (property_id, code, name_ar, name_en, commission_rate, settlement_mode, default_collection_mode, booking_source_id)
       VALUES (?, 'BOOKING_COM', 'بوكينج دوت كوم', 'Booking.com', 15, 'MONTHLY', 'CHANNEL_COLLECTED', ?)`
    ).run(propertyId, srcBookingCom);
    await db.prepare(
      `INSERT INTO channels (property_id, code, name_ar, name_en, commission_rate, settlement_mode, default_collection_mode, booking_source_id)
       VALUES (?, 'AIRBNB', 'إير بي إن بي', 'Airbnb', 3, 'PER_RESERVATION', 'CHANNEL_COLLECTED', ?)`
    ).run(propertyId, srcAirbnb);

    const corp1 = Number((await db.prepare(`
      INSERT INTO corporate_accounts (property_id, code, name, contact_person, phone, email, credit_limit, discount_percent)
      VALUES (?, 'CORP-NILE', 'شركة النيل للسياحة والأعمال', 'أ. طارق فهمي', '+201001112233', 'corp@niletravel.example', 150000, 10)
    `).run(propertyId)).lastInsertRowid);

    const rpBB = Number((await db.prepare(`
      INSERT INTO rate_plans (property_id, code, name_ar, name_en, meal_plan, multiplier)
      VALUES (?, 'BAR-BB', 'السعر القياسي بالإفطار', 'Best Available Rate - B&B', 'BB', 1.0)
    `).run(propertyId)).lastInsertRowid);
    await db.prepare(`
      INSERT INTO rate_plans (property_id, code, name_ar, name_en, meal_plan, multiplier)
      VALUES (?, 'HB-SEASON', 'نصف إقامة موسمي', 'Half Board Seasonal', 'HB', 1.2)
    `).run(propertyId);
    await db.prepare(`
      INSERT INTO rate_plans (property_id, code, name_ar, name_en, meal_plan, corporate_account_id, multiplier)
      VALUES (?, 'CORP-10', 'سعر تعاقد الشركات (خصم 10%)', 'Corporate Rate 10% Off', 'BB', ?, 0.9)
    `).run(propertyId, corp1);

    // 6. Warehouses, Items, Suppliers
    const whMain = Number((await db.prepare('INSERT INTO warehouses (property_id, code, name_ar, name_en, department) VALUES (?, ?, ?, ?, ?)').run(propertyId, 'WH-MAIN', 'المخزن الرئيسي', 'Main Store', 'GENERAL')).lastInsertRowid);
    const whFB = Number((await db.prepare('INSERT INTO warehouses (property_id, code, name_ar, name_en, department) VALUES (?, ?, ?, ?, ?)').run(propertyId, 'WH-FB', 'مخزن المطبخ والبوفيه', 'Kitchen & Buffet Store', 'FB')).lastInsertRowid);
    const whFridge = Number((await db.prepare('INSERT INTO warehouses (property_id, code, name_ar, name_en, department) VALUES (?, ?, ?, ?, ?)').run(propertyId, 'WH-FRIDGE', 'ثلاجة البوفيه', 'Buffet Fridge', 'FB')).lastInsertRowid);
    void whFridge;
    const whMaint = Number((await db.prepare('INSERT INTO warehouses (property_id, code, name_ar, name_en, department) VALUES (?, ?, ?, ?, ?)').run(propertyId, 'WH-MAINT', 'مخزن الصيانة وقطع الغيار', 'Maintenance Store', 'MAINTENANCE')).lastInsertRowid);

    const catFood = Number((await db.prepare('INSERT INTO item_categories (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(propertyId, 'FOOD', 'مواد غذائية', 'Food Supplies')).lastInsertRowid);
    const catBev = Number((await db.prepare('INSERT INTO item_categories (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(propertyId, 'BEV', 'مشروبات وقهوة', 'Beverages')).lastInsertRowid);
    const catParts = Number((await db.prepare('INSERT INTO item_categories (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(propertyId, 'PARTS', 'قطع غيار ومستلزمات', 'Spare Parts')).lastInsertRowid);

    const itemsSeed = [
      { sku: 'FOOD-CHICK', bc: '6221001', ar: 'صدور دجاج طازجة', en: 'Fresh Chicken Breast', cat: catFood, uom: 'KG', reorder: 10, cost: 160, wh: whFB, qty: 45 },
      { sku: 'FOOD-RICE', bc: '6221002', ar: 'أرز بسمتي فاخر', en: 'Basmati Rice', cat: catFood, uom: 'KG', reorder: 15, cost: 75, wh: whFB, qty: 80 },
      { sku: 'BEV-COFFEE', bc: '6221003', ar: 'حبوب قهوة إسبريسو', en: 'Espresso Coffee Beans', cat: catBev, uom: 'KG', reorder: 5, cost: 520, wh: whFB, qty: 18 },
      { sku: 'BEV-JUICE', bc: '6221004', ar: 'عصير مانجو طبيعي', en: 'Natural Mango Juice', cat: catBev, uom: 'LITER', reorder: 12, cost: 45, wh: whFB, qty: 40 },
      { sku: 'PART-VALVE', bc: '6221005', ar: 'محبس مياه نحاس 1/2 بوصة', en: 'Brass Water Valve 1/2"', cat: catParts, uom: 'UNIT', reorder: 4, cost: 180, wh: whMaint, qty: 12 },
      { sku: 'HK-TOWEL', bc: '6221006', ar: 'مناشف قطن فندقية', en: 'Hotel Cotton Towels', cat: catParts, uom: 'UNIT', reorder: 20, cost: 220, wh: whMain, qty: 65 },
      // Buffet raw materials (migration 012): tea, milk powder, sugar, tea bags.
      { sku: 'TEA-BLACK', bc: '6221007', ar: 'شاي أسود', en: 'Black Tea', cat: catBev, uom: 'GRAM', reorder: 500, cost: 0.4, wh: whFB, qty: 1400 },
      { sku: 'MILK-POWDER', bc: '6221008', ar: 'لبن بودرة', en: 'Milk Powder', cat: catBev, uom: 'GRAM', reorder: 500, cost: 0.9, wh: whFB, qty: 2500 },
      { sku: 'SUGAR', bc: '6221009', ar: 'سكر', en: 'Sugar', cat: catFood, uom: 'GRAM', reorder: 1000, cost: 0.05, wh: whFB, qty: 9200 },
      { sku: 'TEA-BAG', bc: '6221010', ar: 'أكياس شاي', en: 'Tea Bags', cat: catBev, uom: 'UNIT', reorder: 20, cost: 2, wh: whFB, qty: 200 },
      // Breakfast dry items (bought by carton; bread day by day, small qty).
      { sku: 'CHEESE-NESTO', bc: '6221011', ar: 'جبنة نستو', en: 'Nesto Cheese', cat: catFood, uom: 'UNIT', reorder: 24, cost: 8, wh: whFB, qty: 120, packSize: 24, packUnit: 'كرتونة' },
      { sku: 'JUICE-BOX', bc: '6221012', ar: 'عصير علبة', en: 'Juice Box', cat: catBev, uom: 'UNIT', reorder: 12, cost: 12, wh: whFB, qty: 100, packSize: 12, packUnit: 'كرتونة' },
      { sku: 'PATTY', bc: '6221013', ar: 'باتيه', en: 'Patty', cat: catFood, uom: 'UNIT', reorder: 12, cost: 10, wh: whFB, qty: 80, packSize: 12, packUnit: 'كرتونة' },
      { sku: 'FINO', bc: '6221014', ar: 'عيش فينو', en: 'Fino Bread', cat: catFood, uom: 'UNIT', reorder: 10, cost: 3, wh: whFB, qty: 50, packSize: 10, packUnit: 'كيس' },
      { sku: 'JAM', bc: '6221015', ar: 'مربى', en: 'Jam', cat: catFood, uom: 'UNIT', reorder: 12, cost: 5, wh: whFB, qty: 60, packSize: 12, packUnit: 'كرتونة' },
      // Cans: bought in packs of 24, tracked in cans, split fridge/storage.
      { sku: 'CAN-SODA', bc: '6221016', ar: 'كانز مشروب غازي', en: 'Soda Can', cat: catBev, uom: 'UNIT', reorder: 24, cost: 15, wh: whFB, qty: 0, packSize: 24, packUnit: 'باكيت' }
    ];
    const itemIds: Record<string, number> = {};
    for (const it of itemsSeed) {
      const res = await db.prepare(`
        INSERT INTO inventory_items (property_id, sku, barcode, name_ar, name_en, category_id, uom, reorder_level, avg_cost, pack_size, pack_unit)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(propertyId, it.sku, it.bc, it.ar, it.en, it.cat, it.uom, it.reorder, it.cost, (it as { packSize?: number }).packSize || 1, (it as { packUnit?: string }).packUnit || '');
      const iid = Number(res.lastInsertRowid);
      itemIds[it.sku] = iid;
      await db.prepare(`
        INSERT INTO stock_balances (property_id, warehouse_id, item_id, quantity, avg_cost)
        VALUES (?, ?, ?, ?, ?)
      `).run(propertyId, it.wh, iid, it.qty, it.cost);
    }

    await db.prepare(`
      INSERT INTO suppliers (property_id, code, name, contact_person, phone, email, tax_number)
      VALUES (?, 'SUP-DELTA', 'شركة الدلتا للتوريدات الفندقية', 'م. سمير جلال', '+201022334455', 'sales@deltasupply.example', '302-991-441')
    `).run(propertyId);
    const supTours = Number((await db.prepare(`
      INSERT INTO suppliers (property_id, code, name, contact_person, phone, email, tax_number)
      VALUES (?, 'SUP-HORUS', 'حورس للسياحة والرحلات', 'أ. وائل عزت', '+201155667788', 'ops@horustours.example', '409-120-771')
    `).run(propertyId)).lastInsertRowid);

    // 7. F&B Menu & Recipes
    const mcMain = Number((await db.prepare('INSERT INTO menu_categories (property_id, name_ar, name_en, sort_order) VALUES (?, ?, ?, 1)').run(propertyId, 'الأطباق الرئيسية والبوفيه', 'Main Dishes & Buffet')).lastInsertRowid);
    const mcDrinks = Number((await db.prepare('INSERT INTO menu_categories (property_id, name_ar, name_en, sort_order) VALUES (?, ?, ?, 2)').run(propertyId, 'المشروبات والقهوة', 'Drinks & Coffee')).lastInsertRowid);

    const miGrill = Number((await db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-GRILL', 'وجبة دجاج مشوي مع أرز بسمتي', 'Grilled Chicken with Basmati Rice', 'LUNCH', 290, 62.5, ?, 'RECIPE')
    `).run(propertyId, mcMain, whFB)).lastInsertRowid);
    await db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 0.25)').run(miGrill, itemIds['FOOD-CHICK']);
    await db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 0.30)').run(miGrill, itemIds['FOOD-RICE']);

    const miEspresso = Number((await db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-ESP', 'إسبريسو دبل', 'Double Espresso', 'DRINKS', 75, 10.4, ?, 'RECIPE')
    `).run(propertyId, mcDrinks, whFB)).lastInsertRowid);
    await db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 0.02)').run(miEspresso, itemIds['BEV-COFFEE']);

    const miMango = Number((await db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-MANGO', 'عصير مانجو طازج', 'Fresh Mango Juice', 'DRINKS', 85, 13.5, ?, 'RECIPE')
    `).run(propertyId, mcDrinks, whFB)).lastInsertRowid);
    await db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 0.30)').run(miMango, itemIds['BEV-JUICE']);

    // بن — the coffee from the Sof POS screenshot (4 × 60 = 240, cost 50 each).
    // No recipe: cost comes from cost_price (50 × qty), profit = sale − cost.
    await db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-COFFEE', 'بن', 'Coffee (بن)', 'DRINKS', 60, 50, ?, 'NON_STOCK')
    `).run(propertyId, mcDrinks, whFB);

    await db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-BUFFET-BF', 'بوفيه إفطار إضافي', 'Extra Breakfast Buffet', 'BREAKFAST', 350, 110, ?, 'NON_STOCK')
    `).run(propertyId, mcMain, whFB);

    // شاي حليب (RECIPE, sale 25): شاي أسود 5 جرام (2.00) + لبن بودرة
    // 15 جرام (13.50) + سكر 10 جرام (0.50) = تكلفة 16.00، ربح 9.00.
    const miTeaMilk = Number((await db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-TEA-MILK', 'شاي حليب', 'Tea with Milk', 'DRINKS', 25, 16, ?, 'RECIPE')
    `).run(propertyId, mcDrinks, whFB)).lastInsertRowid);
    await db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 5)').run(miTeaMilk, itemIds['TEA-BLACK']);
    await db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 15)').run(miTeaMilk, itemIds['MILK-POWDER']);
    await db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 10)').run(miTeaMilk, itemIds['SUGAR']);

    // شاي أسود فتلة (STOCK, sale 5): 1 × كيس شاي = تكلفة 2.00، ربح 3.00.
    await db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type, inventory_item_id, stock_qty_per_sale)
      VALUES (?, ?, 'FB-TEA-BAG', 'شاي أسود فتلة', 'Black Tea Bag', 'DRINKS', 5, 2, ?, 'STOCK', ?, 1)
    `).run(propertyId, mcDrinks, whFB, itemIds['TEA-BAG']);

    // علبة إفطار (RECIPE bundle, sale 60): نستو 8 + عصير 12 + باتيه 10
    // + فينو 3 + مربى 5 = تكلفة 38.00، ربح 22.00. بيعها يخصم كل المكونات.
    const miBfBox = Number((await db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-BF-BOX', 'علبة إفطار', 'Breakfast Box', 'BREAKFAST', 60, 38, ?, 'RECIPE')
    `).run(propertyId, mcMain, whFB)).lastInsertRowid);
    await db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(miBfBox, itemIds['CHEESE-NESTO']);
    await db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(miBfBox, itemIds['JUICE-BOX']);
    await db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(miBfBox, itemIds['PATTY']);
    await db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(miBfBox, itemIds['FINO']);
    await db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(miBfBox, itemIds['JAM']);

    // وجبة لحم من مطعم خارجي (NON_STOCK, sale 220, cost 170, profit 50):
    // لا خصم مخزني؛ الـ 170 تُدفع للمطعم من الخزينة كمشتريات خارجية.
    await db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-LUNCH-MEAT', 'وجبة لحم (من مطعم خارجي)', 'Meat Meal (outside restaurant)', 'LUNCH', 220, 170, ?, 'NON_STOCK')
    `).run(propertyId, mcMain, whFB);

    // 8. Laundry Services
    await db.prepare(`INSERT INTO laundry_services (property_id, code, name_ar, name_en, price, cost_estimate) VALUES (?, 'LND-SHIRT', 'غسيل وكوي قميص', 'Shirt Wash & Iron', 65, 15)`).run(propertyId);
    await db.prepare(`INSERT INTO laundry_services (property_id, code, name_ar, name_en, price, cost_estimate) VALUES (?, 'LND-SUIT', 'تنظيف جاف بدلة كاملة', 'Full Suit Dry Clean', 220, 55)`).run(propertyId);
    await db.prepare(`INSERT INTO laundry_services (property_id, code, name_ar, name_en, price, cost_estimate) VALUES (?, 'LND-DRESS', 'غسيل وكوي فستان', 'Dress Wash & Press', 180, 45)`).run(propertyId);

    // 9. Tours
    await db.prepare(`
      INSERT INTO tours (property_id, code, name_ar, name_en, supplier_id, guide_name, transport_info, capacity, adult_price, child_price, cost_per_person, commission_percent)
      VALUES (?, 'TOUR-PYRAMIDS', 'رحلة الأهرامات والمتحف المصري', 'Pyramids & Egyptian Museum Tour', ?, 'أ. حسام رشوان', 'حافلة سياحية مكيفة #A12', 24, 1450, 750, 850, 12)
    `).run(propertyId, supTours);
    await db.prepare(`
      INSERT INTO tours (property_id, code, name_ar, name_en, supplier_id, guide_name, transport_info, capacity, adult_price, child_price, cost_per_person, commission_percent)
      VALUES (?, 'TOUR-NILE-CRUISE', 'رحلة عشاء نيلية فاخرة', 'Luxury Nile Dinner Cruise', ?, 'أ. نيفين كمال', 'مركب فرعوني VIP', 40, 1100, 600, 620, 15)
    `).run(propertyId, supTours);

    // 10. Synthetic Guests & Active Reservations (Today + Upcoming)
    const g1 = Number((await db.prepare(`
      INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, date_of_birth, phone, email, vip_level, created_by)
      VALUES (?, 'GST-1001', 'Khaled Mansour El-Sayed', 'خالد منصور السيد', 'NATIONAL_ID', '29005140102345', 'Egyptian', '1990-05-14', '+201009998877', 'khaled.m@example.com', 'VIP', ?)
    `).run(propertyId, userIds.reception)).lastInsertRowid);

    const g2 = Number((await db.prepare(`
      INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, date_of_birth, phone, email, vip_level, created_by)
      VALUES (?, 'GST-1002', 'Elena Rostova', 'إيلينا روستوفا', 'PASSPORT', 'P77889921', 'Russian', '1988-09-22', '+79165550199', 'elena.r@example.com', 'STANDARD', ?)
    `).run(propertyId, userIds.reception)).lastInsertRowid);

    const g3 = Number((await db.prepare(`
      INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, date_of_birth, phone, email, company_id, vip_level, created_by)
      VALUES (?, 'GST-1003', 'Tarek Abdelrahman', 'طارق عبد الرحمن', 'NATIONAL_ID', '28511020104411', 'Egyptian', '1985-11-02', '+201223334455', 'tarek.a@example.com', ?, 'GOLD', ?)
    `).run(propertyId, corp1, userIds.reception)).lastInsertRowid);

    const yesterday = addDaysISO(today, -1);
    const tomorrow = addDaysISO(today, 1);
    const in3Days = addDaysISO(today, 3);

    // Checked-in booking in 101 & 201
    const bk1 = Number((await db.prepare(`
      INSERT INTO bookings (property_id, booking_number, primary_guest_id, booking_source_id, rate_plan_id, status, currency, created_by)
      VALUES (?, 'BK-2026-0001', ?, ?, ?, 'CHECKED_IN', 'EGP', ?)
    `).run(propertyId, g1, srcDirect, rpBB, userIds.reception)).lastInsertRowid);

    const stay1 = Number((await db.prepare(`
      INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan, check_in_date, check_out_date, actual_check_in_at, adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount, status)
      VALUES (?, ?, 'ST-2026-0001-1', ?, ?, ?, 'BB', ?, ?, now() - interval '1 day', 2, 1800, 5400, 0, 0, 5400, 'CHECKED_IN')
    `).run(propertyId, bk1, roomIds['101'], rtStd, rpBB, yesterday, in3Days)).lastInsertRowid);
    await db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, true)').run(stay1, g1);
    await db.prepare(`
      INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id, description, quantity, unit_price, tax_amount, total_amount, charge_date, created_by)
      VALUES (?, ?, ?, ?, 'ROOM', 'RESERVATIONS', ?, 'إقامة غرفة 101 (3 ليالي)', 3, 1800, 0, 5400, ?, ?)
    `).run(propertyId, bk1, stay1, g1, String(stay1), yesterday, userIds.reception);

    // Arrival today (Room 202)
    const bk2 = Number((await db.prepare(`
      INSERT INTO bookings (property_id, booking_number, primary_guest_id, booking_source_id, rate_plan_id, status, currency, created_by)
      VALUES (?, 'BK-2026-0002', ?, ?, ?, 'CONFIRMED', 'EGP', ?)
    `).run(propertyId, g2, srcDirect, rpBB, userIds.reception)).lastInsertRowid);

    const stay2 = Number((await db.prepare(`
      INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan, check_in_date, check_out_date, adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount, status)
      VALUES (?, ?, 'ST-2026-0002-1', ?, ?, ?, 'BB', ?, ?, 2, 2600, 7800, 0, 0, 7800, 'CONFIRMED')
    `).run(propertyId, bk2, roomIds['202'], rtDlx, rpBB, today, in3Days)).lastInsertRowid);
    await db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, true)').run(stay2, g2);

    // Departure today (Room 201)
    const bk3 = Number((await db.prepare(`
      INSERT INTO bookings (property_id, booking_number, primary_guest_id, booking_source_id, corporate_account_id, rate_plan_id, status, currency, created_by)
      VALUES (?, 'BK-2026-0003', ?, ?, ?, ?, 'CHECKED_IN', 'EGP', ?)
    `).run(propertyId, g3, srcDirect, corp1, rpBB, userIds.reception)).lastInsertRowid);

    const stay3 = Number((await db.prepare(`
      INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan, check_in_date, check_out_date, actual_check_in_at, adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount, status)
      VALUES (?, ?, 'ST-2026-0003-1', ?, ?, ?, 'BB', ?, ?, now() - interval '2 days', 1, 2600, 5200, 0, 0, 5200, 'CHECKED_IN')
    `).run(propertyId, bk3, roomIds['201'], rtDlx, rpBB, addDaysISO(today, -2), today)).lastInsertRowid);
    await db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, true)').run(stay3, g3);
    await db.prepare(`
      INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id, description, quantity, unit_price, tax_amount, total_amount, charge_date, created_by)
      VALUES (?, ?, ?, ?, 'ROOM', 'RESERVATIONS', ?, 'إقامة غرفة 201 (ليلتان)', 2, 2600, 0, 5200, ?, ?)
    `).run(propertyId, bk3, stay3, g3, String(stay3), addDaysISO(today, -2), userIds.reception);

    // Housekeeping & Maintenance tasks matching room states
    await db.prepare(`
      INSERT INTO housekeeping_tasks (property_id, room_id, task_type, assigned_to, status, checklist_json, notes, work_date, priority, due_at)
      VALUES (?, ?, 'CHECKOUT_CLEAN', ?, 'PENDING', '[{"id":"item-1","label_ar":"تغيير الملاءات","done":false,"required":true},{"id":"item-2","label_ar":"تعقيم الحمام","done":false,"required":true},{"id":"item-3","label_ar":"فحص المفقودات","done":false,"required":true}]', 'مغادرة مبكرة - يرجى التجهيز', ?, 'MEDIUM', ?)
    `).run(propertyId, roomIds['103'], userIds.housekeeping, today, `${today} 14:00`);
    const checklist204 = JSON.stringify([
      { id: 'item-1', label_ar: 'تنظيف الجاكوزي', done: true, done_by: userIds.housekeeping, required: true },
      { id: 'item-2', label_ar: 'تلميع الزجاج', done: false, required: false }
    ]);
    await db.prepare(`
      INSERT INTO housekeeping_tasks (property_id, room_id, task_type, assigned_to, status, checklist_json, started_at, work_date, priority, due_at)
      VALUES (?, ?, 'DEEP_CLEAN', ?, 'IN_PROGRESS', ?, now() - interval '20 minutes', ?, 'LOW', ?)
    `).run(propertyId, roomIds['204'], userIds.housekeeping, checklist204, today, `${today} 18:00`);

    // Housekeeping points & flow defaults (migration 029 seeds these for
    // existing DBs; the seed covers fresh DBs, where the migration runs
    // before any property exists so its INSERT ... SELECT finds nothing).
    const hkDefaults: Array<[string, string]> = [
      ['hk_points_enabled', '1'], ['hk_points_checkout_clean', '10'], ['hk_points_stayover', '4'],
      ['hk_points_deep_clean', '20'], ['hk_points_turnover', '15'], ['hk_points_touch_up', '3'],
      ['hk_points_blocking_bonus', '5'], ['hk_points_early_bonus', '2'], ['hk_points_early_minutes', '30'],
      ['hk_points_score_bonus', '3'], ['hk_points_score_threshold', '90'], ['hk_points_fail_penalty', '5'],
      ['hk_points_late_penalty', '2'], ['hk_points_cover_bonus', '3'], ['hk_inspection_required', '1'],
      ['hk_inspection_pass_score', '70'], ['hk_max_rooms_per_housekeeper_per_shift', '12'],
      ['hk_default_deadline_time', '14:00'], ['hk_sla_minutes_turnover', '120'], ['hk_zones', '[]'],
      ['hk_require_clean_for_checkin', '1']
    ];
    const insHk = db.prepare(`INSERT INTO hotel_settings (property_id, setting_key, setting_value) VALUES (?, ?, ?) ON CONFLICT (property_id, setting_key) DO NOTHING`);
    for (const [k, v] of hkDefaults) await insHk.run(propertyId, k, v);

    // HR defaults (migration 037 seeds these for existing DBs; the
    // seed covers fresh DBs, where the migration runs before any
    // property exists so its INSERT ... SELECT finds nothing).
    const hrDefaults: Array<[string, string]> = [
      ['hr_pay_day', '28'], ['hr_workdays_per_month', '30'], ['hr_late_grace_minutes', '15'],
      ['hr_late_deduction_mode', 'per_minute'], ['hr_late_deduction_per_minute', '0.5'],
      ['hr_late_deduction_per_hour', '25'], ['hr_late_flat_amount', '50'], ['hr_late_max_per_day', '200'],
      ['hr_absence_deduction_per_day', ''], ['hr_overtime_enabled', '0'], ['hr_overtime_rate_per_hour', '30'],
      ['hr_advance_max_months', '1'], ['hr_advance_max_installments', '3'], ['hr_advance_allow_multiple', '0'],
      ['hr_scan_duplicate_window_minutes', '15'],
      ['hr_auto_checkout_time', '23:59'], ['hr_buffet_settle_default', 'payroll'],
      ['hr_shift_start_MORNING', '08:00'], ['hr_shift_end_MORNING', '16:00'],
      ['hr_shift_start_DAY', '09:00'], ['hr_shift_end_DAY', '17:00'],
      ['hr_shift_start_EVENING', '16:00'], ['hr_shift_end_EVENING', '00:00'],
      ['hr_shift_start_NIGHT', '22:00'], ['hr_shift_end_NIGHT', '06:00'],
      ['hr_employee_sees_own_salary', '1']
    ];
    for (const [k, v] of hrDefaults) await insHk.run(propertyId, k, v);

    // Housekeeping checklist templates (migration 029 also seeds these
    // for existing DBs; the seed covers fresh DBs).
    const hkTplSeed: Array<[string, string, string, number, number]> = [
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
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const [tt, ar, en, req, ord] of hkTplSeed) await insTpl.run(propertyId, tt, ar, en, req === 1, ord);

    await db.prepare(`
      INSERT INTO maintenance_requests (property_id, ticket_number, room_id, category, priority, title, description, assigned_to, stop_sale_room, status, reported_by)
      VALUES (?, 'MNT-2026-001', ?, 'PLUMBING', 'HIGH', 'تسريب في محبس المياه الرئيسي بالحمام', 'تم إيقاف الغرفة لحين استبدال المحبس', ?, true, 'IN_PROGRESS', ?)
    `).run(propertyId, roomIds['302'], userIds.maintenance, userIds.housekeeping);

    // Employees
    const empSeed = [
      { code: 'EMP-001', uid: userIds.reception, name: 'عمر خالد', dept: 'الاستقبال', title: 'موظف استقبال أول', salary: 9500, shift: 'MORNING' },
      { code: 'EMP-002', uid: userIds.housekeeping, name: 'فاطمة السيد', dept: 'النظافة', title: 'مشرفة الغرف', salary: 7800, shift: 'MORNING' },
      { code: 'EMP-003', uid: userIds.maintenance, name: 'مصطفى بدر', dept: 'الصيانة', title: 'فني صيانة عام', salary: 8500, shift: 'DAY' },
      { code: 'EMP-004', uid: userIds.buffet, name: 'منى علي', dept: 'المطعم والبوفيه', title: 'مسؤولة بوفيه', salary: 7500, shift: 'MORNING' }
    ];
    for (const e of empSeed) {
      await db.prepare(`
        INSERT INTO employees (property_id, employee_code, user_id, full_name, department, job_title, hire_date, base_salary, shift_name)
        VALUES (?, ?, ?, ?, ?, ?, '2025-01-15', ?, ?)
      `).run(propertyId, e.code, e.uid, e.name, e.dept, e.title, e.salary, e.shift);
    }

    // Seed one sample pending payment approval so manager immediately sees real workflow
    const payRes = await db.prepare(`
      INSERT INTO payments (
        property_id, payment_number, direction, booking_id, stay_id, guest_id, cash_box_id,
        payment_method, amount, currency, status, gateway_status, notes, recorded_by
      ) VALUES (?, 'PAY-2026-0001', 'INBOUND', ?, ?, ?, (SELECT id FROM cash_boxes WHERE code='CB-FD' AND property_id=?), 'CASH', 2000, 'EGP', 'PENDING_APPROVAL', 'NOT_APPLICABLE', 'عربون إقامة غرفة 101', ?)
    `).run(propertyId, bk1, stay1, g1, propertyId, userIds.reception);
    const payId = Number(payRes.lastInsertRowid);

    const arRes = await db.prepare(`
      INSERT INTO approval_requests (
        property_id, request_number, operation_type, entity_type, entity_id,
        booking_id, guest_id, cash_box_id, payment_method, amount, currency,
        reason, payload_json, status, required_levels, requested_by
      ) VALUES (?, 'APR-2026-0001', 'PAYMENT_RECEIPT', 'PAYMENT', ?, ?, ?, (SELECT id FROM cash_boxes WHERE code='CB-FD' AND property_id=?), 'CASH', 2000, 'EGP', 'تحصيل عربون نقدي من النزيل خالد منصور', ?, 'PENDING_APPROVAL', 1, ?)
    `).run(propertyId, String(payId), bk1, g1, propertyId, JSON.stringify({ payment_id: payId, booking_id: bk1, stay_id: stay1, amount: 2000 }), userIds.reception);
    await db.prepare('UPDATE payments SET approval_request_id = ? WHERE id = ?').run(Number(arRes.lastInsertRowid), payId);

    await db.prepare(`
      INSERT INTO notifications (
        property_id, target_role_code, category, severity, title_ar, title_en, body_ar, body_en, link_route, entity_type, entity_id
      ) VALUES (?, 'HOTEL_MANAGER', 'APPROVAL', 'warning', 'دفعة جديدة بانتظار الاعتماد', 'New Payment Pending Approval', 'طلب اعتماد دفعة نقدية بقيمة 2000 EGP للحجز BK-2026-0001', 'Cash payment of 2000 EGP for BK-2026-0001 awaits approval', '/approvals', 'APPROVAL_REQUEST', ?)
    `).run(propertyId, String(arRes.lastInsertRowid));
    void tomorrow;
  });
}

/**
 * Skeleton-only seed for a FRESH (empty) Postgres database.
 *
 * Mirrors seedPgDatabase sections 1-4 / 6 (warehouses + catalog) / 8
 * + settings + housekeeping templates, plus the schema-c §5 backfill
 * rows (GL 2305, 2 approval rules, 2 permissions + grants, 16
 * notification-routing rows, 12 monthly fiscal periods) — and NOTHING
 * else. In particular it never creates:
 * - rooms / buildings / floors (real data is loaded separately),
 * - employees, suppliers, tours, menu items / recipes,
 * - guests, bookings, stays, payments, journals, stock balances,
 *   maintenance requests, notifications, approval requests.
 * Every money balance is ZERO (cash boxes, containers, GL): this is
 * the "zero test data" start — the system skeleton only.
 *
 * Boot policy (server/db/bootSeed.ts): this runs ONLY when the DB has
 * no properties row at all. A populated DB (e.g. the cloud project,
 * which already has skeleton + real rooms/employees) is never seeded.
 * Idempotent the same way seedPgDatabase is: returns immediately when
 * a property row already exists.
 *
 * NOTE: the data arrays below deliberately duplicate the seed's
 * (same rows, same values, zero amounts for money). If the seed data
 * changes, update both functions — and re-verify the counts in
 * ~/workspace/supabase-cutover/REPORT.md (skeleton verification).
 */
export async function seedPgSkeleton(): Promise<void> {
  const db = getDb();
  const existingProp = await db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number } | undefined;
  if (existingProp) return;

  await withTransaction(db, async () => {
    // 1. Property (same placeholder details as the full seed — the
    // real hotel details are updated in Settings after first login).
    const propRes = await db.prepare(`
      INSERT INTO properties (
        code, name_ar, name_en, currency, tax_rate, service_charge_rate, city_tax_rate,
        timezone, check_in_time, check_out_time, address, phone, email, tax_number,
        require_gateway_settlement_for_card, enable_separation_of_duties, allow_negative_stock
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, true, true, false)
    `).run(
      'KELANY-MAIN',
      'فندق ومنتجع كيلاني',
      'Kelany Grand Hotel & Resort',
      'EGP',
      0.0,
      0.0,
      0.0,
      'Africa/Cairo',
      '14:00',
      '12:00',
      'كورنيش النيل، القاهرة',
      '+20-2-555-0100',
      'info@kelanyhotel.example',
      '100-450-890'
    );
    const propertyId = Number(propRes.lastInsertRowid);

    // 2. Roles & Permissions (shared constants with the full seed).
    const roleIds: Record<string, number> = {};
    for (const r of ROLES_SEED) {
      const res = await db.prepare('INSERT INTO roles (code, name_ar, name_en) VALUES (?, ?, ?)').run(
        r.code,
        r.name_ar,
        r.name_en
      );
      roleIds[r.code] = Number(res.lastInsertRowid);
    }

    const permIds: Record<string, number> = {};
    for (const p of PERMISSIONS_SEED) {
      const existing = await db.prepare('SELECT id FROM permissions WHERE code = ?').get(p.code) as { id: number } | undefined;
      if (existing) {
        permIds[p.code] = existing.id;
        continue;
      }
      const res = await db.prepare(
        'INSERT INTO permissions (code, module, name_ar, name_en) VALUES (?, ?, ?, ?)'
      ).run(p.code, p.module, p.name_ar, p.name_en);
      permIds[p.code] = Number(res.lastInsertRowid);
    }

    const insertRP = db.prepare('INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?) RETURNING role_id');
    for (const [roleCode, perms] of Object.entries(ROLE_PERMISSION_MAP)) {
      const rid = roleIds[roleCode];
      for (const pCode of perms) {
        if (permIds[pCode]) {
          await insertRP.run(rid, permIds[pCode]);
        }
      }
    }

    // 3. Users (same synthetic operational accounts as the full seed).
    // They share one test password — change it before real use.
    const defaultPwdHash = hashPassword('Kelany@2026');
    const usersSeed = [
      { username: 'admin', fullName: 'أحمد الكيلاني (مدير النظام)', role: 'SYSTEM_ADMIN', dept: 'management' },
      { username: 'manager', fullName: 'طارق منصور (مدير الفندق)', role: 'HOTEL_MANAGER', dept: 'management' },
      { username: 'fd_manager', fullName: 'سارة حسن (مدير الاستقبال)', role: 'FRONT_DESK_MANAGER', dept: 'frontdesk' },
      { username: 'reception', fullName: 'عمر خالد (موظف استقبال)', role: 'RECEPTIONIST', dept: 'frontdesk' },
      { username: 'acc_manager', fullName: 'هدى سالم (مدير الحسابات)', role: 'ACCOUNTING_MANAGER', dept: 'accounting' },
      { username: 'accountant', fullName: 'يوسف نبيل (محاسب)', role: 'ACCOUNTANT', dept: 'accounting' },
      { username: 'treasurer', fullName: 'محمود فوزي (أمين الخزنة)', role: 'TREASURER', dept: 'cash' },
      { username: 'storekeeper', fullName: 'كريم عادل (أمين المخزن)', role: 'STOREKEEPER', dept: 'inventory' },
      { username: 'fb_manager', fullName: 'شريف رمزي (مدير المطعم)', role: 'RESTAURANT_MANAGER', dept: 'fb' },
      { username: 'buffet', fullName: 'منى علي (موظفة البوفيه)', role: 'BUFFET_STAFF', dept: 'fb' },
      { username: 'laundry', fullName: 'نادية إبراهيم (مسؤولة اللاندري)', role: 'LAUNDRY_STAFF', dept: 'laundry' },
      { username: 'tours', fullName: 'رامي سعيد (مسؤول الرحلات)', role: 'TOURS_STAFF', dept: 'tours' },
      { username: 'maintenance', fullName: 'مصطفى بدر (فني الصيانة)', role: 'MAINTENANCE_STAFF', dept: 'maintenance' },
      { username: 'housekeeping', fullName: 'فاطمة السيد (عاملة نظافة تجريبية)', role: 'HOUSEKEEPING_STAFF', dept: 'housekeeping' },
      { username: 'hr', fullName: 'دينا شوقي (الموارد البشرية)', role: 'HR_STAFF', dept: 'hr' }
    ];

    const userIds: Record<string, number> = {};
    for (const u of usersSeed) {
      const res = await db.prepare(`
        INSERT INTO users (property_id, username, password_hash, full_name, role_id, department, preferred_lang)
        VALUES (?, ?, ?, ?, ?, ?, 'ar')
      `).run(propertyId, u.username, defaultPwdHash, u.fullName, roleIds[u.role], u.dept);
      userIds[u.username] = Number(res.lastInsertRowid);
    }

    // 4. Chart of Accounts (same 63 accounts as the full seed).
    const coaSeed = [
      { code: '1000', name_ar: 'الأصول', name_en: 'Assets', type: 'ASSET', postable: 0, role: '' },
      { code: '1101', name_ar: 'الخزينة الرئيسية', name_en: 'Main Cash Box', type: 'ASSET', postable: 1, role: 'CASH_MAIN' },
      { code: '1102', name_ar: 'خزينة الاستقبال', name_en: 'Front Desk Cash Box', type: 'ASSET', postable: 1, role: 'CASH_FRONT_DESK' },
      { code: '1103', name_ar: 'خزينة البوفيه', name_en: 'Buffet Cash Box', type: 'ASSET', postable: 1, role: '' },
      { code: '1104', name_ar: 'خزينة اللاندري', name_en: 'Laundry Cash Box', type: 'ASSET', postable: 1, role: '' },
      { code: '1105', name_ar: 'خزينة الرحلات', name_en: 'Tours Cash Box', type: 'ASSET', postable: 1, role: '' },
      { code: '1111', name_ar: 'محفظة إنستا باي', name_en: 'InstaPay Wallet', type: 'ASSET', postable: 1, role: '' },
      { code: '1112', name_ar: 'محفظة فودافون كاش', name_en: 'Vodafone Cash Wallet', type: 'ASSET', postable: 1, role: '' },
      { code: '1113', name_ar: 'ماكينة فوري', name_en: 'Fawry Machine', type: 'ASSET', postable: 1, role: '' },
      { code: '1110', name_ar: 'البنك الأهلي المصري', name_en: 'National Bank Account', type: 'ASSET', postable: 1, role: 'BANK_MAIN' },
      { code: '1120', name_ar: 'ذمم تسوية البطاقات', name_en: 'Card Gateway Clearing', type: 'ASSET', postable: 1, role: 'CARD_CLEARING' },
      { code: '1121', name_ar: 'دولار نقدي', name_en: 'USD Cash', type: 'ASSET', postable: 1, role: '' },
      { code: '1122', name_ar: 'يورو نقدي', name_en: 'EUR Cash', type: 'ASSET', postable: 1, role: '' },
      { code: '1123', name_ar: 'دولار بنكي', name_en: 'USD Bank', type: 'ASSET', postable: 1, role: '' },
      { code: '1201', name_ar: 'ذمم النزلاء (Guest Ledger)', name_en: 'Guest Accounts Receivable', type: 'ASSET', postable: 1, role: 'GUEST_AR' },
      { code: '1202', name_ar: 'ذمم الشركات (City Ledger)', name_en: 'Corporate Receivable', type: 'ASSET', postable: 1, role: 'CORPORATE_AR' },
      { code: '1203', name_ar: 'ذمم الموظفين (بوفيه)', name_en: 'Staff Receivable (Buffet)', type: 'ASSET', postable: 1, role: 'STAFF_AR' },
      { code: '1207', name_ar: 'سلف الموظفين', name_en: 'Staff Advances', type: 'ASSET', postable: 1, role: 'STAFF_ADVANCES' },
      { code: '1204', name_ar: 'ذمم عملاء البوفيه الآجلين', name_en: 'Credit Customer Receivable (Buffet)', type: 'ASSET', postable: 1, role: 'CREDIT_AR' },
      { code: '1205', name_ar: 'ذمم بوكينج دوت كوم', name_en: 'Booking.com Receivable', type: 'ASSET', postable: 1, role: 'CHANNEL_AR_BOOKING_COM' },
      { code: '1206', name_ar: 'ذمم إير بي إن بي', name_en: 'Airbnb Receivable', type: 'ASSET', postable: 1, role: 'CHANNEL_AR_AIRBNB' },
      { code: '1301', name_ar: 'المخزون السلعي والغذائي', name_en: 'Inventory Asset', type: 'ASSET', postable: 1, role: 'INVENTORY' },
      { code: '2000', name_ar: 'الالتزامات', name_en: 'Liabilities', type: 'LIABILITY', postable: 0, role: '' },
      { code: '2101', name_ar: 'ذمم الموردين', name_en: 'Accounts Payable', type: 'LIABILITY', postable: 1, role: 'SUPPLIER_AP' },
      { code: '2110', name_ar: 'عمولات قنوات مستحقة', name_en: 'Channel Commission Payable', type: 'LIABILITY', postable: 1, role: 'CHANNEL_COMMISSION_PAYABLE' },
      { code: '2302', name_ar: 'رواتب مستحقة للموظفين', name_en: 'Salaries Payable', type: 'LIABILITY', postable: 1, role: 'SALARY_PAYABLE' },
      { code: '2201', name_ar: 'ضريبة القيمة المضافة المستحقة', name_en: 'VAT Payable', type: 'LIABILITY', postable: 1, role: 'VAT_PAYABLE' },
      { code: '2202', name_ar: 'رسوم الخدمة المستحقة', name_en: 'Service Charge Payable', type: 'LIABILITY', postable: 1, role: 'SERVICE_PAYABLE' },
      { code: '2203', name_ar: 'ضريبة المدينة المستحقة', name_en: 'City Tax Payable', type: 'LIABILITY', postable: 1, role: 'CITY_TAX_PAYABLE' },
      { code: '2301', name_ar: 'تأمينات وعربون النزلاء', name_en: 'Guest Deposits', type: 'LIABILITY', postable: 1, role: 'GUEST_DEPOSITS' },
      { code: '2304', name_ar: 'أرصدة ائتمانية للضيوف', name_en: 'Guest Credit Balances', type: 'LIABILITY', postable: 1, role: 'GUEST_CREDIT' },
      { code: '3000', name_ar: 'حقوق الملكية', name_en: 'Equity', type: 'EQUITY', postable: 0, role: '' },
      { code: '3101', name_ar: 'رأس المال والأرصدة الافتتاحية', name_en: 'Opening Capital', type: 'EQUITY', postable: 1, role: 'CAPITAL' },
      { code: '3201', name_ar: 'مسحوبات الأرباح', name_en: 'Owner Drawings / Profit Withdrawals', type: 'EQUITY', postable: 1, role: 'OWNER_DRAWINGS' },
      { code: '4000', name_ar: 'الإيرادات', name_en: 'Revenues', type: 'REVENUE', postable: 0, role: '' },
      { code: '4101', name_ar: 'إيرادات الغرف والإقامة', name_en: 'Room Revenue', type: 'REVENUE', postable: 1, role: 'REV_ROOM' },
      { code: '4201', name_ar: 'إيرادات البوفيه والمطعم', name_en: 'F&B Revenue', type: 'REVENUE', postable: 1, role: 'REV_FB' },
      { code: '4301', name_ar: 'إيرادات اللاندري', name_en: 'Laundry Revenue', type: 'REVENUE', postable: 1, role: 'REV_LAUNDRY' },
      { code: '4401', name_ar: 'إيرادات الرحلات والأنشطة', name_en: 'Tours Revenue', type: 'REVENUE', postable: 1, role: 'REV_TOURS' },
      { code: '4901', name_ar: 'إيرادات أخرى ورسوم إلغاء', name_en: 'Other & Cancellation Revenue', type: 'REVENUE', postable: 1, role: 'REV_OTHER' },
      { code: '5000', name_ar: 'المصروفات والتكاليف', name_en: 'Expenses & COGS', type: 'EXPENSE', postable: 0, role: '' },
      { code: '5101', name_ar: 'تكلفة مبيعات البوفيه والمطعم', name_en: 'F&B Cost of Goods Sold', type: 'EXPENSE', postable: 1, role: 'COGS_FB' },
      { code: '5102', name_ar: 'تكاليف اللاندري والرحلات', name_en: 'Laundry & Tours Cost', type: 'EXPENSE', postable: 1, role: 'COGS_SERVICES' },
      { code: '5201', name_ar: 'مصروفات الصيانة والتشغيل', name_en: 'Maintenance & Operations Expense', type: 'EXPENSE', postable: 1, role: 'EXP_MAINTENANCE' },
      { code: '5202', name_ar: 'مصروفات الكهرباء والمياه', name_en: 'Utilities Expense', type: 'EXPENSE', postable: 1, role: 'EXP_UTILITIES' },
      { code: '5203', name_ar: 'مصروفات الإيجار', name_en: 'Rent Expense', type: 'EXPENSE', postable: 1, role: 'EXP_RENT' },
      { code: '5204', name_ar: 'مصروفات الإنترنت والاشتراكات', name_en: 'Internet & Subscriptions Expense', type: 'EXPENSE', postable: 1, role: 'EXP_INTERNET' },
      { code: '5205', name_ar: 'عمولات قنوات الحجز', name_en: 'Channel Commission Expense', type: 'EXPENSE', postable: 1, role: 'EXP_CHANNEL_COMMISSION' },
      { code: '5290', name_ar: 'فروقات تسوية القنوات', name_en: 'Channel Settlement Differences', type: 'EXPENSE', postable: 1, role: 'EXP_CHANNEL_VARIANCE' },
      { code: '5301', name_ar: 'الرواتب والأجور', name_en: 'Payroll Expense', type: 'EXPENSE', postable: 1, role: 'EXP_PAYROLL' },
      { code: '5401', name_ar: 'الهالك والتالف وفروق الجرد', name_en: 'Waste & Inventory Variance', type: 'EXPENSE', postable: 1, role: 'EXP_WASTE' },
      { code: '5901', name_ar: 'خصومات مسموح بها', name_en: 'Allowed Discounts', type: 'EXPENSE', postable: 1, role: 'EXP_DISCOUNT' },
      { code: '4910', name_ar: 'أرباح فروقات صرف العملات', name_en: 'FX Gains', type: 'REVENUE', postable: 1, role: 'FX_GAIN' },
      { code: '5910', name_ar: 'خسائر فروقات صرف العملات', name_en: 'FX Losses', type: 'EXPENSE', postable: 1, role: 'FX_LOSS' },
      { code: '3102', name_ar: 'أرباح محتجزة', name_en: 'Retained Earnings', type: 'EQUITY', postable: 1, role: 'RETAINED_EARNINGS' },
      { code: '4911', name_ar: 'زيادة جرد الخزينة', name_en: 'Cash Count Overage', type: 'REVENUE', postable: 1, role: 'CASH_COUNT_GAIN' },
      { code: '1302', name_ar: 'مصروفات مدفوعة مقدمًا', name_en: 'Prepaid Expenses', type: 'ASSET', postable: 1, role: 'PREPAID_EXPENSES' },
      { code: '1510', name_ar: 'أصول ثابتة — معدات وأثاث', name_en: 'Fixed Assets — Equipment & Furniture', type: 'ASSET', postable: 1, role: 'FIXED_ASSETS' },
      { code: '1511', name_ar: 'مجمع إهلاك الأصول الثابتة', name_en: 'Accumulated Depreciation', type: 'ASSET', postable: 1, role: 'ACCUM_DEPRECIATION' },
      { code: '2303', name_ar: 'مصروفات مستحقة', name_en: 'Accrued Expenses', type: 'LIABILITY', postable: 1, role: 'ACCRUED_EXPENSES' },
      { code: '1999', name_ar: 'حساب وسيط — معلقات', name_en: 'Suspense Account', type: 'ASSET', postable: 1, role: 'SUSPENSE' },
      { code: '5911', name_ar: 'مصروف الإهلاك', name_en: 'Depreciation Expense', type: 'EXPENSE', postable: 1, role: 'EXP_DEPRECIATION' },
      { code: '5912', name_ar: 'عجز جرد الخزينة', name_en: 'Cash Count Shortage', type: 'EXPENSE', postable: 1, role: 'CASH_COUNT_SHORTAGE' }
    ];

    const coaIds: Record<string, number> = {};
    for (const acc of coaSeed) {
      const res = await db.prepare(`
        INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, is_postable, system_role)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(propertyId, acc.code, acc.name_ar, acc.name_en, acc.type, acc.postable === 1, acc.role);
      coaIds[acc.code] = Number(res.lastInsertRowid);
    }

    // GL 2305 (schema-c §5 backfill): partner profit distributions payable.
    const coa2305 = await db.prepare(`
      INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, parent_id, is_postable, system_role)
      VALUES (?, '2305', 'أرباح مستحقة للشركاء', 'Partner Profit Distributions Payable', 'LIABILITY', ?, true, 'PARTNER_PAYABLE')
    `).run(propertyId, coaIds['2000']);
    coaIds['2305'] = Number(coa2305.lastInsertRowid);

    // Expense categories (same 12 as the full seed).
    const expenseCategoriesSeed: Array<[string, string, string]> = [
      ['OPERATIONS', 'سداد مورد — مشتريات مخزون', '2101'],
      ['BUFFET', 'مشتريات خضار/لحوم', '5101'],
      ['BUFFET', 'غداء من الخارج', '5101'],
      ['BUFFET', 'غاز وأنابيب', '5101'],
      ['BUFFET', 'مستلزمات بوفيه', '5101'],
      ['OPERATIONS', 'صيانة', '5201'],
      ['OPERATIONS', 'كهرباء ومياه', '5202'],
      ['OPERATIONS', 'نظافة', '5201'],
      ['OPERATIONS', 'أدوات ومستلزمات', '5201'],
      ['FIXED', 'إيجار', '5203'],
      ['FIXED', 'مرتبات', '5301'],
      ['FIXED', 'إنترنت', '5204'],
      ['FIXED', 'اشتراكات', '5204']
    ];
    for (const [section, nameAr, glCode] of expenseCategoriesSeed) {
      await db.prepare(
        'INSERT INTO expense_categories (property_id, section, name_ar, gl_account_id) VALUES (?, ?, ?, ?)'
      ).run(propertyId, section, nameAr, coaIds[glCode]);
    }

    // Cost Centers (same 5 as the full seed).
    const ccSeed = [
      { code: 'CC-ROOMS', name_ar: 'مركز تكلفة الغرف', name_en: 'Rooms Division' },
      { code: 'CC-FB', name_ar: 'مركز تكلفة البوفيه والمطعم', name_en: 'Food & Beverage' },
      { code: 'CC-LAUNDRY', name_ar: 'مركز تكلفة اللاندري', name_en: 'Laundry' },
      { code: 'CC-TOURS', name_ar: 'مركز تكلفة الرحلات', name_en: 'Tours & Activities' },
      { code: 'CC-ADMIN', name_ar: 'الإدارة والصيانة', name_en: 'Admin & Maintenance' }
    ];
    for (const cc of ccSeed) {
      await db.prepare('INSERT INTO cost_centers (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(
        propertyId, cc.code, cc.name_ar, cc.name_en
      );
    }

    // Fiscal Period: the current-year annual row (OPEN) + the 12
    // monthly rows for the same year (schema-c §5 backfill).
    const today = formatDateISO();
    const currentYear = today.slice(0, 4);
    await db.prepare(`
      INSERT INTO fiscal_periods (property_id, period_name, start_date, end_date, status)
      VALUES (?, ?, ?, ?, 'OPEN')
    `).run(propertyId, `FY ${currentYear}`, `${currentYear}-01-01`, `${currentYear}-12-31`);
    for (let m = 0; m < 12; m++) {
      const mm = String(m + 1).padStart(2, '0');
      const start = `${currentYear}-${mm}-01`;
      const lastDay = new Date(Number(currentYear), m + 1, 0).getDate();
      const end = `${currentYear}-${mm}-${String(lastDay).padStart(2, '0')}`;
      await db.prepare(`
        INSERT INTO fiscal_periods (property_id, period_name, start_date, end_date, status)
        VALUES (?, ?, ?, ?, 'OPEN')
        ON CONFLICT (property_id, start_date, end_date) DO NOTHING
      `).run(propertyId, `${currentYear}-${mm}`, start, end);
    }

    // Cash Boxes — the 4-box model, ALL BALANCES ZERO (skeleton: no
    // opening money at all; the full seed's 480,000 / 18,000 / 5,000
    // opening balances are test data and are never seeded here).
    const cashBoxes = [
      { code: 'CB-MAIN', name_ar: 'الخزينة الرئيسية', name_en: 'Main Treasury', type: 'CASH', acc: '1101', dept: 'ADMIN', provider: '', shared: 0, links: [['ADMIN', 1]] as Array<[string, number]> },
      { code: 'CB-FD', name_ar: 'خزينة الاستقبال', name_en: 'Front Desk Cash Drawer', type: 'CASH', acc: '1102', dept: 'FRONT_DESK', provider: '', shared: 0, links: [['FRONT_DESK', 1]] as Array<[string, number]> },
      { code: 'CB-FB', name_ar: 'خزينة البوفيه', name_en: 'Buffet Cash Box', type: 'CASH', acc: '1103', dept: 'FB', provider: '', shared: 0, links: [['FB', 1]] as Array<[string, number]> },
      { code: 'CB-TOURS', name_ar: 'خزينة الرحلات', name_en: 'Tours Cash Box', type: 'CASH', acc: '1105', dept: 'TOURS', provider: '', shared: 0, links: [['TOURS', 1]] as Array<[string, number]> }
    ];
    const cashBoxIds: Record<string, number> = {};
    for (const cb of cashBoxes) {
      const res = await db.prepare(`
        INSERT INTO cash_boxes (property_id, code, name_ar, name_en, box_type, currency, account_id, opening_balance, current_balance, parent_box_id, department, provider, account_ref, is_shared)
        VALUES (?, ?, ?, ?, ?, 'EGP', ?, 0, 0, ?, ?, ?, '', ?)
      `).run(propertyId, cb.code, cb.name_ar, cb.name_en, cb.type, coaIds[cb.acc], cb.code === 'CB-MAIN' ? null : cashBoxIds['CB-MAIN'], cb.dept, cb.provider, cb.shared === 1);
      const boxId = Number(res.lastInsertRowid);
      cashBoxIds[cb.code] = boxId;
      for (const [dept, isDefault] of cb.links) {
        await db.prepare('INSERT INTO cash_box_departments (property_id, cash_box_id, department, is_default) VALUES (?, ?, ?, ?)').run(
          propertyId, boxId, dept, isDefault === 1
        );
      }
    }

    // Cash containers — the 9-container catalog, ALL PORTIONS ZERO.
    // (The full seed's portions sum to 503,000 of test money; here
    // every portion is 0, so no OPENING container transactions exist.)
    const ALL_BOX_CODES = ['CB-MAIN', 'CB-FD', 'CB-FB', 'CB-TOURS'];
    const containersSeed: Array<{
      code: string; name_ar: string; name_en: string; kind: string; currency: string;
      acc: string; primary: string; provider: string; shared: number; active?: number;
    }> = [
      { code: 'CNT-CB-FB', name_ar: 'نقدي مصري', name_en: 'Egyptian Cash', kind: 'CASH', currency: 'EGP', acc: '1103', primary: 'CB-FB', provider: '', shared: 1 },
      { code: 'CNT-CB-BANK', name_ar: 'إنستاباي / تحويل بنكي', name_en: 'InstaPay / Bank Transfer', kind: 'BANK', currency: 'EGP', acc: '1110', primary: 'CB-MAIN', provider: '', shared: 0 },
      { code: 'CNT-CB-INSTAPAY', name_ar: 'محفظة إنستا باي', name_en: 'InstaPay Wallet', kind: 'INSTAPAY', currency: 'EGP', acc: '1111', primary: 'CB-MAIN', provider: 'INSTAPAY', shared: 0, active: 0 },
      { code: 'CNT-CB-VODACASH', name_ar: 'محفظة اتصالات كاش', name_en: 'Etisalat Cash Wallet', kind: 'WALLET', currency: 'EGP', acc: '1112', primary: 'CB-MAIN', provider: 'ETISALAT_CASH', shared: 0 },
      { code: 'CNT-CB-POS', name_ar: 'حساب تسوية البطاقات', name_en: 'Card Terminal Clearing', kind: 'OTHER', currency: 'EGP', acc: '1120', primary: 'CB-MAIN', provider: '', shared: 0 },
      { code: 'CNT-FAWRY', name_ar: 'ماكينة فوري', name_en: 'Fawry Machine', kind: 'FAWRY', currency: 'EGP', acc: '1113', primary: 'CB-MAIN', provider: 'FAWRY', shared: 0 },
      { code: 'CNT-USD-CASH', name_ar: 'دولار نقدي', name_en: 'USD Cash', kind: 'CASH', currency: 'USD', acc: '1121', primary: 'CB-MAIN', provider: '', shared: 0 },
      { code: 'CNT-EUR-CASH', name_ar: 'يورو نقدي', name_en: 'EUR Cash', kind: 'CASH', currency: 'EUR', acc: '1122', primary: 'CB-MAIN', provider: '', shared: 0, active: 0 },
      { code: 'CNT-USD-BANK', name_ar: 'حساب بوكينج الدولاري', name_en: 'Booking USD Account', kind: 'BANK', currency: 'USD', acc: '1123', primary: 'CB-MAIN', provider: '', shared: 0 }
    ];
    for (const cnt of containersSeed) {
      const res = await db.prepare(`
        INSERT INTO cash_containers (property_id, code, name_ar, name_en, kind, currency, account_id, opening_balance, current_balance, primary_box_id, provider, account_ref, is_shared, is_mirror, is_active)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, '', ?, false, ?)
      `).run(
        propertyId, cnt.code, cnt.name_ar, cnt.name_en, cnt.kind, cnt.currency,
        coaIds[cnt.acc], cashBoxIds[cnt.primary], cnt.provider, cnt.shared === 1, cnt.active !== 0
      );
      const containerId = Number(res.lastInsertRowid);
      for (const boxCode of ALL_BOX_CODES) {
        await db.prepare('INSERT INTO cash_box_containers (property_id, cash_box_id, container_id, balance) VALUES (?, ?, ?, 0)').run(propertyId, cashBoxIds[boxCode], containerId);
      }
    }

    // Approval Rules (same 13 as the full seed) + the 2 schema-c §5
    // rules (PROFIT_DISTRIBUTION + PARTNER_WITHDRAWAL).
    const rules = [
      { op: 'PAYMENT_RECEIPT', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'EXPENSE_PAYMENT', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'CURRENCY_EXCHANGE', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'REFUND', min: 0, max: null, levels: 2, r1: 'FRONT_DESK_MANAGER', r2: 'ACCOUNTING_MANAGER', sod: 1 },
      { op: 'EXCEPTIONAL_DISCOUNT', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'INVOICE_VOID', min: 0, max: null, levels: 1, r1: 'ACCOUNTING_MANAGER', r2: null, sod: 1 },
      { op: 'RATE_OVERRIDE', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'CASH_ADJUSTMENT', min: 0, max: null, levels: 1, r1: 'ACCOUNTING_MANAGER', r2: null, sod: 1 },
      { op: 'INVENTORY_ADJUSTMENT', min: 0, max: null, levels: 1, r1: 'ACCOUNTING_MANAGER', r2: null, sod: 1 },
      { op: 'BOOKING_CANCEL_FEE', min: 0, max: null, levels: 1, r1: 'FRONT_DESK_MANAGER', r2: null, sod: 1 },
      { op: 'SALARY_ADVANCE', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'PAYROLL_RUN', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'LEAVE_REQUEST', min: 0, max: null, levels: 1, r1: 'FRONT_DESK_MANAGER', r2: null, sod: 1 },
      { op: 'PROFIT_DISTRIBUTION', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'PARTNER_WITHDRAWAL', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 }
    ];
    for (const r of rules) {
      await db.prepare(`
        INSERT INTO approval_rules (
          property_id, operation_type, min_amount, max_amount, required_levels,
          approver_role_code, second_approver_role_code, require_sod
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(propertyId, r.op, r.min, r.max, r.levels, r.r1, r.r2, r.sod === 1);
    }

    // Schema-c §5 permissions + grants (not in the frozen 042 seed).
    const extraPerms: Array<{ code: string; module: string; name_ar: string; name_en: string; roles: string[] }> = [
      { code: 'profit_distribution.manage', module: 'accounting', name_ar: 'إدارة توزيع الأرباح والشركاء', name_en: 'Manage Profit Distribution & Partners', roles: ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'ACCOUNTING_MANAGER'] },
      { code: 'profit_distribution.view', module: 'accounting', name_ar: 'عرض توزيع الأرباح والشركاء', name_en: 'View Profit Distribution & Partners', roles: ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'ACCOUNTING_MANAGER', 'ACCOUNTANT', 'OWNER'] },
      { code: 'owner_reports.view', module: 'accounting', name_ar: 'تقارير المالك والشركاء الدورية', name_en: 'Owner & Partner Periodic Reports', roles: ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'OWNER'] },
      { code: 'tours.settle', module: 'tours', name_ar: 'سداد شركات الرحلات', name_en: 'Settle Tour Suppliers', roles: ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'ACCOUNTING_MANAGER', 'TREASURER'] }
    ];
    for (const p of extraPerms) {
      let pid = permIds[p.code];
      if (!pid) {
        const res = await db.prepare(
          'INSERT INTO permissions (code, module, name_ar, name_en) VALUES (?, ?, ?, ?) ON CONFLICT (code) DO NOTHING RETURNING id'
        ).run(p.code, p.module, p.name_ar, p.name_en);
        pid = Number(res.lastInsertRowid);
        if (!pid) {
          const row = await db.prepare('SELECT id FROM permissions WHERE code = ?').get(p.code) as { id: number };
          pid = row.id;
        }
        permIds[p.code] = pid;
      }
      for (const roleCode of p.roles) {
        await db.prepare(
          'INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?) ON CONFLICT DO NOTHING'
        ).run(roleIds[roleCode], pid);
      }
    }

    // Schema-c §5 notification routing rows (16: the DEFAULT_ROUTING
    // matrix for the four profit-distribution / partner-withdrawal types).
    const routingRows: Array<[string, string, string]> = [
      ['PROFIT_DISTRIBUTION_AWAITING_APPROVAL', 'SYSTEM_ADMIN', 'both'],
      ['PROFIT_DISTRIBUTION_AWAITING_APPROVAL', 'HOTEL_MANAGER', 'both'],
      ['PROFIT_DISTRIBUTION_AWAITING_APPROVAL', 'FRONT_DESK_MANAGER', 'bell'],
      ['PROFIT_DISTRIBUTION_AWAITING_APPROVAL', 'RECEPTIONIST', 'bell'],
      ['PROFIT_DISTRIBUTION_DECIDED', 'SYSTEM_ADMIN', 'bell'],
      ['PROFIT_DISTRIBUTION_DECIDED', 'HOTEL_MANAGER', 'bell'],
      ['PROFIT_DISTRIBUTION_DECIDED', 'FRONT_DESK_MANAGER', 'bell'],
      ['PROFIT_DISTRIBUTION_DECIDED', 'RECEPTIONIST', 'bell'],
      ['PARTNER_WITHDRAWAL_AWAITING_APPROVAL', 'SYSTEM_ADMIN', 'both'],
      ['PARTNER_WITHDRAWAL_AWAITING_APPROVAL', 'HOTEL_MANAGER', 'both'],
      ['PARTNER_WITHDRAWAL_AWAITING_APPROVAL', 'FRONT_DESK_MANAGER', 'bell'],
      ['PARTNER_WITHDRAWAL_AWAITING_APPROVAL', 'RECEPTIONIST', 'bell'],
      ['PARTNER_WITHDRAWAL_DECIDED', 'SYSTEM_ADMIN', 'bell'],
      ['PARTNER_WITHDRAWAL_DECIDED', 'HOTEL_MANAGER', 'bell'],
      ['PARTNER_WITHDRAWAL_DECIDED', 'FRONT_DESK_MANAGER', 'bell'],
      ['PARTNER_WITHDRAWAL_DECIDED', 'RECEPTIONIST', 'bell']
    ];
    for (const [type, roleCode, channel] of routingRows) {
      await db.prepare(
        'INSERT INTO notification_routing_rules (property_id, type, target_role_code, channel) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING'
      ).run(propertyId, type, roleCode, channel);
    }

    // Warehouses (4) + item categories (3) + inventory catalog (16).
    // Catalog only: NO stock_balances rows (on-hand stays zero until
    // counted/received) and NO suppliers (test data in the full seed).
    const whMain = Number((await db.prepare('INSERT INTO warehouses (property_id, code, name_ar, name_en, department) VALUES (?, ?, ?, ?, ?)').run(propertyId, 'WH-MAIN', 'المخزن الرئيسي', 'Main Store', 'GENERAL')).lastInsertRowid);
    const whFB = Number((await db.prepare('INSERT INTO warehouses (property_id, code, name_ar, name_en, department) VALUES (?, ?, ?, ?, ?)').run(propertyId, 'WH-FB', 'مخزن المطبخ والبوفيه', 'Kitchen & Buffet Store', 'FB')).lastInsertRowid);
    await db.prepare('INSERT INTO warehouses (property_id, code, name_ar, name_en, department) VALUES (?, ?, ?, ?, ?)').run(propertyId, 'WH-FRIDGE', 'ثلاجة البوفيه', 'Buffet Fridge', 'FB');
    const whMaint = Number((await db.prepare('INSERT INTO warehouses (property_id, code, name_ar, name_en, department) VALUES (?, ?, ?, ?, ?)').run(propertyId, 'WH-MAINT', 'مخزن الصيانة وقطع الغيار', 'Maintenance Store', 'MAINTENANCE')).lastInsertRowid);

    const catFood = Number((await db.prepare('INSERT INTO item_categories (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(propertyId, 'FOOD', 'مواد غذائية', 'Food Supplies')).lastInsertRowid);
    const catBev = Number((await db.prepare('INSERT INTO item_categories (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(propertyId, 'BEV', 'مشروبات وقهوة', 'Beverages')).lastInsertRowid);
    const catParts = Number((await db.prepare('INSERT INTO item_categories (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(propertyId, 'PARTS', 'قطع غيار ومستلزمات', 'Spare Parts')).lastInsertRowid);

    const itemsSeed = [
      { sku: 'FOOD-CHICK', bc: '6221001', ar: 'صدور دجاج طازجة', en: 'Fresh Chicken Breast', cat: catFood, uom: 'KG', reorder: 10, cost: 160, packSize: 1, packUnit: '' },
      { sku: 'FOOD-RICE', bc: '6221002', ar: 'أرز بسمتي فاخر', en: 'Basmati Rice', cat: catFood, uom: 'KG', reorder: 15, cost: 75, packSize: 1, packUnit: '' },
      { sku: 'BEV-COFFEE', bc: '6221003', ar: 'حبوب قهوة إسبريسو', en: 'Espresso Coffee Beans', cat: catBev, uom: 'KG', reorder: 5, cost: 520, packSize: 1, packUnit: '' },
      { sku: 'BEV-JUICE', bc: '6221004', ar: 'عصير مانجو طبيعي', en: 'Natural Mango Juice', cat: catBev, uom: 'LITER', reorder: 12, cost: 45, packSize: 1, packUnit: '' },
      { sku: 'PART-VALVE', bc: '6221005', ar: 'محبس مياه نحاس 1/2 بوصة', en: 'Brass Water Valve 1/2"', cat: catParts, uom: 'UNIT', reorder: 4, cost: 180, packSize: 1, packUnit: '' },
      { sku: 'HK-TOWEL', bc: '6221006', ar: 'مناشف قطن فندقية', en: 'Hotel Cotton Towels', cat: catParts, uom: 'UNIT', reorder: 20, cost: 220, packSize: 1, packUnit: '' },
      { sku: 'TEA-BLACK', bc: '6221007', ar: 'شاي أسود', en: 'Black Tea', cat: catBev, uom: 'GRAM', reorder: 500, cost: 0.4, packSize: 1, packUnit: '' },
      { sku: 'MILK-POWDER', bc: '6221008', ar: 'لبن بودرة', en: 'Milk Powder', cat: catBev, uom: 'GRAM', reorder: 500, cost: 0.9, packSize: 1, packUnit: '' },
      { sku: 'SUGAR', bc: '6221009', ar: 'سكر', en: 'Sugar', cat: catFood, uom: 'GRAM', reorder: 1000, cost: 0.05, packSize: 1, packUnit: '' },
      { sku: 'TEA-BAG', bc: '6221010', ar: 'أكياس شاي', en: 'Tea Bags', cat: catBev, uom: 'UNIT', reorder: 20, cost: 2, packSize: 1, packUnit: '' },
      { sku: 'CHEESE-NESTO', bc: '6221011', ar: 'جبنة نستو', en: 'Nesto Cheese', cat: catFood, uom: 'UNIT', reorder: 24, cost: 8, packSize: 24, packUnit: 'كرتونة' },
      { sku: 'JUICE-BOX', bc: '6221012', ar: 'عصير علبة', en: 'Juice Box', cat: catBev, uom: 'UNIT', reorder: 12, cost: 12, packSize: 12, packUnit: 'كرتونة' },
      { sku: 'PATTY', bc: '6221013', ar: 'باتيه', en: 'Patty', cat: catFood, uom: 'UNIT', reorder: 12, cost: 10, packSize: 12, packUnit: 'كرتونة' },
      { sku: 'FINO', bc: '6221014', ar: 'عيش فينو', en: 'Fino Bread', cat: catFood, uom: 'UNIT', reorder: 10, cost: 3, packSize: 10, packUnit: 'كيس' },
      { sku: 'JAM', bc: '6221015', ar: 'مربى', en: 'Jam', cat: catFood, uom: 'UNIT', reorder: 12, cost: 5, packSize: 12, packUnit: 'كرتونة' },
      { sku: 'CAN-SODA', bc: '6221016', ar: 'كانز مشروب غازي', en: 'Soda Can', cat: catBev, uom: 'UNIT', reorder: 24, cost: 15, packSize: 24, packUnit: 'باكيت' }
    ];
    for (const it of itemsSeed) {
      await db.prepare(`
        INSERT INTO inventory_items (property_id, sku, barcode, name_ar, name_en, category_id, uom, reorder_level, avg_cost, pack_size, pack_unit)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(propertyId, it.sku, it.bc, it.ar, it.en, it.cat, it.uom, it.reorder, it.cost, it.packSize, it.packUnit);
    }
    void whMain;
    void whFB;
    void whMaint;

    // Laundry services (same 3 as the full seed).
    await db.prepare(`INSERT INTO laundry_services (property_id, code, name_ar, name_en, price, cost_estimate) VALUES (?, 'LND-SHIRT', 'غسيل وكوي قميص', 'Shirt Wash & Iron', 65, 15)`).run(propertyId);
    await db.prepare(`INSERT INTO laundry_services (property_id, code, name_ar, name_en, price, cost_estimate) VALUES (?, 'LND-SUIT', 'تنظيف جاف بدلة كاملة', 'Full Suit Dry Clean', 220, 55)`).run(propertyId);
    await db.prepare(`INSERT INTO laundry_services (property_id, code, name_ar, name_en, price, cost_estimate) VALUES (?, 'LND-DRESS', 'غسيل وكوي فستان', 'Dress Wash & Press', 180, 45)`).run(propertyId);

    // Settings: housekeeping points/flow defaults (21) + HR defaults (31).
    const hkDefaults: Array<[string, string]> = [
      ['hk_points_enabled', '1'], ['hk_points_checkout_clean', '10'], ['hk_points_stayover', '4'],
      ['hk_points_deep_clean', '20'], ['hk_points_turnover', '15'], ['hk_points_touch_up', '3'],
      ['hk_points_blocking_bonus', '5'], ['hk_points_early_bonus', '2'], ['hk_points_early_minutes', '30'],
      ['hk_points_score_bonus', '3'], ['hk_points_score_threshold', '90'], ['hk_points_fail_penalty', '5'],
      ['hk_points_late_penalty', '2'], ['hk_points_cover_bonus', '3'], ['hk_inspection_required', '1'],
      ['hk_inspection_pass_score', '70'], ['hk_max_rooms_per_housekeeper_per_shift', '12'],
      ['hk_default_deadline_time', '14:00'], ['hk_sla_minutes_turnover', '120'], ['hk_zones', '[]'],
      ['hk_require_clean_for_checkin', '1']
    ];
    const insHk = db.prepare(`INSERT INTO hotel_settings (property_id, setting_key, setting_value) VALUES (?, ?, ?) ON CONFLICT (property_id, setting_key) DO NOTHING`);
    for (const [k, v] of hkDefaults) await insHk.run(propertyId, k, v);

    const hrDefaults: Array<[string, string]> = [
      ['hr_pay_day', '28'], ['hr_workdays_per_month', '30'], ['hr_late_grace_minutes', '15'],
      ['hr_late_deduction_mode', 'per_minute'], ['hr_late_deduction_per_minute', '0.5'],
      ['hr_late_deduction_per_hour', '25'], ['hr_late_flat_amount', '50'], ['hr_late_max_per_day', '200'],
      ['hr_absence_deduction_per_day', ''], ['hr_overtime_enabled', '0'], ['hr_overtime_rate_per_hour', '30'],
      ['hr_advance_max_months', '1'], ['hr_advance_max_installments', '3'], ['hr_advance_allow_multiple', '0'],
      ['hr_scan_duplicate_window_minutes', '15'],
      ['hr_auto_checkout_time', '23:59'], ['hr_buffet_settle_default', 'payroll'],
      ['hr_shift_start_MORNING', '08:00'], ['hr_shift_end_MORNING', '16:00'],
      ['hr_shift_start_DAY', '09:00'], ['hr_shift_end_DAY', '17:00'],
      ['hr_shift_start_EVENING', '16:00'], ['hr_shift_end_EVENING', '00:00'],
      ['hr_shift_start_NIGHT', '22:00'], ['hr_shift_end_NIGHT', '06:00'],
      ['hr_employee_sees_own_salary', '1']
    ];
    for (const [k, v] of hrDefaults) await insHk.run(propertyId, k, v);

    // Housekeeping checklist templates (same 18 as the full seed).
    const hkTplSeed: Array<[string, string, string, number, number]> = [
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
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const [tt, ar, en, req, ord] of hkTplSeed) await insTpl.run(propertyId, tt, ar, en, req === 1, ord);
  });
}
