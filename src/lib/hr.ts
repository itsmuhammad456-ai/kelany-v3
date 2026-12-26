
/**
 * HR + Roles & Users — shared types, labels and permission helpers.
 * Built against design §9 (server/routes/hrRoutes.ts + adminRoutes.ts).
 * The backend builds those endpoints in parallel; every response is
 * read defensively (optional fields, `??` fallbacks) so a missing or
 * reshaped field degrades to a clear empty state, never a crash.
 */

// ---- Permissions (design §6.3 new codes, with legacy fallbacks) ----
export function hasAny(perms: string[] | undefined, ...codes: string[]): boolean {
  if (!perms) return false;
  const set = new Set(perms);
  return codes.some((c) => set.has(c));
}
export const canHrView = (p?: string[]) => hasAny(p, 'hr.view', 'hr.manage');
export const canHrManage = (p?: string[]) => hasAny(p, 'hr.manage', 'hr.employees.manage');
export const canEmployeesManage = (p?: string[]) => hasAny(p, 'hr.employees.manage', 'hr.manage');
export const canAttendanceView = (p?: string[]) => hasAny(p, 'hr.attendance.view', 'hr.view', 'hr.manage');
export const canAttendanceManage = (p?: string[]) => hasAny(p, 'hr.attendance.manual', 'hr.attendance.correct', 'hr.attendance.manage', 'hr.manage');
export const canManualAttendance = (p?: string[]) => hasAny(p, 'hr.attendance.manual', 'hr.attendance.manage', 'hr.manage');
export const canDevicesManage = (p?: string[]) => hasAny(p, 'hr.devices.manage', 'hr.manage');
export const canAdvancesRequest = (p?: string[]) => hasAny(p, 'hr.advances.request', 'hr.manage');
export const canAdvancesDisburse = (p?: string[]) => hasAny(p, 'hr.advances.disburse', 'hr.manage');
export const canPayrollPrepare = (p?: string[]) => hasAny(p, 'hr.payroll.prepare', 'hr.manage');
export const canPayrollPay = (p?: string[]) => hasAny(p, 'hr.payroll.pay', 'hr.manage');
export const canHrSettings = (p?: string[]) => hasAny(p, 'hr.settings.manage', 'admin.settings');
export const canUsersView = (p?: string[]) => hasAny(p, 'users.view', 'users.manage', 'admin.users');
export const canUsersManage = (p?: string[]) => hasAny(p, 'users.manage', 'admin.users');
export const canRolesView = (p?: string[]) => hasAny(p, 'roles.view', 'roles.manage', 'admin.users');
export const canRolesManage = (p?: string[]) => hasAny(p, 'roles.manage', 'admin.users');

// ---- Role-based gates the permission codes alone do NOT express ----
// (server enforces these too; the UI gate only hides buttons that
// would 403 — it never grants anything.)
export function isManagerRole(user?: { roleCode?: string } | null): boolean {
  return !!user && (user.roleCode === 'HOTEL_MANAGER' || user.roleCode === 'SYSTEM_ADMIN');
}
// Leave decisions are an Approvals Center action (approvals.decide),
// not an attendance action — FRONT_DESK_MANAGER / HOTEL_MANAGER hold it,
// HR_STAFF does not.
export const canDecideApprovals = (p?: string[]) => hasAny(p, 'hr.attendance.approve', 'hr.attendance.manage', 'hr.manage');
// Manual attendance corrections: server allows only manager / HR_STAFF /
// FRONT_DESK_MANAGER. hr.attendance.manage alone (receptionist) is NOT
// enough — attendance is fingerprint device + manager manual only.
export function canCorrectAttendance(user?: { roleCode?: string; permissions?: string[] } | null): boolean {
  if (!user) return false;
  return hasAny(user.permissions, 'hr.attendance.correct', 'hr.attendance.manage', 'hr.manage');
}

