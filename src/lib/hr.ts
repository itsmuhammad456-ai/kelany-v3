import { fmtMoney } from '../i18n';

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
export const canAttendanceManage = (p?: string[]) => hasAny(p, 'hr.attendance.manage', 'hr.manage');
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
export const canDecideApprovals = (p?: string[]) => hasAny(p, 'approvals.decide', 'hr.manage');
// Manual attendance corrections: server allows only manager / HR_STAFF /
// FRONT_DESK_MANAGER. hr.attendance.manage alone (receptionist) is NOT
// enough — the receptionist scans, he does not correct.
export function canCorrectAttendance(user?: { roleCode?: string; permissions?: string[] } | null): boolean {
  if (!user) return false;
  if (['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'HR_STAFF', 'FRONT_DESK_MANAGER'].includes(user.roleCode || '')) return true;
  return hasAny(user.permissions, 'hr.manage');
}

// ---- Money: salaries are REDACTED by the API for hr.view-only callers.
// Never render a redacted salary as 0.00 — show the hidden state. ----
export function moneyOrHidden(value: number | null | undefined, currency: string): string {
  if (value === null || value === undefined) return 'مخفي';
  return fmtMoney(value, currency);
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
  qr_token_version?: number;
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
  status: string; // PRESENT | LATE | ABSENT | LEAVE | NOT_CHECKED_OUT
  late_minutes?: number;
  method?: string;
}
export interface AttendanceCounts {
  present: number;
  late: number;
  absent: number;
  onLeave: number;
  notCheckedOut: number;
  total: number;
}
export const ATT_STATUS_AR: Record<string, string> = {
  PRESENT: 'حاضر',
  LATE: 'متأخر',
  ABSENT: 'غائب',
  LEAVE: 'إجازة',
  NOT_CHECKED_OUT: 'لم يسجل خروجًا'
};
export const ATT_STATUS_CLS: Record<string, string> = {
  PRESENT: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  LATE: 'bg-amber-100 text-amber-800 border-amber-200',
  ABSENT: 'bg-rose-100 text-rose-800 border-rose-200',
  LEAVE: 'bg-sky-100 text-sky-800 border-sky-200',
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
  note?: string;
  /** Guardrail warnings: LONG_DAY | SHORT_REST | NO_WEEKLY_REST. */
  flags?: string[];
}

export const SHIFT_LABEL_AR: Record<string, string> = {
  MORNING: 'صباحي', DAY: 'نهاري', EVENING: 'مسائي', NIGHT: 'ليلي',
  SAHAR: 'سهر', SPLIT: 'بيني (مقسوم)', FLEXIBLE: 'غير محدد'
};

export const GUARDRAIL_FLAG_AR: Record<string, string> = {
  LONG_DAY: 'يوم عمل طويل جداً',
  SHORT_REST: 'راحة أقل من 8 ساعات بين الورديات',
  NO_WEEKLY_REST: 'بدون راحة أسبوعية (7 أيام متتالية)'
};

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
    in_at: (r.checkInAt ?? r.in_at ?? null) as string | null,
    out_at: (r.checkOutAt ?? r.out_at ?? null) as string | null,
    status: r.missingCheckout && status === 'PRESENT' ? 'NOT_CHECKED_OUT' : status,
    late_minutes: Number(r.lateMinutes ?? r.late_minutes ?? 0),
    method: String(r.method ?? '')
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
    is_correction: d.is_correction ? true : undefined,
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
  present_days?: number;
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
export const RUN_STATUS_CLS: Record<string, string> = {
  DRAFT: 'bg-slate-100 text-slate-700 border-slate-200',
  PENDING_APPROVAL: 'bg-amber-100 text-amber-800 border-amber-200',
  APPROVED: 'bg-sky-100 text-sky-800 border-sky-200',
  PAID: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  REJECTED: 'bg-rose-100 text-rose-800 border-rose-200',
  REVERSED: 'bg-violet-100 text-violet-800 border-violet-200'
};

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
    counts?: { present?: number; late?: number; absent?: number; onLeave?: number; missingCheckout?: number };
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
// أجر / F يوم مستقبلي (ليس غيابًا). No "rest day" code: v3 has no
// weekly-off calendar yet, and the matrix must not invent one.
export type MatrixCellCode = 'P' | 'L' | 'A' | 'V' | 'U' | 'F';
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
  lateMinutesTotal: number;
  overtimeHoursTotal: number;
}
export interface TeamMatrix {
  periodMonth: string;
  daysInMonth: number;
  today: string;
  employees: MatrixRow[];
  dayTotals: Array<{ date: string; present: number; late: number; absent: number; leave: number }>;
}
export const MATRIX_CELL_AR: Record<MatrixCellCode, string> = {
  P: 'حاضر',
  L: 'متأخر',
  A: 'غائب',
  V: 'إجازة مدفوعة',
  U: 'إجازة بدون أجر',
  F: 'يوم قادم'
};
export const MATRIX_CELL_CLS: Record<MatrixCellCode, string> = {
  P: 'bg-emerald-100 text-emerald-800',
  L: 'bg-amber-100 text-amber-800',
  A: 'bg-rose-100 text-rose-800',
  V: 'bg-sky-100 text-sky-800',
  U: 'bg-orange-100 text-orange-800',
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

export const fmtTime = (iso?: string | null): string => {
  if (!iso) return '—';
  const s = String(iso);
  // 'YYYY-MM-DD HH:MM:SS' or ISO — take HH:MM
  const m = s.match(/(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : s.slice(0, 10);
};
