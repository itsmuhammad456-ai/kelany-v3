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
  method?: string;
  is_correction?: boolean;
  note?: string;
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
  late_minutes?: number;
  late_deduction?: number | null;
  absent_days?: number;
  absence_deduction?: number | null;
  buffet_deduction?: number | null;
  buffet_balance?: number | null;
  buffet_remaining?: number | null;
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

// ---- HR overview ----
export interface HrOverview {
  today?: {
    date?: string;
    present?: number;
    late?: number;
    absent?: number;
    onLeave?: number;
    notCheckedOut?: number;
    total?: number;
  };
  payDay?: { day?: number; daysLeft?: number; runStatus?: string; runId?: number | null; periodMonth?: string };
  openAdvances?: { count?: number; total?: number };
  pointsTop5?: PointsRow[];
  pendingLeaves?: number;
  pendingAdvances?: number;
  employeesCount?: number;
  // legacy shape (old /api/hr/overview): employees/payroll arrays
  employees?: Employee[];
  payroll?: Array<{ id: number; full_name: string; period_month: string; net_salary: number; status: string }>;
}

export const MONTH_AR = (m: string): string => {
  const [y, mo] = m.split('-');
  const names = ['', 'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
  return `${names[Number(mo)] || mo} ${y}`;
};

export const fmtTime = (iso?: string | null): string => {
  if (!iso) return '—';
  const s = String(iso);
  // 'YYYY-MM-DD HH:MM:SS' or ISO — take HH:MM
  const m = s.match(/(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : s.slice(0, 10);
};
