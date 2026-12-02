import type { DatabaseSync } from 'node:sqlite';
import { withTransaction } from './connection.ts';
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
  { code: 'HOUSEKEEPING_STAFF', name_ar: 'النظافة', name_en: 'Housekeeping Staff' },
  { code: 'HR_STAFF', name_ar: 'الموارد البشرية', name_en: 'HR Specialist' }
] as const;

export const PERMISSIONS_SEED = [
  // Dashboard & Search
  { code: 'dashboard.view', module: 'dashboard', name_ar: 'عرض لوحة التحكم', name_en: 'View Dashboard' },
  // Rooms & Property
  { code: 'rooms.view', module: 'rooms', name_ar: 'عرض الغرف', name_en: 'View Rooms' },
  { code: 'rooms.manage', module: 'rooms', name_ar: 'إدارة الغرف والأسعار', name_en: 'Manage Rooms & Rates' },
  // Reservations & Calendar & Front Desk
  { code: 'reservations.view', module: 'reservations', name_ar: 'عرض الحجوزات', name_en: 'View Reservations' },
  { code: 'reservations.create', module: 'reservations', name_ar: 'إنشاء حجز', name_en: 'Create Reservation' },
  { code: 'reservations.edit', module: 'reservations', name_ar: 'تعديل الحجز والغرف والتواريخ', name_en: 'Edit Reservation & Stays' },
  { code: 'reservations.cancel', module: 'reservations', name_ar: 'إلغاء الحجز', name_en: 'Cancel Reservation' },
  { code: 'reservations.discount', module: 'reservations', name_ar: 'تطبيق خصومات', name_en: 'Apply Discounts' },
  { code: 'frontdesk.operate', module: 'frontdesk', name_ar: 'عمليات الاستقبال والوصول والمغادرة', name_en: 'Front Desk Check-in/Out' },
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
  // F&B, Laundry, Tours
  { code: 'fb.view', module: 'fb', name_ar: 'عرض البوفيه والمطعم', name_en: 'View F&B' },
  { code: 'fb.operate', module: 'fb', name_ar: 'تشغيل البوفيه ونقطة البيع', name_en: 'Operate F&B POS' },
  { code: 'fb.manage', module: 'fb', name_ar: 'إدارة القوائم والوصفات', name_en: 'Manage Menus & Recipes' },
  { code: 'laundry.view', module: 'laundry', name_ar: 'عرض اللاندري', name_en: 'View Laundry' },
  { code: 'laundry.operate', module: 'laundry', name_ar: 'تشغيل طلبات اللاندري', name_en: 'Operate Laundry' },
  { code: 'tours.view', module: 'tours', name_ar: 'عرض الرحلات', name_en: 'View Tours' },
  { code: 'tours.operate', module: 'tours', name_ar: 'حجز وإدارة الرحلات', name_en: 'Operate Tours' },
  // Inventory & Procurement
  { code: 'inventory.view', module: 'inventory', name_ar: 'عرض المخازن والمشتريات', name_en: 'View Inventory & Procurement' },
  { code: 'inventory.operate', module: 'inventory', name_ar: 'استلام وصرف وتحويل وجرد المخزون', name_en: 'Operate Inventory & POs' },
  { code: 'inventory.negative_override', module: 'inventory', name_ar: 'صلاحية تجاوز الرصيد السالب', name_en: 'Override Negative Stock' },
  // Maintenance, Housekeeping, HR
  { code: 'maintenance.view', module: 'maintenance', name_ar: 'عرض الصيانة', name_en: 'View Maintenance' },
  { code: 'maintenance.operate', module: 'maintenance', name_ar: 'تشغيل طلبات الصيانة', name_en: 'Operate Maintenance' },
  { code: 'housekeeping.view', module: 'housekeeping', name_ar: 'عرض النظافة', name_en: 'View Housekeeping' },
  { code: 'housekeeping.operate', module: 'housekeeping', name_ar: 'تحديث مهام النظافة واعتماد الجاهزية', name_en: 'Operate Housekeeping' },
  { code: 'hr.view', module: 'hr', name_ar: 'عرض الموظفين والرواتب', name_en: 'View HR & Payroll' },
  { code: 'hr.manage', module: 'hr', name_ar: 'إدارة الموظفين والحضور والرواتب', name_en: 'Manage HR & Payroll' },
  // Reports, Printing, Admin
  { code: 'reports.view', module: 'reports', name_ar: 'عرض التقارير', name_en: 'View Reports' },
  { code: 'reports.export', module: 'reports', name_ar: 'طباعة وتصدير التقارير', name_en: 'Print & Export Reports' },
  { code: 'admin.users', module: 'admin', name_ar: 'إدارة المستخدمين والصلاحيات', name_en: 'Manage Users & RBAC' },
  { code: 'admin.settings', module: 'admin', name_ar: 'إعدادات الفندق والنسخ الاحتياطي', name_en: 'Hotel Settings & Backups' },
  { code: 'admin.audit', module: 'admin', name_ar: 'عرض سجل التدقيق', name_en: 'View Audit Logs' }
] as const;

const ROLE_PERMISSION_MAP: Record<string, string[]> = {
  SYSTEM_ADMIN: PERMISSIONS_SEED.map((p) => p.code),
  // The MANAGER has ALL permissions open by default (migration 012
  // backfills this for existing DBs). The manager decides who can do
  // what from the editable roles screen in Admin & Security.
  HOTEL_MANAGER: PERMISSIONS_SEED.map((p) => p.code),
  FRONT_DESK_MANAGER: [
    'dashboard.view', 'rooms.view', 'rooms.manage', 'reservations.view', 'reservations.create',
    'reservations.edit', 'reservations.cancel', 'reservations.discount', 'frontdesk.operate',
    'guests.view', 'guests.manage', 'guests.merge', 'ocr.scan', 'ocr.approve', 'ocr.view_pii',
    'payments.view', 'payments.record', 'approvals.view', 'approvals.decide',
    'invoices.view', 'invoices.manage', 'cash.view', 'fb.view', 'laundry.view', 'tours.view',
    'housekeeping.view', 'maintenance.view', 'reports.view', 'reports.export'
  ],
  RECEPTIONIST: [
    'dashboard.view', 'rooms.view', 'reservations.view', 'reservations.create', 'reservations.edit',
    'frontdesk.operate', 'guests.view', 'guests.manage', 'ocr.scan',
    'payments.view', 'payments.record', 'invoices.view', 'fb.view', 'laundry.view', 'laundry.operate',
    'tours.view', 'tours.operate', 'housekeeping.view', 'maintenance.view', 'reports.view'
  ],
  ACCOUNTING_MANAGER: [
    'dashboard.view', 'reservations.view', 'guests.view', 'payments.view', 'payments.record',
    'payments.fx_override', 'payments.gateway_settle', 'approvals.view', 'approvals.decide', 'invoices.view', 'invoices.manage',
    'accounting.view', 'accounting.post_manual', 'accounting.close_period', 'cash.view', 'cash.operate',
    'inventory.view', 'hr.view', 'reports.view', 'reports.export', 'admin.audit'
  ],
  ACCOUNTANT: [
    'dashboard.view', 'payments.view', 'payments.gateway_settle', 'approvals.view',
    'invoices.view', 'invoices.manage', 'accounting.view', 'accounting.post_manual',
    'cash.view', 'inventory.view', 'reports.view', 'reports.export'
  ],
  TREASURER: [
    'dashboard.view', 'payments.view', 'payments.record', 'payments.gateway_settle',
    'approvals.view', 'cash.view', 'cash.operate', 'invoices.view', 'reports.view', 'reports.export'
  ],
  STOREKEEPER: [
    'dashboard.view', 'inventory.view', 'inventory.operate', 'fb.view', 'maintenance.view', 'reports.view'
  ],
  RESTAURANT_MANAGER: [
    'dashboard.view', 'fb.view', 'fb.operate', 'fb.manage', 'inventory.view', 'inventory.operate',
    'approvals.view', 'approvals.decide', 'reports.view', 'reports.export'
  ],
  BUFFET_STAFF: [
    'dashboard.view', 'fb.view', 'fb.operate', 'reservations.view', 'guests.view'
  ],
  LAUNDRY_STAFF: [
    'dashboard.view', 'laundry.view', 'laundry.operate', 'rooms.view', 'guests.view'
  ],
  TOURS_STAFF: [
    'dashboard.view', 'tours.view', 'tours.operate', 'guests.view', 'reservations.view'
  ],
  MAINTENANCE_STAFF: [
    'dashboard.view', 'maintenance.view', 'maintenance.operate', 'rooms.view', 'inventory.view'
  ],
  HOUSEKEEPING_STAFF: [
    'dashboard.view', 'housekeeping.view', 'housekeeping.operate', 'rooms.view', 'maintenance.operate'
  ],
  HR_STAFF: [
    'dashboard.view', 'hr.view', 'hr.manage', 'reports.view', 'reports.export'
  ]
};