// ---- Money: salaries are REDACTED by the API for hr.view-only callers.
// Never render a redacted salary as 0.00 — show the hidden state. ----
/**
 * HR money display: EGP reads «ج.م» in Arabic mode (the shared
 * fmtMoney prints the raw code, which is fine elsewhere but reads as
 * English in the HR screens). Other currencies keep their code —
 * base currency comes from settings, never assumed.
 */
export function fmtHrMoney(amount: number | undefined | null, currency = 'EGP', ar = true): string {
  const num = Number(amount || 0);
  const label = ar && currency === 'EGP' ? 'ج.م' : currency;
  return `${num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${label}`;
}
export function moneyOrHidden(value: number | null | undefined, currency: string, ar = true): string {
  if (value === null || value === undefined) return ar ? 'مخفي' : 'Hidden';
  return fmtHrMoney(value, currency, ar);
}
export function salaryHidden(value: number | null | undefined): boolean {
  return value === null || value === undefined;
}

// ---- Employees ----
export interface Allowance {
  key: string;
  label_ar: string;
  amount: number;
}
export interface Employee {
  id: number;
  employee_code: string;
  full_name: string;
  department: string;
  job_title: string;
  phone?: string;
  hire_date?: string;
  base_salary?: number | null; // null = redacted for this caller
  shift_name?: string;
  is_active?: number;
  employment_status?: string; // ACTIVE | ON_LEAVE | SUSPENDED | TERMINATED
  national_id?: string;
  allowances?: Allowance[];
  allowances_json?: string;
  salary_effective_from?: string | null;
  user_id?: number | null;
  user_name?: string | null;
  username?: string | null;
  default_container_id?: number | null;
  device_person_id?: string;
  leave_policy?: string;
  leave_weekly_rest_days?: number;
  leave_rest_weekday?: number;
  leave_rest_rotating?: number;
  leave_monthly_days?: number;
  terminated_at?: string | null;
  // computed (server-side, may be absent)
  buffet_balance?: number | null;
  points_total?: number | null;
  open_advances_total?: number | null;
}
export function parseAllowances(e: Employee): Allowance[] {
  if (Array.isArray(e.allowances)) return e.allowances;
  try {
    const arr = JSON.parse(e.allowances_json || '[]') as Allowance[];
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}
export const EMP_STATUS_AR: Record<string, string> = {
  ACTIVE: 'نشط',
  ON_LEAVE: 'في إجازة',
  SUSPENDED: 'موقوف',
  TERMINATED: 'منتهي'
};

// ---- Attendance ----
export interface AttendanceRow {
  employee_id: number;
  employee_code?: string;
  full_name: string;
  department?: string;
  shift_name?: string;
  scheduled_start?: string;
  in_at?: string | null;
  out_at?: string | null;
  status: string; // PRESENT | LATE | ABSENT | LEAVE | REST | NOT_STARTED
  late_minutes?: number;
  method?: string;
  /** «نسي الخروج» — only after shift end + buffer (server-decided). */
  missing_checkout?: boolean;
  /** «داخل الآن» — punched in, not out, still inside the shift. */
  inside_now?: boolean;
  /** Day the row belongs to (month view -> correction prefill). */
  date?: string;
}
export interface AttendanceCounts {
  present: number;
  late: number;
  absent: number;
  onLeave: number;
  rest: number;
  notStarted: number;
  insideNow: number;
  notCheckedOut: number;
  total: number;
}
export const ATT_STATUS_AR: Record<string, string> = {
  PRESENT: 'حاضر',
  LATE: 'متأخر',
  ABSENT: 'غائب',
  LEAVE: 'إجازة',
  REST: 'راحة أسبوعية',
  NOT_STARTED: 'لسه ما بدأش',
  NOT_EMPLOYED: 'خارج الخدمة',
  NOT_CHECKED_OUT: 'نسي الخروج'
};
export const ATT_STATUS_EN: Record<string, string> = {
  PRESENT: 'Present', LATE: 'Late', ABSENT: 'Absent', LEAVE: 'On leave',
  REST: 'Weekly rest', NOT_STARTED: 'Not started yet', NOT_CHECKED_OUT: 'Forgot check-out'
};
/** Status label with an Arabic generic fallback — never a raw enum. */
export const attStatusLabel = (status: string, ar = true): string =>
  (ar ? ATT_STATUS_AR[status] : ATT_STATUS_EN[status]) || (ar ? 'حالة أخرى' : 'Other status');
export const ATT_STATUS_CLS: Record<string, string> = {
  PRESENT: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  LATE: 'bg-amber-100 text-amber-800 border-amber-200',
  ABSENT: 'bg-rose-100 text-rose-800 border-rose-200',
  LEAVE: 'bg-sky-100 text-sky-800 border-sky-200',
  REST: 'bg-teal-100 text-teal-800 border-teal-200',
  NOT_STARTED: 'bg-slate-100 text-slate-600 border-slate-200',
  NOT_EMPLOYED: 'bg-slate-100 text-slate-400 border-slate-200',
  NOT_CHECKED_OUT: 'bg-violet-100 text-violet-800 border-violet-200'
};
export interface MonthDay {
  date: string;
  status: string;
  in_at?: string | null;
  out_at?: string | null;
  late_minutes?: number;
  worked_hours?: number;
  method?: string;
  is_correction?: boolean;
  missing_checkout?: boolean;
  inside_now?: boolean;
  note?: string;
  /** Guardrail warnings: LONG_DAY | SHORT_REST | NO_WEEKLY_REST. */
  flags?: string[];
}

export const SHIFT_LABEL_AR: Record<string, string> = {
  MORNING: 'صباحي', DAY: 'نهاري', EVENING: 'مسائي', NIGHT: 'ليلي',
  SAHAR: 'سهر', SPLIT: 'بيني (مقسوم)', FLEXIBLE: 'غير محدد'
};
export const SHIFT_LABEL_EN: Record<string, string> = {
  MORNING: 'Morning', DAY: 'Day', EVENING: 'Evening', NIGHT: 'Night',
  SAHAR: 'Sahar', SPLIT: 'Split', FLEXIBLE: 'Flexible'
};
/** Shift label with an Arabic generic fallback — never the raw code. */
export const shiftLabel = (code?: string | null, ar = true): string =>
  !code ? '' : (ar ? SHIFT_LABEL_AR[code] : SHIFT_LABEL_EN[code]) || (ar ? 'وردية أخرى' : 'Other shift');

export const METHOD_AR: Record<string, string> = {
  FINGERPRINT: 'جهاز البصمة', QR: 'رمز الاستجابة', MANUAL: 'يدوي', KIOSK_PIN: 'لوحة أرقام'
};
export const METHOD_EN: Record<string, string> = {
  FINGERPRINT: 'Fingerprint device', QR: 'QR scan', MANUAL: 'Manual', KIOSK_PIN: 'Kiosk PIN'
};
/** Punch-method label with an Arabic generic fallback. */
export const methodLabel = (method?: string | null, ar = true): string =>
  !method ? '—' : (ar ? METHOD_AR[method] : METHOD_EN[method]) || (ar ? 'طريقة تسجيل أخرى' : 'Other method');

export const GUARDRAIL_FLAG_AR: Record<string, string> = {
  LONG_DAY: 'يوم عمل طويل جداً',
  SHORT_REST: 'راحة أقل من 8 ساعات بين الورديات',
  NO_WEEKLY_REST: 'بدون راحة أسبوعية (7 أيام متتالية)'
};
export const guardrailLabel = (flag: string, ar = true): string =>
  ar ? (GUARDRAIL_FLAG_AR[flag] || 'تنبيه آخر') : flag;

export interface ExtraShift {
  id: number;
  employee_id: number;
  employee_name?: string;
  employee_code?: string;
  covered_for_employee_id?: number | null;
  covered_for_name?: string | null;
  work_date: string;
  shift_code: string;
  source: string; // AUTO | MANUAL
  status: string; // PENDING | APPROVED | REJECTED
  hours: number;
  pay_mode: string;
  pay_multiplier: number;
  pay_amount: number | null;
  reason: string;
  decision_reason?: string;
  flags?: string[];
}
// ---- Response normalizers: the backend returns camelCase for the
// computed attendance/points shapes (todayBoard, computeMonthAttendance,
// pointsLeaderboard) while the DB rows stay snake_case. Every reader
// accepts both, so a field rename on either side degrades gracefully. ----
export function normalizeTodayRow(r: Record<string, unknown>): AttendanceRow {
  const status = String(r.status || 'ABSENT');
  return {
    employee_id: Number(r.employeeId ?? r.employee_id ?? 0),
    employee_code: String(r.employeeCode ?? r.employee_code ?? ''),
    full_name: String(r.fullName ?? r.full_name ?? ''),
    department: String(r.department ?? ''),
    shift_name: String(r.shiftName ?? r.shift_name ?? ''),
    scheduled_start: String(r.scheduledStart ?? r.scheduled_start ?? '') || undefined,
    in_at: (r.checkInAt ?? r.in_at ?? null) as string | null,
    out_at: (r.checkOutAt ?? r.out_at ?? null) as string | null,
    // Status stays PRESENT/LATE; «نسي الخروج»/«داخل الآن» ride as
    // separate flags so a late + no-exit employee shows both.
    status,
    late_minutes: Number(r.lateMinutes ?? r.late_minutes ?? 0),
    method: String(r.method ?? ''),
    missing_checkout: Boolean(r.missingCheckout ?? r.missing_checkout),
    inside_now: Boolean(r.insideNow ?? r.inside_now)
  };
}
export function normalizeMonthDay(d: Record<string, unknown>): MonthDay {
  return {
    date: String(d.date || ''),
    status: String(d.status || 'ABSENT'),
    in_at: (d.checkInAt ?? d.in_at ?? null) as string | null,
    out_at: (d.checkOutAt ?? d.out_at ?? null) as string | null,
    late_minutes: Number(d.lateMinutes ?? d.late_minutes ?? 0),
    worked_hours: Number(d.workedHours ?? d.worked_hours ?? 0),
    method: String(d.method ?? ''),
    is_correction: (d.is_correction || d.isCorrection) ? true : undefined,
    missing_checkout: Boolean(d.missingCheckout ?? d.missing_checkout),
    inside_now: Boolean(d.insideNow ?? d.inside_now),
    flags: Array.isArray(d.flags) ? (d.flags as string[]) : []
  };
}
export function normalizePointsRow(r: Record<string, unknown>): PointsRow {
  const breakdown: Record<string, number> = {};
  if (Array.isArray(r.byType)) {
    for (const b of r.byType as Array<Record<string, unknown>>) {
      breakdown[String(b.eventType ?? b.event_type ?? '')] = Number(b.points || 0);
    }
  } else if (r.breakdown && typeof r.breakdown === 'object') {
    Object.assign(breakdown, r.breakdown as Record<string, number>);
  }
  return {
    employee_id: Number(r.employeeId ?? r.employee_id ?? 0),
    user_id: (r.userId ?? r.user_id ?? null) as number | null,
    full_name: String(r.fullName ?? r.full_name ?? ''),
    points: Number(r.points || 0),
    rooms_completed: (r.roomsCompleted ?? r.rooms_completed) as number | undefined,
    avg_score: (r.avgScore ?? r.avg_score ?? null) as number | null,
    breakdown
  };
}
export interface LeaveRequest {
  id: number;
  employee_id: number;
  full_name?: string;
  leave_type: string;
  start_date: string;
  end_date: string;
  reason?: string;
  status: string; // PENDING | APPROVED | REJECTED
  approved_by?: number | null;
  approved_by_name?: string | null;
  created_at?: string;
}
export const LEAVE_TYPE_AR: Record<string, string> = {
  ANNUAL: 'سنوية',
  SICK: 'مرضية',
  UNPAID: 'بدون أجر',
  EMERGENCY: 'طارئة'
};
export const leaveTypeLabel = (type: string, ar = true): string =>
  ar ? (LEAVE_TYPE_AR[type] || 'إجازة أخرى') : type;

// ---- Advances ----
export interface Advance {
  id: number;
  voucher_number: string;
  employee_id: number;
  full_name?: string;
  employee_code?: string;
  amount: number;
  installments: number;
  installment_amount: number;
  installments_paid: number;
  remaining: number;
  reason?: string;
  status: string; // PENDING_APPROVAL | APPROVED | REJECTED | DISBURSED | RECOVERING | SETTLED | CANCELLED
  approval_request_id?: number | null;
  disbursed_at?: string | null;
  disbursed_by?: number | null;
  disbursed_container_id?: number | null;
  requested_by?: number | null;
  requested_by_name?: string | null;
  created_at?: string;
}
export interface AdvanceRecovery {
  id: number;
  payroll_run_id: number;
  payroll_voucher?: string;
  period_month?: string;
  amount: number;
  created_at?: string;
}
export const ADV_STATUS_AR: Record<string, string> = {
  PENDING_APPROVAL: 'بانتظار الاعتماد',
  APPROVED: 'معتمدة — بانتظار الصرف',
  REJECTED: 'مرفوضة',
  DISBURSED: 'مصروفة',
  RECOVERING: 'قيد الاسترداد',
  SETTLED: 'مُسوّاة',
  CANCELLED: 'ملغاة'
};
export const ADV_STATUS_CLS: Record<string, string> = {
  PENDING_APPROVAL: 'bg-amber-100 text-amber-800 border-amber-200',
  APPROVED: 'bg-sky-100 text-sky-800 border-sky-200',
  REJECTED: 'bg-rose-100 text-rose-800 border-rose-200',
  DISBURSED: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  RECOVERING: 'bg-violet-100 text-violet-800 border-violet-200',
  SETTLED: 'bg-slate-100 text-slate-600 border-slate-200',
  CANCELLED: 'bg-slate-100 text-slate-500 border-slate-200'
};

// ---- Payroll ----
export interface PayrollLine {
  id: number;
  employee_id: number;
  period_month?: string;
  full_name?: string;
  employee_code?: string;
  base_salary?: number | null;
  allowances?: number | null;
  overtime_amount?: number | null;
  overtime_hours?: number | null;
  extra_shifts_count?: number | null;
  extra_shifts_amount?: number | null;
  night_hours?: number | null;
  night_differential_amount?: number | null;
  late_minutes?: number;
  late_deduction?: number | null;
  early_departure_deduction?: number | null;
  late_waived?: number | boolean | null;
  late_waiver_reason?: string | null;
  absent_days?: number;
  absence_deduction?: number | null;
  buffet_deduction?: number | null;
  buffet_balance?: number | null;
  buffet_remaining?: number | null;
  // Server sends the computed remainder camelCase on run lines.
  buffetRemaining?: number | null;
  advance_installment?: number | null;
  advance_id?: number | null;
  advance_voucher?: string | null;
  gross_salary?: number | null;
  net_salary?: number | null;
  /** Paid days: worked + weekly rest + paid leave (split below). */
  present_days?: number;
  rest_days?: number | null;
  paid_leave_days?: number | null;
  payslip_number?: string;
  excluded?: number;
  status?: string;
  // attendance detail (expanded view)
  attendance_days?: MonthDay[];
}
export interface PayrollRun {
  id: number;
  period_month: string;
  voucher_number: string;
  status: string; // DRAFT | PENDING_APPROVAL | APPROVED | PAID | REJECTED | REVERSED
  employee_count: number;
  gross_total?: number | null;
  net_total?: number | null;
  prepared_by?: number | null;
  prepared_by_name?: string | null;
  approved_by?: number | null;
  paid_by?: number | null;
  paid_at?: string | null;
  approval_request_id?: number | null;
  journal_entry_id?: number | null;
  notes?: string;
  created_at?: string;
}
export const RUN_STATUS_AR: Record<string, string> = {
  DRAFT: 'مسودة',
  PENDING_APPROVAL: 'بانتظار الاعتماد',
  APPROVED: 'معتمدة',
  PAID: 'مصروفة',
  REJECTED: 'مرفوضة',
  REVERSED: 'معكوسة'
};
export const advStatusLabel = (status: string, ar = true): string =>
  ar ? (ADV_STATUS_AR[status] || 'حالة أخرى') : status;
export const empStatusLabel = (status: string | undefined, ar = true): string =>
  ar ? (EMP_STATUS_AR[status || 'ACTIVE'] || 'حالة أخرى') : (status || 'ACTIVE');

export const RUN_STATUS_CLS: Record<string, string> = {
  DRAFT: 'bg-slate-100 text-slate-700 border-slate-200',
  PENDING_APPROVAL: 'bg-amber-100 text-amber-800 border-amber-200',
  APPROVED: 'bg-sky-100 text-sky-800 border-sky-200',
  PAID: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  REJECTED: 'bg-rose-100 text-rose-800 border-rose-200',
  REVERSED: 'bg-violet-100 text-violet-800 border-violet-200'
};

export const runStatusLabel = (status: string, ar = true): string =>
  ar ? (RUN_STATUS_AR[status] || 'حالة أخرى') : status;

// ---- Users & Roles ----
export interface AppUser {
  id: number;
  username: string;
  full_name: string;
  role_id?: number;
  role_code?: string;
  role_name_ar?: string;
  role_name_en?: string;
  department?: string;
  email?: string;
  phone?: string;
  is_active: number;
  last_login_at?: string | null;
  employee_id?: number | null;
  employee_name?: string | null;
}
export interface RoleRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  description?: string;
  is_system: number;
  member_count?: number;
  permissionIds: number[];
}
export interface PermRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  module: string;
}
export interface RoleChangeLog {
  id: number;
  actor_id?: number;
  actor_name?: string;
  target_type: string;
  target_id: number;
  target_label?: string;
  change_kind: string;
  detail_ar?: string;
  created_at: string;
}

// ---- Points ----
export interface PointsRow {
  employee_id: number;
  user_id?: number | null;
  full_name: string;
  points: number;
  rooms_completed?: number;
  avg_score?: number | null;
  breakdown?: Record<string, number>;
}

// ---- Employee detail (GET /api/hr/employees/:id → { employee: detail }) ----
// The detail IS the employee row plus computed blocks — there is no
// separate attendance/payroll array in it. Salary history is the
// payroll tab here; run history lives on /hr/payroll.
export interface SalaryHistoryRow {
  id: number;
  base_salary: number;
  allowances_json?: string;
  effective_from: string;
  created_at?: string;
}
export interface EmployeeDetail extends Employee {
  user?: { id: number; username: string; full_name: string; is_active: number } | null;
  buffetBalance?: { total: number; paid: number; remaining: number } | null;
  pointsTotal?: number;
  openAdvances?: Advance[];
  advances?: Advance[];
  salaryHistory?: SalaryHistoryRow[];
}

// ---- HR overview (GET /api/hr/overview — real shape) ----
// today = { date, counts: { present, late, absent, onLeave,
// missingCheckout }, rows }; payDay is a NUMBER; currentRun carries the
// month run; openAdvances is an ARRAY of advance rows; leaves is an
// array (pending = status PENDING). pointsTop5 rows are camelCase —
// normalize them on read with normalizePointsRow.
export interface HrOverview {
  today?: {
    date?: string;
    counts?: { present?: number; late?: number; absent?: number; onLeave?: number; rest?: number; notStarted?: number; insideNow?: number; missingCheckout?: number };
    rows?: Array<Record<string, unknown>>;
  };
  payDay?: number;
  currentRun?: { voucherNumber?: string; status?: string; netTotal?: number | null } | null;
  openAdvances?: Advance[];
  pointsTop5?: Array<Record<string, unknown>>;
  leaves?: LeaveRequest[];
  employees?: Employee[];
  payroll?: Array<{ id: number; full_name: string; period_month: string; net_salary: number; status: string }>;
  attendance?: Array<Record<string, unknown>>;
}