export function seedDatabase(db: DatabaseSync): void {
  const existingProp = db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number } | undefined;
  if (existingProp) return;

  withTransaction(db, () => {
    // 1. Property
    const propRes = db.prepare(`
      INSERT INTO properties (
        code, name_ar, name_en, currency, tax_rate, service_charge_rate, city_tax_rate,
        timezone, check_in_time, check_out_time, address, phone, email, tax_number,
        require_gateway_settlement_for_card, enable_separation_of_duties, allow_negative_stock
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 0)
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
      const res = db.prepare('INSERT INTO roles (code, name_ar, name_en) VALUES (?, ?, ?)').run(
        r.code,
        r.name_ar,
        r.name_en
      );
      roleIds[r.code] = Number(res.lastInsertRowid);
    }

    const permIds: Record<string, number> = {};
    for (const p of PERMISSIONS_SEED) {
      // INSERT OR IGNORE: migration 006 may already have created a
      // permission (payments.fx_override) before the seed runs.
      const existing = db.prepare('SELECT id FROM permissions WHERE code = ?').get(p.code) as { id: number } | undefined;
      if (existing) {
        permIds[p.code] = existing.id;
        continue;
      }
      const res = db.prepare(
        'INSERT INTO permissions (code, module, name_ar, name_en) VALUES (?, ?, ?, ?)'
      ).run(p.code, p.module, p.name_ar, p.name_en);
      permIds[p.code] = Number(res.lastInsertRowid);
    }

    const insertRP = db.prepare('INSERT INTO role_permissions (role_id, permission_id) VALUES (?, ?)');
    for (const [roleCode, perms] of Object.entries(ROLE_PERMISSION_MAP)) {
      const rid = roleIds[roleCode];
      for (const pCode of perms) {
        if (permIds[pCode]) {
          insertRP.run(rid, permIds[pCode]);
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
      { username: 'housekeeping', fullName: 'فاطمة السيد (مشرفة النظافة)', role: 'HOUSEKEEPING_STAFF', dept: 'housekeeping' },
      { username: 'hr', fullName: 'دينا شوقي (الموارد البشرية)', role: 'HR_STAFF', dept: 'hr' }
    ];

    const userIds: Record<string, number> = {};
    for (const u of usersSeed) {
      const res = db.prepare(`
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
      { code: '1110', name_ar: 'البنك الأهلي المصري', name_en: 'National Bank Account', type: 'ASSET', postable: 1, role: 'BANK_MAIN' },
      { code: '1120', name_ar: 'ذمم تسوية البطاقات', name_en: 'Card Gateway Clearing', type: 'ASSET', postable: 1, role: 'CARD_CLEARING' },
      { code: '1201', name_ar: 'ذمم النزلاء (Guest Ledger)', name_en: 'Guest Accounts Receivable', type: 'ASSET', postable: 1, role: 'GUEST_AR' },
      { code: '1202', name_ar: 'ذمم الشركات (City Ledger)', name_en: 'Corporate Receivable', type: 'ASSET', postable: 1, role: 'CORPORATE_AR' },
      { code: '1203', name_ar: 'ذمم الموظفين (بوفيه)', name_en: 'Staff Receivable (Buffet)', type: 'ASSET', postable: 1, role: 'STAFF_AR' },
      { code: '1204', name_ar: 'ذمم عملاء البوفيه الآجلين', name_en: 'Credit Customer Receivable (Buffet)', type: 'ASSET', postable: 1, role: 'CREDIT_AR' },
      { code: '1301', name_ar: 'المخزون السلعي والغذائي', name_en: 'Inventory Asset', type: 'ASSET', postable: 1, role: 'INVENTORY' },
      { code: '2000', name_ar: 'الالتزامات', name_en: 'Liabilities', type: 'LIABILITY', postable: 0, role: '' },
      { code: '2101', name_ar: 'ذمم الموردين', name_en: 'Accounts Payable', type: 'LIABILITY', postable: 1, role: 'SUPPLIER_AP' },
      { code: '2302', name_ar: 'رواتب مستحقة للموظفين', name_en: 'Salaries Payable', type: 'LIABILITY', postable: 1, role: 'SALARY_PAYABLE' },
      { code: '2201', name_ar: 'ضريبة القيمة المضافة المستحقة', name_en: 'VAT Payable', type: 'LIABILITY', postable: 1, role: 'VAT_PAYABLE' },
      { code: '2202', name_ar: 'رسوم الخدمة المستحقة', name_en: 'Service Charge Payable', type: 'LIABILITY', postable: 1, role: 'SERVICE_PAYABLE' },
      { code: '2203', name_ar: 'ضريبة المدينة المستحقة', name_en: 'City Tax Payable', type: 'LIABILITY', postable: 1, role: 'CITY_TAX_PAYABLE' },
      { code: '2301', name_ar: 'تأمينات وعربون النزلاء', name_en: 'Guest Deposits', type: 'LIABILITY', postable: 1, role: 'GUEST_DEPOSITS' },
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
      { code: '5301', name_ar: 'الرواتب والأجور', name_en: 'Payroll Expense', type: 'EXPENSE', postable: 1, role: 'EXP_PAYROLL' },
      { code: '5401', name_ar: 'الهالك والتالف وفروق الجرد', name_en: 'Waste & Inventory Variance', type: 'EXPENSE', postable: 1, role: 'EXP_WASTE' },
      { code: '5901', name_ar: 'خصومات مسموح بها', name_en: 'Allowed Discounts', type: 'EXPENSE', postable: 1, role: 'EXP_DISCOUNT' }
    ];

    const coaIds: Record<string, number> = {};
    for (const acc of coaSeed) {
      const res = db.prepare(`
        INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, is_postable, system_role)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(propertyId, acc.code, acc.name_ar, acc.name_en, acc.type, acc.postable, acc.role);
      coaIds[acc.code] = Number(res.lastInsertRowid);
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
      db.prepare('INSERT INTO cost_centers (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(
        propertyId, cc.code, cc.name_ar, cc.name_en
      );
    }

    // Fiscal Period (current year open)
    const today = formatDateISO();
    const currentYear = today.slice(0, 4);
    db.prepare(`
      INSERT INTO fiscal_periods (property_id, period_name, start_date, end_date, status)
      VALUES (?, ?, ?, ?, 'OPEN')
    `).run(propertyId, `FY ${currentYear}`, `${currentYear}-01-01`, `${currentYear}-12-31`);

    // Cash Boxes — hierarchy (migration 011): CB-FB / CB-LAUNDRY are
    // sub-boxes of CB-MAIN; CB-INSTAPAY / CB-VODACASH are wallets
    // (box_type BANK + provider set — there is no box_type WALLET).
    // CB-INSTAPAY is shared: linked to FB + FRONT_DESK, default FRONT_DESK.
    // Cash reality (migration 021): ONE shared cash container
    // (CNT-CB-FB, 'النقدية المشتركة') serves CB-FD + CB-FB +
    // CB-LAUNDRY + CB-TOURS — its 23,000 = 15,000 (FD) + 5,000 (FB) +
    // 3,000 (LAUNDRY) and is counted once. Migration 023: each box
    // now holds its OWN portion of the shared pot as its opening
    // balance (FD 15,000 / FB 5,000 / LAUNDRY 3,000 / TOURS 0), so
    // a box total is the sum of its containers' portions and the
    // box grand total is still 503,000.
    const cashBoxes = [
      { code: 'CB-MAIN', name_ar: 'الخزينة الرئيسية', name_en: 'Main Treasury', type: 'CASH', acc: '1101', open: 100000, parent: null as string | null, dept: 'ADMIN', provider: '', shared: 0, links: [['ADMIN', 1]] as Array<[string, number]> },
      { code: 'CB-FD', name_ar: 'خزينة الاستقبال', name_en: 'Front Desk Cash Drawer', type: 'CASH', acc: '1102', open: 15000, parent: null, dept: 'FRONT_DESK', provider: '', shared: 0, links: [['FRONT_DESK', 1]] as Array<[string, number]> },
      { code: 'CB-BANK', name_ar: 'الحساب البنكي الرئيسي', name_en: 'Main Bank Account', type: 'BANK', acc: '1110', open: 350000, parent: null, dept: 'ADMIN', provider: '', shared: 0, links: [['ADMIN', 1]] as Array<[string, number]> },
      { code: 'CB-POS', name_ar: 'حساب تسوية البطاقات', name_en: 'Card Terminal Clearing', type: 'POS_SETTLEMENT', acc: '1120', open: 0, parent: null, dept: 'FRONT_DESK', provider: '', shared: 0, links: [['FRONT_DESK', 1]] as Array<[string, number]> },
      { code: 'CB-FB', name_ar: 'خزينة البوفيه', name_en: 'Buffet Cash Box', type: 'CASH', acc: '1103', open: 5000, parent: 'CB-MAIN', dept: 'FB', provider: '', shared: 1, links: [['FB', 1]] as Array<[string, number]> },
      { code: 'CB-LAUNDRY', name_ar: 'خزينة اللاندري', name_en: 'Laundry Cash Box', type: 'CASH', acc: '1104', open: 3000, parent: 'CB-MAIN', dept: 'LAUNDRY', provider: '', shared: 0, links: [['LAUNDRY', 1]] as Array<[string, number]> },
      { code: 'CB-TOURS', name_ar: 'خزينة الرحلات', name_en: 'Tours Cash Box', type: 'CASH', acc: '1105', open: 0, parent: 'CB-MAIN', dept: 'TOURS', provider: '', shared: 0, links: [['TOURS', 1]] as Array<[string, number]> },
      { code: 'CB-INSTAPAY', name_ar: 'محفظة إنستا باي', name_en: 'InstaPay Wallet', type: 'BANK', acc: '1111', open: 20000, parent: null, dept: 'FRONT_DESK', provider: 'INSTAPAY', shared: 1, links: [['FRONT_DESK', 1], ['FB', 0]] as Array<[string, number]> },
      { code: 'CB-VODACASH', name_ar: 'محفظة فودافون كاش', name_en: 'Vodafone Cash Wallet', type: 'BANK', acc: '1112', open: 10000, parent: null, dept: 'FRONT_DESK', provider: 'VODAFONE_CASH', shared: 0, links: [['FRONT_DESK', 1]] as Array<[string, number]> }
    ];
    const cashBoxIds: Record<string, number> = {};
    for (const cb of cashBoxes) {
      const res = db.prepare(`
        INSERT INTO cash_boxes (property_id, code, name_ar, name_en, box_type, currency, account_id, opening_balance, current_balance, parent_box_id, department, provider, account_ref, is_shared)
        VALUES (?, ?, ?, ?, ?, 'EGP', ?, ?, ?, ?, ?, ?, '', ?)
      `).run(propertyId, cb.code, cb.name_ar, cb.name_en, cb.type, coaIds[cb.acc], cb.open, cb.open, cb.parent ? cashBoxIds[cb.parent] : null, cb.dept, cb.provider, cb.shared);
      const boxId = Number(res.lastInsertRowid);
      cashBoxIds[cb.code] = boxId;
      for (const [dept, isDefault] of cb.links) {
        db.prepare('INSERT INTO cash_box_departments (property_id, cash_box_id, department, is_default) VALUES (?, ?, ?, ?)').run(
          propertyId, boxId, dept, isDefault
        );
      }
    }

    // Cash containers (migration 015 + 021): one container per cash box,
    // carrying the box's balance, currency and GL account — EXCEPT the
    // four boxes that share the ONE cash container: CB-FD, CB-LAUNDRY
    // and CB-TOURS have no own container; they use CNT-CB-FB
    // ('النقدية المشتركة', 23,000 = 15,000 FD + 5,000 FB + 3,000
    // LAUNDRY), linked to all four boxes and counted once in totals.
    // The shared InstaPay wallet becomes ONE shared container linked
    // to the boxes of the departments it serves (FRONT_DESK→CB-FD,
    // FB→CB-FB) — its 20,000 is counted once in totals, not once per
    // department, and it sits in full in its primary box (the other
    // links start at portion 0). Migration 023: a container's total
    // is the sum of its per-box portions (cash_box_containers.
    // balance); the opening money is recorded per box, so the
    // portions are derivable from history alone.
    const deptBoxCode: Record<string, string> = { FRONT_DESK: 'CB-FD', FB: 'CB-FB', LAUNDRY: 'CB-LAUNDRY', ADMIN: 'CB-MAIN' };
    const SHARED_CASH_BOX_CODES = ['CB-FD', 'CB-FB', 'CB-LAUNDRY', 'CB-TOURS'];
    for (const cb of cashBoxes) {
      // No own container for the boxes served by the shared cash pot.
      if (cb.code === 'CB-FD' || cb.code === 'CB-LAUNDRY' || cb.code === 'CB-TOURS') continue;
      const boxId = cashBoxIds[cb.code];
      const kind = cb.provider === 'INSTAPAY' ? 'INSTAPAY' : cb.provider ? 'WALLET' : cb.type === 'BANK' ? 'BANK' : cb.type === 'POS_SETTLEMENT' ? 'OTHER' : 'CASH';
      const isSharedCash = cb.code === 'CB-FB';
      // The shared cash container's total is the sum of its boxes'
      // portions (15,000 FD + 5,000 FB + 3,000 LAUNDRY + 0 TOURS =
      // 23,000); any other container's opening is its own box's.
      const containerOpen = isSharedCash
        ? SHARED_CASH_BOX_CODES.reduce((s, code) => s + (cashBoxes.find((b) => b.code === code)?.open || 0), 0)
        : cb.open;
      const res = db.prepare(`
        INSERT INTO cash_containers (property_id, code, name_ar, name_en, kind, currency, account_id, opening_balance, current_balance, primary_box_id, provider, account_ref, is_shared, is_mirror)
        VALUES (?, ?, ?, ?, ?, 'EGP', ?, ?, ?, ?, ?, '', ?, 1)
      `).run(
        propertyId, `CNT-${cb.code}`,
        isSharedCash ? 'النقدية المشتركة' : cb.name_ar,
        isSharedCash ? 'Shared Cash' : cb.name_en,
        kind, coaIds[cb.acc], containerOpen, containerOpen, boxId, cb.provider, isSharedCash ? 1 : cb.shared
      );
      const containerId = Number(res.lastInsertRowid);
      const linkBoxIds = new Set<number>([boxId]);
      if (isSharedCash) {
        for (const code of SHARED_CASH_BOX_CODES) linkBoxIds.add(cashBoxIds[code]);
      } else if (cb.shared) {
        for (const [dept] of cb.links) {
          const target = deptBoxCode[dept] ? cashBoxIds[deptBoxCode[dept]] : undefined;
          if (target) linkBoxIds.add(target);
        }
      }
      // Migration 023: each link carries its portion balance. The
      // shared cash pot is split across its boxes (FD 15,000 / FB
      // 5,000 / LAUNDRY 3,000 / TOURS 0); any other container sits in
      // full in its own box and at 0 in its other linked boxes.
      const boxCodeById = new Map<number, string>(Object.entries(cashBoxIds).map(([code, id]) => [id, code]));
      const boxOpenByCode = new Map<string, number>(cashBoxes.map((b) => [b.code, b.open]));
      for (const linkBoxId of linkBoxIds) {
        const portion = isSharedCash
          ? (boxOpenByCode.get(boxCodeById.get(linkBoxId) || '') || 0)
          : (linkBoxId === boxId ? cb.open : 0);
        db.prepare('INSERT INTO cash_box_containers (property_id, cash_box_id, container_id, balance) VALUES (?, ?, ?, ?)').run(propertyId, linkBoxId, containerId, portion);
      }
      if (isSharedCash) {
        // One OPENING movement per box, so the portions are
        // derivable from history (no merge journal exists on a
        // fresh seed).
        let running = 0;
        for (const code of SHARED_CASH_BOX_CODES) {
          const boxOpen = boxOpenByCode.get(code) || 0;
          if (boxOpen <= 0) continue;
          running += boxOpen;
          db.prepare(`
            INSERT INTO cash_container_transactions (property_id, container_id, cash_box_id, tx_type, amount, signed_amount, balance_after, currency, description)
            VALUES (?, ?, ?, 'OPENING', ?, ?, ?, 'EGP', ?)
          `).run(propertyId, containerId, cashBoxIds[code], boxOpen, boxOpen, running, `رصيد افتتاحي — الحاوية النقدية المشتركة (CNT-${cb.code}) — حصة ${code}`);
        }
      } else if (cb.open > 0) {
        db.prepare(`
          INSERT INTO cash_container_transactions (property_id, container_id, cash_box_id, tx_type, amount, signed_amount, balance_after, currency, description)
          VALUES (?, ?, ?, 'OPENING', ?, ?, ?, 'EGP', ?)
        `).run(propertyId, containerId, boxId, cb.open, cb.open, cb.open, `رصيد افتتاحي — حاوية ${cb.name_ar} (CNT-${cb.code})`);
      }
    }

    // Opening Capital Journal Entry (balanced!) — 503,000:
    // الرئيسية 100,000 + البنك 350,000 + النقدية المشتركة 23,000
    // (15,000 استقبال + 5,000 بوفيه + 3,000 لاندري) + إنستاباي
    // 20,000 + فودافون كاش 10,000. حصص الحاوية المشتركة موزعة على
    // خزائنها (استقبال 15,000 / بوفيه 5,000 / لاندري 3,000).
    const openTotal = 100000 + 350000 + 23000 + 20000 + 10000;
    const jeOpen = db.prepare(`
      INSERT INTO journal_entries (
        property_id, entry_number, entry_date, source_module, reference_number, description,
        status, total_debit, total_credit, created_by, approved_by
      ) VALUES (?, 'JE-OPEN-001', ?, 'ACCOUNTING', 'OPENING', 'قيد الأرصدة الافتتاحية للخزائن والبنوك', 'POSTED', ?, ?, ?, ?)
    `).run(propertyId, `${currentYear}-01-01`, openTotal, openTotal, userIds.admin, userIds.acc_manager);
    const jeOpenId = Number(jeOpen.lastInsertRowid);
    db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, 0, ?)').run(jeOpenId, coaIds['1101'], 100000, 'رصيد افتتاحي الخزينة الرئيسية');
    db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, 0, ?)').run(jeOpenId, coaIds['1110'], 350000, 'رصيد افتتاحي البنك');
    db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, 0, ?)').run(jeOpenId, coaIds['1103'], 23000, 'رصيد افتتاحي الحاوية النقدية المشتركة (استقبال + بوفيه + لاندري)');
    db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, 0, ?)').run(jeOpenId, coaIds['1111'], 20000, 'رصيد افتتاحي محفظة إنستا باي');
    db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, 0, ?)').run(jeOpenId, coaIds['1112'], 10000, 'رصيد افتتاحي محفظة فودافون كاش');
    db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, 0, ?, ?)').run(jeOpenId, coaIds['3101'], openTotal, 'رأس المال الافتتاحي');

    // Approval Rules
    const rules = [
      { op: 'PAYMENT_RECEIPT', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'EXPENSE_PAYMENT', min: 0, max: null, levels: 1, r1: 'ACCOUNTING_MANAGER', r2: null, sod: 1 },
      { op: 'REFUND', min: 0, max: null, levels: 2, r1: 'FRONT_DESK_MANAGER', r2: 'ACCOUNTING_MANAGER', sod: 1 },
      { op: 'EXCEPTIONAL_DISCOUNT', min: 0, max: null, levels: 1, r1: 'HOTEL_MANAGER', r2: null, sod: 1 },
      { op: 'INVOICE_VOID', min: 0, max: null, levels: 1, r1: 'ACCOUNTING_MANAGER', r2: null, sod: 1 },
      { op: 'RATE_OVERRIDE', min: 0, max: null, levels: 1, r1: 'FRONT_DESK_MANAGER', r2: null, sod: 1 },
      { op: 'CASH_ADJUSTMENT', min: 0, max: null, levels: 1, r1: 'ACCOUNTING_MANAGER', r2: null, sod: 1 },
      { op: 'INVENTORY_ADJUSTMENT', min: 0, max: null, levels: 1, r1: 'ACCOUNTING_MANAGER', r2: null, sod: 1 },
      { op: 'BOOKING_CANCEL_FEE', min: 0, max: null, levels: 1, r1: 'FRONT_DESK_MANAGER', r2: null, sod: 1 }
    ];
    for (const r of rules) {
      db.prepare(`
        INSERT INTO approval_rules (
          property_id, operation_type, min_amount, max_amount, required_levels,
          approver_role_code, second_approver_role_code, require_sod
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(propertyId, r.op, r.min, r.max, r.levels, r.r1, r.r2, r.sod);
    }

    // 5. Buildings, Floors, Room Types, Rooms
    const b1 = Number(db.prepare('INSERT INTO buildings (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(propertyId, 'MAIN', 'المبنى الرئيسي', 'Main Tower').lastInsertRowid);
    const b2 = Number(db.prepare('INSERT INTO buildings (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(propertyId, 'NILE', 'جناح النيل', 'Nile Wing').lastInsertRowid);

    const f1 = Number(db.prepare('INSERT INTO floors (property_id, building_id, floor_number, name_ar, name_en) VALUES (?, ?, 1, ?, ?)').run(propertyId, b1, 'الدور الأول', '1st Floor').lastInsertRowid);
    const f2 = Number(db.prepare('INSERT INTO floors (property_id, building_id, floor_number, name_ar, name_en) VALUES (?, ?, 2, ?, ?)').run(propertyId, b1, 'الدور الثاني', '2nd Floor').lastInsertRowid);
    const f3 = Number(db.prepare('INSERT INTO floors (property_id, building_id, floor_number, name_ar, name_en) VALUES (?, ?, 1, ?, ?)').run(propertyId, b2, 'الدور الأرضي - نيل', 'Nile Ground').lastInsertRowid);

    const rtStd = Number(db.prepare(`
      INSERT INTO room_types (property_id, code, name_ar, name_en, base_rate, max_adults, max_children, amenities_json, description_ar, description_en)
      VALUES (?, 'STD', 'غرفة قياسية', 'Standard Room', 1800, 2, 1, '["WiFi","AC","TV","MiniBar"]', 'غرفة مريحة مطلة على الحديقة', 'Comfortable garden view room')
    `).run(propertyId).lastInsertRowid);
    const rtDlx = Number(db.prepare(`
      INSERT INTO room_types (property_id, code, name_ar, name_en, base_rate, max_adults, max_children, amenities_json, description_ar, description_en)
      VALUES (?, 'DLX', 'غرفة ديلوكس مطلة على النيل', 'Deluxe Nile View', 2600, 2, 2, '["WiFi","AC","SmartTV","Balcony","Safe","CoffeeMaker"]', 'غرفة واسعة بإطلالة مباشرة على النيل', 'Spacious room with Nile view balcony')
    `).run(propertyId).lastInsertRowid);
    const rtSuite = Number(db.prepare(`
      INSERT INTO room_types (property_id, code, name_ar, name_en, base_rate, max_adults, max_children, amenities_json, description_ar, description_en)
      VALUES (?, 'SUITE', 'جناح ملكي', 'Royal Suite', 4800, 4, 2, '["WiFi","AC","SmartTV","Balcony","Jacuzzi","LivingRoom","Butler"]', 'جناح فاخر بصالة معيشة وجاكوزي', 'Luxury suite with living area and jacuzzi')
    `).run(propertyId).lastInsertRowid);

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
      const res = db.prepare(`
        INSERT INTO rooms (property_id, building_id, floor_id, room_type_id, room_number, status, amenities_json)
        VALUES (?, ?, ?, ?, ?, ?, '["WiFi","AC","TV"]')
      `).run(propertyId, r.b, r.f, r.rt, r.num, r.status);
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
      const res = db.prepare(`
        INSERT INTO rooms (property_id, building_id, floor_id, room_type_id, room_number, status, amenities_json, base_rate_override, bathroom_type)
        VALUES (?, ?, ?, ?, ?, 'AVAILABLE', '["WiFi","AC","TV"]', ?, 'EXTERNAL')
      `).run(propertyId, b1, f2, r.rt, r.num, r.rate);
      const rid = Number(res.lastInsertRowid);
      roomIds[r.num] = rid;
      suiteRoomIds.push(rid);
    }
    const suiteId = Number(db.prepare(`
      INSERT INTO suites (property_id, code, name_ar, name_en, building_id, floor_id, whole_rate, max_adults, max_children, description_ar, description_en)
      VALUES (?, 'SUITE-FAM', 'السويت العائلي', 'Family Suite', ?, ?, 3000, 6, 4, 'سويت من 3 غرف بحمام خارجي — يباع كاملاً أو غرفة غرفة', '3-room suite with external bathroom — bookable as a whole or room by room')
    `).run(propertyId, b1, f2).lastInsertRowid);
    suiteRoomIds.forEach((rid, idx) => {
      db.prepare('INSERT INTO suite_rooms (property_id, suite_id, room_id, sort_order) VALUES (?, ?, ?, ?)')
        .run(propertyId, suiteId, rid, idx);
    });

    // Booking Sources & Corporate Accounts & Rate Plans
    const srcDirect = Number(db.prepare('INSERT INTO booking_sources (property_id, code, name_ar, name_en, commission_rate) VALUES (?, ?, ?, ?, 0)').run(propertyId, 'DIRECT', 'حجز مباشر', 'Direct Walk-in / Phone').lastInsertRowid);
    db.prepare('INSERT INTO booking_sources (property_id, code, name_ar, name_en, commission_rate) VALUES (?, ?, ?, ?, 15)').run(propertyId, 'BOOKING_COM', 'بوكينج دوت كوم', 'Booking.com');
    db.prepare('INSERT INTO booking_sources (property_id, code, name_ar, name_en, commission_rate) VALUES (?, ?, ?, ?, 10)').run(propertyId, 'CORPORATE', 'تعاقد شركات', 'Corporate Contract');

    const corp1 = Number(db.prepare(`
      INSERT INTO corporate_accounts (property_id, code, name, contact_person, phone, email, credit_limit, discount_percent)
      VALUES (?, 'CORP-NILE', 'شركة النيل للسياحة والأعمال', 'أ. طارق فهمي', '+201001112233', 'corp@niletravel.example', 150000, 10)
    `).run(propertyId).lastInsertRowid);

    const rpBB = Number(db.prepare(`
      INSERT INTO rate_plans (property_id, code, name_ar, name_en, meal_plan, multiplier)
      VALUES (?, 'BAR-BB', 'السعر القياسي بالإفطار', 'Best Available Rate - B&B', 'BB', 1.0)
    `).run(propertyId).lastInsertRowid);
    db.prepare(`
      INSERT INTO rate_plans (property_id, code, name_ar, name_en, meal_plan, multiplier)
      VALUES (?, 'HB-SEASON', 'نصف إقامة موسمي', 'Half Board Seasonal', 'HB', 1.2)
    `).run(propertyId);
    db.prepare(`
      INSERT INTO rate_plans (property_id, code, name_ar, name_en, meal_plan, corporate_account_id, multiplier)
      VALUES (?, 'CORP-10', 'سعر تعاقد الشركات (خصم 10%)', 'Corporate Rate 10% Off', 'BB', ?, 0.9)
    `).run(propertyId, corp1);

    // 6. Warehouses, Items, Suppliers
    const whMain = Number(db.prepare('INSERT INTO warehouses (property_id, code, name_ar, name_en, department) VALUES (?, ?, ?, ?, ?)').run(propertyId, 'WH-MAIN', 'المخزن الرئيسي', 'Main Store', 'GENERAL').lastInsertRowid);
    const whFB = Number(db.prepare('INSERT INTO warehouses (property_id, code, name_ar, name_en, department) VALUES (?, ?, ?, ?, ?)').run(propertyId, 'WH-FB', 'مخزن المطبخ والبوفيه', 'Kitchen & Buffet Store', 'FB').lastInsertRowid);
    const whFridge = Number(db.prepare('INSERT INTO warehouses (property_id, code, name_ar, name_en, department) VALUES (?, ?, ?, ?, ?)').run(propertyId, 'WH-FRIDGE', 'ثلاجة البوفيه', 'Buffet Fridge', 'FB').lastInsertRowid);
    void whFridge;
    const whMaint = Number(db.prepare('INSERT INTO warehouses (property_id, code, name_ar, name_en, department) VALUES (?, ?, ?, ?, ?)').run(propertyId, 'WH-MAINT', 'مخزن الصيانة وقطع الغيار', 'Maintenance Store', 'MAINTENANCE').lastInsertRowid);

    const catFood = Number(db.prepare('INSERT INTO item_categories (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(propertyId, 'FOOD', 'مواد غذائية', 'Food Supplies').lastInsertRowid);
    const catBev = Number(db.prepare('INSERT INTO item_categories (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(propertyId, 'BEV', 'مشروبات وقهوة', 'Beverages').lastInsertRowid);
    const catParts = Number(db.prepare('INSERT INTO item_categories (property_id, code, name_ar, name_en) VALUES (?, ?, ?, ?)').run(propertyId, 'PARTS', 'قطع غيار ومستلزمات', 'Spare Parts').lastInsertRowid);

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
      const res = db.prepare(`
        INSERT INTO inventory_items (property_id, sku, barcode, name_ar, name_en, category_id, uom, reorder_level, avg_cost, pack_size, pack_unit)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(propertyId, it.sku, it.bc, it.ar, it.en, it.cat, it.uom, it.reorder, it.cost, (it as { packSize?: number }).packSize || 1, (it as { packUnit?: string }).packUnit || '');
      const iid = Number(res.lastInsertRowid);
      itemIds[it.sku] = iid;
      db.prepare(`
        INSERT INTO stock_balances (property_id, warehouse_id, item_id, quantity, avg_cost)
        VALUES (?, ?, ?, ?, ?)
      `).run(propertyId, it.wh, iid, it.qty, it.cost);
    }

    db.prepare(`
      INSERT INTO suppliers (property_id, code, name, contact_person, phone, email, tax_number)
      VALUES (?, 'SUP-DELTA', 'شركة الدلتا للتوريدات الفندقية', 'م. سمير جلال', '+201022334455', 'sales@deltasupply.example', '302-991-441')
    `).run(propertyId);
    const supTours = Number(db.prepare(`
      INSERT INTO suppliers (property_id, code, name, contact_person, phone, email, tax_number)
      VALUES (?, 'SUP-HORUS', 'حورس للسياحة والرحلات', 'أ. وائل عزت', '+201155667788', 'ops@horustours.example', '409-120-771')
    `).run(propertyId).lastInsertRowid);

    // 7. F&B Menu & Recipes
    const mcMain = Number(db.prepare('INSERT INTO menu_categories (property_id, name_ar, name_en, sort_order) VALUES (?, ?, ?, 1)').run(propertyId, 'الأطباق الرئيسية والبوفيه', 'Main Dishes & Buffet').lastInsertRowid);
    const mcDrinks = Number(db.prepare('INSERT INTO menu_categories (property_id, name_ar, name_en, sort_order) VALUES (?, ?, ?, 2)').run(propertyId, 'المشروبات والقهوة', 'Drinks & Coffee').lastInsertRowid);

    const miGrill = Number(db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-GRILL', 'وجبة دجاج مشوي مع أرز بسمتي', 'Grilled Chicken with Basmati Rice', 'LUNCH', 290, 62.5, ?, 'RECIPE')
    `).run(propertyId, mcMain, whFB).lastInsertRowid);
    db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 0.25)').run(miGrill, itemIds['FOOD-CHICK']);
    db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 0.30)').run(miGrill, itemIds['FOOD-RICE']);

    const miEspresso = Number(db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-ESP', 'إسبريسو دبل', 'Double Espresso', 'DRINKS', 75, 10.4, ?, 'RECIPE')
    `).run(propertyId, mcDrinks, whFB).lastInsertRowid);
    db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 0.02)').run(miEspresso, itemIds['BEV-COFFEE']);

    const miMango = Number(db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-MANGO', 'عصير مانجو طازج', 'Fresh Mango Juice', 'DRINKS', 85, 13.5, ?, 'RECIPE')
    `).run(propertyId, mcDrinks, whFB).lastInsertRowid);
    db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 0.30)').run(miMango, itemIds['BEV-JUICE']);

    // بن — the coffee from the Sof POS screenshot (4 × 60 = 240, cost 50 each).
    // No recipe: cost comes from cost_price (50 × qty), profit = sale − cost.
    db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-COFFEE', 'بن', 'Coffee (بن)', 'DRINKS', 60, 50, ?, 'NON_STOCK')
    `).run(propertyId, mcDrinks, whFB);

    db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-BUFFET-BF', 'بوفيه إفطار إضافي', 'Extra Breakfast Buffet', 'BREAKFAST', 350, 110, ?, 'NON_STOCK')
    `).run(propertyId, mcMain, whFB);

    // شاي حليب (RECIPE, sale 25): شاي أسود 5 جرام (2.00) + لبن بودرة
    // 15 جرام (13.50) + سكر 10 جرام (0.50) = تكلفة 16.00، ربح 9.00.
    const miTeaMilk = Number(db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-TEA-MILK', 'شاي حليب', 'Tea with Milk', 'DRINKS', 25, 16, ?, 'RECIPE')
    `).run(propertyId, mcDrinks, whFB).lastInsertRowid);
    db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 5)').run(miTeaMilk, itemIds['TEA-BLACK']);
    db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 15)').run(miTeaMilk, itemIds['MILK-POWDER']);
    db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 10)').run(miTeaMilk, itemIds['SUGAR']);

    // شاي أسود فتلة (STOCK, sale 5): 1 × كيس شاي = تكلفة 2.00، ربح 3.00.
    db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type, inventory_item_id, stock_qty_per_sale)
      VALUES (?, ?, 'FB-TEA-BAG', 'شاي أسود فتلة', 'Black Tea Bag', 'DRINKS', 5, 2, ?, 'STOCK', ?, 1)
    `).run(propertyId, mcDrinks, whFB, itemIds['TEA-BAG']);

    // علبة إفطار (RECIPE bundle, sale 60): نستو 8 + عصير 12 + باتيه 10
    // + فينو 3 + مربى 5 = تكلفة 38.00، ربح 22.00. بيعها يخصم كل المكونات.
    const miBfBox = Number(db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-BF-BOX', 'علبة إفطار', 'Breakfast Box', 'BREAKFAST', 60, 38, ?, 'RECIPE')
    `).run(propertyId, mcMain, whFB).lastInsertRowid);
    db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(miBfBox, itemIds['CHEESE-NESTO']);
    db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(miBfBox, itemIds['JUICE-BOX']);
    db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(miBfBox, itemIds['PATTY']);
    db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(miBfBox, itemIds['FINO']);
    db.prepare('INSERT INTO recipe_ingredients (menu_item_id, inventory_item_id, quantity) VALUES (?, ?, 1)').run(miBfBox, itemIds['JAM']);

    // وجبة لحم من مطعم خارجي (NON_STOCK, sale 220, cost 170, profit 50):
    // لا خصم مخزني؛ الـ 170 تُدفع للمطعم من الخزينة كمشتريات خارجية.
    db.prepare(`
      INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
      VALUES (?, ?, 'FB-LUNCH-MEAT', 'وجبة لحم (من مطعم خارجي)', 'Meat Meal (outside restaurant)', 'LUNCH', 220, 170, ?, 'NON_STOCK')
    `).run(propertyId, mcMain, whFB);

    // 8. Laundry Services
    db.prepare(`INSERT INTO laundry_services (property_id, code, name_ar, name_en, price, cost_estimate) VALUES (?, 'LND-SHIRT', 'غسيل وكوي قميص', 'Shirt Wash & Iron', 65, 15)`).run(propertyId);
    db.prepare(`INSERT INTO laundry_services (property_id, code, name_ar, name_en, price, cost_estimate) VALUES (?, 'LND-SUIT', 'تنظيف جاف بدلة كاملة', 'Full Suit Dry Clean', 220, 55)`).run(propertyId);
    db.prepare(`INSERT INTO laundry_services (property_id, code, name_ar, name_en, price, cost_estimate) VALUES (?, 'LND-DRESS', 'غسيل وكوي فستان', 'Dress Wash & Press', 180, 45)`).run(propertyId);

    // 9. Tours
    db.prepare(`
      INSERT INTO tours (property_id, code, name_ar, name_en, supplier_id, guide_name, transport_info, capacity, adult_price, child_price, cost_per_person, commission_percent)
      VALUES (?, 'TOUR-PYRAMIDS', 'رحلة الأهرامات والمتحف المصري', 'Pyramids & Egyptian Museum Tour', ?, 'أ. حسام رشوان', 'حافلة سياحية مكيفة #A12', 24, 1450, 750, 850, 12)
    `).run(propertyId, supTours);
    db.prepare(`
      INSERT INTO tours (property_id, code, name_ar, name_en, supplier_id, guide_name, transport_info, capacity, adult_price, child_price, cost_per_person, commission_percent)
      VALUES (?, 'TOUR-NILE-CRUISE', 'رحلة عشاء نيلية فاخرة', 'Luxury Nile Dinner Cruise', ?, 'أ. نيفين كمال', 'مركب فرعوني VIP', 40, 1100, 600, 620, 15)
    `).run(propertyId, supTours);

    // 10. Synthetic Guests & Active Reservations (Today + Upcoming)
    const g1 = Number(db.prepare(`
      INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, date_of_birth, phone, email, vip_level, created_by)
      VALUES (?, 'GST-1001', 'Khaled Mansour El-Sayed', 'خالد منصور السيد', 'NATIONAL_ID', '29005140102345', 'Egyptian', '1990-05-14', '+201009998877', 'khaled.m@example.com', 'VIP', ?)
    `).run(propertyId, userIds.reception).lastInsertRowid);

    const g2 = Number(db.prepare(`
      INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, date_of_birth, phone, email, vip_level, created_by)
      VALUES (?, 'GST-1002', 'Elena Rostova', 'إيلينا روستوفا', 'PASSPORT', 'P77889921', 'Russian', '1988-09-22', '+79165550199', 'elena.r@example.com', 'STANDARD', ?)
    `).run(propertyId, userIds.reception).lastInsertRowid);

    const g3 = Number(db.prepare(`
      INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, date_of_birth, phone, email, company_id, vip_level, created_by)
      VALUES (?, 'GST-1003', 'Tarek Abdelrahman', 'طارق عبد الرحمن', 'NATIONAL_ID', '28511020104411', 'Egyptian', '1985-11-02', '+201223334455', 'tarek.a@example.com', ?, 'GOLD', ?)
    `).run(propertyId, corp1, userIds.reception).lastInsertRowid);

    const yesterday = addDaysISO(today, -1);
    const tomorrow = addDaysISO(today, 1);
    const in3Days = addDaysISO(today, 3);

    // Checked-in booking in 101 & 201
    const bk1 = Number(db.prepare(`
      INSERT INTO bookings (property_id, booking_number, primary_guest_id, booking_source_id, rate_plan_id, status, currency, created_by)
      VALUES (?, 'BK-2026-0001', ?, ?, ?, 'CHECKED_IN', 'EGP', ?)
    `).run(propertyId, g1, srcDirect, rpBB, userIds.reception).lastInsertRowid);

    const stay1 = Number(db.prepare(`
      INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan, check_in_date, check_out_date, actual_check_in_at, adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount, status)
      VALUES (?, ?, 'ST-2026-0001-1', ?, ?, ?, 'BB', ?, ?, datetime('now','-1 day'), 2, 1800, 5400, 0, 0, 5400, 'CHECKED_IN')
    `).run(propertyId, bk1, roomIds['101'], rtStd, rpBB, yesterday, in3Days).lastInsertRowid);
    db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)').run(stay1, g1);
    db.prepare(`
      INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id, description, quantity, unit_price, tax_amount, total_amount, charge_date, created_by)
      VALUES (?, ?, ?, ?, 'ROOM', 'RESERVATIONS', ?, 'إقامة غرفة 101 (3 ليالي)', 3, 1800, 0, 5400, ?, ?)
    `).run(propertyId, bk1, stay1, g1, String(stay1), yesterday, userIds.reception);

    // Arrival today (Room 202)
    const bk2 = Number(db.prepare(`
      INSERT INTO bookings (property_id, booking_number, primary_guest_id, booking_source_id, rate_plan_id, status, currency, created_by)
      VALUES (?, 'BK-2026-0002', ?, ?, ?, 'CONFIRMED', 'EGP', ?)
    `).run(propertyId, g2, srcDirect, rpBB, userIds.reception).lastInsertRowid);

    const stay2 = Number(db.prepare(`
      INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan, check_in_date, check_out_date, adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount, status)
      VALUES (?, ?, 'ST-2026-0002-1', ?, ?, ?, 'BB', ?, ?, 2, 2600, 7800, 0, 0, 7800, 'CONFIRMED')
    `).run(propertyId, bk2, roomIds['202'], rtDlx, rpBB, today, in3Days).lastInsertRowid);
    db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)').run(stay2, g2);

    // Departure today (Room 201)
    const bk3 = Number(db.prepare(`
      INSERT INTO bookings (property_id, booking_number, primary_guest_id, booking_source_id, corporate_account_id, rate_plan_id, status, currency, created_by)
      VALUES (?, 'BK-2026-0003', ?, ?, ?, ?, 'CHECKED_IN', 'EGP', ?)
    `).run(propertyId, g3, srcDirect, corp1, rpBB, userIds.reception).lastInsertRowid);

    const stay3 = Number(db.prepare(`
      INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan, check_in_date, check_out_date, actual_check_in_at, adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount, status)
      VALUES (?, ?, 'ST-2026-0003-1', ?, ?, ?, 'BB', ?, ?, datetime('now','-2 day'), 1, 2600, 5200, 0, 0, 5200, 'CHECKED_IN')
    `).run(propertyId, bk3, roomIds['201'], rtDlx, rpBB, addDaysISO(today, -2), today).lastInsertRowid);
    db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)').run(stay3, g3);
    db.prepare(`
      INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id, description, quantity, unit_price, tax_amount, total_amount, charge_date, created_by)
      VALUES (?, ?, ?, ?, 'ROOM', 'RESERVATIONS', ?, 'إقامة غرفة 201 (ليلتان)', 2, 2600, 0, 5200, ?, ?)
    `).run(propertyId, bk3, stay3, g3, String(stay3), addDaysISO(today, -2), userIds.reception);

    // Housekeeping & Maintenance tasks matching room states
    db.prepare(`
      INSERT INTO housekeeping_tasks (property_id, room_id, task_type, assigned_to, status, checklist_json, notes)
      VALUES (?, ?, 'CHECKOUT_CLEAN', ?, 'PENDING', '[{"item":"تغيير الملاءات","done":false},{"item":"تعقيم الحمام","done":false},{"item":"فحص الميني بار","done":false}]', 'مغادرة مبكرة - يرجى التجهيز')
    `).run(propertyId, roomIds['103'], userIds.housekeeping);
    db.prepare(`
      INSERT INTO housekeeping_tasks (property_id, room_id, task_type, assigned_to, status, checklist_json, started_at)
      VALUES (?, ?, 'DEEP_CLEAN', ?, 'IN_PROGRESS', '[{"item":"تنظيف الجاكوزي","done":true},{"item":"تلميع الزجاج","done":false}]', datetime('now','-20 minutes'))
    `).run(propertyId, roomIds['204'], userIds.housekeeping);

    db.prepare(`
      INSERT INTO maintenance_requests (property_id, ticket_number, room_id, category, priority, title, description, assigned_to, stop_sale_room, status, reported_by)
      VALUES (?, 'MNT-2026-001', ?, 'PLUMBING', 'HIGH', 'تسريب في محبس المياه الرئيسي بالحمام', 'تم إيقاف الغرفة لحين استبدال المحبس', ?, 1, 'IN_PROGRESS', ?)
    `).run(propertyId, roomIds['302'], userIds.maintenance, userIds.housekeeping);

    // Employees
    const empSeed = [
      { code: 'EMP-001', uid: userIds.reception, name: 'عمر خالد', dept: 'الاستقبال', title: 'موظف استقبال أول', salary: 9500, shift: 'MORNING' },
      { code: 'EMP-002', uid: userIds.housekeeping, name: 'فاطمة السيد', dept: 'النظافة', title: 'مشرفة الغرف', salary: 7800, shift: 'MORNING' },
      { code: 'EMP-003', uid: userIds.maintenance, name: 'مصطفى بدر', dept: 'الصيانة', title: 'فني صيانة عام', salary: 8500, shift: 'DAY' },
      { code: 'EMP-004', uid: userIds.buffet, name: 'منى علي', dept: 'المطعم والبوفيه', title: 'مسؤولة بوفيه', salary: 7500, shift: 'MORNING' }
    ];
    for (const e of empSeed) {
      db.prepare(`
        INSERT INTO employees (property_id, employee_code, user_id, full_name, department, job_title, hire_date, base_salary, shift_name)
        VALUES (?, ?, ?, ?, ?, ?, '2025-01-15', ?, ?)
      `).run(propertyId, e.code, e.uid, e.name, e.dept, e.title, e.salary, e.shift);
    }

    // Seed one sample pending payment approval so manager immediately sees real workflow
    const payRes = db.prepare(`
      INSERT INTO payments (
        property_id, payment_number, direction, booking_id, stay_id, guest_id, cash_box_id,
        payment_method, amount, currency, status, gateway_status, notes, recorded_by
      ) VALUES (?, 'PAY-2026-0001', 'INBOUND', ?, ?, ?, (SELECT id FROM cash_boxes WHERE code='CB-FD' AND property_id=?), 'CASH', 2000, 'EGP', 'PENDING_APPROVAL', 'NOT_APPLICABLE', 'عربون إقامة غرفة 101', ?)
    `).run(propertyId, bk1, stay1, g1, propertyId, userIds.reception);
    const payId = Number(payRes.lastInsertRowid);

    const arRes = db.prepare(`
      INSERT INTO approval_requests (
        property_id, request_number, operation_type, entity_type, entity_id,
        booking_id, guest_id, cash_box_id, payment_method, amount, currency,
        reason, payload_json, status, required_levels, requested_by
      ) VALUES (?, 'APR-2026-0001', 'PAYMENT_RECEIPT', 'PAYMENT', ?, ?, ?, (SELECT id FROM cash_boxes WHERE code='CB-FD' AND property_id=?), 'CASH', 2000, 'EGP', 'تحصيل عربون نقدي من النزيل خالد منصور', ?, 'PENDING_APPROVAL', 1, ?)
    `).run(propertyId, String(payId), bk1, g1, propertyId, JSON.stringify({ payment_id: payId, booking_id: bk1, stay_id: stay1, amount: 2000 }), userIds.reception);
    db.prepare('UPDATE payments SET approval_request_id = ? WHERE id = ?').run(Number(arRes.lastInsertRowid), payId);

    db.prepare(`
      INSERT INTO notifications (
        property_id, target_role_code, category, severity, title_ar, title_en, body_ar, body_en, link_route, entity_type, entity_id
      ) VALUES (?, 'HOTEL_MANAGER', 'APPROVAL', 'warning', 'دفعة جديدة بانتظار الاعتماد', 'New Payment Pending Approval', 'طلب اعتماد دفعة نقدية بقيمة 2000 EGP للحجز BK-2026-0001', 'Cash payment of 2000 EGP for BK-2026-0001 awaits approval', '/approvals', 'APPROVAL_REQUEST', ?)
    `).run(propertyId, String(arRes.lastInsertRowid));
  });
}