export const MONTH_AR = (m: string): string => {
  const [y, mo] = m.split('-');
  const names = ['', 'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
  return `${names[Number(mo)] || mo} ${y}`;
};

// ---- Team matrix / risks / bulk approvals / month close (GAP item 2) ----
// Codes: P حاضر / L متأخر / A غائب / V إجازة مدفوعة / U إجازة بدون
// أجر / R راحة أسبوعية / N لسه ما بدأش (وردية اليوم لسه ما بدأتش) /
// F يوم مستقبلي (ليس غيابًا). Cells render Arabic letters in ar mode.
export type MatrixCellCode = 'P' | 'L' | 'A' | 'V' | 'U' | 'F' | 'R' | 'N';
export interface MatrixCell {
  date: string;
  code: MatrixCellCode;
  status: string;
  lateMinutes: number;
  missingCheckout: boolean;
  autoCheckout: boolean;
}
export interface MatrixRow {
  employeeId: number;
  fullName: string;
  employeeCode: string;
  department: string;
  shiftName: string;
  days: MatrixCell[];
  presentDays: number;
  lateDays: number;
  absentDays: number;
  paidLeaveDays: number;
  unpaidLeaveDays: number;
  restDays?: number;
  lateMinutesTotal: number;
  overtimeHoursTotal: number;
}
export interface TeamMatrix {
  periodMonth: string;
  daysInMonth: number;
  today: string;
  employees: MatrixRow[];
  dayTotals: Array<{ date: string; present: number; late: number; absent: number; leave: number; rest?: number; notStarted?: number }>;
}
export const MATRIX_CELL_AR: Record<MatrixCellCode, string> = {
  P: 'حاضر',
  L: 'متأخر',
  A: 'غائب',
  V: 'إجازة مدفوعة',
  U: 'إجازة بدون أجر',
  R: 'راحة أسبوعية',
  N: 'لسه ما بدأش',
  F: 'يوم قادم'
};
/** Arabic letter shown inside a matrix cell (ar mode). */
export const MATRIX_CELL_LETTER_AR: Record<MatrixCellCode, string> = {
  P: 'ح', L: 'م', A: 'غ', V: 'إ', U: 'ب', R: 'ر', N: 'ل', F: '·'
};
export const MATRIX_CELL_CLS: Record<MatrixCellCode, string> = {
  P: 'bg-emerald-100 text-emerald-800',
  L: 'bg-amber-100 text-amber-800',
  A: 'bg-rose-100 text-rose-800',
  V: 'bg-sky-100 text-sky-800',
  U: 'bg-orange-100 text-orange-800',
  R: 'bg-teal-100 text-teal-800',
  N: 'bg-slate-100 text-slate-500',
  F: 'bg-slate-50 text-slate-300'
};
export interface RiskItem {
  kind: string;
  severity: 'high' | 'warning' | 'info';
  employeeId?: number;
  fullName?: string;
  employeeCode?: string;
  date?: string;
  dates?: string[];
  count: number;
  detailAr: string;
}
export const RISK_KIND_AR: Record<string, string> = {
  REPEATED_ABSENCE: 'غياب متكرر',
  REPEATED_LATE: 'تأخير متكرر',
  MISSING_CHECKOUT: 'بلا خروج',
  NO_REGISTRATION_DAY: 'يوم بلا تسجيل',
  ABSENT_TODAY: 'غائب اليوم',
  PENDING_LEAVES: 'إجازات معلقة',
  UNPAID_LEAVE: 'إجازة بدون أجر'
};
export const riskKindLabel = (kind: string, ar = true): string =>
  ar ? (RISK_KIND_AR[kind] || 'تنبيه آخر') : kind;
export const RISK_SEVERITY_CLS: Record<string, string> = {
  high: 'bg-rose-100 text-rose-800 border-rose-200',
  warning: 'bg-amber-100 text-amber-800 border-amber-200',
  info: 'bg-sky-100 text-sky-800 border-sky-200'
};
export interface PendingHrApproval {
  id: number;
  requestNumber: string;
  operationType: string;
  entityType: string;
  entityId: string;
  amount: number | null;
  currency: string;
  reason: string;
  requestedAt: string;
  requestedBy: number;
  requesterName: string;
  summaryAr: string;
}
export interface MonthReview {
  periodMonth: string;
  run: {
    id: number;
    voucherNumber: string;
    status: string;
    grossTotal: number | null;
    netTotal: number | null;
    employeeCount: number;
    paidAt: string | null;
  } | null;
  activeEmployees: number;
  glBalances: Array<{ code: string; nameAr: string; debitBalance: number; creditBalance: number }>;
  trialBalance: { totalDebit: number; totalCredit: number; balanced: boolean };
  attendance: { present: number; late: number; absent: number; leave: number };
  blockers: Array<{ code: string; messageAr: string }>;
  warnings: string[];
  canClose: boolean;
  close: {
    id: number;
    period_month: string;
    status: 'CLOSED' | 'REOPENED';
    run_id: number | null;
    gross_total: number;
    net_total: number;
    employee_count: number;
    closed_by: number | null;
    closed_at: string | null;
    reopened_by: number | null;
    reopened_at: string | null;
    reopen_reason: string;
  } | null;
}

/**
 * Punch time in Africa/Cairo, Western digits. Server timestamps are
 * UTC ISO; slicing the raw string showed them two hours behind Cairo
 * (three in summer DST). A naive 'YYYY-MM-DD HH:MM:SS' with no zone
 * is a legacy Cairo wall time and passes through, as does 'HH:MM'.
 */
export const fmtTime = (iso?: string | null): string => {
  if (!iso) return '—';
  const s = String(iso).trim();
  if (/^\d{2}:\d{2}(:\d{2})?$/.test(s)) return s.slice(0, 5);
  const naive = s.match(/^\d{4}-\d{2}-\d{2}[T ](\d{2}:\d{2})/);
  if (naive && !/(Z|[+-]\d{2}:?\d{2})$/.test(s)) return naive[1];
  const d = new Date(s);
  if (!Number.isFinite(d.getTime())) {
    const m = s.match(/(\d{2}):(\d{2})/);
    return m ? `${m[1]}:${m[2]}` : s.slice(0, 10);
  }
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo', hour: '2-digit', minute: '2-digit', hour12: false
  }).format(d);
};

/** Today in Africa/Cairo as YYYY-MM-DD (never the UTC/browser date). */
export const cairoTodayStr = (): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());

/** Current Cairo wall time as HH:MM. */
export const cairoNowTime = (): string => fmtTime(new Date().toISOString());

/**
 * Correction form date+time are Cairo wall time: attach the offset
 * Cairo actually has on that date (+02:00 winter, +03:00 summer DST)
 * so the server never re-interprets them as UTC.
 */
export function cairoWallTimeToIso(date: string, time: string): string {
  const [y, mo, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const guess = Date.UTC(y, mo - 1, d, hh, mm, 0);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(new Date(guess));
  const get = (k: string) => Number(parts.find((x) => x.type === k)?.value || 0);
  const readAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), 0);
  return new Date(guess - (readAsUtc - guess)).toISOString();
}
